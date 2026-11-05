/**
 * 客服插件 —— Host 半。
 *
 * 设计约束（也是它能在任何 DSH 实例上装的原因）：
 *   - 不 import 任何 `@deepseek-ai/*` 包：工具定义用普通对象（`ctx.tools.register`
 *     只要求 `{name, description, parameters, output:{schema,render}}`），
 *     服务用 `ctx.provide`，配置走自己的 settings.json 而不是 YAML 的 `config:`。
 *   - 只硬依赖 `webServer`（控制台需要它）。`subprocess` / `llm` / `tools` / `timer`
 *     全部软获取，缺了就降级显示，不影响插件激活。
 *   - 默认路径全部由 $DSH_HOME / $DSH_PROFILE 推导，不含任何本机绝对路径。
 *
 * @module dsh-customer-service-plugin
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { createAutoPatrol } from './auto-patrol.js';
import { CLI_DEFS, buildSearchPath, locateCli } from './clilocator.js';
import { createRequestHandler, createToken, normalizePrefix } from './http.js';
import { getIdentity, operatorHints, shortHash, withOperator } from './identity.js';
import { createLogger } from './log.js';
import { credentialFile, detectProfile, syncDir } from './paths.js';
import { createLarkClient } from './lark.js';
import { conversationUrl, createAmazonAdapter, isAmazonStore } from './platforms/amazon.js';
import { createDraftComposer } from './compose.js';
import { createLearningService } from './learning.js';
import { createDeepDraftService } from './llm.js';
import { analyzeConversation, planBody } from './reasoning.js';
import { createLarkMailAdapter } from './platforms/lark-mail.js';
// SHEIN：已启用巡逻；会话行 / 正文两段选择器仍未校准，角标 > 0 时会明确报错而不是静默漏。
import {
  conversationUrl as sheinConversationUrl,
  createSheinAdapter,
  isSheinStore,
} from './platforms/shein.js';
import { conversationUrl as tiktokConversationUrl, createTikTokAdapter, isTikTokStore } from './platforms/tiktok.js';
// TEMU：已启用巡逻；收件箱（客服中心 → 消费者咨询）尚未校准，巡逻到已登录的店时会明确报错。
import { conversationUrl as temuConversationUrl, createTemuAdapter, isTemuStore } from './platforms/temu.js';
import {
  conversationUrl as walmartConversationUrl,
  createWalmartAdapter,
  isWalmartStore,
} from './platforms/walmart.js';
import {
  PATROL_DEFAULTS,
  PatrolError,
  createLoginService,
  createPatrolService,
  normalizePatrolOptions,
} from './patrol.js';
import { firstLine, runCli } from './proc.js';
import { INTENT_LABEL, INTENTS } from './reply.js';
import {
  DEEP_DRAFT_MODES,
  LEARNING_APPLY_MODES,
  MAIL_CHANNEL_ID,
  ensureDataDir,
  loadSettings,
  newInstallationId,
  normalizeBaseUrl,
  normalizeSettings,
  normalizeStoreScopes,
  readJson,
  saveSettings,
} from './settings.js';
import { createStatsService, DIMENSIONS } from './stats.js';
import { createAuditStore } from './store/audit.js';
import { createSync } from './sync.js';
import { DRAFT_STATUSES, DraftError, createDraftStore } from './store/drafts.js';
import { QueueError, TRANSITIONS, createQueueStore } from './store/queue.js';
import { createSyncStore } from './store/sync.js';
import { readUsageCache } from './usage-bridge.js';
import { createZiniaoClient, isRetiredStore } from './ziniao.js';

/** 插件标识（同时是 Loader 行的 id 与客户端 bundle 的 id）。 */
export const name = 'customer-service';

/** 版本号的单一真相源是 package.json，避免两处各写一份然后漂移。 */
export const VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : 'dev';
  } catch {
    return 'dev';
  }
})();

/** 只硬依赖 Web 载体；其它能力软获取，保证在 headless/sdk 组合里安静地不激活。 */
export const inject = ['webServer'];

/** 探测结果缓存时长。 */
const DETECT_TTL_MS = 60_000;

/**
 * 建（或重建）整套数据层与服务：审计、队列、草稿、统计、紫鸟客户端、亚马逊适配器、巡逻。
 *
 * 独立成函数是因为**数据目录可以热切换** —— 换目录后所有存储都必须指向新位置，
 * 否则会出现「设置页显示新目录、工单其实还写在老目录」这种最难查的错。
 * 巡逻链路上的对象也要一起重建：它们各自持有一份 settings / dataDir 的引用，
 * 只换一部分会出现「草稿写新目录、巡逻还开老店的页面」。
 * @param {object} runtime - 运行时状态（需要 ctx / dataDir / settings）。
 * @param {object} logger - 日志器。
 * @returns {{audit: object, queue: object, drafts: object, stats: object, ziniao: object, adapter: object, patrol: object, syncStore: object}} 服务集合。
 */
function createStores(runtime, logger) {
  const auditBase = createAuditStore({
    dir: runtime.dataDir,
    timezone: runtime.settings.timezone,
    retentionDays: runtime.settings.retention.auditDays,
    logger,
  });
  // 审计事件补身份：**只加顶层 operatorId/operatorKind，事件主体一个字段都不改**。
  //
  // 为什么在这里包一层而不是改每个调用点：全插件有十几处 audit.append，逐个补字段迟早会漏一个，
  // 而漏掉的那一处正好就是「这条谁干的」查不出来时。包在存储这一层，新增的调用点自动带上身份。
  //
  // 身份的**唯一真相源**是 settings.sync.tokenHash（这台机器绑了哪个客服）→ unbound，见 lib/identity.js。
  // 刻意不看控制台令牌/来源 IP：那是设备级标识，同机所有人共用，拿它当操作者会把三个人记成一个人。
  const audit = {
    ...auditBase,
    append(event) {
      return auditBase.append(withOperator(event, runtime));
    },
  };
  const queue = createQueueStore({
    file: path.join(runtime.dataDir, 'queue.json'),
    logger,
  });
  const drafts = createDraftStore({
    dir: path.join(runtime.dataDir, 'drafts'),
    logger,
  });
  const stats = createStatsService({
    queue,
    audit,
    getSettings: () => runtime.settings,
  });
  // 紫鸟客户端的 PATH 里必须带上 CLI 自己所在的目录：#! 脚本要找 node。
  const ziniao = createZiniaoClient({
    ctx: runtime.ctx,
    settings: runtime.settings,
    cwd: runtime.dataDir,
    env: (located) => cliEnv(located?.path ? [path.dirname(located.path)] : []),
    logger,
    // 每次紫鸟调用都留痕，统计页的「运行组」直接复用。
    onResult: (outcome) => {
      audit.append({
        kind: 'cli',
        name: 'ziniao',
        ok: outcome.ok,
        code: outcome.code,
        durationMs: outcome.durationMs,
        errorKind: outcome.error?.kind ?? null,
        detail: { args: outcome.args.slice(0, 6), via: 'patrol' },
      });
    },
  });
  // 飞书客户端：与紫鸟共用同一份调用封装，只是 key 不同。
  const lark = createLarkClient({
    ctx: runtime.ctx,
    settings: runtime.settings,
    cwd: runtime.dataDir,
    env: (located) => cliEnv(located?.path ? [path.dirname(located.path)] : []),
    logger,
    onResult: (outcome) => {
      audit.append({
        kind: 'cli',
        name: 'lark',
        ok: outcome.ok,
        code: outcome.code,
        durationMs: outcome.durationMs,
        errorKind: outcome.error?.kind ?? null,
        detail: { args: outcome.args.slice(0, 6), via: 'patrol' },
      });
    },
  });

  // 渠道注册表：巡逻引擎只认适配器，不认识任何平台。
  const amazon = createAmazonAdapter({ ziniao, settings: runtime.settings, logger });
  const tiktok = createTikTokAdapter({ ziniao, settings: runtime.settings, logger });
  const walmart = createWalmartAdapter({ ziniao, settings: runtime.settings, logger });
  // SHEIN 已启用（会话行 / 正文两段选择器仍未校准，见 lib/platforms/shein.js 文件头）。
  const shein = createSheinAdapter({ ziniao, settings: runtime.settings, logger });
  // TEMU 已启用：登录这一段（两套后台 + 未登录判据）已实测校准，收件箱那一段还没有
  // （2026-10-12 实测 9 家 TEMU 店全部未登录，见 lib/platforms/temu.js 文件头）。
  const temu = createTemuAdapter({ ziniao, settings: runtime.settings, logger });
  const larkMail = createLarkMailAdapter({ lark, settings: runtime.settings, logger });
  const adapters = {
    [amazon.id]: amazon,
    [tiktok.id]: tiktok,
    [walmart.id]: walmart,
    // 停用的渠道**照常注册**：巡逻会跳过它，但界面要能看到「有这么一个渠道、为什么没启用」。
    [shein.id]: shein,
    [temu.id]: temu,
    [larkMail.id]: larkMail,
  };

  // ── 每周复盘 / 回复学习 / 口吻记忆（v0.19.0：多了浏览器复盘与推理） ──────────
  // 放在适配器之后建：浏览器复盘要拿到平台适配器做「按周抓取」，而学习层本身不认识平台。
  // 它的 apply()/styleGuidanceFor() 会被巡逻的 composer 调用，所以必须在 createPatrolService 之前建好。
  const learning = createLearningService({
    dir: path.join(runtime.dataDir, 'learning'),
    drafts,
    queue,
    settings: runtime.settings,
    audit,
    logger,
    adapters,
    // 宿主 llm 服务是否可用：只给状态页展示；真正调用在 lib/llm.js（同样是可选依赖）。
    llmAvailable: () => Boolean(runtime.ctx?.get?.('llm')),
  });

  // 可选 LLM 深写（v0.19.0）：getLlm 现取宿主服务 —— 插件激活时 llm 可能还没就绪，
  // 捕获一次会永远显示「不可用」。宿主没有 llm 时 available() 为 false，整条链路降级。
  const deepDraft = createDeepDraftService({
    getLlm: () => {
      try {
        return runtime.ctx?.get?.('llm') ?? null;
      } catch {
        return null;
      }
    },
    settings: runtime.settings,
    logger,
  });
  // 草稿合成链：上下文推理 → 口吻记忆 → 学习规则 →（可选）LLM 深写。
  // 任何一层失败都退回上一层；没有它时巡逻行为与 v0.18 完全一致。
  const composer = createDraftComposer({
    learning,
    reasoning: { analyzeConversation, planBody },
    deepDraft,
    settings: runtime.settings,
    logger,
  });

  // 登录态：**纯内存**，刻意不落盘（见 createLoginService 的注释）。巡逻与登录路由
  // 共用同一份，这样「刚刚点了登录、正在等人登完」的店，巡逻一眼就能跳过它。
  const loginState = createLoginService({ adapters, logger });

  const patrol = createPatrolService({
    adapters,
    drafts,
    queue,
    audit,
    // 生成草稿后套用学习规则。缺失/抛错时巡逻照常走原文（见 lib/patrol.js）。
    learning,
    // v0.19.0：推理 / 口吻 / 规则 / 可选 LLM 的合成链。没有它 Patrol 退回旧的 learning.apply。
    composer,
    // 巡逻跑完叫一声同步层：这一轮的结果（和期间攒下的用量）是同步的重点内容。
    // 同步层还没建（首启）时是 undefined，createPatrolService 里用可选链跳过；
    // 这里再包一层 try 是给自己留后路：同步层的任何毛病都不该让一次已跑完的巡逻记成失败。
    signal: (event) => {
      try {
        runtime.sync?.signal?.(event);
      } catch {
        /* 同步层唤醒失败不影响巡逻结果 */
      }
    },
    settings: runtime.settings,
    logger,
    loginState,
    stateFile: path.join(runtime.dataDir, 'run', 'patrol-last.json'),
  });

  // 定时巡检：只给 patrol.start() 装一个「每分钟看一眼」的心跳，不碰巡逻逻辑本身。
  // 每个平台一张自己的时刻表与店铺清单（见 lib/auto-patrol.js）。
  const autoPatrol = createAutoPatrol({
    settings: runtime.settings,
    patrol,
    // 平台清单**现读**而不是捕获：渠道的启用状态随设置变，捕获一次会让
    // 「刚在设置里打开的邮箱渠道」永远不参与巡检。
    channels: () => channelList(runtime),
    audit,
    logger,
    stateFile: path.join(runtime.dataDir, 'run', 'auto-patrol.json'),
  });

  // adapter 保留为「亚马逊适配器」的别名（历史叫法，路由里已改走 adapters[platform]）。
  return {
    audit,
    queue,
    drafts,
    stats,
    learning,
    ziniao,
    lark,
    adapters,
    adapter: amazon,
    patrol,
    autoPatrol,
    // v0.19.0：合成器与深写服务（health 用它们报告 llm 可用性/深写档位）。
    composer,
    deepDraft,
    loginState,
    // 同步层的数据底座：发件箱（outbox）+ 只读用量桥。真正的同步编排在 lib/sync.js，
    // 它由 apply() 建（需要读到刚建好的这一整组服务）。
    syncStore: createSyncStore({ dir: runtime.dataDir, logger }),
    syncFiles: {
      credential: credentialFile(runtime.dataDir),
      dir: syncDir(runtime.dataDir),
    },
    readUsage: () => readUsageCache(process.env),
  };
}

/** 调 CLI 时固定注入的环境变量：关掉各种提示，保证输出可解析。 */
function cliEnv(extraDirs) {
  return {
    PATH: buildSearchPath({ extraDirs }),
    NO_COLOR: '1',
    TERM: 'dumb',
    PAGER: 'cat',
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    ZINIAO_CLI_NO_UPDATE_CHECK: '1',
  };
}

/**
 * 插件入口。
 * @param {object} ctx - Cordis 上下文。
 * @returns {void}
 */
export function apply(ctx) {
  const logger = createLogger(name);
  const selfPath = fileURLToPath(import.meta.url);
  const here = path.dirname(selfPath);
  const assetsDir = path.join(here, '..', 'assets');
  const seedDir = path.join(assetsDir, 'playbooks');
  const profile = detectProfile({ pluginPath: selfPath });

  const runtime = {
    ctx,
    logger,
    profile,
    assetsDir,
    seedDir,
    prefix: normalizePrefix(process.env.DSH_CS_PREFIX),
    token: createToken(),
    startedAt: Date.now(),
    detection: null,
    boot: null,
    ...loadSettings({ profile: profile.name }),
  };

  try {
    runtime.boot = ensureDataDir(runtime.dataDir, seedDir);
  } catch (cause) {
    runtime.boot = { error: cause instanceof Error ? cause.message : String(cause) };
    logger.warn('数据目录初始化失败：', runtime.boot.error);
  }
  if (runtime.firstRun) {
    try {
      saveSettings(runtime.file, runtime.settings);
    } catch (cause) {
      logger.warn('写入初始 settings.json 失败：', cause instanceof Error ? cause.message : cause);
    }
  }

  Object.assign(runtime, createStores(runtime, logger));
  // 同步编排层。它是**可选能力**：lib/sync.js 里的一切失败都只记日志，
  // 不往外抛 —— 控制台不该因为「同步服务连不上」整页打不开。
  try {
    runtime.sync = createSync(runtime);
  } catch (cause) {
    runtime.sync = null;
    logger.warn('同步层初始化失败：', cause instanceof Error ? cause.message : cause);
  }
  // 测试钩子：整套服务挂在 ctx 上，测试才能换掉某个适配器方法（例如把「等登录」换成
  // 挂起版本 —— 生产里它要等 5 分钟）。这是只读的引用，生产代码不读它。
  //
  // ⚠️ 必须容错，而且必须在这里就容错：**真实的 Cordis ctx 是 Proxy**，给一个没有
  // 用 ctx.provide 声明过的属性赋值会**直接抛**
  //   Error: cannot set property "pluginRuntime" without provide
  // 而 apply() 是插件的激活函数 —— 这一行抛出去，整个插件就挂不上了：
  // 控制台路由不会注册，界面表现为「/cs 404、页面全白」，且**只有一行 warning**，
  // 极难定位。这个钩子只有测试用得上，生产里赋不上完全正常，绝不能因此让激活失败。
  try {
    if (ctx && typeof ctx === 'object') ctx.pluginRuntime = runtime;
  } catch {
    /* 真实 ctx 不允许设置未声明的属性：这是测试专用钩子，跳过即可。 */
  }
  try {
    runtime.audit.prune();
  } catch (cause) {
    logger.warn('审计清理失败：', cause instanceof Error ? cause.message : cause);
  }

  const handler = createRequestHandler({
    prefix: runtime.prefix,
    assetsDir,
    token: runtime.token,
    version: VERSION,
    logger,
    api: (method, rest, info) => route(runtime, method, rest, info),
  });

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: runtime.prefix,
        handler,
      }),
    'customer-service: console route',
  );

  // 定时巡检的心跳。跑不跑由**每个平台**自己的计划决定（都没有单独设置时沿用全局默认，
  // 而出厂默认是关闭）。心跳一律装上：装不装是能力，跑不跑是策略。
  runtime.autoPatrol?.start?.();

  // 每周复盘/每月压缩心跳。装不装是能力，跑不跑是策略：start() 一律调用，
  // 真要不要跑由 settings.learning.enabled 与 due 判定决定。
  runtime.learning?.start?.();

  // 同步心跳。和定时巡检同一个道理：装不装是能力，跑不跑是策略 —— start() 一律调用，
  // 真要不要发请求由 settings.sync.enabled 决定（出厂关闭）。start() 自己必须不抛、不阻塞激活。
  runtime.sync?.start?.();

  logger.info(`控制台已挂载 ${runtime.prefix}/，数据目录 ${runtime.dataDir}`);
  ctx.on?.('dispose', () => {
    runtime.autoPatrol?.stop?.();
    runtime.learning?.stop?.();
    // 同步层的定时器/在途请求要一起收掉：插件卸载之后还在网上发包，日志里会出现
    // 一堆来自「已经不存在的插件」的请求失败。
    runtime.sync?.stop?.();
    logger.info('客服插件已卸载');
  });
}

/* ── 同步：状态 / 手动触发 / 令牌绑定 ─────────────────────────────────────────
 *
 * 同步是**可选能力**：settings.sync.enabled 出厂关闭，lib/sync.js 也可能因为宿主环境
 * 起不来（比如被禁用了网络）。所以这一组接口的第一原则是「缺什么都答得出来」：
 * 没装同步层、没配端点、没绑令牌，都只是 status 里的一个字段，不是 500。
 *
 * 令牌的处理有两条硬约束：
 *   - 令牌原文**只进不出**：落盘到 `<dataDir>/sync/credential.json`（0600），响应里永远
 *     只有它的 sha256 前 8 位，用来让人确认「这台机器绑的是哪把钥匙」。
 *   - 解析出来的派生字段（tokenHash / fingerprint / installationId）走的是和 POST /settings
 *     同一条路（normalizeSettings + saveSettings + mergeInPlace），不另外发明一套写设置的办法。
 * ─────────────────────────────────────────────────────────────────────────── */

/**
 * 安全地读令牌文件。
 *
 * 解析顺序：
 *   1. 纯文本（整份文件就是一个令牌）；
 *   2. JSON `{ token, fingerprint?, savedAt? }`。
 * 两种都认是因为「手放进一个文件」是最简单的绑定方式，不该强迫人手写 JSON。
 * @param {{credential: string}|null} files - 路径信息（runtime.syncFiles）。
 * @returns {{token: string, fingerprint: string|null, savedAt: string|null}|null} 凭据；读不到返回 null。
 */
function readCredential(files) {
  const file = files?.credential;
  if (typeof file !== 'string' || !file) return null;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('{')) {
    // 纯文本文件：去掉所有空白（粘贴时最常见的脏东西是换行）。
    const token = trimmed.replace(/\s+/g, '');
    return token ? { token, fingerprint: null, savedAt: null } : null;
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
  if (!token) return null;
  return {
    token,
    fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint.slice(0, 32) : null,
    savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt.slice(0, 40) : null,
  };
}

/**
 * 令牌的展示形态：只给 sha256 前 8 位。
 *
 * 8 位十六进制足够认出「是不是同一把钥匙」（碰撞概率可以忽略），又短到不可能是任何
 * 可用于鉴权的信息量。
 * @param {string|null} tokenHash - 完整 sha256。
 * @returns {string|null} `abcd1234` 或 null。
 */
function tokenHint(tokenHash) {
  const text = typeof tokenHash === 'string' ? tokenHash.trim() : '';
  return text ? text.slice(0, 8) : null;
}

/**
 * 同步层的运行态（/sync/status 与 /health 共用）。
 *
 * 刻意**不包含**任何令牌相关内容（连哈希都不给全）；`configured` 只说「配齐了没有」。
 * 运行态本身由 lib/sync.js 维护（重试次数、下次尝试时间），这里只做透传和兜底。
 * @param {object} runtime - 运行时状态。
 * @returns {object} 状态。
 */
function syncStatusPayload(runtime) {
  const settings = runtime.settings?.sync ?? {};
  const credential = readCredential(runtime.syncFiles);
  let runtimeStatus = null;
  try {
    runtimeStatus = runtime.sync?.status?.() ?? null;
  } catch (cause) {
    runtime.logger?.warn?.(`同步层状态读取失败：${cause instanceof Error ? cause.message : cause}`);
    runtimeStatus = { error: 'status-unavailable' };
  }
  const outbox = runtime.syncStore?.status?.() ?? null;
  const missing = [];
  if (!settings.enabled) missing.push('enabled');
  if (!settings.baseUrl) missing.push('baseUrl');
  if (!credential && !settings.tokenHash) missing.push('token');
  return {
    enabled: settings.enabled === true,
    // 三件套配齐了才算「真能同步」。缺哪一件单独列出来，界面直接照着提示补。
    configured: missing.length === 0,
    missing,
    baseUrl: settings.baseUrl || null,
    installationId: settings.installationId,
    supportAgentId: settings.supportAgentId,
    label: settings.label,
    // 令牌：只给指纹段与前 8 位，绝不回显原文。
    fingerprint: settings.fingerprint,
    tokenHint: tokenHint(settings.tokenHash),
    credentialPresent: Boolean(credential),
    credentialFile: runtime.syncFiles?.credential ?? null,
    lastSuccessAt: settings.lastSuccessAt,
    lastError: settings.lastError,
    identity: getIdentity(runtime),
    outbox,
    runtime: runtimeStatus,
  };
}

/**
 * 手动同步一次（POST /sync/now）。
 *
 * **不吞错误**：手动点「立刻同步」的人要的是「这次到底成没成」，所以失败直接抛出去
 * （路由层会带状态码与原因返回）。自动心跳走的是另一条路（sync.signal/tick），那里才静默。
 * @param {object} runtime - 运行时状态。
 * @param {{force?: boolean}} [opts] - 选项。
 * @returns {Promise<object>} 本次同步结果。
 */
async function syncNow(runtime, opts = {}) {
  const sync = runtime.sync;
  if (!sync) throw new QueueError('同步层未启用（lib/sync.js 没有加载）', 409);
  if (typeof sync.now === 'function') {
    const result = await sync.now(opts);
    return { ...(result && typeof result === 'object' ? result : {}), status: syncStatusPayload(runtime) };
  }
  if (typeof sync.tick === 'function') {
    const result = await sync.tick({ force: opts.force === true });
    return { ...(result && typeof result === 'object' ? result : {}), status: syncStatusPayload(runtime) };
  }
  throw new QueueError('同步层没有可触发的入口（缺少 now/tick）', 501);
}

/**
 * **服务端专用**的写入口：只用于「绑定 / 解绑同步令牌」这条路径。
 *
 * 为什么不能直接走 applySettings：POST /settings 的同步白名单**故意**拒绝 tokenHash /
 * fingerprint / installationId / supportAgentId / label（否则谁都能伪造身份）。而绑定令牌时
 * 恰恰要把它们写进去 —— 所以这里自己合并 settings.sync、保存、再走和 applySettings 同一套收尾
 *（就地合并 + 让定位/扫描缓存失效）。
 *
 * 顺序刻意是「先落盘派生字段，再让『绑定』这件事生效」：中途失败时宁可留着旧的 tokenHash，
 * 也不要出现「界面说绑上了、审计里还是 unbound」。
 * @param {object} runtime - 运行时状态。
 * @param {Record<string, unknown>} patch - sync 字段（键名已在调用处校验过）。
 * @returns {void}
 */
function writeSyncSettings(runtime, patch) {
  const base = runtime.settings?.sync && typeof runtime.settings.sync === 'object' ? runtime.settings.sync : {};
  const merged = normalizeSettings({ ...runtime.settings, sync: { ...base, ...patch } });
  saveSettings(runtime.file, merged);
  // 就地合并：同步层与适配器在构造时捕获了 settings 的引用，整体替换会让它们读不到新值。
  mergeInPlace(runtime.settings, merged);
  runtime.ziniao?.invalidate?.();
  runtime.lark?.invalidate?.();
  runtime.sourceCache = {};
}
/**
 * 绑定同步令牌（POST /identity/token）。
 *
 * 做四件事，任何一步失败都在这里抛出去（带 400 与原因），不留半截状态：
 *   1. 令牌最小长度校验（太短的令牌不可能是服务端发的，一定是粘贴错了）；
 *   2. 落盘到令牌文件（0600，原子写）；
 *   3. 派生 tokenHash / fingerprint / installationId（没有就生成），写进 settings.sync；
 *   4. 记一条审计（**不含令牌**，只记指纹）。
 * @param {object} runtime - 运行时状态。
 * @param {unknown} body - 请求体 `{ token, fingerprint?, label? }`。
 * @returns {object} 绑定后的状态。
 */
async function bindSyncToken(runtime, body) {
  const input = body && typeof body === 'object' ? body : {};
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  if (!token) throw new QueueError('缺少 token：请粘贴服务端下发的同步令牌', 400);
  if (token.length < 16) throw new QueueError('令牌太短，像是没粘贴完整', 400);
  if (token.length > 512) throw new QueueError('令牌太长（上限 512 字符）', 400);

  const file = runtime.syncFiles?.credential;
  if (!file) throw new QueueError('没有可用的令牌文件路径', 500);

  // 平台地址：这次可以一起提交（设置页「验证并绑定」就是这么发的）。没提交就沿用已保存的，
  // 两处都没有 = 没配平台地址，绑定后只会攒在发件箱里，所以这里直接拒绝并说清楚下一步。
  const submittedBaseUrl = normalizeBaseUrl(typeof input.baseUrl === 'string' ? input.baseUrl : '');
  const baseUrl = submittedBaseUrl || normalizeBaseUrl(runtime.settings?.sync?.baseUrl);
  if (!baseUrl) {
    throw new QueueError(
      '还没填平台地址：请先填写（例如 https://admin.yanosaku.com），再粘贴令牌绑定。',
      400,
    );
  }

  // **先验证再落盘**：假令牌一旦绑上，用户看到的是一句「绑定成功」，然后要等到下一个心跳
  // 才收到 401 —— 中间这段静默期足够让人以为数据已经在报表里了。所以这里用只读的设备接口
  // 做一次真实校验：200 = 这把钥匙确实能读到东西；401/403 = 无效或已撤销；连不上 = 地址/网络问题。
  const verified = await verifyOperatorToken(runtime, baseUrl, token);
  if (!verified.ok) throw new QueueError(verified.reason, 400);

  const fingerprint =
    typeof input.fingerprint === 'string' && input.fingerprint.trim() ? input.fingerprint.trim().slice(0, 32) : null;
  const savedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // 先写临时文件再 rename：中途失败不会留下半截令牌文件（读出来当成一把坏钥匙）。
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ token, fingerprint, savedAt }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);

  // 安装实例 id：第一次绑定才生成，之后保持不变（多端看板靠它认机器）。
  const installationId = runtime.settings.sync?.installationId || newInstallationId();
  // 绑定即启用：否则「绑定成功」之后什么都不发，用户以为在统计、其实一条都没出去。
  const patch = {
    tokenHash: shortHash(token, 64),
    fingerprint,
    installationId,
    baseUrl,
    enabled: true,
    lastError: null,
    lastSuccessAt: null,
  };
  const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 64) : verified.agentName;
  if (label) patch.label = label.slice(0, 64);
  if (typeof input.supportAgentId === 'string' && input.supportAgentId.trim()) {
    patch.supportAgentId = input.supportAgentId.trim().slice(0, 128);
  }
  // 走**服务端专用**的写入口：这几个字段在 POST /settings 上是被拒绝的（见 mergeSyncSettings），
  // 只有握着令牌原文的这条路径才能写它们 —— 这正是「身份不能被客户端伪造」那句话的落点。
  writeSyncSettings(runtime, patch);
  runtime.logger.info(`同步令牌已绑定并启用（指纹 ${tokenHint(patch.tokenHash)}，安装 ${installationId}）`);
  return {
    bound: true,
    verified: true,
    fingerprint,
    installationId,
    baseUrl,
    label: patch.label ?? null,
    tokenHint: tokenHint(patch.tokenHash),
    status: syncStatusPayload(runtime),
  };
}

/**
 * 用只读的设备接口验证一枚操作者令牌是否**此刻真的能用**。
 *
 * 为什么不等心跳去发现：绑定是一个人要盯着看结果的动作，401 必须当场说出来（「令牌无效或
 * 已撤销」），而不是十分钟后悄悄躺在设置页的「最近错误」里。
 *
 * 三种失败分开说：401/403 = 钥匙不对；其它 HTTP = 平台在，但这个接口不对（多半是版本/路径问题）；
 * 连不上 = 地址或网络问题。三者的下一步动作完全不同，合并成一句「验证失败」等于废话。
 * @param {object} runtime - 运行时状态。
 * @param {string} baseUrl - 已规范化的平台地址。
 * @param {string} token - 令牌原文。
 * @returns {Promise<{ok: true, agentName?: string} | {ok: false, reason: string}>} 校验结果。
 */
async function verifyOperatorToken(runtime, baseUrl, token) {
  const doFetch = typeof runtime.fetch === 'function' ? runtime.fetch : globalThis.fetch?.bind(globalThis);
  if (typeof doFetch !== 'function') return { ok: false, reason: '当前运行环境没有 fetch，无法验证令牌。' };
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timerId = controller
    ? setTimeout(() => {
        try {
          controller.abort();
        } catch {
          /* 已经完成了 */
        }
      }, AGENTS_TIMEOUT_MS)
    : null;
  const window = resolveAgentsRange(undefined, new Date());
  const url = `${baseUrl}${AGENTS_PLATFORM_PATH}?from=${encodeURIComponent(window.from)}&to=${encodeURIComponent(window.to)}`;
  try {
    const response = await doFetch(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        'user-agent': 'dsh-customer-service-plugin',
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const status = Number(response?.status ?? 0);
    if (status === 401 || status === 403) {
      return { ok: false, reason: '令牌无效或已被撤销：请在平台「客服配置」里重新签发一枚，再粘贴回来。' };
    }
    if (!(status >= 200 && status < 300)) {
      return {
        ok: false,
        reason: `平台拒绝了这次验证（HTTP ${status || '未知'}）：请确认地址指向二维码管理平台，而不是数据看板或客户站点。`,
      };
    }
    let data = null;
    try {
      data = JSON.parse(await response.text());
    } catch {
      data = null;
    }
    const own = Array.isArray(data?.agents) ? data.agents.find((entry) => entry && (entry.agents || entry.sessions !== undefined)) : null;
    const name = typeof own?.name === 'string' && own.name.trim() ? own.name.trim() : undefined;
    return { ok: true, agentName: name };
  } catch {
    return {
      ok: false,
      reason: '连不上平台：请检查平台地址与网络后重试（地址形如 https://admin.yanosaku.com）。',
    };
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

/**
 * 解绑同步令牌（DELETE /identity/token）。
 *
 * 三样东西一起清，少清一样就会留下一个「看起来还绑着」的半截状态：
 *   令牌文件、settings.sync 的派生字段、发件箱里的待发事件（它们带着旧身份，发出去也认不出是这台机器）。
 * @param {object} runtime - 运行时状态。
 * @returns {object} 解绑结果。
 */
function unbindSyncToken(runtime) {
  const file = runtime.syncFiles?.credential;
  let removedFile = false;
  if (file) {
    try {
      fs.unlinkSync(file);
      removedFile = true;
    } catch {
      /* 本来就没有也算解绑成功 */
    }
  }
  const pendingIds = (runtime.syncStore?.pending?.({ limit: Number.MAX_SAFE_INTEGER }) ?? []).map((entry) => entry.id);
  if (pendingIds.length > 0) runtime.syncStore?.drop?.(pendingIds, '令牌已解绑');
  // enabled 一并关掉：留着 true 会让心跳每拍都撞一次「没有令牌」，日志里全是噪声，
  // 而人看到的是「同步开着但一直失败」。解绑 = 明确不再上报，直到重新绑定。
  writeSyncSettings(runtime, {
    enabled: false,
    tokenHash: null,
    fingerprint: null,
    installationId: null,
    supportAgentId: null,
    label: null,
    lastError: null,
  });
  runtime.logger.info('同步令牌已解绑');
  return { bound: false, removedFile, droppedEvents: pendingIds.length, status: syncStatusPayload(runtime) };
}
/**
 * 把 `/queue/:id` 这类模板与实际路径匹配。
 * @param {string} pattern - 模板，例如 `/queue/:id`。
 * @param {string} routePath - 实际路径，例如 `/queue/q_abc`。
 * @returns {Record<string,string>|null} 参数对象；不匹配返回 null。
 */
export function matchPath(pattern, routePath) {
  const want = String(pattern).split('/').filter(Boolean);
  const got = String(routePath).split('/').filter(Boolean);
  if (want.length !== got.length) return null;
  const params = {};
  for (let i = 0; i < want.length; i += 1) {
    if (want[i].startsWith(':')) {
      let value = got[i];
      try {
        value = decodeURIComponent(value);
      } catch {
        return null;
      }
      if (!value) return null;
      params[want[i].slice(1)] = value;
      continue;
    }
    if (want[i] !== got[i]) return null;
  }
  return params;
}

/**
 * 在路由表里找一条匹配。
 * @param {string} method - HTTP 方法。
 * @param {string} routePath - 路径。
 * @param {Array<{method: string, path: string, handler: Function}>} [routes] - 路由表。
 * @returns {{route: object, params: Record<string,string>}|null} 命中结果。
 */
export function matchRoute(method, routePath, routes = ROUTES) {
  for (const route of routes) {
    if (route.method !== method) continue;
    const params = matchPath(route.path, routePath);
    if (params) return { route, params };
  }
  return null;
}

/**
 * 解析一个整数查询参数。
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值。
 * @param {number} [min] - 下限。
 * @param {number} [max] - 上限。
 * @returns {number} 结果。
 */
export function intOf(value, fallback, min = 0, max = 1000) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * 写操作之后：记审计 + 让统计缓存失效 + 叫醒同步层。
 *
 * 顺序是刻意的：先落审计（本地的事实先记下来），再让统计缓存失效（界面下一次刷新要对），
 * 最后才 signal 同步层 —— 同步层看到的永远是「已经记过」的事件。
 * signal 约定不抛、瞬时返回，但这里仍然包一层：这句话在将来某次改动里一定会被忘记。
 */
function afterWrite(runtime, event) {
  const record = runtime.audit.append(event);
  runtime.stats.invalidate();
  try {
    runtime.sync?.signal?.(record ?? event);
  } catch (cause) {
    runtime.logger?.warn?.(`同步层唤醒失败：${cause instanceof Error ? cause.message : cause}`);
  }
}

/** 设置接口的返回体（保持既有字段不变）。 */
function settingsPayload(runtime) {
  return {
    file: runtime.file,
    dataDir: runtime.dataDir,
    settings: runtime.settings,
  };
}

/** 维度与跃迁表：UI 的下拉与状态按钮都从这里取，避免前后端各写一份。 */
function metaPayload(runtime) {
  return {
    version: VERSION,
    prefix: runtime.prefix,
    dataDir: runtime.dataDir,
    timezone: runtime.settings.timezone,
    // dimensions 在下面统一组装（含 learning 枚举），这里不要再放一份 DIMENSIONS。
    transitions: TRANSITIONS,
    // 宿主半能干哪些事。前端拿它判断「这份后端跟不跟得上」——比逐个探字段更直接，
    // 也让旧后端能被明确指出来，而不是让用户去点一个注定失败的按钮。
    //
    // 刻意**没有**为「fill 按 platform 分派」加能力位：TikTok 草稿只可能由认 tiktok 渠道的
    // 新后端造出来，旧后端根本走不到那条报错分支，加了也永远探不到，是死重量。
    // 渠道错配已经由 dimensions.channels 里的 tiktok 兜住了。
    //
    // 为「巡逻页登录」加一个能力位是另一回事：前端要**据此决定画不画「登录」按钮**。
    // 旧后端没有这个接口，画出来的按钮点下去只会得到一个 404 —— 那正是能力位要防的。
    // 能力名拼错会让按钮永远不出现，所以 test/routes.test.js 里有一条把它锁住。
    //
    // patrol.autoPerChannel：定时巡检从「一张全局时刻表」改成了「每个平台一份」，
    // /patrol.autoPatrol 的形状也从 { enabled, times } 变成了 { channels: {...} }。
    // 名字（渠道 id）与形状都没变，前端**没法从旧响应里看出这是旧后端** —— 它只会
    // 在每个平台块底下画出一片空白。所以这里显式加一个能力位，让顶部直接提示重启 DSH。
    //
    // patrol.channelSwitch：巡逻页每个平台块那一枚「启用 / 停用」开关（v0.13.0）。它靠
    // /patrol 的 channels[*].switchOn 画，而这个字段**旧后端压根没有** —— 旧后端下
    // 开关要么画不出来、要么点了没反应（POST /settings 会忽略 channelEnabled）。所以显式
    // 报一个能力位，让顶部直接提示重启 DSH。
    // sync.identity：前端据此画「身份与同步」卡与「客服用量」页 —— 它们靠 /sync/status、
    // /health.sync、/identity/token、/agents 这几条新路由；旧后端没有，画出来点下去只会 404。
    // ⚠️ 这个名字必须与 assets/js/main.js 的 HOST_CONTRACT.capabilities 完全一致：
    // 两边各起一个名字（曾经是 sync.manual vs sync.identity）会让页面一直提示「后端还是旧版本」，
    // 而后端其实是最新的 —— 契约测试 test/routes.test.js 会锁住这一致性。
    capabilities: [
      'drafts.delete',
      'patrol.login',
      'patrol.autoPerChannel',
      'patrol.channelSwitch',
      'sync.identity',
      // 每周复盘/学习。旧后端没有 /learning/* 与 /drafts/:id/outcome，前端据此提示重启 DSH，
      // 而不是画出一堆点下去 404 的按钮。
      'learning.weekly',
      // v0.19.0：浏览器复盘（按周打开店铺抓真实回复）+ 口吻记忆。旧后端没有
      // /learning/browser/* 与 /learning/style，前端据此隐藏「打开全部店铺并学习」，
      // 而不是让人点了等十分钟才发现 404。
      'learning.browser',
      // v0.20.0：渠道固定操作范围（巡逻页「操作范围」区块）。旧后端的 /patrol
      // channels[*] 里**没有 storeScope**，POST /settings 也会忽略 patrol.storeScope ——
      // 前端画出来的区块保存了不生效，巡逻照样跑全部目标，而且不会有任何报错。
      // 所以必须报一个能力位，让顶部直接提示重启 DSH，而不是让人以为「范围已经固定住了」。
      'patrol.storeScope',
    ],
    drafts: {
      statuses: DRAFT_STATUSES,
      intents: INTENTS,
      intentLabels: INTENT_LABEL,
    },
    patrol: {
      defaults: { ...PATROL_DEFAULTS, ...(runtime.settings.patrol ?? {}) },
    },
    // 学习相关的枚举也由服务端下发，避免前端再抄一份 applyMode / outcome 列表。
    dimensions: {
      ...DIMENSIONS,
      learning: {
        applyModes: [...LEARNING_APPLY_MODES],
        outcomeKinds: ['accepted', 'modified', 'unused'],
        ruleKinds: ['drop', 'replace', 'insert'],
        ruleStatuses: ['active', 'candidate', 'disabled', 'retired'],
        // v0.19.0：LLM 深写档位由服务端下发，前端不抄一份。
        deepDraftModes: [...DEEP_DRAFT_MODES],
      },
    },
  };
}

/**
 * 把「不会被这个渠道巡逻的目标」按**平台**聚合。
 *
 * 为什么按平台而不是按店铺报：紫鸟账号下的店铺是跨 20+ 个平台的（实测 72 家店），
 * 按店铺报会得到一句「另有 66 个目标不会被巡逻」—— 数字很大但看不出**是什么**，
 * 而且每个渠道都会报一遍（亚马逊报 64、TikTok 报 66），同一个事实被重复了两遍。
 * 按平台聚合后，运营一眼看到的是「还有哪些平台没接」，这才是他真正能决策的东西。
 * @param {Array<object>} skipped - 被跳过的目标（带 platformName）。
 * @returns {Array<{platformName: string, stores: number}>} 按店铺数倒序的平台清单。
 */
export function groupSkippedByPlatform(skipped) {
  const map = new Map();
  for (const store of Array.isArray(skipped) ? skipped : []) {
    const name = String(store?.platformName ?? '').trim() || '未知平台';
    map.set(name, (map.get(name) ?? 0) + 1);
  }
  return [...map.entries()]
    .map(([platformName, stores]) => ({ platformName, stores }))
    .sort((a, b) => b.stores - a.stores || a.platformName.localeCompare(b.platformName));
}

/** 跳过目标的统计：给界面一句话用的「N 个平台 / M 家店」。 */
export function summarizeSkipped(skipped) {
  const byPlatform = groupSkippedByPlatform(skipped);
  return { byPlatform, platforms: byPlatform.length, stores: Array.isArray(skipped) ? skipped.length : 0 };
}

/** 店铺列表缓存时长：`store list` 要一两秒，控制台刷新很频繁，没必要每次都打。 */
const STORE_TTL_MS = 60_000;

/**
 * 每个「店铺渠道」认哪些店铺。
 *
 * 紫鸟的 store list 是全账号共享的一份清单（实机 72 家店、跨 20+ 个平台），
 * 每个渠道只巡逻自己那一部分，并把其余的放进 skipped 解释原因。
 * 这张表就是「哪个渠道认哪家店」的唯一真相源 —— 加渠道时在这里加一行，
 * 不要在扫描逻辑里写死某个平台的判定函数。
 */
const STORE_MATCHERS = Object.freeze({
  amazon: isAmazonStore,
  tiktok: isTikTokStore,
  walmart: isWalmartStore,
  // SHEIN 也认店，但渠道本身是停用的（enabled() 恒 false）：这一行只保证「SHEIN 店属于 SHEIN
  // 渠道」这条判定有唯一真相源，将来接巡逻时不用再改扫描逻辑。
  shein: isSheinStore,
  // TEMU 有两个 platformName（Temu-中国卖家中心 / Temu-美国-本土），判定函数在适配器里，
  // 这里只做「哪个渠道认哪家店」的登记。
  temu: isTemuStore,
});

/**
 * 扫描一个渠道下的巡逻目标（带缓存）。
 *
 * 「可用目标」= 这个渠道认出来的全部对象。亚马逊渠道会把非亚马逊店铺放进 `skipped`
 * 并带上原因 —— 运营在紫鸟里新增了一个店铺之后，最想知道的正是「它到底被看见没有、
 * 为什么没进列表」。
 *
 * 三个刻意的行为：
 *   1. **扫描失败时保留上一次的结果**，只把 error 附上。偶发的未登录/未授权不该让整个
 *      列表变空 —— 那会让人分不清「真的没有目标」和「这次没读到」。
 *   2. `added` / `removed` 只在两次扫描之间算差异，且**首次扫描不报差异**（没有基准）。
 *   3. 未授权这类「要先做一步才行」的失败，把 hint 一起带出来，界面直接可照做。
 * @param {object} runtime - 运行时。
 * @param {string} channelId - 渠道 id。
 * @param {{force?: boolean}} [opts] - 是否跳过缓存强刷。
 * @returns {Promise<object>} 扫描结果。
 */
async function scanChannel(runtime, channelId, opts = {}) {
  const cache = runtime.sourceCache ?? (runtime.sourceCache = {});
  const cached = cache[channelId];
  if (!opts.force && cached && Date.now() - cached.at < STORE_TTL_MS) {
    return { ...cached.value, cached: true };
  }
  const previous = cached?.value ?? null;
  const adapter = runtime.adapters?.[channelId];

  // 渠道被关掉不是错误：给界面一个明确的「未启用」态，而且**不进缓存** ——
  // 用户在设置里一打开开关，巡逻页下次刷新就得看见变化。
  if (adapter && typeof adapter.enabled === 'function' && !adapter.enabled()) {
    return {
      checkedAt: new Date().toISOString(),
      total: 0,
      items: [],
      skipped: [],
      skippedByPlatform: [],
      skippedPlatforms: 0,
      skippedStores: 0,
      retired: [],
      retiredStores: 0,
      added: [],
      removed: [],
      error: null,
      disabled: true,
      // 为什么不启用由适配器说：邮箱是「渠道开关没开」，亚马逊可能是「紫鸟CLI 被禁用」。
      hint:
        typeof adapter.disabledHint === 'function'
          ? adapter.disabledHint()
          : adapter.disabledHint ?? '该渠道已在设置里关闭。',
      cached: false,
    };
  }

  let value;
  if (!adapter) {
    value = {
      checkedAt: new Date().toISOString(),
      total: 0,
      items: [],
      skipped: [],
      skippedByPlatform: [],
      skippedPlatforms: 0,
      skippedStores: 0,
      retired: [],
      retiredStores: 0,
      added: [],
      removed: [],
      error: { kind: 'config', message: `未知渠道：${channelId}`, hint: null, fixCommand: null },
    };
  } else {
    try {
      // 店铺类渠道用「全量 + 过滤」，这样能解释别的平台为什么不在列表里；
      // 其余渠道（如邮箱）直接给该渠道的目标。
      //
      // 过滤函数**按渠道自己声明**，不能写死 isAmazonStore —— 那样每加一个店铺渠道，
      // 新渠道的目标都会被亚马逊的判定清空，表现为「扫描结果永远是 0 个目标」。
      const all = typeof adapter.listAllStores === 'function' ? await adapter.listAllStores() : await adapter.listSources();
      const matcher = STORE_MATCHERS[channelId] ?? null;
      // 已停用的店铺（店名带「停用/废弃/disabled」，判定见 ziniao.js）**单列一栏**：
      // 既不算巡逻目标（打开它只会拿到登录页或错误页），也不能混进「该平台暂未接入」——
      // 那会让运营以为这个平台没接好，而实际上是店自己停了。
      const retiredAll = all.filter((store) => isRetiredStore(store));
      const active = all.filter((store) => !isRetiredStore(store));
      const items = matcher ? active.filter(matcher) : active;
      // 只列**本渠道的**停用店：沃尔玛的停用店不该出现在亚马逊那一栏里刷屏。
      const retired = matcher ? retiredAll.filter(matcher) : retiredAll;
      const skipped = matcher
        ? active
            .filter((store) => !matcher(store))
            .map((store) => ({ ...store, reason: `当前只巡逻${adapter.label}店铺，该平台暂未接入` }))
        : [];
      const previousIds = new Set((previous?.items ?? []).map((store) => store.storeId));
      const currentIds = new Set(items.map((store) => store.storeId));
      const skip = summarizeSkipped(skipped);
      value = {
        checkedAt: new Date().toISOString(),
        total: all.length,
        items,
        skipped,
        // 界面那句「另有 N 个平台（M 家店）不会被巡逻」用的就是这两个数：
        // N = 没接入的平台数（**不是**店铺数），M = 这些平台下的店铺数。
        skippedByPlatform: skip.byPlatform,
        skippedPlatforms: skip.platforms,
        skippedStores: skip.stores,
        // 停用店：数量 + 明细都带上。界面据此单独显示一栏，并与「未接入平台」分开计数。
        retired: retired.map((store) => ({
          ...store,
          retired: true,
          reason: '店铺名带「停用」：不打开浏览器、不参与巡逻',
        })),
        retiredStores: retired.length,
        added: previous ? items.filter((store) => !previousIds.has(store.storeId)) : [],
        removed: previous ? (previous.items ?? []).filter((store) => !currentIds.has(store.storeId)) : [],
        error: null,
      };
    } catch (cause) {
      value = {
        checkedAt: new Date().toISOString(),
        total: previous?.total ?? 0,
        items: previous?.items ?? [],
        skipped: previous?.skipped ?? [],
        // 保留上一次的聚合口径：扫描失败时列表没清空，那个「N 个平台」也不该突然变成 0。
        skippedByPlatform: previous?.skippedByPlatform ?? [],
        skippedPlatforms: previous?.skippedPlatforms ?? 0,
        skippedStores: previous?.skippedStores ?? 0,
        retired: previous?.retired ?? [],
        retiredStores: previous?.retiredStores ?? 0,
        added: [],
        removed: [],
        error: {
          kind: cause?.kind ?? 'error',
          message: cause instanceof Error ? cause.message : String(cause),
          hint: cause?.hint ?? null,
          fixCommand: cause?.fixCommand ?? null,
        },
      };
    }
  }
  cache[channelId] = { at: Date.now(), value };
  return { ...value, cached: false };
}

/**
 * 扫描全部（或指定）渠道。
 * @param {object} runtime - 运行时。
 * @param {{force?: boolean, channels?: string[]}} [opts] - 选项。
 * @returns {Promise<Record<string, object>>} 渠道 id → 扫描结果。
 */
async function scanChannels(runtime, opts = {}) {
  const ids = opts.channels?.length ? opts.channels : Object.keys(runtime.adapters ?? {});
  const out = {};
  for (const id of ids) {
    out[id] = await scanChannel(runtime, id, { force: opts.force === true });
  }
  return out;
}

/**
 * 渠道的「固定操作范围」副本（v0.20.0）。
 *
 * 空数组 = 不限定（照旧巡逻全部目标）。**必须返回副本**：设置对象被 CLI 客户端与
 * 适配器长期持有，直接把里面的数组漏出去，调用方一 push 就改到了设置本身。
 * @param {object} runtime - 运行时。
 * @param {string} id - 渠道 id。
 * @returns {string[]} 目标清单副本。
 */
function channelStoreScope(runtime, id) {
  const scope = runtime.settings?.patrol?.storeScope?.[id];
  return Array.isArray(scope) ? [...scope] : [];
}

/** 渠道清单（给界面画标题用）。 */
function channelList(runtime) {
  return Object.values(runtime.adapters ?? {}).map((adapter) => ({
    id: adapter.id,
    label: adapter.label,
    kind: adapter.kind ?? 'store',
    // 关掉的渠道仍然列出来（否则用户不知道有这个入口），由界面渲染成「未启用」。
    enabled: typeof adapter.enabled === 'function' ? adapter.enabled() : true,
    // **渠道自己那枚开关**（settings.channelEnabled 里那一条；不含紫鸟CLI / 飞书CLI 的总开关）。
    // 巡逻页每一行画的就是它。
    //
    // 字段名刻意叫 switchOn 而不是 channelEnabled：/health 的 autoPatrol.channels[*].channelEnabled
    // 已经是另一个意思（那个渠道**现在可不可用**，= 渠道开关 ∧ CLI 开关）。两个 payload 里同名字段
    // 含义不同是最容易写出 bug 的那种坑，所以这里换个名字。
    //
    // 与 enabled 分开报，是因为两者会不一致：CLI 总开关关掉时 enabled=false 而这里仍是 true，
    // 界面要能说「不是这个渠道被停了，是 CLI 被禁用了」，而不是把开关画成关着让人白点。
    // 老适配器没声明 channelEnabled 时退回 enabled()：至少不会把「开着」画成「关着」。
    switchOn:
      typeof adapter.channelEnabled === 'function'
        ? adapter.channelEnabled()
        : typeof adapter.enabled === 'function'
          ? adapter.enabled()
          : true,
    // 这个渠道能不能自己登录（目前只有沃尔玛）：界面据此说明「未登录会自动登录，不用手动点」。
    autoLogin: adapter.supportsAutoLogin === true && typeof adapter.autoLogin === 'function',
    // 渠道固定操作范围（v0.20.0）：空数组 = 全部目标。巡逻页的「操作范围」区块靠它回显，
    // 手动巡逻也据此只勾范围内的店铺 —— 数据源只有一处（settings.patrol.storeScope）。
    storeScope: channelStoreScope(runtime, adapter.id),
  }));
}

/**
 * 最近一次巡逻的摘要 —— 界面靠它判断「哪批草稿是这次新生成的」。
 *
 * 内存里没有 run（比如刚重启过 DSH）时从 run/patrol-last.json 兜底：草稿上的 runId
 * 是永久留着的，重启一次就把高亮丢掉最可惜 —— 「这批是刚跑出来的」恰恰是重启之后
 * 最想知道的事。
 * @param {object} runtime - 运行时状态。
 * @returns {{id: string, status: string|null, finishedAt: string|null, draftsCreated: number}|null} 摘要。
 */
function lastRunSummary(runtime) {
  const active = runtime.patrol.snapshot().run;
  if (active?.id) {
    return {
      id: active.id,
      status: active.status ?? null,
      finishedAt: active.finishedAt ?? null,
      draftsCreated: active.progress?.draftsCreated ?? 0,
    };
  }
  const saved = readJson(path.join(runtime.dataDir, 'run', 'patrol-last.json'), null);
  if (!saved || typeof saved.id !== 'string' || !saved.id) return null;
  return {
    id: saved.id,
    status: typeof saved.status === 'string' ? saved.status : null,
    finishedAt: typeof saved.finishedAt === 'string' ? saved.finishedAt : null,
    draftsCreated: Number.isFinite(saved.progress?.draftsCreated) ? saved.progress.draftsCreated : 0,
  };
}

/* ── 登录：把浏览器开到登录页摆好，然后**停下来等人** ────────────────────────
 * 插件不代替人登录：真实登录的挑战两次实测都不一样（滑块 / 邮箱验证码），验证码又发到
 * 人手上。所以这里能做的只有三件事：开页面、报状态、在人登完之后把状态更新掉。
 *
 * **自动登录的渠道不在这条链路上**（目前只有沃尔玛）：它会自己点「登录 / 继续」把店登进去
 * （见适配器的 autoLogin），所以界面上**不暴露登录状态** —— 和亚马逊那块一个样子。
 * 理由很直接：把「2 家未登录」和一个「登录」按钮摆在人面前，人会以为要自己动手；
 * 而实际上巡逻会自己处理完。真失败了也不靠那个红点，而是写在巡逻结果的 auth.autoLogin 里
 * （哪一步、点了几次、卡在哪），信息量大得多。
 *
 * 人工入口并没有关：POST /patrol/login 显式带 channel + storeId 仍然能开登录页等人，
 * 只是界面上不再为这类渠道画按钮。
 * ─────────────────────────────────────────────────────────────────────────── */

/**
 * 哪些渠道需要**人工**登录 —— 界面据此画状态点、「登录」按钮与「N 家未登录」角标。
 *
 * 由能力探测决定，不写死平台 id；并且把有自动登录能力的渠道排除在外（见上面的说明）。
 */
function loginChannels(runtime) {
  return Object.values(runtime.adapters ?? {})
    .filter((adapter) => typeof adapter.checkLogin === 'function' || typeof adapter.openLogin === 'function')
    .filter((adapter) => !(adapter.supportsAutoLogin === true && typeof adapter.autoLogin === 'function'))
    .map((adapter) => adapter.id);
}

/**
 * 解析一次登录请求要动哪家店。
 *
 * 三种失败分得很细，因为它们要人做的事完全不同：
 *   渠道不支持登录 → 400；店铺找不到 → 404；店在家但渠道对不上 → 400。
 * 含糊地一律 400 或一律 500，运营只能来问人。
 * @param {object} runtime - 运行时。
 * @param {unknown} body - 请求体。
 * @returns {Promise<{channelId: string, adapter: object, store: object}>} 解析结果。
 */
async function resolveLoginTarget(runtime, body) {
  const input = body && typeof body === 'object' ? body : {};
  const storeId = String(input.storeId ?? '').trim();
  if (!storeId) throw new PatrolError('缺少 storeId：要点哪家店的「登录」？', 400);

  const requested = String(input.channel ?? '').trim();
  const candidates = requested ? [requested] : loginChannels(runtime);
  if (candidates.length === 0) {
    throw new PatrolError('当前没有任何支持登录的渠道', 400);
  }

  let unsupported = null;
  for (const channelId of candidates) {
    const adapter = runtime.adapters?.[channelId];
    if (!adapter) {
      if (requested) throw new PatrolError(`未注册的渠道：${channelId}`, 400);
      continue;
    }
    if (typeof adapter.openLogin !== 'function') {
      unsupported = adapter;
      continue;
    }
    // 先走**已扫描**的店铺列表（带缓存）：界面上那份列表就是这么来的，两处必须是同一批店。
    const cached = await scanChannel(runtime, channelId, {});
    const hit = cached.items.find((entry) => String(entry.storeId) === storeId);
    if (hit) return { channelId, adapter, store: hit };
  }
  if (unsupported) {
    // 指名道姓说渠道不支持，比「找不到店铺」准确得多 —— 邮箱渠道根本没有登录这一步。
    throw new PatrolError(`「${unsupported.label ?? unsupported.id}」渠道没有「登录」这一步`, 400);
  }

  // 缓存里没有，**强制重扫一次再找**。
  //
  // 为什么不能直接报 404：店铺列表缓存 60 秒（见 STORE_TTL_MS）。「刚在紫鸟里加了店铺，
  // 回来就点登录」是个完全正常的动作，直接 404 会让人以为店铺不存在，而实际上它就在那儿 ——
  // 而且重试也没用，得刷新页面等缓存过期。点「登录」本来就是低频的写动作，多扫一次很值。
  for (const channelId of candidates) {
    const adapter = runtime.adapters?.[channelId];
    if (!adapter || typeof adapter.openLogin !== 'function') continue;
    const fresh = await scanChannel(runtime, channelId, { force: true });
    const store = fresh.items.find((entry) => String(entry.storeId) === storeId);
    if (store) return { channelId, adapter, store };
  }
  throw new PatrolError(`找不到店铺 ${storeId}：先在巡逻页点一次「重新扫描」`, 404);
}

/**
 * 点「登录」：已登录直接说已登录；否则把人摆到登录页，**在后台**等他自己登完。
 *
 * 「后台等」是硬要求：waitForLogin 默认等 5 分钟，挂在 HTTP 请求里浏览器早超时了。
 * 所以这里返回 login_required 后由前端轮询 GET /patrol/login 看状态变没变。
 * @param {object} runtime - 运行时。
 * @param {unknown} body - 请求体。
 * @returns {Promise<object>} 响应数据。
 */
async function loginOpenPayload(runtime, body) {
  const { channelId, store } = await resolveLoginTarget(runtime, body);
  const result = await runtime.loginState.open(channelId, store, {});
  // 审计只记「谁点了登录、现在什么状态」：不记任何页面内容、不记令牌。
  runtime.audit.append({
    kind: 'patrol',
    name: 'login',
    ok: result.state !== 'failed',
    errorKind: result.error ? 'login' : null,
    detail: {
      channel: channelId,
      storeId: store.storeId,
      state: result.state,
      waiting: result.waiting === true,
    },
  });
  return result;
}

/** 巡逻页要的全量状态。 */
async function patrolPayload(runtime, opts = {}) {
  const sources = await scanChannels(runtime, opts);
  const snap = runtime.patrol.snapshot();
  return {
    ...snap,
    lastRun: lastRunSummary(runtime),
    // 自动巡逻状态：巡逻页要能显示「闲时会不会突然自己跑起来」。
    autoPatrol: runtime.autoPatrol?.snapshot?.() ?? null,
    channels: channelList(runtime),
    sources,
    // 登录态一起带上：巡逻页首屏就能把「这家店没登录」显示出来，不用先点一次登录按钮
    // 才知道。前端也可以只靠 GET /patrol 把整页画完。
    loginStates: runtime.loginState.snapshot(),
    loginChannels: loginChannels(runtime),
    drafts: runtime.drafts.counts(),
    defaults: { ...PATROL_DEFAULTS, ...(runtime.settings.patrol ?? {}) },
  };
}

/**
 * 给草稿补上「打开原会话」的深链。
 *
 * 地址由服务端拼：前端资源是零构建的原生 ESM，页面里写死任何 http 绝对地址都会
 * 被 assets 测试拦下（控制台必须能在任意前缀下工作）；而且链接模板只该有一份，
 * 就放在平台适配器里。
 *
 * 按平台分派，认不出的平台返回 null（前端据此隐藏入口）—— 不能拿一个平台的链接模板
 * 去拼另一个平台的会话，那会打开一个不存在的页面。
 * @param {object} item - 草稿。
 * @returns {object} 补过链接的草稿。
 */
const CASE_URL_BUILDERS = Object.freeze({
  amazon: conversationUrl,
  tiktok: tiktokConversationUrl,
  // 沃尔玛目前恒返回空串（没有已校准的会话级深链），前端据此隐藏「打开原会话」。
  walmart: walmartConversationUrl,
  // SHEIN 没有会话级深链，但恒返回**客服回复页入口**（chat工作台），草稿抽屉可以据此跳回去选会话。
  shein: sheinConversationUrl,
  // TEMU 恒返回空串：两套后台（kuajingmaihuo / seller.temu.com）不可能共用一个地址，
  // 而「客服中心 → 消费者咨询」的 URL 还没校准 —— 前端据此隐藏「打开原会话」。
  temu: temuConversationUrl,
});

function decorateDraft(item) {
  const build = CASE_URL_BUILDERS[item.platform];
  return { ...item, caseUrl: build ? build(item.caseId) : null };
}

/** 从查询串解析草稿筛选。 */
function draftFilters(query) {
  return {
    storeId: query?.get('storeId') || undefined,
    status: query?.get('status') || undefined,
    intent: query?.get('intent') || undefined,
    platform: query?.get('platform') || undefined,
    needsHuman: query?.get('needsHuman') || undefined,
    q: query?.get('q') || undefined,
    limit: intOf(query?.get('limit'), 100, 1, 500),
    offset: intOf(query?.get('offset'), 0, 0, 100000),
  };
}

/**
 * 给工单附上「实际截止时间」。
 *
 * 默认 SLA 规则只有一处定义（settings.sla.defaultHours），UI 不应该自己再算一遍 ——
 * 所以服务端把算好的 `dueAt` 一起返回。
 * @param {object} runtime - 运行时状态。
 * @param {object} item - 工单。
 * @returns {object} 带 `dueAt` 的工单。
 */
function withDue(runtime, item) {
  const hours = Number.isFinite(runtime.settings.sla?.defaultHours) ? runtime.settings.sla.defaultHours : 24;
  const dueAt = item.slaDueAt
    ? item.slaDueAt
    : item.receivedAt
      ? new Date(new Date(item.receivedAt).getTime() + hours * 3600 * 1000).toISOString()
      : null;
  return { ...item, dueAt, dueSource: item.slaDueAt ? 'item' : 'default' };
}

/* ── 客服用量的服务端代理（GET /agents）───────────────────────────────────────
 *
 * 为什么不能像本地统计那样直接算、也不能让页面直接连平台：
 *   1. 统计在**平台**侧（插件只把事件同步上去，按客服汇总是平台的事）；
 *   2. 控制台页面在 DSH 的源（http://127.0.0.1:<port>/cs/），平台是另一个站，
 *      而平台会话 cookie 是 SameSite=Strict —— 页面的跨站 fetch 带不上它，一定拿不到数据。
 *   所以由 Host 半（Node 进程）拿着**设备令牌**在服务端转发。
 *
 * 三条返回约定（都返回 200，页面据此画提示，而不是白屏/红字）：
 *   - 没配齐：{configured:false, reason}；
 *   - 令牌失效：{configured:true, authorized:false, reason}，并把同步标成停用（与心跳 401 同一口径）；
 *   - 平台不可用：{configured:true, error:true, reason}。
 * 只有「真的拿到数据」时才原样透传，并补一个 fetchedAt。
 * ─────────────────────────────────────────────────────────────────────────── */

/** 代理请求的超时（与同步心跳同一档）。 */
const AGENTS_TIMEOUT_MS = 15_000;
/** 默认时间窗：近 30 天。 */
const AGENTS_DEFAULT_DAYS = 30;
/** 平台侧的汇总接口路径。 */
const AGENTS_PLATFORM_PATH = '/api/cs-usage/agents';

/**
 * 只接受严格 YYYY-MM-DD 且是**真实存在**的日期。
 *
 * 用 Date 反查是为了挡掉 2026-02-31 这种「格式对、日子不对」的输入 —— 直接丢给平台，
 * 平台那边会算出一个不存在的日子，界面上一行空白，比明确忽略难查得多。
 * @param {unknown} value - 原始参数。
 * @returns {string|null} 规范化的日期或 null（= 忽略）。
 */
export function parseDayParam(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const stamp = Date.parse(text + 'T00:00:00.000Z');
  if (!Number.isFinite(stamp)) return null;
  return new Date(stamp).toISOString().slice(0, 10) === text ? text : null;
}

/**
 * 把时刻换算成**北京时间**的 YYYY-MM-DD。
 *
 * 导出给测试用，也免得界面自己去算 —— 平台侧按 time_zone 聚合，插件这边只负责给出
 * 「用户眼里的今天」。用 Intl 而不是手写 +8：夏令时/时区规则变化都交给 ICU。
 * @param {Date} [date] - 时刻。
 * @returns {string} 北京时间日期。
 */
export function beijingDay(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const pick = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return pick('year') + '-' + pick('month') + '-' + pick('day');
}

/**
 * 解析 from / to：只认 YYYY-MM-DD，缺省 to = 今天（北京时间）、from = to 往前 30 天。
 *
 * 两头都非法时**回落到默认窗口**而不是报错：这是给界面画的读接口，一个手滑的 URL
 * 不该让整页变成错误页。
 * @param {URLSearchParams|undefined} query - 查询串。
 * @param {Date} [now] - 当前时刻（测试注入）。
 * @returns {{from: string, to: string, days: number}} 规范化后的窗口。
 */
export function resolveAgentsRange(query, now = new Date()) {
  const today = beijingDay(now);
  const to = parseDayParam(query?.get?.('to')) ?? today;
  const toStamp = Date.parse(to + 'T00:00:00.000Z');
  const fallbackFrom = new Date(toStamp - (AGENTS_DEFAULT_DAYS - 1) * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const from = parseDayParam(query?.get?.('from')) ?? fallbackFrom;
  // from 晚于 to：两边对调而不是拒绝 —— 多半是界面上的选择器倒着点了。
  const [start, end] = from > to ? [to, from] : [from, to];
  const days = Math.round((Date.parse(end + 'T00:00:00.000Z') - Date.parse(start + 'T00:00:00.000Z')) / 86400000) + 1;
  return { from: start, to: end, days: Number.isFinite(days) && days > 0 ? days : AGENTS_DEFAULT_DAYS };
}
/** 从查询串解析队列筛选条件。 */
function queueFilters(query) {
  return {
    status: query?.get('status') || undefined,
    channel: query?.get('channel') || undefined,
    kind: query?.get('kind') || undefined,
    assignee: query?.get('assignee') || undefined,
    q: query?.get('q') || undefined,
    limit: intOf(query?.get('limit'), 100, 1, 500),
    offset: intOf(query?.get('offset'), 0, 0, 100000),
  };
}


/**
 * 取设备令牌原文（只在服务端用：带进 Authorization 头，**绝不回显、绝不记录**）。
 * @param {object} runtime - 运行时状态。
 * @returns {string|null} 令牌原文或 null。
 */
function syncTokenOf(runtime) {
  const credential = readCredential(runtime.syncFiles);
  return credential?.token ?? null;
}

/**
 * 读一下 /agents 的「配没配齐」。没配齐时给出**能照着做**的中文原因（页面直接显示）。
 * @param {object} runtime - 运行时状态。
 * @returns {{ready: true, baseUrl: string, token: string}|{ready: false, reason: string}} 判定。
 */
function agentsConfig(runtime) {
  const sync = runtime.settings?.sync ?? {};
  if (sync.enabled !== true) {
    return { ready: false, reason: '同步还没有开启：先在「设置 · 身份与同步」里打开并绑定客服令牌。' };
  }
  if (!sync.baseUrl) {
    return { ready: false, reason: '还没有填写平台地址：在「设置 · 身份与同步」里填上，客服用量存放在平台。' };
  }
  const token = syncTokenOf(runtime);
  if (!token) {
    return { ready: false, reason: '这台机器还没有绑定客服令牌：没有令牌，平台认不出数据归属。' };
  }
  return { ready: true, baseUrl: sync.baseUrl, token };
}

/**
 * 把 401 落成「同步停用」—— 与心跳撞到 401 时**同一口径**（见 lib/sync.js 的 disableAndAudit）。
 *
 * 为什么要在代理这里也做：令牌失效这件事，页面点一下就会先于下一次心跳发现。
 * 只回一句「令牌失效」而不把开关关掉，用户下一次心跳还得再撞一次同一个 401。
 * @param {object} runtime - 运行时状态。
 * @param {string} reason - 给人看的原因。
 * @returns {void}
 */
function disableSyncAfterUnauthorized(runtime, reason) {
  try {
    writeSyncSettings(runtime, { enabled: false, lastError: reason });
  } catch (cause) {
    runtime.logger?.warn?.(`把同步标成停用失败：${cause instanceof Error ? cause.message : cause}`);
  }
  // 同步层内存里也记一笔：/sync/status 立刻就能显示「为什么停了」，不用等下一拍。
  try {
    const writable = runtime.settings?.sync;
    if (writable && typeof writable === 'object') {
      writable.enabled = false;
      writable.lastError = reason;
    }
  } catch {
    /* 只读设置对象：下一拍会因为「开关是关的」继续跳过 */
  }
  runtime.audit.append({
    kind: 'sync',
    name: 'agents',
    ok: false,
    code: 401,
    errorKind: 'disabled',
    detail: { reason },
  });
}

/**
 * GET /agents 的实现：服务端转发到平台的客服用量汇总。
 *
 * 所有失败路径都返回 200 + 一个能说明问题的对象：这是给界面画的读接口，
 * 「拿不到数据」有四种很不同的原因（没配、令牌失效、平台挂了、网络断了），
 * 抛成 4xx/5xx 只会让页面统一显示成「加载失败」。
 * @param {object} runtime - 运行时状态。
 * @param {{query?: URLSearchParams}} context - 路由上下文。
 * @returns {Promise<object>} 响应数据。
 */
async function agentsPayload(runtime, context) {
  const range = resolveAgentsRange(context?.query, new Date());
  const config = agentsConfig(runtime);
  if (!config.ready) {
    return { configured: false, reason: config.reason, ...range, fetchedAt: new Date().toISOString() };
  }

  const url = `${config.baseUrl}${AGENTS_PLATFORM_PATH}?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`;
  const doFetch = typeof runtime.fetch === 'function' ? runtime.fetch : globalThis.fetch?.bind(globalThis);
  if (typeof doFetch !== 'function') {
    return { configured: true, error: true, reason: '当前运行环境没有 fetch，取不到平台数据。', ...range, fetchedAt: new Date().toISOString() };
  }

  // 超时用 AbortController：没有它，平台卡住时这个请求会一直挂到浏览器自己超时。
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timerId = controller
    ? setTimeout(() => {
        try {
          controller.abort();
        } catch {
          /* 已经完成了 */
        }
      }, AGENTS_TIMEOUT_MS)
    : null;
  let status = 0;
  let ok = false;
  let data = null;
  try {
    const response = await doFetch(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${config.token}`,
        accept: 'application/json',
        'user-agent': 'dsh-customer-service-plugin',
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    status = Number(response?.status ?? 0);
    ok = typeof response?.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
    let text = '';
    try {
      text = typeof response?.text === 'function' ? await response.text() : '';
    } catch {
      text = '';
    }
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        // 平台回了 HTML（例如错误页）：不能把它当数据透传给界面。
        data = null;
        ok = false;
      }
    }
  } catch {
    // 网络错误 / 超时 / abort：平台暂时够不着。
    return { configured: true, error: true, reason: '平台暂时不可用（网络不通或超时），请稍后重试。', ...range, fetchedAt: new Date().toISOString() };
  } finally {
    if (timerId) clearTimeout(timerId);
  }

  if (status === 401 || status === 403) {
    const reason = '令牌已失效，请在设置页重新绑定';
    disableSyncAfterUnauthorized(runtime, reason);
    return { configured: true, authorized: false, reason, ...range, fetchedAt: new Date().toISOString() };
  }
  if (!ok || !data || typeof data !== 'object') {
    return {
      configured: true,
      error: true,
      reason: '平台暂时不可用，请稍后重试。',
      status: status || null,
      ...range,
      fetchedAt: new Date().toISOString(),
    };
  }

  // 成功：原样透传平台的四个字段（界面按平台的形状画），只额外补 fetchedAt 与本次窗口。
  return {
    configured: true,
    ...data,
    ...range,
    fetchedAt: new Date().toISOString(),
  };
}

/** 审计事件分页。 */
function activityPayload(runtime, context) {
  const query = context.query;
  const limit = intOf(query?.get('limit'), 50, 1, 500);
  const offset = intOf(query?.get('offset'), 0, 0, 100000);
  const kind = query?.get('kind') || null;
  const read = runtime.audit.readRange({
    from: query?.get('from') || undefined,
    to: query?.get('to') || undefined,
    limit: limit + offset,
    kinds: kind ? [kind] : undefined,
  });
  return {
    items: read.items.slice(offset, offset + limit),
    hasMore: read.truncated,
    skippedLines: read.skippedLines,
    days: read.days.length,
  };
}

/**
 * 路由表。handler 返回 `{status?, data?}`；抛出的 QueueError 会带状态码透出。
 * `:param` 表示单段路径参数。
 */
export const ROUTES = [
  { method: 'GET', path: '/health', handler: async (runtime) => ({ data: await buildHealth(runtime) }) },
  { method: 'GET', path: '/meta', handler: async (runtime) => ({ data: metaPayload(runtime) }) },
  { method: 'GET', path: '/settings', handler: async (runtime) => ({ data: settingsPayload(runtime) }) },
  {
    method: 'POST',
    path: '/settings',
    handler: async (runtime, context) => ({ data: applySettings(runtime, context.body) }),
  },
  {
    method: 'POST',
    path: '/detect',
    handler: async (runtime) => {
      await detect(runtime, { force: true });
      return { data: await buildHealth(runtime) };
    },
  },
  {
    method: 'GET',
    path: '/stats',
    handler: async (runtime, context) => ({
      data: runtime.stats.compute({ days: intOf(context.query?.get('days'), 14, 1, 90) }),
    }),
  },
  {
    // 客服用量的服务端代理：页面不直连平台（跨站 cookie 带不上，见 agentsPayload 的说明）。
    // 它**不是**本地统计 —— /stats 算的是本机的工单与审计，/agents 透传平台的按客服汇总。
    method: 'GET',
    path: '/agents',
    handler: async (runtime, context) => ({ data: await agentsPayload(runtime, context) }),
  },
  { method: 'GET', path: '/activity', handler: async (runtime, context) => ({ data: activityPayload(runtime, context) }) },
  {
    method: 'GET',
    path: '/queue',
    handler: async (runtime, context) => {
      const list = runtime.queue.list(queueFilters(context.query));
      return { data: { ...list, items: list.items.map((item) => withDue(runtime, item)) } };
    },
  },
  {
    method: 'POST',
    path: '/queue',
    handler: async (runtime, context) => {
      const result = runtime.queue.create(context.body ?? {});
      if (!result.deduped) {
        afterWrite(runtime, {
          kind: 'ticket',
          name: result.item.id,
          ok: true,
          detail: { action: 'created', channel: result.item.channel, kind: result.item.kind },
        });
      }
      return { status: result.deduped ? 200 : 201, data: { ...result, rev: runtime.queue.rev } };
    },
  },
  {
    method: 'GET',
    path: '/queue/:id',
    handler: async (runtime, context) => {
      const item = runtime.queue.get(context.params.id);
      if (!item) throw new QueueError(`工单不存在：${context.params.id}`, 404);
      return { data: { item: withDue(runtime, item), rev: runtime.queue.rev } };
    },
  },
  {
    method: 'PATCH',
    path: '/queue/:id',
    handler: async (runtime, context) => {
      const body = context.body ?? {};
      // 注意：queue.get 返回的是**内存里的同一个对象**，patch 会就地改它。
      // 所以「流转前是什么状态」必须在 patch 之前先取成字符串，否则 before.status
      // 会被 patch 改成新状态，sent 钩子永远判不出来（v0.17.0 联调时踩过）。
      const beforeStatus = runtime.queue.get(context.params.id)?.status ?? null;
      const item = runtime.queue.patch(context.params.id, body, { expectedRev: body.expectedRev });
      // 工单走到 sent = 人明确告诉系统「这条已经发了」。顺手给关联草稿记一次 outcome；
      // 已有 outcome 不覆盖（recordOutcomeFromTicket 自己幂等），失败只告警、不影响状态流转。
      if (item.status === 'sent' && beforeStatus !== 'sent' && item.draftId) {
        try {
          const recorded = await runtime.learning?.recordOutcomeFromTicket?.(item);
          if (recorded?.recorded) {
            runtime.audit.append({
              kind: 'draft',
              name: item.draftId,
              ok: true,
              detail: { action: 'outcome', outcome: recorded.outcome?.kind ?? null, source: 'ticket_sent' },
            });
          }
        } catch (cause) {
          runtime.logger?.warn?.(
            `工单 ${item.id} 标记已发送后记录草稿 outcome 失败：${cause instanceof Error ? cause.message : cause}`,
          );
        }
      }
      afterWrite(runtime, {
        kind: 'ticket',
        name: item.id,
        ok: true,
        detail: {
          action: 'updated',
          status: body.status ?? undefined,
          from: beforeStatus ?? undefined,
          assignee: body.assignee ?? undefined,
          note: body.note ? true : undefined,
        },
      });
      return { data: { item, rev: runtime.queue.rev } };
    },
  },

  /* ── 巡逻（一键把全部亚马逊店铺的客服页面过一遍，生成草稿） ─────────────── */

  {
    method: 'GET',
    path: '/patrol',
    handler: async (runtime, context) => ({
      data: await patrolPayload(runtime, { force: context.query?.get('refresh') === '1' }),
    }),
  },
  {
    method: 'GET',
    path: '/patrol/stores',
    handler: async (runtime, context) => ({
      // 兼容旧入口：只返回亚马逊渠道的扫描结果。
      data: await scanChannel(runtime, 'amazon', { force: context.query?.get('refresh') === '1' }),
    }),
  },
  {
    // 手动扫描：在紫鸟里新增/删除了店铺之后，点一下这里就能让列表跟上。
    // 用 POST 而不是 GET，是因为它是一次明确的用户动作，要带控制台令牌。
    method: 'POST',
    path: '/patrol/scan',
    handler: async (runtime, context) => {
      const sources = await scanChannels(runtime, {
        force: true,
        channels: Array.isArray(context.body?.channels) ? context.body.channels : undefined,
      });
      // 按渠道汇总一条审计：只记数量，不记店名/邮箱地址以外的任何内容。
      const summary = Object.entries(sources).map(([id, result]) => ({
        channel: id,
        total: result.total,
        supported: result.items.length,
        skipped: result.skipped.length,
        added: result.added.length,
        removed: result.removed.length,
        ok: !result.error,
      }));
      runtime.audit.append({
        kind: 'patrol',
        name: 'scan',
        ok: summary.every((entry) => entry.ok),
        errorKind: Object.values(sources).find((result) => result.error)?.error?.kind ?? null,
        detail: { channels: summary },
      });
      return { data: sources };
    },
  },
  {
    method: 'POST',
    path: '/patrol',
    handler: async (runtime, context) => {
      const run = runtime.patrol.start(context.body ?? {});
      runtime.audit.append({
        kind: 'patrol',
        name: 'start',
        ok: true,
        detail: { runId: run.id, options: run.options },
      });
      runtime.logger.info(
        `巡逻已启动 ${run.id}：每店最多 ${run.options.maxPerStore} 条，最多 ${run.options.maxStores || '全部'} 家店`,
      );
      return { status: 202, data: runtime.patrol.snapshot() };
    },
  },
  {
    method: 'POST',
    path: '/patrol/stop',
    handler: async (runtime) => {
      const result = runtime.patrol.stop();
      runtime.audit.append({ kind: 'patrol', name: 'stop', ok: true, detail: result });
      return { data: result };
    },
  },

  /* ── 登录（把店铺开到登录页摆好，剩下的人来做） ─────────────────────────── */

  {
    // 前端每 3 秒拉一次这里，看有没有店铺变成 logged_in。刻意是读接口、不要令牌：
    // 轮询不该每次都过一次鉴权（写动作才需要）。
    method: 'GET',
    path: '/patrol/login',
    handler: async (runtime) => ({
      data: {
        states: runtime.loginState.snapshot(),
        // 有登录概念的渠道，前端据此决定哪一行画「登录」按钮。
        channels: loginChannels(runtime),
        // 这家店正在等人登完 —— 前端据此显示「等待登录中」而不是让人反复点。
        waiting: Object.keys(runtime.loginState.snapshot()).filter((id) =>
          runtime.loginState.isWaiting(id),
        ),
      },
    }),
  },
  {
    // 写动作：自动走 createRequestHandler 的 x-cs-token 校验（与 /patrol/scan 同一条路）。
    method: 'POST',
    path: '/patrol/login',
    handler: async (runtime, context) => ({ data: await loginOpenPayload(runtime, context.body) }),
  },

  /* ── 草稿库 ──────────────────────────────────────────────────────────── */

  {
    method: 'GET',
    path: '/drafts',
    handler: async (runtime, context) => {
      const list = runtime.drafts.list(draftFilters(context.query));
      return { data: { ...list, items: list.items.map(decorateDraft) } };
    },
  },
  {
    method: 'GET',
    path: '/drafts/:id',
    handler: async (runtime, context) => {
      const item = runtime.drafts.get(context.params.id);
      if (!item) throw new DraftError(`草稿不存在：${context.params.id}`, 404);
      return { data: { item: decorateDraft(item), rev: runtime.drafts.rev } };
    },
  },
  {
    /**
     * 记录一条草稿「发出去了 / 没用这份」。
     *
     * 这是**只记事、不发送**的接口：插件永远不会替人点平台的发送按钮。服务端用
     * generatedBody 与最终文本比较，自动判定 accepted/modified；最终文本不落学习记忆，
     * 只留 diff 摘要与哈希。已有结果默认 409，显式 overwrite:true 才允许更正。
     */
    method: 'POST',
    path: '/drafts/:id/outcome',
    handler: async (runtime, context) => {
      const body = context.body ?? {};
      if (!runtime.learning || typeof runtime.learning.recordOutcomeForDraft !== 'function') {
        throw new DraftError('学习服务未就绪，请重启 DSH 后再试', 503);
      }
      // kind 只认 sent / unused：写错一个字母不能悄悄当成 sent 记一条假「已发出」。
      if (body.kind !== 'sent' && body.kind !== 'unused') {
        throw new DraftError('kind 必须是 sent 或 unused', 400);
      }
      if (typeof body.finalBody === 'string' && body.finalBody.length > 20_000) {
        throw new DraftError('最终发出文本过长（上限 20000 字）', 400);
      }
      const result = await runtime.learning.recordOutcomeForDraft(context.params.id, {
        kind: body.kind,
        finalBody: body.finalBody,
        source: 'draft_button',
        confidence: 1,
        overwrite: body.overwrite === true,
      });
      afterWrite(runtime, {
        kind: 'draft',
        name: result.item.id,
        ok: true,
        detail: {
          action: 'outcome',
          outcome: result.outcome?.kind ?? null,
          platform: result.item.platform,
          storeId: result.item.storeId,
          length: result.item.body?.length ?? 0,
        },
      });
      return { data: { item: decorateDraft(result.item), outcome: result.outcome, rev: runtime.drafts.rev } };
    },
  },
  /* ── 同步（多端看板）：状态、手动触发、令牌绑定 ───────────────────────────
   * 三条约定值得写死在这里：
   *   1. 令牌**只进不出**：任何响应里都不会回显令牌原文，只有它的 sha256 前 8 位（可逆不了）。
   *   2. 绑定令牌 = 一次明确的写动作（POST，要控制台令牌），解绑时一并清掉派生字段。
   *   3. 没装/没开同步时不是错误：status 照样返回，只是 enabled=false + 一句原因。
   * ─────────────────────────────────────────────────────────────────────── */

  {
    method: 'GET',
    path: '/sync/status',
    handler: async (runtime) => ({ data: syncStatusPayload(runtime) }),
  },
  {
    // 手动「立刻同步一次」：等它跑完再返回，界面点完就能看到结果。
    method: 'POST',
    path: '/sync/now',
    handler: async (runtime) => ({ data: await syncNow(runtime, { force: true }) }),
  },
  {
    // 绑定同步令牌。请求体 `{ token }`（只用来算哈希 + 落盘到令牌文件，从不回显）。
    method: 'POST',
    path: '/identity/token',
    handler: async (runtime, context) => ({ data: await bindSyncToken(runtime, context.body) }),
  },
  {
    method: 'DELETE',
    path: '/identity/token',
    handler: async (runtime) => ({ data: unbindSyncToken(runtime) }),
  },

  {
    method: 'PATCH',
    path: '/drafts/:id',
    handler: async (runtime, context) => {
      const body = context.body ?? {};
      const item = decorateDraft(runtime.drafts.patch(context.params.id, body, { expectedRev: body.expectedRev }));
      afterWrite(runtime, {
        kind: 'draft',
        name: item.id,
        ok: true,
        detail: {
          action: 'updated',
          status: body.status ?? undefined,
          edited: body.body !== undefined ? true : undefined,
        },
      });
      return { data: { item, rev: runtime.drafts.rev } };
    },
  },
  {
    /**
     * 真删一条草稿。
     *
     * 与 PATCH {status:'discarded'} 的区别是**这条记录就没了**，撤销不了 —— 所以界面上
     * 这一下必须点确认，审计里也单独记一条 deleted。
     */
    method: 'DELETE',
    path: '/drafts/:id',
    handler: async (runtime, context) => {
      const item = runtime.drafts.remove(context.params.id);
      if (!item) throw new DraftError(`草稿不存在：${context.params.id}`, 404);
      // 工单上的草稿指针一起清掉：指向一条已经不存在的草稿，比空着更容易误导。
      // 刻意**不动工单状态** —— 删草稿不等于把工单打回未处理，那是另一件事，由人决定。
      if (item.ticketId) {
        try {
          runtime.queue.patch(item.ticketId, { draftId: null });
        } catch (cause) {
          runtime.logger.warn(`清工单 ${item.ticketId} 的草稿指针失败：${cause.message}`);
        }
      }
      afterWrite(runtime, {
        kind: 'draft',
        name: item.id,
        ok: true,
        detail: {
          action: 'deleted',
          platform: item.platform,
          storeId: item.storeId,
          status: item.status,
          ticketId: item.ticketId ?? undefined,
        },
      });
      return {
        data: { deleted: true, id: item.id, ticketId: item.ticketId ?? null, rev: runtime.drafts.rev },
      };
    },
  },
  {
    /**
     * 人工点单条草稿才会走到这里：把文本填进**该草稿所属平台**的回复框，**不发送**。
     *
     * 按 platform 分派到对应适配器 —— 不能写死亚马逊：TikTok 草稿走同一个入口，
     * 但店铺要在 TikTok 渠道里找、回复框要用 TikTok 的选择器填。
     */
    method: 'POST',
    path: '/drafts/:id/fill',
    handler: async (runtime, context) => {
      const item = runtime.drafts.get(context.params.id);
      if (!item) throw new DraftError(`草稿不存在：${context.params.id}`, 404);
      const adapter = runtime.adapters?.[item.platform];
      // 邮箱渠道的草稿落在飞书草稿箱，没有「填回复框」这回事，单独指路。
      if (!adapter || typeof adapter.fillComposer !== 'function') {
        throw new DraftError(
          item.platform === 'lark-mail'
            ? '这条是邮件草稿，请用 /drafts/:id/mail-draft 写进飞书草稿箱'
            : `这条草稿来自「${item.platform}」，该渠道没有可填的回复框`,
          400,
        );
      }
      const stores = await scanChannel(runtime, item.platform, {});
      const store = stores.items.find((entry) => entry.storeId === item.storeId);
      if (!store) {
        throw new PatrolError(
          `找不到店铺 ${item.storeId}（${item.storeName}），请先在紫鸟里确认该店铺还在账号下`,
          404,
        );
      }
      const result = await adapter.fillComposer(store, item.body, { caseId: item.caseId });
      const updated = decorateDraft(runtime.drafts.patch(item.id, { status: 'filled', filledBy: 'manual' }));
      afterWrite(runtime, {
        kind: 'draft',
        name: item.id,
        ok: true,
        detail: { action: 'filled', platform: item.platform, storeId: item.storeId, length: item.body.length },
      });
      return { data: { filled: true, ...result, item: updated } };
    },
  },
  {
    /**
     * 人工点单条邮件草稿才会走到这里：在飞书里建一封**回复草稿**（不发送）。
     *
     * 与亚马逊那条的区别在于草稿落在哪里 —— 邮件草稿进的是飞书草稿箱，人打开飞书就能看到、
     * 改完再自己点发送。巡逻默认不写这一步（批量往别人邮箱里塞草稿需要人点头）。
     */
    method: 'POST',
    path: '/drafts/:id/mail-draft',
    handler: async (runtime, context) => {
      const item = runtime.drafts.get(context.params.id);
      if (!item) throw new DraftError(`草稿不存在：${context.params.id}`, 404);
      if (item.platform !== 'lark-mail') {
        throw new DraftError(`这条草稿来自「${item.platform}」，不是飞书邮件草稿`, 400);
      }
      const adapter = runtime.adapters['lark-mail'];
      const sources = await adapter.listSources();
      const source = sources.find((entry) => entry.storeId === item.storeId);
      if (!source) {
        throw new PatrolError(`找不到邮箱 ${item.storeId}，请确认它还在可访问邮箱列表里`, 404);
      }
      const result = await adapter.createExternalDraft(source, { item: { messageId: item.caseId }, body: item.body });
      const updated = decorateDraft(runtime.drafts.patch(item.id, { status: 'filled', filledBy: 'manual' }));
      afterWrite(runtime, {
        kind: 'draft',
        name: item.id,
        ok: true,
        detail: { action: 'mail-draft', mailbox: item.storeId, length: item.body.length },
      });
      return { data: { created: true, ...result, item: updated } };
    },
  },

  /* ── 每周复盘与回复学习 ────────────────────────────────────────────────
   * 读接口不设防（页面轮询），写接口自动走控制台令牌。
   * 这里只做参数收敛与转发；口径、阈值、压缩全部在 lib/learning.js 里，
   * 保证「复盘口径只有一处」——和 stats 的做法一致。
   * ─────────────────────────────────────────────────────────────────── */

  {
    method: 'GET',
    path: '/learning/status',
    handler: async (runtime) => ({ data: runtime.learning.snapshot() }),
  },
  {
    method: 'GET',
    path: '/learning/report',
    handler: async (runtime, context) => ({
      data: await runtime.learning.getReport(context.query?.get('week') || 'latest'),
    }),
  },
  {
    method: 'GET',
    path: '/learning/profile',
    handler: async (runtime) => ({ data: runtime.learning.getProfile() }),
  },
  {
    method: 'GET',
    path: '/learning/outcomes',
    handler: async (runtime, context) => ({
      data: runtime.learning.listOutcomes({
        days: intOf(context.query?.get('days'), 10, 1, 90),
        signal: context.query?.get('signal') || 'all',
        limit: intOf(context.query?.get('limit'), 50, 1, 100),
      }),
    }),
  },
  {
    // 手动「立即复盘」：等它跑完再返回，页面点完就能看到新报告。
    // 服务层 runWeekly 返回 Report；接口统一再包一层 { report, status }，
    // 与 /learning/report、/learning/compact 的响应风格一致（页面不用两套解析）。
    method: 'POST',
    path: '/learning/run',
    handler: async (runtime, context) => {
      const result = await runtime.learning.runWeekly({
        reason: 'manual',
        windowDays: context.body?.windowDays,
      });
      const report = result && typeof result === 'object' && 'window' in result ? result : result?.report ?? null;
      return { data: { report, status: result?.status ?? runtime.learning.snapshot() } };
    },
  },
  {
    method: 'POST',
    path: '/learning/compact',
    handler: async (runtime) => ({ data: await runtime.learning.compact({ reason: 'manual' }) }),
  },
  {
    // v0.19.0：口吻记忆（从真实发出的回复蒸馏出来的 tone/结构/常用句）。
    method: 'GET',
    path: '/learning/style',
    handler: async (runtime) => ({ data: runtime.learning.getStyle() }),
  },
  {
    // v0.19.0：浏览器复盘进度。跑的时候是实时状态，跑完是落盘的上次摘要。
    method: 'GET',
    path: '/learning/browser/status',
    handler: async (runtime) => ({ data: runtime.learning.browserStatus() }),
  },
  {
    // v0.19.0：按平台 + 时间段打开店铺，只读抓取买家消息与我们实际发出的回复。
    // 这是长请求（8 家店可能几分钟），前端必须用 10 分钟超时；服务端有互斥锁，
    // 同时点两次第二下会 409。响应里不含会话原文 —— 原文只在内存里参与蒸馏。
    method: 'POST',
    path: '/learning/browser/run',
    handler: async (runtime, context) => {
      const body = context.body && typeof context.body === 'object' ? context.body : {};
      return { data: await runtime.learning.runBrowserReview(body) };
    },
  },
  {
    // v0.19.0：取消正在跑的浏览器复盘（当前店铺做完即停，已抓到的仍然会蒸馏）。
    method: 'POST',
    path: '/learning/browser/cancel',
    handler: async (runtime) => ({ data: { cancelled: runtime.learning.cancelBrowserReview() } }),
  },
  {
    // 采纳/停用/启用/忽略候选规则。只动学习记忆，不改任何模板文件。
    method: 'PATCH',
    path: '/learning/rules/:id',
    handler: async (runtime, context) => {
      const result = runtime.learning.updateRule(context.params.id, context.body?.action);
      runtime.audit.append({
        kind: 'learning',
        name: 'rule',
        ok: true,
        detail: {
          ruleId: context.params.id,
          action: context.body?.action ?? null,
          status: result?.rule?.status ?? null,
        },
      });
      return { data: result };
    },
  },
];

/**
 * 从一次请求里推导操作者线索 —— **恒为「无线索」**。
 *
 * 这个函数刻意什么也不看：控制台令牌 x-cs-token 是**每台机器**的控制台令牌，同机所有操作者
 * 共用同一个值；拿它派生 operatorId 会把三个人记成一个人（多端看板的「谁干了多少」直接算错）。
 * 设备级区别本来就有 installation_id 那个字段，不需要 operatorId 再冒充一次。
 *
 * 保留这个函数与 runtime.operator 的注入，是为了不拆掉既有的调用链（operatorOf 也不读它了）——
 * 真正的身份只看 settings.sync.tokenHash。
 * @param {{req?: object}|undefined} [_info] - 请求信息（不再使用）。
 * @returns {{operatorId: null, operatorKind: 'unbound'}} 恒定的「无线索」。
 */
function routeHints(_info) {
  return { operatorId: null, operatorKind: 'unbound' };
}
/**
 * 接口路由。
 * @param {object} runtime - 运行时状态。
 * @param {string} method - HTTP 方法。
 * @param {string} routePath - 已剥掉前缀与 `/api` 的路径。
 * @param {{body?: unknown, query?: URLSearchParams}} info - 请求信息。
 * @returns {Promise<{status?: number, body?: unknown}|undefined>} 响应或 undefined（404）。
 */
async function route(runtime, method, routePath, info) {
  const matched = matchRoute(method, routePath);
  if (!matched) return undefined;
  // 兼容位的「身份线索」：**恒为无线索**（见 routeHints 的说明，设备令牌不能冒充操作者）。
  // 保留注入与 finally 清理，是为了不拆既有调用链；operatorOf 已经不读它，
  // 身份只认 settings.sync.tokenHash。
  //
  // 仍然用完就撤：它是「这次请求」的属性，不是运行时属性；留着会让宿主自己后台跑的
  // 巡逻也被挂上一份来路不明的上下文。
  const hints = routeHints(info);
  runtime.operator = hints;
  try {
    const result = await matched.route.handler(runtime, {
      params: matched.params,
      query: info?.query,
      body: info?.body,
      req: info?.req,
    });
    if (!result) return undefined;
    return { status: result.status ?? 200, body: { ok: true, data: result.data ?? null } };
  } finally {
    runtime.operator = null;
  }
}

/**
 * 健康检查里的同步摘要。
 *
 * 与 /sync/status 刻意分开：体检页一次拉几十个字段，不该顺带把发件箱的明细、
 * 身份信息、令牌文件路径都带上。这里只回答四个问题：开没开、配没配齐、连没连上、上次成功。
 * @param {object} runtime - 运行时状态。
 * @returns {{enabled: boolean, configured: boolean, baseUrl: string|null, pending: number, lastSuccessAt: string|null, lastError: string|null}} 摘要。
 */
function syncHealthPayload(runtime) {
  const settings = runtime.settings?.sync ?? {};
  const credential = readCredential(runtime.syncFiles);
  let pending = 0;
  try {
    pending = runtime.syncStore?.status?.().pending ?? 0;
  } catch {
    pending = 0;
  }
  return {
    enabled: settings.enabled === true,
    configured: settings.enabled === true && Boolean(settings.baseUrl) && Boolean(credential || settings.tokenHash),
    baseUrl: settings.baseUrl || null,
    pending,
    lastSuccessAt: settings.lastSuccessAt,
    lastError: settings.lastError,
  };
}
/**
 * 健康检查里的学习摘要。
 *
 * 与 /learning/status 分开：体检页只回答「开没开、上次/下次、记忆体多大、规则多少、有没有错」。
 * 学习服务缺失时也要返回一个完整形状（旧数据目录热切换的瞬间可能还没建好），
 * 不能因为少一个服务让整页体检打不开。
 * @param {object} runtime - 运行时状态。
 * @returns {object} 摘要。
 */
function learningHealthPayload(runtime) {
  const empty = {
    enabled: false,
    running: false,
    lastWeeklyAt: null,
    nextWeeklyAt: null,
    memoryBytes: 0,
    activeRules: 0,
    candidates: 0,
    lastError: null,
  };
  try {
    const snapshot = runtime.learning?.snapshot?.();
    if (!snapshot || typeof snapshot !== 'object') return empty;
    return {
      enabled: snapshot.enabled === true,
      running: snapshot.running === true,
      lastWeeklyAt: snapshot.lastWeeklyAt ?? null,
      nextWeeklyAt: snapshot.nextWeeklyAt ?? null,
      memoryBytes: Number.isFinite(snapshot.memory?.bytes) ? snapshot.memory.bytes : 0,
      activeRules: Number.isFinite(snapshot.memory?.rules?.active) ? snapshot.memory.rules.active : 0,
      candidates: Number.isFinite(snapshot.memory?.rules?.candidate) ? snapshot.memory.rules.candidate : 0,
      // v0.19.0：口吻记忆与浏览器复盘（体检页要能看出「记忆体多大、上次抓了多少」）。
      styleBytes: Number.isFinite(snapshot.style?.bytes) ? snapshot.style.bytes : 0,
      styleReplies: Number.isFinite(snapshot.style?.replies) ? snapshot.style.replies : 0,
      browserReview: {
        enabled: snapshot.browser?.enabled === true,
        running: snapshot.browser?.running === true,
        lastRunAt: snapshot.browser?.lastRun?.finishedAt ?? null,
        lastRunCases: Number.isFinite(snapshot.browser?.lastRun?.totals?.conversations)
          ? snapshot.browser.lastRun.totals.conversations
          : 0,
        lastRunOutcomes: Number.isFinite(snapshot.browser?.lastRun?.learn?.outcomes?.recorded)
          ? snapshot.browser.lastRun.learn.outcomes.recorded
          : 0,
      },
      deepDraftMode: snapshot.deepDraft?.mode ?? 'off',
      llmAvailable: snapshot.deepDraft?.available === true,
      lastError: snapshot.lastError ?? null,
    };
  } catch {
    return empty;
  }
}

/**
 * 组装健康检查数据。
 * @param {object} runtime - 运行时状态。
 * @returns {Promise<object>} 健康数据。
 */
async function buildHealth(runtime) {
  const detection = await detect(runtime, {});
  const has = (key) => Boolean(runtime.ctx.get?.(key));
  return {
    ok: true,
    plugin: { id: name, version: VERSION, prefix: runtime.prefix, assetsDir: runtime.assetsDir },
    profile: runtime.profile.name,
    // env = 宿主注入了 DSH_PROFILE；path = 从插件安装路径 <.../profiles/<name>/> 推出；
    // default = 两者都没有（桌面应用的 link 安装就是这种情况）。
    profileSource: runtime.profile.source,
    dataDir: runtime.dataDir,
    settingsFile: runtime.file,
    timezone: runtime.settings.timezone,
    locale: runtime.settings.locale,
    boot: runtime.boot,
    runtime: {
      node: process.version,
      // 宿主自己注入的 DSH 版本（例如 0.2.0-rc.2），插件版本见 plugin.version。
      dshVersion: process.env.DSH_CLIENT_VERSION ?? null,
      platform: process.platform,
      arch: process.arch,
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - runtime.startedAt) / 1000),
      services: {
        webServer: has('webServer'),
        subprocess: has('subprocess'),
        llm: has('llm'),
        tools: has('tools'),
        timer: has('timer'),
        storage: has('storage'),
      },
    },
    clis: detection.clis,
    checkedAt: detection.checkedAt,
    store: {
      queueFile: runtime.queue.file,
      queueTotal: runtime.queue.counts().total,
      queueRev: runtime.queue.rev,
      auditDir: runtime.audit.dir,
      auditDays: runtime.audit.listDays().length,
      draftsFile: runtime.drafts.file,
      draftsTotal: runtime.drafts.counts().total,
    },
    patrol: {
      running: runtime.patrol.snapshot().running,
      defaults: runtime.settings.patrol,
      channels: channelList(runtime).map((channel) => channel.id),
    },
    // 渠道校准状态：适配器自己声明 verified=false + calibrationNote 时在这里露出来
    // （沃尔玛目前就是：入口/行/回复框实测过，列表容器与消息元素还没校准）。
    // 这件事要能在体检页看到，而不是等巡逻失败才被发现。
    channelCalibration: Object.fromEntries(
      Object.values(runtime.adapters ?? {})
        .filter((adapter) => adapter.verified === false || adapter.calibrationNote)
        .map((adapter) => [
          adapter.id,
          { verified: adapter.verified !== false, note: adapter.calibrationNote ?? null },
        ]),
    ),
    autoPatrol: runtime.autoPatrol?.snapshot?.() ?? null,
    // 学习（每周复盘）摘要：开没开、上次/下次、记忆体大小、规则数、最近错误。
    learning: learningHealthPayload(runtime),
    // 同步（多端看板）状态。**只放非敏感字段**：令牌连哈希都不给全，只给 8 位前缀。
    // 体检页要一眼看出「同步开没开、连没连上、上次成功是什么时候」，而不是点进设置页去猜。
    sync: syncHealthPayload(runtime),
  };
}

/**
 * 探测两个 CLI 及其版本（带缓存）。
 * @param {object} runtime - 运行时状态。
 * @param {{force?: boolean}} [options] - 是否强制刷新。
 * @returns {Promise<{clis: Record<string, object>, checkedAt: string}>} 探测结果。
 */
async function detect(runtime, options = {}) {
  const force = options.force === true;
  const cached = runtime.detection;
  if (!force && cached && Date.now() - cached.at < DETECT_TTL_MS) return cached.value;

  const clis = {};
  for (const key of Object.keys(CLI_DEFS)) {
    const enabled = runtime.settings.cliEnabled?.[key] !== false;
    const located = await locateCli(runtime.ctx, key, runtime.settings);
    const entry = { ...located, enabled, version: null, error: null, fixCommand: null };
    // 被禁用的 CLI 一律不调用（连 --version 都不跑）：这是用户的选择，不是故障，
    // 所以既不报错、也不算「未找到」—— 界面上只画成「已禁用」。
    if (!enabled) {
      clis[key] = entry;
      continue;
    }
    if (!located.found || !located.path) {
      entry.error = {
        kind: 'missing',
        type: null,
        subtype: null,
        message: `未找到 ${located.label}`,
        hint: `安装：${located.install}`,
        fixCommand: located.install,
        raw: null,
      };
      entry.fixCommand = located.install;
      clis[key] = entry;
      continue;
    }
    const result = await runCli(runtime.ctx, {
      name: key,
      cli: located.path,
      args: [...located.args, '--version'],
      cwd: runtime.dataDir,
      timeoutMs: 20_000,
      env: cliEnv([path.dirname(located.path)]),
      // 每次 CLI 调用都留痕：统计页的「运行组」就是靠这些事件算出来的。
      onResult: (outcome) => {
        runtime.audit.append({
          kind: 'cli',
          name: key,
          ok: outcome.ok,
          code: outcome.code,
          durationMs: outcome.durationMs,
          errorKind: outcome.error?.kind ?? null,
          detail: { args: ['--version'], via: located.via },
        });
      },
    });
    if (result.ok) {
      entry.version = firstLine(result.stdout) || firstLine(result.stderr) || 'unknown';
    } else {
      entry.error = result.error;
      entry.fixCommand = result.error?.fixCommand ?? null;
    }
    clis[key] = entry;
  }

  const allOk = Object.values(clis).every(
    (entry) => entry.enabled === false || (entry.found && !entry.error),
  );
  runtime.audit.append({
    kind: 'detect',
    name: 'detect',
    ok: allOk,
    detail: {
      clis: Object.fromEntries(
        Object.entries(clis).map(([key, value]) => [
          key,
          {
            enabled: value.enabled !== false,
            found: value.found,
            ok: !value.error,
            // 只留版本号，不留 CLI 的整行输出 —— 审计里只放元数据。
            version: /(\d+\.\d+(?:\.\d+)?)/.exec(value.version ?? '')?.[1] ?? null,
          },
        ]),
      ),
    },
  });
  runtime.stats?.invalidate();

  const value = { clis, checkedAt: new Date().toISOString() };
  runtime.detection = { at: Date.now(), value };
  return value;
}

/**
 * 把 source 递归并入 target，**保持嵌套对象与数组的同一性**。
 *
 * 为什么要这么绕：CLI 客户端在构造时捕获 settings 对象，两个适配器还捕获了
 * `settings.patrol` 这类子对象。直接 `runtime.settings = merged` 会让这些引用
 * 永远停在旧值上，改动只有重启才生效。就地深合并后，捕获的引用依然指向同一批对象。
 * @param {object} target - 目标对象（就地修改）。
 * @param {object} source - 来源对象。
 * @returns {void}
 */
function mergeInPlace(target, source) {
  for (const [key, value] of Object.entries(source ?? {})) {
    const current = target[key];
    if (Array.isArray(value)) {
      if (Array.isArray(current)) {
        current.length = 0;
        current.push(...value);
      } else {
        target[key] = [...value];
      }
      continue;
    }
    if (value && typeof value === 'object' && current && typeof current === 'object' && !Array.isArray(current)) {
      mergeInPlace(current, value);
      continue;
    }
    target[key] = value;
  }
}

/**
 * 合并定时巡检设置。
 *
 * 结构是「全局默认计划（enabled / times）+ 每个平台一份（channels[渠道 id]）」。
 * 前两个字段按普通部分提交合并；channels 必须**逐个平台**并 ——
 * 对象展开只会整块替换，保存亚马逊那一份就会把 TikTok 的抹掉。
 * 某个平台传 null = 删掉它自己那份（退回全局默认）。
 * @param {object} current - 现有的 autoPatrol。
 * @param {unknown} patch - 客户端提交的补丁。
 * @returns {{enabled: unknown, times: unknown, channels: object}} 合并结果。
 */
function mergeAutoPlans(current, patch) {
  const base = current && typeof current === 'object' ? current : {};
  const next = patch && typeof patch === 'object' ? patch : {};
  const channels = {
    ...(base.channels && typeof base.channels === 'object' ? base.channels : {}),
  };
  const patchChannels =
    next.channels && typeof next.channels === 'object' ? next.channels : {};
  for (const [id, plan] of Object.entries(patchChannels)) {
    if (plan === null) {
      delete channels[id];
      continue;
    }
    if (!plan || typeof plan !== 'object') continue;
    channels[id] = { ...(channels[id] ?? {}), ...plan };
  }
  return {
    enabled: next.enabled === undefined ? base.enabled : next.enabled,
    times: next.times === undefined ? base.times : next.times,
    channels,
  };
}

/**
 * 合并 settings.patrol：普通字段浅合并，`storeScope` 按渠道逐个并。
 *
 * 为什么不能整块展开：patrol 本身是第二层对象，原本的 `{...旧, ...新}` 已经能保住
 * maxStores 之类的字段；但 v0.20.0 新增的 `storeScope` 是**第三层映射**
 * （渠道 id → 目标清单），对象展开会整块替换 —— 在 TikTok 那一块保存范围，会把
 * 亚马逊/沃尔玛已经配好的范围一起抹掉。这类「第二层映射被整块替换」的坑在
 * channelEnabled、autoPatrol.channels 上都踩过，所以这里按渠道逐键并。
 *
 * 渠道值给 `[]` = **清除该渠道的固定范围，回到全部**：从表里把这个键删掉，而不是写一个
 * 空数组 —— 否则设置文件里会留下一张「什么都没限定」的空表，读文件的人会以为它有含义。
 * 非数组的值当作**没提交**（保留现状）：手滑/脚本传错不该悄悄清掉已经配好的范围。
 * 条目本身复用 settings 层的 normalizeStoreScopes（trim / 大小写不敏感去重 / 上限），
 * 保证「合并结果」与「落盘后再读出来」是同一套口径。
 * @param {object} current - 当前 settings.patrol。
 * @param {unknown} patch - 客户端提交的 patrol 补丁。
 * @returns {Record<string, unknown>} 合并结果（未规范化，交给 normalizeSettings 收敛）。
 */
export function mergePatrolSettings(current, patch) {
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const incoming = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const merged = { ...base, ...incoming };
  // 基线先拷一份：不改调用方传进来的对象（runtime.settings.patrol 正被适配器长期持有）。
  const scope = {
    ...(base.storeScope && typeof base.storeScope === 'object' && !Array.isArray(base.storeScope)
      ? base.storeScope
      : {}),
  };
  if (
    incoming.storeScope &&
    typeof incoming.storeScope === 'object' &&
    !Array.isArray(incoming.storeScope)
  ) {
    for (const [rawId, value] of Object.entries(incoming.storeScope)) {
      const id = String(rawId).trim();
      // 空渠道 id 没有意义；非数组值保持现状（见上面的注释）。
      if (!id || !Array.isArray(value)) continue;
      const targets = normalizeStoreScopes({ [id]: value })[id] ?? [];
      if (targets.length === 0) delete scope[id];
      else scope[id] = targets;
    }
  }
  merged.storeScope = scope;
  return merged;
}

/**
 * 把内存里那份「平台 → 计划」对齐到刚落盘的版本。
 *
 * mergeInPlace 只做「加 / 改」，**不会删** —— 而删掉一份计划（`{ channels: { x: null } }`）
 * 是接口支持的：文件里已经没有了，内存里那份却还在，调度器读的正是内存，
 * 于是「删掉了却还在跑」。所以这里按名字补一次删除。
 * @param {object} current - 内存里的 autoPatrol（就地修改）。
 * @param {object} next - 刚落盘的 autoPatrol。
 * @returns {void}
 */
function syncAutoChannels(current, next) {
  const target = current && typeof current === 'object' ? current.channels : null;
  if (!target || typeof target !== 'object') return;
  const keep = new Set(Object.keys((next && next.channels) || {}));
  for (const key of Object.keys(target)) {
    if (!keep.has(key)) delete target[key];
  }
}

/**
 * 把内存里那份「渠道 → 固定操作范围」对齐到刚落盘的版本。
 *
 * 和 syncAutoChannels 是同一个原因：mergeInPlace 只做「加 / 改」，**不会删**。而
 * `POST /settings { patrol: { storeScope: { tiktok: [] } } }` 是接口支持的「清除该渠道范围」：
 * 文件里已经没有这个键了，内存里那份却还在 —— GET /settings 读的是内存、channelList 读的也是
 * 内存、巡逻读的还是内存，于是「设置页显示已清除、巡逻仍然只跑那几家」，直到重启 DSH 才好。
 * @param {unknown} current - 内存里的 storeScope（就地修改）。
 * @param {unknown} next - 刚落盘（已规范化）的 storeScope。
 * @returns {void}
 */
function syncStoreScopes(current, next) {
  if (!current || typeof current !== 'object') return;
  const keep = next && typeof next === 'object' ? next : {};
  for (const id of Object.keys(current)) {
    if (!Object.prototype.hasOwnProperty.call(keep, id)) delete current[id];
  }
}

/**
 * 只有服务端能写的 sync 字段 —— **不接受客户端提交**。
 *
 * tokenHash / fingerprint：身份的真相源。如果 POST /settings 能写它，任何人只要知道一个 tokenHash
 *   就能把审计与同步事件的 operatorId 伪造成别人的；而 tokenHash 本来就是由令牌算出来的，
 *   写它等于绕开了「必须真的持有令牌」这道门。只经 POST /identity/token 与 DELETE /identity/token 改。
 * supportAgentId / label：客服账号绑定与设备昵称。跟着令牌一起变（绑定时带过来），单独改它只会
 *   得到「界面写着 A、令牌其实是 B」这种对不上的状态。
 * installationId：安装实例 id，由服务端在第一次绑定令牌时**生成**；客户端提交一个来路不明的 UUID
 *   等于冒充另一台设备，会把两台机器的数据算到一起。
 */
export const SYNC_SERVER_OWNED = Object.freeze([
  'tokenHash',
  'fingerprint',
  'supportAgentId',
  'label',
  'installationId',
]);

/** 客户端**可以**通过 POST /settings 改的 sync 字段（白名单）。 */
const SYNC_CLIENT_FIELDS = Object.freeze(['enabled', 'baseUrl', 'credentialFile', 'lastError']);

/**
 * 合并 settings.sync：逐键并，遇到「服务端专属」与「不认识」的键一律忽略。
 *
 * 为什么必须逐键并：applySettings 对顶层字段是 `{...runtime.settings, ...patch}`，对 sync 这种
 * 整个对象一起提交的字段来说是**整块替换** —— 设置页只提交 `{ sync: { baseUrl } }` 就会把
 * tokenHash / installationId 一起抹掉，表现为「填完平台地址，令牌就变未绑定」。
 * 与 patrol / cliPaths / cliArgs 的道理完全一样，只是这里多了一条「有些键根本不该被客户端写」。
 *
 * 类型不合法的值（例如 enabled 传字符串）也**忽略**：保留旧值，而不是把它清成默认值 ——
 * 清空是「用户要求的改变」，而一个手滑/脚本传错不该悄悄改变身份或开关状态。
 * @param {object} current - 当前规范化后的 settings.sync。
 * @param {unknown} patch - 客户端提交的 sync 补丁。
 * @returns {Record<string, unknown>} 合并后的 sync（未规范化，交给 normalizeSettings 收敛）。
 */
export function mergeSyncSettings(current, patch) {
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const incoming = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const merged = { ...base };
  for (const field of SYNC_CLIENT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(incoming, field)) continue;
    const value = incoming[field];
    if (field === 'enabled') {
      if (typeof value === 'boolean') merged.enabled = value;
      continue;
    }
    // baseUrl 给空串是**有意**的（= 清掉平台地址），其余字符串按原样交下去（由 normalizeBaseUrl 收敛）。
    if (value === null) {
      merged[field] = null;
      continue;
    }
    if (typeof value === 'string') merged[field] = value;
  }
  // 服务端专属字段原样保留（即使补丁里带了也不认）。
  for (const field of SYNC_SERVER_OWNED) {
    if (Object.prototype.hasOwnProperty.call(base, field)) merged[field] = base[field];
    else merged[field] = null;
  }
  return merged;
}

/**
 * 保存设置，并在数据目录变化时热切换。
 * @param {object} runtime - 运行时状态。
 * @param {unknown} body - 客户端提交的设置补丁。
 * @returns {object} 保存后的结果。
 */
/**
 * 合并渠道级开关：已有状态 + 本次补丁，再把老字段 mailEnabled 翻译进来。
 *
 * 抽出来是因为「整块替换 vs 逐个并」这件事踩过一次（autoPatrol.channels 当初就是整块替换，
 * 保存亚马逊那一份会把 TikTok 的抹掉）。渠道开关是同一类结构，必须逐个并。
 * @param {object} current - 当前设置（含已规范化的 channelEnabled）。
 * @param {object} patch - 客户端提交的补丁。
 * @returns {Record<string, boolean>} 合并后的渠道开关表。
 */
export function mergedChannelEnabled(current, patch) {
  const incoming = patch?.channelEnabled && typeof patch.channelEnabled === 'object' && !Array.isArray(patch.channelEnabled)
    ? patch.channelEnabled
    : {};
  const merged = {
    ...(current?.channelEnabled && typeof current.channelEnabled === 'object' ? current.channelEnabled : {}),
    ...incoming,
  };
  // 老字段：飞书邮箱渠道的开关以前只有 mailEnabled 这一个入口（设置页那个复选框）。
  // 显式提交了它就按它算，否则保持 channelEnabled 里的值。
  if (patch?.mailEnabled !== undefined) merged[MAIL_CHANNEL_ID] = Boolean(patch.mailEnabled);
  return merged;
}

/**
 * 合并 settings.learning：部分提交时保留旧的窗口/时刻/权重。
 *
 * 与 autoPatrol.channels 同理，schedule 是第二层对象，直接展开补丁会把整块 schedule
 * 抹掉 —— 设置页只改一个 windowsDays 时不能让周几/时刻回到默认。
 * @param {object} current - 当前 settings.learning。
 * @param {unknown} patch - 客户端提交的 learning 补丁。
 * @returns {Record<string, unknown>} 合并结果（未规范化，交给 normalizeLearning）。
 */
export function mergeLearningSettings(current, patch) {
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const incoming = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const merged = { ...base, ...incoming };
  // schedule 只在补丁真的带了对象时才逐键并；否则保留当前值。
  if (incoming.schedule && typeof incoming.schedule === 'object' && !Array.isArray(incoming.schedule)) {
    merged.schedule = {
      ...(base.schedule && typeof base.schedule === 'object' ? base.schedule : {}),
      ...incoming.schedule,
    };
  }
  // v0.19.0：browserReview 也是第二层对象（平台列表/每店条数/两个学习开关）。
  // 设置页只改一个开关时不能把平台列表抹掉，所以逐键并。
  if (incoming.browserReview && typeof incoming.browserReview === 'object' && !Array.isArray(incoming.browserReview)) {
    merged.browserReview = {
      ...(base.browserReview && typeof base.browserReview === 'object' ? base.browserReview : {}),
      ...incoming.browserReview,
    };
  }
  return merged;
}

function applySettings(runtime, body) {
  const patch = body && typeof body === 'object' ? body : {};
  const merged = normalizeSettings({
    ...runtime.settings,
    ...patch,
    cliPaths: {
      ...runtime.settings.cliPaths,
      ...(patch.cliPaths && typeof patch.cliPaths === 'object' ? patch.cliPaths : {}),
    },
    cliArgs: {
      ...runtime.settings.cliArgs,
      ...(patch.cliArgs && typeof patch.cliArgs === 'object' ? patch.cliArgs : {}),
    },
    // 同理：只切一个 CLI 的开关时，不能把另一个的状态抹掉。
    cliEnabled: {
      ...runtime.settings.cliEnabled,
      ...(patch.cliEnabled && typeof patch.cliEnabled === 'object' ? patch.cliEnabled : {}),
    },
    // 渠道级开关（巡逻页每一行那枚开关）也是**按渠道 id 的第二层映射**：对象展开会整块替换，
    // 只切一个渠道不能把别的渠道的状态抹掉，所以逐个渠道并。
    //
    // 老的 mailEnabled 仍然认：旧前端（或旧标签页）提交的还是它 —— 不翻译的话，
    // 因为 channelEnabled['lark-mail'] 这时多半已经有值，那个复选框会「点了没反应」。
    channelEnabled: mergedChannelEnabled(runtime.settings, patch),
    // patrol 也是「部分提交」：界面上只改一个开关时，不能把其它巡逻参数抹掉。
    // 其中 storeScope 是**第三层映射**（渠道 id → 目标清单），对象展开会整块替换，
    // 只保存 TikTok 的范围就会把别的渠道范围抹掉 —— 所以交给 mergePatrolSettings 逐渠道并。
    patrol: mergePatrolSettings(runtime.settings.patrol, patch.patrol),
    // 定时巡检同理：只改一个字段时，别把开关和时刻表一起抹掉；
    // 而 channels 是**按平台 id 的第二层映射**，对象展开只会整块替换 ——
    // 保存亚马逊那一份会把 TikTok 的抹掉，所以必须逐个平台并。
    autoPatrol: mergeAutoPlans(runtime.settings.autoPatrol, patch.autoPatrol),
    // 每周复盘/学习也是部分提交：窗口、时刻、权重、applyMode 分开改时不能互相抹掉。
    learning: mergeLearningSettings(runtime.settings.learning, patch.learning),
    // 同步配置也是「部分提交」，而且**有些键根本不该由客户端写**（见 mergeSyncSettings）：
    // 整块替换会让设置页只填一个平台地址就把令牌绑定抹掉；
    // 允许写 tokenHash / installationId 又能让人伪造身份。两条都在 mergeSyncSettings 里守住。
    sync: mergeSyncSettings(runtime.settings.sync, patch.sync),
  });

  saveSettings(runtime.file, merged);
  const previousDataDir = runtime.dataDir;
  // 就地合并而不是整体替换 `runtime.settings = merged`：CLI 客户端和两个适配器在构造时
  // 就捕获了这个对象（或其子对象），整体替换会让它们一直读旧值 —— 表现为
  //「设置页保存成功、运行中的实例却还用旧 profile」，只能靠重启救。
  mergeInPlace(runtime.settings, merged);
  syncAutoChannels(runtime.settings.autoPatrol, merged.autoPatrol);
  // mergeInPlace 不会删键：`[]` 清除某个渠道范围后要单独补删，否则内存里还留着旧范围。
  syncStoreScopes(runtime.settings.patrol?.storeScope, merged.patrol.storeScope);
  // 定位结果里带着 cliArgs/cliPaths，设置变了必须让它失效，否则仍然用旧参数调 CLI。
  runtime.ziniao?.invalidate?.();
  runtime.lark?.invalidate?.();
  // 扫描结果里带着「这个渠道有没有开」「有哪些邮箱/店铺」，设置一变就得重扫。
  runtime.sourceCache = {};
  runtime.dataDir = merged.dataDir ? path.resolve(merged.dataDir) : path.dirname(runtime.file);
  runtime.detection = null;

  let moved = false;
  if (runtime.dataDir !== previousDataDir) {
    runtime.boot = ensureDataDir(runtime.dataDir, runtime.seedDir);
    // 数据目录换了，三个存储必须一起换 —— 否则会出现「设置页显示新目录、
    // 工单其实还写在老目录」这种最难排查的错。心跳也要一起换：它握着旧的 patrol
    // 与旧的状态文件，不换就会出现「往老目录写防抖状态」。
    runtime.autoPatrol?.stop?.();
    // 学习层握着旧数据目录的 profile/state 路径，必须一起停再重建。
    runtime.learning?.stop?.();
    // 同步层也要一起停：它握着旧数据目录的 outbox/凭据路径，不停会出现
    //「设置页显示新目录、同步还往老目录的 outbox 里写」。
    runtime.sync?.stop?.();
    Object.assign(runtime, createStores(runtime, runtime.logger));
    try {
      runtime.sync = createSync(runtime);
      runtime.sync?.start?.();
    } catch (cause) {
      runtime.sync = null;
      runtime.logger.warn('同步层重建失败：', cause instanceof Error ? cause.message : cause);
    }
    runtime.autoPatrol?.start?.();
    runtime.learning?.start?.();
    moved = true;
  } else {
    runtime.audit.configure({
      timezone: merged.timezone,
      retentionDays: merged.retention.auditDays,
    });
  }
  // 设置改完立刻判一次：刚打开开关、或刚把时间窗调到现在，不用干等下一分钟的心跳。
  runtime.autoPatrol?.tick?.();
  // 学习开关/窗口刚改完也立刻判一次；手动关掉时不会跑（tick 自己看 enabled）。
  runtime.learning?.tick?.();

  runtime.audit.append({
    kind: 'settings',
    name: 'settings',
    ok: true,
    detail: {
      changed: Object.keys(patch),
      dataDirChanged: moved,
      timezone: merged.timezone,
      slaHours: merged.sla.defaultHours,
      auditDays: merged.retention.auditDays,
      learningEnabled: merged.learning.enabled,
      learningApplyMode: merged.learning.applyMode,
      learningWindowDays: merged.learning.windowDays,
      // v0.19.0：浏览器复盘 / 深写档位（只记档位，不记任何会话内容）。
      browserReviewEnabled: merged.learning.browserReview.enabled,
      browserReviewPlatforms: merged.learning.browserReview.platforms,
      deepDraftMode: merged.learning.deepDraftMode,
      reasoningEnabled: merged.learning.reasoningEnabled,
    },
  });
  runtime.stats.invalidate();
  runtime.logger.info(`设置已保存（dataDir=${runtime.dataDir}${moved ? '，已热切换' : ''}）`);
  return {
    file: runtime.file,
    dataDir: runtime.dataDir,
    settings: runtime.settings,
    dataDirChanged: moved,
  };
}
