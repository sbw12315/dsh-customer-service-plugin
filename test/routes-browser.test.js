import assert from 'node:assert/strict';
import test from 'node:test';
import { ROUTES, matchPath, matchRoute } from '../lib/index.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../lib/settings.js';

const silent = { warn: () => {}, info: () => {} };

/** 造一个只含路由用到的字段的 runtime。 */
function fakeRuntime() {
  const calls = [];
  const learning = {
    getStyle() {
      calls.push(['getStyle']);
      return { style: { version: 1, global: { replies: 3 } }, guidanceSample: { version: 1 } };
    },
    browserStatus() {
      calls.push(['browserStatus']);
      return { running: false, run: { runId: 'rb_1' } };
    },
    async runBrowserReview(opts) {
      calls.push(['runBrowserReview', opts]);
      return { run: { runId: 'rb_1', status: 'ok' }, style: null, report: null, status: {} };
    },
    cancelBrowserReview() {
      calls.push(['cancelBrowserReview']);
      return true;
    },
    snapshot() {
      return { enabled: true, running: false, browser: {}, style: null, deepDraft: { mode: 'off', available: false } };
    },
  };
  const runtime = {
    prefix: '/cs',
    dataDir: '/tmp/cs-test',
    file: '/tmp/cs-test/settings.json',
    settings: normalizeSettings(DEFAULT_SETTINGS),
    learning,
    audit: { append: () => {} },
    calls,
  };
  return runtime;
}

/** 调一条路由的 handler。 */
async function callRoute(method, path, runtime, context = {}) {
  const matched = matchRoute(method, path, ROUTES);
  assert.ok(matched, `没有这条路由：${method} ${path}`);
  return matched.route.handler(runtime, {
    params: matched.params ?? {},
    query: new URLSearchParams(),
    ...context,
  });
}

test('v0.19.0 路由：口吻记忆与浏览器复盘四条都在路由表里', () => {
  const found = ROUTES.map((route) => `${route.method} ${route.path}`);
  for (const expected of [
    'GET /learning/style',
    'GET /learning/browser/status',
    'POST /learning/browser/run',
    'POST /learning/browser/cancel',
  ]) {
    assert.ok(found.includes(expected), '缺少路由 ' + expected);
  }
  // matchPath(pattern, routePath)：命中返回 params 对象，不命中返回 null
  assert.ok(matchPath('/learning/browser/run', '/learning/browser/run'));
  assert.equal(matchPath('/learning/browser/run', '/learning/browser/cancel'), null);
});

test('GET /learning/style：转发 learning.getStyle 并解信封', async () => {
  const runtime = fakeRuntime();
  const result = await callRoute('GET', '/learning/style', runtime);
  assert.equal(result.data.style.version, 1);
  assert.deepEqual(runtime.calls, [['getStyle']]);
});

test('GET /learning/browser/status：空闲时也能返回上次摘要', async () => {
  const runtime = fakeRuntime();
  const result = await callRoute('GET', '/learning/browser/status', runtime);
  assert.equal(result.data.running, false);
  assert.equal(result.data.run.runId, 'rb_1');
});

test('POST /learning/browser/run：把平台/周/窗口参数原样交给服务层', async () => {
  const runtime = fakeRuntime();
  const body = {
    platforms: ['amazon'],
    week: '2026-W45',
    windowDays: 7,
    maxStores: 2,
    maxPerStore: 10,
    saveOutcomes: true,
    learnStyle: false,
    closeAfter: true,
  };
  const result = await callRoute('POST', '/learning/browser/run', runtime, { body });
  assert.equal(result.data.run.status, 'ok');
  const call = runtime.calls.find((entry) => entry[0] === 'runBrowserReview');
  assert.ok(call);
  assert.deepEqual(call[1], body);
});

test('POST /learning/browser/run：空 body 也不报错（用设置默认值）', async () => {
  const runtime = fakeRuntime();
  const result = await callRoute('POST', '/learning/browser/run', runtime, { body: undefined });
  assert.equal(result.data.run.runId, 'rb_1');
  const call = runtime.calls.find((entry) => entry[0] === 'runBrowserReview');
  assert.deepEqual(call[1], {});
});

test('POST /learning/browser/cancel：返回 cancelled 布尔', async () => {
  const runtime = fakeRuntime();
  const result = await callRoute('POST', '/learning/browser/cancel', runtime);
  assert.deepEqual(result.data, { cancelled: true });
});

test('/meta：v0.19.0 能力位与深写档位枚举都下发了', async () => {
  const runtime = fakeRuntime();
  const result = await callRoute('GET', '/meta', runtime);
  const meta = result.data;
  assert.ok(meta.capabilities.includes('learning.browser'), '旧后端没有这个能力位');
  assert.ok(meta.capabilities.includes('learning.weekly'));
  assert.deepEqual(meta.dimensions.learning.deepDraftModes, ['off', 'shadow', 'apply']);
});
