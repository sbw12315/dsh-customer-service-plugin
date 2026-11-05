/**
 * 学习记忆：规则的规范化、存储、套用与裁剪。**不接 LLM，也没有网络**。
 *
 * 学习记忆是「人改过模板」这件事的沉淀：同一条改动被反复确认，才值得反过来影响
 * 下一份草稿的生成。所以这里的每一层都把「保守」写在前面：
 *   - 规范化（normalizeProfile）把来路不明的规则挡在门外，坏规则宁可丢弃也不猜；
 *   - 套用（applyRules）有硬护栏：不删首尾段、结果不能太短、长度变化不能过大；
 *   - 裁剪（trimProfile）给规则数量与体积封顶，周复盘的证据不能把文件撑爆。
 *
 * 与计划里的文件边界一致：profile 只认 intent:<INTENTS> 或 global 两种 scope，
 * 只认 drop/replace/insert 三种动作，只认 active/candidate/disabled/retired 四种状态。
 *
 * @module dsh-customer-service-plugin/lib/learning/profile
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { INTENTS } from '../reply.js';

/** 学习记忆的所有硬上限。放在常量里而不是设置里：每台机器一套不同上限只会让复盘口径不可比。 */
export const LEARNING_CAPS = Object.freeze({
  /** 单个 profile.json 的体积上限（字节）。 */
  profileBytes: 262144,
  /** 整个学习目录（profile/state/weeks/seasonal）的体积上限（字节）。 */
  totalBytes: 1048576,
  /** seasonal.json 的体积上限（字节）。 */
  seasonalBytes: 196608,
  /** 单份周报的体积上限（字节）。 */
  reportBytes: 49152,
  /** 保留多少份周报。 */
  reports: 12,
  /** active 规则总数上限。 */
  activeRules: 80,
  /** 同一个意图下的 active 规则上限。 */
  rulesPerIntent: 8,
  /** candidate 规则总数上限。 */
  candidates: 30,
  /** retired 规则保留上限（超过的按分数删掉）。 */
  retiredRules: 20,
  /** seen 指纹表上限。 */
  seen: 1500,
  /** 规则 from/to 的最大长度（字符）。 */
  phraseChars: 400,
  /** 报告里 topTags/topRemoved/topAdded 的条数上限。 */
  topPhrases: 10,
  /** 规则/报告里保留的示例条数上限。 */
  examples: 5,
});

/** 允许的规则动作。 */
export const RULE_KINDS = Object.freeze(['drop', 'replace', 'insert']);
/** 允许的规则状态。 */
export const RULE_STATUSES = Object.freeze(['active', 'candidate', 'disabled', 'retired']);
/** 允许的规则来源。 */
export const RULE_ORIGINS = Object.freeze(['auto', 'manual']);
/** 状态优先级：合并规则时「更活跃」的状态优先。 */
const STATUS_RANK = Object.freeze({ active: 3, candidate: 2, disabled: 1, retired: 0 });
/** normalizeProfile 一次最多接多少条规则（防手写文件把内存撑爆）。 */
const MAX_RULES = 400;
/** 单次 apply 最多套用几条规则。 */
const MAX_APPLY_RULES = 4;
/** 套用后的最短结果（字符）。太短的回复基本等于没内容，不能因为删规则变短。 */
const MIN_RESULT_CHARS = 120;
/** 套用后的最少段数。 */
const MIN_RESULT_PARAGRAPHS = 2;
/** 套用允许的最大长度变化比例。 */
const MAX_LENGTH_DELTA_RATIO = 0.4;
/** 中日韩文字：套用规则时不碰（模板与学习规则都是英文话术）。 */
const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

/**
 * 空学习记忆。
 * @returns {{version: number, profileVersion: number, updatedAt: null, rules: object[]}} 空 profile。
 */
export function emptyProfile() {
  return { version: 1, profileVersion: 0, updatedAt: null, rules: [] };
}

/**
 * 规则 id（确定性）：同一 scope/kind/from/to 永远得到同一个 id。
 *
 * 为什么不用随机 id：去重合并、报告里的 ruleChanges、以及「同一条改动下周继续累加」
 * 都依赖稳定身份；随机 id 会让每次复盘都像新建了一条规则。
 * @param {string} scope - 作用域。
 * @param {string} kind - 动作。
 * @param {string} from - 原句。
 * @param {string} to - 新句。
 * @returns {string} 规则 id。
 */
export function ruleIdFor(scope, kind, from, to) {
  const seed = [scope, kind, from, to].map((part) => String(part ?? '')).join('\u0001');
  // sha1 足够：这里只用来生成稳定 id，不做安全用途。
  const digest = crypto.createHash('sha1').update(seed, 'utf8').digest('hex');
  return 'lr_' + digest.slice(0, 16);
}

/** 有限非负数收敛（负数/NaN/Infinity 一律 0）。 */
function nonNegative(value) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** 0..1 收敛。 */
function clamp01(value) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(1, Math.max(0, parsed));
}

/** 时间戳收敛成 ISO 字符串；非法一律 null。 */
function isoOrNull(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** 文本限长（去首尾空白）。 */
function limitText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\r\n?/g, '\n').trim();
  return text.length > max ? text.slice(0, max) : text;
}

/** 平台 id 的合法形态（与 learning/style.js 同一口径）。 */
const PLATFORM_ID_RE = /^[a-z0-9_-]{1,32}$/;

/**
 * 作用域收敛。三种合法形状：
 *
 *   - `global`：所有渠道、所有意图共用（人工规则/历史规则）；
 *   - `intent:<意图>`：跨平台的意图规则（v0.17 起的旧口径，继续生效、当兜底）；
 *   - `platform:<平台>|intent:<意图>`：v0.19.1 的分平台规则 —— 只在该平台的草稿上套用。
 *
 * 平台 id 只认小写字母/数字/下划线/连字符，最长 32；不合法的整条规则丢弃（不猜）。
 * @param {unknown} value - 原始作用域。
 * @returns {string|null} 合法作用域；非法返回 null。
 */
export function normalizeScope(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === 'global') return 'global';
  const legacy = /^intent:([a-z]+)$/.exec(text);
  if (legacy) return INTENTS.includes(legacy[1]) ? text : null;
  const scoped = /^platform:([a-z0-9_-]{1,32})\|intent:([a-z]+)$/.exec(text);
  if (!scoped || !INTENTS.includes(scoped[2])) return null;
  return 'platform:' + scoped[1] + '|intent:' + scoped[2];
}

/**
 * 把作用域解析成结构化信息（apply / UI / 测试共用，避免各处再写一遍正则）。
 * @param {unknown} value - 原始作用域。
 * @returns {{global: boolean, platform: (string|null), intent: (string|null)}} 解析结果；非法时全空。
 */
export function parseScope(value) {
  const scope = normalizeScope(value);
  if (!scope) return { global: false, platform: null, intent: null };
  if (scope === 'global') return { global: true, platform: null, intent: null };
  const scoped = /^platform:([a-z0-9_-]{1,32})\|intent:([a-z]+)$/.exec(scope);
  if (scoped) return { global: false, platform: scoped[1], intent: scoped[2] };
  const legacy = /^intent:([a-z]+)$/.exec(scope);
  return { global: false, platform: null, intent: legacy ? legacy[1] : null };
}

/**
 * 把一条规则收敛到合法形状；非法返回 null（**丢弃**，不猜）。
 *
 * 收敛口径：
 *   - from/to/anchor 截到 400 字；
 *   - support/strongSupport/distinct/strongDistinct/confidence/applied/kept/reverted 都是有限非负数；
 *   - status/origin/kind/scope 只认白名单；id 必须是非空字符串且不超过 64 字。
 * @param {unknown} raw - 原始规则。
 * @returns {object|null} 规范化规则。
 */
export function normalizeRule(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 64) return null;
  const kind = RULE_KINDS.includes(raw.kind) ? raw.kind : null;
  if (!kind) return null;
  const scope = normalizeScope(raw.scope);
  if (!scope) return null;
  const from = limitText(raw.from, LEARNING_CAPS.phraseChars);
  const to = limitText(raw.to, LEARNING_CAPS.phraseChars);
  const anchor = raw.anchor === null || raw.anchor === undefined
    ? null
    : limitText(raw.anchor, LEARNING_CAPS.phraseChars) || null;
  // 缺关键文本的规则套上去也没用，直接在门口丢掉。
  if (kind === 'drop' && !from) return null;
  if (kind === 'replace' && (!from || !to)) return null;
  if (kind === 'insert' && (!to || !anchor)) return null;
  const support = nonNegative(raw.support);
  const confidenceRaw = raw.confidence === undefined || raw.confidence === null
    ? support / (support + 2)
    : clamp01(raw.confidence);
  return {
    id,
    scope,
    kind,
    from,
    to,
    anchor,
    support,
    strongSupport: nonNegative(raw.strongSupport),
    distinct: Math.round(nonNegative(raw.distinct)),
    strongDistinct: Math.round(nonNegative(raw.strongDistinct)),
    confidence: confidenceRaw,
    status: RULE_STATUSES.includes(raw.status) ? raw.status : 'candidate',
    origin: RULE_ORIGINS.includes(raw.origin) ? raw.origin : 'auto',
    applied: Math.round(nonNegative(raw.applied)),
    kept: Math.round(nonNegative(raw.kept)),
    reverted: Math.round(nonNegative(raw.reverted)),
    createdAt: isoOrNull(raw.createdAt),
    updatedAt: isoOrNull(raw.updatedAt),
    firstSeenAt: isoOrNull(raw.firstSeenAt),
    lastSeenAt: isoOrNull(raw.lastSeenAt),
    lastAppliedAt: isoOrNull(raw.lastAppliedAt),
  };
}

/**
 * 把任意输入收敛成合法 profile：坏规则逐条丢弃，profile 本身永远返回可用对象。
 * @param {unknown} raw - 读到的原始值。
 * @returns {{version: number, profileVersion: number, updatedAt: string|null, rules: object[]}} 规范 profile。
 */
export function normalizeProfile(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rules = [];
  const seen = new Set();
  if (Array.isArray(source.rules)) {
    for (const entry of source.rules) {
      const rule = normalizeRule(entry);
      if (!rule) continue;
      if (seen.has(rule.id)) continue;
      seen.add(rule.id);
      rules.push(rule);
      if (rules.length >= MAX_RULES) break;
    }
  }
  return {
    version: 1,
    profileVersion: Math.round(nonNegative(source.profileVersion)),
    updatedAt: isoOrNull(source.updatedAt),
    rules,
  };
}

/**
 * 规则分数：裁剪与排序的唯一口径（越大越值得保留）。
 *
 * 强证据权重最高（strongSupport x2），其次是累计支持度与置信度；
 * 被人工回退过的规则扣分 —— 否则一条「套上去就被改回来」的规则会一直赖在 active 里。
 * @param {object} rule - 规则。
 * @returns {number} 分数（可为负，仅用于排序）。
 */
export function ruleScore(rule) {
  const count = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0);
  return (
    count(rule.strongSupport) * 2
    + count(rule.support)
    + count(rule.confidence) * 2
    + count(rule.distinct) * 0.5
    + count(rule.strongDistinct) * 0.5
    + count(rule.kept) * 0.25
    - count(rule.reverted) * 0.5
  );
}

/**
 * 重算规则置信度：support/(support+2)。
 * @param {number} support - 累计支持度。
 * @returns {number} 0..1。
 */
export function confidenceOf(support) {
  const value = nonNegative(support);
  return value / (value + 2);
}

/** 规则排序：状态优先 → 分数降序 → id 升序（保证落盘顺序稳定）。 */
function compareRules(a, b) {
  const rankA = STATUS_RANK[a.status] ?? -1;
  const rankB = STATUS_RANK[b.status] ?? -1;
  if (rankA !== rankB) return rankB - rankA;
  const scoreA = ruleScore(a);
  const scoreB = ruleScore(b);
  if (scoreA !== scoreB) return scoreB - scoreA;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 合并两条重复规则的数值与时间线（manual 优先，状态取更活跃的赢家）。 */
function mergeRules(a, b) {
  const manual = a.origin === 'manual' || b.origin === 'manual';
  const rankA = STATUS_RANK[a.status] ?? 0;
  const rankB = STATUS_RANK[b.status] ?? 0;
  const winner = manual
    ? (a.origin === 'manual' && b.origin === 'manual'
      ? (rankA >= rankB ? a : b)
      : a.origin === 'manual' ? a : b)
    : rankA >= rankB ? a : b;
  const earliest = (left, right) => {
    if (!left) return right ?? null;
    if (!right) return left;
    return left <= right ? left : right;
  };
  const latest = (left, right) => {
    if (!left) return right ?? null;
    if (!right) return left;
    return left >= right ? left : right;
  };
  return {
    ...winner,
    origin: manual ? 'manual' : 'auto',
    anchor: winner.anchor ?? a.anchor ?? b.anchor ?? null,
    support: a.support + b.support,
    strongSupport: a.strongSupport + b.strongSupport,
    distinct: a.distinct + b.distinct,
    strongDistinct: a.strongDistinct + b.strongDistinct,
    applied: a.applied + b.applied,
    kept: a.kept + b.kept,
    reverted: a.reverted + b.reverted,
    createdAt: earliest(a.createdAt, b.createdAt),
    updatedAt: latest(a.updatedAt, b.updatedAt),
    firstSeenAt: earliest(a.firstSeenAt, b.firstSeenAt),
    lastSeenAt: latest(a.lastSeenAt, b.lastSeenAt),
    lastAppliedAt: latest(a.lastAppliedAt, b.lastAppliedAt),
  };
}

/**
 * 裁剪学习记忆：去重合并 → 重算置信度 → 按状态/意图封顶。
 *
 * 「manual 优先」体现在两处：合并重复规则时人工规则的身份/状态优先；
 * 裁剪时人工规则跟自动规则一样占名额，但 active 里不会被更低分的自动规则挤掉
 * （分数本身就包含 support/kept，人工采纳的规则通常分数更高）。
 * @param {object} profile - 原始 profile。
 * @param {{now?: Date}} [options] - 参考时间（保留在签名里：周报/压缩共用同一调用点）。
 * @returns {object} 新的 profile（不修改入参）。
 */
export function trimProfile(profile, options = {}) {
  const normalized = normalizeProfile(profile);
  const merged = new Map();
  for (const rule of normalized.rules) {
    const key = [rule.scope, rule.kind, rule.from, rule.to].join('\u0001');
    const existing = merged.get(key);
    merged.set(key, existing ? mergeRules(existing, rule) : { ...rule });
  }
  // 置信度一律按 support 重算：合并/衰减之后旧值就是错的。
  const rules = [...merged.values()].map((rule) => ({ ...rule, confidence: confidenceOf(rule.support) }));

  const pick = (status) => rules.filter((rule) => rule.status === status).sort(compareRules);
  const keptActive = [];
  const perIntent = new Map();
  for (const rule of pick('active')) {
    if (keptActive.length >= LEARNING_CAPS.activeRules) break;
    if (rule.scope !== 'global') {
      const used = perIntent.get(rule.scope) ?? 0;
      if (used >= LEARNING_CAPS.rulesPerIntent) continue;
      perIntent.set(rule.scope, used + 1);
    }
    keptActive.push(rule);
  }
  const candidates = pick('candidate').slice(0, LEARNING_CAPS.candidates);
  const disabled = pick('disabled').slice(0, LEARNING_CAPS.activeRules);
  const retired = pick('retired').slice(0, LEARNING_CAPS.retiredRules);
  const nextRules = [...keptActive, ...candidates, ...disabled, ...retired].sort(compareRules);
  return {
    version: 1,
    profileVersion: normalized.profileVersion,
    updatedAt: normalized.updatedAt,
    rules: nextRules,
  };
}

/**
 * 这条规则能不能安全套用：from/to/anchor 里不能有数字、邮箱、URL、中文、模板占位符。
 *
 * 这条护栏是「学习记忆不能把一次性事实带回下一封」的最后一道闸：即使提炼时漏了，
 * 套用之前再挡一次。命中任何一条就整条规则跳过，不做局部替换。
 * @param {object} rule - 规则。
 * @returns {boolean} 是否可套用。
 */
function ruleTextUsable(rule) {
  const texts = [rule.from, rule.kind === 'insert' ? rule.anchor : null, rule.to].filter(Boolean);
  for (const text of texts) {
    if (/[0-9]/.test(text)) return false;
    if (text.includes('@')) return false;
    if (/\bhttps?:\/\//i.test(text) || /\bwww\./i.test(text)) return false;
    if (CJK_RE.test(text)) return false;
    if (text.includes('{{') || text.includes('}}')) return false;
  }
  return true;
}

/**
 * 在段落数组里找一句完整的句子，返回 {index, sentences} 或 null。
 * @param {string[]} paragraphs - 段落数组。
 * @param {string} sentence - 目标句子。
 * @returns {{index: number, sentences: string[]}|null} 位置。
 */
function findSentence(paragraphs, sentence) {
  for (let index = 0; index < paragraphs.length; index += 1) {
    const sentences = splitParagraphSentences(paragraphs[index]);
    if (sentences.includes(sentence)) return { index, sentences };
  }
  return null;
}

/**
 * 段落切句（与 diff 模块同一套保守规则，但这里不需要 import 整个 diff 模块）。
 * @param {string} paragraph - 段落。
 * @returns {string[]} 句子。
 */
function splitParagraphSentences(paragraph) {
  return String(paragraph ?? '')
    .split(/(?<=[.!?])[ \t]+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/**
 * 套用一条规则。返回新正文；不适用时返回 null（调用方跳过，不影响其它规则）。
 * @param {string} body - 当前正文。
 * @param {object} rule - 规则。
 * @returns {string|null} 新正文。
 */
function applyOneRule(body, rule) {
  const paragraphs = body.split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean);
  if (rule.kind === 'insert') {
    const anchor = rule.anchor ?? '';
    const index = paragraphs.indexOf(anchor);
    if (index < 0) return null;
    paragraphs.splice(index + 1, 0, rule.to);
    return paragraphs.join('\n\n');
  }
  if (rule.kind === 'drop') {
    // 整段命中：首段/末段不能删（那是问候与署名，删了正文就不成信了）。
    const paragraphIndex = paragraphs.indexOf(rule.from);
    if (paragraphIndex >= 0) {
      if (paragraphIndex === 0 || paragraphIndex === paragraphs.length - 1) return null;
      paragraphs.splice(paragraphIndex, 1);
      return paragraphs.join('\n\n');
    }
    const sentence = findSentence(paragraphs, rule.from);
    if (!sentence) return null;
    if (sentence.sentences.length === 1) {
      // 整段只有这一句：等价于删段，同样受首尾保护。
      if (sentence.index === 0 || sentence.index === paragraphs.length - 1) return null;
      paragraphs.splice(sentence.index, 1);
    } else {
      sentence.sentences.splice(sentence.sentences.indexOf(rule.from), 1);
      paragraphs[sentence.index] = sentence.sentences.join(' ');
    }
    return paragraphs.join('\n\n');
  }
  // replace
  const paragraphIndex = paragraphs.indexOf(rule.from);
  if (paragraphIndex >= 0) {
    paragraphs[paragraphIndex] = rule.to;
    return paragraphs.join('\n\n');
  }
  const sentence = findSentence(paragraphs, rule.from);
  if (sentence) {
    sentence.sentences[sentence.sentences.indexOf(rule.from)] = rule.to;
    paragraphs[sentence.index] = sentence.sentences.join(' ');
    return paragraphs.join('\n\n');
  }
  // 句内子串（人工把规则里的句子塞进了更长的段落）：只替换唯一出现的那一次。
  for (let index = 0; index < paragraphs.length; index += 1) {
    const paragraph = paragraphs[index];
    const first = paragraph.indexOf(rule.from);
    if (first < 0 || first !== paragraph.lastIndexOf(rule.from)) continue;
    paragraphs[index] = paragraph.slice(0, first) + rule.to + paragraph.slice(first + rule.from.length);
    return paragraphs.join('\n\n');
  }
  return null;
}

/**
 * 把学习规则套到一段正文上（纯函数）。
 *
 * 作用域优先级（v0.19.1 起）：`platform:<平台>|intent:<意图>` > `intent:<意图>` > `global`。
 * 分平台规则只在该平台的草稿上生效，绝不跨平台串用；跨平台旧规则/global 规则继续当兜底。
 * 同一 (kind, from, to) 在两个作用域各有一条时，只套高优先级那条（避免同一句被改两次）。
 *
 * 顺序与上限：按作用域优先级 → strongSupport+support 排序，最多套 4 条、每条只套一次；
 * 每套完一条都复查护栏（≥120 字、≥2 段、长度变化 ≤40%），违反就把这条规则整个回退。
 * @param {object} profile - 学习记忆。
 * @param {unknown} body - 原始正文。
 * @param {{intent?: string, applyMode?: string, platform?: string}} [options] - 意图、档位与平台。
 * @returns {{body: string, ruleIds: string[], profileVersion: number}|null} 套用结果；没有改动返回 null。
 */
export function applyRules(profile, body, options = {}) {
  const mode = options.applyMode === 'safe' ? 'safe' : options.applyMode === 'review' ? 'review' : null;
  if (!mode) return null;
  const source = typeof body === 'string' ? body.replace(/\r\n?/g, '\n').trim() : '';
  if (!source) return null;
  const normalized = normalizeProfile(profile);
  const intent = typeof options.intent === 'string' ? options.intent.trim() : '';
  const platformRaw = typeof options.platform === 'string' ? options.platform.trim().toLowerCase() : '';
  const platform = PLATFORM_ID_RE.test(platformRaw) ? platformRaw : '';

  /**
   * 作用域优先级：分平台+意图 3 > 跨平台意图 2 > global 1；不匹配 0。
   * 没有 platform 时（例如旧调用点），分平台规则一律不参与 —— 宁可不套，也不跨平台串用。
   */
  const priorityOf = (rule) => {
    const parsed = parseScope(rule.scope);
    if (parsed.global) return 1;
    if (parsed.platform) {
      return platform && parsed.platform === platform && (!parsed.intent || parsed.intent === intent) ? 3 : 0;
    }
    return intent && parsed.intent === intent ? 2 : 0;
  };

  const ranked = normalized.rules
    .filter((rule) => rule.status === 'active')
    .filter((rule) => mode === 'safe' || rule.origin === 'manual')
    .map((rule) => ({ rule, priority: priorityOf(rule) }))
    .filter((entry) => entry.priority > 0)
    .filter((entry) => ruleTextUsable(entry.rule))
    .sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      const weightA = a.rule.strongSupport + a.rule.support;
      const weightB = b.rule.strongSupport + b.rule.support;
      if (weightA !== weightB) return weightB - weightA;
      if (a.rule.confidence !== b.rule.confidence) return b.rule.confidence - a.rule.confidence;
      return a.rule.id < b.rule.id ? -1 : a.rule.id > b.rule.id ? 1 : 0;
    });
  // 同一句既在分平台规则又在跨平台旧规则里：只保留优先级最高的那条。
  const seenRuleKeys = new Set();
  const candidates = [];
  for (const entry of ranked) {
    const key = [entry.rule.kind, entry.rule.from, entry.rule.to].join('\u0001');
    if (seenRuleKeys.has(key)) continue;
    seenRuleKeys.add(key);
    candidates.push(entry.rule);
  }

  const baseline = source.length;
  let current = source;
  const appliedRuleIds = [];
  for (const rule of candidates) {
    if (appliedRuleIds.length >= MAX_APPLY_RULES) break;
    let next;
    try {
      next = applyOneRule(current, rule);
    } catch {
      next = null;
    }
    if (!next || next === current) continue;
    const paragraphs = next.split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean);
    if (next.length < MIN_RESULT_CHARS || paragraphs.length < MIN_RESULT_PARAGRAPHS) continue;
    if (Math.abs(next.length - baseline) / baseline > MAX_LENGTH_DELTA_RATIO) continue;
    current = next;
    appliedRuleIds.push(rule.id);
  }
  if (appliedRuleIds.length === 0) return null;
  return { body: current, ruleIds: appliedRuleIds, profileVersion: normalized.profileVersion };
}

/**
 * 建一个学习记忆存储：单文件 + mtime 缓存 + 原子写 + 损坏自愈。
 *
 * 为什么带 mtime 缓存：巡逻每生成一份草稿都会调 apply()，每份都重读一次 profile.json
 * 在几十家店的批量巡逻里是白花的磁盘 I/O；文件没变就直接用内存里的那份。
 * @param {{file: string, logger?: object, clock?: () => Date}} options - 配置。
 * @returns {object} 存储。
 */
export function createProfileStore(options) {
  const file = path.resolve(options.file);
  const logger = options.logger ?? { warn: () => {} };
  const clock = options.clock ?? (() => new Date());
  const corruptFile = file + '.corrupt.json';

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

  /** 原子写 JSON。 */
  function writeJson(target, value) {
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, '.' + path.basename(target) + '.' + process.pid + '.' + Date.now() + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, target);
  }

  /** 把损坏的文件原样留一份现场（覆盖式：只保留最近一次损坏，不累积）。 */
  function preserveCorrupt() {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      writeJson(corruptFile, { at: clock().toISOString(), raw: raw.slice(0, 200000) });
    } catch {
      /* 现场留不下来也不影响「退化为空」这条主路径 */
    }
  }

  /** 读盘（带 mtime 缓存）。 */
  function load() {
    let stat = null;
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
    if (!stat) {
      if (!cache) cache = emptyProfile();
      cachedMtimeMs = -1;
      return cache;
    }
    if (cache && stat.mtimeMs === cachedMtimeMs) return cache;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      cache = normalizeProfile(parsed);
    } catch (cause) {
      logger.warn('学习记忆损坏，已退化为空：' + (cause instanceof Error ? cause.message : cause));
      preserveCorrupt();
      cache = emptyProfile();
    }
    cachedMtimeMs = stat.mtimeMs;
    return cache;
  }

  /** 体积超限时按「retired → candidate → disabled → active（低分优先）」的顺序丢规则。 */
  function fitToBytes(profile) {
    let next = { ...profile, rules: [...profile.rules] };
    const bytes = () => Buffer.byteLength(JSON.stringify(next), 'utf8');
    if (bytes() <= LEARNING_CAPS.profileBytes) return next;
    for (const status of ['retired', 'candidate', 'disabled', 'active']) {
      while (bytes() > LEARNING_CAPS.profileBytes) {
        const pool = next.rules.filter((rule) => rule.status === status).sort((a, b) => ruleScore(a) - ruleScore(b));
        if (pool.length === 0) break;
        const victim = pool[0].id;
        next.rules = next.rules.filter((rule) => rule.id !== victim);
      }
      if (bytes() <= LEARNING_CAPS.profileBytes) return next;
    }
    // 最后手段：把 from/to/anchor 截短（保留规则、丢掉长句尾巴）。
    next.rules = next.rules.map((rule) => ({
      ...rule,
      from: rule.from.slice(0, 160),
      to: rule.to.slice(0, 160),
      anchor: rule.anchor ? rule.anchor.slice(0, 160) : null,
    }));
    return next;
  }

  /**
   * 保存 profile：规范化 → profileVersion 至少 +1 → 体积收敛 → 原子写。
   * @param {object} profile - 要保存的 profile。
   * @returns {object} 实际落盘的 profile。
   */
  function save(profile) {
    const previous = load();
    const normalized = normalizeProfile(profile);
    const next = fitToBytes({
      version: 1,
      profileVersion: Math.max(normalized.profileVersion, previous.profileVersion + 1),
      updatedAt: clock().toISOString(),
      rules: normalized.rules,
    });
    writeJson(file, next);
    cache = next;
    try {
      cachedMtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      cachedMtimeMs = -1;
    }
    return next;
  }

  return {
    file,
    corruptFile,
    load,
    save,
    /** 当前 profile（走 mtime 缓存）。 */
    get() {
      return load();
    },
    /** 丢掉缓存：外部改了文件又不想等 mtime 变化时用（测试/热切换）。 */
    invalidate() {
      cache = null;
      cachedMtimeMs = -1;
    },
    /** 把规则套到正文上。 */
    apply(body, applyOptions = {}) {
      return applyRules(load(), body, applyOptions);
    },
    /** 给快照/状态用的计数与体积摘要。 */
    snapshot() {
      const profile = load();
      const counts = { active: 0, candidate: 0, disabled: 0, retired: 0 };
      for (const rule of profile.rules) {
        if (counts[rule.status] !== undefined) counts[rule.status] += 1;
      }
      return {
        profileVersion: profile.profileVersion,
        updatedAt: profile.updatedAt,
        bytes: fileSize(),
        rules: counts,
      };
    },
  };
}
