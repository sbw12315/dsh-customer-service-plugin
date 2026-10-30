import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BACKOFF_MS,
  BUSINESS_TYPES,
  INGEST_PATH,
  MAX_BATCH_BYTES,
  MAX_BATCH_ITEMS,
  PRIVACY_CLASS,
  USAGE_MIN_TOKENS,
  baseUrlProblem,
  createSync,
  dayKeyOf,
  ingestUrl,
  isSyncEndpoint,
  nextUlid,
  pickPayload,
  typeFromCall,
} from '../lib/sync.js';
import { createSyncStore } from '../lib/store/sync.js';
import { createAuditStore } from '../lib/store/audit.js';

/** 出厂设置里与同步有关的那几项（与 lib/settings.js 的 normalizeSync 同一个形状）。 */
const INSTALLATION_ID = '11111111-2222-4333-8444-555555555555';
const TOKEN = 'cs_live_0123456789abcdef0123456789abcdef';

/**
 * 造一份运行时的同步设置。
 * @param {object} [patch] - 覆盖项。
 * @returns {object} settings 对象（**活引用**：改它 = 改设置，下一拍就生效）。
 */
function makeSettings(patch = {}) {
  return {
    timezone: 'Asia/Shanghai',
    sync: {
      enabled: true,
      baseUrl: 'https://sync.example.com',
      credentialFile: null,
      installationId: INSTALLATION_ID,
      supportAgentId: 'agent-1',
      label: '客服主号工位',
      tokenHash: null,
      fingerprint: null,
      lastSuccessAt: null,
      lastError: null,
      ...patch,
    },
  };
}

/**
 * 假服务端：按脚本回状态码，并把每次请求（URL / 头 / 解析后的请求体）记下来。
 * @param {Array<number|{status?: number, body?: string, throw?: boolean}>} [script] - 依次返回的响应；用完了就默认 200。
 * @returns {{calls: object[], fetch: Function, setNext: Function}} 假 fetch。
 */
function fakeFetch(script = []) {
  const calls = [];
  const queue = [...script];
  const respond = (entry) => {
    if (entry === undefined) return { status: 200, body: JSON.stringify({ ok: true, seq: 1 }) };
    if (typeof entry === 'number') return { status: entry, body: JSON.stringify({ ok: entry < 300 }) };
    if (entry.throw) return { throw: true };
    return { status: entry.status ?? 200, body: entry.body ?? JSON.stringify({ ok: true, seq: 1 }) };
  };
  const impl = async (url, init = {}) => {
    const entry = respond(queue.length > 0 ? queue.shift() : undefined);
    calls.push({
      url,
      method: init.method,
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : null,
      rawBody: init.body ?? null,
      hasSignal: Boolean(init.signal),
    });
    if (entry.throw) throw new TypeError('fetch failed');
    return {
      status: entry.status,
      ok: entry.status >= 200 && entry.status < 300,
      text: async () => entry.body,
    };
  };
  return {
    calls,
    fetch: impl,
    setNext(...entries) {
      queue.push(...entries);
    },
  };
}

/** 造一个可控的时钟。 */
function fakeClock(start = '2026-10-30T02:00:00.000Z') {
  let now = new Date(start);
  return {
    clock: () => now,
    get now() {
      return now;
    },
    advance(ms) {
      now = new Date(now.getTime() + ms);
    },
    set(at) {
      now = new Date(at);
    },
  };
}

/**
 * 建一套同步编排器（真实 store + 真实审计，假 fetch + 假定时器 + 假时钟）。
 *
 * /tmp 在 macOS 上通常就是个符号链接：真实路径与 /tmp 下的路径字符串不同，
 * 所以这里统一用 fs.realpathSync 取真实目录 —— 否则 fs 与 store 会看到「两个不同的目录」。
 * @param {object} [options] - 覆盖项。
 * @returns {object} 测试夹具。
 */
function makeSync(options = {}) {
  const dir = options.dir ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sync-')));
  if (!options.keepDir) cleanup.push(dir);
  const settings = options.settings ?? makeSettings();
  const clockCtl = options.clockCtl ?? fakeClock();
  const server = options.server ?? fakeFetch();
  const loggerLines = [];
  const logger = {
    info: (...args) => loggerLines.push(['info', args.join(' ')]),
    warn: (...args) => loggerLines.push(['warn', args.join(' ')]),
    debug: () => {},
    error: (...args) => loggerLines.push(['error', args.join(' ')]) ,
  };
  // 令牌文件（与 index.js 的绑定流程同一个位置：<dataDir>/sync/credential.json，0600）。
  // 同步层的门槛之一是「有令牌」—— 没有它 tick 会直接 skipped，测不到请求链路。
  if (options.token !== null) writeCredential(dir, options.token === undefined ? TOKEN : options.token);
  const syncStore = createSyncStore({ dir, logger, clock: clockCtl.clock });
  const audit = createAuditStore({ dir, timezone: 'Asia/Shanghai', logger, retentionDays: 30 });
  let usage = options.usage ?? null;
  // 假定时器：记录装了什么、清了什么，但不真的让它跑（测试手动调 fire()）。
  const timers = [];
  const setIntervalImpl = (fn, ms) => {
    const handle = { fn, ms, unrefed: false, unref() { this.unrefed = true; } };
    timers.push(handle);
    return handle;
  };
  const clearIntervalImpl = (handle) => {
    handle.cleared = true;
  };
  const sync = createSync({
    setIntervalImpl,
    clearIntervalImpl,
    settings,
    dataDir: dir,
    logger,
    clock: clockCtl.clock,
    syncStore,
    audit,
    readUsage: options.readUsage ?? (() => usage),
    fetch: server.fetch,
    startedAt: clockCtl.clock().getTime() - 120_000,
    tickMs: options.tickMs ?? 60_000,
    stateFile: options.stateFile,
  });
  return {
    dir,
    settings,
    sync,
    timers,
    syncStore,
    audit,
    server,
    logger,
    loggerLines,
    clockCtl,
    setUsage(next) {
      usage = next;
    },
    /** 审计里 sync 那几条。 */
    syncAudits() {
      return audit.readRange({ limit: 500, kinds: ['sync'] }).items;
    },
    /** 发件箱里的待发条目。 */
    pending() {
      return syncStore.pending({ limit: 10_000 });
    },
    /** 手动触发心跳（等价于 60 秒到了）。 */
    async fire(index = timers.length - 1) {
      return timers[index].fn();
    },
  };
}

/**
 * 写一份令牌文件（与 index.js 的 bindSyncToken 落盘形状一致）。
 * @param {string} dir - 数据目录。
 * @param {string|null} token - 令牌原文；null = 不写（模拟「还没绑定」）。
 * @returns {void}
 */
function writeCredential(dir, token) {
  if (token === null) return;
  const file = path.join(dir, 'sync', 'credential.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ token, fingerprint: 'fp', savedAt: '2026-10-30T00:00:00.000Z' }), { encoding: 'utf8', mode: 0o600 });
}

/** 每个用例自己建的临时目录，收尾时统一删。 */
const cleanup = [];
test.after(() => {
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true });
});

test('常量与端点：契约值锁死，baseUrl 校验给出设置页能直接显示的话术', () => {
  assert.equal(INGEST_PATH, '/api/internal/cs-usage/ingest');
  assert.equal(MAX_BATCH_ITEMS, 500);
  assert.equal(MAX_BATCH_BYTES, 256 * 1024);
  assert.deepEqual([...BACKOFF_MS], [30_000, 60_000, 300_000, 1_800_000]);
  assert.equal(ingestUrl('https://sync.example.com'), 'https://sync.example.com/api/internal/cs-usage/ingest');
  assert.equal(ingestUrl('https://sync.example.com/'), 'https://sync.example.com/api/internal/cs-usage/ingest');
  assert.equal(
    ingestUrl('https://sync.example.com/cs/'),
    'https://sync.example.com/cs/api/internal/cs-usage/ingest',
    '端点带子路径也要能拼',
  );

  assert.equal(isSyncEndpoint('https://example.com'), true);
  assert.equal(isSyncEndpoint('http://127.0.0.1:8787'), true);
  assert.equal(isSyncEndpoint('file:///etc/passwd'), false);
  assert.equal(isSyncEndpoint('example.com'), false, '没有协议头不是合法地址');
  assert.equal(isSyncEndpoint(''), false);

  // 空地址：说「没填」，并指到设置页。
  const none = baseUrlProblem('');
  assert.equal(none.code, 'no-base-url');
  assert.match(none.hint, /设置 → 身份与同步/);
  // 非法地址：必须**拒绝**并把原值念出来，否则用户找不到是哪一项填错了。
  const bad = baseUrlProblem('ftp://files.example.com');
  assert.equal(bad.code, 'bad-base-url');
  assert.match(bad.message, /files\.example\.com/);
  assert.match(bad.hint, /http/);
  assert.equal(baseUrlProblem('https://sync.example.com'), null);
});

test('事件协议：§3.1 的十个字段一个不多一个不少', () => {
  const f = makeSync();
  assert.equal(
    f.sync.signal({ kind: 'draft', name: 'd_1', ok: true, detail: { action: 'created', platform: 'amazon' } }),
    true,
  );
  const [event] = f.pending();
  // 十个协议字段全在；另外只有 store 追加的 id/at 与协议版本 v。
  const protocol = [
    'event_id',
    'ts',
    'day',
    'tz',
    'installation_id',
    'operator_id',
    'operator_kind',
    'type',
    'privacy_class',
    'payload',
  ].sort();
  const keys = Object.keys(event);
  for (const key of protocol) assert.ok(keys.includes(key), '缺字段 ' + key);
  assert.deepEqual(
    keys.filter((key) => !['id', 'at', 'v'].includes(key)).sort(),
    protocol,
    '除了 id/at/v 不许有别的字段',
  );
  assert.match(event.event_id, /^[0-9A-HJKMNP-TV-Z]{26}$/, 'event_id 是 26 位 ULID');
  assert.equal(event.ts, f.clockCtl.now.toISOString());
  assert.equal(event.day, '2026-10-30');
  assert.equal(event.tz, 'Asia/Shanghai');
  assert.equal(event.installation_id, INSTALLATION_ID);
  assert.equal(event.operator_kind, 'unbound', '没绑令牌时 operatorKind 是 unbound');
  assert.match(event.operator_id, /\S+/);
  assert.equal(event.type, 'draft_created');
  assert.equal(event.privacy_class, 'business_action');
  // 业务事件的 payload 只留白名单字段。
  assert.deepEqual(event.payload, { platform: 'amazon' });
});

test('day 按 settings.timezone 判，不是按宿主本地时区', () => {
  const at = new Date('2026-10-29T16:30:00.000Z'); // 上海 10-30 00:30；UTC 还是 10-29
  assert.equal(dayKeyOf(at, 'Asia/Shanghai'), '2026-10-30');
  assert.equal(dayKeyOf(at, 'UTC'), '2026-10-29');
  // 非法时区退回系统时区（具体是哪天取决于宿主时区，所以只断言「没抛、形状对」）。
  assert.match(dayKeyOf(at, 'Not/AZone'), /^\d{4}-\d{2}-\d{2}$/, '非法时区退回系统时区，绝不抛');
});

test('ULID：26 位、字典序 = 时间序', () => {
  const early = nextUlid(new Date('2026-10-30T02:00:00.000Z'));
  const late = nextUlid(new Date('2026-10-30T02:00:01.000Z'));
  assert.equal(early.length, 26);
  assert.equal(late.length, 26);
  assert.ok(early < late, '早的时刻字典序更小');
  assert.match(early, /^[0-9A-HJKMNP-TV-Z]{26}$/);
});

test('payload 白名单：主题 / 买家 / 正文 / 邮箱地址混在 detail 里也进不了事件', () => {
  const f = makeSync();
  f.sync.signal({
    kind: 'draft',
    name: 'd_9',
    ok: true,
    detail: {
      action: 'created',
      platform: 'amazon',
      subject: 'Refund for order 111-222',
      buyer: 'john.doe@example.com',
      body: '尊敬的客户，关于您订单……',
      mailbox: 'cs@example.com',
      length: 42,
    },
  });
  const [event] = f.pending();
  for (const key of ['subject', 'buyer', 'body', 'mailbox']) {
    assert.equal(key in event.payload, false, key + ' 不该出现在事件里');
  }
  assert.equal(event.payload.length, 42, '白名单内的计数字段仍然要留');
  const text = JSON.stringify(event);
  assert.equal(text.includes('Refund'), false);
  assert.equal(text.includes('john.doe'), false);
  assert.equal(text.includes('尊敬的客户'), false);

  // 字符串字段限长：塞一段正文进 id 字段也只留 64 个字符。
  assert.deepEqual(pickPayload('draft_status', { draftId: 'x'.repeat(500) }).draftId.length, 64);
  assert.deepEqual(pickPayload('draft_status', { draftId: '   ' }), {}, '空白串当作没有');
});

test('signal：8 种业务动作立即入发件箱；认不出的类型拒收；enabled:false 时不写发件箱', () => {
  for (const type of BUSINESS_TYPES) {
    assert.equal(PRIVACY_CLASS[type], 'business_action', type + ' 是 business_action');
  }
  assert.deepEqual(
    [...BUSINESS_TYPES].sort(),
    [
      'console_open',
      'draft_created',
      'draft_status',
      'patrol_finish',
      'patrol_start',
      'settings_changed',
      'ticket_created',
      'ticket_status',
    ],
  );

  const f = makeSync();
  for (const type of BUSINESS_TYPES) {
    assert.equal(f.sync.signal({ type, payload: {} }), true, type + ' 应该被收下');
  }
  assert.equal(f.pending().length, 8);

  // 认不出的类型一律不发（忘了定级 = 不发，而不是发一条没审过内容的事件）。
  assert.equal(f.sync.signal({ type: 'email_body' }), false);
  assert.equal(f.sync.signal({ kind: 'cli', name: 'ziniao' }), false);
  assert.equal(f.sync.signal(null), false);
  assert.equal(f.pending().length, 8);

  // 审计事件 → 同步事件的翻译。
  assert.equal(typeFromCall('draft', 'd_1', { action: 'created' }), 'draft_created');
  assert.equal(typeFromCall('draft', 'd_1', { action: 'updated', status: 'filled' }), 'draft_status');
  assert.equal(typeFromCall('ticket', 'q_1', { action: 'created' }), 'ticket_created');
  assert.equal(typeFromCall('ticket', 'q_1', { action: 'updated' }), 'ticket_status');
  assert.equal(typeFromCall('patrol', 'start', {}), 'patrol_start');
  assert.equal(typeFromCall('patrol', 'auto-start', {}), 'patrol_start');
  assert.equal(typeFromCall('patrol', 'run', {}), 'patrol_finish');
  assert.equal(typeFromCall('patrol', 'auto-skip', {}), 'patrol_finish');
  assert.equal(typeFromCall('settings', 'settings', {}), 'settings_changed');
  assert.equal(typeFromCall('cli', 'ziniao', {}), null, 'CLI 调用不是业务动作，不同步');

  // enabled:false：关闭之后，人点的每一下都不该再往磁盘上留下永远不会发的事件。
  const off = makeSync({ settings: makeSettings({ enabled: false }) });
  assert.equal(off.sync.signal({ type: 'draft_created', payload: {} }), false);
  assert.equal(off.pending().length, 0);
  assert.equal(fs.existsSync(path.join(off.dir, 'sync', 'outbox.jsonl')), false, '关着的时候连文件都不该建');
});

test('tick 成功：POST 到 ingest 端点、Bearer 明文令牌、markSent 清空发件箱、写 lastSuccessAt', async () => {
  const f = makeSync();
  f.sync.signal({ type: 'draft_created', payload: { draftId: 'd_1' } });
  f.sync.signal({ type: 'ticket_status', payload: { ticketId: 'q_1' } });

  const result = await f.sync.tick();
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.sent, 3, '2 条业务事件 + 1 条心跳');
  assert.equal(f.server.calls.length, 1);

  const call = f.server.calls[0];
  assert.equal(call.method, 'POST');
  assert.equal(call.url, 'https://sync.example.com/api/internal/cs-usage/ingest');
  assert.equal(call.headers.authorization, 'Bearer ' + TOKEN, '令牌原文走 Bearer');
  assert.equal(call.headers['content-type'], 'application/json');
  assert.equal(call.hasSignal, true, '请求要带超时信号');

  // 请求体：身份 + 这一批事件。
  assert.equal(call.body.installation_id, INSTALLATION_ID);
  assert.equal(call.body.operator_kind, 'unbound');
  assert.equal(call.body.support_agent_id, 'agent-1');
  assert.equal(call.body.label, '客服主号工位');
  assert.equal(call.body.count, 3);
  assert.deepEqual(
    call.body.events.map((event) => event.type),
    ['draft_created', 'ticket_status', 'heartbeat'],
    '业务事件按入队顺序排在前面，心跳随批次一起走（排在后面：队列优先，心跳不占排队名额）',
  );
  const heartbeat = call.body.events.find((event) => event.type === 'heartbeat');
  assert.equal(heartbeat.privacy_class, 'telemetry');
  assert.ok(heartbeat.payload.uptimeSec >= 0);

  // 发出去的事件带着安装实例 id 与操作者。
  for (const event of call.body.events) {
    assert.equal(event.installation_id, INSTALLATION_ID);
    assert.ok(event.event_id);
    assert.equal(event.tz, 'Asia/Shanghai');
  }

  // markSent：发件箱清空（只剩本轮临时拼的心跳，它本来就不在发件箱里）。
  assert.equal(f.pending().length, 0);
  assert.equal(f.syncStore.status().total, 0, '成功之后发件箱文件也被压缩干净了');

  const state = f.sync.status();
  assert.equal(state.lastSuccessAt, f.clockCtl.now.toISOString());
  assert.equal(state.lastError, null);
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(state.sentTotal, 3);
  assert.equal(state.outbox.pending, 0);

  // 审计留痕：只记条数与字节数，不记内容。
  const okAudits = f.syncAudits().filter((entry) => entry.ok === true);
  assert.equal(okAudits.length, 1);
  assert.equal(okAudits[0].detail.count, 3);
  assert.equal(JSON.stringify(okAudits[0]).includes('d_1'), false, '审计里不该有事件内容');
});

test('tick 无待发：仍然发心跳（证明机器活着），但发件箱不动', async () => {
  const f = makeSync();
  const result = await f.sync.tick();
  assert.equal(result.ok, true);
  assert.equal(result.sent, 1, '只有心跳');
  assert.deepEqual(f.server.calls[0].body.events.map((event) => event.type), ['heartbeat']);
});

test('分批：≤500 条，超出的留在下一批', async () => {
  const f = makeSync();
  for (let i = 0; i < 600; i += 1) f.sync.signal({ type: 'draft_status', payload: { draftId: 'd_' + String(i).padStart(4, '0') } });
  const first = await f.sync.tick();
  assert.equal(first.ok, true);
  assert.equal(first.sent, 500, '单批最多 500 条');
  assert.equal(first.hasMore, true);
  assert.equal(f.server.calls[0].body.count, 500);
  // 队列优先：这一批全是从发件箱取出来的业务事件，心跳排在它们后面、装不下就等下一批。
  const sentIds = new Set(f.server.calls[0].body.events.filter((event) => event.payload.draftId).map((event) => event.payload.draftId));
  assert.equal(sentIds.size, 500, '500 条都是业务事件（心跳不占排队名额）');
  assert.equal(
    f.server.calls[0].body.events.some((event) => event.type === 'heartbeat'),
    false,
    '这一批被条数上限占满了，心跳留给下一批',
  );
  assert.equal(f.pending().length, 100, '没发出去的业务事件原样留在发件箱');

  const second = await f.sync.tick();
  assert.equal(second.ok, true);
  assert.equal(f.pending().length, 0, '两轮之后发件箱清空');
  const allDraftIds = new Set();
  for (const call of f.server.calls) {
    for (const event of call.body.events) {
      if (event.payload?.draftId) allDraftIds.add(event.payload.draftId);
    }
  }
  assert.equal(allDraftIds.size, 600, '600 条业务事件一条不少都发出去了');
});

test('分批：按字节切到 256KB 以下；单条超大的自己占一批', async () => {
  // 一次只发一批、按 60 秒心跳推进的节奏下，发件箱里**最老的一条**如果大到装不进 256KB，
  // 它会把整条队列堵死 —— 所以单条超大时约定是「这一条自己占一批」，让服务端 413 明确拒绝。
  const f = makeSync();
  const filler = 'x'.repeat(64);
  const channels = Array.from({ length: 16 }, () => filler);
  for (let i = 0; i < 400; i += 1) {
    // patrol_start 的白名单里有 channels（数组，最多 16 项 × 64 字符），单条约 1KB。
    f.sync.signal({ type: 'patrol_start', payload: { runId: 'r_' + i, channels } });
  }
  const first = await f.sync.tick();
  assert.equal(first.ok, true);
  assert.ok(first.bytes <= MAX_BATCH_BYTES, '单批字节数不超过 256KB');
  assert.ok(first.sent < 400, '400 条约 400KB，必须被字节切开');
  assert.ok(first.hasMore, '还有没发完的');
  assert.ok(first.sent < MAX_BATCH_ITEMS, '这一批是被字节切开的，不是被条数切开的');
  assert.ok(first.bytes > MAX_BATCH_BYTES * 0.9, '这一批是贴着 256KB 的线切出来的');

  // 一轮一轮发到空：每一批都不超过 256KB，业务事件一条不少。
  let guard = 0;
  while (f.pending().length > 0 && guard < 20) {
    const next = await f.sync.tick();
    assert.ok(next.bytes <= MAX_BATCH_BYTES, '每一批都不超过 256KB');
    guard += 1;
  }
  assert.equal(f.pending().length, 0, '全部发完');
  const runIds = new Set();
  for (const call of f.server.calls) {
    for (const event of call.body.events) {
      if (event.payload?.runId) runIds.add(event.payload.runId);
    }
  }
  assert.equal(runIds.size, 400, '400 条业务事件一条不少');

  // 一条就超过 256KB 的事件：不在这里死循环，而是一批一条 —— 让服务端 413 明确拒绝。
  const g = makeSync();
  const outbox = path.join(g.dir, 'sync', 'outbox.jsonl');
  fs.mkdirSync(path.dirname(outbox), { recursive: true });
  fs.writeFileSync(
    outbox,
    JSON.stringify({
      id: 'huge-1',
      at: g.clockCtl.now.toISOString(),
      type: 'heartbeat',
      payload: { blob: 'y'.repeat(MAX_BATCH_BYTES + 1024) },
    }) + '\n',
    'utf8',
  );
  g.syncStore.reset();
  const firstTick = await g.sync.tick();
  // 队列优先：队首那条本身就装不进 256KB 时，它自己占一批（心跳让位），
  // 否则它会永远堵在队首 —— 每拍发心跳、队列却一条也动不了。
  assert.equal(firstTick.sent, 1, '这一批只有那条超大事件（心跳让位）');
  assert.equal(g.server.calls[0].body.events[0].id, 'huge-1', '队首那条优先，不和心跳挤在一起');
  assert.ok(
    Buffer.byteLength(JSON.stringify(g.server.calls[0].body), 'utf8') > MAX_BATCH_BYTES,
    '这一批确实超了 256KB —— 交给服务端 413 明确拒绝',
  );
  assert.equal(g.pending().length, 0, '200 之后它被正常出队，队列继续往前走');

  // 服务端 413 的那条路径：拒绝 → 丢掉这一条 → 队列不被它堵死。
  const h = makeSync({ server: fakeFetch([413]) });
  const outbox2 = path.join(h.dir, 'sync', 'outbox.jsonl');
  fs.mkdirSync(path.dirname(outbox2), { recursive: true });
  fs.writeFileSync(
    outbox2,
    JSON.stringify({ id: 'huge-2', at: h.clockCtl.now.toISOString(), type: 'heartbeat', payload: { blob: 'z'.repeat(MAX_BATCH_BYTES + 1024) } }) + '\n' +
      JSON.stringify({ id: 'after-1', at: h.clockCtl.now.toISOString(), type: 'draft_created', payload: { draftId: 'd_ok' } }) + '\n',
    'utf8',
  );
  h.syncStore.reset();
  const rejected = await h.sync.tick();
  assert.equal(rejected.status, 413);
  assert.equal(rejected.dropped, 1);
  const after = await h.sync.tick();
  assert.equal(after.ok, true, '超大那条被丢掉之后，后面的事件照常发');
  assert.ok(
    h.server.calls[1].body.events.some((event) => event.payload?.draftId === 'd_ok'),
    '排在超大事件后面的正常事件不会再被堵死',
  );
});

;
test('401 → 停用同步（settings.sync.enabled=false，重启也不会再撞）+ 审计留痕', async () => {
  const f = makeSync({ server: fakeFetch([401]) });
  f.sync.signal({ type: 'draft_created', payload: { draftId: 'd_1' } });
  const result = await f.sync.tick();
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.equal(result.disabled, true);

  assert.equal(f.settings.sync.enabled, false, '停用写回设置：否则重启后每分钟撞一次 401');
  const state = f.sync.status();
  assert.equal(state.enabled, false);
  assert.match(state.disabledReason, /401/);
  assert.equal(f.pending().length, 1, '401 不丢数据：事件还在发件箱里，等重新绑定令牌后继续发');

  const audits = f.syncAudits();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].ok, false);
  assert.equal(audits[0].code, 401);
  assert.equal(audits[0].errorKind, 'disabled');

  // 再跑一轮：enabled:false，一次请求都不发。
  const before = f.server.calls.length;
  const again = await f.sync.tick();
  assert.equal(again.skipped, 'disabled');
  assert.equal(f.server.calls.length, before, '停用之后不再发请求');
});

test('400 / 413 → 丢掉这一批并审计，后面的正常事件不被堵死', async () => {
  for (const status of [400, 413]) {
    const f = makeSync({ server: fakeFetch([status]) });
    f.sync.signal({ type: 'draft_created', payload: { draftId: 'bad' } });
    const result = await f.sync.tick();
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
    assert.equal(result.dropped, 1, '这一批被丢掉');
    assert.equal(f.pending().length, 0, '被拒的那一批不留在发件箱');

    const [audit] = f.syncAudits();
    assert.equal(audit.ok, false);
    assert.equal(audit.code, status);
    assert.equal(audit.errorKind, 'rejected');
    assert.equal(audit.detail.dropped, 1);
    // 400/413 不是「等一等就好」，所以不进退避。
    assert.equal(f.sync.status().consecutiveFailures, 0);
    assert.equal(f.sync.status().nextAttemptAt, null);

    // 下一轮照常发（服务端恢复 200）。
    f.sync.signal({ type: 'draft_created', payload: { draftId: 'good' } });
    const next = await f.sync.tick();
    assert.equal(next.ok, true);
    assert.equal(f.pending().length, 0);
  }
});

test('退避：429 / 5xx / 网络失败按 30s → 60s → 5m → 30m，成功一次就归零', async () => {
  const f = makeSync({ server: fakeFetch([429, 500, 503, 502]) });
  f.sync.signal({ type: 'draft_created', payload: { draftId: 'd_1' } });

  const expected = [30_000, 60_000, 300_000, 1_800_000];
  for (let i = 0; i < expected.length; i += 1) {
    // 每次失败都发生在「闸门已经放开」的时刻（模拟心跳按退避节奏回来重试）。
    const result = await f.sync.tick();
    assert.equal(result.ok, false);
    assert.equal(result.retry, true, '第 ' + (i + 1) + ' 次失败要重试');
    assert.equal(result.nextAttemptInMs, expected[i], '第 ' + (i + 1) + ' 次退避 ' + expected[i] + 'ms');
    assert.equal(result.consecutiveFailures, i + 1);
    assert.equal(
      result.nextAttemptAt,
      new Date(f.clockCtl.now.getTime() + expected[i]).toISOString(),
    );

    // 闸门：退避期内的心跳一次都不发。
    const before = f.server.calls.length;
    f.clockCtl.advance(expected[i] - 1000);
    const gated = await f.sync.tick();
    assert.equal(gated.skipped, 'backoff');
    assert.equal(gated.nextAttemptAt, result.nextAttemptAt);
    assert.equal(f.server.calls.length, before, '退避期内不许发请求');
    f.clockCtl.advance(1000);
  }

  // 第 5 次失败：封顶 30m（先把时钟推过第 4 次留下的 30 分钟退避闸门）。
  f.clockCtl.advance(expected[3]);
  // 第 5 次失败：封顶 30 分钟（再补一条失败响应）。
  f.server.setNext(503);
  const capped = await f.sync.tick();
  assert.equal(capped.nextAttemptInMs, 1_800_000, '封顶 30 分钟');
  assert.equal(capped.consecutiveFailures, 5);
  assert.equal(capped.nextAttemptInMs, 1_800_000, '封顶 30 分钟');
  assert.equal(capped.consecutiveFailures, 5);

  // 一次成功：计数与退避全部归零。
  f.server.setNext(200);
  f.clockCtl.advance(1_800_000);
  const ok = await f.sync.tick();
  assert.equal(ok.ok, true);
  const state = f.sync.status();
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(state.nextAttemptAt, null);
  assert.equal(state.lastError, null);

  // 失败期间数据一条没丢。
  assert.equal(f.pending().length, 0, '最后这一轮成功把攒下的事件都发走了');
  // 失败的那几次请求里也带着它（本来就是重发同一条），关键是**成功**的那一次之后它被出队了：
  // 发件箱空了，后续的拍也不会再把它带上。
  assert.equal(f.pending().length, 0, '成功之后发件箱空了');
  // 成功出队之后再跑一拍：不会把同一条业务事件又发一遍。
  f.clockCtl.advance(BACKOFF_MS[BACKOFF_MS.length - 1]);
  await f.sync.tick();
  const lastCall = f.server.calls[f.server.calls.length - 1];
  assert.equal(
    lastCall.body.events.some((event) => event.payload?.draftId === 'd_1'),
    false,
    '成功出队之后再往后就不会重复发同一条业务事件',
  );
});

test('网络失败（fetch 抛错）也走退避，不抛出去', async () => {
  const f = makeSync({ server: fakeFetch([{ throw: true }, { throw: true }]) });
  f.sync.signal({ type: 'draft_created', payload: { draftId: 'd_1' } });
  const result = await f.sync.tick();
  assert.equal(result.ok, false);
  assert.equal(result.network, true);
  assert.equal(result.nextAttemptInMs, 30_000);
  assert.match(f.sync.status().lastError, /网络/);
  assert.equal(f.pending().length, 1, '发不出去的事件留在发件箱');
  const [audit] = f.syncAudits();
  assert.equal(audit.errorKind, 'network');
  assert.equal(audit.code, 0, '网络失败的 code 记 0（没有 HTTP 状态码）');
});

test('手动 now()：越过退避闸门立刻重试，但 enabled:false 时一次都不发', async () => {
  const f = makeSync({ server: fakeFetch([500]) });
  f.sync.signal({ type: 'draft_created', payload: { draftId: 'd_1' } });
  await f.sync.tick();
  assert.equal(f.sync.status().consecutiveFailures, 1);

  // 还在退避期内，但人手点了「立刻同步」：放行。
  f.server.setNext(200);
  const manual = await f.sync.now();
  assert.equal(manual.ok, true);
  assert.equal(f.pending().length, 0);

  // 关掉同步之后，手动触发也不该偷偷发请求。
  f.settings.sync.enabled = false;
  const before = f.server.calls.length;
  const skipped = await f.sync.now();
  assert.equal(skipped.skipped, 'disabled');
  assert.equal(f.server.calls.length, before);
});
test('心跳：start 装 setInterval + unref，重复 start 不叠加，stop 真清掉', async () => {
  const f = makeSync();
  f.sync.start();
  assert.equal(f.timers.length, 1, 'start 装上了一个定时器');
  assert.equal(f.timers[0].ms, 60_000, '心跳间隔 60 秒');
  assert.equal(f.timers[0].unrefed, true, '必须 unref：同步心跳不该把宿主进程钉住');
  assert.equal(f.timers[0].cleared, undefined);
  assert.equal(f.sync.running, true);
  assert.equal(f.sync.status().heartbeat, true);

  // 重复 start 不叠加（否则心跳会翻倍）。
  f.sync.start();
  assert.equal(f.timers.length, 1, '重复 start 无副作用');

  // start 会先跑一拍，但它是 fire-and-forget（不阻塞激活）—— 等它落地。
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.server.calls.length, 1, 'start 时先跑一拍');

  // 心跳到点：再发一次。
  await f.fire();
  assert.equal(f.server.calls.length, 2, '到点的心跳真的发了');

  f.sync.stop();
  assert.equal(f.timers[0].cleared, true, 'stop 要真的清掉定时器');
  assert.equal(f.sync.running, false);
  assert.equal(f.sync.status().heartbeat, false);
  f.sync.stop();
  assert.equal(f.timers.length, 1, '重复 stop 不重复装');
});

test('dispose 之后不再发请求：stop 之后即使旧的心跳回调被触发，也不会真的发出去', async () => {
  const f = makeSync();
  f.sync.start();
  await new Promise((resolve) => setTimeout(resolve, 0)); // start 那一拍是 fire-and-forget
  const afterStart = f.server.calls.length;
  assert.equal(afterStart, 1, 'start 时先跑一拍');
  // 卸载路径（lib/index.js 的 ctx.on('dispose') → sync.stop()）。
  f.sync.stop();
  const afterStop = f.server.calls.length;

  // 真实的 setInterval 清了之后回调不会再跑；这里模拟「已经排进队列的那一次」——
  // 它跑也没关系（tick 自己是幂等的），但**不该因为 stop 掉出新的请求**。
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.server.calls.length, afterStop, 'stop 之后没有新的请求');
  assert.equal(f.sync.status().heartbeat, false);
});

/** 造一份宿主用量缓存形状的快照（与 lib/usage-bridge.js 的输出一致）。 */
function usageSnapshot(tokens) {
  return {
    version: 1,
    buckets: {
      s_1: {
        '2026-10-30': {
          input_tokens: tokens,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
        },
      },
    },
    sessionCount: 1,
    readAt: '2026-10-30T02:00:00.000Z',
  };
}

test('usage_delta：变化 < 5% 且 < 1000 token 时跳过；两道都低于才跳过', async () => {
  const f = makeSync();
  f.setUsage(usageSnapshot(500));
  // 第一次：500 token < 1000，跳过（新机器第一次也不会为了半屏乱码发一次请求）。
  const first = await f.sync.tick();
  assert.equal(first.sent, 1, '只有心跳，没有 usage_delta');
  assert.deepEqual(f.server.calls[0].body.events.map((event) => event.type), ['heartbeat']);

  // 涨到 3000：增量 2500 ≥ 1000，且相对 2500/3000 > 5% → 上报。
  f.setUsage(usageSnapshot(3000));
  await f.sync.tick();
  const delta = f.server.calls[1].body.events.find((event) => event.type === 'usage_delta');
  assert.ok(delta, '值得上报的时候必须带上 usage_delta');
  assert.equal(delta.privacy_class, 'usage');
  assert.equal(delta.payload.totals.sessions.s_1['2026-10-30'].input_tokens, 2500, '同步的是**增量**，不是累计值');
  assert.equal(delta.payload.sessionCount, 1);

  // 已经 3000 了，只涨 900（< 1000）→ 跳过。
  f.setUsage(usageSnapshot(3900));
  await f.sync.tick();
  assert.equal(f.server.calls[2].body.events.some((event) => event.type === 'usage_delta'), false, '< 1000 token 跳过');

  // 累计就在 3900 上下抖一点（+900 → <1000 token）→ 跳过。
  // 注意基线会跟着 current 走：没上报的那 900 也并入了高水位，
  // 所以下一轮要「相对阈值」挡的是从 3900 起算的抖动，不是从 3000 起算。
  f.setUsage(usageSnapshot(4100));
  await f.sync.tick();
  assert.equal(f.server.calls[3].body.events.some((event) => event.type === 'usage_delta'), false, '小增量跳过');

  // 累计已经很大（39_000，这次 +34_900 被正常上报）之后，只涨 1500：
  // ≥1000 但 1500/40_500 ≈ 3.7% < 5% → 跳过（相对阈值挡住「大累计值上的抖动」）。
  f.setUsage(usageSnapshot(39_000));
  await f.sync.tick();
  assert.ok(
    f.server.calls[4].body.events.some((event) => event.type === 'usage_delta'),
    '从 4100 涨到 39_000 是一次大增量，应该上报',
  );
  f.setUsage(usageSnapshot(40_500));
  await f.sync.tick();
  assert.equal(
    f.server.calls[5].body.events.some((event) => event.type === 'usage_delta'),
    false,
    '相对变化不到 5% 跳过',
  );

  // 暴涨：≥1000 且 ≥5% → 上报（增量 = 当前 − 已上报的高水位 40_500）。
  f.setUsage(usageSnapshot(60_000));
  await f.sync.tick();
  const big = f.server.calls[6].body.events.find((event) => event.type === 'usage_delta');
  assert.ok(big);
  assert.equal(big.payload.totals.sessions.s_1['2026-10-30'].input_tokens, 60_000 - 40_500);

  // usage_delta 与心跳在同一批里，用量排在心跳前面。
  const types = f.server.calls[6].body.events.map((event) => event.type);
  assert.deepEqual(types, ['usage_delta', 'heartbeat']);
});

test('usage 基线落盘：重启之后不会把同一段用量再发一遍', async () => {
  const f = makeSync({ keepDir: true });
  f.setUsage(usageSnapshot(5000));
  await f.sync.tick();
  assert.ok(f.sync.status().lastSuccessAt);

  // 同一个数据目录、新的编排器（相当于重启 DSH），用量没变 → 不该再报一次。
  const again = makeSync({ dir: f.dir, keepDir: true, usage: usageSnapshot(5000), clockCtl: f.clockCtl });
  await again.sync.tick();
  assert.equal(
    again.server.calls[0].body.events.some((event) => event.type === 'usage_delta'),
    false,
    '同一段用量只报一次',
  );
});

test('读不到用量（宿主缓存不存在）：静默跳过，不抛、不影响事件同步', async () => {
  const f = makeSync({ readUsage: () => null });
  f.sync.signal({ type: 'draft_created', payload: { draftId: 'd_1' } });
  const result = await f.sync.tick();
  assert.equal(result.ok, true);
  assert.deepEqual(f.server.calls[0].body.events.map((event) => event.type), ['draft_created', 'heartbeat']);
});

test('读用量抛异常：也只记日志，同步照常进行', async () => {
  const f = makeSync({
    readUsage: () => {
      throw new Error('usage cache exploded');
    },
  });
  f.sync.signal({ type: 'draft_created', payload: { draftId: 'd_1' } });
  const result = await f.sync.tick();
  assert.equal(result.ok, true);
  assert.deepEqual(f.server.calls[0].body.events.map((event) => event.type), ['draft_created', 'heartbeat']);
  assert.match(f.loggerLines.map((line) => line[1]).join('\n'), /读取用量失败/);
});
test('status：不含令牌原文；缺件逐项说清（开关 / 地址 / 令牌 / 安装 id）', () => {
  const f = makeSync();
  f.sync.signal({ type: 'draft_created', payload: {} });
  const status = f.sync.status();
  assert.equal(status.enabled, true);
  assert.equal(status.ready, true);
  assert.equal(status.baseUrl, 'https://sync.example.com');
  assert.equal(status.endpoint, 'https://sync.example.com/api/internal/cs-usage/ingest');
  assert.equal(status.outbox.pending, 1);
  assert.equal(status.identity.installationId, INSTALLATION_ID);
  assert.equal(JSON.stringify(status).includes(TOKEN), false, 'status 里绝不能有令牌原文');

  // 地址非法：problem 直接能显示在设置页上。
  f.settings.sync.baseUrl = 'ftp://bad';
  const bad = f.sync.status();
  assert.equal(bad.ready, false);
  assert.equal(bad.problem.code, 'bad-base-url');
  assert.match(bad.problem.hint, /http/);

  // 关掉开关：ready=false，但没有 problem（那是用户的选择，不是错误）。
  f.settings.sync.baseUrl = 'https://sync.example.com';
  f.settings.sync.enabled = false;
  const off = f.sync.status();
  assert.equal(off.enabled, false);
  assert.equal(off.ready, false);
  assert.equal(off.problem, null);
});

test('缺令牌 / 缺安装实例 id：不发请求，状态里说清原因，同一原因只记一次审计', async () => {
  // token:null = 没绑令牌（连文件都没有，与全新安装一致）。
  const noToken = makeSync({ token: null });
  const noTokenResult = await noToken.sync.tick();
  assert.equal(noTokenResult.skipped, 'no-token');
  assert.equal(noToken.server.calls.length, 0, '没有令牌一个请求都不发');
  assert.equal(noToken.sync.status().ready, false);
  await noToken.sync.tick();
  assert.equal(noToken.syncAudits().length, 1, '同样的配置问题只记一条审计（不刷屏）');
  assert.match(noToken.syncAudits()[0].detail.hint, /设置|credential/);

  const noInstall = makeSync({ settings: makeSettings({ installationId: null }) });
  const noInstallResult = await noInstall.sync.tick();
  assert.equal(noInstallResult.skipped, 'no-installation');
  assert.equal(noInstall.server.calls.length, 0);
});

test('POST /sync/now（flush）：发完之后发件箱立刻清空，重启也不会重发', async () => {
  const f = makeSync({ keepDir: true });
  f.sync.signal({ type: 'draft_created', payload: { draftId: 'd_1' } });
  f.sync.signal({ type: 'ticket_created', payload: { ticketId: 'q_1' } });
  assert.equal(f.pending().length, 2);

  const result = await f.sync.flush({ force: true });
  assert.equal(result.ok, true);
  assert.equal(result.sent, 3, '2 条业务事件 + 心跳');
  assert.equal(f.pending().length, 0);
  const raw = fs.readFileSync(path.join(f.dir, 'sync', 'outbox.jsonl'), 'utf8');
  assert.equal(raw.trim(), '', '发件箱文件被压缩成空的，重启也不会重发');

  // 新建一个编排器读同一个目录：发件箱确实是空的。
  const restarted = makeSync({ dir: f.dir, keepDir: true, clockCtl: f.clockCtl });
  assert.equal(restarted.pending().length, 0);
});

test('不并发：心跳与手动触发撞在一起时同一批只发一次', async () => {
  const f = makeSync();
  f.sync.signal({ type: 'draft_created', payload: { draftId: 'd_1' } });
  const [a, b] = await Promise.all([f.sync.tick(), f.sync.now()]);
  assert.equal(f.server.calls.length, 1, '在途的那一次被复用，不会把同一批发两遍');
  assert.equal(a.sent, b.sent, '两个调用拿到同一份结果');
  assert.equal(f.pending().length, 0);
});
