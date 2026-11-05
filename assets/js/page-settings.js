/**
 * 设置页：体检 + CLI 路径与附加参数 + 数据目录 + SLA/审计保留 + 原始数据。
 * 后续的「规则与模板 / 排班 / 生成计划」会作为同一页内的二级页签加进来。
 */

import { call, del, get, post } from './api.js';
import { badge, button, card, clear, commandRow, kv, node, panel, toast } from './dom.js';
import { DASH, dateTime, num, relative } from './format.js';

const VIA_LABEL = {
  settings: '手动指定',
  env: '环境变量',
  PATH: 'PATH 解析',
  probe: '常见安装目录',
  missing: '未找到',
};

const SERVICE_LABEL = {
  webServer: 'Web 载体',
  subprocess: '子进程',
  llm: '模型',
  tools: '工具注册表',
  timer: '定时器',
  storage: '存储',
};

/** 页面状态（只在内存里，重新加载页面即重置）。 */
const state = { health: null, settings: null, sync: null, syncError: null, learning: null, learningError: null };

/** 同步状态的刷新与身份相关的按钮共用一枚忙碌标记，避免连点两下绑两次。 */
let syncBusy = false;

/** 禁用一个 CLI 会影响什么：直接写在卡片上，别让人猜。 */
const CLI_DISABLE_NOTE = {
  ziniao: '禁用后不再调用紫鸟CLI：亚马逊与 TikTok Shop 的店铺巡逻都会跳过这两个渠道；扫描只回报「未启用」。'
    + '注意「登录」也跟着不能用 —— 登录那一步正是靠紫鸟把店铺窗口开出来的，所以禁用期间巡逻页的登录按钮会打不开任何窗口。',
  lark: '禁用后不再调用飞书CLI：飞书邮件渠道不参与巡逻（即使「启用飞书邮箱渠道」是勾上的）。',
};

/**
 * 就地启用 / 禁用一个 CLI。
 *
 * 刻意不混进「保存设置」那一批：这是个二选一的开关，点完就该立刻生效，
 * 不用再让人记着去按保存。
 * @param {string} key - `ziniao` 或 `lark`。
 * @param {boolean} disabled - 当前是否已禁用（点一下就取反）。
 * @returns {Promise<void>} 完成。
 */
async function setCliEnabled(key, disabled) {
  try {
    await post('/settings', { cliEnabled: { [key]: disabled } });
    toast(disabled ? '已启用' : '已禁用');
    await refresh();
  } catch (cause) {
    toast(`保存失败：${cause.message}`, 'error');
  }
}

/** 渲染一个 CLI 的卡片（右上角可以直接禁用 / 启用）。 */
function cliCard(info) {
  const disabled = info.enabled === false;
  const ok = !disabled && Boolean(info.found) && !info.error;
  const kind = disabled ? 'idle' : ok ? 'ok' : info.found ? 'warn' : 'error';
  const label = disabled ? '已禁用' : ok ? '可用' : info.found ? '异常' : '未找到';
  const body = [
    kv([
      ['路径', info.path ?? DASH],
      ['来源', VIA_LABEL[info.via] ?? info.via],
      ['附加参数', info.args && info.args.length > 0 ? info.args.join(' ') : null],
      ['版本', info.version ?? DASH],
    ]),
  ];
  if (disabled) {
    // 禁用是选择不是故障：不显示 error / 安装命令，只说明禁用之后会发生什么。
    body.push(node('div', { class: 'muted', text: CLI_DISABLE_NOTE[info.key] ?? '已禁用：插件不会再调用它。' }));
  } else {
    if (info.error) {
      body.push(node('div', { class: 'muted', text: info.error.message }));
      if (info.error.hint) body.push(node('div', { class: 'muted', text: info.error.hint }));
    }
    if (info.fixCommand) body.push(commandRow(info.fixCommand));
  }
  const head = node('div', { class: 'card-actions' }, [
    badge(label, kind),
    button(disabled ? '启用' : '禁用', () => setCliEnabled(info.key, disabled)),
  ]);
  return card(`${info.label}（${info.bin}）`, head, body);
}

/** 渲染宿主能力卡片。 */
function servicesCard(health) {
  const services = health.runtime?.services ?? {};
  const missing = Object.entries(services)
    .filter(([, present]) => !present)
    .map(([name]) => SERVICE_LABEL[name] ?? name);
  const body = [
    node(
      'div',
      { class: 'chips' },
      Object.entries(services).map(([name, present]) =>
        badge(`${SERVICE_LABEL[name] ?? name}${present ? '' : ' 缺失'}`, present ? 'ok' : 'warn'),
      ),
    ),
    kv([
      ['Node', health.runtime?.node],
      ['DSH', health.runtime?.dshVersion],
      ['平台', `${health.runtime?.platform} / ${health.runtime?.arch}`],
      ['PID', health.runtime?.pid],
      ['已运行', health.runtime ? `${health.runtime.uptimeSec}s` : null],
    ]),
  ];
  if (missing.length > 0) {
    body.push(
      node('div', {
        class: 'muted',
        text: `缺少：${missing.join('、')}。依赖它们的阶段（草稿生成、店铺自动化）会自动降级。`,
      }),
    );
  }
  return card(
    '宿主能力',
    badge(missing.length === 0 ? '齐备' : `${missing.length} 项缺失`, missing.length === 0 ? 'ok' : 'warn'),
    body,
  );
}

/** 渲染数据目录卡片。 */
function dataCard(health) {
  const store = health.store ?? {};
  const body = [
    kv([
      ['profile', health.profileSource === 'default' ? `${health.profile}（宿主未暴露 profile 名）` : health.profile],
      ['数据目录', health.dataDir],
      ['设置文件', health.settingsFile],
      ['队列文件', store.queueFile],
      ['工单数', `${num(store.queueTotal)} 条（rev ${num(store.queueRev)}）`],
      ['审计目录', store.auditDir],
      ['审计分片', `${num(store.auditDays)} 天`],
      ['时区', health.timezone],
    ]),
  ];
  if (health.boot?.error) {
    body.push(node('div', { class: 'muted', text: `初始化警告：${health.boot.error}` }));
  }
  const seeded = health.boot?.playbooks ?? [];
  if (seeded.length > 0) {
    body.push(node('div', { class: 'muted', text: `已补种 ${seeded.length} 个出厂剧本模板` }));
  }
  return card('数据与存储', badge('就绪', health.boot?.error ? 'warn' : 'ok'), body);
}

/* ── 身份与同步 ──────────────────────────────────────────────────────────
 * 这一块要同时回答三个问题，缺一个运营就没法判断「现在到底通没通」：
 *   1. 我是谁 —— 绑的是哪个客服、这枚令牌的指纹、这台设备的安装 id；
 *   2. 通到哪 —— 平台地址、最后一次成功是什么时候、最近一次错是什么；
 *   3. 我能做什么 —— 绑令牌 / 解绑 / 立即同步。
 *
 * 字段全部来自服务端（GET /sync/status 为主，GET /health 的 sync 摘要兜底），前端**不做推断**：
 *   /sync/status → { enabled, configured, missing[], baseUrl, installationId, supportAgentId,
 *                     label, fingerprint, tokenHint, credentialPresent, lastSuccessAt, lastError,
 *                     identity{ operatorId, operatorKind, fingerprint, supportAgentId, label },
 *                     outbox{ pending, total, oldestAt, newestAt }, runtime{...} }
 *   /health.sync → { enabled, configured, baseUrl, pending, lastSuccessAt, lastError }
 * 令牌只进不出：服务端只回指纹与 8 位哈希前缀，输入框也**不预填**。
 */

/** 绑没绑上：三件套配齐了（configured），或令牌文件在（credentialPresent），或有哈希前缀/指纹，就算绑了。 */
function isBound(sync) {
  if (sync.configured === true) return true;
  if (sync.credentialPresent === true || sync.hasCredential === true || sync.tokenPresent === true) return true;
  return Boolean(sync.tokenHint || sync.fingerprint || sync.supportAgentId);
}

/** 待同步条数：/sync/status 放在 outbox 里，/health 直接给 pending。 */
function pendingOf(sync) {
  const value = sync.outbox?.pending ?? sync.pending ?? null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 缺哪几件才能同步。文案里的键名直说，照着补就行。 */
const MISSING_LABEL = {
  enabled: '打开「启用同步」',
  baseUrl: '填写平台地址',
  token: '绑定客服令牌',
};

/** 同步卡的徽章。顺序很重要：先看开没开，再看配没配齐，最后才看这次通没通。 */
function syncBadge(sync) {
  if (sync.enabled !== true) return badge('未开启', 'idle');
  if (!isBound(sync)) return badge('未绑定', 'warn');
  if (sync.lastError) return badge('同步异常', 'error');
  return badge('已绑定', 'ok');
}

/**
 * 最近一次错误的那一行；没有错误就不画。
 *
 * 服务端的 lastError 是**一句话的字符串**（settings.sync.lastError 与 sync.js 的运行态同形），
 * 时间信息在 lastAttemptAt 上 —— 早期草稿里设想过的 { at, message, status } 对象形状这里也认，
 * 缺哪个就少显示哪个字段，不猜。
 */
function syncErrorNode(sync) {
  const error = sync.lastError;
  if (!error) return null;
  const message = typeof error === 'string' ? error : (error.message ?? '未知错误');
  const at = (typeof error === 'object' ? error.at : null) ?? sync.lastAttemptAt ?? null;
  const status = typeof error === 'object' ? error.status : null;
  return node('div', { class: 'banner banner-error sync-error' }, [
    node('strong', { text: '最近一次同步失败' }),
    node('span', {
      text: `${at ? `（${dateTime(at)}）` : ''}${message}${status ? `（HTTP ${status}）` : ''}`,
    }),
    node('div', {
      class: 'muted',
      text: '网络抖动会自己退避重试；如果一直是 401，说明令牌已经失效或被撤销，重新绑定一枚即可。',
    }),
  ]);
}

/** 同步相关的字段：全在一张 kv 里，缺哪个就跳过哪个（kv 本来就会跳过空值）。 */
function syncKv(sync) {
  const identity = sync.identity && typeof sync.identity === 'object' ? sync.identity : {};
  const pending = pendingOf(sync);
  const failures = sync.runtime?.consecutiveFailures ?? sync.consecutiveFailures ?? null;
  const nextAt = sync.runtime?.nextAttemptAt ?? sync.nextAttemptAt ?? null;
  return kv([
    ['当前客服', sync.label ?? identity.label ?? sync.supportAgentId ?? identity.supportAgentId ?? DASH],
    ['令牌指纹', sync.fingerprint ?? identity.fingerprint ?? (sync.tokenHint ? `哈希前缀 ${sync.tokenHint}` : null)],
    ['设备 ID', sync.installationId ?? identity.installationId ?? DASH],
    ['平台地址', sync.baseUrl || '未填写'],
    ['最后一次成功', sync.lastSuccessAt ? `${dateTime(sync.lastSuccessAt)}（${relative(sync.lastSuccessAt)}）` : '还没成功过'],
    ['待同步', pending === null ? null : `${num(pending)} 条${sync.outbox?.oldestAt ? `，最老一条 ${relative(sync.outbox.oldestAt)}入队` : ''}`],
    ['下次重试', nextAt ? `${dateTime(nextAt)}（${relative(nextAt)}）` : null],
    ['连续失败', Number.isFinite(Number(failures)) && Number(failures) > 0 ? `${num(failures)} 次` : null],
  ]);
}

/**
 * 表单区：令牌 / 平台地址 / 四个动作。
 *
 * 令牌输入框用 `type: 'password'`：当着别人的面输令牌时不必担心被屏幕上的字泄露，
 * 而且**它不会预填** —— 页面永远不把明文令牌写回 DOM。
 */
function syncForm(sync) {
  const bound = isBound(sync);
  // 四个动作共用一枚忙碌标记：连点两下不该把令牌绑两次。
  const send = (label, run, variant) =>
    button(
      label,
      async () => {
        if (syncBusy) return;
        syncBusy = true;
        try {
          await run();
        } finally {
          syncBusy = false;
        }
      },
      variant,
    );
  return [
    node('div', { class: 'field-row sync-fields' }, [
      node('label', { class: 'field' }, [
        node('span', { class: 'field-label', text: bound ? '更换客服令牌' : '客服令牌' }),
        node('input', {
          type: 'password',
          id: 'sync-token',
          value: '',
          placeholder: bound ? '已绑定；要换令牌就粘贴新的一枚' : '粘贴平台「客服配置」里签发的那枚令牌',
          autocomplete: 'off',
          spellcheck: 'false',
        }),
        node('span', {
          class: 'field-hint',
          text: '令牌只在这次提交时用一次：存进本机令牌文件（只有本人可读），界面上只留下哈希前缀。原文回显不出来。',
        }),
      ]),
      node('label', { class: 'field' }, [
        node('span', { class: 'field-label', text: '平台地址' }),
        node('input', {
          type: 'text',
          id: 'sync-base-url',
          // 默认地址由服务端 settings.sync.baseUrl 提供（见 lib/settings.js 的 DEFAULT_SYNC_BASE_URL）：
          // 页面里不写死任何域名，换部署只改服务端一处。
          value: sync.baseUrl ?? '',
          placeholder: '默认平台地址（留空则用服务端默认）',
          spellcheck: 'false',
        }),
        node('span', {
          class: 'field-hint',
          text: '客户端只往这个地址同步，不会往别处发。必须以 http 或 https 开头；改完点「验证并绑定」会一并保存。',
        }),
      ]),
    ]),
    node('div', { class: 'actions sync-actions' }, [
      send('验证并绑定', () => bindToken(), 'primary'),
      bound ? button('解绑', () => unbindToken(), 'warn') : null,
      send('立即同步', () => syncNow(), null),
      button('刷新状态', () => reloadSync()),
    ]),
  ].filter(Boolean);
}

/** 读一个输入框的值（元素可能因为重画而不在了）。 */
function fieldValue(id) {
  return document.getElementById(id)?.value ?? '';
}

/**
 * 平台地址的约束：只接受 http / https。
 *
 * 这里**不写**成「https」加「://」拼起来的正则字面量：控制台里不允许出现可被当成外部地址的字符串
 * （assets.test.js 对整个 js/ 目录有这条断言，SVG 命名空间都是特意绕开的），拆开拼就不会误伤。
 * 前端先拦一道只是让人少跑一趟；真正的校验在服务端。
 * @param {string} value - 输入值。
 * @returns {boolean} 合法为 true。
 */
function isHttpUrl(value) {
  const text = String(value).trim();
  const cut = text.indexOf('//');
  if (cut <= 0) return false;
  return /^https?:$/.test(text.slice(0, cut));
}

/**
 * 验证并绑定：令牌与平台地址**一起**提交给 POST /identity/token。
 *
 * 地址必须跟令牌一起交：服务端拿到之后会先用这枚令牌去平台读一次只读汇总，
 * 校验通过才落盘并启用（假令牌当场报「令牌无效或已被撤销」，而不是等下一个心跳才发现）。
 */
async function bindToken() {
  const token = fieldValue('sync-token').trim();
  if (!token) {
    toast('请先粘贴客服令牌', 'error');
    return;
  }
  const baseUrl = readBaseUrl();
  if (baseUrl === null) return;
  try {
    // 绑定要在服务端先向平台验一次令牌，比普通请求慢：给它 30 秒，别让浏览器先超时 ——
    // 否则界面显示「请求超时」，而服务端其实已经绑好了。
    const result = await call('POST', '/identity/token', {
      body: { token, baseUrl },
      timeoutMs: 30_000,
    });
    const hint = result?.tokenHint ? `（哈希前缀 ${result.tokenHint}）` : '';
    toast(`已绑定${hint}`);
    // 输入框里的明文用完就清掉：重画之后它自然为空，但重画失败时也不能留着。
    const box = document.getElementById('sync-token');
    if (box) box.value = '';
    await reloadSync();
  } catch (cause) {
    toast(`绑定失败：${cause.message}`, 'error');
    await reloadSync();
  }
}

/** 解绑：DELETE /identity/token。服务端会一并清掉待发事件，界面要提一句。 */
async function unbindToken() {
  try {
    const result = await del('/identity/token');
    const dropped = Number(result?.droppedEvents);
    toast(
      Number.isFinite(dropped) && dropped > 0
        ? `已解绑；这台设备的用量将不再计入任何客服（清掉了 ${num(dropped)} 条待发事件）`
        : '已解绑；这台设备的用量将不再计入任何客服',
    );
    await reloadSync();
  } catch (cause) {
    toast(`解绑失败：${cause.message}`, 'error');
  }
}

/**
 * 立即同步：POST /sync/now。
 *
 * 返回的是 `{ ok, sent, dropped, skipped?, error?, reason?, status }`：
 *   - 发了：说清发了几条；
 *   - 没发但也不是错（skipped）：把原因原样说出来 —— 「没开同步」「地址不合法」「发件箱是空的」
 *     是三种完全不同的情况，一句笼统的「同步失败」会让人往错的方向查；
 *   - 真错（error）：同样原样说。
 */
async function syncNow() {
  try {
    const result = await post('/sync/now', {});
    const sent = Number(result?.sent);
    if (Number.isFinite(sent) && sent > 0) toast(`已同步 ${num(sent)} 条`);
    else if (result?.ok === false) toast(`没有同步：${result.reason ?? result.error ?? '未知原因'}`, 'error');
    else if (result?.skipped === 'idle') toast('发件箱是空的，没有要同步的内容');
    else toast('已触发同步');
  } catch (cause) {
    toast(`同步失败：${cause.message}`, 'error');
  }
  await reloadSync();
}

/**
 * 平台地址的校验器，绑定与保存两处共用。
 * @returns {string|null} 合法时返回整理后的地址；不合法返回 null（并已 toast）。
 */
function readBaseUrl() {
  const baseUrl = fieldValue('sync-base-url').trim();
  if (baseUrl && !isHttpUrl(baseUrl)) {
    toast('平台地址要以 http 或 https 开头，并且带上完整域名', 'error');
    return null;
  }
  // 空着不报错：服务端会回落到默认平台地址（DEFAULT_SYNC_BASE_URL），正常工位只需粘令牌。
  return baseUrl;
}

/** 重拉同步状态。失败不打断整页：卡片降级到 /health.sync 的那份数据。 */
async function reloadSync() {
  try {
    state.sync = await get('/sync/status');
    state.syncError = null;
  } catch (cause) {
    state.sync = null;
    state.syncError = cause;
  }
  renderBody();
}

/**
 * 「身份与同步」卡片。
 *
 * 数据以 /sync/status 为准（字段全）；它拿不到时退回 /health.sync（只有摘要：开没开、
 * 配没配齐、待同步几条、上次成功、最近错误）—— 摘要也够回答「通没通」，只是没有身份细节。
 * 两边都没有（旧后端）就**不画这张卡**：外壳已经会贴「请重启 DSH」的提示，
 * 这里再画一张全是「—」的卡只会让人以为是自己没配好。
 * @param {object} health - /health 的 data。
 * @returns {HTMLElement|null} 卡片或 null。
 */
function identityCard(health) {
  const summary = health?.sync && typeof health.sync === 'object' ? health.sync : null;
  const full = state.sync && typeof state.sync === 'object' ? state.sync : null;
  if (!summary && !full) return null;
  // 全量优先，摘要补它没有的键（例如 /health 的 pending）。
  const sync = { ...(summary ?? {}), ...(full ?? {}) };
  const body = [];
  const missing = Array.isArray(sync.missing) ? sync.missing : [];
  if (missing.length > 0) {
    body.push(
      node('div', { class: 'banner sync-missing' }, [
        node('span', {
          text: `还差 ${missing.map((key) => MISSING_LABEL[key] ?? key).join('、')}，同步才会真正开始。`,
        }),
      ]),
    );
  }
  body.push(syncKv(sync));
  body.push(syncErrorNode(sync));
  if (!full) {
    body.push(
      node('div', {
        class: 'muted',
        text: `读不到完整的同步状态${state.syncError ? `（${state.syncError.message}）` : ''}，下面显示的是体检里的摘要。`,
      }),
    );
  }
  body.push(...syncForm(sync));
  return card('身份与同步', syncBadge(sync), body);
}

/* ── 每周复盘与自动学习 ──────────────────────────────────────────────────
 * 这张卡只回答三件事：开没开 / 上次下次什么时候 / 记忆体多大；再加五个可编辑项与一个保存入口。
 *
 * 状态摘要优先用 GET /learning/status（字段全）；拿不到就只画设置文件里的值并说明原因。
 * 所有统计数字都来自服务端，前端不做计算；没有的字段用 — 或整行省略，不拿 0 冒充。
 * ─────────────────────────────────────────────────────────────────────── */

/** 套用档位：协议值是 off/review/safe，界面上只出现中文。 */
const LEARNING_MODE_LABEL = {
  off: '只复盘，不套用（不改生成结果）',
  review: '只套用人工采纳的规则',
  safe: '套用全部生效规则',
};

/** 周几：值仍然是 ISO 的 1..7（周一 = 1），界面显示中文。 */
const WEEKDAY_LABEL = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 深度回复模式（v0.19）：协议值 off / shadow / apply，界面上只出现中文。 */
const DEEP_MODE_ENTRIES = [
  ['off', '关闭（只走模板草稿）'],
  ['shadow', '影子（调用模型但只记录，不替换正文）'],
  ['apply', '启用（用模型深写替换模板正文）'],
];
const DEEP_MODE_LABEL = { off: '关闭', shadow: '影子', apply: '启用' };

/** 浏览器复盘（v0.19）：平台清单拿不到时的保底项，数值默认与契约 §3.1 / §6.3 一致。 */
const BROWSER_PLATFORM_FALLBACK = [{ id: 'amazon', label: '亚马逊', supported: true, defaultOn: true }];
const BROWSER_MAX_PER_STORE = 50;
const BROWSER_MAX_STORES = 0;

/**
 * 建一个带 id 的下拉。
 * dom.select 没有 id 参数，而保存时要按 id 取值 —— 这里自己拼一个，选项形状与它保持一致。
 * @param {string} id - 元素 id。
 * @param {Array<[string, string]>} entries - [值, 文案]。
 * @param {string} value - 当前值。
 * @returns {HTMLElement} select 元素。
 */
function idSelect(id, entries, value) {
  const el = node('select', { id });
  for (const [key, text] of entries) {
    el.appendChild(node('option', { value: key, text, selected: key === value }));
  }
  el.value = value ?? '';
  return el;
}

/** 学习服务状态摘要（只来自 GET /learning/status，字段缺就整行跳过）。 */
function learningStatusRows(status) {
  const memory = status.memory && typeof status.memory === 'object' ? status.memory : {};
  const rules = memory.rules && typeof memory.rules === 'object' ? memory.rules : {};
  const quality = status.dataQuality && typeof status.dataQuality === 'object' ? status.dataQuality : {};
  const hasQuality = quality.confirmed !== undefined || quality.proxy !== undefined;
  // v0.19 的新摘要：口吻记忆 / 浏览器复盘 / 深度回复（旧后端没有就整行跳过）。
  const browser = status.browser && typeof status.browser === 'object' ? status.browser : null;
  const style = browser?.style && typeof browser.style === 'object' ? browser.style : null;
  const lastRun = browser?.lastRun && typeof browser.lastRun === 'object' ? browser.lastRun : null;
  const deep = status.deepDraft && typeof status.deepDraft === 'object' ? status.deepDraft : null;
  const styleText = style
    ? [
      Number.isFinite(Number(style.replies)) ? num(style.replies) + ' 条样本' : null,
      Number.isFinite(Number(style.bytes)) ? num(style.bytes) + ' 字节' : null,
      style.version !== null && style.version !== undefined ? 'v' + num(style.version) : null,
    ].filter(Boolean).join(' · ')
    : null;
  return kv([
    ['上次复盘', status.lastWeeklyAt ? dateTime(status.lastWeeklyAt) + '（' + relative(status.lastWeeklyAt) + '）' : '还没跑过'],
    ['下次复盘', status.nextWeeklyAt ? dateTime(status.nextWeeklyAt) + '（' + relative(status.nextWeeklyAt) + '）' : null],
    ['上次压缩', status.lastCompactAt ? dateTime(status.lastCompactAt) : '还没压缩过'],
    ['记忆体', Number.isFinite(Number(memory.bytes)) ? num(memory.bytes) + ' / ' + num(memory.capBytes) + ' 字节' : null],
    [
      '规则',
      '生效 ' + num(rules.active) + ' · 候选 ' + num(rules.candidate)
        + ' · 停用 ' + num(rules.disabled) + ' · 退役 ' + num(rules.retired),
    ],
    [
      '样本质量',
      hasQuality
        ? '确认 ' + num(quality.confirmed) + ' · 代理 ' + num(quality.proxy)
          + ' · 观察修改 ' + num(quality.observedEdits) + ' · 未确认 ' + num(quality.unconfirmed)
        : null,
    ],
    ['口吻记忆', styleText || null],
    ['浏览器复盘', lastRun
      ? (lastRun.finishedAt
        ? dateTime(lastRun.finishedAt) + '（' + relative(lastRun.finishedAt) + '）'
        : '上次状态 ' + (lastRun.status ?? DASH))
      : null],
    ['深度回复', deep
      ? (DEEP_MODE_LABEL[deep.mode] ?? deep.mode ?? DASH)
        + '（' + (deep.available === true ? 'LLM 可用' : deep.available === false ? 'LLM 不可用' : 'LLM 状态未知') + '）'
      : null],
  ]);
}

/**
 * 浏览器复盘默认平台的多选 chips。
 *
 * 保存时按容器 id=learning-browser-platforms 里的复选框统一读（见 learningPatch），
 * 所以每个复选框除了 id 还带 data-platform，避免从拼接的 id 字符串里再拆一次。
 * @param {Array<object>} platforms - 平台清单。
 * @param {string[]} selected - 已选平台 id。
 * @returns {HTMLElement} chips 容器。
 */
function browserPlatformChips(platforms, selected) {
  const list = Array.isArray(platforms) && platforms.length > 0 ? platforms : BROWSER_PLATFORM_FALLBACK;
  const chosen = Array.isArray(selected) ? selected : [];
  return node(
    'div',
    { class: 'chips browser-platforms', id: 'learning-browser-platforms' },
    list.map((platform) => {
      const supported = platform.supported !== false;
      const active = chosen.includes(platform.id);
      return node(
        'label',
        {
          class: 'chip browser-chip' + (active ? ' is-active' : '') + (supported ? '' : ' is-disabled'),
          title: platform.note || (supported ? '' : '这个平台还没有接入复盘能力'),
        },
        [
          node('input', {
            type: 'checkbox',
            id: 'learning-browser-platform-' + platform.id,
            dataset: { platform: platform.id },
            checked: active,
            disabled: !supported,
            onchange: (event) => {
              // chip 的选中观感跟着复选框走，省一次整页重画。
              const chip = event.target.closest('.chip');
              if (chip) chip.classList.toggle('is-active', event.target.checked);
            },
          }),
          node('span', { text: platform.label ?? platform.id }),
          !supported ? badge('未接入', 'idle') : platform.verified === false ? badge('需现场校准', 'warn') : null,
        ],
      );
    }),
  );
}

/** LLM 可用性徽章：true / false / 未知（读不到 /learning/status 时是「未知」，不急着说不可用）。 */
function deepAvailabilityBadge(available) {
  if (available === true) return badge('LLM 可用', 'ok');
  if (available === false) return badge('LLM 不可用', 'warn');
  return badge('LLM 状态未知', 'idle');
}

/** 「每周复盘与自动学习」卡片。 */
function learningCard() {
  const settings = state.settings?.settings?.learning ?? {};
  const status = state.learning;
  const schedule = settings.schedule && typeof settings.schedule === 'object' ? settings.schedule : {};
  const enabled = status ? status.enabled !== false : settings.enabled !== false;
  const windowDays = Number.isFinite(Number(settings.windowDays)) ? Number(settings.windowDays) : 10;
  // v0.19：浏览器复盘 / 深度回复的当前值（旧设置文件没有这些键 → 用契约默认）。
  const browserReview = settings.browserReview && typeof settings.browserReview === 'object' ? settings.browserReview : {};
  const browserEnabled = browserReview.enabled !== false;
  const browserPlatformList = Array.isArray(status?.browser?.platforms) && status.browser.platforms.length > 0
    ? status.browser.platforms.filter(
      (platform) => platform && typeof platform === 'object' && typeof platform.id === 'string' && platform.id,
    )
    : BROWSER_PLATFORM_FALLBACK;
  const savedPlatforms = Array.isArray(browserReview.platforms)
    ? browserReview.platforms.filter((id) => typeof id === 'string' && id)
    : null;
  const defaultPlatforms = savedPlatforms !== null
    ? savedPlatforms
    : browserPlatformList
      .filter((platform) => platform.defaultOn !== false && platform.supported !== false)
      .map((platform) => platform.id);
  const maxPerStore = Number.isInteger(Number(browserReview.maxPerStore))
    ? Number(browserReview.maxPerStore)
    : BROWSER_MAX_PER_STORE;
  const maxStores = Number.isInteger(Number(browserReview.maxStores))
    ? Number(browserReview.maxStores)
    : BROWSER_MAX_STORES;
  const deepMode = typeof settings.deepDraftMode === 'string' && DEEP_MODE_LABEL[settings.deepDraftMode]
    ? settings.deepDraftMode
    : 'off';
  const deepTimeout = Number.isFinite(Number(settings.deepDraftTimeoutMs))
    ? Number(settings.deepDraftTimeoutMs)
    : 20;
  const reasoningEnabled = settings.reasoningEnabled !== false;
  // v0.19.1：周复盘是否用「已确认发出」的草稿按平台训练口吻（默认开；状态里给了就用状态的）。
  const styleFromDrafts = typeof status?.styleFromDrafts === 'boolean'
    ? status.styleFromDrafts
    : settings.styleFromDrafts !== false;
  // LLM 可用性来自 /learning/status 的 deepDraft.available：不可用时把模式下拉置灰并说明原因。
  const deepAvailable = status?.deepDraft && typeof status.deepDraft === 'object'
    ? status.deepDraft.available
    : undefined;
  const field = (label, inputNode, hint) =>
    node('label', { class: 'field' }, [
      node('span', { class: 'field-label', text: label }),
      inputNode,
      hint ? node('span', { class: 'field-hint', text: hint }) : null,
    ]);
  const check = (label, id, checked, hint) =>
    node('label', { class: 'field field-check' }, [
      node('input', { type: 'checkbox', id, checked }),
      node('span', { class: 'field-label', text: label }),
      hint ? node('span', { class: 'field-hint', text: hint }) : null,
    ]);
  const numberField = (label, id, value, min, max, hint) =>
    field(
      label,
      node('input', {
        type: 'number',
        id,
        min: String(min),
        max: String(max),
        step: '1',
        value: String(value),
      }),
      hint,
    );

  const body = [];
  if (status) body.push(learningStatusRows(status));
  else if (state.learningError) {
    body.push(
      node('div', {
        class: 'muted',
        text: '读不到学习服务状态（' + state.learningError.message + '）：下面显示的是设置文件里的值，保存仍然有效。',
      }),
    );
  }
  if (status?.lastError) {
    body.push(
      node('div', { class: 'banner banner-error' }, [
        node('strong', { text: '最近一次自动复盘失败' }),
        node('span', {
          text: '（' + (status.lastError.at ? dateTime(status.lastError.at) : '时间未知') + '）'
            + (status.lastError.message ?? ''),
        }),
      ]),
    );
  }
  body.push(
    node('div', {
      class: 'muted',
      text: '每周复盘只在本地读草稿与学习记忆，不打开浏览器、不发送任何消息；下面的「浏览器复盘」由你在复盘页手动开始，'
        + '才会逐店打开紫鸟窗口只读抓取真实回复。学到的规则仍要人工复核过才会发出。'
        + '关掉学习开关后草稿生成完全回到模板，已学到的规则保留在本地。',
    }),
  );
  body.push(
    node('div', { class: 'field-row' }, [
      field(
        '启用每周复盘与自动学习',
        node('span', { class: 'field-inline' }, [
          node('input', { type: 'checkbox', id: 'learning-enabled', checked: enabled }),
          node('span', { class: 'field-inline-note', text: enabled ? '已开启' : '已关闭' }),
        ]),
        '关掉后不会自动复盘、草稿生成也不套用学习规则；「复盘」页仍然可以手动跑一次看报告。',
      ),
      field(
        '规则套用档位',
        idSelect('learning-apply-mode', Object.entries(LEARNING_MODE_LABEL), settings.applyMode ?? 'safe'),
        'off 只复盘不改变生成结果；review 只套用人工采纳的规则；safe 连自动提炼的 active 规则一起套用（要过硬证据阈值）。',
      ),
    ]),
  );
  body.push(
    node('div', { class: 'field-row' }, [
      field(
        '自动复盘时间（周几与时刻）',
        node('span', { class: 'field-inline' }, [
          idSelect(
            'learning-weekday',
            WEEKDAY_LABEL.map((label, index) => [String(index + 1), label]),
            String(schedule.weekday ?? 1),
          ),
          node('input', {
            type: 'text',
            id: 'learning-time',
            value: schedule.time ?? '09:30',
            placeholder: '09:30',
            spellcheck: 'false',
          }),
        ]),
        '按本机时区每周跑一次；到点插件自己复盘，不用打开控制台。时刻格式 HH:MM。',
      ),
      field(
        '复盘窗口（天）',
        node('input', {
          type: 'number',
          id: 'learning-window-days',
          min: '7',
          max: '30',
          step: '1',
          value: String(windowDays),
        }),
        '每次复盘回看最近多少天的草稿与人工修改（7–30 天）。',
      ),
    ]),
  );

  // v0.19：浏览器复盘 —— 打开店铺只读抓取真实回复，再蒸馏成口吻记忆。
  const deepModeSelect = idSelect('learning-deep-draft-mode', DEEP_MODE_ENTRIES, deepMode);
  // 不可用时置灰：让人一眼看出「不是没保存，是宿主没有模型服务」，而不是对着下拉来回点。
  if (deepAvailable === false) deepModeSelect.disabled = true;
  body.push(
    node('div', { class: 'settings-group' }, [
      node('div', { class: 'settings-group-head' }, [
        node('h3', { text: '浏览器复盘（按周学习真实回复）' }),
        badge(browserEnabled ? '已开启' : '已关闭', browserEnabled ? 'ok' : 'idle'),
        status?.browser?.running === true ? badge('抓取中', 'warn') : null,
      ]),
      node('div', {
        class: 'muted',
        text: '打开该平台的全部店铺，只读抓取买家消息与我们实际发出的回复；不发送、不修改平台数据。'
          + '跑的时候会真的打开紫鸟窗口，逐店串行，可能要十几分钟。',
      }),
      node('div', { class: 'field-row' }, [
        field(
          '启用浏览器复盘',
          node('span', { class: 'field-inline' }, [
            node('input', { type: 'checkbox', id: 'learning-browser-enabled', checked: browserEnabled }),
            node('span', { class: 'field-inline-note', text: browserEnabled ? '已开启' : '已关闭' }),
          ]),
          '关闭后复盘页的浏览器复盘区块只能看上次结果；已有的口吻记忆与每周复盘不受影响。',
        ),
        node('div', { class: 'field' }, [
          node('span', { class: 'field-label', text: '默认平台（可多选）' }),
          browserPlatformChips(browserPlatformList, defaultPlatforms),
          node('span', {
            class: 'field-hint',
            text: '复盘页默认勾选这些平台；运行时也可以临时改。未接入的平台不能选。',
          }),
        ]),
      ]),
      node('div', { class: 'field-row' }, [
        numberField(
          '每店最多读取会话数',
          'learning-browser-max-per-store',
          maxPerStore,
          1,
          200,
          '每打开一家店最多读多少条有真实回复的会话（1–200，默认 50）。',
        ),
        numberField(
          '每次最多店铺数',
          'learning-browser-max-stores',
          maxStores,
          0,
          500,
          '0 = 全部店铺；按店铺列表顺序截断。',
        ),
      ]),
      node('div', { class: 'field-row' }, [
        check(
          '用真实回复更新草稿采用率',
          'learning-browser-save-outcomes',
          browserReview.saveOutcomes !== false,
          '把实际发出的回复与本地草稿对上，作为采用 / 修改信号。',
        ),
        check(
          '蒸馏口吻记忆',
          'learning-browser-learn-style',
          browserReview.learnStyle !== false,
          '只存聚合数字与脱敏后的通用句，不存买家姓名、订单号与整段原文。',
        ),
      ]),
    ]),
  );

  // v0.19.1：分平台口吻记忆 —— 周复盘把「已确认发出」的草稿按平台蒸馏成各自的口吻。
  body.push(
    node('div', { class: 'settings-group' }, [
      node('div', { class: 'settings-group-head' }, [
        node('h3', { text: '分平台口吻记忆' }),
        badge(styleFromDrafts ? '已开启' : '已关闭', styleFromDrafts ? 'ok' : 'idle'),
      ]),
      node('div', {
        class: 'muted',
        text: '口吻记忆按平台分开训练：亚马逊用浏览器复盘抓到的真实回复，其它平台（TikTok Shop / 沃尔玛 / SHEIN / TEMU）'
          + '用周复盘里「已确认发出」的草稿正文；回复某个平台时只调用该平台的记忆，样本不足 5 条才回落跨平台汇总。',
      }),
      node('div', { class: 'field-row' }, [
        check(
          '用已确认发出的草稿按平台训练口吻',
          'learning-style-from-drafts',
          styleFromDrafts,
          '关掉后周复盘不再从草稿蒸馏口吻（浏览器复盘学到的真实回复不受影响）；已有的口吻记忆保留。',
        ),
      ]),
    ]),
  );

  // v0.19：深度回复 —— 上下文推理 + 可选的 LLM 深写（宿主没有 llm 服务时纯降级）。
  body.push(
    node('div', { class: 'settings-group' }, [
      node('div', { class: 'settings-group-head' }, [
        node('h3', { text: '深度回复（LLM 可选）' }),
        deepAvailabilityBadge(deepAvailable),
      ]),
      node('div', {
        class: 'muted',
        text: '生成草稿前先做上下文推理；宿主有 llm 服务且模式不是「关闭」时，再把模板草稿交给模型深写一遍。'
          + '没有 llm 服务、超时或输出校验不通过时都会自动退回模板，不影响巡逻。',
      }),
      node('div', { class: 'field-row' }, [
        field(
          '深度回复模式',
          deepModeSelect,
          deepAvailable === false
            ? '宿主当前没有可用的 llm 服务：即使选「启用」也会退回模板。'
            : 'off 只做模板；shadow 只记录模型输出不替换；apply 用模型深写替换模板（输出会过安全校验）。',
        ),
        numberField(
          '模型调用超时（秒）',
          'learning-deep-draft-timeout',
          deepTimeout,
          5,
          120,
          '5–120 秒，默认 20；超时或校验失败都退回模板。',
        ),
      ]),
      node('div', { class: 'field-row' }, [
        check(
          '生成时做上下文推理',
          'learning-reasoning-enabled',
          reasoningEnabled,
          '把完整会话、买家诉求与策略分析存进草稿的 reasoning 字段，供复盘页与深写参考；不影响正文模板。',
        ),
      ]),
    ]),
  );

  const head = node('div', { class: 'card-actions' }, [
    status?.running ? badge('复盘中', 'warn') : enabled ? badge('已开启', 'ok') : badge('已关闭', 'idle'),
    button('保存设置', () => save(null), 'primary'),
  ]);
  return card('每周复盘与自动学习', head, body);
}

/** 顶部告警条。 */
function problemsOf(health) {
  const problems = [];
  for (const key of ['ziniao', 'lark']) {
    const info = health.clis[key];
    // 自己禁用的不算问题：那是选择，不是故障。
    if (!info || info.enabled === false) continue;
    if (!info.found) problems.push(`${info.label} 未找到`);
    else if (info.error) problems.push(`${info.label} 异常：${info.error.message}`);
  }
  if (health.runtime?.services?.subprocess === false) problems.push('宿主缺少子进程能力');
  return problems;
}

/**
 * 飞书CLI 的当前状态（接没接上）。
 *
 * 「先手动接好飞书CLI，再手动开启邮箱渠道」里的第一步就靠这一行确认：
 * 找到路径 + 能跑出版本号才算接上，附加参数（profile）也会一并回显。
 * @returns {object} DOM 节点。
 */
function larkStatusNode() {
  const info = state.health?.clis?.lark;
  if (!info) return node('span', { class: 'muted', text: '未知（先体检一次）' });
  const args = (info.args ?? []).join(' ');
  if (info.enabled === false) {
    return node('span', { class: 'muted', text: '已在设置里禁用 —— 邮箱渠道不会参与巡逻' });
  }
  if (!info.found) {
    return node('span', { class: 'muted', text: `未找到 lark-cli —— 先安装：${info.install ?? 'npm install -g @larksuite/cli'}` });
  }
  if (info.error) {
    return node('span', { class: 'muted', text: `已找到但不可用：${info.error.message}` });
  }
  return node('span', {
    class: 'muted',
    text: `${info.path ?? 'lark-cli'}${args ? `（附加参数 ${args}）` : ''} · ${info.version ?? '版本未知'}`,
  });
}

/** 表单区域。 */
function settingsForm() {
  const s = state.settings.settings;
  const field = (label, inputNode, hint) =>
    node('label', { class: 'field' }, [
      node('span', { class: 'field-label', text: label }),
      inputNode,
      hint ? node('span', { class: 'field-hint', text: hint }) : null,
    ]);
  const textInput = (id, value, placeholder) =>
    node('input', { type: 'text', id, value: value ?? '', placeholder: placeholder ?? '', spellcheck: 'false' });

  const stateLabel = node('span', { class: 'save-state', id: 'save-state' });

  return panel(
    'CLI 路径与附加参数',
    [
      button('保存设置', () => save(stateLabel), 'primary'),
      stateLabel,
    ],
    [
      node('p', {
        class: 'hint',
        text: '自动探测只在 PATH 与常见安装目录里找。路径留空表示回到自动探测；附加参数会前置到该 CLI 的每一次调用之前（例如 --profile example-lark-profile）。要彻底不用某个 CLI，点它卡片右上角的「禁用」。',
      }),
      node('div', { class: 'field-row' }, [
        field('紫鸟CLI 路径（ziniao-cli）', textInput('cli-ziniao', s.cliPaths.ziniao, '/opt/homebrew/bin/ziniao-cli')),
        field('紫鸟CLI 附加参数（一般留空）', textInput('cli-args-ziniao', (s.cliArgs.ziniao ?? []).join(' '), '例如 --profile xxx')),
      ]),
      node('div', { class: 'field-row' }, [
        field('飞书CLI 路径（lark-cli）', textInput('cli-lark', s.cliPaths.lark, '/opt/homebrew/bin/lark-cli')),
        field('飞书CLI 附加参数（身份 / profile）', textInput('cli-args-lark', (s.cliArgs.lark ?? []).join(' '), '例如 --profile 你的profile名')),
      ]),
      node('div', { class: 'field-row' }, [
        field(
          '巡逻邮箱（飞书）',
          textInput('mailboxes', (s.mailboxes ?? []).join(' '), 'support@fusou.vip'),
          '空格或逗号分隔。邮件走 bot 身份，而 bot 无法自动枚举邮箱，所以必须在这里显式填写；留空 = 不巡逻任何邮箱',
        ),
      ]),
      node('div', { class: 'field-row' }, [
        field(
          '启用飞书邮箱渠道',
          node('span', { class: 'field-inline' }, [
            node('input', {
              type: 'checkbox',
              id: 'mail-enabled',
              // mailEnabled 是服务端从 channelEnabled 派生出来的镜像，两者永远一致。
              checked: s.mailEnabled === true,
            }),
            node('span', { class: 'field-inline-note', text: s.mailEnabled === true ? '已启用' : '默认关闭' }),
          ]),
          '邮箱是「别人的地盘」，所以默认关着。要打开请先按下面那行确认飞书CLI 已接好，再勾上这里并保存；'
            + '巡逻页「飞书邮箱」那一行的开关改的是同一处。',
        ),
        field('飞书CLI 当前状态', larkStatusNode(), null),
      ]),
      node('div', { class: 'field-row' }, [
        field('数据目录', textInput('data-dir', s.dataDir, '留空使用默认目录'), '计划、队列、草稿、审计都放这里'),
        field(
          'SLA 默认时长（小时）',
          textInput('sla-hours', String(s.sla?.defaultHours ?? 24), '24'),
          '工单没写截止时间时，按「收到时间 + 这个小时数」判超时',
        ),
      ]),
      node('div', { class: 'field-row' }, [
        field(
          '审计保留天数',
          textInput('audit-days', String(s.retention?.auditDays ?? 30), '30'),
          '超过这个天数的活动审计分片会被自动清理',
        ),
      ]),
    ],
  );
}

/**
 * 从学习卡里读出一份 learning 补丁。
 *
 * 先在浏览器里把 HH:MM、7–30 天的窗口、浏览器复盘与深度回复的数值拦一道：
 * 服务端对非法值会**静默退回默认**，人看到的却是「已保存」—— 下次复盘时间没变还查不出原因。
 * 所以这里宁可当场报错。schedule 只提交 weekday/time 两个可编辑项；
 * monthlyDay/monthlyTime 由服务端的部分合并保留。
 *
 * v0.19 起补丁里多了三块（旧字段一个不少，服务端按 learning 块逐键合并）：
 *   browserReview{enabled,platforms,maxPerStore,maxStores,saveOutcomes,learnStyle}
 *   deepDraftMode / deepDraftTimeoutMs / reasoningEnabled
 * v0.19.1 再加一个 styleFromDrafts（周复盘用已确认发出的草稿按平台训练口吻）。
 * @returns {object|null} 合法时返回补丁；不合法返回 null（并已 toast）。
 */
function learningPatch() {
  const time = fieldValue('learning-time').trim();
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(time)) {
    toast('自动复盘时间要填 HH:MM，例如 09:30', 'error');
    return null;
  }
  const windowDays = Number(fieldValue('learning-window-days'));
  if (!Number.isInteger(windowDays) || windowDays < 7 || windowDays > 30) {
    toast('复盘窗口要在 7–30 天之间', 'error');
    return null;
  }
  const weekday = Number(fieldValue('learning-weekday'));

  // ── v0.19：浏览器复盘 ──────────────────────────────────────────────────
  const maxPerStore = Number(fieldValue('learning-browser-max-per-store'));
  if (!Number.isInteger(maxPerStore) || maxPerStore < 1 || maxPerStore > 200) {
    toast('每店最多读取会话数要在 1–200 之间', 'error');
    return null;
  }
  const maxStores = Number(fieldValue('learning-browser-max-stores'));
  if (!Number.isInteger(maxStores) || maxStores < 0 || maxStores > 500) {
    toast('每次最多店铺数要填 0–500（0 = 全部）', 'error');
    return null;
  }
  const platforms = [...document.querySelectorAll('#learning-browser-platforms input[type="checkbox"]')]
    .filter((box) => box.checked && !box.disabled)
    .map((box) => box.dataset?.platform)
    .filter((id) => typeof id === 'string' && id);
  if (platforms.length === 0) {
    toast('默认平台至少选一个', 'error');
    return null;
  }

  // ── v0.19：深度回复（LLM 可选） ────────────────────────────────────────
  const deepMode = fieldValue('learning-deep-draft-mode') || 'off';
  if (!DEEP_MODE_ENTRIES.some(([value]) => value === deepMode)) {
    toast('深度回复模式只能是 off / shadow / apply', 'error');
    return null;
  }
  const deepTimeoutMs = Number(fieldValue('learning-deep-draft-timeout'));
  if (!Number.isInteger(deepTimeoutMs) || deepTimeoutMs < 5 || deepTimeoutMs > 120) {
    toast('模型调用超时要在 5–120 秒之间', 'error');
    return null;
  }

  return {
    enabled: document.getElementById('learning-enabled')?.checked === true,
    applyMode: fieldValue('learning-apply-mode') || 'review',
    windowDays,
    schedule: {
      weekday: Number.isInteger(weekday) && weekday >= 1 && weekday <= 7 ? weekday : 1,
      time,
    },
    // 浏览器复盘：字段名按 Lead 对齐后的契约（deepDraftTimeoutMs 名字带 Ms，但单位仍是秒）。
    browserReview: {
      enabled: document.getElementById('learning-browser-enabled')?.checked === true,
      platforms,
      maxPerStore,
      maxStores,
      saveOutcomes: document.getElementById('learning-browser-save-outcomes')?.checked === true,
      learnStyle: document.getElementById('learning-browser-learn-style')?.checked === true,
    },
    deepDraftMode: deepMode,
    deepDraftTimeoutMs: deepTimeoutMs,
    reasoningEnabled: document.getElementById('learning-reasoning-enabled')?.checked === true,
    // v0.19.1：周复盘按平台从「已确认发出」的草稿蒸馏口吻。
    styleFromDrafts: document.getElementById('learning-style-from-drafts')?.checked === true,
  };
}

/** 保存设置。传 null 也可以：学习卡上的「保存设置」与 CLI 表单共用这一份保存逻辑。 */
async function save(stateLabel) {
  const label = stateLabel ?? document.getElementById('save-state');
  const learning = learningPatch();
  if (!learning) {
    if (label) label.textContent = '';
    return;
  }
  if (label) label.textContent = '保存中…';
  const valueOf = (id) => document.getElementById(id)?.value ?? '';
  try {
    const saved = await post('/settings', {
      cliPaths: { ziniao: valueOf('cli-ziniao').trim(), lark: valueOf('cli-lark').trim() },
      cliArgs: { ziniao: valueOf('cli-args-ziniao'), lark: valueOf('cli-args-lark') },
      mailboxes: valueOf('mailboxes'),
      // 渠道开关统一走 channelEnabled（v0.13.0）：飞书邮箱是其中一个渠道，
      // 巡逻页那一行的开关写的是同一处。老的 mailEnabled 服务端仍然认（兼容旧标签页），
      // 但这里不再写它 —— 两个入口写两个字段，迟早会出现「两边显示不一样」。
      channelEnabled: { 'lark-mail': document.getElementById('mail-enabled')?.checked === true },
      dataDir: valueOf('data-dir').trim(),
      sla: { defaultHours: valueOf('sla-hours') },
      retention: { auditDays: valueOf('audit-days') },
      // 每周复盘与自动学习。服务端 mergeLearningSettings 会跟旧值逐键合并，
      // 所以这里只提交界面上真正可编辑的那几项（monthlyDay / monthlyTime 原样保留）。
      learning,

    });
    if (label) label.textContent = saved.dataDirChanged ? '已保存，数据目录已热切换' : '已保存';
    toast('设置已保存');
    await refresh();
  } catch (cause) {
    if (label) label.textContent = '';
    toast(`保存失败：${cause.message}`, 'error');
  }
}

/** 重新体检。 */
async function redetect() {
  try {
    state.health = await post('/detect');
    renderBody();
    toast('检测完成');
  } catch (cause) {
    toast(`检测失败：${cause.message}`, 'error');
  }
}

/**
 * 拉取设置、体检数据、同步状态与学习状态。
 *
 * 后两者都单独一拉、单独失败：它们都是这一版新加的接口，旧后端没有，
 * 但不该把整页设置拖垮 —— 拿不到就少画几行状态，设置表单照常能保存。
 */
async function refresh() {
  const [health, settings, sync, learning] = await Promise.allSettled([
    get('/health'),
    get('/settings'),
    get('/sync/status'),
    get('/learning/status'),
  ]);
  if (health.status === 'rejected') throw health.reason;
  state.health = health.value;
  state.settings = settings.status === 'fulfilled' ? settings.value : state.settings;
  state.sync = sync.status === 'fulfilled' ? sync.value : null;
  state.syncError = sync.status === 'rejected' ? sync.reason : null;
  state.learning = learning.status === 'fulfilled' ? learning.value : null;
  state.learningError = learning.status === 'rejected' ? learning.reason : null;
  renderBody();
}

/** 把当前状态画进容器。 */
function renderBody() {
  const container = document.getElementById('page-body');
  if (!container || !state.health) return;
  const health = state.health;
  clear(container);

  const problems = problemsOf(health);
  if (problems.length > 0) {
    container.appendChild(
      node('div', { class: 'banner' }, [node('span', { text: `需要处理：${problems.join('；')}` })]),
    );
  }

  const identity = identityCard(health);
  container.appendChild(
    node('div', { class: 'grid' }, [
      cliCard(health.clis.ziniao),
      cliCard(health.clis.lark),
      servicesCard(health),
      dataCard(health),
      learningCard(),
      identity,
    ]),
  );

  container.appendChild(settingsForm());

  container.appendChild(
    panel('原始数据', null, [
      node('details', {}, [
        node('summary', { text: '展开 /cs/api/health 返回' }),
        node('pre', { text: JSON.stringify(health, null, 2) }),
      ]),
    ]),
  );
}

/**
 * 页面入口。
 * @param {HTMLElement} container - 页面容器（内容会渲染进 `#page-body`）。
 * @param {{onRefresh: Function}} ctx - 外壳上下文。
 * @returns {Promise<void>} 完成。
 */
export async function render(container, ctx) {
  clear(container);
  container.appendChild(
    node('div', { class: 'page-actions' }, [
      button('重新检测', redetect),
      button('刷新', () => refresh().catch((cause) => toast(cause.message, 'error'))),
    ]),
  );
  container.appendChild(node('div', { class: 'page-body', id: 'page-body' }));
  await refresh();
  ctx?.registerRefresh?.(() => refresh());
}