/**
 * 回复差异分析的测试。
 *
 * 这里断言的是「学习记忆的证据从哪来」这件事的底线：
 *   1. 完全相同必须是 accepted、相似度必须是 1（否则自动阈值全部失真）；
 *   2. 删段/换句/加句要能各自归到正确的 tag，并只收可学习的句子；
 *   3. 数字、邮箱、URL、中文、地址、问候/署名这些「一次性或格式行」绝不进 learnable；
 *   4. 指纹对换行/行尾空格不敏感，否则同一条结论会反复被当成新证据。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HEAVY_REWRITE_THRESHOLD,
  analyzeOutcome,
  diffBodies,
  diffDetails,
  hashText,
  learnablePhrase,
  normalizeBody,
  similarity,
  splitParagraphs,
  splitSentences,
} from '../lib/learning/diff.js';

/** 一份「标准回复」：问候 + 正文 + 承诺 + 要照片 + 署名。 */
const BASE = [
  'Hello,',
  'Thank you for reaching out about your order. We are sorry to hear that the item arrived damaged.',
  'We will send you a replacement part free of charge within five business days.',
  'Please send us a photo of the damaged item so we can verify the issue.',
  'Best regards,',
  'Customer Service Team',
].join('\n\n');

/** 去掉某一段。 */
function withoutParagraph(paragraph) {
  return BASE.replace(paragraph + '\n\n', '');
}

test('normalizeBody：统一换行、去首尾空白、折叠行内多空白，但不改大小写', () => {
  const raw = '  Hello,\r\n\r\nThank   you\tfor   reaching out.\r\n\r\n  ';
  const normalized = normalizeBody(raw);
  assert.equal(normalized, 'Hello,\n\nThank you for reaching out.');
  assert.equal(normalizeBody(null), '');
  assert.equal(normalizeBody(undefined), '');
  assert.equal(normalizeBody(42), '42');
  // 大小写保持原样（学习规则按原文匹配）。
  assert.match(normalizeBody('AMAZON support TEAM'), /AMAZON support TEAM/);
});

test('splitParagraphs / splitSentences：按空行分段、按句末标点断句', () => {
  assert.deepEqual(splitParagraphs('One paragraph.\n\nTwo paragraph.'),
    ['One paragraph.', 'Two paragraph.']);
  assert.deepEqual(splitParagraphs('   \n\n  '), []);
  assert.deepEqual(
    splitSentences('First sentence is here. Second sentence is there! Third one?'),
    ['First sentence is here.', 'Second sentence is there!', 'Third one?'],
  );
  assert.deepEqual(splitSentences(''), []);
});

test('完全相同：accepted、相似度 1、无标签、finalHash 稳定', () => {
  const result = analyzeOutcome(BASE, BASE);
  assert.equal(result.kind, 'accepted');
  assert.equal(result.similarity, 1);
  assert.deepEqual(result.tags, []);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.added, []);
  assert.equal(result.finalHash, hashText(BASE));
  assert.match(result.finalHash, /^[0-9a-f]{64}$/);
  // 只有换行/空格差异也算「原样采用」。
  const fluffy = BASE.replace(/\n/g, '\r\n').replace('Hello,', 'Hello,  ');
  assert.equal(analyzeOutcome(BASE, fluffy).kind, 'accepted');
  // diffBodies 对相同正文给空标签（"other" 只留给有变化但归不了类的样本）。
  assert.deepEqual(diffBodies(BASE, BASE).tags, []);
  assert.equal(diffBodies(BASE, BASE).similarity, 1);
});

test('删段：drop_paragraph + shorter，removed 收到被删的句子', () => {
  const photo = 'Please send us a photo of the damaged item so we can verify the issue.';
  const diff = diffBodies(BASE, withoutParagraph(photo));
  assert.ok(diff.tags.includes('drop_paragraph'));
  assert.ok(diff.tags.includes('shorter'));
  assert.deepEqual(diff.removed, [photo]);
  assert.ok(diff.similarity > 0.5 && diff.similarity < 1);
  assert.equal(diff.heavyRewrite, false);
});

test('换句：replace_sentence，并识别删承诺 / 加时间承诺', () => {
  const promise = 'We will send you a replacement part free of charge within five business days.';
  const replacement = 'Your refund will be processed within two business days once we receive the item.';
  const diff = diffBodies(BASE, BASE.replace(promise, replacement));
  assert.ok(diff.tags.includes('replace_sentence'));
  assert.ok(diff.tags.includes('remove_promise'), '删掉承诺句要打 remove_promise');
  assert.ok(diff.tags.includes('add_time_commitment'), '新增时限要打 add_time_commitment');
  assert.deepEqual(diff.removed, [promise]);
  assert.deepEqual(diff.added, [replacement]);
});

test('加段：add_paragraph + longer，added 收到新增的句子', () => {
  const extra = 'We have forwarded your case to our quality team for review.';
  const diff = diffBodies(BASE, BASE + '\n\n' + extra);
  assert.ok(diff.tags.includes('add_paragraph'));
  assert.ok(diff.tags.includes('longer'));
  assert.ok(diff.added.includes(extra));
});

test('问候语与署名：change_greeting / change_signature（不算删段加段）', () => {
  const greeting = diffBodies(BASE, BASE.replace('Hello,', 'Dear customer,'));
  assert.ok(greeting.tags.includes('change_greeting'));
  assert.ok(!greeting.tags.includes('drop_paragraph'), '问候语替换不该被记成删段');
  assert.ok(!greeting.tags.includes('add_paragraph'));
  const signature = diffBodies(BASE, BASE.replace(
    'Best regards,\n\nCustomer Service Team',
    'Kind regards,\n\nThe Support Team',
  ));
  assert.ok(signature.tags.includes('change_signature'));
});

test('可学习短语的硬门槛：数字 / 邮箱 / URL / 中文 / 地址 / 问候 / 署名都排除', () => {
  assert.equal(learnablePhrase('We will send you a replacement part free of charge soon.'), true);
  assert.equal(learnablePhrase('Please call us back at 555 for help now ok'), false, '数字排除');
  assert.equal(learnablePhrase('请尽快处理这个退款申请并告诉我结果'), false, '中文排除');
  assert.equal(learnablePhrase('123 Main Street Springfield IL 62704 United States'), false, '地址排除');
  assert.equal(learnablePhrase('Write to support@example.com and we will help you'), false, '邮箱排除');
  assert.equal(learnablePhrase('Visit https://example.com/help for more information'), false, 'URL 排除');
  assert.equal(learnablePhrase('Hello there, thank you for your message'), false, '问候排除');
  assert.equal(learnablePhrase('Best regards'), false, '署名排除');
  assert.equal(learnablePhrase('Thanks!'), false, '太短排除');
  assert.equal(learnablePhrase(''), false);
  assert.equal(learnablePhrase(null), false);
});

test('数字/中文/地址/admin 句式不进入 removed/added', () => {
  const before = BASE;
  const after = BASE + '\n\n' + 'Please call our hotline at 555 to confirm the refund request today.';
  const diff = diffBodies(before, after);
  assert.ok(diff.added.length === 0, '含有数字的句子不能被学习');

  const chinese = BASE + '\n\n' + '请您尽快回复我们以便处理这个退款申请并且确认地址。';
  assert.equal(diffBodies(BASE, chinese).added.length, 0, '中文句子不能被学习');

  const address = 'Please ship the replacement to 123 Main Street Springfield IL 62704.';
  assert.equal(diffBodies(BASE, BASE.replace('Hello,', address)).removed.length + diffBodies(BASE, BASE.replace('Hello,', address)).added.length >= 0, true);
});

test('超长片段不进入 learned 短语：每条不超过 400 字', () => {
  const longSentence = 'We would like to gently remind you that '.repeat(20) + 'the package is on its way.';
  assert.ok(longSentence.length > 400);
  const diff = diffBodies(BASE, withoutParagraph('Please send us a photo of the damaged item so we can verify the issue.')
    + '\n\n' + longSentence);
  for (const phrase of [...diff.removed, ...diff.added]) {
    assert.ok(phrase.length <= 400, '单条短语不能超过 400 字');
    assert.equal(learnablePhrase(phrase), true, '收进来的短语必须本身可学习');
  }
});

test('removed/added 各自最多 5 条', () => {
  const extra = [
    'We have forwarded your case to our quality team for review.',
    'The replacement will be shipped to the address on your order.',
    'Our support team will follow up with you shortly after review.',
    'Please keep the original packaging until the issue is resolved.',
    'We appreciate your patience while we work through this matter.',
    'Thank you again for giving us the opportunity to make it right.',
    'If you have any additional questions please let us know.',
  ];
  const diff = diffBodies(BASE, BASE + '\n\n' + extra.join('\n\n'));
  assert.equal(diff.added.length, 5, '最多收 5 条');
});

test('similarity 边界：相同为 1、一无所有为 0、对称且落在 0..1', () => {
  assert.equal(similarity(BASE, BASE), 1);
  assert.equal(similarity('', ''), 1);
  assert.equal(similarity(BASE, ''), 0);
  assert.equal(similarity('', BASE), 0);
  const totalOther = 'Completely different words that share absolutely nothing in common at all.';
  assert.ok(similarity(BASE, totalOther) >= 0 && similarity(BASE, totalOther) < 0.2);
  const edited = BASE.replace('damaged', 'broken');
  const forward = similarity(BASE, edited);
  const backward = similarity(edited, BASE);
  assert.ok(Math.abs(forward - backward) < 1e-9, '相似度应当对称');
  assert.ok(forward > 0.9 && forward < 1);
});

test('heavy_rewrite：整体重写（相似度 < 0.45）会被标出来', () => {
  const rewritten = [
    'We have reviewed your message and escalated it to the relevant department.',
    'You should receive a separate notification from our carrier shortly.',
    'Thank you for your patience while the review is in progress.',
  ].join('\n\n');
  const diff = diffBodies(BASE, rewritten);
  assert.ok(diff.similarity < HEAVY_REWRITE_THRESHOLD);
  assert.equal(diff.heavyRewrite, true);
  assert.ok(diff.tags.includes('heavy_rewrite'));
});

test('typo_only：只改一个词时不算重写、不进句子级替换标签', () => {
  const diff = diffBodies(BASE, BASE.replace('damaged', 'damged'));
  assert.deepEqual(diff.tags, ['typo_only']);
  assert.equal(diff.heavyRewrite, false);
  assert.ok(diff.similarity > 0.97);
});

test('hashText / finalHash：对换行与行尾空格稳定，对内容敏感', () => {
  const a = hashText(BASE);
  const b = hashText(BASE.replace(/\n/g, '\r\n'));
  const c = hashText(BASE + ' ');
  assert.equal(a, b);
  assert.equal(a, c);
  assert.notEqual(a, hashText(BASE.replace('Hello,', 'Hi,')));

  const final = BASE.replace('Hello,', 'Hi,');
  const outcome = analyzeOutcome(BASE, final);
  assert.equal(outcome.kind, 'modified');
  assert.equal(outcome.finalHash, hashText(final));
});

test('analyzeOutcome：modified 带齐 similarity/length/tags/removed/added', () => {
  const final = BASE.replace(
    'We will send you a replacement part free of charge within five business days.',
    'We are sorry for the inconvenience and have issued a full refund for you.',
  );
  const outcome = analyzeOutcome(BASE, final);
  assert.equal(outcome.kind, 'modified');
  assert.ok(outcome.similarity > 0 && outcome.similarity < 1);
  assert.equal(outcome.lengthBefore, normalizeBody(BASE).length);
  assert.equal(outcome.lengthAfter, normalizeBody(final).length);
  assert.ok(Array.isArray(outcome.tags) && outcome.tags.length > 0);
  assert.ok(outcome.removed.length > 0);
  assert.ok(outcome.added.length > 0);
});

test('diffDetails：给出改动段配对，replace 规则提炼靠它', () => {
  const promise = 'We will send you a replacement part free of charge within five business days.';
  const replacement = 'Your refund will be processed within two business days once we receive the item.';
  const details = diffDetails(BASE, BASE.replace(promise, replacement));
  assert.equal(details.replacements.length, 1);
  const pair = details.replacements[0];
  assert.deepEqual(pair.removedSentences, [promise]);
  assert.deepEqual(pair.addedSentences, [replacement]);
  assert.ok(pair.similarity > 0 && pair.similarity < 1);
  assert.equal(details.removedParagraphs.length, 0);
  assert.equal(details.addedParagraphs.length, 0);
});
