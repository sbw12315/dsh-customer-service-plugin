/**
 * 可选「LLM 深写」适配（v0.19.0）。
 *
 * 定位：巡逻生成草稿的最后一层，可选。宿主不一定带 llm 服务，带了也不一定有可用
 * provider/model/API Key，所以这里的一切都是防御式的：
 *   - 只通过注入的 getLlm() 现取宿主的 llm 服务（插件激活时 llm 可能还没就绪，不能捕获一次）；
 *   - 用鸭子类型调用宿主接口（prepareCall/resolveCallConfig/stream/listProviders/listModels），
 *     不 import 任何 @deepseek-ai/* 包；
 *   - 任何一步缺失、抛错、超时、输出不合规：一律降级成 { error, used:false }，
 *     正文回退模板，绝不把异常抛给巡逻。
 *
 * 宿主 llm 的真实调用序列（2026-11 从 app.asar 的 @deepseek-ai/dsh-llm 解包核对）：
 *
 *   1. const llm = ctx.get('llm');                 // LlmRuntime 服务实例
 *   2. llm.listProviders() -> [{ id, name }]       // 已注册的 provider 路由（同步）
 *      llm.listModels(providerId) -> [{ id, name }] // 该 provider 的模型目录（异步）
 *   3. const prepared = await llm.prepareCall({ provider, model, maxTokens }, signal);
 *      // 返回 { config, stream, retryPolicy, ... }；config 是补齐默认值后的请求配置
 *   4. const stream = prepared.stream({ ...prepared.config, messages, signal });
 *      // 请求对象的 provider/model/reasoningEffort/temperature/maxTokens/stop 必须与
 *      // prepared.config 完全一致（宿主用 callConfigEquals 校验），否则抛 INVALID_PREPARED_CALL
 *   5. for await (const chunk of stream)：
 *        { type:'text-delta', index, text }        // 正文增量
 *        { type:'reasoning-delta', ... }           // 思考增量（忽略）
 *        { type:'block-start'|'block-end', ... }   // 块边界（block-end.block.text 可兜底取全文）
 *        { type:'finish', reason:{ kind:'completed'|'error'|'aborted'|'max-tokens', failure? } }
 *      旧版本/极简实现可能只有 llm.stream(request) 直接返回 chunk 流，这条路径也兼容。
 *   6. messages 是普通对象数组：{ role:'system'|'user', content:[{ type:'text', text }] }。
 *      不需要 id/source（宿主序列化层只读 role/content）。
 *
 * 设计取舍：超时是「总预算」——默认 20 秒（settings.learning.deepDraftTimeoutMs 的单位是秒，
 * 设置页写 5..120 秒），最多 2 次尝试，第二次只能用剩下的时间。巡逻是串行的，一次卡住
 * 会拖住整家店，所以宁可直接降级也不无限重试。
 *
 * @module dsh-customer-service-plugin/lib/llm
 */

import { detectLanguage, hasCjk } from './reply.js';

/** 支持的深写档位（与 settings.DEEP_DRAFT_MODES 同值；这里复制一份常量避免跨模块耦合）。 */
const MODES = Object.freeze(['off', 'shadow', 'apply']);

/** 默认单次深写总预算（毫秒）。契约默认 20s。 */
const DEFAULT_TIMEOUT_MS = 20_000;

/** 最多尝试次数（首次 + 最多 1 次重试）。 */
const MAX_ATTEMPTS = 2;

/** 输出 token 上限（正文 <= 1600 字符 + 简短 analysis，1024 tokens 足够）。 */
const MAX_TOKENS = 1024;

/** 会话转写：最多带多少条消息、每条最多多少字符。 */
const MAX_PROMPT_MESSAGES = 12;
const MAX_MESSAGE_CHARS = 500;

/** 候选模板正文/口吻 guidance/推理笔记进 prompt 的长度上限。 */
const MAX_BASELINE_CHARS = 2400;
const MAX_STYLE_CHARS = 800;
const MAX_REASONING_CHARS = 1200;

/** 输出校验上限（契约 §5.2）。 */
const MIN_BODY_CHARS = 80;
const MAX_BODY_CHARS = 1600;
const MAX_BODY_PARAGRAPHS = 6;

/** 代码围栏字符（避免在源码里写三个反引号）。 */
const FENCE = String.fromCharCode(96).repeat(3);

/** 订单号（亚马逊 3-7-7）。 */
const ORDER_RE = /\b\d{3}-\d{7}-\d{7}\b/;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const URL_RE = /(?:https?:\/\/|www\.)\S+/i;

/* ------------------------------------------------------------------ *
 * 通用小工具（全部防御式）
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
 * 取第一个非空字符串（并 trim）。
 * @param {...unknown} values - 候选值。
 * @returns {string} 第一个非空字符串；都没有返回空串。
 */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * 截断字符串（不改变内容，只在超长时截尾）。
 * @param {unknown} value - 任意值。
 * @param {number} max - 最大长度。
 * @returns {string} 字符串。
 */
function clampText(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * 安全地调 logger.warn（日志失败不影响生成）。
 * @param {object} logger - 注入的 logger。
 * @param {string} message - 文案。
 */
function warn(logger, message) {
  try {
    logger?.warn?.(message);
  } catch {
    /* 日志失败不影响降级路径 */
  }
}

/**
 * 把 clock 归一成毫秒时间戳；坏 clock 退回 Date.now()。
 * @param {Function|undefined} clock - 注入的时钟。
 * @returns {number} 毫秒时间戳。
 */
function clockMs(clock) {
  try {
    const value = typeof clock === 'function' ? clock() : Date.now();
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return parsed;
    }
  } catch {
    /* 坏时钟退回系统时间 */
  }
  return Date.now();
}

/**
 * 解析深写超时（毫秒）。
 *
 * settings.learning.deepDraftTimeoutMs 在设置页里的单位是秒（5..120，默认 20），
 * 所以默认按秒换算；防御式兼容有人按毫秒写（>= 1000 时按毫秒），以及显式 override。
 * @param {object} settings - 插件设置。
 * @param {number} [overrideMs] - 显式覆盖（毫秒，给嵌入方/测试用）。
 * @returns {number} 超时毫秒（1s..120s）。
 */
export function resolveTimeoutMs(settings, overrideMs) {
  const explicit = Number(overrideMs);
  if (Number.isFinite(explicit) && explicit >= 50) return Math.min(120_000, Math.round(explicit));
  const learning = asObject(asObject(settings).learning);
  const raw = Number(learning.deepDraftTimeoutMs);
  if (Number.isFinite(raw) && raw > 0) {
    const ms = raw >= 1000 ? raw : raw * 1000;
    return Math.min(120_000, Math.max(1000, Math.round(ms)));
  }
  return DEFAULT_TIMEOUT_MS;
}

/* ------------------------------------------------------------------ *
 * 输出清理与校验
 * ------------------------------------------------------------------ */

/**
 * 清理模型返回的正文：去代码围栏、统一换行、去掉行尾空白、压缩空行。
 * @param {unknown} value - 原始正文。
 * @returns {string} 清理后的正文。
 */
export function normalizeDeepBody(value) {
  let text = typeof value === 'string' ? value : '';
  text = text.replace(/\r\n?/g, '\n').trim();
  if (text.startsWith(FENCE)) {
    const firstNewline = text.indexOf('\n');
    if (firstNewline >= 0) {
      let rest = text.slice(firstNewline + 1);
      const endFence = rest.lastIndexOf(FENCE);
      if (endFence >= 0) rest = rest.slice(0, endFence);
      text = rest.trim();
    }
  }
  text = text.replace(/[ \t]+$/gm, '');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

/**
 * 硬校验 LLM 深写正文（契约 §5.2）。
 *
 * 只做「可机器判定」的硬禁：订单号 3-7-7、邮箱、URL、refund processed、
 * money back guaranteed、长度 80..1600、段落 <= 6、买家非中文时正文不得含中文。
 * 语义层面的好坏（语气、是否答到点上）交给人工复核，不在这里假装能判。
 *
 * @param {unknown} body - 模型生成的正文。
 * @param {{language?:string, intent?:string}} [options] - 校验上下文（language 是买家语言代码）。
 * @returns {{ok:boolean, reasons:string[], body:string}} 校验结果（body 是清理后的正文）。
 */
export function validateDeepBody(body, options = {}) {
  const source = asObject(options);
  const language = typeof source.language === 'string' && source.language.trim() ? source.language.trim() : 'en';
  const reasons = [];
  try {
    const normalized = normalizeDeepBody(body);
    if (!normalized) {
      return { ok: false, reasons: ['正文为空'], body: '' };
    }
    if (ORDER_RE.test(normalized)) reasons.push('正文包含订单号（3-7-7 格式）');
    if (EMAIL_RE.test(normalized)) reasons.push('正文包含邮箱地址');
    if (URL_RE.test(normalized)) reasons.push('正文包含链接');
    if (/refund[^.\n]{0,40}\bprocessed\b/i.test(normalized)) reasons.push('正文出现「退款已处理」断言语义');
    if (/money\s*back\s*guarantee/i.test(normalized)) reasons.push('正文出现 money back guaranteed 承诺');
    if (normalized.length < MIN_BODY_CHARS) reasons.push('正文过短（少于 ' + MIN_BODY_CHARS + ' 字符）');
    if (normalized.length > MAX_BODY_CHARS) reasons.push('正文过长（超过 ' + MAX_BODY_CHARS + ' 字符）');
    const paragraphs = normalized.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
    if (paragraphs.length > MAX_BODY_PARAGRAPHS) reasons.push('正文超过 ' + MAX_BODY_PARAGRAPHS + ' 段');
    if (language !== 'zh' && hasCjk(normalized)) reasons.push('买家语言不是中文，正文不应包含中文');
    const ok = reasons.length === 0;
    return { ok, reasons, body: normalized };
  } catch {
    return { ok: false, reasons: ['输出校验异常'], body: typeof body === 'string' ? body : '' };
  }
}

/* ------------------------------------------------------------------ *
 * Prompt 组装
 * ------------------------------------------------------------------ */

/** 系统提示词模板（{store}/{platform}/{language} 会被替换）。 */
const SYSTEM_PROMPT_TEMPLATE = [
  'You are a senior customer service writer for {store} on {platform}.',
  'Write the final, ready-to-send customer reply. Use {language} - the same language the buyer used.',
  '',
  'Company policy - these are hard rules:',
  '- Never ask the buyer for an order number: we already have it from the conversation.',
  '- For a damaged item we send the affected replacement part free of charge; the buyer never returns the item and never pays anything for it.',
  '- For a missing part (the order arrived incomplete) do not ask for a photo: ask for the shipping address and promise the missing replacement part free of charge (part only, not the whole set).',
  '- When the buyer asks to return, do not start the return process first: offer the free replacement part as the faster solution, and mention return steps only if the buyer still prefers to return.',
  '- For refunds, never claim that a refund has already been processed, paid, or completed unless the template draft explicitly states it; keep a promise only at the level the template already uses.',
  '- Never invent or add: order numbers, tracking numbers, links, email addresses, monetary amounts, or delivery-time promises.',
  '- If the template draft contains the safety wording "free of charge" and "part only", keep that wording.',
  '- Do not invent product details, addresses, names, dates, or order states that are not in the context.',
  '- No markdown, no code fences, no subject line, no quoted original message. Plain text only: greeting, 1-4 short paragraphs, closing and signature following the template style.',
  '',
  'Return exactly one JSON object and nothing else:',
  '{"analysis": "short internal reasoning, under 100 words", "reply": "the final customer-facing reply"}',
].join('\n');

/**
 * 把会话转写成 prompt 里的对话记录（最多 12 条，oldest first）。
 * @param {object} thread - 会话。
 * @returns {{text:string, count:number}} 转写文本与条数。
 */
function conversationTranscript(thread) {
  const messages = Array.isArray(thread?.messages) ? thread.messages : [];
  const visible = messages
    .filter((item) => item && typeof item === 'object' && (item.dir === 'in' || item.dir === 'out') && typeof item.body === 'string' && item.body.trim())
    .slice(-MAX_PROMPT_MESSAGES);
  const lines = visible.map(
    (item) => (item.dir === 'in' ? 'BUYER: ' : 'US: ') + clampText(item.body.replace(/\s+/g, ' ').trim(), MAX_MESSAGE_CHARS),
  );
  return { text: lines.length > 0 ? lines.join('\n') : '(no messages)', count: lines.length };
}

/**
 * 取买家最后一条消息（没有 messages 时退回 thread.lastInbound）。
 * @param {object} thread - 会话。
 * @returns {string} 文本。
 */
function buyerLastMessage(thread) {
  const messages = Array.isArray(thread?.messages) ? thread.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    if (item && typeof item === 'object' && item.dir === 'in' && typeof item.body === 'string' && item.body.trim()) {
      return clampText(item.body.replace(/\s+/g, ' ').trim(), MAX_MESSAGE_CHARS * 2);
    }
  }
  const last = thread?.lastInbound;
  if (last && typeof last === 'object' && typeof last.body === 'string' && last.body.trim()) {
    return clampText(last.body.replace(/\s+/g, ' ').trim(), MAX_MESSAGE_CHARS * 2);
  }
  return '';
}

/**
 * 把推理轨迹压成 prompt 里的简短笔记（不给模型看原始 JSON，减少糊弄空间）。
 * @param {unknown} reasoning - analyzeConversation 的输出。
 * @returns {string} 笔记文本（<= 1200 字）。
 */
function reasoningNotes(reasoning) {
  const source = asObject(reasoning);
  if (!source.intent && !source.strategy) return '';
  const lines = [];
  const intent = firstString(source.intent, 'inquiry');
  const confidence = firstString(source.intentConfidence, '');
  lines.push('Intent: ' + intent + (confidence ? ' (confidence: ' + confidence + ')' : ''));
  const buyer = asObject(source.buyer);
  const buyerFacts = [];
  for (const key of ['tone', 'urgency']) {
    const value = buyer[key];
    if (typeof value === 'string' && value) buyerFacts.push(key + '=' + value);
  }
  if (buyer.repeated === true) buyerFacts.push('repeated=true');
  if (buyerFacts.length > 0) lines.push('Buyer state: ' + buyerFacts.join(', '));
  if (Array.isArray(buyer.asks) && buyer.asks.length > 0) {
    lines.push('Buyer asks: ' + buyer.asks.filter((item) => typeof item === 'string').slice(0, 5).join('; '));
  }
  if (Array.isArray(buyer.unresolved) && buyer.unresolved.length > 0) {
    lines.push('Still missing: ' + buyer.unresolved.filter((item) => typeof item === 'string').slice(0, 5).join('; '));
  }
  const history = asObject(source.history);
  const historyFacts = [];
  if (Number.isFinite(history.inbound)) historyFacts.push('buyer messages=' + history.inbound);
  if (Number.isFinite(history.outbound)) historyFacts.push('our replies=' + history.outbound);
  if (historyFacts.length > 0) lines.push('History: ' + historyFacts.join(', '));
  if (Array.isArray(history.priorPromises) && history.priorPromises.length > 0) {
    lines.push('Previous commitments: ' + history.priorPromises.filter((item) => typeof item === 'string').slice(0, 4).join('; '));
  }
  if (typeof history.lastOutboundSummary === 'string' && history.lastOutboundSummary) {
    lines.push('Our last reply: ' + clampText(history.lastOutboundSummary, 200));
  }
  const strategy = asObject(source.strategy);
  const strategyFacts = [];
  if (typeof strategy.name === 'string' && strategy.name) strategyFacts.push('name=' + strategy.name);
  if (strategy.acknowledgeOnly === true) strategyFacts.push('acknowledgeOnly=true');
  if (strategy.escalate === true) strategyFacts.push('escalate=true');
  if (strategyFacts.length > 0) lines.push('Strategy: ' + strategyFacts.join(', '));
  if (Array.isArray(strategy.mustMention) && strategy.mustMention.length > 0) {
    lines.push('Must mention: ' + strategy.mustMention.filter((item) => typeof item === 'string').slice(0, 5).join('; '));
  }
  if (Array.isArray(strategy.mustAvoid) && strategy.mustAvoid.length > 0) {
    lines.push('Must avoid: ' + strategy.mustAvoid.filter((item) => typeof item === 'string').slice(0, 5).join('; '));
  }
  if (Array.isArray(source.risks) && source.risks.length > 0) {
    const kinds = source.risks
      .map((risk) => (risk && typeof risk === 'object' && typeof risk.kind === 'string' ? risk.kind : ''))
      .filter(Boolean)
      .slice(0, 5);
    if (kinds.length > 0) lines.push('Risks: ' + kinds.join(', '));
  }
  return clampText(lines.join('\n'), MAX_REASONING_CHARS);
}

/**
 * 把口吻记忆 guidance 压成 prompt 里的风格要求。
 * @param {unknown} style - styleGuidance 结果。
 * @returns {string} 风格文本（<= 800 字）。
 */
function styleNotes(style) {
  const source = asObject(style);
  if (typeof source.prompt === 'string' && source.prompt.trim()) return clampText(source.prompt.trim(), MAX_STYLE_CHARS);
  const lines = [];
  if (Number.isFinite(source.version)) lines.push('Style memory version: v' + source.version);
  if (typeof source.greeting === 'string' && source.greeting) lines.push('Preferred greeting: ' + clampText(source.greeting, 60));
  if (typeof source.closing === 'string' && source.closing) lines.push('Preferred closing: ' + clampText(source.closing, 60));
  if (Number.isFinite(source.targetChars)) lines.push('Target length: about ' + Math.round(source.targetChars) + ' characters');
  if (typeof source.tone === 'string' && source.tone) lines.push('Tone: ' + clampText(source.tone, 20));
  if (Array.isArray(source.phrases) && source.phrases.length > 0) {
    const phrases = source.phrases.filter((item) => typeof item === 'string' && item.trim()).slice(0, 6);
    if (phrases.length > 0) lines.push('Reusable phrases: ' + phrases.join(' | '));
  }
  return clampText(lines.join('\n'), MAX_STYLE_CHARS);
}

/**
 * 组装深写 prompt（导出以便测试断言「上下文/记忆/口径/JSON 要求都在」）。
 *
 * @param {object} [params] - 入参。
 * @param {object} [params.input] - compose 的 input（platform/storeName/target/thread/built）。
 * @param {string} [params.baselineBody] - 候选模板正文。
 * @param {object|null} [params.style] - 口吻记忆 guidance。
 * @param {object|null} [params.reasoning] - 推理轨迹。
 * @returns {{messages:Array<object>, meta:object}} prompt。
 */
export function buildDeepPrompt(params = {}) {
  const source = asObject(params);
  const input = asObject(source.input);
  const thread = asObject(input.thread);
  const target = asObject(input.target);
  const built = asObject(input.built);
  const reasoning = asObject(source.reasoning);
  const platform = firstString(input.platform, source.platform, 'amazon');
  const storeName = firstString(input.storeName, source.storeName, 'the store');
  const orderId = firstString(built.orderId, target.orderId, thread.orderId);
  const intent = firstString(built.intent, reasoning.intent, 'inquiry');
  const detected = detectLanguage(buyerLastMessage(thread));
  const language = firstString(asObject(built.language).code, detected.code, 'en');
  const languageLabel = language === 'zh' ? 'Chinese' : 'English';
  const system = SYSTEM_PROMPT_TEMPLATE.split('{store}').join(storeName).split('{platform}').join(platform).split('{language}').join(languageLabel);

  const transcript = conversationTranscript(thread);
  const sections = [];
  if (orderId) {
    // 订单号只用于推理：明确标注 internal，并要求绝不写进回复。
    sections.push('[INTERNAL ONLY - the order number below must NEVER appear in the reply]\nOrder: ' + orderId);
  }
  sections.push('[PLATFORM]\n' + platform + ' / ' + storeName);
  sections.push('[BEGIN CONVERSATION TRANSCRIPT - last ' + MAX_PROMPT_MESSAGES + ' messages, oldest first]\n' + transcript.text + '\n[END CONVERSATION TRANSCRIPT]');
  const lastBuyer = buyerLastMessage(thread);
  if (lastBuyer) sections.push('[BUYER LAST MESSAGE]\n' + lastBuyer);
  sections.push('[INTENT]\n' + intent + ' | buyer language: ' + language);
  const notes = reasoningNotes(source.reasoning);
  if (notes) sections.push('[REASONING NOTES - internal, never copy into the reply]\n' + notes);
  const styleText = styleNotes(source.style);
  if (styleText) sections.push('[STYLE MEMORY - tone to follow]\n' + styleText);
  const baseline = clampText(typeof source.baselineBody === 'string' ? source.baselineBody.trim() : '', MAX_BASELINE_CHARS);
  if (baseline) sections.push('[TEMPLATE DRAFT - baseline to improve]\n' + baseline);
  sections.push(
    [
      '[TASK]',
      'Rewrite the template draft into one better customer reply that uses the full conversation and the reasoning notes.',
      'Keep the company policy and any safety wording from the template. Do not invent facts. Do not add order numbers, links, emails, money amounts, or time promises.',
      'If the buyer already sent a photo or an address, do not ask for it again. If this is a later round of the conversation, do not repeat the full greeting.',
      'Return JSON only: {"analysis": "...", "reply": "..."}',
    ].join('\n'),
  );

  return {
    messages: [
      { role: 'system', content: [{ type: 'text', text: system }] },
      { role: 'user', content: [{ type: 'text', text: sections.join('\n\n') }] },
    ],
    meta: {
      platform,
      storeName,
      intent,
      language,
      transcriptMessages: transcript.count,
      hasOrderId: Boolean(orderId),
      hasStyle: Boolean(styleText),
      hasReasoning: Boolean(notes),
    },
  };
}

/* ------------------------------------------------------------------ *
 * 宿主 llm 调用（鸭子类型 + 全降级）
 * ------------------------------------------------------------------ */

/**
 * 从模型输出里解析 { analysis, reply } JSON（容忍代码围栏与前后解释文字）。
 * @param {unknown} text - 模型原始输出。
 * @returns {{ok:boolean, reply?:string, analysis?:string, reason?:string}} 解析结果。
 */
export function parseDeepOutput(text) {
  const raw = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : '';
  if (!raw) return { ok: false, reason: '输出为空' };
  let cleaned = raw;
  if (cleaned.startsWith(FENCE)) {
    const firstNewline = cleaned.indexOf('\n');
    if (firstNewline >= 0) cleaned = cleaned.slice(firstNewline + 1);
    const endFence = cleaned.lastIndexOf(FENCE);
    if (endFence >= 0) cleaned = cleaned.slice(0, endFence);
    cleaned = cleaned.trim();
  }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, reason: '输出里没有 JSON 对象' };
  let parsed;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return { ok: false, reason: 'JSON 解析失败' };
  }
  const reply = parsed && typeof parsed === 'object' && typeof parsed.reply === 'string' ? parsed.reply : '';
  if (!reply.trim()) return { ok: false, reason: 'JSON 里缺少 reply 字段' };
  const analysis = parsed && typeof parsed === 'object' && typeof parsed.analysis === 'string' ? parsed.analysis : '';
  return { ok: true, reply, analysis: clampText(analysis, 400) };
}

/**
 * 把异常归一成 { kind, message }（判断降级原因用，不存堆栈）。
 * @param {unknown} cause - 捕获到的异常。
 * @returns {{kind:string, message:string}} 失败信息。
 */
function describeError(cause) {
  const error = cause && typeof cause === 'object' ? cause : {};
  const kind = typeof error.kind === 'string' && error.kind ? error.kind : 'llm_error';
  const message = firstString(error.message, typeof cause === 'string' ? cause : '', 'LLM 调用失败');
  return { kind: clampText(kind, 32), message: clampText(message, 200) };
}

/**
 * 消费宿主 llm 的 chunk 流，拼出正文。
 *
 * 兼容两种 chunk 形态：text-delta 增量（DSH 0.2.x），以及只有 block-end.block.text
 * 的实现（旧版本/别家适配器）。finish 不是 completed 就抛错，交给上层降级。
 * @param {AsyncIterable|Iterable} stream - chunk 流。
 * @param {AbortSignal|null} signal - 取消信号。
 * @returns {Promise<string>} 正文。
 */
async function collectStream(stream, signal) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    const error = new Error('宿主 llm 返回的不是异步流');
    error.kind = 'llm_error';
    throw error;
  }
  let text = '';
  let blockText = '';
  let finish = null;
  for await (const chunk of stream) {
    if (signal && signal.aborted) {
      const error = new Error('LLM 调用被取消');
      error.kind = 'timeout';
      throw error;
    }
    if (chunk === null || chunk === undefined) continue;
    if (typeof chunk === 'string') {
      text += chunk;
      continue;
    }
    if (typeof chunk !== 'object') continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text;
      continue;
    }
    if (
      chunk.type === 'block-end' &&
      chunk.block &&
      typeof chunk.block === 'object' &&
      chunk.block.type === 'text' &&
      typeof chunk.block.text === 'string'
    ) {
      blockText += chunk.block.text;
      continue;
    }
    if (chunk.type === 'finish') {
      finish = chunk.reason ?? null;
      continue;
    }
    if (chunk.type === 'error') {
      const error = new Error('LLM 流返回错误');
      error.kind = 'llm_error';
      throw error;
    }
  }
  if (finish && typeof finish === 'object' && typeof finish.kind === 'string' && finish.kind !== 'completed') {
    if (finish.kind === 'aborted') {
      const error = new Error('LLM 调用被取消');
      error.kind = 'timeout';
      throw error;
    }
    const failure = asObject(finish.failure);
    const error = new Error(firstString(failure.message, failure.code, '模型返回失败'));
    error.kind = 'llm_error';
    throw error;
  }
  const visible = text.trim() ? text : blockText;
  if (!visible.trim()) {
    const error = new Error('模型没有返回正文');
    error.kind = 'empty';
    throw error;
  }
  return visible.trim();
}

/**
 * 调一次宿主 llm（含超时与取消），返回模型原始文本。
 *
 * 兼容三种宿主形态：prepareCall + prepared.stream（DSH 0.2.x 真实路径）、
 * 只有 llm.stream（老版本）、以及 prepared.config 缺失时退回自建 config。
 *
 * @param {object} llm - 宿主 llm 服务。
 * @param {{provider:string, model:string}} target - 已解析的 provider/model。
 * @param {{messages:Array<object>}} prompt - prompt。
 * @param {number} budgetMs - 本次尝试的剩余预算（毫秒）。
 * @returns {Promise<string>} 模型原始文本。
 */
async function callLlmOnce(llm, target, prompt, budgetMs) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let completed = false;
  let timer = null;
  const timeoutPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        controller?.abort();
      } catch {
        /* abort 失败也要按超时降级 */
      }
      const error = new Error('LLM 调用超时');
      error.kind = 'timeout';
      reject(error);
    }, Math.max(1, Math.round(budgetMs)));
    // 刻意不 unref：超时计时器必须真的把这次等待叫醒（unref 会让空事件循环直接退出）。
  });
  const run = (async () => {
    const requestConfig = { provider: target.provider, model: target.model, maxTokens: MAX_TOKENS };
    let prepared = null;
    if (typeof llm.prepareCall === 'function') {
      prepared = await llm.prepareCall(requestConfig, controller ? controller.signal : undefined);
    }
    const config =
      prepared && prepared.config && typeof prepared.config === 'object' ? { ...prepared.config } : requestConfig;
    // 请求配置必须与 prepared.config 完全一致（宿主用 callConfigEquals 校验）。
    const request = { ...config, messages: prompt.messages, signal: controller ? controller.signal : undefined };
    let stream;
    if (prepared && typeof prepared.stream === 'function') stream = prepared.stream(request);
    else if (typeof llm.stream === 'function') stream = llm.stream(request);
    else {
      const error = new Error('宿主 llm 没有可用的 stream 接口');
      error.kind = 'unavailable';
      throw error;
    }
    return collectStream(stream, controller ? controller.signal : null);
  })();
  try {
    const result = await Promise.race([run, timeoutPromise]);
    completed = true;
    return result;
  } catch (cause) {
    if (timedOut) {
      const error = new Error('LLM 调用超时');
      error.kind = 'timeout';
      throw error;
    }
    throw cause;
  } finally {
    if (timer) clearTimeout(timer);
    if (!completed) {
      try {
        controller?.abort();
      } catch {
        /* ignore */
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * 服务工厂
 * ------------------------------------------------------------------ */

/** 已解析 provider/model 的缓存时长（宿主热更新 adapter 后可重解析）。 */
const RESOLVE_TTL_MS = 10 * 60 * 1000;

/**
 * 从「选择对象 / 选择函数 / 带 currentSelection 的服务」里读 provider+model。
 * @param {unknown} candidate - 候选。
 * @returns {{provider:string, model:string}|null} 选择；读不出返回 null。
 */
function readSelection(candidate) {
  let value = candidate;
  try {
    if (typeof value === 'function') value = value();
    if (value && typeof value === 'object' && typeof value.currentSelection === 'function') {
      value = value.currentSelection();
    }
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  return provider && model ? { provider, model } : null;
}

/**
 * 从一组模型 id 里挑一个默认模型。
 * @param {string[]} ids - 模型 id。
 * @param {string} [preferred] - 显式偏好（设置/宿主默认选择里的 model）。
 * @returns {string} 选中的模型 id。
 */
function pickModel(ids, preferred) {
  if (!Array.isArray(ids) || ids.length === 0) return '';
  if (preferred && ids.includes(preferred)) return preferred;
  if (ids.includes('deepseek-flash')) return 'deepseek-flash';
  const flash = ids.find((id) => /flash/i.test(id));
  if (flash) return flash;
  const chat = ids.find((id) => /chat|instant/i.test(id));
  if (chat) return chat;
  return ids[0];
}

/**
 * 建一个「LLM 深写」服务（可选层）。
 *
 * @param {object} [options] - 依赖。
 * @param {() => (object|null)} [options.getLlm] - 运行时现取宿主 llm（ctx.get('llm')）。
 * @param {() => (object|{provider:string, model:string}|null)} [options.getDefaultModel] - 可选：现取宿主默认模型选择。
 * @param {object} [options.logger] - logger（只用 warn）。
 * @param {Function} [options.clock] - 时钟（测试用）。
 * @param {object} [options.settings] - 插件设置（读 learning.deepDraftMode / deepDraftTimeoutMs）。
 * @param {number} [options.timeoutMs] - 显式超时覆盖（毫秒，给测试/嵌入方）。
 * @returns {{available:Function, mode:Function, draft:Function, resolve:Function}} 服务。
 */
export function createDeepDraftService(options = {}) {
  const opts = asObject(options);
  const getLlm = typeof opts.getLlm === 'function' ? opts.getLlm : null;
  const getDefaultModel = typeof opts.getDefaultModel === 'function' ? opts.getDefaultModel : null;
  const logger = opts.logger ?? {};
  const clock = opts.clock;
  const settings = opts.settings && typeof opts.settings === 'object' ? opts.settings : {};
  const timeoutOverride = opts.timeoutMs;

  /** 缓存解析结果（宿主热更新/换 provider 后靠 TTL 或失败重解析）。 */
  let cached = null;

  /** 现取宿主 llm 服务（任何异常都当没有）。 */
  function currentLlm() {
    try {
      if (!getLlm) return null;
      const llm = getLlm();
      return llm && (typeof llm === 'object' || typeof llm === 'function') ? llm : null;
    } catch {
      return null;
    }
  }

  /** 宿主 llm 是否有可调用接口（prepareCall 或老版本 stream）。 */
  function hasCallApi(llm) {
    return Boolean(llm) && (typeof llm.prepareCall === 'function' || typeof llm.stream === 'function');
  }

  /** 缓存是否还有效。 */
  function cacheValid() {
    return Boolean(cached && cached.provider && cached.model && Date.now() - cached.at < RESOLVE_TTL_MS);
  }

  /**
   * 读「配置好的」provider/model：注入的默认模型 > 宿主 llm 上挂的选择 > 设置显式覆盖。
   * @param {object|null} llm - 宿主 llm。
   * @returns {{provider:string, model:string}|null} 选择。
   */
  function configuredSelection(llm) {
    if (getDefaultModel) {
      const hit = readSelection(getDefaultModel);
      if (hit) return hit;
    }
    if (llm && typeof llm === 'object') {
      for (const key of ['currentSelection', 'getDefaultSelection', 'defaultSelection', 'selection']) {
        if (!(key in llm)) continue;
        const hit = readSelection(llm[key]);
        if (hit) return hit;
      }
    }
    const learning = asObject(asObject(settings).learning);
    const deep = asObject(learning.deepDraft);
    const provider = firstString(deep.provider, learning.deepDraftProvider);
    const model = firstString(deep.model, learning.deepDraftModel);
    return provider && model ? { provider, model } : null;
  }

  /**
   * 解析 provider/model（异步）：
   *   1) 配置好的选择直接用（宿主默认模型最准确）；
   *   2) 否则枚举 listProviders -> listModels，优先 deepseek 系 provider。
   * @param {object} llm - 宿主 llm。
   * @returns {Promise<{provider:string, model:string}|{error:{kind:string,message:string}}>} 结果。
   */
  async function resolveTarget(llm) {
    if (cacheValid()) return cached;
    const configured = configuredSelection(llm);
    if (configured) {
      cached = { provider: configured.provider, model: configured.model, at: Date.now() };
      return cached;
    }
    if (typeof llm.listProviders !== 'function') {
      return { error: { kind: 'unavailable', message: '宿主 llm 没有 listProviders，无法解析 provider/model' } };
    }
    let providers;
    try {
      providers = await Promise.resolve(llm.listProviders());
    } catch (cause) {
      return { error: { kind: 'unavailable', message: '读取宿主 llm provider 失败：' + describeError(cause).message } };
    }
    const ids = (Array.isArray(providers) ? providers : [])
      .map((provider) => (provider && typeof provider.id === 'string' ? provider.id.trim() : ''))
      .filter(Boolean);
    if (ids.length === 0) return { error: { kind: 'unavailable', message: '宿主 llm 没有注册 provider' } };
    const score = (id) => (id === 'deepseek' ? 3 : /deepseek/i.test(id) ? 2 : 0);
    const ordered = ids.slice().sort((a, b) => score(b) - score(a));
    for (const provider of ordered) {
      let models;
      try {
        models = typeof llm.listModels === 'function' ? await Promise.resolve(llm.listModels(provider)) : [];
      } catch {
        models = [];
      }
      const modelIds = (Array.isArray(models) ? models : [])
        .map((model) => (model && typeof model.id === 'string' ? model.id.trim() : ''))
        .filter(Boolean);
      if (modelIds.length === 0) continue;
      const model = pickModel(modelIds, configured && configured.model);
      cached = { provider, model, at: Date.now() };
      return cached;
    }
    return { error: { kind: 'unavailable', message: '宿主 llm 没有可用模型（可能缺少 API Key）' } };
  }

  /** 宿主是否有可用的 llm 深写能力（同步；给设置页显示可用性）。 */
  function available() {
    try {
      const llm = currentLlm();
      if (!llm || !hasCallApi(llm)) return false;
      if (cacheValid()) return true;
      if (configuredSelection(llm)) return true;
      if (typeof llm.listProviders === 'function') {
        const providers = llm.listProviders();
        if (Array.isArray(providers) && providers.some((provider) => provider && typeof provider.id === 'string' && provider.id)) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  /** 当前深写档位（每次现读设置，设置页保存后立即生效）。 */
  function mode() {
    try {
      const learning = asObject(asObject(settings).learning);
      const raw = learning.deepDraftMode;
      return MODES.includes(raw) ? raw : 'off';
    } catch {
      return 'off';
    }
  }

  /** 解析当前 provider/model（给状态页/排障用；失败不抛）。 */
  async function resolve() {
    try {
      const llm = currentLlm();
      if (!llm || !hasCallApi(llm)) {
        return { provider: null, model: null, error: { kind: 'unavailable', message: '宿主没有 llm 服务' } };
      }
      const target = await resolveTarget(llm);
      if (target.error) return { provider: null, model: null, error: target.error };
      return { provider: target.provider, model: target.model, error: null };
    } catch (cause) {
      return { provider: null, model: null, error: { kind: 'error', message: describeError(cause).message } };
    }
  }

  /**
   * 生成一份深写草稿。
   *
   * 永远不抛异常：失败时返回 { body: baselineBody, used:false, error }，调用方（compose）
   * 据此把正文回退模板。shadow 模式返回对照稿但 used:false、shadow:true。
   *
   * @param {object} [params] - 入参。
   * @param {object} [params.input] - { platform, storeName, target, thread, built }。
   * @param {string} [params.baselineBody] - 模板正文。
   * @param {object|null} [params.style] - 口吻记忆 guidance。
   * @param {object|null} [params.reasoning] - 推理轨迹。
   * @returns {Promise<{body:string, model:string|null, latencyMs:number, used:boolean, shadow:boolean, error:object|null}>} 结果。
   */
  async function draft(params = {}) {
    const startedAt = clockMs(clock);
    const source = asObject(params);
    const baseline = typeof source.baselineBody === 'string' ? source.baselineBody : '';
    const modeValue = mode();
    const shadow = modeValue === 'shadow';
    const elapsed = () => Math.max(0, Math.round(clockMs(clock) - startedAt));
    const fail = (error, model) => ({
      body: baseline,
      model: typeof model === 'string' && model ? model : null,
      latencyMs: elapsed(),
      used: false,
      shadow,
      error: error && typeof error === 'object'
        ? { kind: clampText(typeof error.kind === 'string' ? error.kind : 'error', 32), message: clampText(typeof error.message === 'string' ? error.message : 'LLM 深写失败', 200) }
        : { kind: 'error', message: 'LLM 深写失败' },
    });
    if (modeValue === 'off') return fail({ kind: 'off', message: '深写模式为 off' }, null);
    let model = null;
    try {
      const llm = currentLlm();
      if (!llm || !hasCallApi(llm)) return fail({ kind: 'unavailable', message: '宿主没有 llm 服务' }, null);
      const target = await resolveTarget(llm);
      if (target.error) {
        warn(logger, '[deep-draft] ' + target.error.message);
        return fail(target.error, null);
      }
      model = target.model;
      const input = asObject(source.input);
      const prompt = buildDeepPrompt({
        input,
        baselineBody: baseline,
        style: source.style,
        reasoning: source.reasoning,
      });
      const built = asObject(input.built);
      const reasoning = asObject(source.reasoning);
      const language = firstString(asObject(built.language).code, typeof reasoning.buyerLanguage === 'string' ? reasoning.buyerLanguage : '', 'en');
      const intent = firstString(built.intent, reasoning.intent, 'inquiry');
      const budget = resolveTimeoutMs(settings, timeoutOverride);
      const deadline = clockMs(clock) + budget;
      let lastError = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        const remaining = deadline - clockMs(clock);
        if (remaining <= 0) {
          lastError = { kind: 'timeout', message: 'LLM 深写超时（' + budget + 'ms）' };
          break;
        }
        try {
          const raw = await callLlmOnce(llm, target, prompt, remaining);
          const parsed = parseDeepOutput(raw);
          if (!parsed.ok) {
            lastError = { kind: 'invalid_json', message: parsed.reason || '模型输出不是要求的 JSON' };
            continue;
          }
          const verdict = validateDeepBody(parsed.reply, { language, intent });
          if (!verdict.ok) {
            lastError = { kind: 'validation', message: verdict.reasons.slice(0, 4).join('；') };
            continue;
          }
          const latencyMs = elapsed();
          if (shadow) {
            // shadow：把对照稿交回去，但绝不让调用方替换正文。
            return { body: verdict.body, model, latencyMs, used: false, shadow: true, error: null };
          }
          return { body: verdict.body, model, latencyMs, used: true, shadow: false, error: null };
        } catch (cause) {
          const failure = describeError(cause);
          lastError = failure;
          // 超时说明预算已耗尽，重试只会更慢；直接降级。
          if (failure.kind === 'timeout') break;
        }
      }
      warn(logger, '[deep-draft] 降级：' + (lastError && lastError.message ? lastError.message : '未知错误'));
      // 适配器/模型可能热更新过：解析缓存作废，下次重新解析。
      if (lastError && lastError.kind !== 'validation' && lastError.kind !== 'invalid_json') cached = null;
      return fail(lastError || { kind: 'unknown', message: 'LLM 深写失败' }, model);
    } catch (cause) {
      const failure = describeError(cause);
      warn(logger, '[deep-draft] 异常降级：' + failure.message);
      return fail({ kind: 'error', message: failure.message }, model);
    }
  }

  return { available, mode, draft, resolve };
}
