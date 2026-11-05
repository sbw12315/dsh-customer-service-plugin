/**
 * 工作台 · 复盘页（每周复盘、浏览器复盘与回复学习）。
 *
 * 这一页做四件事：把服务端算好的周报摆出来、按周打开店铺只读抓取「我们实际发出的回复」、
 * 把真实回复蒸馏出的「口吻记忆」摆出来、把逐条「草稿 vs 实际发出」的对比列出来。
 * **不在前端做任何口径计算**，也不发送任何消息 —— 「原样发出 / 改过发出 / 没用这份」的
 * 记录入口在巡逻页的草稿抽屉里。
 *
 * 数据来源（全部走 api.js；失败各自降级，绝不因为某个接口 404 就整页空白）：
 *   GET  /learning/status            开关、档位、调度、记忆体与数据质量摘要；v0.19 起还带
 *                                    browser{enabled,running,platforms[],lastRun,style}
 *                                    与顶层 deepDraft{mode,available}；v0.19.1 起多一个顶层
 *                                    style{platforms[]}（分平台摘要）与 styleFromDrafts
 *   GET  /learning/style             { style, guidanceSample, guidanceSamples, platformLabels }（口吻记忆；
 *                                    v0.19.1 起含 style.platforms 分平台桶与生效范围；旧后端 404 只降级这一块）
 *   GET  /learning/browser/status    { running, run }（浏览器复盘进度，跑的时候每 3 秒轮询）
 *   POST /learning/browser/run       跑一次浏览器复盘；逐店打开紫鸟窗口要几分钟，timeoutMs 用 10 分钟
 *   POST /learning/browser/cancel    取消当前浏览器复盘（当前这家店读完就停）
 *   GET  /learning/report?week=...   { report, status }（没有报告时 report 为 null）
 *   GET  /learning/profile           { profileVersion, updatedAt, applyMode, rules, caps }
 *   GET  /learning/outcomes?days=&signal=&limit=   { window, signal, items }
 *   GET  /settings                   设置页里的浏览器复盘默认值（最多店铺数 / 每店会话数）
 *   POST /learning/run {windowDays}  { report, status }
 *   POST /learning/compact           { summary, status }
 *   PATCH /learning/rules/:id {action}  { rule, profileVersion }
 */

import { call, get, patch, post, toQuery } from './api.js';
import { badge, button, clear, copy, emptyState, kv, node, panel, select, toast } from './dom.js';
import { DASH, dateTime, ms, num, pct, relative } from './format.js';

/** 逐条结果的信号筛选。协议值对应服务端的 signal；'all' 在 toQuery 里会被跳过。 */
const SIGNALS = [
  { value: 'all', label: '全部信号' },
  { value: 'confirmed', label: '已确认发出' },
  { value: 'proxy', label: '代理信号（批准 / 手工填入）' },
  { value: 'observedEdit', label: '只看到人工改过' },
  { value: 'unused', label: '未使用' },
  { value: 'unconfirmed', label: '未确认' },
];

const SIGNAL_LABEL = {
  confirmed: '已确认发出',
  proxy: '代理信号',
  observedEdit: '观察修改',
  unused: '未使用',
  unconfirmed: '未确认',
};
const SIGNAL_TONE = {
  confirmed: 'ok',
  proxy: 'warn',
  observedEdit: 'warn',
  unused: 'idle',
  unconfirmed: 'idle',
};

/** outcome.kind 的展示口径：服务端判出来的结论，不是人点了哪个按钮。 */
const KIND_LABEL = { accepted: '原样采用', modified: '修改后采用', unused: '未使用' };

/** 学习规则套用档位。 */
const APPLY_MODE_LABEL = { off: '只复盘不套用', review: '只套用人工采纳规则', safe: '套用全部生效规则' };

const RULE_STATUS_LABEL = { active: '生效中', candidate: '候选', disabled: '已停用', retired: '已退役' };
const RULE_STATUS_TONE = { active: 'ok', candidate: 'warn', disabled: 'idle', retired: 'idle' };
const RULE_KIND_LABEL = { drop: '删掉', replace: '换成', insert: '加上' };
const RULE_ACTION_LABEL = { adopt: '已采纳，下次生成就会套用', dismiss: '已忽略', disable: '已停用', enable: '已启用' };

const RULE_STATUS_FILTER = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '生效中' },
  { value: 'candidate', label: '候选' },
  { value: 'disabled', label: '已停用' },
  { value: 'retired', label: '已退役' },
];

/** 意图中文名。与 lib/reply.js 的 INTENT_LABEL 同口径（周报行自带标签，这里只给规则作用域兜底）。 */
const INTENT_LABEL = {
  replacement: '换货 / 补件',
  refund: '退款',
  shipping: '未收到 / 物流',
  return: '退货',
  cancel: '取消订单',
  invoice: '发票 / 收据',
  acknowledge: '致谢收尾',
  inquiry: '一般咨询',
};

/**
 * 平台展示名（v0.19.1 分平台记忆）。
 *
 * 优先用后端 GET /learning/style 的 platformLabels；拿不到时用这份本地映射。
 * 认不出的平台原样显示 id，不猜中文名 —— 猜错比显示 id 更难查。
 */
const PLATFORM_LABEL = {
  amazon: '亚马逊',
  tiktok: 'TikTok Shop',
  walmart: '沃尔玛',
  shein: 'SHEIN',
  temu: 'TEMU',
};

const WEEKDAY_LABEL = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 逐条结果的窗口与条数上限：页面固定近 10 天、最多 50 条（够看一周半的样本）。 */
const OUTCOME_DAYS = 10;
const OUTCOME_LIMIT = 50;

/* ── 浏览器复盘（v0.19）：轮询节奏 / 请求超时 / 表单默认值 ───────────────── */

/** 逐店抓取时每 3 秒拉一次运行状态（与巡逻页同节奏）。 */
const BROWSER_POLL_MS = 3_000;
/** 打开 N 家店可能要十几分钟：这个请求必须比 api.js 默认的 15 秒宽得多。 */
const BROWSER_RUN_TIMEOUT_MS = 10 * 60 * 1000;
/** 滚动窗口天数：与契约 §6.2 一致（1..21，默认 7）。 */
const BROWSER_WINDOW_DAYS = { min: 1, max: 21, fallback: 7 };
/** 设置页没给默认值时的兜底（与契约 §3.1 的默认一致）。 */
const BROWSER_MAX_PER_STORE_FALLBACK = 50;
const BROWSER_MAX_STORES_FALLBACK = 0;
/** 周选择里的「滚动窗口」项：选到它才启用旁边的窗口天数输入。 */
const BROWSER_ROLLING = 'rolling';
/** 平台清单拿不到时的保底项：至少让默认平台可勾选，请求失败由后端兜底报错。 */
const BROWSER_PLATFORM_FALLBACK = [
  { id: 'amazon', label: '亚马逊', supported: true, verified: false, defaultOn: true },
];

/** 运行中每家店的状态/阶段 → 徽章（§2.3 的 status 与 §3.1 的 phase 都认）。 */
const BROWSER_STORE_STATUS_LABEL = {
  pending: '等待中',
  opening: '打开中',
  listing: '读列表',
  reading: '读会话',
  done: '完成',
  ok: '完成',
  failed: '失败',
  skipped: '跳过',
};
const BROWSER_STORE_STATUS_TONE = {
  pending: 'idle',
  opening: 'warn',
  listing: 'warn',
  reading: 'warn',
  done: 'ok',
  ok: 'ok',
  failed: 'error',
  skipped: 'idle',
};

/** 深度回复模式：状态行与设置页共用同一套中文（协议值仍是 off / shadow / apply）。 */
const DEEP_MODE_LABEL = { off: '关闭', shadow: '影子', apply: '启用' };

const state = {
  week: 'latest',
  signal: 'all',
  ruleStatus: 'all',
  status: null,
  statusError: null,
  report: null,
  reportStatus: null,
  reportError: null,
  profile: null,
  profileError: null,
  outcomes: null,
  outcomesError: null,
  /** 本页动作在途标记（'run' | 'compact'）：连点两下不该跑两遍复盘。 */
  busy: null,
  /** 本页刚做过的一次压缩摘要；服务端状态里只有「上次压缩时间」，前后体积只有这次响应里有。 */
  lastCompact: null,
  /** 页头的周选择元素；报告加载后要按「最近 12 期」重建选项。 */
  weekSelect: null,
  /** /learning/status 的 browser 块（旧后端没有 → null）。 */
  browser: null,
  /** /learning/status 顶层的 deepDraft 块（旧后端没有 → null）。 */
  deepDraft: null,
  /** /learning/status 顶层的 style 摘要（v0.19.1 起含 platforms[]；旧后端没有 → null）。 */
  styleStats: null,
  /** GET /learning/browser/status 的 { running, run }；没跑过或旧后端 → null。 */
  browserStatus: null,
  browserStatusError: null,
  /** GET /learning/style 的 { style, guidanceSample }；旧后端 → null。 */
  styleInfo: null,
  styleError: null,
  /** GET /settings 里的学习设置（取浏览器复盘的默认值）；读不到用契约默认。 */
  learningSettings: null,
  /** 浏览器复盘表单：整页重画时靠它把用户的选择留下来。 */
  browserForm: {
    /** null = 用户还没动过，按平台清单的 defaultOn 初始化。 */
    platforms: null,
    /** 'week' = 按 ISO 周（提交 week）；'rolling' = 最近 N 天（提交 windowDays）。 */
    mode: 'week',
    week: '',
    windowDays: BROWSER_WINDOW_DAYS.fallback,
    saveOutcomes: true,
    learnStyle: true,
  },
  /** 正在提交 POST /learning/browser/run（打开全部店铺要跑几分钟）。 */
  browserBusy: false,
  /** 3 秒轮询计时器。 */
  browserPoll: null,
  /** 面板上展示的那次运行摘要（进行中实时更新，或上一次结果）。 */
  browserRun: null,
  /** 已经弹过结果 toast 的 runId：轮询与请求返回都可能报告同一次结束，不能弹两遍。 */
  browserToastedRun: null,
};

/* ── 纯格式化小工具（不碰 DOM，也不做业务计算） ─────────────────────────── */

/** 截断长文本，只用于显示与 title；完整内容放 title。 */
function truncate(text, max) {
  const value = String(text ?? '');
  return value.length > max ? value.slice(0, max) + '…' : value;
}

/** 中位长度变化：服务端给的是字数差，这里只补正负号。 */
function signedChars(value) {
  if (value === null || value === undefined || value === '') return DASH;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DASH;
  if (parsed === 0) return '0 字';
  return (parsed > 0 ? '+' : '−') + num(Math.abs(parsed)) + ' 字';
}

/** 一个 KPI 小卡（复用统计页的 .kpi 约定，不新起样式）。 */
function kpi(label, value, sub, tone = '') {
  return node('div', { class: 'kpi' + (tone ? ' kpi-' + tone : '') }, [
    node('div', { class: 'kpi-label', text: label }),
    node('div', { class: 'kpi-value', text: value }),
    sub ? node('div', { class: 'kpi-sub', text: sub }) : null,
  ]);
}

/** 意图展示名：优先用服务端随行下发的标签，没有才回落到本地表。 */
function intentLabel(intent) {
  return INTENT_LABEL[intent] ?? intent ?? DASH;
}

/**
 * 平台展示名（v0.19.1）：GET /learning/style 的 platformLabels 优先，
 * 其次 /learning/status 的 style.platforms[].label，最后本地映射 / 原样 id。
 * 后端还没做分平台时调用它也不会出错（只是回落本地表）。
 * @param {string} id - 平台 id（amazon / tiktok / ...）。
 * @returns {string} 展示名。
 */
function platformLabel(id) {
  const key = typeof id === 'string' ? id.trim() : '';
  if (!key) return DASH;
  const labels = state.styleInfo?.platformLabels;
  if (labels && typeof labels === 'object' && typeof labels[key] === 'string' && labels[key]) return labels[key];
  const statList = Array.isArray(state.styleStats?.platforms) ? state.styleStats.platforms : [];
  const stat = statList.find((entry) => entry && entry.id === key);
  if (stat && typeof stat.label === 'string' && stat.label) return stat.label;
  return PLATFORM_LABEL[key] ?? key;
}

/**
 * 字符串 scope 解析（scopeInfo 缺失时的兜底）。
 *
 * v0.19.1 起作用域有三种：global / intent:<意图> / platform:<平台>|intent:<意图>。
 * 旧后端只给字符串、新后端可能只给 scopeInfo —— 两条路都要能显示。
 * @param {unknown} scope - 原始作用域字符串。
 * @returns {{global:boolean, platform:string|null, intent:string|null}} 解析结果。
 */
function parseScopeText(scope) {
  if (typeof scope !== 'string' || !scope) return { global: false, platform: null, intent: null };
  if (scope === 'global') return { global: true, platform: null, intent: null };
  const out = { global: false, platform: null, intent: null };
  for (const part of scope.split('|')) {
    const text = part.trim();
    if (text === 'global') out.global = true;
    else if (text.startsWith('platform:')) out.platform = text.slice('platform:'.length).trim() || null;
    else if (text.startsWith('intent:')) out.intent = text.slice('intent:'.length).trim() || null;
  }
  return out;
}

/**
 * 规则作用域展示名（v0.19.1：平台 + 意图，例如「亚马逊 · 换货 / 补件」）。
 *
 * scopeInfo 优先（后端随规则下发），没有才解析 scope 字符串；两层都认不出时
 * 原样显示 scope，至少要让人看到规则挂在哪个串上。
 * @param {unknown} scope - 原始作用域。
 * @param {object} [scopeInfo] - 后端给的 {global, platform, intent}。
 * @returns {string} 展示名。
 */
function scopeLabel(scope, scopeInfo) {
  const info = scopeInfo && typeof scopeInfo === 'object'
    ? {
      global: scopeInfo.global === true,
      platform: typeof scopeInfo.platform === 'string' && scopeInfo.platform ? scopeInfo.platform : null,
      intent: typeof scopeInfo.intent === 'string' && scopeInfo.intent ? scopeInfo.intent : null,
    }
    : parseScopeText(scope);
  const parts = [];
  if (info.platform) parts.push(platformLabel(info.platform));
  if (info.intent) parts.push(intentLabel(info.intent));
  if (parts.length > 0) return parts.join(' · ');
  if (info.global || scope === 'global') return '全局';
  return typeof scope === 'string' && scope ? scope : DASH;
}

/** 取第一个可用的数字（null / undefined / 空串 / NaN 都跳过）。 */
function finiteOr(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** 取第一个非空字符串（给「常用句 top / 后端摘要」两种来源合并用）。 */
function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/** 一条规则说成一句话：kind 决定 from/to 怎么摆。 */
function ruleText(rule) {
  if (!rule || typeof rule !== 'object') return DASH;
  const from = typeof rule.from === 'string' ? rule.from : '';
  const to = typeof rule.to === 'string' ? rule.to : '';
  if (rule.kind === 'drop') return '删：' + (from || DASH);
  if (rule.kind === 'insert') return '加：' + (to || DASH);
  if (rule.kind === 'replace') return (from || DASH) + ' → ' + (to || DASH);
  return from || to || DASH;
}

/** 字符串标签列表 → chips。 */
function tagChips(tags) {
  const list = Array.isArray(tags) ? tags.filter((tag) => typeof tag === 'string' && tag) : [];
  if (list.length === 0) return node('span', { class: 'muted', text: DASH });
  return node('div', { class: 'chips' }, list.map((tag) => badge(tag, 'idle')));
}

/** 周报里的 {tag,count} 列表 → chips（带次数）。 */
function countChips(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return node('span', { class: 'muted', text: DASH });
  return node(
    'div',
    { class: 'chips' },
    list.map((entry) => badge(String(entry?.tag ?? entry?.text ?? DASH) + ' · ' + num(entry?.count), 'idle')),
  );
}

/** 周报里的 {text,count} 短语列表 → 逐行文本（完整内容放 title）。 */
function phraseList(entries) {
  const list = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry.text === 'string') : [];
  if (list.length === 0) return node('div', { class: 'muted', text: DASH });
  return node(
    'div',
    {},
    list.slice(0, 6).map((entry) =>
      node('div', { class: 'muted', text: truncate(entry.text, 80) + '（' + num(entry.count) + '）', title: entry.text }),
    ),
  );
}

/** 逐条结果里的 removed / added：两行短文本，完整内容放 title。 */
function diffLines(entry) {
  const removed = Array.isArray(entry.removed) ? entry.removed.filter((text) => typeof text === 'string') : [];
  const added = Array.isArray(entry.added) ? entry.added.filter((text) => typeof text === 'string') : [];
  if (removed.length === 0 && added.length === 0) return [node('span', { class: 'muted', text: DASH })];
  const lines = [];
  if (removed.length > 0) {
    lines.push(
      node('div', {
        class: 'muted',
        text: '删：' + removed.slice(0, 2).map((text) => truncate(text, 18)).join('；'),
        title: removed.join('\n\n'),
      }),
    );
  }
  if (added.length > 0) {
    lines.push(
      node('div', {
        class: 'muted',
        text: '加：' + added.slice(0, 2).map((text) => truncate(text, 18)).join('；'),
        title: added.join('\n\n'),
      }),
    );
  }
  return lines;
}

/* ── 周选择：从最新一期往回推 12 个 ISO 周 ───────────────────────────────── */

/** 一个日期所属的 ISO 周键（YYYY-Www）。 */
function isoWeekKey(date) {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const firstDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNum + 3);
  const week = 1 + Math.round((target.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
  return target.getUTCFullYear() + '-W' + String(week).padStart(2, '0');
}

/**
 * 从最新一期往回推最近 count 个 ISO 周键。
 * 服务端只保留最近 12 份报告，所以这里最多也就 12 个；认不出的周键返回空数组。
 */
function recentWeeks(latestKey, count = 12) {
  const match = /^(\d{4})-W(\d{2})$/.exec(String(latestKey ?? ''));
  if (!match) return [];
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (!Number.isInteger(week) || week < 1 || week > 53) return [];
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4DayNum = (jan4.getUTCDay() + 6) % 7;
  const monday = new Date(jan4.getTime() - jan4DayNum * 86_400_000 + (week - 1) * 7 * 86_400_000);
  const out = [];
  for (let index = 0; index < count; index += 1) {
    out.push(isoWeekKey(new Date(monday.getTime() - index * 7 * 86_400_000)));
  }
  return out;
}

/* ── 取数：四份数据各自成败 ─────────────────────────────────────────────── */

async function loadStatus() {
  try {
    const data = await get('/learning/status');
    state.status = data && typeof data === 'object' ? data : null;
    // browser / deepDraft 是新加的两块：单独存一份，免得被「报告接口顺带回的 status」覆盖掉。
    if (data?.browser && typeof data.browser === 'object') state.browser = data.browser;
    // 契约 §6.1 里 deepDraft 是 status 顶层字段；个别实现可能塞进 browser 里，两种都认。
    const deep = data?.deepDraft ?? data?.browser?.deepDraft ?? null;
    if (deep && typeof deep === 'object') state.deepDraft = deep;
    // v0.19.1：顶层 style 摘要（含 platforms[]，带 label / browserReplies / draftsReplies）。
    if (data?.style && typeof data.style === 'object') state.styleStats = data.style;
    state.statusError = null;
  } catch (cause) {
    state.status = null;
    state.statusError = cause;
  }
}

/** 报告接口同时回 status：顺手把状态刷新一份，省掉一次请求。 */
async function loadReport() {
  try {
    const data = await get('/learning/report', toQuery({ week: state.week || 'latest' }));
    state.report = data?.report ?? null;
    state.reportStatus = data?.status && typeof data.status === 'object' ? data.status : null;
    if (state.reportStatus) {
      state.status = state.reportStatus;
      // 报告接口顺带回的 status 不一定带新字段：有就更新，没有就保留上面 loadStatus 拿到的。
      if (state.reportStatus.browser && typeof state.reportStatus.browser === 'object') {
        state.browser = state.reportStatus.browser;
      }
      if (state.reportStatus.deepDraft && typeof state.reportStatus.deepDraft === 'object') {
        state.deepDraft = state.reportStatus.deepDraft;
      }
      if (state.reportStatus.style && typeof state.reportStatus.style === 'object') {
        state.styleStats = state.reportStatus.style;
      }
    }
    state.reportError = null;
  } catch (cause) {
    state.report = null;
    state.reportError = cause;
  }
}

async function loadProfile() {
  try {
    state.profile = await get('/learning/profile');
    state.profileError = null;
  } catch (cause) {
    state.profile = null;
    state.profileError = cause;
  }
}

async function loadOutcomes() {
  try {
    state.outcomes = await get(
      '/learning/outcomes',
      toQuery({ days: OUTCOME_DAYS, signal: state.signal, limit: OUTCOME_LIMIT }),
    );
    state.outcomesError = null;
  } catch (cause) {
    state.outcomes = null;
    state.outcomesError = cause;
  }
}

/** 口吻记忆（v0.19）：旧后端 404 时只让「口吻记忆」面板降级，不影响整页。 */
async function loadStyle() {
  try {
    state.styleInfo = await get('/learning/style');
    state.styleError = null;
  } catch (cause) {
    state.styleInfo = null;
    state.styleError = cause;
  }
}

/** 浏览器复盘运行状态：running 时由 syncBrowserPolling 开 3 秒轮询。 */
async function loadBrowserStatus() {
  try {
    state.browserStatus = await get('/learning/browser/status');
    state.browserStatusError = null;
  } catch (cause) {
    state.browserStatus = null;
    state.browserStatusError = cause;
  }
}

/**
 * 设置页里的浏览器复盘默认值：这里只读，用来决定「每家店最多读几条、一次最多几家」。
 * 读不到就用契约默认（0 = 全部店铺、每店 50 条），不让跑一次复盘卡在设置接口上。
 */
async function loadLearningSettings() {
  try {
    const data = await get('/settings');
    const learning = data?.settings?.learning;
    state.learningSettings = learning && typeof learning === 'object' ? learning : null;
  } catch {
    state.learningSettings = null;
  }
}

/** 整页刷新（外壳的自动刷新与顶栏刷新都走这里）。 */
async function refresh() {
  await Promise.all([
    loadStatus(),
    loadReport(),
    loadProfile(),
    loadOutcomes(),
    loadStyle(),
    loadBrowserStatus(),
    loadLearningSettings(),
  ]);
  syncWeekOptions();
  syncBrowserPlatforms();
  syncBrowserRun();
  syncBrowserPolling();
  renderBody();
}

/* ── 动作 ───────────────────────────────────────────────────────────────── */

/** 立即复盘：手动跑一次周复盘，等它跑完再刷新。 */
async function runWeekly() {
  if (state.busy) return;
  state.busy = 'run';
  renderBody();
  try {
    const data = await post('/learning/run', {});
    const week = data?.report?.week;
    toast(week ? '复盘完成：' + week : '复盘完成，但本期没有可复盘的样本');
  } catch (cause) {
    toast('复盘失败：' + cause.message, 'error');
  } finally {
    state.busy = null;
    await refresh();
  }
}

/** 立即压缩：规则衰减、退役、折叠老周报。不可撤销，所以先确认。 */
async function compact() {
  if (state.busy) return;
  const ok = window.confirm(
    '立即压缩学习记忆？\n\n'
      + '会把规则支持度做衰减、退役长期没用到的规则，并把超过保留数量的周报折叠进「去年同期」摘要。\n'
      + '这一步不可撤销，但不会影响已经生成的草稿。',
  );
  if (!ok) return;
  state.busy = 'compact';
  renderBody();
  try {
    const data = await post('/learning/compact', {});
    state.lastCompact = data?.summary && typeof data.summary === 'object' ? data.summary : null;
    const summary = state.lastCompact;
    if (summary && Number.isFinite(Number(summary.beforeBytes)) && Number.isFinite(Number(summary.afterBytes))) {
      toast('压缩完成：' + num(summary.beforeBytes) + ' → ' + num(summary.afterBytes) + ' 字节');
    } else {
      toast('压缩完成');
    }
  } catch (cause) {
    toast('压缩失败：' + cause.message, 'error');
  } finally {
    state.busy = null;
    await refresh();
  }
}

/** 采纳 / 忽略 / 停用 / 启用一条规则。 */
async function updateRule(id, action) {
  try {
    await patch('/learning/rules/' + encodeURIComponent(id), { action });
    toast(RULE_ACTION_LABEL[action] ?? '已更新');
    await refresh();
  } catch (cause) {
    toast('规则更新失败：' + cause.message, 'error');
  }
}

/* ── 浏览器复盘（v0.19）：平台 / 周 / 滚动窗口 / 运行与轮询 ──────────────── */

/** 平台清单：服务端给什么用什么，一个都没有时退回亚马逊（旧后端下也让表单能画出来）。 */
function browserPlatforms() {
  const list = state.browser?.platforms;
  const clean = Array.isArray(list)
    ? list.filter((platform) => platform && typeof platform === 'object'
      && typeof platform.id === 'string' && platform.id)
    : [];
  return clean.length > 0 ? clean : BROWSER_PLATFORM_FALLBACK;
}

/** 当前勾选的平台 id：用户没动过时用平台清单里 defaultOn 的（契约 §6.2）。 */
function selectedPlatforms() {
  if (Array.isArray(state.browserForm.platforms)) return state.browserForm.platforms;
  return browserPlatforms()
    .filter((platform) => platform.defaultOn !== false && platform.supported !== false)
    .map((platform) => platform.id);
}

/** 窗口天数收敛到 1..21；坏值回落到默认 7。 */
function clampBrowserWindowDays(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(parsed)) return BROWSER_WINDOW_DAYS.fallback;
  return Math.min(BROWSER_WINDOW_DAYS.max, Math.max(BROWSER_WINDOW_DAYS.min, parsed));
}

/** 最近若干个「完整」ISO 周：当前周还没过完，从上一周算起（契约 §6.2 的默认值）。 */
function completedWeeks(count = 12) {
  return recentWeeks(isoWeekKey(new Date()), count + 1).slice(1);
}

/** 周选择当前应提交的 ISO 周：用户选的还在列表里就用它，否则用最近一个完整周。 */
function browserWeekValue() {
  const weeks = completedWeeks();
  const chosen = state.browserForm.week;
  return weeks.includes(chosen) ? chosen : weeks[0] ?? '';
}

/** 设置页里配置的运行默认值（读不到就用契约默认）。 */
function browserRunDefaults() {
  const config = state.learningSettings?.browserReview;
  const maxPerStore = Number(config?.maxPerStore);
  const maxStores = Number(config?.maxStores);
  return {
    maxPerStore: Number.isInteger(maxPerStore) && maxPerStore >= 1 && maxPerStore <= 200
      ? maxPerStore
      : BROWSER_MAX_PER_STORE_FALLBACK,
    maxStores: Number.isInteger(maxStores) && maxStores >= 0 ? maxStores : BROWSER_MAX_STORES_FALLBACK,
  };
}

/** 一次运行结束时弹一条汇总 toast；同一次 run 只弹一遍（轮询与请求返回都可能报同一次结束）。 */
function toastBrowserResult(run) {
  if (!run || typeof run !== 'object') return;
  if (run.runId && state.browserToastedRun === run.runId) return;
  state.browserToastedRun = run.runId ?? state.browserToastedRun;
  const totals = run.totals && typeof run.totals === 'object' ? run.totals : {};
  const errorMessage = run.error
    ? (typeof run.error === 'string' ? run.error : run.error.message ?? run.error.kind ?? '未知错误')
    : '';
  if (run.status === 'failed' || (errorMessage && !Number.isFinite(Number(totals.stores)))) {
    toast('浏览器复盘失败：' + (errorMessage || '未知错误'), 'error');
    return;
  }
  const partial = run.status === 'partial' ? '（部分店铺失败）' : '';
  toast(
    '浏览器复盘完成' + partial
      + '：' + num(totals.storesOk) + '/' + num(totals.stores) + ' 家店 · '
      + num(totals.conversations) + ' 条会话 · ' + num(totals.replies) + ' 条真实回复',
  );
}

/**
 * 跑一次浏览器复盘。
 *
 * 这个请求会一家一家打开店铺，跑几分钟很正常：所以 api.call 单独给 10 分钟超时，
 * 并且**请求一发出就开始轮询** —— 否则要等几分钟才看得到第一条进度。
 * @returns {Promise<void>} 完成。
 */
async function runBrowserReview() {
  if (state.browserBusy || state.browserStatus?.running === true) return;
  if (state.browser?.enabled === false) {
    toast('浏览器复盘已在设置页关闭：先在那里打开', 'error');
    return;
  }
  const platforms = selectedPlatforms();
  if (platforms.length === 0) {
    toast('至少选一个平台', 'error');
    return;
  }
  const defaults = browserRunDefaults();
  const rolling = state.browserForm.mode === BROWSER_ROLLING;
  const body = {
    platforms,
    windowDays: clampBrowserWindowDays(state.browserForm.windowDays),
    maxStores: defaults.maxStores,
    maxPerStore: defaults.maxPerStore,
    saveOutcomes: state.browserForm.saveOutcomes !== false,
    learnStyle: state.browserForm.learnStyle !== false,
  };
  if (!rolling) {
    const week = browserWeekValue();
    if (week) body.week = week;
  }
  state.browserBusy = true;
  // 先乐观画成「正在跑」：按钮立刻变「抓取中…」、取消可用，进度由轮询补齐。
  state.browserStatus = { running: true, run: state.browserRun };
  renderBody();
  startBrowserPoll();
  try {
    const data = await call('POST', '/learning/browser/run', {
      body,
      timeoutMs: BROWSER_RUN_TIMEOUT_MS,
    });
    if (data?.run && typeof data.run === 'object') state.browserRun = data.run;
    toastBrowserResult(data?.run);
  } catch (cause) {
    if (cause?.status === 404) {
      toast('后端还没有浏览器复盘接口：可能还没重启 DSH', 'error');
    } else {
      toast('浏览器复盘失败：' + cause.message, 'error');
    }
  } finally {
    state.browserBusy = false;
    await refresh();
  }
}

/** 取消正在跑的浏览器复盘：服务端会在当前店铺做完后停下。 */
async function cancelBrowserReview() {
  try {
    const data = await post('/learning/browser/cancel', {});
    if (data?.cancelled === false) toast('当前没有在跑的浏览器复盘');
    else toast('已请求取消：当前这家店读完就停');
  } catch (cause) {
    toast('取消失败：' + cause.message, 'error');
  }
}

/* ── 浏览器复盘轮询（每 3 秒；页面切走自动停表） ──────────────────────────── */

/** 停表。 */
function stopBrowserPoll() {
  if (state.browserPoll !== null) {
    clearInterval(state.browserPoll);
    state.browserPoll = null;
  }
}

/**
 * 开表：每 3 秒拉一次 /learning/browser/status。
 * 只重画进度区，不整页重画 —— 否则正在输入的窗口天数会丢焦点。
 */
function startBrowserPoll() {
  if (state.browserPoll !== null) return;
  state.browserPoll = setInterval(async () => {
    // 页面切走（进度容器没了）就停表；切回来时 refresh() 会按 running 重新开。
    if (!document.getElementById('browser-review-progress')) {
      stopBrowserPoll();
      return;
    }
    if (document.visibilityState !== 'visible') return;
    try {
      const data = await get('/learning/browser/status');
      state.browserStatus = data && typeof data === 'object' ? data : null;
      state.browserStatusError = null;
      if (data?.run && typeof data.run === 'object') state.browserRun = data.run;
      renderBrowserProgress();
      if (data?.running !== true) {
        stopBrowserPoll();
        await Promise.all([loadStatus(), loadStyle()]);
        renderBody();
        toastBrowserResult(data?.run);
      }
    } catch {
      /* 单次失败不打断轮询：网络抖动过去就恢复了。 */
    }
  }, BROWSER_POLL_MS);
}

/** 按服务端状态决定开/停轮询（请求在途时也开着，取消按钮才能及时变灰）。 */
function syncBrowserPolling() {
  if (state.browserStatus?.running === true || state.browserBusy) startBrowserPoll();
  else stopBrowserPoll();
}

/** 把「正在跑 / 上一次」的摘要同步到面板：浏览器状态接口优先，其次 status.browser.lastRun。 */
function syncBrowserRun() {
  const candidate = state.browserStatus?.run && typeof state.browserStatus.run === 'object'
    ? state.browserStatus.run
    : state.browser?.lastRun && typeof state.browser.lastRun === 'object'
      ? state.browser.lastRun
      : null;
  if (candidate) state.browserRun = candidate;
}

/** 用户还没动过平台勾选时，按平台清单的 defaultOn 初始化一次。 */
function syncBrowserPlatforms() {
  if (Array.isArray(state.browserForm.platforms)) return;
  if (!state.browser) return;
  const defaults = browserPlatforms()
    .filter((platform) => platform.defaultOn !== false && platform.supported !== false)
    .map((platform) => platform.id);
  state.browserForm.platforms = defaults.length > 0 ? defaults : [BROWSER_PLATFORM_FALLBACK[0].id];
}

/* ── 渲染：状态行 / 浏览器复盘 / 口吻记忆 / 报告 / 修改方式 / 逐条结果 / 规则 / 记忆体 ── */

/**
 * 口吻记忆的「摘要快照」：优先完整文档（GET /learning/style），
 * 其次 /learning/status 里 browser.style 的小快照；两边都没有返回 null。
 * @returns {object|null} { bytes, version, updatedAt, replies, generations }。
 */
function styleSnapshot() {
  const doc = state.styleInfo?.style;
  if (doc && typeof doc === 'object') {
    const global = doc.global && typeof doc.global === 'object' ? doc.global : {};
    return {
      bytes: doc.bytes ?? state.styleInfo?.bytes ?? null,
      version: doc.version ?? null,
      updatedAt: doc.updatedAt ?? null,
      replies: global.replies ?? null,
      generations: doc.generations ?? null,
    };
  }
  // v0.19.1：/learning/status 顶层的 style 摘要（含 platforms[]）比 browser.style 更新、更全。
  const stats = state.styleStats;
  if (stats && typeof stats === 'object'
    && (Number.isFinite(Number(stats.replies)) || Number.isFinite(Number(stats.bytes)))) {
    return stats;
  }
  const snapshot = state.browser?.style;
  return snapshot && typeof snapshot === 'object' ? snapshot : null;
}

/**
 * 状态行第二行：浏览器复盘 / 口吻记忆 / 深度回复。
 *
 * 这三项都是 v0.19 的新字段，旧后端一个都没有 —— 全缺时返回 null，不占一行空白。
 * @returns {HTMLElement|null} 节点。
 */
function browserStatusLine() {
  const browser = state.browser && typeof state.browser === 'object' ? state.browser : null;
  const deep = state.deepDraft && typeof state.deepDraft === 'object' ? state.deepDraft : null;
  // v0.19.1：分平台口吻样本（只有后端给了平台桶才出现）。
  const platformLine = platformMemoryLine();
  if (!browser && !deep && !platformLine) return null;
  const parts = [];
  const lastRun = browser?.lastRun && typeof browser.lastRun === 'object' ? browser.lastRun : null;
  if (browser) {
    parts.push(
      '浏览器复盘：'
        + (lastRun?.finishedAt
          ? '上次 ' + dateTime(lastRun.finishedAt) + '（' + relative(lastRun.finishedAt) + '）'
          : lastRun ? '上次状态 ' + (lastRun.status ?? DASH) : '还没跑过'),
    );
  }
  const style = styleSnapshot();
  parts.push(
    '口吻记忆 '
      + (Number.isFinite(Number(style?.replies))
        ? num(style.replies) + ' 条'
        : Number.isFinite(Number(style?.bytes)) ? num(style.bytes) + ' 字节' : '还没有'),
  );
  if (platformLine) parts.push(platformLine);
  if (deep) {
    parts.push(
      '深度回复 ' + (DEEP_MODE_LABEL[deep.mode] ?? deep.mode ?? DASH)
        + '（' + (deep.available === true ? 'LLM 可用' : deep.available === false ? 'LLM 不可用' : 'LLM 状态未知') + '）',
    );
  }
  return node('div', { class: 'muted' }, [node('span', { text: parts.join(' · ') })]);
}

/** 顶部状态行：开关、档位、下次时间、上次复盘时间；关闭时给去设置页的入口。 */
function statusLine() {
  const status = state.status;
  if (status && typeof status === 'object') {
    const schedule = status.schedule && typeof status.schedule === 'object' ? status.schedule : {};
    const weekday = WEEKDAY_LABEL[(Number(schedule.weekday) || 1) - 1];
    const parts = [];
    parts.push(status.enabled === false ? '自动复盘与学习已关闭' : '自动复盘与学习已开启');
    parts.push('套用档位：' + (APPLY_MODE_LABEL[status.applyMode] ?? status.applyMode ?? DASH));
    if (weekday && schedule.time) parts.push('每周' + weekday + ' ' + schedule.time + ' 自动复盘');
    if (status.lastWeeklyAt) parts.push('上次 ' + dateTime(status.lastWeeklyAt) + '（' + relative(status.lastWeeklyAt) + '）');
    if (status.nextWeeklyAt) parts.push('下次 ' + dateTime(status.nextWeeklyAt));
    if (status.running) parts.push('正在复盘…');
    const line = node('div', { class: 'muted' }, [node('span', { text: parts.join(' · ') })]);
    const nodes = [line];
    const browserLine = browserStatusLine();
    if (browserLine) nodes.push(browserLine);
    if (status.lastError) {
      nodes.push(
        node('div', { class: 'banner banner-error' }, [
          node('strong', { text: '最近一次自动复盘失败' }),
          node('span', {
            text: '（' + (status.lastError.at ? dateTime(status.lastError.at) : '时间未知') + '）'
              + (status.lastError.message ?? ''),
          }),
        ]),
      );
    }
    if (status.enabled === false) {
      nodes.push(
        node('div', { class: 'banner' }, [
          node('span', { text: '当前关闭：不会自动复盘，草稿生成也不会套用学习规则；手动复盘仍然可用。' }),
          button('去设置页打开', () => {
            location.hash = '#/settings';
          }),
        ]),
      );
    }
    return node('div', {}, nodes);
  }
  if (state.statusError) {
    return node('div', { class: 'banner banner-warn' }, [
      node('span', {
        text: '读不到学习服务状态（' + state.statusError.message + '）。报告、规则与逐条结果会各自尝试加载；'
          + '如果这是旧版后端，请重启 DSH 后再看。',
      }),
    ]);
  }
  return null;
}

/* ── 浏览器复盘（v0.19）：选平台与周 → 打开全部店铺 → 只读抓取真实回复 ──────── */

/**
 * 一个平台 chip：未接入灰掉；verified=false 标「需现场校准」（契约 §6.2）。
 * @param {object} platform - { id, label, supported, verified, note }。
 * @param {boolean} running - 正在跑时全部禁用。
 * @returns {HTMLElement} chip。
 */
function platformChip(platform, running) {
  const supported = platform.supported !== false;
  const active = selectedPlatforms().includes(platform.id);
  const children = [node('span', { text: platform.label ?? platform.id ?? DASH })];
  if (!supported) children.push(badge('未接入', 'idle'));
  else if (platform.verified === false) children.push(badge('需现场校准', 'warn'));
  const chip = node('button', {
    type: 'button',
    class: 'chip browser-chip' + (active ? ' is-active' : '') + (supported ? '' : ' is-disabled'),
    title: platform.note
      || (supported
        ? '点击' + (active ? '取消勾选' : '勾选') + (platform.label ?? platform.id ?? '')
        : '这个平台还没有接入复盘能力'),
    disabled: !supported || running,
  }, children);
  if (supported && !running) chip.addEventListener('click', () => toggleBrowserPlatform(platform.id));
  return chip;
}

/** 切换一个平台的勾选（至少留一个：全不选时按钮会灰着，原因还看不出来）。 */
function toggleBrowserPlatform(id) {
  const current = selectedPlatforms();
  const next = current.includes(id) ? current.filter((platformId) => platformId !== id) : [...current, id];
  if (next.length === 0) {
    toast('至少要选一个平台', 'error');
    return;
  }
  state.browserForm.platforms = next;
  renderBody();
}

/** 按钮旁的一句说明：正在抓 / 读不到状态 / 只读声明。 */
function browserRunningHint(running) {
  if (running) {
    const stores = Array.isArray(state.browserRun?.stores) ? state.browserRun.stores.length : 0;
    return '正在逐店打开紫鸟窗口（只读）' + (stores > 0 ? '：共 ' + num(stores) + ' 家店' : '') + '，进度每 3 秒刷新。';
  }
  if (state.browserStatusError) {
    return '读不到运行状态（' + state.browserStatusError.message + '）；旧版后端请重启 DSH 后再看。';
  }
  return '抓取只读：打开会话、滚动历史，不点发送 / 归档 / 删除。';
}

/** 一家店一行：状态、读到多少会话/回复、用时、错误。 */
function browserStoreRow(store) {
  const status = store.status === 'ok' ? 'done' : store.status;
  const errorText = store.error
    ? (typeof store.error === 'string' ? store.error : store.error.message ?? store.error.kind ?? '失败')
    : (store.note ?? DASH);
  return node('tr', {}, [
    node('td', {
      class: 'cell-subject',
      text: store.storeName || store.storeId || DASH,
      title: [store.storeName, store.storeId].filter(Boolean).join(' · '),
    }),
    node('td', {}, [
      badge(BROWSER_STORE_STATUS_LABEL[status] ?? store.phase ?? status ?? DASH, BROWSER_STORE_STATUS_TONE[status] ?? 'idle'),
    ]),
    node('td', { text: num(store.conversations) }),
    node('td', { text: num(store.replies) }),
    node('td', { text: Number.isFinite(Number(store.durationMs)) ? ms(store.durationMs) : DASH }),
    node('td', {
      class: store.error ? 'cell-overdue' : 'muted',
      text: truncate(errorText, 60),
      title: errorText,
    }),
  ]);
}

/**
 * 进度区的节点：运行中画进度条 + 门店表；跑完画结果摘要（含 totals 与 learn）；
 * 一次都没跑过时说明怎么开始。
 * @returns {Array<HTMLElement>} 节点。
 */
function browserProgressNodes() {
  const running = state.browserStatus?.running === true || state.browserBusy;
  const run = state.browserRun && typeof state.browserRun === 'object' ? state.browserRun : null;
  const nodes = [];
  if (!run) {
    nodes.push(node('div', {
      class: 'muted',
      text: running
        ? '正在启动：服务端开始逐店列会话后，这里会出现进度。'
        : '还没有跑过浏览器复盘：选好平台与周，点「打开全部店铺并学习」开始。',
    }));
    return nodes;
  }
  const totals = run.totals && typeof run.totals === 'object' ? run.totals : {};
  const stores = Array.isArray(run.stores) ? run.stores.filter((store) => store && typeof store === 'object') : [];
  const totalStores = stores.length > 0 ? stores.length : Number(totals.stores) || 0;
  const doneStores = stores.filter((store) => store.status && store.status !== 'pending').length;
  const sumOf = (key) => (stores.length > 0
    ? stores.reduce((sum, store) => sum + (Number(store[key]) || 0), 0)
    : Number(totals[key]) || 0);
  const conversations = sumOf('conversations');
  const replies = sumOf('replies');
  const progress = totalStores > 0 ? Math.round((doneStores / totalStores) * 100) : 0;
  const window = run.window && typeof run.window === 'object' ? run.window : {};

  nodes.push(
    node('div', { class: 'browser-progress-head' }, [
      badge(
        running ? '抓取中' : run.status === 'failed' ? '失败' : run.status === 'partial' ? '部分完成' : '完成',
        running ? 'warn' : run.status === 'failed' ? 'error' : run.status === 'partial' ? 'warn' : 'ok',
      ),
      node('span', {
        class: 'muted',
        text: '窗口 ' + (window.from ?? DASH) + ' ~ ' + (window.to ?? DASH)
          + (window.week ? '（' + window.week + '）' : '')
          + (Number.isFinite(Number(window.days)) ? ' · ' + num(window.days) + ' 天' : ''),
      }),
    ]),
  );

  if (running) {
    nodes.push(
      node('div', { class: 'patrol-bar browser-bar' }, [
        node('div', { class: 'patrol-bar-fill', style: 'width:' + progress + '%' }),
      ]),
    );
    nodes.push(
      node('div', { class: 'browser-progress-meta muted' }, [
        node('span', { text: '门店 ' + num(doneStores) + '/' + num(totalStores) }),
        node('span', { text: '已读到 ' + num(conversations) + ' 条会话' }),
        node('span', { text: '已抓到 ' + num(replies) + ' 条真实回复' }),
        run.startedAt
          ? node('span', { text: '开始于 ' + dateTime(run.startedAt) + '（' + relative(run.startedAt) + '）' })
          : null,
      ]),
    );
  }

  if (stores.length > 0) {
    nodes.push(
      node('div', { class: 'table-wrap' }, [
        node('table', { class: 'table browser-stores' }, [
          node('thead', {}, [
            node('tr', {}, [
              node('th', { text: '店铺' }),
              node('th', { text: '状态' }),
              node('th', { text: '会话' }),
              node('th', { text: '回复' }),
              node('th', { text: '用时' }),
              node('th', { text: '错误' }),
            ]),
          ]),
          node('tbody', {}, stores.map((store) => browserStoreRow(store))),
        ]),
      ]),
    );
  }

  if (!running) {
    // learn 的形状兼容两版：契约 §2.3 的扁平口径（styleAdded/confirmed/modified）与
    // lib/learning.js 现在的分组口径（style{replies} / outcomes{recorded,accepted,modified}）。
    const learn = run.learn && typeof run.learn === 'object' ? run.learn : null;
    const learnedStyle = learn?.style && typeof learn.style === 'object' ? learn.style : null;
    const learnedOutcomes = learn?.outcomes && typeof learn.outcomes === 'object' ? learn.outcomes : null;
    const learnedPhrases = Number.isFinite(Number(learnedStyle?.replies))
      ? num(learnedStyle.replies) + ' 条回复进入口吻记忆'
      : learn && Number.isFinite(Number(learn.styleAdded))
        ? num(learn.styleAdded) + ' 句新常用句'
        : null;
    const outcomeText = learnedOutcomes
      ? '记录 ' + num(learnedOutcomes.recorded) + ' 条 · 确认 ' + num(learnedOutcomes.accepted)
        + ' · 修改 ' + num(learnedOutcomes.modified)
        + (Number.isFinite(Number(learnedOutcomes.skipped)) ? ' · 跳过 ' + num(learnedOutcomes.skipped) : '')
      : learn && (Number.isFinite(Number(learn.confirmed)) || Number.isFinite(Number(learn.modified)))
        ? '确认 ' + num(learn.confirmed) + ' · 修改 ' + num(learn.modified)
        : null;
    const reportWeek = learnedOutcomes === null ? (learn?.report?.week ?? learn?.reportWeek ?? null) : learn?.report?.week ?? null;
    const learnErrors = Array.isArray(learn?.errors) ? learn.errors.filter((entry) => typeof entry === 'string' && entry) : [];
    const summary = [
      ['店铺', num(totals.storesOk) + ' 成功 / ' + num(totals.storesFailed) + ' 失败 · 共 ' + num(totals.stores) + ' 家'],
      ['会话与回复', num(totals.conversations) + ' 条会话 · ' + num(totals.replies) + ' 条真实回复'],
      ['没有回复的会话', num(totals.skippedNoReply) + ' 条被跳过（窗口内我们没发过回复）'],
      ['口吻记忆', learnedPhrases],
      ['更新草稿结果', outcomeText],
      ['刷新周报', typeof reportWeek === 'string' && reportWeek ? reportWeek : null],
      ['用时', Number.isFinite(Number(run.durationMs)) ? ms(run.durationMs) : null],
      ['完成时间', run.finishedAt ? dateTime(run.finishedAt) + '（' + relative(run.finishedAt) + '）' : null],
      ['运行 id', typeof run.runId === 'string' && run.runId ? run.runId : null],
    ];
    nodes.push(
      node('div', { class: 'browser-result' }, [
        node('h3', { text: '这次的结果' }),
        kv(summary),
      ]),
    );
    if (learnErrors.length > 0) {
      nodes.push(
        node('div', { class: 'banner banner-warn' }, [
          node('strong', { text: '这次有几步没做成' }),
          node('span', { text: learnErrors.slice(0, 3).join('；') }),
        ]),
      );
    }
    if (run.error) {
      const message = typeof run.error === 'string' ? run.error : run.error.message ?? run.error.kind ?? '未知错误';
      nodes.push(
        node('div', { class: 'banner banner-error' }, [
          node('strong', { text: '这次没跑成' }),
          node('span', { text: message }),
        ]),
      );
    }
  }
  return nodes;
}

/** 轮询到新进度时只重画进度区：整页重画会打断正在输入的窗口天数。 */
function renderBrowserProgress() {
  const container = document.getElementById('browser-review-progress');
  if (!container) return;
  clear(container);
  for (const child of browserProgressNodes()) container.appendChild(child);
}

/**
 * 「浏览器复盘 · 按周学习真实回复」面板（放在「本期复盘」之前）。
 *
 * 后端还没实现（旧版）时只画一条说明，不挡页面其余部分；正在跑时每 3 秒轮询进度，
 * 页面切走后轮询自动停（见 startBrowserPoll）。
 * @returns {HTMLElement} 面板。
 */
function browserReviewSection() {
  const browser = state.browser;
  const body = [];
  if (!browser) {
    body.push(
      emptyState(
        '浏览器复盘还不可用',
        '后端没有返回浏览器复盘状态（GET /learning/status 里没有 browser 块），可能还是旧版本：重启 DSH 后再看。'
          + (state.statusError ? '接口返回：' + state.statusError.message : ''),
        [button('重试', () => refresh().catch((cause) => toast('刷新失败：' + cause.message, 'error')))],
      ),
    );
    return panel('浏览器复盘 · 按周学习真实回复', badge('后端未启用', 'warn'), body);
  }
  const running = browser.running === true || state.browserStatus?.running === true || state.browserBusy;
  const enabled = browser.enabled !== false;
  const platforms = browserPlatforms();
  const platformIds = selectedPlatforms();

  body.push(
    node('div', {
      class: 'muted',
      text: '选择平台与周 → 打开该平台全部店铺 → 只读抓取买家消息与我们实际发出的回复；不发送、不修改平台数据。',
    }),
  );
  body.push(
    node('div', {
      class: 'muted browser-platform-training-hint',
      text: '亚马逊走浏览器复盘抓到的真实回复；其它平台（TikTok Shop / 沃尔玛 / SHEIN / TEMU）用周复盘里'
        + '「已确认发出」的草稿语料按平台训练口吻（设置页「用已确认发出的草稿按平台训练口吻」默认开着）。',
    }),
  );
  if (!enabled) {
    body.push(
      node('div', { class: 'banner banner-warn' }, [
        node('span', { text: '浏览器复盘已在设置页关闭：这里只能看上次的结果，要跑新的请先去设置页打开。' }),
        button('去设置页', () => {
          location.hash = '#/settings';
        }),
      ]),
    );
  }

  body.push(
    node('div', { class: 'field' }, [
      node('span', { class: 'field-label', text: '平台（可多选）' }),
      node('div', { class: 'chips browser-platforms' }, platforms.map((platform) => platformChip(platform, running))),
      node('div', {
        class: 'field-hint',
        text: '只抓已接入的平台；标「需现场校准」的平台第一次跑可能需要人工确认页面。',
      }),
    ]),
  );

  // 周选择：第一项是「最近 N 天（滚动）」，其余是最近若干个完整 ISO 周（与契约 §6.2 一致）。
  const weeks = completedWeeks();
  const weekEntries = [
    { value: BROWSER_ROLLING, label: '最近 N 天（滚动窗口）' },
    ...weeks.map((week) => ({ value: week, label: week + '（周一 ~ 周日）' })),
  ];
  const currentWeek = browserWeekValue();
  const weekValue = state.browserForm.mode === BROWSER_ROLLING
    ? BROWSER_ROLLING
    : (currentWeek || BROWSER_ROLLING);
  const weekSelect = select(weekEntries, weekValue, (value) => {
    if (value === BROWSER_ROLLING) {
      state.browserForm.mode = BROWSER_ROLLING;
    } else {
      state.browserForm.mode = 'week';
      state.browserForm.week = value;
    }
    renderBody();
  });
  weekSelect.id = 'browser-week';
  weekSelect.disabled = running;
  const rolling = state.browserForm.mode === BROWSER_ROLLING;
  const daysInput = node('input', {
    type: 'number',
    id: 'browser-window-days',
    min: String(BROWSER_WINDOW_DAYS.min),
    max: String(BROWSER_WINDOW_DAYS.max),
    step: '1',
    value: String(clampBrowserWindowDays(state.browserForm.windowDays)),
    disabled: !rolling || running,
    oninput: (event) => {
      state.browserForm.windowDays = clampBrowserWindowDays(event.target.value);
    },
  });
  body.push(
    node('div', { class: 'field-row browser-window-row' }, [
      node('label', { class: 'field' }, [
        node('span', { class: 'field-label', text: '按周 / 按天' }),
        weekSelect,
        node('span', {
          class: 'field-hint',
          text: rolling ? '按最近 N 天滚动回看（不用等某个周结束）。' : '按 ISO 周取周一到周日；结束日不超过今天。',
        }),
      ]),
      node('label', { class: 'field' }, [
        node('span', { class: 'field-label', text: '窗口天数（按天时生效）' }),
        daysInput,
        node('span', {
          class: 'field-hint',
          text: rolling ? '回看最近多少天（1–21，默认 7）。' : '选了具体周时以周为准，这一项不生效。',
        }),
      ]),
    ]),
  );

  body.push(
    node('div', { class: 'field-row browser-learn-row' }, [
      node('label', { class: 'field field-check' }, [
        node('input', {
          type: 'checkbox',
          id: 'browser-save-outcomes',
          checked: state.browserForm.saveOutcomes !== false,
          disabled: running,
          onchange: (event) => {
            state.browserForm.saveOutcomes = event.target.checked;
          },
        }),
        node('span', { class: 'field-label', text: '用真实回复更新草稿采用率' }),
        node('span', { class: 'field-hint', text: '把实际发出的回复与本地草稿对上，作为采用 / 修改信号。' }),
      ]),
      node('label', { class: 'field field-check' }, [
        node('input', {
          type: 'checkbox',
          id: 'browser-learn-style',
          checked: state.browserForm.learnStyle !== false,
          disabled: running,
          onchange: (event) => {
            state.browserForm.learnStyle = event.target.checked;
          },
        }),
        node('span', { class: 'field-label', text: '蒸馏口吻记忆' }),
        node('span', {
          class: 'field-hint',
          text: '只存聚合数字与脱敏后的通用句，不存买家姓名、订单号与整段原文。',
        }),
      ]),
    ]),
  );

  const runButton = button(running ? '抓取中…' : '打开全部店铺并学习', () => runBrowserReview(), 'primary');
  runButton.disabled = running || !enabled || platformIds.length === 0;
  const cancelButton = button('取消', () => cancelBrowserReview());
  cancelButton.disabled = !running;
  body.push(
    node('div', { class: 'actions browser-actions' }, [
      runButton,
      cancelButton,
      node('span', { class: 'muted', text: browserRunningHint(running) }),
    ]),
  );

  // 进度区：轮询只重画这一块（见 renderBrowserProgress）。
  body.push(node('div', { class: 'browser-review-progress', id: 'browser-review-progress' }, browserProgressNodes()));
  return panel(
    '浏览器复盘 · 按周学习真实回复',
    badge(
      running
        ? '抓取中'
        : browser.lastRun
          ? (Number.isFinite(Number(browser.lastRun?.totals?.cases))
            ? num(browser.lastRun.totals.cases) + ' 个会话'
            : '上次已结束')
          : '还没跑过',
      running ? 'warn' : browser.lastRun ? 'ok' : 'idle',
    ),
    body,
  );
}

/* ── 口吻记忆（v0.19）：真实回复蒸馏出来的写法 ─────────────────────────────── */

/** 口吻记忆文档：GET /learning/style 返回 { style, guidanceSample }，也兼容直接返回文档。 */
function styleDoc() {
  const info = state.styleInfo;
  if (!info || typeof info !== 'object') return null;
  if (info.style && typeof info.style === 'object') return info.style;
  if (info.global && typeof info.global === 'object') return info;
  return null;
}

/**
 * 分平台口吻记忆的数据行（v0.19.1）。
 *
 * 两份来源合并：
 *   1. GET /learning/style 的 style.platforms（完整桶：长度/问候/落款/来源计数）；
 *   2. GET /learning/style 的 guidanceSamples（生效范围：scope / platformReplies）。
 * 再叠加 GET /learning/status 的 style.platforms（摘要，带 label）做字段兜底。
 * 任一份缺失都还能画；两份都没有时返回空数组，由面板画空态 —— 旧版后端不白屏。
 * @returns {Array<object>} 每行 { id, label, replies, lengthMedian, greetingText, closingText,
 *   browserReplies, draftsReplies, lastAt, scope, platformReplies }。
 */
function platformMemoryRows() {
  const doc = styleDoc();
  const buckets = doc?.platforms && typeof doc.platforms === 'object' ? doc.platforms : {};
  const samples = state.styleInfo?.guidanceSamples && typeof state.styleInfo.guidanceSamples === 'object'
    ? state.styleInfo.guidanceSamples
    : {};
  const statList = Array.isArray(state.styleStats?.platforms) ? state.styleStats.platforms : [];
  const ids = new Set([
    ...Object.keys(buckets),
    ...statList.map((entry) => (entry && typeof entry.id === 'string' ? entry.id : null)).filter(Boolean),
    ...Object.keys(samples),
  ]);
  const rows = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue;
    const bucket = buckets[id] && typeof buckets[id] === 'object' ? buckets[id] : {};
    const stat = statList.find((entry) => entry && entry.id === id) ?? {};
    const guidance = samples[id] && typeof samples[id] === 'object' ? samples[id] : null;
    const sources = bucket.sources && typeof bucket.sources === 'object' ? bucket.sources : {};
    const length = bucket.length && typeof bucket.length === 'object' ? bucket.length : {};
    const greeting = bucket.greeting && typeof bucket.greeting === 'object' ? bucket.greeting : {};
    const closing = bucket.closing && typeof bucket.closing === 'object' ? bucket.closing : {};
    const replies = finiteOr(bucket.replies, stat.replies);
    // 既没有样本数也没有 guidance 的空壳桶不画（例如只出现在 guidanceSamples 里的空对象）。
    if (replies === null && !guidance) continue;
    rows.push({
      id,
      label: platformLabel(id),
      replies,
      lengthMedian: finiteOr(length.median, stat.lengthMedian),
      greetingText: firstText(topPhraseInline(greeting.top, 1), stat.greeting) ?? DASH,
      closingText: firstText(topPhraseInline(closing.top, 1), stat.closing) ?? DASH,
      browserReplies: finiteOr(sources.browserReplies, stat.browserReplies),
      draftsReplies: finiteOr(sources.draftsReplies, stat.draftsReplies),
      lastAt: firstText(bucket.updatedAt, stat.lastAt),
      scope: typeof guidance?.scope === 'string' ? guidance.scope : null,
      platformReplies: finiteOr(guidance?.platformReplies, replies),
    });
  }
  // 样本多的平台排前面：一眼先看到「哪个平台学得多」。
  rows.sort((a, b) => (b.replies ?? -1) - (a.replies ?? -1));
  return rows;
}

/** 一组 {text,count} 拼成一行文本；空列表返回 null（与 DASH 区分开，方便 firstText 合并来源）。 */
function topPhraseInline(entries, max = 1) {
  const list = Array.isArray(entries)
    ? entries.filter((entry) => entry && typeof entry.text === 'string' && entry.text)
    : [];
  if (list.length === 0) return null;
  return list.slice(0, max).map((entry) => entry.text).join(' / ');
}

/** 来源列：浏览器真实回复 vs 周复盘草稿语料（哪个有数字显示哪个）。 */
function platformSourceText(row) {
  const parts = [];
  if (Number.isFinite(row.browserReplies)) parts.push('浏览器 ' + num(row.browserReplies));
  if (Number.isFinite(row.draftsReplies)) parts.push('草稿 ' + num(row.draftsReplies));
  return parts.length > 0 ? parts.join(' · ') : DASH;
}

/** 生效范围列：platform = 生成时用这个平台自己的记忆；global = 样本不足回落跨平台汇总。 */
function platformScopeCell(row) {
  if (row.scope === 'platform') {
    return badge(
      '平台记忆' + (Number.isFinite(row.platformReplies) ? '（' + num(row.platformReplies) + ' 条）' : ''),
      'ok',
    );
  }
  if (row.scope === 'global') {
    const cell = badge(
      '回落全局' + (Number.isFinite(row.platformReplies) ? '（' + num(row.platformReplies) + ' 条）' : ''),
      'warn',
    );
    cell.title = '平台样本不足 5 条：生成时暂时借用跨平台汇总，等这个平台样本攒够就自动切回平台记忆。';
    return cell;
  }
  return node('span', { class: 'muted', text: DASH, title: '后端没有给 guidanceSamples，暂时判断不了生效范围' });
}

/** 分平台口吻记忆表：平台 / 样本回复 / 中位长度 / 问候 / 落款 / 来源 / 最近更新 / 生效范围。 */
function platformMemoryTable(rows) {
  return node('div', { class: 'table-wrap' }, [
    node('table', { class: 'table platform-memory-table' }, [
      node('thead', {}, [
        node('tr', {}, [
          node('th', { text: '平台' }),
          node('th', { text: '样本回复' }),
          node('th', { text: '中位长度' }),
          node('th', { text: '问候' }),
          node('th', { text: '落款' }),
          node('th', { text: '来源（浏览器 / 草稿）' }),
          node('th', { text: '最近更新' }),
          node('th', { text: '生效范围' }),
        ]),
      ]),
      node('tbody', {}, rows.map((row) => node('tr', {}, [
        node('td', { class: 'cell-subject', text: row.label, title: row.id }),
        node('td', { text: Number.isFinite(row.replies) ? num(row.replies) + ' 条' : DASH }),
        node('td', { text: Number.isFinite(row.lengthMedian) ? num(row.lengthMedian) + ' 字符' : DASH }),
        node('td', {
          class: 'cell-subject',
          text: row.greetingText === DASH ? DASH : truncate(row.greetingText, 22),
          title: row.greetingText,
        }),
        node('td', {
          class: 'cell-subject',
          text: row.closingText === DASH ? DASH : truncate(row.closingText, 22),
          title: row.closingText,
        }),
        node('td', { class: 'muted', text: platformSourceText(row) }),
        node('td', { class: 'muted', text: row.lastAt ? dateTime(row.lastAt) + '（' + relative(row.lastAt) + '）' : DASH }),
        node('td', {}, [platformScopeCell(row)]),
      ]))),
    ]),
  ]);
}

/**
 * 状态行里的一句「分平台口吻记忆：亚马逊 14 · TikTok Shop 33（回复时按平台取）」。
 * 没有平台桶（旧后端 / 还没学到）返回 null，不占位。
 * @returns {string|null} 句子。
 */
function platformMemoryLine() {
  const rows = platformMemoryRows()
    .filter((row) => Number.isFinite(row.replies) && row.replies > 0)
    .slice(0, 4);
  if (rows.length === 0) return null;
  return '分平台口吻记忆：'
    + rows.map((row) => row.label + ' ' + num(row.replies)).join(' · ')
    + '（回复时按平台取）';
}

/** {text,count} 列表 → 一行（最多取 count 项）。 */
function topPhraseText(entries, max = 3) {
  const list = Array.isArray(entries)
    ? entries.filter((entry) => entry && typeof entry.text === 'string' && entry.text)
    : [];
  if (list.length === 0) return DASH;
  return list
    .slice(0, max)
    .map((entry) => entry.text + (Number.isFinite(Number(entry.count)) ? '（' + num(entry.count) + '）' : ''))
    .join(' / ');
}

/** 概率类指标拼一句：只显示服务端给了的。 */
function rateText(rates) {
  const labels = [
    ['emoji', 'emoji'],
    ['exclamation', '感叹'],
    ['contraction', '缩写'],
    ['question', '提问'],
    ['apology', '道歉'],
    ['promise', '承诺'],
    ['bullet', '分点'],
  ];
  const parts = labels
    .filter(([key]) => Number.isFinite(Number(rates?.[key])))
    .map(([key, label]) => label + ' ' + pct(rates[key]));
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** 语言分布 → 一行（按条数降序，最多 4 种）。 */
function languagesText(languages) {
  const entries = Object.entries(languages && typeof languages === 'object' ? languages : {})
    .filter(([, count]) => Number.isFinite(Number(count)))
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 4)
    .map(([language, count]) => language + ' ' + num(count));
  return entries.length > 0 ? entries.join(' · ') : null;
}

/** 来源摘要（sources.browser）：学了几次、覆盖多少会话。 */
function sourcesText(sources) {
  const browser = sources?.browser;
  if (!browser || typeof browser !== 'object') return null;
  const parts = [];
  if (Number.isFinite(Number(browser.runs))) parts.push('浏览器复盘 ' + num(browser.runs) + ' 次');
  if (Number.isFinite(Number(browser.cases))) parts.push(num(browser.cases) + ' 个会话');
  if (Number.isFinite(Number(browser.replies))) parts.push(num(browser.replies) + ' 条回复');
  if (Array.isArray(browser.weeks) && browser.weeks.length > 0) {
    parts.push('周 ' + browser.weeks.slice(-3).join(' / '));
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** 按意图的常用句（≤3 句，完整内容放 title）。 */
function intentPhraseCell(phrases) {
  const list = Array.isArray(phrases)
    ? phrases.filter((entry) => entry && typeof entry.text === 'string' && entry.text)
    : [];
  if (list.length === 0) return node('span', { class: 'muted', text: DASH });
  return node('span', {
    class: 'tone-intent-phrases',
    text: list.slice(0, 3).map((entry) => entry.text).join('；'),
    title: list.map((entry) => entry.text).join('\n'),
  });
}

/**
 * 「口吻记忆」面板：空态 / 统计 / 按意图写法 / 全局常用句。
 *
 * 数据来自 GET /learning/style；旧后端 404 时整块降级成说明，不白屏。
 * @returns {HTMLElement} 面板。
 */
function toneMemorySection() {
  const snapshot = styleSnapshot();
  const doc = styleDoc();
  const platformRows = platformMemoryRows();
  const platformTotal = platformRows.reduce(
    (sum, row) => sum + (Number.isFinite(row.replies) ? row.replies : 0),
    0,
  );
  const replies = Number(doc?.global?.replies ?? snapshot?.replies);
  const badgeNode = platformRows.length > 0
    ? badge(num(platformTotal) + ' 条 · ' + num(platformRows.length) + ' 个平台', 'ok')
    : Number.isFinite(replies) && replies > 0
      ? badge(num(replies) + ' 条回复', 'ok')
      : snapshot && Number.isFinite(Number(snapshot.bytes))
        ? badge(num(snapshot.bytes) + ' 字节', 'idle')
        : badge('还没有', 'idle');
  const body = [];

  // 旧后端 404：分平台与汇总都画不出来时才整块降级；只要有一边有数据就继续画。
  if (state.styleError && !doc && platformRows.length === 0) {
    if (state.styleError.status === 404) {
      body.push(
        node('div', {
          class: 'muted',
          text: '后端还没有口吻记忆接口（GET /learning/style）；旧版后端需要重启 DSH，或者先跑一次浏览器复盘。',
        }),
      );
      return panel('口吻记忆', badgeNode, body);
    }
    body.push(
      emptyState('口吻记忆读不到', '接口返回：' + state.styleError.message + '（其余区块不受影响）', [
        button('重试', () => reloadStyle()),
      ]),
    );
    return panel('口吻记忆', badgeNode, body);
  }

  body.push(
    node('div', {
      class: 'muted platform-memory-note',
      text: '按平台各学一份：亚马逊用浏览器复盘抓到的真实回复，其它平台用周复盘里「已确认发出」的草稿语料；'
        + '回复某个平台时只调该平台的记忆，样本不足 5 条才回落到跨平台汇总。',
    }),
  );

  // v0.19.1 主视图：分平台表。
  body.push(node('h3', { text: '分平台口吻记忆' }));
  if (platformRows.length === 0) {
    body.push(
      emptyState(
        '还没有分平台口吻记忆',
        '亚马逊跑一次浏览器复盘；其它平台等周复盘出现「已确认发出」的草稿，'
          + '并在设置页打开「用已确认发出的草稿按平台训练口吻」之后，这里会按平台分开列。'
          + '（旧版记忆文件只有跨平台汇总，重新学习一次之后才会出现平台桶。）',
      ),
    );
  } else {
    body.push(platformMemoryTable(platformRows));
  }

  if (!doc) {
    body.push(
      emptyState(
        '还没有口吻记忆汇总',
        '先跑一次浏览器复盘或等一次周复盘：抓到我们实际发出的回复并蒸馏之后，这里会显示问候、落款、长度与常用句。',
        snapshot && Number.isFinite(Number(snapshot.bytes)) && Number(snapshot.bytes) > 0
          ? [node('span', {
            class: 'muted',
            text: '记忆文件已有 ' + num(snapshot.bytes) + ' 字节，但这一版接口没给出内容；重启 DSH 后再看。',
          })]
          : [],
      ),
    );
    return panel('口吻记忆', badgeNode, body);
  }

  const global = doc.global && typeof doc.global === 'object' ? doc.global : {};
  const length = global.length && typeof global.length === 'object' ? global.length : {};
  const paragraphs = global.paragraphs && typeof global.paragraphs === 'object' ? global.paragraphs : {};
  const sentences = global.sentences && typeof global.sentences === 'object' ? global.sentences : {};
  const greeting = global.greeting && typeof global.greeting === 'object' ? global.greeting : {};
  const closing = global.closing && typeof global.closing === 'object' ? global.closing : {};
  const signature = global.signature && typeof global.signature === 'object' ? global.signature : {};
  const rates = global.rates && typeof global.rates === 'object' ? global.rates : {};
  const shapeParts = [];
  if (Number.isFinite(Number(paragraphs.median))) shapeParts.push(num(paragraphs.median) + ' 段');
  if (Number.isFinite(Number(sentences.median))) shapeParts.push(num(sentences.median) + ' 句');

  // v0.19.1：分平台之后，全局汇总降级为「冷启动兜底」——留着，但要说清它不是主口径。
  body.push(node('h3', { text: '跨平台汇总（仅冷启动兜底）' }));
  body.push(
    node('div', {
      class: 'muted',
      text: '各平台样本还不够时的兜底口径：只做参考，不覆盖上面各平台自己的写法。',
    }),
  );
  body.push(
    kv([
      ['更新时间', doc.updatedAt ? dateTime(doc.updatedAt) + '（' + relative(doc.updatedAt) + '）' : null],
      ['样本回复 / 会话', num(global.replies) + ' 条 / ' + num(global.cases) + ' 个'],
      ['版本 / 代数', 'v' + num(doc.version) + ' · 第 ' + num(doc.generations) + ' 代'],
      ['中位长度', Number.isFinite(Number(length.median))
        ? num(length.median) + ' 字符（P25 ' + num(length.p25) + ' / P75 ' + num(length.p75) + '）'
        : null],
      ['段落 / 句子中位', shapeParts.length > 0 ? shapeParts.join(' / ') : null],
      ['问候 top', topPhraseText(greeting.top)
        + (Number.isFinite(Number(greeting.share)) ? '（占比 ' + pct(greeting.share) + '）' : '')],
      ['落款 top', topPhraseText(closing.top)],
      ['署名 top', topPhraseText(signature.top)],
      ['比例（emoji / 语气）', rateText(rates)],
      ['人称', global.person === 'we' ? '我们（we）' : global.person === 'i' ? '我（I）' : null],
      ['语言', languagesText(global.languages)],
      ['来源', sourcesText(doc.sources)],
    ]),
  );

  const intents = Object.entries(doc.byIntent && typeof doc.byIntent === 'object' ? doc.byIntent : {})
    .filter(([, row]) => row && typeof row === 'object');
  body.push(node('h3', { text: '按意图的写法' }));
  if (intents.length === 0) {
    body.push(node('div', { class: 'muted', text: '还没有按意图统计：再跑几次浏览器复盘，样本按意图攒起来之后会在这里分组。' }));
  } else {
    body.push(
      node('div', { class: 'table-wrap' }, [
        node('table', { class: 'table' }, [
          node('thead', {}, [
            node('tr', {}, [
              node('th', { text: '意图' }),
              node('th', { text: '样本' }),
              node('th', { text: '中位长度' }),
              node('th', { text: '常用句（≤3）' }),
            ]),
          ]),
          node('tbody', {}, intents.map(([intent, row]) => node('tr', {}, [
            node('td', { text: intentLabel(intent) }),
            node('td', { text: num(row.replies) }),
            node('td', {
              text: Number.isFinite(Number(row.medianChars)) ? num(row.medianChars) + ' 字符' : DASH,
            }),
            node('td', {}, [intentPhraseCell(row.phrases)]),
          ]))),
        ]),
      ]),
    );
  }

  const phrases = Array.isArray(global.phrases)
    ? global.phrases.filter((entry) => entry && typeof entry.text === 'string' && entry.text)
    : [];
  body.push(node('h3', { text: '全局常用句（点一句复制）' }));
  if (phrases.length === 0) {
    body.push(node('div', { class: 'muted', text: '还没有积累到足够通用的句子：多跑几次浏览器复盘会慢慢长出来。' }));
  } else {
    body.push(
      node('div', { class: 'chips tone-phrases' }, phrases.slice(0, 20).map((entry) => node('button', {
        type: 'button',
        class: 'chip tone-chip',
        text: entry.text,
        title: entry.text
          + (Number.isFinite(Number(entry.count)) ? '（出现 ' + num(entry.count) + ' 次）' : '')
          + ' · 点击复制',
        onclick: () => copy(entry.text),
      }))),
    );
  }
  return panel('口吻记忆', badgeNode, body);
}

/** 本期复盘：KPI + 按意图明细。没有报告时画空态，不拿 0 冒充。 */
function reportSection() {
  const badgeNode = state.report
    ? badge('第 ' + state.report.week + ' 期', 'ok')
    : state.reportError
      ? badge('读取失败', 'error')
      : badge('还没有报告', 'idle');
  const body = [];

  if (state.reportError) {
    body.push(
      emptyState('报告读不到', '接口返回：' + state.reportError.message + '（其余区块不受影响）', [
        button('重试', () => reloadReport()),
      ]),
    );
    return panel('本期复盘', badgeNode, body);
  }

  const report = state.report;
  if (!report || typeof report !== 'object') {
    // 选了「最新一期」以外的周：多半是这一期没有报告，或者已经被保留期淘汰。
    const detail = state.week && state.week !== 'latest'
      ? '这一期（' + state.week + '）没有报告：可能当周没有可复盘样本，也可能已超出保留期（服务端只留最近 12 份）。'
      : '点右上角「立即复盘」现在跑一次；在设置页打开自动复盘后，到点插件会自己跑。'
        + '复盘只在本地读草稿与学习记忆，不发送任何消息。';
    body.push(
      emptyState('还没有周复盘报告', detail, [button('立即复盘', () => runWeekly(), 'primary')]),
    );
    return panel('本期复盘', badgeNode, body);
  }

  const win = report.window && typeof report.window === 'object' ? report.window : {};
  const sample = report.sample && typeof report.sample === 'object' ? report.sample : {};
  const rates = report.rates && typeof report.rates === 'object' ? report.rates : {};
  const memory = report.memory && typeof report.memory === 'object'
    ? report.memory
    : state.status?.memory && typeof state.status.memory === 'object'
      ? state.status.memory
      : {};
  const coverage = Number(sample.coverage);
  // 「未确认率」报告没有直接给，但给了各类样本数：按「未确认 / 有分类的样本合计」算。
  // 四个计数不齐时退回 1 - coverage（coverage 的补集就是没被确认信号覆盖到的部分）。
  const classified = [sample.confirmed, sample.proxy, sample.observedEdit, sample.unconfirmed].map((value) =>
    Number(value),
  );
  const classifiedTotal = classified.every((value) => Number.isFinite(value))
    ? classified.reduce((sum, value) => sum + value, 0)
    : null;
  const unconfirmedRate = classifiedTotal > 0
    ? Number(sample.unconfirmed) / classifiedTotal
    : Number.isFinite(coverage)
      ? 1 - coverage
      : null;
  body.push(
    node('div', { class: 'kpi-row' }, [
      kpi(
        '复盘窗口',
        (win.from ?? DASH) + ' ~ ' + (win.to ?? DASH),
        Number.isFinite(Number(win.days)) ? num(win.days) + ' 天' : null,
      ),
      kpi('确认样本', num(sample.confirmed), Number.isFinite(coverage) ? '覆盖率 ' + pct(coverage) : null),
      kpi('确认采用率', pct(rates.acceptanceConfirmed), '确认样本里没被改动就发出'),
      kpi(
        '观察修改率',
        pct(rates.editObserved),
        Number.isFinite(Number(report.heavyRewrite)) ? num(report.heavyRewrite) + ' 条大幅重写' : null,
      ),
      kpi(
        '未确认率',
        pct(unconfirmedRate),
        Number.isFinite(Number(sample.unconfirmed)) ? num(sample.unconfirmed) + ' 条未确认' : null,
      ),
      kpi('记忆体', num(memory.afterBytes ?? memory.bytes), '上限 ' + num(memory.capBytes) + ' 字节'),
    ]),
  );
  // v0.19.1：本次周复盘按平台新增的口吻样本（字段缺失就跳过，不拿 0 冒充）。
  const styleChanges = report.styleChanges && typeof report.styleChanges === 'object' ? report.styleChanges : null;
  if (styleChanges) {
    const changePlatforms = styleChanges.platforms && typeof styleChanges.platforms === 'object'
      ? styleChanges.platforms
      : {};
    const platformParts = Object.entries(changePlatforms)
      .filter(([, count]) => Number.isFinite(Number(count)) && Number(count) > 0)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 6)
      .map(([id, count]) => platformLabel(id) + ' ' + num(count));
    const changedTotal = Number(styleChanges.replies);
    body.push(
      node('div', { class: 'report-style-changes muted' }, [
        node('span', {
          text: '本次按平台新增口吻样本 '
            + (Number.isFinite(changedTotal) ? num(changedTotal) + ' 条' : DASH)
            + (platformParts.length > 0 ? '（' + platformParts.join(' / ') + '）' : ''),
        }),
      ]),
    );
  }
  body.push(node('h3', { text: '按意图' }));
  body.push(byIntentTable(report));
  if (Array.isArray(report.notes) && report.notes.length > 0) {
    body.push(node('div', { class: 'muted' }, report.notes.map((note) => node('div', { text: '· ' + String(note) }))));
  }
  return panel('本期复盘', badgeNode, body);
}

/** 按意图明细表。 */
function byIntentTable(report) {
  const rows = Array.isArray(report.byIntent) ? report.byIntent : [];
  if (rows.length === 0) {
    return emptyState('本期没有可复盘的样本', '等窗口内出现「已确认发出 / 已批准 / 人工改过」的草稿，这里会按意图列出。');
  }
  return node('div', { class: 'table-wrap' }, [
    node('table', { class: 'table' }, [
      node('thead', {}, [
        node('tr', {}, [
          node('th', { text: '意图' }),
          node('th', { text: '样本' }),
          node('th', { text: '确认采用 / 修改' }),
          node('th', { text: '观察修改' }),
          node('th', { text: '中位长度变化' }),
          node('th', { text: '常改标签' }),
          node('th', { text: '常删 / 常加' }),
        ]),
      ]),
      node(
        'tbody',
        {},
        rows.map((row) =>
          node('tr', {}, [
            node('td', { text: row.intentLabel || intentLabel(row.intent) }),
            node('td', { text: num(row.samples) }),
            node('td', {
              text: row.acceptedConfirmed === undefined && row.modifiedConfirmed === undefined
                ? DASH
                : num(row.acceptedConfirmed) + ' / ' + num(row.modifiedConfirmed),
            }),
            node('td', { text: num(row.observedEdits) }),
            node('td', { text: signedChars(row.medianLengthDelta) }),
            node('td', {}, [countChips(row.topTags)]),
            node('td', {}, [
              node('div', {
                class: 'muted',
                text: '删 ' + (Array.isArray(row.topRemoved) && row.topRemoved.length > 0
                  ? truncate(row.topRemoved.map((entry) => entry?.text ?? '').join('；'), 40)
                  : DASH),
              }),
              node('div', {
                class: 'muted',
                text: '加 ' + (Array.isArray(row.topAdded) && row.topAdded.length > 0
                  ? truncate(row.topAdded.map((entry) => entry?.text ?? '').join('；'), 40)
                  : DASH),
              }),
            ]),
          ]),
        ),
      ),
    ]),
  ]);
}

/** 「修改方式」：全局常改标签 / 常删 / 常加 + 候选规则（采纳 / 忽略）。 */
function changeSection() {
  const body = [];
  if (state.reportError) {
    body.push(node('div', { class: 'muted', text: '读不到本期报告，修改方式暂时显示不了。' }));
  } else if (!state.report) {
    body.push(node('div', { class: 'muted', text: '还没有周报：全局改动统计要等第一次复盘之后才有。' }));
  } else {
    body.push(
      node('div', { class: 'split' }, [
        node('div', {}, [node('h3', { text: '常改标签' }), countChips(state.report.topTags)]),
        node('div', {}, [node('h3', { text: '常删语句' }), phraseList(state.report.topRemoved)]),
        node('div', {}, [node('h3', { text: '常加语句' }), phraseList(state.report.topAdded)]),
      ]),
    );
  }

  body.push(node('h3', { text: '候选规则（采纳后下次生成就套用，忽略则退役）' }));
  if (state.profileError) {
    body.push(node('div', { class: 'muted', text: '读不到学习画像（' + state.profileError.message + '），候选规则暂时显示不了。' }));
  } else {
    const candidates = (Array.isArray(state.profile?.rules) ? state.profile.rules : []).filter(
      (rule) => rule && rule.status === 'candidate',
    );
    if (candidates.length === 0) {
      body.push(
        node('div', {
          class: 'muted',
          text: '暂无候选规则：同一种改法在多个草稿上重复出现、证据够了之后，会自动出现在这里等你采纳。',
        }),
      );
    } else {
      body.push(node('div', {}, candidates.map((rule) => candidateRow(rule))));
    }
  }
  return panel('修改方式', badge('来自本期报告与学习画像', 'idle'), body);
}

/** 一条候选规则（旁置采纳 / 忽略）。 */
function candidateRow(rule) {
  return node('div', { class: 'chips' }, [
    badge('候选', 'warn'),
    node('span', { class: 'muted', text: scopeLabel(rule.scope, rule.scopeInfo) }),
    node('span', { text: RULE_KIND_LABEL[rule.kind] ?? rule.kind ?? DASH }),
    node('code', { text: truncate(ruleText(rule), 90), title: ruleText(rule) }),
    node('span', { class: 'muted', text: '支持 ' + num(rule.support) + ' / 强 ' + num(rule.strongSupport) }),
    button('采纳', () => updateRule(rule.id, 'adopt'), 'primary'),
    button('忽略', () => updateRule(rule.id, 'dismiss')),
  ]);
}

/** 逐条结果：草稿 vs 实际发出的对比；点一行复制草稿 id。 */
function outcomesSection() {
  const body = [];
  body.push(
    node('div', { class: 'filters' }, [
      select(SIGNALS, state.signal, (value) => {
        state.signal = value;
        reloadOutcomes();
      }),
      node('span', {
        class: 'muted',
        text: '近 ' + OUTCOME_DAYS + ' 天 · 最多 ' + OUTCOME_LIMIT + ' 条 · 点一行复制草稿 id',
      }),
      button('刷新', () => reloadOutcomes()),
    ]),
  );

  if (state.outcomesError) {
    body.push(
      emptyState('逐条结果读不到', '接口返回：' + state.outcomesError.message + '（报告与规则不受影响）', [
        button('重试', () => reloadOutcomes()),
      ]),
    );
    return panel('逐条结果', badge('读取失败', 'error'), body);
  }

  const items = Array.isArray(state.outcomes?.items) ? state.outcomes.items : [];
  if (items.length === 0) {
    body.push(
      emptyState('还没有逐条结果', '确认发出或人工改过草稿之后，这里会列出每一条「模板基线 vs 实际发出」的对比。'),
    );
    return panel('逐条结果', badge('0 条', 'idle'), body);
  }

  body.push(
    node('div', { class: 'table-wrap' }, [
      node('table', { class: 'table table-clickable' }, [
        node('thead', {}, [
          node('tr', {}, [
            node('th', { text: '草稿 id' }),
            node('th', { text: '店铺' }),
            node('th', { text: '买家' }),
            node('th', { text: '意图' }),
            node('th', { text: '信号' }),
            node('th', { text: '结果' }),
            node('th', { text: '相似度' }),
            node('th', { text: '标签' }),
            node('th', { text: '删 / 加' }),
          ]),
        ]),
        node(
          'tbody',
          {},
          items.map((item) => {
            const id = item.draftId === null || item.draftId === undefined ? '' : String(item.draftId);
            return node(
              'tr',
              {
                title: '点击复制草稿 id：' + (id || DASH),
                onclick: () => {
                  if (!id) {
                    toast('这条结果没有草稿 id（可能草稿已被删除）', 'error');
                    return;
                  }
                  copy(id);
                },
              },
              [
                node('td', {}, [node('code', { text: id ? truncate(id, 10) : DASH, title: id || DASH })]),
                node('td', { text: item.storeName || item.platform || DASH }),
                node('td', { text: item.buyer || DASH }),
                node('td', { text: item.intentLabel || intentLabel(item.intent) }),
                node('td', {}, [badge(SIGNAL_LABEL[item.signal] ?? item.signal ?? DASH, SIGNAL_TONE[item.signal] ?? 'idle')]),
                node('td', { text: item.kind ? (KIND_LABEL[item.kind] ?? item.kind) : DASH }),
                node('td', { text: Number.isFinite(Number(item.similarity)) ? pct(item.similarity) : DASH }),
                node('td', {}, [tagChips(item.tags)]),
                node('td', {}, diffLines(item)),
              ],
            );
          }),
        ),
      ]),
    ]),
  );
  return panel('逐条结果', badge(num(items.length) + ' 条', 'idle'), body);
}

/** 学习规则：按状态筛选的规则表，按钮随状态变化。 */
function rulesSection() {
  const body = [];
  const rules = Array.isArray(state.profile?.rules) ? state.profile.rules : [];
  body.push(
    node('div', { class: 'filters' }, [
      select(RULE_STATUS_FILTER, state.ruleStatus, (value) => {
        state.ruleStatus = value;
        renderBody();
      }),
      node('span', {
        class: 'muted',
        text: '共 ' + num(rules.length) + ' 条 · 采纳的规则会立刻影响下一次草稿生成'
          + '（套用档位为「只复盘不套用」时只读不套用）',
      }),
    ]),
  );

  if (state.profileError) {
    body.push(emptyState('学习规则读不到', '接口返回：' + state.profileError.message, [button('重试', () => reloadProfile())]));
    return panel('学习规则', badge('读取失败', 'error'), body);
  }

  const filtered = state.ruleStatus === 'all' ? rules : rules.filter((rule) => rule && rule.status === state.ruleStatus);
  if (filtered.length === 0) {
    body.push(emptyState('没有这个状态的规则', '换个状态筛选看看；规则要积累到足够证据才会从候选变成生效。'));
  } else {
    body.push(
      node('div', { class: 'table-wrap' }, [
        node('table', { class: 'table' }, [
          node('thead', {}, [
            node('tr', {}, [
              node('th', { text: '状态' }),
              node('th', { text: '作用域' }),
              node('th', { text: '改法' }),
              node('th', { text: '内容（from → to）' }),
              node('th', { text: '支持 / 强支持' }),
              node('th', { text: '生效 / 回退' }),
              node('th', { text: '操作' }),
            ]),
          ]),
          node('tbody', {}, filtered.map((rule) => ruleRow(rule))),
        ]),
      ]),
    );
  }
  const version = state.profile?.profileVersion;
  return panel(
    '学习规则',
    badge(version === null || version === undefined ? '画像 v' + DASH : '画像 v' + num(version), 'idle'),
    body,
  );
}

/** 一条规则行。按钮按状态给：候选可采纳 / 忽略，生效可停用，停用可再启用。 */
function ruleRow(rule) {
  const actions = [];
  if (rule.status === 'candidate') {
    actions.push(button('采纳', () => updateRule(rule.id, 'adopt'), 'primary'));
    actions.push(button('忽略', () => updateRule(rule.id, 'dismiss')));
  } else if (rule.status === 'active') {
    actions.push(button('停用', () => updateRule(rule.id, 'disable')));
  } else if (rule.status === 'disabled') {
    actions.push(button('启用', () => updateRule(rule.id, 'enable')));
  }
  return node('tr', {}, [
    node('td', {}, [badge(RULE_STATUS_LABEL[rule.status] ?? rule.status ?? DASH, RULE_STATUS_TONE[rule.status] ?? 'idle')]),
    node('td', { text: scopeLabel(rule.scope, rule.scopeInfo) }),
    node('td', { text: RULE_KIND_LABEL[rule.kind] ?? rule.kind ?? DASH }),
    node('td', { class: 'cell-subject', text: truncate(ruleText(rule), 80), title: ruleText(rule) }),
    node('td', { text: num(rule.support) + ' / ' + num(rule.strongSupport) }),
    node('td', { text: num(rule.applied) + ' / ' + num(rule.reverted) }),
    node('td', {}, actions),
  ]);
}

/** 学习记忆体：占用、规则计数、周报数、去年同期、上次压缩前后。 */
function memorySection() {
  const status = state.status;
  const memory = status?.memory && typeof status.memory === 'object' ? status.memory : null;
  const rows = [];
  if (memory) {
    const rules = memory.rules && typeof memory.rules === 'object' ? memory.rules : {};
    rows.push(['记忆体文件', num(memory.profileBytes) + ' 字节']);
    rows.push(['总占用 / 上限', num(memory.bytes) + ' / ' + num(memory.capBytes) + ' 字节']);
    rows.push([
      '规则',
      '生效 ' + num(rules.active) + ' · 候选 ' + num(rules.candidate)
        + ' · 停用 ' + num(rules.disabled) + ' · 退役 ' + num(rules.retired),
    ]);
    rows.push(['周报保留', num(memory.reports) + ' 份（最近 12 期）']);
    rows.push(['去年同期摘要', num(memory.seasonalYears) + ' 个年份']);
    rows.push(['已吸收样本', num(memory.seen) + ' 条']);
  }
  if (status?.lastCompactAt) {
    rows.push(['上次压缩', dateTime(status.lastCompactAt) + '（' + relative(status.lastCompactAt) + '）']);
  }
  if (status?.nextCompactAt) rows.push(['下次压缩', dateTime(status.nextCompactAt)]);
  // v0.19：口吻记忆与浏览器复盘样本（都是新字段，旧后端整行跳过）。
  const style = styleSnapshot();
  const styleParts = [];
  if (Number.isFinite(Number(style?.bytes))) styleParts.push(num(style.bytes) + ' 字节');
  if (style?.version !== null && style?.version !== undefined) styleParts.push('v' + num(style.version));
  if (Number.isFinite(Number(style?.replies))) styleParts.push(num(style.replies) + ' 条样本');
  if (styleParts.length > 0) rows.push(['口吻记忆', styleParts.join(' · ')]);
  const lastBrowserRun = state.browser?.lastRun && typeof state.browser.lastRun === 'object'
    ? state.browser.lastRun
    : null;
  if (lastBrowserRun) {
    const totals = lastBrowserRun.totals && typeof lastBrowserRun.totals === 'object' ? lastBrowserRun.totals : {};
    const runParts = [];
    if (Number.isFinite(Number(totals.cases))) runParts.push(num(totals.cases) + ' 个会话');
    if (Number.isFinite(Number(totals.replies))) runParts.push(num(totals.replies) + ' 条回复');
    if (lastBrowserRun.finishedAt) runParts.push('上次 ' + dateTime(lastBrowserRun.finishedAt));
    if (runParts.length > 0) rows.push(['浏览器复盘样本', runParts.join(' · ')]);
  }
  if (state.lastCompact
    && Number.isFinite(Number(state.lastCompact.beforeBytes))
    && Number.isFinite(Number(state.lastCompact.afterBytes))) {
    rows.push([
      '本次压缩前后',
      num(state.lastCompact.beforeBytes) + ' → ' + num(state.lastCompact.afterBytes) + ' 字节'
        + (Number.isFinite(Number(state.lastCompact.rulesRemoved))
          ? '，退役 ' + num(state.lastCompact.rulesRemoved) + ' 条规则'
          : ''),
    ]);
  }

  const body = [];
  if (rows.length === 0) {
    body.push(
      emptyState('记忆体状态读不到', state.statusError ? '接口返回：' + state.statusError.message : '服务端没有返回记忆体摘要。'),
    );
  } else {
    body.push(kv(rows));
  }
  body.push(
    node('div', {
      class: 'muted',
      text: '压缩每月跑一次：规则支持度按半衰期衰减、退役长期没用到的规则，并把超过保留数量的周报折叠进「去年同期」摘要。'
        + '这里点「立即压缩」会立刻跑一次（不可撤销，但不影响已生成的草稿）。',
    }),
  );
  body.push(node('div', { class: 'actions' }, [
    button(state.busy === 'compact' ? '压缩中…' : '立即压缩', () => compact(), 'warn'),
  ]));
  return panel('学习记忆体', badge(memory ? num(memory.bytes) + ' 字节' : DASH, 'idle'), body);
}

/* ── 渲染入口 / 局部刷新 ─────────────────────────────────────────────────── */

/** 把页头周选择按「最新一期往回 12 期」重建；选中的周不在列表里就退回最新。 */
function syncWeekOptions() {
  const el = state.weekSelect;
  if (!el) return;
  const latest = state.status?.dataQuality?.lastReportWeek ?? state.report?.week ?? null;
  const weeks = recentWeeks(latest, 12);
  const entries = [
    { value: 'latest', label: weeks.length > 0 ? '最新一期（' + weeks[0] + '）' : '最新一期' },
  ];
  for (const week of weeks.slice(1)) entries.push({ value: week, label: week });

  clear(el);
  for (const entry of entries) {
    el.appendChild(node('option', { value: entry.value, text: entry.label, selected: entry.value === state.week }));
  }
  el.value = state.week;
  if (el.value !== state.week) {
    state.week = 'latest';
    el.value = 'latest';
  }
}

async function reloadReport() {
  await loadReport();
  syncWeekOptions();
  renderBody();
}

async function reloadProfile() {
  await loadProfile();
  renderBody();
}

async function reloadOutcomes() {
  await loadOutcomes();
  renderBody();
}

async function reloadStyle() {
  await loadStyle();
  renderBody();
}

/** 把当前状态画进容器（各区块自己处理空态与错误，这里不 catch）。 */
function renderBody() {
  const container = document.getElementById('page-body');
  if (!container) return;
  clear(container);
  const line = statusLine();
  if (line) container.appendChild(line);
  // v0.19：浏览器复盘与口吻记忆放在「本期复盘」之前 —— 这两块才是「这周学什么」的入口。
  container.appendChild(browserReviewSection());
  container.appendChild(toneMemorySection());
  container.appendChild(reportSection());
  container.appendChild(changeSection());
  container.appendChild(outcomesSection());
  container.appendChild(rulesSection());
  container.appendChild(memorySection());
}

/**
 * 页面入口。
 * @param {HTMLElement} container - 页面容器（内容渲染进 `#page-body`）。
 * @param {{registerRefresh: Function}} ctx - 外壳上下文。
 * @returns {Promise<void>} 完成。
 */
export async function render(container, ctx) {
  clear(container);
  state.weekSelect = select([{ value: 'latest', label: '最新一期' }], 'latest', (value) => {
    state.week = value;
    reloadReport();
  });
  container.appendChild(
    node('div', { class: 'page-actions' }, [
      state.weekSelect,
      button('刷新', () => refresh().catch((cause) => toast('刷新失败：' + cause.message, 'error'))),
      button('立即复盘', () => runWeekly(), 'primary'),
      button('立即压缩', () => compact(), 'warn'),
      node('span', { class: 'muted', text: '复盘只读：浏览器复盘只打开店铺读取，不发送任何消息。' }),
    ]),
  );
  container.appendChild(node('div', { class: 'page-body', id: 'page-body' }));
  await refresh();
  ctx?.registerRefresh?.(() => refresh());
}
