/**
 * 用量数据的**只读**桥：把宿主自己记账的用量缓存读成同步层能用的形状。
 *
 * 数据来源是宿主写在 `<DSH_HOME>/storages/usage-stats-cache.json` 的缓存。
 * 三条硬约束：
 *
 *   1. **只读**。这是宿主的文件，插件只读不写 —— 写它等于替宿主记账，一旦格式漂移就是
 *      「宿主统计页数字不对」这种极难查的故障。
 *   2. **失败静默**。文件不存在（从没用过 / 换了机器）、版本不认识、字段缺、JSON 坏 ——
 *      一律返回 null，绝不抛。同步是「有就用、没有就跳过」的附加能力，不能因为读不到用量
 *      就让整个插件报错。
 *   3. **字段名跟着宿主的缓存在变**。缓存里的字段名现在有两套写法（`inputTokens` 与
 *      `uncachedInputTokens`），这里两种都认 —— 认不出的那一种当作 0，而不是把整条
 *      用量算错或者报错。
 *
 * @module dsh-customer-service-plugin/lib/usage-bridge
 */

import fs from 'node:fs';
import path from 'node:path';
import { dshHome } from './paths.js';

/** 宿主用量缓存的文件名（相对 DSH_HOME）。 */
export const USAGE_CACHE_RELATIVE = path.join('storages', 'usage-stats-cache.json');

/** 缺省返回的四个计数桶名（与同步协议一致）。 */
export const USAGE_KEYS = Object.freeze(['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']);

/**
 * 用量缓存文件的绝对路径。
 * @param {NodeJS.ProcessEnv} [env] - 环境变量来源（DSH_HOME 指到哪就是哪）。
 * @returns {string} 绝对路径。
 */
export function cachePath(env = process.env) {
  return path.join(dshHome(env), USAGE_CACHE_RELATIVE);
}

/**
 * 把宿主的一个用量桶对象收敛成四个非负整数。
 *
 * 同时认两套字段名：
 *   - 快照里的 `usageSamples`：`{ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }`；
 *   - 持久投影里的 `totals`：`{ uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }`。
 * 两套的 `inputTokens` / `uncachedInputTokens` 语义相同（都是没命中缓存的输入），所以直接认。
 * @param {unknown} bucket - 原始桶对象。
 * @returns {{input_tokens: number, output_tokens: number, cache_read_tokens: number, cache_write_tokens: number}} 四个计数。
 */
export function normalizeBuckets(bucket) {
  const source = bucket && typeof bucket === 'object' ? bucket : {};
  const num = (...values) => {
    for (const value of values) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value);
    }
    return 0;
  };
  return {
    input_tokens: num(source.inputTokens, source.uncachedInputTokens),
    output_tokens: num(source.outputTokens),
    cache_read_tokens: num(source.cacheReadTokens),
    cache_write_tokens: num(source.cacheWriteTokens),
  };
}

/**
 * 读宿主用量缓存，返回按 (sessionId, day) 分桶的计数。
 *
 * 返回形状刻意是「扁平的两层」：`buckets[sessionId][day] = 四个计数`。
 * 上游（sync-usage）只关心「哪个会话哪一天用了多少」，宿主缓存里剩下的计费、
 * 模型、压缩采样之类的结构一概不往外带 —— 那些东西既不该同步，也不该被审计。
 * @param {NodeJS.ProcessEnv} [env] - 环境变量来源。
 * @param {{now?: Date, windowDays?: number}} [options] - 选项（回溯天数：更早的用量早就同步完了）。
 * @returns {{version: number|null, buckets: Record<string, Record<string, object>>, sessionCount: number, readAt: string}|null} 统计；读不到返回 null。
 */
export function readUsageCache(env = process.env, options = {}) {
  const windowDays = Number.isFinite(options.windowDays) && options.windowDays > 0 ? options.windowDays : 7;
  const now = options.now instanceof Date ? options.now : new Date();
  // 日键是 YYYY-MM-DD，按字符串比较即可（UTC 口径足够粗，用来跳过明显过旧的桶）。
  const cutoff = new Date(now.getTime() - windowDays * 24 * 3600 * 1000).toISOString().slice(0, 10);

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cachePath(env), 'utf8'));
  } catch {
    // 文件不在 / 读不了 / JSON 坏了：一律当作「今天没有用量数据」，不报错、不告警。
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.sessions || typeof parsed.sessions !== 'object') {
    return null;
  }

  const buckets = {};
  let sessionCount = 0;
  for (const [sessionId, entry] of Object.entries(parsed.sessions)) {
    if (!sessionId || !entry || typeof entry !== 'object') continue;
    const days = entry.days;
    if (!days || typeof days !== 'object') continue;
    const sessionBuckets = {};
    for (const [day, totals] of Object.entries(days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < cutoff) continue;
      // 快照的 days[day] 是 `{ totals: {...}, models: {...} }`；少数版本直接放桶。两种都认。
      const bucket = totals && typeof totals === 'object' && totals.totals && typeof totals.totals === 'object'
        ? totals.totals
        : totals;
      const counts = normalizeBuckets(bucket);
      if (Object.values(counts).every((value) => value === 0)) continue;
      sessionBuckets[day] = counts;
    }
    if (Object.keys(sessionBuckets).length === 0) continue;
    buckets[sessionId] = sessionBuckets;
    sessionCount += 1;
  }

  return {
    // 缓存自己的 schema 版本（宿主随时可能变；认不出时不猜，交给上游按字段名兜底）。
    version: Number.isFinite(parsed.version) ? parsed.version : null,
    buckets,
    sessionCount,
    readAt: now.toISOString(),
  };
}
