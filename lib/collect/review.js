/**
 * 浏览器复盘采集器（v0.19.0）：按「平台 + 时间段」只读抓取已回复会话。
 *
 * 它只认 **适配器契约**，不认识任何平台选择器：
 *   adapter.review = { supported: true, verified, note }
 *   adapter.listReviewSources()                       -> 店铺/来源列表（默认回落 listStores）
 *   adapter.prepareReviewSource(store, { from, to })  -> 打开浏览器并进到「历史消息」入口
 *   adapter.listReviewConversations(store, {from,to,max}) -> { items, truncated? }
 *   adapter.readReviewConversation(store, item)       -> thread（含 in/out 消息与时间）
 *   adapter.closeSource(store)                         -> 可选，closeAfter 时调用
 *
 * 三条硬约束：
 *   1. **只读**：这个文件里没有任何发送/归档/删除动作，页面动作全部交给适配器；
 *   2. **串行**：紫鸟浏览器是共享资源，逐平台、逐店、逐会话跑，不并发；
 *   3. **原文不落盘**：cases 只在内存里交给调用方（学习层）蒸馏，落盘的只有摘要。
 *
 * 进度通过 status() 实时暴露（run 里逐店状态 + 计数），跑完落 stateFile 供重启后回看。
 *
 * @module dsh-customer-service-plugin/lib/collect/review
 */

import fs from 'node:fs';
import path from 'node:path';

/** 一天的毫秒数。 */
const DAY_MS = 86_400_000;
/** 单会话消息上限（够覆盖一周的来回；再多只会放大内存）。 */
const MAX_MESSAGES_PER_CASE = 40;
/** 一次 run 最多保留多少条会话（再多的样本对蒸馏没有新增信息）。 */
const MAX_CASES_PER_RUN = 2000;
/** 落盘摘要上限（字节）：只存计数与错误，不存正文。 */
const MAX_SUMMARY_BYTES = 24 * 1024;

/**
 * 在指定时区取 YYYY-MM-DD。
 * @param {Date} date - 时刻。
 * @param {string} timezone - IANA 时区。
 * @returns {string} 日期键。
 */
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

/** 两个日期键相差的天数（b - a）。 */
function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);
}

/** 日期键加减天数。 */
function addDays(dateKey, delta) {
  return new Date(Date.parse(dateKey) + delta * DAY_MS).toISOString().slice(0, 10);
}

/** 日期键 → ISO 周（如 2026-W45）。 */
function isoWeekOf(dateKey) {
  const date = new Date(String(dateKey) + 'T00:00:00Z');
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((date.getTime() - yearStart.getTime()) / DAY_MS / 7 + 1 / 7);
  return date.getUTCFullYear() + '-W' + String(week).padStart(2, '0');
}

/** 解析 ISO 周（2026-W45）→ 该周周一日期键；非法返回 null。 */
function mondayOfIsoWeek(weekKey) {
  const match = /^(\d{4})-W(\d{2})$/.exec(String(weekKey ?? '').trim().toUpperCase());
  if (!match) return null;
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (!Number.isInteger(year) || week < 1 || week > 53) return null;
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const mondayOfWeek1 = new Date(jan4.getTime() - (jan4Day - 1) * DAY_MS);
  const target = new Date(mondayOfWeek1.getTime() + (week - 1) * 7 * DAY_MS);
  const key = target.toISOString().slice(0, 10);
  return isoWeekOf(key) === String(weekKey).trim().toUpperCase() ? key : null;
}

/** 原子写 JSON（目录不存在就建）。 */
function writeJsonAtomic(file, value) {
  const folder = path.dirname(file);
  fs.mkdirSync(folder, { recursive: true });
  const tmp = path.join(folder, '.' + path.basename(file) + '.' + process.pid + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/** 读 JSON；坏文件返回 null。 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 把错误收敛成 {kind, message}（不带堆栈，能进摘要、能显示）。 */
function errorOf(cause) {
  return {
    kind: typeof cause?.kind === 'string' && cause.kind ? cause.kind : 'error',
    message: (cause instanceof Error ? cause.message : String(cause ?? '未知错误')).slice(0, 300),
  };
}

/** 数字收敛。 */
function intIn(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

/** 会话里一条消息的日期解析结果（适配器可给 dateKey 或 date）。 */
function messageDateKey(message) {
  if (typeof message?.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(message.dateKey)) {
    return message.dateKey;
  }
  if (typeof message?.date === 'string') {
    const parsed = Date.parse(message.date);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

/**
 * 把适配器读到的 thread 收敛成「学习层可消费」的 case（内存对象，不落盘原文）。
 *
 * 窗口过滤的口径（真机校准结论）：
 *   - 列表日期只有「最后活动日」；买家可能在窗口后又追问过，所以**列表日期 ≥ from 的会话全部读**；
 *   - 读回来后再按**每条消息的日期**过滤：窗口内消息全留；
 *   - 额外保留窗口前的**最后一条买家消息**做意图上下文（它对蒸馏没有污染：口吻只学我方消息）；
 *   - 只保留「窗口内至少一条 in + 一条 out」的会话 —— 没有我方回复的会话学不到东西。
 * @param {object} adapter - 平台适配器（只用来取 caseId）。
 * @param {object} store - 店铺。
 * @param {object} thread - 适配器读到的会话。
 * @param {{from:string, to:string, platform:string}} ctx - 窗口与平台。
 * @returns {object|null} case；不满足条件返回 null。
 */
export function normalizeCase(adapter, store, thread, ctx) {
  if (!thread || typeof thread !== 'object') return null;
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  const inWindow = [];
  let lastInboundBefore = null;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const dir = message.dir === 'in' || message.dir === 'out' ? message.dir : 'unknown';
    if (dir === 'unknown') continue;
    const body = typeof message.body === 'string' ? message.body : '';
    if (!body.trim()) continue;
    const dateKey = messageDateKey(message);
    const entry = {
      dir,
      date: typeof message.date === 'string' ? message.date : null,
      dateKey,
      body,
    };
    if (!dateKey) continue; // 没有日期的消息不参与学习：宁可少一条，不能把别的周算进来
    if (dateKey >= ctx.from && dateKey <= ctx.to) inWindow.push(entry);
    else if (dir === 'in' && dateKey < ctx.from) lastInboundBefore = entry;
  }
  const inbound = inWindow.filter((message) => message.dir === 'in');
  const outbound = inWindow.filter((message) => message.dir === 'out');
  if (inbound.length === 0 || outbound.length === 0) return null;
  const merged = lastInboundBefore ? [lastInboundBefore, ...inWindow] : inWindow;
  // 太长时保留最后 MAX_MESSAGES_PER_CASE 条（一周的来回足够；更早的上下文对生成没帮助）。
  const kept = merged.length > MAX_MESSAGES_PER_CASE ? merged.slice(merged.length - MAX_MESSAGES_PER_CASE) : merged;
  return {
    platform: ctx.platform,
    storeId: typeof store?.storeId === 'string' ? store.storeId : '',
    storeName: typeof store?.storeName === 'string' ? store.storeName : '',
    caseId: String(
      thread.caseId
      ?? adapter?.review?.caseIdOf?.(thread)
      ?? adapter?.conversationId?.(thread)
      ?? '',
    ),
    url: typeof thread.url === 'string' ? thread.url : '',
    buyer: typeof thread.buyer === 'string' ? thread.buyer : '',
    country: typeof thread.country === 'string' ? thread.country : '',
    subject: typeof thread.subject === 'string' ? thread.subject : '',
    orderId: typeof thread.orderId === 'string' ? thread.orderId : '',
    // 窗口内的全部消息（含窗口前最后一条买家消息作上下文）。
    messages: kept,
    // 调用方可以据此判断「这条 case 在窗口内到底有多少我方的回复」。
    replies: outbound.length,
  };
}

/**
 * 建一个浏览器复盘采集器。
 * @param {{adapters:Record<string,object>, settings?:object, logger?:object, clock?:() => Date, stateFile?:string}} options - 依赖。
 * @returns {object} 采集器。
 */
export function createReviewCollector(options = {}) {
  const adapters = options.adapters && typeof options.adapters === 'object' ? options.adapters : {};
  const settings = options.settings && typeof options.settings === 'object' ? options.settings : {};
  const logger = options.logger ?? { info() {}, warn() {} };
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const stateFile = typeof options.stateFile === 'string' && options.stateFile ? path.resolve(options.stateFile) : null;
  const timezone = typeof settings.timezone === 'string' && settings.timezone.trim()
    ? settings.timezone.trim()
    : 'Asia/Shanghai';

  /** 正在跑的那次 run（含 cases；只在内存）。没有就是 null。 */
  let active = null;
  /** 互斥标记。 */
  let running = false;

  /** 记一条日志。 */
  function log(level, message) {
    try {
      if (level === 'warn') logger.warn?.('[browser-review] ' + message);
      else logger.info?.('[browser-review] ' + message);
    } catch {
      /* 日志失败不影响采集 */
    }
  }

  /**
   * 解析窗口：from/to 优先，其次 ISO 周，最后最近 N 天。结束日不超过今天。
   * @param {object} opts - run 入参。
   * @returns {{from:string,to:string,days:number,week:string}} 窗口。
   */
  function resolveWindow(opts) {
    const today = dateKeyInTz(clock(), timezone);
    const isDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
    if (isDate(opts.from)) {
      const from = opts.from.trim();
      const to = isDate(opts.to) ? opts.to.trim() : today;
      const days = daysBetween(from, to) + 1;
      return { from, to, days: Math.max(1, days), week: isoWeekOf(to) };
    }
    if (typeof opts.week === 'string' && opts.week.trim()) {
      const monday = mondayOfIsoWeek(opts.week);
      if (monday) {
        const sunday = addDays(monday, 6);
        const to = sunday > today ? today : sunday;
        return {
          from: monday,
          to,
          days: Math.max(1, daysBetween(monday, to) + 1),
          week: String(opts.week).trim().toUpperCase(),
        };
      }
    }
    const days = intIn(opts.windowDays, 7, 1, 90);
    const to = today;
    const from = addDays(to, -(days - 1));
    return { from, to, days, week: isoWeekOf(to) };
  }

  /** 摘要落盘（失败只 warn；≤24KB）。 */
  function persist(run) {
    if (!stateFile) return;
    try {
      const summary = summarize(run, false);
      let bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
      if (bytes > MAX_SUMMARY_BYTES) {
        summary.stores = summary.stores.slice(0, 50);
        bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
        if (bytes > MAX_SUMMARY_BYTES) {
          summary.stores = summary.stores.slice(0, 20);
        }
      }
      writeJsonAtomic(stateFile, summary);
    } catch (cause) {
      log('warn', '摘要落盘失败：' + (cause instanceof Error ? cause.message : cause));
    }
  }

  /** run → 对外摘要（去掉 cases 原文）。 */
  function summarize(run, includeCases) {
    const summary = {
      version: 1,
      runId: run.runId,
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs,
      window: run.window,
      platforms: run.platforms,
      stores: run.stores.map((store) => ({ ...store })),
      totals: { ...run.totals },
      cancelRequested: run.cancelRequested,
      error: run.error,
    };
    if (includeCases) summary.cases = run.cases;
    return summary;
  }

  /** 当前状态（给界面轮询）。 */
  function status() {
    if (!active) return { running: false, run: null };
    return { running, run: summarize(active, false) };
  }

  /** 请求取消：当前店铺/会话做完后停。 */
  function cancel() {
    if (!running || !active) return false;
    active.cancelRequested = true;
    log('info', '收到取消请求：当前会话读完就停');
    return true;
  }

  /** 最近一次落盘摘要。 */
  function getLast() {
    if (!stateFile) return null;
    const parsed = readJson(stateFile);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  }

  /**
   * 跑一次采集。
   *
   * **永远不抛**：内部错误收敛成 status='failed' + error，已经抓到的 cases 仍然返回。
   * @param {object} [opts] - {platforms, from, to, week, windowDays, stores, maxStores, maxPerStore, closeAfter}。
   * @returns {Promise<object>} {runId,status,...,cases}。
   */
  async function run(opts = {}) {
    const input = opts && typeof opts === 'object' ? opts : {};
    if (running) {
      return {
        runId: 'rb_busy',
        status: 'failed',
        error: { kind: 'busy', message: '上一次浏览器复盘还在跑' },
        cases: [],
        stores: [],
        totals: {},
        platforms: [],
        window: null,
        startedAt: clock().toISOString(),
        finishedAt: clock().toISOString(),
        durationMs: 0,
        cancelRequested: false,
      };
    }
    running = true;
    const startedAt = clock();
    const runState = {
      runId: 'rb_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      status: 'running',
      startedAt: startedAt.toISOString(),
      finishedAt: null,
      durationMs: 0,
      window: null,
      platforms: [],
      stores: [],
      totals: {
        stores: 0,
        storesOk: 0,
        storesFailed: 0,
        storesSkipped: 0,
        conversations: 0,
        replies: 0,
        cases: 0,
        skippedNoReply: 0,
        skippedErrors: 0,
        truncated: 0,
      },
      cancelRequested: false,
      error: null,
      cases: [],
    };
    active = runState;
    try {
      const window = resolveWindow(input);
      runState.window = { ...window, timezone };
      const supported = Object.entries(adapters).filter(([, adapter]) => adapter?.review?.supported === true);
      const requested = (Array.isArray(input.platforms) && input.platforms.length > 0
        ? input.platforms
        : supported.map(([id]) => id))
        .filter((id) => typeof id === 'string' && id.trim() !== '')
        .map((id) => id.trim().toLowerCase());
      const platforms = [...new Set(requested)].filter((id) => supported.some(([key]) => key === id));
      runState.platforms = platforms;
      if (platforms.length === 0) {
        runState.status = 'failed';
        runState.error = {
          kind: 'no_platform',
          message: '没有可用的按周抓取平台：当前只支持 ' + (supported.map(([id]) => id).join(' / ') || '（无）'),
        };
        return finish(runState, startedAt);
      }

      const maxStores = intIn(input.maxStores, 0, 0, 500);
      const maxPerStore = intIn(input.maxPerStore, 50, 1, 200);
      const storeFilter = Array.isArray(input.stores)
        ? input.stores.map((value) => String(value).trim().toLowerCase()).filter(Boolean)
        : [];
      const closeAfter = input.closeAfter === true;

      for (const platform of platforms) {
        if (runState.cancelRequested) break;
        const adapter = adapters[platform];
        let sources = [];
        try {
          const listed = typeof adapter.listReviewSources === 'function'
            ? await adapter.listReviewSources()
            : await adapter.listStores();
          sources = Array.isArray(listed) ? listed : [];
        } catch (cause) {
          log('warn', platform + ' 取店铺列表失败：' + errorOf(cause).message);
          runState.totals.storesFailed += 1;
          runState.stores.push({
            platform,
            storeId: '',
            storeName: '（店铺列表失败）',
            status: 'failed',
            phase: 'listing',
            conversations: 0,
            replies: 0,
            samples: 0,
            error: errorOf(cause),
            note: null,
            durationMs: 0,
          });
          continue;
        }
        if (storeFilter.length > 0) {
          const wanted = new Set(storeFilter);
          sources = sources.filter((store) => wanted.has(String(store.storeId).toLowerCase())
            || wanted.has(String(store.storeName).toLowerCase()));
        }
        if (maxStores > 0) {
          const remaining = maxStores - runState.totals.stores;
          if (remaining <= 0) break;
          sources = sources.slice(0, remaining);
        }
        for (const store of sources) {
          if (runState.cancelRequested) break;
          await collectStore(runState, platform, adapter, store, {
            window,
            maxPerStore,
            closeAfter,
            maxCases: MAX_CASES_PER_RUN,
          });
        }
      }

      runState.status = runState.cancelRequested ? 'partial' : runState.error ? 'partial' : 'ok';
      if (runState.totals.storesFailed > 0 && runState.status === 'ok') runState.status = 'partial';
    } catch (cause) {
      runState.status = 'failed';
      runState.error = errorOf(cause);
      log('warn', '采集失败：' + runState.error.message);
    }
    return finish(runState, startedAt);
  }

  /** 收尾：算耗时、落盘、清 running。 */
  function finish(runState, startedAt) {
    runState.finishedAt = clock().toISOString();
    runState.durationMs = startedAt ? Math.max(0, clock().getTime() - startedAt.getTime()) : 0;
    running = false;
    if (runState.status === 'running') runState.status = 'ok';
    persist(runState);
    const summary = summarize(runState, true);
    active = null;
    return summary;
  }

  /**
   * 采集一家店。
   * @param {object} runState - run 状态。
   * @param {string} platform - 平台 id。
   * @param {object} adapter - 适配器。
   * @param {object} store - 店铺。
   * @param {{window:object,maxPerStore:number,closeAfter:boolean,maxCases:number}} opts - 选项。
   * @returns {Promise<void>} 完成。
   */
  async function collectStore(runState, platform, adapter, store, opts) {
    const startedAt = clock();
    const entry = {
      platform,
      storeId: typeof store?.storeId === 'string' ? store.storeId : '',
      storeName: typeof store?.storeName === 'string' ? store.storeName : '',
      status: 'running',
      phase: 'opening',
      conversations: 0,
      replies: 0,
      samples: 0,
      error: null,
      note: null,
      durationMs: 0,
    };
    runState.stores.push(entry);
    runState.totals.stores += 1;
    log('info', platform + ' / ' + entry.storeName + '：开始读取 ' + opts.window.from + ' ~ ' + opts.window.to);
    try {
      await adapter.prepareReviewSource(store, { from: opts.window.from, to: opts.window.to });
      entry.phase = 'listing';
      const listed = await adapter.listReviewConversations(store, {
        from: opts.window.from,
        to: opts.window.to,
        max: opts.maxPerStore,
      });
      const items = Array.isArray(listed?.items) ? listed.items.slice(0, opts.maxPerStore) : [];
      entry.conversations = items.length;
      runState.totals.conversations += items.length;
      if (listed?.truncated === true) runState.totals.truncated += 1;
      entry.phase = 'reading';
      for (const item of items) {
        if (runState.cancelRequested) break;
        if (runState.cases.length >= opts.maxCases) {
          runState.totals.truncated += 1;
          break;
        }
        try {
          const thread = await adapter.readReviewConversation(store, item);
          const itemCase = normalizeCase(adapter, store, thread, {
            from: opts.window.from,
            to: opts.window.to,
            platform,
          });
          if (!itemCase) {
            runState.totals.skippedNoReply += 1;
            continue;
          }
          runState.cases.push(itemCase);
          runState.totals.cases += 1;
          runState.totals.replies += itemCase.replies;
          entry.replies += itemCase.replies;
          entry.samples += 1;
        } catch (cause) {
          runState.totals.skippedErrors += 1;
          entry.note = '有会话读取失败：' + errorOf(cause).message;
          log('warn', entry.storeName + ' 有一条会话读取失败，已跳过：' + errorOf(cause).message);
        }
      }
      entry.status = 'ok';
      entry.phase = 'done';
      runState.totals.storesOk += 1;
    } catch (cause) {
      entry.status = 'failed';
      entry.error = errorOf(cause);
      entry.phase = 'done';
      runState.totals.storesFailed += 1;
      log('warn', entry.storeName + ' 采集失败：' + entry.error.message);
    } finally {
      if (opts.closeAfter && typeof adapter.closeSource === 'function') {
        try {
          await adapter.closeSource(store);
        } catch (cause) {
          log('warn', entry.storeName + ' 关闭店铺失败（忽略）：' + errorOf(cause).message);
        }
      }
      entry.durationMs = Math.max(0, clock().getTime() - startedAt.getTime());
      // 逐店完成就落一次盘：跑 8 家店要几分钟，中途进程被杀也能看到跑到哪了。
      persist(runState);
    }
  }

  return { run, status, cancel, getLast, resolveWindow };
}
