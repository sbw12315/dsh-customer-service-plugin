/**
 * 工作台 · 客服用量页。
 *
 * 回答一个具体问题：「这几天每个客服到底干了多少活」。数据由插件侧 `GET /agents` 代理到
 * 平台聚合好再拿回来 —— 和统计页一样，这一层**不做任何聚合**，只把数字摆好。
 *
 * 三条不让步的口径：
 *   1. **未绑定设备单列，标注「不计入任何客服」。** 没绑令牌的机器照样在用，它的用量是真实的，
 *      但归不到谁头上；混进「其他」里，就成了一个既不是人也不是故障的幽灵行。
 *   2. **没有数据一律 `—`，不拿 0 冒充。** 「这周 0 条回复」和「这周没同步上来」是两回事。
 *   3. 接口拿不到（未就绪 / 未绑定 / 平台不通）时把话说清楚并指向设置页，不画一张空表假装没数据。
 */

import { get, toQuery } from './api.js';
import { badge, button, clear, emptyState, node, panel, select, toast } from './dom.js';
import { DASH, dateTime, ms, num } from './format.js';

const WINDOWS = [
  { value: '7', label: '近 7 天' },
  { value: '14', label: '近 14 天' },
  { value: '30', label: '近 30 天' },
];

/** 一位客服的那一排指标。顺序就是读的顺序：先「干了多久」，再「花了多少」，最后「干成了什么」。 */
const AGENT_METRICS = [
  { key: 'active_days', label: '活动天数', format: num },
  { key: 'sessions', label: '会话数', format: num },
  { key: 'input_tokens', label: '输入 token', format: compact },
  { key: 'output_tokens', label: '输出 token', format: compact },
  { key: 'cache_read_tokens', label: '缓存读 token', format: compact },
  { key: 'cache_write_tokens', label: '缓存写 token', format: compact },
  { key: 'drafts_created', label: '新增草稿', format: num },
  { key: 'replies_sent', label: '发出回复', format: num },
  { key: 'tickets_handled', label: '处理工单', format: num },
  { key: 'patrol_runs', label: '巡逻次数', format: num },
  { key: 'first_response_ms_median', label: '首次响应中位数', format: ms },
];

/** 未绑定设备能看到的字段（活动天数按天桶算不出来，平台只能给会话与 token）。 */
const UNBOUND_METRICS = [
  { key: 'sessions', label: '会话数', format: num },
  { key: 'input_tokens', label: '输入 token', format: compact },
  { key: 'output_tokens', label: '输出 token', format: compact },
  { key: 'cache_read_tokens', label: '缓存读 token', format: compact },
  { key: 'cache_write_tokens', label: '缓存写 token', format: compact },
  { key: 'drafts_created', label: '新增草稿', format: num },
  { key: 'replies_sent', label: '发出回复', format: num },
  { key: 'tickets_handled', label: '处理工单', format: num },
  { key: 'patrol_runs', label: '巡逻次数', format: num },
];

/** CSV 的列（与页面上那排指标同序，客服列在前）。 */
const CSV_COLUMNS = [
  { key: 'label', label: '客服' },
  { key: 'support_agent_id', label: '客服 ID' },
  ...AGENT_METRICS,
  { key: 'installations', label: '设备数' },
  { key: 'last_seen_at', label: '最近活跃' },
];

/** 页面状态：只放内存，切页面即丢。窗口偏好跟着「这次想看多久」走，不值得跨刷新记住。 */
const state = { days: 14, data: null, error: null, loading: false };

/**
 * 大数字缩写：token 动辄七位数，铺满一整行会挤掉旁边的指标。
 * 单位用中文（万 / 亿），别用 K/M —— 这一页从头到尾都是中文。
 * @param {unknown} value - 数值。
 * @returns {string} 结果；没有数据给 `—`。
 */
export function compact(value) {
  if (value === null || value === undefined || value === '') return DASH;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DASH;
  if (Math.abs(parsed) < 10_000) return num(parsed);
  if (Math.abs(parsed) < 100_000_000) return `${(parsed / 10_000).toFixed(parsed < 1_000_000 ? 1 : 0)} 万`;
  return `${(parsed / 100_000_000).toFixed(1)} 亿`;
}

/**
 * 一位客服 / 一台设备是否有任何数据。全会话数为 0 且 token 全为 0，就当作没有数据 ——
 * 画一排 0 比画「—」更容易被误读成「这个人这周一点活没干」。
 * @param {object} row - 明细。
 * @returns {boolean} 有数据为 true。
 */
export function hasAnyUsage(row) {
  if (!row || typeof row !== 'object') return false;
  let total = 0;
  for (const metric of [...AGENT_METRICS, ...UNBOUND_METRICS]) {
    const value = Number(row[metric.key]);
    if (Number.isFinite(value)) total += value;
  }
  return total > 0;
}

/**
 * 把服务端返回的 `/agents` 摊平成页面要的三个清单。
 *
 * 容错分三种：标准包 `{agents, unbound, window}`；平台裸数组（`data` 本身就是数组）；
 * 以及 `{ agent, usage }` 这种按 id 分组的写法。代理层将来换了形状，这一页不至于整块空白。
 * @param {unknown} payload - 接口 `data`。
 * @returns {{window: object|null, generatedAt: string|null, agents: object[], unbound: object[], totals: object|null}}
 */
export function normalizeAgents(payload) {
  const root = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const rawAgents = Array.isArray(payload) ? payload : (root.agents ?? root.items ?? []);
  const agents = [].concat(rawAgents).map(flattenRow).filter((row) => row && typeof row === 'object');
  const unbound = [].concat(root.unbound ?? root.unbound_installations ?? []).map(flattenRow).filter(Boolean);
  return {
    window: root.window ?? null,
    generatedAt: root.generatedAt ?? root.generated_at ?? null,
    agents,
    unbound,
    totals: root.totals ?? null,
  };
}

/** `{ agent: {...}, usage: {...} }` → 一个对象。已是扁平的就原样返回。 */
function flattenRow(row) {
  if (!row || typeof row !== 'object') return null;
  const head = row.agent ?? row.support_agent ?? null;
  const usage = row.usage ?? row.stats ?? null;
  if (head && typeof head === 'object') return { ...head, ...(usage && typeof usage === 'object' ? usage : {}) };
  return row;
}

/** 客服展示名：平台给了 label 就用它，否则退回 id，最后才是占位符。 */
function agentName(row) {
  return row.label ?? row.name ?? row.support_agent_id ?? DASH;
}

/** 控制台令牌失效 / 前端资源与后端错配时的口径：都指向「去设置页重启或重绑」。 */
function isMissingRoute(cause) {
  return cause?.status === 404 || cause?.status === 405;
}

/** 一个 KPI 数字块（外壳的统计页同样写法，这里保持同一套 class）。 */
function kpi(label, value, sub) {
  return node('div', { class: 'kpi' }, [
    node('div', { class: 'kpi-label', text: label }),
    node('div', { class: 'kpi-value', text: value }),
    sub ? node('div', { class: 'kpi-sub', text: sub }) : null,
  ]);
}

/** 一排指标：每项一个 .kpi，文字短，窄屏也能两列铺开。 */
function metricRow(metrics, row) {
  return node(
    'div',
    { class: 'kpi-row agents-kpis' },
    metrics.map((metric) => kpi(metric.label, hasAnyUsage(row) ? metric.format(row[metric.key]) : DASH)),
  );
}

/** 顶部总览：只汇总「人」，未绑定设备单独点名。 */
function overview(data) {
  const agents = data.agents;
  const sum = (key) => {
    const values = agents.map((row) => Number(row[key])).filter((value) => Number.isFinite(value));
    return values.length === 0 ? null : values.reduce((total, value) => total + value, 0);
  };
  const unbound = data.unbound;
  const unboundSessions = (() => {
    const values = unbound.map((row) => Number(row.sessions)).filter((value) => Number.isFinite(value));
    return values.length === 0 ? null : values.reduce((total, value) => total + value, 0);
  })();
  return node('div', { class: 'kpi-row' }, [
    kpi('客服人数', agents.length === 0 ? DASH : num(agents.length)),
    kpi(
      '绑定设备',
      sum('installations') === null ? DASH : num(sum('installations')),
      '按客服去重后加总',
    ),
    kpi('会话数', sum('sessions') === null ? DASH : num(sum('sessions'))),
    kpi('输入 token', sum('input_tokens') === null ? DASH : compact(sum('input_tokens'))),
    kpi('输出 token', sum('output_tokens') === null ? DASH : compact(sum('output_tokens'))),
    unbound.length === 0
      ? kpi('未绑定设备', '0', '没有漏记的机器')
      : node('div', { class: 'kpi kpi-warn' }, [
          node('div', { class: 'kpi-label', text: '未绑定设备' }),
          node('div', { class: 'kpi-value', text: num(unbound.length) }),
          node('div', {
            class: 'kpi-sub',
            text: unboundSessions === null ? '不计入任何客服' : `${num(unboundSessions)} 会话不计入任何客服`,
          }),
        ]),
  ]);
}

/** 一位客服一个面板。 */
function agentPanel(row) {
  const devices = Number(row.installations);
  const head = badge(
    Number.isFinite(devices) && devices > 0 ? `${num(devices)} 台设备` : '绑定设备未知',
    Number.isFinite(devices) && devices > 0 ? 'ok' : 'idle',
  );
  const actions = row.support_agent_id
    ? node('code', { class: 'muted agents-id', text: String(row.support_agent_id) })
    : null;
  const body = [metricRow(AGENT_METRICS, row)];
  if (row.last_seen_at) {
    body.push(node('div', { class: 'muted agents-last', text: `最近活跃：${dateTime(row.last_seen_at)}` }));
  }
  return panel(agentName(row), [actions, head], body);
}

/** 未绑定设备：单列一块，标题里就必须写着它不算进任何人。 */
function unboundPanel(rows) {
  const body = rows.map((row) =>
    node('div', { class: 'agents-unbound' }, [
      node('div', { class: 'agents-unbound-head' }, [
        node('span', { class: 'agents-name', text: row.label ?? row.installation_id ?? '未命名设备' }),
        row.last_seen_at ? node('span', { class: 'muted', text: `最近活跃 ${dateTime(row.last_seen_at)}` }) : null,
      ]),
      metricRow(UNBOUND_METRICS, row),
    ]),
  );
  return panel('未绑定设备', badge('不计入任何客服', 'warn'), [
    node('p', {
      class: 'hint',
      text: '这些设备上的控制台还没有绑定客服令牌，用量照常记录，但归不到任何客服名下。'
        + '到「设置 · 身份与同步」里绑定之后，新产生的用量就会记到对应客服头上（已经发生的不会追溯）。',
    }),
    ...body,
  ]);
}

/** 空态：接口 404 说明插件半还没跟上，跟「没数据」是两回事。 */
function blockedState() {
  return panel(
    '客服用量',
    null,
    [
      emptyState(
        '还拿不到用量数据',
        '插件侧还没有 GET /api/agents（多半是宿主半仍是旧版本，需要完全退出 DSH 再打开），'
          + '或者这台设备还没绑定客服令牌。两种都处理完之后回来刷新即可。',
        [
          button('去设置页绑定', () => { location.hash = '#/settings'; }, 'primary'),
          button('重试', () => refresh().catch((cause) => toast(`加载失败：${cause.message}`, 'error'))),
        ],
      ),
    ],
  );
}

/** 真正的空数据（接口通了，但这段时间谁都没动）。 */
function emptyUsageState() {
  return panel(
    '客服用量',
    null,
    [
      emptyState(
        '这段时间还没有用量',
        '接口是通的，只是这个窗口里没有记录。换一个更长的时间窗口看看，或者确认同步是否开着。',
        [button('去设置页看看同步', () => { location.hash = '#/settings'; })],
      ),
    ],
  );
}

/** 画整页。 */
function renderBody() {
  const container = document.getElementById('page-body');
  if (!container) return;
  clear(container);

  if (state.error) {
    container.appendChild(
      isMissingRoute(state.error)
        ? blockedState()
        : node('div', { class: 'banner banner-error' }, [
            node('strong', { text: '客服用量加载失败' }),
            node('span', { text: ` ${state.error.message ?? state.error}` }),
            node('div', {
              class: 'muted',
              text: '如果是「未绑定」或「平台地址为空」，到「设置 · 身份与同步」里处理；改完回来点右上角刷新。',
            }),
          ]),
    );
    return;
  }

  const data = state.data;
  if (!data) {
    container.appendChild(node('div', { class: 'loading', text: '加载中…' }));
    return;
  }

  const win = data.window;
  container.appendChild(
    node('div', { class: 'muted agents-meta' }, [
      node('span', {
        text: win
          ? `统计窗口 ${win.from} ~ ${win.to}（${win.timezone ?? DASH}）`
          : `统计窗口：近 ${state.days} 天`,
      }),
      data.generatedAt
        ? node('span', { text: ` · 生成于 ${new Date(data.generatedAt).toLocaleTimeString('zh-CN')}` })
        : null,
      data.unbound.length > 0
        ? node('span', { class: 'agents-note', text: ' · 未绑定设备的用量单列在最后，不计入任何客服' })
        : null,
    ]),
  );

  if (data.agents.length === 0 && data.unbound.length === 0) {
    container.appendChild(emptyUsageState());
    return;
  }

  container.appendChild(overview(data));
  for (const row of data.agents) container.appendChild(agentPanel(row));
  if (data.unbound.length > 0) container.appendChild(unboundPanel(data.unbound));
}

/**
 * 单元格转义：带逗号、引号、换行的字段必须整格加引号，内部引号翻倍。
 * @param {unknown} value - 原值。
 * @returns {string} CSV 单元格。
 */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * 前端自拼 CSV（接口没给 format=csv 时兜底）。
 * 口径与页面一致：未绑定设备也进表，客服列写「（未绑定）」—— 导出的表跟屏幕上看的是同一份东西，
 * 不能导出来之后才发现少了那几台机器。
 * @param {ReturnType<typeof normalizeAgents>} data - 数据。
 * @returns {string} CSV 文本（带 BOM，Excel 打开中文不乱码）。
 */
export function buildCsv(data) {
  const lines = [CSV_COLUMNS.map((column) => csvCell(column.label)).join(',')];
  const rows = [
    ...data.agents,
    ...data.unbound.map((row) => ({ ...row, label: '（未绑定）', support_agent_id: row.installation_id })),
  ];
  for (const row of rows) {
    lines.push(CSV_COLUMNS.map((column) => csvCell(column.format ? column.format(row[column.key]) : row[column.key])).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** 触发浏览器下载。用 objectURL，不依赖任何外部地址。 */
function download(filename, text) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = node('a', { href: url, download: filename });
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // 立刻释放会偶发打断下载（Safari），挪到下一轮事件循环。
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** 导出 CSV：优先问插件要 `format=csv`，拿不到就按同一口径自己拼。 */
async function exportCsv() {
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `客服用量-${state.days}天-${stamp}.csv`;
  try {
    const raw = await fetch(`api/agents?${toQuery({ days: state.days, format: 'csv' })}`, {
      headers: { 'x-cs-token': document.querySelector('meta[name="cs-token"]')?.content ?? '' },
    });
    const type = raw.headers.get('content-type') ?? '';
    if (raw.ok && !type.includes('json')) {
      download(filename, await raw.text());
      toast('已导出 CSV');
      return;
    }
  } catch {
    /* 走下面的兜底 */
  }
  if (!state.data) {
    toast('还没有数据，先刷新一次', 'error');
    return;
  }
  download(filename, buildCsv(state.data));
  toast('已导出 CSV');
}

/** 拉数据。 */
async function refresh() {
  state.loading = true;
  try {
    const payload = await get('/agents', toQuery({ days: state.days }));
    state.data = normalizeAgents(payload);
    state.error = null;
  } catch (cause) {
    state.data = null;
    state.error = cause;
  } finally {
    state.loading = false;
  }
  renderBody();
}

/**
 * 页面入口。
 * @param {HTMLElement} container - 容器。
 * @param {{registerRefresh: Function}} ctx - 外壳上下文。
 * @returns {Promise<void>} 完成。
 */
export async function render(container, ctx) {
  clear(container);
  container.appendChild(
    node('div', { class: 'page-actions' }, [
      select(WINDOWS, String(state.days), (value) => {
        state.days = Number(value);
        refresh().catch((cause) => toast(`加载失败：${cause.message}`, 'error'));
      }),
      button('导出 CSV', () => exportCsv().catch((cause) => toast(`导出失败：${cause.message}`, 'error'))),
      button('刷新', () => refresh().catch((cause) => toast(`加载失败：${cause.message}`, 'error'))),
    ]),
  );
  container.appendChild(node('div', { class: 'page-body', id: 'page-body' }));
  await refresh();
  ctx?.registerRefresh?.(() => refresh());
}
