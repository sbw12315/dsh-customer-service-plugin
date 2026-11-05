/**
 * 口吻记忆：从「我方实际发出的回复」蒸馏 tone / 结构 / 常用句，落盘成 style.json。
 *
 * 为什么需要这一层：规则库（./profile.js）学的是「人工把模板改成了什么」，回答不了
 * 「我们的回复到底长什么样」。v0.19 起浏览器复盘会只读抓取每个店铺真实发出的回复，
 * 这里负责把那些回复蒸馏成**可复用、可脱敏、可加权演进**的口吻记忆，生成草稿时再
 * 以 guidance 的形式回喂给 reasoning / LLM。
 *
 * v0.19.1 起结构升级到 v2（分平台记忆）：
 *   - global 保留为**跨平台汇总**，只在某个平台样本不足时作冷启动兜底；
 *   - platforms 按平台分桶（amazon 只用亚马逊语料、tiktok 只用 TikTok 语料），
 *     生成某平台草稿时优先取该平台桶（replies >= 5），否则回落 global 并在 prompt 标注；
 *   - sources 支持 browser（浏览器抓到的真实回复）与 drafts（周复盘确认发出的草稿）
 *     两个来源，平台桶里各自记 browserReplies / draftsReplies。
 *
 * 三条硬约束（与契约 §2.2 / §4 一致）：
 *   1. 隐私优先：落盘只有聚合数字、脱敏后的通用英文句与模板（Hi {name}, /
 *      Best regards,），绝不出现买家姓名、地址、订单号、邮箱、链接、整段原文。
 *      scrubText/scrubCase 是两道闸，learnablePhrase 是第三道。
 *   2. 纯函数优先：analyzeReply/buildStyleBatch/buildStyleBatchFromReplies/mergeStyle/
 *      styleGuidance 不读时钟、不读文件；IO 只出现在 createStyleStore，方便逐条断言。
 *   3. 坏数据不抛：手改坏的 style.json、旧版本结构、缺字段的 batch 一律降级，
 *      最差返回 emptyStyle()，绝不把巡逻/复盘搞挂；v1 旧文件可读，第一次 merge 后写 v2。
 *
 * 依赖刻意只选**叶子模块**：./diff.js 与 ../reply.js（以及 node 内置）。style.js 被
 * lib/learning.js 引用，因此绝不能反过来 import lib/learning.js 或 lib/index.js，
 * 否则会形成循环依赖。
 *
 * @module dsh-customer-service-plugin/lib/learning/style
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  learnablePhrase,
  looksLikeSignature,
  normalizeBody,
  splitParagraphs,
  splitSentences,
} from './diff.js';
import { INTENTS, classifyIntent, detectLanguage, hasCjk } from '../reply.js';

/* ── 常量 ───────────────────────────────────────────────────────────── */

/**
 * 口吻记忆的所有硬上限（契约 §4 固定值）。
 *
 * perPlatform 在这里用于「单个来源保留的周记录条数」（sources.*.weeks）：
 * 复盘按周滚动，记忆文件不应该无限累积历史周键。
 */
export const STYLE_CAPS = Object.freeze({
  /** style.json 的文件体积上限（字节，按 pretty JSON 计）。v0.19.1 因分平台桶从 96KB 提到 128KB。 */
  bytes: 128 * 1024,
  /** global.phrases 条数上限。 */
  phrases: 120,
  /** global 每个意图的 phrases 条数上限。 */
  intentPhrases: 12,
  /** global byIntent 的意图数量上限（INTENTS 本身是 8 个）。 */
  intents: 8,
  /** global 各 top 列表（问候/落款/署名）条数上限。 */
  tops: 6,
  /** 单个来源保留的周记录上限（sources.*.weeks）。 */
  perPlatform: 12,
  /** 平台桶数量上限（契约 §1.1：最多 8 个平台）。 */
  platforms: 8,
  /** 单个平台桶的 phrases 条数上限。 */
  platformPhrases: 24,
  /** 单个平台桶的 byIntent 意图数量上限。 */
  platformIntents: 4,
  /** 单个平台桶每个意图的 phrases 条数上限。 */
  platformIntentPhrases: 6,
  /** 单个平台桶各 top 列表条数上限。 */
  platformTops: 4,
});

/** 口吻记忆文件的结构版本。v2 = 分平台桶；v1 旧文件读取后按 v2 归一。 */
const STYLE_VERSION = 2;
/** 全局统计口径（v1 沿用）。 */
const GLOBAL_CAPS = Object.freeze({
  tops: STYLE_CAPS.tops,
  phrases: STYLE_CAPS.phrases,
  intents: STYLE_CAPS.intents,
  intentPhrases: STYLE_CAPS.intentPhrases,
});
/** 平台桶口径（契约 §1.1：phrases 24 / 意图 4 / 每意图 6 / top 4）。 */
const PLATFORM_CAPS = Object.freeze({
  tops: STYLE_CAPS.platformTops,
  phrases: STYLE_CAPS.platformPhrases,
  intents: STYLE_CAPS.platformIntents,
  intentPhrases: STYLE_CAPS.platformIntentPhrases,
});
/** 平台 id 规则（契约 §1.1）。 */
const PLATFORM_ID_RE = /^[a-z0-9_-]{1,32}$/;
/** 平台桶至少要有多少条回复才优先使用（否则回落 global 并标注）。 */
const PLATFORM_MIN_REPLIES = 5;
/** 学习来源：浏览器抓到的真实回复 / 周复盘确认发出的草稿。 */
const SOURCE_IDS = Object.freeze(['browser', 'drafts']);
/** 一天毫秒数（加权衰减用）。 */
const DAY_MS = 86_400_000;
/** ISO 周键。 */
const WEEK_RE = /^(\d{4})-W(\d{2})$/;
/** 给 LLM 的风格说明最长多少字。 */
const MAX_PROMPT_CHARS = 800;
/** 语言计数的条数上限（防手写文件塞几千个键）。 */
const MAX_LANGUAGES = 32;
/** sources 允许的条数上限（当前只有 browser，留余量给未来来源）。 */
const MAX_SOURCES = 8;
/** 单条短语最多记几个意图。 */
const MAX_PHRASE_INTENTS = 4;
/** 署名最长多少字符（再长就不是落款了）。 */
const MAX_SIGNATURE_CHARS = 80;
/** 问候模板白名单。 */
const GREETING_TEMPLATE_RE =
  /^(?:Hi|Hello|Dear|Hey|Greetings|Good (?:morning|afternoon|evening))(?: \{name\})?,$/;
/** 有风险、不适合无脑复用的句子（guidance.avoid 用）。 */
const RISKY_PHRASE_RE =
  /refund|money\s+back|guarantee|compensat|chargeback|legal\s+action|\bsue\b|already\s+processed/i;
/** emoji 判定（Unicode 属性转义，Node 22 起原生支持）。 */
const EMOJI_RE = /\p{Extended_Pictographic}/u;
/** 缩略式（don't / we're / I'm ...），tone 判定的输入之一。 */
const CONTRACTION_RE =
  /\b(?:i['’]m|i['’]ll|i['’]ve|i['’]d|we['’]re|we['’]ll|we['’]ve|we['’]d|you['’]re|you['’]ll|it['’]s|that['’]s|there['’]s|let['’]s|don['’]t|doesn['’]t|didn['’]t|can['’]t|won['’]t|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|haven['’]t|hasn['’]t|wouldn['’]t|couldn['’]t|shouldn['’]t)\b/i;
/** 承诺句：判断这封回复是否包含「我们承诺了什么」。 */
const PROMISE_PATTERNS = Object.freeze([
  /\b(?:will|shall)\s+(?:be\s+)?(?:send|sent|replace|replaced|refund|refunded|process|processed|arrange|ship|shipped|issue|issued)\b/i,
  /free\s+of\s+charge/i,
  /replacement\s+(?:part|unit|item|piece)/i,
  /business\s+days?/i,
  /money\s+back/i,
  /guarantee[ds]?/i,
  /\bwithin\s+\d+\s*(?:business\s+)?(?:hours?|days?|weeks?)/i,
]);
/** 纯系统回复/自动回复：不参与蒸馏。 */
const SYSTEM_REPLY_RE =
  /^(?:this\s+is\s+an\s+automated|automated\s+message|auto-?reply|automatic\s+reply|out\s+of\s+office|do\s+not\s+reply)/i;
/** 段首项目符号（bullet 率）。 */
const BULLET_RE = /^\s*(?:[-*•·]|\d{1,2}[.)])\s+/m;
/** 问候词（第一行开头）。 */
const GREETING_WORD_RE =
  /^(good\s+morning|good\s+afternoon|good\s+evening|greetings|hello|hi|hey|dear)\b/i;
/** 名字位置不能是这些「非姓名」词（Hi there, / Hello team, ...）。 */
const GREETING_STOP_WORDS = new Set([
  'there',
  'team',
  'all',
  'everyone',
  'everybody',
  'guys',
  'folks',
  'sir',
  'madam',
  'customer',
  'customers',
  'support',
  'service',
  'again',
]);
/** 落款纯行（整行只有一个落款词）。 */
const CLOSING_ONLY_PATTERNS = Object.freeze([
  { re: /^(?:best|kind|warm|many|with)\s+regards[,.!]?$/i, canonical: null },
  { re: /^(?:sincerely|yours\s+(?:truly|faithfully))[,.!]?$/i, canonical: 'Sincerely,' },
  {
    re: /^(?:thank\s+you|thanks|many\s+thanks|thank\s+you\s+so\s+much)[,.!]?$/i,
    canonical: 'Thank you,',
  },
]);
/** 落款 + 同行署名（只认 regards / sincerely，避免 "Thank you for ..." 被误判）。 */
const CLOSING_COMBINED_RE =
  /^((?:best|kind|warm)\s+regards|sincerely|yours\s+(?:truly|faithfully))\s*[,.]\s*(.+)$/i;
/** 问候种类的偏好顺序：样本数并列时优先最常见的形态（hi_name 最通用）。 */
const GREETING_RANK = Object.freeze({ hi_name: 0, hello_name: 1, dear_name: 2, hi: 3 });

/* ── 小工具（全部纯函数、坏输入不抛） ─────────────────────────────── */

/** 安全取对象（数组/null/原始值一律当没有）。 */
function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** 安全取文本。 */
function textOf(value) {
  return typeof value === 'string' ? value : '';
}

/** 有限非负整数收敛。 */
function intOf(value, fallback = 0, min = 0, max = 1_000_000_000) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.round(parsed);
  return Math.min(max, Math.max(min, rounded));
}

/** 0..1 收敛。 */
function clamp01(value) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(1, Math.max(0, parsed));
}

/** 保留 digits 位小数。 */
function round(value, digits = 4) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(parsed)) return 0;
  const factor = 10 ** digits;
  return Math.round(parsed * factor) / factor;
}

/** 任意值 → Date（坏值 null），不读时钟。 */
function toDate(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? new Date(time) : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? new Date(value) : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time) : null;
  }
  return null;
}

/** 任意值 → ISO 字符串（坏值 null）。 */
function isoOrNull(value) {
  const date = toDate(value);
  return date ? date.toISOString() : null;
}

/** 文本比较：不用 localeCompare，保证不同机器上排序完全一致。 */
function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 归一平台 id：小写、匹配 /^[a-z0-9_-]{1,32}$/；不合法返回 null。
 * @param {unknown} value - 原始平台名。
 * @returns {string|null} 平台 id。
 */
function normalizePlatformId(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return PLATFORM_ID_RE.test(text) ? text : null;
}

/**
 * 归一学习来源：只认 browser / drafts（其它来源按 v1 兼容规则留在 sources 里，但不参与 batch 路由）。
 * @param {unknown} value - 原始来源名。
 * @returns {string|null} 来源 id。
 */
function normalizeSourceId(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SOURCE_IDS.includes(text) ? text : null;
}

/** 正则元字符（脱敏买家名时转义用；用集合而不是正则字面量，避免转义陷阱）。 */
const REGEX_SPECIALS = new Set(['\\', '^', '$', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|']);

/** 正则转义（脱敏买家名用）。 */
function escapeRegExp(value) {
  let out = '';
  for (const ch of String(value ?? '')) out += REGEX_SPECIALS.has(ch) ? '\\' + ch : ch;
  return out;
}

/** 用 {name} 顶掉买家名。 */
function redactName(value, buyer) {
  const text = String(value ?? '');
  const name = typeof buyer === 'string' ? buyer.trim() : '';
  if (!text || name.length < 2) return text;
  try {
    if (hasCjk(name)) return text.split(name).join('{name}');
    const re = new RegExp('(?<![A-Za-z])' + escapeRegExp(name) + '(?![A-Za-z])', 'gi');
    return text.replace(re, '{name}');
  } catch {
    return text;
  }
}

/**
 * 脱敏一段正文：去 email / URL / 电话 / 订单号 / 物流单号，顺带把已知买家名换成 {name}。
 * @param {unknown} value - 原始正文。
 * @param {string} [buyer] - 买家名（会整体顶成 {name}）。
 * @returns {string} 脱敏后的正文。
 */
function scrubMessageBody(value, buyer) {
  const body = normalizeBody(value);
  if (!body) return '';
  return scrubText(redactName(body, buyer));
}
/* ── 时间/ISO 周（纯函数，不读系统时钟） ───────────────────────────── */

/** 按 IANA 时区取日历日期键（YYYY-MM-DD）；时区非法时退回 UTC。 */
function dateKeyInZone(date, timezone) {
  const target = toDate(date);
  if (!target) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(target);
    const map = {};
    for (const part of parts) map[part.type] = part.value;
    if (!map.year || !map.month || !map.day) return target.toISOString().slice(0, 10);
    return map.year + '-' + map.month + '-' + map.day;
  } catch {
    return target.toISOString().slice(0, 10);
  }
}

/**
 * 日期键 → ISO 周键（2026-W45；周一起算）。
 * @param {string} dateKey - YYYY-MM-DD。
 * @returns {string|null} ISO 周键；非法日期返回 null。
 */
function isoWeekOfDateKey(dateKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  const weekday = date.getUTCDay() || 7;
  // 移到本周四：ISO 周所属年份由周四决定。
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return date.getUTCFullYear() + '-W' + String(week).padStart(2, '0');
}

/** 归一 ISO 周键；非法返回 null。 */
function normalizeWeek(value) {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  const match = WEEK_RE.exec(text);
  if (!match) return null;
  const week = Number(match[2]);
  if (week < 1 || week > 53) return null;
  return match[1] + '-W' + match[2];
}

/** 由 now + 时区推出 ISO 周键（纯函数：now 非法返回 null）。 */
function weekOf(now, timezone) {
  const key = dateKeyInZone(now, timezone);
  return key ? isoWeekOfDateKey(key) : null;
}

/* ── 空结构 ─────────────────────────────────────────────────────────── */

/** 空来源记录。 */
function emptySource() {
  return { runs: 0, cases: 0, replies: 0, lastAt: null, weeks: [] };
}

/** 空 global 统计。 */
function emptyGlobal() {
  return {
    replies: 0,
    cases: 0,
    languages: {},
    length: { median: 0, p25: 0, p75: 0 },
    paragraphs: { median: 0 },
    sentences: { median: 0 },
    greeting: { kind: 'none', share: 0, top: [] },
    closing: { top: [], share: 0 },
    signature: { top: [], share: 0 },
    rates: {
      emoji: 0,
      exclamation: 0,
      contraction: 0,
      question: 0,
      apology: 0,
      promise: 0,
      bullet: 0,
    },
    person: null,
    phrases: [],
  };
}

/** 空平台桶：与 global 同构 + updatedAt / byIntent / 来源计数（契约 §1.1）。 */
function emptyPlatform() {
  return {
    ...emptyGlobal(),
    updatedAt: null,
    byIntent: {},
    sources: { browserReplies: 0, draftsReplies: 0, lastAt: null },
  };
}

/**
 * 空口吻记忆（v2 结构）。
 * @param {Date|string|number} [now] - 可选更新时间；不传则 updatedAt 为 null。
 * @returns {object} 空 doc。
 */
export function emptyStyle(now) {
  return {
    version: STYLE_VERSION,
    updatedAt: isoOrNull(now),
    generations: 0,
    sources: { browser: emptySource(), drafts: emptySource() },
    global: emptyGlobal(),
    platforms: {},
    byIntent: {},
  };
}

/* ── 脱敏 ───────────────────────────────────────────────────────────── */

/**
 * 脱敏一段文本（纯函数）：去 email / URL / 电话 / 订单号 / 物流单号。
 *
 * 占位符用方括号（[email] / [link] / [order] / [number] / [phone]），这样
 * normalizeStyle 里的 learnablePhrase 会因为「长度/字符」把它们挡在短语之外。
 * 刻意不处理人名：改名只发生在 scrubCase（那里才知道买家名）。
 *
 * @param {unknown} value - 原始文本。
 * @returns {string} 脱敏后的文本；非字符串返回空串。
 */
export function scrubText(value) {
  if (typeof value !== 'string' || !value) return '';
  let text = value.replace(/\r\n?/g, '\n');
  // 1) URL 整段替换（先于其它规则：URL 里的数字/点号不该被后续规则拆碎）。
  text = text.replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[link]');
  text = text.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/gi, '[email]');
  // 2) 亚马逊订单号 3-7-7。
  text = text.replace(/\b\d{3}-\d{7}-\d{7}\b/g, '[order]');
  // 3) 长数字串（订单/物流/发票号）。
  text = text.replace(/\b\d{8,}\b/g, '[number]');
  // 4) 字母数字混排的物流单号（1Z999AA10123456784 这类）。
  text = text.replace(/\b(?=[A-Za-z0-9]{10,24}\b)(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{10,24}\b/g, '[number]');
  // 5) 电话（带国家码 / 括号区号 / 3-3-4 分隔）。
  text = text.replace(/(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g, '[phone]');
  text = text.replace(/\b(?:\+\d{1,3}[\s.-]?)?\d{3}[\s.-]\d{3}[\s.-]\d{4}\b/g, '[phone]');
  // 6) 裸域名（amazon.com / example.co.uk 这类，链接后面常带括号或句号）。
  text = text.replace(
    /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|co|uk|de|fr|es|it|nl|se|pl|ca|au|cn)\b/gi,
    '[link]',
  );
  return text;
}

/** 单个 case 消息的脱敏副本。 */
function scrubMessage(raw, buyer) {
  const message = asObject(raw);
  if (!message) return null;
  const dir = message.dir === 'out' ? 'out' : message.dir === 'in' ? 'in' : 'unknown';
  return {
    dir,
    date: isoOrNull(message.date) ?? textOf(message.date).slice(0, 64),
    dateKey: /^\d{4}-\d{2}-\d{2}$/.test(textOf(message.dateKey))
      ? textOf(message.dateKey)
      : (isoOrNull(message.date) ?? '').slice(0, 10),
    body: scrubMessageBody(message.body, buyer),
  };
}

/**
 * case 整体脱敏（不修改入参）：买家名 → {name}、订单号/链接/邮箱/电话 → 占位符。
 *
 * 只保留 §2.1 定义的字段，未知字段一律丢弃（采集结果里可能带页面上下文，落盘前不该扩散）。
 * @param {unknown} caseObj - 采集到的一条 case。
 * @returns {object} 脱敏后的新对象；坏输入返回空对象。
 */
export function scrubCase(caseObj) {
  const source = asObject(caseObj);
  if (!source) return {};
  const buyer = textOf(source.buyer).trim();
  const order = textOf(source.orderId).trim();
  const messages = Array.isArray(source.messages) ? source.messages : [];
  return {
    platform: /^[a-z0-9_-]{1,32}$/i.test(textOf(source.platform).trim())
      ? textOf(source.platform).trim().toLowerCase()
      : '',
    storeId: /^[A-Za-z0-9_-]{1,64}$/.test(textOf(source.storeId).trim())
      ? textOf(source.storeId).trim()
      : '',
    storeName: scrubText(normalizeBody(textOf(source.storeName))).slice(0, 120),
    caseId: /^[A-Za-z0-9_-]{1,64}$/.test(textOf(source.caseId).trim())
      ? textOf(source.caseId).trim()
      : '',
    url: textOf(source.url).trim() ? '[link]' : '',
    buyer: buyer ? '{name}' : '',
    country: /^[A-Za-z]{2,3}$/.test(textOf(source.country).trim())
      ? textOf(source.country).trim().toUpperCase()
      : '',
    subject: scrubText(redactName(normalizeBody(textOf(source.subject)), buyer)).slice(0, 200),
    orderId: order ? '[order]' : '',
    messages: messages
      .map((message) => scrubMessage(message, buyer))
      .filter(Boolean)
      .slice(-40),
  };
}
/* ── 单条回复分析 ───────────────────────────────────────────────────── */

/** 空分析结果。 */
function emptyAnalysis() {
  return {
    chars: 0,
    sentences: 0,
    paragraphs: 0,
    greetingKind: 'none',
    greetingText: '',
    closingText: '',
    signatureText: '',
    emoji: false,
    exclamation: false,
    contraction: false,
    question: false,
    apology: false,
    promise: false,
    bullet: false,
    person: null,
    language: 'en',
  };
}

/** 标题化一个问候词（good morning → Good morning）。 */
function titleGreetingWord(word) {
  const lower = String(word ?? '').toLowerCase().replace(/\s+/g, ' ');
  if (!lower) return '';
  return lower[0].toUpperCase() + lower.slice(1);
}

/**
 * 解析第一行的问候，返回模板化结果。
 *
 * 名字只用于识别「有没有名字」，绝不进入返回值：Hi carolina, → Hi {name},；
 * Hi there, / Hello, → Hi, / Hello,（无名字形态，kind 归为 hi）。
 * @param {string} line - 第一行。
 * @returns {{kind: string, text: string}} 问候种类与模板。
 */
function parseGreetingLine(line) {
  const text = normalizeBody(textOf(line)).split('\n')[0] ?? '';
  if (!text) return { kind: 'none', text: '' };
  const match = GREETING_WORD_RE.exec(text);
  if (!match) return { kind: 'none', text: '' };
  const display = titleGreetingWord(match[1]);
  const rest = text.slice(match[0].length).trimStart();
  if (!rest || rest.startsWith(',')) return { kind: 'hi', text: display + ',' };
  const comma = rest.indexOf(',');
  const candidate = (comma >= 0 ? rest.slice(0, comma) : rest).trim();
  if (!candidate || candidate.length > 40) return { kind: 'hi', text: display + ',' };
  const tokens = candidate.split(/\s+/).filter(Boolean);
  if (tokens.length < 1 || tokens.length > 3) return { kind: 'hi', text: display + ',' };
  const valid = tokens.every((token) => /^[A-Za-z][A-Za-z'’.-]{0,20}$/.test(token));
  if (!valid) return { kind: 'hi', text: display + ',' };
  if (tokens.some((token) => GREETING_STOP_WORDS.has(token.toLowerCase()))) {
    return { kind: 'hi', text: display + ',' };
  }
  const lowerWord = match[1].toLowerCase();
  const kind = lowerWord === 'hello' ? 'hello_name' : lowerWord === 'dear' ? 'dear_name' : 'hi_name';
  return { kind, text: display + ' {name},' };
}

/** 把一行落款归一成白名单里的模板；不像落款返回空串。 */
function canonicalClosing(value) {
  const text = normalizeBody(textOf(value)).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (/^best\s+regards\b/i.test(text)) return 'Best regards,';
  if (/^(?:kind|warm|with|many)\s+regards\b/i.test(text)) return 'Kind regards,';
  if (/^(?:sincerely|yours\s+(?:truly|faithfully))\b/i.test(text)) return 'Sincerely,';
  if (/^(?:thank\s+you|thanks|many\s+thanks)\b/i.test(text)) return 'Thank you,';
  return '';
}

/**
 * 判断一行是不是落款行（纯落款或「落款 + 同行署名」）。
 * @param {string} line - 行文本。
 * @returns {{text: string, rest: string}|null} 落款模板与同行署名候选。
 */
function matchClosingLine(line) {
  const text = normalizeBody(textOf(line)).replace(/\s+/g, ' ').trim();
  if (!text || text.length > 60) return null;
  for (const entry of CLOSING_ONLY_PATTERNS) {
    if (!entry.re.test(text)) continue;
    const canonical = entry.canonical ?? (/^best\s+regards/i.test(text) ? 'Best regards,' : 'Kind regards,');
    return { text: canonical, rest: '' };
  }
  const combined = CLOSING_COMBINED_RE.exec(text);
  if (combined) {
    return { text: canonicalClosing(combined[1]), rest: String(combined[2] ?? '').trim() };
  }
  return null;
}

/**
 * 判断一行能不能学成署名：优先 looksLikeSignature；品牌名（含 customer service /
 * support 这类组织名特征的短行）例外保留；个人姓名、地址、含数字/邮箱/链接的行一律拒绝。
 * @param {unknown} value - 候选行。
 * @returns {string} 归一后的署名；不像署名返回空串。
 */
function sanitizeSignatureText(value) {
  const raw = normalizeBody(textOf(value)).replace(/\s+/g, ' ').trim();
  if (!raw || raw.length > MAX_SIGNATURE_CHARS) return '';
  const text = scrubText(raw).trim();
  if (!text || /[[\]]/.test(text)) return ''; // 脱敏占位符说明原文含敏感信息
  if (/[0-9@]/.test(text)) return '';
  if (/\bhttps?:|www\./i.test(text)) return '';
  if (/[{}]/.test(text)) return '';
  if (hasCjk(text)) return '';
  if (!/[A-Za-z]{2,}/.test(text)) return '';
  if (looksLikeSignature(text)) return text;
  // 品牌署名允许：FUSOU Customer Service 这种「组织名」行不算个人专名。
  if (
    /\b(?:customer\s+service|customer\s+care|support|service\s+team)\b/i.test(text) &&
    text.split(/\s+/).length <= 6
  ) {
    return text;
  }
  return '';
}

/** 问候模板 → 问候种类。 */
function greetingKindOfTemplate(value) {
  const text = textOf(value);
  if (!text) return 'none';
  if (text.includes('{name}')) {
    if (/^hello/i.test(text)) return 'hello_name';
    if (/^dear/i.test(text)) return 'dear_name';
    return 'hi_name';
  }
  return 'hi';
}

/** 人称判定：we/our/us 与 i/my/me 谁多。并列且都有时按公司口径取 we。 */
function detectPerson(body) {
  const text = String(body ?? '');
  const weCount = (text.match(/\b(?:we|our|us|ours)\b/gi) ?? []).length;
  const iCount = (text.match(/\b(?:i|my|me|mine)\b/gi) ?? []).length;
  if (weCount === 0 && iCount === 0) return null;
  if (weCount >= iCount && weCount > 0) return 'we';
  return 'i';
}

/** 回复语言：正文自己判；正文没有字母时退回买家语言提示。 */
function detectReplyLanguage(body, hint) {
  const detected = detectLanguage(body);
  if (detected && typeof detected.code === 'string' && detected.code) {
    if (detected.code === 'en' && !/[A-Za-z]{2,}/.test(body)) {
      const fallback =
        typeof hint === 'string' && /^[a-z]{2,3}$/i.test(hint.trim()) ? hint.trim().toLowerCase() : '';
      return fallback || 'en';
    }
    return detected.code;
  }
  return 'en';
}

/**
 * 分析一条**我方发出的回复**（纯函数）。
 *
 * 返回值里的问候/落款/署名都已经是**模板或白名单值**，调用方可以直接落盘：
 * greetingText 形如 Hi {name},，closingText 形如 Best regards,，signatureText 是
 * 品牌级署名（个人名会被拒绝）。其余字段是聚合统计用的布尔/数字。
 *
 * @param {unknown} text - 回复正文。
 * @param {{language?: string}} [ctx] - 可选上下文（正文无字母时用作语言兜底）。
 * @returns {{
 *   chars: number, sentences: number, paragraphs: number,
 *   greetingKind: string, greetingText: string, closingText: string, signatureText: string,
 *   emoji: boolean, exclamation: boolean, contraction: boolean, question: boolean,
 *   apology: boolean, promise: boolean, bullet: boolean,
 *   person: (('we'|'i')|null), language: string,
 * }} 分析结果；坏输入返回全零结果。
 */
export function analyzeReply(text, ctx) {
  try {
    const options = asObject(ctx) ?? {};
    const body = normalizeBody(text);
    const paragraphs = splitParagraphs(body);
    const sentenceList = splitSentences(body);
    const lines = body
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const greeting = parseGreetingLine(lines[0] ?? '');

    let closingText = '';
    let signatureText = '';
    if (lines.length > 0) {
      const floor = Math.max(0, lines.length - 6);
      for (let index = lines.length - 1; index >= floor; index -= 1) {
        const matched = matchClosingLine(lines[index]);
        if (!matched) continue;
        closingText = matched.text;
        const candidates = [];
        if (matched.rest) candidates.push(matched.rest);
        candidates.push(...lines.slice(index + 1));
        for (let cursor = candidates.length - 1; cursor >= 0; cursor -= 1) {
          const signature = sanitizeSignatureText(candidates[cursor]);
          if (signature) {
            signatureText = signature;
            break;
          }
        }
        break;
      }
      // 没有落款时，最后一行也允许是署名（部分模板只有品牌行没有 Best regards）。
      if (!closingText && lines.length > 1) {
        const signature = sanitizeSignatureText(lines[lines.length - 1]);
        if (signature && signature !== greeting.text) signatureText = signature;
      }
    }

    return {
      chars: body.length,
      sentences: sentenceList.length,
      paragraphs: paragraphs.length,
      greetingKind: greeting.kind,
      greetingText: greeting.text,
      closingText,
      signatureText,
      emoji: EMOJI_RE.test(body),
      exclamation: body.includes('!'),
      contraction: CONTRACTION_RE.test(body),
      question: body.includes('?'),
      apology: /(?:apolog|sorry)/i.test(body),
      promise: PROMISE_PATTERNS.some((pattern) => pattern.test(body)),
      bullet: BULLET_RE.test(body),
      person: detectPerson(body),
      language: detectReplyLanguage(body, options.language),
    };
  } catch {
    return emptyAnalysis();
  }
}
/* ── 批次蒸馏 ───────────────────────────────────────────────────────── */

/** 空批次（buildStyleBatch / buildStyleBatchFromReplies 失败时兜底）。 */
function emptyBatch(week, source) {
  const global = normalizeGlobal({ replies: 0, cases: 0 });
  return {
    samples: 0,
    replies: 0,
    languages: { ...global.languages },
    global,
    byIntent: {},
    platforms: {},
    week: week ?? null,
    source: normalizeSourceId(source) ?? 'browser',
  };
}

/** 纯系统消息/自动回复（蒸馏时跳过）。 */
function looksLikeSystemReply(body) {
  const text = normalizeBody(body);
  if (!text) return true;
  if (!/[A-Za-z]/.test(text) && !/[\u4e00-\u9fff]/.test(text)) return true;
  return SYSTEM_REPLY_RE.test(text);
}

/** 从一条回复里抽通用句：按句切分，过 learnablePhrase 与占位符/重复守门。 */
function extractReplyPhrases(body, excluded) {
  const phrases = new Set();
  for (const paragraph of splitParagraphs(body)) {
    for (const rawSentence of splitSentences(paragraph)) {
      const sentence = normalizeBody(rawSentence).replace(/\s+/g, ' ').trim();
      if (!sentence || sentence.length > 400) continue;
      // 含 {name} / 占位符的句子是「脱敏后的点名句」，学进下一封会把占位符原样吐出去。
      if (/[{}]/.test(sentence)) continue;
      if (excluded.has(sentence)) continue;
      if (!learnablePhrase(sentence)) continue;
      phrases.add(sentence);
    }
  }
  return [...phrases];
}

/**
 * 从草稿正文第一行推断买家名（周复盘草稿语料只有 body，没有 buyer 字段）。
 *
 * 猜错也无害：多顶掉一个首词只是少学一句；漏顶才会把买家名写进短语，所以这里宁可
 * 把 "Hi team," 也当成名字顶掉。顶掉后的句子含 {name}，会被短语过滤器丢弃。
 * @param {string} line - 正文第一行。
 * @returns {string} 推断出的名字（空串表示没有）。
 */
function inferGreetingName(line) {
  const text = normalizeBody(textOf(line)).split(String.fromCharCode(10))[0] ?? '';
  const match = /^(?:hi|hello|hey|dear|greetings)[\s,]+([A-Za-z][A-Za-z'’-]{1,20})\b/i.exec(text);
  return match ? match[1] : '';
}

/** 归一意图：只认 ./reply.js 的 INTENTS。 */
function normalizeIntent(value) {
  return typeof value === 'string' && INTENTS.includes(value) ? value : null;
}

/** 单条 case → 若干条回复记录（坏输入返回 null）。 */
function collectCaseRecords(rawCase) {
  const caseObj = asObject(rawCase);
  if (!caseObj) return null;
  const buyer = textOf(caseObj.buyer).trim();
  const clean = scrubCase(caseObj);
  // 与 scrubCase 同一口径：单 case 最多看最后 40 条消息（§2.1）。
  // 逐条现算 cleanBody 而不是按下标复用 scrubCase 的结果：scrubCase 会过滤坏消息，
  // 一旦丢过一条，下标就对不上了（会把别人的正文当成这一条的正文去蒸馏）。
  const rawMessages = (Array.isArray(caseObj.messages) ? caseObj.messages : []).slice(-40);
  const inBodies = rawMessages
    .filter((message) => asObject(message)?.dir === 'in')
    .map((message) => scrubMessageBody(asObject(message)?.body, buyer))
    .filter(Boolean);
  const lastInBody = inBodies.length ? inBodies[inBodies.length - 1] : '';
  const buyerLanguage = detectLanguage(lastInBody).code;
  const intent = normalizeIntent(caseObj.intent) ?? classifyIntent(lastInBody, clean.subject).intent;
  // v0.19.1：平台桶按 case.platform 分；平台 id 不合法的语料只进 global，不进任何平台桶。
  const platform = normalizePlatformId(caseObj.platform);

  const records = [];
  for (const rawMessage of rawMessages) {
    if (!rawMessage || rawMessage.dir !== 'out') continue;
    const cleanBody = scrubMessageBody(rawMessage.body, buyer);
    if (looksLikeSystemReply(cleanBody)) continue;
    // 分析用原文（要识别 "Hi carolina," 里的名字再模板化），短语从脱敏正文抽。
    const analysis = analyzeReply(rawMessage.body, { language: buyerLanguage });
    if (!analysis.chars) continue;
    const excluded = new Set(
      [analysis.greetingText, analysis.closingText, analysis.signatureText]
        .map((value) => normalizeBody(value))
        .filter(Boolean),
    );
    records.push({ ...analysis, phrases: extractReplyPhrases(cleanBody, excluded), intent, platform });
  }
  return records;
}

/** 排序后的分位数（线性插值 + 取整）。 */
function quantile(sorted, q) {
  if (!Array.isArray(sorted) || sorted.length === 0) return 0;
  const position = (sorted.length - 1) * q;
  const base = Math.floor(position);
  const rest = position - base;
  const next = sorted[Math.min(sorted.length - 1, base + 1)];
  return Math.round(sorted[base] + rest * (next - sorted[base]));
}

/**
 * Map<text,count> → [{text,count}]（count 降序、text 升序、封顶）。
 *
 * greeting 类型在 count 并列时按 GREETING_RANK 优先，避免 "Hi {name}," 与
 * "Hello {name}," 各出现一次时被字母序选中 hello —— 问候形态应当是稳定的。
 * @param {Map<string, number>} counts - 计数表。
 * @param {number} [cap] - 条数上限。
 * @param {string} [type] - greeting / closing / signature / generic。
 * @returns {{text:string,count:number}[]} 排序后的列表。
 */
function topFromCounts(counts, cap = STYLE_CAPS.tops, type = 'generic') {
  return [...counts.entries()]
    .filter(([text, count]) => text && count > 0)
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      if (type === 'greeting') {
        const rankA = GREETING_RANK[greetingKindOfTemplate(a[0])] ?? 9;
        const rankB = GREETING_RANK[greetingKindOfTemplate(b[0])] ?? 9;
        if (rankA !== rankB) return rankA - rankB;
      }
      return compareText(a[0], b[0]);
    })
    .slice(0, cap)
    .map(([text, count]) => ({ text, count }));
}

/**
 * 基础指标：语言、长度、段数、句数、各 top、rates、人称、常用句。
 * @param {object[]} records - 回复记录。
 * @param {{tops:number, phrases:number}} [caps] - 口径（global 或平台桶）。
 * @returns {object} 聚合结果（不含 cases / byIntent / updatedAt）。
 */
function aggregateRecords(records, caps = GLOBAL_CAPS) {
  const replies = records.length;
  const languages = {};
  const lengths = [];
  const paragraphs = [];
  const sentences = [];
  const greetingCounts = new Map();
  const greetingKinds = new Map();
  const closingCounts = new Map();
  const signatureCounts = new Map();
  const flagCounts = {
    emoji: 0,
    exclamation: 0,
    contraction: 0,
    question: 0,
    apology: 0,
    promise: 0,
    bullet: 0,
  };
  const phraseMap = new Map();
  let weCount = 0;
  let iCount = 0;

  for (const record of records) {
    const language = typeof record.language === 'string' && record.language ? record.language : 'en';
    languages[language] = (languages[language] ?? 0) + 1;
    lengths.push(record.chars);
    paragraphs.push(record.paragraphs);
    sentences.push(record.sentences);
    if (record.greetingText) {
      greetingCounts.set(record.greetingText, (greetingCounts.get(record.greetingText) ?? 0) + 1);
    }
    if (record.greetingKind && record.greetingKind !== 'none') {
      greetingKinds.set(record.greetingKind, (greetingKinds.get(record.greetingKind) ?? 0) + 1);
    }
    if (record.closingText) {
      closingCounts.set(record.closingText, (closingCounts.get(record.closingText) ?? 0) + 1);
    }
    if (record.signatureText) {
      signatureCounts.set(record.signatureText, (signatureCounts.get(record.signatureText) ?? 0) + 1);
    }
    for (const flag of Object.keys(flagCounts)) {
      if (record[flag] === true) flagCounts[flag] += 1;
    }
    if (record.person === 'we') weCount += 1;
    else if (record.person === 'i') iCount += 1;
    for (const phrase of record.phrases ?? []) {
      const entry = phraseMap.get(phrase) ?? { count: 0, intents: new Set() };
      entry.count += 1;
      entry.intents.add(record.intent);
      phraseMap.set(phrase, entry);
    }
  }

  lengths.sort((a, b) => a - b);
  paragraphs.sort((a, b) => a - b);
  sentences.sort((a, b) => a - b);
  const safeReplies = Math.max(1, replies);

  const greetingTop = topFromCounts(greetingCounts, caps.tops, 'greeting');
  const closingTop = topFromCounts(closingCounts, caps.tops, 'closing');
  const signatureTop = topFromCounts(signatureCounts, caps.tops, 'signature');
  const kindEntry = [...greetingKinds.entries()].sort(
    (a, b) => b[1] - a[1] || (GREETING_RANK[a[0]] ?? 9) - (GREETING_RANK[b[0]] ?? 9),
  )[0];

  const rates = {};
  for (const flag of Object.keys(flagCounts)) rates[flag] = round(flagCounts[flag] / safeReplies);

  const phrases = [...phraseMap.entries()]
    .map(([text, entry]) => ({
      text,
      count: entry.count,
      share: round(entry.count / safeReplies),
      intents: [...entry.intents]
        .filter((intent) => INTENTS.includes(intent))
        .sort((a, b) => INTENTS.indexOf(a) - INTENTS.indexOf(b))
        .slice(0, MAX_PHRASE_INTENTS),
    }))
    .sort((a, b) => b.count - a.count || compareText(a.text, b.text))
    .slice(0, caps.phrases);

  return {
    replies,
    languages,
    length: {
      median: quantile(lengths, 0.5),
      p25: quantile(lengths, 0.25),
      p75: quantile(lengths, 0.75),
    },
    paragraphs: { median: quantile(paragraphs, 0.5) },
    sentences: { median: quantile(sentences, 0.5) },
    greeting: {
      kind: kindEntry ? kindEntry[0] : 'none',
      share: greetingTop.length ? round(greetingTop[0].count / safeReplies) : 0,
      top: greetingTop,
    },
    closing: {
      top: closingTop,
      share: closingTop.length ? round(closingTop[0].count / safeReplies) : 0,
    },
    signature: {
      top: signatureTop,
      share: signatureTop.length ? round(signatureTop[0].count / safeReplies) : 0,
    },
    rates,
    person: weCount === 0 && iCount === 0 ? null : weCount >= iCount ? 'we' : 'i',
    phrases,
  };
}

/** 按意图聚合（每意图一份 global 的小号版本）。 */
function aggregateByIntent(records, caps = GLOBAL_CAPS) {
  const groups = new Map();
  for (const record of records) {
    const intent = normalizeIntent(record.intent) ?? 'inquiry';
    const list = groups.get(intent) ?? [];
    list.push(record);
    groups.set(intent, list);
  }
  const out = {};
  for (const [intent, list] of groups) {
    const stats = aggregateRecords(list, caps);
    const phrases = stats.phrases
      .slice(0, caps.intentPhrases)
      .map((entry) => ({ text: entry.text, count: entry.count, share: entry.share }));
    out[intent] = {
      replies: stats.replies,
      medianChars: stats.length.median,
      greetingTop: stats.greeting.top,
      closingTop: stats.closing.top,
      phrases,
    };
  }
  return out;
}

/** 把一批回复记录组装成批次：global 汇总 + 按平台分桶。 */
function buildBatchFromRecords(records, options) {
  const week = options?.week ?? null;
  const source = options?.source ?? 'browser';
  const samples = intOf(options?.samples);
  const platformSamples = options?.platformSamples;
  const stats = aggregateRecords(records, GLOBAL_CAPS);
  const global = normalizeGlobal({
    replies: stats.replies,
    cases: samples,
    languages: stats.languages,
    length: stats.length,
    paragraphs: stats.paragraphs,
    sentences: stats.sentences,
    greeting: stats.greeting,
    closing: stats.closing,
    signature: stats.signature,
    rates: stats.rates,
    person: stats.person,
    phrases: stats.phrases,
  });
  // 平台分桶：只有合法平台 id 的回复才进平台桶；缺失/非法平台只算 global（跨平台兜底）。
  const groups = new Map();
  for (const record of records) {
    const platform = normalizePlatformId(record.platform);
    if (!platform) continue;
    const list = groups.get(platform) ?? [];
    list.push(record);
    groups.set(platform, list);
  }
  const platforms = {};
  for (const [platform, list] of groups) {
    const bucket = aggregateRecords(list, PLATFORM_CAPS);
    platforms[platform] = {
      replies: bucket.replies,
      cases: intOf(platformSamples?.get(platform)) || bucket.replies,
      languages: bucket.languages,
      length: bucket.length,
      paragraphs: bucket.paragraphs,
      sentences: bucket.sentences,
      greeting: bucket.greeting,
      closing: bucket.closing,
      signature: bucket.signature,
      rates: bucket.rates,
      person: bucket.person,
      phrases: bucket.phrases,
      byIntent: normalizeByIntent(aggregateByIntent(list, PLATFORM_CAPS), PLATFORM_CAPS),
    };
  }
  return {
    samples,
    replies: stats.replies,
    languages: { ...global.languages },
    global,
    byIntent: normalizeByIntent(aggregateByIntent(records, GLOBAL_CAPS), GLOBAL_CAPS),
    platforms,
    week,
    source,
  };
}

/**
 * 从一批 case 蒸馏口吻批次（纯函数；只看 dir === 'out' 的消息）。
 *
 * - 同一 case 的多条 out 都算样本；空消息/纯系统消息跳过；
 * - 问候/落款/署名只以模板形式收集；短语只收 learnablePhrase 认可的通用英文句；
 * - 意图优先用 case.intent，否则用买家最后一条消息过 classifyIntent；
 * - v0.19.1：按 case.platform 额外产出 platforms 平台桶（global 仍是跨平台汇总）；
 * - 整批任何异常都降级成空批次，不向调用方抛。
 *
 * @param {object[]} cases - §2.1 的 case 数组（可以在内存里保留原文）。
 * @param {{now?: Date|string|number, timezone?: string, week?: string, source?: string}} [options] - 参考时间/时区/学习来源（browser 默认）。
 * @returns {{samples:number, replies:number, languages:object, global:object, byIntent:object, platforms:object, week:(string|null), source:string}} 批次。
 */
export function buildStyleBatch(cases, options = {}) {
  try {
    const opts = asObject(options) ?? {};
    const source = normalizeSourceId(opts.source) ?? 'browser';
    const week = normalizeWeek(opts.week) ?? weekOf(opts.now, textOf(opts.timezone));
    const list = Array.isArray(cases) ? cases : [];
    const records = [];
    const platformSamples = new Map();
    let samples = 0;
    for (const rawCase of list) {
      try {
        const collected = collectCaseRecords(rawCase);
        if (!collected || collected.length === 0) continue;
        samples += 1;
        records.push(...collected);
        const platform = normalizePlatformId(asObject(rawCase)?.platform);
        if (platform) platformSamples.set(platform, (platformSamples.get(platform) ?? 0) + 1);
      } catch {
        // 单条 case 的脏数据不许毁掉整批蒸馏。
      }
    }
    if (records.length === 0) return emptyBatch(week, source);
    return buildBatchFromRecords(records, { week, source, samples, platformSamples });
  } catch {
    return emptyBatch(null, 'browser');
  }
}

/**
 * 从「周复盘里已确认发出的最终正文」按平台蒸馏口吻批次（v0.19.1）。
 *
 * 入参是学习层从 drafts.json 收集好的脱敏回复，每条形如
 * { platform, intent, body, at }；body 是最终发出的正文。这里只做纯函数蒸馏，
 * 去重（同一份回复只学一次）由学习层的 seenStyle 负责。
 *
 * @param {{platform?:string, intent?:string, body?:string, at?:string}[]} replies - 回复列表。
 * @param {{now?: Date|string|number, timezone?: string, week?: string, source?: string}} [options] - 参考时间/时区/来源（drafts 默认）。
 * @returns {{samples:number, replies:number, languages:object, global:object, byIntent:object, platforms:object, week:(string|null), source:string}} 批次。
 */
export function buildStyleBatchFromReplies(replies, options = {}) {
  try {
    const opts = asObject(options) ?? {};
    const source = normalizeSourceId(opts.source) ?? 'drafts';
    const week = normalizeWeek(opts.week) ?? weekOf(opts.now, textOf(opts.timezone));
    const list = Array.isArray(replies) ? replies : [];
    const records = [];
    const platformSamples = new Map();
    let samples = 0;
    for (const raw of list) {
      try {
        const item = asObject(raw);
        if (!item) continue;
        const body = normalizeBody(item.body);
        if (!body) continue;
        // 草稿语料没有 buyer 字段：从问候里推断名字并顶成 {name}，防止买家名进短语。
        const inferredName = inferGreetingName(body.split('\n')[0] ?? '');
        const cleanBody = scrubText(inferredName ? redactName(body, inferredName) : body);
        if (looksLikeSystemReply(cleanBody)) continue;
        const analysis = analyzeReply(body);
        if (!analysis.chars) continue;
        const excluded = new Set(
          [analysis.greetingText, analysis.closingText, analysis.signatureText]
            .map((value) => normalizeBody(value))
            .filter(Boolean),
        );
        const platform = normalizePlatformId(item.platform);
        const intent = normalizeIntent(item.intent) ?? 'inquiry';
        records.push({ ...analysis, phrases: extractReplyPhrases(cleanBody, excluded), intent, platform });
        samples += 1;
        if (platform) platformSamples.set(platform, (platformSamples.get(platform) ?? 0) + 1);
      } catch {
        // 单条脏回复跳过，不影响整批。
      }
    }
    if (records.length === 0) return emptyBatch(week, source);
    return buildBatchFromRecords(records, { week, source, samples, platformSamples });
  } catch {
    return emptyBatch(null, 'drafts');
  }
}
/* ── 合并 ───────────────────────────────────────────────────────────── */

/** 旧数据权重：半衰期 30 天，最少 0.25。 */
function decayWeight(updatedAt, nowDate) {
  const updated = toDate(updatedAt);
  if (!updated || !nowDate) return 1;
  const ageDays = Math.max(0, (nowDate.getTime() - updated.getTime()) / DAY_MS);
  return Math.min(1, Math.max(0.25, 0.5 ** (ageDays / 30)));
}

/** 加权合并两个顶层计数表（语言等）。 */
function mergeCounts(oldCounts, newCounts, decay) {
  const merged = new Map();
  for (const [key, value] of Object.entries(asObject(oldCounts) ?? {})) {
    merged.set(key, Math.round(intOf(value) * decay));
  }
  for (const [key, value] of Object.entries(asObject(newCounts) ?? {})) {
    merged.set(key, (merged.get(key) ?? 0) + intOf(value));
  }
  return [...merged.entries()].filter(([, count]) => count > 0);
}

/** 加权平均（旧数据按 decay 折权）。 */
function weightedAverage(oldValue, oldMass, newValue, newMass, digits = 0) {
  const denominator = oldMass + newMass;
  if (!(denominator > 0)) return 0;
  return round((oldValue * oldMass + newValue * newMass) / denominator, digits);
}

/** 合并 top 列表：旧计数衰减 + 新计数，按 count 排序封顶（cap 区分 global/平台口径）。 */
function mergeTopEntries(oldTop, newTop, decay, type = 'generic', cap = STYLE_CAPS.tops) {
  const counts = new Map();
  for (const entry of Array.isArray(oldTop) ? oldTop : []) {
    const item = asObject(entry);
    const text = textOf(item?.text);
    if (!text) continue;
    counts.set(text, (counts.get(text) ?? 0) + Math.round(intOf(item?.count) * decay));
  }
  for (const entry of Array.isArray(newTop) ? newTop : []) {
    const item = asObject(entry);
    const text = textOf(item?.text);
    if (!text) continue;
    counts.set(text, (counts.get(text) ?? 0) + intOf(item?.count));
  }
  return topFromCounts(counts, cap, type);
}

/** 合并 top 型 section（closing / signature）。 */
function mergeTopSection(oldSection, newSection, decay, mass, type = 'generic', cap = STYLE_CAPS.tops) {
  const oldEntry = asObject(oldSection) ?? {};
  const newEntry = asObject(newSection) ?? {};
  const top = mergeTopEntries(oldEntry.top, newEntry.top, decay, type, cap);
  const share = top.length && mass > 0 ? round(top[0].count / mass) : 0;
  return { top, share };
}

/** 合并问候 section（多一个 kind）。 */
function mergeGreetingSection(oldSection, newSection, decay, oldMass, newMass, cap = STYLE_CAPS.tops) {
  const oldEntry = asObject(oldSection) ?? {};
  const newEntry = asObject(newSection) ?? {};
  const top = mergeTopEntries(oldEntry.top, newEntry.top, decay, 'greeting', cap);
  const mass = oldMass + newMass;
  const share = top.length && mass > 0 ? round(top[0].count / mass) : 0;
  const oldKind = typeof oldEntry.kind === 'string' ? oldEntry.kind : 'none';
  const newKind = typeof newEntry.kind === 'string' ? newEntry.kind : 'none';
  // 只存了主导 kind/share，没有分布：用「有问候的加权次数」近似投票。
  const oldVotes = oldKind !== 'none' ? clamp01(oldEntry.share) * oldMass : 0;
  const newVotes = newKind !== 'none' ? clamp01(newEntry.share) * newMass : 0;
  let kind = 'none';
  if (newVotes > oldVotes) kind = newKind;
  else if (oldKind !== 'none') kind = oldKind;
  else if (newVotes > 0) kind = newKind;
  return { kind, share, top };
}

/** 合并常用句：旧计数衰减 + 新计数，意图取并集。 */
function mergePhraseEntries(oldList, newList, decay) {
  const merged = new Map();
  for (const entry of Array.isArray(oldList) ? oldList : []) {
    const item = asObject(entry);
    const text = textOf(item?.text);
    if (!text) continue;
    const intents = new Set(
      (Array.isArray(item.intents) ? item.intents : []).filter((intent) => INTENTS.includes(intent)),
    );
    merged.set(text, { text, count: Math.round(intOf(item?.count) * decay), intents });
  }
  for (const entry of Array.isArray(newList) ? newList : []) {
    const item = asObject(entry);
    const text = textOf(item?.text);
    if (!text) continue;
    const existing = merged.get(text) ?? { text, count: 0, intents: new Set() };
    existing.count += intOf(item.count);
    for (const intent of Array.isArray(item.intents) ? item.intents : []) {
      if (INTENTS.includes(intent)) existing.intents.add(intent);
    }
    merged.set(text, existing);
  }
  return [...merged.values()]
    .sort((a, b) => b.count - a.count || compareText(a.text, b.text))
    .map((entry) => ({ text: entry.text, count: entry.count, intents: [...entry.intents] }));
}

/** 合并意图块。 */
function mergeIntentEntry(oldEntry, newEntry, decay, caps = GLOBAL_CAPS) {
  const oldRaw = asObject(oldEntry) ?? {};
  const newRaw = asObject(newEntry) ?? {};
  const oldReplies = intOf(oldRaw.replies);
  const newReplies = intOf(newRaw.replies);
  const oldMass = oldReplies * decay;
  const replies = Math.round(oldMass) + newReplies;
  const mass = oldMass + newReplies;
  const medianChars = weightedAverage(
    intOf(oldRaw.medianChars),
    oldMass,
    intOf(newRaw.medianChars),
    newReplies,
  );
  const greetingTop = mergeTopEntries(oldRaw.greetingTop, newRaw.greetingTop, decay, 'greeting', caps.tops);
  const closingTop = mergeTopEntries(oldRaw.closingTop, newRaw.closingTop, decay, 'closing', caps.tops);
  const phrases = mergePhraseEntries(oldRaw.phrases, newRaw.phrases, decay)
    .slice(0, caps.intentPhrases)
    .map((entry) => ({
      text: entry.text,
      count: entry.count,
      share: mass > 0 ? round(entry.count / mass) : 0,
    }));
  return { replies, medianChars, greetingTop, closingTop, phrases };
}

/**
 * 合并来源记录（cases/replies/runs 是历史累计，不衰减）。
 * v0.19.1 起按 batch.source 路由到 browser（浏览器语料）或 drafts（周复盘确认草稿）。
 */
function mergeSources(currentSources, incoming, nowIso) {
  const sources = {};
  for (const [key, value] of Object.entries(asObject(currentSources) ?? {})) {
    sources[key] = normalizeSourceEntry(value);
  }
  if (!sources.browser) sources.browser = emptySource();
  if (!sources.drafts) sources.drafts = emptySource();
  const sourceId = normalizeSourceId(incoming.source) ?? 'browser';
  const target = sources[sourceId] ?? emptySource();
  target.runs += 1;
  target.cases += incoming.samples;
  target.replies += incoming.replies;
  target.lastAt = nowIso ?? target.lastAt;
  if (incoming.week) {
    target.weeks = [...new Set([...target.weeks, incoming.week])]
      .sort(compareText)
      .slice(-STYLE_CAPS.perPlatform);
  }
  sources[sourceId] = target;
  return sources;
}

/** 防御式归一收到的 batch（手写/旧版本/缺字段都不抛；v2 带 platforms/source）。 */
function normalizeBatch(raw) {
  const batch = asObject(raw);
  if (!batch) {
    return {
      present: false,
      samples: 0,
      replies: 0,
      global: normalizeGlobal({}),
      byIntent: {},
      platforms: {},
      week: null,
      source: 'browser',
    };
  }
  const rawGlobal = asObject(batch.global) ?? {};
  const replies = intOf(batch.replies) || intOf(rawGlobal.replies);
  const samples = intOf(batch.samples) || intOf(rawGlobal.cases) || (replies > 0 ? replies : 0);
  const global = normalizeGlobal({ ...rawGlobal, replies, cases: samples });
  const byIntent = normalizeByIntent(batch.byIntent);
  const rawPlatforms = asObject(batch.platforms) ?? {};
  const platforms = {};
  for (const [key, value] of Object.entries(rawPlatforms)) {
    const platform = normalizePlatformId(key);
    if (!platform) continue;
    const bucket = normalizePlatformBatch(value);
    if (
      bucket.replies <= 0 &&
      bucket.phrases.length === 0 &&
      Object.keys(bucket.byIntent).length === 0
    ) {
      continue;
    }
    platforms[platform] = bucket;
  }
  const week = normalizeWeek(batch.week);
  const source = normalizeSourceId(batch.source) ?? 'browser';
  const present =
    replies > 0 ||
    samples > 0 ||
    global.phrases.length > 0 ||
    Object.keys(byIntent).length > 0 ||
    Object.keys(platforms).length > 0;
  return { present, samples, replies, global, byIntent, platforms, week, source };
}

/** 合称人称（只存主导人称，没有分布，用证据量近似投票）。 */
function mergePerson(oldPerson, newPerson, oldMass, newMass) {
  if (!oldPerson && !newPerson) return null;
  const oldVotes = oldPerson ? oldMass : 0;
  const newVotes = newPerson ? newMass : 0;
  if (newVotes > oldVotes) return newPerson;
  if (oldPerson) return oldPerson;
  return newPerson;
}

/** 合并一套「global 同构」统计（global 与平台桶共用同一套加权语义）。 */
function mergeGlobalLike(oldStats, newStats, decay, caps) {
  const oldEntry = asObject(oldStats) ?? {};
  const newEntry = asObject(newStats) ?? {};
  const oldReplies = intOf(oldEntry.replies);
  const newReplies = intOf(newEntry.replies);
  const oldMass = oldReplies * decay;
  const mass = oldMass + newReplies;
  const oldLength = asObject(oldEntry.length) ?? {};
  const newLength = asObject(newEntry.length) ?? {};
  const oldParagraphs = asObject(oldEntry.paragraphs) ?? {};
  const newParagraphs = asObject(newEntry.paragraphs) ?? {};
  const oldSentences = asObject(oldEntry.sentences) ?? {};
  const newSentences = asObject(newEntry.sentences) ?? {};
  const languages = {};
  for (const [code, count] of mergeCounts(oldEntry.languages, newEntry.languages, decay).slice(
    0,
    MAX_LANGUAGES,
  )) {
    languages[code] = count;
  }
  // rates 的合并：旧 rate 已经是比例，权重就是证据量。
  const oldRates = asObject(oldEntry.rates) ?? {};
  const newRates = asObject(newEntry.rates) ?? {};
  const rates = {};
  for (const key of Object.keys(emptyGlobal().rates)) {
    const oldRate = clamp01(oldRates[key]);
    const newRate = clamp01(newRates[key]);
    rates[key] = mass > 0 ? round((oldRate * oldMass + newRate * newReplies) / mass) : 0;
  }
  return {
    replies: Math.round(oldMass) + newReplies,
    cases: Math.round(intOf(oldEntry.cases) * decay) + intOf(newEntry.cases),
    languages,
    length: {
      median: weightedAverage(intOf(oldLength.median), oldMass, intOf(newLength.median), newReplies),
      p25: weightedAverage(intOf(oldLength.p25), oldMass, intOf(newLength.p25), newReplies),
      p75: weightedAverage(intOf(oldLength.p75), oldMass, intOf(newLength.p75), newReplies),
    },
    paragraphs: {
      median: weightedAverage(
        intOf(oldParagraphs.median),
        oldMass,
        intOf(newParagraphs.median),
        newReplies,
      ),
    },
    sentences: {
      median: weightedAverage(
        intOf(oldSentences.median),
        oldMass,
        intOf(newSentences.median),
        newReplies,
      ),
    },
    greeting: mergeGreetingSection(
      oldEntry.greeting,
      newEntry.greeting,
      decay,
      oldMass,
      newReplies,
      caps.tops,
    ),
    closing: mergeTopSection(oldEntry.closing, newEntry.closing, decay, mass, 'closing', caps.tops),
    signature: mergeTopSection(
      oldEntry.signature,
      newEntry.signature,
      decay,
      mass,
      'signature',
      caps.tops,
    ),
    rates,
    person: mergePerson(oldEntry.person, newEntry.person, oldMass, newReplies),
    phrases: mergePhraseEntries(oldEntry.phrases, newEntry.phrases, decay).slice(0, caps.phrases),
  };
}

/** 合并 byIntent（global 与平台桶共用）。 */
function mergeByIntent(oldRaw, newRaw, decay, caps) {
  const out = {};
  for (const [intent, entry] of Object.entries(asObject(oldRaw) ?? {})) out[intent] = entry;
  for (const [intent, entry] of Object.entries(asObject(newRaw) ?? {})) {
    out[intent] = out[intent] ? mergeIntentEntry(out[intent], entry, decay, caps) : entry;
  }
  return out;
}

/** 合并单个平台桶（按桶自己的 updatedAt 衰减；来源计数按 browser/drafts 分别累计）。 */
function mergePlatformBucket(oldBucket, newBucket, nowDate, nowIso, sourceId) {
  const oldEntry = oldBucket && typeof oldBucket === 'object' ? oldBucket : emptyPlatform();
  const decay = decayWeight(oldEntry.updatedAt, nowDate);
  const merged = mergeGlobalLike(oldEntry, newBucket, decay, PLATFORM_CAPS);
  const oldSources = normalizePlatformSources(oldEntry.sources);
  const newReplies = intOf(asObject(newBucket)?.replies);
  return {
    ...merged,
    updatedAt: nowIso ?? oldEntry.updatedAt ?? null,
    byIntent: mergeByIntent(oldEntry.byIntent, asObject(newBucket)?.byIntent, decay, PLATFORM_CAPS),
    sources: {
      browserReplies: oldSources.browserReplies + (sourceId === 'browser' ? newReplies : 0),
      draftsReplies: oldSources.draftsReplies + (sourceId === 'drafts' ? newReplies : 0),
      lastAt: nowIso ?? oldSources.lastAt,
    },
  };
}

/**
 * 把新批次加权合并进旧口吻记忆（纯函数）：旧数据按 0.5 ** (ageDays/30) 衰减、
 * 最少 0.25；计数取整；generations +1；最后统一裁剪上限。
 *
 * v0.19.1：global 是跨平台汇总；每个平台桶按**自己桶的 updatedAt** 单独衰减，
 * 只吸收同一批次的平台语料（amazon 的语料不会进 tiktok 桶）。
 *
 * 空批次/坏批次直接返回归一后的旧 doc（不虚增 generation）。
 * @param {object} current - 旧 doc（可以是 emptyStyle() 或手改坏的数据）。
 * @param {object} batch - buildStyleBatch / buildStyleBatchFromReplies 的结果（也可以手工构造）。
 * @param {{now?: Date|string|number}} [options] - 参考时间。
 * @returns {object} 合并后的 doc。
 */
export function mergeStyle(current, batch, options = {}) {
  const base = normalizeStyle(current);
  try {
    const opts = asObject(options) ?? {};
    const nowDate = toDate(opts.now) ?? toDate(base.updatedAt);
    const incoming = normalizeBatch(batch);
    if (!incoming.present) return base;

    const nowIso = nowDate ? nowDate.toISOString() : base.updatedAt;
    const sourceId = normalizeSourceId(incoming.source) ?? 'browser';
    const decay = decayWeight(base.updatedAt, nowDate);
    const sources = mergeSources(base.sources, incoming, nowIso);
    const global = mergeGlobalLike(base.global, incoming.global, decay, GLOBAL_CAPS);
    const byIntent = mergeByIntent(base.byIntent, incoming.byIntent, decay, GLOBAL_CAPS);

    const platforms = {};
    for (const [platform, bucket] of Object.entries(base.platforms)) platforms[platform] = bucket;
    for (const [platform, bucket] of Object.entries(incoming.platforms)) {
      platforms[platform] = mergePlatformBucket(platforms[platform], bucket, nowDate, nowIso, sourceId);
    }

    const merged = {
      version: STYLE_VERSION,
      updatedAt: nowIso ?? null,
      generations: base.generations + 1,
      sources,
      global,
      platforms,
      byIntent,
    };
    return normalizeStyle(merged);
  } catch {
    return base;
  }
}
/* ── 归一与裁剪 ─────────────────────────────────────────────────────── */

/** 问候模板白名单清洗。 */
function sanitizeGreetingTemplate(value) {
  const text = normalizeBody(textOf(value)).replace(/\s+/g, ' ').trim();
  return GREETING_TEMPLATE_RE.test(text) ? text : '';
}

/** 常用句清洗：脱敏后仍必须过 learnablePhrase。 */
function sanitizePhraseText(value) {
  const raw = normalizeBody(textOf(value)).replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const text = scrubText(raw).trim();
  if (!text || text.length > 400) return '';
  if (/[[\]{}]/.test(text)) return '';
  if (!learnablePhrase(text)) return '';
  return text;
}

/** top 列表归一（合并重复、按 count 排序、封顶；cap 区分 global/平台口径）。 */
function normalizeTopEntries(list, type, cap = STYLE_CAPS.tops) {
  const counts = new Map();
  for (const entry of Array.isArray(list) ? list : []) {
    const item = asObject(entry);
    if (!item) continue;
    let text = '';
    if (type === 'greeting') text = sanitizeGreetingTemplate(item.text);
    else if (type === 'closing') text = canonicalClosing(item.text);
    else text = sanitizeSignatureText(item.text);
    if (!text) continue;
    const count = intOf(item.count);
    if (count <= 0) continue;
    counts.set(text, (counts.get(text) ?? 0) + count);
  }
  return topFromCounts(counts, cap, type);
}

/** 常用句列表归一（合并重复、按 count 排序、按回复数重算 share、封顶）。 */
function normalizePhrases(list, replies, cap) {
  const merged = new Map();
  for (const entry of Array.isArray(list) ? list : []) {
    const item = asObject(entry);
    if (!item) continue;
    const text = sanitizePhraseText(item.text);
    if (!text) continue;
    const count = intOf(item.count);
    if (count <= 0) continue;
    const existing = merged.get(text);
    const intents = new Set(existing ? existing.intents : []);
    for (const intent of Array.isArray(item.intents) ? item.intents : []) {
      if (INTENTS.includes(intent)) intents.add(intent);
    }
    merged.set(text, { text, count: (existing ? existing.count : 0) + count, intents });
  }
  return [...merged.values()]
    .map((entry) => ({
      text: entry.text,
      count: entry.count,
      share: replies > 0 ? round(Math.min(1, entry.count / replies)) : 0,
      intents: [...entry.intents]
        .sort((a, b) => INTENTS.indexOf(a) - INTENTS.indexOf(b))
        .slice(0, MAX_PHRASE_INTENTS),
    }))
    .sort((a, b) => b.count - a.count || compareText(a.text, b.text))
    .slice(0, cap);
}

/** 语言计数归一。 */
function normalizeLanguages(raw) {
  const source = asObject(raw) ?? {};
  const entries = [];
  for (const [key, value] of Object.entries(source)) {
    const code = String(key ?? '').trim().toLowerCase();
    if (!/^[a-z]{2,3}(?:-[a-z]{2})?$/.test(code)) continue;
    const count = intOf(value);
    if (count > 0) entries.push([code, count]);
  }
  entries.sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]));
  const out = {};
  for (const [code, count] of entries.slice(0, MAX_LANGUAGES)) out[code] = count;
  return out;
}

/** greeting section 归一。 */
function normalizeGreetingSection(raw, replies, cap = STYLE_CAPS.tops) {
  const source = asObject(raw) ?? {};
  const top = normalizeTopEntries(source.top, 'greeting', cap);
  let kind = ['hi_name', 'hello_name', 'dear_name', 'hi', 'none'].includes(source.kind)
    ? source.kind
    : 'none';
  if (top.length > 0 && (kind === 'none' || !source.kind)) {
    kind = greetingKindOfTemplate(top[0].text);
  }
  if (top.length === 0) kind = 'none';
  const providedShare =
    typeof source.share === 'number' && Number.isFinite(source.share) ? source.share : null;
  const share =
    providedShare !== null
      ? clamp01(providedShare)
      : top.length && replies > 0
        ? top[0].count / replies
        : 0;
  return { kind, share: round(share), top };
}

/** closing / signature section 归一。 */
function normalizeTopSection(raw, replies, type, cap = STYLE_CAPS.tops) {
  const source = asObject(raw) ?? {};
  const top = normalizeTopEntries(source.top, type, cap);
  const providedShare =
    typeof source.share === 'number' && Number.isFinite(source.share) ? source.share : null;
  const share =
    providedShare !== null
      ? clamp01(providedShare)
      : top.length && replies > 0
        ? top[0].count / replies
        : 0;
  return { top, share: round(share) };
}

/** rates 归一。 */
function normalizeRates(raw) {
  const source = asObject(raw) ?? {};
  const out = {};
  for (const key of Object.keys(emptyGlobal().rates)) out[key] = round(clamp01(source[key]));
  return out;
}

/** 一套「global 同构」统计的归一（global 与平台桶共用；caps 决定 top/phrase 上限）。 */
function normalizeBucketStats(raw, caps) {
  const source = asObject(raw) ?? {};
  const replies = intOf(source.replies);
  const lengthSource = asObject(source.length) ?? {};
  const trio = [intOf(lengthSource.p25), intOf(lengthSource.median), intOf(lengthSource.p75)].sort(
    (a, b) => a - b,
  );
  const paragraphs = asObject(source.paragraphs) ?? {};
  const sentences = asObject(source.sentences) ?? {};
  return {
    replies,
    cases: intOf(source.cases),
    languages: normalizeLanguages(source.languages),
    length: { median: trio[1], p25: trio[0], p75: trio[2] },
    paragraphs: { median: intOf(paragraphs.median) },
    sentences: { median: intOf(sentences.median) },
    greeting: normalizeGreetingSection(source.greeting, replies, caps.tops),
    closing: normalizeTopSection(source.closing, replies, 'closing', caps.tops),
    signature: normalizeTopSection(source.signature, replies, 'signature', caps.tops),
    rates: normalizeRates(source.rates),
    person: source.person === 'we' || source.person === 'i' ? source.person : null,
    phrases: normalizePhrases(source.phrases, replies, caps.phrases),
  };
}

/** global 归一（v1 结构不变）。 */
function normalizeGlobal(raw) {
  return normalizeBucketStats(raw, GLOBAL_CAPS);
}

/** 单个意图块归一（caps 区分 global/平台口径）。 */
function normalizeIntentEntry(raw, caps = GLOBAL_CAPS) {
  const source = asObject(raw) ?? {};
  const replies = intOf(source.replies);
  return {
    replies,
    medianChars: intOf(source.medianChars, 0, 0, 100_000),
    greetingTop: normalizeTopEntries(source.greetingTop, 'greeting', caps.tops),
    closingTop: normalizeTopEntries(source.closingTop, 'closing', caps.tops),
    phrases: normalizePhrases(source.phrases, replies, caps.intentPhrases).map((entry) => ({
      text: entry.text,
      count: entry.count,
      share: entry.share,
    })),
  };
}

/** byIntent 归一：只认白名单意图，按样本量排序封顶。 */
function normalizeByIntent(raw, caps = GLOBAL_CAPS) {
  const source = asObject(raw) ?? {};
  const entries = [];
  for (const intent of INTENTS) {
    const value = asObject(source[intent]);
    if (value) entries.push([intent, normalizeIntentEntry(value, caps)]);
  }
  entries.sort((a, b) => b[1].replies - a[1].replies || INTENTS.indexOf(a[0]) - INTENTS.indexOf(b[0]));
  const out = {};
  for (const [intent, entry] of entries.slice(0, caps.intents)) out[intent] = entry;
  return out;
}

/** 平台桶来源计数归一（browserReplies / draftsReplies / lastAt）。 */
function normalizePlatformSources(raw) {
  const source = asObject(raw) ?? {};
  return {
    browserReplies: intOf(source.browserReplies),
    draftsReplies: intOf(source.draftsReplies),
    lastAt: isoOrNull(source.lastAt),
  };
}

/** 平台桶的 batch 侧归一（不含 updatedAt / sources，由 merge 负责）。 */
function normalizePlatformBatch(raw) {
  const stats = normalizeBucketStats(raw, PLATFORM_CAPS);
  return {
    ...stats,
    byIntent: normalizeByIntent(asObject(raw)?.byIntent, PLATFORM_CAPS),
  };
}

/** 单个平台桶归一（global 同构 + updatedAt / byIntent / 来源计数）。 */
function normalizePlatform(raw) {
  const source = asObject(raw) ?? {};
  return {
    ...normalizeBucketStats(source, PLATFORM_CAPS),
    updatedAt: isoOrNull(source.updatedAt),
    byIntent: normalizeByIntent(source.byIntent, PLATFORM_CAPS),
    sources: normalizePlatformSources(source.sources),
  };
}

/** platforms 归一：平台 id 白名单、按样本量排序、最多 8 个。 */
function normalizePlatforms(raw) {
  const source = asObject(raw) ?? {};
  const entries = [];
  for (const [key, value] of Object.entries(source)) {
    const platform = normalizePlatformId(key);
    if (!platform) continue;
    entries.push([platform, normalizePlatform(value)]);
  }
  entries.sort((a, b) => b[1].replies - a[1].replies || compareText(a[0], b[0]));
  const out = {};
  for (const [platform, bucket] of entries.slice(0, STYLE_CAPS.platforms)) out[platform] = bucket;
  return out;
}

/** 单个来源记录归一。 */
function normalizeSourceEntry(raw) {
  const source = asObject(raw) ?? {};
  const weeks = [];
  for (const value of Array.isArray(source.weeks) ? source.weeks : []) {
    const week = normalizeWeek(value);
    if (week && !weeks.includes(week)) weeks.push(week);
  }
  weeks.sort(compareText);
  return {
    runs: intOf(source.runs),
    cases: intOf(source.cases),
    replies: intOf(source.replies),
    lastAt: isoOrNull(source.lastAt),
    weeks: weeks.slice(-STYLE_CAPS.perPlatform),
  };
}

/** sources 归一（永远保留 browser + drafts 两个已知来源，其它来源按 v1 兼容保留）。 */
function normalizeSources(raw) {
  const source = asObject(raw) ?? {};
  const out = {
    browser: normalizeSourceEntry(source.browser),
    drafts: normalizeSourceEntry(source.drafts),
  };
  for (const key of Object.keys(source)) {
    if (key === 'browser' || key === 'drafts') continue;
    if (!/^[a-z][a-z0-9_-]{0,23}$/.test(key)) continue;
    if (Object.keys(out).length >= MAX_SOURCES) break;
    out[key] = normalizeSourceEntry(source[key]);
  }
  return out;
}

/** 按落盘 JSON（pretty 格式）计算字节数。 */
function prettyBytes(value) {
  return Buffer.byteLength(JSON.stringify(value, null, 2) + '\n', 'utf8');
}

/**
 * 文件体积上限裁剪（按 count 从低到高丢；最后手段才清空）。
 * @param {object} doc - 已归一 doc。
 * @returns {object} 体积达标的新 doc。
 */
function enforceByteCap(doc) {
  if (prettyBytes(doc) <= STYLE_CAPS.bytes) return doc;
  const next = JSON.parse(JSON.stringify(doc));
  const within = () => prettyBytes(next) <= STYLE_CAPS.bytes;

  // 1) 丢 global 常用句（列表已按 count 降序，pop 就是从低分开始）。
  while (next.global.phrases.length > 0 && !within()) next.global.phrases.pop();
  if (within()) return next;
  // 2) global byIntent 短语 → 意图块（样本量低的先丢）。
  let guard = 0;
  while (!within() && guard < 2000) {
    guard += 1;
    let dropped = false;
    const intents = Object.keys(next.byIntent);
    for (let index = intents.length - 1; index >= 0; index -= 1) {
      const entry = next.byIntent[intents[index]];
      if (entry && entry.phrases.length > 0) {
        entry.phrases.pop();
        dropped = true;
        break;
      }
    }
    if (!dropped) break;
  }
  if (within()) return next;
  while (Object.keys(next.byIntent).length > 0 && !within()) {
    const intents = Object.keys(next.byIntent);
    delete next.byIntent[intents[intents.length - 1]];
  }
  if (within()) return next;

  // 3) v2：平台桶常用句（每次全局找 count 最低的一条丢，尽量保留高频句）。
  guard = 0;
  while (!within() && guard < 4000) {
    guard += 1;
    let best = null;
    for (const platform of Object.keys(next.platforms)) {
      const bucket = next.platforms[platform];
      if (!bucket || !Array.isArray(bucket.phrases) || bucket.phrases.length === 0) continue;
      const candidate = bucket.phrases[bucket.phrases.length - 1];
      if (!best || intOf(candidate.count) < intOf(best.candidate.count)) {
        best = { list: bucket.phrases, candidate };
      }
    }
    if (!best) break;
    best.list.pop();
  }
  if (within()) return next;
  // 4) v2：平台桶 byIntent 短语 → 意图块。
  guard = 0;
  while (!within() && guard < 4000) {
    guard += 1;
    let dropped = false;
    for (const platform of Object.keys(next.platforms)) {
      const bucket = next.platforms[platform];
      const intents = Object.keys(asObject(bucket?.byIntent) ?? {});
      for (let index = intents.length - 1; index >= 0; index -= 1) {
        const entry = bucket.byIntent[intents[index]];
        if (entry && Array.isArray(entry.phrases) && entry.phrases.length > 0) {
          entry.phrases.pop();
          dropped = true;
          break;
        }
      }
      if (dropped) break;
    }
    if (!dropped) break;
  }
  if (within()) return next;
  // 5) v2：丢掉整个平台桶（platforms 已按样本量降序，从尾部丢）。
  while (Object.keys(next.platforms).length > 0 && !within()) {
    const platformKeys = Object.keys(next.platforms);
    delete next.platforms[platformKeys[platformKeys.length - 1]];
  }
  if (within()) return next;

  // 6) 收缩 top 与短语文本，最后才退化成空记忆。
  next.global.greeting.top = next.global.greeting.top.slice(0, 1);
  next.global.closing.top = next.global.closing.top.slice(0, 1);
  next.global.signature.top = next.global.signature.top.slice(0, 1);
  next.global.phrases = next.global.phrases.slice(0, 24);
  for (const bucket of Object.values(next.platforms)) {
    bucket.greeting.top = bucket.greeting.top.slice(0, 1);
    bucket.closing.top = bucket.closing.top.slice(0, 1);
    bucket.signature.top = bucket.signature.top.slice(0, 1);
    bucket.phrases = bucket.phrases.slice(0, 6);
  }
  if (within()) return next;
  return emptyStyle(next.updatedAt);
}

/**
 * 归一/裁剪口吻记忆（纯函数）：坏数据 → emptyStyle()；任何越界字段收敛回契约结构。
 *
 * 幂等：normalizeStyle(normalizeStyle(x)) 与 normalizeStyle(x) 完全一致。
 * @param {unknown} raw - 手改/旧版本/来路不明的 doc（也接受 JSON 字符串）。
 * @returns {object} 规范化后的 doc。
 */
export function normalizeStyle(raw) {
  try {
    let source = raw;
    if (typeof source === 'string') {
      try {
        source = JSON.parse(source);
      } catch {
        return emptyStyle();
      }
    }
    const doc = asObject(source);
    if (!doc) return emptyStyle();
    const normalized = {
      version: STYLE_VERSION,
      updatedAt: isoOrNull(doc.updatedAt),
      generations: intOf(doc.generations),
      sources: normalizeSources(doc.sources),
      global: normalizeGlobal(doc.global),
      // v1 → v2 迁移：v1 没有 platforms，归一后是空对象；global 原样保留作跨平台兜底。
      platforms: normalizePlatforms(doc.platforms),
      byIntent: normalizeByIntent(doc.byIntent),
    };
    return enforceByteCap(normalized);
  } catch {
    return emptyStyle();
  }
}
/* ── guidance（给生成侧用） ─────────────────────────────────────────── */

/** 从 top 列表里取第一个「够有代表性」的文本。 */
function pickTopText(list, replies, minShare = 0.2) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const top = asObject(list[0]);
  if (!top || !top.text) return null;
  const count = intOf(top.count);
  if (count <= 0) return null;
  const share = replies > 0 ? count / replies : 0;
  return share >= minShare ? String(top.text) : null;
}

/** 从顶层 section（有 share 的）取文本。 */
function pickSectionText(section, replies, minShare = 0.2) {
  const source = asObject(section) ?? {};
  const top = Array.isArray(source.top) ? asObject(source.top[0]) : null;
  if (!top || !top.text) return null;
  const count = intOf(top.count);
  if (count <= 0) return null;
  const share = clamp01(source.share) || (replies > 0 ? count / replies : 0);
  return share >= minShare ? String(top.text) : null;
}

/** tone：由道歉/感叹/缩略/emoji 比例推 warm|neutral|formal。 */
function toneOf(rates, replies) {
  if (!(replies > 0)) return null;
  const source = asObject(rates) ?? {};
  const apology = clamp01(source.apology);
  const exclamation = clamp01(source.exclamation);
  const contraction = clamp01(source.contraction);
  const emoji = clamp01(source.emoji);
  if (apology >= 0.2 || exclamation >= 0.15 || contraction >= 0.3 || emoji > 0) return 'warm';
  if (apology < 0.05 && exclamation < 0.05 && contraction < 0.1 && emoji === 0) return 'formal';
  return 'neutral';
}

/**
 * 构造给 LLM / 生成侧的风格说明（≤800 字）。
 * @param {object} input - 已算好的 guidance 字段。
 * @returns {string} prompt。
 */
function buildPrompt(input) {
  const parts = ["Write a customer-service reply in the company's learned voice."];
  // v0.19.1：明确告诉模型「本次用的是哪个平台的记忆 / 是否回落」，避免跨平台串味。
  if (input.scope === 'platform' && input.platform) {
    parts.push(
      "Use the learned style of platform '" +
        input.platform +
        "' (" +
        intOf(input.platformReplies) +
        ' learned replies).',
    );
  } else if (input.platform) {
    parts.push(
      "Platform '" +
        input.platform +
        "' has only " +
        intOf(input.platformReplies) +
        ' learned replies, so fall back to the cross-platform global memory.',
    );
  } else {
    parts.push('Use the cross-platform global memory.');
  }
  if (input.platform) parts.push('Channel: ' + input.platform + '.');
  if (input.language) parts.push('Reply language: ' + input.language + '.');
  if (input.intent) parts.push('Intent: ' + input.intent + '.');
  if (input.tone) parts.push('Tone: ' + input.tone + '.');
  if (input.greeting) parts.push('Open with: "' + input.greeting + '".');
  if (input.closing) parts.push('Close with: "' + input.closing + '".');
  if (input.signature) parts.push('Signature line: "' + input.signature + '".');
  if (Number.isFinite(input.targetChars) && input.targetChars > 0) {
    parts.push('Target length: about ' + input.targetChars + ' characters.');
  }
  if (Number.isFinite(input.maxParagraphs) && input.maxParagraphs > 0) {
    parts.push('Use at most ' + input.maxParagraphs + ' paragraphs.');
  }
  if (Array.isArray(input.phrases) && input.phrases.length > 0) {
    parts.push(
      'Prefer sentences like: ' +
        input.phrases
          .slice(0, 4)
          .map((text) => '"' + text + '"')
          .join('; ') +
        '.',
    );
  }
  if (Array.isArray(input.avoid) && input.avoid.length > 0) {
    parts.push(
      'Avoid sentences like: ' + input.avoid.map((text) => '"' + text + '"').join('; ') + '.',
    );
  }
  parts.push(
    'Never add order numbers, emails, links, prices or time promises, and never mention buyer personal data.',
  );
  const prompt = parts.join(' ');
  return prompt.length > MAX_PROMPT_CHARS ? prompt.slice(0, MAX_PROMPT_CHARS - 3) + '...' : prompt;
}

/**
 * 生成口吻 guidance（纯函数、同输入幂等）。
 *
 * v0.19.1 分平台路由（契约 §2）：
 *   1. 请求了 platform 且该平台桶 replies >= PLATFORM_MIN_REPLIES（5）→ 用平台桶，
 *      scope='platform'，platformReplies = 平台桶回复数；
 *   2. 否则回落 global，scope='global'，prompt 里明确写「平台样本不足、已回落」；
 *   3. 没传 platform → 直接用 global（scope='global'）。
 * 有意图数据时优先用 byIntent（中位长度/常用句/问候与落款），否则用所在 scope 的汇总。
 * 空记忆也返回一个可用的最小对象（version=null），调用方无需判空。
 *
 * @param {object} doc - 口吻记忆 doc。
 * @param {{platform?: string, intent?: string, language?: string}} [options] - 生成上下文。
 * @returns {{
 *   version: (number|null), replies: number,
 *   greeting: (string|null), closing: (string|null), signature: (string|null),
 *   targetChars: (number|null), maxParagraphs: (number|null),
 *   tone: ('warm'|'neutral'|'formal'|null),
 *   phrases: string[], avoid: string[], scope: ('platform'|'global'),
 *   platform: (string|null), platformReplies: number,
 *   prompt: string,
 * }} guidance。
 */
export function styleGuidance(doc, options = {}) {
  const style = normalizeStyle(doc);
  const opts = asObject(options) ?? {};
  const intent = normalizeIntent(opts.intent);
  const platform = normalizePlatformId(opts.platform);
  const language = /^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(textOf(opts.language).trim())
    ? textOf(opts.language).trim().toLowerCase()
    : '';
  // 平台桶优先，但样本不足时回落到 global（并保留 platformReplies 供 UI/日志说明原因）。
  const bucket = platform ? style.platforms[platform] ?? null : null;
  const platformReplies = bucket ? intOf(bucket.replies) : 0;
  const usePlatform = Boolean(bucket) && platformReplies >= PLATFORM_MIN_REPLIES;
  const scope = usePlatform ? 'platform' : 'global';
  const selected = usePlatform ? bucket : style.global;
  // 平台桶的 byIntent 在桶内；global 的 byIntent 在 doc 顶层（v1 结构不变）。
  const scopedById = usePlatform ? selected.byIntent : style.byIntent;
  const intentEntry = intent ? scopedById[intent] : null;
  const total = intOf(selected.replies);
  const hasData =
    total > 0 || selected.phrases.length > 0 || Object.keys(scopedById).length > 0;

  if (!hasData) {
    return {
      version: null,
      replies: 0,
      greeting: null,
      closing: null,
      signature: null,
      targetChars: null,
      maxParagraphs: null,
      tone: null,
      phrases: [],
      avoid: [],
      scope,
      platform: platform ?? null,
      platformReplies,
      prompt: buildPrompt({
        scope,
        platform,
        platformReplies,
        intent,
        language,
        tone: null,
        greeting: null,
        closing: null,
        signature: null,
        targetChars: null,
        maxParagraphs: null,
        phrases: [],
        avoid: [],
      }),
    };
  }

  const scopedReplies = intentEntry && intentEntry.replies > 0 ? intentEntry.replies : total;
  const greeting =
    pickTopText(intentEntry?.greetingTop, scopedReplies) ?? pickSectionText(selected.greeting, total);
  const closing =
    pickTopText(intentEntry?.closingTop, scopedReplies) ?? pickSectionText(selected.closing, total);
  const signature = pickSectionText(selected.signature, total);
  const targetRaw = intentEntry?.medianChars > 0 ? intentEntry.medianChars : selected.length.median;
  const targetChars = targetRaw > 0 ? Math.min(1600, Math.max(80, intOf(targetRaw))) : null;
  const paragraphsRaw = selected.paragraphs.median;
  const maxParagraphs = paragraphsRaw > 0 ? Math.min(6, Math.max(1, intOf(paragraphsRaw))) : null;
  const tone = total > 0 ? toneOf(selected.rates, total) : null;

  const phraseSource =
    intentEntry && intentEntry.phrases.length > 0 ? intentEntry.phrases : selected.phrases;
  const phrases = [];
  for (const entry of [...phraseSource].sort(
    (a, b) => b.count - a.count || compareText(a.text, b.text),
  )) {
    const text = sanitizePhraseText(entry.text);
    if (!text || phrases.includes(text)) continue;
    phrases.push(text);
    if (phrases.length >= 6) break;
  }

  // avoid：低置信度或带风险词的句子（最多 3 条，且不与推荐句重复）。
  const avoid = [];
  const recommended = new Set(phrases);
  const avoidCandidates = [...selected.phrases].sort(
    (a, b) => a.count - b.count || compareText(a.text, b.text),
  );
  for (const entry of avoidCandidates) {
    if (avoid.length >= 3) break;
    if (!entry.text || recommended.has(entry.text)) continue;
    const risky = RISKY_PHRASE_RE.test(entry.text);
    const weak = intOf(entry.count) <= 2 && clamp01(entry.share) < 0.05;
    if (!risky && !weak) continue;
    avoid.push(entry.text);
  }

  return {
    version: style.version,
    replies: scopedReplies,
    greeting,
    closing,
    signature,
    targetChars,
    maxParagraphs,
    tone,
    phrases,
    avoid,
    scope,
    platform: platform ?? null,
    platformReplies,
    prompt: buildPrompt({
      scope,
      platform,
      platformReplies,
      intent,
      language,
      tone,
      greeting,
      closing,
      signature,
      targetChars,
      maxParagraphs,
      phrases,
      avoid,
    }),
  };
}

/* ── 存储（唯一的 IO 层） ───────────────────────────────────────────── */

/**
 * 口吻记忆的平台摘要（给 /learning/status 的 style.platforms 与「口吻记忆」面板用）。
 * 只输出展示需要的聚合值，不含原文/短语全文之外的任何语料。
 * @param {object} style - 已归一的 doc。
 * @returns {{id:string, replies:number, cases:number, lengthMedian:number,
 *   greeting:(string|null), closing:(string|null), browserReplies:number,
 *   draftsReplies:number, lastAt:(string|null), updatedAt:(string|null)}[]} 平台摘要。
 */
function platformSummaries(style) {
  const list = [];
  for (const [id, bucket] of Object.entries(asObject(style?.platforms) ?? {})) {
    const greetingTop = Array.isArray(bucket.greeting?.top) ? bucket.greeting.top[0] : null;
    const closingTop = Array.isArray(bucket.closing?.top) ? bucket.closing.top[0] : null;
    list.push({
      id,
      replies: intOf(bucket.replies),
      cases: intOf(bucket.cases),
      lengthMedian: intOf(asObject(bucket.length)?.median),
      greeting: greetingTop && greetingTop.text ? String(greetingTop.text) : null,
      closing: closingTop && closingTop.text ? String(closingTop.text) : null,
      browserReplies: intOf(asObject(bucket.sources)?.browserReplies),
      draftsReplies: intOf(asObject(bucket.sources)?.draftsReplies),
      lastAt: isoOrNull(asObject(bucket.sources)?.lastAt),
      updatedAt: isoOrNull(bucket.updatedAt),
    });
  }
  return list.sort((a, b) => b.replies - a.replies || compareText(a.id, b.id));
}

/** 安全取当前时间 ISO（clock 抛错也给 null，不让保存失败）。 */
function safeNowIso(clock) {
  try {
    const value = clock();
    const date = toDate(value);
    return date ? date.toISOString() : null;
  } catch {
    return null;
  }
}

/**
 * 建口吻记忆存储：单文件 + mtime 缓存 + 原子写 + 损坏自愈。
 *
 * 为什么带 mtime 缓存：巡逻每份草稿都会读一次 guidance，几十家店的批量巡逻里
 * 每次都重读 style.json 是白花的磁盘 IO；文件没变就直接用内存里的那份。
 *
 * @param {{file: string, logger?: {warn?: Function}, clock?: () => Date}} options - 配置。
 * @returns {{
 *   load: () => object,
 *   save: (doc: object) => object,
 *   snapshot: () => {bytes:number, version:number, updatedAt:(string|null), replies:number, generations:number},
 *   dir: string,
 * }} 存储。
 */
export function createStyleStore(options = {}) {
  const opts = asObject(options) ?? {};
  const file = path.resolve(String(opts.file ?? 'style.json'));
  const dir = path.dirname(file);
  const logger = asObject(opts.logger) ?? {};
  const clock = typeof opts.clock === 'function' ? opts.clock : () => new Date();
  const warn = (message) => {
    try {
      if (typeof logger.warn === 'function') logger.warn(message);
    } catch {
      // 日志失败不影响主流程。
    }
  };

  let cache = null;
  let cachedMtimeMs = -1;

  /** 文件体积（不存在算 0）。 */
  function fileSize() {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  }

  /** 原子写 JSON（先写同目录临时文件再 rename）。 */
  function writeJson(value) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(
      dir,
      '.' + path.basename(file) + '.' + process.pid + '.' + Date.now() + '.tmp',
    );
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  }

  /** 读盘（mtime 缓存；损坏 → 空记忆，不抛）。 */
  function load() {
    let stat = null;
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
    if (!stat) {
      cache = emptyStyle();
      cachedMtimeMs = -1;
      return cache;
    }
    if (cache && stat.mtimeMs === cachedMtimeMs) return cache;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      cache = normalizeStyle(parsed);
    } catch (cause) {
      warn('口吻记忆损坏，已退化为空：' + (cause instanceof Error ? cause.message : cause));
      cache = emptyStyle();
    }
    cachedMtimeMs = stat.mtimeMs;
    return cache;
  }

  /**
   * 保存 doc：归一 → 补 updatedAt → 原子写。
   * @param {object} doc - 要保存的 doc。
   * @returns {object} 实际写盘（或归一后）的 doc；IO 失败也不抛。
   */
  function save(doc) {
    const normalized = normalizeStyle(doc);
    const next = {
      ...normalized,
      updatedAt: normalized.updatedAt ?? safeNowIso(clock),
    };
    try {
      writeJson(next);
      cache = next;
      try {
        cachedMtimeMs = fs.statSync(file).mtimeMs;
      } catch {
        cachedMtimeMs = -1;
      }
    } catch (cause) {
      warn('口吻记忆写入失败：' + (cause instanceof Error ? cause.message : cause));
    }
    return next;
  }

  /** 快照（给 /learning/status 与「口吻记忆」面板用；v2 增加 platforms 平台摘要）。 */
  function snapshot() {
    const style = load();
    return {
      bytes: fileSize(),
      version: style.version,
      updatedAt: style.updatedAt,
      replies: style.global.replies,
      generations: style.generations,
      platforms: platformSummaries(style),
    };
  }

  return { load, save, snapshot, dir };
}
