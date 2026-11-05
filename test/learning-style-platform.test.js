/**
 * 分平台口吻记忆（v0.19.1 / style.json v2）的测试。
 *
 * 覆盖契约 _v0191-platform-memory-spec.md 的验收点：
 *   1. 分桶：亚马逊语料只进 amazon 桶，TikTok 草稿语料只进 tiktok 桶，互不串味；
 *   2. 聚合与上限：平台桶 phrases ≤24 / 意图 ≤4 / 每意图 ≤6 / top ≤4，最多 8 个平台，
 *      文件 ≤128KB；
 *   3. 合并衰减：平台桶按自己的 updatedAt 衰减（半衰期 30 天、下限 0.25），
 *      没新语料的平台桶原样保留；
 *   4. guidance 路由：平台桶 replies ≥5 用平台桶（scope='platform'），否则回落 global
 *      （scope='global'）并在 prompt 标注；
 *   5. v1 迁移：无 platforms 的旧文件可读、第一次 merge 后写 v2；
 *   6. 坏数据不抛、snapshot 平台摘要、隐私（无姓名/订单/邮箱/链接/原文）。
 *
 * 测试数据全是假数据：Samplebuyer / 123-4567890-1234567 / buyer@example.com /
 * 742 Evergreen Terrace。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  STYLE_CAPS,
  buildStyleBatch,
  buildStyleBatchFromReplies,
  createStyleStore,
  emptyStyle,
  mergeStyle,
  normalizeStyle,
  styleGuidance,
} from '../lib/learning/style.js';
import { learnablePhrase } from '../lib/learning/diff.js';

/** 参考时刻：2026-11-04（周三，ISO 周 2026-W45）。 */
const NOW = new Date('2026-11-04T08:30:00.000Z');
const NOW_ISO = NOW.toISOString();
/** 30 天前：衰减正好 0.5。 */
const THIRTY_DAYS_AGO = '2026-10-05T08:30:00.000Z';

/** 假 PII：落盘文件里一旦出现这些串就说明脱敏漏了。 */
const PII = Object.freeze({
  buyer: 'Samplebuyer',
  order: '123-4567890-1234567',
  email: 'buyer@example.com',
  link: 'https://sellercentral.example.com/messaging/inbox?cc=0000',
  street: '742 Evergreen Terrace',
});

/** 亚马逊风格的回复（平台桶隔离测试的「指纹句」）。 */
const AMAZON_OUT = [
  'Hi Samplebuyer,',
  '',
  'Thank you for reaching out to us. We are sorry to hear that the replacement part arrived broken.',
  '',
  'We will send you a replacement part free of charge.',
  '',
  'Best regards,',
  'Samplebrand Customer Service',
].join('\n');

/** TikTok 风格的回复（与亚马逊用词刻意不同，方便断言不串味）。 */
const TIKTOK_OUT = [
  'Hello Samplebuyer,',
  '',
  'Thanks for your message about your order. We appreciate your patience while our team checks the tracking details.',
  '',
  'Kind regards,',
  'TikTok Samplebrand Support',
].join('\n');

/** 沃尔玛风格的回复。 */
const WALMART_OUT = [
  'Dear Samplebuyer,',
  '',
  'We have received your request and our team will review the delivery status for you.',
  '',
  'Sincerely,',
  'Walmart Samplebrand Team',
].join('\n');

/** 造一条 §2.1 形状的 case（平台可指定；默认亚马逊）。 */
function makeCase(platform = 'amazon', index = 0, outBody = AMAZON_OUT, inBody = 'My replacement part is broken.') {
  return {
    platform,
    storeId: '0000000000000' + (index % 10),
    storeName: 'Sample-' + platform + '-管理员',
    caseId: 'cc-' + platform + '-' + index,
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
        body: inBody + ' Email ' + PII.email + ' order ' + PII.order + ' address ' + PII.street + '.',
      },
      { dir: 'out', date: '2026-10-28T12:00:00.000Z', dateKey: '2026-10-28', body: outBody },
    ],
  };
}

/** 造一条「已确认发出的草稿回复」（buildStyleBatchFromReplies 入参）。 */
function makeDraftReply(platform = 'tiktok', intent = 'shipping', body = TIKTOK_OUT) {
  return { platform, intent, body, at: '2026-10-29T11:00:00.000Z' };
}

/** 临时目录（store 测试用）。 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cs-style-platform-'));
}

/** 收集告警的 logger。 */
function recordingLogger() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(String(message)), info: () => {} };
}

/** pretty JSON 字节数（与落盘口径一致）。 */
function prettyBytes(value) {
  return Buffer.byteLength(JSON.stringify(value, null, 2) + '\n', 'utf8');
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
  const seed = (
    'We appreciate your patience and understanding while we review option ' + alphaOf(index) + ' with care. '
  ).repeat(6);
  return seed.slice(0, Math.max(20, Math.min(400, length)));
}

/** 检查 v2 doc 的基础结构。 */
function assertStyleShape(doc) {
  assert.equal(doc.version, 2);
  assert.equal(typeof doc.sources, 'object');
  assert.equal(typeof doc.sources.browser, 'object');
  assert.equal(typeof doc.sources.drafts, 'object');
  assert.equal(typeof doc.global, 'object');
  assert.equal(typeof doc.platforms, 'object');
  assert.equal(typeof doc.byIntent, 'object');
  assert.ok(prettyBytes(doc) <= STYLE_CAPS.bytes);
  JSON.parse(JSON.stringify(doc));
}

/** 检查一个平台桶的结构与上限（merged doc：带 updatedAt/sources）。 */
function assertPlatformBucket(bucket) {
  assert.equal(typeof bucket.replies, 'number');
  assert.equal(typeof bucket.cases, 'number');
  assert.ok(bucket.updatedAt === null || typeof bucket.updatedAt === 'string');
  assert.ok(Array.isArray(bucket.phrases));
  assert.ok(bucket.phrases.length <= STYLE_CAPS.platformPhrases);
  assert.ok(Array.isArray(bucket.greeting.top));
  assert.ok(bucket.greeting.top.length <= STYLE_CAPS.platformTops);
  assert.ok(Array.isArray(bucket.closing.top));
  assert.ok(bucket.closing.top.length <= STYLE_CAPS.platformTops);
  assert.ok(Array.isArray(bucket.signature.top));
  assert.ok(Object.keys(bucket.byIntent).length <= STYLE_CAPS.platformIntents);
  for (const entry of Object.values(bucket.byIntent)) {
    assert.ok(entry.phrases.length <= STYLE_CAPS.platformIntentPhrases);
  }
  assert.equal(typeof bucket.sources.browserReplies, 'number');
  assert.equal(typeof bucket.sources.draftsReplies, 'number');
}

/** 检查 batch 侧平台桶的结构与上限（未合并，没有 updatedAt/sources）。 */
function assertBatchBucket(bucket) {
  assert.equal(typeof bucket.replies, 'number');
  assert.equal(typeof bucket.cases, 'number');
  assert.ok(Array.isArray(bucket.phrases));
  assert.ok(bucket.phrases.length <= STYLE_CAPS.platformPhrases);
  assert.ok(Array.isArray(bucket.greeting.top));
  assert.ok(bucket.greeting.top.length <= STYLE_CAPS.platformTops);
  assert.ok(Array.isArray(bucket.closing.top));
  assert.ok(bucket.closing.top.length <= STYLE_CAPS.platformTops);
  assert.ok(Array.isArray(bucket.signature.top));
  assert.ok(Object.keys(bucket.byIntent).length <= STYLE_CAPS.platformIntents);
  for (const entry of Object.values(bucket.byIntent)) {
    assert.ok(entry.phrases.length <= STYLE_CAPS.platformIntentPhrases);
  }
}

/* ── 空结构与上限 ───────────────────────────────────────────────────── */

test('STYLE_CAPS：v2 平台口径与契约 §1.1 一致', () => {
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

test('emptyStyle：v2 空结构（sources.browser+drafts、platforms={}）', () => {
  const empty = emptyStyle();
  assertStyleShape(empty);
  assert.deepEqual(empty.platforms, {});
  assert.deepEqual(empty.sources.browser, {
    runs: 0,
    cases: 0,
    replies: 0,
    lastAt: null,
    weeks: [],
  });
  assert.deepEqual(empty.sources.drafts, {
    runs: 0,
    cases: 0,
    replies: 0,
    lastAt: null,
    weeks: [],
  });
});

/* ── 批次分桶 ───────────────────────────────────────────────────────── */

test('buildStyleBatch：按 case.platform 分桶，平台桶只含自己平台的语料', () => {
  const cases = [
    ...Array.from({ length: 6 }, (_, index) => makeCase('amazon', index, AMAZON_OUT)),
    ...Array.from({ length: 6 }, (_, index) => makeCase('tiktok', index, TIKTOK_OUT, 'I want a refund.')),
    makeCase('walmart', 1, WALMART_OUT, 'Where is my package?'),
  ];
  const batch = buildStyleBatch(cases, { now: NOW, timezone: 'Asia/Shanghai' });
  assert.equal(batch.samples, 13);
  assert.equal(batch.replies, 13);
  assert.equal(batch.source, 'browser');
  assert.equal(batch.week, '2026-W45');
  // global 是跨平台汇总。
  assert.equal(batch.global.replies, 13);
  assert.equal(batch.global.cases, 13);
  assert.equal(batch.platforms.amazon.replies, 6);
  assert.equal(batch.platforms.tiktok.replies, 6);
  assert.equal(batch.platforms.walmart.replies, 1);

  const amazonText = JSON.stringify(batch.platforms.amazon);
  const tiktokText = JSON.stringify(batch.platforms.tiktok);
  assert.ok(amazonText.includes('replacement part arrived broken'), '亚马逊桶应有亚马逊句');
  assert.equal(amazonText.includes('tracking details'), false, '亚马逊桶不能混入 TikTok 句');
  assert.ok(tiktokText.includes('tracking details'), 'TikTok 桶应有 TikTok 句');
  assert.equal(tiktokText.includes('replacement part arrived broken'), false, 'TikTok 桶不能混入亚马逊句');
  // 平台桶上限。
  for (const bucket of Object.values(batch.platforms)) assertBatchBucket(bucket);

  // 隐私：批次任何角落都没有 PII。
  const serialized = JSON.stringify(batch);
  for (const secret of [PII.buyer, PII.order, PII.email, PII.link, PII.street]) {
    assert.equal(serialized.includes(secret), false, '批次里不应残留 ' + secret);
  }
});

test('buildStyleBatch：非法平台 id 的语料只进 global，不进平台桶', () => {
  const batch = buildStyleBatch(
    [
      makeCase('amazon', 0),
      makeCase('Bad Platform!', 1),
      makeCase('', 2),
    ],
    { now: NOW },
  );
  assert.equal(batch.replies, 3);
  assert.equal(batch.global.replies, 3);
  assert.deepEqual(Object.keys(batch.platforms), ['amazon']);
  assert.equal(batch.platforms.amazon.replies, 1);
});

test('buildStyleBatchFromReplies：草稿语料按平台分桶、默认 source=drafts', () => {
  const replies = [
    ...Array.from({ length: 6 }, () => makeDraftReply('tiktok', 'shipping', TIKTOK_OUT)),
    makeDraftReply('amazon', 'replacement', AMAZON_OUT),
    makeDraftReply('not a platform!!', 'inquiry', WALMART_OUT),
  ];
  const batch = buildStyleBatchFromReplies(replies, { now: NOW, timezone: 'Asia/Shanghai' });
  assert.equal(batch.source, 'drafts');
  assert.equal(batch.samples, 8);
  assert.equal(batch.replies, 8);
  assert.equal(batch.week, '2026-W45');
  assert.equal(batch.platforms.tiktok.replies, 6);
  assert.equal(batch.platforms.amazon.replies, 1);
  assert.equal(batch.platforms.tiktok.byIntent.shipping.replies, 6);
  // 非法平台的回复只进 global。
  assert.equal(batch.global.replies, 8);
  // 草稿正文里的通用句也进平台桶，且仍可学习。
  assert.ok(batch.platforms.tiktok.phrases.length > 0);
  for (const entry of batch.platforms.tiktok.phrases) assert.equal(learnablePhrase(entry.text), true);
});

test('buildStyleBatchFromReplies：从问候推断买家名并脱敏（草稿语料没有 buyer 字段）', () => {
  const body = [
    'Hi Samplebuyer,',
    '',
    'Samplebuyer, thank you for reaching out to us. We have received your message and will check the details.',
    '',
    'Best regards,',
    'TikTok Samplebrand Support',
  ].join('\n');
  const batch = buildStyleBatchFromReplies([{ platform: 'tiktok', intent: 'inquiry', body }], {
    now: NOW,
  });
  assert.equal(batch.replies, 1);
  const serialized = JSON.stringify(batch);
  assert.equal(serialized.includes(PII.buyer), false, '草稿语料里的买家名必须被顶掉');
  // 问候模板化保留，点名句因含 {name} 被过滤。
  assert.equal(batch.platforms.tiktok.greeting.top[0].text, 'Hi {name},');
  for (const entry of batch.platforms.tiktok.phrases) {
    assert.equal(learnablePhrase(entry.text), true);
    assert.equal(/[{]/.test(entry.text), false);
  }
});

test('buildStyleBatchFromReplies：空/坏输入降级为空批次，不抛', () => {
  for (const input of [[], null, undefined, 'nope', [null, 42, { body: '' }, { body: '   ' }]]) {
    const batch = buildStyleBatchFromReplies(input, { now: NOW });
    assert.equal(batch.samples, 0);
    assert.equal(batch.replies, 0);
    assert.deepEqual(batch.platforms, {});
    assert.equal(batch.source, 'drafts');
  }
  // 纯系统消息不算样本。
  const system = buildStyleBatchFromReplies(
    [{ platform: 'tiktok', body: 'This is an automated message. Do not reply.' }],
    { now: NOW },
  );
  assert.equal(system.replies, 0);
});
/* ── 合并与衰减 ─────────────────────────────────────────────────────── */

test('buildStyleBatch：source 选项可把批次记到指定来源（不改变平台分桶）', () => {
  const batch = buildStyleBatch([makeCase('amazon', 0)], { now: NOW, source: 'drafts' });
  assert.equal(batch.source, 'drafts');
  const doc = mergeStyle(emptyStyle(), batch, { now: NOW });
  assert.equal(doc.sources.drafts.runs, 1);
  assert.equal(doc.sources.drafts.replies, 1);
  assert.equal(doc.sources.browser.runs, 0);
  assert.equal(doc.platforms.amazon.sources.draftsReplies, 1);
  assert.equal(doc.platforms.amazon.sources.browserReplies, 0);
});

test('mergeStyle：首次合并生成平台桶；来源计数记到对应平台的 browserReplies', () => {
  const cases = [
    ...Array.from({ length: 6 }, (_, index) => makeCase('amazon', index, AMAZON_OUT)),
    ...Array.from({ length: 2 }, (_, index) => makeCase('tiktok', index, TIKTOK_OUT, 'I want a refund.')),
  ];
  const batch = buildStyleBatch(cases, { now: NOW });
  const doc = mergeStyle(emptyStyle(), batch, { now: NOW });
  assertStyleShape(doc);
  assert.equal(doc.generations, 1);
  assert.equal(doc.updatedAt, NOW_ISO);
  assert.equal(doc.sources.browser.runs, 1);
  assert.equal(doc.sources.browser.cases, 8);
  assert.equal(doc.sources.browser.replies, 8);
  assert.equal(doc.sources.drafts.runs, 0);
  assert.equal(doc.global.replies, 8);

  assert.deepEqual(Object.keys(doc.platforms).sort(), ['amazon', 'tiktok']);
  assert.equal(doc.platforms.amazon.replies, 6);
  assert.equal(doc.platforms.amazon.cases, 6);
  assert.equal(doc.platforms.amazon.updatedAt, NOW_ISO);
  assert.equal(doc.platforms.amazon.sources.browserReplies, 6);
  assert.equal(doc.platforms.amazon.sources.draftsReplies, 0);
  assert.equal(doc.platforms.amazon.sources.lastAt, NOW_ISO);
  assert.equal(doc.platforms.tiktok.replies, 2);
  assert.equal(doc.platforms.tiktok.sources.browserReplies, 2);
  assertPlatformBucket(doc.platforms.amazon);
});

test('mergeStyle：草稿批次（source=drafts）只累计 drafts 来源与对应平台桶', () => {
  const doc1 = mergeStyle(
    emptyStyle(),
    buildStyleBatch(Array.from({ length: 6 }, (_, index) => makeCase('amazon', index)), { now: NOW }),
    { now: NOW },
  );
  const draftBatch = buildStyleBatchFromReplies(
    Array.from({ length: 6 }, () => makeDraftReply('tiktok', 'shipping', TIKTOK_OUT)),
    { now: NOW },
  );
  const doc2 = mergeStyle(doc1, draftBatch, { now: NOW });
  assertStyleShape(doc2);
  assert.equal(doc2.sources.browser.runs, 1);
  assert.equal(doc2.sources.drafts.runs, 1);
  assert.equal(doc2.sources.drafts.cases, 6);
  assert.equal(doc2.sources.drafts.replies, 6);
  assert.equal(doc2.platforms.tiktok.replies, 6);
  assert.equal(doc2.platforms.tiktok.sources.draftsReplies, 6);
  assert.equal(doc2.platforms.tiktok.sources.browserReplies, 0);
  // 亚马逊桶不被草稿批次影响。
  assert.equal(doc2.platforms.amazon.replies, 6);
  assert.equal(doc2.platforms.amazon.sources.browserReplies, 6);
  assert.equal(doc2.platforms.amazon.sources.draftsReplies, 0);
  assert.equal(doc2.global.replies, 12);
});

test('mergeStyle：平台桶按自己的 updatedAt 衰减；没有新语料的平台桶原样保留', () => {
  const baseDoc = normalizeStyle({
    version: 2,
    updatedAt: THIRTY_DAYS_AGO,
    generations: 1,
    sources: {
      browser: { runs: 1, cases: 100, replies: 100, lastAt: THIRTY_DAYS_AGO, weeks: [] },
    },
    global: {
      replies: 100,
      cases: 100,
      phrases: [{ text: 'Thank you for reaching out to us.', count: 10 }],
    },
    platforms: {
      amazon: {
        replies: 100,
        cases: 100,
        updatedAt: THIRTY_DAYS_AGO,
        phrases: [{ text: 'Thank you for reaching out to us.', count: 10 }],
        sources: { browserReplies: 100, draftsReplies: 0, lastAt: THIRTY_DAYS_AGO },
      },
      tiktok: {
        replies: 50,
        cases: 50,
        updatedAt: THIRTY_DAYS_AGO,
        phrases: [{ text: 'We appreciate your patience while our team checks the tracking details.', count: 20 }],
        sources: { browserReplies: 50, draftsReplies: 0, lastAt: THIRTY_DAYS_AGO },
      },
    },
    byIntent: {},
  });
  const tiktokBefore = JSON.parse(JSON.stringify(baseDoc.platforms.tiktok));
  const batch = {
    samples: 10,
    replies: 10,
    source: 'browser',
    week: '2026-W45',
    global: {
      replies: 10,
      cases: 10,
      phrases: [{ text: 'Thank you for reaching out to us.', count: 10 }],
    },
    platforms: {
      amazon: {
        replies: 10,
        cases: 10,
        phrases: [{ text: 'Thank you for reaching out to us.', count: 10 }],
        greeting: { kind: 'hi_name', share: 1, top: [{ text: 'Hi {name},', count: 10 }] },
        closing: { top: [{ text: 'Best regards,', count: 10 }], share: 1 },
        signature: { top: [], share: 0 },
        languages: { en: 10 },
        length: { median: 200, p25: 100, p75: 300 },
        paragraphs: { median: 3 },
        sentences: { median: 5 },
        rates: { apology: 1 },
        person: 'we',
        byIntent: {},
      },
    },
  };
  const merged = mergeStyle(baseDoc, batch, { now: NOW });
  assertStyleShape(merged);
  // 30 天 → 0.5：global 100*0.5+10=60；amazon 桶同理 60。
  assert.equal(merged.global.replies, 60);
  assert.equal(merged.platforms.amazon.replies, 60);
  assert.equal(merged.platforms.amazon.sources.browserReplies, 110);
  assert.equal(merged.platforms.amazon.updatedAt, NOW_ISO);
  assert.equal(merged.platforms.amazon.greeting.top[0].text, 'Hi {name},');
  // tiktok 桶没有新语料：不衰减、不更新 updatedAt。
  assert.deepEqual(merged.platforms.tiktok, tiktokBefore);
  assert.equal(merged.generations, 2);
  assert.equal(merged.sources.browser.runs, 2);
});

test('mergeStyle：平台语料互不串味（两次合并后 amazon / tiktok 各自独立）', () => {
  const doc1 = mergeStyle(
    emptyStyle(),
    buildStyleBatch(Array.from({ length: 6 }, (_, index) => makeCase('amazon', index)), { now: NOW }),
    { now: NOW },
  );
  const amazonBefore = JSON.parse(JSON.stringify(doc1.platforms.amazon));
  const doc2 = mergeStyle(
    doc1,
    buildStyleBatchFromReplies(
      Array.from({ length: 6 }, () => makeDraftReply('tiktok', 'shipping', TIKTOK_OUT)),
      { now: NOW },
    ),
    { now: NOW },
  );
  assert.deepEqual(doc2.platforms.amazon, amazonBefore, '合并 TikTok 语料不能改动亚马逊桶');
  const amazonText = JSON.stringify(doc2.platforms.amazon);
  const tiktokText = JSON.stringify(doc2.platforms.tiktok);
  assert.equal(amazonText.includes('tracking details'), false);
  assert.equal(tiktokText.includes('replacement part arrived broken'), false);
  // guidance 各取各的记忆。
  const amazonGuidance = styleGuidance(doc2, { platform: 'amazon', language: 'en' });
  const tiktokGuidance = styleGuidance(doc2, { platform: 'tiktok', language: 'en' });
  assert.equal(amazonGuidance.scope, 'platform');
  assert.equal(tiktokGuidance.scope, 'platform');
  assert.equal(amazonGuidance.greeting, 'Hi {name},');
  assert.equal(tiktokGuidance.greeting, 'Hello {name},');
  assert.equal(amazonGuidance.closing, 'Best regards,');
  assert.equal(tiktokGuidance.closing, 'Kind regards,');
});

test('normalizeStyle：v2 分平台记忆幂等（对象与 JSON 字符串两条路径）', () => {
  const doc = normalizeStyle({
    updatedAt: NOW_ISO,
    generations: 3,
    sources: { browser: { runs: 2, cases: 8, replies: 8, lastAt: NOW_ISO, weeks: ['2026-W45'] } },
    global: { replies: 14, cases: 12, phrases: [{ text: 'Thank you for reaching out to us.', count: 5 }] },
    platforms: {
      amazon: {
        replies: 8,
        cases: 8,
        updatedAt: NOW_ISO,
        phrases: [{ text: 'Thank you for reaching out to us.', count: 5 }],
        greeting: { kind: 'hi_name', share: 0.5, top: [{ text: 'Hi {name},', count: 4 }] },
        sources: { browserReplies: 8, draftsReplies: 0, lastAt: NOW_ISO },
      },
      tiktok: { replies: 6, cases: 6, updatedAt: NOW_ISO, phrases: [], sources: { draftsReplies: 6 } },
    },
    byIntent: { replacement: { replies: 8, medianChars: 300, phrases: [] } },
  });
  assert.deepEqual(normalizeStyle(doc), doc);
  assert.deepEqual(normalizeStyle(JSON.stringify(doc)), doc);
  assert.deepEqual(normalizeStyle(emptyStyle()), emptyStyle());
});

/* ── v1 迁移 ────────────────────────────────────────────────────────── */

test('v1 旧文件：normalizeStyle 迁到 v2（platforms={}、global 保留），merge 后写 v2', () => {
  const v1 = {
    version: 1,
    updatedAt: NOW_ISO,
    generations: 2,
    sources: {
      browser: { runs: 1, cases: 2, replies: 2, lastAt: NOW_ISO, weeks: ['2026-W45'] },
    },
    global: {
      replies: 2,
      cases: 2,
      languages: { en: 2 },
      phrases: [{ text: 'Thank you for reaching out to us.', count: 2 }],
    },
    byIntent: {
      replacement: { replies: 2, medianChars: 300, greetingTop: [], closingTop: [], phrases: [] },
    },
  };
  const migrated = normalizeStyle(v1);
  assertStyleShape(migrated);
  assert.equal(migrated.version, 2);
  assert.deepEqual(migrated.platforms, {});
  assert.equal(migrated.global.replies, 2);
  assert.equal(migrated.byIntent.replacement.replies, 2);
  assert.deepEqual(migrated.sources.drafts, {
    runs: 0,
    cases: 0,
    replies: 0,
    lastAt: null,
    weeks: [],
  });
  assert.deepEqual(normalizeStyle(migrated), migrated, '迁移后必须幂等');

  // 落盘：store 读 v1 文件 → v2 结构；第一次 merge 后写回 v2。
  const dir = tempDir();
  const file = path.join(dir, 'learning', 'style.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(v1), 'utf8');
  const store = createStyleStore({ file, logger: recordingLogger(), clock: () => NOW });
  const loaded = store.load();
  assert.equal(loaded.version, 2);
  assert.deepEqual(loaded.platforms, {});
  const merged = store.save(
    mergeStyle(
      loaded,
      buildStyleBatchFromReplies(
        Array.from({ length: 6 }, () => makeDraftReply('tiktok', 'shipping', TIKTOK_OUT)),
        { now: NOW },
      ),
      { now: NOW },
    ),
  );
  assert.equal(merged.version, 2);
  assert.equal(merged.platforms.tiktok.replies, 6);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.version, 2);
  assert.equal(written.platforms.tiktok.replies, 6);
  assert.equal(written.global.replies, 8);
});

/* ── 上限与体积 ─────────────────────────────────────────────────────── */

test('normalizeStyle：平台桶上限（8 平台 / 24 句 / 4 意图 / 每意图 6 句 / top 4）', () => {
  const platforms = {};
  for (let index = 0; index < 12; index += 1) {
    const id = 'p' + alphaOf(index).toLowerCase();
    const phrases = [];
    for (let sub = 0; sub < 40; sub += 1) {
      phrases.push({ text: phraseOf(index * 100 + sub), count: 40 - sub });
    }
    const byIntent = {};
    for (const intent of ['replacement', 'refund', 'shipping', 'return', 'cancel', 'invoice', 'acknowledge', 'inquiry']) {
      const list = [];
      for (let sub = 0; sub < 10; sub += 1) {
        list.push({ text: phraseOf(index * 1000 + sub + 500), count: 10 - sub });
      }
      byIntent[intent] = { replies: 10, medianChars: 300, phrases: list };
    }
    platforms[id] = {
      replies: 100 - index,
      cases: 100,
      updatedAt: NOW_ISO,
      phrases,
      byIntent,
      greeting: {
        kind: 'hi_name',
        top: ['Hi {name},', 'Hello {name},', 'Dear {name},', 'Hi,', 'Hello,', 'Dear,'].map(
          (text, sub) => ({ text, count: 10 - sub }),
        ),
      },
      closing: {
        top: ['Best regards,', 'Kind regards,', 'Thank you,', 'Sincerely,'].map((text, sub) => ({
          text,
          count: 10 - sub,
        })),
        share: 0.5,
      },
      signature: { top: [{ text: 'Samplebrand Customer Service', count: 5 }], share: 0.5 },
      languages: { en: 100 },
      length: { median: 400, p25: 300, p75: 500 },
      paragraphs: { median: 4 },
      sentences: { median: 6 },
      rates: {},
      person: 'we',
      sources: { browserReplies: 100, draftsReplies: 0, lastAt: NOW_ISO },
    };
  }
  // 非法平台 id 直接丢弃。
  platforms['Bad Platform!'] = { replies: 999, phrases: [] };
  platforms.NOT_OK = { replies: 999, phrases: [] };
  const doc = normalizeStyle({
    global: { replies: 10, cases: 10, phrases: [{ text: 'Thank you for reaching out to us.', count: 1 }] },
    platforms,
  });
  assertStyleShape(doc);
  assert.equal(Object.keys(doc.platforms).length, STYLE_CAPS.platforms);
  for (const [id, bucket] of Object.entries(doc.platforms)) {
    assert.match(id, /^[a-z0-9_-]{1,32}$/);
    assertPlatformBucket(bucket);
    assert.ok(bucket.phrases.length <= STYLE_CAPS.platformPhrases);
    assert.ok(Object.keys(bucket.byIntent).length <= STYLE_CAPS.platformIntents);
    assert.ok(bucket.greeting.top.length <= STYLE_CAPS.platformTops);
  }
  // 按 replies 降序保留样本最多的平台。
  const ids = Object.keys(doc.platforms);
  assert.equal(doc.platforms[ids[0]].replies >= doc.platforms[ids[ids.length - 1]].replies, true);
});

test('normalizeStyle：v2 文件体积上限 128KB（含大量平台桶）', () => {
  const phrases = [];
  for (let index = 0; index < STYLE_CAPS.phrases; index += 1) {
    phrases.push({ text: phraseOf(index, 400), count: 100 - index });
  }
  const platforms = {};
  for (let index = 0; index < STYLE_CAPS.platforms; index += 1) {
    const list = [];
    for (let sub = 0; sub < STYLE_CAPS.platformPhrases; sub += 1) {
      list.push({ text: phraseOf(index * 100 + sub + 10, 400), count: 24 - sub });
    }
    const byIntent = {};
    for (const intent of ['replacement', 'refund', 'shipping', 'return']) {
      byIntent[intent] = {
        replies: 10,
        medianChars: 300,
        phrases: [{ text: phraseOf(index * 1000 + 500, 400), count: 5 }],
      };
    }
    platforms['p' + alphaOf(index).toLowerCase()] = {
      replies: 30,
      cases: 30,
      updatedAt: NOW_ISO,
      phrases: list,
      byIntent,
      sources: { browserReplies: 10, draftsReplies: 0, lastAt: NOW_ISO },
    };
  }
  const doc = normalizeStyle({
    updatedAt: NOW_ISO,
    global: { replies: 300, cases: 300, phrases },
    platforms,
  });
  assertStyleShape(doc);
  assert.ok(prettyBytes(doc) <= STYLE_CAPS.bytes, 'v2 落盘体积必须 <= 128KB');
});
/* ── guidance 平台路由 ──────────────────────────────────────────────── */

/** 造一份「亚马逊 6 条 + TikTok 6 条草稿」的分平台记忆。 */
function buildPlatformDoc() {
  const amazonDoc = mergeStyle(
    emptyStyle(),
    buildStyleBatch(Array.from({ length: 6 }, (_, index) => makeCase('amazon', index)), { now: NOW }),
    { now: NOW },
  );
  return mergeStyle(
    amazonDoc,
    buildStyleBatchFromReplies(
      Array.from({ length: 6 }, () => makeDraftReply('tiktok', 'shipping', TIKTOK_OUT)),
      { now: NOW },
    ),
    { now: NOW },
  );
}

test('styleGuidance：平台桶 replies>=5 用平台桶（scope=platform）', () => {
  const doc = buildPlatformDoc();
  const amazon = styleGuidance(doc, { platform: 'amazon', intent: 'replacement', language: 'en' });
  assert.equal(amazon.version, 2);
  assert.equal(amazon.scope, 'platform');
  assert.equal(amazon.platform, 'amazon');
  assert.equal(amazon.platformReplies, 6);
  assert.equal(amazon.greeting, 'Hi {name},');
  assert.equal(amazon.closing, 'Best regards,');
  assert.equal(amazon.signature, 'Samplebrand Customer Service');
  assert.ok(amazon.replies >= 5);
  assert.ok(amazon.phrases.length > 0 && amazon.phrases.length <= 6);
  assert.ok(amazon.prompt.length <= 800);
  assert.ok(amazon.prompt.includes("learned style of platform 'amazon'"), 'prompt 应写明用了哪个平台记忆');
  assert.ok(amazon.prompt.includes('replacement'), 'prompt 应包含意图');

  const tiktok = styleGuidance(doc, { platform: 'tiktok', language: 'en' });
  assert.equal(tiktok.scope, 'platform');
  assert.equal(tiktok.platform, 'tiktok');
  assert.equal(tiktok.platformReplies, 6);
  assert.equal(tiktok.greeting, 'Hello {name},');
  assert.equal(tiktok.closing, 'Kind regards,');
  assert.equal(tiktok.signature, 'TikTok Samplebrand Support');
  assert.ok(tiktok.prompt.includes("learned style of platform 'tiktok'"));
  // 平台句不串味。
  assert.ok(tiktok.phrases.some((text) => text.includes('tracking details')));
  assert.equal(tiktok.phrases.some((text) => text.includes('replacement part arrived broken')), false);
  assert.ok(amazon.phrases.some((text) => text.includes('replacement part arrived broken')));
  assert.equal(amazon.phrases.some((text) => text.includes('tracking details')), false);
});

test('styleGuidance：平台样本不足（<5）回落 global 并在 prompt 标注', () => {
  const amazonDoc = mergeStyle(
    emptyStyle(),
    buildStyleBatch(Array.from({ length: 6 }, (_, index) => makeCase('amazon', index)), { now: NOW }),
    { now: NOW },
  );
  const doc = mergeStyle(
    amazonDoc,
    buildStyleBatchFromReplies(
      Array.from({ length: 4 }, () => makeDraftReply('tiktok', 'shipping', TIKTOK_OUT)),
      { now: NOW },
    ),
    { now: NOW },
  );
  assert.equal(doc.platforms.tiktok.replies, 4);
  const guidance = styleGuidance(doc, { platform: 'tiktok', language: 'en' });
  assert.equal(guidance.scope, 'global');
  assert.equal(guidance.platform, 'tiktok');
  assert.equal(guidance.platformReplies, 4);
  // 回落 global：global 里亚马逊 6 条是主导问候。
  assert.equal(guidance.greeting, 'Hi {name},');
  assert.ok(guidance.prompt.includes("has only 4 learned replies, so fall back"), 'prompt 应标注回落原因');
  assert.ok(guidance.prompt.length <= 800);

  // 未知平台 / 不传平台 / 空记忆。
  const unknown = styleGuidance(doc, { platform: 'walmart', language: 'en' });
  assert.equal(unknown.scope, 'global');
  assert.equal(unknown.platform, 'walmart');
  assert.equal(unknown.platformReplies, 0);
  assert.ok(unknown.prompt.includes("Platform 'walmart' has only 0 learned replies"));

  const none = styleGuidance(doc, { language: 'en' });
  assert.equal(none.scope, 'global');
  assert.equal(none.platform, null);
  assert.equal(none.platformReplies, 0);
  assert.ok(none.prompt.includes('cross-platform global memory'));

  const empty = styleGuidance(emptyStyle(), { platform: 'amazon' });
  assert.equal(empty.version, null);
  assert.equal(empty.scope, 'global');
  assert.equal(empty.platform, 'amazon');
  assert.equal(empty.platformReplies, 0);
  assert.equal(typeof empty.prompt, 'string');

  // 非法平台名按「没传」处理（不抛）。
  const invalid = styleGuidance(doc, { platform: 'Bad Platform!', language: 'en' });
  assert.equal(invalid.scope, 'global');
  assert.equal(invalid.platform, null);
});

test('styleGuidance：平台桶按意图取数、输出字段稳定且幂等', () => {
  const doc = buildPlatformDoc();
  const guidance = styleGuidance(doc, { platform: 'amazon', intent: 'replacement', language: 'en' });
  const intentEntry = doc.platforms.amazon.byIntent.replacement;
  assert.ok(intentEntry);
  assert.equal(guidance.replies, intentEntry.replies);
  assert.equal(
    guidance.targetChars,
    Math.min(1600, Math.max(80, intentEntry.medianChars)),
    'targetChars 优先用平台桶意图中位长度',
  );
  assert.equal(typeof guidance.maxParagraphs, 'number');
  assert.equal(typeof guidance.tone, 'string');
  // 契约要求的既有字段一个都不能少。
  for (const key of [
    'version',
    'replies',
    'greeting',
    'closing',
    'signature',
    'targetChars',
    'maxParagraphs',
    'tone',
    'phrases',
    'avoid',
    'prompt',
    'scope',
    'platform',
    'platformReplies',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(guidance, key), '缺少字段 ' + key);
  }
  // 同输入幂等。
  assert.deepEqual(
    guidance,
    styleGuidance(doc, { platform: 'amazon', intent: 'replacement', language: 'en' }),
  );
  // 推荐句都可学习；隐私无 PII。
  for (const phrase of guidance.phrases) assert.equal(learnablePhrase(phrase), true);
  const serialized = JSON.stringify(guidance);
  for (const secret of [PII.buyer, PII.order, PII.email, PII.link, PII.street]) {
    assert.equal(serialized.includes(secret), false);
  }
});

/* ── snapshot 平台摘要 ───────────────────────────────────────────────── */

test('createStyleStore.snapshot：返回 platforms 摘要（id/样本/中位长度/问候落款/来源/时间）', () => {
  const dir = tempDir();
  const file = path.join(dir, 'learning', 'style.json');
  const store = createStyleStore({ file, logger: recordingLogger(), clock: () => NOW });
  // 空记忆：platforms 为空数组。
  assert.deepEqual(store.snapshot().platforms, []);

  const doc = store.save(buildPlatformDoc());
  const snapshot = store.snapshot();
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.replies, doc.global.replies);
  assert.equal(snapshot.generations, doc.generations);
  assert.ok(snapshot.bytes > 0 && snapshot.bytes <= STYLE_CAPS.bytes);
  assert.equal(snapshot.platforms.length, 2);
  // 按样本量降序。
  assert.equal(snapshot.platforms[0].replies >= snapshot.platforms[1].replies, true);
  const byId = Object.fromEntries(snapshot.platforms.map((item) => [item.id, item]));
  const amazon = byId.amazon;
  assert.equal(amazon.replies, 6);
  assert.equal(amazon.cases, 6);
  assert.ok(amazon.lengthMedian > 0);
  assert.equal(amazon.greeting, 'Hi {name},');
  assert.equal(amazon.closing, 'Best regards,');
  assert.equal(amazon.browserReplies, 6);
  assert.equal(amazon.draftsReplies, 0);
  assert.equal(amazon.lastAt, NOW_ISO);
  assert.equal(amazon.updatedAt, NOW_ISO);
  const tiktok = byId.tiktok;
  assert.equal(tiktok.replies, 6);
  assert.equal(tiktok.browserReplies, 0);
  assert.equal(tiktok.draftsReplies, 6);
  assert.equal(tiktok.greeting, 'Hello {name},');
  // 摘要能被 JSON 序列化（UI 直接用）。
  JSON.parse(JSON.stringify(snapshot));
});

/* ── 端到端隐私 ─────────────────────────────────────────────────────── */

test('端到端隐私：浏览器+草稿两来源分平台落盘，文件与 guidance 均无 PII', () => {
  const dir = tempDir();
  const file = path.join(dir, 'style.json');
  const store = createStyleStore({ file, logger: recordingLogger(), clock: () => NOW });
  const browserBatch = buildStyleBatch(
    Array.from({ length: 6 }, (_, index) => makeCase('amazon', index)),
    { now: NOW, timezone: 'Asia/Shanghai' },
  );
  const draftBatch = buildStyleBatchFromReplies(
    Array.from({ length: 6 }, () => makeDraftReply('tiktok', 'shipping', TIKTOK_OUT)),
    { now: NOW, timezone: 'Asia/Shanghai' },
  );
  const doc = store.save(
    mergeStyle(mergeStyle(store.load(), browserBatch, { now: NOW }), draftBatch, { now: NOW }),
  );
  assertStyleShape(doc);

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
  assert.ok(raw.includes('{name}'), '问候应保留 {name} 模板');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.version, 2);
  // 所有落盘短语（global + 各平台桶）仍可学习、不含数字。
  const allPhrases = [...parsed.global.phrases];
  for (const bucket of Object.values(parsed.platforms)) {
    allPhrases.push(...bucket.phrases);
    for (const entry of Object.values(bucket.byIntent)) allPhrases.push(...entry.phrases);
  }
  assert.ok(allPhrases.length > 0);
  for (const entry of allPhrases) {
    assert.equal(learnablePhrase(entry.text), true, '不可学习短语：' + entry.text);
    assert.equal(/[0-9]/.test(entry.text), false);
  }
  // guidance prompt 也不含 PII。
  for (const platform of ['amazon', 'tiktok']) {
    const guidance = styleGuidance(parsed, { platform, language: 'en' });
    assert.equal(guidance.scope, 'platform');
    const serialized = JSON.stringify(guidance);
    for (const secret of secrets) assert.equal(serialized.includes(secret), false);
  }
});
