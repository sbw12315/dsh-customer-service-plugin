/**
 * 草稿库：单文档 + 原子写 + rev 乐观锁，和队列保持同一套模式。
 *
 * 为什么草稿要单独存一份而不是直接写进队列：队列是**工单状态机**（new → drafted →
 * approved → sending → sent），而草稿是**内容**。巡逻一次会产出几十条草稿，人工要逐条
 * 读、改、复制；把它压在工单的字段里，列表页就没法按「哪家店、什么意图、有没有
 * 需要人工确认的提示」来筛。所以：草稿库管内容，队列管流转，两边用 ticketId / draftId 互指。
 *
 * 硬约束：这里的任何操作都**不会**把草稿发出去。状态里的 `sent` 只可能由人工在
 * 亚马逊页面上点完之后回填，插件自己从不写这个值。
 *
 * @module dsh-customer-service-plugin/lib/store/drafts
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 允许的草稿状态。 */
export const DRAFT_STATUSES = ['draft', 'approved', 'filled', 'discarded'];

/**
 * 允许的「发出结果」种类（v0.17.0 回复学习用）。
 *
 *   - accepted 人工直接用了模板原文（没改就发出去了）；
 *   - modified 人工改过再发（改动本身就是要学的东西）；
 *   - unused   生成了但没用（模板在这一类会话上不适用）。
 */
export const DRAFT_OUTCOME_KINDS = ['accepted', 'modified', 'unused'];

/** 草稿条数上限（超过只告警，不拒绝写入）。 */
const ITEM_WARN_THRESHOLD = 5000;

/** 学习规则 / 发出结果里各种字段的上限（防止客户端塞进整篇文章）。 */
const OUTCOME_LIMITS = Object.freeze({
  /** 一条草稿这一次最多套用了多少条学习规则。 */
  ruleIds: 8,
  removed: 5,
  added: 5,
  tags: 12,
  /** 单条短语最多保留多少字。 */
  phrase: 400,
  source: 64,
  hash: 128,
  /** v0.19.0：推理轨迹整份序列化后的上限（字节）。超了按「去掉步骤」逐级裁剪。 */
  reasoningBytes: 4096,
  /** v0.19.0：LLM 深写对照稿（shadow 模式）最多存多少字。 */
  deepSuggestion: 2000,
  deepModel: 64,
  deepError: 200,
});

/** 带 HTTP 状态的领域错误。 */
export class DraftError extends Error {
  /**
   * @param {string} message - 原因。
   * @param {number} [status] - HTTP 状态码。
   */
  constructor(message, status = 400) {
    super(message);
    this.name = 'DraftError';
    this.status = status;
  }
}

/**
 * 建一个草稿库。
 * @param {{dir: string, logger?: object, clock?: () => Date, persistText?: boolean}} options - 配置。
 * @returns {object} 草稿库。
 */
export function createDraftStore(options) {
  const dir = path.resolve(options.dir);
  const file = path.join(dir, 'drafts.json');
  const logger = options.logger ?? { warn: () => {} };
  const clock = options.clock ?? (() => new Date());
  const persistText = options.persistText !== false;

  let doc = null;
  let loadedMtimeMs = -1;

  const emptyDoc = () => ({ version: 1, rev: 0, items: [] });

  /**
   * 给老草稿补 v0.17.0 的新字段（**只补缺的、不改已有的、不写盘**）。
   *
   * 为什么要「不立即写盘」：load() 会在每次读列表 / 取单条时被调用，顺手 save() 会把
   * 一个只读操作变成写操作 —— 列表页每 3 秒轮询一次就会多出几十次 rev 递增，乐观锁
   * 全乱。真正落盘交给下一次真实写入（upsert / patch / recordOutcome）。
   *
   * 老草稿没有 generatedBody 时，只能把**当前正文**当成基线：它可能已经被人工改过，
   * 所以 generatedSource 记成 'legacy'，周复盘据此知道「这条基线不可全信」。
   * @param {object} item - 草稿。
   * @returns {object} 同一个对象（就地补字段）。
   */
  function migrateItem(item) {
    if (!item || typeof item !== 'object') return item;
    if (typeof item.generatedBody !== 'string') {
      item.generatedBody = typeof item.body === 'string' ? item.body : '';
    }
    if (typeof item.generatedAt !== 'string' || !item.generatedAt) {
      item.generatedAt =
        typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : clock().toISOString();
    }
    if (!Object.prototype.hasOwnProperty.call(item, 'generatedRunId')) item.generatedRunId = item.runId ?? null;
    if (item.generatedSource !== 'template' && item.generatedSource !== 'legacy') item.generatedSource = 'legacy';
    if (!Object.prototype.hasOwnProperty.call(item, 'learned')) item.learned = null;
    if (item.filledBy !== 'auto' && item.filledBy !== 'manual') item.filledBy = null;
    if (!Object.prototype.hasOwnProperty.call(item, 'filledAt')) item.filledAt = null;
    else if (item.filledAt !== null && typeof item.filledAt !== 'string') item.filledAt = null;
    if (!Object.prototype.hasOwnProperty.call(item, 'outcome')) item.outcome = null;
    // v0.19.0：推理轨迹 / 口吻记忆版本 / LLM 深写结果。老草稿没有就是 null，
    // 列表页与详情抽屉据此显示「这一份是模板直出」。
    if (!Object.prototype.hasOwnProperty.call(item, 'reasoning')) item.reasoning = null;
    if (!Number.isFinite(item.styleVersion)) item.styleVersion = null;
    if (!Object.prototype.hasOwnProperty.call(item, 'deep')) item.deep = null;
    if (!Array.isArray(item.timeline)) item.timeline = [];
    return item;
  }

  /** 读盘。 */
  function load() {
    let stat = null;
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
    if (!stat) {
      if (!doc) doc = emptyDoc();
      loadedMtimeMs = -1;
      return doc;
    }
    if (doc && stat.mtimeMs === loadedMtimeMs) return doc;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      doc = {
        version: Number.isFinite(parsed?.version) ? parsed.version : 1,
        rev: Number.isFinite(parsed?.rev) ? parsed.rev : 0,
        items: Array.isArray(parsed?.items) ? parsed.items : [],
      };
      // 老库（v0.16.x 及更早）没有 generatedBody / learned / outcome 这些字段。
      // 就地补默认值，让调用方永远不用判 undefined；这一趟不写盘。
      for (const item of doc.items) migrateItem(item);
    } catch (cause) {
      logger.warn(`草稿库损坏，退化为空：${cause instanceof Error ? cause.message : cause}`);
      doc = emptyDoc();
    }
    loadedMtimeMs = stat.mtimeMs;
    return doc;
  }

  /** 原子落盘。 */
  function save() {
    const current = doc ?? load();
    const next = { version: 1, rev: current.rev + 1, items: current.items };
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    doc = next;
    try {
      loadedMtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      loadedMtimeMs = -1;
    }
    if (next.items.length > ITEM_WARN_THRESHOLD) {
      logger.warn(`草稿已有 ${next.items.length} 条，建议清理已处理的`);
    }
    return next;
  }

  /** 生成 id。 */
  function nextId() {
    return `d_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
  }

  /**
   * 给一条草稿写一份纯文本副本，方便直接打开看/复制。
   * @param {object} item - 草稿。
   * @returns {string|null} 文件路径。
   */
  function writeText(item) {
    if (!persistText) return null;
    try {
      const target = path.join(dir, `${item.id}.txt`);
      const header = [
        `# ${item.storeName || item.storeId} / ${item.buyer || '买家'}`,
        `# 意图: ${item.intentLabel || item.intent}   订单: ${item.orderId || '-'}   到期: ${item.dueText || '-'}`,
        `# 主题: ${item.subject || '-'}`,
        `# 状态: ${item.status}（本文件只是副本，改这里不会同步回草稿库）`,
        '',
      ].join('\n');
      fs.writeFileSync(target, `${header}${item.body}\n`, 'utf8');
      return target;
    } catch (cause) {
      logger.warn(`写草稿副本失败：${cause instanceof Error ? cause.message : cause}`);
      return null;
    }
  }

  /**
   * 计算去重键。
   *
   * 同一家店、同一个 caseId 只应该有一条草稿：巡逻可能一天跑好几次，
   * 重复生成几十份一模一样的草稿会让人工复核直接瘫痪。
   * @param {object} input - 草稿输入。
   * @returns {string} 去重键。
   */
  function dedupeKeyOf(input) {
    if (typeof input.dedupeKey === 'string' && input.dedupeKey.trim()) return input.dedupeKey.trim();
    const caseId = String(input.caseId ?? '').trim();
    // **只用 caseId，不带 storeId。** 同一个亚马逊账号在紫鸟里经常登记成好几条店铺
    // （管理员 / 客服 / 运营各一条），它们看到的是同一批会话。带上 storeId 的话，
    // 一次巡逻就会为同一个会话生成 N 份一模一样的草稿 —— 真机上就是这么跑出来的。
    if (caseId) return `${input.platform ?? 'amazon'}:case:${caseId}`;
    return `${input.platform ?? 'amazon'}:${input.storeId ?? ''}:${input.orderId ?? ''}:${input.buyer ?? ''}:${input.subject ?? ''}`;
  }

  const text = (value, max = 0) => {
    const out = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
    return max > 0 && out.length > max ? out.slice(0, max) : out;
  };

  /** 只认有限数字；其余（NaN / Infinity / 字符串）一律退回默认值。 */
  const finiteOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);

  /** 字符串数组收敛：只留非空字符串，单条截断，整体截断。 */
  const stringList = (value, limit) =>
    Array.isArray(value)
      ? value
          .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
          .map((entry) => entry.trim().slice(0, OUTCOME_LIMITS.phrase))
          .slice(0, limit)
      : [];

  /** 正文指纹：客户端没给最终文本哈希时自己算，复盘比对用。 */
  const hashOf = (body) => crypto.createHash('sha1').update(String(body ?? '')).digest('hex');

  /**
   * 规范化「这次生成套用了哪些学习规则」。
   *
   * 学习服务可能来自旧版本 / 半坏状态，所以这里**不信任**它的形状：profileVersion 只认
   * 数字，ruleIds 只认字符串数组且最多 8 个。传 null / 非对象一律当「没套用」。
   * @param {unknown} value - 学习服务返回的 applied。
   * @returns {{profileVersion: number|null, ruleIds: string[]}|null} 规范化结果。
   */
  function normalizeLearned(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return {
      profileVersion: Number.isFinite(value.profileVersion) ? value.profileVersion : null,
      ruleIds: Array.isArray(value.ruleIds)
        ? value.ruleIds
            .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
            .map((entry) => entry.trim())
            .slice(0, OUTCOME_LIMITS.ruleIds)
        : [],
    };
  }

  /**
   * 规范化「生成时的上下文推理轨迹」（v0.19.0）。
   *
   * 这份轨迹会进草稿详情给人看「这封为什么这么回」，所以既要完整又要防膨胀：
   * 字段白名单化、字符串逐项截断、步骤/风险限量；序列化后超过 4KB 就先砍步骤，
   * 还超就整份丢弃（宁可界面上少一段解释，也不能让草稿库被一份轨迹撑大）。
   * @param {unknown} value - reasoning.js 的输出。
   * @returns {object|null} 规范化后的轨迹；形状不对返回 null。
   */
  function normalizeReasoning(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const cut = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
    const list = (v, max, map) => (Array.isArray(v) ? v.slice(0, max).map(map).filter(Boolean) : []);
    const strategy = value.strategy && typeof value.strategy === 'object' ? value.strategy : {};
    const buyer = value.buyer && typeof value.buyer === 'object' ? value.buyer : {};
    const history = value.history && typeof value.history === 'object' ? value.history : {};
    const style = value.style && typeof value.style === 'object' ? value.style : {};
    const int = (v) => (Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
    const out = {
      version: 1,
      intent: cut(value.intent, 32),
      intentConfidence: ['high', 'medium', 'low'].includes(value.intentConfidence) ? value.intentConfidence : 'low',
      intentEvidence: list(value.intentEvidence, 4, (entry) => cut(entry, 160)),
      buyer: {
        tone: ['neutral', 'upset', 'urgent', 'grateful', 'confused'].includes(buyer.tone) ? buyer.tone : 'neutral',
        urgency: ['low', 'normal', 'high'].includes(buyer.urgency) ? buyer.urgency : 'normal',
        asks: list(buyer.asks, 5, (entry) => cut(entry, 160)),
        unresolved: list(buyer.unresolved, 5, (entry) => cut(entry, 160)),
        repeated: buyer.repeated === true,
      },
      history: {
        inbound: int(history.inbound),
        outbound: int(history.outbound),
        lastInboundAt: cut(history.lastInboundAt, 40),
        lastOutboundAt: cut(history.lastOutboundAt, 40),
        priorPromises: list(history.priorPromises, 4, (entry) => cut(entry, 160)),
        lastOutboundSummary: cut(history.lastOutboundSummary, 200),
      },
      strategy: {
        name: cut(strategy.name, 48),
        mustMention: list(strategy.mustMention, 5, (entry) => cut(entry, 160)),
        mustAvoid: list(strategy.mustAvoid, 5, (entry) => cut(entry, 160)),
        acknowledgeOnly: strategy.acknowledgeOnly === true,
        escalate: strategy.escalate === true,
      },
      steps: list(value.steps, 8, (entry) => (entry && typeof entry === 'object'
        ? { key: cut(entry.key, 32), label: cut(entry.label, 40), detail: cut(entry.detail, 240) }
        : null)),
      risks: list(value.risks, 6, (entry) => (entry && typeof entry === 'object'
        ? { kind: cut(entry.kind, 40), detail: cut(entry.detail, 200) }
        : null)),
      style: {
        version: Number.isFinite(style.version) ? style.version : null,
        applied: style.applied === true,
        greeting: cut(style.greeting, 60),
        closing: cut(style.closing, 60),
        targetChars: Number.isFinite(style.targetChars) ? Math.round(style.targetChars) : null,
        // v0.19.1：口吻记忆作用域（platform = 该平台自己的记忆；global = 样本不足时回落）。
        scope: ['platform', 'global', 'none'].includes(style.scope) ? style.scope : null,
        platform: cut(style.platform, 32),
        platformReplies: Number.isFinite(style.platformReplies) ? Math.round(style.platformReplies) : null,
      },
    };
    const fits = () => {
      try {
        return Buffer.byteLength(JSON.stringify(out), 'utf8') <= OUTCOME_LIMITS.reasoningBytes;
      } catch {
        return false;
      }
    };
    if (fits()) return out;
    // 只做两档降级：砍掉大部分步骤与风险；还超就整份放弃（不逐字段抠字节）。
    out.steps = out.steps.slice(0, 2);
    out.risks = out.risks.slice(0, 2);
    return fits() ? out : null;
  }

  /**
   * 规范化「LLM 深写结果」（v0.19.0）。
   *
   * shadow 模式会把 LLM 对照稿存进 suggestion 供人比较；apply 模式正文已被替换，
   * suggestion 留空。error 只留 kind + message（给界面显示降级原因，不存堆栈）。
   * @param {unknown} value - compose 层给的 deep 结果。
   * @returns {object|null} 规范化结果。
   */
  function normalizeDeep(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return {
      mode: ['off', 'shadow', 'apply'].includes(value.mode) ? value.mode : 'off',
      used: value.used === true,
      shadow: value.shadow === true,
      model: typeof value.model === 'string' && value.model.trim()
        ? value.model.trim().slice(0, OUTCOME_LIMITS.deepModel)
        : null,
      latencyMs: Number.isFinite(value.latencyMs) ? Math.max(0, Math.round(value.latencyMs)) : null,
      suggestion: typeof value.suggestion === 'string'
        ? value.suggestion.slice(0, OUTCOME_LIMITS.deepSuggestion)
        : null,
      error: value.error && typeof value.error === 'object'
        ? {
          kind: typeof value.error.kind === 'string' ? value.error.kind.slice(0, 32) : '',
          message: typeof value.error.message === 'string' ? value.error.message.slice(0, OUTCOME_LIMITS.deepError) : '',
        }
        : null,
    };
  }

  /**
   * 规范化「发出结果」。
   *
   * 三类字段的待遇不同：kind 是枚举，非法直接 400（写错了要立刻发现，不能静默存一条
   * 永远统计不到的记录）；数组类按上限收敛（复盘要看的是样本，不是整篇文章）；数字类
   * 非有限数退回默认值。at 由调用方给合法时间就用它（离线补录场景），否则用当前时钟。
   * @param {object} input - 客户端传来的 outcome。
   * @param {{now: string, bodyBefore: string, bodyAfter: string}} context - 上下文。
   * @returns {object} 规范化后的 outcome。
   */
  function normalizeOutcome(input, context) {
    const value = input && typeof input === 'object' ? input : {};
    const kind = value.kind;
    if (!DRAFT_OUTCOME_KINDS.includes(kind)) {
      throw new DraftError(
        'outcome.kind 必须是 ' + DRAFT_OUTCOME_KINDS.join(' / ') + '，收到 ' + JSON.stringify(kind),
      );
    }
    const at =
      typeof value.at === 'string' && value.at.trim() && !Number.isNaN(Date.parse(value.at)) ? value.at : context.now;
    return {
      kind,
      at,
      source: typeof value.source === 'string' ? value.source.slice(0, OUTCOME_LIMITS.source) : '',
      confidence: finiteOr(value.confidence, 0),
      similarity: finiteOr(value.similarity, 0),
      lengthBefore: finiteOr(value.lengthBefore, String(context.bodyBefore ?? '').length),
      lengthAfter: finiteOr(value.lengthAfter, String(context.bodyAfter ?? '').length),
      tags: stringList(value.tags, OUTCOME_LIMITS.tags),
      removed: stringList(value.removed, OUTCOME_LIMITS.removed),
      added: stringList(value.added, OUTCOME_LIMITS.added),
      finalHash:
        typeof value.finalHash === 'string' && value.finalHash.trim()
          ? value.finalHash.trim().slice(0, OUTCOME_LIMITS.hash)
          : hashOf(context.bodyAfter),
    };
  }

  /**
   * 新建或更新一条草稿（按去重键）。
   * @param {object} input - 草稿字段。
   * @returns {{item: object, created: boolean, textPath: string|null}} 结果。
   */
  function upsert(input = {}) {
    const current = load();
    const dedupeKey = dedupeKeyOf(input);
    const caseId = text(input.caseId).trim();
    // 同时按去重键**和** caseId 找：后者能把「早期去重键里带了 storeId」留下的
    // 历史重复一起认出来，做到自愈，而不是每跑一次再多一条。
    const candidates = current.items.filter(
      (item) => item.dedupeKey === dedupeKey || (caseId !== '' && item.caseId === caseId),
    );
    const existing = candidates[0];
    if (candidates.length > 1) {
      const doomed = new Set(candidates.slice(1).map((item) => item.id));
      current.items = current.items.filter((item) => !doomed.has(item.id));
      logger.warn(`草稿库里有 ${doomed.size} 条与 caseId ${caseId} 重复，已合并为一条`);
    }
    const now = clock().toISOString();
    const body = text(input.body);
    if (!body.trim()) throw new DraftError('草稿正文不能为空');
    // 模板基线：调用方（巡逻）传的是套用学习规则之后的最终正文；单独调用时退回 body。
    const generatedBody =
      typeof input.generatedBody === 'string' && input.generatedBody.length > 0 ? text(input.generatedBody) : body;

    if (existing) {
      existing.dedupeKey = dedupeKey;
      existing.updatedAt = now;

      // **人工动过的草稿，巡逻不再覆盖正文。**
      // 「草稿先行、人工审阅」的核心就是别把人改的东西冲掉：改过正文、批过、填进过回复框
      // 的草稿，再扫一次只会刷新到期时间这类会变的元数据，正文原样保留。
      const humanTouched =
        existing.status !== 'draft' ||
        existing.timeline.some((entry) => entry.action === 'edited' || entry.action === 'note' || entry.action === 'status');

      if (humanTouched) {
        existing.dueText = text(input.dueText, 80) || existing.dueText;
        existing.dueMinutes = Number.isFinite(input.dueMinutes) ? input.dueMinutes : existing.dueMinutes;
        existing.lastSeenAt = now;
        existing.timeline.push({
          at: now,
          action: 'regenerated',
          detail: '巡逻重新生成了草稿，但正文/状态已被人动过，保留人工版本（未覆盖）',
        });
        save();
        return { item: existing, created: false, preserved: true, textPath: writeText(existing) };
      }

      existing.body = body;
      // 正文没被人动过 = 基线与正文同步刷新成这一版；本次套用了哪些规则也照实更新。
      existing.generatedBody = generatedBody;
      existing.generatedAt = now;
      existing.generatedRunId = text(input.generatedRunId) || null;
      existing.generatedSource = 'template';
      existing.learned = normalizeLearned(input.learned);
      // v0.19.0：正文没被动过时，推理轨迹/口吻版本/深写结果跟着刷新；
      // 口吻版本只升不降（旧值可能是数字 0，所以用 Number.isFinite 判）。
      existing.reasoning = normalizeReasoning(input.reasoning);
      existing.styleVersion = Number.isFinite(input.styleVersion) ? input.styleVersion : existing.styleVersion;
      existing.deep = normalizeDeep(input.deep);
      existing.notes = Array.isArray(input.notes) ? input.notes.slice(0, 10) : existing.notes;
      existing.intent = text(input.intent) || existing.intent;
      existing.intentLabel = text(input.intentLabel) || existing.intentLabel;
      existing.intentSource = text(input.intentSource) || existing.intentSource;
      existing.orderId = text(input.orderId) || existing.orderId;
      existing.needsHuman = Boolean(input.needsHuman);
      existing.lastSeenAt = now;
      existing.timeline.push({ at: now, action: 'regenerated', detail: '巡逻重新生成了草稿' });
      save();
      return { item: existing, created: false, preserved: false, textPath: writeText(existing) };
    }

    const item = {
      id: nextId(),
      dedupeKey,
      createdAt: now,
      updatedAt: now,
      platform: text(input.platform) || 'amazon',
      storeId: text(input.storeId),
      storeName: text(input.storeName),
      caseId: text(input.caseId),
      buyer: text(input.buyer),
      // 邮箱渠道时 buyer 是显示名；真正要发到的地址单独存一份，排查「草稿投给谁」全靠它。
      buyerAddress: text(input.buyerAddress),
      country: text(input.country),
      subject: text(input.subject, 300),
      dueText: text(input.dueText, 80),
      dueMinutes: Number.isFinite(input.dueMinutes) ? input.dueMinutes : null,
      orderId: text(input.orderId, 40),
      product: text(input.product, 200),
      intent: text(input.intent) || 'inquiry',
      intentLabel: text(input.intentLabel) || '',
      intentSource: text(input.intentSource) || 'none',
      language: input.language && typeof input.language === 'object' ? input.language : { code: 'en', label: '英语' },
      needsHuman: Boolean(input.needsHuman),
      notes: Array.isArray(input.notes) ? input.notes.slice(0, 10) : [],
      body,
      // ── v0.17.0 复盘/学习字段 ──
      // generatedBody 是「人工改动前的模板原文」，周复盘拿它和最终正文做 diff 学习。
      generatedBody,
      generatedAt: now,
      generatedRunId: text(input.generatedRunId) || null,
      generatedSource: input.generatedSource === 'legacy' ? 'legacy' : 'template',
      learned: normalizeLearned(input.learned),
      // ── v0.19.0 推理与深写 ──
      // reasoning 是「这封为什么这么回」的轨迹（白名单 + 4KB 上限）；
      // styleVersion 是当时用的口吻记忆版本（复盘可以据此判断口径漂移）。
      reasoning: normalizeReasoning(input.reasoning),
      styleVersion: Number.isFinite(input.styleVersion) ? input.styleVersion : null,
      deep: normalizeDeep(input.deep),
      // 是否被用进回复框：null=还没发生；auto=巡逻自动填入；manual=人工自己填的。
      filledBy: null,
      filledAt: null,
      // 发出结果只在 recordOutcome 里写，客户端不能直接 patch。
      outcome: null,
      status: 'draft',
      sent: false,
      ticketId: text(input.ticketId) || null,
      source: {
        url: text(input.source?.url),
        inboxUrl: text(input.source?.inboxUrl),
      },
      runId: text(input.runId) || null,
      timeline: [{ at: now, action: 'created', detail: input.runId ? `巡逻 ${input.runId} 生成` : '手工生成' }],
    };
    current.items.push(item);
    save();
    return { item, created: true, textPath: writeText(item) };
  }

  /**
   * 修改一条草稿（正文 / 状态 / 备注 / 谁填的）。
   *
   * 注意这里**不接受 outcome**：发出结果有独立的 recordOutcome 入口，混在一起会让人
   * 以为改个正文就能顺手改统计数字。
   * @param {string} id - 草稿 id。
   * @param {{body?: string, status?: string, note?: string, ticketId?: string, filledBy?: 'auto'|'manual'}} changes - 变更。
   * @param {{expectedRev?: number}} [opts] - 乐观锁。
   * @returns {object} 更新后的草稿。
   */
  function patch(id, changes = {}, opts = {}) {
    const current = load();
    if (Number.isFinite(opts.expectedRev) && opts.expectedRev !== current.rev) {
      throw new DraftError(
        `草稿库已被其它操作修改（当前 rev ${current.rev}，你基于 rev ${opts.expectedRev}），请刷新后重试`,
        409,
      );
    }
    const item = current.items.find((entry) => entry.id === id);
    if (!item) throw new DraftError(`草稿不存在：${id}`, 404);
    if (changes.outcome !== undefined) {
      throw new DraftError('outcome 不能直接修改，请用 recordOutcome 记录发出结果');
    }
    const now = clock().toISOString();
    let touched = false;

    if (changes.body !== undefined) {
      const body = text(changes.body);
      if (!body.trim()) throw new DraftError('草稿正文不能为空');
      if (body !== item.body) {
        item.body = body;
        item.timeline.push({ at: now, action: 'edited', detail: '人工修改了正文' });
        touched = true;
      }
    }
    if (changes.status !== undefined && changes.status !== item.status) {
      if (!DRAFT_STATUSES.includes(changes.status)) {
        throw new DraftError(`status 必须是 ${DRAFT_STATUSES.join(' / ')}，收到 ${JSON.stringify(changes.status)}`);
      }
      const previous = item.status;
      item.status = changes.status;
      item.timeline.push({ at: now, action: 'status', detail: `${previous} → ${changes.status}` });
      touched = true;
    }
    if (changes.ticketId !== undefined) {
      item.ticketId = text(changes.ticketId) || null;
      touched = true;
    }
    // 谁把草稿填进了回复框：auto=巡逻自动填入，manual=人工自己填的。
    // 这是学习层的「这条草稿有没有真的被用」信号，所以**不写 timeline**（避免打乱
    // 现有「最后一条 action 是什么」的断言），只记字段和 filledAt。
    if (changes.filledBy === 'auto' || changes.filledBy === 'manual') {
      item.filledBy = changes.filledBy;
      item.filledAt = now;
      touched = true;
    }
    if (changes.note !== undefined && String(changes.note).trim()) {
      item.timeline.push({ at: now, action: 'note', detail: String(changes.note).trim().slice(0, 500) });
      touched = true;
    }
    if (!touched) return item;
    item.updatedAt = now;
    save();
    writeText(item);
    return item;
  }

  /**
   * 记录一条草稿的「发出结果」—— 每周复盘与回复学习的数据入口（v0.17.0）。
   *
   * 为什么单独一个方法而不是 patch：一次发出结果是一份**事实**（人工最终发了什么、
   * 改了哪些），带幂等语义；patch 是「改当前状态」，两者混用会出现「改了两次正文、
   * 统计被覆盖一次」这种对不上的账。
   *
   * body 的处理：人工最终发出去的文本可能和草稿不一样（在浏览器里又改过）。传了非空
   * 且不同的 body，就把草稿正文更新成**最终版本**并留一条 sent 时间线 —— 复盘看到的
   * 永远是「真的发出去的那一版」。
   * @param {string} id - 草稿 id。
   * @param {{body?: string, outcome: object}} input - 最终正文与结果。
   * @param {{overwrite?: boolean}} [opts] - 已记录过时是否覆盖（默认不覆盖，409）。
   * @returns {object} 更新后的草稿。
   */
  function recordOutcome(id, input = {}, opts = {}) {
    const current = load();
    const item = current.items.find((entry) => entry.id === id);
    if (!item) throw new DraftError(`草稿不存在：${id}`, 404);
    if (item.outcome && opts.overwrite !== true) {
      throw new DraftError('这条草稿已记录过发出结果；如需更正请带上 overwrite 覆盖', 409);
    }
    const now = clock().toISOString();
    const incoming = typeof input.body === 'string' ? input.body : '';
    const nextBody = incoming.trim() !== '' ? incoming : String(item.body ?? '');
    const bodyChanged = incoming.trim() !== '' && incoming !== item.body;
    const outcome = normalizeOutcome(input.outcome, {
      now,
      bodyBefore: String(item.body ?? ''),
      bodyAfter: nextBody,
    });

    if (bodyChanged) {
      item.body = text(nextBody);
      item.timeline.push({ at: now, action: 'sent', detail: '记录最终发出文本（与草稿不同）' });
    }
    item.outcome = outcome;
    item.timeline.push({ at: now, action: 'outcome', detail: `记录发出结果：${outcome.kind}` });
    save();
    writeText(item);
    return item;
  }

  /**
   * 列出草稿。
   * @param {{storeId?: string, status?: string, intent?: string, platform?: string, needsHuman?: boolean|string, q?: string, limit?: number, offset?: number}} [filters] - 筛选。
   * @returns {{total: number, items: object[], counts: object}} 结果。
   */
  function list(filters = {}) {
    const all = load().items;
    const keyword = typeof filters.q === 'string' && filters.q.trim() ? filters.q.trim().toLowerCase() : null;
    const matched = all.filter((item) => {
      if (filters.storeId && item.storeId !== filters.storeId) return false;
      if (filters.status && filters.status !== 'all' && item.status !== filters.status) return false;
      if (filters.intent && item.intent !== filters.intent) return false;
      if (filters.platform && item.platform !== filters.platform) return false;
      if (filters.needsHuman === true || filters.needsHuman === 'true') {
        if (!item.needsHuman) return false;
      }
      if (keyword) {
        const haystack = `${item.buyer} ${item.subject} ${item.orderId} ${item.storeName} ${item.body}`.toLowerCase();
        if (!haystack.includes(keyword)) return false;
      }
      return true;
    });
    const limit = Number.isFinite(filters.limit) && filters.limit > 0 ? Math.floor(filters.limit) : 100;
    const offset = Number.isFinite(filters.offset) && filters.offset > 0 ? Math.floor(filters.offset) : 0;
    const sorted = [...matched].sort((a, b) => {
      // 先按「快到期」排：dueMinutes 小的排前面，没有到期信息的排最后。
      const dueA = Number.isFinite(a.dueMinutes) ? a.dueMinutes : Number.POSITIVE_INFINITY;
      const dueB = Number.isFinite(b.dueMinutes) ? b.dueMinutes : Number.POSITIVE_INFINITY;
      if (dueA !== dueB) return dueA - dueB;
      return String(b.createdAt).localeCompare(String(a.createdAt));
    });
    return {
      total: matched.length,
      items: sorted.slice(offset, offset + limit),
      counts: counts(),
      // 可筛选的店铺/邮箱清单：**基于全部草稿算**，不受当前筛选影响。
      // 否则一按店铺筛完，下拉里的选项就只剩那一个，等于没法换。
      facets: { stores: storeFacets(all) },
    };
  }

  /**
   * 去重的店铺/邮箱清单（给筛选下拉用）。
   * @param {object[]} items - 全部草稿。
   * @returns {Array<{platform: string, storeId: string, storeName: string, total: number}>} 清单。
   */
  function storeFacets(items) {
    const map = new Map();
    for (const item of items) {
      const storeId = item.storeId || '';
      if (!storeId) continue;
      const key = `${item.platform}::${storeId}`;
      const found = map.get(key);
      if (found) found.total += 1;
      else {
        map.set(key, {
          platform: item.platform,
          storeId,
          storeName: item.storeName || storeId,
          total: 1,
        });
      }
    }
    return [...map.values()].sort((a, b) =>
      a.platform === b.platform ? a.storeName.localeCompare(b.storeName) : a.platform.localeCompare(b.platform),
    );
  }

  /** 各类计数。 */
  function counts() {
    const items = load().items;
    const byStatus = Object.fromEntries(DRAFT_STATUSES.map((status) => [status, 0]));
    // 发出结果分布：none = 还没记录过（周复盘最关心的「有多少发了没回填」）。
    const byOutcome = Object.fromEntries([...DRAFT_OUTCOME_KINDS, 'none'].map((kind) => [kind, 0]));
    const byIntent = {};
    const byStore = {};
    for (const item of items) {
      if (byStatus[item.status] !== undefined) byStatus[item.status] += 1;
      byIntent[item.intent] = (byIntent[item.intent] ?? 0) + 1;
      const key = item.storeName || item.storeId || '未知店铺';
      byStore[key] = (byStore[key] ?? 0) + 1;
      if (DRAFT_OUTCOME_KINDS.includes(item.outcome?.kind)) byOutcome[item.outcome.kind] += 1;
      else byOutcome.none += 1;
    }
    // 待补发结果：已经进入「人工处理过」状态、却还没有 outcome 的草稿。
    // 三种算「人工处理过」的信号，任一成立即可：人工填过框 / 人工改过正文 / 已批准。
    const pendingOutcome = items.filter((item) => {
      if (item.outcome) return false;
      if (item.status !== 'approved' && item.status !== 'filled') return false;
      if (item.filledBy === 'manual') return true;
      if (item.status === 'approved') return true;
      return Array.isArray(item.timeline) && item.timeline.some((entry) => entry.action === 'edited');
    }).length;
    return {
      byStatus,
      byOutcome,
      pendingOutcome,
      byIntent,
      byStore,
      needsHuman: items.filter((item) => item.needsHuman).length,
      total: items.length,
    };
  }

  /**
   * 取单条。
   * @param {string} id - 草稿 id。
   * @returns {object|undefined} 草稿。
   */
  function get(id) {
    return load().items.find((item) => item.id === id);
  }

  /**
   * 真删一条草稿，连同它的纯文本副本。
   *
   * 与 `patch(id, {status:'discarded'})` 的区别：那个只是**标记丢弃**，记录和正文都还在，
   * 随时能翻回来；这个是从库里**抹掉**，撤销不了。所以「丢弃」是默认动作，「删除」留给
   * 明确不要了的情况 —— 界面上那一下必须点确认。
   * @param {string} id - 草稿 id。
   * @returns {object|null} 被删掉的那条；不存在时返回 null（交给路由报 404）。
   */
  function remove(id) {
    const current = load();
    const index = current.items.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const [removed] = current.items.splice(index, 1);
    save();
    // 副本不是真相源：删不掉只告警，不让整个删除失败。
    if (persistText) {
      try {
        fs.rmSync(path.join(dir, `${id}.txt`), { force: true });
      } catch (cause) {
        logger.warn(`删草稿副本失败：${cause instanceof Error ? cause.message : cause}`);
      }
    }
    return removed;
  }

  return {
    dir,
    file,
    load,
    list,
    counts,
    get,
    upsert,
    patch,
    recordOutcome,
    remove,
    writeText,
    /** 测试与热切换用。 */
    invalidate() {
      doc = null;
      loadedMtimeMs = -1;
    },
    get rev() {
      return load().rev;
    },
  };
}
