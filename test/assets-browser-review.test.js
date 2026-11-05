/**
 * v0.19.0 / v0.19.1 前端契约测试：浏览器复盘 / 口吻记忆（含分平台）/ 深度回复。
 *
 * 与 test/assets.test.js 同一路数：不启动浏览器，只读 assets/ 下的源码做契约断言 ——
 * 接口路径、面板标题、控件 id、轮询节奏、10 分钟超时与「不发送」红线都写死在这里，
 * 谁把其中一条删了，这里当场红。UI 是零构建的原生 ESM，没有可导入的单测入口，
 * 所以「源码即契约」是这一层唯一稳的验证方式。
 * v0.19.1 追加：口吻记忆按平台分开训练与调用（平台表 / 生效范围 / 规则平台标签 /
 * 周报 styleChanges / 设置页 styleFromDrafts）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(HERE, '..', 'assets');

/** 读一个前端源码。 */
function readJs(name) {
  return fs.readFileSync(path.join(ASSETS, 'js', name), 'utf8');
}

const learning = readJs('page-learning.js');
const settings = readJs('page-settings.js');
const css = fs.readFileSync(path.join(ASSETS, 'app.css'), 'utf8');

/** CSS 里 v0.19 追加的那一段（只看这一段的令牌/配色，不误伤上面既有的规则）。 */
function newCssSection() {
  const start = css.indexOf('/* ── 15. 浏览器复盘与口吻记忆');
  assert.ok(start >= 0, 'app.css 末尾要有 v0.19 的追加段落');
  return css.slice(start);
}

test('复盘页接上浏览器复盘：四条新接口 + 10 分钟超时 + 面板标题一条不缺', () => {
  // 接口路径写死在这里：服务端改了路径，这里必须跟着改，不能悄悄 404 后白屏。
  for (const endpoint of [
    '/learning/style',
    '/learning/browser/status',
    '/learning/browser/run',
    '/learning/browser/cancel',
  ]) {
    assert.ok(learning.includes("'" + endpoint + "'"), '缺接口 ' + endpoint);
  }
  assert.match(learning, /get\('\/learning\/style'\)/, '口吻记忆来自 GET /learning/style');
  assert.match(learning, /get\('\/learning\/browser\/status'\)/, '进度来自 GET /learning/browser/status');
  assert.match(learning, /post\('\/learning\/browser\/cancel'/, '取消走 POST /learning/browser/cancel');
  // 跑一次要逐店打开紫鸟窗口：必须用 api.call 显式给 10 分钟超时，不能吃 api.js 的 15 秒默认值。
  assert.match(learning, /import \{ call, get, patch, post, toQuery \} from '\.\/api\.js';/, '要 import call');
  assert.match(
    learning,
    /call\('POST', '\/learning\/browser\/run', \{[\s\S]{0,200}timeoutMs: BROWSER_RUN_TIMEOUT_MS/,
    '浏览器复盘 run 请求必须单独传 10 分钟超时',
  );
  assert.match(learning, /const BROWSER_RUN_TIMEOUT_MS = 10 \* 60 \* 1000;/, '超时值就是 10 分钟');
  // 两个新面板的标题（契约 §6.2 固定文案）。
  assert.ok(learning.includes('浏览器复盘 · 按周学习真实回复'), '缺「浏览器复盘」面板标题');
  assert.ok(learning.includes("panel('口吻记忆'"), '缺「口吻记忆」面板');
  // run 的请求体字段按契约 §6.1 逐个下发。
  const runBody = /const body = \{[\s\S]{0,700}?\};/.exec(learning);
  assert.ok(runBody, '要能拼出 run 的请求体');
  for (const key of ['windowDays', 'maxStores', 'maxPerStore', 'saveOutcomes', 'learnStyle']) {
    assert.match(runBody[0], new RegExp('\\b' + key + ':'), 'run 请求体缺字段 ' + key);
  }
  // platforms 是对象简写（platforms,），单独认。
  assert.match(runBody[0], /\bplatforms,\s*\n/, 'run 请求体缺 platforms');
  assert.match(
    learning,
    /if \(!rolling\) \{[\s\S]{0,160}body\.week = week;/,
    '按 ISO 周跑时要把 week 带上',
  );
});

test('浏览器复盘：平台 chips、ISO 周与滚动窗口、3 秒轮询、门店表与结果摘要', () => {
  // 平台 chips：只认 /learning/status 里的 platforms；默认勾选 defaultOn，未接入禁用、未校准标注。
  assert.match(learning, /state\.browser\?\.platforms/, '平台清单来自 status.browser.platforms');
  assert.match(learning, /defaultOn !== false/, '默认勾选 defaultOn 的平台');
  assert.ok(learning.includes('未接入'), '未接入的平台要有标注');
  assert.ok(learning.includes('需现场校准'), 'verified=false 要标「需现场校准」');
  assert.match(learning, /function platformChip\(/, '平台要画成可点 chip');
  // 周：复用 recentWeeks / isoWeekKey，取「完整周」；第一项是滚动窗口（后端语义 rolling）。
  assert.match(learning, /function completedWeeks\(/, '要有「最近若干个完整周」的计算');
  assert.match(learning, /recentWeeks\(isoWeekKey\(new Date\(\)\), count \+ 1\)\.slice\(1\)/, '完整周从上一周算起');
  assert.match(learning, /const BROWSER_ROLLING = 'rolling';/, '滚动窗口的协议值必须是 rolling');
  assert.ok(learning.includes('最近 N 天（滚动窗口）'), '周下拉第一项是滚动窗口');
  // 窗口天数 1..21，选周时禁用。
  assert.ok(learning.includes("id: 'browser-window-days'"), '缺窗口天数输入');
  assert.match(learning, /const BROWSER_WINDOW_DAYS = \{ min: 1, max: 21, fallback: 7 \};/, '窗口天数 1..21、默认 7');
  assert.match(learning, /disabled: !rolling \|\| running/, '选周时窗口天数要禁用');
  // 两个学习开关，默认勾选。
  for (const id of ['browser-save-outcomes', 'browser-learn-style']) {
    assert.ok(learning.includes("'" + id + "'"), '缺学习开关 ' + id);
  }
  assert.ok(learning.includes('用真实回复更新草稿采用率'), '缺「用真实回复更新草稿采用率」');
  assert.ok(learning.includes('蒸馏口吻记忆'), '缺「蒸馏口吻记忆」');
  // 按钮：主按钮跑、取消在 running 时可用。
  assert.ok(learning.includes('打开全部店铺并学习'), '缺主按钮文案');
  assert.match(learning, /running \? '抓取中…'/, '运行中主按钮显示「抓取中…」');
  assert.match(learning, /cancelButton\.disabled = !running;/, '取消按钮只在运行中可用');
  // 进度：每 3 秒轮询 /learning/browser/status，页面切走自动停。
  assert.match(learning, /const BROWSER_POLL_MS = 3_000;/, '轮询间隔 3 秒');
  assert.match(learning, /function startBrowserPoll\(/, '要有轮询入口');
  assert.match(learning, /function stopBrowserPoll\(/, '要有停表入口');
  assert.match(learning, /setInterval\(async \(\) => \{/, '轮询用 setInterval');
  assert.match(learning, /}, BROWSER_POLL_MS\);/, '轮询用 3 秒间隔');
  assert.match(learning, /browser-review-progress/, '进度区要有容器，轮询只重画它');
  assert.match(learning, /function renderBrowserProgress\(/, '进度区单独重画，不整页重画');
  // 进度条与门店表（店铺/状态/会话/回复/用时/错误）。
  assert.match(learning, /class: 'patrol-bar browser-bar'/, '复用巡逻页进度条');
  for (const header of ['店铺', '状态', '会话', '回复', '用时', '错误']) {
    assert.ok(learning.includes("'" + header + "'"), '门店表缺表头 ' + header);
  }
  // 结果摘要：totals 与 learn 都摆出来。
  assert.ok(learning.includes('这次的结果'), '跑完要有结果摘要');
  for (const key of ['storesOk', 'storesFailed', 'skippedNoReply', 'styleAdded']) {
    assert.ok(learning.includes(key), '结果摘要缺 ' + key);
  }
});

test('口吻记忆：空态、统计 kv、按意图表与「点一句复制」的常用句', () => {
  // 空态文案（契约 §6.2 固定口径）。
  assert.ok(learning.includes('还没有口吻记忆'), '缺口吻记忆空态');
  assert.ok(learning.includes('先跑一次浏览器复盘'), '空态要引导先跑浏览器复盘');
  // 有数据时的统计行。
  for (const label of ['中位长度', '段落 / 句子中位', '问候 top', '落款 top', '署名 top', '样本回复 / 会话']) {
    assert.ok(learning.includes("'" + label + "'"), '口吻记忆缺统计行 ' + label);
  }
  // 按意图表：意图 / 样本 / 中位长度 / 常用句。
  assert.ok(learning.includes('按意图的写法'), '缺按意图的写法');
  assert.match(learning, /doc\.byIntent/, '按意图数据来自 style.byIntent');
  assert.ok(learning.includes('常用句（≤3）'), '按意图表要有常用句列');
  // 全局常用句：最多 20 个，点击复制。
  assert.match(learning, /phrases\.slice\(0, 20\)/, '常用句最多摆 20 条');
  assert.match(learning, /onclick: \(\) => copy\(entry\.text\)/, '常用句点击要复制');
  assert.ok(learning.includes('全局常用句（点一句复制）'), '缺常用句区块标题');
  // 旧后端 404：降级成一条说明，不白屏。
  assert.match(learning, /state\.styleError\.status === 404/, '口吻记忆 404 要单独降级');
  assert.ok(learning.includes('GET /learning/style'), '降级文案里要点名接口');
  assert.ok(learning.includes('重启 DSH'), '降级文案要提示重启 DSH');
});

test('两块新面板排在「本期复盘」之前，状态行与记忆体行也补了口吻记忆/深度回复', () => {
  // 顺序：浏览器复盘 → 口吻记忆 → 本期复盘（契约 §6.2 明确放前面）。
  const renderStart = learning.indexOf('function renderBody()');
  assert.ok(renderStart > 0, '要有 renderBody');
  const body = learning.slice(renderStart);
  const browserAt = body.indexOf('browserReviewSection()');
  const toneAt = body.indexOf('toneMemorySection()');
  const reportAt = body.indexOf('reportSection()');
  assert.ok(browserAt > 0 && toneAt > browserAt, '浏览器复盘要在口吻记忆之前');
  assert.ok(reportAt > toneAt, '两块新面板都要排在「本期复盘」之前');
  // 状态行第二行：浏览器复盘 / 口吻记忆 / 深度回复（LLM 可用性）。
  assert.match(learning, /function browserStatusLine\(/, '要有状态行的新一行');
  assert.ok(learning.includes('浏览器复盘：'), '状态行缺「浏览器复盘：」');
  assert.ok(learning.includes('深度回复 '), '状态行缺「深度回复」');
  assert.ok(learning.includes('LLM 可用'), '状态行要显示 LLM 可用性');
  assert.match(learning, /const browserLine = browserStatusLine\(\);/, '状态行要把新一行挂上去');
  // 记忆体行：口吻记忆字节/版本/样本 + 浏览器复盘样本数。
  assert.ok(learning.includes("['口吻记忆'"), '记忆体缺「口吻记忆」一行');
  assert.ok(learning.includes("['浏览器复盘样本'"), '记忆体缺「浏览器复盘样本」一行');
  // 取数一律走 api.js；不写 innerHTML（沿用仓库约定）。
  assert.equal(/\bfetch\(/.test(learning), false, '复盘页不该自己发 fetch');
  assert.equal(/innerHTML/.test(learning), false, 'page-learning.js 不能写 innerHTML');
});

test('设置页学习卡：浏览器复盘 / 深度回复两组设置与 learningPatch 增补字段', () => {
  // 卡片标题与旧控件都还在（v0.19 只增不删）。
  assert.match(settings, /card\('每周复盘与自动学习'/, '学习卡标题不能变');
  for (const id of ['learning-enabled', 'learning-apply-mode', 'learning-weekday', 'learning-time', 'learning-window-days']) {
    assert.ok(settings.includes("'" + id + "'"), '旧控件不能删：' + id);
  }
  // 新控件 id：开关 / 默认平台容器 / 每店会话数 / 最多店铺数 / 两个学习开关 / 模式 / 超时 / 推理。
  for (const id of [
    'learning-browser-enabled',
    'learning-browser-platforms',
    'learning-browser-max-per-store',
    'learning-browser-max-stores',
    'learning-browser-save-outcomes',
    'learning-browser-learn-style',
    'learning-deep-draft-mode',
    'learning-deep-draft-timeout',
    'learning-reasoning-enabled',
  ]) {
    assert.ok(settings.includes("'" + id + "'"), '缺新控件 ' + id);
  }
  // 两组小标题。
  assert.ok(settings.includes('浏览器复盘（按周学习真实回复）'), '缺「浏览器复盘」设置组');
  assert.ok(settings.includes('深度回复（LLM 可选）'), '缺「深度回复」设置组');
  // 深度回复：三个模式一个不能少；LLM 可用性来自 /learning/status 的 deepDraft.available，不可用时置灰。
  for (const mode of ["'off'", "'shadow'", "'apply'"]) {
    assert.ok(settings.includes(mode), '深度回复模式缺 ' + mode);
  }
  assert.match(settings, /status\?\.deepDraft/, 'LLM 可用性要读 status.deepDraft');
  assert.match(settings, /deepModeSelect\.disabled = true/, 'LLM 不可用时模式下拉要置灰');
  assert.match(settings, /LLM 不可用/, 'LLM 不可用要明确标出来');
  // 学习补丁：旧字段一个不少，新字段按对齐后的命名增补。
  const patchStart = settings.indexOf('function learningPatch()');
  assert.ok(patchStart > 0, '要有 learningPatch');
  const patch = settings.slice(patchStart, patchStart + 5000);
  for (const oldField of ['enabled:', 'applyMode:', 'windowDays,', 'schedule: {']) {
    assert.ok(patch.includes(oldField), 'learningPatch 缺旧字段 ' + oldField);
  }
  assert.match(patch, /browserReview: \{/, 'learningPatch 要增补 browserReview');
  for (const key of ['platforms,', 'maxPerStore,', 'maxStores,', 'saveOutcomes:', 'learnStyle:']) {
    assert.ok(patch.includes(key), 'browserReview 缺 ' + key);
  }
  assert.match(patch, /deepDraftMode: deepMode,/, 'learningPatch 要增补 deepDraftMode');
  assert.match(patch, /deepDraftTimeoutMs: deepTimeoutMs,/, 'learningPatch 要增补 deepDraftTimeoutMs');
  assert.match(patch, /reasoningEnabled:/, 'learningPatch 要增补 reasoningEnabled');
  // 数值在浏览器里先校验（服务端非法值会静默退回默认）。
  assert.ok(settings.includes('每店最多读取会话数要在 1–200 之间'), '缺每店会话数校验');
  assert.ok(settings.includes('每次最多店铺数要填 0–500（0 = 全部）'), '缺最多店铺数校验');
  assert.ok(settings.includes('模型调用超时要在 5–120 秒之间'), '缺超时校验');
  assert.ok(settings.includes('默认平台至少选一个'), '缺默认平台校验');
  // 保存仍走 PATCH/POST /settings 的 learning 块。
  assert.match(settings, /post\('\/settings'/, '保存仍走 POST /settings');
  assert.match(settings, /learning,\s*\n\s*\}\);/, '保存 body 要带 learning 块');
  // 学习状态摘要也要露出口吻记忆 / 浏览器复盘 / 深度回复（有数据才显示，kv 自动跳过空值）。
  assert.ok(settings.includes("['口吻记忆'"), '学习状态摘要缺口吻记忆');
  assert.ok(settings.includes("['浏览器复盘'"), '学习状态摘要缺浏览器复盘');
  assert.ok(settings.includes("['深度回复'"), '学习状态摘要缺深度回复');
  // 平台多选是 label.chip 里包复选框：外面不能再套 label（嵌套 label 会点错框）。
  assert.match(settings, /function browserPlatformChips\(/, '要有平台多选 chips');
  assert.equal(/field\('默认平台/.test(settings), false, '平台多选不能再套一层 label');
});

test('新样式只新增选择器、只用设计令牌，明暗两套共用', () => {
  const section = newCssSection();
  // 组件类名（页面对得上）。
  for (const selector of [
    '.chip {',
    '.browser-platforms {',
    '.browser-chip input[type="checkbox"]',
    '.browser-review-progress {',
    '.browser-progress-head {',
    '.browser-bar {',
    '.browser-result {',
    '.tone-phrases {',
    '.tone-chip {',
    '.tone-intent-phrases {',
    '.settings-group {',
  ]) {
    assert.ok(section.includes(selector), 'app.css 缺选择器 ' + selector);
  }
  // 明暗两套都靠令牌与 color-mix 自动适配：新段落里不允许写死颜色（#rrggbb / #rgb）。
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(section), false, 'v0.19 新样式不能写死颜色值');
  for (const token of ['var(--cs-brand)', 'var(--cs-border)', 'var(--cs-bg-inset)', 'var(--cs-control-border)']) {
    assert.ok(section.includes(token), '新样式要复用设计令牌 ' + token);
  }
  // 设计令牌本身不能被删（旧测试也断言了其中一部分，这里补 v0.19 用到的）。
  for (const token of ['--cs-check', '--cs-brand-soft', '--cs-brand-ring', '--cs-text-dim', '--cs-fs-sm']) {
    assert.ok(css.includes(token), '设计令牌缺 ' + token);
  }
  assert.ok(css.includes(':root[data-theme="dark"]'), '暗色主题仍然存在');
});

test('口吻记忆分平台视图：平台表列、guidanceSamples 生效范围与跨平台兜底标注', () => {
  // 数据来源：style.platforms（完整桶）+ guidanceSamples（生效范围）+ platformLabels（平台名）。
  assert.match(learning, /doc\?\.platforms/, '分平台桶来自 style.platforms');
  assert.match(learning, /state\.styleInfo\?\.guidanceSamples/, '生效范围来自 guidanceSamples');
  assert.match(learning, /state\.styleInfo\?\.platformLabels/, '平台名优先用后端 platformLabels');
  assert.match(learning, /state\.styleStats\?\.platforms/, '平台摘要来自 /learning/status 的 style.platforms');
  // 平台名本地映射：五个渠道一个不能少（后端没给 platformLabels 时靠它）。
  for (const id of ['amazon', 'tiktok', 'walmart', 'shein', 'temu']) {
    assert.ok(new RegExp('\\b' + id + ':').test(learning), '本地平台名映射缺 ' + id);
  }
  // 分平台区块与表格八列（契约 §3 固定口径）。
  assert.ok(learning.includes('分平台口吻记忆'), '缺分平台区块标题');
  for (const header of [
    '平台',
    '样本回复',
    '中位长度',
    '问候',
    '落款',
    '来源（浏览器 / 草稿）',
    '最近更新',
    '生效范围',
  ]) {
    assert.ok(learning.includes("'" + header + "'"), '分平台表缺表头 ' + header);
  }
  // 生效范围两种：平台记忆 / 回落全局（样本 < 5 时说清原因）。
  assert.ok(learning.includes("row.scope === 'platform'"), '要区分 platform 生效');
  assert.ok(learning.includes("row.scope === 'global'"), '要区分回落 global');
  assert.ok(learning.includes('回落全局'), '回落全局要标出来');
  assert.ok(learning.includes('平台记忆'), '平台生效要标出「平台记忆」');
  assert.ok(learning.includes('不足 5 条'), '回落原因要写明「样本不足 5 条」');
  // 来源列：浏览器真实回复 vs 草稿语料。
  assert.ok(learning.includes('browserReplies'), '来源要区分 browserReplies');
  assert.ok(learning.includes('draftsReplies'), '来源要区分 draftsReplies');
  assert.ok(learning.includes("'浏览器 '"), '来源列要显示浏览器回复数');
  assert.ok(learning.includes("'草稿 '"), '来源列要显示草稿回复数');
  // 跨平台汇总保留，但必须标注「仅冷启动兜底」。
  assert.ok(learning.includes('跨平台汇总（仅冷启动兜底）'), '全局汇总要标注兜底口径');
  assert.ok(learning.includes('不覆盖上面各平台自己的写法'), '要说明平台记忆优先于全局');
  // 空态：只有亚马逊 / 一个平台都没有时也不能报错，要能说清怎么攒样本。
  assert.ok(learning.includes('还没有分平台口吻记忆'), '缺分平台空态');
  assert.ok(learning.includes('用已确认发出的草稿按平台训练口吻'), '空态要引导开设置开关');
});

test('规则列表作用域显示平台 + 意图：scopeInfo 优先、scope 字符串兜底', () => {
  // scopeInfo 是后端随规则下发的新字段；字符串解析是旧后端/兜底路径，两条都要在。
  assert.match(learning, /function scopeLabel\(scope, scopeInfo\)/, 'scopeLabel 要同时接受 scope 与 scopeInfo');
  assert.match(learning, /function parseScopeText\(/, '要有 scope 字符串解析兜底');
  assert.match(learning, /startsWith\('platform:'\)/, '要能解析 platform: 前缀');
  assert.match(learning, /scopeLabel\(rule\.scope, rule\.scopeInfo\)/, '候选行与规则表都要把 scopeInfo 传进去');
  assert.ok(learning.includes("parts.join(' · ')"), '平台 + 意图要用「 · 」拼成一句');
  // 平台名解析：后端 platformLabels → status style.platforms[].label → 本地映射。
  assert.match(learning, /function platformLabel\(/, '要有平台名解析函数');
  assert.match(learning, /state\.styleStats\?\.platforms/, '平台名要能读 status.style.platforms 里的 label');
});

test('状态行与周报展示分平台口吻样本（回复时按平台取）', () => {
  // 状态行第二行：分平台口吻记忆：亚马逊 x · TikTok Shop y（回复时按平台取）。
  assert.match(learning, /function platformMemoryLine\(/, '要有分平台口吻记忆状态句');
  assert.ok(learning.includes('分平台口吻记忆：'), '状态行缺「分平台口吻记忆：」');
  assert.ok(learning.includes('（回复时按平台取）'), '状态行要说明「回复时按平台取」');
  assert.match(learning, /const platformLine = platformMemoryLine\(\);/, '状态行要把这句挂上去');
  assert.match(learning, /if \(platformLine\) parts\.push\(platformLine\);/, '平台句要进 parts');
  // 周报 styleChanges：本次按平台新增口吻样本 N 条（亚马逊 x / TikTok y）。
  assert.match(learning, /report\.styleChanges/, '周报要读 styleChanges');
  assert.ok(learning.includes('本次按平台新增口吻样本'), '周报要展示按平台新增样本');
  assert.match(learning, /styleChanges\.platforms/, '要按平台拆开新增样本');
  // 字段缺失时整行跳过（不拿 0 冒充）。
  assert.match(learning, /if \(styleChanges\) \{/, 'styleChanges 缺失要跳过');
});

test('浏览器复盘面板说明：亚马逊走浏览器，其它平台走已确认草稿语料', () => {
  assert.ok(learning.includes('亚马逊走浏览器复盘抓到的真实回复'), '缺亚马逊语料来源说明');
  assert.ok(learning.includes('草稿语料按平台训练口吻'), '缺其它平台语料来源说明');
  assert.ok(learning.includes('browser-platform-training-hint'), '说明行要有自己的类名');
});

test('设置页新增「用已确认发出的草稿按平台训练口吻」开关并进 learningPatch', () => {
  // 控件：复选框 id + 中文文案 + 分组。
  assert.ok(settings.includes("'learning-style-from-drafts'"), '缺 learning-style-from-drafts 复选框');
  assert.ok(settings.includes('用已确认发出的草稿按平台训练口吻'), '缺开关中文文案');
  assert.ok(settings.includes('分平台口吻记忆'), '缺分平台口吻记忆设置组');
  assert.match(settings, /status\?\.styleFromDrafts/, '开关当前值优先读 /learning/status 的 styleFromDrafts');
  assert.match(settings, /settings\.styleFromDrafts !== false/, '设置文件缺省时默认开启');
  // learningPatch：新字段 + 旧字段一个不少。
  const patchStart = settings.indexOf('function learningPatch()');
  assert.ok(patchStart > 0, '要有 learningPatch');
  const patch = settings.slice(patchStart, patchStart + 6000);
  assert.match(patch, /styleFromDrafts: document\.getElementById\('learning-style-from-drafts'\)\?\.checked === true,/,
    'learningPatch 要增补 styleFromDrafts');
  for (const key of [
    'browserReview: {',
    'deepDraftMode: deepMode,',
    'deepDraftTimeoutMs: deepTimeoutMs,',
    'reasoningEnabled:',
  ]) {
    assert.ok(patch.includes(key), 'learningPatch 不能丢旧字段 ' + key);
  }
});

test('v0.19.1 新样式同样只用设计令牌（分平台表 / 周报样本行）', () => {
  // 新段落仍然追加在最后：从 15 节起算，不碰上面的既有规则。
  const section = newCssSection();
  for (const selector of ['.platform-memory-note', '.report-style-changes', '.platform-memory-table', '.browser-platform-training-hint']) {
    assert.ok(section.includes(selector), 'app.css 缺选择器 ' + selector);
  }
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(section), false, 'v0.19.1 新样式不能写死颜色值');
  assert.ok(section.includes('var(--cs-text-dim)') || section.includes('var(--cs-border)'), '新样式要复用设计令牌');
});

test('前端不出现任何发送 / 点击发送相关字样（浏览器复盘也只读）', () => {
  for (const [name, source] of [
    ['page-learning.js', learning],
    ['page-settings.js', settings],
  ]) {
    assert.equal(/\/send['"`]/.test(source), false, name + ' 不能调用任何发送接口');
    assert.equal(/clickSend/.test(source), false, name + ' 不能替人点平台发送按钮');
    assert.equal(/\.click\(\)/.test(source), false, name + ' 不能出现程序化点击');
    assert.equal(/button\('发送/.test(source), false, name + ' 不能出现「发送」按钮');
    // 「发送」二字只能出现在「不发送 / 不点发送」这类否定句里 —— 出现正向文案就说明有人加了发送动作。
    assert.equal(/发送(消息|回复|草稿|按钮)/.test(source), false, name + ' 出现了正向「发送」文案');
  }
  // 只读声明要在复盘页明说。
  assert.ok(learning.includes('不发送'), '复盘页要明说「不发送」');
  assert.ok(learning.includes('不修改平台数据'), '复盘页要明说「不修改平台数据」');
});
