/**
 * 会话上下文推理与正文规划（v0.19.0，纯函数，零 IO）。
 *
 * 巡逻在 v0.18 及以前只看「买家最后一条消息 + 系统主题」套模板；真实会话里常见的
 * 多轮、改口、已给照片、纯致谢，模板一概不知道，于是会出现：
 *   - 第二轮还在完整问候（"Hello Carolina," 已经回过两次了）；
 *   - 买家刚发来照片，草稿还在要照片；
 *   - 买家已经给了地址，草稿还在让确认地址；
 *   - 买家只回了一句 "thank you"，草稿又追问一轮。
 * 这个模块的职责是把完整会话读一遍，产出两样东西：
 *
 *   1. analyzeConversation(input) -> 一份可落盘的推理轨迹（给界面展示「为什么这么回」，
 *      也给可选的 LLM 深写当上下文）。不得包含买家姓名 / 地址 / 订单号 / 邮箱 /
 *      链接 / 整段原文：这里只写「判定依据」和关键词，不复制原文（见契约 §0 隐私约束）。
 *   2. planBody(input) -> 在模板正文上做确定性安全改写：多轮不重复问候、致谢短回、
 *      已提供的信息不再索要、可选套用口吻记忆的问候/落款；并有一组硬护栏保证改写不会
 *      凭空新增订单号/链接/邮箱/金额/时间承诺，也不会删掉 v0.14 口径的安全承诺句
 *      （free of charge / part only）。
 *
 * 缺件（少发/漏发）与运输损坏的区分：这里只做识别与标注（buyer.asks /
 * strategy.mustAvoid / intentEvidence / steps），不在 planBody 里擅自改模板口径 ——
 * 模板与业务口径由 Lead/用户决定。
 *
 * 两条硬规则：
 *   - 任何输入都不抛异常：坏数据（null、字符串、缺字段）一律降级成
 *     「没有推理 -> 保留模板原文」；
 *   - 只依赖纯函数：import 的只有 ./reply.js 里的判定函数，不碰网络/文件/时钟。
 *
 * @module dsh-customer-service-plugin/lib/reasoning
 */

import {
  INTENTS,
  INTENT_LABEL,
  classifyIntent,
  detectLanguage,
  extractAddress,
  looksLikeAcknowledgment,
  looksLikeMissingParts,
} from './reply.js';

/** 推理轨迹版本（进草稿库后用于兼容老数据）。 */
export const REASONING_VERSION = 1;

/** 单会话消息上限（与契约 §2.1 一致：超出保留最后 40 条，避免一份草稿拖进整年记录）。 */
const MAX_MESSAGES = 40;

/** reasoning 序列化后的硬上限（契约 <= 4KB；drafts.js 还会再兜一次）。 */
const MAX_REASONING_BYTES = 4096;

/** 用于扫描的单条消息最大长度（不需要全文，超长正文只会拖慢正则）。 */
const MAX_SCAN_CHARS = 2000;

const MAX_EVIDENCE = 4;
const MAX_ASKS = 5;
const MAX_UNRESOLVED = 5;
const MAX_PROMISES = 4;
const MAX_STEPS = 8;
const MAX_RISKS = 6;

/** 这些意图的模板会索要照片；其它意图的「未提供照片」不算未解决信息。 */
const PHOTO_INTENTS = new Set(['replacement', 'inquiry']);

/** 这些意图的模板会确认地址。 */
const ADDRESS_INTENTS = new Set(['shipping', 'inquiry']);

/** 买家语气/急迫度的词表。只看买家消息，我方回复里的 sorry 不能算买家不满。 */
const UPSET_RE = /(?:angry|upset|frustrat(?:ed|ing)|unacceptable|disappoint(?:ed|ing)|terrible|awful|ridiculous|appalling|worst|complaint|complain|fed up|sick of|not happy|very poor)/i;
const URGENT_RE = /(?:asap|as soon as possible|urgent|urgently|immediately|right away|straight away|waiting for (?:weeks|days|months)|been waiting|for weeks|hurry|deadline|no response|still waiting)/i;
const CONFUSED_RE = /(?:confus(?:ed|ing)|not sure|unclear|don'?t understand|do not understand|what do you mean|which one do you mean|not certain)/i;
const THREAT_RE = /(?:charge ?back|dispute|lawyer|legal action|sue|small claims|consumer protection|negative (?:review|feedback)|report you|leave a (?:bad|negative) review)/i;
const REFUND_RE = /refund|money back|reimburse|退款|退钱/i;

/**
 * 缺件/少发（incomplete order）的表述。
 *
 * 只做识别与标注：缺件和「运输损坏」是两类问题 —— 缺件通常没有可拍的损坏照片，
 * 该关注的是「少了哪个件 / 发到哪个地址」。判定复用 reply.js 的 looksLikeMissingParts
 * （与模板口径同源，2026-11-03：模板对缺件直接要地址 + 承诺补发）；本文件不擅自改
 * 模板正文，只把事实与策略标注写进 reasoning（给人工/LLM/界面参考）。
 */
const MISSING_PARTS_RE = /(?:\bmissing\s+(?:part|parts|piece|pieces|hardware|screw|screws|bolt|bolts|leg|legs|rail|rails|bracket|component|components|panel|drawer|knob)\b|\b(?:part|piece|hardware|screw|bolt)s?\s+(?:is|are)\s+missing\b|arrived\s+(?:incomplete|without)|incomplete\s+(?:order|package|shipment|delivery)|not all\s+(?:the\s+)?(?:parts|pieces)|only\s+(?:received|got|arrived)\s+(?:one|part|\d+)|缺件|少件|漏发|少发|少了(?:一?个|一件|配件|零件|螺丝))/i;

/** 我方此前可能给出过的承诺（从 outbound 文本里识别，只存短标签，不存原句）。 */
const PROMISE_RULES = Object.freeze([
  { re: /free of charge|free replacement/i, label: 'free replacement part' },
  { re: /part only/i, label: 'part only, not the whole set' },
  { re: /(?:share|send)[^.]{0,40}tracking|tracking (?:details|number|information)/i, label: 'will share tracking details' },
  { re: /do(?:es)? not need to return|no need to return/i, label: 'no return needed' },
  { re: /refund[^.]{0,40}(?:processed|issued|released)/i, label: 'refund already processed (asserted)' },
  { re: /payments team/i, label: 'will follow up with the payments team' },
  { re: /replacement or (?:a )?full refund/i, label: 'replacement or full refund option' },
  { re: /(?:ask|check)[^.]{0,40}carrier|carrier[^.]{0,40}(?:check|status)/i, label: 'will check with the carrier' },
  { re: /confirm the outcome/i, label: 'will confirm the outcome' },
  { re: /arrange the (?:free )?replacement/i, label: 'will arrange the replacement' },
]);

/** 我方上次回复在做什么（中文短句，给界面和 LLM 看；不复制原文）。 */
const OUTBOUND_ACTION_RULES = Object.freeze([
  { re: /free of charge|free replacement|replacement part/i, label: '承诺免费补发配件' },
  { re: /part only/i, label: '说明只补配件、不是整包' },
  { re: /photo|picture|image|screenshot/i, label: '要求提供照片' },
  { re: /confirm[^.]{0,60}address|corrected address/i, label: '要求确认地址' },
  { re: /refund[^.]{0,40}(?:processed|issued|full refund)/i, label: '给出退款处理口径' },
  { re: /tracking/i, label: '承诺同步物流信息' },
  { re: /carrier/i, label: '向承运商核实物流' },
  { re: /do(?:es)? not need to return|no need to return/i, label: '说明无需寄回' },
]);

const QUESTION_RE = /\?/;
const CLOSING_RE = /^(?:best|kind|warm|sincere)\s+regards\s*[,!.]?$|^sincerely\s*[,!.]?$|^regards\s*[,!.]?$/i;
const GREETING_RE = /^(?:hello|hi|dear|good (?:morning|afternoon|evening))\b[^\n]*[,!]$/i;

/* ------------------------------------------------------------------ *
 * 通用小工具（全部防御式：坏输入返回空值，不抛）
 * ------------------------------------------------------------------ */

/**
 * 取对象；数组/字符串/null 都当空对象。
 * @param {unknown} value - 任意值。
 * @returns {object} 对象或空对象。
 */
function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * 取字符串并截断（顺便把连续空白压成一个空格）。
 * @param {unknown} value - 任意值。
 * @param {number} max - 最大长度。
 * @returns {string} 截断后的字符串（非字符串返回空串）。
 */
function cut(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max).trimEnd() : text;
}

/**
 * 取字符串数组（去空、去重、截断、限量）。
 * @param {unknown} value - 任意值。
 * @param {number} max - 最多几项。
 * @param {number} maxLength - 每项最大长度。
 * @returns {string[]} 字符串数组。
 */
function stringList(value, max, maxLength) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const text = cut(item, maxLength);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 把日期字段规范成 ISO；解析不了保留原文（契约 §2.1 的 date/dateRaw 兼容）。
 * @param {unknown} value - 原始日期。
 * @returns {string} ISO 或截断原文；没有则空串。
 */
function isoOrRaw(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? raw.slice(0, 40) : new Date(parsed).toISOString();
}

/**
 * 判断文本里是否含某个短语（大小写不敏感、忽略空白差异）。
 * @param {string} text - 文本。
 * @param {string} phrase - 短语。
 * @returns {boolean} 是否包含。
 */
export function containsPhrase(text, phrase) {
  const hay = String(text ?? '').toLowerCase().replace(/\s+/g, ' ');
  const needle = String(phrase ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return needle !== '' && hay.includes(needle);
}

/* ------------------------------------------------------------------ *
 * 会话规范化与事实提取
 * ------------------------------------------------------------------ */

/**
 * 规范化会话消息：只认 dir=in/out、body 非空；方向不明（unknown）直接丢弃。
 * @param {object} thread - 适配器读到的会话。
 * @returns {Array<{dir:'in'|'out', body:string, at:string}>} 消息列表（最多保留最后 40 条）。
 */
function normalizeMessages(thread) {
  const raw = Array.isArray(thread?.messages) ? thread.messages : [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const dir = item.dir === 'in' ? 'in' : item.dir === 'out' ? 'out' : '';
    if (!dir) continue;
    const rawBody = typeof item.body === 'string' ? item.body : '';
    const body = rawBody.replace(/\s+/g, ' ').trim().slice(0, MAX_SCAN_CHARS);
    if (!body) continue;
    out.push({ dir, body, at: isoOrRaw(item.date ?? item.dateRaw ?? item.dateKey) });
  }
  return out.length > MAX_MESSAGES ? out.slice(-MAX_MESSAGES) : out;
}

/** 按方向取消息。 */
function byDir(messages, dir) {
  return messages.filter((message) => message.dir === dir);
}

/** 拼接若干消息的正文（只用于内部正则判断，不落盘）。 */
function joinBodies(messages) {
  return messages.map((message) => message.body).join('\n');
}

/**
 * 找出会话里买家提到过的诉求意图（用于识别改口与重复追问）。
 * @param {Array<{dir:string, body:string}>} messages - 全部消息。
 * @returns {Array<{index:number, intent:string}>} 买家每条消息的意图（按时间顺序）。
 */
function inboundIntents(messages) {
  const list = [];
  messages.forEach((message, index) => {
    if (message.dir !== 'in') return;
    const body = message.body;
    if (!body || looksLikeAcknowledgment(body)) return;
    const cls = classifyIntent(body, '');
    if (cls.source !== 'message') return;
    if (cls.intent === 'acknowledge' || cls.intent === 'inquiry') return;
    list.push({ index, intent: cls.intent });
  });
  return list;
}

/**
 * 判断买家是否已经发过照片（只扫买家消息 —— 我方「请发照片」不能被误判成已提供）。
 * @param {Array<{dir:string, body:string}>} messages - 全部消息。
 * @returns {boolean} 是否已给照片。
 */
function hasBuyerPhoto(messages) {
  const buyerBodies = messages.filter((message) => message.dir === 'in').map((message) => message.body);
  if (buyerBodies.length === 0) return false;
  const photoRe = /(?:photo|photos|picture|pictures|pic|pics|image|images|screenshot|attachment|attached)/i;
  const positiveRe = /(?:here (?:is|are)|i (?:have )?(?:sent|attached|uploaded|added)|attached|this is (?:the|my)|see the|sharing|below|included)/i;
  const negativeRe = /(?:can ?not|can't|could not|couldn't|unable to|no way to|don'?t know how to)[^.!?]{0,40}(?:take|send|upload|attach|share)[^.!?]{0,40}photo/i;
  for (const body of buyerBodies) {
    if (!photoRe.test(body)) continue;
    if (negativeRe.test(body) && !positiveRe.test(body)) continue;
    // 「can you send me a photo?」这种买家反过来要照片的，不算买家已提供。
    if (/(?:can|could|would) you (?:please )?(?:send|show|share|provide)[^.!?]{0,30}(?:photo|picture|image)/i.test(body)) continue;
    return true;
  }
  return false;
}

/**
 * 判断买家是否已经给过地址（契约要求「从 thread 全量文本判断」）。
 *
 * 用 reply.js 的 extractAddress 做硬证据匹配，不做语义猜测：模板会把买家给的地址
 * 原样列在正文里，所以「全量文本里有地址」等价于「买家给过地址」。
 * @param {Array<{dir:string, body:string}>} messages - 全部消息。
 * @returns {{provided:boolean, count:number}} 地址事实。
 */
function addressFacts(messages) {
  try {
    const buyer = extractAddress(joinBodies(messages.filter((message) => message.dir === 'in')));
    if (buyer.hasAddress) return { provided: true, count: buyer.count };
    const all = extractAddress(joinBodies(messages));
    return { provided: all.hasAddress, count: all.count };
  } catch {
    return { provided: false, count: 0 };
  }
}

/**
 * 从 outbound 文本里提取我方承诺过的短标签（不存原句）。
 * @param {Array<{dir:string, body:string}>} messages - 全部消息。
 * @returns {string[]} 承诺标签（<= 4）。
 */
function extractPromises(messages) {
  const text = joinBodies(messages.filter((message) => message.dir === 'out'));
  if (!text) return [];
  const out = [];
  for (const rule of PROMISE_RULES) {
    if (rule.re.test(text) && !out.includes(rule.label)) {
      out.push(rule.label);
      if (out.length >= MAX_PROMISES) break;
    }
  }
  return out;
}

/**
 * 用最短的一句话概括我方上一次回复在做什么（不复制原文，避免把买家信息带进落盘轨迹）。
 * @param {string} text - 我方最后一条回复正文。
 * @returns {string} 摘要（<= 200 字）。
 */
function summarizeOutbound(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  const actions = [];
  for (const rule of OUTBOUND_ACTION_RULES) {
    if (rule.re.test(raw) && !actions.includes(rule.label)) actions.push(rule.label);
  }
  if (actions.length === 0) {
    if (QUESTION_RE.test(raw)) return '我方上次回复在向买家追问信息';
    return '我方上次回复为一般答复';
  }
  const summary = '我方上次回复：' + actions.slice(0, 4).join('；');
  return summary.length > 200 ? summary.slice(0, 200) : summary;
}

/**
 * 按意图给出买家「想要什么」的英文短标签（给 LLM 与界面用；不复制原文）。
 * @param {string} intent - 意图。
 * @param {string} buyerText - 买家全部消息（仅用于判断次要诉求，不落盘）。
 * @param {boolean} [missingParts] - 是否在报告缺件/少发。
 * @returns {string[]} 诉求列表（<= 5）。
 */
function buyerAsks(intent, buyerText, missingParts) {
  const asks = [];
  const label = {
    replacement: 'want a replacement part',
    refund: 'want a refund',
    shipping: 'want to know where the parcel is',
    return: 'want to return the item',
    cancel: 'want to cancel the order',
    invoice: 'need an invoice or receipt',
    acknowledge: 'want to say thank you',
    inquiry: 'need help with the order',
  }[intent];
  if (label) asks.push(label);
  if (missingParts) asks.push('reports parts missing from the package');
  if (intent !== 'refund' && REFUND_RE.test(buyerText)) asks.push('asked about a refund as an alternative');
  if (intent !== 'replacement' && /replacement|replace|补件|换货/i.test(buyerText)) asks.push('asked about a replacement part');
  if (intent !== 'cancel' && /\bcancel(?:lation)?\b|取消/i.test(buyerText)) asks.push('asked to cancel');
  return asks.slice(0, MAX_ASKS);
}

/**
 * 判断买家是否在报告「缺件/少发」（而不是运输损坏）。
 * @param {string} text - 买家全部消息拼接。
 * @returns {boolean} 是否是缺件表述。
 */
function detectMissingParts(text) {
  const raw = String(text ?? '');
  // 先用 reply.js 的共享谓词（2026-11-03 口径：缺件直接要地址 + 承诺补发）——
  // 「缺少/缺失/不包含/without the legs」这些真实买家写法在模板层已经按缺件处理，
  // 推理层必须用同一套判定，否则会出现「模板按缺件写、思考过程却说要照片」的矛盾。
  // 平台特有的补充写法再用本地正则兜一层。
  return looksLikeMissingParts(raw) || MISSING_PARTS_RE.test(raw);
}

/**
 * 判断买家是否在「改口/矛盾」：更早的 inbound 是另一种诉求，最后一条换成了别的。
 * @param {Array<{dir:string, body:string}>} messages - 全部消息。
 * @param {number} lastInboundIndex - 最后一条买家消息在 messages 里的下标。
 * @param {string} finalIntent - 最终意图。
 * @returns {{changed:boolean, from:string}} 改口事实。
 */
function detectChangeOfMind(messages, lastInboundIndex, finalIntent) {
  const earlier = inboundIntents(messages.slice(0, Math.max(0, lastInboundIndex)));
  if (earlier.length === 0) return { changed: false, from: '' };
  const distinct = [];
  for (const hit of earlier) {
    if (hit.intent !== finalIntent && !distinct.includes(hit.intent)) distinct.push(hit.intent);
  }
  return { changed: distinct.length > 0, from: distinct[0] ?? '' };
}

/* ------------------------------------------------------------------ *
 * 主入口：analyzeConversation
 * ------------------------------------------------------------------ */

/**
 * 读完整会话，产出可落盘的推理轨迹。
 *
 * @param {object} [input] - 入参。
 * @param {string} [input.platform] - 渠道 id（amazon/tiktok/...）。
 * @param {object} [input.thread] - 会话（messages/buyer/subject/orderId/url）。
 * @param {object} [input.target] - 巡逻列表项（buyer/subject/orderId）。
 * @param {object} [input.built] - builder 的输出（intent/language/notes/needsHuman）。
 * @param {object|null} [input.style] - 口吻记忆 guidance（可用时为 null）。
 * @param {string} [input.storeName] - 店铺显示名。
 * @returns {object} reasoning 对象（JSON 可序列化、<= 4KB）。
 */
export function analyzeConversation(input = {}) {
  const source = asObject(input);
  const thread = asObject(source.thread);
  const target = asObject(source.target);
  const built = asObject(source.built);
  const guidance = source.style && typeof source.style === 'object' ? source.style : null;
  const storeName = cut(source.storeName, 80);
  const platform = cut(source.platform, 24);

  const messages = normalizeMessages(thread);
  const inbound = byDir(messages, 'in');
  const outbound = byDir(messages, 'out');
  const lastInbound = inbound.length > 0 ? inbound[inbound.length - 1] : null;
  const lastOutbound = outbound.length > 0 ? outbound[outbound.length - 1] : null;
  const lastInboundIndex = lastInbound ? messages.lastIndexOf(lastInbound) : -1;
  const lastOutboundIndex = lastOutbound ? messages.lastIndexOf(lastOutbound) : -1;

  const buyerText = joinBodies(inbound);
  const outboundText = joinBodies(outbound);
  // 缺件/少发 vs 运输损坏：只做识别与标注，不擅自改模板口径（模板属 v0.14 冻结文件）。
  const missingParts = detectMissingParts(buyerText);
  const subject = typeof thread.subject === 'string' ? thread.subject : typeof target.subject === 'string' ? target.subject : '';
  const lastBody = lastInbound?.body ?? '';

  /* -- 意图：买家最后消息 > 本轮更早的诉求 > 系统主题 > 模板意图 -- */
  const lastCls = classifyIntent(lastBody, '');
  const beforeLastIntent = inboundIntents(messages).filter((hit) => hit.index < lastInboundIndex);
  const recentPriorIntent = beforeLastIntent.length > 0 ? beforeLastIntent[beforeLastIntent.length - 1].intent : '';
  const subjectCls = classifyIntent('', subject);
  const builtIntent = INTENTS.includes(built.intent) ? built.intent : '';

  let intent = 'inquiry';
  let intentSource = 'none';
  if (lastCls.source === 'message') {
    intent = lastCls.intent;
    intentSource = 'message';
  } else if (recentPriorIntent) {
    intent = recentPriorIntent;
    intentSource = 'history';
  } else if (subjectCls.source === 'subject') {
    intent = subjectCls.intent;
    intentSource = 'subject';
  } else if (builtIntent) {
    intent = builtIntent;
    intentSource = 'built';
  }

  const change = detectChangeOfMind(messages, lastInboundIndex, intent);
  const builtMismatch = Boolean(builtIntent) && builtIntent !== intent && intent !== 'inquiry';
  let confidence = 'low';
  if (intentSource === 'message') {
    confidence = lastCls.ambiguous || change.changed ? 'medium' : 'high';
  } else if (intentSource === 'history') {
    confidence = 'medium';
  }
  if (builtMismatch && confidence === 'high') confidence = 'medium';
  const labelOf = (value) => INTENT_LABEL[value] ?? value;

  /* -- 买家状态（只看买家消息） -- */
  const buyerPhoto = hasBuyerPhoto(messages);
  const address = addressFacts(messages);
  const buyerUpset = UPSET_RE.test(buyerText);
  const buyerUrgent = URGENT_RE.test(lastBody) || URGENT_RE.test(buyerText);
  const buyerConfused = CONFUSED_RE.test(lastBody) || (QUESTION_RE.test(lastBody) && intent === 'inquiry' && !buyerUpset && !buyerUrgent);
  const pureThanks = Boolean(lastInbound) && looksLikeAcknowledgment(lastBody) && !buyerUpset && !buyerUrgent;
  const buyerGrateful = pureThanks || (/\bthank/i.test(lastBody) && !buyerUpset && !buyerUrgent);

  // 我方最后一条之后买家又连发了几条（末尾连续的 in）。
  let trailingInbound = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].dir === 'in') trailingInbound += 1;
    else break;
  }

  let tone = 'neutral';
  if (buyerUpset) tone = 'upset';
  else if (buyerUrgent) tone = 'urgent';
  else if (buyerConfused) tone = 'confused';
  else if (buyerGrateful) tone = 'grateful';

  let urgency = 'normal';
  if (buyerUpset || buyerUrgent || trailingInbound >= 3) urgency = 'high';
  else if (pureThanks || intent === 'acknowledge') urgency = 'low';

  const sameIntentRepeats = inboundIntents(messages).filter((hit) => hit.intent === intent).length;
  const repeated = trailingInbound >= 2 || sameIntentRepeats >= 2;

  const unresolved = [];
  // 缺件没有可拍的破损照片：不再把「没给照片」列成未解决，改成关注收货地址（补发要寄给谁）。
  const photoMissing = !missingParts && PHOTO_INTENTS.has(intent) && !buyerPhoto;
  if (photoMissing) unresolved.push('photo of the damaged part not provided');
  if (ADDRESS_INTENTS.has(intent) && !address.provided) unresolved.push('shipping address not confirmed');
  if (missingParts && !address.provided) unresolved.push('shipping address not confirmed');
  if (address.provided && address.count > 1) unresolved.push('buyer gave more than one address; which one to use is unconfirmed');
  if (intent === 'refund') unresolved.push('refund status not verified');
  if (intent === 'replacement' && !buyerPhoto && lastOutbound) unresolved.push('previous reply asked for a photo; not provided yet');

  const buyer = {
    tone,
    urgency,
    asks: buyerAsks(intent, buyerText, missingParts),
    unresolved: unresolved.slice(0, MAX_UNRESOLVED),
    repeated,
  };

  /* -- 历史与承诺 -- */
  const history = {
    inbound: inbound.length,
    outbound: outbound.length,
    lastInboundAt: lastInbound?.at ?? '',
    lastOutboundAt: lastOutbound?.at ?? '',
    priorPromises: extractPromises(messages),
    lastOutboundSummary: lastOutbound ? summarizeOutbound(lastOutbound.body) : '',
  };

  /* -- 策略 -- */
  const escalate =
    THREAT_RE.test(buyerText) ||
    (buyerUpset && (intent === 'refund' || intent === 'cancel')) ||
    (buyerUpset && intent === 'shipping' && trailingInbound >= 2);
  const strategyName = pureThanks || intent === 'acknowledge'
    ? 'close_thanks'
    : intent === 'replacement'
      ? (missingParts || buyerPhoto ? 'apologize_and_replace' : 'acknowledge_and_ask_photo')
      : intent === 'inquiry'
        ? (buyerPhoto && address.provided ? 'investigate' : 'acknowledge_and_ask_photo')
        : intent === 'refund' || intent === 'shipping'
          ? 'investigate'
          : 'confirm_only';

  const mustMention = {
    replacement: ['free of charge', 'part only'],
    refund: ['original payment method'],
    shipping: ['carrier'],
    return: ['return label'],
    invoice: ['invoice'],
    cancel: ['cancellation'],
  }[intent] ?? [];
  // 缺件时把「缺的那个件」也列为必须提及（模板正文不写死，留给人工/LLM 补具体件名）。
  if (missingParts && intent === 'replacement' && !mustMention.includes('missing part')) mustMention.push('missing part');
  // 缺件要寄出补件，收货地址是必须要素（2026-11-03 口径：直接要地址 + 承诺补发）。
  if (missingParts && !mustMention.includes('shipping address')) mustMention.push('shipping address');
  const mustAvoid = ['new order number', 'links or email addresses', 'specific money amounts', 'delivery time promises'];
  if (intent === 'refund') mustAvoid.push('refund processed');
  if (strategyName === 'close_thanks') mustAvoid.push('new follow-up questions');
  // 缺件通常没有可拍的破损照片：提示不要机械索要「损坏照片」（人工仍可自行决定）。
  if (missingParts) mustAvoid.push('asking for a damage photo');

  const strategy = {
    name: strategyName,
    mustMention: mustMention.slice(0, 5),
    mustAvoid: mustAvoid.slice(0, 5),
    acknowledgeOnly: strategyName === 'close_thanks',
    escalate,
  };

  /* -- 证据（只写判定依据，不复制原文/敏感信息） -- */
  const evidence = [];
  if (intentSource === 'message') {
    const matched = cut(lastCls.matched, 40);
    evidence.push('买家最后一条消息命中「' + labelOf(intent) + '」' + (matched ? '（关键词 ' + matched + '）' : ''));
  } else if (intentSource === 'history') {
    evidence.push('买家最后一条消息没有明确诉求词，沿用本轮更早的「' + labelOf(intent) + '」');
  } else if (intentSource === 'subject') {
    evidence.push('买家消息判不出诉求，退回系统主题判断为「' + labelOf(intent) + '」');
  } else if (intentSource === 'built') {
    evidence.push('会话里没有诉求词，沿用模板意图「' + labelOf(intent) + '」');
  } else {
    evidence.push('会话里没有明确诉求，按一般咨询处理');
  }
  if (lastCls.ambiguous) evidence.push('最后一条消息同时命中多种诉求，模板可能选错，需人工确认');
  if (missingParts) evidence.push('买家描述的是缺件/少发（不是运输损坏），处理重点是缺哪个件、发到哪个地址，而不是拍损坏照片');
  if (change.changed) evidence.push('买家先要求「' + labelOf(change.from) + '」，后改口为「' + labelOf(intent) + '」，以最后消息为准');
  if (builtMismatch) evidence.push('模板意图「' + labelOf(builtIntent) + '」与最后消息意图「' + labelOf(intent) + '」不一致，已按买家最后消息为准');

  /* -- 思考步骤（给界面展示，<= 8 步） -- */
  const factsLine = [
    // 缺件没有可拍的破损照片：界面/LLM 看到的事实应是「未给地址」，不是「未给照片」。
    buyerPhoto ? '已给照片' : !missingParts && PHOTO_INTENTS.has(intent) ? '未给照片' : '',
    address.provided
      ? address.count > 1
        ? '给了多个地址'
        : '已给地址'
      : ADDRESS_INTENTS.has(intent) || missingParts
        ? '未给地址'
        : '',
  ].filter(Boolean).join('，');
  const toneLabel = { neutral: '中性', upset: '不满', urgent: '急迫', grateful: '感谢', confused: '困惑' }[tone] ?? '中性';
  const urgencyLabel = { low: '低', normal: '一般', high: '高' }[urgency] ?? '一般';
  const confidenceLabel = { high: '高', medium: '中', low: '低' }[confidence] ?? '低';
  const steps = [
    { key: 'intent', label: '判意图', detail: '最后一条买家消息判为「' + labelOf(intent) + '」，置信度' + confidenceLabel },
    { key: 'history', label: '读会话', detail: '买家 ' + inbound.length + ' 条 / 我方 ' + outbound.length + ' 条' + (lastOutbound ? '；' + history.lastOutboundSummary : '；此前没有我方回复') },
    { key: 'buyer', label: '看买家状态', detail: '语气' + toneLabel + '，急迫度' + urgencyLabel + (factsLine ? '；' + factsLine : '') + (missingParts ? '；报告缺件（少发/漏发）' : '') },
    { key: 'change', label: '查改口', detail: change.changed ? '买家先要求「' + labelOf(change.from) + '」，后来改口为「' + labelOf(intent) + '」' : '买家诉求前后一致' },
    { key: 'commit', label: '查已承诺', detail: history.priorPromises.length > 0 ? '我方此前已承诺：' + history.priorPromises.join('、') : '此前没有具体承诺' },
    { key: 'strategy', label: '定策略', detail: '策略：' + strategyName + (strategy.acknowledgeOnly ? '（简短收尾，不再追问）' : '') },
    { key: 'guard', label: '守口径', detail: '不新增订单号/链接/邮箱/金额/时间承诺；保留 free of charge / part only 等 v0.14 口径' },
    {
      key: 'style',
      label: '套口吻',
      detail: guidance && Number.isFinite(guidance.version)
        ? '口吻记忆 v' + guidance.version + '：问候 ' + (cut(guidance.greeting, 30) || '无') + '，落款 ' + (cut(guidance.closing, 30) || '无')
        : '没有口吻记忆，沿用模板问候与落款',
    },
  ].slice(0, MAX_STEPS);

  /* -- 风险 -- */
  const risks = [];
  if (buyerUpset) risks.push({ kind: 'buyer_upset', detail: '买家语气明显不满，回复要先安抚再给具体动作' });
  if (lastCls.ambiguous || change.changed || builtMismatch) {
    risks.push({ kind: 'ambiguous_intent', detail: '意图可能有歧义' + (change.changed ? '（买家改口）' : '') + '，发送前人工确认模板选得对不对' });
  }
  if (photoMissing) risks.push({ kind: 'missing_photo', detail: '买家还没提供损坏照片，草稿需要索要' });
  const language = detectLanguage(lastBody || buyerText || outboundText);
  if (language.code !== 'en') risks.push({ kind: 'language_mismatch', detail: '买家语言可能是' + language.label + '，草稿是英文，必要时人工改写' });
  if (intent === 'refund') risks.push({ kind: 'refund_assertion', detail: '退款模板会写「已处理退款」；模板不知道后台是否真的退过，发送前必须核实' });

  const style = {
    version: guidance && Number.isFinite(guidance.version) ? guidance.version : null,
    applied: false,
    greeting: cut(guidance?.greeting, 60),
    closing: cut(guidance?.closing, 60),
    targetChars: guidance && Number.isFinite(guidance.targetChars) ? Math.round(guidance.targetChars) : null,
  };

  const reasoning = {
    version: REASONING_VERSION,
    intent,
    intentConfidence: confidence,
    intentEvidence: evidence.slice(0, MAX_EVIDENCE),
    buyer,
    history,
    strategy,
    steps,
    risks: risks.slice(0, MAX_RISKS),
    style,
  };
  // 店铺/渠道只用于界面展示；刻意不落 url / 买家名。
  if (platform) reasoning.platform = platform;
  if (storeName) reasoning.storeName = storeName;
  if (language.code) reasoning.buyerLanguage = language.code;

  return fitReasoning(reasoning);
}

/**
 * 把 reasoning 压到 4KB 以内（契约要求；drafts.js 还会兜一次）。
 * 裁剪顺序：步骤 -> 风险 -> 次要字段，绝不裁掉 intent/buyer/history/strategy。
 * @param {object} reasoning - 原始 reasoning。
 * @returns {object} 压缩后的 reasoning。
 */
function fitReasoning(reasoning) {
  const size = (value) => {
    try {
      return Buffer.byteLength(JSON.stringify(value), 'utf8');
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };
  if (size(reasoning) <= MAX_REASONING_BYTES) return reasoning;
  reasoning.steps = reasoning.steps.slice(0, 4).map((step) => ({ ...step, detail: cut(step.detail, 120) }));
  reasoning.risks = reasoning.risks.slice(0, 3).map((risk) => ({ ...risk, detail: cut(risk.detail, 120) }));
  if (size(reasoning) <= MAX_REASONING_BYTES) return reasoning;
  reasoning.steps = [];
  reasoning.risks = reasoning.risks.slice(0, 2);
  reasoning.intentEvidence = reasoning.intentEvidence.slice(0, 2);
  reasoning.buyer.asks = reasoning.buyer.asks.slice(0, 3);
  reasoning.buyer.unresolved = reasoning.buyer.unresolved.slice(0, 3);
  reasoning.history.priorPromises = reasoning.history.priorPromises.slice(0, 2);
  reasoning.history.lastOutboundSummary = cut(reasoning.history.lastOutboundSummary, 80);
  if (size(reasoning) <= MAX_REASONING_BYTES) return reasoning;
  // 最后一档：只留决策必需字段（仍可 JSON 序列化，drafts.js 的 normalizeReasoning 能接住）。
  return {
    version: REASONING_VERSION,
    intent: reasoning.intent,
    intentConfidence: reasoning.intentConfidence,
    intentEvidence: reasoning.intentEvidence.slice(0, 1),
    buyer: {
      tone: reasoning.buyer.tone,
      urgency: reasoning.buyer.urgency,
      asks: [],
      unresolved: reasoning.buyer.unresolved.slice(0, 2),
      repeated: reasoning.buyer.repeated,
    },
    history: {
      inbound: reasoning.history.inbound,
      outbound: reasoning.history.outbound,
      lastInboundAt: '',
      lastOutboundAt: '',
      priorPromises: [],
      lastOutboundSummary: '',
    },
    strategy: reasoning.strategy,
    steps: [],
    risks: reasoning.risks.slice(0, 2),
    style: reasoning.style,
  };
}

/* ------------------------------------------------------------------ *
 * 正文规划：planBody
 * ------------------------------------------------------------------ */

/**
 * 把正文拆成段落（空行分隔；单个换行保留为段内换行，例如地址行）。
 * @param {string} text - 正文。
 * @returns {string[]} 段落数组。
 */
function splitParagraphs(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== '');
}

/**
 * 段落数组拼回正文（统一用空行分隔）。
 * @param {string[]} paragraphs - 段落。
 * @returns {string} 正文。
 */
function joinParagraphs(paragraphs) {
  return paragraphs.join('\n\n').trim();
}

/**
 * 把一段拆成句子（保留句末标点）。地址这类无标点的多行段落不走这里。
 * @param {string} text - 一段文本。
 * @returns {string[]} 句子数组。
 */
function splitSentences(text) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  const out = [];
  const re = /[^.!?]+(?:[.!?]+|$)/g;
  let match = re.exec(normalized);
  while (match !== null) {
    const sentence = match[0].trim();
    if (sentence) out.push(sentence);
    match = re.exec(normalized);
  }
  return out;
}

/** 首字母大写（只用于把砍掉先决条件从句后的句子接回来）。 */
function upperFirst(text) {
  const value = String(text ?? '').trim();
  return value ? value[0].toUpperCase() + value.slice(1) : '';
}

/** 判断一段是不是问候行（单行、以逗号/感叹号结尾）。 */
function isGreetingParagraph(paragraph) {
  const value = String(paragraph ?? '').trim();
  return value.split('\n').length === 1 && GREETING_RE.test(value);
}

/** 判断一段是不是落款行。 */
function isClosingParagraph(paragraph) {
  return CLOSING_RE.test(String(paragraph ?? '').trim());
}

/**
 * 口吻记忆里的问候模板渲染：把 {name} 换成当前问候里的名字。
 * @param {string} template - 例如 'Hi {name},'。
 * @param {string} name - 买家名（可能为空）。
 * @returns {string} 渲染后的问候；不像问候的行返回空串。
 */
function renderGreeting(template, name) {
  let value = String(template ?? '').trim();
  if (!value) return '';
  if (value.includes('{name}')) {
    value = name
      ? value.split('{name}').join(name)
      : value.split('{name}').join(' ').replace(/\s+,/g, ',').replace(/\s{2,}/g, ' ');
  }
  value = value.replace(/\s+,/g, ',').replace(/\s{2,}/g, ' ').trim();
  if (!/[,!]$/.test(value)) value += ',';
  return GREETING_RE.test(value) ? value : '';
}

/**
 * 从模板问候里取买家名（只用于套用口吻模板，不写进 reasoning 落盘）。
 * @param {string} paragraph - 问候段落。
 * @returns {string} 买家名（取不到空串）。
 */
function greetingName(paragraph) {
  const match = /^(?:hello|hi|dear)\b\s+(.+?),?\s*$/i.exec(String(paragraph ?? '').trim());
  if (!match) return '';
  const name = match[1].replace(/[,!]+$/, '').trim();
  return name.length <= 40 ? name : '';
}

/**
 * 判断一段是不是「索要照片」。
 * @param {string} text - 文本。
 * @returns {boolean} 是否在索要照片。
 */
function isPhotoAsk(text) {
  const value = String(text ?? '');
  if (!/(?:photo|photos|picture|pictures|image|images|screenshot)/i.test(value)) return false;
  return /(?:please[^.!?]{0,100}(?:photo|picture|image|screenshot))|(?:(?:send|share|provide|reply here with|upload)[^.!?]{0,80}(?:photo|picture|image|screenshot))/i.test(value);
}

/**
 * 判断一段是不是「要求确认地址」。
 * @param {string} text - 文本。
 * @returns {boolean} 是否在索要/确认地址。
 */
function isAddressAsk(text) {
  const value = String(text ?? '');
  return /(?:please[^.!?]{0,100}confirm[^.!?]{0,100}address)|(?:confirm[^.!?]{0,100}address)|(?:send us the corrected address)|(?:shipping address on the order is correct)/i.test(value);
}

/**
 * 判断一段是不是追问（问号或追问句式），用于「纯致谢不追问」的过滤。
 * @param {string} text - 文本。
 * @returns {boolean} 是否追问。
 */
function isFollowUpParagraph(text) {
  const value = String(text ?? '');
  if (QUESTION_RE.test(value)) return true;
  return /(?:please|just reply|could you|let us know|if anything else|would you|do you want|kindly)/i.test(value);
}

/**
 * 砍掉一个「先决条件从句」后剩下的承接句：
 * 例如删掉「请发照片」后剩 "As soon as we have it, we will arrange the replacement"。
 * 只做去从句 + 首字母大写，不新增内容。
 * @param {string} sentence - 句子。
 * @returns {string} 处理后的句子（无变化则原样）。
 */
function clearDanglingBridge(sentence) {
  const value = String(sentence ?? '').trim();
  if (!value) return '';
  const stripped = value.replace(/^as soon as we (?:have|receive|get|see)\s+(?:it|that|them|your photo)[,.]?\s*/i, '');
  if (stripped === value) return value;
  return upperFirst(stripped);
}

/**
 * 把 reasoning 里的事实整理成 planBody 需要的形状。
 * @param {object} reasoning - analyzeConversation 的输出（可能来自旧草稿，字段可能缺）。
 * @returns {object} 事实。
 */
function derivePlanFacts(reasoning) {
  const strategy = asObject(reasoning.strategy);
  const buyer = asObject(reasoning.buyer);
  const history = asObject(reasoning.history);
  const unresolvedText = Array.isArray(buyer.unresolved) ? buyer.unresolved.join(' ') : '';
  const intent = typeof reasoning.intent === 'string' ? reasoning.intent : '';
  const outboundCount = Number.isFinite(history.outbound) ? history.outbound : 0;
  const acknowledgeOnly = strategy.acknowledgeOnly === true || intent === 'acknowledge' || strategy.name === 'close_thanks';
  return {
    intent,
    multiTurn: outboundCount >= 1,
    ackOnly: acknowledgeOnly,
    photoProvided: !/photo|picture|image|screenshot/i.test(unresolvedText),
    addressProvided: !/address/i.test(unresolvedText),
    addressMultiple: /more than one address|multiple address/i.test(unresolvedText),
    mustMention: Array.isArray(strategy.mustMention)
      ? strategy.mustMention.filter((item) => typeof item === 'string' && item.trim() !== '')
      : [],
    mustKeep: [],
  };
}

/**
 * 套用口吻记忆里的问候（仅首轮；多轮一律用短问候/直接承接）。
 * @param {string[]} paragraphs - 段落。
 * @param {object} facts - 事实。
 * @param {object} style - 口吻 guidance。
 * @param {string[]} applied - 已应用项（原地追加）。
 * @returns {string[]} 新段落。
 */
function applyGreeting(paragraphs, facts, style, applied) {
  const next = paragraphs.slice();
  const hasGreeting = next.length > 0 && isGreetingParagraph(next[0]);
  if (facts.multiTurn) {
    if (hasGreeting && next[0] !== 'Hi,') {
      next[0] = 'Hi,';
      applied.push('多轮会话：完整问候改为「Hi,」');
    }
    return next;
  }
  if (!hasGreeting) return next;
  const template = cut(style?.greeting, 60);
  if (!template) return next;
  const rendered = renderGreeting(template, greetingName(next[0]));
  if (rendered && rendered !== next[0]) {
    next[0] = rendered;
    applied.push('口吻记忆：问候改为「' + rendered + '」');
  }
  return next;
}

/**
 * 套用口吻记忆里的落款（只替换已有的落款行，不新增结构）。
 * @param {string[]} paragraphs - 段落。
 * @param {object} style - 口吻 guidance。
 * @param {string[]} applied - 已应用项（原地追加）。
 * @returns {string[]} 新段落。
 */
function applyClosing(paragraphs, style, applied) {
  const next = paragraphs.slice();
  const target = cut(style?.closing, 40);
  if (!target) return next;
  if (!/(?:regards|sincerely|thank)/i.test(target)) return next;
  if (!/^[A-Za-z][A-Za-z .,'&-]*[,.]?$/.test(target)) return next;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (!isClosingParagraph(next[i])) continue;
    if (next[i] !== target) {
      next[i] = target;
      applied.push('口吻记忆：落款改为「' + target + '」');
    }
    break;
  }
  return next;
}

/**
 * 买家已提供的信息不再索要：删掉对应的索要句/段；纯致谢路径不调用这个函数。
 * @param {string[]} paragraphs - 段落。
 * @param {object} facts - 事实。
 * @param {string[]} applied - 已应用项（原地追加）。
 * @returns {string[]} 新段落。
 */
function dropSatisfiedAsks(paragraphs, facts, applied) {
  if (!facts.photoProvided && !facts.addressProvided) return paragraphs.slice();
  let changedPhoto = false;
  let changedAddress = false;
  const out = [];
  for (const paragraph of paragraphs) {
    const useLines = paragraph.includes('\n');
    const units = useLines ? paragraph.split('\n') : splitSentences(paragraph);
    const separator = useLines ? '\n' : ' ';
    const kept = [];
    let removedPhoto = false;
    let removedAddress = false;
    for (const unit of units) {
      if (facts.photoProvided && isPhotoAsk(unit)) {
        removedPhoto = true;
        continue;
      }
      if (facts.addressProvided && !facts.addressMultiple && isAddressAsk(unit)) {
        removedAddress = true;
        continue;
      }
      kept.push(unit);
    }
    if (kept.length === 0) {
      if (removedPhoto) changedPhoto = true;
      if (removedAddress) changedAddress = true;
      continue;
    }
    if (removedPhoto) changedPhoto = true;
    if (removedAddress) changedAddress = true;
    const rebuilt = kept.map(clearDanglingBridge).filter((unit) => String(unit).trim() !== '');
    if (rebuilt.length === 0) continue;
    out.push(rebuilt.join(separator).trim());
  }
  if (changedPhoto) applied.push('买家已提供照片：删除了索要照片的句子');
  if (changedAddress) applied.push('买家已提供地址：删除了要求确认地址的句子');
  return out;
}

/**
 * 找出段落里的落款与署名下标（找不到就是 -1）。
 * @param {string[]} paragraphs - 段落。
 * @returns {{closing:number, signature:number}} 下标。
 */
function closingIndexes(paragraphs) {
  for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
    if (isClosingParagraph(paragraphs[i])) {
      return { closing: i, signature: i + 1 < paragraphs.length ? i + 1 : -1 };
    }
  }
  return { closing: -1, signature: -1 };
}

/**
 * 多轮回复压缩内容段（契约「最长 2 段」）：
 * 保护带安全承诺/必须提及内容的段，其余按「下一步动作优先」排序保留 2 段。
 * @param {string[]} paragraphs - 段落。
 * @param {object} facts - 事实。
 * @param {string[]} applied - 已应用项（原地追加）。
 * @returns {string[]} 新段落。
 */
function capParagraphs(paragraphs, facts, applied) {
  if (!facts.multiTurn || paragraphs.length === 0) return paragraphs.slice();
  const { closing, signature } = closingIndexes(paragraphs);
  const reserved = new Set([closing, signature].filter((index) => index >= 0));
  if (isGreetingParagraph(paragraphs[0])) reserved.add(0);
  const contentIndexes = [];
  for (let i = 0; i < paragraphs.length; i += 1) if (!reserved.has(i)) contentIndexes.push(i);
  if (contentIndexes.length <= 2) return paragraphs.slice();

  const protectedTokens = ['free of charge', 'part only', ...(facts.mustMention ?? [])];
  const scoreOf = (paragraph) => {
    let score = 0;
    if (protectedTokens.some((token) => containsPhrase(paragraph, token))) score += 10;
    if (/(?:will|arrange|share|update|follow up|tracking|confirm|refund)/i.test(paragraph)) score += 3;
    if (isPhotoAsk(paragraph) || isAddressAsk(paragraph)) score += 2;
    if (facts.addressMultiple && /address/i.test(paragraph) && QUESTION_RE.test(paragraph)) score += 6;
    if (/^(?:thank you for reaching out|we are very sorry|we are sorry for the inconvenience)/i.test(paragraph)) score -= 3;
    if (/address we have from your message/i.test(paragraph)) score -= 2;
    if (/do(?:es)? not need to return|no need to return/i.test(paragraph)) score += 1;
    return score;
  };
  const scored = contentIndexes.map((index, order) => ({ index, order, score: scoreOf(paragraphs[index]) }));
  scored.sort((a, b) => (b.score - a.score) || (b.order - a.order));
  const protectedCount = scored.filter((item) => item.score >= 10).length;
  const keepCount = protectedCount > 2 ? protectedCount : 2;
  const keep = new Set(scored.slice(0, keepCount).map((item) => item.index));
  if (keep.size >= contentIndexes.length) return paragraphs.slice();
  const next = paragraphs.filter((_, index) => !contentIndexes.includes(index) || keep.has(index));
  if (protectedCount > 2) applied.push('多轮回复：安全承诺句超过 2 段，未压缩');
  else applied.push('多轮回复：正文压缩到 2 个内容段（保留安全承诺句）');
  return next;
}

/**
 * 纯致谢短回：只保留致谢句，删掉追问段；内容不超过 3 句、2 段。
 * @param {string[]} paragraphs - 段落。
 * @param {object} facts - 事实。
 * @param {string[]} applied - 已应用项（原地追加）。
 * @returns {string[]} 新段落。
 */
function buildAcknowledgeParagraphs(paragraphs, facts, applied) {
  const { closing, signature } = closingIndexes(paragraphs);
  const reserved = new Set([closing, signature].filter((index) => index >= 0));
  const hasGreeting = paragraphs.length > 0 && isGreetingParagraph(paragraphs[0]);
  if (hasGreeting) reserved.add(0);
  const content = paragraphs.filter((_, index) => !reserved.has(index));
  const thanks = content.filter((paragraph) => !isFollowUpParagraph(paragraph) && /thank|glad|appreciate|happy/i.test(paragraph));
  const fallback = content.filter((paragraph) => !isFollowUpParagraph(paragraph));
  const chosen = (thanks.length > 0 ? thanks : fallback).slice(0, 2);
  if (chosen.length === 0 && content.length > 0) chosen.push(content[0]);
  const sentences = chosen.flatMap((paragraph) => splitSentences(paragraph)).slice(0, 3);
  const next = [];
  if (hasGreeting) next.push(facts.multiTurn ? 'Hi,' : paragraphs[0]);
  if (sentences.length > 0) next.push(sentences.join(' '));
  if (closing >= 0) {
    next.push(paragraphs[closing]);
    if (signature >= 0) next.push(paragraphs[signature]);
  }
  applied.push('纯致谢：改成最多 3 句的简短收尾，不再追问');
  return next;
}

/**
 * 硬护栏：比较模板原文与改写稿。
 *
 * 规则（契约 §5.1）：
 *   - 不新增订单号（3-7-7）/邮箱/链接/具体金额/时间承诺；
 *   - 不删除模板里的安全承诺句（free of charge / part only）；
 *   - 不新增「退款已处理」「money back guaranteed」这类断言。
 *
 * 注意是「不新增」而不是「不允许存在」：模板原文里本来就有的退款口径/时效保持不变，
 * 这个函数只拦住改写过程凭空造出新承诺。
 *
 * @param {string} baseline - 模板原文。
 * @param {string} planned - 改写稿。
 * @returns {{ok:boolean, notes:string[]}} 是否通过 + 原因。
 */
export function checkPlanGuardrails(baseline, planned) {
  const from = typeof baseline === 'string' ? baseline : '';
  const to = typeof planned === 'string' ? planned : '';
  for (const phrase of ['free of charge', 'part only']) {
    if (containsPhrase(from, phrase) && !containsPhrase(to, phrase)) {
      return { ok: false, notes: ['改写会删掉 v0.14 安全承诺句「' + phrase + '」，已保留模板原文'] };
    }
  }
  const collect = (text, re) => {
    const found = new Set();
    re.lastIndex = 0;
    let match = re.exec(text);
    while (match !== null) {
      found.add(match[0].toLowerCase().replace(/\s+/g, ' '));
      if (match.index === re.lastIndex) re.lastIndex += 1;
      match = re.exec(text);
    }
    return found;
  };
  const checks = [
    { re: /\b\d{3}-\d{7}-\d{7}\b/g, label: '订单号' },
    { re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, label: '邮箱' },
    { re: /(?:https?:\/\/|www\.)\S+/gi, label: '链接' },
    { re: /(?:\$\s?\d[\d,.]*|\b\d+(?:\.\d+)?\s?(?:usd|dollars?|eur|euros?|gbp|pounds?)\b)/gi, label: '具体金额' },
    { re: /\b(?:within|in)\s+\d+\s*(?:to\s+\d+\s*)?(?:hours?|days?|business days?|working days?|minutes?|weeks?)\b|\b(?:by|until)\s+(?:tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi, label: '时间承诺' },
  ];
  for (const check of checks) {
    const before = collect(from, check.re);
    for (const token of collect(to, check.re)) {
      if (!before.has(token)) {
        return { ok: false, notes: ['改写新增了' + check.label + '「' + token.slice(0, 40) + '」，已保留模板原文'] };
      }
    }
  }
  const refundAssertion = /refund[^.\n]{0,40}\bprocessed\b/i;
  if (!refundAssertion.test(from) && refundAssertion.test(to)) {
    return { ok: false, notes: ['改写新增了「退款已处理」的断言，已保留模板原文'] };
  }
  if (!/money\s*back\s*guarantee/i.test(from) && /money\s*back\s*guarantee/i.test(to)) {
    return { ok: false, notes: ['改写新增了「money back guaranteed」承诺，已保留模板原文'] };
  }
  return { ok: true, notes: [] };
}

/**
 * 对模板正文做安全改写。
 *
 * @param {object} [input] - 入参。
 * @param {object} [input.built] - builder 输出（body 为基线）。
 * @param {object} [input.reasoning] - analyzeConversation 的输出（损坏/缺失时保留原文）。
 * @param {object|null} [input.style] - 口吻记忆 guidance（可为 null）。
 * @returns {{body:string, applied:string[], notes:string[]}} 改写结果。
 */
export function planBody(input = {}) {
  const source = asObject(input);
  const built = asObject(source.built);
  const baseline = typeof built.body === 'string' ? built.body : '';
  const applied = [];
  const notes = [];
  if (!baseline.trim()) {
    notes.push('模板正文为空，无法改写');
    return { body: baseline, applied, notes };
  }
  const reasoning = asObject(source.reasoning);
  if (!reasoning.intent && !reasoning.strategy && !reasoning.history) {
    notes.push('没有可用的推理结果，保留模板原文');
    return { body: baseline, applied, notes };
  }
  try {
    const style = asObject(source.style);
    const facts = derivePlanFacts(reasoning);
    facts.mustKeep = ['free of charge', 'part only'].filter((phrase) => containsPhrase(baseline, phrase));
    let paragraphs = splitParagraphs(baseline);
    if (paragraphs.length === 0) {
      notes.push('模板正文没有可解析的段落，保留原文');
      return { body: baseline, applied, notes };
    }
    if (facts.ackOnly) {
      paragraphs = buildAcknowledgeParagraphs(paragraphs, facts, applied);
    } else {
      paragraphs = applyGreeting(paragraphs, facts, style, applied);
      paragraphs = dropSatisfiedAsks(paragraphs, facts, applied);
      paragraphs = capParagraphs(paragraphs, facts, applied);
    }
    paragraphs = applyClosing(paragraphs, style, applied);
    const planned = joinParagraphs(paragraphs.filter((paragraph) => String(paragraph ?? '').trim() !== ''));
    const guard = checkPlanGuardrails(baseline, planned);
    if (!guard.ok) {
      notes.push(...guard.notes);
      return { body: baseline, applied: [], notes };
    }
    const targetChars = Number.isFinite(style.targetChars) && style.targetChars > 0 ? Math.round(style.targetChars) : 0;
    if (targetChars > 0) {
      const ratio = planned.length / targetChars;
      if (ratio > 1.3) notes.push('正文比口吻目标长度长 ' + Math.round((ratio - 1) * 100) + '%，为保住安全承诺句不做硬删');
      else if (ratio < 0.7) notes.push('正文比口吻目标长度短 ' + Math.round((1 - ratio) * 100) + '%，没有为此硬加内容');
    }
    // 硬兜底：正文非空、段落 >= 1；普通回复还要 >= 120 字符（纯致谢短回按契约允许更短）。
    const minChars = facts.ackOnly ? 1 : 120;
    if (!planned.trim() || planned.length < minChars) {
      notes.push('改写后正文过短（' + planned.length + ' 字符），保留模板原文');
      return { body: baseline, applied: [], notes };
    }
    return { body: planned, applied, notes };
  } catch {
    notes.push('正文改写异常，保留模板原文');
    return { body: baseline, applied: [], notes };
  }
}
