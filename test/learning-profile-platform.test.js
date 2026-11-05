import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyRules,
  normalizeRule,
  normalizeScope,
  parseScope,
  trimProfile,
} from '../lib/learning/profile.js';

/** 造一条规则（只填必要字段，其余由 normalizeRule 补默认）。 */
function rule(scope, from, to, extra = {}) {
  return {
    id: 'lr_' + scope.replace(/[^a-z0-9]+/gi, '_') + '_' + from.length,
    scope,
    kind: 'replace',
    from,
    to,
    support: 10,
    strongSupport: 10,
    distinct: 5,
    strongDistinct: 5,
    confidence: 0.9,
    status: 'active',
    origin: 'auto',
    applied: 0,
    kept: 0,
    reverted: 0,
    ...extra,
  };
}

const BASE = [
  'Dear customer,',
  '',
  'We have received your request and will review it carefully before replying with the next steps. Thank you for your patience.',
  '',
  'Best regards,',
  '',
  'Customer Service Team',
].join('\n');

const FROM = 'We have received your request and will review it carefully before replying with the next steps.';
const TO_AMAZON = 'We have received your request and will look into it before replying with the next steps.';
const TO_LEGACY = 'We have got your message and will come back to you with the next steps.';
const TO_GLOBAL = 'We have your message and will follow up with the next steps.';

/** 造一个 profile。 */
function profile(rules) {
  return { version: 1, profileVersion: 1, rules };
}

test('normalizeScope / parseScope：global、intent、platform+intent 三种作用域', () => {
  assert.equal(normalizeScope('global'), 'global');
  assert.equal(normalizeScope('intent:refund'), 'intent:refund');
  assert.equal(normalizeScope('platform:amazon|intent:refund'), 'platform:amazon|intent:refund');
  assert.equal(normalizeScope('platform:tiktok-shop|intent:shipping'), 'platform:tiktok-shop|intent:shipping');
  // 非法：未知意图 / 大写平台 / 缺意图 / 坏字符
  assert.equal(normalizeScope('intent:unknown'), null);
  assert.equal(normalizeScope('platform:Amazon|intent:refund'), null);
  assert.equal(normalizeScope('platform:amazon'), null);
  assert.equal(normalizeScope('platform:a b|intent:refund'), null);
  assert.equal(normalizeScope(''), null);

  assert.deepEqual(parseScope('global'), { global: true, platform: null, intent: null });
  assert.deepEqual(parseScope('intent:refund'), { global: false, platform: null, intent: 'refund' });
  assert.deepEqual(parseScope('platform:amazon|intent:refund'), {
    global: false,
    platform: 'amazon',
    intent: 'refund',
  });
  assert.deepEqual(parseScope('bad'), { global: false, platform: null, intent: null });
});

test('normalizeRule：平台作用域规则合法保留，非法平台直接丢弃', () => {
  const ok = normalizeRule(rule('platform:amazon|intent:refund', FROM, TO_AMAZON));
  assert.ok(ok);
  assert.equal(ok.scope, 'platform:amazon|intent:refund');
  assert.equal(normalizeRule(rule('platform:Amazon|intent:refund', FROM, TO_AMAZON)), null);
});

test('applyRules：platform+intent 规则优先于跨平台旧规则', () => {
  const prof = profile([
    rule('platform:amazon|intent:refund', FROM, TO_AMAZON),
    rule('intent:refund', FROM, TO_LEGACY),
  ]);
  const result = applyRules(prof, BASE, { intent: 'refund', platform: 'amazon', applyMode: 'safe' });
  assert.ok(result);
  assert.match(result.body, /look into it before replying/);
  assert.doesNotMatch(result.body, /come back to you with the next steps/);
});

test('applyRules：platform 规则绝不跨平台串用（同意图时回落跨平台旧规则）', () => {
  const prof = profile([
    rule('platform:amazon|intent:refund', FROM, TO_AMAZON),
    rule('intent:refund', FROM, TO_LEGACY),
  ]);
  const tiktok = applyRules(prof, BASE, { intent: 'refund', platform: 'tiktok', applyMode: 'safe' });
  assert.ok(tiktok);
  assert.match(tiktok.body, /come back to you with the next steps/);
  assert.doesNotMatch(tiktok.body, /look into it before replying/);
});

test('applyRules：没有传平台时不套平台规则（旧调用点安全）', () => {
  const prof = profile([rule('platform:amazon|intent:refund', FROM, TO_AMAZON)]);
  assert.equal(applyRules(prof, BASE, { intent: 'refund', applyMode: 'safe' }), null);
});

test('applyRules：global 规则对所有平台生效，且优先级低于平台/意图规则', () => {
  const globalRule = rule('global', FROM, TO_GLOBAL);
  const profGlobalOnly = profile([globalRule]);
  const globalResult = applyRules(profGlobalOnly, BASE, { intent: 'refund', platform: 'tiktok', applyMode: 'safe' });
  assert.ok(globalResult);
  assert.match(globalResult.body, /follow up with the next steps/);

  const prof = profile([
    globalRule,
    rule('platform:amazon|intent:refund', FROM, TO_AMAZON),
  ]);
  const amazon = applyRules(prof, BASE, { intent: 'refund', platform: 'amazon', applyMode: 'safe' });
  assert.match(amazon.body, /look into it before replying/);
  assert.doesNotMatch(amazon.body, /follow up with the next steps/);
});

test('applyRules：同一句在两个作用域各有一条时只套一次（高优先级胜）', () => {
  const prof = profile([
    rule('platform:amazon|intent:refund', FROM, TO_AMAZON),
    rule('intent:refund', FROM, TO_LEGACY),
  ]);
  const result = applyRules(prof, BASE, { intent: 'refund', platform: 'amazon', applyMode: 'safe' });
  assert.equal(result.ruleIds.length, 1);
  assert.match(result.body, /look into it before replying/);
});

test('applyRules：意图不匹配时连跨平台旧规则也不套', () => {
  const prof = profile([rule('intent:refund', FROM, TO_LEGACY)]);
  assert.equal(applyRules(prof, BASE, { intent: 'shipping', platform: 'amazon', applyMode: 'safe' }), null);
});

test('trimProfile：分平台作用域各自限额，规则不被错误合并', () => {
  const rules = [];
  // 9 条同平台同意图的 active 规则（每调用 rulesPerIntent=8 上限）
  for (let index = 0; index < 9; index += 1) {
    rules.push(rule(
      'platform:amazon|intent:refund',
      'Sentence number ' + String.fromCharCode(97 + index) + ' for the refund case.',
      'Replacement sentence ' + String.fromCharCode(97 + index) + ' for the refund case.',
      // id 必须唯一：normalizeProfile 按 id 去重，重复 id 会被合并成一条。
      { id: 'lr_amazon_rule_' + index, support: 20 - index, strongSupport: 20 - index },
    ));
  }
  rules.push(rule('platform:tiktok|intent:refund', 'A tiktok sentence for the refund case.', 'A tiktok replacement sentence for the refund case.'));
  const trimmed = trimProfile(profile(rules), { now: new Date('2026-11-04T00:00:00Z') });
  const amazon = trimmed.rules.filter((entry) => entry.scope === 'platform:amazon|intent:refund');
  const tiktok = trimmed.rules.filter((entry) => entry.scope === 'platform:tiktok|intent:refund');
  assert.equal(amazon.length, 8, '同 scope 只保留 8 条 active');
  assert.equal(tiktok.length, 1);
  assert.ok(trimmed.rules.every((entry) => entry.scope === 'global' || /^intent:/.test(entry.scope) || /^platform:/.test(entry.scope)));
});
