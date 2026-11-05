/**
 * 设置与数据目录的读写。
 *
 * 设置刻意不放在 cordis.patch.yml 的 `config:` 里：那样每台机器都要改 YAML，
 * 与「同一个包在任何 DSH 上都能装」冲突，也没法在界面上点击修改。
 *
 * @module dsh-customer-service-plugin/lib/settings
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatClock, normalizeChannelPlans, normalizeTimes, parseClock } from './auto-patrol.js';
import { defaultDataDir } from './paths.js';

/**
 * 默认平台地址（客服用量上报的目标）。
 *
 * 这套插件是给「一机一人」的客服工位用的，平台后台固定是同一个 —— 每台机器都手填一遍地址
 * 既没必要，也一定会有人填错（填成客户扫码站 qr.yanosaku.com，写入会被 404 拒绝）。
 * 所以出厂就把地址填好；换账号/自建站时用环境变量 `DSH_CS_SYNC_URL` 覆盖，不用改代码。
 * @type {string}
 */
export const DEFAULT_SYNC_BASE_URL = (() => {
  const raw = typeof process.env.DSH_CS_SYNC_URL === 'string' ? process.env.DSH_CS_SYNC_URL.trim() : '';
  return normalizeBaseUrl(raw) || 'https://qr-admin.yanosaku.com';
})();

/**
 * 历史默认地址：曾经是出厂值，现在统一迁到 DEFAULT_SYNC_BASE_URL。
 *
 * 已经绑定过的机器，settings.json 里存的是**旧默认值** —— 只改常量不会让它们跟着走（地址是
 * 持久化字段，不是每次读默认）。所以归一化时把「恰好等于旧默认」视为没配过、落到新默认；
 * 用户自己填过的其它地址（哪怕也是旧域名）仍然保留，不擅自改写。
 * @type {ReadonlyArray<string>}
 */
export const LEGACY_SYNC_BASE_URLS = Object.freeze(['https://yanosaku-admin.pages.dev']);

/** 出厂默认设置。 */
export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  dataDir: null,
  cliPaths: { ziniao: null, lark: null },
  cliArgs: { ziniao: [], lark: [] },
  // 逐个 CLI 的总开关，默认都启用。关掉之后插件**不再调用**它，依赖它的渠道也不参与
  // 巡逻 —— 这是「这台机器上没有 / 不想用这个 CLI」的表达方式，不是故障，所以不报错、
  // 不进顶部的「需要处理」告警。
  cliEnabled: { ziniao: true, lark: true },
  // 要巡逻的飞书邮箱地址（显式列表）。飞书的邮箱接口在 bot 身份下不接受 `me`，
  // 没法自动枚举，所以必须写在这里；空数组 = 不巡逻任何邮箱。
  mailboxes: [],
  // 飞书邮箱渠道总开关（**老名字**，v0.13.0 起由 channelEnabled 统一管，这里只作兼容别名）。
  // 邮箱是「别人的地盘」：先把飞书CLI 接好（路径 + 附加参数 profile），再手动打开这里。
  // 关闭时该渠道完全不参与巡逻，扫描只回报「未启用」，不当成错误。
  mailEnabled: false,
  // **渠道级开关**：巡逻页每个平台块右边那枚开关写的就是这里。
  //
  // 刻意是**稀疏表**：只存用户显式改过的渠道。没写进来的渠道走适配器自己声明的默认值
  //（店铺类渠道默认开、飞书邮箱默认关）—— 把默认值也写进文件的话，将来改默认值就对
  // 老用户失效了，而且「没设过」和「显式设成默认值」这两种状态会被抹平。
  //
  // 键名就是渠道 id（与 autoPatrol.channels 同一约定）：设置层**不认识**渠道表，
  // 认不出的键留着不生效也不会带坏别的渠道；渠道被删掉时它只是不再被读到。
  channelEnabled: {},
  timezone: 'Asia/Shanghai',
  locale: 'zh-CN',
  sla: { defaultHours: 24 },
  retention: { auditDays: 30 },
  // 同步（多端看板）配置。**默认关闭**：不同步任何东西，直到用户显式打开。
  //
  // 只放「用户能配的」和「要持久化的证据」这几项；同步器的运行态
  //（上次尝试/下次重试/连续失败/被停用原因）不在这里 —— 它归 lib/sync.js 自己的状态文件。
  // 把运行态混进设置文件，会出现「在设置页保存一次设置，顺手把同步器的退避进程冲掉」。
  //
  // tokenHash / fingerprint 是**只读派生值**（由令牌文件算出来），不是给界面写的；
  // 令牌本身也不在设置里，见 normalizeSync 的注释。
  sync: {
    enabled: false,
    // 预填平台地址：绑定令牌时只需粘贴令牌，不用再抄地址（见 DEFAULT_SYNC_BASE_URL）。
    baseUrl: DEFAULT_SYNC_BASE_URL,
    credentialFile: null,
    installationId: null,
    supportAgentId: null,
    label: null,
    tokenHash: null,
    fingerprint: null,
    lastSuccessAt: null,
    lastError: null,
  },
  patrol: {
    maxStores: 0,
    maxPerStore: 50,
    closeAfter: false,
    // 空数组 = 全部已注册渠道（亚马逊店铺 + 飞书公共邮箱）。
    channels: [],
    // 默认不往别人邮箱里写草稿：批量把草稿塞进公共邮箱是「写别人的地方」，要人点头。
    writeMailDrafts: false,
    // 渠道固定操作范围（v0.20.0）：`{ 渠道 id: [目标 id / 店铺名, ...] }`，该渠道只巡逻列出的目标。
    //
    // 出厂是空表 = 不限定（与加这个能力之前完全一致）；某个渠道的数组为空同样表示「全部」。
    // 为保持文件干净，规范化后值为空的渠道键会被丢掉 —— 见 normalizeStoreScopes。
    storeScope: {},
    // 刻意**没有** headless 与 autoFillAmazon 两个键：
    //   1. 紫鸟浏览器永远可见地打开 —— 回复要直接填进这个窗口给人核对，无头等于白填；
    //   2. 「把草稿填进回复框」是默认行为，不再是可关的开关（见 lib/patrol.js 的 PATROL_DEFAULTS）。
    // 老 settings.json 里残留的这两个键会被 normalizeSettings 直接丢弃。
  },
  // 定时巡检。**默认关闭**：它会自己打开店铺浏览器做完整巡逻，这件事必须由人显式打开。
  //
  // 结构是「全局默认计划 + 每个平台一份自己的计划」：
  //   enabled / times        —— 全局默认计划。从旧版（一张全局时刻表）原样继承，
  //                             没有单独设置过的平台沿用它，这样升级不会悄悄改变行为。
  //   channels[平台 id]      —— 这个平台自己的计划：开关 + 时刻表 + 只巡检哪几家店。
  //                             一旦存在，就完全取代全局默认（不再叠加）。
  // 每张时刻表都是 HH:MM（按 timezone 判），到点跑一次、一个平台一天一个时刻只跑一次。
  autoPatrol: {
    enabled: false,
    times: ['09:00', '14:00', '20:00'],
    channels: {},
  },
  // 每周复盘与回复学习。**默认开启**：它只在本地读草稿、写学习记忆，不打开浏览器、
  // 不发送任何消息；生成结果仍要人工复核后才能发出。关掉之后草稿生成完全回到模板。
  //
  // applyMode 是「规则套用」的档位，不是「是否学习」的档位：
  //   off    —— 只复盘、只积累规则，不改变生成结果；
  //   review —— 只套用人工采纳过的规则；
  //   safe   —— 套用所有自动/人工 active 规则（自动规则本身要过强证据阈值）。
  learning: {
    enabled: true,
    applyMode: 'safe',
    windowDays: 10,
    schedule: {
      weekday: 1,
      time: '09:30',
      monthlyDay: 1,
      monthlyTime: '09:45',
    },
    recencyHalfLifeDays: 5,
    seasonalWeight: 0.25,
    // v0.19.0：浏览器复盘。打开该平台全部店铺，只读抓取「指定时间段」的会话与
    // 我方实际发出的回复，再蒸馏口吻记忆、回填真实采用率。**不发送、不修改平台数据。**
    // 默认平台只有亚马逊：它是有 review 能力的适配器里唯一真机校准过的一个；其它平台
    // 随适配器逐步接入（界面上会给「未接入 / 需现场校准」标注）。
    browserReview: {
      // 这是「允许从界面发起浏览器复盘」的总开关，关掉后接口直接拒绝（不打开任何浏览器）。
      enabled: true,
      platforms: ['amazon'],
      // 0 = 全部店铺。maxPerStore 是该平台每家店最多读多少条会话。
      maxStores: 0,
      maxPerStore: 50,
      // 抓到真实回复后：回填草稿采用结果 / 蒸馏口吻记忆。两个都可以单独关。
      saveOutcomes: true,
      learnStyle: true,
    },
    // v0.19.0：生成草稿时的「上下文推理」开关。关掉后回到 v0.18 的纯模板 + 规则行为。
    reasoningEnabled: true,
    // v0.19.0：可选 LLM 深写。off 不调用；shadow 只生成对照、不替换正文；
    // apply 校验通过才替换。默认 off：宿主不一定有 llm 服务，且它会显著拖慢巡逻 ——
    // 要由人显式打开（设置页会显示宿主 llm 可用性）。
    deepDraftMode: 'off',
    // LLM 单次草稿超时（秒）。巡逻是串行的，一次卡住会拖住整家店。
    deepDraftTimeoutMs: 20,
    // v0.19.1：周复盘时，是否把「已确认发出」的草稿最终正文按平台喂给口吻记忆。
    // 亚马逊还有浏览器复盘的真实回复语料；TikTok/沃尔玛等平台暂时只有这一路语料，
    // 所以默认开。关掉后口吻记忆只从浏览器复盘学习（其它平台会一直是空的）。
    styleFromDrafts: true,
  },
});

/** 数值字段的收敛范围。 */
const RANGES = Object.freeze({
  slaDefaultHours: [1, 720],
  auditDays: [1, 3650],
  patrolMaxStores: [0, 500],
  patrolMaxPerStore: [1, 50],
});

/**
 * 把数值收敛到范围内，非法值退回默认。
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值。
 * @param {[number, number]} range - 允许范围。
 * @returns {number} 收敛后的数值。
 */
export function clampNumber(value, fallback, range) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(range[1], Math.max(range[0], Math.round(parsed)));
}

/**
 * 把「附加参数」收敛成字符串数组。
 *
 * 同时接受两种写法：数组（程序写入）与空格分隔的字符串（界面里手输，
 * 例如 `--profile example-lark-profile`）。支持单/双引号包裹带空格的片段。
 * @param {unknown} value - 原始值。
 * @returns {string[]} 参数数组。
 */
export function parseArgs(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value !== 'string') return [];
  const out = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match = pattern.exec(value);
  while (match !== null) {
    out.push(match[1] ?? match[2] ?? match[3]);
    match = pattern.exec(value);
  }
  return out.filter(Boolean);
}

/**
 * 把「巡逻邮箱」收敛成地址数组。
 *
 * 同时接受数组（程序写入）与空格/逗号/分号分隔的字符串（界面里手输）。
 * 只保留含 `@` 的片段；按小写去重（飞书把地址当大小写不敏感），但保留用户输入的原始写法。
 * @param {unknown} value - 原始值。
 * @returns {string[]} 邮箱地址数组。
 */
export function parseMailboxes(value) {
  const parts = Array.isArray(value)
    ? value.map((item) => String(item))
    : typeof value === 'string'
      ? value.split(/[\s,;]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const address = part.trim();
    if (!address || !address.includes('@')) continue;
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(address);
  }
  return out.slice(0, 50);
}

/** 学习规则套用档位。off 只复盘；review 只套人工规则；safe 套全部 active 规则。 */
export const LEARNING_APPLY_MODES = Object.freeze(['off', 'review', 'safe']);

/**
 * LLM 深写档位（v0.19.0）。
 *
 *   - off    完全不调用宿主 llm 服务，行为与 v0.18 一致；
 *   - shadow 调用并把结果存成「对照稿」给人看，但**不替换**模板正文；
 *   - apply  校验通过才用 LLM 正文替换模板正文（失败自动回退模板）。
 */
export const DEEP_DRAFT_MODES = Object.freeze(['off', 'shadow', 'apply']);

/** 把 HH:MM 收敛成 HH:MM；非法退回 fallback。 */
function normalizeClock(value, fallback) {
  const minutes = parseClock(value);
  return minutes === null ? fallback : formatClock(minutes);
}

/**
 * 把 settings.learning 整块收敛（白名单：认不出的键一律丢弃）。
 *
 * 这是「每周复盘与回复学习」唯一的配置入口。刻意只放用户能理解的五个量：
 * 开关、套用档位、窗口天数、周/月时刻、新近度半衰期与去年同期权重。
 * 规则数/文件体积等上限属于实现约束，放在 lib/learning/profile.js 的常量里，
 * 不暴露成设置 —— 每台机器一套不同上限只会让复盘口径不可比。
 * @param {unknown} raw - 原始值。
 * @returns {typeof DEFAULT_SETTINGS.learning} 规范化结果。
 */
export function normalizeLearning(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const schedule =
    source.schedule && typeof source.schedule === 'object' && !Array.isArray(source.schedule)
      ? source.schedule
      : {};
  const defaults = DEFAULT_SETTINGS.learning;
  const floatIn = (value, fallback, min, max) => {
    const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.round(parsed * 100) / 100));
  };
  const intIn = (value, fallback, min, max) => clampNumber(value, fallback, [min, max]);
  // v0.19.0 的浏览器复盘设置：平台 id 白名单化（只允许小写字母/数字/连字符，最多 6 个），
  // 不认识的值直接丢弃 —— 设置层不认识平台表，拼错的 id 只会变成「打开 0 家店」，
  // 真正有没有这个平台由适配器注册表说话。
  const browserRaw =
    source.browserReview && typeof source.browserReview === 'object' && !Array.isArray(source.browserReview)
      ? source.browserReview
      : {};
  const browserDefaults = defaults.browserReview;
  const platforms = [];
  const seenPlatforms = new Set();
  for (const value of Array.isArray(browserRaw.platforms) ? browserRaw.platforms : []) {
    const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!/^[a-z0-9-]{1,24}$/.test(id) || seenPlatforms.has(id)) continue;
    seenPlatforms.add(id);
    platforms.push(id);
    if (platforms.length >= 6) break;
  }
  return {
    // 与 autoPatrol.enabled 同一套判据：只有显式 false 才算关；文件被手改坏成
    // 字符串 "false" 时按「开着」处理太危险吗？这里反过来保守：非 true/false 的写法
    // 退回默认值，不把 "false" 猜成 false，也不猜成 true。
    enabled:
      source.enabled === true || source.enabled === false ? source.enabled : defaults.enabled,
    applyMode: LEARNING_APPLY_MODES.includes(source.applyMode) ? source.applyMode : defaults.applyMode,
    windowDays: intIn(source.windowDays, defaults.windowDays, 7, 30),
    schedule: {
      weekday: intIn(schedule.weekday, defaults.schedule.weekday, 1, 7),
      time: normalizeClock(schedule.time, defaults.schedule.time),
      monthlyDay: intIn(schedule.monthlyDay, defaults.schedule.monthlyDay, 1, 28),
      monthlyTime: normalizeClock(schedule.monthlyTime, defaults.schedule.monthlyTime),
    },
    recencyHalfLifeDays: intIn(source.recencyHalfLifeDays, defaults.recencyHalfLifeDays, 1, 30),
    seasonalWeight: floatIn(source.seasonalWeight, defaults.seasonalWeight, 0, 0.5),
    browserReview: {
      // 只有显式 false 才算关；与 learning.enabled 同一套判据。
      enabled: browserRaw.enabled === true || browserRaw.enabled === false
        ? browserRaw.enabled
        : browserDefaults.enabled,
      // 空数组 = 用默认平台（亚马逊）。刻意不把「空」解释成「全部平台」：
      // 没接入 review 能力的平台会被跳过，空数组若等于全部会让人以为点一下能扫五个平台。
      platforms: platforms.length > 0 ? platforms : [...browserDefaults.platforms],
      maxStores: intIn(browserRaw.maxStores, browserDefaults.maxStores, 0, 500),
      maxPerStore: intIn(browserRaw.maxPerStore, browserDefaults.maxPerStore, 1, 200),
      saveOutcomes: browserRaw.saveOutcomes !== false,
      learnStyle: browserRaw.learnStyle !== false,
    },
    reasoningEnabled: source.reasoningEnabled === false ? false : defaults.reasoningEnabled,
    deepDraftMode: DEEP_DRAFT_MODES.includes(source.deepDraftMode)
      ? source.deepDraftMode
      : defaults.deepDraftMode,
    deepDraftTimeoutMs: intIn(source.deepDraftTimeoutMs, defaults.deepDraftTimeoutMs, 5, 120),
    // 只有显式 false 才算关；与 learning.enabled 同一套判据。
    styleFromDrafts: source.styleFromDrafts === false ? false : defaults.styleFromDrafts,
  };
}

/** 飞书邮箱渠道的 id（适配器注册表里的键）。刻意写成常量：它是老字段 mailEnabled 的落点。 */
export const MAIL_CHANNEL_ID = 'lark-mail';

/**
 * 渠道级开关的收敛：键名去空白、丢掉空键、最多 32 个。
 *
 * 值的规则与运行时判据（isChannelEnabled 的 `!== false`）**同一套**：
 * 只有显式写成 false 才算「关」，其余一律算「开」—— 两处规则不一致的话，
 * 会出现「文件里写着关、运行时当成开」这种最难查的错。
 *
 * **刻意保持稀疏**：没写进来的键就不存在，由 isChannelEnabled 的 fallback 决定默认值。
 * @param {unknown} value - 原始值（形如 { amazon: false, 'lark-mail': true }）。
 * @returns {Record<string, boolean>} 渠道 id → 是否启用。
 */
export function parseChannelEnabled(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (count >= 32) break;
    const id = String(key).trim();
    if (!id || id.length > 64) continue;
    out[id] = raw !== false;
    count += 1;
  }
  return out;
}

/** 固定操作范围的渠道数上限（只是防手改/脚本灌进来的病态文件，正常运营远用不到）。 */
export const STORE_SCOPE_MAX_CHANNELS = 20;
/** 单个渠道的固定操作范围条目上限。 */
export const STORE_SCOPE_MAX_TARGETS = 200;

/**
 * 把「渠道 → 固定操作范围」收敛成合法映射（settings.patrol.storeScope 的第三层）。
 *
 * 语义上「空」与「非空」是两件事，必须分清楚：
 *   - 没有这个渠道键（或整个表是 {}）= **不限定**，该渠道照旧巡逻全部目标；
 *   - 渠道的数组非空 = 只巡逻命中的目标（storeId 或 storeName，见 lib/patrol.js 的匹配）；
 *   - 渠道的数组为空（或全是空白） = 同样是不限定，所以**直接丢掉这个键**，不落盘一张
 *     「什么都没限定」的空表 —— 否则下次读文件的人会以为它有含义。
 *
 * 去重按**小写**比较（与巡逻引擎匹配 storeId / storeName 的口径一致），但保留第一次出现的
 * 大小写写法：店铺名是给人看的，强行小写之后在设置页里会认不出来。
 *
 * 坏输入（非对象 / 数组 / 值不是数组 / 条目不是字符串……）一律退化成空表或空条目，**不抛**。
 * @param {unknown} raw - 原始值。
 * @returns {Record<string, string[]>} 渠道 id → 目标清单；刻意稀疏（没范围的渠道不出现）。
 */
export function normalizeStoreScopes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let channels = 0;
  for (const [rawId, rawTargets] of Object.entries(raw)) {
    if (channels >= STORE_SCOPE_MAX_CHANNELS) break;
    const id = String(rawId).trim();
    // 空键没有意义；__proto__ 是赋值陷阱（out[id] = ... 会改到原型而不是加一个键）。
    if (!id || id.length > 64 || id === '__proto__') continue;
    const targets = [];
    const seen = new Set();
    if (Array.isArray(rawTargets)) {
      for (const value of rawTargets) {
        // 兼容手改 settings.json 把数字 id 写成裸数字的情况（JSON 里 27636170844730 是 number）。
        const target = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
        if (!target) continue;
        const key = target.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push(target);
        if (targets.length >= STORE_SCOPE_MAX_TARGETS) break;
      }
    }
    // 空范围 = 不限定，等于没有这个渠道键：丢掉，不落盘空表。
    if (targets.length === 0) continue;
    out[id] = targets;
    channels += 1;
  }
  return out;
}

/**
 * 这个渠道现在开着吗 —— **渠道开关的唯一判据**（适配器的 enabled() 都走这里）。
 *
 * 优先级：
 *   1. settings.channelEnabled[id]（巡逻页那枚开关写的）；
 *   2. 老设置文件里飞书邮箱渠道的 mailEnabled（v0.12.0 及以前只有它有渠道开关）；
 *   3. 调用方给的 fallback（渠道自己的出厂默认：店铺类开、邮箱关）。
 *
 * 为什么不让「适配器各自读 settings.channelEnabled[id]」：那样每个渠道都要写一遍
 * 「先看新键、再看老键、再看默认」，漏一个就是「开关点了没反应」这种最难查的故障。
 * @param {object} settings - 设置对象。
 * @param {string} id - 渠道 id。
 * @param {boolean} [fallback] - 没有任何显式设置时的默认值。
 * @returns {boolean} 是否启用。
 */
export function isChannelEnabled(settings, id, fallback = true) {
  const map = settings?.channelEnabled;
  if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, id)) {
    return map[id] !== false;
  }
  if (id === MAIL_CHANNEL_ID && settings?.mailEnabled !== undefined) {
    return settings.mailEnabled === true;
  }
  return fallback !== false;
}

/** 数据目录下需要存在的子目录。 */
const SUBDIRS = ['drafts', 'playbooks', 'run', 'learning'];

/**
 * 读取 JSON 文件；任何异常都退化成 fallback，绝不抛。
 * @param {string} file - 文件路径。
 * @param {unknown} fallback - 失败时的返回值。
 * @returns {any} 解析结果或 fallback。
 */
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * 原子写 JSON：先写同目录临时文件再 rename，避免半截文件。
 * @param {string} file - 目标文件。
 * @param {unknown} value - 要写入的值。
 * @returns {void}
 */
export function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}


/** 同步端点地址的长度上限（含协议头）。 */
export const SYNC_BASE_URL_MAX = 300;
/** 同步令牌指纹的长度上限。 */
export const SYNC_FINGERPRINT_MAX = 32;
/** UUID（安装实例 id）。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** sha256 十六进制。 */
const SHA256_RE = /^[0-9a-f]{64}$/i;

/**
 * 生成一个 UUID v4（安装实例 id）。
 *
 * 不用 crypto.randomUUID：那是 Node 14.17+ 才有的，而插件对宿主版本的假设越少越好。
 * @returns {string} UUID v4（小写）。
 */
export function newInstallationId() {
  const bytes = crypto.randomBytes(16);
  // 版本位 4、变体位 10xx（RFC 4122 §4.4）。
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 收敛同步端点：只接受 http(s)、长度不超过上限、去掉末尾斜杠。
 *
 * 为什么不在设置层把「非 http(s)」照抄下来：这个地址会被拿去发请求，写进 file: 之类的
 * 协议只会在同步时炸出更难查的错；写成空串 = 「还没配」，界面上是一句「未配置」。
 * @param {unknown} value - 原始值。
 * @returns {string} 规范化地址；非法时返回空串。
 */
export function normalizeBaseUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > SYNC_BASE_URL_MAX) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!parsed.hostname) return '';
  // 保留路径（有人把服务挂在子路径下），只去掉末尾斜杠 —— 拼接口时正好接 /api/...
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * 收敛安装实例 id：不是标准 UUID 一律退回 null（宁可当「没绑过」重新生成）。
 * @param {unknown} value - 原始值。
 * @returns {string|null} 小写 UUID 或 null。
 */
export function normalizeInstallationId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

/**
 * 收敛令牌哈希：只认 sha256 的 64 位十六进制。
 * @param {unknown} value - 原始值。
 * @returns {string|null} 小写 hex 或 null。
 */
export function normalizeTokenHash(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SHA256_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

/**
 * 把 settings.sync 整块收敛（白名单：多余的键一律丢弃）。
 * @param {unknown} raw - 原始值。
 * @returns {typeof DEFAULT_SETTINGS.sync} 规范化结果。
 */
/**
 * 把持久化的 baseUrl 收敛成「当前该用的地址」：空 / 非法 / 旧默认 → 新默认，其余原样。
 * @param {unknown} value - settings.sync.baseUrl。
 * @returns {string} 规范化后的地址。
 */
export function normalizeSyncBaseUrlFor(value) {
  const normalized = normalizeBaseUrl(value);
  if (!normalized) return DEFAULT_SYNC_BASE_URL;
  return LEGACY_SYNC_BASE_URLS.includes(normalized) ? DEFAULT_SYNC_BASE_URL : normalized;
}

export function normalizeSync(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const textOf = (value, max) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, max) : null;
  };
  return {
    // 只有显式 true 才算开：设置文件被手改坏成字符串 "false" 时，宁可保持关闭。
    enabled: source.enabled === true,
    // 空串 / 非法地址 / 旧默认地址一律回落到默认平台（域名换过一次，见 LEGACY_SYNC_BASE_URLS）：
    // 绑定时不会再出现「请先填地址」这种纯手工步骤，老机器也会自动跟到新域名。
    baseUrl: normalizeSyncBaseUrlFor(source.baseUrl),
    credentialFile: textOf(source.credentialFile, 1024),
    installationId: normalizeInstallationId(source.installationId),
    supportAgentId: textOf(source.supportAgentId, 128),
    label: textOf(source.label, 64),
    tokenHash: normalizeTokenHash(source.tokenHash),
    fingerprint: textOf(source.fingerprint, SYNC_FINGERPRINT_MAX),
    lastSuccessAt: textOf(source.lastSuccessAt, 40),
    lastError: textOf(source.lastError, 300),
  };
}

/**
 * 把任意输入收敛成合法设置。
 * @param {unknown} raw - 读到的原始值。
 * @returns {typeof DEFAULT_SETTINGS} 规范化后的设置。
 */
export function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const cliPaths = source.cliPaths && typeof source.cliPaths === 'object' ? source.cliPaths : {};
  const cliArgs = source.cliArgs && typeof source.cliArgs === 'object' ? source.cliArgs : {};
  const cliEnabled = source.cliEnabled && typeof source.cliEnabled === 'object' ? source.cliEnabled : {};
  const channelEnabled = parseChannelEnabled(source.channelEnabled);
  const autoPatrol = source.autoPatrol && typeof source.autoPatrol === 'object' ? source.autoPatrol : {};
  const boolOr = (value, fallback) => (value === undefined ? fallback : Boolean(value));
  const cleanCliPath = (value) =>
    typeof value === 'string' && value.trim() ? value.trim() : null;
  return {
    version: 1,
    dataDir: cleanCliPath(source.dataDir),
    cliPaths: {
      ziniao: cleanCliPath(cliPaths.ziniao),
      lark: cleanCliPath(cliPaths.lark),
    },
    cliArgs: {
      ziniao: parseArgs(cliArgs.ziniao),
      lark: parseArgs(cliArgs.lark),
    },
    cliEnabled: {
      ziniao: boolOr(cliEnabled.ziniao, DEFAULT_SETTINGS.cliEnabled.ziniao),
      lark: boolOr(cliEnabled.lark, DEFAULT_SETTINGS.cliEnabled.lark),
    },
    mailboxes: parseMailboxes(source.mailboxes),
    channelEnabled,
    // mailEnabled 是**派生值**（读出来给老前端/老测试用）：真值在 channelEnabled 里。
    // 两条来源的优先级：channelEnabled['lark-mail'] > 老的 mailEnabled > 出厂默认（关）。
    mailEnabled: isChannelEnabled(
      { channelEnabled, mailEnabled: source.mailEnabled },
      MAIL_CHANNEL_ID,
      DEFAULT_SETTINGS.mailEnabled,
    ),
    timezone: cleanCliPath(source.timezone) ?? DEFAULT_SETTINGS.timezone,
    locale: cleanCliPath(source.locale) ?? DEFAULT_SETTINGS.locale,
    sla: {
      defaultHours: clampNumber(
        (source.sla && typeof source.sla === 'object' ? source.sla.defaultHours : undefined),
        DEFAULT_SETTINGS.sla.defaultHours,
        RANGES.slaDefaultHours,
      ),
    },
    retention: {
      auditDays: clampNumber(
        (source.retention && typeof source.retention === 'object' ? source.retention.auditDays : undefined),
        DEFAULT_SETTINGS.retention.auditDays,
        RANGES.auditDays,
      ),
    },
    // 同步：整块白名单收敛。认不出的键丢弃 —— 这个对象的字段会被拿去拼请求，
    // 留着来路不明的键只会让「设置里到底有些什么」变得不可信。
    sync: normalizeSync(source.sync),
    autoPatrol: {
      enabled: boolOr(autoPatrol.enabled, DEFAULT_SETTINGS.autoPatrol.enabled),
      // 去重 + 按时间升序 + 丢掉非法项；「给了空数组」是有意义的（= 一次都不巡检），
      // 所以只有键不存在时才退回默认时刻表。
      times:
        autoPatrol.times === undefined
          ? [...DEFAULT_SETTINGS.autoPatrol.times]
          : normalizeTimes(autoPatrol.times),
      // 每个平台自己的计划。**键名就是渠道 id**，所以这里不做白名单校验 ——
      // 渠道表由适配器决定，设置层不认识它；认不出的键由调度器忽略，删掉渠道时
      // 它的计划也只是不再生效，不会把别的东西带坏。
      channels: normalizeChannelPlans(autoPatrol.channels),
    },
    // 每周复盘与回复学习：整块白名单收敛。窗口/半衰期/去年权重都夹在安全范围里，
    // 非法值退回默认 —— 复盘口径宁可保守，不要因为手改 settings.json 出现 0 天窗口。
    learning: normalizeLearning(source.learning),
    patrol: {
      maxStores: clampNumber(
        (source.patrol && typeof source.patrol === 'object' ? source.patrol.maxStores : undefined),
        DEFAULT_SETTINGS.patrol.maxStores,
        RANGES.patrolMaxStores,
      ),
      maxPerStore: clampNumber(
        (source.patrol && typeof source.patrol === 'object' ? source.patrol.maxPerStore : undefined),
        DEFAULT_SETTINGS.patrol.maxPerStore,
        RANGES.patrolMaxPerStore,
      ),
      closeAfter:
        source.patrol && typeof source.patrol === 'object' && source.patrol.closeAfter !== undefined
          ? Boolean(source.patrol.closeAfter)
          : DEFAULT_SETTINGS.patrol.closeAfter,
      channels:
        source.patrol && typeof source.patrol === 'object' && Array.isArray(source.patrol.channels)
          ? source.patrol.channels.map((id) => String(id).trim()).filter(Boolean).slice(0, 10)
          : [...DEFAULT_SETTINGS.patrol.channels],
      writeMailDrafts:
        source.patrol && typeof source.patrol === 'object' && source.patrol.writeMailDrafts !== undefined
          ? Boolean(source.patrol.writeMailDrafts)
          : DEFAULT_SETTINGS.patrol.writeMailDrafts,
      // 渠道固定操作范围（v0.20.0）：第三层映射，坏输入收敛成空表（= 不限定）。
      // 放在这里而不是写成 `source.patrol.storeScope` 直接过，是因为空表键要被丢掉、
      // 条目要 trim/去重 —— 巡逻引擎读的是这份规范化结果，设置页回显的也是它。
      storeScope: normalizeStoreScopes(
        source.patrol && typeof source.patrol === 'object' ? source.patrol.storeScope : undefined,
      ),
    },
  };
}

/**
 * settings.json 的固定位置：DSH_CS_DIR 指到哪就放哪，否则放默认目录。
 *
 * 刻意做成「设置文件位置固定、dataDir 只决定大块运行数据放哪」：
 * 如果设置文件跟着 dataDir 跑，改一次数据目录就会留下两份互相矛盾的 settings.json。
 * @param {NodeJS.ProcessEnv} [env] - 环境变量来源。
 * @param {string} [name] - 显式 profile 名。
 * @returns {string} 目录绝对路径。
 */
export function settingsDir(env = process.env, name) {
  const explicit = typeof env.DSH_CS_DIR === 'string' ? env.DSH_CS_DIR.trim() : '';
  return explicit ? path.resolve(explicit) : defaultDataDir(env, name);
}

/**
 * 载入设置。
 * @param {{env?: NodeJS.ProcessEnv, dir?: string, profile?: string}} [options] - 输入。
 * @returns {{file: string, dataDir: string, settings: ReturnType<typeof normalizeSettings>, firstRun: boolean}} 结果。
 */
export function loadSettings(options = {}) {
  const env = options.env ?? process.env;
  const home = options.dir ? path.resolve(options.dir) : settingsDir(env, options.profile);
  const file = path.join(home, 'settings.json');
  const exists = fs.existsSync(file);
  const settings = normalizeSettings(readJson(file, null));
  const dataDir = settings.dataDir ? path.resolve(settings.dataDir) : home;
  return { file, dataDir, settings, firstRun: !exists };
}

/**
 * 保存设置（原子写）。
 * @param {string} file - settings.json 路径。
 * @param {unknown} settings - 设置对象。
 * @returns {ReturnType<typeof normalizeSettings>} 实际写入的规范化设置。
 */
export function saveSettings(file, settings) {
  const normalized = normalizeSettings(settings);
  writeJsonAtomic(file, normalized);
  return normalized;
}

/**
 * 建立数据目录骨架，并把出厂 playbook 模板补进去（已存在的不覆盖）。
 * @param {string} dir - 数据目录。
 * @param {string} [seedDir] - 出厂模板目录（包内 assets/playbooks）。
 * @returns {{created: string[], playbooks: string[]}} 创建与补种的清单。
 */
export function ensureDataDir(dir, seedDir) {
  const created = [];
  for (const sub of SUBDIRS) {
    const target = path.join(dir, sub);
    if (!fs.existsSync(target)) {
      fs.mkdirSync(target, { recursive: true });
      created.push(target);
    }
  }
  const playbooks = [];
  if (seedDir && fs.existsSync(seedDir)) {
    const targetDir = path.join(dir, 'playbooks');
    for (const entry of fs.readdirSync(seedDir)) {
      if (!entry.endsWith('.json')) continue;
      const target = path.join(targetDir, entry);
      if (!fs.existsSync(target)) {
        fs.copyFileSync(path.join(seedDir, entry), target);
        playbooks.push(target);
      }
    }
  }
  return { created, playbooks };
}
