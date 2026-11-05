/**
 * 亚马逊「按周复盘采集」能力单测（v0.19.0 T1）。
 *
 * 设计原则：
 *   1) 不联网、不开浏览器 —— 紫鸟客户端全是假的，page exec 的返回信封与
 *      lib/ziniao.js 的 unwrapExec 完全同形，测的是真实解析/翻页/重试逻辑；
 *   2) 页面脚本本身在真机上校准过（2026-11-03，见 REVIEW_INFO.note），这里只喂校准
 *      时观测到的真实 DOM 文案（zh-TW 日期、received/sent-message-component 等）；
 *   3) 只读是硬约束：最后一条测试直接审计所有页面脚本与调用序列，不允许出现发送/
 *      归档/删除/输入框动作。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REVIEW_INFO,
  REVIEW_INBOX_URL,
  REVIEW_LIST_BUDGET_MS,
  REVIEW_LIST_SCRIPT,
  REVIEW_LOAD_MORE_SCRIPT,
  REVIEW_LOAD_MORE_ROUNDS,
  REVIEW_MAX_PAGES,
  REVIEW_MESSAGE_CAP,
  REVIEW_NEXT_PAGE_SCRIPT,
  REVIEW_PAGE_SCRIPT,
  REVIEW_PREVIOUS_PAGE_SCRIPT,
  REVIEW_THREAD_SCRIPT,
  createAmazonAdapter,
  parseInboxDate,
  parseMessageDate,
  reviewClickRowScript,
} from '../lib/platforms/amazon.js';

const silent = { warn: () => {}, info: () => {} };
const NOW = new Date('2026-11-03T08:00:00.000Z');
const STORE = { storeId: '27132513565248', storeName: 'Amazon-FUSOU-管理员' };
const WINDOW = { from: '2026-10-26', to: '2026-11-01' };
const THREAD_URL = 'https://sellercentral.amazon.com/messaging/inbox-v3?cc=5c7f02ce-e04a-41a5-8e90-b0e4380b1dc8&fi=all';

/** 假店铺清单：亚马逊有效店 / 非亚马逊店 / 名字带停用的亚马逊店。 */
const STORE_LIST = {
  items: [
    { storeId: '27132513565248', storeName: 'Amazon-FUSOU-管理员', platformName: '亚马逊-美国' },
    { storeId: '27800343767219', storeName: 'Walmart-Cozynome-管理员', platformName: '沃尔玛-全球' },
    { storeId: '27000000000001', storeName: 'Amazon-FUSOU-停用', platformName: '亚马逊-美国' },
  ],
};

/** page exec 成功信封（与 lib/ziniao.js 的 unwrapExec 同形）。 */
function execValue(value) {
  const result = typeof value === 'string' ? value : JSON.stringify(value);
  return {
    ok: true,
    data: { data: { exceptionDetails: null, result, targetId: 'target-test' }, ok: true, storeId: STORE.storeId },
    error: null,
  };
}

/** page exec 失败信封（模拟真机上偶发的 CDP_ERROR）。 */
function execFailure(message = 'ZClaw 工具调用失败 [CDP_ERROR]: Browser automation failed') {
  return { ok: false, data: null, error: { kind: 'cli', message } };
}

/**
 * 假紫鸟客户端：page exec 按脚本内容分发，其余命令（store open / page visit /
 * page wait-element / store list）默认成功；call / callOrThrow 与真实客户端同形。
 * @param {(script: string, args: string[], calls: object[]) => object} onExec - page exec 分发。
 * @returns {{calls: object[], call: Function, callOrThrow: Function}} 客户端替身。
 */
function fakeZiniao(onExec) {
  const calls = [];
  const dispatch = async (args, opts) => {
    calls.push({ args: args.slice(), opts: opts || {} });
    const cmd = String(args[0] ?? '') + ' ' + String(args[1] ?? '');
    if (cmd === 'page exec') {
      const index = args.indexOf('--script');
      const script = index >= 0 ? String(args[index + 1] ?? '') : '';
      return onExec(script, args, calls);
    }
    if (cmd === 'store list') return { ok: true, data: STORE_LIST, error: null };
    return { ok: true, data: null, error: null };
  };
  return {
    calls,
    async call(args, opts) {
      return dispatch(args, opts);
    },
    async callOrThrow(args, opts) {
      const result = await dispatch(args, opts);
      if (!result.ok) {
        const error = new Error(String(opts?.what ?? args.join(' ')) + ' 失败：' + (result.error?.message ?? '失败'));
        error.kind = result.error?.kind ?? 'error';
        throw error;
      }
      return result.data;
    },
  };
}

/** 从一次 page exec 调用里取回脚本正文。 */
const scriptOf = (call) => {
  const index = call.args.indexOf('--script');
  return index >= 0 ? String(call.args[index + 1] ?? '') : '';
};

/** 用假客户端建一个亚马逊适配器。 */
function buildAdapter(ziniao) {
  return createAmazonAdapter({ ziniao, settings: {}, logger: silent });
}

/** 中文日期文案（列表项）：2026年11月3日。 */
function zhDate(dateKey) {
  const [year, month, day] = dateKey.split('-').map(Number);
  return year + '年' + month + '月' + day + '日';
}

/** 中文时间文案（线程消息）：2026年10月30日 下午10:33（12 小时制）。 */
function zhDateTime(dateKey, hour, minute) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const suffix = hour >= 12 ? '下午' : '上午';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  const mm = minute < 10 ? '0' + minute : String(minute);
  return year + '年' + month + '月' + day + '日 ' + suffix + hour12 + ':' + mm;
}

/** 列表行 payload。 */
function listItem(dateKey, index) {
  return {
    index,
    buyer: 'buyer-' + index,
    date: zhDate(dateKey),
    country: 'US',
    subject: 'Inquiry from Amazon customer buyer-' + index,
    orderId: '123-4567890-123456' + (index % 10),
    badge: index === 0 ? 'case-status-badge OPEN' : '',
    active: index === 0,
  };
}

/** 一页列表 payload。 */
function listPayload(page, dateKeys, hasNext = true) {
  return {
    ok: true,
    url: 'https://sellercentral.amazon.com/messaging/inbox-v3?fi=all',
    page,
    hasNext,
    count: dateKeys.length,
    items: dateKeys.map((key, index) => listItem(key, index)),
  };
}

/** 线程消息 payload。 */
function threadMessage(dir, dateKey, hour = 9, minute = 0, body = 'message body') {
  return { dir, dateRaw: zhDateTime(dateKey, hour, minute), body, hasAttachment: false, cls: 'message-component ' + dir + '-message-component' };
}

/** 线程 payload（默认一条 in + 一条 out，覆盖窗口内）。 */
function threadPayload(overrides = {}) {
  return {
    ok: true,
    url: THREAD_URL,
    buyer: 'cain',
    country: 'US',
    topic: '产品详情常见问题',
    orderId: '123-4567890-1234567',
    badge: 'case-status-badge OPEN',
    messages: [
      threadMessage('in', '2026-10-30', 22, 33, 'The glass is broken, please send a replacement.'),
      threadMessage('out', '2026-10-31', 9, 40, 'Sorry about that, we will send a replacement part.'),
    ],
    messageCount: 2,
    hasLoadMore: false,
    ...overrides,
  };
}

/** 读列表用的假环境：pages 是「逐页的列表 payload」，翻页时页码与列表一起前进。 */
function makeListFixture(pages, options = {}) {
  const state = { page: 1, listIndex: 0 };
  const ziniao = fakeZiniao((script) => {
    if (script === 'location.href') return execValue('https://sellercentral.amazon.com/messaging/inbox-v3?fi=all');
    if (script === REVIEW_PAGE_SCRIPT) {
      return execValue({ ok: true, url: 'https://sellercentral.amazon.com/messaging/inbox-v3?fi=all', page: state.page, hasNext: true, count: 10, hasList: true });
    }
    if (script === REVIEW_LIST_SCRIPT) {
      const payload = pages[state.listIndex] ?? pages[pages.length - 1];
      if (typeof options.onList === 'function') options.onList(payload.page, state);
      return execValue(payload);
    }
    if (script === REVIEW_NEXT_PAGE_SCRIPT) {
      state.page += 1;
      state.listIndex += 1;
      return execValue({ ok: true });
    }
    if (script === REVIEW_PREVIOUS_PAGE_SCRIPT) {
      state.page = Math.max(1, state.page - 1);
      state.listIndex = Math.max(0, state.listIndex - 1);
      return execValue({ ok: true });
    }
    throw new Error('未预期的页面脚本：' + script.slice(0, 80));
  });
  return { ziniao, state };
}

/** 读会话用的假环境：列表 + 线程按顺序返回，翻页时页码前进。 */
function makeReadFixture(options = {}) {
  const state = { page: 1, listIndex: 0, threadIndex: 0 };
  const href = typeof options.href === 'string' ? options.href : 'https://sellercentral.amazon.com/messaging/inbox-v3?fi=all';
  const listPages = Array.isArray(options.listPages) && options.listPages.length > 0
    ? options.listPages
    : [listPayload(1, ['2026-10-28', '2026-10-27'])];
  const threads = Array.isArray(options.threads) && options.threads.length > 0 ? options.threads : [threadPayload()];
  const ziniao = fakeZiniao((script) => {
    if (script === 'location.href') return execValue(href);
    if (script === REVIEW_PAGE_SCRIPT) {
      return execValue({ ok: true, url: 'https://sellercentral.amazon.com/messaging/inbox-v3?fi=all', page: state.page, hasNext: true, count: 10, hasList: true });
    }
    if (script === REVIEW_LIST_SCRIPT) {
      const payload = listPages[state.listIndex] ?? listPages[listPages.length - 1];
      return execValue(payload);
    }
    if (script === REVIEW_NEXT_PAGE_SCRIPT) {
      state.page += 1;
      state.listIndex += 1;
      return execValue({ ok: true });
    }
    if (script === REVIEW_PREVIOUS_PAGE_SCRIPT) {
      state.page = Math.max(1, state.page - 1);
      state.listIndex = Math.max(0, state.listIndex - 1);
      return execValue({ ok: true });
    }
    if (script === REVIEW_THREAD_SCRIPT) {
      const entry = threads[Math.min(state.threadIndex, threads.length - 1)];
      state.threadIndex += 1;
      if (typeof entry === 'function') return entry();
      return execValue(entry);
    }
    if (script === REVIEW_LOAD_MORE_SCRIPT) return execValue({ ok: true, label: '載入更多' });
    if (script.indexOf('case-list-item:nth-child(') >= 0) {
      return execValue({ ok: true, orderId: '123-4567890-1234567', buyer: 'cain' });
    }
    throw new Error('未预期的页面脚本：' + script.slice(0, 80));
  });
  return { ziniao, state };
}

/** 读会话的 item（带窗口，读之前会先 prepare）。 */
function readItem(extra = {}) {
  return {
    page: 1,
    index: 1,
    buyer: 'cain',
    orderId: '123-4567890-1234567',
    subject: 'Inquiry from Amazon customer cain',
    windowFrom: WINDOW.from,
    windowTo: WINDOW.to,
    ...extra,
  };
}

/** 统计某个脚本被执行了几次。 */
function countScript(calls, script) {
  return calls.filter((call) => (call.args[0] === 'page' && call.args[1] === 'exec' && scriptOf(call) === script)).length;
}

/* ── 日期解析 ─────────────────────────────────────────────────────────── */

test('parseInboxDate：zh-TW 列表日期与线程时间（12 小时制上午/下午）', () => {
  const listDate = parseInboxDate('2026年11月3日', NOW);
  assert.deepEqual(listDate, { raw: '2026年11月3日', dateKey: '2026-11-03', iso: '2026-11-03T00:00:00.000Z' });

  const afternoon = parseMessageDate('2026年10月30日 下午10:33', NOW);
  assert.equal(afternoon.dateKey, '2026-10-30');
  assert.equal(afternoon.iso, '2026-10-30T22:33:00.000Z', '下午 10 点要换成 22 点');
  assert.equal(afternoon.raw, '2026年10月30日 下午10:33', '原文要保留在 raw 里');

  const morning = parseInboxDate('2026年11月1日 上午2:33', NOW);
  assert.equal(morning.iso, '2026-11-01T02:33:00.000Z');

  // 12 点边界：下午12:05 = 12:05，上午12:05 = 00:05
  assert.equal(parseInboxDate('2026年10月30日 下午12:05', NOW).iso, '2026-10-30T12:05:00.000Z');
  assert.equal(parseInboxDate('2026年10月30日 上午12:05', NOW).iso, '2026-10-30T00:05:00.000Z');
});

test('parseInboxDate：英文形态与纯 ISO 形态', () => {
  assert.equal(parseInboxDate('Nov 3, 2026', NOW).dateKey, '2026-11-03');
  assert.equal(parseInboxDate('Oct 30, 2026 10:33 PM', NOW).iso, '2026-10-30T22:33:00.000Z');
  assert.equal(parseInboxDate('October 28, 2026 3:12 PM', NOW).iso, '2026-10-28T15:12:00.000Z');
  assert.equal(parseInboxDate('Oct 30, 2026 12:05 AM', NOW).iso, '2026-10-30T00:05:00.000Z');
  assert.equal(parseInboxDate('2026-10-28', NOW).dateKey, '2026-10-28');
  assert.equal(parseInboxDate('2026-10-28T10:33:00Z', NOW).dateKey, '2026-10-28');
});

test('parseInboxDate：无年份日期按 now 推断年份（跨年回退一年）', () => {
  assert.equal(parseInboxDate('10月31日', NOW).dateKey, '2026-10-31');
  assert.equal(parseInboxDate('Oct 31', NOW).dateKey, '2026-10-31');
  assert.equal(parseInboxDate('Jan 2', NOW).dateKey, '2026-01-02', '1 月初肯定是今年，不是去年');
  assert.equal(parseInboxDate('12月31日', NOW).dateKey, '2025-12-31', '12 月 31 日比 11 月晚，属于去年');
  // 相对日期兜底
  assert.equal(parseInboxDate('今天', NOW).dateKey, '2026-11-03');
  assert.equal(parseInboxDate('昨天', NOW).dateKey, '2026-11-02');
});

test('parseInboxDate：坏输入一律返回 null，不抛异常', () => {
  for (const bad of ['', '   ', 'garbage', '2026年2月30日', '2026-13-01', '第 3 条消息', null, undefined]) {
    assert.equal(parseInboxDate(bad, NOW), null, '应返回 null：' + String(bad));
  }
  assert.equal(parseInboxDate('Not a date', new Date('invalid')), null, 'now 非法也不能抛');
});

/* ── review 能力声明 ──────────────────────────────────────────────────── */

test('review 能力声明：supported/verified 为真，note 写明校准结论与深链限制', () => {
  const adapter = buildAdapter(fakeZiniao(() => execValue({ ok: true })));
  assert.equal(adapter.review.supported, true);
  assert.equal(adapter.review.verified, true);
  assert.equal(typeof adapter.review.note, 'string');
  assert.ok(adapter.review.note.length > 20);
  assert.match(adapter.review.note, /fi=all/);
  assert.match(adapter.review.note, /\?cc=/, 'note 必须写明 ?cc= 深链的限制');
  assert.match(adapter.review.note, /載入更多/);
  assert.equal(REVIEW_INBOX_URL, 'https://sellercentral.amazon.com/messaging/inbox-v3?fi=all');
  assert.equal(typeof adapter.listReviewSources, 'function');
  assert.equal(typeof adapter.prepareReviewSource, 'function');
  assert.equal(typeof adapter.listReviewConversations, 'function');
  assert.equal(typeof adapter.readReviewConversation, 'function');
});

test('listReviewSources：复用 listStores，非亚马逊店与停用店都被过滤', async () => {
  const adapter = buildAdapter(fakeZiniao(() => execValue({ ok: true })));
  const stores = await adapter.listReviewSources();
  assert.deepEqual(stores.map((store) => store.storeId), ['27132513565248']);
});

/* ── 列表翻页与窗口过滤 ───────────────────────────────────────────────── */

test('listReviewConversations：本页最后一条早于 from 就停止翻页，且只留窗口内条目', async () => {
  const page1 = listPayload(1, [
    '2026-11-03', '2026-11-02', '2026-11-01', '2026-10-31', '2026-10-31',
    '2026-10-30', '2026-10-30', '2026-10-29', '2026-10-29', '2026-10-28',
  ]);
  const { ziniao } = makeListFixture([page1, listPayload(2, ['2026-10-27'])]);
  const adapter = buildAdapter(ziniao);

  const listed = await adapter.listReviewConversations(STORE, { from: '2026-10-29', to: WINDOW.to, max: 50 });
  assert.equal(listed.pages, 1, 'page1 最后一条 10-28 已早于 from=10-29，不该再翻页');
  assert.equal(countScript(ziniao.calls, REVIEW_NEXT_PAGE_SCRIPT), 0);
  assert.equal(listed.truncated, false);
  assert.equal(listed.items.length, 9, '10-28 那条早于窗口，不该收进来');
  assert.deepEqual(listed.items.map((item) => item.dateKey), [
    '2026-11-03', '2026-11-02', '2026-11-01', '2026-10-31', '2026-10-31',
    '2026-10-30', '2026-10-30', '2026-10-29', '2026-10-29',
  ]);
  assert.ok(listed.items.every((item) => item.dateKey >= '2026-10-29'));
});

test('listReviewConversations：需要第 2 页才覆盖窗口时继续翻页，翻到窗口起点后停', async () => {
  const page1 = listPayload(1, [
    '2026-11-03', '2026-11-02', '2026-11-01', '2026-10-31', '2026-10-31',
    '2026-10-30', '2026-10-30', '2026-10-29', '2026-10-29', '2026-10-28',
  ]);
  const page2 = listPayload(2, [
    '2026-10-28', '2026-10-27', '2026-10-27', '2026-10-26', '2026-10-26',
    '2026-10-25', '2026-10-24', '2026-10-22', '2026-10-21', '2026-10-20',
  ]);
  const { ziniao } = makeListFixture([page1, page2]);
  const adapter = buildAdapter(ziniao);

  const listed = await adapter.listReviewConversations(STORE, { from: WINDOW.from, to: WINDOW.to, max: 50 });
  assert.equal(listed.pages, 2);
  assert.equal(countScript(ziniao.calls, REVIEW_NEXT_PAGE_SCRIPT), 1);
  assert.equal(listed.truncated, false);
  // page1 的 10 条 + page2 里 >= 10-26 的 5 条
  assert.equal(listed.items.length, 15);
  assert.equal(listed.items.filter((item) => item.page === 2).length, 5);
  assert.ok(listed.items.every((item) => item.dateKey >= WINDOW.from));
});

test('listReviewConversations：最后活动日晚于 to 的会话仍然作为候选（窗口内可能有我方回复）', async () => {
  const page1 = listPayload(1, ['2026-11-03', '2026-11-02', '2026-10-28'], false);
  const { ziniao } = makeListFixture([page1]);
  const adapter = buildAdapter(ziniao);
  const listed = await adapter.listReviewConversations(STORE, { from: WINDOW.from, to: '2026-10-30', max: 50 });
  assert.equal(listed.items.length, 3, 'to 之后的会话要在候选里，读 thread 才能判断窗口内回复');
  assert.equal(listed.pages, 1);
});

test('listReviewConversations：maxPerStore 截断时 truncated=true', async () => {
  const page1 = listPayload(1, ['2026-10-28', '2026-10-28', '2026-10-28', '2026-10-28'], true);
  const { ziniao } = makeListFixture([page1]);
  const adapter = buildAdapter(ziniao);
  const listed = await adapter.listReviewConversations(STORE, { from: WINDOW.from, to: WINDOW.to, max: 3 });
  assert.equal(listed.items.length, 3);
  assert.equal(listed.truncated, true);
  assert.equal(countScript(ziniao.calls, REVIEW_NEXT_PAGE_SCRIPT), 0);
});

test('listReviewConversations：20 页上限保护（不会无限翻页）', async () => {
  const pages = [];
  for (let index = 1; index <= REVIEW_MAX_PAGES + 5; index += 1) {
    const dateKeys = [];
    for (let row = 0; row < 10; row += 1) dateKeys.push('2026-10-28');
    pages.push(listPayload(index, dateKeys, true));
  }
  const { ziniao } = makeListFixture(pages);
  const adapter = buildAdapter(ziniao);
  const listed = await adapter.listReviewConversations(STORE, { from: WINDOW.from, to: WINDOW.to, max: 200 });
  assert.equal(listed.pages, REVIEW_MAX_PAGES, '最多只翻 20 页');
  assert.equal(listed.items.length, 200, '20 页 × 10 条 = 200 条，正好触到全局/每店上限');
  assert.equal(listed.truncated, true);
});

test('listReviewConversations：列表阶段 60 秒预算超时后截断并停止（不拖死整次复盘）', async () => {
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  try {
    const page1 = listPayload(1, ['2026-10-28', '2026-10-28', '2026-10-28'], true);
    const { ziniao } = makeListFixture([page1], {
      onList: () => {
        offset = REVIEW_LIST_BUDGET_MS + 1000; // 读完第一页就把时钟拨过预算
      },
    });
    const adapter = buildAdapter(ziniao);
    const listed = await adapter.listReviewConversations(STORE, { from: WINDOW.from, to: WINDOW.to, max: 50 });
    assert.equal(listed.pages, 1);
    assert.equal(listed.truncated, true, '超时后必须如实标记 truncated');
    assert.equal(countScript(ziniao.calls, REVIEW_NEXT_PAGE_SCRIPT), 0);
  } finally {
    Date.now = realNow;
  }
});

/* ── 会话读取：线程规范化 / 载入更多 / 重试 ────────────────────────────── */

test('readReviewConversation：点开列表行并规范化线程（方向、时间、正文）', async () => {
  const { ziniao } = makeReadFixture({ threads: [threadPayload()] });
  const adapter = buildAdapter(ziniao);
  const thread = await adapter.readReviewConversation(STORE, readItem());

  assert.equal(thread.buyer, 'cain');
  assert.equal(thread.caseId, '5c7f02ce-e04a-41a5-8e90-b0e4380b1dc8', 'caseId 从打开后的 URL 里取');
  assert.equal(thread.orderId, '123-4567890-1234567');
  assert.equal(thread.messages.length, 2);
  assert.deepEqual(thread.messages.map((message) => message.dir), ['in', 'out']);
  assert.deepEqual(thread.messages.map((message) => message.dateKey), ['2026-10-30', '2026-10-31']);
  assert.equal(thread.messages[0].date, '2026-10-30T22:33:00.000Z');
  assert.equal(thread.messages[0].dateRaw, '2026年10月30日 下午10:33');
  assert.equal(thread.loadMoreRounds, 0, 'hasLoadMore=false 时不该点加载更多');

  // 必须点的是「第 2 行」（index=1）且是脚本 click，不是紫鸟 page click。
  const rowClick = ziniao.calls.find((call) => scriptOf(call).indexOf('case-list-item:nth-child(2)') >= 0);
  assert.ok(rowClick, '要按 nth-child(2) 点开第 2 行');
  assert.ok(scriptOf(rowClick).indexOf('el.click()') >= 0);
  assert.ok(scriptOf(rowClick).indexOf('scrollIntoView') >= 0);
  assert.equal(ziniao.calls.some((call) => call.args[0] === 'page' && call.args[1] === 'click'), false);
  assert.equal(ziniao.calls.some((call) => call.args[0] === 'page' && call.args[1] === 'input'), false);
});

test('readReviewConversation：线程方向未知的消息保留 unknown（由编排器丢弃）', async () => {
  const payload = threadPayload({
    messages: [
      threadMessage('in', '2026-10-30', 10, 0, 'buyer message'),
      threadMessage('out', '2026-10-31', 11, 0, 'our reply'),
      { dir: 'weird', dateRaw: '2026-10-31', body: '系统消息', hasAttachment: false, cls: 'message-component' },
      { dir: 'in', dateRaw: '2026-10-31', body: '   ', hasAttachment: false, cls: 'message-component' },
    ],
  });
  const { ziniao } = makeReadFixture({ threads: [payload] });
  const adapter = buildAdapter(ziniao);
  const thread = await adapter.readReviewConversation(STORE, readItem());
  assert.deepEqual(thread.messages.map((message) => message.dir), ['in', 'out', 'unknown']);
  assert.equal(thread.messages.length, 3, '空正文消息要丢掉');
});

test('readReviewConversation：初始 10 条没覆盖窗口起点时点「載入更多」再读', async () => {
  const recent = [];
  for (let index = 0; index < 10; index += 1) recent.push(threadMessage(index % 2 === 0 ? 'in' : 'out', '2026-10-29', 9, index, 'message ' + index));
  const withOlder = [
    threadMessage('in', '2026-10-24', 8, 0, 'older buyer message'),
    ...recent,
  ];
  const { ziniao, state } = makeReadFixture({
    threads: [
      threadPayload({ messages: recent, hasLoadMore: true }),
      threadPayload({ messages: withOlder, hasLoadMore: true }),
    ],
  });
  const adapter = buildAdapter(ziniao);
  const thread = await adapter.readReviewConversation(STORE, readItem());

  assert.equal(countScript(ziniao.calls, REVIEW_LOAD_MORE_SCRIPT), 1, '窗口起点更早时应点一次加载更多');
  assert.equal(state.threadIndex, 2, '加载更多之后要重读线程');
  assert.equal(thread.loadMoreRounds, 1);
  assert.equal(thread.messages.length, 11);
  assert.equal(thread.messages[0].dateKey, '2026-10-24', '更早的消息应出现在前面');
  assert.ok(thread.messages.length <= REVIEW_MESSAGE_CAP);
});

test('readReviewConversation：已加载的最早消息早于 from 就不再点加载更多', async () => {
  const messages = [
    threadMessage('in', '2026-10-20', 9, 0, 'old'),
    threadMessage('out', '2026-10-21', 9, 0, 'old reply'),
  ];
  const { ziniao } = makeReadFixture({ threads: [threadPayload({ messages, hasLoadMore: true })] });
  const adapter = buildAdapter(ziniao);
  const thread = await adapter.readReviewConversation(STORE, readItem());
  assert.equal(countScript(ziniao.calls, REVIEW_LOAD_MORE_SCRIPT), 0);
  assert.equal(thread.loadMoreRounds, 0);
});

test('readReviewConversation：item 在第 2 页时先翻页再点行', async () => {
  const longPage1 = listPayload(1, ['2026-10-30', '2026-10-30', '2026-10-29', '2026-10-29', '2026-10-28']);
  const page2 = listPayload(2, ['2026-10-28', '2026-10-27', '2026-10-27', '2026-10-26', '2026-10-26']);
  const { ziniao } = makeReadFixture({ listPages: [longPage1, page2], threads: [threadPayload()] });
  const adapter = buildAdapter(ziniao);
  const thread = await adapter.readReviewConversation(STORE, readItem({ page: 2, index: 0 }));

  const nextIndex = ziniao.calls.findIndex((call) => scriptOf(call) === REVIEW_NEXT_PAGE_SCRIPT);
  const rowIndex = ziniao.calls.findIndex((call) => scriptOf(call).indexOf('case-list-item:nth-child(1)') >= 0);
  assert.ok(nextIndex >= 0, '要先翻到第 2 页');
  assert.ok(rowIndex > nextIndex, '翻页必须发生在点行之前');
  assert.equal(thread.page, 2);
  assert.equal(thread.buyer, 'cain');
});

test('readReviewConversation：SPA 滞后读到别的买家时会重读，直到买家匹配', async () => {
  const { ziniao, state } = makeReadFixture({
    threads: [threadPayload({ buyer: 'jen' }), threadPayload()],
  });
  const adapter = buildAdapter(ziniao);
  const thread = await adapter.readReviewConversation(STORE, readItem());
  assert.equal(thread.buyer, 'cain');
  assert.equal(state.threadIndex, 2, '第一次买家不匹配，应重读一次');
});

test('readReviewConversation：page exec 偶发 CDP_ERROR 时重试一次就能恢复', async () => {
  const { ziniao, state } = makeReadFixture({
    threads: [() => execFailure(), threadPayload()],
  });
  const adapter = buildAdapter(ziniao);
  const thread = await adapter.readReviewConversation(STORE, readItem());
  assert.equal(thread.messageCount, 2);
  assert.equal(countScript(ziniao.calls, REVIEW_THREAD_SCRIPT), 2, '第一次 CDP_ERROR、第二次成功');
  assert.equal(state.threadIndex, 2);
});

test('readReviewConversation：单条会话读失败只抛本条的错，适配器仍然可用', async () => {
  // 前 3 次（本条的 3 次重试）都读不到会话视图，让这一条彻底失败；之后恢复正常。
  const failing = { ok: false, reason: 'no-view' };
  const { ziniao } = makeReadFixture({
    threads: [failing, failing, failing, threadPayload()],
  });
  const adapter = buildAdapter(ziniao);
  await assert.rejects(
    () => adapter.readReviewConversation(STORE, readItem()),
    (error) => error.kind === 'page' && /读取会话正文失败/.test(error.message),
  );
  // 下一条还能正常读：失败不会把适配器状态弄坏（编排器据此计入 skipped）。
  const thread = await adapter.readReviewConversation(STORE, readItem());
  assert.equal(thread.messageCount, 2);
});

test('prepareReviewSource：被弹回登录页时报 kind=auth，而不是含糊的「列表没加载」', async () => {
  const { ziniao } = makeReadFixture({
    href: 'https://sellercentral.amazon.com/ap/signin?clientContext=test',
  });
  const adapter = buildAdapter(ziniao);
  await assert.rejects(
    () => adapter.prepareReviewSource(STORE, WINDOW),
    (error) => error.kind === 'auth' && /未登录/.test(error.message),
  );
});

/* ── 只读硬约束 ───────────────────────────────────────────────────────── */

test('页面脚本里不存在发送/归档/删除动作，只允许翻页、点行、加载更多', () => {
  const scripts = {
    REVIEW_LIST_SCRIPT,
    REVIEW_PAGE_SCRIPT,
    REVIEW_THREAD_SCRIPT,
    REVIEW_NEXT_PAGE_SCRIPT,
    REVIEW_PREVIOUS_PAGE_SCRIPT,
    REVIEW_LOAD_MORE_SCRIPT,
    rowClick: reviewClickRowScript(3),
  };
  for (const [name, script] of Object.entries(scripts)) {
    assert.equal(/发送|傳送|归档|歸檔|封存|删除|刪除|archive|delete|trash|send/i.test(script), false, name + ' 里不该出现写操作');
    assert.equal(script.indexOf('fake-kat-textarea') >= 0, false, name + ' 不该碰回复输入框');
    assert.equal(script.indexOf('select-original-experience-button') >= 0, false, name + ' 不该碰「填写留言」按钮');
  }
  const click = reviewClickRowScript(2);
  assert.ok(click.indexOf('el.click()') >= 0, '点行必须用脚本 click');
  assert.ok(click.indexOf('case-list-item:nth-child(3)') >= 0, '点的是第 3 行');
  assert.ok(click.indexOf('scrollIntoView') >= 0, '点之前先滚进可视区');
});

test('全程调用审计：只出现只读页面脚本，没有 page click / input / upload', async () => {
  const { ziniao } = makeReadFixture({ threads: [threadPayload()] });
  const adapter = buildAdapter(ziniao);
  await adapter.listReviewConversations(STORE, { from: WINDOW.from, to: WINDOW.to, max: 20 });
  await adapter.readReviewConversation(STORE, readItem());

  const allowedScripts = new Set([
    'location.href',
    REVIEW_PAGE_SCRIPT,
    REVIEW_LIST_SCRIPT,
    REVIEW_NEXT_PAGE_SCRIPT,
    REVIEW_PREVIOUS_PAGE_SCRIPT,
    REVIEW_THREAD_SCRIPT,
    REVIEW_LOAD_MORE_SCRIPT,
    reviewClickRowScript(0),
    reviewClickRowScript(1),
  ]);
  for (const call of ziniao.calls) {
    const command = String(call.args[1] ?? '');
    assert.equal(command === 'click' || command === 'input' || command === 'upload', false, '只读采集不能用 ' + command);
    if (call.args[0] === 'page' && command === 'exec') {
      assert.ok(allowedScripts.has(scriptOf(call)), '出现未授权的页面脚本：' + scriptOf(call).slice(0, 60));
    }
  }
  // 页面脚本执行后不能没有任何只读约束被打破（这里再确认一次没有被吞掉的发送动作）
  const flat = ziniao.calls.map((call) => call.args.join(' ')).join('\n');
  assert.equal(/发送|傳送|archive|delete|trash|send/i.test(flat), false);
});
