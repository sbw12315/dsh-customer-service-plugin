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
import { INTENT_LABEL, INTENTS } from './reply.js';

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

  const profileFile = path.join(dir, 'profile.json');
  const stateFile = path.join(dir, 'state.json');
  const weeksDir = path.join(dir, 'weeks');
  const seasonalFile = path.join(dir, 'seasonal.json');

  const profileStore = createProfileStore({ file: profileFile, logger, clock });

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
      timezone,
    };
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
      for (const candidate of candidates) {
        const scope = 'intent:' + sample.intent;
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
      },
      dataQuality: {
        lastReportWeek: stateDoc.lastReportWeek,
        confirmed: summary?.confirmed ?? 0,
        proxy: summary?.proxy ?? 0,
        observedEdits: summary?.observedEdit ?? 0,
        unconfirmed: summary?.unconfirmed ?? 0,
        coverage: summary?.coverage ?? 0,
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
    },
    start,
    stop,
    tick,
    snapshot,
    runWeekly,
    compact,
    apply,
    recordOutcomeForDraft,
    recordOutcomeFromTicket,
    getReport,
    getProfile,
    listOutcomes,
    updateRule,
    get running() {
      return running;
    },
  };
}
