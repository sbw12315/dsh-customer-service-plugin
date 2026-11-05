import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createReviewCollector, normalizeCase } from '../lib/collect/review.js';

const silent = { info: () => {}, warn: () => {} };
const NOW = new Date('2026-11-03T08:00:00.000Z');

/** 造一条消息。 */
function msg(dir, date, body) {
  return { dir, date: date + 'T03:00:00.000Z', body };
}

/** 造一家店的会话。 */
function thread(caseId, messages, extra = {}) {
  return {
    url: 'https://example.test/inbox?cc=' + caseId,
    caseId,
    buyer: 'buyer-' + caseId,
    subject: 'Order issue',
    orderId: '113-0000000-0000001',
    messages,
    ...extra,
  };
}

/** 造一个假适配器。 */
function fakeAdapter(options = {}) {
  const calls = [];
  let current = null;
  const stores = options.stores ?? [
    { storeId: 's1', storeName: 'Amazon-One', platformName: '亚马逊-美国' },
    { storeId: 's2', storeName: 'Amazon-Two', platformName: '亚马逊-美国' },
  ];
  const threads = options.threads ?? {
    s1: {
      'c1': thread('c1', [
        msg('in', '2026-10-30', 'The glass is broken, need a replacement'),
        msg('out', '2026-10-31', 'Sorry about that, we will send a free part.'),
        msg('in', '2026-10-31', 'Thank you'),
      ]),
      'c2': thread('c2', [
        msg('in', '2026-10-20', 'Old conversation outside window'),
        msg('out', '2026-10-21', 'Old reply outside window'),
      ]),
    },
    s2: {
      'c3': thread('c3', [
        msg('in', '2026-10-28', 'Where is my order?'),
        msg('out', '2026-10-29', 'Checking with carrier.'),
        msg('in', '2026-11-01', 'Any update?'),
        msg('out', '2026-11-02', 'Still waiting, will update you.'),
      ]),
      'c4': thread('c4', [
        msg('in', '2026-11-01', 'Only buyer message, no reply yet'),
      ]),
    },
  };
  return {
    id: 'amazon',
    label: '亚马逊',
    review: { supported: true, verified: true, note: 'fake' },
    calls,
    async listReviewSources() {
      calls.push(['listReviewSources']);
      return stores;
    },
    async listStores() {
      calls.push(['listStores']);
      return stores;
    },
    async prepareReviewSource(store) {
      calls.push(['prepare', store.storeId]);
      if ((options.failStores ?? []).includes(store.storeId)) throw Object.assign(new Error('收件箱没加载出来'), { kind: 'page' });
    },
    async listReviewConversations(store, opts) {
      calls.push(['list', store.storeId, opts.from, opts.to]);
      const all = Object.entries(threads[store.storeId] ?? {}).map(([caseId, item], index) => ({ index, caseId, buyer: item.buyer }));
      const max = Number.isFinite(opts.max) ? opts.max : all.length;
      return { items: all.slice(0, max), truncated: all.length > max };
    },
    async readReviewConversation(store, item) {
      calls.push(['read', store.storeId, item.caseId]);
      if (options.readThrowsFor?.includes(item.caseId)) throw new Error('CDP_ERROR');
      if (typeof options.onRead === 'function') options.onRead(item.caseId);
      return threads[store.storeId][item.caseId];
    },
    async closeSource(store) {
      calls.push(['close', store.storeId]);
    },
  };
}

/** 建一个临时采集器。 */
function harness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-review-collector-'));
  const stateFile = path.join(dir, 'browser', 'last.json');
  const adapters = options.adapters ?? { amazon: fakeAdapter(options.fake) };
  const collector = createReviewCollector({
    adapters,
    settings: { timezone: 'Asia/Shanghai' },
    logger: silent,
    clock: () => NOW,
    stateFile,
  });
  return { dir, stateFile, collector, adapters };
}

test('normalizeCase：只留窗口内消息 + 窗口前最后一条买家消息做上下文', () => {
  const adapter = { conversationId: (t) => t.caseId };
  const store = { storeId: 's1', storeName: 'Amazon-One' };
  const ctx = { from: '2026-10-26', to: '2026-11-01', platform: 'amazon' };
  const item = normalizeCase(adapter, store, thread('c1', [
    msg('in', '2026-10-20', '前情提要：之前问过物流'),
    msg('out', '2026-10-22', '窗口外的回复'),
    msg('in', '2026-10-27', '今天又坏了'),
    msg('out', '2026-10-28', '给您补发'),
    msg('in', '2026-11-02', '窗口后的追问'),
    msg('out', '2026-11-03', '窗口后的回复'),
  ]), ctx);
  assert.ok(item);
  assert.equal(item.platform, 'amazon');
  assert.equal(item.caseId, 'c1');
  assert.equal(item.replies, 1);
  // 窗口内 in/out 各一条 + 窗口前最后一条 in（上下文），窗口后的不要
  assert.deepEqual(item.messages.map((m) => [m.dir, m.dateKey]), [
    ['in', '2026-10-20'],
    ['in', '2026-10-27'],
    ['out', '2026-10-28'],
  ]);
});

test('normalizeCase：没有我方回复 / 没有买家消息 / 坏 thread 都返回 null', () => {
  const adapter = { conversationId: (t) => t.caseId };
  const ctx = { from: '2026-10-26', to: '2026-11-01', platform: 'amazon' };
  assert.equal(normalizeCase(adapter, {}, thread('c', [msg('in', '2026-10-27', 'help')]), ctx), null);
  assert.equal(normalizeCase(adapter, {}, thread('c', [msg('out', '2026-10-27', 'hello')]), ctx), null);
  assert.equal(normalizeCase(adapter, {}, null, ctx), null);
  assert.equal(normalizeCase(adapter, {}, { messages: 'bad' }, ctx), null);
});

test('normalizeCase：超出 40 条只保留最后 40 条', () => {
  const adapter = { conversationId: (t) => t.caseId };
  const ctx = { from: '2026-10-26', to: '2026-11-01', platform: 'amazon' };
  const messages = [];
  for (let index = 0; index < 30; index += 1) {
    messages.push(msg('in', '2026-10-27', 'message ' + index));
    messages.push(msg('out', '2026-10-28', 'reply ' + index));
  }
  const item = normalizeCase(adapter, {}, thread('c', messages), ctx);
  assert.ok(item);
  assert.equal(item.messages.length, 40);
  // 保留的是最后 40 条（尾部包含最新一条回复）
  assert.equal(item.messages[item.messages.length - 1].body, 'reply 29');
});

test('采集器：两店串行，窗口内会话只保留有回复的，摘要落盘、状态可查', async () => {
  const { collector, stateFile } = harness();
  const result = await collector.run({
    platforms: ['amazon'],
    from: '2026-10-26',
    to: '2026-11-01',
    maxPerStore: 10,
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.totals.stores, 2);
  assert.equal(result.totals.storesOk, 2);
  assert.equal(result.totals.cases, 2); // c1 + c3；c2 全在窗口外，c4 没有我方回复
  assert.equal(result.totals.replies, 2); // c1 一条 + c3 一条（11-02 那条在窗口外）
  assert.equal(result.cases.length, 2);
  assert.equal(result.cases[0].caseId, 'c1');
  // 串行：先 prepare s1、再 read s1，然后才是 s2
  assert.deepEqual(
    result.stores.map((store) => store.status),
    ['ok', 'ok'],
  );
  // 摘要落盘且不含原文
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.totals.cases, 2);
  assert.equal(saved.cases, undefined);
  assert.equal(JSON.stringify(saved).includes('The glass is broken'), false);
  // 状态接口
  const status = collector.status();
  assert.equal(status.running, false);
  const last = collector.getLast();
  assert.equal(last.totals.storesOk, 2);
});

test('采集器：单店失败不影响其它店，整体 partial', async () => {
  const fake = fakeAdapter({ failStores: ['s1'] });
  const { collector } = harness({ adapters: { amazon: fake } });
  const result = await collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01' });
  assert.equal(result.status, 'partial');
  assert.equal(result.totals.storesFailed, 1);
  assert.equal(result.totals.storesOk, 1);
  assert.equal(result.stores[0].status, 'failed');
  assert.equal(result.stores[0].error.kind, 'page');
  assert.ok(result.totals.cases >= 1);
});

test('采集器：单条会话读取失败只跳过这一条', async () => {
  const fake = fakeAdapter({ readThrowsFor: ['c3'] });
  const { collector } = harness({ adapters: { amazon: fake } });
  const result = await collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01' });
  assert.equal(result.status, 'ok');
  assert.equal(result.totals.skippedErrors, 1);
  assert.equal(result.totals.cases, 1); // 只剩 c1
  assert.match(result.stores[1].note, /读取失败/);
});

test('采集器：maxStores / maxPerStore / stores 过滤生效', async () => {
  const fake = fakeAdapter({
    threads: {
      s1: {
        c1: thread('c1', [msg('in', '2026-10-27', 'q1'), msg('out', '2026-10-28', 'a1')]),
        c2: thread('c2', [msg('in', '2026-10-27', 'q2'), msg('out', '2026-10-28', 'a2')]),
      },
      s2: { c3: thread('c3', [msg('in', '2026-10-27', 'q3'), msg('out', '2026-10-28', 'a3')]) },
    },
  });
  const { collector } = harness({ adapters: { amazon: fake } });
  const onlyS1 = await collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01', stores: ['s1'] });
  assert.equal(onlyS1.totals.stores, 1);
  const limited = await collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01', maxStores: 1 });
  assert.equal(limited.totals.stores, 1);
  const reset = harness({ adapters: { amazon: fakeAdapter({
    threads: {
      s1: {
        c1: thread('c1', [msg('in', '2026-10-27', 'q1'), msg('out', '2026-10-28', 'a1')]),
        c2: thread('c2', [msg('in', '2026-10-27', 'q2'), msg('out', '2026-10-28', 'a2')]),
      },
      s2: {},
    },
  }) } });
  const perStore = await reset.collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01', maxPerStore: 1 });
  assert.equal(perStore.stores[0].conversations, 1);
});

test('采集器：closeAfter 才关店；默认不关', async () => {
  const fake = fakeAdapter();
  const { collector } = harness({ adapters: { amazon: fake } });
  await collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01' });
  assert.equal(fake.calls.some((call) => call[0] === 'close'), false);
  const fake2 = fakeAdapter();
  const second = harness({ adapters: { amazon: fake2 } });
  await second.collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01', closeAfter: true, maxPerStore: 1 });
  assert.equal(fake2.calls.filter((call) => call[0] === 'close').length, 2);
});

test('采集器：取消时当前店做完即停，状态 partial', async () => {
  const fake = fakeAdapter({
    onRead: () => {
      // 读到第一条就取消（采集器正在 run 中，cancel() 应当返回 true）
      collectorRef.collector.cancel();
    },
  });
  const collectorRef = harness({ adapters: { amazon: fake } });
  await collectorRef.collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01' });
  const status = collectorRef.collector.status();
  // 已跑完 → running false；落盘摘要里 cancelRequested=true（status 只管运行中，跑完看 getLast）
  assert.equal(status.running, false);
  assert.equal(status.run, null);
  const last = collectorRef.collector.getLast();
  assert.equal(last.cancelRequested, true);
  assert.equal(last.status, 'partial');
  // s2 不应被打开
  assert.equal(fake.calls.some((call) => call[0] === 'prepare' && call[1] === 's2'), false);
});

test('采集器：没有支持的平台时明确失败，不假装跑过', async () => {
  const { collector } = harness({ adapters: { tiktok: { id: 'tiktok', label: 'TikTok', review: { supported: false } } } });
  const result = await collector.run({ platforms: ['tiktok'], from: '2026-10-26', to: '2026-11-01' });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.kind, 'no_platform');
  assert.equal(result.cases.length, 0);
});

test('采集器：窗口解析 —— ISO 周 / 显式日期 / 最近 N 天', () => {
  const { collector } = harness();
  const week = collector.resolveWindow({ week: '2026-W45' });
  assert.equal(week.from, '2026-11-02');
  assert.equal(week.to, '2026-11-03'); // 今天是 11-03，不超过今天
  const explicit = collector.resolveWindow({ from: '2026-10-26', to: '2026-11-01' });
  assert.equal(explicit.from, '2026-10-26');
  assert.equal(explicit.to, '2026-11-01');
  assert.equal(explicit.days, 7);
  const rolling = collector.resolveWindow({ windowDays: 7 });
  assert.equal(rolling.to, '2026-11-03');
  assert.equal(rolling.days, 7);
});

test('采集器：并发调用第二下直接返回 busy，不重入', async () => {
  const fake = fakeAdapter();
  const { collector } = harness({ adapters: { amazon: fake } });
  const first = collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01' });
  const second = await collector.run({ platforms: ['amazon'], from: '2026-10-26', to: '2026-11-01' });
  assert.equal(second.status, 'failed');
  assert.equal(second.error.kind, 'busy');
  await first;
});
