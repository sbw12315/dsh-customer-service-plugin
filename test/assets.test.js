import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createRequestHandler } from '../lib/http.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(HERE, '..', 'assets');

/** 起一个只服务静态资源的处理器（api 直接 404）。 */
async function withAssets(run) {
  const server = http.createServer(
    createRequestHandler({
      prefix: '/cs',
      assetsDir: ASSETS,
      token: 'tok',
      version: 'test',
      api: async () => undefined,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('入口页引用模块化入口，且不再引用旧的 app.js', async () => {
  await withAssets(async (base) => {
    const html = await (await fetch(`${base}/cs/`)).text();
    assert.match(html, /<script type="module" src="\.\/js\/main\.js"><\/script>/);
    assert.equal(html.includes('./app.js'), false, '旧单文件脚本应已删除引用');
    assert.match(html, /id="mainnav"/, '需要一级导航容器');
    assert.match(html, /id="subnav"/, '需要二级页签容器');
    assert.match(html, /id="content"/, '需要页面容器');
  });
});

test('js/ 下的每个模块都能取到，且 MIME 正确（ESM 必须是 JS 类型）', async () => {
  const files = fs.readdirSync(path.join(ASSETS, 'js')).filter((name) => name.endsWith('.js'));
  assert.ok(files.length >= 6, `应该有拆分后的若干模块，实际 ${files.length} 个`);
  await withAssets(async (base) => {
    for (const name of files) {
      const res = await fetch(`${base}/cs/js/${name}`);
      assert.equal(res.status, 200, `${name} 取不到`);
      assert.match(res.headers.get('content-type'), /text\/javascript/, `${name} 的 MIME 不对`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const text = await res.text();
      assert.ok(text.length > 0, `${name} 是空的`);
    }
  });
});

test('模块之间只用相对路径互相引用，保证挂任意前缀都能解析', async () => {
  const dir = path.join(ASSETS, 'js');
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const specifiers = [...text.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
    for (const specifier of specifiers) {
      assert.ok(
        specifier.startsWith('./') || specifier.startsWith('../'),
        `${name} 引用了绝对或裸模块 ${specifier}，会因为前缀不同而 404`,
      );
      const target = path.resolve(dir, specifier);
      assert.ok(fs.existsSync(target), `${name} 引用的 ${specifier} 不存在`);
    }
  }
});

test('页面模块都导出 render，外壳按这个契约调用', async () => {
  const dir = path.join(ASSETS, 'js');
  for (const name of [
    'page-patrol.js',
    'page-stats.js',
    'page-queue.js',
    'page-settings.js',
    'page-agents.js',
    'page-learning.js',
  ]) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.match(text, /export async function render\(/, `${name} 必须导出 render`);
  }
});

test('外壳按「能力」探测宿主半是否跟得上，而不是比对版本号字符串', () => {
  const text = fs.readFileSync(path.join(ASSETS, 'js', 'main.js'), 'utf8');
  // 版本号是宿主半注入的：旧后端会把自己那个旧版本号注入进来，两边一比就是「相等」，
  // 所以必须探能力（新前端要的接口在不在、渠道枚举里有没有 amazon 与 tiktok）。
  assert.match(text, /HOST_CONTRACT/, '需要有明确的接口契约声明');
  // 逐个渠道断言，而不是只断言「amazon 在最前」：否则以后有人把 tiktok 删了测试照样绿，
  // 「渠道对账」这条防线就废了 —— 每加一个渠道就在这里补一个断言。
  assert.match(
    text,
    /channels:\s*\[\s*'amazon'\s*,[^\]]*'tiktok'[^\]]*\]/,
    '契约里要包含 amazon 与 tiktok 两个渠道',
  );
  // 沃尔玛也注册进契约：旧后端不认它时，顶部要能提示重启，而不是让人以为「沃尔玛没了」。
  assert.match(
    text,
    /channels:\s*\[[^\]]*'walmart'[^\]]*\]/,
    '契约里要包含 walmart 渠道',
  );
  // TEMU 同理：旧后端不认它时，顶部要能提示重启，而不是让人以为「TEMU 那几家公司没了」。
  assert.match(
    text,
    /channels:\s*\[[^\]]*'temu'[^\]]*\]/,
    '契约里要包含 temu 渠道',
  );
  assert.match(text, /metaKeys:\s*\[[^\]]*'drafts'[^\]]*'patrol'/, '契约里要包含 drafts / patrol');
  assert.match(text, /healthClis:\s*\[\s*'ziniao'\s*,\s*'lark'\s*\]/, '契约里要包含两个 CLI 的启用开关');
  assert.match(text, /capabilities:\s*\[[^\]]*'drafts\.delete'[^\]]*\]/, '契约里要包含删除草稿的能力位');
  // 定时巡检改成「每个平台一份」之后，旧后端的 autoPatrol 形状不一样但字段名都在，
  // 前端认不出来 —— 只能靠这个能力位在顶部提示重启。
  assert.match(text, /capabilities:\s*\[[^\]]*'patrol\.autoPerChannel'[^\]]*\]/, '契约里要有每平台定时巡检的能力位');
  // 渠道级开关（巡逻页每个平台块那一枚）也是「旧后端不认就点了没反应」的那一类，
  // 必须放进契约：缺了就在顶部提示重启 DSH，而不是让人对着一个死开关点半天。
  assert.match(
    text,
    /capabilities:\s*\[[^\]]*'patrol\.channelSwitch'[^\]]*\]/,
    '契约里要有渠道级开关的能力位',
  );
  // 固定操作范围（v0.20）：旧后端的 /patrol 没有 channels[*].storeScope、POST /settings 也不认
  // patrol.storeScope。缺能力位时「操作范围」区块会整块不画，不提示的话人只会以为功能没做。
  assert.match(
    text,
    /capabilities:\s*\[[^\]]*'patrol\.storeScope'[^\]]*\]/,
    '契约里要有固定操作范围的能力位',
  );
  // 退化回「只要 /meta 不 404 就算同步」是错的：旧宿主半的 /meta 是存在的。
  assert.equal(
    /await get\('\/meta'\);\s*\n\s*hostMismatch = false;/.test(text),
    false,
    '不能再只看 /meta 是否 404',
  );
});

test('定时巡检已经下沉到每个平台块里，页面顶层不再有独立的「定时巡检」面板', () => {
  const text = fs.readFileSync(path.join(ASSETS, 'js', 'page-patrol.js'), 'utf8');
  // 顶层那个面板的容器 id 必须消失：留着它就说明面板又回到页面最上面去了。
  assert.equal(text.includes("id: 'patrol-auto'"), false, '独立的定时巡检容器应该已经移除');
  // 每个平台一份：按渠道画，并且必须挂在平台块里被调用（renderSources 里）。
  assert.match(text, /function autoPlanSection\(channel, auto\)/, '要有「按渠道画出一份计划」的函数');
  assert.match(text, /autoPlanSection\(channel, auto\)/, '它必须挂在平台块里被调用');
  // 保存时提交的必须是「渠道 id → 计划」这一层，只提交当前这个平台。
  assert.match(text, /autoPatrol:\s*\{\s*channels:\s*\{/, '保存要提交按渠道的计划');
  // 「这个平台只巡检哪几家」= 服务端读的 storeIds，界面上要能选。
  assert.match(text, /storeIds/, '要能选这个平台只巡检哪几家');
});

test('巡逻页按「本账号的紫鸟店铺列表」收起没有店铺的渠道', () => {
  const text = fs.readFileSync(path.join(ASSETS, 'js', 'page-patrol.js'), 'utf8');
  // 判据抽成纯函数（test/platform-summary.test.js 单独断言），页面只负责用它。
  assert.match(text, /channelsWithoutStores/, '要按扫描结果算哪些渠道没有店铺');
  assert.match(text, /function visibleChannels\(\)/, '要有「这一屏画哪些渠道」的唯一出口');
  // 渲染循环必须走这份清单：改回遍历全部渠道，就等于这个功能没生效。
  assert.match(text, /for \(const channel of visible\) \{/, '渠道块循环要用可见清单');
  // 收起了就要能再打开，并且这个偏好按浏览器存（不进 settings，免得「我把别人的界面改了」）。
  assert.match(text, /showEmptyChannels/, '要能切回「显示本账号没有店铺的渠道」');
  assert.match(text, /cs\.patrol\.showEmptyChannels/, '偏好存 localStorage');
});

test('巡逻页每个平台块都画一枚启用/停用开关，且旧后端下不画死开关', () => {
  const text = fs.readFileSync(path.join(ASSETS, 'js', 'page-patrol.js'), 'utf8');
  // 开关本体：写进 settings.channelEnabled，走 POST /settings 立即生效。
  assert.match(text, /function toggleChannel\(channel, enabled\)/, '要有切渠道开关的动作');
  assert.match(text, /channelEnabled:\s*\{\s*\[channel\.id\]: enabled\s*\}/, '提交的是这一条渠道的键');
  assert.match(text, /class: 'toggle'[\s\S]{0,600}toggleChannel\(channel, event\.target\.checked\)/, '平台块里要画出开关');
  // 旧后端（没有 channels[*].channelEnabled）下**不画**：画了也是点了没反应。
  assert.match(text, /const canSwitch = typeof channel\.switchOn === 'boolean'/, '要按能力位决定画不画');
  // 每个渠道一行开关，不是全局一个 —— 关键词是「channel.id」，不是写死的某个平台。
  assert.equal(/channelEnabled:\s*\{\s*amazon:/.test(text), false, '不能写死某个平台');
});

test('巡逻页的「操作范围」：按能力位画、默认勾选受 channel.storeScope 限制、保存只提交本渠道', () => {
  const text = fs.readFileSync(path.join(ASSETS, 'js', 'page-patrol.js'), 'utf8');
  // 旧后端（没有能力位）整块不画：画了也读不到 storeScope，点了只会静默无效。
  assert.match(text, /function scopeSection\(channel, items\)/, '要有「操作范围」区块');
  assert.match(text, /hasCapability\('patrol\.storeScope'\)/, '要按 /meta 能力位决定画不画');
  // 两种摘要口径都要在：只有「全部」或只有「固定」都会让人分不清当前是哪种状态。
  assert.equal(text.includes('操作范围：全部 '), true, '摘要要能说「操作范围：全部 N 家」');
  assert.equal(text.includes('固定只操作 '), true, '摘要要能说「固定只操作 K 家（共 N 家）」');
  assert.equal(text.includes('一个都不勾 = 全部'), true, '要写明「一个都不勾 = 全部」的口径');
  // 默认勾选与勾选格都按 channel.storeScope 过滤（字段缺失按 []，= 不限定，见契约 1.2）。
  assert.match(text, /scopeKeys\(channel\.storeScope\)/, '默认勾选要引用 channel.storeScope');
  // 范围外的店不画成勾选框：必须明说「不会巡逻」，并标出还有几家。
  assert.equal(text.includes('不会巡逻'), true, '范围外的店要明说「不会巡逻」');
  assert.equal(text.includes('不在操作范围内'), true, '要标出范围外还有几家');
  // 只提交当前渠道这一个键：整份提交会把别的渠道此刻正在改的范围一起冲掉（契约 1.4）。
  assert.match(
    text,
    /patrol:\s*\{\s*storeScope:\s*\{\s*\[channel\.id\]: ids\s*\}\s*\}/,
    '保存只提交本渠道的 storeScope',
  );
  assert.match(text, /post\('\/settings'/, '保存走 POST /settings');
  assert.match(text, /clear \? \[\] :/, '「清除（改为全部）」要提交空数组');
  // 外壳会定时重画：范围草稿必须存在 state 里，正在勾的内容才不会被冲掉。
  assert.match(text, /scopeDrafts/, '范围草稿要存在 state 里');
});

test('客服用量页接进工作台：路由、懒加载、render 契约一条不缺', () => {
  const main = fs.readFileSync(path.join(ASSETS, 'js', 'main.js'), 'utf8');
  // 路由项必须与外壳的两级导航对得上：group 决定归属一级导航，label 是二级页签名。
  assert.match(
    main,
    /\{ hash: '#\/work\/agents', group: 'work', label: '客服用量', load: \(\) => import\('\.\/page-agents\.js'\) \}/,
    '路由表里必须有 #/work/agents，并且按需加载 page-agents.js',
  );
  // 「客服用量」与「统计」是两件事，别合并成一个页签。
  assert.match(main, /label: '统计'/, '原有的统计页签不能被替代');
  // 旧后端没有 /sync/status 与 /health.sync：不给能力位的话，设置页那张卡会静默消失。
  assert.match(main, /capabilities:\s*\[[^\]]*'sync\.identity'[^\]]*\]/, '契约里要有身份同步的能力位');
  assert.match(main, /missing\.push\('\/api\/health 的 sync'\)/, 'health 里缺 sync 时要能提示重启');

  const page = fs.readFileSync(path.join(ASSETS, 'js', 'page-agents.js'), 'utf8');
  assert.match(page, /export async function render\(/, 'page-agents.js 必须导出 render');
  assert.match(page, /from '\.\/dom\.js'/, '要用外壳的 DOM 小工具，而不是自己造节点');
  // 口径：未绑定设备单列，并且必须明说它不算进任何人。
  assert.match(page, /不计入任何客服/, '未绑定设备要标注「不计入任何客服」');
  assert.match(page, /unbound/, '要单独处理 unbound 那一组');
  // 时间窗口 7 / 14 / 30 三档。
  for (const days of ["'7'", "'14'", "'30'"]) {
    assert.ok(page.includes(`value: ${days}`), `缺 ${days} 天这一档窗口`);
  }
  // 取数必须走**插件自己的代理**：控制台在 DSH 源、平台在另一个站，平台会话 cookie 是
  // SameSite=Strict，跨站 fetch 既带不上 cookie 也没有 CORS 头 —— 直连永远拿不到数据。
  assert.match(page, /get\('\/agents'/, '数据来自插件代理 GET /agents');
  assert.equal(/cs-usage\/agents/.test(page), false, '不能再直连平台接口');
  assert.equal(/\bfetch\(/.test(page), false, '这一页不该自己发跨站请求（一律走 api.js）');
  // 四种形状（都是 HTTP 200）都要认：没配置 / 令牌失效 / 平台不可用 / 正常。
  assert.match(page, /configured === false/, '要认「没配置」');
  assert.match(page, /authorized === false/, '要认「令牌失效」');
  assert.match(page, /error === true/, '要认「平台暂时不可用」');
  assert.match(page, /filters/, '正常形状里带 from/to');
  for (const kind of ['unconfigured', 'unauthorized', 'error']) {
    assert.ok(page.includes(`${kind}: {`), `缺「${kind}」这一种形状的提示文案`);
  }
  // 未绑定设备在平台侧是**一个对象**，不是数组；摊平时不能把它丢掉。
  assert.match(page, /function flattenUnbound\(/, '要有把 unbound 摊平成数组的那一步');
  // CSV 必须在浏览器里生成，不依赖平台的 CSV 路由（那条要平台登录态，跨站拿不到）。
  assert.match(page, /new Blob\(/, 'CSV 用 Blob 在本地生成');
  assert.equal(/agents\.csv/.test(page), false, '不能依赖平台的 CSV 路由');
  // 客服名在平台那边叫 name，CSV 表头那列叫「客服」：只按 row.label 取会导出一整列空白。
  assert.match(page, /column\.key === 'label'\) return csvCell\(agentName\(row\)\)/, 'CSV 的客服列要认 name / label 两种字段名');
  assert.match(page, /导出 CSV/, '要有 CSV 导出按钮');
  // 不写 innerHTML：这一页渲染的全是平台回传的客服名与设备名。
  assert.equal(/innerHTML/.test(page), false, 'page-agents.js 不能写 innerHTML');
});

test('设置页有「身份与同步」：令牌只进不回显，三个动作各走各的接口', () => {
  const text = fs.readFileSync(path.join(ASSETS, 'js', 'page-settings.js'), 'utf8');
  assert.match(text, /function identityCard\(/, '要有「身份与同步」那张卡');
  assert.match(text, /card\('身份与同步'/, '卡片标题固定');
  // 绑定 / 解绑 / 立即同步：路径写死在这里，服务端改了接口这里必须跟着改。
  // 绑定用 call() 而不是 post()：它要单独指定更长的超时（服务端会先向平台验一次令牌）。
  assert.match(text, /call\('POST', '\/identity\/token'/, '绑令牌走 POST /identity/token');
  assert.match(text, /del\('\/identity\/token'\)/, '解绑走 DELETE /identity/token');
  assert.match(text, /post\('\/sync\/now'/, '立即同步走 POST /sync/now');
  assert.match(text, /get\('\/sync\/status'\)/, '同步状态来自 GET /sync/status');
  // 平台地址**不能**走 POST /settings：applySettings 对 sync 是整块替换，提交 { sync: { baseUrl } }
  // 会把 tokenHash / installationId 一起抹掉（表现为「填完地址，令牌就变未绑定」）。
  assert.equal(/post\('\/settings', \{ sync:/.test(text), false, '不能从设置页整块写 settings.sync');
  assert.match(text, /'验证并绑定'/, '按钮文案');
  assert.match(text, /'解绑'/, '按钮文案');
  // 令牌输入框必须是密码框，且**不预填**：明文令牌一旦被写回 DOM，就等于把「只读指纹」
  // 这条约束绕过去了（截图、录屏、浏览器自动填充都可能把它带出去）。
  assert.match(text, /type: 'password'/, '令牌要输进密码框');
  assert.equal(/id: 'sync-token',[^}]*value: [^']/.test(text), false, '令牌输入框不能预填任何值');
  // 旧后端下不画这张卡：画一张全是「—」的卡只会让人以为是自己没配好。
  assert.match(text, /if \(!summary && !full\) return null;/, '没有 sync 数据就不画卡');
  // 数据源：/sync/status 是字段全的那份，/health.sync 只是摘要，两份都要读。
  assert.match(text, /health\?\.sync/, '要读 /health 里的同步摘要');
  assert.match(text, /function reloadSync\(/, '要有单独重拉同步状态的入口');
  // 全量状态失败不该拖垮整页设置：用 allSettled，不让 /sync/status 的失败冒成整页错误。
  assert.match(text, /Promise\.allSettled/, '三个请求要各自成败，互不拖累');
});

test('客服用量页的样式追加在 app.css 末尾，只新增选择器', () => {
  const css = fs.readFileSync(path.join(ASSETS, 'app.css'), 'utf8');
  assert.match(css, /\.agents-kpis\s*\{/, '要有指标排的样式');
  assert.match(css, /\.agents-unbound\s*\{/, '要有未绑定设备的样式');
  assert.match(css, /\.sync-actions\s*\{/, '要有身份同步按钮区的样式');
  assert.match(css, /input\[type="password"\]/, '令牌输入框要跟主题一致');
  // 复用的前提是既有令牌还在：新页不新起一套配色。
  for (const token of ['--cs-warn', '--cs-border', '--cs-kpi-accent']) {
    assert.ok(css.includes(token), `${token} 这套令牌应该还在被复用`);
  }
});

test('控制台页面里不出现任何绝对地址（必须走相对路径 + <base>）', async () => {
  const dir = path.join(ASSETS, 'js');
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith('.js'))) {
    const text = fs
      .readFileSync(path.join(dir, name), 'utf8')
      .replace(/\/\*\*[\s\S]*?\*\//g, '') // 去掉注释
      .replace(/https?:\/\/www\.w3\.org[^'"]*/g, ''); // SVG 命名空间是常量，不是要请求的地址
    assert.equal(/['"`]\/cs\//.test(text), false, `${name} 里写死了 /cs/ 前缀`);
    assert.equal(/https?:\/\//.test(text), false, `${name} 里有外部地址`);
  }
});

test('复盘页接进工作台：路由、能力位、render 契约一条不缺', () => {
  const main = fs.readFileSync(path.join(ASSETS, 'js', 'main.js'), 'utf8');
  // 路由项与外壳的两级导航对得上：group 决定归属，label 是二级页签名。
  assert.match(
    main,
    /\{ hash: '#\/work\/learning', group: 'work', label: '复盘', load: \(\) => import\('\.\/page-learning\.js'\) \}/,
    '路由表里必须有 #/work/learning，并且按需加载 page-learning.js',
  );
  // 旧后端没有 /learning/* 路由与草稿的 outcome 字段：不给能力位的话，复盘页会整块空着。
  assert.match(main, /capabilities:\s*\[[^\]]*'learning\.weekly'[^\]]*\]/, '契约里要有每周复盘的能力位');

  const page = fs.readFileSync(path.join(ASSETS, 'js', 'page-learning.js'), 'utf8');
  // 五条读接口 + 三个写接口：路径写死在这里，服务端改了接口这里必须跟着改。
  for (const endpoint of [
    '/learning/status',
    '/learning/report',
    '/learning/profile',
    '/learning/outcomes',
    '/learning/run',
    '/learning/compact',
  ]) {
    assert.ok(page.includes("'" + endpoint + "'"), '缺接口 ' + endpoint);
  }
  assert.match(page, /get\('\/learning\/status'\)/, '状态来自 GET /learning/status');
  assert.match(page, /get\('\/learning\/report'/, '报告来自 GET /learning/report');
  assert.match(page, /get\('\/learning\/profile'\)/, '画像来自 GET /learning/profile');
  assert.match(page, /'\/learning\/outcomes'/, '逐条结果来自 GET /learning/outcomes');
  assert.match(page, /post\('\/learning\/run'/, '立即复盘走 POST /learning/run');
  assert.match(page, /post\('\/learning\/compact'/, '立即压缩走 POST /learning/compact');
  assert.match(page, /patch\('\/learning\/rules\/' \+ encodeURIComponent\(id\)/, '规则动作走 PATCH /learning/rules/:id');
  for (const action of ["'adopt'", "'dismiss'", "'disable'", "'enable'"]) {
    assert.ok(page.includes(action), `规则动作缺 ${action}`);
  }
  // /learning/report 返回的是 { report, status }：直接把 data 当 report 会画出「全是 —」的一页。
  assert.match(page, /data\?\.report/, '报告要从 data.report 取，不能把 data 当 report');
  // 逐条结果的五种信号筛选一个不能少（'all' 在 toQuery 里跳过）。
  for (const signal of ["'confirmed'", "'proxy'", "'observedEdit'", "'unused'", "'unconfirmed'"]) {
    assert.ok(page.includes(signal), `信号筛选缺 ${signal}`);
  }
  // 缺数据画空态，不崩；没有数字不许拿 0 冒充（用 format.js 的 DASH/num/pct）。
  assert.match(page, /emptyState\(/, '缺数据要画空态');
  assert.match(page, /from '\.\/format\.js'/, '数字格式化要用 format.js');
  assert.match(page, /from '\.\/dom\.js'/, '要用外壳的 DOM 小工具');
  assert.match(page, /export async function render\(/, 'page-learning.js 必须导出 render');
  assert.match(page, /ctx\?\.registerRefresh\?\.\(/, '要把 refresh 注册给外壳');
  // 草稿 id 是「点了复制」，不是跳转（跳转会把没记完的复盘打断）。
  assert.match(page, /copy\(id\)/, '点逐条结果要复制草稿 id');
  // 取数一律走 api.js（统一带令牌、超时、信封解包）；这一页不该自己发 fetch。
  assert.equal(/\bfetch\(/.test(page), false, '这一页不该自己发请求（一律走 api.js）');
  assert.equal(/innerHTML/.test(page), false, 'page-learning.js 不能写 innerHTML');
});

test('设置页有「每周复盘与自动学习」：五个控件，保存时带 learning 块', () => {
  const text = fs.readFileSync(path.join(ASSETS, 'js', 'page-settings.js'), 'utf8');
  assert.match(text, /function learningCard\(/, '要有「每周复盘与自动学习」卡片');
  assert.match(text, /card\('每周复盘与自动学习'/, '卡片标题固定');
  // 状态摘要来自 /learning/status；旧后端拿不到就省略，不拖垮整页。
  assert.match(text, /get\('\/learning\/status'\)/, '状态摘要来自 GET /learning/status');
  assert.match(text, /Promise\.allSettled/, '学习状态失败不能拖垮整页设置');
  // 五个控件：开关 / 档位 / 周几 / 时刻 / 窗口天数。
  // 控件 id 同时出现在渲染与「保存时按 id 取值」两处，所以直接按字符串查。
  for (const id of ['learning-enabled', 'learning-apply-mode', 'learning-weekday', 'learning-time', 'learning-window-days']) {
    assert.ok(text.includes("'" + id + "'"), '缺控件 ' + id);
  }
  // 三个套用档位都要能选到（中文标签由页面给，协议值发给服务端）。
  for (const mode of ["off: '", "review: '", "safe: '"]) {
    assert.ok(text.includes(mode), `套用档位缺 ${mode}`);
  }
  // 周一到周日，值必须是 1..7（与 ISO 周对齐）。
  assert.match(
    text,
    /const WEEKDAY_LABEL = \['周一', '周二', '周三', '周四', '周五', '周六', '周日'\]/,
    '周几下拉要有周一到周日',
  );
  assert.match(text, /min: '7'/, '窗口天数下限 7');
  assert.match(text, /max: '30'/, '窗口天数上限 30');
  // 保存 body 带 learning 块；窗口与时刻在浏览器里先校验（服务端非法值会静默退回默认）。
  assert.match(text, /learning,\s*\n\s*\}\)/, '保存 body 要带 learning 块');
  assert.match(text, /function learningPatch\(/, '要有 learning 补丁的读取/校验');
  // 卡片要排在「数据与存储」之后、身份卡之前（学习记忆体也是数据）。
  const gridOrder = text.slice(text.indexOf('function renderBody()'));
  assert.ok(
    gridOrder.indexOf('dataCard(health)') < gridOrder.indexOf('learningCard()')
      && gridOrder.indexOf('learningCard()') < gridOrder.indexOf('identity,'),
    '学习卡要排在数据卡之后、身份卡之前',
  );
});

test('草稿抽屉能记录发出结果（只记事，不发送）', () => {
  const text = fs.readFileSync(path.join(ASSETS, 'js', 'page-patrol.js'), 'utf8');
  // 三种动作 + 「改过发出」的确认按钮。
  for (const label of ['原样发出', '改过发出', '没用这份', '确认记录']) {
    assert.ok(text.includes(label), `缺动作 ${label}`);
  }
  // 接口只写本地草稿库：POST /drafts/:id/outcome，入参是 sent / unused。
  assert.match(text, /'\/outcome'/, '记录走 POST /drafts/:id/outcome');
  assert.match(text, /kind: 'sent'/, '原样/改过发出都传 kind: sent');
  assert.match(text, /kind: 'unused'/, '没用这份传 kind: unused');
  assert.match(text, /overwrite: true/, '更正已有记录要带 overwrite: true');
  // 严禁任何真正的发送动作：这条线只记录结果，发送必须由人在平台上点。
  assert.equal(/\/send'/.test(text), false, '不能调用任何发送接口');
  assert.equal(/clickSend|\.click\(\)\s*;?\s*\/\/\s*send/.test(text), false, '不能替人点平台发送按钮');
  // 列表与详情都要能看出结果；已批准/已填入但没记录的要标「待确认发出」。
  for (const label of ['原样采用', '修改后采用', '未使用', '待确认发出']) {
    assert.ok(text.includes(label), `缺徽章文案 ${label}`);
  }
  assert.match(text, /function pendingOutcome\(/, '要算「待确认发出」的判据');
  assert.match(text, /function outcomeBadge\(/, '列表行要有结果徽章');
  // 学习套用条数要出现在详情里。
  assert.match(text, /条学习规则/, '详情要显示本次套用了几条学习规则');
  // 已有 outcome 时先展示结果，更正必须二次确认（window.confirm）。
  assert.match(text, /更正结果/, '要有「更正」入口');
  assert.equal(/button\('发送/.test(text), false, '不能出现任何「发送」按钮（发送只能人在平台上点）');
});
