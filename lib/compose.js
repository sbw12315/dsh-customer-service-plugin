/**
 * 草稿「合成器」：把模板基线、上下文推理、口吻记忆、学习规则与可选 LLM 深写串成一条链。
 *
 * v0.18 及以前，巡逻在 builder 之后只做一件事：`learning.apply(built.body)`（学到的
 * 句级规则）。v0.19.0 起，生成一份草稿要经过四层，**顺序固定**：
 *
 *   1. **上下文推理**（lib/reasoning.js，纯函数）：读完整会话（不只最后一句），
 *      判意图置信度、买家语气/急迫度、已给信息、我方已承诺过什么，产出「思考轨迹」；
 *      再据此对模板正文做安全规划（多轮不重复问候、纯致谢短回、已有照片不再索要…）。
 *   2. **口吻记忆**（lib/learning/style.js，来自浏览器抓取的真实回复）：
 *      只读 guidance；`applyMode === 'safe'` 时才套用（与自动规则的信任级别对齐）。
 *   3. **学习规则**（lib/learning.js 的 apply）：句级 drop/replace/insert，保持 v0.17 语义。
 *   4. **LLM 深写**（lib/llm.js，可选）：off / shadow / apply 三档；shadow 只留存对照稿，
 *      apply 校验通过才替换正文。
 *
 * 三条硬约束：
 *   - **任何一层失败都退回上一层的结果**，绝不把巡逻搞挂；
 *   - **不发送、不新增平台动作**：这里只产出文本；
 *   - 没有 composer 时巡逻行为与 v0.18 完全一致（见 lib/patrol.js 的调用点）。
 *
 * @module dsh-customer-service-plugin/lib/compose
 */

/** 学习配置的兜底（设置对象还没归一化时也能工作）。 */
const FALLBACK = Object.freeze({
  enabled: true,
  applyMode: 'safe',
  reasoningEnabled: true,
  deepDraftMode: 'off',
});

/**
 * 从活引用里读学习配置。
 *
 * 刻意每次都现读 `settings.learning`：设置页保存是**就地合并**，捕获一次会让人
 * 「刚打开深写、巡逻还用 off」这种问题查半天。
 * @param {object} settings - 设置对象。
 * @returns {{enabled:boolean, applyMode:string, reasoningEnabled:boolean, deepDraftMode:string}} 配置。
 */
export function readLearningConfig(settings) {
  const learning = settings?.learning && typeof settings.learning === 'object' ? settings.learning : {};
  return {
    enabled: learning.enabled !== false,
    applyMode: ['off', 'review', 'safe'].includes(learning.applyMode) ? learning.applyMode : FALLBACK.applyMode,
    reasoningEnabled: learning.reasoningEnabled !== false,
    deepDraftMode: ['off', 'shadow', 'apply'].includes(learning.deepDraftMode)
      ? learning.deepDraftMode
      : FALLBACK.deepDraftMode,
  };
}

/**
 * 建一个草稿合成器。
 * @param {{
 *   learning?: object|null,
 *   reasoning?: object|null,
 *   deepDraft?: object|null,
 *   settings?: object,
 *   logger?: {warn?: Function},
 * }} options - 依赖（全部可选；缺哪个就少哪一层）。
 * @returns {{compose: Function, enabled: Function}} 合成器。
 */
export function createDraftComposer(options = {}) {
  const learning = options.learning ?? null;
  const reasoning = options.reasoning ?? null;
  const deepDraft = options.deepDraft ?? null;
  const settings = options.settings ?? {};
  const logger = options.logger ?? {};

  /** 记一条 warn（学习/推理/LLM 都不许把巡逻搞挂）。 */
  function warn(message, cause) {
    try {
      const detail = cause instanceof Error ? cause.message : cause === undefined ? '' : String(cause);
      logger.warn?.(`[compose] ${message}${detail ? '：' + detail : ''}`);
    } catch {
      /* 日志失败不影响生成 */
    }
  }

  /** 配置是否开启（关掉时保持 v0.18 的纯模板行为）。 */
  function enabled() {
    return readLearningConfig(settings).enabled;
  }

  /**
   * 合成一份草稿。
   *
   * @param {object} input - 入参。
   * @param {object} input.built - builder 的输出（body/intent/language/notes…）。
   * @param {object} input.thread - 适配器读到的会话（messages/lastInbound/buyer…）。
   * @param {object} input.target - 巡逻的列表项（buyer/subject/orderId…）。
   * @param {object} input.source - 店铺/邮箱（storeId/storeName/platformName）。
   * @param {string} input.platform - 渠道 id。
   * @returns {Promise<{body:string, learned:object|null, reasoning:object|null, styleVersion:number|null, deep:object|null, notes:string[]}>} 结果。
   */
  async function compose(input = {}) {
    const built = input.built && typeof input.built === 'object' ? input.built : {};
    const result = {
      body: typeof built.body === 'string' ? built.body : '',
      learned: null,
      reasoning: null,
      styleVersion: null,
      deep: null,
      notes: [],
    };
    const cfg = readLearningConfig(settings);
    if (!cfg.enabled) return result;

    const platform = typeof input.platform === 'string' ? input.platform : '';
    const thread = input.thread && typeof input.thread === 'object' ? input.thread : {};
    const target = input.target && typeof input.target === 'object' ? input.target : {};
    const source = input.source && typeof input.source === 'object' ? input.source : {};
    let reasoningResult = null;
    let guidance = null;

    /* 1) 上下文推理（纯函数，失败只跳过） */
    if (cfg.reasoningEnabled && reasoning && typeof reasoning.analyzeConversation === 'function') {
      try {
        reasoningResult = reasoning.analyzeConversation({
          platform,
          thread,
          target,
          built,
          style: null,
          storeName: source.storeName ?? '',
        });
      } catch (cause) {
        warn('上下文推理失败，改用模板原文', cause);
      }
    }

    /* 2) 口吻记忆（只有 safe 档才套用：自动学到的东西要按自动规则的信任级别用） */
    if (cfg.applyMode === 'safe' && learning && typeof learning.styleGuidanceFor === 'function') {
      try {
        guidance = learning.styleGuidanceFor({
          platform,
          intent: built.intent,
          language: built.language?.code ?? 'en',
        });
      } catch (cause) {
        warn('读取口吻记忆失败', cause);
        guidance = null;
      }
    }
    result.styleVersion = Number.isFinite(guidance?.version) ? guidance.version : null;
    if (reasoningResult && typeof reasoningResult === 'object') {
      reasoningResult.style = {
        version: Number.isFinite(guidance?.version) ? guidance.version : null,
        applied: false,
        greeting: guidance?.greeting ?? null,
        closing: guidance?.closing ?? null,
        targetChars: Number.isFinite(guidance?.targetChars) ? guidance.targetChars : null,
        // v0.19.1：本封用的是该平台自己的口吻记忆（platform）还是回落全局（global）——
        // 进草稿留痕，复盘时能看出「这封 TikTok 草稿是不是还在用全局口吻」。
        scope: typeof guidance?.scope === 'string' ? guidance.scope : null,
        platform: typeof guidance?.platform === 'string' ? guidance.platform : null,
        platformReplies: Number.isFinite(guidance?.platformReplies) ? guidance.platformReplies : null,
      };
    }

    /* 3) 按推理结果规划正文（对模板的确定性安全改写） */
    if (reasoningResult && reasoning && typeof reasoning.planBody === 'function') {
      try {
        const planned = reasoning.planBody({ built, reasoning: reasoningResult, style: guidance });
        if (planned && typeof planned.body === 'string' && planned.body.trim() !== '') {
          const changed = planned.body !== result.body;
          result.body = planned.body;
          result.notes = Array.isArray(planned.notes) ? planned.notes.filter((note) => typeof note === 'string').slice(0, 6) : [];
          if (reasoningResult.style) reasoningResult.style.applied = changed || Boolean(guidance);
        }
      } catch (cause) {
        warn('按上下文改写正文失败，改用模板原文', cause);
      }
    }

    /* 4) 学习规则（v0.17 语义；learning.apply 自己处理 applyMode/开关） */
    if (learning && typeof learning.apply === 'function') {
      try {
        const applied = learning.apply(result.body, {
          intent: built.intent,
          platform,
          storeId: source.storeId,
        });
        if (applied && typeof applied === 'object') {
          if (typeof applied.body === 'string' && applied.body.trim() !== '') result.body = applied.body;
          result.learned = {
            profileVersion: Number.isFinite(applied.profileVersion) ? applied.profileVersion : null,
            ruleIds: Array.isArray(applied.ruleIds)
              ? applied.ruleIds.filter((id) => typeof id === 'string' && id.trim() !== '').slice(0, 8)
              : [],
          };
        }
      } catch (cause) {
        warn('学习规则套用失败，继续用上一层的正文', cause);
        result.learned = null;
      }
    }

    /* 5) LLM 深写（off 不调用；失败/不可用都只记录，不影响正文） */
    if (cfg.deepDraftMode !== 'off') {
      const mode = cfg.deepDraftMode;
      try {
        const available = Boolean(deepDraft && typeof deepDraft.draft === 'function' && deepDraft.available?.() === true);
        if (!available) {
          result.deep = { mode, used: false, shadow: false, error: { kind: 'unavailable', message: '宿主没有可用的 llm 服务' } };
        } else {
          const deep = await deepDraft.draft({
            input: { platform, storeName: source.storeName ?? '', target, thread, built },
            baselineBody: result.body,
            style: guidance,
            reasoning: reasoningResult,
          });
          if (deep && typeof deep === 'object' && typeof deep.body === 'string' && deep.body.trim() !== '' && !deep.error) {
            const accepted = mode === 'apply' && deep.used === true;
            if (accepted) result.body = deep.body;
            result.deep = {
              mode,
              used: accepted,
              shadow: mode === 'shadow',
              model: typeof deep.model === 'string' ? deep.model : null,
              latencyMs: Number.isFinite(deep.latencyMs) ? deep.latencyMs : null,
              suggestion: mode === 'shadow' ? deep.body : null,
              error: null,
            };
          } else {
            result.deep = {
              mode,
              used: false,
              shadow: mode === 'shadow',
              model: typeof deep?.model === 'string' ? deep.model : null,
              latencyMs: Number.isFinite(deep?.latencyMs) ? deep.latencyMs : null,
              suggestion: null,
              error: deep?.error && typeof deep.error === 'object' ? deep.error : { kind: 'invalid', message: 'LLM 输出未通过校验' },
            };
          }
        }
      } catch (cause) {
        warn('LLM 深写失败，保留模板正文', cause);
        result.deep = { mode, used: false, shadow: false, error: { kind: 'error', message: 'LLM 深写异常' } };
      }
    }

    // 最后兜底：正文绝不能为空（空正文会让 drafts.upsert 抛 400，整条草稿丢失）。
    if (!result.body.trim()) result.body = typeof built.body === 'string' ? built.body : '';
    result.reasoning = reasoningResult;
    return result;
  }

  return { compose, enabled };
}
