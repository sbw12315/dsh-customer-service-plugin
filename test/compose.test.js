import assert from 'node:assert/strict';
import test from 'node:test';
import { createDraftComposer, readLearningConfig } from '../lib/compose.js';

const silent = { warn: () => {} };

/** 造一个最小 built。 */
function built(body = 'Hello buyer,\n\nThank you for contacting us.\n\nBest regards,\n\nFUSOU Customer Service') {
  return {
    body,
    intent: 'inquiry',
    intentLabel: '一般咨询',
    language: { code: 'en', label: '英语' },
    needsHuman: false,
    notes: ['模板备注'],
  };
}

/** 造一个 learning 桩：记录调用顺序。 */
function fakeLearning(options = {}) {
  const calls = [];
  return {
    calls,
    apply(body, ctx) {
      calls.push(['apply', body, ctx]);
      if (options.applyThrows) throw new Error('学习服务坏了');
      return {
        body: options.applyBody ?? body.replace('Thank you for contacting us.', 'Thanks for reaching out.'),
        profileVersion: 7,
        ruleIds: ['r1'],
      };
    },
    styleGuidanceFor(query) {
      calls.push(['styleGuidanceFor', query]);
      return {
        version: 3,
        replies: 40,
        greeting: 'Hi {name},',
        closing: 'Best regards,',
        targetChars: 300,
        phrases: ['Thanks for reaching out.'],
        prompt: 'Keep it short.',
        // v0.19.1：口吻记忆的平台作用域（compose 要把它写进草稿的 reasoning.style）。
        scope: 'platform',
        platform: 'amazon',
        platformReplies: 40,
      };
    },
  };
}

/** 造一个 reasoning 桩。 */
function fakeReasoning(options = {}) {
  const calls = [];
  return {
    calls,
    analyzeConversation(input) {
      calls.push(['analyzeConversation', input]);
      if (options.analyzeThrows) throw new Error('推理坏了');
      return {
        version: 1,
        intent: 'inquiry',
        intentConfidence: 'high',
        buyer: { tone: 'neutral', urgency: 'normal', asks: [], unresolved: [], repeated: false },
        history: { inbound: 1, outbound: 0, priorPromises: [], lastOutboundSummary: '' },
        strategy: { name: 'investigate', mustMention: [], mustAvoid: [], acknowledgeOnly: false, escalate: false },
        steps: [{ key: 'intent', label: '判意图', detail: '一般咨询' }],
        risks: [],
        style: null,
      };
    },
    planBody({ built: base }) {
      calls.push(['planBody']);
      if (options.planThrows) throw new Error('规划坏了');
      return { body: base.body + '\n\nPlanned line.', applied: ['multi_turn'], notes: ['已结合上下文'] };
    },
  };
}

/** 造一个 deep draft 桩。 */
function fakeDeep(options = {}) {
  const calls = [];
  return {
    calls,
    available: () => options.available !== false,
    draft: async (input) => {
      calls.push(['draft', input]);
      if (options.throws) throw new Error('LLM 挂了');
      if (options.invalid) return { body: '', model: 'x', latencyMs: 5, used: false, shadow: false, error: { kind: 'invalid', message: '未通过校验' } };
      return {
        body: options.body ?? 'Deep draft body with context.',
        model: 'deepseek-chat',
        latencyMs: 12,
        used: options.used !== false,
        shadow: false,
        error: null,
      };
    },
  };
}

/** 造 settings（活引用）。 */
function settingsWith(patch = {}) {
  return {
    learning: {
      enabled: true,
      applyMode: 'safe',
      reasoningEnabled: true,
      deepDraftMode: 'off',
      deepDraftTimeoutMs: 20,
      ...patch,
    },
  };
}

test('readLearningConfig：默认值与非法值都收敛到安全档', () => {
  assert.equal(readLearningConfig({}).enabled, true);
  assert.equal(readLearningConfig({}).applyMode, 'safe');
  assert.equal(readLearningConfig({ learning: { applyMode: 'wat' } }).applyMode, 'safe');
  assert.equal(readLearningConfig({ learning: { deepDraftMode: 'wat' } }).deepDraftMode, 'off');
  assert.equal(readLearningConfig({ learning: { enabled: false } }).enabled, false);
  assert.equal(readLearningConfig(null).reasoningEnabled, true);
});

test('compose：学习总开关关闭时保持模板原文，不调用任何一层', async () => {
  const learning = fakeLearning();
  const reasoning = fakeReasoning();
  const deep = fakeDeep();
  const composer = createDraftComposer({
    learning,
    reasoning,
    deepDraft: deep,
    settings: settingsWith({ enabled: false }),
    logger: silent,
  });
  const base = built();
  const out = await composer.compose({ built: base, thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.equal(out.body, base.body);
  assert.equal(out.learned, null);
  assert.equal(out.reasoning, null);
  assert.equal(out.deep, null);
  assert.equal(learning.calls.length, 0);
  assert.equal(reasoning.calls.length, 0);
  assert.equal(composer.enabled(), false);
});

test('compose：推理 → 口吻 → 规则 的顺序与结果', async () => {
  const learning = fakeLearning();
  const reasoning = fakeReasoning();
  const composer = createDraftComposer({
    learning,
    reasoning,
    settings: settingsWith({ applyMode: 'safe' }),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  // 规则层最后改写正文
  assert.match(out.body, /Thanks for reaching out\./);
  assert.match(out.body, /Planned line\./);
  assert.equal(out.learned.profileVersion, 7);
  assert.deepEqual(out.learned.ruleIds, ['r1']);
  assert.equal(out.styleVersion, 3);
  assert.equal(out.reasoning.style.version, 3);
  assert.equal(out.reasoning.style.applied, true);
  // v0.19.1：按平台取记忆的作用域要留痕（复盘能看出用的是平台记忆还是全局）。
  assert.equal(out.reasoning.style.scope, 'platform');
  assert.equal(out.reasoning.style.platform, 'amazon');
  assert.equal(out.reasoning.style.platformReplies, 40);
  assert.deepEqual(reasoning.calls.map((entry) => entry[0]), ['analyzeConversation', 'planBody']);
  assert.deepEqual(learning.calls.map((entry) => entry[0]), ['styleGuidanceFor', 'apply']);
  // 推理阶段补的备注要并进 notes
  assert.ok(out.notes.includes('已结合上下文'));
});

test('compose：applyMode 不是 safe 时不读取/不套用自动口吻记忆', async () => {
  const learning = fakeLearning();
  const composer = createDraftComposer({
    learning,
    reasoning: fakeReasoning(),
    settings: settingsWith({ applyMode: 'review' }),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.equal(learning.calls.some((entry) => entry[0] === 'styleGuidanceFor'), false);
  assert.equal(out.styleVersion, null);
});

test('compose：推理抛错时退回模板，但学习规则仍然生效', async () => {
  const learning = fakeLearning();
  const reasoning = fakeReasoning({ analyzeThrows: true });
  const composer = createDraftComposer({
    learning,
    reasoning,
    settings: settingsWith(),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.equal(out.reasoning, null);
  assert.match(out.body, /Thanks for reaching out\./);
});

test('compose：规划抛错时保留模板原文（但规则仍可改）', async () => {
  const learning = fakeLearning({ applyBody: undefined });
  const reasoning = fakeReasoning({ planThrows: true });
  const composer = createDraftComposer({
    learning,
    reasoning,
    settings: settingsWith(),
    logger: silent,
  });
  const base = built();
  const out = await composer.compose({ built: base, thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.ok(out.body.length > 0);
  assert.equal(out.notes.includes('已结合上下文'), false);
});

test('compose：学习规则抛错时继续用上一层的正文', async () => {
  const learning = fakeLearning({ applyThrows: true });
  const reasoning = fakeReasoning();
  const composer = createDraftComposer({
    learning,
    reasoning,
    settings: settingsWith(),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.match(out.body, /Planned line\./);
  assert.equal(out.learned, null);
});

test('compose：deep=off 时完全不调用 LLM', async () => {
  const deep = fakeDeep();
  const composer = createDraftComposer({
    learning: fakeLearning(),
    reasoning: fakeReasoning(),
    deepDraft: deep,
    settings: settingsWith({ deepDraftMode: 'off' }),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.equal(out.deep, null);
  assert.equal(deep.calls.length, 0);
});

test('compose：deep=shadow 只留对照稿，不替换正文', async () => {
  const deep = fakeDeep({ body: 'LLM candidate body.' });
  const composer = createDraftComposer({
    learning: fakeLearning(),
    reasoning: fakeReasoning(),
    deepDraft: deep,
    settings: settingsWith({ deepDraftMode: 'shadow' }),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.equal(out.deep.shadow, true);
  assert.equal(out.deep.used, false);
  assert.equal(out.deep.suggestion, 'LLM candidate body.');
  assert.doesNotMatch(out.body, /LLM candidate body/);
});

test('compose：deep=apply 校验通过才替换正文', async () => {
  const deep = fakeDeep({ body: 'LLM candidate body.' });
  const composer = createDraftComposer({
    learning: fakeLearning(),
    reasoning: fakeReasoning(),
    deepDraft: deep,
    settings: settingsWith({ deepDraftMode: 'apply' }),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.equal(out.deep.used, true);
  assert.equal(out.deep.model, 'deepseek-chat');
  assert.equal(out.body, 'LLM candidate body.');
  // prompt 入参里要带上正文基线与口吻建议
  assert.ok(deep.calls.length === 1);
  assert.ok(typeof deep.calls[0][1].baselineBody === 'string');
  assert.equal(deep.calls[0][1].style.version, 3);
});

test('compose：LLM 校验不通过时回退，不替换正文', async () => {
  const deep = fakeDeep({ invalid: true });
  const composer = createDraftComposer({
    learning: fakeLearning(),
    reasoning: fakeReasoning(),
    deepDraft: deep,
    settings: settingsWith({ deepDraftMode: 'apply' }),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.equal(out.deep.used, false);
  assert.equal(out.deep.error.kind, 'invalid');
  assert.doesNotMatch(out.body, /LLM candidate/);
});

test('compose：宿主没有 llm 服务时降级并记录 unavailable', async () => {
  const deep = fakeDeep({ available: false });
  const composer = createDraftComposer({
    learning: fakeLearning(),
    reasoning: fakeReasoning(),
    deepDraft: deep,
    settings: settingsWith({ deepDraftMode: 'apply' }),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.equal(out.deep.used, false);
  assert.equal(out.deep.error.kind, 'unavailable');
});

test('compose：LLM 抛错不影响正文', async () => {
  const deep = fakeDeep({ throws: true });
  const composer = createDraftComposer({
    learning: fakeLearning(),
    reasoning: fakeReasoning(),
    deepDraft: deep,
    settings: settingsWith({ deepDraftMode: 'apply' }),
    logger: silent,
  });
  const out = await composer.compose({ built: built(), thread: {}, target: {}, source: {}, platform: 'amazon' });
  assert.ok(out.body.length > 0);
  assert.equal(out.deep.used, false);
});
