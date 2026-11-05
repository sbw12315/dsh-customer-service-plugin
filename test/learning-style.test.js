/**
 * 口吻记忆（lib/learning/style.js）的测试。
 *
 * 覆盖契约要求的四类底线：
 *   1. 脱敏：email / URL / 电话 / 订单号 / 物流单号 / 买家名都不能进短语与落盘文件；
 *   2. 模板化：问候/落款/署名只以模板或白名单值出现（Hi {name}, / Best regards,）；
 *   3. 聚合与合并：只看 dir==='out'、按意图聚合、加权衰减（半衰期 30 天、下限 0.25）、
 *      上限裁剪（96KB / 120 句 / 8 意图 / 12 句每意图 / top 6）；
 *   4. 防御：坏数据一律降级、guidance 同输入幂等、store 损坏自愈且原子写。
 *
 * 测试数据全部是假数据：买家名 Samplebuyer、订单号 123-4567890-1234567、
 * 邮箱 buyer@example.com、地址 742 Evergreen Terrace（动画里的假地址）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  STYLE_CAPS,
  analyzeReply,
  buildStyleBatch,
  createStyleStore,
  emptyStyle,
  mergeStyle,
  normalizeStyle,
  scrubCase,
  scrubText,
  styleGuidance,
} from '../lib/learning/style.js';
import { learnablePhrase } from '../lib/learning/diff.js';
import { INTENTS } from '../lib/reply.js';

/** 固定的参考时刻：2026-11-03（周二，ISO 周 2026-W45）。 */
const NOW = new Date('2026-11-03T08:30:00.000Z');
const NOW_ISO = NOW.toISOString();
/** 30 天前的同一时刻：加权合并的衰减权重正好是 0.5。 */
const THIRTY_DAYS_AGO = '2026-10-04T00:00:00.000Z';
const NOW_MIDNIGHT = '2026-11-03T00:00:00.000Z';

/** 假 PII：落盘文件里一旦出现这些串就说明脱敏漏了。 */
const PII = Object.freeze({
  buyer: 'Samplebuyer',
  order: '123-4567890-1234567',
  email: 'buyer@example.com',
  link: 'https://sellercentral.example.com/messaging/inbox?cc=0000',
  phone: '+1 (555) 010-1234',
  street: '742 Evergreen Terrace',
});

/** 一条正常发出的回复（会走到短语与模板）。 */
const OUT_BODY = [
  'Hi Samplebuyer,',
  '',
  'Thank you for reaching out to us. We are sorry to hear that the replacement part arrived broken.',
  '',
  'We will send you a replacement part free of charge.',
  '',
  'Best regards,',
  'Samplebrand Customer Service',
].join('\n');

/** 第二条回复：不同问候/落款，用来验证聚合。 */
const OUT_BODY_TWO = [
  'Hello Samplebuyer,',
  '',
  'We have received your message and will look into it. Please allow us some time to check the details.',
  '',
  'Kind regards,',
  'Samplebrand Customer Service',
].join('\n');

/** 造一条 §2.1 形状的采集 case（假数据）。 */
function makeCase(overrides = {}) {
  return {
    platform: 'amazon',
    storeId: '00000000000000',
    storeName: 'Amazon-Samplebrand-管理员',
    caseId: 'cc-0000',
    url: PII.link,
    buyer: PII.buyer,
    country: 'US',
    subject: 'Inquiry from Amazon customer Samplebuyer (Order: 123-4567890-1234567)',
    orderId: PII.order,
    messages: [
      {
        dir: 'in',
        date: '2026-10-28T10:00:00.000Z',
        dateKey: '2026-10-28',
        body:
          'Hi, the replacement part arrived broken. I need a new one please. My email is ' +
          PII.email +
          ' and my order is ' +
          PII.order +
          '. My address is ' +
          PII.street +
          '.',
      },
      { dir: 'out', date: '2026-10-28T12:00:00.000Z', dateKey: '2026-10-28', body: OUT_BODY },
    ],
    ...overrides,
  };
}

/** 第二个 case：退款意图、不同回复。 */
function makeRefundCase(overrides = {}) {
  return {
    platform: 'amazon',
    storeId: '00000000000001',
    storeName: 'Amazon-Samplebrand-管理员',
    caseId: 'cc-0001',
    url: PII.link,
    buyer: PII.buyer,
    country: 'US',
    subject: 'Inquiry from Amazon customer Samplebuyer (Order: 123-4567890-1234567)',
    orderId: PII.order,
    messages: [
      {
        dir: 'in',
        date: '2026-10-29T09:00:00.000Z',
        dateKey: '2026-10-29',
        body: 'This is taking so long. I would like a refund, please.',
      },
      { dir: 'out', date: '2026-10-29T11:00:00.000Z', dateKey: '2026-10-29', body: OUT_BODY_TWO },
    ],
    ...overrides,
  };
}

/** 临时目录（store 测试用）。 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cs-learning-style-'));
}

/** 生成互不相同的纯字母串（不能有数字：learnablePhrase 拒收含数字的句子）。 */
function alphaOf(index) {
  let value = Math.max(0, Math.floor(index));
  let out = '';
  do {
    out = String.fromCharCode(65 + (value % 26)) + out;
    value = Math.floor(value / 26);
  } while (value > 0);
  return out;
}

/** 造一个可学习的长句（唯一、无数字、15..400 字符）。 */
function phraseOf(index, length = 90) {
  const seed = ('We appreciate your patience and understanding while we review option ' + alphaOf(index) + ' with care. ').repeat(6);
  return seed.slice(0, Math.max(20, Math.min(400, length)));
}

/** 造一个 400 字符的可学习长句（体积裁剪测试用）。 */
function longPhraseOf(index) {
  return phraseOf(index, 400);
}

/** 收集告警的 logger。 */
function recordingLogger() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(String(message)), info: () => {} };
}

/** pretty JSON 字节数（与实现里的落盘口径一致）。 */
function prettyBytes(value) {
  return Buffer.byteLength(JSON.stringify(value, null, 2) + '\n', 'utf8');
}

/** 检查 doc 是合法的 §2.2 结构（坏数据降级后也必须过这一关）。 */
function assertStyleShape(doc) {
  assert.equal(doc.version, 2);
  assert.equal(typeof doc.platforms, 'object');
  assert.equal(typeof doc.generations, 'number');
  assert.equal(typeof doc.sources, 'object');
  assert.equal(typeof doc.sources.browser, 'object');
  assert.equal(Array.isArray(doc.sources.browser.weeks), true);
  const global = doc.global;
  assert.equal(typeof global.replies, 'number');
  assert.equal(typeof global.cases, 'number');
  assert.equal(typeof global.languages, 'object');
  assert.equal(typeof global.length.median, 'number');
  assert.equal(typeof global.greeting.top === 'object', true);
  assert.equal(Array.isArray(global.greeting.top), true);
  assert.equal(Array.isArray(global.closing.top), true);
  assert.equal(Array.isArray(global.signature.top), true);
  assert.equal(typeof global.rates.apology, 'number');
  assert.equal(Array.isArray(global.phrases), true);
  assert.equal(typeof doc.byIntent, 'object');
  // 必须能序列化（落盘前提）。
  JSON.parse(JSON.stringify(doc));
}

/* ── 常量与空结构 ───────────────────────────────────────────────────── */

test('STYLE_CAPS：与契约 §4/§1.1 的上限一致（v2 分平台）', () => {
  assert.deepEqual(STYLE_CAPS, {
    bytes: 128 * 1024,
    phrases: 120,
    intentPhrases: 12,
    intents: 8,
    tops: 6,
    perPlatform: 12,
    platforms: 8,
    platformPhrases: 24,
    platformIntents: 4,
    platformIntentPhrases: 6,
    platformTops: 4,
  });
});

test('emptyStyle：§2.2 空结构；now 只影响 updatedAt', () => {
  const empty = emptyStyle();
  assertStyleShape(empty);
  assert.equal(empty.updatedAt, null);
  assert.equal(empty.generations, 0);
  assert.deepEqual(empty.global.languages, {});
  assert.deepEqual(empty.global.length, { median: 0, p25: 0, p75: 0 });
  assert.deepEqual(empty.global.rates, {
    emoji: 0,
    exclamation: 0,
    contraction: 0,
    question: 0,
    apology: 0,
    promise: 0,
    bullet: 0,
  });
  assert.equal(empty.global.person, null);
  assert.deepEqual(empty.global.phrases, []);
  assert.deepEqual(empty.byIntent, {});

  const stamped = emptyStyle(NOW);
  assert.equal(stamped.updatedAt, NOW_ISO);
  // 坏时间戳不许抛。
  assert.equal(emptyStyle('not-a-date').updatedAt, null);
});

/* ── 归一 ───────────────────────────────────────────────────────────── */

test('normalizeStyle：任何坏数据都降级为空记忆且不抛', () => {
  const badInputs = [
    null,
    undefined,
    42,
    'not json at all',
    '[]',
    [],
    { version: 'x' },
    { global: 'broken' },
    { global: { replies: 'NaN', phrases: 'no' }, byIntent: [], sources: 7 },
    { global: { greeting: { top: 'x' }, closing: null, signature: 3, rates: [] } },
  ];
  for (const input of badInputs) {
    const doc = normalizeStyle(input);
    assertStyleShape(doc);
    assert.equal(doc.global.replies, 0);
    assert.deepEqual(doc.byIntent, {});
  }
  // JSON 字符串也能吃。
  assert.deepEqual(normalizeStyle(JSON.stringify(emptyStyle())), emptyStyle());
});

test('normalizeStyle：幂等（normalize 两次与一次完全一致）', () => {
  const raw = {
    version: 1,
    updatedAt: NOW_ISO,
    generations: 3,
    sources: { browser: { runs: 2, cases: 10, replies: 12, lastAt: NOW_ISO, weeks: ['2026-W45', '2026-W44'] } },
    global: {
      replies: 12,
      cases: 10,
      languages: { en: 10, de: 2 },
      length: { median: 320, p25: 210, p75: 460 },
      paragraphs: { median: 3 },
      sentences: { median: 5 },
      greeting: { kind: 'hi_name', share: 0.5, top: [{ text: 'Hi {name},', count: 6 }] },
      closing: { share: 0.75, top: [{ text: 'Best regards,', count: 9 }] },
      signature: { share: 0.5, top: [{ text: 'Samplebrand Customer Service', count: 6 }] },
      rates: { emoji: 0, exclamation: 0.08, contraction: 0.1, question: 0.25, apology: 0.2, promise: 0.4, bullet: 0 },
      person: 'we',
      phrases: [
        { text: 'Thank you for reaching out to us.', count: 5, intents: ['inquiry'] },
        { text: 'We are sorry to hear that the replacement part arrived broken.', count: 3, intents: ['replacement'] },
      ],
    },
    byIntent: {
      replacement: {
        replies: 6,
        medianChars: 300,
        greetingTop: [{ text: 'Hi {name},', count: 4 }],
        closingTop: [{ text: 'Best regards,', count: 5 }],
        phrases: [{ text: 'We will send you a replacement part free of charge.', count: 3 }],
      },
    },
  };
  const once = normalizeStyle(raw);
  const twice = normalizeStyle(once);
  assert.deepEqual(twice, once);
  // 关键字段保留。
  assert.equal(once.global.greeting.kind, 'hi_name');
  assert.equal(once.global.greeting.top[0].text, 'Hi {name},');
  assert.equal(once.global.closing.share, 0.75);
  assert.equal(once.byIntent.replacement.replies, 6);
  assert.equal(once.sources.browser.weeks.length, 2);
});

test('normalizeStyle：数量上限（120 句 / 8 意图 / 每意图 12 句 / top 6）', () => {
  const phraseList = [];
  for (let index = 0; index < 300; index += 1) {
    phraseList.push({ text: phraseOf(index), count: 300 - index });
  }
  const byIntent = {};
  for (let intentIndex = 0; intentIndex < INTENTS.length; intentIndex += 1) {
    const phrases = [];
    for (let index = 0; index < 20; index += 1) {
      phrases.push({ text: phraseOf(intentIndex * 100 + index), count: 20 - index });
    }
    byIntent[INTENTS[intentIndex]] = { replies: 100 - intentIndex, medianChars: 300, phrases };
  }
  const greetingTops = [
    'Hi {name},',
    'Hello {name},',
    'Dear {name},',
    'Hi,',
    'Hello,',
    'Dear,',
    'Hey {name},',
    'Greetings {name},',
    'Good morning {name},',
    'Good morning,',
  ].map((text, index) => ({ text, count: 10 - index }));
  const languages = {};
  for (let index = 0; index < 50; index += 1) languages[('l' + alphaOf(index)).toLowerCase()] = 50 - index;

  const doc = normalizeStyle({
    global: {
      replies: 100,
      cases: 90,
      languages,
      length: { p25: 500, median: 100, p75: 200 },
      greeting: { kind: 'hi_name', top: greetingTops },
      phrases: phraseList,
    },
    byIntent,
  });

  assertStyleShape(doc);
  assert.equal(doc.global.phrases.length, STYLE_CAPS.phrases);
  // 按 count 降序裁剪：第一句是 count 最高的那批。
  assert.equal(doc.global.phrases[0].count, 300);
  for (let index = 1; index < doc.global.phrases.length; index += 1) {
    assert.ok(doc.global.phrases[index - 1].count >= doc.global.phrases[index].count);
  }
  assert.ok(doc.global.greeting.top.length <= STYLE_CAPS.tops);
  assert.ok(Object.keys(doc.global.languages).length <= 32);
  // 长度三元组按 p25 <= median <= p75 收敛。
  assert.ok(doc.global.length.p25 <= doc.global.length.median);
  assert.ok(doc.global.length.median <= doc.global.length.p75);
  assert.ok(Object.keys(doc.byIntent).length <= STYLE_CAPS.intents);
  for (const entry of Object.values(doc.byIntent)) {
    assert.ok(entry.phrases.length <= STYLE_CAPS.intentPhrases);
  }
});

test('normalizeStyle：文件体积裁剪到 96KB 以内', () => {
  const phrases = [];
  for (let index = 0; index < STYLE_CAPS.phrases; index += 1) {
    phrases.push({ text: longPhraseOf(index), count: 100 - index });
  }
  const byIntent = {};
  for (let intentIndex = 0; intentIndex < INTENTS.length; intentIndex += 1) {
    const list = [];
    for (let index = 0; index < STYLE_CAPS.intentPhrases; index += 1) {
      list.push({ text: longPhraseOf(intentIndex * 100 + index + 10), count: 10 - index });
    }
    byIntent[INTENTS[intentIndex]] = { replies: 30, medianChars: 300, phrases: list };
  }
  const doc = normalizeStyle({
    global: { replies: 300, cases: 250, phrases },
    byIntent,
  });
  assertStyleShape(doc);
  assert.ok(prettyBytes(doc) <= STYLE_CAPS.bytes, '落盘体积必须 <= 128KB');
});
/* ── 脱敏 ───────────────────────────────────────────────────────────── */

test('scrubText：邮箱/链接/订单号/电话/物流单号全部脱敏，普通文本不误伤', () => {
  const raw =
    'Please email ' +
    PII.email +
    ' or visit ' +
    PII.link +
    ' about order ' +
    PII.order +
    ', call ' +
    PII.phone +
    ', tracking 1Z999AA10123456784, invoice 9876543210.';
  const clean = scrubText(raw);
  assert.ok(clean.includes('[email]'), '邮箱应替换成 [email]');
  assert.ok(clean.includes('[link]'), '链接应替换成 [link]');
  assert.ok(clean.includes('[order]'), '订单号应替换成 [order]');
  assert.ok(clean.includes('[phone]'), '电话应替换成 [phone]');
  assert.ok(clean.includes('[number]'), '长数字/物流单号应替换成 [number]');
  assert.equal(clean.includes('@'), false);
  assert.equal(clean.includes('http'), false);
  assert.equal(clean.includes('123-4567890-1234567'), false);
  assert.equal(clean.includes('555'), false);
  // 普通业务句保持原样（脱敏不能把正文搞残）。
  assert.equal(
    scrubText('We will send you a replacement part free of charge.'),
    'We will send you a replacement part free of charge.',
  );
  // 坏输入。
  assert.equal(scrubText(null), '');
  assert.equal(scrubText(123), '');
});

test('scrubText：幂等（脱敏两次与一次一致）', () => {
  const raw = 'Mail ' + PII.email + ' / ' + PII.link + ' / order ' + PII.order + ' / ' + PII.phone;
  const once = scrubText(raw);
  assert.equal(scrubText(once), once);
});

test('scrubCase：整体脱敏、不改入参、消息截断到 40 条', () => {
  const source = makeCase();
  const snapshot = JSON.parse(JSON.stringify(source));
  const clean = scrubCase(source);
  // 不修改入参。
  assert.deepEqual(source, snapshot);
  // 字段级脱敏。
  assert.equal(clean.buyer, '{name}');
  assert.equal(clean.orderId, '[order]');
  assert.equal(clean.url, '[link]');
  assert.equal(clean.platform, 'amazon');
  assert.equal(clean.country, 'US');
  assert.equal(clean.subject.includes(PII.buyer), false);
  assert.equal(clean.subject.includes(PII.order), false);
  assert.ok(clean.subject.includes('{name}'));
  // 正文脱敏后再查一遍。
  const serialized = JSON.stringify(clean);
  for (const secret of [PII.buyer, PII.order, PII.email, PII.link, PII.phone]) {
    assert.equal(serialized.includes(secret), false, '不应残留 ' + secret);
  }
  assert.equal(clean.messages.length, 2);
  assert.equal(clean.messages[0].dir, 'in');
  assert.equal(clean.messages[1].dir, 'out');
  // 坏输入返回空对象，不抛。
  assert.deepEqual(scrubCase(null), {});
  assert.deepEqual(scrubCase('nope'), {});
  // 超过 40 条只留最后 40 条。
  const many = makeCase({
    messages: Array.from({ length: 50 }, (_, index) => ({ dir: 'in', body: 'message ' + index })),
  });
  assert.equal(scrubCase(many).messages.length, 40);
});

/* ── 单条回复分析 ───────────────────────────────────────────────────── */

test('analyzeReply：问候模板化，绝不泄漏具体买家名', () => {
  const hi = analyzeReply('Hi Samplebuyer,\n\nThank you for reaching out to us.');
  assert.equal(hi.greetingKind, 'hi_name');
  assert.equal(hi.greetingText, 'Hi {name},');
  const hello = analyzeReply('Hello Samplebuyer,\n\nWe are sorry for the delay.');
  assert.equal(hello.greetingKind, 'hello_name');
  assert.equal(hello.greetingText, 'Hello {name},');
  const dear = analyzeReply('Dear Samplebuyer,\n\nYour replacement is on the way.');
  assert.equal(dear.greetingKind, 'dear_name');
  assert.equal(dear.greetingText, 'Dear {name},');
  // 无名字形态。
  assert.equal(analyzeReply('Hi there,\n\nThanks.').greetingKind, 'hi');
  assert.equal(analyzeReply('Hi there,\n\nThanks.').greetingText, 'Hi,');
  assert.equal(analyzeReply('Hello,\n\nThanks.').greetingText, 'Hello,');
  // 整条分析结果里不能出现买家名。
  assert.equal(JSON.stringify(hi).includes(PII.buyer), false);
  // 没有问候。
  assert.equal(analyzeReply('Thank you for your message.').greetingKind, 'none');
  assert.equal(analyzeReply('Thank you for your message.').greetingText, '');
});

test('analyzeReply：落款白名单化；品牌署名可学、个人名不学', () => {
  const withBrand = analyzeReply(OUT_BODY);
  assert.equal(withBrand.closingText, 'Best regards,');
  assert.equal(withBrand.signatureText, 'Samplebrand Customer Service');

  assert.equal(analyzeReply('body\n\nKind regards,').closingText, 'Kind regards,');
  assert.equal(analyzeReply('body\n\nThank you,').closingText, 'Thank you,');
  assert.equal(analyzeReply('body\n\nSincerely,').closingText, 'Sincerely,');

  // 个人署名不学（looksLikeSignature / 品牌词都不命中）。
  const personal = analyzeReply('body\n\nBest regards,\nJohn Smith');
  assert.equal(personal.closingText, 'Best regards,');
  assert.equal(personal.signatureText, '');
  // 没有落款、最后一行是普通句子时，也不该把句子当署名。
  const noClosing = analyzeReply('Hi,\n\nWe will keep you updated.');
  assert.equal(noClosing.closingText, '');
  assert.equal(noClosing.signatureText, '');
  // 落款和品牌同一行。
  const combined = analyzeReply('body\n\nBest regards, Samplebrand Customer Service');
  assert.equal(combined.closingText, 'Best regards,');
  assert.equal(combined.signatureText, 'Samplebrand Customer Service');
});

test('analyzeReply：统计标志、人称与语言', () => {
  const rich = analyzeReply(
    'Hi Samplebuyer,\n\nWe are so sorry! Don\'t worry - we will fix it, free of charge within 5 business days.\n\nCould you send a photo?\n\n- one\n- two\n\nBest regards,',
  );
  assert.equal(rich.emoji, false);
  assert.equal(rich.exclamation, true);
  assert.equal(rich.contraction, true);
  assert.equal(rich.question, true);
  assert.equal(rich.apology, true);
  assert.equal(rich.promise, true);
  assert.equal(rich.bullet, true);
  assert.equal(rich.person, 'we');
  assert.equal(rich.language, 'en');
  assert.ok(rich.chars > 0);
  assert.ok(rich.sentences >= 3);
  assert.ok(rich.paragraphs >= 3);

  const emoji = analyzeReply('Thank you so much! 😊');
  assert.equal(emoji.emoji, true);

  const firstPerson = analyzeReply('I checked with my team and I will update you.');
  assert.equal(firstPerson.person, 'i');

  const german = analyzeReply('Wir haben Ihre Bestellung erhalten und danke für die Nachricht.');
  assert.equal(german.language, 'de');
});

test('analyzeReply：坏输入不抛，字段永远可用', () => {
  for (const input of [null, undefined, 42, {}, []]) {
    const analysis = analyzeReply(input);
    // 非字符串按 String() 收敛（与 diff.normalizeBody 同一口径），但绝不能抛。
    assert.equal(typeof analysis.chars, 'number');
    assert.ok(analysis.chars >= 0);
    assert.equal(typeof analysis.greetingKind, 'string');
    assert.equal(typeof analysis.greetingText, 'string');
    assert.equal(typeof analysis.closingText, 'string');
    assert.equal(typeof analysis.signatureText, 'string');
    assert.equal(analysis.language, 'en');
    assert.equal(analysis.person, null);
    JSON.parse(JSON.stringify(analysis));
  }
  // 空值/空数组收敛成零结果。
  for (const input of [null, undefined, []]) assert.equal(analyzeReply(input).chars, 0);
  // 正文没有字母时用买家语言兜底。
  assert.equal(analyzeReply('...', { language: 'de' }).language, 'de');
});

/* ── 批次蒸馏 ───────────────────────────────────────────────────────── */

test('buildStyleBatch：只看 dir=out、问候/落款模板化、短语脱敏且可学习', () => {
  const batch = buildStyleBatch([makeCase(), makeRefundCase()], {
    now: NOW,
    timezone: 'Asia/Shanghai',
  });
  assert.equal(batch.samples, 2);
  assert.equal(batch.replies, 2);
  assert.equal(batch.week, '2026-W45');
  assert.deepEqual(batch.global.languages, { en: 2 });
  assert.equal(batch.global.replies, 2);
  assert.equal(batch.global.cases, 2);

  // 问候/落款/署名都是模板/品牌值。
  assert.equal(batch.global.greeting.kind, 'hi_name');
  assert.equal(batch.global.greeting.top[0].text, 'Hi {name},');
  assert.equal(batch.global.closing.top[0].text, 'Best regards,');
  assert.equal(batch.global.signature.top[0].text, 'Samplebrand Customer Service');
  assert.equal(batch.global.person, 'we');

  // 常用句全部可学习、不含 PII。
  assert.ok(batch.global.phrases.length > 0);
  for (const entry of batch.global.phrases) {
    assert.equal(learnablePhrase(entry.text), true, '短语必须可学习：' + entry.text);
    assert.equal(/[[\]{}]/.test(entry.text), false);
    assert.ok(entry.count >= 1);
    assert.ok(entry.share > 0 && entry.share <= 1);
    for (const intent of entry.intents) assert.ok(INTENTS.includes(intent));
  }
  const serialized = JSON.stringify(batch);
  for (const secret of [PII.buyer, PII.order, PII.email, PII.link, PII.phone, PII.street]) {
    assert.equal(serialized.includes(secret), false, '批次里不应残留 ' + secret);
  }
  // 买家入站消息里的地址/邮箱/订单不会变成短语。
  assert.equal(
    batch.global.phrases.some((entry) => entry.text.toLowerCase().includes('evergreen')),
    false,
  );

  // 按意图聚合：第一条是 replacement，第二条是 refund。
  assert.equal(batch.byIntent.replacement.replies, 1);
  assert.equal(batch.byIntent.refund.replies, 1);
  assert.equal(batch.byIntent.replacement.medianChars > 0, true);
  assert.ok(batch.byIntent.replacement.greetingTop.length > 0);
  assert.ok(batch.byIntent.replacement.phrases.length > 0);
});

test('buildStyleBatch：同一 case 多条 out 都算样本；空/纯系统消息跳过', () => {
  const multi = makeCase({
    messages: [
      { dir: 'in', body: 'My replacement part is broken.', date: '2026-10-28T10:00:00.000Z' },
      { dir: 'out', body: OUT_BODY, date: '2026-10-28T11:00:00.000Z' },
      { dir: 'out', body: OUT_BODY_TWO, date: '2026-10-28T12:00:00.000Z' },
    ],
  });
  const batch = buildStyleBatch([multi], { now: NOW });
  assert.equal(batch.samples, 1);
  assert.equal(batch.replies, 2);

  const systemOnly = makeCase({
    messages: [
      { dir: 'in', body: 'Hello?' },
      { dir: 'out', body: 'This is an automated message. Do not reply.' },
      { dir: 'out', body: '   ' },
      { dir: 'out', body: '😊😊' },
    ],
  });
  const empty = buildStyleBatch([systemOnly], { now: NOW });
  assert.equal(empty.samples, 0);
  assert.equal(empty.replies, 0);
  assert.deepEqual(empty.global.phrases, []);
  assert.deepEqual(empty.byIntent, {});

  // 坏消息（null）不能被当成别人的正文：逐条现算 cleanBody 才不会错位。
  const withJunk = makeCase({
    messages: [
      null,
      { dir: 'in', body: 'My replacement part is broken again.' },
      {
        dir: 'out',
        body:
          'Hi Samplebuyer,\n\nOur team will help you with the replacement part.\n\nBest regards,\nSamplebrand Customer Service',
      },
    ],
  });
  const junkBatch = buildStyleBatch([withJunk], { now: NOW });
  assert.equal(junkBatch.replies, 1);
  assert.ok(
    junkBatch.global.phrases.some((entry) => entry.text.includes('Our team will help you')),
    '坏消息前后的正文必须配对正确',
  );

  // §2.1：单 case 只保留最后 40 条消息，更早的 out 不参与蒸馏。
  const fifty = makeCase({
    messages: Array.from({ length: 50 }, (_, index) =>
      index === 5
        ? { dir: 'out', body: 'This early reply must not be distilled at all.' }
        : { dir: 'in', body: 'buyer message ' + index },
    ),
  });
  assert.equal(buildStyleBatch([fifty], { now: NOW }).replies, 0);
});

test('buildStyleBatch：空数组/坏数据降级为空批次，不抛', () => {
  for (const input of [[], null, undefined, 'nope', [null, 42, { messages: 'x' }]]) {
    const batch = buildStyleBatch(input, { now: NOW });
    assert.equal(batch.samples, 0);
    assert.equal(batch.replies, 0);
    assert.equal(typeof batch.global, 'object');
    assert.deepEqual(batch.byIntent, {});
    JSON.parse(JSON.stringify(batch));
  }
  // 没有 out 消息的 case 不算样本。
  const inputOnly = makeCase({
    messages: [{ dir: 'in', body: 'My replacement part is broken.' }],
  });
  assert.equal(buildStyleBatch([inputOnly], { now: NOW }).samples, 0);
});
/* ── 加权合并 ───────────────────────────────────────────────────────── */

test('mergeStyle：旧数据按 30 天半衰期衰减，generations +1，来源累计', () => {
  const current = normalizeStyle({
    version: 1,
    updatedAt: THIRTY_DAYS_AGO,
    generations: 2,
    sources: {
      browser: { runs: 1, cases: 100, replies: 100, lastAt: THIRTY_DAYS_AGO, weeks: ['2026-W40'] },
    },
    global: {
      replies: 100,
      cases: 100,
      phrases: [{ text: 'Thank you for reaching out to us.', count: 10 }],
    },
  });
  const batch = {
    samples: 10,
    replies: 10,
    week: '2026-W45',
    global: {
      replies: 10,
      cases: 10,
      phrases: [{ text: 'Thank you for reaching out to us.', count: 10 }],
    },
  };
  const merged = mergeStyle(current, batch, { now: NOW_MIDNIGHT });
  assertStyleShape(merged);
  // 旧 10 * 0.5 = 5，新 10，合计 15。
  assert.equal(merged.global.phrases[0].text, 'Thank you for reaching out to us.');
  assert.equal(merged.global.phrases[0].count, 15);
  // 旧回复 100 * 0.5 = 50，新 10，合计 60。
  assert.equal(merged.global.replies, 60);
  assert.equal(merged.global.cases, 60);
  assert.equal(merged.generations, 3);
  assert.equal(merged.updatedAt, NOW_MIDNIGHT);
  assert.equal(merged.sources.browser.runs, 2);
  assert.equal(merged.sources.browser.cases, 110);
  assert.equal(merged.sources.browser.replies, 110);
  assert.equal(merged.sources.browser.lastAt, NOW_MIDNIGHT);
  assert.deepEqual(merged.sources.browser.weeks, ['2026-W40', '2026-W45']);
});

test('mergeStyle：衰减下限 0.25（一年前的数据仍保留分量）', () => {
  const current = normalizeStyle({
    updatedAt: '2025-11-03T00:00:00.000Z',
    global: { replies: 100, cases: 100, phrases: [{ text: 'Thank you for reaching out to us.', count: 100 }] },
  });
  const batch = {
    samples: 1,
    replies: 1,
    global: { replies: 1, cases: 1, phrases: [{ text: 'We are here to help you today.', count: 1 }] },
  };
  const merged = mergeStyle(current, batch, { now: NOW_MIDNIGHT });
  const oldPhrase = merged.global.phrases.find((entry) => entry.text === 'Thank you for reaching out to us.');
  // 100 * 0.25 = 25（下限钳制）。
  assert.equal(oldPhrase.count, 25);
  // 旧回复 100 * 0.25 = 25 + 新 1 = 26。
  assert.equal(merged.global.replies, 26);
});

test('mergeStyle：空批次/坏批次是 no-op（不虚增 generation）', () => {
  const doc = mergeStyle(emptyStyle(), buildStyleBatch([makeCase()], { now: NOW }), { now: NOW });
  assert.deepEqual(mergeStyle(doc, {}, { now: NOW }), normalizeStyle(doc));
  assert.deepEqual(mergeStyle(doc, null, { now: NOW }), normalizeStyle(doc));
  assert.deepEqual(mergeStyle(doc, { samples: 0, replies: 0 }, { now: NOW }), normalizeStyle(doc));
  assert.equal(mergeStyle(doc, {}, { now: NOW }).generations, doc.generations);
});

test('mergeStyle：合并后仍受上限约束（120 句 / 8 意图 / 12 句每意图）', () => {
  const current = normalizeStyle({ global: { replies: 50, cases: 50 } });
  const phrases = [];
  for (let index = 0; index < 300; index += 1) {
    phrases.push({ text: phraseOf(index), count: 300 - index });
  }
  const byIntent = {};
  for (let intentIndex = 0; intentIndex < INTENTS.length; intentIndex += 1) {
    const list = [];
    for (let index = 0; index < 20; index += 1) {
      list.push({ text: phraseOf(intentIndex * 100 + index), count: 20 - index });
    }
    byIntent[INTENTS[intentIndex]] = { replies: 10, medianChars: 300, phrases: list };
  }
  const merged = mergeStyle(current, { samples: 100, replies: 100, global: { replies: 100, cases: 100, phrases }, byIntent }, { now: NOW });
  assertStyleShape(merged);
  assert.ok(merged.global.phrases.length <= STYLE_CAPS.phrases);
  assert.ok(Object.keys(merged.byIntent).length <= STYLE_CAPS.intents);
  for (const entry of Object.values(merged.byIntent)) {
    assert.ok(entry.phrases.length <= STYLE_CAPS.intentPhrases);
  }
  assert.ok(prettyBytes(merged) <= STYLE_CAPS.bytes);
  // 意图块被合并进来（replacement 是 batch 里的意图之一）。
  assert.ok(merged.byIntent.replacement);
  assert.equal(merged.byIntent.replacement.replies, 10);
});

test('mergeStyle：坏输入不抛（null / 字符串 / 畸形 batch）', () => {
  const cases = [
    [null, null],
    ['junk', 'junk'],
    [42, { replies: 'x' }],
    [{ global: { replies: 'x' } }, { global: [] }],
  ];
  for (const [current, batch] of cases) {
    const merged = mergeStyle(current, batch, { now: NOW });
    assertStyleShape(merged);
  }
});

/* ── guidance ───────────────────────────────────────────────────────── */

test('styleGuidance：空记忆返回最小可用对象（version=null，prompt 仍可用）', () => {
  const guidance = styleGuidance(emptyStyle(), { platform: 'amazon', intent: 'replacement', language: 'en' });
  assert.equal(guidance.version, null);
  assert.equal(guidance.replies, 0);
  assert.equal(guidance.greeting, null);
  assert.equal(guidance.closing, null);
  assert.equal(guidance.signature, null);
  assert.equal(guidance.targetChars, null);
  assert.equal(guidance.maxParagraphs, null);
  assert.equal(guidance.tone, null);
  assert.deepEqual(guidance.phrases, []);
  assert.deepEqual(guidance.avoid, []);
  assert.equal(typeof guidance.prompt, 'string');
  assert.ok(guidance.prompt.length > 0 && guidance.prompt.length <= 800);
  // 坏 doc 也走空记忆分支。
  assert.equal(styleGuidance(null).version, null);
  assert.equal(styleGuidance('not json').replies, 0);
});

test('styleGuidance：有记忆时按意图取用，prompt <= 800 字', () => {
  const doc = mergeStyle(emptyStyle(), buildStyleBatch([makeCase(), makeRefundCase()], { now: NOW }), { now: NOW });
  const guidance = styleGuidance(doc, { platform: 'amazon', intent: 'replacement', language: 'en' });
  assert.equal(guidance.version, 2);
  assert.equal(guidance.replies, doc.byIntent.replacement.replies);
  assert.equal(guidance.greeting, 'Hi {name},');
  assert.equal(guidance.closing, 'Best regards,');
  assert.equal(guidance.signature, 'Samplebrand Customer Service');
  // targetChars 优先用意图中位长度。
  assert.equal(guidance.targetChars, Math.min(1600, Math.max(80, doc.byIntent.replacement.medianChars)));
  assert.equal(typeof guidance.maxParagraphs, 'number');
  assert.equal(guidance.tone, 'warm');
  assert.ok(guidance.phrases.length > 0 && guidance.phrases.length <= 6);
  for (const phrase of guidance.phrases) assert.equal(learnablePhrase(phrase), true);
  assert.ok(guidance.prompt.length <= 800);
  assert.ok(guidance.prompt.includes('Hi {name},'), 'prompt 里应包含问候模板');
  assert.ok(guidance.prompt.includes('replacement'), 'prompt 里应包含意图');
  // 不泄漏 PII。
  const serialized = JSON.stringify(guidance);
  for (const secret of [PII.buyer, PII.order, PII.email, PII.link, PII.phone]) {
    assert.equal(serialized.includes(secret), false);
  }
  // 没有匹配意图时退回 global。
  const fallback = styleGuidance(doc, { intent: 'invoice', language: 'en' });
  assert.equal(fallback.greeting, 'Hi {name},');
  assert.ok(fallback.phrases.length > 0);
});

test('styleGuidance：同输入幂等；avoid 收风险句且不与推荐句重复', () => {
  const risky = 'Your refund will be processed within two business days.';
  const phrases = [
    { text: 'Thank you for reaching out to us.', count: 10 },
    { text: 'We are sorry to hear that the replacement part arrived broken.', count: 9 },
    { text: 'We will send you a replacement part free of charge.', count: 8 },
    { text: 'Please allow us some time to check the details.', count: 7 },
    { text: 'We have received your message and will look into it.', count: 6 },
    { text: 'We appreciate your patience and understanding.', count: 5 },
    { text: risky, count: 1 },
  ];
  const doc = normalizeStyle({
    updatedAt: NOW_ISO,
    global: {
      replies: 100,
      cases: 90,
      languages: { en: 100 },
      length: { median: 420, p25: 280, p75: 620 },
      paragraphs: { median: 3 },
      sentences: { median: 6 },
      greeting: { kind: 'hi_name', share: 0.62, top: [{ text: 'Hi {name},', count: 62 }] },
      closing: { share: 0.72, top: [{ text: 'Best regards,', count: 72 }] },
      signature: { share: 0.6, top: [{ text: 'Samplebrand Customer Service', count: 60 }] },
      rates: { emoji: 0, exclamation: 0.05, contraction: 0.1, question: 0.3, apology: 0.12, promise: 0.1, bullet: 0 },
      person: 'we',
      phrases,
    },
  });
  const first = styleGuidance(doc, { platform: 'amazon', language: 'en' });
  const second = styleGuidance(doc, { platform: 'amazon', language: 'en' });
  assert.deepEqual(first, second, 'guidance 必须同输入幂等');
  assert.equal(first.greeting, 'Hi {name},');
  assert.equal(first.closing, 'Best regards,');
  assert.equal(first.signature, 'Samplebrand Customer Service');
  assert.equal(first.targetChars, 420);
  assert.equal(first.maxParagraphs, 3);
  assert.equal(first.tone, 'neutral');
  assert.equal(first.phrases.length, 6, '推荐句上限 6 条');
  assert.ok(first.avoid.length >= 1 && first.avoid.length <= 3);
  assert.ok(first.avoid.includes(risky), '低置信度的风险句应进 avoid');
  for (const phrase of first.phrases) assert.equal(first.avoid.includes(phrase), false);
  assert.ok(first.prompt.length <= 800);
});
/* ── 存储 ───────────────────────────────────────────────────────────── */

test('createStyleStore：读/写/快照/损坏自愈/原子写/坏 clock 都不抛', () => {
  const dir = tempDir();
  const file = path.join(dir, 'learning', 'style.json');
  const warnings = [];
  const logger = { warn: (message) => warnings.push(String(message)), info: () => {} };

  const store = createStyleStore({ file, logger, clock: () => NOW });
  assert.equal(store.dir, path.dirname(file));
  // 文件不存在 → 空记忆。
  assert.deepEqual(store.load(), emptyStyle());
  assert.deepEqual(store.snapshot(), {
    bytes: 0,
    version: 2,
    updatedAt: null,
    replies: 0,
    generations: 0,
    platforms: [],
  });

  const batch = buildStyleBatch([makeCase(), makeRefundCase()], { now: NOW });
  const doc = mergeStyle(store.load(), batch, { now: NOW });
  const saved = store.save(doc);
  assertStyleShape(saved);
  assert.equal(fs.existsSync(file), true);
  // 读回来与保存的一致（目录会被自动创建）。
  assert.deepEqual(store.load(), saved);
  // 新 store 也能读回。
  const second = createStyleStore({ file, logger, clock: () => NOW });
  assert.deepEqual(second.load(), saved);

  const snapshot = store.snapshot();
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.replies, saved.global.replies);
  assert.equal(snapshot.generations, 1);
  assert.equal(snapshot.updatedAt, NOW_ISO);
  assert.ok(snapshot.bytes > 0 && snapshot.bytes <= STYLE_CAPS.bytes);

  // 原子写：目录里不该留下临时文件。
  assert.deepEqual(
    fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp')),
    [],
  );

  // 损坏文件 → 空记忆 + 告警，不抛。
  fs.writeFileSync(file, '{ this is not json', 'utf8');
  const broken = createStyleStore({ file, logger, clock: () => NOW });
  assert.deepEqual(broken.load(), emptyStyle());
  assert.ok(warnings.length >= 1, '损坏时必须留一条告警');
  // 坏 doc 保存不抛，写出来的仍是合法结构。
  assert.doesNotThrow(() => broken.save(null));
  assertStyleShape(broken.load());

  // clock 抛错也不许把保存搞挂。
  const badClock = createStyleStore({
    file: path.join(dir, 'bad-clock.json'),
    clock: () => {
      throw new Error('clock down');
    },
  });
  assert.doesNotThrow(() => badClock.save({}));
});

test('createStyleStore：手写超大 doc 落盘也不超过 96KB', () => {
  const dir = tempDir();
  const file = path.join(dir, 'style.json');
  const store = createStyleStore({ file, clock: () => NOW });
  const phrases = [];
  for (let index = 0; index < STYLE_CAPS.phrases; index += 1) {
    phrases.push({ text: longPhraseOf(index), count: 100 - (index % 90) });
  }
  const byIntent = {};
  for (let intentIndex = 0; intentIndex < INTENTS.length; intentIndex += 1) {
    const list = [];
    for (let index = 0; index < STYLE_CAPS.intentPhrases; index += 1) {
      list.push({ text: longPhraseOf(intentIndex * 100 + index + 10), count: 10 - (index % 9) });
    }
    byIntent[INTENTS[intentIndex]] = { replies: 30, medianChars: 300, phrases: list };
  }
  store.save({ global: { replies: 300, cases: 250, phrases }, byIntent });
  assert.ok(fs.statSync(file).size <= STYLE_CAPS.bytes, '落盘文件必须 <= 128KB');
  // 读回来仍是合法结构。
  assertStyleShape(store.load());
});

/* ── 端到端隐私 ─────────────────────────────────────────────────────── */

test('端到端隐私：蒸馏 -> 合并 -> 落盘 -> guidance 全程不出现 PII', () => {
  const dir = tempDir();
  const file = path.join(dir, 'style.json');
  const store = createStyleStore({ file, logger: recordingLogger(), clock: () => NOW });

  const batch = buildStyleBatch([makeCase(), makeRefundCase()], {
    now: NOW,
    timezone: 'Asia/Shanghai',
  });
  const saved = store.save(mergeStyle(store.load(), batch, { now: NOW }));
  assertStyleShape(saved);

  const raw = fs.readFileSync(file, 'utf8');
  const secrets = [
    PII.buyer,
    PII.order,
    PII.email,
    PII.link,
    PII.phone,
    PII.street,
    'Evergreen',
    'example.com',
    'sellercentral',
  ];
  for (const secret of secrets) {
    assert.equal(raw.includes(secret), false, '落盘文件不应包含 ' + secret);
  }
  // 模板形态保留，短语不含数字。
  assert.ok(raw.includes('{name}'));
  assert.ok(raw.includes('Best regards,'));
  const parsed = JSON.parse(raw);
  for (const entry of parsed.global.phrases) {
    assert.equal(learnablePhrase(entry.text), true);
    assert.equal(/[0-9]/.test(entry.text), false);
  }

  // guidance 与 prompt 同样无 PII。
  const guidance = styleGuidance(parsed, { platform: 'amazon', intent: 'replacement', language: 'en' });
  const serialized = JSON.stringify(guidance);
  for (const secret of secrets) assert.equal(serialized.includes(secret), false);
  assert.ok(guidance.prompt.length <= 800);

  // 同一批次再合并一次：generation/来源累计、周键去重、样本加权增加。
  const again = store.save(mergeStyle(store.load(), batch, { now: NOW }));
  assert.equal(again.generations, 2);
  assert.equal(again.sources.browser.runs, 2);
  assert.equal(again.sources.browser.cases, 4);
  assert.deepEqual(again.sources.browser.weeks, ['2026-W45']);
  // 同一时刻合并：衰减权重 1，旧 2 + 新 2 = 4。
  assert.equal(again.global.replies, 4);
  assert.equal(again.global.cases, 4);
});
