/**
 * 工作台 · 复盘页（每周复盘与回复学习）。
 *
 * 这一页只做三件事：把服务端算好的周报摆出来、把逐条「草稿 vs 实际发出」的对比列出来、
 * 把学到的规则与记忆体状态露出来。**不在前端做任何口径计算**，也不发送任何消息 ——
 * 「原样发出 / 改过发出 / 没用这份」的记录入口在巡逻页的草稿抽屉里。
 *
 * 数据来源（全部走 api.js；失败各自降级，绝不因为某个接口 404 就整页空白）：
 *   GET  /learning/status            开关、档位、调度、记忆体与数据质量摘要
 *   GET  /learning/report?week=...   { report, status }（没有报告时 report 为 null）
 *   GET  /learning/profile           { profileVersion, updatedAt, applyMode, rules, caps }
 *   GET  /learning/outcomes?days=&signal=&limit=   { window, signal, items }
 *   POST /learning/run {windowDays}  { report, status }
 *   POST /learning/compact           { summary, status }
 *   PATCH /learning/rules/:id {action}  { rule, profileVersion }
 */

import { get, patch, post, toQuery } from './api.js';
import { badge, button, clear, copy, emptyState, kv, node, panel, select, toast } from './dom.js';
import { DASH, dateTime, num, pct, relative } from './format.js';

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

const WEEKDAY_LABEL = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 逐条结果的窗口与条数上限：页面固定近 10 天、最多 50 条（够看一周半的样本）。 */
const OUTCOME_DAYS = 10;
const OUTCOME_LIMIT = 50;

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

/** 规则作用域展示名（scope 形如 intent:refund / global）。 */
function scopeLabel(scope) {
  if (typeof scope !== 'string' || !scope) return DASH;
  if (scope === 'global') return '全局';
  if (scope.startsWith('intent:')) return intentLabel(scope.slice('intent:'.length));
  return scope;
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
    state.status = await get('/learning/status');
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
    if (state.reportStatus) state.status = state.reportStatus;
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

/** 整页刷新（外壳的自动刷新与顶栏刷新都走这里）。 */
async function refresh() {
  await Promise.all([loadStatus(), loadReport(), loadProfile(), loadOutcomes()]);
  syncWeekOptions();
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

/* ── 渲染：状态行 / 报告 / 修改方式 / 逐条结果 / 规则 / 记忆体 ────────────── */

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
    node('span', { class: 'muted', text: scopeLabel(rule.scope) }),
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
    node('td', { text: scopeLabel(rule.scope) }),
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

/** 把当前状态画进容器（各区块自己处理空态与错误，这里不 catch）。 */
function renderBody() {
  const container = document.getElementById('page-body');
  if (!container) return;
  clear(container);
  const line = statusLine();
  if (line) container.appendChild(line);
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
      node('span', { class: 'muted', text: '复盘只读草稿与学习记忆，不发送任何消息。' }),
    ]),
  );
  container.appendChild(node('div', { class: 'page-body', id: 'page-body' }));
  await refresh();
  ctx?.registerRefresh?.(() => refresh());
}
