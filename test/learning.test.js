/**
 * 学习服务（周复盘 / 月压缩 / 调度 / outcome 记录）的测试。
 *
 * 用 fake drafts / fake queue + 临时目录 + 固定时钟：不碰真实数据目录、不联网、
 * 不依赖 lib/index.js。断言的重点是「口径」而不是实现细节：
 *   - 窗口按本地日期算 10 天；新近度半衰期决定权重（4 倍差）；
 *   - 同一指纹只吸收一次规则证据，但报告统计永远用窗口全量；
 *   - 只有强证据（strongSupport/strongDistinct/confidence 同时达标且 applyMode=safe）
 *     才能让 drop/replace 自动 active；insert 永远先候选；
 *   - 连续回退会把 active 降级；
 *   - 月压缩：20 份周报 → 12 份、seasonal 折叠、seen 清理、体积上限。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLearningService, LearningError, SIGNALS } from '../lib/learning.js';
import { LEARNING_CAPS, confidenceOf, normalizeProfile, ruleIdFor } from '../lib/learning/profile.js';
import { analyzeOutcome, hashText } from '../lib/learning/diff.js';

/** 固定时钟：2026-10-30 12:00（Asia/Shanghai）。 */
const NOW = '2026-10-30T04:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const DAY_MS = 86_400_000;

/** 标准回复：问候 + 正文 + 承诺 + 要照片 + 署名。 */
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
/** 人工改过的标准正文（把承诺换成退款时限）。 */
const EDITED = BASE.replace(PROMISE, REPLACEMENT);
const INSERTED = 'We have forwarded your case to our quality team for review.';

/** 某天的 ISO 时间。 */
function atDaysAgo(days) {
  return new Date(NOW_MS - days * DAY_MS).toISOString();
}

/** 一次性临时目录。 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cs-learning-'));
}

/** 一个安静的 logger。 */
function silentLogger() {
  return { info() {}, warn() {} };
}

/** 学习设置（与 lib/settings.js 的 normalizeLearning 同形状）。 */
function makeSettings(overrides = {}) {
  return {
    timezone: 'Asia/Shanghai',
    learning: {
      enabled: true,
      applyMode: 'safe',
      windowDays: 10,
      schedule: { weekday: 1, time: '09:30', monthlyDay: 1, monthlyTime: '09:45' },
      recencyHalfLifeDays: 5,
      seasonalWeight: 0.25,
      ...overrides,
    },
  };
}

/** 假草稿库：load/get/recordOutcome 与 dev-data 的契约一致。 */
function fakeDrafts(items) {
  const state = { items, calls: [] };
  return {
    items: state.items,
    calls: state.calls,
    load: () => ({ version: 1, rev: 0, items: state.items }),
    list: () => ({ total: state.items.length, items: state.items }),
    get: (id) => state.items.find((item) => item.id === id),
    recordOutcome(id, input, options = {}) {
      state.calls.push({ id, input, options });
      const item = state.items.find((entry) => entry.id === id);
      if (!item) throw Object.assign(new Error('草稿不存在：' + id), { status: 404 });
      if (item.outcome && options.overwrite !== true) {
        throw Object.assign(new Error('已记录过发出结果'), { status: 409 });
      }
      if (typeof input.body === 'string' && input.body !== item.body) item.body = input.body;
      item.outcome = input.outcome;
      item.updatedAt = input.outcome.at;
      return item;
    },
  };
}

/** 造一条草稿（默认：模板与最终一致、无 outcome、无时间线）。 */
function makeDraft(overrides = {}) {
  const at = overrides.at ?? NOW;
  return {
    id: 'd_' + Math.random().toString(36).slice(2, 8),
    platform: 'amazon',
    storeName: 'Store A',
    buyer: 'Buyer',
    intent: 'refund',
    intentLabel: '退款',
    status: 'draft',
    generatedBody: BASE,
    body: BASE,
    createdAt: at,
    updatedAt: at,
    timeline: [],
    learned: null,
    filledBy: null,
    outcome: null,
    ...overrides,
  };
}

/** 一条「人工改过并确认采用」的草稿。 */
function confirmedDraft(id, options = {}) {
  const at = options.at ?? NOW;
  const generated = options.generated ?? BASE;
  const final = options.final ?? EDITED;
  const analysis = analyzeOutcome(generated, final);
  return makeDraft({
    id,
    at,
    generatedBody: generated,
    body: final,
    updatedAt: at,
    timeline: [{ at, action: 'edited', detail: '人工修改了正文' }],
    learned: options.learned ?? null,
    outcome: {
      ...analysis,
      at,
      source: options.source ?? 'draft_button',
      confidence: options.confidence ?? 1,
    },
    intent: options.intent ?? 'refund',
  });
}

/** 只有编辑痕迹、没有 outcome 的草稿（observedEdit）。 */
function observedEditDraft(id, options = {}) {
  const at = options.at ?? NOW;
  return makeDraft({
    id,
    at,
    generatedBody: options.generated ?? BASE,
    body: options.final ?? EDITED,
    updatedAt: at,
    timeline: [{ at, action: 'edited', detail: '人工修改了正文' }],
  });
}

/** 建一个服务（可预置 profile/state/seasonal/周报文件）。 */
function harness(options = {}) {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'weeks'), { recursive: true });
  const write = (name, value) => {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
    return target;
  };
  if (options.profileRaw !== undefined) write('profile.json', options.profileRaw);
  if (options.stateRaw !== undefined) write('state.json', options.stateRaw);
  if (options.seasonalRaw !== undefined) write('seasonal.json', options.seasonalRaw);
  for (const report of options.reports ?? []) write(path.join('weeks', report.week + '.json'), report);
  const drafts = fakeDrafts(options.items ?? []);
  const tickets = options.tickets ?? [];
  const queue = { load: () => ({ version: 1, items: tickets }), list: () => ({ total: tickets.length, items: tickets }) };
  const audit = { events: [], append(event) { this.events.push(event); } };
  const clock = options.clock ?? (() => new Date(NOW));
  const service = createLearningService({
    dir,
    drafts,
    queue,
    settings: options.settings ?? makeSettings(options.settingsOverrides),
    audit,
    logger: silentLogger(),
    clock,
  });
  return { dir, drafts, queue, audit, service };
}

/** 一组「同一条人工修改」的确认草稿。 */
function confirmedBatch(count, options = {}) {
  const items = [];
  for (let index = 0; index < count; index += 1) {
    items.push(confirmedDraft('d_c' + index, options));
  }
  return items;
}

/** 读目录下所有周报文件。 */
function reportFiles(dir) {
  try {
    return fs.readdirSync(path.join(dir, 'weeks')).filter((name) => /\.json$/.test(name)).sort();
  } catch {
    return [];
  }
}

/** 造一份周报文件内容（月压缩测试用）。 */
function makeReport(week, options = {}) {
  const days = options.days ?? 2;
  const dayList = [];
  for (let index = 0; index < days; index += 1) {
    dayList.push({
      date: '2026-01-0' + (index + 1),
      isoWeek: week,
      intents: { refund: { n: 1, accepted: 1, modified: 0, unused: 0 } },
      totals: { n: 1, accepted: 1, modified: 0, unused: 0 },
    });
  }
  return {
    version: 1,
    week,
    runId: 'lw_' + week,
    reason: 'auto',
    generatedAt: '2026-01-08T00:00:00.000Z',
    window: { from: '2026-01-01', to: '2026-01-07', days, timezone: 'Asia/Shanghai' },
    sample: { confirmed: days, proxy: 0, observedEdit: 0, unconfirmed: 0, unused: 0, total: days, coverage: 1 },
    rates: { acceptanceConfirmed: 1, editObserved: 0, discard: 0, lowConfidence: false },
    byIntent: [],
    topTags: options.topTags ?? [],
    topRemoved: options.topRemoved ?? [],
    topAdded: options.topAdded ?? [],
    heavyRewrite: 0,
    ruleChanges: { added: [], updated: [], retired: [] },
    seasonal: { used: false, weeks: [], samples: 0, acceptanceRate: null, editRate: null, contribution: 0 },
    memory: { beforeBytes: 0, afterBytes: 0, capBytes: LEARNING_CAPS.totalBytes },
    days: options.days === 0 ? [] : dayList,
    notes: [],
  };
}

test('snapshot：无数据时给齐字段且不抛；记忆计数为 0', () => {
  const { service } = harness();
  const snapshot = service.snapshot();
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.applyMode, 'safe');
  assert.equal(snapshot.running, false);
  assert.deepEqual(snapshot.schedule, {
    windowDays: 10,
    weekday: 1,
    time: '09:30',
    monthlyDay: 1,
    monthlyTime: '09:45',
    timezone: 'Asia/Shanghai',
  });
  assert.equal(snapshot.lastWeeklyAt, null);
  assert.equal(snapshot.lastCompactAt, null);
  assert.equal(typeof snapshot.nextWeeklyAt, 'string');
  assert.equal(typeof snapshot.nextCompactAt, 'string');
  assert.deepEqual(snapshot.memory.rules, { active: 0, candidate: 0, disabled: 0, retired: 0 });
  assert.equal(snapshot.memory.seen, 0);
  assert.equal(snapshot.memory.reports, 0);
  assert.equal(snapshot.dataQuality.confirmed, 0);
  assert.equal(snapshot.lastError, null);
});

test('runWeekly：无数据也出周报；报告形状与落盘路径符合契约', () => {
  const { dir, service } = harness();
  const report = service.runWeekly({ reason: 'manual' });
  assert.match(report.week, /^2026-W\d{2}$/);
  assert.equal(report.reason, 'manual');
  assert.equal(report.sample.total, 0);
  assert.equal(report.sample.confirmed, 0);
  assert.equal(report.rates.acceptanceConfirmed, null, '没有样本时接受率是 null 而不是 0');
  assert.equal(report.rates.lowConfidence, true);
  assert.equal(report.window.days, 10);
  assert.deepEqual(
    Object.keys(report.window).sort(),
    ['days', 'from', 'timezone', 'to'],
  );
  assert.equal(report.days.length, 10, 'days 覆盖整个窗口');
  assert.equal(report.window.to, '2026-10-30');
  assert.equal(report.window.from, '2026-10-21');
  assert.ok(Array.isArray(report.notes) && report.notes.length > 0);
  assert.equal(report.seasonal.used, false);
  assert.equal(report.memory.capBytes, LEARNING_CAPS.totalBytes);
  assert.ok(fs.existsSync(path.join(dir, 'weeks', report.week + '.json')));
  // getReport：latest / 显式周次 / 不存在。
  assert.equal(service.getReport('latest').report.week, report.week);
  assert.equal(service.getReport(report.week).report.week, report.week);
  assert.equal(service.getReport('1999-W01').report, null);
  assert.equal(service.getReport('garbage').report, null);
  // 状态里的 dataQuality 也跟着更新。
  assert.equal(service.snapshot().lastWeeklyAt, NOW);
  assert.equal(service.snapshot().dataQuality.lastReportWeek, report.week);
});

test('窗口：只统计最近 10 天（本地日期），窗口外的草稿不参与', () => {
  const inside = observedEditDraft('d_inside', { at: atDaysAgo(2) });
  const outside = makeDraft({
    id: 'd_outside',
    at: atDaysAgo(20),
    createdAt: atDaysAgo(20),
    updatedAt: atDaysAgo(20),
    timeline: [],
  });
  const { service } = harness({ items: [inside, outside] });
  const report = service.runWeekly({ reason: 'manual' });
  assert.equal(report.sample.total, 1);
  assert.equal(report.sample.observedEdit, 1);
  assert.equal(service.listOutcomes({ days: 10 }).items.length, 1);
  assert.equal(service.listOutcomes({ days: 30 }).items.length, 2);
});

test('新近度权重：半衰期 2.5 天时，5 天前的证据只有 1/4 权重', () => {
  const items = [
    confirmedDraft('d_new', { at: NOW }),
    confirmedDraft('d_old', { at: atDaysAgo(5) }),
  ];
  const { service } = harness({
    items,
    settingsOverrides: { recencyHalfLifeDays: 2.5 },
  });
  service.runWeekly({ reason: 'manual' });
  const rules = service.getProfile().rules;
  assert.equal(rules.length, 1, '同一条改动应该合并成一条规则');
  const rule = rules[0];
  assert.equal(rule.kind, 'replace');
  assert.equal(rule.distinct, 2);
  assert.ok(Math.abs(rule.support - 1.25) < 0.02, 'support 应约为 1 + 0.25，实际 ' + rule.support);
  assert.ok(Math.abs(rule.strongSupport - 1.25) < 0.02);
});

test('指纹去重：同一份草稿结论不变时，第二次复盘不再吸收规则证据', () => {
  const { service } = harness({ items: confirmedBatch(2) });
  const first = service.runWeekly({ reason: 'manual' });
  const before = service.getProfile().rules[0];
  assert.ok(before.support > 1);
  const second = service.runWeekly({ reason: 'manual' });
  const after = service.getProfile().rules[0];
  assert.equal(after.support, before.support, 'support 不能被重复累加');
  assert.equal(after.distinct, before.distinct);
  assert.equal(second.sample.total, first.sample.total, '报告统计仍然用窗口全量');
  assert.equal(second.ruleChanges.added.length, 0);
  assert.equal(second.ruleChanges.updated.length, 0);
});

test('自动启用阈值：3 条确认修改还差一点（置信度 0.6 < 0.65），只到 candidate', () => {
  const { service } = harness({ items: confirmedBatch(3) });
  service.runWeekly({ reason: 'manual' });
  const rules = service.getProfile().rules;
  assert.equal(rules.length, 1);
  assert.equal(rules[0].status, 'candidate');
  assert.ok(Math.abs(rules[0].confidence - 0.6) < 0.01);
});

test('自动启用阈值：4 条确认修改 → active（drop/replace 才允许），并反过来影响 apply', () => {
  const { service } = harness({ items: confirmedBatch(4) });
  service.runWeekly({ reason: 'manual' });
  const rules = service.getProfile().rules;
  assert.equal(rules.length, 1);
  assert.equal(rules[0].status, 'active');
  assert.equal(rules[0].kind, 'replace');

  const applied = service.apply(BASE, { intent: 'refund', platform: 'amazon' });
  assert.ok(applied, 'active 规则应当套用');
  assert.ok(applied.body.includes(REPLACEMENT));
  assert.ok(!applied.body.includes(PROMISE));
  assert.deepEqual(applied.ruleIds, [rules[0].id]);
  assert.equal(typeof applied.profileVersion, 'number');

  // 意图不匹配不套。
  assert.equal(service.apply(BASE, { intent: 'shipping', platform: 'amazon' }), null);
});

test('apply 开关：enabled=false / applyMode=off 一律不套；review 只套 manual', () => {
  const profileRule = {
    id: ruleIdFor('intent:refund', 'replace', PROMISE, REPLACEMENT),
    scope: 'intent:refund',
    kind: 'replace',
    from: PROMISE,
    to: REPLACEMENT,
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
  };
  const safeHarness = harness({ items: [] });
  safeHarness.service.profileStore.save({ version: 1, profileVersion: 0, rules: [profileRule] });
  assert.ok(safeHarness.service.apply(BASE, { intent: 'refund' }));
  const offHarness = harness({ items: [], settingsOverrides: { applyMode: 'off' } });
  offHarness.service.profileStore.save({ version: 1, profileVersion: 0, rules: [profileRule] });
  assert.equal(offHarness.service.apply(BASE, { intent: 'refund' }), null);
  const reviewHarness = harness({ items: [], settingsOverrides: { applyMode: 'review' } });
  reviewHarness.service.profileStore.save({ version: 1, profileVersion: 0, rules: [profileRule] });
  assert.equal(reviewHarness.service.apply(BASE, { intent: 'refund' }), null, 'review 下自动规则不套');
  // 人工采纳之后，review 也会套。
  reviewHarness.service.updateRule(profileRule.id, 'adopt');
  assert.ok(reviewHarness.service.apply(BASE, { intent: 'refund' }));
  const disabledHarness = harness({ items: [], settingsOverrides: { enabled: false } });
  disabledHarness.service.profileStore.save({ version: 1, profileVersion: 0, rules: [profileRule] });
  assert.equal(disabledHarness.service.apply(BASE, { intent: 'refund' }), null);
});

test('连续回退：active 规则被改回超过一半且 applied>=5 时降为 candidate', () => {
  const { service, drafts } = harness({ items: confirmedBatch(4) });
  service.runWeekly({ reason: 'manual' });
  const rule = service.getProfile().rules[0];
  assert.equal(rule.status, 'active');

  // 5 条草稿：生成时套了规则，人工把正文改回模板原文（规则效果被撤销）。
  const reverted = [];
  for (let index = 0; index < 5; index += 1) {
    reverted.push(confirmedDraft('d_r' + index, {
      generated: EDITED,
      final: BASE,
      at: atDaysAgo(1),
      learned: { profileVersion: 1, ruleIds: [rule.id] },
    }));
  }
  drafts.items.push(...reverted);
  const report = service.runWeekly({ reason: 'manual' });
  const after = service.getProfile().rules.find((entry) => entry.id === rule.id);
  assert.ok(after, '规则不能消失');
  assert.equal(after.applied, 5);
  assert.equal(after.reverted, 5);
  assert.equal(after.status, 'candidate', '回退比例 100% 且 applied>=5 → 降级');
  assert.ok(report.ruleChanges.updated.length >= 1);
});

test('insert 规则永远先候选：5 条确认新增也不会自动 active，人工 adopt 后才套用', () => {
  const final = BASE + '\n\n' + INSERTED;
  const items = [];
  for (let index = 0; index < 5; index += 1) {
    items.push(confirmedDraft('d_i' + index, { final, at: NOW }));
  }
  const { service } = harness({ items });
  service.runWeekly({ reason: 'manual' });
  const rules = service.getProfile().rules;
  const insertRule = rules.find((rule) => rule.kind === 'insert');
  assert.ok(insertRule, '应提炼出 insert 候选');
  assert.equal(insertRule.status, 'candidate', 'insert 永不自动 active');
  assert.equal(insertRule.anchor, 'Customer Service Team');

  service.updateRule(insertRule.id, 'adopt');
  // v0.19.1：新规则按「样本平台 + 意图」建作用域，生成时必须带上平台（compose 一定会带）。
  const applied = service.apply(BASE, { intent: 'refund', platform: 'amazon' });
  assert.ok(applied);
  assert.deepEqual(applied.ruleIds, [insertRule.id]);
  assert.equal(applied.body.split('\n\n').pop(), INSERTED);
});

test('被人工 disable 的规则不会被自动重新启用', () => {
  const { service, drafts } = harness({ items: confirmedBatch(4) });
  service.runWeekly({ reason: 'manual' });
  const rule = service.getProfile().rules[0];
  assert.equal(rule.status, 'active');
  service.updateRule(rule.id, 'disable');
  assert.equal(service.getProfile().rules[0].status, 'disabled');

  drafts.items.push(...confirmedBatch(4).map((draft, index) => ({ ...draft, id: 'd_extra' + index })));
  service.runWeekly({ reason: 'manual' });
  const after = service.getProfile().rules.find((entry) => entry.id === rule.id);
  assert.equal(after.status, 'disabled', 'disabled 状态必须保持');
});

test('去年同期：scale 不超过 seasonalWeight（25%），并参与率计算', () => {
  const seasonal = {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    years: {
      2025: {
        W43: {
          global: { n: 4, accepted: 3, modified: 1, unused: 0 },
          refund: { n: 3, accepted: 2, modified: 1, unused: 0 },
        },
        W44: {
          global: { n: 4, accepted: 2, modified: 2, unused: 0 },
          refund: { n: 2, accepted: 1, modified: 1, unused: 0 },
        },
      },
    },
  };
  const accepted = makeDraft({
    id: 'd_accept',
    at: NOW,
    generatedBody: BASE,
    body: BASE,
    updatedAt: NOW,
    timeline: [{ at: NOW, action: 'status', detail: 'draft → approved' }],
    status: 'approved',
    filledBy: 'manual',
  });
  const { service } = harness({ items: [accepted], seasonalRaw: seasonal });
  const report = service.runWeekly({ reason: 'manual' });
  assert.equal(report.seasonal.used, true);
  assert.ok(report.seasonal.samples > 0);
  assert.ok(report.seasonal.contribution > 0 && report.seasonal.contribution <= 0.25);
  assert.ok(report.seasonal.weeks.some((week) => week === '2025-W44' || week === '2025-W43'));
  assert.equal(report.byIntent[0].seasonal.used, true);
  assert.ok(report.byIntent[0].seasonal.contribution <= 0.25);
});

test('去年同期没有数据时 used=false，且不产生 NaN', () => {
  const { service } = harness();
  const report = service.runWeekly({ reason: 'manual' });
  assert.equal(report.seasonal.used, false);
  assert.equal(report.seasonal.contribution, 0);
  assert.equal(report.seasonal.acceptanceRate, null);
});

test('月压缩：20 份过月周报 → 保留 12 份，days 折叠进 seasonal，seen 清理', () => {
  const reports = [];
  for (let index = 1; index <= 20; index += 1) {
    const week = '2026-W' + String(index).padStart(2, '0');
    reports.push(makeReport(week));
  }
  const seen = {};
  for (let index = 0; index < 1600; index += 1) {
    seen['d_seen_' + index] = { at: new Date(NOW_MS - index * 60_000).toISOString(), fp: 'fp_' + index };
  }
  const { dir, service } = harness({
    reports,
    stateRaw: {
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastWeeklyAt: null,
      lastCompactAt: null,
      lastReportWeek: '2026-W20',
      seen,
      totals: { weeklyRuns: 0, compactRuns: 0 },
    },
  });
  const result = service.compact({ reason: 'manual' });
  assert.equal(reportFiles(dir).length, 12, '只保留 12 份周报');
  assert.equal(result.summary.reportsPruned, 8);
  assert.equal(result.summary.foldedReports, 20);
  const seasonal = JSON.parse(fs.readFileSync(path.join(dir, 'seasonal.json'), 'utf8'));
  assert.ok(seasonal.years['2026'], '应折叠出 2026 年');
  assert.equal(seasonal.years['2026'].W01.global.n, 2, '每天 1 条 × 2 天');
  assert.equal(seasonal.years['2026'].W01.refund.n, 2);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(Object.keys(state.seen).length, LEARNING_CAPS.seen);
  assert.ok(result.summary.seenRemoved >= 100);
  assert.equal(state.lastCompactAt, NOW);
  assert.equal(result.status.lastCompactAt, NOW);
});

test('月压缩：support 衰减（auto ×0.85 × 陈旧 ×0.5），低支持候选退役，人工规则不自动退役', () => {
  const stale = new Date(NOW_MS - 60 * DAY_MS).toISOString();
  const activeRule = {
    id: 'lr_active',
    scope: 'intent:refund',
    kind: 'replace',
    from: PROMISE,
    to: REPLACEMENT,
    support: 4,
    strongSupport: 4,
    distinct: 3,
    strongDistinct: 3,
    confidence: confidenceOf(4),
    status: 'active',
    origin: 'auto',
    applied: 0,
    kept: 0,
    reverted: 0,
    createdAt: stale,
    updatedAt: stale,
    lastSeenAt: stale,
  };
  const manualRule = {
    ...activeRule,
    id: 'lr_manual',
    origin: 'manual',
    from: 'Please send us a photo of the damaged item so we can verify the issue.',
    to: 'Please reply with a picture of the damaged item so we can look into it.',
    support: 4,
    strongSupport: 4,
    lastSeenAt: new Date(NOW_MS - DAY_MS).toISOString(),
  };
  const faintCandidate = {
    ...activeRule,
    id: 'lr_faint',
    status: 'candidate',
    from: 'Thank you for reaching out about your order and we are sorry for the trouble.',
    to: 'Thank you for your message about the order and we apologize for the trouble.',
    support: 0.12,
    strongSupport: 0,
    lastSeenAt: stale,
  };
  const { service } = harness({
    profileRaw: { version: 1, profileVersion: 3, updatedAt: stale, rules: [activeRule, manualRule, faintCandidate] },
  });
  const result = service.compact({ reason: 'manual' });
  assert.ok(result.summary.afterBytes > 0);
  const rules = service.getProfile().rules;
  const kept = rules.find((rule) => rule.id === 'lr_active');
  assert.ok(Math.abs(kept.support - 1.7) < 0.01, '4 × 0.85 × 0.5 = 1.7，实际 ' + kept.support);
  assert.equal(kept.status, 'active');
  const manual = rules.find((rule) => rule.id === 'lr_manual');
  assert.ok(Math.abs(manual.support - 3.8) < 0.01, '人工规则 ×0.95 不额外打折（近期出现过）');
  const faint = rules.find((rule) => rule.id === 'lr_faint');
  assert.equal(faint.status, 'retired', '低支持候选在月压缩时退役');
});

test('月压缩：体积超限时按顺序砍（报告示例 → 老周报），最终不超过 totalBytes', () => {
  const bigList = () =>
    Array.from({ length: 300 }, (_, index) => ({
      text: 'example phrase ' + index + ' ' + 'x'.repeat(300),
      count: 1,
    }));
  const reports = [];
  for (let index = 1; index <= 12; index += 1) {
    const week = '2026-W' + String(index).padStart(2, '0');
    reports.push(makeReport(week, { topRemoved: bigList(), topAdded: bigList() }));
  }
  const { dir, service } = harness({ reports });
  const beforeBytes = (() => {
    let total = 0;
    for (const name of fs.readdirSync(path.join(dir, 'weeks'))) {
      total += fs.statSync(path.join(dir, 'weeks', name)).size;
    }
    return total;
  })();
  assert.ok(beforeBytes > LEARNING_CAPS.totalBytes, '测试数据必须先超过体积上限，实际 ' + beforeBytes);
  const result = service.compact({ reason: 'manual' });
  assert.ok(result.summary.afterBytes <= LEARNING_CAPS.totalBytes);
  assert.ok(result.summary.volumeActions.length > 0);
  assert.ok(reportFiles(dir).length <= LEARNING_CAPS.reports);
  for (const name of reportFiles(dir)) {
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(dir, 'weeks', name), 'utf8')));
  }
});

test('调度：首次启用不立刻跑；错过只会补跑一次；disabled 不跑', () => {
  // 1) 全新状态：下一次计划时刻还没到 → tick 什么都不做。
  const fresh = harness();
  const freshTick = fresh.service.tick();
  assert.equal(freshTick.weekly, null);
  assert.equal(freshTick.compact, null);
  assert.equal(reportFiles(fresh.dir).length, 0);

  // 2) createdAt 很旧、lastWeeklyAt 也很旧、lastCompactAt=now → 补跑一次周复盘。
  const due = harness({
    stateRaw: {
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastWeeklyAt: '2026-01-05T00:30:00.000Z',
      lastCompactAt: NOW,
      lastReportWeek: null,
      seen: {},
      totals: { weeklyRuns: 0, compactRuns: 0 },
    },
  });
  const firstTick = due.service.tick();
  assert.ok(firstTick.weekly, '过期未跑应当补跑一次');
  assert.equal(reportFiles(due.dir).length, 1);
  const secondTick = due.service.tick();
  assert.equal(secondTick.weekly, null, '同一周期不能重复补跑');

  // 3) 关闭开关：tick 直接跳过，不写任何东西。
  const disabled = harness({ settingsOverrides: { enabled: false } });
  const disabledTick = disabled.service.tick();
  assert.equal(disabledTick.skipped, 'disabled');
  assert.equal(reportFiles(disabled.dir).length, 0);
});

test('调度：running 互斥（复盘进行中再 tick 直接跳过）', () => {
  let inner = null;
  let triggered = false;
  const drafts = fakeDrafts(confirmedBatch(1));
  const originalLoad = drafts.load;
  drafts.load = () => {
    if (!triggered) {
      triggered = true;
      inner = service.tick();
    }
    return originalLoad();
  };
  const service = createLearningService({
    dir: tempDir(),
    drafts,
    queue: { load: () => ({ version: 1, items: [] }) },
    settings: makeSettings(),
    logger: silentLogger(),
    clock: () => new Date(NOW),
  });
  service.runWeekly({ reason: 'manual' });
  assert.ok(inner);
  assert.equal(inner.skipped, 'busy');
});

test('start/stop：装上心跳不会立刻跑（第一次判定在下一拍）', () => {
  const due = harness({
    stateRaw: {
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastWeeklyAt: '2026-01-05T00:30:00.000Z',
      lastCompactAt: NOW,
      seen: {},
      totals: { weeklyRuns: 0, compactRuns: 0 },
    },
  });
  due.service.start();
  assert.equal(reportFiles(due.dir).length, 0, 'start 不立即跑');
  due.service.stop();
  assert.equal(due.service.running, false);
});

test('损坏的文件：profile/state/seasonal 全坏也能起服务并出周报', () => {
  const { dir, service } = harness({
    profileRaw: '{ not json',
    stateRaw: 'also not json',
    seasonalRaw: 'nope',
    items: [confirmedDraft('d_ok')],
  });
  assert.doesNotThrow(() => service.snapshot());
  assert.doesNotThrow(() => service.runWeekly({ reason: 'manual' }));
  assert.equal(reportFiles(dir).length, 1);
  assert.ok(fs.existsSync(path.join(dir, 'profile.json.corrupt.json')), '损坏的 profile 要留现场');
});

test('recordOutcomeForDraft：accepted / modified / unused 与草稿不存在', () => {
  const plain = makeDraft({ id: 'd_plain' });
  const { service, drafts } = harness({ items: [plain] });

  // accepted：没有 finalBody 且正文等于基线。
  const accepted = service.recordOutcomeForDraft('d_plain', { kind: 'sent' });
  assert.equal(accepted.outcome.kind, 'accepted');
  assert.equal(accepted.outcome.source, 'draft_button');
  assert.equal(accepted.outcome.confidence, 1);
  assert.equal(accepted.item.outcome.kind, 'accepted');
  assert.equal(drafts.calls.length, 1);
  assert.equal(drafts.calls[0].input.body, undefined, '正文没变就不传 body');

  // modified：带 finalBody，且正文不同 → 连同 body 一起传。
  const second = makeDraft({ id: 'd_second' });
  drafts.items.push(second);
  const modified = service.recordOutcomeForDraft('d_second', { kind: 'sent', finalBody: EDITED, source: 'draft_button' });
  assert.equal(modified.outcome.kind, 'modified');
  assert.ok(modified.outcome.removed.includes(PROMISE));
  assert.equal(modified.item.body, EDITED);
  assert.equal(drafts.calls[1].input.body, EDITED);

  // unused：不比较相似度，confidence 默认 1。
  const third = makeDraft({ id: 'd_third' });
  drafts.items.push(third);
  const unused = service.recordOutcomeForDraft('d_third', { kind: 'unused' });
  assert.equal(unused.outcome.kind, 'unused');
  assert.equal(unused.outcome.similarity, 0);
  assert.equal(unused.outcome.source, 'draft_button');

  // 不存在 → 404 语义。
  assert.throws(
    () => service.recordOutcomeForDraft('d_missing', { kind: 'sent' }),
    (error) => error instanceof LearningError && error.status === 404,
  );

  // 已有 outcome 且不 overwrite → 由 drafts.recordOutcome 抛 409。
  assert.throws(
    () => service.recordOutcomeForDraft('d_plain', { kind: 'sent' }),
    (error) => error.status === 409,
  );
});

test('recordOutcomeFromTicket：幂等、丢弃草稿不记、没有 draftId 不记', () => {
  const accepted = makeDraft({ id: 'd_ticket' });
  const existing = makeDraft({ id: 'd_has_outcome', outcome: { kind: 'accepted', at: NOW } });
  const discarded = makeDraft({ id: 'd_discarded', status: 'discarded' });
  const modified = makeDraft({ id: 'd_ticket_modified', body: EDITED });
  const { service, drafts } = harness({ items: [accepted, existing, discarded, modified] });

  const first = service.recordOutcomeFromTicket({ draftId: 'd_ticket' });
  assert.equal(first.recorded, true);
  assert.equal(first.outcome.kind, 'accepted');
  assert.equal(first.outcome.source, 'ticket_sent');
  assert.equal(first.outcome.confidence, 0.9);
  assert.equal(drafts.items[0].outcome.source, 'ticket_sent');

  assert.equal(service.recordOutcomeFromTicket({ draftId: 'd_ticket' }).recorded, false, '幂等');
  assert.equal(service.recordOutcomeFromTicket({ draftId: 'd_has_outcome' }).recorded, false);
  assert.equal(service.recordOutcomeFromTicket({ draftId: 'd_discarded' }).recorded, false);
  assert.equal(service.recordOutcomeFromTicket({}).recorded, false);
  assert.equal(service.recordOutcomeFromTicket({ draftId: 'd_missing' }).recorded, false);

  const changed = service.recordOutcomeFromTicket({ draftId: 'd_ticket_modified' });
  assert.equal(changed.recorded, true);
  assert.equal(changed.outcome.kind, 'modified');
});

test('updateRule：adopt/disable/enable/dismiss 与 404/400', () => {
  const rule = {
    id: ruleIdFor('intent:refund', 'replace', PROMISE, REPLACEMENT),
    scope: 'intent:refund',
    kind: 'replace',
    from: PROMISE,
    to: REPLACEMENT,
    support: 2,
    strongSupport: 1,
    distinct: 2,
    strongDistinct: 1,
    confidence: confidenceOf(2),
    status: 'candidate',
    origin: 'auto',
    applied: 0,
    kept: 0,
    reverted: 0,
  };
  const { service } = harness();
  service.profileStore.save({ version: 1, profileVersion: 0, rules: [rule] });
  const baseVersion = service.getProfile().profileVersion;

  const adopted = service.updateRule(rule.id, 'adopt');
  assert.equal(adopted.rule.status, 'active');
  assert.equal(adopted.rule.origin, 'manual');
  assert.ok(adopted.profileVersion > baseVersion);

  assert.equal(service.updateRule(rule.id, 'disable').rule.status, 'disabled');
  assert.equal(service.updateRule(rule.id, 'enable').rule.status, 'active');
  assert.equal(service.updateRule(rule.id, 'dismiss').rule.status, 'retired');
  assert.throws(
    () => service.updateRule('lr_missing', 'adopt'),
    (error) => error instanceof LearningError && error.status === 404,
  );
  assert.throws(
    () => service.updateRule(rule.id, 'explode'),
    (error) => error instanceof LearningError && error.status === 400,
  );
});

test('listOutcomes：信号/窗口/limit 过滤，按 eventAt 倒序，snippet 限长', () => {
  const items = [
    makeDraft({ id: 'd_confirmed', at: atDaysAgo(2), updatedAt: atDaysAgo(2), body: EDITED, generatedBody: BASE, timeline: [{ at: atDaysAgo(2), action: 'edited' }], outcome: { ...analyzeOutcome(BASE, EDITED), at: atDaysAgo(2), source: 'draft_button', confidence: 1 } }),
    makeDraft({ id: 'd_proxy', at: atDaysAgo(3), updatedAt: atDaysAgo(3), status: 'approved', filledBy: 'manual', body: EDITED, generatedBody: BASE }),
    observedEditDraft('d_obs', { at: atDaysAgo(4) }),
    makeDraft({ id: 'd_unconfirmed', at: atDaysAgo(5), updatedAt: atDaysAgo(5), createdAt: atDaysAgo(5) }),
    makeDraft({ id: 'd_unused', at: atDaysAgo(6), updatedAt: atDaysAgo(6), status: 'discarded' }),
  ];
  const { service } = harness({ items });
  const all = service.listOutcomes({ days: 10 });
  assert.equal(all.window.days, 10);
  assert.equal(all.signal, 'all');
  assert.equal(all.items.length, 5);
  assert.deepEqual(all.items.map((row) => row.draftId), ['d_confirmed', 'd_proxy', 'd_obs', 'd_unconfirmed', 'd_unused']);
  for (const row of all.items) {
    assert.ok(SIGNALS.includes(row.signal));
    assert.ok(['draftId', 'platform', 'storeName', 'buyer', 'intent', 'intentLabel', 'eventAt', 'signal', 'kind', 'confidence', 'similarity', 'lengthBefore', 'lengthAfter', 'tags', 'removed', 'added', 'generatedSnippet', 'finalSnippet'].every((key) => key in row));
    assert.ok(row.generatedSnippet.length <= 160);
    assert.ok(row.finalSnippet.length <= 160);
  }
  assert.equal(all.items.find((row) => row.draftId === 'd_proxy').signal, 'proxy');
  assert.equal(all.items.find((row) => row.draftId === 'd_obs').signal, 'observedEdit');
  assert.equal(all.items.find((row) => row.draftId === 'd_unconfirmed').signal, 'unconfirmed');
  assert.equal(all.items.find((row) => row.draftId === 'd_unused').signal, 'unused');

  assert.equal(service.listOutcomes({ days: 10, signal: 'confirmed' }).items.length, 1);
  assert.equal(service.listOutcomes({ days: 10, signal: 'proxy' }).items.length, 1);
  assert.equal(service.listOutcomes({ days: 10, limit: 2 }).items.length, 2);
  assert.equal(service.listOutcomes({ days: 1 }).items.length, 0, '1 天窗口里没有样本');
});

test('getProfile：规则给界面裁剪版（from/to ≤240）、带 caps 与 applyMode', () => {
  const longParagraph = 'This is a very long paragraph used to test the profile UI trimming behaviour. '.repeat(6);
  const rule = {
    id: 'lr_long',
    scope: 'intent:refund',
    kind: 'replace',
    from: longParagraph,
    to: longParagraph,
    support: 3,
    strongSupport: 3,
    distinct: 2,
    strongDistinct: 2,
    confidence: confidenceOf(3),
    status: 'active',
    origin: 'auto',
  };
  const { service } = harness();
  service.profileStore.save({ version: 1, profileVersion: 0, rules: [rule] });
  const profile = service.getProfile();
  assert.equal(profile.applyMode, 'safe');
  assert.equal(profile.caps.activeRules, LEARNING_CAPS.activeRules);
  assert.equal(profile.rules.length, 1);
  assert.ok(profile.rules[0].from.length <= 240);
  assert.ok(profile.rules[0].to.length <= 240);
  assert.equal(typeof profile.profileVersion, 'number');
});

test('审计：weekly/compact 只写计数与体积，不写正文', () => {
  const { service, audit } = harness({ items: confirmedBatch(2) });
  service.runWeekly({ reason: 'manual' });
  service.compact({ reason: 'manual' });
  const weekly = audit.events.find((event) => event.kind === 'learning' && event.name === 'weekly');
  const compact = audit.events.find((event) => event.kind === 'learning' && event.name === 'compact');
  assert.ok(weekly && weekly.ok === true);
  assert.ok(compact && compact.ok === true);
  const serialized = JSON.stringify(audit.events);
  assert.ok(!serialized.includes(PROMISE), '审计里不能出现正文原句');
  assert.ok(!serialized.includes(REPLACEMENT));
  assert.ok(weekly.detail.rulesAdded >= 0);
  assert.ok(typeof compact.detail.beforeBytes === 'number');
});

test('runWeekly 手动窗口：7..90 天收敛，超范围按边界处理', () => {
  const old = observedEditDraft('d_old_edit', { at: atDaysAgo(30) });
  const { service } = harness({ items: [old, observedEditDraft('d_recent', { at: atDaysAgo(1) })] });
  const wide = service.runWeekly({ reason: 'manual', windowDays: 90 });
  assert.equal(wide.sample.total, 2);
  const narrow = service.runWeekly({ reason: 'manual', windowDays: 7 });
  assert.equal(narrow.sample.total, 1);
  const clampedLow = service.runWeekly({ reason: 'manual', windowDays: 1 });
  assert.equal(clampedLow.window.days, 7, '手动窗口下限 7 天');
  const clampedHigh = service.runWeekly({ reason: 'manual', windowDays: 500 });
  assert.equal(clampedHigh.window.days, 90, '手动窗口上限 90 天');
});
