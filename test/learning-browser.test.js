import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLearningService } from '../lib/learning.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../lib/settings.js';
import { createDraftStore } from '../lib/store/drafts.js';
import { createQueueStore } from '../lib/store/queue.js';

const silent = { warn: () => {}, info: () => {} };
const NOW = new Date('2026-11-03T08:00:00.000Z');

/** 造一个假采集器：返回固定 cases；记录调用。 */
function fakeCollector(cases = []) {
  const calls = [];
  let running = false;
  return {
    calls,
    async run(opts) {
      calls.push(opts);
      running = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      running = false;
      return {
        runId: 'rb_test',
        status: 'ok',
        startedAt: '2026-11-03T07:59:50.000Z',
        finishedAt: '2026-11-03T08:00:00.000Z',
        durationMs: 10_000,
        window: { from: opts.from, to: opts.to, days: opts.windowDays },
        platforms: opts.platforms,
        stores: [{ storeId: 's1', storeName: 'Amazon-Cozynome-管理员', status: 'ok', conversations: cases.length, replies: cases.length }],
        totals: { stores: 1, storesOk: 1, storesFailed: 0, conversations: cases.length, replies: cases.length, cases: cases.length, skippedNoReply: 0 },
        cases,
        error: null,
      };
    },
    status() {
      return { running, run: null };
    },
    cancel() {
      return running;
    },
  };
}

/** 一条采集会话：买家 1 条 + 我方实际发出的回复。 */
function reviewCase(overrides = {}) {
  return {
    platform: 'amazon',
    storeId: 's1',
    storeName: 'Amazon-Cozynome-管理员',
    caseId: 'case-1',
    url: 'https://example.test/inbox?cc=case-1',
    buyer: 'cain',
    subject: 'Broken part',
    orderId: '113-0000000-0000001',
    messages: [
      { dir: 'in', date: '2026-11-01T02:00:00.000Z', body: 'The glass is broken, please send a replacement.' },
      { dir: 'out', date: '2026-11-02T03:00:00.000Z', body: 'Hello Cain,\n\nSorry your glass arrived broken. We will send a replacement part free of charge - no need to return the set. Please share a photo so we can match the part.\n\nBest regards,\n\nFUSOU Customer Service' },
    ],
    ...overrides,
  };
}

/** 建一套学习服务 + 临时数据目录。 */
function harness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-learning-browser-'));
  const drafts = createDraftStore({ dir: path.join(dir, 'drafts'), logger: silent, persistText: false });
  const queue = createQueueStore({ file: path.join(dir, 'queue.json'), logger: silent });
  const settings = normalizeSettings({
    ...DEFAULT_SETTINGS,
    learning: { ...DEFAULT_SETTINGS.learning, applyMode: 'safe' },
  });
  const adapters = {
    amazon: {
      id: 'amazon',
      label: '亚马逊',
      review: { supported: true, verified: true, note: '测试' },
    },
  };
  const collector = fakeCollector(options.cases ?? []);
  const learning = createLearningService({
    dir: path.join(dir, 'learning'),
    drafts,
    queue,
    settings,
    adapters,
    collector,
    logger: silent,
    clock: () => NOW,
  });
  return { dir, drafts, settings, adapters, collector, learning };
}

/** 种一条草稿（把 generatedAt 放在回复之前）。 */
function seedDraft(drafts, extra = {}) {
  return drafts.upsert({
    platform: 'amazon',
    storeId: 's1',
    storeName: 'Amazon-Cozynome-管理员',
    caseId: 'case-1',
    buyer: 'cain',
    subject: 'Broken part',
    orderId: '113-0000000-0000001',
    intent: 'replacement',
    intentLabel: '换货 / 补件',
    body: 'Hello Cain,\n\nSorry your glass arrived broken. We will send a replacement part free of charge - no need to return the set. Please share a photo so we can match the part.\n\nBest regards,\n\nFUSOU Customer Service',
    generatedBody: 'Hello Cain,\n\nSorry your glass arrived broken. We will send a replacement part free of charge - no need to return the set. Please share a photo so we can match the part.\n\nBest regards,\n\nFUSOU Customer Service',
    generatedAt: '2026-11-01T00:00:00.000Z',
    ...extra,
  });
}

test('浏览器复盘：抓到的真实回复回填成确认采用，并刷新周报', async () => {
  const { dir, drafts, learning } = harness({ cases: [reviewCase()] });
  seedDraft(drafts);
  assert.equal(drafts.list({ limit: 10 }).items[0].outcome, null);

  const result = await learning.runBrowserReview({ platforms: ['amazon'], week: '2026-W45' });
  assert.equal(result.run.status, 'ok');
  assert.equal(result.run.totals.cases, 1);
  assert.equal(result.run.learn.outcomes.recorded, 1);
  assert.equal(result.run.learn.outcomes.accepted, 1);
  // 窗口来自 ISO 周（周一 2026-11-02），结束不超过今天
  assert.equal(result.run.window.from, '2026-11-02');
  assert.equal(result.run.window.to, '2026-11-03');

  const item = drafts.list({ limit: 10 }).items[0];
  assert.equal(item.outcome.source, 'browser_observed');
  assert.equal(item.outcome.kind, 'accepted');
  assert.equal(item.outcome.confidence, 1);
  assert.ok(item.timeline.some((entry) => entry.action === 'outcome'));

  // 周报已刷新，且确认样本是 1（旧版这里是 0）
  const report = learning.getReport('latest').report;
  assert.equal(report.week, '2026-W45');
  assert.equal(report.sample.confirmed, 1);
  assert.equal(report.rates.acceptanceConfirmed, 1);

  // 落盘摘要 + 口吻记忆
  assert.ok(fs.existsSync(path.join(dir, 'learning', 'browser', 'last.json')));
  const last = JSON.parse(fs.readFileSync(path.join(dir, 'learning', 'browser', 'last.json'), 'utf8'));
  assert.equal(last.learn.outcomes.recorded, 1);
  assert.ok(fs.existsSync(path.join(dir, 'learning', 'style.json')));
  const style = JSON.parse(fs.readFileSync(path.join(dir, 'learning', 'style.json'), 'utf8'));
  assert.ok(style.global.replies >= 1);
  // 隐私：口吻记忆里不得出现买家名 / 订单号 / 原文整句
  const styleText = JSON.stringify(style);
  assert.equal(styleText.includes('113-0000000-0000001'), false);
  assert.equal(styleText.includes('cain'), false);
  assert.equal(styleText.includes('The glass is broken'), false);
});

test('浏览器复盘：修改过的回复判成 modified，并记长度变化', async () => {
  const modified = reviewCase({
    caseId: 'case-2',
    messages: [
      { dir: 'in', date: '2026-11-01T02:00:00.000Z', body: 'I want a refund.' },
      { dir: 'out', date: '2026-11-02T05:00:00.000Z', body: 'Hi,\n\nThanks for reaching out. Could you share a photo of the damaged item so we can confirm the refund?\n\nBest regards,\n\nFUSOU Customer Service' },
    ],
  });
  const { drafts, learning } = harness({ cases: [modified] });
  seedDraft(drafts, {
    caseId: 'case-2',
    intent: 'refund',
    body: 'Hello Cain,\n\nWe are sorry to hear this. Refunds are processed within 3 business days after photos are received.\n\nBest regards,\n\nFUSOU Customer Service',
    generatedBody: 'Hello Cain,\n\nWe are sorry to hear this. Refunds are processed within 3 business days after photos are received.\n\nBest regards,\n\nFUSOU Customer Service',
  });
  const result = await learning.runBrowserReview({ platforms: ['amazon'], windowDays: 7 });
  assert.equal(result.run.learn.outcomes.modified, 1);
  const item = drafts.list({ limit: 10 }).items[0];
  assert.equal(item.outcome.kind, 'modified');
  assert.ok(item.outcome.similarity < 1);
});

test('浏览器复盘：人已经明确记录过的草稿不被浏览器结果覆盖', async () => {
  const { drafts, learning } = harness({ cases: [reviewCase()] });
  const seeded = seedDraft(drafts).item;
  drafts.recordOutcome(seeded.id, {
    body: 'Hello Cain,\n\nHuman final reply text.\n\nBest regards,\n\nFUSOU Customer Service',
    outcome: {
      kind: 'modified',
      source: 'draft_button',
      confidence: 1,
      similarity: 0.4,
      lengthBefore: 200,
      lengthAfter: 60,
      tags: ['shorter'],
      removed: [],
      added: [],
    },
  });
  const result = await learning.runBrowserReview({ platforms: ['amazon'], windowDays: 7 });
  assert.equal(result.run.learn.outcomes.humanRecorded, 1);
  assert.equal(result.run.learn.outcomes.recorded, 0);
  const item = drafts.list({ limit: 10 }).items[0];
  assert.equal(item.outcome.source, 'draft_button');
});

test('浏览器复盘：重复跑同一份回复不重复写 outcome', async () => {
  const { drafts, learning } = harness({ cases: [reviewCase()] });
  seedDraft(drafts);
  await learning.runBrowserReview({ platforms: ['amazon'], windowDays: 7 });
  const second = await learning.runBrowserReview({ platforms: ['amazon'], windowDays: 7 });
  assert.equal(second.run.learn.outcomes.recorded, 0);
  assert.ok(second.run.learn.outcomes.skipped >= 1);
});

test('浏览器复盘：没有可用的 review 平台时明确报错（不假装跑过）', async () => {
  const { learning } = harness();
  await assert.rejects(
    () => learning.runBrowserReview({ platforms: ['tiktok'] }),
    (error) => error.status === 501 && /没有可用的平台/.test(error.message),
  );
});

test('浏览器复盘：关闭开关时拒绝执行', async () => {
  const { learning, settings } = harness();
  settings.learning.browserReview = { ...settings.learning.browserReview, enabled: false };
  await assert.rejects(
    () => learning.runBrowserReview({ platforms: ['amazon'] }),
    (error) => error.status === 409,
  );
});

test('浏览器复盘：状态接口在空闲时返回上次摘要，快照带 browser/style/deepDraft', async () => {
  const { learning } = harness({ cases: [reviewCase()] });
  const idle = learning.browserStatus();
  assert.equal(idle.running, false);
  assert.equal(idle.run, null);
  await learning.runBrowserReview({ platforms: ['amazon'], windowDays: 7 });
  const after = learning.browserStatus();
  assert.equal(after.running, false);
  assert.equal(after.run.runId, 'rb_test');
  const snapshot = learning.snapshot();
  assert.equal(snapshot.browser.enabled, true);
  assert.ok(Array.isArray(snapshot.browser.platforms));
  assert.equal(snapshot.browser.platforms[0].id, 'amazon');
  assert.equal(snapshot.browser.platforms[0].supported, true);
  assert.ok(snapshot.style && snapshot.style.replies >= 1);
  assert.equal(snapshot.deepDraft.mode, 'off');
  assert.equal(snapshot.deepDraft.available, false);
  assert.equal(learning.cancelBrowserReview(), false);
});

test('浏览器复盘：getStyle 返回记忆与示例 guidance', async () => {
  const { learning } = harness({ cases: [reviewCase()] });
  await learning.runBrowserReview({ platforms: ['amazon'], windowDays: 7 });
  const result = learning.getStyle();
  assert.ok(result.style);
  assert.equal(result.guidanceSample.version, result.style.version);
  assert.ok(typeof result.guidanceSample.prompt === 'string');
  const guidance = learning.styleGuidanceFor({ platform: 'amazon', intent: 'replacement', language: 'en' });
  assert.ok(guidance);
  assert.equal(guidance.version, result.style.version);
});

test('浏览器复盘：非法周/日期窗口报 400', async () => {
  const { learning } = harness({ cases: [] });
  await assert.rejects(() => learning.runBrowserReview({ platforms: ['amazon'], week: '2026-W99' }), (error) => error.status === 400);
  await assert.rejects(
    () => learning.runBrowserReview({ platforms: ['amazon'], from: '2026-11-05', to: '2026-11-01' }),
    (error) => error.status === 400,
  );
});
