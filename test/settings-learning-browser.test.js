import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeLearningSettings } from '../lib/index.js';
import { DEFAULT_SETTINGS, normalizeLearning } from '../lib/settings.js';

test('normalizeLearning：v0.19.0 浏览器复盘默认值', () => {
  const out = normalizeLearning(undefined);
  assert.deepEqual(out.browserReview, DEFAULT_SETTINGS.learning.browserReview);
  assert.equal(out.reasoningEnabled, true);
  assert.equal(out.deepDraftMode, 'off');
  assert.equal(out.deepDraftTimeoutMs, 20);
});

test('normalizeLearning：browserReview 逐字段收敛（坏值退回默认）', () => {
  const out = normalizeLearning({
    browserReview: {
      enabled: false,
      platforms: ['AMAZON', ' amazon ', 'bad id!', 'tiktok', 42, 'shein'],
      maxStores: 9999,
      maxPerStore: -5,
      saveOutcomes: false,
      learnStyle: 'nope',
    },
  });
  assert.equal(out.browserReview.enabled, false);
  assert.deepEqual(out.browserReview.platforms, ['amazon', 'tiktok', 'shein']);
  assert.equal(out.browserReview.maxStores, 500);
  assert.equal(out.browserReview.maxPerStore, 1);
  assert.equal(out.browserReview.saveOutcomes, false);
  // 只有显式 false 才算关；其它写法退回默认 true。
  assert.equal(out.browserReview.learnStyle, true);
});

test('normalizeLearning：平台列表空 → 回落默认亚马逊', () => {
  assert.deepEqual(normalizeLearning({ browserReview: { platforms: [] } }).browserReview.platforms, ['amazon']);
  assert.deepEqual(normalizeLearning({ browserReview: { platforms: ['bad id!'] } }).browserReview.platforms, ['amazon']);
});

test('normalizeLearning：深写档位只认 off/shadow/apply，超时收敛到 5..120', () => {
  assert.equal(normalizeLearning({ deepDraftMode: 'shadow' }).deepDraftMode, 'shadow');
  assert.equal(normalizeLearning({ deepDraftMode: 'apply' }).deepDraftMode, 'apply');
  assert.equal(normalizeLearning({ deepDraftMode: 'ON' }).deepDraftMode, 'off');
  assert.equal(normalizeLearning({ deepDraftTimeoutMs: 1000 }).deepDraftTimeoutMs, 120);
  assert.equal(normalizeLearning({ deepDraftTimeoutMs: 1 }).deepDraftTimeoutMs, 5);
  assert.equal(normalizeLearning({ deepDraftTimeoutMs: 'x' }).deepDraftTimeoutMs, 20);
});

test('normalizeLearning：reasoningEnabled 只有显式 false 才算关', () => {
  assert.equal(normalizeLearning({ reasoningEnabled: false }).reasoningEnabled, false);
  assert.equal(normalizeLearning({ reasoningEnabled: 'false' }).reasoningEnabled, true);
});

test('mergeLearningSettings：browserReview 部分提交不抹掉平台列表', () => {
  const merged = mergeLearningSettings(
    { browserReview: { enabled: true, platforms: ['amazon'], maxPerStore: 50 } },
    { browserReview: { enabled: false } },
  );
  assert.equal(merged.browserReview.enabled, false);
  assert.deepEqual(merged.browserReview.platforms, ['amazon']);
  assert.equal(merged.browserReview.maxPerStore, 50);
  // 规范化之后仍然合法
  const normalized = normalizeLearning(merged);
  assert.equal(normalized.browserReview.enabled, false);
  assert.deepEqual(normalized.browserReview.platforms, ['amazon']);
});

test('mergeLearningSettings：深写字段是平铺字段，普通补丁即可覆盖', () => {
  const merged = mergeLearningSettings({ deepDraftMode: 'off' }, { deepDraftMode: 'apply' });
  assert.equal(merged.deepDraftMode, 'apply');
});
