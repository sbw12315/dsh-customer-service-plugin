import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeLearningSettings, mergePatrolSettings, mergeSyncSettings } from '../lib/index.js';
import {
  DEFAULT_SETTINGS,
  DEFAULT_SYNC_BASE_URL,
  MAIL_CHANNEL_ID,
  ensureDataDir,
  isChannelEnabled,
  loadSettings,
  normalizeLearning,
  normalizeSettings,
  normalizeStoreScopes,
  parseArgs,
  parseChannelEnabled,
  parseMailboxes,
  readJson,
  saveSettings,
  settingsDir,
  writeJsonAtomic,
} from '../lib/settings.js';

/** 建一个一次性临时目录。 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cs-settings-'));
}

test('normalizeSettings 收敛非法输入并补默认值', () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings({ cliPaths: 'nope' }).cliPaths, { ziniao: null, lark: null });
  assert.deepEqual(normalizeSettings({ cliArgs: 'nope' }).cliArgs, { ziniao: [], lark: [] });
  const cleaned = normalizeSettings({
    dataDir: '  /tmp/x  ',
    cliPaths: { ziniao: ' /opt/z ', lark: '' },
    timezone: '',
  });
  assert.equal(cleaned.dataDir, '/tmp/x');
  assert.equal(cleaned.cliPaths.ziniao, '/opt/z');
  assert.equal(cleaned.cliPaths.lark, null);
  assert.equal(cleaned.timezone, DEFAULT_SETTINGS.timezone);
});

test('parseArgs 同时接受数组与界面手输的字符串', () => {
  assert.deepEqual(parseArgs(['--profile', 'x']), ['--profile', 'x']);
  assert.deepEqual(parseArgs('  --profile   example-lark-profile  '), [
    '--profile',
    'example-lark-profile',
  ]);
  // 带空格的片段用引号包裹
  assert.deepEqual(parseArgs('--title "hello world" -v'), ['--title', 'hello world', '-v']);
  assert.deepEqual(parseArgs(''), []);
  assert.deepEqual(parseArgs(null), []);
  assert.deepEqual(parseArgs(['', '  ', '--a']), ['--a']);
});

test('parseMailboxes 接受数组与界面手输的字符串，按小写去重并丢掉非地址片段', () => {
  assert.deepEqual(parseMailboxes(['support@fusou.vip']), ['support@fusou.vip']);
  assert.deepEqual(parseMailboxes('support@fusou.vip, cs@jinmukeji.com'), [
    'support@fusou.vip',
    'cs@jinmukeji.com',
  ]);
  // 大小写不同的同一个地址只留一条，保留先出现的写法
  assert.deepEqual(parseMailboxes(['Support@fusou.vip', 'support@fusou.VIP']), ['Support@fusou.vip']);
  // 没有 @ 的片段（手输时常见）直接丢掉，不当成邮箱
  assert.deepEqual(parseMailboxes('support@fusou.vip 随便写的 123'), ['support@fusou.vip']);
  assert.deepEqual(parseMailboxes(''), []);
  assert.deepEqual(parseMailboxes(null), []);
});

test('飞书邮箱渠道默认关闭，只有显式打开才启用', () => {
  assert.equal(DEFAULT_SETTINGS.mailEnabled, false);
  assert.equal(normalizeSettings({}).mailEnabled, false, '没写这个字段 = 关闭');
  assert.equal(normalizeSettings({ mailboxes: 'support@fusou.vip' }).mailEnabled, false, '配了邮箱也仍然是关的');
  assert.equal(normalizeSettings({ mailEnabled: true }).mailEnabled, true);
  assert.equal(normalizeSettings({ mailEnabled: false }).mailEnabled, false);
});

test('渠道级开关：稀疏表 + 逐渠道默认值，mailEnabled 只是它的派生镜像', () => {
  // 出厂不写任何渠道：默认值由适配器声明（店铺类开、飞书邮箱关），
  // 写进文件就会把「没设过」和「显式设成默认」抹平，将来改默认值也对老用户失效。
  assert.deepEqual(DEFAULT_SETTINGS.channelEnabled, {});
  assert.deepEqual(normalizeSettings({}).channelEnabled, {}, '没设过就是空表，不是一张全 true 的表');

  const normalized = normalizeSettings({ channelEnabled: { amazon: false, tiktok: true } });
  assert.deepEqual(normalized.channelEnabled, { amazon: false, tiktok: true });

  // mailEnabled 是**派生值**：读出来给老前端用，真值在 channelEnabled 里。
  assert.equal(normalizeSettings({ channelEnabled: { 'lark-mail': true } }).mailEnabled, true);
  assert.equal(normalizeSettings({ channelEnabled: { 'lark-mail': false } }).mailEnabled, false);
  // 两条来源同时出现时，channelEnabled 赢（新的那一个入口说了算）。
  assert.equal(
    normalizeSettings({ mailEnabled: true, channelEnabled: { 'lark-mail': false } }).mailEnabled,
    false,
  );
  // 老设置文件只有 mailEnabled：照样认。
  assert.equal(normalizeSettings({ mailEnabled: true }).mailEnabled, true);
});

test('parseChannelEnabled：丢掉非法键、非布尔值按真值收敛，坏输入不抛', () => {
  assert.deepEqual(parseChannelEnabled(null), {});
  assert.deepEqual(parseChannelEnabled('nope'), {});
  assert.deepEqual(parseChannelEnabled(['amazon']), {}, '数组形状不对，整块丢掉');
  assert.deepEqual(parseChannelEnabled({ '  amazon  ': false, '': true, '  ': true }), { amazon: false });
  // 只有显式 false 才算关（与 isChannelEnabled 的判据同一套规则），其余一律算开。
  assert.deepEqual(parseChannelEnabled({ amazon: 0, tiktok: 'yes' }), { amazon: true, tiktok: true });
  assert.deepEqual(parseChannelEnabled({ amazon: false, tiktok: null }), { amazon: false, tiktok: true });
});

test('isChannelEnabled：渠道开关的唯一判据（新键 > 老 mailEnabled > 出厂默认）', () => {
  // 没设过：走调用方给的默认值（店铺类 true、邮箱 false）。
  assert.equal(isChannelEnabled({ channelEnabled: {} }, 'amazon'), true);
  assert.equal(isChannelEnabled({}, 'lark-mail', false), false);
  // 显式设过：无论是哪个渠道，以它为准。
  assert.equal(isChannelEnabled({ channelEnabled: { amazon: false } }, 'amazon'), false);
  assert.equal(isChannelEnabled({ channelEnabled: { amazon: true } }, 'amazon'), true);
  // 老设置文件里邮箱渠道的开关叫 mailEnabled。
  assert.equal(isChannelEnabled({ mailEnabled: true }, MAIL_CHANNEL_ID, false), true);
  assert.equal(isChannelEnabled({ mailEnabled: false }, MAIL_CHANNEL_ID, false), false);
  // 新键赢过老键 —— 否则巡逻页那枚开关会出现「点了没反应」。
  assert.equal(
    isChannelEnabled({ mailEnabled: true, channelEnabled: { [MAIL_CHANNEL_ID]: false } }, MAIL_CHANNEL_ID, false),
    false,
  );
  // 老键只对邮箱渠道有效，不会顺手把别的渠道也关掉。
  assert.equal(isChannelEnabled({ mailEnabled: false }, 'amazon'), true);
  assert.equal(isChannelEnabled(undefined, 'amazon'), true, 'settings 为空也不能抛');
});

test('normalizeSettings 收敛 patrol 邮箱列表，默认不巡逻任何邮箱', () => {
  assert.deepEqual(DEFAULT_SETTINGS.mailboxes, []);
  assert.deepEqual(normalizeSettings({}).mailboxes, []);
  assert.deepEqual(normalizeSettings({ mailboxes: 'support@fusou.vip cs@jinmukeji.com' }).mailboxes, [
    'support@fusou.vip',
    'cs@jinmukeji.com',
  ]);
});

test('normalizeSettings 把 cliArgs 的字符串写法收敛成数组', () => {
  const normalized = normalizeSettings({
    cliArgs: { lark: '--profile example-lark-profile', ziniao: ['--x'] },
  });
  assert.deepEqual(normalized.cliArgs.lark, ['--profile', 'example-lark-profile']);
  assert.deepEqual(normalized.cliArgs.ziniao, ['--x']);
});

test('normalizeSettings：CLI 开关默认都启用，也能逐个关掉', () => {
  assert.deepEqual(DEFAULT_SETTINGS.cliEnabled, { ziniao: true, lark: true });
  assert.deepEqual(normalizeSettings({}).cliEnabled, { ziniao: true, lark: true });
  // 只提交一个键时，另一个必须保持默认，不能被一起抹掉。
  assert.deepEqual(normalizeSettings({ cliEnabled: { lark: false } }).cliEnabled, {
    ziniao: true,
    lark: false,
  });
  // 非布尔值按真值收敛；整个字段不是对象时退回默认。
  assert.deepEqual(normalizeSettings({ cliEnabled: { ziniao: 0 } }).cliEnabled, {
    ziniao: false,
    lark: true,
  });
  assert.deepEqual(normalizeSettings({ cliEnabled: 'nope' }).cliEnabled, { ziniao: true, lark: true });
});

test('normalizeSettings：定时巡检 = 全局默认计划 + 每个平台一份自己的计划', () => {
  // 出厂：全局默认（关闭、三档），没有任何平台单独设置过。
  assert.deepEqual(normalizeSettings({}).autoPatrol, {
    enabled: false,
    times: ['09:00', '14:00', '20:00'],
    channels: {},
  });
  // 旧版（v0.10 及以前）的写法原样继承成全局默认计划：升级不改变行为。
  const legacy = normalizeSettings({ autoPatrol: { enabled: true, times: ['08:30'] } });
  assert.equal(legacy.autoPatrol.enabled, true);
  assert.deepEqual(legacy.autoPatrol.times, ['08:30']);
  assert.deepEqual(legacy.autoPatrol.channels, {}, '旧版没有平台这一层');

  const normalized = normalizeSettings({
    autoPatrol: {
      enabled: true,
      times: '08:00 08:00 09:00',
      channels: {
        amazon: { enabled: true, times: ['20:00', '09:00'], storeIds: 's1, s2' },
        tiktok: { times: ['10:00'] },
        '   ': { enabled: true },
      },
    },
  });
  assert.deepEqual(normalized.autoPatrol.times, ['08:00', '09:00'], '全局默认计划照样去重排序');
  assert.deepEqual(Object.keys(normalized.autoPatrol.channels), ['amazon', 'tiktok'], '空键丢掉');
  assert.deepEqual(normalized.autoPatrol.channels.amazon, {
    enabled: true,
    times: ['09:00', '20:00'],
    storeIds: ['s1', 's2'],
  });
  // 有自己的计划就不再继承全局：没写的字段按「关闭 / 空」处理，而不是悄悄用全局那份。
  assert.deepEqual(normalized.autoPatrol.channels.tiktok, {
    enabled: false,
    times: ['10:00'],
    storeIds: [],
  });
  // 坏输入不许抛：整块退化成空计划表。
  assert.deepEqual(normalizeSettings({ autoPatrol: { channels: 'nope' } }).autoPatrol.channels, {});
  assert.deepEqual(normalizeSettings({ autoPatrol: ['amazon'] }).autoPatrol.channels, {});
});

test('settingsDir 优先 DSH_CS_DIR，其次显式 profile，最后环境变量推导', () => {
  assert.equal(settingsDir({ DSH_CS_DIR: '/tmp/cs', DSH_HOME: '/tmp/home' }), path.resolve('/tmp/cs'));
  assert.equal(
    settingsDir({ DSH_HOME: '/tmp/home', DSH_PROFILE: 'p' }),
    path.join(path.resolve('/tmp/home'), 'customer-service', 'p'),
  );
  assert.equal(
    settingsDir({ DSH_HOME: '/tmp/home', DSH_PROFILE: 'desktop' }, 'cs-web'),
    path.join(path.resolve('/tmp/home'), 'customer-service', 'cs-web'),
  );
});

test('loadSettings 接受显式 profile，用来隔离多个 DSH 实例的数据目录', () => {
  const home = tempDir();
  const env = { DSH_HOME: home, DSH_PROFILE: 'desktop' };
  const a = loadSettings({ env, profile: 'cs-web' });
  const b = loadSettings({ env, profile: 'desktop' });
  assert.notEqual(a.file, b.file);
  assert.ok(a.file.includes(path.join('customer-service', 'cs-web')));
  assert.ok(b.file.includes(path.join('customer-service', 'desktop')));
});

test('writeJsonAtomic 原子写入并保留完整内容', () => {
  const dir = tempDir();
  const file = path.join(dir, 'a.json');
  writeJsonAtomic(file, { b: 1, a: [1, 2] });
  assert.deepEqual(readJson(file, null), { b: 1, a: [1, 2] });
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
});

test('readJson 遇到坏文件退化成 fallback 而不抛异常', () => {
  const dir = tempDir();
  const file = path.join(dir, 'broken.json');
  fs.writeFileSync(file, '{not json', 'utf8');
  assert.equal(readJson(file, 'fallback'), 'fallback');
  assert.equal(readJson(path.join(dir, 'missing.json'), null), null);
});

test('loadSettings：首次运行给出默认设置，保存后能读回来', () => {
  const dir = tempDir();
  const first = loadSettings({ env: {}, dir });
  assert.equal(first.firstRun, true);
  assert.equal(first.dataDir, path.resolve(dir));
  assert.equal(first.file, path.join(dir, 'settings.json'));

  saveSettings(first.file, { ...first.settings, timezone: 'UTC', cliPaths: { ziniao: '/bin/z', lark: null } });
  const second = loadSettings({ env: {}, dir });
  assert.equal(second.firstRun, false);
  assert.equal(second.settings.timezone, 'UTC');
  assert.equal(second.settings.cliPaths.ziniao, '/bin/z');
});

test('loadSettings：dataDir 字段把大数据目录指到别处，而设置文件位置不动', () => {
  const dir = tempDir();
  const other = tempDir();
  const first = loadSettings({ env: {}, dir });
  saveSettings(first.file, { ...first.settings, dataDir: other });
  const second = loadSettings({ env: {}, dir });
  assert.equal(second.file, path.join(dir, 'settings.json'));
  assert.equal(second.dataDir, path.resolve(other));
});

test('normalizeLearning：默认值、非法值回落、窗口/半衰期/权重夹紧', () => {
  assert.deepEqual(normalizeLearning(null), DEFAULT_SETTINGS.learning);
  // 非法 applyMode / 非法时刻 → 回默认；不要猜。
  const bad = normalizeLearning({
    applyMode: 'aggressive',
    windowDays: 999,
    schedule: { weekday: 9, time: '25:99', monthlyDay: 99, monthlyTime: 'x' },
    recencyHalfLifeDays: 0,
    seasonalWeight: 9,
  });
  assert.equal(bad.applyMode, 'safe');
  assert.equal(bad.windowDays, 30);
  assert.equal(bad.schedule.weekday, 7);
  assert.equal(bad.schedule.time, '09:30');
  assert.equal(bad.schedule.monthlyDay, 28);
  assert.equal(bad.schedule.monthlyTime, '09:45');
  assert.equal(bad.recencyHalfLifeDays, 1);
  assert.equal(bad.seasonalWeight, 0.5);
  // 合法但需要归一化：9:05 / 0.3 / off
  const ok = normalizeLearning({
    enabled: false,
    applyMode: 'off',
    windowDays: 14,
    schedule: { weekday: 3, time: '9:05' },
    recencyHalfLifeDays: 7,
    seasonalWeight: 0.3,
  });
  assert.equal(ok.enabled, false);
  assert.equal(ok.applyMode, 'off');
  assert.equal(ok.windowDays, 14);
  assert.equal(ok.schedule.weekday, 3);
  assert.equal(ok.schedule.time, '09:05');
  assert.equal(ok.recencyHalfLifeDays, 7);
  assert.equal(ok.seasonalWeight, 0.3);
  // 只认显式布尔；字符串 "false" 不当成关闭，也不当成开启。
  assert.equal(normalizeLearning({ enabled: 'false' }).enabled, true);
});

test('mergeLearningSettings：只改窗口/开关时保留 schedule 与 applyMode', () => {
  const current = {
    enabled: true,
    applyMode: 'review',
    windowDays: 10,
    schedule: { weekday: 1, time: '09:30', monthlyDay: 1, monthlyTime: '09:45' },
    recencyHalfLifeDays: 5,
    seasonalWeight: 0.25,
  };
  const merged = mergeLearningSettings(current, { windowDays: 21, enabled: false });
  assert.equal(merged.windowDays, 21);
  assert.equal(merged.enabled, false);
  assert.equal(merged.applyMode, 'review', '没提交的键不能被清回默认');
  assert.deepEqual(merged.schedule, current.schedule, 'schedule 不能整块消失');
  const timed = mergeLearningSettings(current, { schedule: { weekday: 2 } });
  assert.equal(timed.schedule.weekday, 2);
  assert.equal(timed.schedule.time, '09:30', 'schedule 只提交一个键时其余保留');
});

test('ensureDataDir 建好子目录并只补种缺失的出厂剧本', () => {
  const dataDir = tempDir();
  const seedDir = tempDir();
  fs.writeFileSync(path.join(seedDir, 'tiktok.message.json'), '{"id":"tiktok.message"}', 'utf8');
  fs.writeFileSync(path.join(seedDir, 'ignore.txt'), 'x', 'utf8');

  const first = ensureDataDir(dataDir, seedDir);
  assert.deepEqual(first.playbooks.map((p) => path.basename(p)), ['tiktok.message.json']);
  for (const sub of ['drafts', 'playbooks', 'run', 'learning']) {
    assert.ok(fs.existsSync(path.join(dataDir, sub)), `缺少 ${sub}`);
  }

  // 用户改过的剧本不能被覆盖。
  const target = path.join(dataDir, 'playbooks', 'tiktok.message.json');
  fs.writeFileSync(target, '{"id":"tiktok.message","verified":true}', 'utf8');
  const second = ensureDataDir(dataDir, seedDir);
  assert.deepEqual(second.playbooks, []);
  assert.match(fs.readFileSync(target, 'utf8'), /"verified":true/);
});

/* ── 同步配置：逐键合并 + 服务端专属字段（task-1，lead 复核 #2） ──────────────────
 * applySettings 对顶层是 `{...settings, ...patch}`，对 sync 这种整个对象一起提交的字段就是**整块替换**。
 * 设置页只提交 `{ sync: { baseUrl } }` 会把 tokenHash / installationId 一起抹掉，
 * 表现为「填完平台地址，令牌变未绑定」。所以 sync 必须和 patrol / cliPaths 一样逐键并；
 * 另外 tokenHash / installationId 这类字段**不能让客户端写** —— 能写就能伪造身份。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 一份「已经绑好了令牌」的 sync 配置。 */
function boundSync() {
  return {
    enabled: true,
    baseUrl: 'https://cs.example.com',
    credentialFile: null,
    installationId: '11111111-1111-4111-8111-111111111111',
    supportAgentId: 'sa_1',
    label: '前台电脑',
    tokenHash: 'a'.repeat(64),
    fingerprint: 'ab12cd34',
    lastSuccessAt: null,
    lastError: null,
  };
}

test('mergeSyncSettings：只提交 baseUrl 时 tokenHash / installationId 仍然在', () => {
  const merged = mergeSyncSettings(boundSync(), { baseUrl: 'https://new.example.com/api' });
  assert.equal(merged.baseUrl, 'https://new.example.com/api', '提交的键生效');
  assert.equal(merged.tokenHash, 'a'.repeat(64), '令牌绑定不能被顺手抹掉');
  assert.equal(merged.installationId, '11111111-1111-4111-8111-111111111111');
  assert.equal(merged.fingerprint, 'ab12cd34');
  assert.equal(merged.supportAgentId, 'sa_1');
  assert.equal(merged.label, '前台电脑');
  assert.equal(merged.enabled, true, '没提交的开关保持原值');
});

test('mergeSyncSettings：只提交 enabled 时地址与令牌都还在', () => {
  const merged = mergeSyncSettings(boundSync(), { enabled: false });
  assert.equal(merged.enabled, false);
  assert.equal(merged.baseUrl, 'https://cs.example.com');
  assert.equal(merged.tokenHash, 'a'.repeat(64));
});

test('mergeSyncSettings：tokenHash / fingerprint / supportAgentId / label / installationId 一律忽略', () => {
  const evil = {
    tokenHash: 'b'.repeat(64),
    fingerprint: 'ffffffff',
    supportAgentId: 'someone-else',
    label: '别人的电脑',
    installationId: '22222222-2222-4222-8222-222222222222',
  };
  const merged = mergeSyncSettings(boundSync(), evil);
  assert.equal(merged.tokenHash, 'a'.repeat(64), 'tokenHash 不能由客户端写（能写就能伪造身份）');
  assert.equal(merged.fingerprint, 'ab12cd34');
  assert.equal(merged.supportAgentId, 'sa_1');
  assert.equal(merged.label, '前台电脑');
  assert.equal(merged.installationId, '11111111-1111-4111-8111-111111111111', 'installationId 只由服务端生成');
});

test('mergeSyncSettings：类型不合法 / 不认识的键都忽略，保留旧值而不是清空', () => {
  const base = boundSync();
  // enabled 必须是布尔：字符串 'false' 不能把它当成「关」。
  assert.equal(mergeSyncSettings(base, { enabled: 'false' }).enabled, true);
  // baseUrl 必须是字符串：数字不能把地址清成空。
  assert.equal(mergeSyncSettings(base, { baseUrl: 123 }).baseUrl, 'https://cs.example.com');
  assert.equal(mergeSyncSettings(base, { baseUrl: '' }).baseUrl, '', '空串是**有意**清掉地址，要认');
  // 不认识的键直接丢（不落进设置文件）。
  const merged = mergeSyncSettings(base, { nope: 'x', polluted: true });
  assert.equal('nope' in merged, false);
  assert.equal('polluted' in merged, false);
  // 坏输入不抛。
  assert.equal(mergeSyncSettings(boundSync(), null).tokenHash, 'a'.repeat(64));
  assert.equal(mergeSyncSettings(boundSync(), 'nope').tokenHash, 'a'.repeat(64));
  const fromEmpty = mergeSyncSettings(null, { enabled: true });
  assert.equal(fromEmpty.enabled, true);
  assert.equal(fromEmpty.tokenHash, null);
  assert.equal(fromEmpty.installationId, null);
});

test('mergeSyncSettings + normalizeSettings：合并结果经过白名单收敛后仍是合法设置', () => {
  const merged = normalizeSettings({ sync: mergeSyncSettings(boundSync(), { baseUrl: 'https://x.example/' }) });
  assert.equal(merged.sync.baseUrl, 'https://x.example', '末尾斜杠被 normalizeBaseUrl 去掉');
  assert.equal(merged.sync.tokenHash, 'a'.repeat(64));
  assert.equal(merged.sync.installationId, '11111111-1111-4111-8111-111111111111');
});

test('同步平台地址出厂就是填好的：一机一人部署不该每台手抄地址', () => {
  // 默认值来自 lib/settings.js 的 DEFAULT_SYNC_BASE_URL（可用 DSH_CS_SYNC_URL 覆盖）。
  assert.equal(DEFAULT_SETTINGS.sync.baseUrl, DEFAULT_SYNC_BASE_URL);
  assert.match(DEFAULT_SYNC_BASE_URL, /^https:\/\//);
  // 空 / 非法值都回落到默认：绑定令牌时只需要粘令牌这一件事。
  assert.equal(normalizeSettings({}).sync.baseUrl, DEFAULT_SYNC_BASE_URL);
  assert.equal(normalizeSettings({ sync: { baseUrl: '' } }).sync.baseUrl, DEFAULT_SYNC_BASE_URL);
  assert.equal(normalizeSettings({ sync: { baseUrl: 'ftp://nope' } }).sync.baseUrl, DEFAULT_SYNC_BASE_URL);
  // 显式给了合法地址就用给的（换部署 / 自建站）。
  assert.equal(
    normalizeSettings({ sync: { baseUrl: 'https://cs.example.com/' } }).sync.baseUrl,
    'https://cs.example.com',
  );
  // 地址有默认值，但同步**不**因此自动打开：上报仍然要人显式绑定。
  assert.equal(normalizeSettings({}).sync.enabled, false);
});


test('换了域名：旧默认地址自动迁到新默认，用户自填地址保持不动', () => {
  assert.equal(DEFAULT_SYNC_BASE_URL, 'https://qr-admin.yanosaku.com');
  // 老机器 settings.json 里存的是旧默认 → 归一化时跟到新默认。
  assert.equal(
    normalizeSettings({ sync: { baseUrl: 'https://yanosaku-admin.pages.dev' } }).sync.baseUrl,
    DEFAULT_SYNC_BASE_URL,
  );
  // 用户自己填的地址不被改写。
  assert.equal(
    normalizeSettings({ sync: { baseUrl: 'https://ops.example.com' } }).sync.baseUrl,
    'https://ops.example.com',
  );
});

/* ── 渠道固定操作范围（v0.20.0，task-1） ─────────────────────────────────────
 * settings.patrol.storeScope = { 渠道 id: [storeId 或店铺名, ...] }：让一个渠道固定只操作
 * 指定店铺（现场需求：TikTok 只跑 Tiktok-FUSOU-客服主号 一家）。
 * 「空」= 不限定（全部目标），与加这个能力之前完全一致 —— 所以规范化后**空的渠道键必须丢掉**，
 * 否则设置文件里会留下一张「什么都没限定」的空表，让读文件的人以为它有含义。
 * ─────────────────────────────────────────────────────────────────────────── */

test('normalizeStoreScopes：trim / 大小写不敏感去重 / 空表丢弃，坏输入一律退化不抛', () => {
  // 坏输入一律退化成空表（= 不限定），绝不抛。
  assert.deepEqual(normalizeStoreScopes(null), {});
  assert.deepEqual(normalizeStoreScopes(undefined), {});
  assert.deepEqual(normalizeStoreScopes('nope'), {});
  assert.deepEqual(normalizeStoreScopes([['tiktok']]), {}, '数组不是映射');
  assert.deepEqual(normalizeStoreScopes({ tiktok: '27636170844730' }), {}, '值必须是数组');
  // trim + 丢空条目 + 去重；大小写不同的同一目标只留第一次出现的写法（店铺名要给人看）。
  assert.deepEqual(normalizeStoreScopes({ ' tiktok ': [' 27636170844730 ', '', '   '] }), {
    tiktok: ['27636170844730'],
  });
  assert.deepEqual(normalizeStoreScopes({ tiktok: ['Tiktok-FUSOU-客服主号', 'tiktok-fusou-客服主号'] }), {
    tiktok: ['Tiktok-FUSOU-客服主号'],
  });
  // 空数组 = 不限定 = 没有这个渠道键：丢掉，不落盘空表。
  assert.deepEqual(normalizeStoreScopes({ tiktok: [], amazon: ['a1'] }), { amazon: ['a1'] });
  assert.deepEqual(normalizeStoreScopes({ tiktok: [' '] }), {});
  // 手改 settings.json 时数字 id 会写成裸数字：收敛成字符串才能与 storeId 匹配。
  assert.deepEqual(normalizeStoreScopes({ tiktok: [27636170844730] }), { tiktok: ['27636170844730'] });
  // __proto__ 不能把结果对象的原型改掉。
  const proto = normalizeStoreScopes(JSON.parse('{"__proto__":["x"]}'));
  assert.deepEqual(proto, {});
  assert.equal(Object.getPrototypeOf(proto), Object.prototype);
});

test('normalizeStoreScopes：渠道数与每渠道条目都有上限', () => {
  const manyChannels = {};
  for (let i = 0; i < 25; i += 1) manyChannels[`c${i}`] = [`t${i}`];
  assert.equal(Object.keys(normalizeStoreScopes(manyChannels)).length, 20, '最多 20 个渠道');

  const manyTargets = { tiktok: Array.from({ length: 300 }, (_, i) => `t${i}`) };
  assert.equal(normalizeStoreScopes(manyTargets).tiktok.length, 200, '每渠道最多 200 项');
});

test('normalizeSettings：patrol.storeScope 缺省空表，坏数据不抛，既有字段行为不变', () => {
  assert.deepEqual(DEFAULT_SETTINGS.patrol.storeScope, {});
  assert.deepEqual(normalizeSettings({}).patrol.storeScope, {}, '没配过 = 不限定');
  assert.deepEqual(normalizeSettings(null).patrol.storeScope, {});
  // 合法值收敛后再落进设置；同一份 settings 里其它 patrol 字段照旧工作。
  const normalized = normalizeSettings({
    patrol: { storeScope: { ' tiktok ': [' 27636170844730 ', '27636170844730'] }, maxStores: 3 },
  });
  assert.deepEqual(normalized.patrol.storeScope, { tiktok: ['27636170844730'] });
  assert.equal(normalized.patrol.maxStores, 3);
  assert.equal(normalized.patrol.maxPerStore, DEFAULT_SETTINGS.patrol.maxPerStore);
  // 坏数据（字符串 / 数组 / 值不是数组）→ 空表而不是抛异常。
  assert.deepEqual(normalizeSettings({ patrol: { storeScope: 'nope' } }).patrol.storeScope, {});
  assert.deepEqual(normalizeSettings({ patrol: ['x'] }).patrol.storeScope, {});
  assert.deepEqual(normalizeSettings({ patrol: { storeScope: { tiktok: 'x' } } }).patrol.storeScope, {});
});

test('mergePatrolSettings：部分提交保留其他渠道范围与其它 patrol 字段', () => {
  const current = {
    maxStores: 5,
    maxPerStore: 20,
    closeAfter: true,
    channels: ['amazon'],
    writeMailDrafts: true,
    storeScope: { tiktok: ['t1'], amazon: ['a1'] },
  };
  // 只提交 tiktok：amazon 的范围与 maxStores 全部保留（第三层映射不能整块替换）。
  const merged = mergePatrolSettings(current, { storeScope: { tiktok: ['t2'] } });
  assert.deepEqual(merged.storeScope, { tiktok: ['t2'], amazon: ['a1'] });
  assert.equal(merged.maxStores, 5);
  assert.equal(merged.maxPerStore, 20);
  assert.deepEqual(merged.channels, ['amazon']);
  // 不带 storeScope 的补丁：范围原样保留，只改提交的字段。
  const partial = mergePatrolSettings(current, { maxStores: 9 });
  assert.equal(partial.maxStores, 9);
  assert.deepEqual(partial.storeScope, current.storeScope);
  // 条目也走同一套规范化（trim / 大小写不敏感去重）。
  assert.deepEqual(
    mergePatrolSettings(current, { storeScope: { tiktok: [' t9 ', 'T9'] } }).storeScope.tiktok,
    ['t9'],
  );
  // 不能就地改调用方传进来的对象（runtime.settings.patrol 被适配器与 CLI 客户端长期持有）。
  assert.deepEqual(current.storeScope, { tiktok: ['t1'], amazon: ['a1'] });
});

test('mergePatrolSettings：[] 清除该渠道范围、其他渠道保留；坏输入不破坏现状', () => {
  const current = { maxStores: 5, storeScope: { tiktok: ['t1'], amazon: ['a1'] } };
  // [] = 清除该渠道，回到「全部目标」；只清 tiktok，amazon 必须留着。
  assert.deepEqual(mergePatrolSettings(current, { storeScope: { tiktok: [] } }).storeScope, {
    amazon: ['a1'],
  });
  // 两个渠道都清除后是一张空表（不留空数组键）。
  assert.deepEqual(
    mergePatrolSettings(current, { storeScope: { tiktok: [], amazon: [] } }).storeScope,
    {},
  );
  // 坏输入当「没提交」：不能因为手滑传了字符串/ null 就把已经配好的范围清光。
  assert.deepEqual(mergePatrolSettings(current, { storeScope: 'nope' }).storeScope, current.storeScope);
  assert.deepEqual(mergePatrolSettings(current, { storeScope: { tiktok: null } }).storeScope, current.storeScope);
  assert.deepEqual(mergePatrolSettings(current, null).storeScope, current.storeScope);
  // 空渠道 id 与非数组值忽略。
  assert.deepEqual(
    mergePatrolSettings(current, { storeScope: { '  ': ['x'], tiktok: 'x' } }).storeScope,
    current.storeScope,
  );
  // 从空设置开始合并也不抛。
  assert.deepEqual(mergePatrolSettings(null, { storeScope: { tiktok: ['t1'] } }).storeScope, {
    tiktok: ['t1'],
  });
  assert.deepEqual(mergePatrolSettings(null, null), { storeScope: {} });
});

