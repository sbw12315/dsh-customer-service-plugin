#!/usr/bin/env node
/**
 * 浏览器复盘「实跑」脚本 —— 不依赖 DSH，直接走插件自己的抓取链路。
 *
 * 跑的是与控制台「复盘 → 打开全部店铺并学习」**同一套代码**（lib/collect/review.js +
 * lib/platforms/amazon.js 的 review 能力），但它**只读不写**：
 *   - 不写草稿库、不写学习目录、不写口吻记忆；
 *   - 不点发送 / 解決案例 / 封存 / 檢舉，不往回复框输入任何文本。
 * 抓到的会话只在内存里算口吻预览，进程退出即丢。
 *
 * 用途：
 *   ① 校准：亚马逊页面改版后，先跑它确认列表/翻页/thread 还读不读得到；
 *   ② 估量：某个周到底有多少条「已回复会话」值得回填；
 *   ③ 预览：口吻记忆会学成什么样（长度/问候/落款/常用句）。
 *
 * 用法：
 *   node scripts/smoke-browser-review.mjs --week=2026-W45
 *   node scripts/smoke-browser-review.mjs --days=7 --max-stores=1 --max-per-store=5
 *   node scripts/smoke-browser-review.mjs --from=2026-10-26 --to=2026-11-01
 *   node scripts/smoke-browser-review.mjs --stores=<id1>,<id2> --close-after
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSearchPath, locateCli } from '../lib/clilocator.js';
import { createReviewCollector } from '../lib/collect/review.js';
import { buildStyleBatch } from '../lib/learning/style.js';
import { createAmazonAdapter } from '../lib/platforms/amazon.js';
import { loadSettings } from '../lib/settings.js';
import { createDraftStore } from '../lib/store/drafts.js';
import { createZiniaoClient } from '../lib/ziniao.js';

const DAY_MS = 86_400_000;

/** 用 node:child_process 顶替宿主的 subprocess 服务。 */
function nodeSubprocess() {
  return {
    resolveExecutable: async () => undefined,
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out = [];
      const err = [];
      child.stdout.on('data', (chunk) => out.push(chunk));
      child.stderr.on('data', (chunk) => err.push(chunk));
      let spawnError = null;
      child.on('error', (cause) => {
        spawnError = cause;
      });
      return {
        done: new Promise((resolve) => {
          child.on('error', () => resolve({ exitCode: null, signal: null, spawnError }));
          child.on('close', (code, signal) => {
            setTimeout(() => resolve({ exitCode: code, signal, spawnError }), 20);
          });
        }),
        collected: {
          stdout: { readFrom: () => ({ text: Buffer.concat(out).toString('utf8'), nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: Buffer.concat(err).toString('utf8'), nextOffset: 0, lossy: false }) },
        },
      };
    },
  };
}

/** 解析 --key=value 形式的参数。 */
function parseArgs(argv) {
  const out = { stores: [] };
  for (const arg of argv) {
    const match = /^--([a-zA-Z-]+)(?:=(.*))?$/.exec(arg);
    if (!match) continue;
    const key = match[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    const value = match[2];
    if (value === undefined) out[key] = true;
    else if (key === 'stores') out.stores = value.split(',').map((id) => id.trim()).filter(Boolean);
    else out[key] = value;
  }
  return out;
}

/** 某个时刻在指定时区的日期键（YYYY-MM-DD）。 */
function dateKeyInTz(date, timezone) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
  }
}

/** ISO 周的周一（UTC 日历计算，返回日期键）。 */
function isoWeekMonday(weekKey) {
  const match = /^(\d{4})-W(\d{2})$/.exec(String(weekKey ?? '').trim().toUpperCase());
  if (!match) return null;
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (week < 1 || week > 53) return null;
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const mondayOfWeek1 = new Date(jan4.getTime() - (jan4Day - 1) * DAY_MS);
  return new Date(mondayOfWeek1.getTime() + (week - 1) * 7 * DAY_MS).toISOString().slice(0, 10);
}

/** 数字走中位数；空数组返回 null。 */
function median(values) {
  const list = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (list.length === 0) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 === 0 ? Math.round((list[mid - 1] + list[mid]) / 2) : list[mid];
}

/** 解析抓取窗口（命令行参数）。 */
function resolveWindow(args, timezone) {
  const today = dateKeyInTz(new Date(), timezone);
  if (args.from) {
    const from = String(args.from);
    const to = args.to ? String(args.to) : today;
    return { from, to, days: Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1) };
  }
  if (args.week) {
    const monday = isoWeekMonday(args.week);
    if (!monday) {
      console.error('✗ --week 格式应为 2026-W45');
      process.exit(1);
    }
    const sunday = new Date(Date.parse(monday) + 6 * DAY_MS).toISOString().slice(0, 10);
    const to = sunday > today ? today : sunday;
    return { from: monday, to, days: Math.max(1, Math.round((Date.parse(to) - Date.parse(monday)) / DAY_MS) + 1) };
  }
  const days = Math.max(1, Math.min(90, Number(args.days) || 7));
  const from = new Date(Date.parse(today) - (days - 1) * DAY_MS).toISOString().slice(0, 10);
  return { from, to: today, days };
}

/** 打印口吻预览（只在内存里算，不落盘）。 */
function printStylePreview(cases, timezone) {
  try {
    const batch = buildStyleBatch(cases, { now: new Date(), timezone });
    if (!batch || !batch.replies) {
      console.log('  （窗口内没有可蒸馏的我方回复）');
      return;
    }
    const global = batch.global ?? {};
    const length = global.length ?? {};
    const greeting = global.greeting ?? {};
    const closing = global.closing ?? {};
    const signature = global.signature ?? {};
    const rates = global.rates ?? {};
    console.log(`  样本回复：${batch.replies} 条 / 会话 ${batch.samples} 个`);
    console.log(`  中位长度：${length.median ?? '—'} 字（p25 ${length.p25 ?? '—'} / p75 ${length.p75 ?? '—'}），中位段落 ${global.paragraphs?.median ?? '—'}`);
    console.log(`  问候：${greeting.kind ?? '—'}（${Math.round((greeting.share ?? 0) * 100)}%）；落款：${(closing.top?.[0]?.text ?? '—')}；署名：${(signature.top?.[0]?.text ?? '—')}`);
    console.log(`  比例：emoji ${Math.round((rates.emoji ?? 0) * 100)}% · 感叹号 ${Math.round((rates.exclamation ?? 0) * 100)}% · 道歉 ${Math.round((rates.apology ?? 0) * 100)}% · 承诺 ${Math.round((rates.promise ?? 0) * 100)}%`);
    const phrases = Array.isArray(global.phrases) ? global.phrases.slice(0, 8) : [];
    if (phrases.length > 0) {
      console.log('  常用句（脱敏后）：');
      for (const phrase of phrases) console.log(`    · ${phrase.text}  ×${phrase.count}`);
    }
  } catch (cause) {
    console.log('  ! 口吻预览失败：' + (cause instanceof Error ? cause.message : cause));
  }
}

const args = parseArgs(process.argv.slice(2));
// --data-dir：从终端跑脚本时，当前 shell 的 DSH_PROFILE 可能与正在运行的实例不同
// （本次实测：shell 是 desktop、控制台实例是 default）。想对齐「草稿影响预览」就显式传。
if (typeof args.dataDir === 'string' && args.dataDir.trim()) {
  process.env.DSH_CS_DIR = path.resolve(args.dataDir.trim());
}
const subprocess = nodeSubprocess();
const ctx = { get: (key) => (key === 'subprocess' ? subprocess : undefined) };
const { settings, dataDir, file } = loadSettings();
const window = resolveWindow(args, settings.timezone);

const located = await locateCli(ctx, 'ziniao', settings);
if (!located.found) {
  console.error(`✗ 没找到紫鸟CLI：${located.install}`);
  process.exit(1);
}

const ziniao = createZiniaoClient({
  ctx,
  settings,
  cwd: dataDir,
  env: (found) => ({
    PATH: buildSearchPath({ extraDirs: found?.path ? [path.dirname(found.path)] : [] }),
    NO_COLOR: '1',
    TERM: 'dumb',
    ZINIAO_CLI_NO_UPDATE_CHECK: '1',
  }),
});
const adapter = createAmazonAdapter({ ziniao, settings, logger: { warn: (...a) => console.warn('  ! ', ...a) } });

// 摘要写临时文件（不是真实数据目录）：脚本不污染用户的学习记忆。
const tmpState = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-browser-review-')), 'last.json');
const collector = createReviewCollector({
  adapters: { amazon: adapter },
  settings,
  logger: {
    info: (message) => console.log('  · ' + message),
    warn: (...a) => console.warn('  ! ', ...a),
  },
  stateFile: tmpState,
});

console.log(`紫鸟CLI : ${located.path}（${located.via}）`);
console.log(`设置    : ${file}（可用 --data-dir=... 对齐控制台实例）`);
console.log(`窗口    : ${window.from} ~ ${window.to}（${window.days} 天，${settings.timezone}）`);
console.log(`平台    : amazon（浏览器复盘只读；不发送、不写学习目录）\n`);

const run = await collector.run({
  platforms: ['amazon'],
  from: window.from,
  to: window.to,
  stores: args.stores,
  maxStores: Number(args.maxStores) || 0,
  maxPerStore: Number(args.maxPerStore) || 20,
  closeAfter: args.closeAfter === true,
});

console.log(`\n抓取 ${run.status}（${Math.round((run.durationMs ?? 0) / 1000)}s）`);
for (const store of run.stores ?? []) {
  const mark = store.status === 'ok' ? '✓' : store.status === 'skipped' ? '−' : '✗';
  console.log(
    `  ${mark} ${store.storeName ?? store.storeId}：会话 ${store.conversations ?? 0}，回复 ${store.replies ?? 0}`
      + `${store.error ? `  ← ${store.error.message ?? store.error}` : ''}`,
  );
}
console.log(
  `\n合计：${run.totals?.storesOk ?? 0}/${run.totals?.stores ?? 0} 家店成功，`
    + `${run.totals?.conversations ?? 0} 个已回复会话，${run.totals?.replies ?? 0} 条我方回复`,
);

const cases = Array.isArray(run.cases) ? run.cases : [];

// 只做「如果现在回填，会影响多少条草稿」的预览；不写库。
try {
  const drafts = createDraftStore({ dir: path.join(dataDir, 'drafts'), logger: { warn: () => {} }, persistText: false });
  const byCase = new Map();
  for (const item of drafts.list({ limit: 5000 }).items) {
    if (typeof item.caseId === 'string' && item.caseId.trim()) byCase.set(item.caseId.trim(), item);
  }
  let matched = 0;
  let accepted = 0;
  let modified = 0;
  let human = 0;
  for (const item of cases) {
    const draft = item.caseId ? byCase.get(item.caseId) : null;
    if (!draft) continue;
    matched += 1;
    if (draft.outcome && ['draft_button', 'ticket_sent'].includes(draft.outcome.source)) {
      human += 1;
      continue;
    }
    const outs = (item.messages ?? []).filter((message) => message.dir === 'out');
    const finalBody = outs.length > 0 ? outs[outs.length - 1].body : '';
    const generated = String(draft.generatedBody ?? draft.body ?? '');
    if (finalBody && finalBody.trim() === generated.trim()) accepted += 1;
    else if (finalBody) modified += 1;
  }
  console.log(
    `草稿影响预览：匹配草稿 ${matched} 条（原样采用 ${accepted} / 修改后采用 ${modified} / 人已记录不覆盖 ${human}）；`
      + '脚本不写库，要真正回填请在控制台点「打开全部店铺并学习」。',
  );
} catch (cause) {
  console.log('  ! 草稿影响预览失败：' + (cause instanceof Error ? cause.message : cause));
}

if (cases.length > 0) {
  console.log('\n口吻记忆预览（脱敏聚合，不落盘）：');
  printStylePreview(cases, settings.timezone);
  const lengths = [];
  for (const item of cases) {
    for (const message of item.messages ?? []) {
      if (message.dir === 'out' && typeof message.body === 'string') lengths.push(message.body.length);
    }
  }
  console.log(`  回复长度原始中位数：${median(lengths) ?? '—'} 字`);
}

console.log('\n完成：浏览器复盘链路正常；本次没有发送任何消息，也没有写数据目录。');
process.exit(run.status === 'ok' ? 0 : 2);
