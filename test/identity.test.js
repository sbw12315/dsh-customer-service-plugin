/**
 * 身份的测试。
 *
 * 这一层有两件事必须锁死：
 *   1. **设备级标识不能冒充操作者**。控制台令牌 x-cs-token 在同一台机器上对所有操作者都一样，
 *      拿它派生 operatorId 会把三个人记成一个人 —— 多端看板的「谁干了多少」直接算错。
 *      设备本来就由 installation_id 区分。
 *   2. **审计里不能出现令牌原文**。审计文件是会被整份发出去排障的。
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  OPERATOR_PREFIX,
  UNBOUND_OPERATOR_ID,
  getIdentity,
  operatorHints,
  operatorIdOfHash,
  operatorIdOfToken,
  operatorOf,
  shortHash,
  withOperator,
} from '../lib/identity.js';

/** 造一个带同步令牌哈希的 runtime。 */
function boundRuntime(hash = 'a'.repeat(64)) {
  return { settings: { sync: { tokenHash: hash, installationId: 'abcdef12-1234-4234-8234-1234567890ab' } } };
}

test('已绑定令牌：operatorKind=token，operatorId 取 tokenHash 前 12 位（ag_ 前缀）', () => {
  const hash = crypto.createHash('sha256').update('sk-live-0123456789abcdef', 'utf8').digest('hex');
  const operator = operatorOf(boundRuntime(hash));
  assert.equal(operator.operatorKind, 'token');
  assert.equal(operator.operatorId, `${OPERATOR_PREFIX}${hash.slice(0, 12)}`);
  assert.match(operator.operatorId, /^ag_[0-9a-f]{12}$/);
  // 同一把令牌永远得到同一个 id（可对账），不同令牌得到不同 id。
  assert.equal(operatorOf(boundRuntime(hash)).operatorId, operator.operatorId);
  assert.notEqual(operatorOf(boundRuntime('b'.repeat(64))).operatorId, operator.operatorId);
  // 大写哈希也认（设置文件被手改过大小写，不该变成另一台「没绑定的机器」）。
  assert.equal(operatorOf(boundRuntime(hash.toUpperCase())).operatorId, operator.operatorId);
});

test('未绑定：operatorKind=unbound、operatorId=unbound，且绝不抛', () => {
  assert.deepEqual(operatorOf({}), { operatorId: UNBOUND_OPERATOR_ID, operatorKind: 'unbound' });
  assert.deepEqual(operatorOf(undefined), { operatorId: UNBOUND_OPERATOR_ID, operatorKind: 'unbound' });
  assert.deepEqual(operatorOf({ settings: null }), { operatorId: UNBOUND_OPERATOR_ID, operatorKind: 'unbound' });
  assert.deepEqual(operatorOf({ settings: { sync: { tokenHash: '   ' } } }), {
    operatorId: UNBOUND_OPERATOR_ID,
    operatorKind: 'unbound',
  });
  // settings 的 getter 抛异常也不能把审计拖死。
  const hostile = {};
  Object.defineProperty(hostile, 'settings', {
    get() {
      throw new Error('boom');
    },
  });
  assert.doesNotThrow(() => operatorOf(hostile));
});

test('x-cs-token 不再影响 operatorId：设备级令牌不能冒充操作者', () => {
  // 旧的 operatorHints 会拿控制台令牌派生 `tk_xxx`，那会把同一台机器上的三个人记成一个人。
  const context = { req: { headers: { 'x-cs-token': 'console-token-abc', 'x-forwarded-for': '10.0.0.8' } } };
  assert.deepEqual(operatorHints(context), { operatorId: null, operatorKind: 'unbound' }, '兼容层恒为「无线索」');
  assert.deepEqual(operatorHints(undefined), { operatorId: null, operatorKind: 'unbound' });
  // 即使路由层把这段「无线索」注入 runtime.operator，身份仍然只看绑定情况。
  const unbound = { ...operatorHints(context), settings: {} };
  assert.deepEqual(operatorOf(unbound), { operatorId: UNBOUND_OPERATOR_ID, operatorKind: 'unbound' });
  // 反过来：路由层注入的 operator 也没法覆盖「绑了谁」—— 只有一个真相源。
  const bound = {
    operator: { operatorId: 'tk_evil', operatorKind: 'token' },
    settings: { sync: { tokenHash: 'c'.repeat(64) } },
  };
  assert.equal(operatorOf(bound).operatorId, `${OPERATOR_PREFIX}${'c'.repeat(12)}`);
  assert.equal(operatorOf(bound).operatorKind, 'token');
  // 派生结果里不能出现控制台令牌的任何一段。
  assert.equal(JSON.stringify(operatorOf(bound)).includes('console-token'), false);
});

test('operatorIdOfHash / operatorIdOfToken：不可逆、定长、稳定', () => {
  const hash = 'D'.repeat(64);
  assert.equal(operatorIdOfHash(hash), `ag_${'d'.repeat(12)}`);
  assert.equal(operatorIdOfHash(null), 'ag_');
  assert.equal(operatorIdOfToken('tok').length, OPERATOR_PREFIX.length + 12);
  assert.match(operatorIdOfToken('tok'), /^ag_[0-9a-f]{12}$/);
  assert.equal(operatorIdOfToken(''), null);
  assert.equal(operatorIdOfToken(null), null);
  // 令牌原文绝不出现在派生结果里。
  assert.equal(operatorIdOfToken('super-secret-token').includes('secret'), false);
});

test('shortHash：定长小写 hex，空值也是稳定结果', () => {
  assert.equal(shortHash('abc').length, 64, '缺省给完整 sha256（绑定令牌时要用）');
  assert.match(shortHash('abc'), /^[0-9a-f]{64}$/);
  assert.equal(shortHash('abc'), shortHash('abc'));
  assert.equal(shortHash(null), shortHash(''));
  assert.equal(shortHash('abc', 8).length, 8);
});

test('withOperator：只追加顶层两个字段，事件主体一个字节都不改', () => {
  const event = { kind: 'ticket', name: 'q_1', ok: true, detail: { action: 'created', channel: 'amazon' } };
  const enriched = withOperator(event, {});
  assert.equal(enriched.kind, 'ticket');
  assert.equal(enriched.name, 'q_1');
  assert.equal(enriched.ok, true);
  assert.deepEqual(enriched.detail, event.detail, 'detail 原样保留（审计的敏感字段断言靠它）');
  assert.equal(enriched.operatorId, UNBOUND_OPERATOR_ID);
  assert.equal(enriched.operatorKind, 'unbound');
  // 不改入参（调用方可能还要用原来那份）。
  assert.equal('operatorId' in event, false);
  // 坏输入不抛：补出来的仍然是一个「带身份的空事件」（kind 由审计层自己兜成 unknown）。
  const empty = withOperator(null, {});
  assert.deepEqual(Object.keys(empty).sort(), ['operatorId', 'operatorKind']);
  assert.equal(empty.operatorKind, 'unbound');
});

test('getIdentity：把「这台机器」与「这个操作者」两件事分开报', () => {
  const runtime = boundRuntime();
  const identity = getIdentity(runtime);
  assert.equal(identity.installationId, 'abcdef12-1234-4234-8234-1234567890ab', '设备身份在 installationId 上');
  assert.equal(identity.operatorKind, 'token', '操作者身份在 operatorId/operatorKind 上');
  assert.ok(identity.operatorId.startsWith(OPERATOR_PREFIX));
  // 没绑定的机器**不**编造一个安装 id（那会在多端看板上多出一台幽灵机）。
  const fresh = getIdentity({});
  assert.equal(fresh.installationId, null);
  assert.equal(fresh.operatorKind, 'unbound');
  assert.equal(fresh.fingerprint, null);
  assert.equal(fresh.label, null);
});
