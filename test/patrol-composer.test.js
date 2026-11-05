import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPatrolService } from '../lib/patrol.js';
import { DEFAULT_SETTINGS } from '../lib/settings.js';
import { createDraftStore } from '../lib/store/drafts.js';
import { createQueueStore } from '../lib/store/queue.js';

const silent = { warn: () => {}, info: () => {} };

/** 轮询等待；超时直接失败，避免测试挂死。 */
async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('等待超时');
}

/** 造一个最小适配器：一家店、两条会话。 */
function fakeAdapter() {
  const calls = [];
  const items = [
    { index: 0, buyer: 'cain', subject: 'Broken part', orderId: '113-0000000-0000001', due: '到期：1 小时', dueMinutes: 60 },
    { index: 1, buyer: 'jen', subject: 'Refund please', orderId: '113-0000000-0000002', due: '到期：2 小时', dueMinutes: 120 },
  ];
  let current = null;
  return {
    id: 'amazon',
    label: '亚马逊',
    kind: 'store',
    inboxUrl: 'https://example.test/inbox',
    queueChannel: 'amazon',
    draftKind: 'amazon',
    calls,
    channelEnabled: () => true,
    enabled: () => true,
    conversationId: (thread) => /[?&]cc=([^&]+)/.exec(thread?.url ?? '')?.[1] ?? '',
    async listSources() {
      return [{ storeId: 's1', storeName: 'Amazon-Cozynome-管理员', platformName: '亚马逊-美国' }];
    },
    async prepare() {
      calls.push(['prepare']);
    },
    async listConversations() {
      calls.push(['listConversations']);
      return { url: 'https://example.test/inbox', items };
    },
    async readConversation(store, item) {
      calls.push(['readConversation', item.index]);
      current = item.index;
      return {
        ok: true,
        url: 'https://example.test/inbox?cc=case-' + current + '&fi=x',
        buyer: item.buyer,
        subject: item.subject,
        messages: [{ dir: 'in', date: '2026-11-01T00:00:00Z', body: 'buyer message' }],
        lastInbound: { dir: 'in', body: current === 0
          ? 'The glass is broken, please send a replacement'
          : 'I want a refund please' },
      };
    },
    async closeSource() {
      calls.push(['closeSource']);
    },
  };
}

/** 造一个只记录调用的学习服务。 */
function fakeLearning() {
  const calls = [];
  return {
    calls,
    apply(body, ctx) {
      calls.push(['apply', ctx]);
      return { body: body + '\n\nRule line.', profileVersion: 3, ruleIds: ['r1'] };
    },
  };
}

/** 造一个 composer 桩。 */
function fakeComposer(options = {}) {
  const calls = [];
  return {
    calls,
    async compose(input) {
      calls.push(input);
      if (options.throws) throw new Error('composer 坏了');
      return {
        body: options.body ?? 'Composed body.\n\nSecond paragraph.',
        learned: { profileVersion: 9, ruleIds: ['r9'] },
        reasoning: {
          version: 1,
          intent: 'replacement',
          intentConfidence: 'high',
          steps: [{ key: 'intent', label: '判意图', detail: '换货' }],
          risks: [],
          strategy: { name: 'apologize_and_replace' },
        },
        styleVersion: 4,
        deep: { mode: 'shadow', used: false, shadow: true, model: 'deepseek-chat', latencyMs: 7, suggestion: 'LLM shadow', error: null },
        notes: ['上下文：买家已给过照片'],
      };
    },
  };
}

/** 建一套临时存储 + 巡逻服务。 */
function harness(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-patrol-composer-'));
  const drafts = createDraftStore({ dir: path.join(dir, 'drafts'), logger: silent, persistText: false });
  const queue = createQueueStore({ file: path.join(dir, 'queue.json'), logger: silent });
  const adapter = fakeAdapter();
  const learning = overrides.learning === null ? null : overrides.learning ?? fakeLearning();
  const composer = 'composer' in overrides ? overrides.composer : fakeComposer();
  const patrol = createPatrolService({
    adapters: { amazon: adapter },
    drafts,
    queue,
    learning,
    composer,
    settings: { ...DEFAULT_SETTINGS, channelEnabled: { amazon: true } },
    logger: silent,
    stateFile: path.join(dir, 'run', 'patrol-last.json'),
  });
  return { dir, drafts, queue, adapter, learning, composer, patrol };
}

test('巡逻：配置 composer 后，草稿带上推理/口吻/深写字段，且不再走 learning.apply', async () => {
  const { drafts, learning, composer, patrol } = harness();
  patrol.start({ channels: ['amazon'], maxPerStore: 5 });
  await waitFor(() => patrol.snapshot().running === false);
  const run = patrol.snapshot().run;
  assert.equal(run.status, 'done');
  assert.equal(run.progress.draftsCreated, 2);

  const items = drafts.list({ limit: 10 }).items;
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.equal(item.body, 'Composed body.\n\nSecond paragraph.');
    assert.equal(item.styleVersion, 4);
    assert.equal(item.learned.profileVersion, 9);
    assert.equal(item.deep.mode, 'shadow');
    assert.equal(item.deep.suggestion, 'LLM shadow');
    assert.equal(item.reasoning.strategy.name, 'apologize_and_replace');
    // composer 补的上下文备注与模板备注合并
    assert.ok(item.notes.includes('上下文：买家已给过照片'));
  }
  // composer 收到完整入参
  assert.equal(composer.calls.length, 2);
  const first = composer.calls[0];
  assert.equal(first.platform, 'amazon');
  assert.equal(first.source.storeId, 's1');
  assert.ok(first.built.body.includes('Customer Service'));
  assert.ok(first.thread.lastInbound.body.includes('replacement'));
  // 有 composer 时旧 apply 路径不执行（规则由 composer 内部负责）
  assert.equal(learning.calls.length, 0);
});

test('巡逻：composer 抛错时退回模板正文，巡逻仍完成', async () => {
  const { drafts, patrol } = harness({ composer: fakeComposer({ throws: true }) });
  patrol.start({ channels: ['amazon'], maxPerStore: 5 });
  await waitFor(() => patrol.snapshot().running === false);
  assert.equal(patrol.snapshot().run.status, 'done');
  const items = drafts.list({ limit: 10 }).items;
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.ok(item.body.length > 0);
    assert.equal(item.reasoning, null);
    assert.equal(item.deep, null);
  }
});

test('巡逻：没配 composer 时保持 v0.18 行为（learning.apply 生效）', async () => {
  const { drafts, learning, patrol } = harness({ composer: null });
  patrol.start({ channels: ['amazon'], maxPerStore: 5 });
  await waitFor(() => patrol.snapshot().running === false);
  assert.equal(learning.calls.length, 2);
  const items = drafts.list({ limit: 10 }).items;
  for (const item of items) {
    assert.match(item.body, /Rule line\./);
    assert.equal(item.learned.ruleIds[0], 'r1');
    assert.equal(item.reasoning, null);
  }
});
