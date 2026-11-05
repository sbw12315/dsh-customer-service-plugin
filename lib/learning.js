/**
 * 每周复盘与回复学习：把「人工改过的草稿」沉淀成学习记忆，再反过来影响下一份草稿。
 *
 * 这个模块是**服务编排层**：它自己不做 diff、不存规则（分别交给 ./learning/diff.js
 * 与 ./learning/profile.js），只负责四件事：
 *   1. 时间：按设置里的周/月时刻判定该不该跑，错过只补一次，心跳互斥不并发；
 *   2. 证据：扫描草稿库，给每条草稿分信号等级（明确确认 / 代理信号 / 观察到的编辑 / 未确认 / 未使用）；
 *   3. 沉淀：把改动拆成 drop/replace/insert 候选规则，按新近度加权累加支持度；
 *   4. 交付：写周报、做月压缩、给界面提供状态/报告/规则/样本查询。
 *
 * 三条硬约束贯穿全实现：
 *   - **不接 LLM、不联网、不新增依赖**：学习记忆必须能解释「为什么会有这条规则」；
 *   - **绝不抛到插件激活层**：所有磁盘/JSON 损坏都退化处理，只有手动路由请求才抛出；
 *   - **只读草稿、不发送任何东西**：这个模块不会调用任何平台接口。
 *
 * 文件布局（dir 由 lib/index.js 指到 <dataDir>/learning）：
 *   profile.json   学习记忆（规则）
 *   state.json     调度与指纹状态
 *   weeks/         周报（保留 12 份）
 *   seasonal.json  去年同期折叠数据（保留 3 个 ISO 年）
 *
 * @module dsh-customer-service-plugin/lib/learning
 */

import fs from 'node:fs';
import path from 'node:path';
import { formatClock, parseClock, zonedParts } from './auto-patrol.js';
import {
  LEARNING_CAPS,
  applyRules,
  confidenceOf,
  createProfileStore,
  parseScope,
  ruleIdFor,
  ruleScore,
  trimProfile,
} from './learning/profile.js';
import {
  analyzeOutcome,
  diffBodies,
  diffDetails,
  hashText,
  normalizeBody,
  splitSentences,
} from './learning/diff.js';
// v0.19.0 口吻记忆：从浏览器抓到的「真实回复」蒸馏 tone/结构/常用句。
// 规则（profile.json）与口吻（style.json）分开存：规则是「怎么改句」，口吻是「像不像我们」。
import {
  buildStyleBatch,
  buildStyleBatchFromReplies,
  createStyleStore,
  mergeStyle,
  styleGuidance,
} from './learning/style.js';
// v0.19.0 浏览器复盘编排器：按平台/周的只读抓取。没有适配器时它不会被创建。
import { createReviewCollector } from './collect/review.js';
import { INTENT_LABEL, INTENTS, classifyIntent } from './reply.js';

/** 心跳间隔：每分钟看一眼（周/月计划的粒度是分钟）。 */
export const LEARNING_TICK_MS = 60_000;

/** 一天的毫秒数。 */
const DAY_MS = 86_400_000;
/** 手动/自动周报窗口的合法范围（天）。 */
const MIN_WINDOW_DAYS = 7;
const MAX_WINDOW_DAYS = 90;
const DEFAULT_WINDOW_DAYS = 10;
/** 周报默认保留份数（与 LEARNING_CAPS.reports 同步，这里只做兜底用）。 */
const DEFAULT_REPORTS = 12;
/** 去年同期保留的 ISO 年数。 */
const SEASONAL_YEARS = 3;
/** 口吻语料指纹上限（条目数）与保留天数（v0.19.1）。 */
const STYLE_SEEN_CAP = 1200;
const STYLE_SEEN_RETENTION_DAYS = 180;
/** seen 指纹的保留天数。 */
const SEEN_RETENTION_DAYS = 180;
/** 规则多少天没出现算「陈旧」。 */
const RULE_STALE_DAYS = 45;
/** 置信度达到它才算强证据（参与 strongSupport/strongDistinct）。 */
const STRONG_CONFIDENCE = 0.6;
/** 自动启用 active 的门槛（仅 drop/replace；insert 永远只能候选，除非人工采纳）。 */
const AUTO_ACTIVE = Object.freeze({ strongSupport: 3.0, strongDistinct: 2, confidence: 0.65 });
/** 持续回退的降级门槛。 */
const REVERT = Object.freeze({
  minApplied: 5,
  demoteRatio: 0.5,
  retireMinApplied: 8,
  retireRatio: 0.8,
});
/** 信号的基础置信度（与计划里的口径表一一对应）。 */
const SIGNAL_CONFIDENCE = Object.freeze({
  confirmed: 1,
  ticket: 0.9,
  manualFill: 0.6,
  approved: 0.5,
  editOnly: 0.4,
});
/** 允许的信号类型（界面筛选与报告统计共用）。 */
export const SIGNALS = Object.freeze(['confirmed', 'proxy', 'observedEdit', 'unconfirmed', 'unused']);
/** 默认计划：周一 09:30 周复盘，每月 1 日 09:45 月压缩。 */
const DEFAULT_SCHEDULE = Object.freeze({ weekday: 1, time: '09:30', monthlyDay: 1, monthlyTime: '09:45' });

/**
 * 带 HTTP 状态语义的领域错误（路由层直接映射状态码）。
 */
export class LearningError extends Error {
  /**
   * @param {string} message - 可读原因。
   * @param {number} [status] - 建议的 HTTP 状态码。
   */
  constructor(message, status = 400) {
    super(message);
    this.name = 'LearningError';
    this.status = status;
  }
}

/* ── 通用小工具 ─────────────────────────────────────────────────────── */

/** 有限非负数。 */
function nonNegative(value) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** 整数上限收敛。 */
function clampInt(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

/** 浮点范围收敛。 */
function clampFloat(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** 四舍五入到指定小数位。 */
function round(value, digits = 3) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 截断成一行短文本（给报告/界面用，保证不把正文整段带出去）。 */
function snippet(value, max) {
  if (typeof value !== 'string') return '';
  const text = normalizeBody(value).replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return text.slice(0, max);
}

/** 安全读日志器的方法。 */
function logInfo(logger, message) {
  try {
    logger.info?.(message);
  } catch {
    /* 日志永远不允许拖垮服务 */
  }
}

/** 安全告警。 */
function logWarn(logger, message) {
  try {
    logger.warn?.(message);
  } catch {
    /* 同上 */
  }
}

/** 原子写 JSON（同目录临时文件 + rename）。 */
function writeJsonAtomic(file, value) {
  const folder = path.dirname(file);
  fs.mkdirSync(folder, { recursive: true });
  const tmp = path.join(folder, '.' + path.basename(file) + '.' + process.pid + '.' + Date.now() + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/** 读 JSON；任何异常都返回 null。 */
function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 单文件体积（字节）。 */
function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** 目录总体积（递归，字节）。 */
function dirBytes(folder) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return total;
  }
  for (const entry of entries) {
    const target = path.join(folder, entry.name);
    if (entry.isDirectory()) total += dirBytes(target);
    else if (entry.isFile()) total += fileSize(target);
  }
  return total;
}

/* ── 日期 / ISO 周工具 ─────────────────────────────────────────────── */

/** 某个时间在指定时区的本地日期键（YYYY-MM-DD）；非法返回 null。 */
function dateKeyOf(value, timezone) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return zonedParts(date, timezone).dateKey;
  } catch {
    return null;
  }
}

/** 日期键加减天数（按日历加减，不涉及时刻/夏令时）。 */
function addDaysKey(dateKey, delta) {
  const date = new Date(String(dateKey) + 'T00:00:00Z');
  if (Number.isNaN(date.getTime())) return null;
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/** 日期键平移年份；2 月 29 日退到 2 月 28 日（去年可能没有 2/29）。 */
function shiftYearKey(dateKey, delta) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey ?? ''));
  if (!match) return null;
  const year = Number(match[1]) + delta;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month === 2 && day === 29) return year + '-02-28';
  return year + '-' + match[2] + '-' + match[3];
}

/** 两个日期键之间差几天（b - a）。 */
function daysBetweenKeys(a, b) {
  const timeA = Date.parse(String(a) + 'T00:00:00Z');
  const timeB = Date.parse(String(b) + 'T00:00:00Z');
  if (!Number.isFinite(timeA) || !Number.isFinite(timeB)) return 0;
  return Math.round((timeB - timeA) / DAY_MS);
}

/** ISO 周（周一为一周开始）。 */
function isoWeekOfDateKey(dateKey) {
  const date = new Date(String(dateKey) + 'T00:00:00Z');
  if (Number.isNaN(date.getTime())) return { year: null, week: null, key: null };
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const year = date.getUTCFullYear();
  const yearStart = Date.UTC(year, 0, 1);
  const week = Math.ceil((date.getTime() - yearStart) / DAY_MS / 7 + 1 / 7);
  return { year, week, key: year + '-W' + String(week).padStart(2, '0') };
}

/** ISO 星期几：周一=1 … 周日=7。 */
function dayOfWeekOfKey(dateKey) {
  const date = new Date(String(dateKey) + 'T00:00:00Z');
  if (Number.isNaN(date.getTime())) return 0;
  const day = date.getUTCDay();
  return day === 0 ? 7 : day;
}

/** 下一次「每周 weekday HH:MM」（严格晚于 now）。 */
function nextWeeklyOccurrence(now, schedule, timezone) {
  const nowKey = dateKeyOf(now, timezone);
  if (!nowKey) return null;
  const nowMinutes = zonedParts(now, timezone).minutes;
  const target = parseClock(schedule.time);
  if (target === null) return null;
  for (let offset = 0; offset <= 7; offset += 1) {
    const key = addDaysKey(nowKey, offset);
    if (!key) return null;
    if (dayOfWeekOfKey(key) !== schedule.weekday) continue;
    if (offset === 0 && nowMinutes >= target) continue;
    return new Date(now.getTime() + (offset * 1440 + target - nowMinutes) * 60_000);
  }
  return null;
}

/** 下一次「每月 monthlyDay HH:MM」（严格晚于 now，1..28 保证每月都有）。 */
function nextMonthlyOccurrence(now, schedule, timezone) {
  const nowKey = dateKeyOf(now, timezone);
  if (!nowKey) return null;
  const nowMinutes = zonedParts(now, timezone).minutes;
  const target = parseClock(schedule.monthlyTime);
  if (target === null) return null;
  for (let offset = 0; offset <= 62; offset += 1) {
    const key = addDaysKey(nowKey, offset);
    if (!key) return null;
    if (Number(key.slice(8, 10)) !== schedule.monthlyDay) continue;
    if (offset === 0 && nowMinutes >= target) continue;
    return new Date(now.getTime() + (offset * 1440 + target - nowMinutes) * 60_000);
  }
  return null;
}

/* ── 服务 ───────────────────────────────────────────────────────────── */

/**
 * 建一个学习服务。
 * @param {{
 *   dir: string,
 *   drafts: object,
 *   queue?: object|null,
 *   settings?: object,
 *   audit?: object|null,
 *   logger?: object,
 *   clock?: () => Date,
 * }} options - 依赖。settings 是**活引用**（设置页保存后立即生效）。
 * @returns {object} 学习服务。
 */
export function createLearningService(options = {}) {
  const dir = path.resolve(String(options.dir ?? '.'));
  const drafts = options.drafts ?? null;
  const queue = options.queue ?? null;
  const settings = options.settings && typeof options.settings === 'object' ? options.settings : {};
  const audit = options.audit ?? null;
  const logger = options.logger ?? { info() {}, warn() {} };
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  // 渠道适配器注册表（v0.19.0）：浏览器复盘要知道「有哪些平台、哪些支持按周抓取」。
  // 刻意由调用方注入而不是在这里 import 具体平台：学习层不认识任何平台。
  const adapters = options.adapters && typeof options.adapters === 'object' ? options.adapters : {};
  // 宿主 llm 服务是否可用（v0.19.0 深写）。只用于状态展示；真正的调用在 lib/llm.js 里，
  // 两者都走鸭子类型，宿主没有 llm 时整条链路自然降级。
  const llmAvailable = typeof options.llmAvailable === 'function' ? options.llmAvailable : () => false;

  const profileFile = path.join(dir, 'profile.json');
  const stateFile = path.join(dir, 'state.json');
  const weeksDir = path.join(dir, 'weeks');
  const seasonalFile = path.join(dir, 'seasonal.json');
  // v0.19.0：口吻记忆与浏览器复盘运行摘要。
  const styleFile = path.join(dir, 'style.json');
  // v0.19.1：口吻语料指纹（哪些「已发出的回复」已经学过）。单独一个文件，
  // 不塞进 state.json —— 它会有几百条，混进调度状态里既难读又容易把 state 撑大。
  const styleSeenFile = path.join(dir, 'style-seen.json');
  const browserDir = path.join(dir, 'browser');
  const browserLastFile = path.join(browserDir, 'last.json');

  const profileStore = createProfileStore({ file: profileFile, logger, clock });
  const styleStore = createStyleStore({ file: styleFile, logger, clock });
  // 采集器需要真实适配器；单独建学习服务（脚本/测试）没给 adapters 时不创建 ——
  // 浏览器复盘接口会明确报「当前没有可用的浏览器适配器」，而不是假装跑了一遍。
  const collector = options.collector ?? (Object.keys(adapters).length > 0
    ? createReviewCollector({ adapters, settings, logger, clock, stateFile: browserLastFile })
    : null);
  /** 浏览器复盘互斥标记（与周复盘/月压缩的 running 分开：后者只读本地文件）。 */
  let browserRunning = false;

  /** 心跳定时器。 */
  let timer = null;
  /** 互斥标记：周复盘/月压缩同一时间只允许一个。 */
  let running = false;
  /** 内存里的 state（懒加载）。 */
  let state = null;
  /** seasonal 的 mtime 缓存。 */
  let seasonalCache = null;
  let seasonalCacheMtime = -1;

  /* ── 设置 ── */

  /** 当前生效的学习设置（每次都从活引用现读，改完设置下一拍就生效）。 */
  function readConfig() {
    const learning =
      settings.learning && typeof settings.learning === 'object' && !Array.isArray(settings.learning)
        ? settings.learning
        : {};
    const schedule =
      learning.schedule && typeof learning.schedule === 'object' && !Array.isArray(learning.schedule)
        ? learning.schedule
        : {};
    const normalizeClockText = (value, fallback) => {
      const minutes = parseClock(value);
      return minutes === null ? fallback : formatClock(minutes);
    };
    const timezone =
      typeof settings.timezone === 'string' && settings.timezone.trim()
        ? settings.timezone.trim()
        : 'Asia/Shanghai';
    return {
      // 与 settings.js 的 normalizeLearning 同一口径：只有显式 false 才是关。
      enabled: learning.enabled !== false,
      applyMode: ['off', 'review', 'safe'].includes(learning.applyMode) ? learning.applyMode : 'safe',
      windowDays: clampInt(learning.windowDays, DEFAULT_WINDOW_DAYS, MIN_WINDOW_DAYS, MAX_WINDOW_DAYS),
      schedule: {
        weekday: clampInt(schedule.weekday, DEFAULT_SCHEDULE.weekday, 1, 7),
        time: normalizeClockText(schedule.time, DEFAULT_SCHEDULE.time),
        monthlyDay: clampInt(schedule.monthlyDay, DEFAULT_SCHEDULE.monthlyDay, 1, 28),
        monthlyTime: normalizeClockText(schedule.monthlyTime, DEFAULT_SCHEDULE.monthlyTime),
      },
      recencyHalfLifeDays: clampFloat(learning.recencyHalfLifeDays, 5, 0.5, 30),
      seasonalWeight: clampFloat(learning.seasonalWeight, 0.25, 0, 0.5),
      // v0.19.1：周复盘时用「已确认发出的草稿正文」按平台训练口吻（默认开）。
      styleFromDrafts: learning.styleFromDrafts !== false,
      timezone,
    };
  }
  /**
   * 当前生效的浏览器复盘设置（v0.19.0；与 settings.js 的 normalizeLearning 同一口径）。
   * @returns {{enabled:boolean, platforms:string[], maxStores:number, maxPerStore:number, saveOutcomes:boolean, learnStyle:boolean}} 配置。
   */
  function readBrowserConfig() {
    const learning =
      settings.learning && typeof settings.learning === 'object' && !Array.isArray(settings.learning)
        ? settings.learning
        : {};
    const raw =
      learning.browserReview && typeof learning.browserReview === 'object' && !Array.isArray(learning.browserReview)
        ? learning.browserReview
        : {};
    const platforms = Array.isArray(raw.platforms)
      ? raw.platforms
        .filter((id) => typeof id === 'string' && /^[a-z0-9-]{1,24}$/.test(id.trim().toLowerCase()))
        .map((id) => id.trim().toLowerCase())
        .slice(0, 6)
      : [];
    return {
      enabled: raw.enabled !== false,
      platforms: platforms.length > 0 ? [...new Set(platforms)] : ['amazon'],
      maxStores: clampInt(raw.maxStores, 0, 0, 500),
      maxPerStore: clampInt(raw.maxPerStore, 50, 1, 200),
      saveOutcomes: raw.saveOutcomes !== false,
      learnStyle: raw.learnStyle !== false,
    };
  }

  /**
   * 把一个 ISO 周（`2026-W45`）换算成那一周的周一日期键。
   *
   * 只用 UTC 计算，不做本地时区换算：日期键本身是「日历上的哪一天」，与时刻无关；
   * 本地时区在「今天到哪天」的比较里已经由调用方用 dateKeyOf 给出。
   * @param {string} weekKey - 形如 2026-W45。
   * @returns {string|null} YYYY-MM-DD；非法周返回 null。
   */
  function isoWeekMonday(weekKey) {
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
    // 严格校验：算出来的周一必须落在这个 ISO 周里（W54 之类的越界周直接拒绝）。
    const check = isoWeekOfDateKey(key);
    if (!check || check.key !== String(weekKey).trim().toUpperCase()) return null;
    return key;
  }

  /**
   * 解析一次浏览器复盘的抓取窗口（v0.19.0）。
   *
   * 优先级：from/to 显式日期 > ISO 周 > 最近 windowDays 天。结束日都不超过今天 ——
   * 未来日期抓不到任何消息，直接当成今天比报一堆空结果好。
   * @param {{from?:string, to?:string, week?:string, windowDays?:number}} opts - 路由入参。
   * @param {object} cfg - readConfig() 的结果。
   * @param {Date} now - 当前时刻。
   * @returns {{from:string, to:string, days:number, week:string|null}} 窗口。
   */
  function resolveBrowserWindow(opts, cfg, now) {
    const isDateKey = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
    const todayKey = dateKeyOf(now, cfg.timezone) ?? new Date(now.getTime()).toISOString().slice(0, 10);
    const fromIn = isDateKey(opts.from) ? opts.from.trim() : '';
    const toIn = isDateKey(opts.to) ? opts.to.trim() : '';
    if (fromIn) {
      const to = toIn || todayKey;
      if (fromIn > to) throw new LearningError('抓取窗口的起始日期晚于结束日期', 400);
      const days = daysBetweenKeys(fromIn, to) + 1;
      if (!Number.isFinite(days) || days < 1) throw new LearningError('抓取窗口非法', 400);
      if (days > MAX_WINDOW_DAYS) {
        throw new LearningError('抓取窗口最长 ' + MAX_WINDOW_DAYS + ' 天', 400);
      }
      return { from: fromIn, to, days, week: isoWeekOfDateKey(fromIn)?.key ?? null };
    }
    const weekIn = typeof opts.week === 'string' ? opts.week.trim().toUpperCase() : '';
    if (weekIn) {
      const monday = isoWeekMonday(weekIn);
      if (!monday) throw new LearningError('ISO 周格式应为 2026-W45', 400);
      if (monday > todayKey) throw new LearningError('这个 ISO 周还没开始，抓不到任何消息', 400);
      const sunday = addDaysKey(monday, 6) ?? todayKey;
      const to = sunday > todayKey ? todayKey : sunday;
      const days = daysBetweenKeys(monday, to) + 1;
      return { from: monday, to, days, week: weekIn };
    }
    const windowDays = clampInt(opts.windowDays, 7, 1, Math.min(30, MAX_WINDOW_DAYS));
    const to = todayKey;
    const from = addDaysKey(to, -(windowDays - 1)) ?? to;
    return { from, to, days: windowDays, week: isoWeekOfDateKey(to)?.key ?? null };
  }

  /**
   * 给一条采集会话判意图（口吻记忆按意图分桶用）。
   * @param {object} item - 采集器返回的 case。
   * @returns {string} 意图 id。
   */
  function caseIntentOf(item) {
    const messages = Array.isArray(item?.messages) ? item.messages : [];
    const inbound = messages.filter((message) => message?.dir === 'in' && typeof message.body === 'string');
    const last = inbound.length > 0 ? inbound[inbound.length - 1].body : '';
    try {
      const intent = classifyIntent(last, String(item?.subject ?? ''));
      return INTENTS.includes(intent) ? intent : 'inquiry';
    } catch {
      return 'inquiry';
    }
  }

  /* ── state ── */

  /** 默认 state。 */
  function defaultState() {
    return {
      version: 1,
      createdAt: clock().toISOString(),
      lastWeeklyAt: null,
      lastCompactAt: null,
      lastReportWeek: null,
      lastReportSummary: null,
      seen: {},
      totals: { weeklyRuns: 0, compactRuns: 0 },
      lastError: null,
    };
  }

  /** seen 指纹表收敛（键名限长、值只留 at/fp）。 */
  function normalizeSeen(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    let count = 0;
    for (const [key, value] of Object.entries(raw)) {
      if (count >= LEARNING_CAPS.seen * 2) break;
      const draftId = String(key ?? '').trim();
      if (!draftId || draftId.length > 128) continue;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const at = typeof value.at === 'string' && Number.isFinite(Date.parse(value.at)) ? value.at : null;
      const fp = typeof value.fp === 'string' ? value.fp.slice(0, 300) : '';
      out[draftId] = { at, fp };
      count += 1;
    }
    return out;
  }

  /** lastError 收敛。 */
  function normalizeError(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const message = typeof raw.message === 'string' ? raw.message.slice(0, 500) : '';
    if (!message) return null;
    const at = typeof raw.at === 'string' && Number.isFinite(Date.parse(raw.at)) ? raw.at : null;
    return { at, message };
  }

  /** 读 state（损坏退化为默认值，绝不抛）。 */
  function loadState() {
    if (state) return state;
    const parsed = readJsonFile(stateFile);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      state = defaultState();
      return state;
    }
    const summary = parsed.lastReportSummary && typeof parsed.lastReportSummary === 'object'
      ? {
        week: typeof parsed.lastReportSummary.week === 'string' ? parsed.lastReportSummary.week : null,
        confirmed: Math.round(nonNegative(parsed.lastReportSummary.confirmed)),
        proxy: Math.round(nonNegative(parsed.lastReportSummary.proxy)),
        observedEdit: Math.round(nonNegative(parsed.lastReportSummary.observedEdit)),
        unconfirmed: Math.round(nonNegative(parsed.lastReportSummary.unconfirmed)),
        coverage: nonNegative(parsed.lastReportSummary.coverage),
      }
      : null;
    state = {
      version: 1,
      createdAt: typeof parsed.createdAt === 'string' && Number.isFinite(Date.parse(parsed.createdAt))
        ? parsed.createdAt
        : clock().toISOString(),
      lastWeeklyAt: typeof parsed.lastWeeklyAt === 'string' && Number.isFinite(Date.parse(parsed.lastWeeklyAt))
        ? parsed.lastWeeklyAt
        : null,
      lastCompactAt: typeof parsed.lastCompactAt === 'string' && Number.isFinite(Date.parse(parsed.lastCompactAt))
        ? parsed.lastCompactAt
        : null,
      lastReportWeek: typeof parsed.lastReportWeek === 'string' ? parsed.lastReportWeek.slice(0, 16) : null,
      lastReportSummary: summary,
      seen: normalizeSeen(parsed.seen),
      totals: {
        weeklyRuns: Math.round(nonNegative(parsed.totals?.weeklyRuns)),
        compactRuns: Math.round(nonNegative(parsed.totals?.compactRuns)),
      },
      lastError: normalizeError(parsed.lastError),
    };
    return state;
  }

  /** state 落盘（失败只告警：它是调度状态，不是真相源）。 */
  function saveState() {
    try {
      writeJsonAtomic(stateFile, state ?? loadState());
    } catch (cause) {
      logWarn(logger, '学习状态落盘失败：' + (cause instanceof Error ? cause.message : cause));
    }
  }

  /** 记录一次失败（给状态页看，绝不往外抛）。 */
  function recordError(cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const current = loadState();
    current.lastError = { at: clock().toISOString(), message: message.slice(0, 500) };
    saveState();
  }

  /** 安全审计（审计失败不影响学习）。 */
  function appendAudit(event) {
    try {
      audit?.append?.(event);
    } catch {
      /* 审计永远不允许拖垮调用方 */
    }
  }

  /* ── seasonal ── */

  function emptySeasonal() {
    return { version: 1, updatedAt: null, years: {} };
  }

  /** 计数收敛。 */
  function normalizeCounts(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const n = Math.round(nonNegative(source.n));
    return {
      n,
      accepted: Math.min(n, Math.round(nonNegative(source.accepted))),
      modified: Math.min(n, Math.round(nonNegative(source.modified))),
      unused: Math.min(n, Math.round(nonNegative(source.unused))),
    };
  }

  /** seasonal 文档收敛（只认 4 位年份、Wnn 周、global/intent 桶）。 */
  function normalizeSeasonal(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const years = {};
    if (source.years && typeof source.years === 'object' && !Array.isArray(source.years)) {
      for (const [yearKey, weeks] of Object.entries(source.years)) {
        if (!/^\d{4}$/.test(yearKey) || !weeks || typeof weeks !== 'object' || Array.isArray(weeks)) continue;
        const buckets = {};
        for (const [weekKey, bucket] of Object.entries(weeks)) {
          if (!/^W\d{2}$/.test(weekKey) || !bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
          const clean = {};
          for (const [intentKey, counts] of Object.entries(bucket)) {
            if (intentKey !== 'global' && !INTENTS.includes(intentKey)) continue;
            clean[intentKey] = normalizeCounts(counts);
          }
          if (Object.keys(clean).length > 0) buckets[weekKey] = clean;
        }
        if (Object.keys(buckets).length > 0) years[yearKey] = buckets;
      }
    }
    return {
      version: 1,
      updatedAt: typeof source.updatedAt === 'string' && Number.isFinite(Date.parse(source.updatedAt))
        ? source.updatedAt
        : null,
      years,
    };
  }

  /** 体积超限时砍季节性数据：先砍老年份，再砍每周后面一半的周。 */
  function fitSeasonalToBytes(doc) {
    const years = { ...doc.years };
    const bytes = () => Buffer.byteLength(JSON.stringify({ ...doc, years }), 'utf8');
    if (bytes() <= LEARNING_CAPS.seasonalBytes) return { ...doc, years };
    const yearKeys = Object.keys(years).sort();
    while (yearKeys.length > 1 && bytes() > LEARNING_CAPS.seasonalBytes) {
      delete years[yearKeys.shift()];
    }
    if (bytes() > LEARNING_CAPS.seasonalBytes) {
      for (const yearKey of Object.keys(years)) {
        if (bytes() <= LEARNING_CAPS.seasonalBytes) break;
        const weekKeys = Object.keys(years[yearKey]).sort();
        while (weekKeys.length > 26 && bytes() > LEARNING_CAPS.seasonalBytes) {
          delete years[yearKey][weekKeys.shift()];
        }
      }
    }
    return { ...doc, years };
  }

  /** 读 seasonal（带 mtime 缓存）。 */
  function loadSeasonal() {
    let stat = null;
    try {
      stat = fs.statSync(seasonalFile);
    } catch {
      stat = null;
    }
    if (!stat) {
      if (!seasonalCache) seasonalCache = emptySeasonal();
      seasonalCacheMtime = -1;
      return seasonalCache;
    }
    if (seasonalCache && stat.mtimeMs === seasonalCacheMtime) return seasonalCache;
    // 损坏退化为空：季节性只是参考数据，丢了不该影响周复盘。
    seasonalCache = normalizeSeasonal(readJsonFile(seasonalFile));
    seasonalCacheMtime = stat.mtimeMs;
    return seasonalCache;
  }

  /** 写 seasonal（先做体积收敛）。 */
  function saveSeasonal(doc) {
    const next = fitSeasonalToBytes(normalizeSeasonal(doc));
    writeJsonAtomic(seasonalFile, next);
    seasonalCache = next;
    try {
      seasonalCacheMtime = fs.statSync(seasonalFile).mtimeMs;
    } catch {
      seasonalCacheMtime = -1;
    }
    return next;
  }

  /* ── 周报文件 ── */

  /** 周报路径。 */
  function reportFile(week) {
    return path.join(weeksDir, week + '.json');
  }

  /** 现有周报周次（升序）。 */
  function listReportWeeks() {
    try {
      return fs
        .readdirSync(weeksDir)
        .filter((name) => /^\d{4}-W\d{2}\.json$/.test(name))
        .map((name) => name.slice(0, 8))
        .sort();
    } catch {
      return [];
    }
  }

  /** 读一份周报。 */
  function readReportDoc(week) {
    if (!/^\d{4}-W\d{2}$/.test(String(week ?? ''))) return null;
    return readJsonFile(reportFile(week));
  }

  /** 把周报砍到体积上限内（砍示例 → 砍天 → 砍意图维度）。 */
  function shrinkReport(doc) {
    const next = { ...doc };
    const half = (list) => (Array.isArray(list) ? list.slice(0, Math.max(1, Math.ceil(list.length / 2))) : list);
    next.topTags = half(next.topTags);
    next.topRemoved = half(next.topRemoved);
    next.topAdded = half(next.topAdded);
    next.notes = Array.isArray(next.notes) ? next.notes.slice(0, Math.max(1, next.notes.length - 1)) : next.notes;
    if (Array.isArray(next.days) && next.days.length > 2) {
      next.days = next.days.slice(-Math.max(2, Math.ceil(next.days.length / 2)));
    }
    if (Array.isArray(next.byIntent)) {
      next.byIntent = next.byIntent.map((intent) => ({
        ...intent,
        topTags: half(intent.topTags),
        topRemoved: half(intent.topRemoved),
        topAdded: half(intent.topAdded),
      }));
      if (next.byIntent.length > 2) {
        next.byIntent = next.byIntent.slice(0, Math.max(2, Math.ceil(next.byIntent.length / 2)));
      }
    }
    return next;
  }

  /** 写周报（原子写 + 体积上限）。 */
  function writeReportDoc(week, doc) {
    let next = doc;
    let guard = 0;
    while (Buffer.byteLength(JSON.stringify(next), 'utf8') > LEARNING_CAPS.reportBytes && guard < 10) {
      next = shrinkReport(next);
      guard += 1;
    }
    writeJsonAtomic(reportFile(week), next);
    return next;
  }

  /** 只保留最新 N 份周报，返回被删份数。 */
  function pruneReports(keep = LEARNING_CAPS.reports ?? DEFAULT_REPORTS) {
    const weeks = listReportWeeks();
    let removed = 0;
    while (weeks.length - removed > keep) {
      try {
        fs.rmSync(reportFile(weeks[removed]), { force: true });
        removed += 1;
      } catch {
        break;
      }
    }
    return removed;
  }

  /* ── 草稿 / 工单读取 ── */

  /** 草稿清单：优先 load()，退化到 list()，再退化到空数组。绝不抛。 */
  function draftItems() {
    if (!drafts) return [];
    try {
      const doc = typeof drafts.load === 'function' ? drafts.load() : null;
      if (doc && Array.isArray(doc.items)) return doc.items;
    } catch (cause) {
      logWarn(logger, '读取草稿库失败：' + (cause instanceof Error ? cause.message : cause));
    }
    try {
      const listed = typeof drafts.list === 'function' ? drafts.list({ limit: 100000, offset: 0 }) : null;
      if (listed && Array.isArray(listed.items)) return listed.items;
    } catch {
      /* 退化为空清单 */
    }
    return [];
  }

  /** 工单清单（用于「工单已发出」这个代理信号）。 */
  function queueItems() {
    if (!queue) return [];
    try {
      const doc = typeof queue.load === 'function' ? queue.load() : null;
      if (doc && Array.isArray(doc.items)) return doc.items;
    } catch {
      /* 退化为空清单 */
    }
    try {
      const listed = typeof queue.list === 'function' ? queue.list({ limit: 100000 }) : null;
      if (listed && Array.isArray(listed.items)) return listed.items;
    } catch {
      /* 同上 */
    }
    return [];
  }

  /** draftId → 关联工单状态（sent 优先于其它）。 */
  function ticketStatusByDraft() {
    const rank = { sent: 3, sending: 2, approved: 1 };
    const map = new Map();
    for (const ticket of queueItems()) {
      const draftId = typeof ticket?.draftId === 'string' ? ticket.draftId.trim() : '';
      if (!draftId) continue;
      const status = typeof ticket.status === 'string' ? ticket.status : '';
      const current = map.get(draftId);
      if (current === undefined || (rank[status] ?? 0) > (rank[current] ?? 0)) map.set(draftId, status);
    }
    return map;
  }

  /** 取单条草稿。 */
  function getDraftById(id) {
    if (!drafts || typeof id !== 'string' || !id) return null;
    try {
      if (typeof drafts.get === 'function') return drafts.get(id) ?? null;
    } catch {
      return null;
    }
    return draftItems().find((item) => item?.id === id) ?? null;
  }

  /** 时间线里最后一条 edited/status 的时间。 */
  function lastTimelineAt(draft) {
    const timeline = Array.isArray(draft?.timeline) ? draft.timeline : [];
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
      const entry = timeline[index];
      if (!entry || (entry.action !== 'edited' && entry.action !== 'status')) continue;
      return typeof entry.at === 'string' && Number.isFinite(Date.parse(entry.at)) ? entry.at : null;
    }
    return null;
  }

  /** 事件时间口径：outcome.at → 最后 edited/status 时间线 → updatedAt → createdAt。 */
  function eventAtOf(draft) {
    const outcomeAt = draft?.outcome?.at;
    if (typeof outcomeAt === 'string' && Number.isFinite(Date.parse(outcomeAt))) return outcomeAt;
    const timelineAt = lastTimelineAt(draft);
    if (timelineAt) return timelineAt;
    if (typeof draft?.updatedAt === 'string' && Number.isFinite(Date.parse(draft.updatedAt))) return draft.updatedAt;
    if (typeof draft?.createdAt === 'string' && Number.isFinite(Date.parse(draft.createdAt))) return draft.createdAt;
    return null;
  }

  /** 有没有人工编辑过的痕迹。 */
  function hasEditedTimeline(draft) {
    const timeline = Array.isArray(draft?.timeline) ? draft.timeline : [];
    return timeline.some((entry) => entry?.action === 'edited');
  }

  /** 基线正文（人工改之前的模板文本）。 */
  function generatedBodyOf(draft) {
    if (typeof draft?.generatedBody === 'string') return draft.generatedBody;
    return typeof draft?.body === 'string' ? draft.body : '';
  }

  /** 最终正文。 */
  function finalBodyOf(draft) {
    return typeof draft?.body === 'string' ? draft.body : '';
  }

  /** 从有/没有 outcome 的草稿推断 accepted/modified（旧草稿没有基线时按 accepted）。 */
  function inferKind(draft) {
    const generated = normalizeBody(generatedBodyOf(draft));
    const final = normalizeBody(finalBodyOf(draft));
    if (!final) return null;
    if (!generated) return 'accepted';
    return generated === final ? 'accepted' : 'modified';
  }

  /** 差异统计：优先用 outcome 里已经算好的字段，否则现算。 */
  function diffStatsOf(draft, outcome) {
    const generated = generatedBodyOf(draft);
    const final = finalBodyOf(draft);
    if (
      outcome
      && Number.isFinite(Number(outcome.similarity))
      && Array.isArray(outcome.tags)
    ) {
      return {
        similarity: Math.min(1, Math.max(0, Number(outcome.similarity))),
        lengthBefore: Math.round(nonNegative(outcome.lengthBefore)),
        lengthAfter: Math.round(nonNegative(outcome.lengthAfter)),
        tags: outcome.tags.filter((tag) => typeof tag === 'string').slice(0, 12),
        removed: Array.isArray(outcome.removed) ? outcome.removed.filter((text) => typeof text === 'string').slice(0, 5) : [],
        added: Array.isArray(outcome.added) ? outcome.added.filter((text) => typeof text === 'string').slice(0, 5) : [],
      };
    }
    if (!final) {
      return { similarity: 0, lengthBefore: 0, lengthAfter: 0, tags: [], removed: [], added: [] };
    }
    return diffBodies(generated, final);
  }

  /**
   * 给一条草稿建样本（周报统计与规则提炼的最小单位）。
   * @param {object} draft - 草稿。
   * @param {string} eventAt - 事件时间（ISO）。
   * @param {number} eventTime - 事件时间（毫秒）。
   * @param {string} eventDateKey - 事件时间的本地日期键。
   * @param {Map<string,string>} ticketMap - draftId → 工单状态。
   * @param {object} cfg - 当前设置。
   * @param {Date} now - 当前时间。
   * @returns {object|null} 样本。
   */
  function buildSample(draft, eventAt, eventTime, eventDateKey, ticketMap, cfg, now) {
    const outcome = draft.outcome && typeof draft.outcome === 'object' && !Array.isArray(draft.outcome)
      ? draft.outcome
      : null;
    const ticketStatus = ticketMap.get(draft.id) ?? null;
    const intent = INTENTS.includes(draft.intent) ? draft.intent : 'inquiry';
    let signal = 'unconfirmed';
    let kind = null;
    let confidence = 0;
    let source = null;
    if (outcome?.kind === 'unused' || draft.status === 'discarded') {
      signal = 'unused';
      kind = 'unused';
      confidence = 0;
      source = typeof outcome?.source === 'string' ? outcome.source : draft.status === 'discarded' ? 'discarded' : null;
    } else if (outcome && (outcome.kind === 'accepted' || outcome.kind === 'modified')) {
      signal = 'confirmed';
      kind = outcome.kind;
      source = typeof outcome.source === 'string' && outcome.source ? outcome.source : 'draft_button';
      const declared = Number(outcome.confidence);
      confidence = Number.isFinite(declared) && declared >= 0 && declared <= 1
        ? declared
        : source === 'ticket_sent'
          ? SIGNAL_CONFIDENCE.ticket
          : SIGNAL_CONFIDENCE.confirmed;
    } else if (ticketStatus === 'sent') {
      signal = 'confirmed';
      kind = inferKind(draft);
      confidence = SIGNAL_CONFIDENCE.ticket;
      source = 'ticket_sent';
    } else if (draft.status === 'approved' || draft.filledBy === 'manual') {
      signal = 'proxy';
      kind = inferKind(draft);
      if (draft.filledBy === 'manual') {
        confidence = SIGNAL_CONFIDENCE.manualFill;
        source = 'filled_manual';
      } else {
        confidence = SIGNAL_CONFIDENCE.approved;
        source = 'ticket_approved';
      }
    } else if (hasEditedTimeline(draft)) {
      signal = 'observedEdit';
      kind = inferKind(draft) ?? 'modified';
      confidence = SIGNAL_CONFIDENCE.editOnly;
      source = 'timeline_edit';
    } else {
      signal = 'unconfirmed';
      kind = null;
      confidence = 0;
      source = null;
    }
    const stats = diffStatsOf(draft, signal === 'confirmed' ? outcome : null);
    const generatedBody = generatedBodyOf(draft);
    const finalBody = finalBodyOf(draft);
    const finalHash = typeof outcome?.finalHash === 'string' && outcome.finalHash
      ? outcome.finalHash
      : hashText(finalBody || generatedBody);
    const learned = draft.learned && typeof draft.learned === 'object' ? draft.learned : null;
    const learnedRuleIds = learned && Array.isArray(learned.ruleIds)
      ? learned.ruleIds.filter((id) => typeof id === 'string' && id).slice(0, 8)
      : [];
    const ageDays = Math.max(0, (now.getTime() - eventTime) / DAY_MS);
    const weight = Math.min(1, 0.5 ** (ageDays / cfg.recencyHalfLifeDays));
    return {
      draft,
      draftId: draft.id,
      platform: typeof draft.platform === 'string' ? draft.platform : 'amazon',
      storeName: typeof draft.storeName === 'string' ? draft.storeName : '',
      buyer: typeof draft.buyer === 'string' ? draft.buyer : '',
      intent,
      intentLabel: INTENT_LABEL[intent] ?? intent,
      eventAt,
      eventTime,
      eventDateKey,
      signal,
      kind,
      confidence,
      source,
      similarity: round(stats.similarity, 3),
      lengthBefore: stats.lengthBefore,
      lengthAfter: stats.lengthAfter,
      tags: stats.tags.slice(),
      removed: stats.removed.slice(),
      added: stats.added.slice(),
      generatedBody,
      finalBody,
      finalHash,
      learnedRuleIds,
      ageDays: round(ageDays, 3),
      weight: round(weight, 6),
      fingerprint: [eventAt, kind ?? 'none', finalHash].join('|'),
      evidenceAllowed: true,
    };
  }

  /** 收集窗口内的样本（按事件时间升序，顺序稳定）。 */
  function collectSamples(cfg, fromKey, toKey, now) {
    const ticketMap = ticketStatusByDraft();
    const samples = [];
    for (const draft of draftItems()) {
      if (!draft || typeof draft !== 'object') continue;
      const draftId = typeof draft.id === 'string' ? draft.id.trim() : '';
      if (!draftId) continue;
      const eventAt = eventAtOf(draft);
      if (!eventAt) continue;
      const eventTime = Date.parse(eventAt);
      if (!Number.isFinite(eventTime)) continue;
      const eventDateKey = dateKeyOf(new Date(eventTime), cfg.timezone);
      if (!eventDateKey) continue;
      if (fromKey && eventDateKey < fromKey) continue;
      if (toKey && eventDateKey > toKey) continue;
      const sample = buildSample(draft, eventAt, eventTime, eventDateKey, ticketMap, cfg, now);
      if (sample) samples.push(sample);
    }
    samples.sort((a, b) => a.eventTime - b.eventTime || (a.draftId < b.draftId ? -1 : a.draftId > b.draftId ? 1 : 0));
    return samples;
  }

  /* ── 规则提炼 ── */

  /** 一段文本里可学习的短语（先按句，整段合格才整段）。 */
  function phrasesOf(text) {
    const out = [];
    const seen = new Set();
    const sentences = splitSentences(text);
    const candidates = sentences.length > 0 ? sentences : [normalizeBody(text)];
    for (const candidate of candidates) {
      const phrase = normalizeBody(candidate).replace(/\s+/g, ' ');
      if (!phrase || seen.has(phrase)) continue;
      seen.add(phrase);
      out.push(phrase);
      if (out.length >= 2) break;
    }
    return out;
  }

  /**
   * 从一次「改过」的 diff 里提炼候选规则。
   *
   * 对应关系：删掉的句子 → drop；新增的句子 → insert（锚点=最终正文里的前一段）；
   * 一对一替换 → replace。这些只是**候选**，要过阈值才会自动启用。
   * @param {object} details - diffDetails 结果。
   * @returns {Array<{kind: string, from: string, to: string, anchor: string|null}>} 候选。
   */
  function candidatesFromDetails(details) {
    const out = [];
    const seen = new Set();
    const push = (kind, from, to, anchor) => {
      if (out.length >= 8) return;
      const key = [kind, from, to, anchor ?? ''].join('\u0001');
      if (seen.has(key)) return;
      if (kind === 'drop' && !from) return;
      if (kind === 'replace' && (!from || !to)) return;
      if (kind === 'insert' && (!to || !anchor)) return;
      seen.add(key);
      out.push({ kind, from, to, anchor: anchor ?? null });
    };
    // 1) 改动段内的句子配对
    for (const pair of details.replacements) {
      const removed = pair.removedSentences.map((text) => normalizeBody(text).replace(/\s+/g, ' '))
        .filter((text) => isLearnable(text))
        .slice(0, 1);
      const added = pair.addedSentences.map((text) => normalizeBody(text).replace(/\s+/g, ' '))
        .filter((text) => isLearnable(text))
        .slice(0, 1);
      if (removed.length > 0 && added.length > 0) push('replace', removed[0], added[0], null);
      else if (removed.length > 0) push('drop', removed[0], '', null);
      else if (added.length > 0) push('insert', '', added[0], normalizeBody(pair.after).replace(/\s+/g, ' '));
    }
    // 2) 整段删除 → drop（按句拆，句子不合格就整段）
    for (const paragraph of details.removedParagraphs) {
      for (const phrase of phrasesOf(paragraph)) push('drop', phrase, '', null);
    }
    // 3) 整段新增 → insert（锚点=新增段在最终正文里的前一段）
    for (const paragraph of details.addedParagraphs) {
      const index = details.paragraphsAfter.indexOf(paragraph);
      if (index <= 0) continue;
      const anchor = normalizeBody(details.paragraphsAfter[index - 1]).replace(/\s+/g, ' ');
      for (const phrase of phrasesOf(paragraph)) push('insert', '', phrase, anchor);
    }
    return out;
  }

  /** 短语是否可学习（与 diff.learnablePhrase 同口径：规则 from/to 的硬门槛）。 */
  function isLearnable(text) {
    if (typeof text !== 'string') return false;
    const value = normalizeBody(text).replace(/\s+/g, ' ').trim();
    if (value.length < 15 || value.length > LEARNING_CAPS.phraseChars) return false;
    if (/[0-9]/.test(value)) return false;
    if (value.includes('@')) return false;
    if (/\bhttps?:\/\//i.test(value) || /\bwww\./i.test(value)) return false;
    if (/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(value)) return false;
    if (value.includes('{{') || value.includes('}}')) return false;
    if (/^(?:hi|hello|hey|dear|greetings)\b/i.test(value)) return false;
    if (/^(?:best|kind|warm|many|with)\s+(?:regards|wishes)\b/i.test(value)) return false;
    return true;
  }

  /** 找同 scope/kind/from/to 的规则。 */
  function findRule(profile, scope, kind, from, to) {
    return profile.rules.find(
      (rule) => rule.scope === scope && rule.kind === kind && rule.from === from && rule.to === to,
    ) ?? null;
  }

  /** 规则摘要（报告 ruleChanges 用；不含正文细节，UI 足够展示）。 */
  function ruleSummary(rule) {
    return {
      id: rule.id,
      kind: rule.kind,
      scope: rule.scope,
      status: rule.status,
      origin: rule.origin,
      from: snippet(rule.from, 120),
      to: snippet(rule.to, 120),
    };
  }

  /**
   * 吸收规则证据：对每条「改过且相似度 ≥0.45」的样本累加支持度。
   *
   * 新近度权重 w = 0.5^(ageDays/半衰期)；support += w*confidence；
   * strongSupport 只累加 confidence>=0.6 的部分。insert 永不自动 active。
   */
  function absorbEvidence(profile, samples, cfg, now, tracker) {
    const nowIso = now.toISOString();
    for (const sample of samples) {
      if (!sample.evidenceAllowed) continue;
      if (!(sample.confidence > 0)) continue;
      if (sample.kind !== 'modified') continue;
      if (!sample.generatedBody || !sample.finalBody) continue;
      const details = diffDetails(sample.generatedBody, sample.finalBody);
      if (details.similarity < 0.45) continue;
      const candidates = candidatesFromDetails(details);
      // v0.19.1：规则按「样本平台 + 意图」建作用域 —— 亚马逊的改法只学给亚马逊，
      // TikTok 的只学给 TikTok；旧的 intent-only 规则继续存在，作为跨平台兜底。
      const samplePlatform = normalizePlatformId(sample.platform);
      const scope = samplePlatform
        ? 'platform:' + samplePlatform + '|intent:' + sample.intent
        : 'intent:' + sample.intent;
      for (const candidate of candidates) {
        const supportAdd = sample.weight * sample.confidence;
        const strongAdd = sample.confidence >= STRONG_CONFIDENCE ? supportAdd : 0;
        let rule = findRule(profile, scope, candidate.kind, candidate.from, candidate.to);
        if (!rule) {
          rule = {
            id: ruleIdFor(scope, candidate.kind, candidate.from, candidate.to),
            scope,
            kind: candidate.kind,
            from: candidate.from,
            to: candidate.to,
            anchor: candidate.anchor ?? null,
            support: supportAdd,
            strongSupport: strongAdd,
            distinct: 1,
            strongDistinct: sample.confidence >= STRONG_CONFIDENCE ? 1 : 0,
            confidence: confidenceOf(supportAdd),
            status: 'candidate',
            origin: 'auto',
            applied: 0,
            kept: 0,
            reverted: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
            firstSeenAt: nowIso,
            lastSeenAt: nowIso,
            lastAppliedAt: null,
          };
          profile.rules.push(rule);
          tracker.added.add(rule.id);
          continue;
        }
        // 人工停用/丢弃的规则只更新「最后出现时间」，绝不自动重新启用。
        rule.support += supportAdd;
        rule.strongSupport += strongAdd;
        rule.distinct += 1;
        if (sample.confidence >= STRONG_CONFIDENCE) rule.strongDistinct += 1;
        rule.updatedAt = nowIso;
        rule.lastSeenAt = nowIso;
        if (!rule.anchor && candidate.anchor) rule.anchor = candidate.anchor;
        rule.confidence = confidenceOf(rule.support);
        if (rule.status === 'candidate' && rule.kind !== 'insert') {
          if (
            rule.strongSupport >= AUTO_ACTIVE.strongSupport
            && rule.strongDistinct >= AUTO_ACTIVE.strongDistinct
            && rule.confidence >= AUTO_ACTIVE.confidence
            && cfg.applyMode === 'safe'
          ) {
            rule.status = 'active';
          }
        }
        tracker.updated.add(rule.id);
      }
    }
  }

  /** 规则效果在最终正文里还在不在：kept / reverted / null（判断不了）。 */
  function ruleEffectState(rule, finalBody) {
    const flat = normalizeBody(finalBody).replace(/\s+/g, ' ');
    if (!flat) return null;
    const contains = (phrase) => {
      const needle = normalizeBody(phrase).replace(/\s+/g, ' ');
      return needle ? flat.includes(needle) : false;
    };
    if (rule.kind === 'drop') return contains(rule.from) ? 'reverted' : 'kept';
    if (rule.kind === 'replace') {
      if (contains(rule.from)) return 'reverted';
      if (contains(rule.to)) return 'kept';
      return null;
    }
    if (rule.kind === 'insert') return contains(rule.to) ? 'kept' : 'reverted';
    return null;
  }

  /**
   * 闭环：统计本周草稿套用过的规则被保留/被回退的情况。
   *
   * 保留 → kept++；回退 → reverted++ 且扣减支持度。
   * 连续回退的 active 规则降级：回退比例 >50% 且 applied>=5 → candidate；>80% 且 applied>=8 → retired。
   */
  function applyClosure(profile, samples, cfg, now, tracker) {
    const nowIso = now.toISOString();
    for (const sample of samples) {
      if (!sample.evidenceAllowed) continue;
      if (!Array.isArray(sample.learnedRuleIds) || sample.learnedRuleIds.length === 0) continue;
      for (const ruleId of sample.learnedRuleIds) {
        const rule = profile.rules.find((entry) => entry.id === ruleId);
        if (!rule) continue;
        rule.applied += 1;
        rule.lastAppliedAt = sample.eventAt;
        if (sample.kind === 'accepted' || sample.kind === 'modified') {
          const state = ruleEffectState(rule, sample.finalBody);
          if (state === 'kept') {
            rule.kept += 1;
          } else if (state === 'reverted') {
            rule.reverted += 1;
            const deduction = sample.weight * Math.max(0.4, sample.confidence);
            rule.support = Math.max(0, rule.support - deduction);
            if (sample.confidence >= STRONG_CONFIDENCE) {
              rule.strongSupport = Math.max(0, rule.strongSupport - deduction);
            }
          }
        }
        rule.updatedAt = nowIso;
        rule.confidence = confidenceOf(rule.support);
        tracker.updated.add(rule.id);
        if (rule.status === 'active' && rule.applied >= REVERT.minApplied) {
          const ratio = rule.reverted / rule.applied;
          if (ratio > REVERT.retireRatio && rule.applied >= REVERT.retireMinApplied) {
            rule.status = 'retired';
            tracker.retired.add(rule.id);
          } else if (ratio > REVERT.demoteRatio) {
            rule.status = 'candidate';
          }
        }
      }
    }
  }

  /** 把 tracker 里的 id 集合翻成规则摘要数组（规则可能已在裁剪中被删掉）。 */
  function finalizeRuleChanges(profile, tracker) {
    const byId = new Map(profile.rules.map((rule) => [rule.id, rule]));
    const build = (ids) => [...ids].map((id) => byId.get(id)).filter(Boolean).map(ruleSummary);
    return { added: build(tracker.added), updated: build(tracker.updated), retired: build(tracker.retired) };
  }

  /* ── 去年同期 ── */

  /**
   * 算去年同期：把当前窗口的每一天平移一年，按 ISO 周查 seasonal 桶。
   *
   * scale = min(1, seasonalWeight * S_cur / S_prior)：去年数据只能以「不超过 25%」
   * 的权重参与率计算（seasonalWeight 默认 0.25），去年样本量远大于今年时还会继续缩小。
   */
  function computeSeasonal(samples, windowStart, windowDays, cfg, now) {
    const seasonal = loadSeasonal();
    const years = seasonal.years ?? {};
    const nowKey = dateKeyOf(now, cfg.timezone) ?? windowStart;
    const dayWeights = [];
    for (let offset = 0; offset < windowDays; offset += 1) {
      const dateKey = addDaysKey(windowStart, offset);
      if (!dateKey) continue;
      const priorDateKey = shiftYearKey(dateKey, -1);
      const prior = priorDateKey ? isoWeekOfDateKey(priorDateKey) : null;
      const weight = Math.min(1, 0.5 ** (Math.max(0, daysBetweenKeys(dateKey, nowKey)) / cfg.recencyHalfLifeDays));
      dayWeights.push({
        dateKey,
        weight,
        priorYear: prior?.year ?? null,
        priorWeek: prior && prior.week ? 'W' + String(prior.week).padStart(2, '0') : null,
      });
    }
    const build = (intent) => {
      const totals = { n: 0, accepted: 0, modified: 0, unused: 0 };
      const weeks = new Set();
      let weightedPrior = 0;
      for (const day of dayWeights) {
        if (!day.priorYear || !day.priorWeek) continue;
        const bucket = years[String(day.priorYear)]?.[day.priorWeek];
        if (!bucket) continue;
        const counts = bucket[intent ?? 'global'];
        if (!counts || counts.n <= 0) continue;
        weeks.add(day.priorYear + '-' + day.priorWeek);
        totals.n += counts.n;
        totals.accepted += counts.accepted;
        totals.modified += counts.modified;
        totals.unused += counts.unused;
        weightedPrior += counts.n * day.weight;
      }
      const determinate = totals.accepted + totals.modified;
      const priorAcceptance = determinate > 0 ? round(totals.accepted / determinate, 3) : null;
      const priorEdit = determinate > 0 ? round(totals.modified / determinate, 3) : null;
      const currentList = intent ? samples.filter((sample) => sample.intent === intent) : samples;
      const currentDeterminate = currentList.filter(
        (sample) => sample.kind === 'accepted' || sample.kind === 'modified',
      );
      const currentAccepted = currentDeterminate.filter((sample) => sample.kind === 'accepted').length;
      const currentWeighted = currentDeterminate.reduce((sum, sample) => sum + sample.weight, 0);
      const used = weeks.size > 0 && totals.n > 0;
      const scale = used && weightedPrior > 0 && currentWeighted > 0
        ? round(Math.min(1, cfg.seasonalWeight * (currentWeighted / weightedPrior)), 3)
        : 0;
      // S_prior*scale 参与率计算：把缩放后的去年样本并进今年的分子/分母。
      const scaledDeterminate = determinate * scale;
      const scaledAccepted = totals.accepted * scale;
      const blendedDenominator = currentDeterminate.length + scaledDeterminate;
      const blendedAcceptance = blendedDenominator > 0
        ? round((currentAccepted + scaledAccepted) / blendedDenominator, 3)
        : null;
      const scaledModified = totals.modified * scale;
      const blendedEdit = blendedDenominator > 0
        ? round((currentDeterminate.length - currentAccepted + scaledModified) / blendedDenominator, 3)
        : null;
      return {
        used,
        weeks: [...weeks].sort(),
        samples: totals.n,
        acceptanceRate: blendedAcceptance,
        editRate: blendedEdit,
        contribution: scale,
        priorAcceptanceRate: priorAcceptance,
        priorEditRate: priorEdit,
      };
    };
    const overall = build(null);
    const byIntent = {};
    for (const intent of INTENTS) {
      const currentCount = samples.some((sample) => sample.intent === intent);
      if (!currentCount) continue;
      byIntent[intent] = build(intent);
    }
    return { overall, byIntent };
  }

  /* ── 报告 ── */

  /** 计数排序：{tag: count} → [{tag, count}]。 */
  function topTagList(counts, limit) {
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
      .slice(0, limit);
  }

  /** 短语排序：{text: count} → [{text, count}]（文本截到 160 字）。 */
  function topPhraseList(counts, limit) {
    return [...counts.entries()]
      .map(([text, count]) => ({ text: snippet(text, 160), count }))
      .sort((a, b) => b.count - a.count || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
      .slice(0, limit);
  }

  /** 累计标签/短语计数。 */
  function accumulateTags(samples) {
    const tags = new Map();
    const removed = new Map();
    const added = new Map();
    for (const sample of samples) {
      for (const tag of sample.tags) tags.set(tag, (tags.get(tag) ?? 0) + 1);
      for (const text of sample.removed) removed.set(text, (removed.get(text) ?? 0) + 1);
      for (const text of sample.added) added.set(text, (added.get(text) ?? 0) + 1);
    }
    return { tags, removed, added };
  }

  /** 中位数（空数组返回 null）。 */
  function median(values) {
    if (!Array.isArray(values) || values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
  }

  /**
   * 组装周报内容（纯计算，不写盘）。
   */
  function buildReport(context) {
    const {
      samples, cfg, reason, runId, now, windowStart, windowEnd, ruleChanges, seasonal, memory,
      styleChanges,
    } = context;
    const totals = { confirmed: 0, proxy: 0, observedEdit: 0, unconfirmed: 0, unused: 0 };
    for (const sample of samples) totals[sample.signal] += 1;
    const total = samples.length;
    const determinate = samples.filter((sample) => sample.kind === 'accepted' || sample.kind === 'modified');
    const confirmedDeterminate = determinate.filter((sample) => sample.signal === 'confirmed');
    const acceptedConfirmed = confirmedDeterminate.filter((sample) => sample.kind === 'accepted').length;
    const modifiedConfirmed = confirmedDeterminate.filter((sample) => sample.kind === 'modified').length;
    const coverage = total > 0 ? round((totals.confirmed + totals.proxy) / total, 3) : 0;
    const acceptanceConfirmed = confirmedDeterminate.length > 0
      ? round(acceptedConfirmed / confirmedDeterminate.length, 3)
      : null;
    const editObserved = determinate.length > 0
      ? round(determinate.filter((sample) => sample.kind === 'modified').length / determinate.length, 3)
      : null;
    const discard = total > 0 ? round(totals.unused / total, 3) : null;

    const intentNames = [...new Set(samples.map((sample) => sample.intent))].sort();
    const byIntent = intentNames.map((intent) => {
      const list = samples.filter((sample) => sample.intent === intent);
      const listDeterminate = list.filter((sample) => sample.kind === 'accepted' || sample.kind === 'modified');
      const listConfirmed = listDeterminate.filter((sample) => sample.signal === 'confirmed');
      const listAcceptedConfirmed = listConfirmed.filter((sample) => sample.kind === 'accepted').length;
      const listModifiedConfirmed = listConfirmed.filter((sample) => sample.kind === 'modified').length;
      const listAccepted = listDeterminate.filter((sample) => sample.kind === 'accepted').length;
      const counts = accumulateTags(list);
      const deltas = listDeterminate.map((sample) => sample.lengthAfter - sample.lengthBefore);
      const seasonalIntent = seasonal.byIntent[intent] ?? {
        used: false,
        weeks: [],
        samples: 0,
        acceptanceRate: null,
        editRate: null,
        contribution: 0,
      };
      return {
        intent,
        intentLabel: INTENT_LABEL[intent] ?? intent,
        samples: list.length,
        confirmed: list.filter((sample) => sample.signal === 'confirmed').length,
        acceptedConfirmed: listAcceptedConfirmed,
        modifiedConfirmed: listModifiedConfirmed,
        observedEdits: list.filter((sample) => sample.signal === 'observedEdit').length,
        unused: list.filter((sample) => sample.signal === 'unused').length,
        acceptanceConfirmed: listConfirmed.length > 0
          ? round(listAcceptedConfirmed / listConfirmed.length, 3)
          : null,
        editObserved: listDeterminate.length > 0
          ? round((listDeterminate.length - listAccepted) / listDeterminate.length, 3)
          : null,
        medianLengthDelta: median(deltas),
        topTags: topTagList(counts.tags, LEARNING_CAPS.topPhrases),
        topRemoved: topPhraseList(counts.removed, LEARNING_CAPS.topPhrases),
        topAdded: topPhraseList(counts.added, LEARNING_CAPS.topPhrases),
        seasonal: {
          used: seasonalIntent.used,
          acceptanceRate: seasonalIntent.acceptanceRate,
          editRate: seasonalIntent.editRate,
          contribution: seasonalIntent.contribution,
        },
      };
    });

    const overallCounts = accumulateTags(samples);
    const heavyRewrite = samples.filter((sample) => sample.tags.includes('heavy_rewrite')).length;
    const weeks = isoWeekOfDateKey(windowEnd)?.key ?? null;

    // 逐日明细：月压缩会把已过月的周报 days 折叠进 seasonal。
    const dayMap = new Map();
    for (let offset = 0; offset < cfg.windowDays; offset += 1) {
      const dateKey = addDaysKey(windowStart, offset);
      if (!dateKey) continue;
      dayMap.set(dateKey, {
        date: dateKey,
        isoWeek: isoWeekOfDateKey(dateKey).key,
        intents: {},
        totals: { n: 0, accepted: 0, modified: 0, unused: 0 },
      });
    }
    for (const sample of samples) {
      const day = dayMap.get(sample.eventDateKey);
      if (!day) continue;
      const bucket = day.intents[sample.intent] ?? (day.intents[sample.intent] = { n: 0, accepted: 0, modified: 0, unused: 0 });
      bucket.n += 1;
      day.totals.n += 1;
      if (sample.kind === 'accepted') {
        bucket.accepted += 1;
        day.totals.accepted += 1;
      } else if (sample.kind === 'modified') {
        bucket.modified += 1;
        day.totals.modified += 1;
      } else if (sample.kind === 'unused') {
        bucket.unused += 1;
        day.totals.unused += 1;
      }
    }

    const notes = [];
    notes.push('窗口 ' + cfg.windowDays + ' 天内共 ' + total + ' 条草稿样本。');
    if (total === 0) notes.push('窗口内没有草稿：本报告只记录调度与记忆体积，不产生规则证据。');
    if (confirmedDeterminate.length < 3) notes.push('明确确认样本不足 3 条，接受率仅供参考。');
    if (heavyRewrite > 0) notes.push('重写样本 ' + heavyRewrite + ' 条（相似度 < 0.45），未参与规则提炼。');
    if (!seasonal.overall.used) notes.push('去年同期无数据，季节性对比未参与率计算。');
    if (cfg.applyMode !== 'safe') notes.push('当前 applyMode=' + cfg.applyMode + '：自动规则不会被启用（review 只套人工规则，off 不套用）。');
    notes.push(
      '规则变化：新增 ' + ruleChanges.added.length + ' 条 / 更新 ' + ruleChanges.updated.length
      + ' 条 / 退役 ' + ruleChanges.retired.length + ' 条。',
    );
    // v0.19.1：按平台新增的口吻样本（亚马逊来自浏览器真实回复，其它平台来自已确认草稿）。
    if (styleChanges && styleChanges.replies > 0) {
      const parts = Object.entries(styleChanges.platforms ?? {})
        .filter(([, count]) => Number(count) > 0)
        .map(([id, count]) => platformLabelOf(id) + ' ' + count);
      notes.push('本次按平台新增口吻样本 ' + styleChanges.replies + ' 条（' + parts.join(' / ') + '）。');
    }

    return {
      version: 1,
      week: context.week,
      runId,
      reason,
      generatedAt: now.toISOString(),
      window: {
        from: windowStart,
        to: windowEnd,
        days: cfg.windowDays,
        timezone: cfg.timezone,
      },
      sample: {
        confirmed: totals.confirmed,
        proxy: totals.proxy,
        observedEdit: totals.observedEdit,
        unconfirmed: totals.unconfirmed,
        unused: totals.unused,
        total,
        coverage,
      },
      rates: {
        acceptanceConfirmed,
        editObserved,
        discard,
        lowConfidence: confirmedDeterminate.length < 3 || coverage < 0.5,
      },
      byIntent,
      topTags: topTagList(overallCounts.tags, LEARNING_CAPS.topPhrases),
      topRemoved: topPhraseList(overallCounts.removed, LEARNING_CAPS.topPhrases),
      topAdded: topPhraseList(overallCounts.added, LEARNING_CAPS.topPhrases),
      heavyRewrite,
      ruleChanges,
      // v0.19.1：本次按平台训练口吻记忆的结果（null = 没开/没有新样本）。
      styleChanges: styleChanges ?? null,
      seasonal: {
        used: seasonal.overall.used,
        weeks: seasonal.overall.weeks,
        samples: seasonal.overall.samples,
        acceptanceRate: seasonal.overall.acceptanceRate,
        editRate: seasonal.overall.editRate,
        contribution: seasonal.overall.contribution,
      },
      memory: {
        beforeBytes: memory.beforeBytes,
        afterBytes: memory.afterBytes,
        capBytes: LEARNING_CAPS.totalBytes,
      },
      days: [...dayMap.values()],
      notes,
    };
  }

  /* ── 周复盘 ── */

  /** 生成 runId。 */
  function newRunId(prefix) {
    return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  /**
   * 跑一次完整周复盘。
   * @param {{reason?: string, windowDays?: number}} [options] - 原因与窗口（手动 7..90）。
   * @returns {object} 周报。
   */
  function runWeekly(options = {}) {
    const cfg = readConfig();
    if (running) throw new LearningError('上一次复盘还在跑，请稍后再试', 409);
    running = true;
    const startedAt = Date.now();
    const now = clock();
    const runId = newRunId('lw');
    const reason = typeof options.reason === 'string' && options.reason.trim()
      ? options.reason.trim().slice(0, 32)
      : 'auto';
    try {
      const stateDoc = loadState();
      const windowDays = options.windowDays === undefined
        ? cfg.windowDays
        : clampInt(options.windowDays, cfg.windowDays, MIN_WINDOW_DAYS, MAX_WINDOW_DAYS);
      const windowEnd = dateKeyOf(now, cfg.timezone) ?? new Date(now.getTime()).toISOString().slice(0, 10);
      const windowStart = addDaysKey(windowEnd, -(windowDays - 1)) ?? windowEnd;
      const beforeBytes = dirBytes(dir);
      const samples = collectSamples({ ...cfg, windowDays }, windowStart, windowEnd, now);

      // 指纹去重：同一份草稿结论没变就不再重复吸收规则证据（报告统计仍用窗口全量）。
      for (const sample of samples) {
        const previous = stateDoc.seen[sample.draftId];
        sample.evidenceAllowed = !previous || previous.fp !== sample.fingerprint;
      }

      const loadedProfile = profileStore.load();
      const workingProfile = {
        version: 1,
        profileVersion: loadedProfile.profileVersion,
        updatedAt: loadedProfile.updatedAt,
        rules: loadedProfile.rules.map((rule) => ({ ...rule })),
      };
      const tracker = { added: new Set(), updated: new Set(), retired: new Set() };
      absorbEvidence(workingProfile, samples, cfg, now, tracker);
      applyClosure(workingProfile, samples, cfg, now, tracker);
      const trimmed = trimProfile(workingProfile, { now });
      let savedProfile = trimmed;
      if (JSON.stringify(loadedProfile.rules) !== JSON.stringify(trimmed.rules)) {
        savedProfile = profileStore.save(trimmed);
      }
      const seasonal = computeSeasonal(samples, windowStart, windowDays, cfg, now);
      const ruleChanges = finalizeRuleChanges(savedProfile, tracker);
      const week = isoWeekOfDateKey(windowEnd).key;
      if (!week) throw new LearningError('无法计算 ISO 周（窗口结束日期非法）', 500);

      // v0.19.1：按平台训练口吻记忆（用已确认发出的草稿正文）。
      // 放在 afterBase 之前：体积统计必须把刚写进去的 style.json 算上。
      let styleChanges = null;
      try {
        styleChanges = trainStyleFromSamples(samples, cfg, now);
      } catch (cause) {
        logWarn(logger, '按平台训练口吻失败（忽略）：' + (cause instanceof Error ? cause.message : cause));
      }

      const afterBase = dirBytes(dir);
      const reportContext = {
        week,
        runId,
        reason,
        now,
        windowStart,
        windowEnd,
        cfg: { ...cfg, windowDays },
        samples,
        ruleChanges,
        styleChanges,
        seasonal,
        memory: {
          beforeBytes,
          afterBytes: afterBase,
          capBytes: LEARNING_CAPS.totalBytes,
        },
      };
      const report = buildReport(reportContext);
      // 报告自己也要占体积：先按估算把 self size 加进去，再写盘（写盘后还有 state 的一两百字节）。
      const estimate = Buffer.byteLength(JSON.stringify(report), 'utf8');
      report.memory.afterBytes = afterBase + estimate;
      const written = writeReportDoc(week, report);
      pruneReports();

      stateDoc.lastWeeklyAt = now.toISOString();
      stateDoc.lastReportWeek = week;
      stateDoc.lastReportSummary = {
        week,
        confirmed: written.sample.confirmed,
        proxy: written.sample.proxy,
        observedEdit: written.sample.observedEdit,
        unconfirmed: written.sample.unconfirmed,
        coverage: written.sample.coverage,
      };
      for (const sample of samples) {
        stateDoc.seen[sample.draftId] = { at: sample.eventAt, fp: sample.fingerprint };
      }
      stateDoc.seen = pruneSeen(stateDoc.seen, now);
      stateDoc.totals.weeklyRuns += 1;
      stateDoc.lastError = null;
      saveState();

      appendAudit({
        kind: 'learning',
        name: 'weekly',
        ok: true,
        detail: {
          runId,
          week,
          windowDays,
          confirmed: written.sample.confirmed,
          proxy: written.sample.proxy,
          observedEdit: written.sample.observedEdit,
          unconfirmed: written.sample.unconfirmed,
          unused: written.sample.unused,
          rulesAdded: written.ruleChanges.added.length,
          rulesUpdated: written.ruleChanges.updated.length,
          rulesRetired: written.ruleChanges.retired.length,
          styleReplies: written.styleChanges?.replies ?? 0,
          beforeBytes: written.memory.beforeBytes,
          afterBytes: written.memory.afterBytes,
          durationMs: Date.now() - startedAt,
        },
      });
      logInfo(logger, '每周复盘完成 ' + week + '：' + written.sample.total + ' 条样本');
      return written;
    } catch (cause) {
      recordError(cause);
      appendAudit({
        kind: 'learning',
        name: 'weekly',
        ok: false,
        errorKind: cause?.kind ?? 'error',
        detail: {
          runId,
          message: (cause instanceof Error ? cause.message : String(cause)).slice(0, 200),
          durationMs: Date.now() - startedAt,
        },
      });
      throw cause;
    } finally {
      running = false;
    }
  }

  /** seen 清理：只保留最近 180 天、最多 1500 条。 */
  function pruneSeen(seen, now) {
    const cutoff = now.getTime() - SEEN_RETENTION_DAYS * DAY_MS;
    const entries = Object.entries(seen).filter(([, value]) => {
      const time = value?.at ? Date.parse(value.at) : NaN;
      return Number.isFinite(time) && time >= cutoff;
    });
    entries.sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? '')));
    const out = {};
    for (const [draftId, value] of entries.slice(0, LEARNING_CAPS.seen)) out[draftId] = value;
    return out;
  }


  /**
   * 用周复盘里「已确认发出」的草稿正文，**按平台**训练口吻记忆（v0.19.1）。
   *
   * 为什么需要这一路语料：浏览器复盘目前只有亚马逊能抓真实回复；TikTok / 沃尔玛等
   * 平台的语料只能来自「人工确认发出 / 工单 sent / 浏览器实测」的草稿最终正文。
   * 每份语料只学一次：`(平台, 回复正文哈希)` 记在 style-seen.json —— 10 天滚动窗口
   * 会让同一份回复连续几周出现，浏览器复盘写入的语料也会登记，避免重复计数。
   *
   * @param {object[]} samples - 周报样本（带 platform / finalBody / finalHash / intent）。
   * @param {object} cfg - readConfig() 的结果。
   * @param {Date} now - 当前时刻。
   * @returns {{replies:number, platforms:Record<string, number>}|null} 训练结果；开关关闭返回 null。
   */
  function trainStyleFromSamples(samples, cfg, now) {
    if (!cfg.styleFromDrafts) return null;
    const seen = loadStyleSeen();
    const replies = [];
    const platforms = {};
    const claimed = [];
    for (const sample of Array.isArray(samples) ? samples : []) {
      if (!sample || sample.signal !== 'confirmed') continue;
      if (sample.kind !== 'accepted' && sample.kind !== 'modified') continue;
      const body = typeof sample.finalBody === 'string' ? sample.finalBody : '';
      if (!body.trim()) continue;
      const platform = normalizePlatformId(sample.platform);
      if (!platform) continue;
      const intent = INTENTS.includes(sample.intent) ? sample.intent : 'inquiry';
      const key = styleSeenKey(
        platform,
        typeof sample.finalHash === 'string' && sample.finalHash ? sample.finalHash : body,
      );
      if (!key || seen[key] || claimed.includes(key)) continue;
      claimed.push(key);
      replies.push({ platform, intent, body, at: sample.eventAt });
      platforms[platform] = (platforms[platform] ?? 0) + 1;
    }
    if (replies.length === 0) return { replies: 0, platforms: {} };
    try {
      const batch = buildStyleBatchFromReplies(replies, { now, timezone: cfg.timezone, source: 'drafts' });
      if (!batch || !(Number(batch.replies) > 0)) return { replies: 0, platforms: {} };
      const merged = mergeStyle(styleStore.load(), batch, { now });
      styleStore.save(merged);
      markStyleSeen(claimed, now);
      return { replies: Number(batch.replies) || replies.length, platforms };
    } catch (cause) {
      logWarn(logger, '按平台训练口吻失败（忽略，不影响周报）：' + (cause instanceof Error ? cause.message : cause));
      return { replies: 0, platforms: {} };
    }
  }

  /* ── 口吻语料指纹（v0.19.1） ─────────────────────────────────────────────
   * 解决的问题：同一份「已发出回复」会在多个周报窗口里反复出现（10 天滚动），
   * 浏览器复盘回填的最终正文又会被下一周周复盘再看到一次。没有指纹去重，
   * 口吻记忆会被同一批语料无限放大。这里按 (平台, 回复正文哈希) 只学一次。
   * ─────────────────────────────────────────────────────────────────────── */

  /** 平台 id 收敛（与 style.js / profile.js 同一口径）；不合法返回空串。 */
  function normalizePlatformId(value) {
    const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return /^[a-z0-9_-]{1,32}$/.test(id) ? id : '';
  }

  /** 平台展示名：优先用适配器自己声明的 label，其次回落内置中文名。 */
  function platformLabelOf(id) {
    const key = normalizePlatformId(id);
    if (!key) return '';
    const label = adapters[key]?.label;
    if (typeof label === 'string' && label.trim()) return label.trim();
    const fallback = {
      amazon: '亚马逊',
      tiktok: 'TikTok Shop',
      walmart: '沃尔玛',
      shein: 'SHEIN',
      temu: 'TEMU',
      'lark-mail': '飞书邮箱',
    };
    return fallback[key] ?? key;
  }

  /**
   * 语料指纹 key：`<platform>|<hash 前 16 位>`。
   * @param {string} platform - 平台 id。
   * @param {string} bodyOrHash - 回复正文或已有哈希。
   * @returns {string} key；平台非法返回空串。
   */
  function styleSeenKey(platform, bodyOrHash) {
    const id = normalizePlatformId(platform);
    if (!id) return '';
    const raw = String(bodyOrHash ?? '');
    const hash = /^[0-9a-f]{16,64}$/i.test(raw) ? raw.toLowerCase() : hashText(normalizeBody(raw));
    return id + '|' + hash.slice(0, 16);
  }

  /** 收敛 style-seen 条目表（坏 key/坏时间丢弃；最多存两倍上限，读完即裁）。 */
  function normalizeStyleSeen(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = {};
    let count = 0;
    for (const [key, value] of Object.entries(source)) {
      if (count >= STYLE_SEEN_CAP * 2) break;
      const text = String(key ?? '').trim();
      if (!/^[a-z0-9_-]{1,32}\|[0-9a-f]{16}$/.test(text)) continue;
      const at = typeof value === 'string' && Number.isFinite(Date.parse(value))
        ? new Date(value).toISOString()
        : null;
      if (!at) continue;
      out[text] = at;
      count += 1;
    }
    return out;
  }

  /** 读 style-seen（坏文件 → 空表，绝不抛）。 */
  function loadStyleSeen() {
    const parsed = readJsonFile(styleSeenFile);
    if (!parsed || typeof parsed !== 'object') return {};
    return normalizeStyleSeen(parsed.entries ?? parsed);
  }

  /** 指纹表清理：只留最近 180 天，最多 STYLE_SEEN_CAP 条。 */
  function pruneStyleSeen(entries, now) {
    const cutoff = now.getTime() - STYLE_SEEN_RETENTION_DAYS * DAY_MS;
    const list = Object.entries(entries ?? {})
      .filter(([, at]) => {
        const time = typeof at === 'string' ? Date.parse(at) : NaN;
        return Number.isFinite(time) && time >= cutoff;
      })
      .sort((a, b) => String(b[1]).localeCompare(String(a[1])));
    const out = {};
    for (const [key, at] of list.slice(0, STYLE_SEEN_CAP)) out[key] = at;
    return out;
  }

  /** 落盘 style-seen（失败只 warn —— 丢指纹的后果只是可能多学一次）。 */
  function saveStyleSeen(entries, now) {
    try {
      writeJsonAtomic(styleSeenFile, {
        version: 1,
        updatedAt: (now ?? clock()).toISOString(),
        entries: pruneStyleSeen(entries, now ?? clock()),
      });
    } catch (cause) {
      logWarn(logger, '口吻语料指纹落盘失败（忽略）：' + (cause instanceof Error ? cause.message : cause));
    }
  }

  /**
   * 把一组已学过的回复登记进 style-seen。
   * @param {string[]} keys - styleSeenKey 的结果（空串自动跳过）。
   * @param {Date} now - 当前时刻。
   * @returns {number} 实际新增的条数。
   */
  function markStyleSeen(keys, now) {
    const entries = loadStyleSeen();
    let added = 0;
    for (const key of Array.isArray(keys) ? keys : []) {
      if (!key || entries[key]) continue;
      entries[key] = now.toISOString();
      added += 1;
    }
    if (added > 0) saveStyleSeen(entries, now);
    return added;
  }

  /* ── 月压缩 ── */

  /** 把一份周报的 days 折叠进 seasonal 的年份桶。 */
  function foldReportIntoSeasonal(years, doc) {
    const days = Array.isArray(doc.days) ? doc.days : [];
    for (const day of days) {
      const isoKey = typeof day?.isoWeek === 'string' ? day.isoWeek : '';
      const match = /^(\d{4})-W(\d{2})$/.exec(isoKey);
      if (!match) continue;
      const yearKey = match[1];
      const weekKey = 'W' + match[2];
      const bucket = years[yearKey]?.[weekKey]
        ?? ((years[yearKey] = years[yearKey] ?? {}), (years[yearKey][weekKey] = {}));
      const totals = day?.totals && typeof day.totals === 'object' ? day.totals : null;
      if (totals) addCounts(bucket, 'global', totals);
      const intents = day?.intents && typeof day.intents === 'object' ? day.intents : {};
      for (const [intent, counts] of Object.entries(intents)) {
        if (!INTENTS.includes(intent) || !counts || typeof counts !== 'object') continue;
        addCounts(bucket, intent, counts);
      }
    }
  }

  /** 往 seasonal 桶累加计数。 */
  function addCounts(bucket, key, counts) {
    const target = bucket[key] && typeof bucket[key] === 'object'
      ? bucket[key]
      : (bucket[key] = { n: 0, accepted: 0, modified: 0, unused: 0 });
    target.n += Math.round(nonNegative(counts.n));
    target.accepted += Math.round(nonNegative(counts.accepted));
    target.modified += Math.round(nonNegative(counts.modified));
    target.unused += Math.round(nonNegative(counts.unused));
  }

  /** 折叠已过月的周报（本月不折叠），保留最近 3 个 ISO 年。 */
  function foldPastReports(now, cfg) {
    const currentMonth = (dateKeyOf(now, cfg.timezone) ?? new Date(now.getTime()).toISOString().slice(0, 10)).slice(0, 7);
    const seasonal = loadSeasonal();
    const years = { ...(seasonal.years ?? {}) };
    let folded = 0;
    for (const week of listReportWeeks()) {
      const doc = readReportDoc(week);
      if (!doc || typeof doc !== 'object') continue;
      if (typeof doc.foldedAt === 'string' && doc.foldedAt) continue;
      const windowEnd = typeof doc?.window?.to === 'string' ? doc.window.to : week.slice(0, 7);
      if (String(windowEnd).slice(0, 7) >= currentMonth) continue;
      foldReportIntoSeasonal(years, doc);
      doc.foldedAt = now.toISOString();
      try {
        writeJsonAtomic(reportFile(week), doc);
      } catch {
        /* 单份报告改不动不影响整体折叠（下次还会再试） */
      }
      folded += 1;
    }
    const yearKeys = Object.keys(years).sort();
    while (yearKeys.length > SEASONAL_YEARS) delete years[yearKeys.shift()];
    saveSeasonal({ version: 1, updatedAt: now.toISOString(), years });
    return { folded, years: Object.keys(years).length };
  }

  /**
   * 体积超限时的兜底顺序：砍报告示例 → 老周报 → 老 seasonal 年 → 最低分规则。
   * @returns {{actions: string[], profile: object, profileChanged: boolean}} 处理结果。
   */
  function enforceVolume(profile, cfg, now) {
    const actions = [];
    let currentProfile = profile;
    let profileChanged = false;
    let bytes = dirBytes(dir);
    if (bytes <= LEARNING_CAPS.totalBytes) return { actions, profile: currentProfile, profileChanged };

    // 1) 报告里的示例（topRemoved/topAdded 这类长文本）先砍：它们最容易占体积又最不关键。
    for (const week of listReportWeeks()) {
      if (bytes <= LEARNING_CAPS.totalBytes) break;
      const doc = readReportDoc(week);
      if (!doc) continue;
      const beforeSize = Buffer.byteLength(JSON.stringify(doc), 'utf8');
      const shrunk = shrinkReport(doc);
      const afterSize = Buffer.byteLength(JSON.stringify(shrunk), 'utf8');
      if (afterSize >= beforeSize) continue;
      try {
        writeJsonAtomic(reportFile(week), shrunk);
        actions.push('shrink-report:' + week);
        bytes = dirBytes(dir);
      } catch {
        /* 写不动就交给后面的步骤 */
      }
    }
    if (bytes <= LEARNING_CAPS.totalBytes) return { actions, profile: currentProfile, profileChanged };

    // 2) 老周报：最多留一半（至少 6 份）。
    const weeks = listReportWeeks();
    const keep = Math.max(6, Math.ceil(weeks.length / 2));
    let removed = 0;
    while (weeks.length - removed > keep) {
      try {
        fs.rmSync(reportFile(weeks[removed]), { force: true });
        removed += 1;
      } catch {
        break;
      }
    }
    if (removed > 0) {
      actions.push('prune-reports:' + removed);
      bytes = dirBytes(dir);
    }
    if (bytes <= LEARNING_CAPS.totalBytes) return { actions, profile: currentProfile, profileChanged };

    // 3) 老 seasonal 年：保留至少一年。
    const seasonal = loadSeasonal();
    const seasonalYears = { ...(seasonal.years ?? {}) };
    let droppedYears = 0;
    while (Object.keys(seasonalYears).length > 1 && bytes > LEARNING_CAPS.totalBytes) {
      const oldest = Object.keys(seasonalYears).sort().shift();
      delete seasonalYears[oldest];
      droppedYears += 1;
      saveSeasonal({ version: 1, updatedAt: now.toISOString(), years: seasonalYears });
      bytes = dirBytes(dir);
    }
    if (droppedYears > 0) actions.push('drop-seasonal-years:' + droppedYears);
    if (bytes <= LEARNING_CAPS.totalBytes) return { actions, profile: currentProfile, profileChanged };

    // 4) 最低分规则：从候选/退役/自动规则开始丢，人工规则最后才动。
    let nextProfile = trimProfile(currentProfile, { now });
    let guard = 0;
    while (bytes > LEARNING_CAPS.totalBytes && nextProfile.rules.length > 0 && guard < 200) {
      guard += 1;
      const ranked = [...nextProfile.rules].sort((a, b) => {
        const manualA = a.origin === 'manual' ? 1 : 0;
        const manualB = b.origin === 'manual' ? 1 : 0;
        if (manualA !== manualB) return manualA - manualB;
        return ruleScore(a) - ruleScore(b);
      });
      const victim = ranked[0].id;
      nextProfile = { ...nextProfile, rules: nextProfile.rules.filter((rule) => rule.id !== victim) };
      nextProfile = profileStore.save(nextProfile);
      profileChanged = true;
      actions.push('drop-rule:' + victim);
      bytes = dirBytes(dir);
    }
    return { actions, profile: nextProfile, profileChanged };
  }

  /**
   * 跑一次月压缩。
   * @param {{reason?: string}} [options] - 原因。
   * @returns {{summary: object, status: object}} 压缩摘要与状态。
   */
  function compact(options = {}) {
    const cfg = readConfig();
    if (running) throw new LearningError('上一次复盘还在跑，请稍后再试', 409);
    running = true;
    const startedAt = Date.now();
    const now = clock();
    const reason = typeof options.reason === 'string' && options.reason.trim()
      ? options.reason.trim().slice(0, 32)
      : 'auto';
    try {
      const stateDoc = loadState();
      const beforeBytes = dirBytes(dir);
      const loadedProfile = profileStore.load();

      // 1) 先按封顶裁剪（去重/限额），再衰减支持度。
      let profile = trimProfile(loadedProfile, { now });
      for (const rule of profile.rules) {
        const factor = rule.origin === 'manual' ? 0.95 : 0.85;
        rule.support *= factor;
        rule.strongSupport *= factor;
        const seenTime = rule.lastSeenAt ? Date.parse(rule.lastSeenAt) : NaN;
        const ageDays = Number.isFinite(seenTime) ? (now.getTime() - seenTime) / DAY_MS : Infinity;
        // 45 天没再出现、而且一次都没被套用过的规则：再打折，让它在下一轮自然退役。
        if (ageDays > RULE_STALE_DAYS && rule.applied === 0) {
          rule.support *= 0.5;
          rule.strongSupport *= 0.5;
        }
        rule.confidence = confidenceOf(rule.support);
        rule.updatedAt = now.toISOString();
      }
      // 2) 退役：人工规则不自动退役（人采纳过的东西不能用统计算法抹掉）。
      for (const rule of profile.rules) {
        if (rule.origin === 'manual') continue;
        if (rule.status === 'candidate' && rule.support < 0.2) rule.status = 'retired';
        else if (rule.status === 'active' && rule.support < 0.2 && rule.strongSupport < 0.3) rule.status = 'retired';
      }
      // 3) 去重 + 封顶。
      const trimmed = trimProfile(profile, { now });
      for (const rule of trimmed.rules) rule.confidence = confidenceOf(rule.support);
      const rulesRemoved = Math.max(0, loadedProfile.rules.length - trimmed.rules.length);

      // 4) 折叠已过月的周报 + 保留 12 份。
      const fold = foldPastReports(now, cfg);
      const reportsPruned = pruneReports();

      // 5) profile 落盘（只有真的变了才写，避免无意义地推高 profileVersion）。
      let savedProfile = trimmed;
      if (JSON.stringify(loadedProfile.rules) !== JSON.stringify(trimmed.rules)) {
        savedProfile = profileStore.save(trimmed);
      }

      // 6) seen 清理。
      const seenBefore = Object.keys(stateDoc.seen).length;
      stateDoc.seen = pruneSeen(stateDoc.seen, now);
      const seenRemoved = Math.max(0, seenBefore - Object.keys(stateDoc.seen).length);

      // 7) 体积兜底。
      const volume = enforceVolume(savedProfile, cfg, now);
      savedProfile = volume.profile;

      // 8) 口吻记忆也走一遍归一化 + 裁剪（v0.19.0）。它有自己的 96KB 上限；
      //    这里只为了把坏数据/超上限的旧文件在月压缩时收敛一次。
      let styleKept = 0;
      try {
        styleStore.save(styleStore.load());
        // 口吻语料指纹也清一遍：保留最近 180 天、最多 1200 条。
        saveStyleSeen(loadStyleSeen(), now);
        styleKept = Number(styleSnapshot()?.replies) || 0;
      } catch (cause) {
        logWarn(logger, '口吻记忆压缩失败（保留原文件）：' + (cause instanceof Error ? cause.message : cause));
      }

      stateDoc.lastCompactAt = now.toISOString();
      stateDoc.totals.compactRuns += 1;
      stateDoc.lastError = null;
      saveState();

      const afterBytes = dirBytes(dir);
      const seasonal = loadSeasonal();
      const summary = {
        reason,
        beforeBytes,
        afterBytes,
        rulesRemoved,
        rulesKept: savedProfile.rules.length,
        reportsPruned,
        seasonalYears: Object.keys(seasonal.years ?? {}).length,
        foldedReports: fold.folded,
        seenRemoved,
        volumeActions: volume.actions,
        styleReplies: styleKept,
        durationMs: Date.now() - startedAt,
      };
      appendAudit({
        kind: 'learning',
        name: 'compact',
        ok: true,
        detail: {
          reason,
          beforeBytes,
          afterBytes,
          rulesRemoved,
          rulesKept: summary.rulesKept,
          reportsPruned,
          foldedReports: summary.foldedReports,
          seasonalYears: summary.seasonalYears,
          seenRemoved,
          volumeActions: volume.actions.length,
          durationMs: summary.durationMs,
        },
      });
      logInfo(logger, '每月压缩完成：' + beforeBytes + ' → ' + afterBytes + ' 字节');
      return { summary, status: snapshot() };
    } catch (cause) {
      recordError(cause);
      appendAudit({
        kind: 'learning',
        name: 'compact',
        ok: false,
        errorKind: cause?.kind ?? 'error',
        detail: {
          reason,
          message: (cause instanceof Error ? cause.message : String(cause)).slice(0, 200),
          durationMs: Date.now() - startedAt,
        },
      });
      throw cause;
    } finally {
      running = false;
    }
  }

  /* ── 调度 ── */

  /** 这次心跳该不该跑周复盘。 */
  function weeklyDue(now, cfg) {
    if (!cfg.enabled) return false;
    const current = loadState();
    const baseIso = current.lastWeeklyAt ?? current.createdAt;
    const base = baseIso ? new Date(baseIso) : now;
    if (Number.isNaN(base.getTime())) return true;
    const next = nextWeeklyOccurrence(base, cfg.schedule, cfg.timezone);
    return Boolean(next && now.getTime() >= next.getTime());
  }

  /** 这次心跳该不该跑月压缩（首次启用不立刻压，等到第一个计划时刻）。 */
  function compactDue(now, cfg) {
    if (!cfg.enabled) return false;
    const current = loadState();
    const baseIso = current.lastCompactAt ?? current.createdAt;
    const base = baseIso ? new Date(baseIso) : now;
    if (Number.isNaN(base.getTime())) return true;
    const next = nextMonthlyOccurrence(base, cfg.schedule, cfg.timezone);
    return Boolean(next && now.getTime() >= next.getTime());
  }

  /** 心跳判定：先周复盘，再月压缩；互斥、不抛。 */
  function tick() {
    if (running) return { skipped: 'busy', weekly: null, compact: null, error: null };
    const cfg = readConfig();
    if (!cfg.enabled) return { skipped: 'disabled', weekly: null, compact: null, error: null };
    const now = clock();
    const result = { skipped: null, weekly: null, compact: null, error: null };
    try {
      if (weeklyDue(now, cfg)) result.weekly = runWeekly({ reason: 'auto' });
    } catch (cause) {
      result.error = cause instanceof Error ? cause.message : String(cause);
      return result;
    }
    try {
      if (compactDue(now, cfg)) result.compact = compact({ reason: 'auto' });
    } catch (cause) {
      result.error = cause instanceof Error ? cause.message : String(cause);
    }
    return result;
  }

  /* ── 对外查询接口 ── */

  /** 给界面的规则裁剪版（from/to 不超过 240 字）。 */
  function uiRule(rule) {
    return {
      id: rule.id,
      scope: rule.scope,
      // v0.19.1：作用域的结构化信息（global / platform / intent），省得前端再解析字符串。
      scopeInfo: parseScope(rule.scope),
      kind: rule.kind,
      from: snippet(rule.from, 240),
      to: snippet(rule.to, 240),
      anchor: rule.anchor ? snippet(rule.anchor, 240) : null,
      support: round(rule.support, 2),
      strongSupport: round(rule.strongSupport, 2),
      distinct: rule.distinct,
      strongDistinct: rule.strongDistinct,
      confidence: round(rule.confidence, 3),
      status: rule.status,
      origin: rule.origin,
      applied: rule.applied,
      kept: rule.kept,
      reverted: rule.reverted,
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
      lastSeenAt: rule.lastSeenAt,
      lastAppliedAt: rule.lastAppliedAt,
    };
  }

  /** 状态快照（给 /learning/status 与 /health）。 */
  function snapshot() {
    const cfg = readConfig();
    const now = clock();
    const stateDoc = loadState();
    const profile = profileStore.load();
    const profileSnapshot = profileStore.snapshot();
    const seasonal = loadSeasonal();
    const summary = stateDoc.lastReportSummary;
    const baseForWeekly = new Date(
      Math.max(
        now.getTime(),
        Number.isFinite(Date.parse(stateDoc.lastWeeklyAt ?? '')) ? Date.parse(stateDoc.lastWeeklyAt) : 0,
      ),
    );
    const baseForCompact = new Date(
      Math.max(
        now.getTime(),
        Number.isFinite(Date.parse(stateDoc.lastCompactAt ?? '')) ? Date.parse(stateDoc.lastCompactAt) : 0,
      ),
    );
    const nextWeekly = nextWeeklyOccurrence(baseForWeekly, cfg.schedule, cfg.timezone);
    const nextCompact = nextMonthlyOccurrence(baseForCompact, cfg.schedule, cfg.timezone);
    const browserCfg = readBrowserConfig();
    const learning = settings.learning && typeof settings.learning === 'object' ? settings.learning : {};
    // v0.19.1：status 里的平台桶摘要带上展示名（style 层不认识中文名，label 在这里映射）。
    const rawStyle = styleSnapshot();
    const style = rawStyle
      ? {
        ...rawStyle,
        platforms: (Array.isArray(rawStyle.platforms) ? rawStyle.platforms : [])
          .slice(0, 8)
          .map((entry) => ({ ...entry, label: platformLabelOf(entry.id) })),
      }
      : null;
    const browserLastRun = browserLast();
    const deepDraftMode = ['off', 'shadow', 'apply'].includes(learning.deepDraftMode)
      ? learning.deepDraftMode
      : 'off';
    return {
      enabled: cfg.enabled,
      applyMode: cfg.applyMode,
      running,
      schedule: {
        windowDays: cfg.windowDays,
        weekday: cfg.schedule.weekday,
        time: cfg.schedule.time,
        monthlyDay: cfg.schedule.monthlyDay,
        monthlyTime: cfg.schedule.monthlyTime,
        timezone: cfg.timezone,
      },
      lastWeeklyAt: stateDoc.lastWeeklyAt,
      nextWeeklyAt: nextWeekly ? nextWeekly.toISOString() : null,
      lastCompactAt: stateDoc.lastCompactAt,
      nextCompactAt: nextCompact ? nextCompact.toISOString() : null,
      memory: {
        bytes: dirBytes(dir),
        capBytes: LEARNING_CAPS.totalBytes,
        profileBytes: profileSnapshot.bytes,
        reports: listReportWeeks().length,
        seasonalYears: Object.keys(seasonal.years ?? {}).length,
        rules: {
          active: profileSnapshot.rules.active,
          candidate: profileSnapshot.rules.candidate,
          disabled: profileSnapshot.rules.disabled,
          retired: profileSnapshot.rules.retired,
        },
        seen: Object.keys(stateDoc.seen).length,
        // v0.19.0：口吻记忆（和规则分开存、分开算体积）。
        style: style
          ? {
            bytes: style.bytes,
            version: style.version,
            updatedAt: style.updatedAt,
            replies: style.replies,
            generations: style.generations,
            // v0.19.1：各平台桶摘要（UI「分平台口吻记忆」直接画）。
            platforms: Array.isArray(style.platforms) ? style.platforms : [],
          }
          : null,
      },
      dataQuality: {
        lastReportWeek: stateDoc.lastReportWeek,
        confirmed: summary?.confirmed ?? 0,
        proxy: summary?.proxy ?? 0,
        observedEdits: summary?.observedEdit ?? 0,
        unconfirmed: summary?.unconfirmed ?? 0,
        coverage: summary?.coverage ?? 0,
        // 最近一次浏览器复盘写入的真实采用结果（给复盘页提示「这次抓到多少」）。
        browserOutcomes: browserLastRun?.learn?.outcomes
          ? {
            recorded: browserLastRun.learn.outcomes.recorded ?? 0,
            accepted: browserLastRun.learn.outcomes.accepted ?? 0,
            modified: browserLastRun.learn.outcomes.modified ?? 0,
          }
          : null,
      },
      // v0.19.0：浏览器复盘与口吻记忆（界面据此画「按周学习真实回复」区块）。
      browser: {
        enabled: browserCfg.enabled,
        running: browserRunning,
        platforms: reviewPlatforms(),
        lastRun: browserLastRun,
        style,
      },
      style,
      // v0.19.1：设置页/复盘页据此显示「用已确认草稿按平台训练口吻」是否开启。
      styleFromDrafts: cfg.styleFromDrafts,
      deepDraft: {
        mode: deepDraftMode,
        available: Boolean(llmAvailable()),
      },
      lastError: stateDoc.lastError,
    };
  }

  /** 读一份周报；week 为 latest/缺省时取最近一份。 */
  function getReport(week) {
    const stateDoc = loadState();
    let target = typeof week === 'string' ? week.trim() : '';
    if (!target || target.toLowerCase() === 'latest') target = stateDoc.lastReportWeek ?? '';
    if (!target) return { report: null, status: snapshot() };
    const normalized = target.toUpperCase();
    const doc = readReportDoc(normalized);
    return { report: doc, status: snapshot() };
  }

  /** 学习记忆（给界面）。 */
  function getProfile() {
    const cfg = readConfig();
    const profile = profileStore.load();
    return {
      profileVersion: profile.profileVersion,
      updatedAt: profile.updatedAt,
      applyMode: cfg.applyMode,
      rules: profile.rules.map(uiRule),
      caps: { ...LEARNING_CAPS },
    };
  }

  /** 最近的草稿发出结果（给复盘页的样本表）。 */
  function listOutcomes(options = {}) {
    const cfg = readConfig();
    const now = clock();
    const days = clampInt(options.days, 10, 1, 90);
    const signal = typeof options.signal === 'string' && options.signal.trim()
      ? options.signal.trim()
      : 'all';
    const limit = clampInt(options.limit, 50, 1, 100);
    const endKey = dateKeyOf(now, cfg.timezone) ?? new Date(now.getTime()).toISOString().slice(0, 10);
    const startKey = addDaysKey(endKey, -(days - 1)) ?? endKey;
    const samples = collectSamples(cfg, startKey, endKey, now);
    const filtered = samples.filter((sample) => signal === 'all' || sample.signal === signal);
    filtered.sort((a, b) => b.eventTime - a.eventTime || (a.draftId < b.draftId ? -1 : a.draftId > b.draftId ? 1 : 0));
    const items = filtered.slice(0, limit).map((sample) => ({
      draftId: sample.draftId,
      platform: sample.platform,
      storeName: sample.storeName,
      buyer: sample.buyer,
      intent: sample.intent,
      intentLabel: sample.intentLabel,
      eventAt: sample.eventAt,
      signal: sample.signal,
      kind: sample.kind,
      source: sample.source,
      confidence: sample.confidence,
      similarity: sample.similarity,
      lengthBefore: sample.lengthBefore,
      lengthAfter: sample.lengthAfter,
      tags: sample.tags.slice(),
      removed: sample.removed.slice(),
      added: sample.added.slice(),
      generatedSnippet: snippet(sample.generatedBody, 160),
      finalSnippet: snippet(sample.finalBody, 160),
    }));
    return { window: { days }, signal, items };
  }

  /**
   * 人工处置规则：adopt → active/manual；disable；enable；dismiss → retired。
   * @param {string} id - 规则 id。
   * @param {string} action - 动作。
   * @returns {{rule: object, profileVersion: number}} 更新后的规则与版本。
   */
  function updateRule(id, action) {
    const ruleId = typeof id === 'string' ? id.trim() : '';
    if (!ruleId) throw new LearningError('缺少规则 id', 400);
    const act = typeof action === 'string' ? action.trim() : '';
    if (!['adopt', 'disable', 'enable', 'dismiss'].includes(act)) {
      throw new LearningError('action 必须是 adopt / disable / enable / dismiss', 400);
    }
    const profile = profileStore.load();
    const rule = profile.rules.find((entry) => entry.id === ruleId);
    if (!rule) throw new LearningError('规则不存在：' + ruleId, 404);
    if (act === 'adopt') {
      rule.status = 'active';
      rule.origin = 'manual';
    } else if (act === 'disable') {
      rule.status = 'disabled';
    } else if (act === 'enable') {
      rule.status = 'active';
    } else {
      rule.status = 'retired';
    }
    rule.updatedAt = clock().toISOString();
    rule.confidence = confidenceOf(rule.support);
    const saved = profileStore.save(profile);
    const updated = saved.rules.find((entry) => entry.id === ruleId) ?? rule;
    return { rule: uiRule(updated), profileVersion: saved.profileVersion };
  }

  /** 套用学习规则（巡逻调用；任何异常都返回 null，绝不让巡逻失败）。 */
  function apply(body, applyOptions = {}) {
    try {
      const cfg = readConfig();
      if (!cfg.enabled || cfg.applyMode === 'off') return null;
      const result = profileStore.apply(body, {
        intent: applyOptions.intent,
        // v0.19.1：平台决定哪些「分平台规则」可以套；没有传就只用 global/跨平台规则。
        platform: applyOptions.platform,
        applyMode: cfg.applyMode,
      });
      if (!result) return null;
      return {
        body: result.body,
        ruleIds: result.ruleIds,
        profileVersion: result.profileVersion,
      };
    } catch (cause) {
      logWarn(logger, '学习规则套用失败（继续用模板原文）：' + (cause instanceof Error ? cause.message : cause));
      return null;
    }
  }


  /* ── 浏览器复盘与口吻记忆（v0.19.0） ───────────────────────────────────── */

  /**
   * 当前可用的「按周抓取」平台清单（给界面做选项；不认识平台本身）。
   * @returns {Array<{id:string,label:string,supported:boolean,verified:boolean,note:string,defaultOn:boolean}>} 平台列表。
   */
  function reviewPlatforms() {
    const configured = readBrowserConfig().platforms;
    const out = [];
    for (const [id, adapter] of Object.entries(adapters)) {
      const review = adapter && typeof adapter === 'object' ? adapter.review : null;
      if (!review || review.supported !== true) continue;
      out.push({
        id,
        label: typeof adapter.label === 'string' && adapter.label ? adapter.label : id,
        supported: true,
        verified: review.verified === true,
        note: typeof review.note === 'string' ? review.note.slice(0, 300) : '',
        defaultOn: configured.includes(id),
      });
    }
    // 设置里勾了、但当前没有这个平台的能力：也给一条，界面才能解释「为什么点了没扫这家」。
    for (const id of configured) {
      if (out.some((entry) => entry.id === id)) continue;
      out.push({
        id,
        label: id,
        supported: false,
        verified: false,
        note: '当前版本没有这个平台的按周抓取能力',
        defaultOn: true,
      });
    }
    return out;
  }

  /** 口吻记忆的界面摘要（字节/版本/样本数；读不出来就是 null）。 */
  function styleSnapshot() {
    try {
      return styleStore.snapshot();
    } catch (cause) {
      logWarn(logger, '读口吻记忆失败：' + (cause instanceof Error ? cause.message : cause));
      return null;
    }
  }

  /**
   * 生成时取口吻建议（巡逻的 compose 层调用）。
   *
   * 任何异常都返回 null —— 生成草稿不能因为「记忆文件坏了」而失败。
   * @param {{platform?:string, intent?:string, language?:string}} [query] - 查询。
   * @returns {object|null} styleGuidance 结果。
   */
  function styleGuidanceFor(query = {}) {
    try {
      return styleGuidance(styleStore.load(), {
        platform: typeof query.platform === 'string' ? query.platform : null,
        intent: typeof query.intent === 'string' ? query.intent : null,
        language: typeof query.language === 'string' ? query.language : 'en',
      });
    } catch (cause) {
      logWarn(logger, '生成口吻建议失败（忽略）：' + (cause instanceof Error ? cause.message : cause));
      return null;
    }
  }

  /**
   * 读口吻记忆（给 GET /learning/style）。
   *
   * v0.19.1 起返回「每个平台一份示例 guidance」：UI 能直接看出「回复亚马逊时用哪套口吻、
   * 回复 TikTok 时用哪套」，以及该平台是走自己的桶还是回落全局（scope 字段）。
   * @returns {{style: object|null, guidanceSample: object|null, guidanceSamples: object, platformLabels: object}} 结果。
   */
  function getStyle() {
    let doc;
    try {
      doc = styleStore.load();
    } catch (cause) {
      logWarn(logger, '读口吻记忆失败（返回空记忆）：' + (cause instanceof Error ? cause.message : cause));
      doc = null;
    }
    const platformIds = [];
    for (const id of Object.keys(doc?.platforms ?? {})) {
      if (normalizePlatformId(id) && !platformIds.includes(id)) platformIds.push(id);
    }
    for (const id of Object.keys(adapters)) {
      if (adapters[id]?.kind !== 'store') continue;
      if (normalizePlatformId(id) && !platformIds.includes(id)) platformIds.push(id);
    }
    for (const id of readBrowserConfig().platforms) {
      if (normalizePlatformId(id) && !platformIds.includes(id)) platformIds.push(id);
    }
    const guidanceSamples = {};
    const platformLabels = {};
    for (const id of platformIds.slice(0, 8)) {
      platformLabels[id] = platformLabelOf(id);
      try {
        guidanceSamples[id] = styleGuidance(doc, { platform: id, intent: null, language: 'en' });
      } catch {
        guidanceSamples[id] = null;
      }
    }
    const guidanceSample = guidanceSamples.amazon ?? Object.values(guidanceSamples)[0] ?? null;
    return { style: doc ?? null, guidanceSample, guidanceSamples, platformLabels };
  }

  /** 上次浏览器复盘的落盘摘要（没有就是 null）。 */
  function browserLast() {
    const parsed = readJsonFile(browserLastFile);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  }

  /**
   * 浏览器复盘状态（给界面轮询）。
   *
   * 跑的过程中用采集器的实时状态；跑完就从落盘摘要里读 —— 这样页面刷新/重启后
   * 仍然看得到「上次抓了多少、哪几家失败」，而不是只剩一个空进度条。
   * @returns {{running:boolean, run:object|null}} 状态。
   */
  function browserStatus() {
    if (browserRunning && collector) {
      try {
        const status = collector.status();
        return { running: true, run: status?.run ?? null };
      } catch {
        return { running: true, run: null };
      }
    }
    return { running: false, run: browserLast() };
  }

  /** 取消正在跑的浏览器复盘（采集器在当前店铺做完后停）。 */
  function cancelBrowserReview() {
    if (!browserRunning || !collector || typeof collector.cancel !== 'function') return false;
    try {
      return collector.cancel() === true;
    } catch {
      return false;
    }
  }

  /** 把采集器返回的 run（含内存里的 cases）收敛成可落盘/可返回的摘要（去掉原文）。 */
  function stripBrowserRun(run) {
    const source = run && typeof run === 'object' ? run : {};
    return {
      version: 1,
      runId: typeof source.runId === 'string' ? source.runId : null,
      status: typeof source.status === 'string' ? source.status : 'failed',
      startedAt: typeof source.startedAt === 'string' ? source.startedAt : null,
      finishedAt: typeof source.finishedAt === 'string' ? source.finishedAt : null,
      durationMs: Number.isFinite(source.durationMs) ? source.durationMs : null,
      window: source.window && typeof source.window === 'object' ? source.window : null,
      platforms: Array.isArray(source.platforms) ? source.platforms.slice(0, 6) : [],
      stores: Array.isArray(source.stores) ? source.stores.slice(0, 100) : [],
      totals: source.totals && typeof source.totals === 'object' ? source.totals : null,
      cancelRequested: source.cancelRequested === true,
      error: source.error && typeof source.error === 'object' ? source.error : null,
    };
  }

  /**
   * 从一份会话里挑出「对应某条草稿的那次发出」的正文。
   *
   * 优先取草稿生成之后的第一条 out（人工拿着这份草稿回了什么），没有就退回最后一条 out。
   * @param {object} item - 采集到的 case（messages 已含 in/out）。
   * @param {object} draft - 对应草稿。
   * @returns {{body:string, at:string|null}|null} 发出的正文。
   */
  function replyBodyForDraft(item, draft) {
    const messages = Array.isArray(item?.messages) ? item.messages : [];
    const outs = messages.filter(
      (message) => message && message.dir === 'out' && typeof message.body === 'string' && message.body.trim() !== '',
    );
    if (outs.length === 0) return null;
    const generatedAt = Date.parse(String(draft?.generatedAt ?? draft?.createdAt ?? ''));
    if (Number.isFinite(generatedAt)) {
      const matched = outs.find((message) => {
        const at = Date.parse(String(message.date ?? ''));
        return Number.isFinite(at) && at >= generatedAt - 60_000;
      });
      if (matched) return { body: matched.body, at: matched.date ?? null };
    }
    const last = outs[outs.length - 1];
    return { body: last.body, at: last.date ?? null };
  }

  /**
   * 跑一次「浏览器复盘」：打开平台全部店铺 → 抓窗口内已回复会话 → 蒸馏口吻 + 回填真实采用率
   * → 刷新一次周报。
   *
   * 这是 v0.19.0 的主入口。它自己不做页面动作（交给 lib/collect/review.js + 平台适配器），
   * 也不把会话原文落盘：原文只在内存里参与蒸馏，落盘的只有摘要与脱敏后的口吻记忆。
   * @param {object} [options] - {platforms, from, to, week, windowDays, maxStores, maxPerStore, saveOutcomes, learnStyle}。
   * @returns {Promise<{run:object, style:object|null, report:object|null, status:object}>} 结果。
   */
  async function runBrowserReview(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const cfg = readConfig();
    if (!cfg.enabled) throw new LearningError('学习总开关已关闭：先在设置里打开「每周复盘与回复学习」', 409);
    const browserCfg = readBrowserConfig();
    if (!browserCfg.enabled) throw new LearningError('浏览器复盘已在设置里关闭', 409);
    if (browserRunning) throw new LearningError('上一次浏览器复盘还在跑，请等到结束或先取消', 409);
    if (!collector) throw new LearningError('当前没有可用的浏览器适配器（脚本/测试模式下不会打开浏览器）', 501);

    const supported = new Set(
      Object.entries(adapters)
        .filter(([, adapter]) => adapter?.review?.supported === true)
        .map(([id]) => id),
    );
    const requested = (Array.isArray(opts.platforms) && opts.platforms.length > 0 ? opts.platforms : browserCfg.platforms)
      .filter((id) => typeof id === 'string' && id.trim() !== '')
      .map((id) => id.trim().toLowerCase());
    const platforms = [...new Set(requested)].filter((id) => supported.has(id));
    if (platforms.length === 0) {
      throw new LearningError(
        '没有可用的平台：当前按周抓取只支持 ' + ([...supported].join(' / ') || '（无）'),
        501,
      );
    }

    const now = clock();
    const window = resolveBrowserWindow(opts, cfg, now);
    const saveOutcomes = opts.saveOutcomes === undefined ? browserCfg.saveOutcomes : opts.saveOutcomes !== false;
    const learnStyle = opts.learnStyle === undefined ? browserCfg.learnStyle : opts.learnStyle !== false;
    const startedAt = now.toISOString();

    browserRunning = true;
    try {
      const run = await collector.run({
        platforms,
        from: window.from,
        to: window.to,
        windowDays: window.days,
        stores: Array.isArray(opts.stores) ? opts.stores : undefined,
        maxStores: opts.maxStores === undefined ? browserCfg.maxStores : clampInt(opts.maxStores, browserCfg.maxStores, 0, 500),
        maxPerStore: opts.maxPerStore === undefined
          ? browserCfg.maxPerStore
          : clampInt(opts.maxPerStore, browserCfg.maxPerStore, 1, 200),
      });
      const cases = Array.isArray(run?.cases) ? run.cases : [];
      for (const item of cases) item.intent = caseIntentOf(item);

      const learn = {
        style: { replies: 0, cases: 0, version: null },
        outcomes: { recorded: 0, accepted: 0, modified: 0, skipped: 0, noDraft: 0, humanRecorded: 0, errors: [] },
        report: null,
        errors: [],
      };

      /* 口吻蒸馏：按平台分桶（亚马逊语料只进 amazon 桶） */
      if (learnStyle && cases.length > 0) {
        try {
          const batch = buildStyleBatch(cases, { now, timezone: cfg.timezone, source: 'browser' });
          if (batch && Number(batch.replies) > 0) {
            const merged = mergeStyle(styleStore.load(), batch, { now });
            styleStore.save(merged);
            // 登记本次学到的回复指纹：下周周复盘不会再拿同一批真实回复重复学一遍。
            const seenKeys = [];
            const platformCounts = {};
            for (const item of cases) {
              const platform = normalizePlatformId(item?.platform);
              if (!platform) continue;
              for (const message of Array.isArray(item?.messages) ? item.messages : []) {
                if (message?.dir !== 'out' || typeof message.body !== 'string' || !message.body.trim()) continue;
                seenKeys.push(styleSeenKey(platform, message.body));
                platformCounts[platform] = (platformCounts[platform] ?? 0) + 1;
              }
            }
            markStyleSeen(seenKeys, now);
            learn.style = {
              replies: Number(batch.replies) || 0,
              cases: Number(batch.samples) || 0,
              version: styleSnapshot()?.version ?? null,
              // 按平台的真实回复数（UI 可以显示「本次亚马逊学了 N 条」）。
              platforms: platformCounts,
            };
          }
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          learn.errors.push('口吻蒸馏失败：' + message);
          logWarn(logger, '口吻蒸馏失败（继续回填采用结果）：' + message);
        }
      }

      /* 用真实发出的回复回填草稿采用结果 */
      if (saveOutcomes && cases.length > 0 && drafts && typeof drafts.recordOutcome === 'function') {
        const byCaseId = new Map();
        for (const draft of draftItems()) {
          const caseId = typeof draft?.caseId === 'string' ? draft.caseId.trim() : '';
          if (!caseId) continue;
          if (!byCaseId.has(caseId)) byCaseId.set(caseId, draft);
        }
        const humanSources = new Set(['draft_button', 'ticket_sent']);
        for (const item of cases) {
          const caseId = typeof item?.caseId === 'string' ? item.caseId.trim() : '';
          const draft = caseId ? byCaseId.get(caseId) : null;
          if (!draft) {
            learn.outcomes.noDraft += 1;
            continue;
          }
          if (draft.status === 'discarded') {
            learn.outcomes.skipped += 1;
            continue;
          }
          const existing = draft.outcome && typeof draft.outcome === 'object' ? draft.outcome : null;
          const existingSource = existing && typeof existing.source === 'string' ? existing.source : '';
          if (existing && humanSources.has(existingSource)) {
            // 人已经在插件里明确记录过「原样/改过发出」—— 尊重人的记录，浏览器只做旁证。
            learn.outcomes.humanRecorded += 1;
            continue;
          }
          const reply = replyBodyForDraft(item, draft);
          if (!reply) {
            learn.outcomes.skipped += 1;
            continue;
          }
          const finalHash = hashText(normalizeBody(reply.body));
          if (existing && existing.finalHash === finalHash) {
            // 同一份回复已经记过（重跑浏览器复盘就是这么发生的），不重复写。
            learn.outcomes.skipped += 1;
            continue;
          }
          try {
            const recorded = recordOutcomeForDraft(draft.id, {
              kind: 'sent',
              finalBody: reply.body,
              source: 'browser_observed',
              confidence: SIGNAL_CONFIDENCE.confirmed,
              overwrite: true,
            });
            learn.outcomes.recorded += 1;
            const kind = recorded?.outcome?.kind;
            if (kind === 'accepted') learn.outcomes.accepted += 1;
            else if (kind === 'modified') learn.outcomes.modified += 1;
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            learn.outcomes.errors.push({ caseId: caseId.slice(0, 64), message: message.slice(0, 160) });
          }
        }
      }

      /* 刷新周报：刚写进去的真实采用结果要立刻反映到「确认采用率」上 */
      let report = null;
      try {
        report = runWeekly({ reason: 'browser', windowDays: Math.max(cfg.windowDays, Math.min(MAX_WINDOW_DAYS, window.days + 3)) });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        learn.errors.push('周报刷新失败：' + message);
        logWarn(logger, '浏览器复盘后的周报刷新失败（不影响已回填的结果）：' + message);
      }
      if (report && typeof report === 'object') {
        learn.report = {
          week: report.week ?? null,
          sample: report.sample ? { confirmed: report.sample.confirmed, proxy: report.sample.proxy, observedEdit: report.sample.observedEdit, unconfirmed: report.sample.unconfirmed, total: report.sample.total, coverage: report.sample.coverage } : null,
          rates: report.rates ?? null,
        };
      }

      const summary = stripBrowserRun(run);
      summary.startedAt = typeof run?.startedAt === 'string' ? run.startedAt : startedAt;
      summary.finishedAt = typeof run?.finishedAt === 'string' ? run.finishedAt : clock().toISOString();
      summary.durationMs = Number.isFinite(run?.durationMs) ? run.durationMs : Date.parse(summary.finishedAt) - Date.parse(summary.startedAt);
      summary.learn = learn;
      try {
        writeJsonAtomic(browserLastFile, summary);
      } catch (cause) {
        logWarn(logger, '浏览器复盘摘要落盘失败：' + (cause instanceof Error ? cause.message : cause));
      }
      appendAudit({
        kind: 'learning',
        name: 'browser',
        ok: true,
        detail: {
          runId: summary.runId,
          week: window.week,
          from: window.from,
          to: window.to,
          platforms,
          stores: summary.totals?.stores ?? 0,
          cases: cases.length,
          styleReplies: learn.style.replies,
          outcomesRecorded: learn.outcomes.recorded,
          outcomesAccepted: learn.outcomes.accepted,
          outcomesModified: learn.outcomes.modified,
          reportWeek: learn.report?.week ?? null,
        },
      });
      logInfo(
        logger,
        '浏览器复盘完成 '
          + (window.week ?? (window.from + ' ~ ' + window.to))
          + '：' + cases.length + ' 个已回复会话，回填 ' + learn.outcomes.recorded
          + ' 条真实采用结果，口吻样本 ' + learn.style.replies + ' 条',
      );
      return { run: summary, style: styleSnapshot(), report: learn.report, status: snapshot() };
    } catch (cause) {
      appendAudit({
        kind: 'learning',
        name: 'browser',
        ok: false,
        errorKind: cause?.kind ?? 'error',
        detail: { message: (cause instanceof Error ? cause.message : String(cause)).slice(0, 200) },
      });
      throw cause;
    } finally {
      browserRunning = false;
    }
  }

  /**
   * 记录一条草稿的发出结果（人工在草稿抽屉里点「已发出/未采用」）。
   */
  function recordOutcomeForDraft(draftId, options = {}) {
    const id = typeof draftId === 'string' ? draftId.trim() : '';
    if (!id) throw new LearningError('缺少草稿 id', 400);
    if (typeof drafts?.recordOutcome !== 'function') {
      throw new LearningError('草稿库不支持记录发出结果（drafts.recordOutcome 未实现）', 501);
    }
    const draft = getDraftById(id);
    if (!draft) throw new LearningError('草稿不存在：' + id, 404);
    const mode = options.kind === 'unused' ? 'unused' : 'sent';
    const nowIso = clock().toISOString();
    const source = typeof options.source === 'string' && options.source.trim()
      ? options.source.trim().slice(0, 64)
      : 'draft_button';
    const declaredConfidence = Number(options.confidence);
    const confidence = Number.isFinite(declaredConfidence)
      ? Math.min(1, Math.max(0, declaredConfidence))
      : SIGNAL_CONFIDENCE.confirmed;
    const generated = generatedBodyOf(draft);
    const providedFinal = typeof options.finalBody === 'string' ? options.finalBody : null;
    const currentFinal = finalBodyOf(draft);
    let outcome;
    if (mode === 'unused') {
      outcome = {
        kind: 'unused',
        at: nowIso,
        source,
        confidence,
        similarity: 0,
        lengthBefore: normalizeBody(generated).length,
        lengthAfter: 0,
        tags: [],
        removed: [],
        added: [],
        finalHash: hashText(providedFinal ?? currentFinal),
      };
    } else {
      const analysis = analyzeOutcome(generated, providedFinal ?? currentFinal);
      outcome = {
        kind: analysis.kind,
        at: nowIso,
        source,
        confidence,
        similarity: analysis.similarity,
        lengthBefore: analysis.lengthBefore,
        lengthAfter: analysis.lengthAfter,
        tags: analysis.tags,
        removed: analysis.removed,
        added: analysis.added,
        finalHash: analysis.finalHash,
      };
    }
    const changes = { outcome };
    if (providedFinal !== null && normalizeBody(providedFinal) !== normalizeBody(currentFinal)) {
      changes.body = providedFinal;
    }
    const item = drafts.recordOutcome(id, changes, { overwrite: options.overwrite === true });
    return { item, outcome: item?.outcome ?? outcome };
  }

  /**
   * 工单发出后补记 outcome（幂等：已有 outcome 的草稿不再记）。
   * @param {object} ticket - 工单。
   * @returns {{recorded: boolean, outcome?: object, reason?: string}} 结果。
   */
  function recordOutcomeFromTicket(ticket) {
    const draftId = typeof ticket?.draftId === 'string' && ticket.draftId.trim() ? ticket.draftId.trim() : '';
    if (!draftId) return { recorded: false, reason: '工单没有关联草稿' };
    if (typeof drafts?.recordOutcome !== 'function') return { recorded: false, reason: '草稿库不支持记录发出结果' };
    const draft = getDraftById(draftId);
    if (!draft) return { recorded: false, reason: '草稿不存在' };
    if (draft.outcome && typeof draft.outcome === 'object') return { recorded: false, reason: '已记录过发出结果' };
    if (draft.status === 'discarded') return { recorded: false, reason: '草稿已丢弃' };
    const analysis = analyzeOutcome(generatedBodyOf(draft), finalBodyOf(draft) || generatedBodyOf(draft));
    const outcome = {
      kind: analysis.kind,
      at: clock().toISOString(),
      source: 'ticket_sent',
      confidence: SIGNAL_CONFIDENCE.ticket,
      similarity: analysis.similarity,
      lengthBefore: analysis.lengthBefore,
      lengthAfter: analysis.lengthAfter,
      tags: analysis.tags,
      removed: analysis.removed,
      added: analysis.added,
      finalHash: analysis.finalHash,
    };
    const item = drafts.recordOutcome(draftId, { outcome }, {});
    return { recorded: true, outcome: item?.outcome ?? outcome };
  }

  /* ── 生命周期 ── */

  /** 装上心跳（不立即跑：第一次判定在下一拍）。 */
  function start() {
    if (timer) return;
    timer = setInterval(() => {
      try {
        tick();
      } catch (cause) {
        // tick 自己保证不抛；这里再兜一层，防止将来改动漏掉。
        logWarn(logger, '学习心跳失败：' + (cause instanceof Error ? cause.message : cause));
      }
    }, LEARNING_TICK_MS);
    timer.unref?.();
    logInfo(logger, '每周复盘心跳已启动（每 ' + Math.round(LEARNING_TICK_MS / 1000) + ' 秒判定一次）');
  }

  /** 摘掉心跳。 */
  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  // 构造时就尝试读一次 state/seasonal：坏文件在启动阶段就退化掉，别等第一次 tick。
  loadState();

  return {
    dir,
    profileStore,
    files: {
      dir,
      profile: profileFile,
      state: stateFile,
      weeks: weeksDir,
      seasonal: seasonalFile,
      // v0.19.0：口吻记忆与浏览器复盘摘要（原文不落盘）。
      style: styleFile,
      browserLast: browserLastFile,
      // v0.19.1：口吻语料指纹（哪些已发出的回复已经学过）。
      styleSeen: styleSeenFile,
    },
    start,
    stop,
    tick,
    snapshot,
    runWeekly,
    compact,
    apply,
    // v0.19.0：口吻记忆 + 浏览器复盘
    styleGuidanceFor,
    getStyle,
    reviewPlatforms,
    browserStatus,
    browserLast,
    runBrowserReview,
    cancelBrowserReview,
    recordOutcomeForDraft,
    recordOutcomeFromTicket,
    getReport,
    getProfile,
    listOutcomes,
    updateRule,
    get running() {
      return running;
    },
    get browserRunning() {
      return browserRunning;
    },
  };
}
