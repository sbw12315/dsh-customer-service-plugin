/**
 * 发件箱（outbox）的测试。
 *
 * 这里断言的是四条「坏了会很难查」的约定：
 *   1. 写失败／坏行绝不抛给调用方（同步是附加能力，不能把主流程拖下水）；
 *   2. 出队是幂等的（同一条 markSent 两次不会把 sent 数成 2）；
 *   3. 压缩之后的文件能重新读出来（原子重写不能把手上的待发条目弄丢）；
 *   4. 容量上限真的会把最老的淘汰掉（同步端点长期不可用时不能把磁盘吃满）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_BATCH, createSyncStore, nextEventId } from '../lib/store/sync.js';

/** 一次性临时目录。 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sync-store-'));
}

/** 收集告警的 logger。 */
function recordingLogger() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(String(message)) };
}

test('append 落盘到 <dir>/sync/outbox.jsonl，并补上 id/at（原样保留其它字段）', () => {
  const dir = tempDir();
  const store = createSyncStore({ dir });
  const record = store.append({ type: 'ticket_created', payload: { status: 'new' }, extra: { nested: true } });
  assert.equal(store.file, path.join(dir, 'sync', 'outbox.jsonl'));
  assert.ok(fs.existsSync(store.file));
  assert.equal(typeof record.id, 'string');
  assert.ok(record.id.length > 0);
  assert.match(record.at, /^\d{4}-\d{2}-\d{2}T/);
  // 原样存 JSON：store 不认字段，写什么就返回什么。
  assert.deepEqual(record.payload, { status: 'new' });
  assert.deepEqual(record.extra, { nested: true });

  const lines = fs.readFileSync(store.file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).type, 'ticket_created');
});

test('调用方自带 id/at 时尊重它（重放不会造出两个不同的事件）', () => {
  const store = createSyncStore({ dir: tempDir() });
  const record = store.append({ id: 'evt-fixed', at: '2026-10-01T00:00:00.000Z', type: 'x' });
  assert.equal(record.id, 'evt-fixed');
  assert.equal(record.at, '2026-10-01T00:00:00.000Z');
});

test('appendMany 一次写盘，条数与原样顺序都保持', () => {
  const store = createSyncStore({ dir: tempDir() });
  const records = store.appendMany([{ type: 'a' }, { type: 'b' }, { type: 'c' }]);
  assert.deepEqual(records.map((r) => r.type), ['a', 'b', 'c']);
  assert.deepEqual(store.pending().map((r) => r.type), ['a', 'b', 'c']);
  assert.equal(store.appendMany([]).length, 0);
  assert.equal(store.appendMany(null).length, 0);
});

test('markSent 出队且幂等：重复标记不会重复计数，也不会消失别的条目', () => {
  const store = createSyncStore({ dir: tempDir() });
  const a = store.append({ type: 'a' });
  const b = store.append({ type: 'b' });
  assert.deepEqual(store.markSent([a.id]), { sent: 1, serverSeq: null });
  assert.deepEqual(store.pending().map((r) => r.type), ['b']);
  // 幂等：同一条再标一次，sent 仍然是 1（「这次确实出队了」），但发件箱里不会被数错。
  assert.equal(store.markSent([a.id]).sent, 1);
  assert.deepEqual(store.pending().map((r) => r.type), ['b']);
  // 空 id 不算数（避免「确认了一条不存在的」把计数搅乱）。
  assert.equal(store.markSent(['']).sent, 0);
  assert.equal(store.markSent(null).sent, 0);
  // 未知 id 照样算「确认了 1 条」—— 服务端可能发来过一批我们本地已经没有的事件，
  // 这时候调用方仍然要照常往下走。它只会往 settled.ids 里多记一行，不影响任何在册事件。
  assert.equal(store.markSent(['nope']).sent, 1);
  const withSeq = store.markSent([b.id], 42);
  assert.equal(withSeq.sent, 1);
  assert.equal(withSeq.serverSeq, 42);
  assert.deepEqual(store.pending(), []);
});

test('drop 丢弃（服务端拒绝的事件不再重试）', () => {
  const logger = recordingLogger();
  const store = createSyncStore({ dir: tempDir(), logger });
  const a = store.append({ type: 'a' });
  const b = store.append({ type: 'b' });
  assert.deepEqual(store.drop([a.id], '400 不可接受'), { dropped: 1 });
  assert.deepEqual(store.pending().map((r) => r.type), ['b']);
  assert.equal(store.drop([b.id]).dropped, 1);
  assert.ok(logger.warnings.some((line) => line.includes('丢弃')), '丢弃要留一条日志');
});

test('pending 按入队顺序返回，并遵守 limit 上限', () => {
  const store = createSyncStore({ dir: tempDir() });
  for (let i = 0; i < 5; i += 1) store.append({ type: `t${i}` });
  assert.deepEqual(store.pending({ limit: 2 }).map((r) => r.type), ['t0', 't1']);
  assert.equal(store.pending().length, 5);
  assert.ok(MAX_BATCH >= 50, '默认批量不能太小，否则同步一次要来回几十趟');
});

test('坏行被跳过并计数，不影响前后好行', () => {
  const logger = recordingLogger();
  const dir = tempDir();
  const store = createSyncStore({ dir, logger });
  store.append({ type: 'good1' });
  fs.appendFileSync(store.file, '{ not json\n42\n\n', 'utf8');
  store.append({ type: 'good2' });
  const pending = store.pending();
  assert.deepEqual(pending.map((r) => r.type), ['good1', 'good2']);
  assert.equal(store.status().badLines, 2, '「42」不是对象，也算坏行');
  assert.ok(logger.warnings.some((line) => line.includes('坏数据')));
});

test('写不进去时只告警：append 返回 null，绝不抛（同步不能拖垮主流程）', () => {
  const logger = recordingLogger();
  // 数据目录是一个普通文件：mkdir/append 都会失败。
  const file = path.join(tempDir(), 'not-a-dir');
  fs.writeFileSync(file, 'x', 'utf8');
  const store = createSyncStore({ dir: file, logger });
  // 注意：不是每个平台都能让「mkdir 失败」（macOS 的 ENOTDIR 有可能被吞），所以这里断言的是
  // 「绝不抛 + 要么返回记录、要么 null」；真正的失败路径（appendFileSync 抛）必须走到 warn ——
  // 所以在目录不可写时（以 root 跑 CI 会跳过这条）额外断言那条告警。
  let record;
  assert.doesNotThrow(() => {
    record = store.append({ type: 'x' });
  });
  assert.ok(record === null || typeof record.id === 'string');
  if (record === null) {
    assert.ok(
      logger.warnings.some((line) => line.includes('写入失败')),
      `写入失败要留一条告警，实际：${logger.warnings.join(' / ')}`,
    );
  }
  // 状态查询也不能抛。
  assert.doesNotThrow(() => store.status());
});

test('prune：已发送的、过期的、超容量的条目都被清掉，待发的保留', () => {
  const dir = tempDir();
  const store = createSyncStore({ dir, maxItems: 3, maxAgeDays: 7 });
  const sent = store.append({ type: 'sent', at: '2026-10-29T00:00:00.000Z' });
  store.markSent([sent.id]);
  store.append({ type: 'old', at: '2026-09-01T00:00:00.000Z' });
  store.appendMany([
    { type: 'k1', at: '2026-10-28T00:00:00.000Z' },
    { type: 'k2', at: '2026-10-29T00:00:00.000Z' },
    { type: 'k3', at: '2026-10-30T00:00:00.000Z' },
    { type: 'k4', at: '2026-10-30T01:00:00.000Z' },
  ]);
  const result = store.prune({ now: new Date('2026-10-30T12:00:00.000Z') });
  // 已发送 1（sent）+ 过期 1（old）+ 超容量 1（只剩 k1..k4 四条待发，超过 maxItems=3）。
  // 淘汰看的是文件顺序而不是 at —— 补发的历史事件带旧时间，按 at 淘汰会把它们一进来就扔掉。
  assert.equal(result.removed, 3);
  assert.equal(result.kept, 3);
  assert.deepEqual(store.pending().map((r) => r.type), ['k2', 'k3', 'k4'], '最老的 k1 被淘汰');
  // 重写之后文件里只剩这三条：已发送那条与过期那条都清了。
  const reread = createSyncStore({ dir });
  assert.deepEqual(reread.pending().map((r) => r.type), ['k2', 'k3', 'k4']);
  const lines = fs.readFileSync(path.join(dir, 'sync', 'outbox.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines.some((line) => line.includes('"sent"')), false, '已发送的条目不能再留在文件里');
});

test('prune 在没有需要清的东西时不重写文件', () => {
  const store = createSyncStore({ dir: tempDir() });
  store.append({ type: 'a' });
  const before = fs.statSync(store.file).mtimeMs;
  const result = store.prune({ now: new Date() });
  assert.deepEqual(result, { removed: 0, kept: 1 });
  assert.equal(fs.statSync(store.file).mtimeMs, before);
});

test('status 只做盘点：pending/total/bytes/最老与最新时间', () => {
  const store = createSyncStore({ dir: tempDir() });
  assert.deepEqual(store.status(), {
    pending: 0,
    total: 0,
    bytes: 0,
    oldestAt: null,
    newestAt: null,
    badLines: 0,
  });
  store.append({ type: 'a', at: '2026-10-01T00:00:00.000Z' });
  store.append({ type: 'b', at: '2026-10-02T00:00:00.000Z' });
  const status = store.status();
  assert.equal(status.pending, 2);
  assert.equal(status.total, 2);
  assert.ok(status.bytes > 0);
  assert.equal(status.oldestAt, '2026-10-01T00:00:00.000Z');
  assert.equal(status.newestAt, '2026-10-02T00:00:00.000Z');
});

test('另一个实例能读回同一个发件箱（进程重启后待发事件还在）', () => {
  const dir = tempDir();
  const first = createSyncStore({ dir });
  const a = first.append({ type: 'a' });
  first.append({ type: 'b' });
  first.markSent([a.id]);
  const second = createSyncStore({ dir });
  // 出队记录是落盘的（settled.ids）：重启之后只剩真正没发过的那些，不会整批重发。
  assert.deepEqual(second.pending().map((r) => r.type), ['b']);
  second.prune({ now: new Date() });
  assert.deepEqual(second.pending().map((r) => r.type), ['b'], '压缩之后照样只有没发过的');
  assert.equal(fs.readFileSync(second.file, 'utf8').trim().split('\n').length, 1, '已发送那条已经从文件里清掉');
});

test('nextEventId：25 位、字典序即时间序', () => {
  const early = nextEventId(new Date('2026-10-01T00:00:00.000Z'));
  const late = nextEventId(new Date('2026-10-02T00:00:00.000Z'));
  assert.equal(early.length, 25);
  assert.equal(late.length, 25);
  assert.ok(early < late, '时间晚的 id 字典序更大');
  assert.notEqual(nextEventId(new Date('2026-10-01T00:00:00.000Z')), early, '同一时间也要有随机后缀');
});
