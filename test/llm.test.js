/**
 * lib/llm.js 的单元测试（v0.19.0 T3）。
 *
 * 全部用 fake llm 对象，不联网、不 import 宿主包。覆盖契约 §5.2：
 *   - 宿主没有 llm / 接口缺失 / 抛错 / 超时 → available false 或降级返回 error，绝不抛；
 *   - shadow / apply / off 三种档位语义；
 *   - validateDeepBody 的硬校验（订单号/邮箱/链接/退款断言/中文/长度/段数）；
 *   - prompt 必须包含上下文、订单号 internal 标注、口吻 guidance、口径与 JSON 输出要求；
 *   - 最多 1 次重试；
 *   - 不 import 任何 @deepseek-ai/*（源码断言）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildDeepPrompt,
  createDeepDraftService,
  normalizeDeepBody,
  parseDeepOutput,
  resolveTimeoutMs,
  validateDeepBody,
} from '../lib/llm.js';

const ORDER = '123-4567890-1234567';
const STORE = 'Amazon-Testbrand-管理员';
const GOOD_REPLY = [
  'Hi,',
  'Thank you for sending the photo of the damaged part. We have everything we need to arrange the free replacement part and share the tracking details with you here. You do not need to return the item or pay anything for it.',
  'Best regards,',
  'Testbrand Customer Service',
].join('\n\n');

/** 造一个只用来测试的假 llm（鸭子类型与宿主一致：listProviders/listModels/prepareCall/stream）。 */
function makeFakeLlm(options = {}) {
  const state = {
    prepareCalls: 0,
    streamCalls: 0,
    prompts: [],
    requests: [],
    configs: [],
  };
  // 默认返回合法的 { analysis, reply } JSON（draft 会解析 JSON 再校验正文）。
  const replyText = options.replyText ?? JSON.stringify({ analysis: 'buyer already sent the photo', reply: GOOD_REPLY });
  const throwOn = options.throwOn ?? null; // 'prepareCall' | 'iterate'
  const hang = options.hang === true;
  const delayMs = options.delayMs ?? 0;

  function makeStream(request, callIndex) {
    state.streamCalls += 1;
    state.prompts.push(request.messages);
    state.requests.push(request);
    return (async function* fakeStream() {
      if (hang) {
        await new Promise(() => {});
        return;
      }
      if (throwOn === 'iterate') throw new Error('iterate boom');
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (Array.isArray(options.chunks)) {
        for (const chunk of options.chunks) yield chunk;
        return;
      }
      const text = typeof replyText === 'function' ? replyText(callIndex) : replyText;
      yield { type: 'text-delta', index: 0, text };
      const kind = options.finishKind ?? 'completed';
      const finish = kind === 'completed'
        ? { type: 'finish', reason: { kind: 'completed' } }
        : { type: 'finish', reason: { kind, failure: { message: 'provider failed', code: 'PROVIDER_ERROR' } } };
      yield finish;
    })();
  }

  const llm = {
    listProviders() {
      if (options.listProvidersThrows) throw new Error('providers boom');
      if (options.providers) return options.providers;
      return [{ id: 'fake', name: 'Fake Provider' }];
    },
    async listModels(provider) {
      if (options.listModelsThrows) throw new Error('models boom');
      if (options.models) return options.models;
      return [{ provider, id: 'fake-model', name: 'Fake Model' }];
    },
  };
  if (options.streamOnly) {
    llm.stream = (request) => {
      state.streamCalls += 1;
      state.prompts.push(request.messages);
      state.requests.push(request);
      const index = state.streamCalls;
      return (async function* legacyStream() {
        const text = typeof replyText === 'function' ? replyText(index) : replyText;
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'finish', reason: { kind: 'completed' } };
      })();
    };
  } else {
    llm.prepareCall = async (config) => {
      state.prepareCalls += 1;
      state.configs.push(config);
      if (throwOn === 'prepareCall') throw new Error('prepare boom');
      const preparedConfig = options.extraConfig ? { ...config, ...options.extraConfig } : { ...config };
      return {
        config: preparedConfig,
        stream: (request) => makeStream(request, state.streamCalls + 1),
      };
    };
  }
  return { llm, state };
}

/** 造一份最小可用的深写入参（与 compose.js 传给 draft 的形状一致）。 */
function makeDraftParams(overrides = {}) {
  const thread = {
    messages: [
      { dir: 'in', body: 'The bed frame arrived damaged. I need a replacement part please.' },
      { dir: 'out', body: 'Hello Testbuyer, We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set. Please reply here with a photo of the damaged part. Best regards, Testbrand Customer Service' },
      { dir: 'in', body: 'Here is the photo of the damaged part.' },
    ],
    buyer: 'Testbuyer',
    subject: 'Damaged or defective item: Request a replacement item',
    orderId: ORDER,
  };
  return {
    input: {
      platform: 'amazon',
      storeName: STORE,
      target: { buyer: 'Testbuyer', orderId: ORDER },
      thread,
      built: {
        intent: 'replacement',
        intentLabel: '换货 / 补件',
        language: { code: 'en', label: '英语' },
        orderId: ORDER,
        body: 'Hello Testbuyer,\n\nThank you for reaching out. We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set.\n\nBest regards,\n\nTestbrand Customer Service',
        notes: [],
        needsHuman: false,
      },
    },
    baselineBody: 'Hello Testbuyer,\n\nThank you for reaching out. We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set.\n\nBest regards,\n\nTestbrand Customer Service',
    style: { version: 3, greeting: 'Hi {name},', closing: 'Kind regards,', targetChars: 420 },
    reasoning: {
      intent: 'replacement',
      intentConfidence: 'high',
      buyer: { tone: 'neutral', urgency: 'normal', asks: ['want a replacement part'], unresolved: [], repeated: false },
      history: { inbound: 2, outbound: 1, priorPromises: ['free replacement part'], lastOutboundSummary: '我方上次回复：要求提供照片' },
      strategy: { name: 'apologize_and_replace', mustMention: ['free of charge', 'part only'], mustAvoid: ['new order number'], acknowledgeOnly: false, escalate: false },
      risks: [{ kind: 'missing_photo', detail: 'x' }],
    },
    ...overrides,
  };
}

/** 把 settings 包成插件设置形状。 */
function makeSettings(mode, timeoutSeconds) {
  return { learning: { deepDraftMode: mode, ...(timeoutSeconds === undefined ? {} : { deepDraftTimeoutMs: timeoutSeconds }) } };
}

/* ================================================================== *
 * available() / mode()
 * ================================================================== */

test('available：宿主没有 llm 服务 -> false', () => {
  const cases = [
    () => null,
    () => undefined,
    () => { throw new Error('llm 未就绪'); },
    () => ({}),
    () => ({ listProviders: () => [] }),
    () => ({ listProviders: () => 'bad' }),
  ];
  for (const getLlm of cases) {
    const service = createDeepDraftService({ getLlm, settings: makeSettings('apply') });
    assert.equal(service.available(), false);
  }
  // 没传 getLlm
  assert.equal(createDeepDraftService({}).available(), false);
});

test('available：宿主有 llm 且能解析 provider -> true', () => {
  const { llm } = makeFakeLlm();
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply') });
  assert.equal(service.available(), true);
});

test('available：只有 prepareCall、没有 listProviders 也没有默认模型 -> false（无法解析 model）', () => {
  const llm = { prepareCall: async () => ({ config: {}, stream: () => (async function* () {})() }) };
  const service = createDeepDraftService({ getLlm: () => llm });
  assert.equal(service.available(), false);
});

test('available：注入 getDefaultModel 后即使没有 listProviders 也可用', () => {
  const { llm } = makeFakeLlm();
  llm.listProviders = () => { throw new Error('boom'); };
  const service = createDeepDraftService({
    getLlm: () => llm,
    getDefaultModel: () => ({ provider: 'fake', model: 'fake-model' }),
  });
  assert.equal(service.available(), true);
});

test('mode：读 settings.learning.deepDraftMode 的合法值，非法/缺失退回 off，且随设置变化生效', () => {
  const settings = makeSettings('apply');
  const service = createDeepDraftService({ getLlm: () => null, settings });
  assert.equal(service.mode(), 'apply');
  settings.learning.deepDraftMode = 'shadow';
  assert.equal(service.mode(), 'shadow');
  settings.learning.deepDraftMode = 'bad';
  assert.equal(service.mode(), 'off');
  delete settings.learning.deepDraftMode;
  assert.equal(service.mode(), 'off');
  assert.equal(createDeepDraftService({ settings: null }).mode(), 'off');
});

test('resolve：没有 llm 时返回 unavailable，不抛', async () => {
  const service = createDeepDraftService({ getLlm: () => null });
  const result = await service.resolve();
  assert.equal(result.error.kind, 'unavailable');
  assert.equal(result.provider, null);
});

/* ================================================================== *
 * draft()：成功路径与档位语义
 * ================================================================== */

test('draft apply：成功时 used true、替换正文、带 model 与 latencyMs', async () => {
  const { llm, state } = makeFakeLlm();
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply'), clock: () => new Date('2026-11-03T00:00:00Z') });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.error, null);
  assert.equal(result.used, true);
  assert.equal(result.shadow, false);
  assert.equal(result.body, normalizeDeepBody(GOOD_REPLY));
  assert.equal(result.model, 'fake-model');
  assert.equal(typeof result.latencyMs, 'number');
  assert.ok(result.latencyMs >= 0);
  assert.equal(state.prepareCalls, 1);
  // 请求必须带 provider/model/messages，messages 是 system+user 两条纯文本。
  const request = state.requests[0];
  assert.equal(request.provider, 'fake');
  assert.equal(request.model, 'fake-model');
  assert.equal(Array.isArray(request.messages), true);
  assert.equal(request.messages.length, 2);
  for (const message of request.messages) {
    assert.ok(['system', 'user'].includes(message.role));
    assert.equal(Array.isArray(message.content), true);
    assert.equal(message.content[0].type, 'text');
    assert.equal(typeof message.content[0].text, 'string');
  }
});

test('draft shadow：有对照稿但 used false、shadow true、error null', async () => {
  const { llm } = makeFakeLlm();
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('shadow') });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(result.shadow, true);
  assert.equal(result.error, null);
  assert.equal(result.body, normalizeDeepBody(GOOD_REPLY));
});

test('draft：档位 off 时不调用宿主 llm，返回 error(off) + 模板正文', async () => {
  const { llm, state } = makeFakeLlm();
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('off') });
  const params = makeDraftParams();
  const result = await service.draft(params);
  assert.equal(state.prepareCalls, 0);
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'off');
  assert.equal(result.body, params.baselineBody);
});

test('draft：宿主没有 llm -> error(unavailable)，正文回退模板，不抛', async () => {
  const service = createDeepDraftService({ getLlm: () => null, settings: makeSettings('apply') });
  const params = makeDraftParams();
  const result = await service.draft(params);
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'unavailable');
  assert.equal(result.body, params.baselineBody);
});

test('draft：getLlm 抛错 -> error(unavailable)，不抛给调用方', async () => {
  const service = createDeepDraftService({ getLlm: () => { throw new Error('boom'); }, settings: makeSettings('apply') });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'unavailable');
});

test('draft：宿主没有注册 provider -> error(unavailable)', async () => {
  const { llm } = makeFakeLlm({ providers: [] });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply') });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'unavailable');
  assert.match(result.error.message, /provider/);
});

test('draft：provider 都没有模型（缺 API Key）-> error(unavailable)', async () => {
  const { llm } = makeFakeLlm({ models: [] });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply') });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'unavailable');
  assert.match(result.error.message, /模型/);
});

test('draft：优先选 deepseek provider 与 deepseek-flash 模型', async () => {
  const requests = [];
  const llm = {
    listProviders: () => [{ id: 'other', name: 'Other' }, { id: 'deepseek', name: 'DeepSeek' }],
    listModels: async (provider) => (provider === 'deepseek'
      ? [{ provider, id: 'deepseek-reasoner' }, { provider, id: 'deepseek-flash' }]
      : [{ provider, id: 'other-model' }]),
    prepareCall: async (config) => {
      requests.push(config);
      return { config: { ...config }, stream: () => (async function* () {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ analysis: 'deepseek route', reply: GOOD_REPLY }) };
        yield { type: 'finish', reason: { kind: 'completed' } };
      })() };
    },
  };
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply') });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.error, null);
  assert.equal(requests[0].provider, 'deepseek');
  assert.equal(requests[0].model, 'deepseek-flash');
});

test('draft：prepared.config 的默认值会带进请求（不违反宿主 callConfigEquals）', async () => {
  const { llm, state } = makeFakeLlm({ extraConfig: { temperature: 0.3 } });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply') });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.error, null);
  const request = state.requests[0];
  assert.equal(request.temperature, 0.3);
  assert.equal(request.provider, 'fake');
  assert.equal(request.model, 'fake-model');
});

test('draft：兼容只有 stream 的旧版本宿主', async () => {
  const { llm, state } = makeFakeLlm({ streamOnly: true });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply') });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.error, null);
  assert.equal(result.used, true);
  assert.equal(state.streamCalls, 1);
});

test('draft：只有 block-end block.text 的实现也能取到正文', async () => {
  const { llm } = makeFakeLlm({
    chunks: [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ analysis: 'block only', reply: GOOD_REPLY }) } },
      { type: 'finish', reason: { kind: 'completed' } },
    ],
  });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply') });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.error, null);
  assert.equal(result.body, normalizeDeepBody(GOOD_REPLY));
});

/* ================================================================== *
 * draft()：失败降级
 * ================================================================== */

test('draft：超时 -> error(timeout)、used false、不重试、不抛', async () => {
  const { llm, state } = makeFakeLlm({ hang: true });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply'), timeoutMs: 60 });
  const startedAt = Date.now();
  const result = await service.draft(makeDraftParams());
  const cost = Date.now() - startedAt;
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'timeout');
  assert.equal(state.prepareCalls, 1, '超时不重试');
  assert.ok(cost < 2000, '超时应在预算附近返回，实际 ' + cost + 'ms');
});

test('draft：prepareCall 抛错 -> error(llm_error)、最多重试 1 次', async () => {
  const { llm, state } = makeFakeLlm({ throwOn: 'prepareCall' });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply'), timeoutMs: 1000 });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'llm_error');
  assert.equal(state.prepareCalls, 2, '首次 + 1 次重试');
});

test('draft：流迭代抛错 -> error(llm_error)、重试 1 次', async () => {
  const { llm, state } = makeFakeLlm({ throwOn: 'iterate' });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply'), timeoutMs: 1000 });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'llm_error');
  assert.equal(state.streamCalls, 2);
});

test('draft：finish reason 为 error -> error(llm_error)', async () => {
  const { llm } = makeFakeLlm({ finishKind: 'error' });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply'), timeoutMs: 1000 });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'llm_error');
});

test('draft：模型输出不是 JSON -> error(invalid_json)、重试后仍失败', async () => {
  const { llm, state } = makeFakeLlm({ replyText: 'Sure! Here is your reply: it is on the way.' });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply'), timeoutMs: 1000 });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'invalid_json');
  assert.equal(state.streamCalls, 2);
});

test('draft：首次输出坏 JSON、第二次正常 -> 重试成功 used true', async () => {
  const { llm, state } = makeFakeLlm({
    replyText: (call) => (call === 1 ? 'not json at all' : JSON.stringify({ analysis: 'ok', reply: GOOD_REPLY })),
  });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply'), timeoutMs: 1000 });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.error, null);
  assert.equal(result.used, true);
  assert.equal(state.streamCalls, 2);
});

test('draft：校验失败（正文含订单号）-> error(validation)，原因里带拦截项', async () => {
  const badReply = 'Hi, we checked order ' + ORDER + ' for you. We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set. Best regards, Testbrand Customer Service';
  const { llm } = makeFakeLlm({ replyText: JSON.stringify({ analysis: 'ok', reply: badReply }) });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply'), timeoutMs: 1000 });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(result.error.kind, 'validation');
  assert.match(result.error.message, /订单号/);
});

test('draft：校验失败时正文回退模板（不会把脏输出交出去）', async () => {
  const badReply = 'Hi, see https://example.com/help for details. We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set. Best regards, Testbrand Customer Service';
  const { llm } = makeFakeLlm({ replyText: JSON.stringify({ analysis: 'ok', reply: badReply }) });
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply'), timeoutMs: 1000 });
  const params = makeDraftParams();
  const result = await service.draft(params);
  assert.equal(result.body, params.baselineBody);
  assert.equal(result.error.kind, 'validation');
});

test('draft：logger.warn 抛错也不影响降级结果', async () => {
  const { llm } = makeFakeLlm({ replyText: 'bad' });
  const logger = { warn() { throw new Error('logger boom'); } };
  const service = createDeepDraftService({ getLlm: () => llm, logger, settings: makeSettings('apply'), timeoutMs: 500 });
  const result = await service.draft(makeDraftParams());
  assert.equal(result.used, false);
  assert.equal(typeof result.error.kind, 'string');
});

test('draft：参数是垃圾输入也不抛（返回结构完整）', async () => {
  const { llm } = makeFakeLlm();
  const service = createDeepDraftService({ getLlm: () => llm, settings: makeSettings('apply') });
  for (const params of [null, undefined, 'bad', 42, [], { input: null }, { baselineBody: 7 }]) {
    const result = await service.draft(params);
    assert.equal(typeof result.body, 'string');
    assert.equal(typeof result.used, 'boolean');
    assert.equal(typeof result.shadow, 'boolean');
    assert.ok(result.error === null || typeof result.error === 'object');
    assert.equal(typeof result.latencyMs, 'number');
  }
  // 模板正文不是字符串时按空串处理：宿主不可用时绝不让调用方拿到非字符串正文。
  const offline = createDeepDraftService({ getLlm: () => null, settings: makeSettings('apply') });
  assert.equal((await offline.draft({ baselineBody: 7 })).body, '');
});

/* ================================================================== *
 * validateDeepBody：硬校验
 * ================================================================== */

const BACKTICK = String.fromCharCode(96);
const FENCE = BACKTICK.repeat(3);

test('validateDeepBody：合法英文正文通过并返回清理后的 body', () => {
  const result = validateDeepBody(GOOD_REPLY, { language: 'en', intent: 'replacement' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.body, GOOD_REPLY);
});

test('validateDeepBody：代码围栏会被剥掉', () => {
  const fenced = FENCE + 'text\n' + GOOD_REPLY + '\n' + FENCE;
  const result = validateDeepBody(fenced, { language: 'en' });
  assert.equal(result.ok, true);
  assert.ok(!result.body.includes(FENCE));
});

test('validateDeepBody：订单号（3-7-7）拦截', () => {
  const result = validateDeepBody(GOOD_REPLY + '\n\nYour order ' + ORDER + ' is being handled.', { language: 'en' });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => /订单号/.test(reason)));
});

test('validateDeepBody：邮箱拦截', () => {
  const result = validateDeepBody(GOOD_REPLY + '\n\nEmail us at test@example.com.', { language: 'en' });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => /邮箱/.test(reason)));
});

test('validateDeepBody：链接拦截', () => {
  for (const link of ['https://example.com/help', 'www.example.com', 'http://x.y']) {
    const result = validateDeepBody(GOOD_REPLY + '\n\nSee ' + link, { language: 'en' });
    assert.equal(result.ok, false, '应拦截 ' + link);
    assert.ok(result.reasons.some((reason) => /链接/.test(reason)));
  }
});

test('validateDeepBody：退款已处理断言拦截', () => {
  const result = validateDeepBody(GOOD_REPLY + '\n\nA refund has been processed.', { language: 'en', intent: 'refund' });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => /退款/.test(reason)));
});

test('validateDeepBody：money back guaranteed 拦截', () => {
  const result = validateDeepBody(GOOD_REPLY + '\n\nMoney back guaranteed.', { language: 'en' });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => /money back guaranteed/i.test(reason)));
});

test('validateDeepBody：过短（< 80 字符）拦截', () => {
  const result = validateDeepBody('Hi, thanks.', { language: 'en' });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => /过短/.test(reason)));
});

test('validateDeepBody：过长（> 1600 字符）拦截', () => {
  const result = validateDeepBody(GOOD_REPLY + '\n\n' + 'We are happy to help with this. '.repeat(60), { language: 'en' });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => /过长/.test(reason)));
});

test('validateDeepBody：段落数超过 6 拦截', () => {
  const many = Array.from({ length: 7 }, (_, index) => 'Paragraph ' + (index + 1) + ' with enough words to look like content.').join('\n\n');
  const result = validateDeepBody(many, { language: 'en' });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => /段/.test(reason)));
});

test('validateDeepBody：买家不是中文时正文含中文拦截；中文买家放行', () => {
  const zhBody = '您好，感谢您联系我们。我们很抱歉这次商品在运输过程中出现了破损。' +
    '我们可以为您免费补发损坏的配件，您不需要寄回整件商品，也不需要支付任何费用。' +
    '请确认一下您的收货地址是否正确，我们会尽快为您安排补发并同步物流信息。给您带来的不便敬请谅解。' +
    '此致，测试品牌客服团队。';
  assert.ok(zhBody.length >= 80);
  const blocked = validateDeepBody(zhBody, { language: 'en' });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.reasons.some((reason) => /中文/.test(reason)));
  const allowed = validateDeepBody(zhBody, { language: 'zh' });
  assert.equal(allowed.ok, true);
});

test('validateDeepBody：坏输入（null/数字/数组）不抛，返回 ok false', () => {
  for (const input of [null, undefined, 42, [], {}, true]) {
    const result = validateDeepBody(input, { language: 'en' });
    assert.equal(result.ok, false);
    assert.ok(Array.isArray(result.reasons));
    assert.equal(typeof result.body, 'string');
  }
});

/* ================================================================== *
 * normalizeDeepBody / parseDeepOutput / resolveTimeoutMs
 * ================================================================== */

test('normalizeDeepBody：统一换行、去行尾空白、压缩空行、剥围栏', () => {
  assert.equal(normalizeDeepBody('  a  \r\n\r\n\r\n\r\n b \r\n'), 'a\n\n b');
  assert.equal(normalizeDeepBody(FENCE + 'text\nhello\n' + FENCE), 'hello');
  assert.equal(normalizeDeepBody(null), '');
  assert.equal(normalizeDeepBody(42), '');
});

test('parseDeepOutput：标准 JSON / 围栏 / 前后有解释文字都能解析', () => {
  const json = JSON.stringify({ analysis: 'because', reply: GOOD_REPLY });
  assert.equal(parseDeepOutput(json).ok, true);
  assert.equal(parseDeepOutput('Sure:\n' + json + '\nDone').reply, GOOD_REPLY);
  assert.equal(parseDeepOutput(json).analysis, 'because');
  assert.equal(parseDeepOutput(FENCE + 'json\n' + json + '\n' + FENCE).reply, GOOD_REPLY);
});

test('parseDeepOutput：没有 JSON / JSON 坏 / 缺 reply 都返回 ok false 且不抛', () => {
  assert.equal(parseDeepOutput('').ok, false);
  assert.equal(parseDeepOutput('no json here').ok, false);
  assert.equal(parseDeepOutput('{bad json').ok, false);
  assert.equal(parseDeepOutput('{"analysis":"x"}').ok, false);
  assert.equal(parseDeepOutput('{"analysis":"x","reply":"   "}').ok, false);
  assert.equal(parseDeepOutput(null).ok, false);
});

test('resolveTimeoutMs：默认 20s，设置按秒，显式 override 按毫秒', () => {
  assert.equal(resolveTimeoutMs({}), 20000);
  assert.equal(resolveTimeoutMs(null), 20000);
  assert.equal(resolveTimeoutMs({ learning: {} }), 20000);
  assert.equal(resolveTimeoutMs({ learning: { deepDraftTimeoutMs: 20 } }), 20000);
  assert.equal(resolveTimeoutMs({ learning: { deepDraftTimeoutMs: 45 } }), 45000);
  assert.equal(resolveTimeoutMs({ learning: { deepDraftTimeoutMs: 5 } }), 5000);
  // 防御式：有人按毫秒写 >= 1000 时按毫秒
  assert.equal(resolveTimeoutMs({ learning: { deepDraftTimeoutMs: 30000 } }), 30000);
  assert.equal(resolveTimeoutMs({}, 60), 60);
  assert.equal(resolveTimeoutMs({ learning: { deepDraftTimeoutMs: 'bad' } }), 20000);
});

/* ================================================================== *
 * prompt：上下文 / 记忆 / 口径 / JSON 要求
 * ================================================================== */

test('buildDeepPrompt：包含平台/店铺/订单号 internal 标注/买家最后消息/完整会话', () => {
  const prompt = buildDeepPrompt(makeDraftParams());
  const text = prompt.messages.map((message) => message.content[0].text).join('\n');
  assert.match(text, /amazon/);
  assert.ok(text.includes(STORE));
  assert.ok(text.includes(ORDER), '订单号应在 prompt 里（仅用于推理）');
  assert.match(text, /INTERNAL ONLY/);
  assert.ok(text.includes('Here is the photo of the damaged part.'), '应包含买家最后消息');
  assert.ok(text.includes('BUYER:'), '应包含会话转写');
  assert.ok(text.includes('US:'));
});

test('buildDeepPrompt：包含公司口径、口吻 guidance、模板正文与 JSON 输出要求', () => {
  const params = makeDraftParams();
  const prompt = buildDeepPrompt(params);
  const text = prompt.messages.map((message) => message.content[0].text).join('\n');
  assert.match(text, /Never ask the buyer for an order number/i);
  assert.match(text, /free of charge/i);
  assert.match(text, /part only/i);
  assert.match(text, /refund/i);
  assert.ok(text.includes('Preferred greeting: Hi {name},'), '应包含口吻记忆问候');
  assert.ok(text.includes('Kind regards,'), '应包含口吻记忆落款');
  assert.ok(text.includes('TEMPLATE DRAFT'), '应包含候选模板正文');
  assert.ok(text.includes(params.baselineBody.slice(0, 40)));
  assert.match(text, /"analysis"/);
  assert.match(text, /"reply"/);
});

test('buildDeepPrompt：会话只带最后 12 条（更早的不进 prompt）', () => {
  const thread = { messages: [] };
  for (let index = 0; index < 20; index += 1) {
    thread.messages.push({ dir: index % 2 === 0 ? 'in' : 'out', body: 'MARK-' + index + ' message about the damaged part.' });
  }
  const params = makeDraftParams();
  params.input.thread = thread;
  const prompt = buildDeepPrompt(params);
  const text = prompt.messages.map((message) => message.content[0].text).join('\n');
  assert.ok(!text.includes('MARK-0'), '最早的 8 条应被截掉');
  assert.ok(text.includes('MARK-19'), '最后一条应在');
  assert.equal(prompt.meta.transcriptMessages, 12);
});

test('buildDeepPrompt：没有订单号时不写 INTERNAL 段；口吻/推理缺失也能生成', () => {
  const params = makeDraftParams({ style: null, reasoning: null });
  params.input.built.orderId = '';
  params.input.target.orderId = '';
  params.input.thread.orderId = '';
  const prompt = buildDeepPrompt(params);
  const text = prompt.messages.map((message) => message.content[0].text).join('\n');
  assert.ok(!text.includes('INTERNAL ONLY'));
  assert.equal(prompt.meta.hasOrderId, false);
  assert.equal(prompt.meta.hasStyle, false);
  assert.equal(prompt.meta.hasReasoning, false);
  assert.ok(text.includes('TEMPLATE DRAFT'));
});

test('buildDeepPrompt：口吻 guidance 的 prompt 字段优先（长文本会被截断到 800 字）', () => {
  const style = { prompt: 'STYLE_PROMPT_' + 'x'.repeat(2000) };
  const prompt = buildDeepPrompt(makeDraftParams({ style }));
  const text = prompt.messages.map((message) => message.content[0].text).join('\n');
  assert.ok(text.includes('STYLE_PROMPT_'));
  assert.ok(!text.includes('x'.repeat(900)), 'guidance prompt 应被截断');
});

/* ================================================================== *
 * 静态约束
 * ================================================================== */

test('lib/llm.js 不 import 任何 @deepseek-ai/* 包（源码断言）', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, '..', 'lib', 'llm.js'), 'utf8');
  const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)].map((match) => match[1]);
  assert.ok(imports.length > 0, '应该能扫到本地 import');
  assert.ok(imports.every((specifier) => !specifier.startsWith('@deepseek-ai/')), '不允许 import 宿主包');
  assert.ok(imports.every((specifier) => specifier.startsWith('./')), '只允许相对路径 import：' + imports.join(','));
});
