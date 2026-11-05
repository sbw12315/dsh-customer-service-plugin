import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLearningService } from '../lib/learning.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../lib/settings.js';
import { createDraftStore } from '../lib/store/drafts.js';
import { createQueueStore } from '../lib/store/queue.js';
import { buildStyleBatchFromReplies, emptyStyle, mergeStyle } from '../lib/learning/style.js';

const silent = { warn: () => {}, info: () => {} };
const NOW = new Date('2026-11-04T08:00:00.000Z');

const BASE = [
  'Hello buyer,',
  '',
  'Thank you for contacting us about your order. We are sorry for the trouble and would like to help.',
  'Please reply with a photo of the damaged part so we can arrange the free replacement part for you.',
  '',
  'Best regards,',
  '',
  'FUSOU Customer Service',
].join('\n');

const EDITED = [
  'Hello buyer,',
  '',
  'Thank you for contacting us about your order. We are sorry for the trouble and would like to help.',
  'We have already arranged the free replacement part and will share the tracking details with you shortly.',
  '',
  'Best regards,',
  '',
  'FUSOU Customer Service',
].join('\n');

/** 造一个临时学习服务（真实草稿库 + 假适配器）。 */
function harness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-platform-memory-'));
  // 草稿库必须注入与 learning 相同的假时钟：outcome.at 由草稿库的 clock 决定，
  // 而周报窗口以 learning 的 clock 为准。不注入就会用真实时间，窗口结束日一过，
  // 这些样本全被 collectSamples 过滤掉 —— 测试随日期漂移（2026-11-05 复现）。
  const drafts = createDraftStore({
    dir: path.join(dir, 'drafts'),
    logger: silent,
    persistText: false,
    clock: () => NOW,
  });
  const queue = createQueueStore({ file: path.join(dir, 'queue.json'), logger: silent });
  const settings = normalizeSettings({
    ...DEFAULT_SETTINGS,
    learning: { ...DEFAULT_SETTINGS.learning, applyMode: 'safe', styleFromDrafts: true },
  });
  const adapters = options.adapters ?? {
    amazon: { id: 'amazon', label: '亚马逊', kind: 'store', review: { supported: true, verified: true, note: 'test' } },
    tiktok: { id: 'tiktok', label: 'TikTok Shop', kind: 'store' },
    walmart: { id: 'walmart', label: '沃尔玛', kind: 'store' },
  };
  const learning = createLearningService({
    dir: path.join(dir, 'learning'),
    drafts,
    queue,
    settings,
    adapters,
    collector: options.collector ?? null,
    logger: silent,
    clock: () => NOW,
  });
  return { dir, drafts, settings, adapters, learning };
}

/** 种一条草稿并记录「已确认发出」结果。 */
function seedConfirmed(drafts, options = {}) {
  const platform = options.platform ?? 'amazon';
  const generated = options.generated ?? BASE;
  const final = options.final ?? EDITED;
  const item = drafts.upsert({
    platform,
    storeId: options.storeId ?? platform + '-s1',
    storeName: options.storeName ?? platform + '-store',
    caseId: options.caseId ?? platform + '-case-' + Math.random().toString(36).slice(2, 8),
    buyer: 'buyer',
    subject: 'Order issue',
    orderId: '113-0000000-0000001',
    intent: options.intent ?? 'replacement',
    intentLabel: '换货 / 补件',
    body: generated,
    generatedBody: generated,
    generatedAt: '2026-11-02T00:00:00.000Z',
  }).item;
  drafts.recordOutcome(item.id, {
    body: final,
    outcome: {
      kind: options.kind ?? 'modified',
      source: options.source ?? 'draft_button',
      confidence: 1,
      similarity: options.similarity ?? 0.8,
      lengthBefore: generated.length,
      lengthAfter: final.length,
      tags: [],
      removed: [],
      added: [],
    },
  });
  return drafts.get(item.id);
}

/** 假采集器：返回给定 cases。 */
function fakeCollector(cases) {
  return {
    async run() {
      return {
        runId: 'rb_platform',
        status: 'ok',
        startedAt: '2026-11-04T07:59:50.000Z',
        finishedAt: '2026-11-04T08:00:00.000Z',
        durationMs: 10_000,
        window: { from: '2026-11-02', to: '2026-11-04', days: 3, week: '2026-W45', timezone: 'Asia/Shanghai' },
        platforms: ['amazon'],
        stores: [{ platform: 'amazon', storeId: 'amazon-s1', storeName: 'Amazon-One', status: 'ok', conversations: cases.length, replies: cases.length }],
        totals: { stores: 1, storesOk: 1, storesFailed: 0, conversations: cases.length, replies: cases.length, cases: cases.length },
        cases,
        error: null,
      };
    },
    status() {
      return { running: false, run: null };
    },
    cancel() {
      return false;
    },
  };
}

/** 读 style.json。 */
function readStyle(dir) {
  const file = path.join(dir, 'learning', 'style.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('周复盘：亚马逊与 TikTok 的已确认草稿分别进各自平台桶，global 汇总两边', () => {
  const { drafts, learning, dir } = harness();
  seedConfirmed(drafts, { platform: 'amazon' });
  seedConfirmed(drafts, { platform: 'amazon', final: EDITED + '\n\nAdded one more helpful sentence for the amazon case.' });
  seedConfirmed(drafts, { platform: 'tiktok', intent: 'inquiry', generated: BASE, final: 'Hi there,\n\nThanks for your message - we are checking this now and will reply here shortly.\n\nBest regards,\n\nFUSOU Customer Service' });

  const report = learning.runWeekly({ reason: 'manual' });
  const style = readStyle(dir);
  assert.ok(style.platforms.amazon, '要有 amazon 平台桶');
  assert.ok(style.platforms.tiktok, '要有 tiktok 平台桶');
  assert.ok(style.platforms.amazon.replies >= 1);
  assert.ok(style.platforms.tiktok.replies >= 1);
  assert.equal(style.global.replies, style.platforms.amazon.replies + style.platforms.tiktok.replies);
  // 来源统计：这一轮都是 drafts 语料
  assert.ok(style.sources.drafts.replies >= 2);
  assert.equal(style.sources.browser.replies, 0);
  // 周报里有按平台的新增口吻样本
  assert.ok(report.styleChanges, 'report.styleChanges 不能为空');
  assert.ok(report.styleChanges.replies >= 3);
  assert.ok(report.styleChanges.platforms.amazon >= 1);
  assert.ok(report.styleChanges.platforms.tiktok >= 1);
  assert.ok(report.notes.some((note) => note.includes('按平台新增口吻样本')));
});

test('周复盘：同一批已确认回复重复跑不重复计数（style-seen 去重）', () => {
  const { drafts, learning, dir } = harness();
  seedConfirmed(drafts, { platform: 'amazon' });
  seedConfirmed(drafts, { platform: 'tiktok' });
  learning.runWeekly({ reason: 'manual' });
  const first = readStyle(dir);
  const second = learning.runWeekly({ reason: 'manual' });
  const after = readStyle(dir);
  assert.equal(after.platforms.amazon.replies, first.platforms.amazon.replies);
  assert.equal(after.platforms.tiktok.replies, first.platforms.tiktok.replies);
  assert.equal(after.global.replies, first.global.replies);
  assert.equal(second.styleChanges.replies, 0);
});

test('周复盘：新规则按平台建作用域，生成时只在同平台套用', () => {
  const { drafts, learning } = harness();
  for (let index = 0; index < 4; index += 1) {
    seedConfirmed(drafts, { platform: 'amazon', caseId: 'amazon-rule-' + index, generated: BASE, final: EDITED });
  }
  learning.runWeekly({ reason: 'manual' });
  const rules = learning.getProfile().rules;
  const platformRule = rules.find((rule) => rule.kind === 'replace' || rule.kind === 'drop');
  assert.ok(platformRule, '应提炼出一条规则');
  assert.match(platformRule.scope, /^platform:amazon\|intent:replacement$/);
  assert.deepEqual(platformRule.scopeInfo, { global: false, platform: 'amazon', intent: 'replacement' });

  const amazon = learning.apply(BASE, { intent: 'replacement', platform: 'amazon' });
  assert.ok(amazon, '亚马逊草稿应套用亚马逊自己的规则');
  assert.notEqual(amazon.body, BASE);
  // 各平台独立：TikTok/沃尔玛没有对应规则，绝不串用亚马逊规则。
  assert.equal(learning.apply(BASE, { intent: 'replacement', platform: 'tiktok' }), null);
  assert.equal(learning.apply(BASE, { intent: 'replacement', platform: 'walmart' }), null);
});

test('浏览器复盘：亚马逊真实回复只进 amazon 桶；下周周复盘不会重复学同一份回复', async () => {
  const reply = 'Hi buyer,\n\nSorry about the damaged part - we will send you a free replacement part right away and you do not need to return the item.\n\nBest regards,\n\nFUSOU Customer Service';
  const caseItem = {
    platform: 'amazon',
    storeId: 'amazon-s1',
    storeName: 'Amazon-One',
    caseId: 'cc-1',
    url: 'https://example.test/inbox?cc=cc-1',
    buyer: 'buyer',
    subject: 'Broken part',
    orderId: '113-0000000-0000001',
    messages: [
      { dir: 'in', date: '2026-11-02T02:00:00.000Z', dateKey: '2026-11-02', body: 'The part arrived broken.' },
      { dir: 'out', date: '2026-11-03T03:00:00.000Z', dateKey: '2026-11-03', body: reply },
    ],
    replies: 1,
  };
  const { drafts, learning, dir } = harness({ collector: fakeCollector([caseItem]) });
  const seeded = seedConfirmed(drafts, {
    platform: 'amazon',
    caseId: 'cc-1',
    kind: 'accepted',
    final: reply,
    generated: reply,
    source: 'browser_observed',
  });
  // 让这条草稿「还没有」outcome，由浏览器复盘写入；先清掉 seed 的 outcome。
  assert.ok(seeded);
  const before = learning.runBrowserReview({ platforms: ['amazon'], from: '2026-11-02', to: '2026-11-04' });
  const result = await before;
  assert.equal(result.run.learn.style.replies >= 1, true);
  assert.ok(result.run.learn.style.platforms.amazon >= 1, '浏览器语料按平台计数');
  const style = readStyle(dir);
  assert.ok(style.platforms.amazon.replies >= 1);
  assert.equal(style.platforms.tiktok, undefined);
  assert.ok(style.sources.browser.replies >= 1);

  // 浏览器复盘已经回填了 outcome；下一周周复盘会看到同一条 finalBody，必须因 style-seen 跳过。
  const amazonBefore = readStyle(dir).platforms.amazon.replies;
  const report = learning.runWeekly({ reason: 'manual' });
  assert.equal(report.styleChanges.replies, 0, '同一份真实回复不能重复进口吻记忆');
  assert.equal(readStyle(dir).platforms.amazon.replies, amazonBefore);
});

test('styleGuidance：按平台取记忆（亚马逊/TikTok 各自中位长度），样本不足的平台回落 global 并标注', () => {
  const { dir, learning } = harness();
  const amazonReplies = Array.from({ length: 6 }, () => ({
    platform: 'amazon',
    intent: 'inquiry',
    body: 'Hi buyer,\n\nThanks for reaching out - we are happy to help with this and will get back to you shortly.\n\nBest regards,\n\nFUSOU Customer Service',
  }));
  const tiktokReplies = Array.from({ length: 6 }, () => ({
    platform: 'tiktok',
    intent: 'inquiry',
    body: 'Hey! Thanks so much for your message - we are on it and will update you here very soon! Really appreciate your patience and support!\n\nBest regards,\n\nFUSOU Customer Service',
  }));
  let doc = emptyStyle(NOW);
  doc = mergeStyle(doc, buildStyleBatchFromReplies(amazonReplies, { now: NOW, source: 'drafts' }), { now: NOW });
  doc = mergeStyle(doc, buildStyleBatchFromReplies(tiktokReplies, { now: NOW, source: 'drafts' }), { now: NOW });
  fs.mkdirSync(path.join(dir, 'learning'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'learning', 'style.json'), JSON.stringify(doc, null, 2), 'utf8');

  const amazon = learning.styleGuidanceFor({ platform: 'amazon', intent: 'inquiry', language: 'en' });
  assert.equal(amazon.scope, 'platform');
  assert.equal(amazon.platform, 'amazon');
  assert.ok(amazon.platformReplies >= 5);
  const tiktok = learning.styleGuidanceFor({ platform: 'tiktok', intent: 'inquiry', language: 'en' });
  assert.equal(tiktok.scope, 'platform');
  // 两个平台语料长度不同 → 目标长度不同（证明拿的是各自的桶）
  assert.notEqual(amazon.targetChars, tiktok.targetChars);
  // 没有任何语料的平台：回落 global 并明确标注
  const walmart = learning.styleGuidanceFor({ platform: 'walmart', intent: 'inquiry', language: 'en' });
  assert.equal(walmart.scope, 'global');
  assert.equal(walmart.platform, 'walmart');

  const styleInfo = learning.getStyle();
  assert.ok(styleInfo.guidanceSamples.amazon);
  assert.ok(styleInfo.guidanceSamples.tiktok);
  assert.equal(styleInfo.platformLabels.amazon, '亚马逊');
  assert.equal(styleInfo.platformLabels.tiktok, 'TikTok Shop');

  const snapshot = learning.snapshot();
  assert.equal(snapshot.styleFromDrafts, true);
  assert.ok(Array.isArray(snapshot.style.platforms));
  assert.ok(snapshot.style.platforms.some((entry) => entry.id === 'amazon' && entry.replies >= 5));
  assert.ok(snapshot.style.platforms.some((entry) => entry.id === 'tiktok' && entry.replies >= 5));
});
