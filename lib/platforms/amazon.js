/**
 * 亚马逊（Amazon）买家消息适配器。
 *
 * 把「打开店铺 → 进买家消息收件箱 → 取需要回复的会话 → 读会话正文 → 填草稿」这一串
 * 页面动作，收敛成一组方法，巡逻引擎只调这些方法，不认识任何 CSS 选择器。
 *
 * 选择器全部来自 Amazon Seller Central 现网 DOM（新 NGS 消息中心，2026-10 实测）：
 *   .case-list-items .case-list-item           会话行（<a>，带 data-ph-capture-attribute-order-id）
 *     .case-list-item-header .buyer-name       买家名
 *     .case-list-item-header .formatted-date   日期
 *     .case-list-item-header kat-flag[country] 国家
 *     .case-list-item-body .subject            主题
 *     .case-list-item-footer .badge-text       到期文案
 *   .case-message-view .message-component      会话里的每条消息
 *     .message-body-text                       正文
 *     .case-message-view-message-date          时间
 *   kat-button[id=select-original-experience-button]  「填写留言」（自由回复入口）
 *   textarea.fake-kat-textarea                        回复输入框
 *
 * 这两个选择器的关系要说清楚：回复框在新 NGS 里**常常是默认展开的**，那时「填写留言」
 * 按钮根本不存在。所以填入时那个按钮是「有就点一下、没有就算了」，判据永远是输入框在不在。
 *
 * **硬约束：这个文件里不存在任何「发送」动作。** 草稿先落进插件自己的草稿库，再默认
 * 直接填进**可见的**紫鸟浏览器窗口里的回复框（巡逻与人工点单条都会走这条路），
 * 填完就停，绝不点发送按钮。
 *
 * **无头模式已移除**：store open 永远不加 --headless。窗口不可见的时候把文本填进回复框
 * 没有任何意义 —— 没人看得到，也没法核对。
 *
 * @module dsh-customer-service-plugin/lib/platforms/amazon
 */

import { isRetiredStore, normalizeStoreList, unwrapExec } from '../ziniao.js';
import { isChannelEnabled } from '../settings.js';

/** 平台标识（同时是 queue.channel 与草稿的 platform 字段）。 */
export const PLATFORM_ID = 'amazon';
/** 平台展示名。 */
export const PLATFORM_LABEL = '亚马逊';

/** 买家与卖家消息服务的基址。 */
export const INBOX_BASE = 'https://sellercentral.amazon.com/messaging/inbox-v3';
/** 买家与卖家消息服务收件箱；fi=responseNeeded 直接把「需要回复」筛选打开。 */
export const INBOX_URL = `${INBOX_BASE}?fi=responseNeeded`;

/**
 * 直接打开某个会话的深链。
 *
 * 比「重新进收件箱再按第 N 行点进去」稳得多：会话在列表里的位置会随新消息变化，
 * 而下标是巡逻当时那一刻的快照。草稿里存了 caseId（来自 URL 的 cc 参数），
 * 之后任何时候都能用这个链接把原会话重新打开。
 * @param {string} caseId - 会话 id。
 * @returns {string} 链接。
 */
export function conversationUrl(caseId) {
  const id = String(caseId ?? '').trim();
  if (!id) return INBOX_URL;
  return `${INBOX_BASE}?cc=${encodeURIComponent(id)}&fi=responseNeeded`;
}

/** 亚马逊登录页地址特征；命中说明这个店铺在紫鸟里是未登录状态。 */
export const SIGNIN_URL_RE = /\/ap\/signin|\/gp\/signin|\/signin|signin\.html/i;
/** 会话列表容器。 */
export const LIST_SELECTOR = '.case-list-items';
/** 会话视图容器。 */
export const THREAD_SELECTOR = '.case-message-view';
/** 会话里的单条消息；`.case-message-view` 先出现、消息后渲染，等这个才是真的读到内容。 */
export const THREAD_MESSAGES_SELECTOR = '.case-message-view-messages .message-component';
/** 「填写留言」按钮。 */
export const COMPOSER_OPEN_SELECTOR = 'kat-button[id="select-original-experience-button"]';
/** 回复输入框。 */
export const COMPOSER_INPUT_SELECTOR = 'textarea.fake-kat-textarea';

/**
 * 判断一个紫鸟店铺是不是亚马逊店。
 *
 * 紫鸟的 platformName 形如 `亚马逊-美国` / `亚马逊-欧洲`；跨语言部署时也可能直接是
 * `Amazon-*`，所以两种写法都认。
 * @param {{platformName?: string}} store - 店铺。
 * @returns {boolean} 是否亚马逊店。
 */
export function isAmazonStore(store) {
  const name = String(store?.platformName ?? '');
  return /亚马逊|amazon/i.test(name);
}

/** 取会话列表的页面脚本。 */
export const LIST_SCRIPT = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const nodes = Array.from(document.querySelectorAll('.case-list-items .case-list-item'));
  const items = nodes.map((el, index) => {
    const pick = (sel) => { const n = el.querySelector(sel); return n ? clean(n.innerText) : ''; };
    const flag = el.querySelector('.case-list-item-header kat-flag');
    const badge = el.querySelector('.case-status-badge');
    return {
      index,
      buyer: pick('.buyer-name') || pick('.case-list-item-header'),
      date: pick('.formatted-date'),
      country: flag ? (flag.getAttribute('country') || '') : '',
      subject: pick('.subject') || pick('.case-list-item-body'),
      due: pick('.badge-text') || pick('.case-list-item-footer'),
      orderId: el.getAttribute('data-ph-capture-attribute-order-id') || '',
      badge: badge ? clean(badge.className) : '',
      active: /(^|\\s)active(\\s|$)/.test(el.className),
      raw: clean(el.innerText),
    };
  });
  return JSON.stringify({ url: location.href, count: items.length, items });
})()`;

/** 取会话正文的页面脚本。 */
export const THREAD_SCRIPT = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const view = document.querySelector('.case-message-view');
  if (!view) return JSON.stringify({ ok: false, reason: 'no-view' });
  const header = view.querySelector('.case-message-view-header');
  const pickIn = (root, sel) => { const n = root && root.querySelector(sel); return n ? clean(n.innerText) : ''; };
  const messages = Array.from(view.querySelectorAll('.case-message-view-messages .message-component')).map((el) => {
    const bodyEl = el.querySelector('.message-body-text') || el.querySelector('.message-body');
    const attachments = Array.from(el.querySelectorAll('.message-attachment')).map((node) => {
      const link = node.querySelector('a[href]');
      return { name: clean(node.innerText) || '附件', path: link ? (link.getAttribute('href') || '') : '' };
    }).filter((item) => item.path);
    return {
      dir: /received-message-component/.test(el.className) ? 'in' : 'out',
      date: pickIn(el, '.case-message-view-message-date'),
      body: clean(bodyEl ? bodyEl.innerText : ''),
      hasAttachment: attachments.length > 0,
      attachments,
    };
  });
  const inbound = messages.filter((m) => m.dir === 'in');
  return JSON.stringify({
    ok: true,
    url: location.href,
    buyer: pickIn(header, '.buyer-name'),
    country: pickIn(header, '.buyer-lop-country'),
    topic: pickIn(header, '.case-topic'),
    due: pickIn(header, '.case-status-badge'),
    messages,
    lastInbound: inbound.length ? inbound[inbound.length - 1] : null,
    messageCount: messages.length,
  });
})()`;

/**
 * 「先滚进可视区，再脚本点击」的页面脚本。
 *
 * 为什么不用紫鸟CLI 的 page click：2026-10-08 在真实店铺上实测（Cozynome 店 10 条会话），
 * 它会把鼠标指令发出去、却**观察不到 DOM click 事件**，于是每一条都报
 * ELEMENT_NOT_INTERACTABLE；而同一时刻用 elementFromPoint 检查，那一行就在点上、
 * pointer-events 是 auto、可见不透明 —— 元素本身完全没问题，是那条链路不可靠。
 * 换成脚本里的 el.click()，同一条会话一次就打开了（实测 hasThread=true / messages=10）。
 *
 * scrollIntoView 也不是装饰：会话列表是可滚动的，页面顶部还有一条悬浮的 KPI 条，
 * 行落在可视区外时鼠标坐标根本不在页面上（实测第一条的 y 是 -173）。
 * @param {string} selector - CSS 选择器。
 * @returns {string} 页面脚本，返回 JSON 字符串。
 */
export function clickScript(selector) {
  return `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return JSON.stringify({ ok: false, reason: 'missing' });
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  el.click();
  return JSON.stringify({ ok: true });
})()`;
}

/**
 * Read a Seller Central message attachment through the authenticated store page.
 * Returns only JSON (base64 bytes, size, headers); the signed/path-like href and
 * bytes must stay in memory and must never be logged or persisted by callers.
 */
export function attachmentReadScript(path, maxBytes = 8 * 1024 * 1024) {
  return `(async () => {
  try {
    const response = await fetch(${JSON.stringify(String(path || ''))}, { credentials: 'include' });
    if (!response.ok) return JSON.stringify({ ok: false, reason: 'HTTP ' + response.status });
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (!buffer.length) return JSON.stringify({ ok: false, reason: 'empty' });
    if (buffer.length > ${Number(maxBytes)}) return JSON.stringify({ ok: false, reason: 'too_large', size: buffer.length });
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < buffer.length; i += chunk) binary += String.fromCharCode.apply(null, buffer.subarray(i, i + chunk));
    return JSON.stringify({
      ok: true,
      size: buffer.length,
      type: response.headers.get('content-type') || '',
      disposition: response.headers.get('content-disposition') || '',
      base64: btoa(binary),
    });
  } catch (error) {
    return JSON.stringify({ ok: false, reason: String(error && error.message || error) });
  }
})()`;
}

/**
 * 把 CLI 返回的脚本结果规范成对象。
 * @param {any} value - `unwrapExec` 的结果。
 * @returns {any|null} 对象或 null。
 */
export function asObject(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 解析「到期时间：12 分钟」这类文案，换成分钟数。
 *
 * 三种真实形态：`到期时间：12 分钟` / `到期时间：5 小时` / 英文 `Due in 2 hours`；
 * 还见过带上限文案（`已超期 3 小时`）。解析不出来返回 null —— 巡逻据此排序时
 * 把未知的排到最后，而不是当成「无期限」。
 * @param {string} text - 文案。
 * @returns {{minutes: number, overdue: boolean}|null} 结果。
 */
export function parseDueText(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return null;
  const overdue = /超期|逾期|overdue|expired/i.test(raw);
  const minutes = /(\d+)\s*分钟|(\d+)\s*min/i.exec(raw);
  if (minutes) {
    const value = Number.parseInt(minutes[1] ?? minutes[2], 10);
    return Number.isFinite(value) ? { minutes: overdue ? -value : value, overdue } : null;
  }
  const hours = /(\d+)\s*(?:小时|hour)/i.exec(raw);
  if (hours) {
    const value = Number.parseInt(hours[1], 10);
    return Number.isFinite(value) ? { minutes: (overdue ? -1 : 1) * value * 60, overdue } : null;
  }
  const days = /(\d+)\s*(?:天|day)/i.exec(raw);
  if (days) {
    const value = Number.parseInt(days[1], 10);
    return Number.isFinite(value) ? { minutes: (overdue ? -1 : 1) * value * 1440, overdue } : null;
  }
  return { minutes: null, overdue };
}

/**
 * 从会话 URL 里取 caseId（`?cc=<uuid>`）。
 * @param {string} url - 地址。
 * @returns {string} caseId，取不到返回空串。
 */
export function caseIdFromUrl(url) {
  const match = /[?&]cc=([^&]+)/.exec(String(url ?? ''));
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/* ── review：按周复盘采集（v0.19.0，2026-11-03 真机只读校准） ─────────────── */

/**
 * 复盘采集入口：`fi=all`（全部会话）。
 *
 * 为什么不用 `fi=responseNeeded`：复盘要的是「本周我方实际发出的回复」，必须在
 * 已回复 / 已解决 / 待回复的**全部**历史会话里按时间窗筛。2026-11-03 在
 * Amazon-FUSOU-管理员 店实测：fi=sent 只含「我方发过消息」的会话、fi=resolved 只含
 * 已解决会话；窗口内没有 resolved 时只看 fi=resolved 会把样本漏掉。
 *
 * @type {string}
 */
export const REVIEW_INBOX_URL = INBOX_BASE + '?fi=all';

/** 历史列表每页固定 10 条（2026-11-03 实测：翻多少页都是 10 行）。 */
export const REVIEW_PAGE_SIZE = 10;
/** 翻页上限：一页约 3~5 天，20 页足以回溯约两个月；触顶时标记 truncated。 */
export const REVIEW_MAX_PAGES = 20;
/** 列表阶段时间预算（毫秒）：超时标记 truncated，避免单店把整次复盘拖死。 */
export const REVIEW_LIST_BUDGET_MS = 60_000;
/** 「載入更多」最多再点几轮：初始 10 条 + 3 轮 × 10 = 40 条（契约 §2.1 上限）。 */
export const REVIEW_LOAD_MORE_ROUNDS = 3;
/** 单条会话消息上限（契约 §2.1）。 */
export const REVIEW_MESSAGE_CAP = 40;

/** 列表容器（与巡逻同一个选择器，复盘只读用法）。 */
export const REVIEW_LIST_SELECTOR = LIST_SELECTOR;
/** 会话行选择器。 */
export const REVIEW_ITEM_SELECTOR = LIST_SELECTOR + ' .case-list-item';
/** 分页控件容器。 */
export const REVIEW_PAGING_SELECTOR = '#cases-paging';
/** 当前页码元素。 */
export const REVIEW_CURRENT_PAGE_SELECTOR = '#cases-paging a.current-page';
/** 下一页（右箭头）元素。 */
export const REVIEW_NEXT_SELECTOR = '#cases-paging a.next-icon';
/** 上一页（左箭头）元素。 */
export const REVIEW_PREVIOUS_SELECTOR = '#cases-paging a.previous-icon';
/** 「載入更多」（线程里的更早消息）元素。 */
export const REVIEW_LOAD_MORE_SELECTOR = '.load-more-case-messages-wrapper kat-link';

/**
 * review 能力的对外声明（`lib/learning.js` 用它决定是否把这个平台放进复盘选项）。
 *
 * note 里的结论来自 2026-11-03 真机校准，界面会直接展示，所以这里只写运营看得懂、
 * 且实现依赖的事实：历史会话必须 fi=all → 翻页 → 行点击；?cc= 深链只对已加载页有效。
 * @type {{supported: boolean, verified: boolean, note: string}}
 */
export const REVIEW_INFO = Object.freeze({
  supported: true,
  verified: true,
  note:
    '真机校准 2026-11-03（只读）：历史会话必须 fi=all → #cases-paging 页码翻页 → 页内 el.click() 行点击；'
    + '?cc= 深链只对当前已加载页（page1）的会话有效，不能用来打开历史会话。'
    + '列表 10 条/页、日期为最后活动日（天粒度，zh-TW「2026年11月3日」/ 英文「Nov 3, 2026」）；'
    + '线程初始只渲染最近 10 条，点 kat-link[label="載入更多"] 每次 +10，最多 40 条；'
    + '方向判据 = received/sent-message-component。绝不点发送 / 归档 / 删除。',
});

/** 读列表 + 分页状态的页面脚本（只读）。 */
export const REVIEW_LIST_SCRIPT = `(() => {
  const clean = (s) => String(s || '').trim().split(String.fromCharCode(10)).join(' ').split(String.fromCharCode(13)).join(' ').trim();
  const pick = (el, sel) => { const n = el.querySelector(sel); return n ? clean(n.innerText) : ''; };
  const pageEl = document.querySelector('#cases-paging a.current-page');
  const pagingEl = document.querySelector('#cases-paging');
  const pageText = pageEl ? clean(pageEl.innerText) : (pagingEl ? clean(pagingEl.innerText) : '');
  const page = parseInt(pageText, 10);
  const next = document.querySelector('#cases-paging a.next-icon');
  const disabled = (el) => !!el && String(el.className || '').indexOf('disabled-link') >= 0;
  const nodes = Array.from(document.querySelectorAll('.case-list-items .case-list-item'));
  const items = nodes.map((el, index) => {
    const flag = el.querySelector('.case-list-item-header kat-flag');
    const badge = el.querySelector('.case-status-badge');
    return {
      index: index,
      buyer: pick(el, '.buyer-name') || pick(el, '.case-list-item-header'),
      date: pick(el, '.formatted-date'),
      country: flag ? (flag.getAttribute('country') || '') : '',
      subject: pick(el, '.subject') || pick(el, '.case-list-item-body'),
      orderId: el.getAttribute('data-ph-capture-attribute-order-id') || '',
      badge: badge ? clean(badge.className) : '',
      active: String(el.className || '').indexOf('active') >= 0,
    };
  });
  return JSON.stringify({
    ok: true,
    url: location.href,
    page: Number.isFinite(page) ? page : 1,
    hasNext: !!next && !disabled(next),
    count: items.length,
    items: items,
  });
})()`;

/** 读分页状态（翻页后轮询它判断页码是否真的变了）。 */
export const REVIEW_PAGE_SCRIPT = `(() => {
  const clean = (s) => String(s || '').trim().split(String.fromCharCode(10)).join(' ').trim();
  const pageEl = document.querySelector('#cases-paging a.current-page');
  const pagingEl = document.querySelector('#cases-paging');
  const pageText = pageEl ? clean(pageEl.innerText) : (pagingEl ? clean(pagingEl.innerText) : '');
  const page = parseInt(pageText, 10);
  const next = document.querySelector('#cases-paging a.next-icon');
  const disabled = (el) => !!el && String(el.className || '').indexOf('disabled-link') >= 0;
  return JSON.stringify({
    ok: true,
    url: location.href,
    page: Number.isFinite(page) ? page : 0,
    hasNext: !!next && !disabled(next),
    count: document.querySelectorAll('.case-list-items .case-list-item').length,
    hasList: !!document.querySelector('.case-list-items'),
  });
})()`;

/**
 * 读整个会话正文的页面脚本（只读）。
 *
 * 方向判据来自真机校准：`.received-message-component` = 买家（in）、
 * `.sent-message-component` = 我方（out）；class 读不出来时再往祖先 class 找，
 * 最后才用日期区域的对齐方式猜，仍失败返回 unknown（由编排器丢弃，绝不猜成 out）。
 * 正文取 `.message-body-text` 的 innerText（保留换行，口吻蒸馏需要段落结构）；
 * 附件 URL 一律不读（里面带 caseId/messageId，属于不该落盘的东西）。
 */
export const REVIEW_THREAD_SCRIPT = `(() => {
  const clean = (s) => String(s || '').trim().split(String.fromCharCode(10)).join(' ').trim();
  const pick = (root, sel) => { const n = root ? root.querySelector(sel) : null; return n ? clean(n.innerText) : ''; };
  const dirOf = (el) => {
    const cls = String(el.className || '');
    if (cls.indexOf('received-message-component') >= 0 || cls.indexOf('inbound-message') >= 0) return 'in';
    if (cls.indexOf('sent-message-component') >= 0 || cls.indexOf('outbound-message') >= 0) return 'out';
    let p = el.parentElement;
    for (let i = 0; i < 4 && p; i += 1) {
      const chain = String(p.className || '');
      if (chain.indexOf('received-message-component') >= 0 || chain.indexOf('inbound-message') >= 0) return 'in';
      if (chain.indexOf('sent-message-component') >= 0 || chain.indexOf('outbound-message') >= 0) return 'out';
      p = p.parentElement;
    }
    const dateEl = el.querySelector('.case-message-view-message-date');
    if (dateEl) {
      const align = getComputedStyle(dateEl).textAlign;
      if (align === 'right' || align === 'end') return 'out';
    }
    return 'unknown';
  };
  const bodyOf = (el) => {
    const textEl = el.querySelector('.message-body-text');
    if (textEl) return String(textEl.innerText || '');
    const bodyEl = el.querySelector('.message-body');
    if (!bodyEl) return '';
    const clone = bodyEl.cloneNode(true);
    Array.from(clone.querySelectorAll('.message-translate-label,.message-attachment,kat-divider')).forEach((n) => { n.remove(); });
    return String(clone.innerText || '');
  };
  const view = document.querySelector('.case-message-view');
  if (!view) return JSON.stringify({ ok: false, reason: 'no-view' });
  const header = view.querySelector('.case-message-view-header');
  const countryFlag = header ? header.querySelector('kat-flag[country]') : null;
  const orderEl = header ? header.querySelector('[data-ph-capture-attribute-order-id]') : null;
  const badge = header ? header.querySelector('.case-status-badge') : null;
  const messages = Array.from(view.querySelectorAll('.case-message-view-messages .message-component')).map((el) => {
    const dateEl = el.querySelector('.case-message-view-message-date');
    const attachments = Array.from(el.querySelectorAll('.message-attachment')).map((node) => {
      const link = node.querySelector('a[href]');
      return { name: clean(node.innerText) || '附件', path: link ? (link.getAttribute('href') || '') : '' };
    }).filter((item) => item.path);
    return {
      dir: dirOf(el),
      dateRaw: dateEl ? clean(dateEl.innerText) : '',
      body: bodyOf(el),
      hasAttachment: attachments.length > 0,
      attachments,
      cls: String(el.className || '').split(' ').slice(0, 4).join(' '),
    };
  });
  return JSON.stringify({
    ok: true,
    url: location.href,
    buyer: pick(header, '.buyer-name'),
    country: countryFlag ? (countryFlag.getAttribute('country') || '') : '',
    topic: pick(header, '.case-topic'),
    orderId: orderEl ? (orderEl.getAttribute('data-ph-capture-attribute-order-id') || '') : '',
    badge: badge ? clean(badge.className) : '',
    messages: messages,
    messageCount: messages.length,
    hasLoadMore: !!document.querySelector('.load-more-case-messages-wrapper kat-link'),
  });
})()`;

/** 点「下一页」（只读翻页）。 */
export const REVIEW_NEXT_PAGE_SCRIPT = `(() => {
  const el = document.querySelector('#cases-paging a.next-icon');
  if (!el) return JSON.stringify({ ok: false, reason: 'missing-next' });
  if (String(el.className || '').indexOf('disabled-link') >= 0) return JSON.stringify({ ok: false, reason: 'no-next' });
  el.scrollIntoView({ block: 'center' });
  el.click();
  return JSON.stringify({ ok: true });
})()`;

/** 点「上一页」（只读翻页；用于把 SPA 列表退回第 1 页）。 */
export const REVIEW_PREVIOUS_PAGE_SCRIPT = `(() => {
  const el = document.querySelector('#cases-paging a.previous-icon');
  if (!el) return JSON.stringify({ ok: false, reason: 'missing-previous' });
  if (String(el.className || '').indexOf('disabled-link') >= 0) return JSON.stringify({ ok: false, reason: 'no-previous' });
  el.scrollIntoView({ block: 'center' });
  el.click();
  return JSON.stringify({ ok: true });
})()`;

/** 点线程顶部的「載入更多」（只读加载更早的历史消息，每次约 +10 条）。 */
export const REVIEW_LOAD_MORE_SCRIPT = `(() => {
  const links = Array.from(document.querySelectorAll('.load-more-case-messages-wrapper kat-link'));
  const link = links.filter((n) => {
    const label = String(n.getAttribute('label') || '');
    return label.indexOf('載入') >= 0 || label.toLowerCase().indexOf('load') >= 0 || String(n.innerText || '').indexOf('載入') >= 0;
  })[0] || links[0];
  if (!link) return JSON.stringify({ ok: false, reason: 'no-load-more' });
  link.scrollIntoView({ block: 'center' });
  link.click();
  return JSON.stringify({ ok: true, label: String(link.getAttribute('label') || '') });
})()`;

/**
 * 「先滚进可视区，再脚本点击第 index 行」的页面脚本（只读：点开会话）。
 *
 * 与巡逻的 clickScript 同源：紫鸟CLI 的 page click 在这张页面上观察不到 DOM click
 * 事件（2026-10 实测 ELEMENT_NOT_INTERACTABLE），脚本里的 el.click() 才可靠。
 * 返回值带该行的 orderId / buyer，调用方可以核对「点开的是不是同一条会话」。
 * @param {number} index - 0 基行号。
 * @returns {string} 页面脚本。
 */
export function reviewClickRowScript(index) {
  const n = Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : 0;
  const selector = REVIEW_ITEM_SELECTOR + ':nth-child(' + (n + 1) + ')';
  return [
    '(() => {',
    '  const el = document.querySelector(' + JSON.stringify(selector) + ');',
    "  if (!el) return JSON.stringify({ ok: false, reason: 'missing' });",
    '  el.scrollIntoView({ block: "center", inline: "nearest" });',
    '  const orderEl = el.getAttribute("data-ph-capture-attribute-order-id") || "";',
    '  const buyerEl = el.querySelector(".buyer-name");',
    '  const buyer = buyerEl ? String(buyerEl.innerText || "").trim() : "";',
    '  el.click();',
    '  return JSON.stringify({ ok: true, orderId: orderEl, buyer: buyer, selector: ' + JSON.stringify(selector) + ' });',
    '})()',
  ].join('\n');
}

/* ── 日期解析（列表日期 / 线程时间） ──────────────────────────────────── */

/** 英文月份名 → 月份数字。 */
const REVIEW_MONTHS = Object.freeze({
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
  september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
});

/** 一天的毫秒数。 */
const REVIEW_DAY_MS = 86_400_000;

/** 两位补零。 */
const reviewPad2 = (value) => (value < 10 ? '0' + value : String(value));

/** 合法的日期键（YYYY-MM-DD）→ 返回它本身，否则空串。 */
function reviewDateKey(value) {
  const text = String(value ?? '').trim();
  return /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text) ? text : '';
}

/** 日期键加减天数（按 UTC 日历，不涉及时刻/夏令时）。 */
function reviewAddDays(dateKey, delta) {
  const time = Date.parse(String(dateKey) + 'T00:00:00Z');
  if (!Number.isFinite(time)) return '';
  return new Date(time + delta * REVIEW_DAY_MS).toISOString().slice(0, 10);
}

/** 解析 12/24 小时制的时刻；没有时刻信息返回 null。 */
function reviewParseClock(text) {
  const raw = String(text ?? '');
  const zh = /(上午|下午|中午|凌晨|晚上)[ ]*([0-9]{1,2})[ ]*[:：][ ]*([0-9]{2})/.exec(raw);
  if (zh) {
    const minute = Number(zh[3]);
    let hour = Number(zh[2]);
    if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute > 59) return null;
    if (zh[1] === '下午' || zh[1] === '晚上') hour = (hour % 12) + 12;
    else if (zh[1] === '中午') hour = hour === 12 ? 12 : (hour % 12) + 12;
    else hour = hour % 12;
    if (hour > 23) return null;
    return { hour: hour, minute: minute };
  }
  const en = /([0-9]{1,2})[ ]*:[ ]*([0-9]{2})[ ]*([AaPp]).?[Mm].?/.exec(raw);
  if (en) {
    const minute = Number(en[2]);
    let hour = Number(en[1]) % 12;
    if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute > 59) return null;
    if (en[3].toLowerCase() === 'p') hour += 12;
    return { hour: hour, minute: minute };
  }
  const h24 = /(?:^|[^0-9])([0-9]{1,2})[ ]*:[ ]*([0-9]{2})(?:[ ]*:[ ]*[0-9]{2})?(?:[^0-9]|$)/.exec(raw);
  if (h24) {
    const hour = Number(h24[1]);
    const minute = Number(h24[2]);
    if (!Number.isFinite(hour) || !Number.isFinite(minute) || hour > 23 || minute > 59) return null;
    return { hour: hour, minute: minute };
  }
  return null;
}

/** 校验并拼出结果对象；非法日期返回 null。 */
function reviewMakeDate(year, month, day, clock, raw) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null;
  const dateKey = y + '-' + reviewPad2(m) + '-' + reviewPad2(d);
  const hasClock = !!clock && Number.isFinite(clock.hour) && Number.isFinite(clock.minute);
  const iso = hasClock
    ? dateKey + 'T' + reviewPad2(clock.hour) + ':' + reviewPad2(clock.minute) + ':00.000Z'
    : dateKey + 'T00:00:00.000Z';
  return { raw: String(raw ?? ''), dateKey: dateKey, iso: iso };
}

/**
 * 解析收件箱列表里的日期文案。
 *
 * 为什么必须兼容多语言：同一个亚马逊账号，Seller Central 的界面语言决定日期形态 ——
 * 本店（2026-11-03 实测）是繁体中文，列表显示 `2026年11月3日`、线程时间显示
 * `2026年10月30日 下午10:33`；英文界面则是 `Nov 3, 2026` / `Oct 30, 2026 10:33 PM`。
 * 无年份的形态（`10月31日` / `Oct 31`）按 now 推断年份：解析结果比 now 晚一天以上
 * 就归到上一年（跨年那几天的收件箱列表就靠这条规则）。
 *
 * 只做「页面显示时间 → 日期键」的解析，不做时区换算：窗口过滤用 dateKey 字符串比较，
 * 避免服务器时区与店铺时区不一致时把边界日期算错。解析失败返回 null（坏输入不抛）。
 * @param {string} text - 页面日期文案。
 * @param {Date} [now] - 参考时刻（默认当前时刻）。
 * @returns {{raw: string, dateKey: string, iso: string}|null} 解析结果。
 */
export function parseInboxDate(text, now) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const ref = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const refKey = ref.toISOString().slice(0, 10);
  const clock = reviewParseClock(raw);
  // 相对日期（有些语言包会显示「今天/昨天」）
  if (/^(今天|today)$/i.test(raw)) return reviewMakeDate(refKey.slice(0, 4), refKey.slice(5, 7), refKey.slice(8, 10), clock, raw);
  if (/^(昨天|yesterday)$/i.test(raw)) {
    const key = reviewAddDays(refKey, -1);
    return key ? reviewMakeDate(key.slice(0, 4), key.slice(5, 7), key.slice(8, 10), clock, raw) : null;
  }
  // ISO（2026-10-28 / 2026-10-28T10:33:00Z）
  const iso = /^([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})/.exec(raw);
  if (iso) return reviewMakeDate(iso[1], iso[2], iso[3], clock, raw);
  // 中文：2026年11月3日 / 2026 年 11 月 3 日
  const zhFull = /([0-9]{4})[ ]*年[ ]*([0-9]{1,2})[ ]*月[ ]*([0-9]{1,2})[ ]*日/.exec(raw);
  if (zhFull) return reviewMakeDate(zhFull[1], zhFull[2], zhFull[3], clock, raw);
  // 中文无年份：10月31日（年份按 now 推断）
  const zhShort = /(?:^|[^0-9])([0-9]{1,2})[ ]*月[ ]*([0-9]{1,2})[ ]*日/.exec(raw);
  if (zhShort) return reviewMakeDate(reviewInferYear(zhShort[1], zhShort[2], refKey), zhShort[1], zhShort[2], clock, raw);
  // 英文全写：Oct 28, 2026 / October 28, 2026
  const enFull = /([A-Za-z]{3,9}).?[ ]+([0-9]{1,2})(?:st|nd|rd|th)?,?[ ]+([0-9]{4})/.exec(raw);
  if (enFull) {
    const month = REVIEW_MONTHS[enFull[1].toLowerCase()];
    if (!month) return null;
    return reviewMakeDate(enFull[3], month, enFull[2], clock, raw);
  }
  // 英文无年份：Oct 31 / Oct 31, 3:12 PM
  const enShort = /([A-Za-z]{3,9}).?[ ]+([0-9]{1,2})(?:st|nd|rd|th)?(?:[^0-9]|$)/.exec(raw);
  if (enShort) {
    const month = REVIEW_MONTHS[enShort[1].toLowerCase()];
    if (!month) return null;
    return reviewMakeDate(reviewInferYear(month, enShort[2], refKey), month, enShort[2], clock, raw);
  }
  return null;
}

/**
 * 无年份日期的年份推断：取参考日的年份；若结果比参考日晚一天以上，归到上一年。
 * @param {number|string} month - 月份。
 * @param {number|string} day - 日。
 * @param {string} refKey - 参考日期键。
 * @returns {number} 年份。
 */
function reviewInferYear(month, day, refKey) {
  const refYear = Number(refKey.slice(0, 4));
  const candidate = refYear + '-' + reviewPad2(Number(month)) + '-' + reviewPad2(Number(day));
  const limit = reviewAddDays(refKey, 1);
  if (limit && candidate > limit) return refYear - 1;
  return refYear;
}

/**
 * 解析线程里单条消息的时间文案（与列表日期同源解析，单独导出便于测试与调用方区分）。
 * @param {string} text - 例如 `2026年10月30日 下午10:33` / `Oct 30, 2026 10:33 PM`。
 * @param {Date} [now] - 参考时刻。
 * @returns {{raw: string, dateKey: string, iso: string}|null} 解析结果。
 */
export function parseMessageDate(text, now) {
  return parseInboxDate(text, now);
}

/** 线程正文规范化：统一换行、去行尾空白、连续空行压成一行；保留段落结构（口吻蒸馏要用）。 */
export function normalizeReviewBody(value) {
  const text = String(value ?? '').split('\r\n').join('\n').split('\r').join('\n');
  const lines = text.split('\n').map((line) => line.trim());
  const out = [];
  for (const line of lines) {
    if (line === '') {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('');
      continue;
    }
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n').trim();
}

/**
 * 建一个亚马逊适配器。
 * @param {{ziniao: object, settings?: object, logger?: object}} options - 配置（settings 只用来读 cliEnabled.ziniao 这一个开关）。
 * @returns {object} 适配器。
 */
export function createAmazonAdapter(options) {
  const ziniao = options.ziniao;
  // 只用来读「紫鸟CLI 有没有在设置里被禁用」；无头与自动填入都不是可配项。
  const settings = options.settings ?? {};
  const logger = options.logger ?? { warn: () => {} };

  /** 简单等待。 */
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** 页面动作的统一超时。打开店铺可能触发内核下载，单独给更长的时间。 */
  const OPEN_TIMEOUT_MS = 240_000;
  const NAV_TIMEOUT_MS = 90_000;
  const PAGE_TIMEOUT_MS = 60_000;

  /**
   * 列出账号下**全部**店铺，不按平台过滤。
   *
   * 巡逻本身只用亚马逊店，但「扫描可用店铺」这个动作必须看到全量：运营在紫鸟里新加了
   * 一个非亚马逊店时，界面要能解释「它为什么没出现在可巡逻列表里」，而不是让人以为漏扫了。
   * @returns {Promise<Array<object>>} 店铺列表。
   */
  async function listAllStores() {
    const data = await ziniao.callOrThrow(['store', 'list'], { what: '取店铺列表', timeoutMs: PAGE_TIMEOUT_MS });
    return normalizeStoreList(data);
  }

  /**
   * 列出账号下所有亚马逊店铺。
   * @returns {Promise<Array<object>>} 店铺列表。
   */
  async function listStores() {
    // 停用店不巡逻：打开它只会拿到登录页或错误页。listAllStores 仍然给全量，
    // 界面才能解释「这家店为什么不在可巡逻列表里」。
    return (await listAllStores()).filter((store) => isAmazonStore(store) && !isRetiredStore(store));
  }

  /**
   * 打开店铺浏览器（已开则复用）。
   * @param {object} store - 店铺。
   * @returns {Promise<object>} 打开结果。
   */
  async function openStore(store) {
    // 刻意不传 --headless：回复要直接填进这个可见窗口给人核对，无头窗口填了也没人看得到。
    return ziniao.callOrThrow(['store', 'open', '--id', store.storeId], {
      what: `打开店铺 ${store.storeName}`,
      timeoutMs: OPEN_TIMEOUT_MS,
    });
  }

  /**
   * 关闭店铺浏览器。
   * @param {object} store - 店铺。
   * @returns {Promise<object|null>} 结果；失败只告警。
   */
  async function closeStore(store) {
    try {
      return await ziniao.callOrThrow(['store', 'close', '--id', store.storeId], {
        what: `关闭店铺 ${store.storeName}`,
        timeoutMs: 30_000,
      });
    } catch (cause) {
      logger.warn(`关闭店铺失败（忽略）：${cause instanceof Error ? cause.message : cause}`);
      return null;
    }
  }

  /**
   * 导航到买家消息收件箱。
   * @param {object} store - 店铺。
   * @returns {Promise<void>} 完成。
   */
  async function visitInbox(store) {
    await ziniao.callOrThrow(
      ['page', 'visit', '--store-id', store.storeId, '--url', INBOX_URL, '--wait-until', 'networkidle', '--timeout', String(NAV_TIMEOUT_MS)],
      { what: '导航到买家消息', timeoutMs: NAV_TIMEOUT_MS + 30_000 },
    );
    await assertSignedIn(store);
  }

  /**
   * 确认真的进了卖家平台，而不是被弹回登录页。
   *
   * 未登录时亚马逊会把收件箱 302 到 `/ap/signin`，页面上当然也长不出 `.case-list-items`。
   * 不特判的话，巡逻只会报一句「收件箱没有加载出来」，运营得挨个店铺去猜是改版了还是没登录。
   * @param {object} store - 店铺。
   * @returns {Promise<void>} 未登录时抛带 kind=auth 的错误。
   */
  async function assertSignedIn(store) {
    const result = await ziniao.call(
      ['page', 'exec', '--store-id', store.storeId, '--script', 'location.href'],
      { timeoutMs: PAGE_TIMEOUT_MS },
    );
    if (!result.ok) return; // 读不到地址不算证据，交给后面的等待逻辑判断
    const url = String(unwrapExec(result.data) ?? '');
    if (!SIGNIN_URL_RE.test(url)) return;
    const error = new Error('店铺未登录：亚马逊把页面跳到了登录页，请先在紫鸟浏览器里登录该店铺后重跑');
    error.kind = 'auth';
    error.hint = '在紫鸟里打开该店铺并完成登录，然后重新巡逻';
    throw error;
  }

  /**
   * 等会话列表出现（收件箱是异步渲染的，直接取值会拿到空骨架）。
   * @param {object} store - 店铺。
   * @returns {Promise<boolean>} 是否等到。
   */
  async function waitForInbox(store) {
    const result = await ziniao.call(
      ['page', 'wait-element', '--store-id', store.storeId, '--selector', LIST_SELECTOR, '--timeout', '30000'],
      { timeoutMs: 45_000 },
    );
    return result.ok;
  }

  /**
   * 取会话列表。
   * @param {object} store - 店铺。
   * @returns {Promise<{url: string, items: object[]}>} 列表。
   */
  async function extractList(store) {
    const result = await ziniao.callOrThrow(
      ['page', 'exec', '--store-id', store.storeId, '--script', LIST_SCRIPT],
      { what: '读取会话列表', timeoutMs: PAGE_TIMEOUT_MS },
    );
    const payload = asObject(unwrapExec(result));
    if (!payload || !Array.isArray(payload.items)) {
      throw new Error('会话列表解析失败：页面脚本没有返回预期结构');
    }
    return { url: String(payload.url ?? ''), items: payload.items };
  }

  /**
   * 打开第 index 条会话。
   * @param {object} store - 店铺。
   * @param {number} index - 0 基下标。
   * @returns {Promise<void>} 完成。
   */
  async function openConversation(store, index) {
    const selector = `${LIST_SELECTOR} .case-list-item:nth-child(${index + 1})`;
    const result = await ziniao.callOrThrow(
      ['page', 'exec', '--store-id', store.storeId, '--script', clickScript(selector)],
      { what: `打开第 ${index + 1} 条会话`, timeoutMs: PAGE_TIMEOUT_MS },
    );
    // 行已经不在了（列表刷新过）时明确说清楚，而不是让它变成一句含糊的「点不动」。
    const clicked = asObject(unwrapExec(result));
    if (!clicked || clicked.ok !== true) {
      throw new Error(`第 ${index + 1} 条会话不在列表里了（列表可能已刷新），跳过这一条`);
    }
    await ziniao.call(
      ['page', 'wait-element', '--store-id', store.storeId, '--selector', THREAD_SELECTOR, '--timeout', '15000'],
      { timeoutMs: 25_000 },
    );
    // 关键：`.case-message-view` 是乐观渲染出来的空壳，消息体在之后才到。
    // 早先只等外层容器就取值，拿到的是「没有消息」的会话 —— 于是买家诉求全丢，
    // 意图只能从系统主题猜，生成出跟买家刚说的话相反的草稿。这里必须等到真有消息。
    await ziniao.call(
      ['page', 'wait-element', '--store-id', store.storeId, '--selector', THREAD_MESSAGES_SELECTOR, '--timeout', '20000'],
      { timeoutMs: 30_000 },
    );
  }

  /**
   * 取当前打开的会话正文。
   * @param {object} store - 店铺。
   * @returns {Promise<object>} 会话。
   */
  async function extractThread(store, opts = {}) {
    const attempts = Number.isFinite(opts.attempts) ? Math.max(1, opts.attempts) : 3;
    let payload = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const result = await ziniao.callOrThrow(
        ['page', 'exec', '--store-id', store.storeId, '--script', THREAD_SCRIPT],
        { what: '读取会话正文', timeoutMs: PAGE_TIMEOUT_MS },
      );
      payload = asObject(unwrapExec(result));
      if (!payload || payload.ok !== true) {
        throw new Error('会话正文解析失败：页面没有打开会话视图');
      }
      // 读到了会话但一条消息都没有，多半是还在渲染 —— 等一下重读，别把空会话当结论。
      if (Array.isArray(payload.messages) && payload.messages.length > 0) return payload;
      if (attempt < attempts - 1) await sleep(1200);
    }
    return payload;
  }

  /**
   * 把草稿文本填进亚马逊回复框 —— **只填不发送**。
   *
   * 这是人工点单条草稿才走的路：巡逻本身从不调用它。填完就返回，页面上留着一份
   * 未发送的文本，人工核对后自己点发送。
   *
   * 传入 caseId 时会用深链直接开原会话；没有 caseId 时退化成打开收件箱，
   * 由人工自己点进对应会话（这种情况下不填，直接报错，避免填错会话）。
   * @param {object} store - 店铺。
   * @param {string} text - 草稿文本。
   * @param {{caseId?: string}} [opts] - 选项。
   * @returns {Promise<{filled: boolean, length: number, url: string}>} 结果。
   */
  /**
   * 读取页面内消息附件的字节（只读）。返回值只在内存中交给连接器上传平台，
   * 不应写入日志或持久化 path/base64。
   */
  async function readAttachment(store, path, opts = {}) {
    const href = String(path ?? '').trim();
    if (!href) throw new Error('消息附件缺少页面地址');
    const result = await ziniao.callOrThrow(
      ['page', 'exec', '--store-id', store.storeId, '--script', attachmentReadScript(href, opts.maxBytes || 8 * 1024 * 1024)],
      { what: '读取消息图片', timeoutMs: opts.timeoutMs || 120_000 },
    );
    const payload = asObject(unwrapExec(result));
    if (!payload?.ok || !payload.base64) throw new Error('读取消息图片失败：' + (payload?.reason || '页面未返回图片数据'));
    return { base64: String(payload.base64), size: Number(payload.size) || 0, type: String(payload.type || ''), disposition: String(payload.disposition || '') };
  }

  /**
   * 把本地文件送进当前回复框的文件输入框。只触发网页的附件上传，绝不点击发送。
   * 临时目录在店铺下载目录之外时，CLI 会先返回确认令牌；这里按明确的上传用途
   * 使用该令牌确认，并仍以页面回执 attached=true 且 uploadConfirmed=true 为准。
   */
  async function attachComposerFiles(store, files, opts = {}) {
    const list = (Array.isArray(files) ? files : []).map((file) => String(file || '')).filter(Boolean);
    if (!list.length) return { attached: true, count: 0 };
    if (list.length > 5) throw new Error('最多上传 5 个附件');
    const args = ['page', 'upload', '--store-id', store.storeId, '--selector', 'input[type=file]', '--purpose', opts.purpose || 'attachment'];
    for (const file of list) args.push('--file', file);
    let result = await ziniao.call(args, { timeoutMs: opts.timeoutMs || 180_000 });
    if (!result.ok) throw new Error('上传回复附件失败：' + (result.error?.message || '紫鸟CLI 执行失败'));
    let data = result.data || {};
    if (data.confirmationRequired && !data.uploadConfirmed && data.confirmationToken) {
      result = await ziniao.call([...args, '--confirmation-token', String(data.confirmationToken)], { timeoutMs: opts.timeoutMs || 180_000 });
      if (!result.ok) throw new Error('确认上传回复附件失败：' + (result.error?.message || '紫鸟CLI 执行失败'));
      data = result.data || {};
    }
    if (data.attached !== true || !(data.uploadConfirmed === true || data.confirmationRequired !== true)) {
      throw new Error('回复附件尚未确认上传：' + String(data.stage || data.confirmationReason || data.attachmentState || 'unknown'));
    }
    return { attached: true, count: list.length, stage: String(data.stage || '') };
  }

  async function fillComposer(store, text, opts = {}) {
    const body = String(text ?? '');
    const attachments = Array.isArray(opts.attachments) ? opts.attachments.map(String).filter(Boolean) : [];
    if (!body.trim() && !attachments.length) throw new Error('草稿内容为空，拒绝填入回复框');
    const caseId = String(opts.caseId ?? '').trim();
    if (!caseId) {
      throw new Error('这条草稿没有会话 id（caseId），无法定位到原会话；请在亚马逊页面上手动粘贴');
    }
    await openStore(store);
    const url = conversationUrl(caseId);
    await ziniao.callOrThrow(
      ['page', 'visit', '--store-id', store.storeId, '--url', url, '--wait-until', 'networkidle', '--timeout', String(NAV_TIMEOUT_MS)],
      { what: '打开原会话', timeoutMs: NAV_TIMEOUT_MS + 30_000 },
    );
    await ziniao.call(
      ['page', 'wait-element', '--store-id', store.storeId, '--selector', THREAD_SELECTOR, '--timeout', '20000'],
      { timeoutMs: 30_000 },
    );
    const result = await fillOpenConversation(store, body, { attachments });
    return { ...result, url };
  }

  /**
   * 把文本填进**当前已经打开**的会话的回复框 —— 只填不发送。
   *
   * 与 `fillComposer` 的区别是不做导航：巡逻读会话时人已经在那条会话上了，
   * 再跳一次深链纯属浪费（还多一次页面重载，容易把刚读到的状态弄丢）。
   * @param {object} store - 店铺。
   * @param {string} text - 草稿文本。
   * @returns {Promise<{filled: boolean, length: number}>} 结果。
   */
  async function fillOpenConversation(store, text, opts = {}) {
    const body = String(text ?? '');
    const attachments = Array.isArray(opts.attachments) ? opts.attachments.map(String).filter(Boolean) : [];
    if (!body.trim() && !attachments.length) throw new Error('草稿内容为空，拒绝填入回复框');
    // 「填写留言」按钮点不到**不算错误**。新 NGS 消息中心里回复框常常是本来就展开的，
    // 那种页面上一个 kat-button 都没有（2026-10 实测：katButtonIds 为空、
    // textarea.fake-kat-textarea 却可见）。早先这里用 callOrThrow，于是明明输入框就在
    // 眼前也报 ELEMENT_NOT_FOUND，草稿永远填不进去 —— 「默认回填」失效的真正原因。
    await ziniao.call(
      ['page', 'exec', '--store-id', store.storeId, '--script', clickScript(COMPOSER_OPEN_SELECTOR)],
      { timeoutMs: PAGE_TIMEOUT_MS },
    );

    // 真正的判据是「输入框在不在」，而不是「按钮点没点到」。
    const ready = await ziniao.call(
      ['page', 'wait-element', '--store-id', store.storeId, '--selector', COMPOSER_INPUT_SELECTOR, '--timeout', '15000'],
      { timeoutMs: 25_000 },
    );
    if (!ready.ok) {
      throw Object.assign(
        new Error('找不到回复输入框（textarea.fake-kat-textarea）：会话可能没打开，或亚马逊页面改版了'),
        { kind: 'page' },
      );
    }

    if (body.trim()) {
      await ziniao.callOrThrow(
        ['page', 'input', '--store-id', store.storeId, '--selector', COMPOSER_INPUT_SELECTOR, '--text', body, '--clear'],
        { what: '填入草稿', timeoutMs: PAGE_TIMEOUT_MS },
      );
    }
    let attachmentResult = { attached: true, count: 0 };
    if (attachments.length) attachmentResult = await attachComposerFiles(store, attachments, { timeoutMs: 180_000 });
    return { filled: true, length: body.length, attachments: attachmentResult.count, attachmentStage: attachmentResult.stage || '' };
  }

  /* ── review：按周复盘采集（v0.19.0，2026-11-03 真机校准） ───────────────── */

  /**
   * 复盘会话状态：只在「prepare → list → read」这一串串行动作里有效，每次 prepare 重置。
   * 编排器是串行逐店跑的，所以不需要按店存多份；这里记的是「当前这家店列表停在第几页」。
   */
  let reviewState = {
    ready: false,
    storeId: '',
    page: 1,
    hasNext: false,
    url: '',
    from: null,
    to: null,
    listCount: 0,
  };

  /** 重置复盘状态。 */
  function resetReviewState(store, from, to) {
    reviewState = {
      ready: false,
      storeId: String(store?.storeId ?? ''),
      page: 1,
      hasNext: false,
      url: '',
      from: reviewDateKey(from) || null,
      to: reviewDateKey(to) || null,
      listCount: 0,
    };
  }

  /** 页码规范化：非数字/负数一律当第 1 页。 */
  const reviewPageNumber = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : 1;
  };

  /** 错误消息收敛（写给日志/摘要，别把整段 stack 塞进去）。 */
  const reviewMessage = (cause) => (cause instanceof Error ? cause.message : String(cause ?? '')).slice(0, 300);

  /**
   * 执行一个只读页面脚本（默认带一次重试）。
   *
   * 为什么重试：2026-11-03 真机校准时 page exec 偶发 CDP_ERROR（页面正在渲染 / SPA 切换），
   * 隔一会儿重试一次就恢复。这里只允许用在「读」脚本上；点击脚本由调用方各自做幂等保护。
   */
  async function runReviewScript(store, script, opts = {}) {
    const attempts = Number.isFinite(opts.attempts) ? Math.max(1, Math.trunc(opts.attempts)) : 2;
    let lastError = '';
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const result = await ziniao.call(
        ['page', 'exec', '--store-id', store.storeId, '--script', script],
        { timeoutMs: opts.timeoutMs ?? PAGE_TIMEOUT_MS },
      );
      if (result && result.ok) {
        const value = unwrapExec(result.data);
        if (value !== null && value !== undefined) return value;
        lastError = '页面脚本没有返回内容';
      } else {
        lastError = result?.error?.message ?? '页面脚本执行失败';
      }
      if (attempt < attempts - 1) await sleep(700);
    }
    throw Object.assign(new Error('亚马逊页面读取失败：' + lastError), { kind: 'page' });
  }

  /** 执行只读页面脚本并把返回值当 JSON 对象（解析失败抛 kind=page）。 */
  async function runReviewJson(store, script, opts) {
    const value = await runReviewScript(store, script, opts);
    const payload = asObject(value);
    if (!payload) throw Object.assign(new Error('亚马逊页面返回的内容无法解析'), { kind: 'page' });
    return payload;
  }

  /** 等历史消息列表出现。 */
  async function waitReviewList(store) {
    const result = await ziniao.call(
      ['page', 'wait-element', '--store-id', store.storeId, '--selector', REVIEW_LIST_SELECTOR, '--timeout', '30000'],
      { timeoutMs: 45_000 },
    );
    return Boolean(result && result.ok);
  }

  /** 导航到历史消息页（fi=all）。偶尔 CDP 报错，重试一次。 */
  async function visitReviewInbox(store) {
    let lastError = '';
    let navigated = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await ziniao.call(
        ['page', 'visit', '--store-id', store.storeId, '--url', REVIEW_INBOX_URL, '--wait-until', 'domcontentloaded', '--timeout', String(NAV_TIMEOUT_MS)],
        { timeoutMs: NAV_TIMEOUT_MS + 30_000 },
      );
      if (result && result.ok) {
        navigated = true;
        break;
      }
      lastError = result?.error?.message ?? '导航失败';
      if (attempt === 0) await sleep(1200);
    }
    if (!navigated) throw Object.assign(new Error('打开历史消息页失败：' + lastError), { kind: 'page' });
    await assertSignedIn(store);
    if (!(await waitReviewList(store))) {
      throw Object.assign(new Error('历史消息列表没有加载出来（通常是该店铺未登录）'), { kind: 'page' });
    }
  }

  /** 让列表处于「可采集」状态：必要时打开店铺并导航到 fi=all 第 1 页。 */
  async function ensureReviewReady(store, from, to) {
    if (reviewState.ready && reviewState.storeId === String(store?.storeId ?? '')) return reviewState;
    return prepareReviewSource(store, { from: from, to: to });
  }

  /** 读当前页的列表。 */
  async function extractReviewList(store) {
    const payload = await runReviewJson(store, REVIEW_LIST_SCRIPT, { attempts: 2 });
    const items = Array.isArray(payload.items) ? payload.items : [];
    reviewState.page = reviewPageNumber(payload.page ?? reviewState.page);
    reviewState.hasNext = payload.hasNext === true;
    reviewState.url = String(payload.url ?? reviewState.url);
    reviewState.listCount = items.length;
    return { page: reviewState.page, hasNext: reviewState.hasNext, url: reviewState.url, items: items };
  }

  /** 点「下一页」并等页码真的 +1；失败抛 kind=page。 */
  async function nextReviewPage(store) {
    const before = reviewState.page;
    const clicked = await runReviewJson(store, REVIEW_NEXT_PAGE_SCRIPT, { attempts: 2 });
    if (clicked.ok !== true) {
      throw Object.assign(
        new Error(clicked.reason === 'no-next' ? '已经是最后一页' : '找不到下一页按钮'),
        { kind: 'page' },
      );
    }
    for (let attempt = 0; attempt < 16; attempt += 1) {
      await sleep(350);
      let page = null;
      try {
        page = await runReviewJson(store, REVIEW_PAGE_SCRIPT, { attempts: 1 });
      } catch {
        page = null;
      }
      if (page && reviewPageNumber(page.page) > before) {
        reviewState.page = reviewPageNumber(page.page);
        reviewState.hasNext = page.hasNext === true;
        reviewState.url = String(page.url ?? reviewState.url);
        return reviewState.page;
      }
    }
    throw Object.assign(new Error('翻页没有生效（列表页码没有变化）'), { kind: 'page' });
  }

  /** 把列表退回第 1 页（SPA 没有稳定的「直接跳页 N」入口，只能重载 + 必要时点上一页）。 */
  async function resetReviewToFirstPage(store) {
    await visitReviewInbox(store);
    let page = await runReviewJson(store, REVIEW_PAGE_SCRIPT, { attempts: 2 });
    reviewState.page = reviewPageNumber(page.page);
    reviewState.hasNext = page.hasNext === true;
    reviewState.url = String(page.url ?? '');
    for (let attempt = 0; attempt < REVIEW_MAX_PAGES && reviewState.page > 1; attempt += 1) {
      const clicked = await runReviewJson(store, REVIEW_PREVIOUS_PAGE_SCRIPT, { attempts: 2 });
      if (clicked.ok !== true) break;
      await sleep(500);
      page = await runReviewJson(store, REVIEW_PAGE_SCRIPT, { attempts: 1 });
      reviewState.page = reviewPageNumber(page.page);
      reviewState.hasNext = page.hasNext === true;
    }
    if (reviewState.page !== 1) throw Object.assign(new Error('列表无法回到第 1 页'), { kind: 'page' });
  }

  /** 保证列表停在 targetPage（编排器按 list 顺序读，通常只会向前翻）。 */
  async function gotoReviewPage(store, targetPage) {
    const target = reviewPageNumber(targetPage);
    if (!reviewState.ready) throw Object.assign(new Error('还没有打开历史消息页'), { kind: 'page' });
    if (reviewState.page === target) return;
    if (target < reviewState.page) await resetReviewToFirstPage(store);
    let guard = 0;
    while (reviewState.page < target && guard < REVIEW_MAX_PAGES + 5) {
      guard += 1;
      await nextReviewPage(store);
    }
    if (reviewState.page !== target) {
      throw Object.assign(new Error('列表翻不到第 ' + target + ' 页（会话可能已被归档）'), { kind: 'page' });
    }
  }

  /** 买家名宽松比较：列表里可能截断，两边任一包含即算同一个人。 */
  function reviewBuyerMatches(a, b) {
    const norm = (value) => String(value ?? '').toLowerCase().split(String.fromCharCode(10)).join(' ').trim();
    const x = norm(a);
    const y = norm(b);
    if (!x || !y) return true;
    return x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0;
  }

  /** 把页面线程 payload 规范成采集用的 thread（时间解析成 ISO + dateKey，解析不了保留原文）。 */
  function normalizeReviewThread(payload) {
    const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
    const messages = [];
    for (const raw of rawMessages) {
      if (!raw || typeof raw !== 'object') continue;
      const dirText = String(raw.dir ?? '');
      const dir = dirText === 'in' || dirText === 'out' ? dirText : 'unknown';
      const body = normalizeReviewBody(raw.body);
      if (!body) continue;
      const dateRaw = String(raw.dateRaw ?? '');
      const parsed = parseMessageDate(dateRaw, new Date());
      messages.push({
        dir: dir,
        date: parsed ? parsed.iso : dateRaw,
        dateRaw: dateRaw,
        dateKey: parsed ? parsed.dateKey : '',
        body: body,
        hasAttachment: raw.hasAttachment === true,
      });
    }
    const url = String(payload.url ?? '');
    return {
      ok: true,
      url: url,
      caseId: caseIdFromUrl(url),
      buyer: String(payload.buyer ?? ''),
      country: String(payload.country ?? ''),
      topic: String(payload.topic ?? ''),
      orderId: String(payload.orderId ?? ''),
      badge: String(payload.badge ?? ''),
      messages: messages,
      messageCount: messages.length,
      hasLoadMore: payload.hasLoadMore === true,
    };
  }

  /** 读当前打开的会话正文；重试到「有消息且买家匹配」（SPA 切换会话时 DOM 会滞后）。 */
  async function readReviewThread(store, expectBuyer) {
    let lastReason = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let payload = null;
      try {
        payload = await runReviewJson(store, REVIEW_THREAD_SCRIPT, { attempts: 2 });
      } catch (cause) {
        lastReason = reviewMessage(cause);
        payload = null;
      }
      if (payload && payload.ok === true) {
        const thread = normalizeReviewThread(payload);
        if (thread.messages.length === 0) lastReason = '会话正文还没有渲染出消息';
        else if (!reviewBuyerMatches(thread.buyer, expectBuyer)) lastReason = '会话正文与目标买家不匹配（列表可能已刷新）';
        else return thread;
      } else if (!lastReason) {
        lastReason = '页面没有打开会话视图';
      }
      if (attempt < 2) await sleep(900);
    }
    throw Object.assign(new Error('读取会话正文失败：' + (lastReason || '未知原因')), { kind: 'page' });
  }

  /** 按 orderId / 买家名在列表里重新定位行（列表自动刷新导致行号漂移时的兜底）。 */
  async function relocateReviewRow(store, item) {
    const payload = await extractReviewList(store);
    const wantedOrder = String(item?.orderId ?? '');
    if (wantedOrder) {
      const byOrder = payload.items.findIndex((raw) => String(raw?.orderId ?? '') === wantedOrder);
      if (byOrder >= 0) return byOrder;
    }
    const wantedBuyer = String(item?.buyer ?? '');
    if (wantedBuyer) {
      const byBuyer = payload.items.findIndex((raw) => reviewBuyerMatches(raw?.buyer, wantedBuyer));
      if (byBuyer >= 0) return byBuyer;
    }
    throw Object.assign(new Error('会话行在列表刷新后找不到了（可能已被归档）'), { kind: 'page' });
  }

  /**
   * review：店铺清单（复用巡逻的 listStores —— 非亚马逊店与停用店已经在里面过滤掉）。
   * @returns {Promise<Array<object>>} 店铺列表。
   */
  async function listReviewSources() {
    return listStores();
  }

  /**
   * review：打开店铺并进入历史消息页（fi=all），返回列表初态。
   * @param {object} store - 店铺。
   * @param {{from?: string, to?: string}} [opts] - 抓取窗口（日期键）。
   * @returns {Promise<{url: string, page: number, hasNext: boolean, count: number}>} 列表初态。
   */
  async function prepareReviewSource(store, opts = {}) {
    resetReviewState(store, opts.from, opts.to);
    const opened = await openStore(store);
    // 内核下载中窗口还没起来，直接 visit 必失败；等一会儿再 open 一次（重复 open 幂等）。
    if (opened && opened.kernelDownloading === true) {
      await sleep(3000);
      await openStore(store);
    }
    await visitReviewInbox(store);
    const page = await runReviewJson(store, REVIEW_PAGE_SCRIPT, { attempts: 2 });
    reviewState.ready = true;
    reviewState.page = reviewPageNumber(page.page);
    reviewState.hasNext = page.hasNext === true;
    reviewState.url = String(page.url ?? '');
    reviewState.listCount = Number(page.count) || 0;
    if (typeof logger.info === 'function') {
      logger.info('亚马逊历史消息已就绪：' + (store?.storeName ?? store?.storeId ?? '') + '（fi=all，第 ' + reviewState.page + ' 页）');
    }
    return { url: reviewState.url, page: reviewState.page, hasNext: reviewState.hasNext, count: reviewState.listCount };
  }

  /**
   * review：列出窗口内的历史会话（只读）。
   *
   * 翻页策略（2026-11-03 校准）：列表按最后活动时间倒序、10 条/页；本页最后一条日期
   * 早于 from 就可以停（更旧的不可能含窗口内消息）。页数上限 20、列表阶段 60s 预算，
   * 触顶时 truncated=true —— 由界面提示「可能还有窗口内会话没读完」，绝不假装扫全了。
   *
   * 注意这里**不**按日期上限 to 过滤：最后活动日在 to 之后的会话，也可能在窗口内被我方
   * 回复过（买家后来又追问），要读 thread 才能判断，所以全部作为候选交给读取阶段。
   * @param {object} store - 店铺。
   * @param {{from?: string, to?: string, max?: number}} [opts] - 窗口与每店上限。
   * @returns {Promise<{items: object[], truncated: boolean, pages: number, url: string}>} 候选会话。
   */
  async function listReviewConversations(store, opts = {}) {
    const fromKey = reviewDateKey(opts.from) || reviewState.from || '';
    const toKey = reviewDateKey(opts.to) || reviewState.to || '';
    const rawMax = Number(opts.max);
    const max = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(200, Math.trunc(rawMax)) : 50;
    await ensureReviewReady(store, fromKey, toKey);
    reviewState.from = fromKey || null;
    reviewState.to = toKey || null;
    const items = [];
    let truncated = false;
    let pages = 0;
    const now = new Date();
    const deadline = Date.now() + REVIEW_LIST_BUDGET_MS;
    for (;;) {
      const payload = await extractReviewList(store);
      pages += 1;
      const pageNo = payload.page;
      const rawItems = payload.items;
      if (rawItems.length === 0) break;
      let pageLastKey = '';
      for (let i = 0; i < rawItems.length; i += 1) {
        const raw = rawItems[i] && typeof rawItems[i] === 'object' ? rawItems[i] : {};
        const parsed = parseInboxDate(raw.date, now);
        const dateKey = parsed ? parsed.dateKey : '';
        if (dateKey) pageLastKey = dateKey;
        // 倒序列表里从这一行起都早于窗口起点：跳过，后面的也不用收集（但仍要往下扫完本页）。
        if (fromKey && dateKey && dateKey < fromKey) continue;
        items.push({
          index: Number.isFinite(Number(raw.index)) ? Math.trunc(Number(raw.index)) : i,
          page: pageNo,
          buyer: String(raw.buyer ?? ''),
          date: parsed ? parsed.iso : String(raw.date ?? ''),
          dateRaw: String(raw.date ?? ''),
          dateKey: dateKey,
          subject: String(raw.subject ?? ''),
          orderId: String(raw.orderId ?? ''),
          country: String(raw.country ?? ''),
          badge: String(raw.badge ?? ''),
          // caseId/url 要等 thread 打开后才有（列表行没有 href，cc 只在 URL 里出现）。
          caseId: '',
          url: '',
        });
        if (items.length >= max) {
          truncated = true;
          break;
        }
      }
      if (items.length >= max) break;
      if (fromKey && pageLastKey && pageLastKey < fromKey) break;
      if (payload.hasNext !== true) break;
      if (pages >= REVIEW_MAX_PAGES) {
        truncated = true;
        break;
      }
      if (Date.now() > deadline) {
        truncated = true;
        break;
      }
      try {
        await nextReviewPage(store);
      } catch (cause) {
        truncated = true;
        if (typeof logger.warn === 'function') logger.warn('亚马逊历史列表翻页失败，提前停止：' + reviewMessage(cause));
        break;
      }
    }
    return {
      items: items,
      truncated: truncated,
      pages: pages,
      hasNext: reviewState.hasNext,
      url: reviewState.url,
      from: fromKey || null,
      to: toKey || null,
    };
  }

  /**
   * review：打开并读一条历史会话（只读：只点列表行 / 翻页 / 「載入更多」）。
   * @param {object} store - 店铺。
   * @param {{page?: number, index?: number, buyer?: string, orderId?: string, subject?: string}} item - 列表项。
   * @returns {Promise<object>} thread（含 messages: {dir,date,dateRaw,dateKey,body}[]）。
   */
  async function readReviewConversation(store, item) {
    if (!item || typeof item !== 'object') {
      throw Object.assign(new Error('缺少要读取的会话项'), { kind: 'input' });
    }
    if (!reviewState.ready || reviewState.storeId !== String(store?.storeId ?? '')) {
      await prepareReviewSource(store, { from: item.windowFrom, to: item.windowTo });
    }
    const page = reviewPageNumber(item.page);
    const rawIndex = Number(item.index);
    const index = Number.isFinite(rawIndex) ? Math.max(0, Math.trunc(rawIndex)) : 0;
    await gotoReviewPage(store, page);
    const expectBuyer = String(item.buyer ?? '');
    let clicked = await runReviewJson(store, reviewClickRowScript(index), { attempts: 2 });
    if (clicked.ok !== true) {
      throw Object.assign(new Error('第 ' + (index + 1) + ' 条会话不在列表里了（列表可能已刷新）'), { kind: 'page' });
    }
    // 行号漂移兜底：点到的行 orderId 与列表快照不一致 → 按 orderId/买家名重新定位再点一次。
    if (item.orderId && clicked.orderId && String(clicked.orderId) !== String(item.orderId)) {
      const relocated = await relocateReviewRow(store, item);
      clicked = await runReviewJson(store, reviewClickRowScript(relocated), { attempts: 2 });
      if (clicked.ok !== true) {
        throw Object.assign(new Error('会话行在列表刷新后点不动了'), { kind: 'page' });
      }
    }
    await ziniao.call(
      ['page', 'wait-element', '--store-id', store.storeId, '--selector', THREAD_MESSAGES_SELECTOR, '--timeout', '20000'],
      { timeoutMs: 30_000 },
    );
    let thread = await readReviewThread(store, expectBuyer);
    // 线程初始只渲染最近 10 条；窗口起点更早时往回点「載入更多」，最多 3 轮 = 40 条（契约上限）。
    const targetFrom = reviewState.from;
    let loadMoreRounds = 0;
    while (
      targetFrom
      && loadMoreRounds < REVIEW_LOAD_MORE_ROUNDS
      && thread.hasLoadMore
      && thread.messages.length < REVIEW_MESSAGE_CAP
    ) {
      const earliest = thread.messages
        .map((message) => message.dateKey)
        .filter((key) => !!key)
        .sort()[0] || '';
      if (earliest && earliest < targetFrom) break; // 已经覆盖到窗口起点之前，不用再往回翻
      let clickedMore = null;
      try {
        clickedMore = await runReviewJson(store, REVIEW_LOAD_MORE_SCRIPT, { attempts: 1 });
      } catch {
        clickedMore = null;
      }
      if (!clickedMore || clickedMore.ok !== true) break;
      loadMoreRounds += 1;
      await sleep(600);
      thread = await readReviewThread(store, expectBuyer);
    }
    return {
      ...thread,
      page: page,
      index: index,
      subject: String(item.subject ?? '') || thread.topic,
      orderId: thread.orderId || String(item.orderId ?? ''),
      loadMoreRounds: loadMoreRounds,
    };
  }

  return {
    id: PLATFORM_ID,
    label: PLATFORM_LABEL,
    kind: 'store',
    inboxUrl: INBOX_URL,
    conversationUrl,

    /**
     * 这个渠道是否启用：**渠道开关**（巡逻页那一行）与**紫鸟CLI 总开关**都要开着。
     * 两个条件分开判，是为了让 disabledHint 能说清到底是哪一个关着 —— 说错了要人白折腾。
     */
    /** 本渠道自己的开关（巡逻页那一行画的它）—— 不含紫鸟CLI 总开关。 */
    channelEnabled() {
      return isChannelEnabled(settings, PLATFORM_ID);
    },
    enabled() {
      return isChannelEnabled(settings, PLATFORM_ID) && settings.cliEnabled?.ziniao !== false;
    },
    /** 未启用时给界面一句可照做的原因（渠道开关 / CLI 开关，两种文案不一样）。 */
    disabledHint() {
      if (!isChannelEnabled(settings, PLATFORM_ID)) {
        return '这个渠道被停用了：把巡逻页里「亚马逊」那一行的开关打开后才会巡逻亚马逊店铺。';
      }
      return '紫鸟CLI 已在「设置」里禁用：重新启用后才会巡逻亚马逊店铺。';
    },

    /* ── 巡逻面：巡逻引擎只认这几个方法，不认识上面那些 Amazon 专有动作 ── */

    /** 巡逻目标 = 店铺（对邮箱适配器来说就是邮箱地址）。 */
    listSources: listStores,

    /** 队列渠道与草稿模板族：让引擎不用认识任何平台。 */
    queueChannel: 'amazon',
    draftKind: 'amazon',

    /** 会话标识 = URL 里的 cc（点开会话后才有）。 */
    conversationId: (thread) => caseIdFromUrl(thread?.url ?? ''),

    /** 打开店铺并进到收件箱；没进到就抛错，引擎会记成这家店失败。 */
    async prepare(store) {
      await openStore(store);
      await visitInbox(store);
      const ready = await waitForInbox(store);
      if (!ready) {
        throw Object.assign(new Error('收件箱没有加载出来（通常是该店铺未登录）'), { kind: 'page' });
      }
    },

    /**
     * 列出需要回复的会话（读取便宜，一次调用）。
     * 顺手把「到期时间」文案解析成分钟数 —— 引擎要用它排序，不该由引擎认识这套文案。
     */
    async listConversations(store) {
      const list = await extractList(store);
      return {
        ...list,
        items: list.items.map((item) => ({ ...item, dueMinutes: parseDueText(item.due)?.minutes ?? null })),
      };
    },

    /** 打开并读完整段会话。 */
    async readConversation(store, item) {
      await openConversation(store, item.index);
      return extractThread(store);
    },

    closeSource: closeStore,

    /** 巡逻时自动填入回复框用：会话此刻已经打开，不再导航。 */
    fillOpenConversation,
    listAllStores,
    listStores,
    openStore,
    closeStore,
    visitInbox,
    waitForInbox,
    extractList,
    openConversation,
    extractThread,
    fillComposer,
    attachComposerFiles,
    readAttachment,

    /* ── review：按周复盘采集（v0.19.0） ── */
    review: REVIEW_INFO,
    listReviewSources,
    prepareReviewSource,
    listReviewConversations,
    readReviewConversation,
  };
}
