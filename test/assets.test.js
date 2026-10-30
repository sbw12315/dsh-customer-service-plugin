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
  for (const name of ['page-patrol.js', 'page-stats.js', 'page-queue.js', 'page-settings.js', 'page-agents.js']) {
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
