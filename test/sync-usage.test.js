/**
 * 用量差分的测试。
 *
 * 这里守的是「多端看板不能算错」这件事，而错法只有几种：
 *   - 重复计入（同一段用量被报两次）→ 看板偏高；
 *   - 负增量（宿主缓存被清之后数字往回跳）→ 用户以为丢数据；
 *   - baseline 不同步（不值得上报时忘了更新）→ 同一段用量反复上报。
 * 所以每一条都单独断言。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { USAGE_THRESHOLD, bucketOf, diffUsage, totalOf, worthReporting } from '../lib/store/sync-usage.js';

/** 造一个桶。 */
function bucket(input = 0, output = 0, read = 0, write = 0) {
  return { input_tokens: input, output_tokens: output, cache_read_tokens: read, cache_write_tokens: write };
}

test('首次同步：没有任何 baseline 时，全部算增量', () => {
  const current = { s1: { '2026-10-30': bucket(100, 20, 5, 0) } };
  const result = diffUsage(null, current);
  assert.equal(result.changed, true);
  assert.equal(result.deltaTokens, 125);
  assert.deepEqual(result.delta.sessions.s1['2026-10-30'], bucket(100, 20, 5, 0));
  assert.equal(result.delta.sessions_count, 1);
  assert.equal(result.delta.input_tokens, 100);
  assert.equal(result.delta.output_tokens, 20);
  assert.equal(result.delta.cache_read_tokens, 5);
  assert.deepEqual(result.nextBaseline, current);
});

test('高水位差分：只报「比上次多出来」的那部分，重复调用不会重复计数', () => {
  const first = diffUsage(null, { s1: { d1: bucket(100, 10) } });
  // 再读一次一模一样的数据：没有变化。
  const same = diffUsage(first.nextBaseline, { s1: { d1: bucket(100, 10) } });
  assert.equal(same.changed, false);
  assert.equal(same.deltaTokens, 0);
  assert.deepEqual(same.delta.sessions, {});
  // 涨了一部分：只报差额。
  const grown = diffUsage(first.nextBaseline, { s1: { d1: bucket(180, 10) } });
  assert.equal(grown.changed, true);
  assert.deepEqual(grown.delta.sessions.s1.d1, bucket(80, 0));
  assert.equal(grown.deltaTokens, 80);
  // 用「上一次的 nextBaseline」继续对着更大的值差：差额仍然正确。
  const next = diffUsage(grown.nextBaseline, { s1: { d1: bucket(180, 25) } });
  assert.deepEqual(next.delta.sessions.s1.d1, bucket(0, 15));
});

test('宿主缓存被清 / 会话被删：不报负增量，baseline 跟着收敛', () => {
  const baseline = diffUsage(null, { s1: { d1: bucket(500, 100) }, s2: { d1: bucket(10, 1) } }).nextBaseline;
  const shrunk = diffUsage(baseline, { s1: { d1: bucket(5, 1) } });
  assert.equal(shrunk.changed, false, '变小不是「新用量」');
  assert.equal(shrunk.deltaTokens, 0);
  assert.deepEqual(shrunk.nextBaseline, { s1: { d1: bucket(5, 1) } }, '消失的会话从 baseline 里删掉');
  // 之后按新 baseline 继续往上走，依然不会把旧数字再报一遍。
  const grown = diffUsage(shrunk.nextBaseline, { s1: { d1: bucket(50, 2) } });
  assert.deepEqual(grown.delta.sessions.s1.d1, bucket(45, 1));
});

test('nextBaseline 与当前值完全对齐（哪怕这次没有增量）', () => {
  const baseline = { s1: { d1: bucket(10) } };
  const result = diffUsage(baseline, { s1: { d1: bucket(12) } });
  assert.equal(result.changed, true, '涨了 2 个 token 也算变化（会不会上报由阈值决定）');
  assert.deepEqual(result.nextBaseline, { s1: { d1: bucket(12) } });
  const quiet = diffUsage(baseline, { s1: {} });
  assert.deepEqual(quiet.nextBaseline, { s1: {} });
});

test('多会话 / 多天：delta 逐桶给出，汇总数等于各桶之和', () => {
  const current = {
    s1: { d1: bucket(10), d2: bucket(20, 2) },
    s2: { d2: bucket(30, 3, 4) },
  };
  const result = diffUsage(null, current);
  assert.equal(result.delta.sessions_count, 2);
  assert.equal(result.delta.input_tokens, 60);
  assert.equal(result.delta.output_tokens, 5);
  assert.equal(result.delta.cache_read_tokens, 4);
  assert.equal(result.deltaTokens, 69);
  assert.deepEqual(Object.keys(result.delta.sessions.s1).sort(), ['d1', 'd2']);
});

test('坏输入不抛：null / 字符串 / 数组 / 非法数字一律当 0 或空', () => {
  assert.deepEqual(diffUsage(null, null).delta.sessions, {});
  assert.equal(diffUsage('nope', 'nope').changed, false);
  assert.equal(diffUsage({}, []).changed, false);
  // 四个桶全非法 ⇒ 这一天没有任何有效用量，连桶都不出现（而不是出现一个全 0 的桶）。
  const weird = diffUsage(null, { s1: { d1: { input_tokens: -5, output_tokens: '9', cache_read_tokens: Number.NaN } } });
  assert.deepEqual(weird.delta.sessions, {});
  assert.deepEqual(weird.nextBaseline, { s1: { d1: bucket(0, 0, 0, 0) } }, 'baseline 仍然要对齐，哪怕全是 0');
  assert.equal(weird.changed, false);
});

test('bucketOf / totalOf：只管四个桶、只收非负数', () => {
  assert.deepEqual(bucketOf({ input_tokens: 3.6, output_tokens: -1, cache_write_tokens: 2 }), bucket(4, 0, 0, 2));
  assert.deepEqual(bucketOf(null), bucket(0, 0, 0, 0));
  assert.equal(totalOf(bucket(1, 2, 3, 4)), 10);
  assert.equal(totalOf(null), 0);
});

test('worthReporting：低于 1000 token 一律当噪声', () => {
  // 新机器第一次同步：分母是 0，只看绝对阈值。
  assert.equal(worthReporting(diffUsage(null, { s1: { d1: bucket(800) } })), false);
  assert.equal(worthReporting(diffUsage(null, { s1: { d1: bucket(1000) } })), true);
  assert.equal(worthReporting(diffUsage(null, null)), false);
});

test('worthReporting：只看绝对量 —— 大累计底子上的正常增量照样要上报', () => {
  // 这是修掉的那个线上故障：分母曾是 lifetime 累计（8.5 亿 token → 门槛 4270 万），
  // 导致用了几小时之后每分钟的增量永远达不到门槛，看板一直是 0。
  const big = diffUsage(null, { s1: { d1: bucket(853_000_000) } });
  const small = diffUsage({ ...big.nextBaseline }, { s1: { d1: bucket(853_005_000) } });
  assert.equal(small.deltaTokens, 5000);
  assert.equal(worthReporting(small), true, '只要 ≥1000 token 就该发，不再看 lifetime 占比');
  assert.equal(USAGE_THRESHOLD.ratio, 0, '相对门槛默认关闭');
  assert.equal(USAGE_THRESHOLD.minTokens, 1000);
  // 显式传 ratio 时仍可按累计占比判断（保留给特例/测试）。
  assert.equal(worthReporting(small, { ratio: 0.05, minTokens: 1000 }), false);
  // 绝对量不到 1000：先攒着（由 sync 层保证不推进基线），这里返回 false。
  const tiny = diffUsage(null, { s1: { d1: bucket(500) } });
  assert.equal(worthReporting(tiny), false, '绝对量不够先攒着');
});
