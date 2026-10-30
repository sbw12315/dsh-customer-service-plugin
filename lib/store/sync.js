/**
 * 同步发件箱（outbox）：追加式 JSONL + 单写入队列。
 *
 * 为什么是 append-only JSONL 而不是「单文档 + 原子写」（工单队列那套）：
 * 发件箱的读是**顺序的、只要未发送的尾部**，写是**每次一条、频率不低**（每个写动作一条）。
 * 单文档每次写都要重写整份文件，追加快到几十条之后就是纯浪费；而 JSONL 的追加是 O(1)。
 *
 * 四条硬约束：
 *   1. **不阻塞调用方**。写盘用同步 API，但只 append 单行；任何异常都只 warn，绝不抛 ——
 *      同步是附加能力，一条事件写不进去不能让人点的那一下按钮失败。
 *   2. **坏行丢弃**。手工编辑/半截写入留下的坏行，读的时候跳过并计数，不污染后续读取。
 *   3. **容量有上限**。超过 maxItems 条或超过 maxAgeDays 天的条目在 prune 时清掉 ——
 *      同步端点长期不可用时，发件箱不能无限长下去把磁盘吃满。淘汰从**最老的**开始，
 *      而且「最老」按入队顺序算（文件里的物理顺序），不是按事件里的 at —— 补发的历史事件
 *      带的是旧时间，按 at 淘汰会把它们一进来就扔掉。
 *   4. **出队带落盘**。markSent/drop 记的 id 落在 settled.ids 里：进程重启之后
 *      已经发过的事件不会整批重发一遍。
 *
 * 记录形状由调用方决定（lib/sync.js 写的是协议事件，index.js 写的是审计事件），
 * store **原样存 JSON、不校验字段**：存进去什么，pending() 就返回什么。
 *
 * @module dsh-customer-service-plugin/lib/store/sync
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 发件箱默认容量：超过这么多条就淘汰最老的（约等于两周的日常操作量）。 */
export const DEFAULT_MAX_ITEMS = 2000;
/** 默认保留天数。 */
export const DEFAULT_MAX_AGE_DAYS = 14;
/** 一次读取最多返回多少条（避免单次请求体过大）。 */
export const MAX_BATCH = 200;

/**
 * 生成一个事件 id（ULID 风格：时间前缀 + 随机后缀，字典序即时间序）。
 *
 * 不用 uuid：这批 id 会被按字符串排序（outbox 的物理顺序就是时间顺序），
 * 时间前缀能让「同一毫秒内追加的顺序」天然排对。
 * @param {Date} [now] - 时间（测试注入）。
 * @returns {string} 25 位 id（9 位时间前缀 + 16 位随机）。
 */
export function nextEventId(now = new Date()) {
  const stamp = Math.max(0, now.getTime()).toString(36).padStart(9, '0').slice(-9);
  return `${stamp}${crypto.randomBytes(8).toString('hex').slice(0, 17)}`;
}

/**
 * 建一个发件箱。
 * @param {{dir: string, logger?: object, clock?: () => Date, maxItems?: number, maxAgeDays?: number}} options - 配置。
 *   `dir` 是数据目录，outbox 落在 `<dir>/sync/outbox.jsonl`。
 * @returns {object} 发件箱。
 */
export function createSyncStore(options) {
  const dir = path.resolve(options.dir);
  const syncDir = path.join(dir, 'sync');
  const file = path.join(syncDir, 'outbox.jsonl');
  const logger = options.logger ?? { warn: () => {} };
  const clock = options.clock ?? (() => new Date());
  const maxItems = Number.isFinite(options.maxItems) && options.maxItems > 0 ? Math.floor(options.maxItems) : DEFAULT_MAX_ITEMS;
  const maxAgeDays =
    Number.isFinite(options.maxAgeDays) && options.maxAgeDays > 0 ? options.maxAgeDays : DEFAULT_MAX_AGE_DAYS;

  /** 上一次读回来的条目（pending 走它；文件没变就不重读）。 */
  let cache = null;
  /** 上次读到的文件大小 + 修改时间：变了才重读。 */
  let cacheKey = '';

  /** 出队记录的落点（与 outbox.jsonl 同级，一 id 一行纯文本）。 */
  const settledFile = path.join(syncDir, 'settled.ids');
  /** @type {Set<string>|null} 已发送/已丢弃的 id（懒加载自 settledFile）。 */
  let settledLoaded = null;

  /**
   * 读整条出队记录（懒加载；文件不存在时就是空集合）。
   * @returns {Set<string>} 已出队的 id。
   */
  function loadSettled() {
    if (settledLoaded) return settledLoaded;
    settledLoaded = new Set();
    let text = '';
    try {
      text = fs.readFileSync(settledFile, 'utf8');
    } catch {
      text = '';
    }
    for (const line of text.split('\n')) {
      const id = line.trim();
      if (id) settledLoaded.add(id);
    }
    return settledLoaded;
  }

  /**
   * 把新增的已出队 id 追加落盘。
   *
   * 为什么要落盘：出队记录只放内存的话，**进程重启一次就把所有已发送事件再发一遍**（
   * 服务端按 id 幂等不会重复计数，但每一次都是一整批无用请求）。一条 id 一行、只追加，
   * 压缩时随 outbox 一起重写。
   * @param {string[]} ids - 新出队的 id。
   * @returns {void}
   */
  function persistSettled(ids) {
    if (ids.length === 0) return;
    try {
      fs.mkdirSync(syncDir, { recursive: true });
      fs.appendFileSync(settledFile, ids.map((id) => `${id}\n`).join(''), 'utf8');
    } catch (cause) {
      logger.warn(`发件箱出队记录失败：${cause instanceof Error ? cause.message : cause}`);
    }
  }

  /**
   * 读整个发件箱。坏行跳过并计数。
   * @returns {{items: object[], badLines: number}} 结果。
   */
  function readAll() {
    let stat = null;
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
    const key = stat ? `${stat.size}:${stat.mtimeMs}` : 'missing';
    if (cache && key === cacheKey) return cache;
    const items = [];
    let badLines = 0;
    if (stat) {
      let text = '';
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (cause) {
        logger.warn(`发件箱读取失败：${cause instanceof Error ? cause.message : cause}`);
        text = '';
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
          items.push(parsed);
        } catch {
          // 半截写入 / 手工改坏的行：丢掉，不让它污染后续每一条读取。
          badLines += 1;
        }
      }
    }
    if (badLines > 0) logger.warn(`发件箱跳过 ${badLines} 行坏数据`);
    cache = { items, badLines };
    cacheKey = key;
    return cache;
  }

  /** 落盘一次新行（失败只告警）。 */
  function appendLines(records) {
    if (records.length === 0) return;
    try {
      fs.mkdirSync(syncDir, { recursive: true });
      fs.appendFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8');
      // 追加之后缓存失效：下次 pending 会重读（这里主动置空，避免依赖 mtime 精度）。
      cache = null;
      cacheKey = '';
    } catch (cause) {
      logger.warn(`发件箱写入失败（本次事件已丢弃）：${cause instanceof Error ? cause.message : cause}`);
    }
  }

  /** 给一条事件补上 id 与时间（已经有就尊重调用方的）。 */
  function stamp(event) {
    const base = event && typeof event === 'object' ? event : {};
    const at = typeof base.at === 'string' && base.at ? base.at : clock().toISOString();
    const id = typeof base.id === 'string' && base.id ? base.id : nextEventId(new Date(at));
    return { ...base, id, at };
  }

  /**
   * 追加一条事件。
   * @param {object} event - 事件（原样落盘，只补 id/at）。
   * @returns {object|null} 落盘的那条；失败返回 null（绝不抛）。
   */
  function append(event) {
    try {
      const record = stamp(event);
      appendLines([record]);
      return record;
    } catch (cause) {
      logger.warn(`发件箱追加失败：${cause instanceof Error ? cause.message : cause}`);
      return null;
    }
  }

  /**
   * 批量追加（一次写盘，避免 N 次系统调用）。
   * @param {object[]} events - 事件数组。
   * @returns {object[]} 实际落盘的条目。
   */
  function appendMany(events) {
    if (!Array.isArray(events) || events.length === 0) return [];
    const records = events.map((event) => stamp(event));
    appendLines(records);
    return records;
  }

  /**
   * 还没发送的条目（入队顺序，最老的在前）。
   * @param {{limit?: number}} [opts] - 一次最多取多少条。
   * @returns {object[]} 条目。
   */
  function pending(opts = {}) {
    const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : MAX_BATCH;
    const out = [];
    for (const item of readAll().items) {
      const id = typeof item.id === 'string' ? item.id : '';
      if (!id || loadSettled().has(id)) continue;
      out.push(item);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * 标记为已发送（服务端确认收到）。
   * @param {string[]} ids - 事件 id。
   * @param {number|null} [serverSeq] - 服务端给的最后一条序号（记下来给 status 展示）。
   * @returns {{sent: number, serverSeq: number|null}} 结果。
   */
  function markSent(ids, serverSeq = null) {
    const list = Array.isArray(ids) ? ids : [];
    const settled = loadSettled();
    const fresh = [];
    let sent = 0;
    for (const id of list) {
      // 重复标记也计入「这次确认了 N 条」：调用方拿它决定要不要再发下一批，
      // 而已经记过的那条**不**再写一次盘。
      if (typeof id !== 'string' || !id) continue;
      sent += 1;
      if (settled.has(id)) continue;
      settled.add(id);
      fresh.push(id);
    }
    persistSettled(fresh);
    return { sent, serverSeq: Number.isFinite(serverSeq) ? serverSeq : null };
  }

  /**
   * 丢弃（服务端明确拒绝的那些，例如 400/413：重试多少次都不会成功）。
   * @param {string[]} ids - 事件 id。
   * @param {string} [reason] - 原因（只进日志，不进文件）。
   * @returns {{dropped: number}} 结果。
   */
  function drop(ids, reason = '') {
    const list = Array.isArray(ids) ? ids : [];
    const settled = loadSettled();
    const fresh = [];
    let dropped = 0;
    for (const id of list) {
      if (typeof id !== 'string' || !id) continue;
      dropped += 1;
      if (settled.has(id)) continue;
      settled.add(id);
      fresh.push(id);
    }
    persistSettled(fresh);
    if (dropped > 0) logger.warn(`发件箱丢弃 ${dropped} 条事件${reason ? `：${reason}` : ''}`);
    return { dropped };
  }

  /**
   * 压缩：把已发送/已过期的条目从文件里去掉（原子重写）。
   *
   * 只在条目确实发生变化时才重写 —— 否则每次心跳都重写一遍整个发件箱毫无意义。
   * @param {{now?: Date}} [opts] - 参考时间。
   * @returns {{removed: number, kept: number}} 结果。
   */
  function prune(opts = {}) {
    const now = opts.now instanceof Date ? opts.now : clock();
    const cutoff = now.getTime() - maxAgeDays * 24 * 3600 * 1000;
    let all = [];
    try {
      all = readAll().items;
    } catch {
      all = [];
    }
    // 拷一份再动：readAll() 返回的是**缓存里的那个数组**，直接 shift 会把缓存本身改掉
    //（下一次 pending 就会看到被淘汰过的残留状态）。
    const kept = [];
    let removed = 0;
    for (const item of [...all]) {
      const id = typeof item.id === 'string' ? item.id : '';
      const at = Date.parse(String(item.at ?? ''));
      const tooOld = Number.isFinite(at) && at < cutoff;
      if (!id || loadSettled().has(id) || tooOld) {
        removed += 1;
        continue;
      }
      kept.push(item);
    }
    // 条数上限：淘汰到 maxItems 以内，从最老的（= 文件里排在最前的）开始。
    // 同步端点长期不可用时，发件箱不能无限长 —— 留太多等于没留。
    let overflow = Math.max(0, kept.length - maxItems);
    while (overflow > 0 && kept.length > 0) {
      kept.shift();
      overflow -= 1;
      removed += 1;
    }
    if (removed > 0) {
      try {
        fs.mkdirSync(syncDir, { recursive: true });
        const tmp = path.join(syncDir, `.outbox.${process.pid}.${Date.now()}.tmp`);
        fs.writeFileSync(tmp, kept.map((item) => `${JSON.stringify(item)}\n`).join(''), 'utf8');
        fs.renameSync(tmp, file);
        // 出队记录一起重写：只留还留在发件箱里的那些，文件不会随历史无限增长。
        const keepIds = new Set(kept.map((item) => item.id));
        const settledTmp = path.join(syncDir, `.settled.${process.pid}.${Date.now()}.tmp`);
        const survivors = [...loadSettled()].filter((id) => keepIds.has(id));
        fs.writeFileSync(settledTmp, survivors.map((id) => `${id}\n`).join(''), 'utf8');
        fs.renameSync(settledTmp, settledFile);
        settledLoaded = new Set(survivors);
        cache = null;
        cacheKey = '';
      } catch (cause) {
        logger.warn(`发件箱压缩失败：${cause instanceof Error ? cause.message : cause}`);
        return { removed: 0, kept: all.length };
      }
    }
    return { removed, kept: kept.length };
  }

  /**
   * 发件箱统计（给 /sync/status 与 /health 用）。只做盘点，不触发同步。
   * @returns {{pending: number, total: number, bytes: number, oldestAt: string|null, newestAt: string|null, badLines: number}} 统计。
   */
  function status() {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      size = 0;
    }
    const read = readAll();
    let oldestAt = null;
    let newestAt = null;
    for (const item of read.items) {
      const at = typeof item.at === 'string' ? item.at : null;
      if (!at) continue;
      if (!oldestAt || at < oldestAt) oldestAt = at;
      if (!newestAt || at > newestAt) newestAt = at;
    }
    return {
      pending: pending({ limit: Number.MAX_SAFE_INTEGER }).length,
      total: read.items.length,
      bytes: size,
      oldestAt,
      newestAt,
      badLines: read.badLines,
    };
  }

  return {
    dir: syncDir,
    file,
    append,
    appendMany,
    pending,
    markSent,
    drop,
    prune,
    status,
    /** 测试与热切换用：丢掉内存里的出队记录与读缓存（不删文件）。 */
    reset() {
      settledLoaded = null;
      cache = null;
      cacheKey = '';
    },
    get maxItems() {
      return maxItems;
    },
    get maxAgeDays() {
      return maxAgeDays;
    },
  };
}
