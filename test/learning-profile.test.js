/**
 * 学习记忆（规则库）的测试。
 *
 * 断言四类底线：
 *   1. 规范化：坏规则宁可丢弃，数值/枚举/长度都收敛，profile 永远可用；
 *   2. 套用：只有 active 且（review 下只有 manual）规则生效，最多 4 条，
 *      并且有「不删首尾段、结果 ≥120 字、≥2 段、长度变化 ≤40%」的护栏；
 *   3. 裁剪：去重合并、manual 优先、按状态/意图封顶、置信度重算；
 *   4. 存储：原子写、版本递增、损坏退化为空且留现场。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  LEARNING_CAPS,
  RULE_KINDS,
  RULE_ORIGINS,
  RULE_STATUSES,
  applyRules,
  confidenceOf,
  createProfileStore,
  emptyProfile,
  normalizeProfile,
  normalizeScope,
  ruleIdFor,
  ruleScore,
  trimProfile,
} from '../lib/learning/profile.js';

const BASE = [
  'Hello,',
  'Thank you for reaching out about your order. We are sorry to hear that the item arrived damaged.',
  'We will send you a replacement part free of charge within five business days.',
  'Please send us a photo of the damaged item so we can verify the issue.',
  'Best regards,',
  'Customer Service Team',
].join('\n\n');

const PROMISE = 'We will send you a replacement part free of charge within five business days.';
const REPLACEMENT = 'Your refund will be processed within two business days once we receive the item.';

/** 一次性临时目录。 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cs-learning-profile-'));
}

/** 收集告警的 logger。 */
function recordingLogger() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(String(message)), info: () => {} };
}

/** 造一条规则（默认是「高支持的 active replace」）。 */
function makeRule(index = 0, overrides = {}) {
  return {
    id: 'lr_test_' + index,
    scope: 'intent:refund',
    kind: 'replace',
    from: PROMISE,
    to: REPLACEMENT,
    anchor: null,
    support: 4,
    strongSupport: 4,
    distinct: 4,
    strongDistinct: 4,
    confidence: confidenceOf(4),
    status: 'active',
    origin: 'auto',
    applied: 0,
    kept: 0,
    reverted: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    lastSeenAt: '2026-10-01T00:00:00.000Z',
    lastAppliedAt: null,
    ...overrides,
  };
}

/** 用 normalizeProfile 拿到规范规则（避免手写字段形状不一致）。 */
function normalizedRule(index, overrides = {}) {
  const profile = normalizeProfile({ rules: [makeRule(index, overrides)] });
  assert.equal(profile.rules.length, 1, '测试用的规则本身必须合法');
  return profile.rules[0];
}

/** 造一段正文：6 段、长度足够过护栏。 */
function bodyOf(paragraphs) {
  return paragraphs.join('\n\n');
}

test('LEARNING_CAPS：上限与计划口径一致', () => {
  assert.deepEqual(LEARNING_CAPS, {
    profileBytes: 262144,
    totalBytes: 1048576,
    seasonalBytes: 196608,
    reportBytes: 49152,
    reports: 12,
    activeRules: 80,
    rulesPerIntent: 8,
    candidates: 30,
    retiredRules: 20,
    seen: 1500,
    phraseChars: 400,
    topPhrases: 10,
    examples: 5,
  });
  assert.deepEqual(RULE_KINDS, ['drop', 'replace', 'insert']);
  assert.deepEqual(RULE_STATUSES, ['active', 'candidate', 'disabled', 'retired']);
  assert.deepEqual(RULE_ORIGINS, ['auto', 'manual']);
});

test('emptyProfile / normalizeScope / ruleIdFor：空记忆、作用域白名单、确定性 id', () => {
  assert.deepEqual(emptyProfile(), { version: 1, profileVersion: 0, updatedAt: null, rules: [] });
  assert.equal(normalizeScope('global'), 'global');
  assert.equal(normalizeScope('intent:refund'), 'intent:refund');
  assert.equal(normalizeScope('intent:unknown'), null);
  assert.equal(normalizeScope('globalx'), null);
  const first = ruleIdFor('intent:refund', 'replace', PROMISE, REPLACEMENT);
  const second = ruleIdFor('intent:refund', 'replace', PROMISE, REPLACEMENT);
  assert.equal(first, second);
  assert.match(first, /^lr_[0-9a-f]{16}$/);
  assert.notEqual(first, ruleIdFor('intent:shipping', 'replace', PROMISE, REPLACEMENT));
});

test('normalizeProfile：非法规则逐条丢弃，字段收敛，坏 profile 也返回可用对象', () => {
  const long = 'word '.repeat(200);
  const raw = {
    profileVersion: -3,
    updatedAt: 'not-a-date',
    rules: [
      null,
      42,
      { id: '', kind: 'replace', scope: 'intent:refund', from: PROMISE, to: REPLACEMENT },
      { id: 'x'.repeat(65), kind: 'replace', scope: 'intent:refund', from: PROMISE, to: REPLACEMENT },
      { id: 'lr_badkind', kind: 'yank', scope: 'intent:refund', from: PROMISE, to: REPLACEMENT },
      { id: 'lr_badscope', kind: 'replace', scope: 'intent:nope', from: PROMISE, to: REPLACEMENT },
      { id: 'lr_dropempty', kind: 'drop', scope: 'global', from: '', to: '' },
      { id: 'lr_replnomissing', kind: 'replace', scope: 'global', from: PROMISE, to: '' },
      { id: 'lr_insertnoanchor', kind: 'insert', scope: 'global', from: '', to: REPLACEMENT, anchor: '' },
      {
        id: 'lr_ok',
        kind: 'replace',
        scope: 'intent:refund',
        from: long,
        to: long,
        anchor: long,
        support: -5,
        strongSupport: Number.NaN,
        distinct: 2.6,
        confidence: 2,
        status: 'bogus',
        origin: 'bogus',
        applied: 'abc',
      },
      // 重复 id：只留第一条
      makeRule(1, { id: 'lr_ok', status: 'disabled' }),
    ],
  };
  const profile = normalizeProfile(raw);
  assert.equal(profile.version, 1);
  assert.equal(profile.profileVersion, 0);
  assert.equal(profile.updatedAt, null);
  assert.equal(profile.rules.length, 1);
  const rule = profile.rules[0];
  assert.equal(rule.id, 'lr_ok');
  assert.equal(rule.from.length, LEARNING_CAPS.phraseChars);
  assert.equal(rule.to.length, LEARNING_CAPS.phraseChars);
  assert.equal(rule.anchor.length, LEARNING_CAPS.phraseChars);
  assert.equal(rule.support, 0);
  assert.equal(rule.strongSupport, 0);
  assert.equal(rule.distinct, 3);
  assert.equal(rule.confidence, 1);
  assert.equal(rule.status, 'candidate');
  assert.equal(rule.origin, 'auto');
  assert.equal(rule.applied, 0);
  // 非对象输入也不能抛。
  assert.deepEqual(normalizeProfile(null), emptyProfile());
  assert.deepEqual(normalizeProfile('nope'), emptyProfile());
});

test('trimProfile：去重合并（manual 优先）、置信度重算、不修改入参', () => {
  const autoCandidate = normalizedRule(1, { origin: 'auto', status: 'candidate', support: 3, strongSupport: 1 });
  const manualActive = normalizedRule(2, {
    id: 'lr_manual',
    origin: 'manual',
    status: 'active',
    support: 2,
    strongSupport: 2,
    confidence: 0.1,
  });
  const profile = { version: 1, profileVersion: 7, updatedAt: null, rules: [autoCandidate, manualActive] };
  const frozen = JSON.stringify(profile);
  const trimmed = trimProfile(profile);
  assert.equal(trimmed.rules.length, 1, '同 scope/kind/from/to 必须合并');
  const merged = trimmed.rules[0];
  assert.equal(merged.origin, 'manual', 'manual 优先');
  assert.equal(merged.status, 'active');
  assert.equal(merged.id, 'lr_manual', '保留人工规则的 id');
  assert.equal(merged.support, 5, '支持度相加');
  assert.equal(merged.confidence, confidenceOf(5), '置信度按 support 重算');
  assert.equal(trimmed.profileVersion, 7);
  assert.equal(JSON.stringify(profile), frozen, '不能就地修改入参');
});

test('trimProfile：active 总上限 80、同意图上限 8、candidate 30、retired 20', () => {
  const rules = [];
  // 100 条同意图 active：最多留 8 条。
  for (let index = 0; index < 100; index += 1) {
    rules.push(makeRule(1000 + index, {
      scope: 'intent:refund',
      from: 'Refund paragraph ' + index + ' with enough words to be a rule',
      to: 'Replacement paragraph ' + index + ' with enough words to be a rule',
      support: 3 + index / 100,
    }));
  }
  // 100 条 global active：与同意图上限无关，但总 active 不超过 80。
  // 支持度与退款规则一致（3 左右），保证排序时两类规则交错，两个上限都被压到。
  for (let index = 0; index < 100; index += 1) {
    rules.push(makeRule(2000 + index, {
      scope: 'global',
      from: 'Global paragraph ' + index + ' with enough words to be a rule',
      to: 'Global replacement ' + index + ' with enough words to be a rule',
      support: 3,
    }));
  }
  // 40 条 candidate、30 条 retired。
  for (let index = 0; index < 40; index += 1) {
    rules.push(makeRule(3000 + index, {
      status: 'candidate',
      from: 'Candidate paragraph ' + index + ' with enough words to be a rule',
      to: 'Candidate replacement ' + index + ' with enough words',
    }));
  }
  for (let index = 0; index < 30; index += 1) {
    rules.push(makeRule(4000 + index, {
      status: 'retired',
      from: 'Retired paragraph ' + index + ' with enough words to be a rule',
      to: 'Retired replacement ' + index + ' with enough words',
    }));
  }
  const trimmed = trimProfile({ version: 1, profileVersion: 1, updatedAt: null, rules });
  const byStatus = (status) => trimmed.rules.filter((rule) => rule.status === status);
  assert.equal(byStatus('active').filter((rule) => rule.scope === 'intent:refund').length, 8);
  assert.ok(byStatus('active').length <= 80);
  assert.equal(byStatus('candidate').length, 30);
  assert.equal(byStatus('retired').length, 20);

  // 只看退款规则时，按分数保留最高的 8 条（上限口径与 global/候选无关）。
  const refundOnlyRules = rules.filter((rule) => rule.scope === 'intent:refund' && rule.status === 'active');
  const refundTrimmed = trimProfile({ version: 1, profileVersion: 1, updatedAt: null, rules: refundOnlyRules });
  assert.equal(refundTrimmed.rules.length, 8);
  assert.ok(refundTrimmed.rules.every((rule) => Number(rule.from.split(' ')[2]) >= 92));
});

test('ruleScore：强证据与保留次数加分，回退扣分', () => {
  const base = normalizedRule(1, { support: 1, strongSupport: 1, distinct: 1, strongDistinct: 1, kept: 0, reverted: 0, confidence: confidenceOf(1) });
  const stronger = { ...base, strongSupport: 3 };
  const reverted = { ...base, reverted: 4 };
  assert.ok(ruleScore(stronger) > ruleScore(base));
  assert.ok(ruleScore(reverted) < ruleScore(base));
});

test('applyRules：applyMode 三种档位与 active 限制', () => {
  const autoActive = normalizedRule(1);
  const manualActive = normalizedRule(2, {
    origin: 'manual',
    from: 'Please send us a photo of the damaged item so we can verify the issue.',
    to: 'Please reply with a picture of the damaged item so we can look into it.',
  });
  const candidate = normalizedRule(3, { status: 'candidate', support: 99, strongSupport: 99 });
  const disabled = normalizedRule(4, { status: 'disabled' });
  const retired = normalizedRule(5, { status: 'retired' });
  const profile = { version: 1, profileVersion: 9, rules: [autoActive, manualActive, candidate, disabled, retired] };

  assert.equal(applyRules(profile, BASE, { intent: 'refund', applyMode: 'off' }), null, 'off 一律不套');
  assert.equal(applyRules(profile, BASE, { intent: 'refund' }), null, '未知档位按不套处理');

  const review = applyRules(profile, BASE, { intent: 'refund', applyMode: 'review' });
  assert.ok(review);
  assert.deepEqual(review.ruleIds, ['lr_test_2'], 'review 只套 manual active');
  assert.ok(review.body.includes('Please reply with a picture of the damaged item so we can look into it.'));

  const safe = applyRules(profile, BASE, { intent: 'refund', applyMode: 'safe' });
  assert.ok(safe);
  assert.ok(safe.ruleIds.includes('lr_test_1'));
  assert.ok(safe.ruleIds.includes('lr_test_2'));
  assert.ok(!safe.ruleIds.includes('lr_test_3'), 'candidate 即使支持度再高也不套');
  assert.ok(!safe.ruleIds.includes('lr_test_4'));
  assert.ok(!safe.ruleIds.includes('lr_test_5'));
  assert.equal(safe.profileVersion, 9);
});

test('applyRules：按意图作用域过滤，global 对所有意图生效', () => {
  const refundRule = normalizedRule(1);
  const globalRule = normalizedRule(2, {
    id: 'lr_global',
    scope: 'global',
    from: 'Please send us a photo of the damaged item so we can verify the issue.',
    to: 'Please reply with a picture of the damaged item so we can look into it.',
    support: 2,
    strongSupport: 2,
  });
  const profile = { version: 1, profileVersion: 1, rules: [refundRule, globalRule] };
  const refund = applyRules(profile, BASE, { intent: 'refund', applyMode: 'safe' });
  assert.deepEqual(refund.ruleIds, ['lr_test_1', 'lr_global']);
  const shipping = applyRules(profile, BASE, { intent: 'shipping', applyMode: 'safe' });
  assert.deepEqual(shipping.ruleIds, ['lr_global']);
  const noIntent = applyRules(profile, BASE, { applyMode: 'safe' });
  assert.deepEqual(noIntent.ruleIds, ['lr_global'], '没有意图时只套 global');
});

test('applyRules：drop 整段（首尾段受保护）', () => {
  const middle = normalizedRule(1, {
    kind: 'drop',
    to: '',
    from: 'Please send us a photo of the damaged item so we can verify the issue.',
  });
  const profile = { version: 1, profileVersion: 1, rules: [middle] };
  const applied = applyRules(profile, BASE, { intent: 'refund', applyMode: 'safe' });
  assert.ok(applied);
  assert.ok(!applied.body.includes('Please send us a photo'));
  assert.equal(applied.ruleIds.length, 1);

  const first = normalizedRule(2, { id: 'lr_first', kind: 'drop', to: '', from: 'Hello,' });
  assert.equal(
    applyRules({ version: 1, profileVersion: 1, rules: [first] }, BASE, { intent: 'refund', applyMode: 'safe' }),
    null,
    '第一段不能删',
  );
  const last = normalizedRule(3, { id: 'lr_last', kind: 'drop', to: '', from: 'Customer Service Team' });
  assert.equal(
    applyRules({ version: 1, profileVersion: 1, rules: [last] }, BASE, { intent: 'refund', applyMode: 'safe' }),
    null,
    '最后一段不能删',
  );
});

test('applyRules：句内 drop / replace 都能精确命中', () => {
  const sorry = 'We are sorry to hear that the item arrived damaged.';
  const dropRule = normalizedRule(1, { kind: 'drop', to: '', from: sorry });
  const dropped = applyRules({ version: 1, profileVersion: 1, rules: [dropRule] }, BASE, {
    intent: 'refund',
    applyMode: 'safe',
  });
  assert.ok(dropped);
  assert.ok(!dropped.body.includes(sorry));
  assert.ok(dropped.body.includes('Thank you for reaching out about your order.'));

  const replaceRule = normalizedRule(2, {
    id: 'lr_sentence_replace',
    from: sorry,
    to: 'We are very sorry about the damaged item you received.',
  });
  const replaced = applyRules({ version: 1, profileVersion: 1, rules: [replaceRule] }, BASE, {
    intent: 'refund',
    applyMode: 'safe',
  });
  assert.ok(replaced);
  assert.ok(replaced.body.includes('We are very sorry about the damaged item you received.'));
  assert.ok(!replaced.body.includes(sorry));
});

test('applyRules：insert 在 anchor 段之后插入', () => {
  const rule = normalizedRule(1, {
    kind: 'insert',
    from: '',
    to: 'We have forwarded your case to our quality team for review.',
    anchor: 'Please send us a photo of the damaged item so we can verify the issue.',
  });
  const applied = applyRules({ version: 1, profileVersion: 1, rules: [rule] }, BASE, {
    intent: 'refund',
    applyMode: 'safe',
  });
  assert.ok(applied);
  const paragraphs = applied.body.split('\n\n');
  const anchorIndex = paragraphs.indexOf('Please send us a photo of the damaged item so we can verify the issue.');
  assert.equal(paragraphs[anchorIndex + 1], 'We have forwarded your case to our quality team for review.');
});

test('applyRules：最多 4 条，每条只套一次', () => {
  const paragraphs = [
    'Hello,',
    'Thank you for reaching out about your order and we are sorry for the trouble.',
    'First original paragraph that can be replaced by the first rule safely.',
    'Second original paragraph that can be replaced by the second rule safely.',
    'Third original paragraph that can be replaced by the third rule safely.',
    'Fourth original paragraph that can be replaced by the fourth rule safely.',
    'Fifth original paragraph that can be replaced by the fifth rule safely.',
    'Best regards,',
    'Customer Service Team',
  ];
  const body = bodyOf(paragraphs);
  const rules = paragraphs.slice(2, 7).map((paragraph, index) => normalizedRule(100 + index, {
    id: 'lr_cap_' + index,
    from: paragraph,
    to: 'Replacement paragraph which is long enough for the guard rails to allow applying it safely.',
    support: 5 - index + 5,
  }));
  const applied = applyRules({ version: 1, profileVersion: 1, rules }, body, { intent: 'refund', applyMode: 'safe' });
  assert.ok(applied);
  assert.equal(applied.ruleIds.length, 4, '一次最多套 4 条');
  assert.ok(applied.body.includes(paragraphs[2]) === false);
  assert.ok(applied.body.includes(paragraphs[6]), '第 5 条规则不该被套用');
});

test('applyRules：护栏——结果太短 / 长度变化过大 / 无法命中都返回 null', () => {
  const shortBody = 'Hello,\n\nPlease send us a photo of the damaged item so we can verify the issue.';
  const rule = normalizedRule(1, {
    kind: 'drop',
    to: '',
    from: 'Please send us a photo of the damaged item so we can verify the issue.',
  });
  assert.equal(
    applyRules({ version: 1, profileVersion: 1, rules: [rule] }, shortBody, {
      intent: 'refund',
      applyMode: 'safe',
    }),
    null,
    '删完只剩 <120 字就不套',
  );

  const longReplacement = 'This replacement paragraph is intentionally very long so that it pushes the total body length far beyond the allowed change ratio for a single edit. '.repeat(3);
  const growRule = normalizedRule(2, {
    id: 'lr_grow',
    from: 'Customer Service Team',
    to: longReplacement,
  });
  assert.equal(
    applyRules({ version: 1, profileVersion: 1, rules: [growRule] }, BASE, {
      intent: 'refund',
      applyMode: 'safe',
    }),
    null,
    '长度变化超过 40% 就不套',
  );

  const missRule = normalizedRule(3, { id: 'lr_miss', from: 'This sentence does not exist in the body at all.' });
  assert.equal(
    applyRules({ version: 1, profileVersion: 1, rules: [missRule] }, BASE, {
      intent: 'refund',
      applyMode: 'safe',
    }),
    null,
  );
});

test('applyRules：含数字 / 邮箱 / URL / 中文 / 模板占位符的规则不套用', () => {
  const dangerous = [
    normalizedRule(1, { id: 'lr_digit', from: 'Please call us back at 555 to confirm the refund request.', to: 'ok then' }),
    normalizedRule(2, { id: 'lr_at', from: 'Write to support@example.com and we will help you with it.', to: 'ok then' }),
    normalizedRule(3, { id: 'lr_http', from: 'Visit https://example.com/help for more information now.', to: 'ok then' }),
    normalizedRule(4, { id: 'lr_cjk', from: '请尽快处理这个退款申请并告诉我结果好吗', to: 'ok then' }),
    normalizedRule(5, { id: 'lr_template', from: 'Here is the {{order_id}} reference for your replacement.', to: 'ok then' }),
  ];
  for (const rule of dangerous) {
    assert.equal(
      applyRules({ version: 1, profileVersion: 1, rules: [rule] }, BASE, {
        intent: 'refund',
        applyMode: 'safe',
      }),
      null,
      rule.id + ' 不该被套用',
    );
  }
});

test('createProfileStore：原子写、版本递增、mtime 缓存与损坏恢复', () => {
  const dir = tempDir();
  const file = path.join(dir, 'profile.json');
  const logger = recordingLogger();
  const clock = () => new Date('2026-10-30T04:00:00.000Z');
  const store = createProfileStore({ file, logger, clock });

  assert.equal(store.load().rules.length, 0);
  const first = store.save({ version: 1, profileVersion: 0, rules: [normalizedRule(1)] });
  assert.equal(first.profileVersion, 1);
  assert.equal(first.updatedAt, '2026-10-30T04:00:00.000Z');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).rules.length, 1);

  const second = store.save(first);
  assert.equal(second.profileVersion, 2, '每次保存 version 至少 +1');
  assert.equal(store.snapshot().profileVersion, 2);
  assert.equal(store.snapshot().rules.active, 1);

  // 损坏：退化为空 + 留一份覆盖式现场 + 告警。
  fs.writeFileSync(file, '{ not json', 'utf8');
  store.invalidate();
  const recovered = store.load();
  assert.deepEqual(recovered.rules, []);
  assert.equal(logger.warnings.length, 1);
  assert.ok(fs.existsSync(file + '.corrupt.json'));
  // 坏文件之后还能正常保存/读取。
  const third = store.save({ version: 1, profileVersion: 0, rules: [normalizedRule(2)] });
  assert.equal(store.load().rules.length, 1);
  assert.equal(third.profileVersion, 1);
});

test('createProfileStore.apply：有 active 规则时改正文，没有时返回 null', () => {
  const dir = tempDir();
  const store = createProfileStore({ file: path.join(dir, 'profile.json') });
  assert.equal(store.apply(BASE, { intent: 'refund', applyMode: 'safe' }), null);
  store.save({ version: 1, profileVersion: 0, rules: [normalizedRule(1)] });
  const applied = store.apply(BASE, { intent: 'refund', applyMode: 'safe' });
  assert.ok(applied);
  assert.ok(applied.body.includes(REPLACEMENT));
  assert.equal(applied.profileVersion, 1);
});
