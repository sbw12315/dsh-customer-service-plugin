/**
 * 同步编排层：把本机的「客服事件 + 客服用量」增量发到服务端，给多端看板用。
 *
 * 这一层几乎所有的设计都从下面四条推出来：
 *
 * 1. 同步是附加能力，不是主链路。
 *    它失败（断网、服务端 5xx、令牌过期）唯一允许的后果是「看板上这几天少一块数据」。
 *    所以这一层对外只有一句话：任何异常都不往外抛，只落当天审计 + 记进状态里给界面看。
 *    巡逻、草稿、工单一秒都不该等它 —— signal() 只做一次内存标记和一行追写。
 *
 * 2. 只同步「元数据」，不同步「内容」。
 *    主题、买家名、正文、邮箱地址、令牌原文一律不进事件。事件里只有类型、计数、
 *    状态跃迁、平台/渠道 id 这类能回答「这台机器今天干了多少活」的东西。
 *    这条线由 payload 白名单（PAYLOAD_FIELDS）实现，也被测试逐字段锁住。
 *
 * 3. 发件箱是唯一的事实源，发出去才算成功。
 *    先落盘再发送（outbox 模式）：进程被 kill、断电、宿主崩溃，事件都还在。
 *    服务端确认 2xx 才 markSent —— 在发出之前就删掉，正是「同步偶发丢数据」的经典写法。
 *
 * 4. 重试要退避，而不是「每分钟硬撞一次」。
 *    429 / 5xx / 网络错误 → 30s → 60s → 5m → 30m（封顶），成功一次就归零。
 *    401 → 立刻停用同步（令牌失效不是靠重试能解决的）；400/413 → 丢掉这一批
 *    （重发多少次都是同一个错，留着它只会把后面的正常事件一起堵死）。
 *
 * 心跳的写法与 lib/auto-patrol.js 一致：60s 的 setInterval + unref + stop() 清理，
 * 卸载由 ctx.on('dispose') 调 stop()（接线在 lib/index.js）。
 *
 * @module dsh-customer-service-plugin/lib/sync
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getIdentity } from './identity.js';
import { diffUsage, USAGE_THRESHOLD, worthReporting } from './store/sync-usage.js';

/** 心跳间隔：每分钟看一眼（与定时巡检同一个节奏）。 */
export const TICK_MS = 60_000;
/** 单批最多事件条数。 */
export const MAX_BATCH_ITEMS = 500;
/** 单批最多字节数（服务端 413 的那条线）。 */
export const MAX_BATCH_BYTES = 256 * 1024;
/** 单次请求超时：超过就当中断（按网络失败处理，走退避）。 */
export const REQUEST_TIMEOUT_MS = 15_000;
/** 退避阶梯（毫秒）：30s → 60s → 5m → 30m，之后一直是 30m。 */
export const BACKOFF_MS = Object.freeze([30_000, 60_000, 300_000, 1_800_000]);
/** 同步协议版本（服务端据此决定怎么解析请求体）。 */
export const PROTOCOL_VERSION = 1;
/** 上报接口的路径（拼在 settings.sync.baseUrl 后面）。 */
export const INGEST_PATH = '/api/internal/cs-usage/ingest';
/** 用量相对阈值（<5%）：与 sync-usage 里那份同一个约定。 */
export const USAGE_RATIO = USAGE_THRESHOLD.ratio;
/** 用量绝对阈值：变化 < 1000 token 一律跳过（两道阈值都低于才算「不值得上报」）。 */
export const USAGE_MIN_TOKENS = 1000;

/**
 * 事件类型 → 隐私分级。不在表里的类型一律拒收：
 * 将来有人加了新类型却忘了定级时，宁可这条不发，也不要发一条没人审核过内容的事件。
 */
export const PRIVACY_CLASS = Object.freeze({
  draft_created: 'business_action',
  draft_status: 'business_action',
  ticket_created: 'business_action',
  ticket_status: 'business_action',
  patrol_start: 'business_action',
  patrol_finish: 'business_action',
  settings_changed: 'business_action',
  console_open: 'business_action',
  usage_delta: 'usage',
  heartbeat: 'telemetry',
});

/** 业务动作：这几类「立即入发件箱」—— 人在界面上点的每一下都该在下一拍就发走。 */
export const BUSINESS_TYPES = Object.freeze(
  Object.keys(PRIVACY_CLASS).filter((type) => PRIVACY_CLASS[type] === 'business_action'),
);

/**
 * 事件负载的白名单字段（按类型）。
 *
 * 这是「不同步正文」这条线的唯一实现：payload 只能从这张表里挑字段。
 * 调用方传进来的主题、买家名、正文、邮件地址就算混在 detail 里，也不会被写进事件。
 * 值另有类型与长度限制（见 pickPayload），防止有人把一段正文塞进一个 id 字段。
 */
export const PAYLOAD_FIELDS = Object.freeze({
  draft_created: ['draftId', 'channel', 'platform', 'intent', 'status', 'needsHuman', 'length', 'runId'],
  draft_status: ['draftId', 'platform', 'status', 'from', 'edited', 'length'],
  ticket_created: ['ticketId', 'channel', 'kind', 'status'],
  ticket_status: ['ticketId', 'channel', 'status', 'from', 'assignee'],
  patrol_start: ['runId', 'channels', 'sources', 'maxPerStore', 'maxStores'],
  patrol_finish: ['runId', 'status', 'sourcesTotal', 'sourcesDone', 'sourcesSkippedAuth', 'draftsCreated'],
  settings_changed: ['changed', 'dataDirChanged', 'timezone', 'slaHours', 'auditDays', 'syncFields'],
  console_open: ['version', 'page'],
  usage_delta: ['windowDays', 'sessionCount'],
  heartbeat: ['uptimeSec', 'pending'],
});

/** 单个字符串字段的长度上限（id 类字段）。 */
const MAX_STRING_FIELD = 64;
/** 数组字段最多保留多少项。 */
const MAX_ARRAY_FIELD = 16;

/**
 * 一个合法的同步端点是 http(s) 地址。
 * @param {unknown} value - 原始值。
 * @returns {boolean} 是否合法。
 */
export function isSyncEndpoint(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^https?:\/\/[^\s/]+/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 把 baseUrl 拼成完整的上报地址（允许端点带子路径，例如 https://x.com/cs）。
 * @param {string} baseUrl - 同步端点。
 * @returns {string} 完整地址。
 */
export function ingestUrl(baseUrl) {
  return String(baseUrl ?? '').replace(/\/+$/, '') + INGEST_PATH;
}

/**
 * 按 baseUrl 的问题给出**设置页可以直接显示**的错误文案。
 *
 * 「同步没开」和「同步开了但没配好」是两件事，用户要做的事也不同，所以文案必须分开说，
 * 而且要说清楚去哪里改 —— 只说「配置错误」等于什么都没说。
 * @param {string} baseUrl - 规范化后的 baseUrl（空串 = 没配）。
 * @returns {{code: string, message: string, hint: string}|null} 问题；没问题返回 null。
 */
export function baseUrlProblem(baseUrl) {
  if (!baseUrl) {
    return {
      code: 'no-base-url',
      message: '同步已开启，但还没填写服务端地址',
      hint: '在「设置 → 身份与同步」里填入服务端地址（例如 https://example.com），然后保存',
    };
  }
  if (!isSyncEndpoint(baseUrl)) {
    return {
      code: 'bad-base-url',
      message: '同步服务端地址无效：' + baseUrl,
      hint: '地址必须以 http:// 或 https:// 开头，例如 https://example.com；请到「设置 → 身份与同步」改正',
    };
  }
  return null;
}

/**
 * 业务事件的类型映射 —— 审计事件 / 巡逻事件 → 同步事件类型。
 *
 * 两种输入都收：
 *   - 已经定好类型的同步事件（带 type）→ 原样用（再校验一遍它在 PRIVACY_CLASS 里）；
 *   - 审计/巡逻事件（kind + name + detail）→ 按这张表翻译。
 * 为什么允许「审计事件直接喂进来」：signal 的调用点遍布路由与巡逻链路，让每个调用点
 * 各写一份「翻译成同步事件」的代码，迟早会出现两种口径。翻译集中在这里，只有一份。
 * @param {unknown} kind - 审计事件的 kind。
 * @param {unknown} name - 审计事件的 name。
 * @param {object} detail - 审计事件的 detail。
 * @returns {string|null} 同步事件类型。
 */
export function typeFromCall(kind, name, detail) {
  const text = (String(name ?? '') + ' ' + String(detail?.action ?? '') + ' ' + String(detail?.status ?? '')).toLowerCase();
  switch (kind) {
    case 'draft':
      if (/(filled|approved|discarded|updated|deleted|status)/.test(text)) return 'draft_status';
      if (text.includes('created')) return 'draft_created';
      // 没写 action 的 draft 事件：新建与改状态各占一半，按「新建」报不会让看板少算一条草稿。
      return text.trim() ? 'draft_status' : 'draft_created';
    case 'ticket':
      return detail?.action === 'created' ? 'ticket_created' : 'ticket_status';
    case 'patrol':
      if (/(stop|skip)/.test(text)) return 'patrol_finish';
      if (/start/.test(text)) return 'patrol_start';
      if (/(run|finish|done|failed)/.test(text)) return 'patrol_finish';
      return null;
    case 'settings':
      return 'settings_changed';
    default:
      return null;
  }
}

/**
 * 从原始事件里挑出白名单负载。
 *
 * 数字与布尔原样留；字符串去空白后限长；数组只留短标量且限项；其余一律丢掉。
 * @param {string} type - 事件类型。
 * @param {object} source - 原始 detail（或整条事件）。
 * @returns {object} 过滤后的负载。
 */
export function pickPayload(type, source) {
  const input = source && typeof source === 'object' ? source : {};
  // 用量是**机器生成的结构化数字**（来自 usage-bridge + diffUsage 的高水位差分），
  // 没有「用户内容」可言，而它的形状（sessions → day → 四个桶）是协议的一部分、
  // 不能用下标字段的白名单去筛 —— 白名单会把 totals 整个筛掉，用量就永远发不出去。
  // 所以这两类走「整块透传」（类型只有数字/字符串这两种来源，不是人的输入）。
  if (type === 'usage_delta') {
    return input.totals && typeof input.totals === 'object'
      ? { windowDays: Number.isFinite(input.windowDays) ? input.windowDays : 7, sessionCount: Number.isFinite(input.sessionCount) ? input.sessionCount : 0, totals: input.totals }
      : pickPayloadByFields('usage_delta', input);
  }
  return pickPayloadByFields(type, input);
}

/**
 * 按白名单字段挑负载（业务事件与心跳走这一条）。
 * @param {string} type - 事件类型。
 * @param {object} input - 原始 detail。
 * @returns {object} 过滤后的负载。
 */
function pickPayloadByFields(type, input) {
  const fields = PAYLOAD_FIELDS[type] ?? [];
  const payload = {};
  for (const key of fields) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const value = input[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      payload[key] = value;
    } else if (typeof value === 'boolean') {
      payload[key] = value;
    } else if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) payload[key] = trimmed.slice(0, MAX_STRING_FIELD);
    } else if (Array.isArray(value)) {
      const list = value
        .map((item) => (typeof item === 'string' ? item.trim().slice(0, MAX_STRING_FIELD) : item))
        .filter((item) => typeof item === 'string' || typeof item === 'number')
        .slice(0, MAX_ARRAY_FIELD);
      if (list.length > 0) payload[key] = list;
    }
  }
  return payload;
}

/** Base32 字母表里 ULID 用的那 32 个（Crockford，去掉 I/L/O/U）。 */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * 生成 ULID（26 位，字典序 = 时间序）。
 *
 * 自己实现而不是引依赖：只有这十几行，而多一个运行时依赖就是这个插件多一处装不上的风险。
 * @param {Date} [now] - 时间。
 * @returns {string} 26 位 ULID。
 */
export function nextUlid(now = new Date()) {
  let time = Math.max(0, Math.floor(now.getTime()));
  let prefix = '';
  for (let i = 0; i < 10; i += 1) {
    prefix = CROCKFORD[time % 32] + prefix;
    time = Math.floor(time / 32);
  }
  const bytes = crypto.randomBytes(16);
  let random = '';
  for (let i = 0; i < 16; i += 1) random += CROCKFORD[bytes[i] % 32];
  return prefix + random;
}

/**
 * 事件发生的「业务日」（按 settings.timezone 判，不是按宿主本地时区）。
 *
 * 看板按天聚合，而这个「天」必须是业务上的天：上海时间 00:30 发生的事该记在当天，
 * 而不是 UTC 的昨天。时区名非法时退回系统时区，绝不抛。
 * @param {Date} date - 时刻。
 * @param {string} timeZone - IANA 时区名。
 * @returns {string} YYYY-MM-DD。
 */
export function dayKeyOf(date, timeZone) {
  const options = { year: 'numeric', month: '2-digit', day: '2-digit' };
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-CA', { ...options, timeZone }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat('en-CA', options).formatToParts(date);
  }
  const pick = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return pick('year') + '-' + pick('month') + '-' + pick('day');
}

/**
 * 建一个同步编排器。
 *
 * 依赖全部**现读**（settings / syncStore / readUsage 都是活引用或函数）：
 * 改完设置下一拍就生效，不需要重建同步层 —— 与定时巡检同一个约定。
 * @param {object} runtime - 运行时状态（ctx / settings / dataDir / logger / syncStore / audit / readUsage / fetch）。
 * @returns {object} 编排器：{ start, stop, tick, status, signal, now, flush }。
 */
export function createSync(runtime) {
  const logger = runtime.logger ?? { info: () => {}, warn: () => {} };
  const settings = runtime.settings ?? {};
  // fetch 由调用方注入（测试注入假 fetch；生产兜到全局 fetch）。刻意不在模块里绑死：
  // 测试要能一行换掉，实现也要保持最小。
  const doFetch = typeof runtime.fetch === 'function' ? runtime.fetch : globalThis.fetch?.bind(globalThis);
  const audit = runtime.audit ?? null;
  const clock = typeof runtime.clock === 'function' ? runtime.clock : () => new Date();
  // 定时器也和 fetch / clock 一样可以注入：心跳的测试不该真的等一分钟，
  // 也不该靠替换全局 setInterval 去证明「stop 之后不再跑」（那样测的是别人的代码）。
  const setTimer = typeof runtime.setIntervalImpl === 'function' ? runtime.setIntervalImpl : setInterval;
  const clearTimer = typeof runtime.clearIntervalImpl === 'function' ? runtime.clearIntervalImpl : clearInterval;
  const tickMs = Number.isFinite(runtime.tickMs) && runtime.tickMs > 0 ? runtime.tickMs : TICK_MS;
  const stateFile = runtime.stateFile
    ? path.resolve(runtime.stateFile)
    : path.join(runtime.dataDir ?? '.', 'run', 'sync-state.json');
  // 用量基线也落盘：重启后不能把已经发过的用量再发一遍（多端看板会把同一段算两遍）。
  const baselineFile = path.join(path.dirname(stateFile), 'sync-usage-baseline.json');

  /**
   * 运行态。刻意**不放进 settings**：它是「这一刻什么情况」的观测值，不是用户设置；
   * 写进 settings.json 会让每次心跳都改一次配置文件（还会触发设置热切换那一整套副作用）。
   * 只把 lastSuccessAt 这类要给体检页看的水位落盘。
   */
  const state = {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    nextAttemptAt: null,
    consecutiveFailures: 0,
    lastBatch: null,
    sentTotal: 0,
    droppedTotal: 0,
    lastSkipReason: null,
    // 内存里的「有活要干」标记：signal() 只置它再追写一行，真正的请求在 tick 里做。
    dirty: true,
    disabledReason: null,
  };

  let timer = null;
  /** 在途的 tick：不并发（心跳与手动触发撞一起时复用同一个 Promise，同一批不会被发两次）。 */
  let inflight = null;
  /** 下一次允许 tick 的时间（退避闸门）。 */
  let backoffUntil = 0;
  /** 用量基线（上次已上报的高水位）。 */
  let baseline = loadJson(baselineFile, {});
  /** 上一次已经打过日志的配置问题（同样的错不要每分钟刷一次日志）。 */
  let lastProblem = null;

  /**
   * 读一个 JSON 文件，失败返回兜底值。
   * @param {string} file - 路径。
   * @param {object} fallback - 兜底值。
   * @returns {object} 解析结果。
   */
  function loadJson(file, fallback) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * 原子写一个 JSON 文件（失败只告警）。
   * @param {string} file - 路径。
   * @param {unknown} value - 值。
   * @returns {void}
   */
  function saveJson(file, value) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file);
    } catch (cause) {
      logger.warn('同步状态落盘失败：' + (cause instanceof Error ? cause.message : cause));
    }
  }

  /** 把要给体检页看的水位落盘（只写这几项，别把瞬时状态也写进去）。 */
  function persistState() {
    saveJson(stateFile, {
      lastSuccessAt: state.lastSuccessAt,
      lastAttemptAt: state.lastAttemptAt,
      lastError: state.lastError,
    });
  }

  /** 把用量基线落盘。 */
  function persistBaseline() {
    saveJson(baselineFile, baseline);
  }

  /**
   * 读当前同步设置（现读：设置页保存后下一拍就生效）。
   * @returns {{enabled: boolean, baseUrl: string, credentialFile: string|null}} 配置。
   */
  function syncSettings() {
    const raw = settings.sync && typeof settings.sync === 'object' ? settings.sync : {};
    return {
      enabled: raw.enabled === true,
      baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '',
      credentialFile: typeof raw.credentialFile === 'string' ? raw.credentialFile : null,
    };
  }

  /** 可写的那块设置（测试里可能给一个冻结的对象）。 */
  function writableSettings() {
    return settings.sync && typeof settings.sync === 'object' ? settings.sync : null;
  }

  /**
   * 读令牌原文。**只在内存里用，绝不落日志、绝不进事件、绝不出现在 status() 里。**
   *
   * 认两种文件：纯文本（整份就是一个令牌）与 JSON { token, ... } —— 手放一个文件是
   * 最简单的绑定方式，不该强迫人手写 JSON。候选顺序：settings.sync.credentialFile（显式），
   * 然后是 dataDir/sync/credential.json（与 index.js 的绑定流程写的是同一个）。
   * @returns {string|null} 令牌原文。
   */
  function readToken() {
    const config = syncSettings();
    const candidates = [];
    if (config.credentialFile) candidates.push(path.resolve(config.credentialFile));
    if (runtime.dataDir) candidates.push(path.join(runtime.dataDir, 'sync', 'credential.json'));
    for (const file of candidates) {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const trimmed = text.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
          if (token) return token;
        } catch {
          /* 坏文件：换下一个候选 */
        }
        continue;
      }
      return trimmed.replace(/\s+/g, '');
    }
    return null;
  }

  /**
   * 记一条审计。同步自己的失败只记 code/条数，**永不记响应体全文**
   * （服务端的错误体里可能回显请求内容）。
   * @param {{ok?: boolean, code?: number, errorKind?: string|null, detail?: object|null, name?: string}} entry - 条目。
   * @returns {void}
   */
  function auditSync(entry) {
    try {
      audit?.append({
        at: clock().toISOString(),
        kind: 'sync',
        name: entry.name ?? 'ingest',
        ok: entry.ok !== false,
        code: Number.isFinite(entry.code) ? entry.code : null,
        errorKind: entry.errorKind ?? null,
        detail: entry.detail ?? null,
      });
    } catch {
      /* 审计失败不能拖垮同步 */
    }
  }

  /**
   * 进入「停用」：401 走这里。停用是**设置层的开关**，不是内存状态 ——
   * 不把 enabled 改掉，重启之后下一拍又会撞同一个 401，日志里就是每分钟一条。
   * @param {string} reason - 停用原因（给人看的一句话）。
   * @param {object} [detail] - 审计附加信息。
   * @returns {void}
   */
  function disableAndAudit(reason, detail) {
    state.disabledReason = reason;
    state.lastError = reason;
    state.nextAttemptAt = null;
    state.consecutiveFailures = 0;
    backoffUntil = 0;
    const target = writableSettings();
    if (target) {
      try {
        target.enabled = false;
        target.lastError = reason;
      } catch {
        /* 只读设置对象：下一拍会因为「开关是关的」继续跳过 */
      }
    }
    logger.warn('同步已停用：' + reason);
    auditSync({ ok: false, code: detail?.code ?? 401, errorKind: 'disabled', detail: { reason, ...detail } });
  }

  /**
   * 记下配置层面的问题：同样的错只刷一次日志，但每次都写进状态（界面要显示）。
   * @param {{code: string, message: string, hint: string}} problem - 问题。
   * @returns {void}
   */
  function noteProblem(problem) {
    state.lastSkipReason = problem.code + ': ' + problem.message;
    const key = problem.code + '|' + problem.message;
    if (lastProblem !== key) {
      lastProblem = key;
      logger.warn('同步跳过：' + problem.message);
      auditSync({ ok: false, errorKind: problem.code, detail: { reason: problem.message, hint: problem.hint } });
    }
  }

  /**
   * 退避：按失败次数挑档位（[30s, 60s, 5m, 30m]，之后封顶 30m）。
   * @returns {number} 这次的等待毫秒数。
   */
  function scheduleBackoff() {
    const index = Math.max(0, Math.min(state.consecutiveFailures - 1, BACKOFF_MS.length - 1));
    const delay = BACKOFF_MS[index];
    const at = clock().getTime() + delay;
    backoffUntil = at;
    state.nextAttemptAt = new Date(at).toISOString();
    return delay;
  }

  /** 成功一次就把退避与失败计数归零。 */
  function resetBackoff() {
    state.consecutiveFailures = 0;
    state.nextAttemptAt = null;
    backoffUntil = 0;
  }

  /**
   * 把待发事件切成批次：条数 ≤ 500、字节 ≤ 256KB。
   *
   * 按**序列化后的实际字节**切，而不是按条数估算 —— 单条事件的大小差三倍以上
   * （心跳很小，巡逻汇总带数组），按条数切会在某个时刻突然撑爆请求体。
   *
   * **进度保证（这条是硬约束，踩过一次）**：发件箱是一条先进先出的队列，一次只发一批。
   * 如果某一批已经装了点东西、下一条又放不下，那条就留下来等下一批 —— 所以**队首那条
   * 必须有机会排到「批次的第一条」**，否则队列会永久堵死在它上面（每拍都发一批心跳、
   * 队列却一条也动不了）。两个配套的做法：
   *   1. 调用方把本轮临时拼的事件（心跳/用量）放在**发件箱条目的后面** —— 队列自己先走，
   *      它俩跟着这一批走；实在装不下就等下一批，它们的身份和「有没有排到队首」无关；
   *   2. 批次为空时，哪怕这一条自己就超限也照样放进去 —— 让服务端用 413 明确拒绝它
   *      （400/413 那条分支会把它丢掉），队列就能继续往前走，而不是在这里死循环。
   * @param {object[]} items - 待发事件（**发件箱条目在前，本轮临时事件在后**）。
   * @returns {{batch: object[], bytes: number}} 第一批。
   */
  function nextBatch(items) {
    const batch = [];
    let bytes = 0;
    for (const item of items) {
      let size;
      try {
        size = Buffer.byteLength(JSON.stringify(item), 'utf8');
      } catch {
        size = MAX_BATCH_BYTES + 1;
      }
      if (batch.length > 0 && (bytes + size > MAX_BATCH_BYTES || batch.length >= MAX_BATCH_ITEMS)) break;
      batch.push(item);
      bytes += size;
    }
    return { batch, bytes };
  }

  /**
   * 这一轮的用量增量。
   *
   * 「变化 < 5% 且 < 1000 token 时跳过」读成：**两道阈值都低于才跳过**。
   * 只有相对阈值，新机器第一次那 800 token（占比 100%）会因为「绝对量太小」被丢掉；
   * 只有绝对阈值，一个大累计值上抖 1000 token（占比 0.2%）会把噪声当成新用量发上去。
   * 口径的实现只有一处：lib/store/sync-usage.js 的 worthReporting。
   * @param {Date} now - 当前时刻。
   * @returns {object|null} usage_delta 的负载；不值得上报返回 null。
   */
  function usageDelta(now) {
    const readUsage = typeof runtime.readUsage === 'function' ? runtime.readUsage : null;
    if (!readUsage) return null;
    let snapshot = null;
    try {
      snapshot = readUsage({ now });
    } catch (cause) {
      logger.warn('读取用量失败：' + (cause instanceof Error ? cause.message : cause));
      return null;
    }
    // 读不到（宿主用量缓存不存在 / 版本认不出）：跳过，但**不推进基线**。
    if (!snapshot || typeof snapshot !== 'object' || !snapshot.buckets) return null;

    const result = diffUsage(baseline, snapshot.buckets);
    if (!result.changed) return null;
    // 只有**真的上报**时才推进基线。之前是「先推进再判断」：没达阈值的那段用量被并进高水位，
    // 下一轮再也算不出来 —— 等于永久丢弃（看板长期为 0 的真正原因之一）。
    // 现在未达阈值就保留旧基线，让增量累加到下一轮一起发。
    const worth = worthReporting(result, { ratio: USAGE_RATIO, minTokens: USAGE_MIN_TOKENS });
    if (!worth) return null;
    baseline = result.nextBaseline;
    persistBaseline();
    return {
      windowDays: 7,
      sessionCount: result.delta.sessions_count ?? 0,
      totals: result.delta,
    };
  }

  /**
   * 把一条调用方给的东西包成协议事件（方案 §3.1 的字段）。
   *
   * 输入可以是：{ type, payload }（已经是同步事件，type 必须在 PRIVACY_CLASS 里）、
   * { kind, name, ok, detail }（审计事件 → 按 typeFromCall 翻译），认不出的一律返回 null
   * （宁可不发，也不发一条来路不明的事件）。
   * @param {unknown} input - 调用方给的事件。
   * @param {Date} now - 当前时刻。
   * @returns {object|null} 协议事件或 null。
   */
  function toEvent(input, now) {
    const source = input && typeof input === 'object' ? input : null;
    if (!source) return null;
    let type = typeof source.type === 'string' ? source.type.trim() : '';
    if (!type) type = typeFromCall(source.kind, source.name, source.detail);
    if (!type || !Object.prototype.hasOwnProperty.call(PRIVACY_CLASS, type)) return null;

    const identity = getIdentity(runtime);
    // operator 用**事件当时**的：审计事件已经把 operatorId 打在顶层了（路由层算好的），
    // 直接用那个比现算更准 —— 现算拿不到「这次请求是谁发的」。
    const operatorId =
      typeof source.operatorId === 'string' && source.operatorId ? source.operatorId : identity.operatorId;
    const operatorKind =
      typeof source.operatorKind === 'string' && source.operatorKind ? source.operatorKind : identity.operatorKind;
    const tz = typeof settings.timezone === 'string' && settings.timezone ? settings.timezone : 'Asia/Shanghai';
    return {
      event_id: nextUlid(now),
      ts: now.toISOString(),
      day: dayKeyOf(now, tz),
      tz,
      installation_id: identity.installationId,
      operator_id: operatorId,
      operator_kind: operatorKind,
      type,
      privacy_class: PRIVACY_CLASS[type],
      payload: pickPayload(type, source.payload ?? source.detail ?? source),
      // 协议版本给服务端：缺了它将来没法平滑升级解析。不是 §3.1 的字段，但无害。
      v: PROTOCOL_VERSION,
    };
  }

  /**
   * 此刻是否该真的发请求；不该就把原因写进状态。
   * @returns {{ok: boolean, kind?: string, reason?: string}} 判定。
   */
  function gate() {
    const config = syncSettings();
    if (!config.enabled) return { ok: false, kind: 'disabled', reason: '同步未开启' };
    const problem = baseUrlProblem(config.baseUrl);
    if (problem) {
      noteProblem(problem);
      return { ok: false, kind: problem.code, reason: problem.message };
    }
    if (!readToken()) {
      const missing = {
        code: 'no-token',
        message: '同步已开启，但还没绑定同步令牌',
        hint: '在「设置 → 身份与同步」里粘贴服务端下发的令牌，或把令牌写进 dataDir/sync/credential.json',
      };
      noteProblem(missing);
      return { ok: false, kind: missing.code, reason: missing.message };
    }
    if (!getIdentity(runtime).installationId) {
      const missing = {
        code: 'no-installation',
        message: '同步已开启，但这台机器还没有安装实例 id',
        hint: '在「设置 → 身份与同步」里重新绑定一次同步令牌（绑定时会生成安装实例 id）',
      };
      noteProblem(missing);
      return { ok: false, kind: missing.code, reason: missing.message };
    }
    return { ok: true };
  }

  /**
   * 发一批事件。
   * @param {object} body - 请求体。
   * @param {string} token - 令牌原文。
   * @returns {Promise<{status: number, ok: boolean, data: object|null, network: boolean}>} 结果。
   */
  async function post(body, token) {
    if (typeof doFetch !== 'function') return { status: 0, ok: false, data: null, network: true };
    const config = syncSettings();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timerId =
      controller && REQUEST_TIMEOUT_MS > 0
        ? setTimeout(() => {
            try {
              controller.abort();
            } catch {
              /* 已经完成了 */
            }
          }, REQUEST_TIMEOUT_MS)
        : null;
    try {
      const response = await doFetch(ingestUrl(config.baseUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + token,
          'user-agent': 'dsh-customer-service-plugin',
        },
        body: JSON.stringify(body),
        ...(controller ? { signal: controller.signal } : {}),
      });
      const status = Number(response?.status ?? 0);
      let data = null;
      try {
        const text = typeof response?.text === 'function' ? await response.text() : '';
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      const ok = typeof response?.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
      return { status, ok, data, network: false };
    } catch {
      // 网络错误 / 超时 / abort：一律当作「这次没发出去」，事件留在发件箱里下次重试。
      return { status: 0, ok: false, data: null, network: true };
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  }

  /**
   * 一批事件里属于发件箱的那些 id（本轮临时拼进去的心跳不算）。
   * @param {object[]} batch - 这一批。
   * @param {object[]} pending - 发件箱里的条目。
   * @returns {string[]} 发件箱条目 id。
   */
  function outboxIdsOf(batch, pending) {
    const known = new Set(pending.map((item) => item?.id).filter((id) => typeof id === 'string' && id));
    const out = [];
    for (const item of batch) {
      const id = typeof item?.id === 'string' ? item.id : '';
      if (id && known.has(id)) out.push(id);
    }
    return out;
  }

  /**
   * 跑一轮同步。
   *
   * 返回「这次干了什么」—— 手动触发（POST /sync/now）靠它回答「成没成」，
   * 自动心跳只把它记进状态。所有分支都返回对象，绝不抛。
   * @param {{force?: boolean}} [opts] - force = 手动触发（可以越过退避闸门，但**不能**越过 enabled）。
   * @returns {Promise<object>} 结果。
   */
  async function tick(opts = {}) {
    const force = opts.force === true;
    // 不并发：心跳与手动触发撞一起时复用同一个在途 Promise（否则同一批会被发两次）。
    if (inflight) return inflight;
    inflight = runTick(force).finally(() => {
      inflight = null;
    });
    return inflight;
  }

  /**
   * tick 的实体。
   * @param {boolean} force - 手动触发。
   * @returns {Promise<object>} 结果。
   */
  async function runTick(force) {
    const now = clock();
    const config = syncSettings();

    // enabled:false：不写发件箱、不发请求，连用量基线都不推进。
    if (!config.enabled) {
      state.lastSkipReason = state.disabledReason ?? 'disabled';
      return { skipped: 'disabled', ok: false, sent: 0, dropped: 0, at: now.toISOString() };
    }
    const verdict = gate();
    if (!verdict.ok) {
      return { skipped: verdict.kind, error: verdict.reason, ok: false, sent: 0, dropped: 0, at: now.toISOString() };
    }
    // 退避闸门：自动心跳到点之前一次都不发；手动触发放行（人点了就试），
    // 但结果里仍然带着 nextAttemptAt，界面能说清「上次失败、这次是手动重试」。
    if (!force && now.getTime() < backoffUntil) {
      state.lastSkipReason = 'backoff';
      return {
        skipped: 'backoff',
        nextAttemptAt: state.nextAttemptAt,
        ok: false,
        sent: 0,
        dropped: 0,
        at: now.toISOString(),
      };
    }

    const store = runtime.syncStore;
    if (!store || typeof store.pending !== 'function') {
      const message = '发件箱未初始化（runtime.syncStore 缺失）';
      noteProblem({ code: 'no-store', message, hint: '重启 DSH' });
      return { skipped: 'no-store', error: message, ok: false, sent: 0, dropped: 0, at: now.toISOString() };
    }

    // 1) 先排**发件箱里的条目**（先进先出），再拼本轮的临时事件（心跳 / 用量）。
    //
    //    顺序是刻意的：发件箱是队列，队首那条必须有机会排在批次的第一条，
    //    否则它一旦大到装不进「剩余空间」就永远发不出去（见 nextBatch 的进度保证）。
    //    心跳与用量每拍都会新造一条，不占「排队名额」：装进这一批就跟着走，
    //    装不下就等下一批 —— 它们的使命是「证明活着 / 报一次增量」，晚一拍没有区别。
    const events = [];
    let pending = [];
    try {
      pending = store.pending({ limit: MAX_BATCH_ITEMS * 4 }) ?? [];
    } catch (cause) {
      logger.warn('读取发件箱失败：' + (cause instanceof Error ? cause.message : cause));
    }
    // 发件箱里的条目已经是协议事件（signal 写进去的就是这个形状）；
    // 万一有历史版本留下的审计形状，也在这里过一遍翻译，别让整批被服务端拒掉。
    for (const item of pending) {
      if (item && typeof item.type === 'string') {
        events.push(item);
      } else {
        const event = toEvent(item, now);
        if (event) events.push(event);
      }
    }
    // 本轮附加：用量增量在前、心跳在后（同一批里用量先到，看板的数字不会和「活着」脱节）。
    const usage = usageDelta(now);
    if (usage) {
      const event = toEvent({ type: 'usage_delta', payload: usage }, now);
      if (event) events.push(event);
    }
    const heartbeat = toEvent({ type: 'heartbeat', payload: { uptimeSec: uptimeSeconds(now) } }, now);
    if (heartbeat) events.push(heartbeat);

    state.dirty = false;
    const { batch, bytes } = nextBatch(events);
    if (batch.length === 0) {
      state.lastSkipReason = 'idle';
      return { skipped: 'idle', ok: true, sent: 0, dropped: 0, at: now.toISOString() };
    }

    const identity = getIdentity(runtime);
    const body = {
      v: PROTOCOL_VERSION,
      installation_id: identity.installationId,
      operator_id: identity.operatorId,
      operator_kind: identity.operatorKind,
      support_agent_id: identity.supportAgentId,
      label: identity.label,
      sent_at: now.toISOString(),
      count: batch.length,
      events: batch,
    };

    state.lastAttemptAt = now.toISOString();
    const result = await post(body, readToken());
    const outboxIds = outboxIdsOf(batch, pending);

    // 2) 分派结果。
    if (result.ok) {
      if (outboxIds.length > 0) {
        try {
          store.markSent(outboxIds, Number.isFinite(result.data?.seq) ? result.data.seq : null);
        } catch (cause) {
          logger.warn('标记已发送失败：' + (cause instanceof Error ? cause.message : cause));
        }
      }
      state.lastSuccessAt = now.toISOString();
      state.lastError = null;
      state.lastSkipReason = null;
      state.sentTotal += batch.length;
      state.lastBatch = { count: batch.length, bytes, at: state.lastSuccessAt, status: result.status };
      lastProblem = null;
      resetBackoff();
      const target = writableSettings();
      if (target) {
        try {
          target.lastSuccessAt = state.lastSuccessAt;
          target.lastError = null;
        } catch {
          /* 只读设置 */
        }
      }
      persistState();
      auditSync({
        ok: true,
        code: result.status,
        detail: { count: batch.length, bytes, serverSeq: result.data?.seq ?? null },
      });
      // 压缩一次发件箱（把已发送的行从文件里去掉）；失败只告警，不影响这一批的结果。
      try {
        store.prune?.({ now });
      } catch {
        /* 下次再压 */
      }
      return {
        ok: true,
        status: result.status,
        sent: batch.length,
        bytes,
        at: state.lastSuccessAt,
        hasMore: events.length > batch.length,
      };
    }

    // 401：令牌失效 —— 停用并审计，别每分钟撞一次。
    if (result.status === 401) {
      disableAndAudit('同步令牌已失效（服务端返回 401），请在设置里重新绑定', {
        code: 401,
        count: batch.length,
      });
      persistState();
      return { ok: false, status: 401, disabled: true, sent: 0, error: 'unauthorized', at: now.toISOString() };
    }

    // 400 / 413：这批数据服务端**明确不要**。留着它只会每一轮都失败一次，
    // 把后面的正常事件一起堵死 —— 所以丢掉**这一批**并审计，下一批照常发。
    if (result.status === 400 || result.status === 413) {
      const dropped = dropOutbox(outboxIds, '服务端拒绝 ' + result.status);
      state.droppedTotal += dropped;
      state.lastError = '服务端拒绝（' + result.status + '），已丢弃 ' + dropped + ' 条';
      state.lastSkipReason = null;
      const target = writableSettings();
      if (target) {
        try {
          target.lastError = state.lastError;
        } catch {
          /* 只读设置 */
        }
      }
      persistState();
      auditSync({
        ok: false,
        code: result.status,
        errorKind: 'rejected',
        detail: { count: batch.length, bytes, dropped },
      });
      return { ok: false, status: result.status, sent: 0, dropped, error: 'rejected', at: now.toISOString() };
    }

    // 其余（429 / 5xx / 网络 / 其他 4xx）：事件原样留在发件箱，退避后再试。
    state.consecutiveFailures += 1;
    const delay = scheduleBackoff();
    state.lastError = result.network ? '网络错误：无法连接同步服务端' : '服务端返回 ' + result.status;
    const target = writableSettings();
    if (target) {
      try {
        target.lastError = state.lastError;
      } catch {
        /* 只读设置 */
      }
    }
    persistState();
    auditSync({
      ok: false,
      code: result.status,
      errorKind: result.network ? 'network' : 'retry',
      detail: {
        count: batch.length,
        consecutiveFailures: state.consecutiveFailures,
        nextAttemptIn: delay,
        // 服务端说多久就多久（Retry-After）：它比我们的阶梯更了解自己现在多忙。
        retryAfter: result.data?.retry_after ?? null,
      },
    });
    return {
      ok: false,
      status: result.status,
      sent: 0,
      retry: true,
      network: result.network,
      consecutiveFailures: state.consecutiveFailures,
      nextAttemptAt: state.nextAttemptAt,
      nextAttemptInMs: delay,
      at: now.toISOString(),
    };
  }

  /**
   * 从发件箱里丢掉一批（本轮临时拼进去的心跳不在发件箱里，自然也丢不到它）。
   * @param {string[]} ids - 发件箱条目的 id。
   * @param {string} reason - 原因。
   * @returns {number} 丢掉了多少条。
   */
  function dropOutbox(ids, reason) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    try {
      const result = runtime.syncStore?.drop?.(ids, reason);
      return Number.isFinite(result?.dropped) ? result.dropped : ids.length;
    } catch (cause) {
      logger.warn('丢弃发件箱条目失败：' + (cause instanceof Error ? cause.message : cause));
      return 0;
    }
  }

  /**
   * 运行了多久（秒）。心跳事件带上它，看板一眼能看出「这台机器是不是刚重启过」。
   * @param {Date} now - 当前时刻。
   * @returns {number} 秒数。
   */
  function uptimeSeconds(now) {
    const started = Number.isFinite(runtime.startedAt) ? runtime.startedAt : null;
    if (started === null) return 0;
    return Math.max(0, Math.round((now.getTime() - started) / 1000));
  }

  /**
   * 业务动作信号：**只把事件追加到发件箱**，不做任何网络 IO。
   *
   * 约定（index.js / patrol.js 依赖它）：不抛、瞬时返回。所以整个过程在 try 里，
   * 写盘只是 append 一行 JSONL（O(1)，不发请求）。
   * @param {unknown} event - 审计事件 / 巡逻事件 / 同步事件。
   * @returns {boolean} 是否记下了一条（认不出类型、或同步没开时返回 false）。
   */
  function signal(event) {
    try {
      const config = syncSettings();
      // enabled:false 时**不写发件箱**：用户关掉同步之后，界面上点的每一下都不该再往
      // 磁盘上留一条永远不会发出去的事件。
      if (!config.enabled) return false;
      const record = toEvent(event, clock());
      if (!record) return false;
      const store = runtime.syncStore;
      if (!store || typeof store.append !== 'function') return false;
      store.append(record);
      state.dirty = true;
      return true;
    } catch (cause) {
      logger.warn('同步信号处理失败：' + (cause instanceof Error ? cause.message : cause));
      return false;
    }
  }

  /**
   * 给界面的状态快照。**不含令牌原文、不含响应体**；字段名与 index.js 的 /sync/status 对齐。
   * @returns {object} 状态。
   */
  function status() {
    const config = syncSettings();
    const problem = config.enabled ? baseUrlProblem(config.baseUrl) : null;
    const token = readToken();
    let outbox = null;
    try {
      outbox = runtime.syncStore?.status?.() ?? null;
    } catch {
      outbox = null;
    }
    const identity = getIdentity(runtime);
    return {
      heartbeat: timer !== null,
      enabled: config.enabled,
      // 「真能发」= 开关开 + 地址合法 + 有令牌 + 有安装实例 id。
      ready: config.enabled && !problem && Boolean(token) && Boolean(identity.installationId),
      baseUrl: config.baseUrl || null,
      endpoint: config.baseUrl ? ingestUrl(config.baseUrl) : null,
      problem,
      credentialPresent: Boolean(token),
      identity: {
        installationId: identity.installationId,
        operatorId: identity.operatorId,
        operatorKind: identity.operatorKind,
      },
      outbox,
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      lastError: state.lastError ?? config.lastError ?? null,
      nextAttemptAt: state.nextAttemptAt,
      consecutiveFailures: state.consecutiveFailures,
      disabledReason: state.disabledReason,
      lastSkipReason: state.lastSkipReason,
      lastBatch: state.lastBatch,
      sentTotal: state.sentTotal,
      droppedTotal: state.droppedTotal,
      backoffMs: BACKOFF_MS,
      tickMs,
    };
  }

  /**
   * 手动同步一次（POST /sync/now）。**不吞错误**：调用方要的是「这次成没成」。
   *
   * 与心跳的差别只有一条：**不看退避闸门**（人点了就试）。enabled 仍然看 ——
   * 没开同步时手动触发也不该偷偷发请求，直接返回 skipped。
   * @param {{force?: boolean}} [opts] - 选项。
   * @returns {Promise<object>} 结果。
   */
  async function now(opts = {}) {
    return tick({ force: opts.force !== false });
  }

  return {
    /** 装心跳。重复调用无副作用。 */
    start() {
      if (timer) return;
      timer = setTimer(() => {
        // 心跳里的异常一律吞掉：一个失败的 tick 不该变成 unhandledRejection 把宿主搞挂。
        Promise.resolve()
          .then(() => tick({}))
          .catch((cause) => {
            logger.warn('同步心跳异常：' + (cause instanceof Error ? cause.message : cause));
          });
      }, tickMs);
      timer.unref?.();
      logger.info(
        '同步心跳已启动（每 ' +
          Math.round(tickMs / 1000) +
          ' 秒一次，当前' +
          (syncSettings().enabled ? '已开启' : '未开启') +
          '）',
      );
      // 挂载时先跑一拍：DSH 正好在两次心跳之间重启时，不用白等一分钟。
      Promise.resolve()
        .then(() => tick({}))
        .catch(() => {});
    },
    /** 摘掉心跳。 */
    stop() {
      if (!timer) return;
      clearTimer(timer);
      timer = null;
    },
    tick,
    signal,
    now,
    status,
    /**
     * 手动触发一次并清理发件箱（POST /sync/now 的语义：点完就能看到结果，文件也立刻变干净）。
     * @param {{force?: boolean}} [opts] - 选项。
     * @returns {Promise<object>} 结果。
     */
    async flush(opts = {}) {
      const result = await tick({ force: opts.force !== false });
      try {
        runtime.syncStore?.prune?.({ now: clock() });
      } catch {
        /* 压缩失败不影响结果 */
      }
      return result;
    },
    get running() {
      return timer !== null;
    },
  };
}
