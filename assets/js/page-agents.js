/**
 * 工作台 · 客服用量页。
 *
 * 回答一个具体问题：「这几天每个客服到底干了多少活」。数据**不在插件里**：插件只上报事件，
 * 聚合在二维码平台（按 support_agent_id 算）。但这一页**不能直连平台** ——
 *
 *   控制台跑在 DSH 源（如 http://127.0.0.1:49604/cs/），平台是另一个站。平台的会话 cookie 是
 *   SameSite=Strict，跨站 fetch 不会带上；就算带了，平台也没给控制台开 CORS。直连的结果是
 *   控制台永远拿不到数据，而报错信息（Failed to fetch）还什么忙都帮不上。
 *
 * 所以取数走**插件自己的代理**：GET /agents?from&to（即 /cs/api/agents），由插件服务端用设备令牌
 * 转发到平台。同源、无 cookie、错误也能被翻译成人话。本页只负责摆数字与导出。
 *
 * 代理返回**四种形状，全部 HTTP 200**（不是错误就不该用错误码表达，页面也才好分情况说话）：
 *   1) { configured: false, reason }                     —— 同步没开 / 无地址 / 没绑令牌
 *   2) { configured: true, authorized: false, reason }   —— 令牌失效，去设置页重新绑定
 *   3) { configured: true, error: true, reason }         —— 平台暂时不可用，可以重试
 *   4) { filters, time_zone, agents: [...], unbound: {...}, fetchedAt } —— 正常数据
 *
 * 三条不让步的口径：
 *   1. **未绑定设备单列，标注「不计入任何客服」。** 平台把它放在一个对象里（不是数组），
 *      这里统一摊平；混进「其他」就成了一行既不是人也不是故障的幽灵。
 *   2. **没有数据一律 `—`，不拿 0 冒充。** 「这周 0 条回复」和「这周没同步上来」是两回事。
 *   3. 拿不到时把**代理给的原因**原样说出来，并指向设置页 —— 不画一张空表假装「没有数据」。
 */

import { get, toQuery } from './api.js';
import { badge, button, clear, emptyState, node, panel, select, toast } from './dom.js';
import { DASH, ms, num } from './format.js';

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

/** 未绑定设备能看到的字段（活动天数按天桶算不出来，平台只能给会话与 token 与动作数）。 */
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
];

/**
 * 平台与代理之间的字段别名。
 *
 * 平台的聚合列叫 drafts_created / tickets_created / patrols，页面上的说法是
 * 「新增草稿 / 处理工单 / 巡逻次数」—— 两套名字都得认，否则换个版本的后端，
 * 这一页就有几格悄悄变成「—」，而且没人看得出是改名了还是真没数据。
 */
const FIELD_ALIASES = {
  replies_sent: ['replies_sent', 'drafts_sent', 'sent'],
  tickets_handled: ['tickets_handled', 'tickets_created'],
  patrol_runs: ['patrol_runs', 'patrols'],
};

/** 页面状态：只放内存，切页面即丢。 */
const state = { days: 14, data: null };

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
 * 按指标取值，认别名。
 * @param {object} row - 一行明细。
 * @param {string} key - 指标键。
 * @returns {unknown} 值（都缺就是 undefined）。
 */
function valueOf(row, key) {
  const names = FIELD_ALIASES[key] ?? [key];
  for (const name of names) {
    if (row[name] !== undefined && row[name] !== null) return row[name];
  }
  return undefined;
}

/**
 * 一位客服 / 一台设备是否有任何数据。所有指标都是 0 就当没有数据 ——
 * 画一排 0 比画「—」更容易被误读成「这个人这周一点活没干」。
 * @param {object} row - 明细。
 * @returns {boolean} 有数据为 true。
 */
export function hasAnyUsage(row) {
  if (!row || typeof row !== 'object') return false;
  let total = 0;
  for (const metric of [...AGENT_METRICS, ...UNBOUND_METRICS]) {
    const value = Number(valueOf(row, metric.key));
    if (Number.isFinite(value)) total += value;
  }
  return total > 0;
}

/** 客服展示名：平台给了 name/label 就用它，否则退回 id，最后才是占位符。 */
function agentName(row) {
  return row.label ?? row.name ?? row.support_agent_id ?? '未命名客服';
}

/** 未绑定设备的展示名。 */
function unboundName(row) {
  return row.label ?? row.name ?? row.support_agent_id ?? row.installation_id ?? '未绑定设备';
}

/** 是不是一条可用的明细行。 */
function isRow(row) {
  return Boolean(row && typeof row === 'object' && !Array.isArray(row));
}

/**
 * 把代理返回的四种形状摊平成页面要的东西。
 *
 * @param {unknown} payload - `GET /agents` 的 `data`。
 * @returns {{kind: 'ok'|'unconfigured'|'unauthorized'|'error', reason: string|null, window: object|null, timeZone: string|null, fetchedAt: string|null, agents: object[], unbound: object[]}}
 */
export function normalizeAgents(payload) {
  const root = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  // 代理在**四种形状**里都会带上本次窗口（顶层 from/to）与 fetchedAt，失败时也用得上：
  // 提示里能说清「是哪个窗口取不到」，而不是让人猜。
  const range = root.from && root.to ? { from: root.from, to: root.to } : null;
  const empty = {
    kind: 'ok',
    reason: null,
    window: range,
    timeZone: root.time_zone ?? root.timezone ?? null,
    fetchedAt: root.fetchedAt ?? null,
    agents: [],
    unbound: [],
  };
  // 形状 1：没配置。没理由也说一声「没配置」，不能静默画空表。
  if (root.configured === false) {
    return { ...empty, kind: 'unconfigured', reason: root.reason ?? '同步还没有配置好' };
  }
  // 形状 2：令牌失效。
  if (root.authorized === false || root.unauthorized === true) {
    return { ...empty, kind: 'unauthorized', reason: root.reason ?? '客服令牌已失效' };
  }
  // 形状 3：平台暂时不可用。error 必须是 true —— 正常数据里也可能出现同名字段。
  if (root.error === true) {
    return { ...empty, kind: 'error', reason: root.reason ?? '平台暂时不可用' };
  }
  // 形状 4：正常数据。filters 是平台的 from/to，window 只是早期草稿里的写法。
  const filters = root.filters && typeof root.filters === 'object' ? root.filters : null;
  return {
    ...empty,
    // 平台给 filters{from,to}；代理透传时又补了顶层 from/to。两者取其一即可。
    window: (filters ? { from: filters.from, to: filters.to } : null) ?? root.window ?? range,
    fetchedAt: root.fetchedAt ?? root.generatedAt ?? null,
    agents: [].concat(root.agents ?? root.items ?? []).filter(isRow),
    unbound: flattenUnbound(root.unbound ?? root.unbound_installations),
  };
}

/**
 * 未绑定设备有两种写法：平台给的是**一个对象**（`{ support_agent_id: '', name, ...totals }`），
 * 也有按安装实例列成数组的版本。统一摊平成数组；空值直接丢掉 ——
 * 没有未绑定用量时不该在页面上占一块。
 * @param {unknown} value - unbound 字段。
 * @returns {object[]} 明细行。
 */
function flattenUnbound(value) {
  if (!value) return [];
  return [].concat(value).filter(isRow);
}

/**
 * `YYYY-MM-DD` + 天数 → 时间窗口。口径与插件的统计页一致：**含当天**，所以
 * from = today - (days - 1)。代理会把它原样转给平台。
 * @param {number} days - 天数。
 * @param {Date} [now] - 参考时间（测试注入）。
 * @returns {{from: string, to: string}} 起止日。
 */
export function windowOf(days, now = new Date()) {
  const to = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const from = new Date(now.getTime());
  from.setDate(from.getDate() - Math.max(0, days - 1));
  return {
    from: `${from.getFullYear()}-${pad(from.getMonth() + 1)}-${pad(from.getDate())}`,
    to,
  };
}

/** 两位补零。 */
function pad(value) {
  return String(value).padStart(2, '0');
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
    metrics.map((metric) => kpi(metric.label, hasAnyUsage(row) ? metric.format(valueOf(row, metric.key)) : DASH)),
  );
}

/** 把一组行的某个指标加起来；一行都没有就返回 null（不拿 0 冒充）。 */
function sumOf(rows, key) {
  let total = 0;
  let seen = false;
  for (const row of rows) {
    const value = Number(valueOf(row, key));
    if (!Number.isFinite(value)) continue;
    total += value;
    seen = true;
  }
  return seen ? total : null;
}

/** 顶部总览：只汇总「人」，未绑定设备单独点名。 */
function overview(data) {
  const sessions = sumOf(data.agents, 'sessions');
  const inputTokens = sumOf(data.agents, 'input_tokens');
  const outputTokens = sumOf(data.agents, 'output_tokens');
  const replies = sumOf(data.agents, 'replies_sent');
  const unboundSessions = sumOf(data.unbound, 'sessions');
  return node('div', { class: 'kpi-row' }, [
    kpi('客服人数', data.agents.length === 0 ? DASH : num(data.agents.length)),
    kpi('会话数', sessions === null ? DASH : num(sessions)),
    kpi('输入 token', inputTokens === null ? DASH : compact(inputTokens)),
    kpi('输出 token', outputTokens === null ? DASH : compact(outputTokens)),
    kpi('发出回复', replies === null ? DASH : num(replies)),
    data.unbound.length === 0
      ? kpi('未绑定设备', '0', '没有漏记的机器')
      : node('div', { class: 'kpi kpi-warn' }, [
          node('div', { class: 'kpi-label', text: '未绑定设备' }),
          node('div', { class: 'kpi-value', text: num(data.unbound.length) }),
          node('div', {
            class: 'kpi-sub',
            text: unboundSessions === null ? '不计入任何客服' : `${num(unboundSessions)} 会话不计入任何客服`,
          }),
        ]),
  ]);
}

/** 最近活跃时间：只取到分钟，别把 ISO 串整段糊在卡片上。 */
function lastSeenText(iso) {
  if (!iso) return null;
  return String(iso).slice(0, 16).replace('T', ' ');
}

/** 一位客服一个面板。 */
function agentPanel(row) {
  // 平台会给 disabled / orphaned 两个标记：停用的账号历史数据还在（要看），
  // 已删除客服留下的是「历史客服」（名字都对不上了）。两种都画出来，但得说清楚。
  const kind = row.orphaned ? 'warn' : row.disabled ? 'idle' : 'ok';
  const label = row.orphaned ? '历史客服' : row.disabled ? '已停用' : '在岗';
  const actions = row.support_agent_id
    ? node('code', { class: 'muted agents-id', text: String(row.support_agent_id) })
    : null;
  const body = [metricRow(AGENT_METRICS, row)];
  const seen = lastSeenText(row.last_seen_at);
  if (seen) body.push(node('div', { class: 'muted agents-last', text: `最近活跃：${seen}` }));
  return panel(agentName(row), [actions, badge(label, kind)], body);
}

/** 未绑定设备：单列一块，标题里就必须写着它不算进任何人。 */
function unboundPanel(rows) {
  const body = rows.map((row) => {
    const seen = lastSeenText(row.last_seen_at);
    return node('div', { class: 'agents-unbound' }, [
      node('div', { class: 'agents-unbound-head' }, [
        node('span', { class: 'agents-name', text: unboundName(row) }),
        seen ? node('span', { class: 'muted', text: `最近活跃 ${seen}` }) : null,
      ]),
      metricRow(UNBOUND_METRICS, row),
    ]);
  });
  return panel('未绑定设备', badge('不计入任何客服', 'warn'), [
    node('p', {
      class: 'hint',
      text: '这些设备上的控制台还没有绑定客服令牌，用量照常记录，但归不到任何客服名下。'
        + '到「设置 · 身份与同步」里绑定之后，新产生的用量就会记到对应客服头上（已经发生的不会追溯）。',
    }),
    ...body,
  ]);
}

/** 重试：失败时说一句「还是取不到」，不弹原始异常。 */
function retryNow() {
  refresh().catch(() => toast('还是取不到，稍后再试', 'error'));
}

/**
 * 三种非正常形状的整页提示。
 *
 * 三种各有各的出路：没配置 → 去设置页；令牌失效 → 重新绑定；平台不可用 → 重试。
 * 代理给的 reason 原样贴在下面 —— 它才是真正的诊断信息（例如「平台返回 503」）。
 * @param {{kind: string, reason: string|null}} notice - 形状。
 * @returns {HTMLElement} 面板。
 */
function noticePanel(notice) {
  const presets = {
    unconfigured: {
      title: '客服用量还没有接通',
      detail: '用量要先从插件同步到平台，再按客服汇总回来。到「设置 · 身份与同步」里打开同步、填平台地址并绑定客服令牌。',
      actions: () => [button('去设置页', () => { location.hash = '#/settings'; }, 'primary'), button('重试', retryNow)],
    },
    unauthorized: {
      title: '平台不认这枚客服令牌了',
      detail: '令牌可能已经失效，或者被管理员在平台上撤销、重签过了。重新绑定一枚即可，其它数据不会丢。',
      actions: () => [button('去设置页重新绑定', () => { location.hash = '#/settings'; }, 'primary'), button('重试', retryNow)],
    },
    error: {
      title: '平台暂时取不到数据',
      detail: '插件已经把请求发出去了，但平台那边没有正常返回。多数是平台在升级或数据库忙，过一会儿再试。',
      actions: () => [button('重试', retryNow, 'primary')],
    },
  };
  const preset = presets[notice.kind] ?? presets.error;
  return panel('客服用量', null, [
    emptyState(
      preset.title,
      notice.reason ? `${preset.detail}（原因：${notice.reason}）` : preset.detail,
      preset.actions(),
    ),
  ]);
}

/** 真正的空数据（接口通了，但这段时间谁都没动）。 */
function emptyUsageState() {
  return panel('客服用量', null, [
    emptyState(
      '这段时间还没有用量',
      '代理是通的，只是这个窗口里没有记录。换一个更长的时间窗口看看，或者确认同步是否开着。',
      [button('去设置页看看同步', () => { location.hash = '#/settings'; })],
    ),
  ]);
}

/** 画整页。 */
function renderBody() {
  const container = document.getElementById('page-body');
  if (!container) return;
  clear(container);

  const data = state.data;
  if (!data) {
    container.appendChild(node('div', { class: 'loading', text: '加载中…' }));
    return;
  }
  if (data.kind !== 'ok') {
    container.appendChild(noticePanel(data));
    return;
  }

  const win = data.window;
  container.appendChild(
    node('div', { class: 'muted agents-meta' }, [
      node('span', {
        text: win?.from && win?.to
          ? `统计窗口 ${win.from} ~ ${win.to}${data.timeZone ? `（${data.timeZone}）` : ''}`
          : `统计窗口：近 ${state.days} 天`,
      }),
      data.fetchedAt
        ? node('span', { text: ` · 取数于 ${new Date(data.fetchedAt).toLocaleTimeString('zh-CN')}` })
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
 * 取一次数据：固定走插件代理 `GET /agents`（同源，原因见文件头）。
 *
 * 代理承诺「形状永远 200」，但真出网络错误、或后端还是旧版（404 / 405）时仍会抛 ——
 * 那两种各给一句能照着做的话，不让页面停在「加载中」。
 */
async function refresh() {
  const win = windowOf(state.days);
  try {
    const payload = await get('/agents', toQuery({ from: win.from, to: win.to }));
    state.data = normalizeAgents(payload);
  } catch (cause) {
    const missing = cause?.status === 404 || cause?.status === 405;
    state.data = {
      kind: missing ? 'unconfigured' : 'error',
      reason: missing
        ? '插件还没有 GET /agents 这个接口，多半是后端仍是旧版本，完全退出 DSH 再打开一次'
        : `请求插件代理失败：${cause?.message ?? cause}`,
    };
  }
  renderBody();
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
 * 在浏览器里拼 CSV —— **不依赖平台的 CSV 路由**：那条路由要平台登录态，而控制台在另一个源上，
 * 跨站拿不到。导出的就是「屏幕上这一份」，所以未绑定设备也进表、客服列写「（未绑定）」——
 * 不能导出来之后才发现少了那几台机器。
 * @param {ReturnType<typeof normalizeAgents>} data - 数据。
 * @returns {string} CSV 文本（带 BOM，Excel 打开中文不乱码）。
 */
export function buildCsv(data) {
  const lines = [CSV_COLUMNS.map((column) => csvCell(column.label)).join(',')];
  const rows = [
    ...data.agents,
    ...data.unbound.map((row) => ({
      ...row,
      label: '（未绑定）',
      // 平台给的 unbound 对象里 support_agent_id 是空串（不是 null），?? 拦不住空串。
      support_agent_id: row.support_agent_id || row.installation_id || '',
    })),
  ];
  for (const row of rows) {
    const cells = CSV_COLUMNS.map((column) => {
      if (column.format) return csvCell(column.format(valueOf(row, column.key)));
      // 客服名有两种字段名（平台给 name，早期草稿写 label）—— 只用 row[key] 会导出一整列空白。
      if (column.key === 'label') return csvCell(agentName(row));
      return csvCell(row[column.key]);
    });
    lines.push(cells.join(','));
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

/** 导出 CSV：基于已经取到的数据在浏览器里生成。 */
function exportCsv() {
  const data = state.data;
  if (!data || data.kind !== 'ok') {
    toast('现在没有数据可导出', 'error');
    return;
  }
  if (data.agents.length === 0 && data.unbound.length === 0) {
    toast('这个窗口里没有用量', 'error');
    return;
  }
  const win = data.window;
  const stamp = win?.from && win?.to ? `${win.from}_${win.to}` : new Date().toISOString().slice(0, 10);
  download(`客服用量-${stamp}.csv`, buildCsv(data));
  toast('已导出 CSV');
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
      button('导出 CSV', () => exportCsv()),
      button('刷新', () => refresh().catch((cause) => toast(`加载失败：${cause.message}`, 'error'))),
    ]),
  );
  container.appendChild(node('div', { class: 'page-body', id: 'page-body' }));
  await refresh();
  ctx?.registerRefresh?.(() => refresh());
}
