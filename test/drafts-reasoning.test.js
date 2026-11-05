import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDraftStore } from '../lib/store/drafts.js';

const silent = { warn: () => {} };

/** 建一个临时草稿库。 */
function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-drafts-reasoning-'));
  return { dir, store: createDraftStore({ dir, logger: silent }) };
}

/** 一条最小草稿输入。 */
function input(extra = {}) {
  return {
    platform: 'amazon',
    storeId: 's1',
    storeName: 'Amazon-Cozynome-管理员',
    caseId: 'case-1',
    buyer: 'buyer',
    subject: 'Inquiry',
    body: 'Hello buyer,\n\nTemplate body here with enough text to survive validation.',
    ...extra,
  };
}

/** 造一份 reasoning。 */
function reasoning(extra = {}) {
  return {
    version: 1,
    intent: 'replacement',
    intentConfidence: 'high',
    intentEvidence: ['buyer said broken'],
    buyer: { tone: 'upset', urgency: 'high', asks: ['replacement part'], unresolved: ['photo'], repeated: false },
    history: { inbound: 2, outbound: 1, priorPromises: ['free part'], lastOutboundSummary: 'asked for photo' },
    strategy: { name: 'apologize_and_replace', mustMention: [], mustAvoid: ['refund processed'], acknowledgeOnly: false, escalate: false },
    steps: [{ key: 'intent', label: '判意图', detail: '换货' }],
    risks: [{ kind: 'missing_photo', detail: '买家还没给照片' }],
    style: { version: 2, applied: true, greeting: 'Hi {name},', closing: 'Best regards,', targetChars: 300 },
    ...extra,
  };
}

test('drafts：新草稿保存 reasoning / styleVersion / deep', () => {
  const { store } = tempStore();
  const saved = store.upsert(input({
    reasoning: reasoning(),
    styleVersion: 2,
    deep: { mode: 'shadow', used: false, shadow: true, model: 'deepseek-chat', latencyMs: 9, suggestion: 'LLM 对照稿', error: null },
  }));
  const item = saved.item;
  assert.equal(item.reasoning.intent, 'replacement');
  assert.equal(item.reasoning.intentConfidence, 'high');
  assert.equal(item.reasoning.buyer.tone, 'upset');
  assert.equal(item.reasoning.steps.length, 1);
  assert.equal(item.styleVersion, 2);
  assert.equal(item.deep.mode, 'shadow');
  assert.equal(item.deep.suggestion, 'LLM 对照稿');
  // 落盘再读仍然在
  const reloaded = store.get(item.id);
  assert.equal(reloaded.reasoning.strategy.name, 'apologize_and_replace');
  assert.equal(reloaded.deep.shadow, true);
});

test('drafts：坏 reasoning / deep 归一成 null 而不是抛', () => {
  const { store } = tempStore();
  const saved = store.upsert(input({ reasoning: 'not-an-object', styleVersion: 'x', deep: 42 }));
  assert.equal(saved.item.reasoning, null);
  assert.equal(saved.item.styleVersion, null);
  assert.equal(saved.item.deep, null);
});

test('drafts：reasoning 超 4KB 时先裁步骤，再不行整份丢弃', () => {
  const { store } = tempStore();
  const hugeSteps = Array.from({ length: 8 }, (_, index) => ({
    key: 'step-' + index,
    label: '步骤',
    detail: 'x'.repeat(240),
  }));
  const huge = reasoning({ steps: hugeSteps });
  const saved = store.upsert(input({ reasoning: huge }));
  assert.ok(saved.item.reasoning);
  assert.ok(Buffer.byteLength(JSON.stringify(saved.item.reasoning), 'utf8') <= 4096);
  assert.ok(saved.item.reasoning.steps.length <= 8);

  const insanelyHuge = reasoning({
    intentEvidence: Array.from({ length: 4 }, () => 'y'.repeat(200)),
    steps: hugeSteps,
    risks: Array.from({ length: 6 }, () => ({ kind: 'k'.repeat(40), detail: 'z'.repeat(200) })),
    buyer: { tone: 'upset', urgency: 'high', asks: Array.from({ length: 5 }, () => 'q'.repeat(160)), unresolved: [], repeated: false },
  });
  const saved2 = store.upsert(input({ caseId: 'case-2', reasoning: insanelyHuge }));
  assert.ok(saved2.item.reasoning === null || Buffer.byteLength(JSON.stringify(saved2.item.reasoning), 'utf8') <= 4096);
  if (saved2.item.reasoning) assert.ok(saved2.item.reasoning.steps.length <= 2);
});

test('drafts：重新生成时刷新 reasoning，人工动过则保留旧轨迹', () => {
  const { store } = tempStore();
  const first = store.upsert(input({ reasoning: reasoning(), styleVersion: 1 })).item;
  const updated = store.upsert(input({ reasoning: reasoning({ intent: 'refund' }), styleVersion: 2 })).item;
  assert.equal(updated.id, first.id);
  assert.equal(updated.reasoning.intent, 'refund');
  assert.equal(updated.styleVersion, 2);

  // 人工改了正文 → 再巡逻不应覆盖正文，也不改写这套轨迹。
  store.patch(first.id, { body: '人工改过的正文内容，足够长，不会被校验拒绝。' });
  const preserved = store.upsert(input({ reasoning: reasoning({ intent: 'inquiry' }), styleVersion: 3 })).item;
  assert.equal(preserved.body, '人工改过的正文内容，足够长，不会被校验拒绝。');
  assert.equal(preserved.reasoning.intent, 'refund');
});
