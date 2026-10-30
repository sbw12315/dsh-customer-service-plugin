import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DRAFT_STATUSES, DraftError, createDraftStore } from '../lib/store/drafts.js';

const silent = { warn: () => {} };

/** 建一个带可控时钟的草稿库。 */
function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-drafts-'));
  let now = new Date('2026-10-06T02:00:00.000Z');
  const store = createDraftStore({ dir, logger: silent, clock: () => now });
  return {
    store,
    dir,
    tick(ms = 1000) {
      now = new Date(now.getTime() + ms);
    },
  };
}

/** 一条最简草稿输入。 */
const sample = (over = {}) => ({
  platform: 'amazon',
  storeId: '27630232762680',
  storeName: 'Amazon-Cozynome-管理员',
  caseId: 'case-1',
  buyer: 'cain',
  subject: 'Damaged or defective item',
  orderId: '113-9341386-0505001',
  intent: 'replacement',
  intentLabel: '换货 / 补件',
  body: 'Hello Cain,\n\nWe will send a replacement.',
  ...over,
});

test('upsert：新建后落盘，并额外写一份纯文本副本', () => {
  const { store, dir } = makeStore();
  const result = store.upsert(sample());
  assert.equal(result.created, true);
  assert.equal(store.counts().total, 1);
  assert.equal(store.rev, 1);

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'drafts.json'), 'utf8'));
  assert.equal(onDisk.items.length, 1);
  assert.equal(onDisk.rev, 1);

  const textFile = path.join(dir, `${result.item.id}.txt`);
  assert.ok(fs.existsSync(textFile), '应该写一份可读副本');
  assert.match(fs.readFileSync(textFile, 'utf8'), /We will send a replacement/);
});

test('upsert：同一个 caseId 只保留一条，重复巡逻是「更新」不是「新增」', () => {
  const { store } = makeStore();
  const first = store.upsert(sample());
  const second = store.upsert(sample({ body: 'Hello Cain,\n\nUpdated draft.' }));
  assert.equal(second.created, false);
  assert.equal(second.item.id, first.item.id);
  assert.equal(store.counts().total, 1);
  assert.match(store.get(first.item.id).body, /Updated draft/);
  assert.equal(store.get(first.item.id).timeline.at(-1).action, 'regenerated');
});

test('upsert：同一个 caseId 出现在多个店铺（同一账号的管理员/客服条目）时只留一条', () => {
  const { store } = makeStore();
  // 紫鸟里同一个亚马逊账号常常登记成多条店铺，它们看到的是同一批会话。
  const first = store.upsert(sample({ storeId: 'store-admin', storeName: 'Amazon-FUSOU-管理员' }));
  const second = store.upsert(sample({ storeId: 'store-cs', storeName: 'Amazon-FUSOU-客服' }));
  assert.equal(second.created, false, '跨店铺的同 caseId 应该是更新，不是新增');
  assert.equal(second.item.id, first.item.id);
  assert.equal(store.counts().total, 1);
  assert.equal(store.get(first.item.id).dedupeKey, 'amazon:case:case-1');
});

test('upsert：历史上因去重键带 storeId 而留下的重复会被自动合并', () => {
  const { store, dir } = makeStore();
  store.upsert(sample({ storeId: 'a' }));
  // 手工塞一条「老格式」的重复记录，模拟早期版本留下的数据。
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'drafts.json'), 'utf8'));
  doc.items.push({
    id: 'd_legacy',
    dedupeKey: 'amazon:b:case-1',
    caseId: 'case-1',
    storeId: 'b',
    body: 'legacy',
    status: 'draft',
    timeline: [],
  });
  fs.writeFileSync(path.join(dir, 'drafts.json'), JSON.stringify(doc), 'utf8');
  store.invalidate();

  const result = store.upsert(sample({ storeId: 'b' }));
  assert.equal(result.item.id, doc.items[0].id, '保留最早那条');
  assert.equal(store.counts().total, 1, '重复被合并掉');
});

test('upsert：没有 caseId 时退化成 店铺+订单号+买家+主题 的去重键', () => {
  const { store } = makeStore();
  store.upsert(sample({ caseId: '' }));
  store.upsert(sample({ caseId: '', subject: '另一个主题' }));
  assert.equal(store.counts().total, 2);
});

test('upsert：空正文被拒绝', () => {
  const { store } = makeStore();
  assert.throws(() => store.upsert(sample({ body: '   ' })), DraftError);
});

test('list：按店铺/意图/状态/需人工/关键字筛选，并按到期紧急度排序', () => {
  const { store } = makeStore();
  store.upsert(sample({ caseId: 'a', dueMinutes: 300, buyer: 'jen' }));
  store.upsert(sample({ caseId: 'b', dueMinutes: 12, buyer: 'cain', needsHuman: true }));
  store.upsert(sample({ caseId: 'c', storeId: 'other', storeName: 'Amazon-FUSOU-管理员', intent: 'refund', dueMinutes: null, buyer: 'sharon' }));

  assert.equal(store.list({}).total, 3);
  assert.equal(store.list({ storeId: '27630232762680' }).total, 2);
  assert.equal(store.list({ intent: 'refund' }).total, 1);
  assert.equal(store.list({ needsHuman: true }).total, 1);
  assert.equal(store.list({ q: 'sharon' }).total, 1);

  // 最紧急的排最前，没有到期信息的排最后。
  assert.deepEqual(store.list({}).items.map((item) => item.buyer), ['cain', 'jen', 'sharon']);
});

test('facets：给出可筛选的店铺/邮箱清单，且**不受当前筛选影响**', () => {
  const { store } = makeStore();
  store.upsert(sample({ caseId: 'a', storeId: 'st1', storeName: 'Amazon-Cozynome-管理员' }));
  store.upsert(sample({ caseId: 'b', storeId: 'st1', storeName: 'Amazon-Cozynome-管理员' }));
  store.upsert(sample({ caseId: 'c', platform: 'lark-mail', storeId: 'support@fusou.vip', storeName: 'support@fusou.vip' }));

  const all = store.list({});
  assert.deepEqual(
    all.facets.stores.map((facet) => `${facet.platform}/${facet.storeId}:${facet.total}`),
    ['amazon/st1:2', 'lark-mail/support@fusou.vip:1'],
  );

  // 关键：按店铺筛完之后，下拉里的选项不能跟着缩水，否则等于换不了店铺。
  const filtered = store.list({ storeId: 'st1' });
  assert.equal(filtered.total, 2);
  assert.equal(filtered.facets.stores.length, 2, '筛选后选项仍是全集');
  assert.equal(filtered.facets.stores.find((facet) => facet.storeId === 'support@fusou.vip').total, 1);
});

test('counts：给出状态、意图、店铺分布与需人工数', () => {
  const { store } = makeStore();
  store.upsert(sample({ caseId: 'a' }));
  store.upsert(sample({ caseId: 'b', needsHuman: true }));
  const counts = store.counts();
  assert.equal(counts.total, 2);
  assert.equal(counts.byStatus.draft, 2);
  assert.equal(counts.byIntent.replacement, 2);
  assert.equal(counts.byStore['Amazon-Cozynome-管理员'], 2);
  assert.equal(counts.needsHuman, 1);
});

test('upsert：人工改过/批过/填过的草稿，巡逻重新生成时不覆盖正文', () => {
  const { store } = makeStore();
  const first = store.upsert(sample({ body: '机器生成的初稿' }));

  // 人改过正文
  store.patch(first.item.id, { body: '人手改过的正文' });
  const rerun = store.upsert(sample({ body: '巡逻又生成了一版' }));
  assert.equal(rerun.created, false);
  assert.equal(rerun.preserved, true);
  assert.equal(store.get(first.item.id).body, '人手改过的正文', '不能把人工修改冲掉');
  assert.match(store.get(first.item.id).timeline.at(-1).detail, /保留人工版本/);

  // 只是被巡逻重新生成过（没人动过）的，仍然允许刷新正文
  const second = store.upsert(sample({ caseId: 'case-2', body: 'v1' }));
  store.upsert(sample({ caseId: 'case-2', body: 'v2' }));
  assert.equal(store.get(second.item.id).body, 'v2');
});

test('upsert：标记为已批准/已填入的草稿同样受保护', () => {
  const { store } = makeStore();
  const { item } = store.upsert(sample({ body: '初稿' }));
  store.patch(item.id, { status: 'approved' });
  const rerun = store.upsert(sample({ body: '新一版' }));
  assert.equal(rerun.preserved, true);
  assert.equal(store.get(item.id).body, '初稿');
  assert.equal(store.get(item.id).status, 'approved');
});

test('patch：改正文/状态，状态白名单外直接报错', () => {
  const { store, tick } = makeStore();
  const { item } = store.upsert(sample());
  tick();
  const edited = store.patch(item.id, { body: 'Hello Cain,\n\nRewritten.' });
  assert.match(edited.body, /Rewritten/);
  assert.equal(edited.timeline.at(-1).action, 'edited');

  const approved = store.patch(item.id, { status: 'approved' });
  assert.equal(approved.status, 'approved');
  assert.ok(DRAFT_STATUSES.includes('approved'));

  assert.throws(() => store.patch(item.id, { status: 'sent' }), DraftError);
  assert.throws(() => store.patch(item.id, { body: '  ' }), DraftError);
  assert.throws(() => store.patch('nope', { body: 'x' }), DraftError);
});

test('patch：乐观锁冲突返回带 currentRev 的 409 类错误', () => {
  const { store } = makeStore();
  const { item } = store.upsert(sample());
  store.patch(item.id, { status: 'approved' });
  let error = null;
  try {
    store.patch(item.id, { status: 'discarded' }, { expectedRev: 0 });
  } catch (cause) {
    error = cause;
  }
  assert.ok(error instanceof DraftError);
  assert.equal(error.status, 409);
});

test('草稿库损坏时退化为空库，而不是让插件起不来', () => {
  const { store, dir } = makeStore();
  store.upsert(sample());
  fs.writeFileSync(path.join(dir, 'drafts.json'), '{不是 JSON', 'utf8');
  store.invalidate();
  assert.equal(store.counts().total, 0);
  assert.doesNotThrow(() => store.upsert(sample({ caseId: 'x' })));
});

test('rev 每次写入递增', () => {
  const { store } = makeStore();
  assert.equal(store.rev, 0);
  store.upsert(sample());
  assert.equal(store.rev, 1);
  store.upsert(sample({ caseId: 'y' }));
  assert.equal(store.rev, 2);
});

test('remove：真删一条（记录 + 正文副本），不存在时返回 null', () => {
  const { store, dir } = makeStore();
  const { item } = store.upsert(sample());
  const textPath = path.join(dir, item.id + '.txt');
  assert.equal(fs.existsSync(textPath), true, '先确认副本确实写了');

  assert.equal(store.remove('d_nope'), null, '不存在返回 null，交给路由报 404');
  assert.equal(store.counts().total, 1, '删一个不存在的 id 不能误删别的');

  const removed = store.remove(item.id);
  assert.equal(removed.id, item.id);
  assert.equal(store.get(item.id), undefined);
  assert.equal(store.counts().total, 0);
  assert.equal(fs.existsSync(textPath), false, '正文副本要一起清掉，别在目录里留孤儿文件');

  // 必须落盘：换个实例读同一目录也该是空的。
  assert.equal(store.rev, 2);
  const reopened = createDraftStore({ dir, logger: silent });
  assert.equal(reopened.counts().total, 0);
});

test('remove：删掉之后同一个 caseId 能重新生成，而不是被判成「更新」', () => {
  const { store } = makeStore();
  const first = store.upsert(sample()).item;
  store.remove(first.id);
  const again = store.upsert(sample());
  assert.equal(again.created, true, '删掉就该能重建');
  assert.notEqual(again.item.id, first.id);
});

/* ── v0.17.0 复盘/学习字段 ───────────────────────────────────────────────────
 * 周复盘要回答三个问题：模板原文和人改后的正文差在哪、这条草稿被谁用了、
 * 最后发出去的是什么。为此草稿库要留下「生成时不变量」与「发出结果」两份数据。
 * ─────────────────────────────────────────────────────────────────────────── */

/** 把一批 v0.16.x 格式的老草稿直接写进 drafts.json，模拟升级前的库。 */
function writeLegacyDoc(dir, items) {
  fs.writeFileSync(
    path.join(dir, 'drafts.json'),
    JSON.stringify({ version: 1, rev: items.length, items }, null, 2),
    'utf8',
  );
}

test('迁移：老草稿缺的新字段就地补默认值，且读操作不落盘', () => {
  const { store, dir } = makeStore();
  writeLegacyDoc(dir, [
    {
      id: 'd_old',
      dedupeKey: 'amazon:case:legacy-1',
      caseId: 'legacy-1',
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
      platform: 'amazon',
      storeId: 's1',
      storeName: 'Amazon-Old',
      buyer: 'old',
      intent: 'inquiry',
      status: 'draft',
      body: '老草稿正文',
      runId: 'p_old',
      timeline: [{ at: '2026-09-01T00:00:00.000Z', action: 'created', detail: '巡逻 p_old 生成' }],
    },
  ]);

  const item = store.get('d_old');
  assert.equal(item.generatedBody, '老草稿正文', '旧正文是唯一能拿到的基线');
  assert.equal(item.generatedAt, '2026-09-01T00:00:00.000Z', '基线时间回填成创建时间');
  assert.equal(item.generatedRunId, 'p_old', '老记录的 runId 就是生成它的那一次');
  assert.equal(item.generatedSource, 'legacy', '老基线不可全信，标记 legacy');
  assert.equal(item.learned, null);
  assert.equal(item.filledBy, null);
  assert.equal(item.filledAt, null);
  assert.equal(item.outcome, null);

  // load() 只补内存，不能顺手写盘（否则列表页轮询会一直顶 rev，乐观锁全乱）。
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'drafts.json'), 'utf8'));
  assert.equal(raw.items[0].generatedBody, undefined, '读操作不该把迁移写回磁盘');
  assert.equal(raw.rev, 1);
  assert.equal(store.rev, 1);

  // runId 缺失的老记录，generatedRunId 补 null。
  writeLegacyDoc(dir, [
    { id: 'd_old2', body: 'x', createdAt: '2026-09-02T00:00:00.000Z', status: 'draft', timeline: [] },
  ]);
  store.invalidate();
  assert.equal(store.get('d_old2').generatedRunId, null);
  assert.equal(store.get('d_old2').generatedSource, 'legacy');
});

test('upsert：新建草稿带上 generated*/learned/filled*/outcome 默认值', () => {
  const { store } = makeStore();
  const base = sample({ runId: 'p_gen', generatedRunId: 'p_gen', generatedSource: 'template' });
  const { item } = store.upsert(base);
  assert.equal(item.generatedBody, base.body, '没人工改过时基线=正文');
  assert.equal(item.generatedAt, '2026-10-06T02:00:00.000Z');
  assert.equal(item.generatedRunId, 'p_gen');
  assert.equal(item.generatedSource, 'template');
  assert.equal(item.learned, null);
  assert.equal(item.filledBy, null);
  assert.equal(item.filledAt, null);
  assert.equal(item.outcome, null);

  // generatedBody 可以与正文不同（调用方明确给了模板基线）。
  const override = store.upsert(sample({ caseId: 'g2', body: '正文A', generatedBody: '模板基线B' })).item;
  assert.equal(override.body, '正文A');
  assert.equal(override.generatedBody, '模板基线B');

  // 历史导入的草稿标 legacy。
  const legacy = store.upsert(sample({ caseId: 'g3', generatedSource: 'legacy' })).item;
  assert.equal(legacy.generatedSource, 'legacy');
});

test('upsert：learned 只认合法形状，ruleIds 最多 8 条', () => {
  const { store } = makeStore();
  const { item } = store.upsert(
    sample({
      caseId: 'learn-1',
      learned: {
        profileVersion: 'v3', // 字符串不认
        ruleIds: [' r1 ', '', 7, 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'],
      },
    }),
  );
  assert.equal(item.learned.profileVersion, null);
  assert.deepEqual(item.learned.ruleIds, ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']);

  const valid = store.upsert(sample({ caseId: 'learn-2', learned: { profileVersion: 4, ruleIds: ['tone'] } })).item;
  assert.deepEqual(valid.learned, { profileVersion: 4, ruleIds: ['tone'] });

  // 传垃圾值 = 这次没套用任何规则。
  const junk = store.upsert(sample({ caseId: 'learn-3', learned: 'oops' })).item;
  assert.equal(junk.learned, null);
});

test('upsert：没被人动过的草稿重新生成时，正文与基线一起刷新', () => {
  const { store, tick } = makeStore();
  const first = store.upsert(sample({ body: 'v1 模板', generatedRunId: 'p_1' })).item;
  tick();
  const second = store.upsert(
    sample({
      body: 'v2 套用学习',
      generatedBody: 'v2 套用学习',
      generatedRunId: 'p_2',
      learned: { profileVersion: 2, ruleIds: ['r9'] },
    }),
  );
  assert.equal(second.created, false);
  assert.equal(second.preserved, false);
  const item = store.get(first.id);
  assert.equal(item.body, 'v2 套用学习');
  assert.equal(item.generatedBody, 'v2 套用学习', '基线跟着刷新');
  assert.equal(item.generatedAt, '2026-10-06T02:00:01.000Z');
  assert.equal(item.generatedRunId, 'p_2');
  assert.equal(item.generatedSource, 'template');
  assert.deepEqual(item.learned, { profileVersion: 2, ruleIds: ['r9'] });
});

test('upsert：人工改过的草稿重新生成时，generatedBody/learned 保持不动', () => {
  const { store, tick } = makeStore();
  const { item } = store.upsert(
    sample({ body: '模板原文', generatedRunId: 'p_1', learned: { profileVersion: 1, ruleIds: ['r1'] } }),
  );
  store.patch(item.id, { body: '人工改后的正文' });
  tick();
  const rerun = store.upsert(
    sample({ body: '巡逻新版本', generatedRunId: 'p_2', learned: { profileVersion: 2, ruleIds: ['r2'] } }),
  );
  assert.equal(rerun.preserved, true);
  const current = store.get(item.id);
  assert.equal(current.body, '人工改后的正文', '正文保留人工版');
  assert.equal(current.generatedBody, '模板原文', '基线不能被巡逻刷新');
  assert.deepEqual(current.learned, { profileVersion: 1, ruleIds: ['r1'] }, '学习套用记录也保持第一次生成时的');
  assert.equal(current.generatedRunId, 'p_1');
});

test('patch：filledBy 只接受 auto/manual，并记 filledAt（不写 timeline）', () => {
  const { store, tick } = makeStore();
  const { item } = store.upsert(sample());
  const before = item.timeline.at(-1).action;
  tick();
  const manual = store.patch(item.id, { filledBy: 'manual' });
  assert.equal(manual.filledBy, 'manual');
  assert.equal(manual.filledAt, '2026-10-06T02:00:01.000Z');
  assert.equal(manual.timeline.at(-1).action, before, 'filledBy 不进 timeline，别打乱「最后一条动作」');
  assert.equal(store.rev, 2, '改了字段要落盘');

  // 非法值静默忽略：可选元数据传错不该让整次 patch 失败。
  const ignored = store.patch(item.id, { filledBy: 'robot' });
  assert.equal(ignored.filledBy, 'manual');
  assert.equal(store.rev, 2, '非法值等于没改，不落盘');

  const auto = store.patch(item.id, { filledBy: 'auto' });
  assert.equal(auto.filledBy, 'auto');
});

test('patch：不接受客户端直接改 outcome', () => {
  const { store } = makeStore();
  const { item } = store.upsert(sample());
  let error = null;
  try {
    store.patch(item.id, { outcome: { kind: 'accepted' } });
  } catch (cause) {
    error = cause;
  }
  assert.ok(error instanceof DraftError);
  assert.equal(error.status, 400);
  assert.equal(store.get(item.id).outcome, null);
  assert.equal(store.rev, 1, '被拒绝的调用不该落盘');
});

test('recordOutcome：accepted 记录结果与最终文本指纹，不改正文', () => {
  const { store, dir, tick } = makeStore();
  const { item } = store.upsert(sample({ body: '模板正文' }));
  tick();
  const recorded = store.recordOutcome(item.id, {
    outcome: { kind: 'accepted', source: 'manual', confidence: 0.9, similarity: 1, tags: ['replacement', 'tone'] },
  });
  assert.equal(recorded.outcome.kind, 'accepted');
  assert.equal(recorded.outcome.at, '2026-10-06T02:00:01.000Z');
  assert.equal(recorded.outcome.source, 'manual');
  assert.equal(recorded.outcome.confidence, 0.9);
  assert.equal(recorded.outcome.similarity, 1);
  assert.equal(recorded.outcome.lengthBefore, '模板正文'.length);
  assert.equal(recorded.outcome.lengthAfter, '模板正文'.length);
  assert.match(recorded.outcome.finalHash, /^[0-9a-f]{40}$/, '没给哈希时用最终正文算一个');
  assert.deepEqual(recorded.outcome.tags, ['replacement', 'tone']);
  assert.deepEqual(recorded.outcome.removed, []);
  assert.deepEqual(recorded.outcome.added, []);
  assert.equal(recorded.body, '模板正文', 'accepted = 没改正文');
  assert.equal(recorded.timeline.at(-1).action, 'outcome');
  assert.match(recorded.timeline.at(-1).detail, /记录发出结果：accepted/);

  // 必须落盘：换一个实例读同一目录也能看到结果。
  const reopened = createDraftStore({ dir, logger: silent });
  assert.equal(reopened.get(item.id).outcome.kind, 'accepted');
});

test('recordOutcome：modified 用最终发出文本更新正文，并记 sent 时间线', () => {
  const { store, dir, tick } = makeStore();
  const { item } = store.upsert(sample({ body: '模板正文' }));
  tick();
  const recorded = store.recordOutcome(item.id, {
    body: '人工最终发出的正文',
    outcome: { kind: 'modified', removed: ['原句'], added: ['新句'], similarity: 0.6 },
  });
  assert.equal(recorded.body, '人工最终发出的正文');
  assert.equal(recorded.outcome.lengthBefore, '模板正文'.length);
  assert.equal(recorded.outcome.lengthAfter, '人工最终发出的正文'.length);
  assert.deepEqual(recorded.outcome.removed, ['原句']);
  assert.deepEqual(recorded.outcome.added, ['新句']);
  const actions = recorded.timeline.map((entry) => entry.action);
  assert.deepEqual(actions.slice(-2), ['sent', 'outcome']);
  assert.equal(recorded.generatedBody, '模板正文', '人工改动前的基线不变，复盘才有 diff 可做');
  assert.match(fs.readFileSync(path.join(dir, item.id + '.txt'), 'utf8'), /人工最终发出的正文/);
});

test('recordOutcome：unused 只记录结果；body 与草稿相同不产生 sent 记录', () => {
  const { store, tick } = makeStore();
  const { item } = store.upsert(sample({ body: '模板正文' }));
  tick();
  const recorded = store.recordOutcome(item.id, { body: '模板正文', outcome: { kind: 'unused' } });
  assert.equal(recorded.outcome.kind, 'unused');
  assert.equal(recorded.body, '模板正文');
  assert.equal(recorded.timeline.some((entry) => entry.action === 'sent'), false);
  assert.equal(recorded.timeline.at(-1).action, 'outcome');
});

test('recordOutcome：已记录过的默认 409，overwrite=true 才能覆盖', () => {
  const { store } = makeStore();
  const { item } = store.upsert(sample());
  store.recordOutcome(item.id, { outcome: { kind: 'accepted' } });
  let error = null;
  try {
    store.recordOutcome(item.id, { outcome: { kind: 'modified' } });
  } catch (cause) {
    error = cause;
  }
  assert.ok(error instanceof DraftError);
  assert.equal(error.status, 409);
  assert.match(error.message, /已记录过发出结果/);
  assert.equal(store.get(item.id).outcome.kind, 'accepted', '重复提交不能悄悄改掉已有结果');

  const overwritten = store.recordOutcome(item.id, { outcome: { kind: 'modified' } }, { overwrite: true });
  assert.equal(overwritten.outcome.kind, 'modified');

  let notFound = null;
  try {
    store.recordOutcome('d_nope', { outcome: { kind: 'accepted' } });
  } catch (cause) {
    notFound = cause;
  }
  assert.equal(notFound.status, 404);
});

test('recordOutcome：kind 非法 400；数组截断、数字只认有限数、source/哈希截断', () => {
  const { store } = makeStore();
  const { item } = store.upsert(sample({ body: '模板正文' }));
  assert.throws(
    () => store.recordOutcome(item.id, { outcome: { kind: 'sent' } }),
    (error) => error instanceof DraftError && error.status === 400,
  );
  assert.equal(store.get(item.id).outcome, null, '非法 kind 不能落盘');

  const long = 'x'.repeat(500);
  const recorded = store.recordOutcome(item.id, {
    outcome: {
      kind: 'modified',
      source: 's'.repeat(100),
      confidence: Number.NaN,
      similarity: Number.POSITIVE_INFINITY,
      lengthBefore: 'oops',
      lengthAfter: 12.5,
      tags: Array.from({ length: 20 }, (_, index) => 'tag' + index),
      removed: Array.from({ length: 8 }, (_, index) => 'r' + index),
      added: [long, '', 42, 'ok'],
      finalHash: 'h'.repeat(200),
    },
  });
  assert.equal(recorded.outcome.confidence, 0, 'NaN 不是有限数');
  assert.equal(recorded.outcome.similarity, 0, 'Infinity 不是有限数');
  assert.equal(recorded.outcome.lengthBefore, '模板正文'.length, '非数字退回默认长度');
  assert.equal(recorded.outcome.lengthAfter, 12.5);
  assert.equal(recorded.outcome.source.length, 64);
  assert.equal(recorded.outcome.tags.length, 12);
  assert.equal(recorded.outcome.removed.length, 5);
  assert.equal(recorded.outcome.added.length, 2);
  assert.equal(recorded.outcome.added[0], long.slice(0, 400));
  assert.equal(recorded.outcome.finalHash.length, 128);
});

test('counts：byOutcome 与 pendingOutcome 给出「发了没回填」的清单口径', () => {
  const { store } = makeStore();
  const accepted = store.upsert(sample({ caseId: 'a' })).item;
  const modified = store.upsert(sample({ caseId: 'b' })).item;
  const unused = store.upsert(sample({ caseId: 'c' })).item;
  const approved = store.upsert(sample({ caseId: 'd' })).item;
  const manualFilled = store.upsert(sample({ caseId: 'e' })).item;
  const autoFilled = store.upsert(sample({ caseId: 'f' })).item;
  const editedDraft = store.upsert(sample({ caseId: 'g' })).item;
  const editedFilled = store.upsert(sample({ caseId: 'h' })).item;

  store.recordOutcome(accepted.id, { outcome: { kind: 'accepted' } });
  store.recordOutcome(modified.id, { outcome: { kind: 'modified' } });
  store.recordOutcome(unused.id, { outcome: { kind: 'unused' } });
  store.patch(approved.id, { status: 'approved' });
  store.patch(manualFilled.id, { status: 'filled', filledBy: 'manual' });
  store.patch(autoFilled.id, { status: 'filled', filledBy: 'auto' });
  store.patch(editedDraft.id, { body: '人工改但还没批准' }); // draft 状态，不算待回填
  store.patch(editedFilled.id, { body: '人工改过的' });
  store.patch(editedFilled.id, { status: 'filled' }); // filled + edited，算待回填

  const counts = store.counts();
  assert.deepEqual(counts.byOutcome, { accepted: 1, modified: 1, unused: 1, none: 5 });
  assert.equal(counts.pendingOutcome, 3, '已批准 / 人工填过 / 人工改完又填入的才算待回填');
});
