/**
 * lib/reasoning.js 的单元测试（v0.19.0 T3）。
 *
 * 重点覆盖契约 §5.1 的行为：多轮上下文（买家最后消息优先、已有 outbound 不再重复问候、
 * 买家已给照片/地址就不再要、纯致谢短回、改口识别、风险标记）、正文规划的安全改写、
 * 硬护栏（不新增订单号/链接/邮箱/金额/时间承诺、不删 free of charge / part only）、
 * 幂等与坏输入降级。
 *
 * 测试 fixture 全部是假数据：订单号 123-4567890-1234567、买家 Testbuyer、
 * 邮箱 test@example.com、地址 123 Main Street, Springfield, IL 62704 —— 都是刻意编的。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { buildDraft } from '../lib/reply.js';
import {
  REASONING_VERSION,
  analyzeConversation,
  checkPlanGuardrails,
  containsPhrase,
  planBody,
} from '../lib/reasoning.js';

const ORDER = '123-4567890-1234567';
const STORE = 'Amazon-Testbrand-管理员';
const BUYER = 'Testbuyer';
const FAKE_EMAIL = 'test@example.com';
const FAKE_URL = 'https://example.com/help';
const FAKE_ADDRESS = '123 Main Street, Springfield, IL 62704';
const REPLACEMENT_SUBJECT = 'Damaged or defective item: Request a replacement item';
const SHIPPING_SUBJECT = 'Package not received: Where is my order?';

/** 造一条消息。 */
function msg(dir, body, date) {
  const item = { dir, body };
  if (date) item.date = date;
  return item;
}

/** 用 buildDraft 生成模板正文（保证测试跟真实模板同步，而不是抄一份正文）。 */
function buildFor(thread, inbound, extra = {}) {
  return buildDraft({
    buyer: extra.buyer ?? BUYER,
    subject: extra.subject ?? thread.subject ?? '',
    orderId: extra.orderId ?? thread.orderId ?? '',
    inbound,
    storeName: STORE,
  });
}

/** 取正文里的段落。 */
function paragraphsOf(body) {
  return String(body ?? '').split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean);
}

/** 取正文的「内容段落」：去掉问候、落款与署名（用于断言多轮最长 2 段）。 */
function contentParagraphsOf(body) {
  const paragraphs = paragraphsOf(body);
  const isGreeting = (p) => /^(?:hi|hello|dear)\b[^\n]*[,!]$/i.test(p) && !/\n/.test(p);
  const isClosing = (p) => /^(?:best|kind|warm|sincere)\s+regards[,!.]?$|^sincerely[,!.]?$/i.test(p);
  const closing = paragraphs.findIndex(isClosing);
  return paragraphs.filter((paragraph, index) => {
    if (index === 0 && isGreeting(paragraph)) return false;
    if (closing >= 0 && (index === closing || index === closing + 1)) return false;
    return true;
  });
}

/** 一句「多轮、买家已给照片 + 地址」的会话。 */
function photoGivenCase() {
  const thread = {
    messages: [
      msg('in', 'Hello, the rail of my bed arrived broken. I need a replacement part please.', '2026-10-20T09:00:00Z'),
      msg('out', 'Hello Testbuyer, We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set. So that we send the right part, please reply here with a photo of the damaged part. Best regards, Testbrand Customer Service', '2026-10-20T11:00:00Z'),
      msg('in', 'Here is the photo of the damaged part. My address is ' + FAKE_ADDRESS + '.', '2026-10-21T08:00:00Z'),
    ],
    buyer: BUYER,
    subject: REPLACEMENT_SUBJECT,
    orderId: ORDER,
  };
  const built = buildFor(thread, thread.messages[2].body);
  return { thread, built, reasoning: analyzeConversation({ platform: 'amazon', thread, target: { buyer: BUYER }, built, style: null, storeName: STORE }) };
}

/** 一个「首轮换货、买家还没给照片」的会话。 */
function firstReplacementCase() {
  const inbound = 'The bed arrived with a broken leg. I need a replacement leg, the item is damaged.';
  const thread = { messages: [msg('in', inbound, '2026-10-20T09:00:00Z')], buyer: BUYER, subject: REPLACEMENT_SUBJECT, orderId: ORDER };
  const built = buildFor(thread, inbound);
  return { thread, built, reasoning: analyzeConversation({ platform: 'amazon', thread, target: {}, built, style: null, storeName: STORE }) };
}

/* ================================================================== *
 * analyzeConversation
 * ================================================================== */

test('analyzeConversation：输出具备契约要求的字段与枚举值', () => {
  const { reasoning } = photoGivenCase();
  assert.equal(reasoning.version, REASONING_VERSION);
  assert.equal(reasoning.intent, 'replacement');
  assert.ok(['high', 'medium', 'low'].includes(reasoning.intentConfidence));
  assert.ok(Array.isArray(reasoning.intentEvidence) && reasoning.intentEvidence.length > 0);
  assert.equal(typeof reasoning.buyer, 'object');
  assert.ok(['neutral', 'upset', 'urgent', 'grateful', 'confused'].includes(reasoning.buyer.tone));
  assert.ok(['low', 'normal', 'high'].includes(reasoning.buyer.urgency));
  assert.ok(Array.isArray(reasoning.buyer.asks));
  assert.ok(Array.isArray(reasoning.buyer.unresolved));
  assert.equal(typeof reasoning.buyer.repeated, 'boolean');
  assert.equal(reasoning.history.inbound, 2);
  assert.equal(reasoning.history.outbound, 1);
  assert.ok(Array.isArray(reasoning.strategy.mustMention));
  assert.ok(Array.isArray(reasoning.strategy.mustAvoid));
  assert.equal(typeof reasoning.strategy.acknowledgeOnly, 'boolean');
  assert.equal(typeof reasoning.strategy.escalate, 'boolean');
  assert.equal(typeof reasoning.style.greeting, 'string');
  assert.equal(typeof reasoning.style.closing, 'string');
  assert.equal(typeof reasoning.style.applied, 'boolean');
  assert.ok(Array.isArray(reasoning.risks));
  assert.ok(Array.isArray(reasoning.steps));
});

test('analyzeConversation：买家最后一条消息优先（主题说换货、买家改口退款）', () => {
  const thread = {
    messages: [
      msg('in', 'The item arrived damaged. I want a replacement part.', '2026-10-20T09:00:00Z'),
      msg('out', 'Hello Testbuyer, We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set. Best regards, Testbrand Customer Service', '2026-10-20T10:00:00Z'),
      msg('in', 'no thank you, i would just like the refund. this is unacceptable.', '2026-10-21T09:00:00Z'),
    ],
    buyer: BUYER,
    subject: REPLACEMENT_SUBJECT,
    orderId: ORDER,
  };
  const built = buildFor(thread, thread.messages[2].body);
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built, style: null });
  assert.equal(reasoning.intent, 'refund');
  assert.equal(reasoning.intentConfidence, 'medium');
  assert.ok(reasoning.intentEvidence.some((line) => line.includes('改口')), '应标注买家改口');
  assert.ok(reasoning.risks.some((risk) => risk.kind === 'ambiguous_intent'));
  assert.equal(reasoning.buyer.tone, 'upset');
  assert.equal(reasoning.strategy.name, 'investigate');
});

test('analyzeConversation：模板意图与会话不一致时以买家最后消息为准', () => {
  const thread = {
    messages: [msg('in', 'My parcel has not arrived yet, where is my order?')],
    buyer: BUYER,
    subject: REPLACEMENT_SUBJECT,
    orderId: ORDER,
  };
  const built = buildFor(thread, thread.messages[0].body);
  // 故意把模板意图改成换货，模拟老数据/主题判错。
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: { ...built, intent: 'replacement' } });
  assert.equal(reasoning.intent, 'shipping');
  assert.ok(reasoning.intentEvidence.some((line) => line.includes('不一致') || line.includes('主题')));
});

test('analyzeConversation：最后一条没有诉求词时沿用本轮更早的诉求', () => {
  const thread = {
    messages: [
      msg('in', 'The item is damaged and I need a replacement part.'),
      msg('out', 'Hello Testbuyer, We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set. Best regards, Testbrand Customer Service'),
      msg('in', 'any update on this?'),
    ],
    subject: 'Customer question',
  };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.equal(reasoning.intent, 'replacement');
  assert.equal(reasoning.intentConfidence, 'medium');
  assert.ok(reasoning.intentEvidence.some((line) => line.includes('更早')));
});

test('analyzeConversation：首轮换货但还没照片 -> 要照片、缺照片风险', () => {
  const { reasoning } = firstReplacementCase();
  assert.equal(reasoning.strategy.name, 'acknowledge_and_ask_photo');
  assert.equal(reasoning.strategy.acknowledgeOnly, false);
  assert.ok(reasoning.buyer.unresolved.some((item) => /photo/i.test(item)));
  assert.ok(reasoning.risks.some((risk) => risk.kind === 'missing_photo'));
  assert.equal(reasoning.history.outbound, 0);
});

test('analyzeConversation：买家已给照片 -> 策略改为道歉并补发，不再标缺照片', () => {
  const { reasoning } = photoGivenCase();
  assert.equal(reasoning.strategy.name, 'apologize_and_replace');
  assert.ok(!reasoning.buyer.unresolved.some((item) => /photo/i.test(item)));
  assert.ok(!reasoning.risks.some((risk) => risk.kind === 'missing_photo'));
});

test('analyzeConversation：纯致谢 -> close_thanks / acknowledgeOnly / 低急迫', () => {
  const thread = {
    messages: [
      msg('in', 'The replacement arrived, thank you so much!'),
      msg('out', 'Hello Testbuyer, Thank you for your kind message - we are glad we could help. If anything else comes up with your order, just reply here and we will take care of it. Best regards, Testbrand Customer Service'),
      msg('in', 'thank you'),
    ],
    subject: 'Thank you',
  };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {}, style: null });
  assert.equal(reasoning.intent, 'acknowledge');
  assert.equal(reasoning.strategy.name, 'close_thanks');
  assert.equal(reasoning.strategy.acknowledgeOnly, true);
  assert.equal(reasoning.buyer.urgency, 'low');
  assert.equal(reasoning.buyer.tone, 'grateful');
  assert.ok(reasoning.strategy.mustAvoid.includes('new follow-up questions'));
});

test('analyzeConversation：历史承诺与上次回复摘要', () => {
  const { reasoning } = photoGivenCase();
  assert.ok(reasoning.history.priorPromises.some((item) => item.includes('free replacement part')));
  assert.ok(reasoning.history.priorPromises.some((item) => item.includes('part only')));
  assert.ok(reasoning.history.lastOutboundSummary.includes('要求提供照片'));
  assert.ok(reasoning.history.lastOutboundSummary.length <= 200);
});

test('analyzeConversation：退款意图 -> refund_assertion 风险与 mustAvoid 口径', () => {
  const thread = { messages: [msg('in', 'I want my money back, please process a refund for this order. It has been a month and nobody replied.')], subject: 'Customer question' };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.equal(reasoning.intent, 'refund');
  assert.ok(reasoning.risks.some((risk) => risk.kind === 'refund_assertion'));
  assert.ok(reasoning.strategy.mustAvoid.includes('refund processed'));
});

test('analyzeConversation：买家不满 + 退款 -> 升级人工', () => {
  const thread = { messages: [msg('in', 'This is unacceptable, I have been waiting for weeks. I want the refund now.')] };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.equal(reasoning.buyer.tone, 'upset');
  assert.equal(reasoning.buyer.urgency, 'high');
  assert.equal(reasoning.strategy.escalate, true);
  assert.ok(reasoning.risks.some((risk) => risk.kind === 'buyer_upset'));
});

test('analyzeConversation：威胁类表述触发升级（chargeback/差评）', () => {
  const thread = { messages: [msg('in', 'If you do not refund me I will open a chargeback and leave a negative review.')] };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.equal(reasoning.strategy.escalate, true);
});

test('analyzeConversation：买家连发多条 -> repeated 与高急迫', () => {
  const thread = {
    messages: [
      msg('in', 'Hello?'),
      msg('in', 'Are you there?'),
      msg('in', 'I still need help with the damaged part!'),
    ],
    subject: REPLACEMENT_SUBJECT,
  };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.equal(reasoning.buyer.repeated, true);
  assert.equal(reasoning.buyer.urgency, 'high');
});

test('analyzeConversation：多地址 -> 标出未确认用哪个地址', () => {
  const inbound = 'The part is damaged. I need a replacement. Here are two addresses: 123 Main Street, Springfield, IL 62704 and 456 Oak Avenue, Springfield, IL 62705.';
  const thread = { messages: [msg('in', inbound)], subject: REPLACEMENT_SUBJECT };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.ok(reasoning.buyer.unresolved.some((item) => /more than one address/i.test(item)));
});

test('analyzeConversation：买家语言不是英文 -> language_mismatch 风险', () => {
  const thread = { messages: [msg('in', 'Das Paket ist kaputt und ich brauche bitte ein Ersatzteil. Vielen Dank fuer die Hilfe.')] };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.ok(reasoning.risks.some((risk) => risk.kind === 'language_mismatch'));
});

test('analyzeConversation：口吻记忆 guidance 会反射到 style 字段', () => {
  const { thread, built } = firstReplacementCase();
  const reasoning = analyzeConversation({
    platform: 'amazon',
    thread,
    target: {},
    built,
    style: { version: 7, greeting: 'Hi {name},', closing: 'Kind regards,', targetChars: 420 },
  });
  assert.equal(reasoning.style.version, 7);
  assert.equal(reasoning.style.greeting, 'Hi {name},');
  assert.equal(reasoning.style.closing, 'Kind regards,');
  assert.equal(reasoning.style.targetChars, 420);
  assert.equal(reasoning.style.applied, false);
});

test('analyzeConversation：步骤不超过 8 步且包含关键 key', () => {
  const { reasoning } = photoGivenCase();
  assert.ok(reasoning.steps.length >= 4 && reasoning.steps.length <= 8);
  const keys = reasoning.steps.map((step) => step.key);
  for (const key of ['intent', 'history', 'buyer', 'guard']) assert.ok(keys.includes(key), '缺少步骤 ' + key);
  for (const step of reasoning.steps) {
    assert.equal(typeof step.label, 'string');
    assert.equal(typeof step.detail, 'string');
    assert.ok(step.detail.length <= 240);
  }
});

test('analyzeConversation：JSON 可序列化且不超过 4KB（40 条超长消息）', () => {
  const messages = [];
  for (let index = 0; index < 20; index += 1) {
    messages.push(msg('in', 'The item is damaged and I need a replacement part. ' + 'detail '.repeat(150), index % 2 ? '2026-10-2' + (index % 9) + 'T09:00:00Z' : undefined));
    messages.push(msg('out', 'We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set. ' + 'Thanks '.repeat(120), '2026-10-20T10:00:00Z'));
  }
  const thread = { messages, subject: REPLACEMENT_SUBJECT };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  const json = JSON.stringify(reasoning);
  assert.ok(Buffer.byteLength(json, 'utf8') <= 4096, 'reasoning 超过 4KB：' + Buffer.byteLength(json, 'utf8'));
  assert.equal(reasoning.history.inbound, 20);
  assert.equal(reasoning.history.outbound, 20);
});

test('analyzeConversation：轨迹里不出现订单号/买家名/邮箱/链接/原文', () => {
  const inbound = 'Hi, my order is ' + ORDER + ', email ' + FAKE_EMAIL + ', link ' + FAKE_URL + '. The item arrived damaged, I need a replacement part.';
  const thread = {
    messages: [
      msg('in', inbound),
      msg('out', 'Hello Testbuyer, We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set. Best regards, Testbrand Customer Service'),
    ],
    buyer: BUYER,
    subject: REPLACEMENT_SUBJECT,
    orderId: ORDER,
  };
  const built = buildFor(thread, inbound);
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: { buyer: BUYER, orderId: ORDER }, built, storeName: STORE });
  const json = JSON.stringify(reasoning);
  assert.ok(!json.includes(ORDER), '不应落盘订单号');
  assert.ok(!json.includes(BUYER), '不应落盘买家名');
  assert.ok(!json.includes(FAKE_EMAIL), '不应落盘邮箱');
  assert.ok(!json.includes('example.com'), '不应落盘链接');
  assert.ok(!json.includes('The item arrived damaged'), '不应复制买家原文');
});

test('analyzeConversation：坏输入不抛异常，返回合法兜底', () => {
  for (const input of [null, undefined, 'nope', 42, [], { thread: null }, { thread: { messages: 'bad' } }, { thread: { messages: [null, 1, {}, { dir: 'unknown', body: 'x' }] } }]) {
    const reasoning = analyzeConversation(input);
    assert.equal(reasoning.version, REASONING_VERSION);
    assert.equal(typeof reasoning.intent, 'string');
    assert.ok(['high', 'medium', 'low'].includes(reasoning.intentConfidence));
    assert.equal(typeof reasoning.history.inbound, 'number');
    assert.ok(Array.isArray(reasoning.steps));
  }
});

test('analyzeConversation：日期可解析规范成 ISO，解析不了保留原文', () => {
  const thread = {
    messages: [
      msg('in', 'damaged item, need replacement part', 'Oct 20, 2026 9:00 AM'),
      msg('out', 'We can send you the affected part free of charge as a replacement. Best regards, Testbrand Customer Service', 'not-a-date-但保留原文'),
    ],
    subject: REPLACEMENT_SUBJECT,
  };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.match(reasoning.history.lastInboundAt, /^2026-10-20T/);
  assert.ok(reasoning.history.lastOutboundAt.length <= 40);
  assert.equal(reasoning.history.lastOutboundAt, 'not-a-date-但保留原文');
});

test('analyzeConversation：同一输入两次输出完全一致（确定性）', () => {
  const { thread, built } = photoGivenCase();
  const a = analyzeConversation({ platform: 'amazon', thread, target: {}, built, style: null });
  const b = analyzeConversation({ platform: 'amazon', thread, target: {}, built, style: null });
  assert.deepEqual(a, b);
});

test('analyzeConversation：buyer asks/unresolved 都是短字符串并限量', () => {
  const { reasoning } = firstReplacementCase();
  for (const item of [...reasoning.buyer.asks, ...reasoning.buyer.unresolved]) {
    assert.equal(typeof item, 'string');
    assert.ok(item.length <= 160);
  }
  assert.ok(reasoning.buyer.asks.length <= 5);
  assert.ok(reasoning.buyer.unresolved.length <= 5);
  assert.ok(reasoning.risks.length <= 6);
});

test('containsPhrase：忽略大小写与空白差异', () => {
  assert.equal(containsPhrase('we cover this Free  of Charge', 'free of charge'), true);
  assert.equal(containsPhrase('part only', 'PART ONLY'), true);
  assert.equal(containsPhrase('nothing here', 'free of charge'), false);
  assert.equal(containsPhrase(null, 'x'), false);
  assert.equal(containsPhrase('x', ''), false);
});

/* ================================================================== *
 * planBody：多轮、致谢、已提供信息、口吻
 * ================================================================== */

test('planBody：多轮会话不再重复完整问候，改 Hi,', () => {
  const { built, reasoning } = photoGivenCase();
  const planned = planBody({ built, reasoning, style: null });
  assert.ok(planned.body.startsWith('Hi,'), '多轮应以 Hi, 开头');
  assert.ok(!planned.body.includes('Hello Testbuyer,'));
  assert.ok(planned.applied.some((item) => item.includes('多轮会话')));
});

test('planBody：首轮回复保留完整问候（没有口吻记忆时）', () => {
  const { built, reasoning } = firstReplacementCase();
  const planned = planBody({ built, reasoning, style: null });
  assert.ok(planned.body.startsWith('Hello Testbuyer,'), '首轮应保留 Hello Testbuyer,');
  assert.ok(!planned.body.startsWith('Hi,'));
});

test('planBody：套用口吻记忆的问候与落款（首轮）', () => {
  const { built, reasoning } = firstReplacementCase();
  const planned = planBody({ built, reasoning, style: { version: 2, greeting: 'Hi {name},', closing: 'Kind regards,' } });
  assert.ok(planned.body.startsWith('Hi Testbuyer,'), '问候应套用口吻模板并保留买家名');
  assert.ok(planned.body.includes('Kind regards,'), '落款应替换');
  assert.ok(!planned.body.includes('Hello Testbuyer,'));
  assert.ok(planned.applied.some((item) => item.includes('问候')));
  assert.ok(planned.applied.some((item) => item.includes('落款')));
});

test('planBody：口吻问候模板拿不到买家名时退化成 Hi,', () => {
  // 模板正文要够长（普通改写要求 >= 120 字符），否则会被「过短」兜底退回原文。
  const built = { body: 'Hello,\n\nThank you for reaching out about your damaged item. We are very sorry for the trouble this has caused, and we would like to make it right for you as quickly as possible.\n\nBest regards,\n\nTestbrand Customer Service\n\n' };
  const reasoning = { intent: 'replacement', history: { outbound: 0 }, buyer: { unresolved: ['photo of the damaged part not provided'] }, strategy: { name: 'acknowledge_and_ask_photo' } };
  const planned = planBody({ built, reasoning, style: { greeting: 'Hi {name},', closing: '' } });
  assert.ok(planned.body.startsWith('Hi,'));
});

test('planBody：纯致谢短回 <= 3 句且不再追问', () => {
  const built = buildFor({ subject: 'Thank you' }, 'thank you');
  const reasoning = {
    intent: 'acknowledge',
    history: { outbound: 1 },
    buyer: { unresolved: [] },
    strategy: { name: 'close_thanks', acknowledgeOnly: true, mustMention: [] },
  };
  const planned = planBody({ built, reasoning, style: null });
  assert.ok(planned.body.startsWith('Hi,'), '多轮致谢用短问候');
  assert.ok(!planned.body.includes('If anything else comes up'), '不应保留追问段');
  assert.ok(planned.body.length < built.body.length, '致谢短回应比模板短');
  assert.ok(planned.applied.some((item) => item.includes('纯致谢')));
  const sentences = planned.body
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => !/^(?:hi|hello|dear)\b[,!]?$/i.test(part) && !/^(?:best|kind|warm)\s+regards[,!.]?$/i.test(part))
    .join(' ')
    .split(/(?<=[.!?])\s+/)
    .filter(Boolean);
  assert.ok(sentences.length <= 3, '纯致谢内容应 <= 3 句，实际 ' + sentences.length);
});

test('planBody：买家已给照片就不再要照片，且安全承诺句仍在', () => {
  const { built, reasoning } = photoGivenCase();
  const planned = planBody({ built, reasoning, style: null });
  assert.ok(!/photo of the damaged part/i.test(planned.body), '不应再索要照片');
  assert.ok(!/please reply here with a photo/i.test(planned.body));
  assert.equal(containsPhrase(planned.body, 'free of charge'), true, '必须保留 free of charge');
  assert.equal(containsPhrase(planned.body, 'part only'), true, '必须保留 part only');
  assert.ok(planned.applied.some((item) => item.includes('照片')));
});

test('planBody：买家已给地址就不再要求确认地址', () => {
  const inbound = 'My order has not arrived yet. My address is ' + FAKE_ADDRESS + '.';
  const thread = { messages: [msg('in', inbound)], subject: SHIPPING_SUBJECT, orderId: ORDER };
  const built = buildFor(thread, inbound);
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built });
  assert.ok(reasoning.buyer.unresolved.every((item) => !/address/i.test(item)), '地址已给，不应列为未解决');
  const planned = planBody({ built, reasoning, style: null });
  assert.ok(!/confirm that the shipping address on the order/i.test(planned.body), '不应再要求确认地址');
  assert.ok(planned.applied.some((item) => item.includes('地址')));
});

test('planBody：买家没给地址时保留确认地址的追问', () => {
  const inbound = 'My order has not arrived yet, where is it?';
  const thread = { messages: [msg('in', inbound)], subject: SHIPPING_SUBJECT, orderId: ORDER };
  const built = buildFor(thread, inbound);
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built });
  const planned = planBody({ built, reasoning, style: null });
  assert.ok(/shipping address on the order/i.test(planned.body), '缺地址时应继续追问地址');
});

test('planBody：买家给了多个地址时仍要确认（不能替买家猜）', () => {
  const inbound = 'The part is damaged. I need a replacement. Addresses: 123 Main Street, Springfield, IL 62704 or 456 Oak Avenue, Springfield, IL 62705.';
  const thread = { messages: [msg('in', inbound)], subject: REPLACEMENT_SUBJECT };
  const built = buildFor(thread, inbound);
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built });
  assert.ok(reasoning.buyer.unresolved.some((item) => /more than one address/i.test(item)));
  const planned = planBody({ built, reasoning, style: null });
  assert.ok(/confirm/i.test(planned.body), '多地址必须让买家确认用哪个');
});

test('planBody：多轮回复内容段压到 2 段以内（保留安全承诺句）', () => {
  const { built, reasoning } = photoGivenCase();
  const planned = planBody({ built, reasoning, style: { version: 1, greeting: 'Hi {name},', closing: 'Best regards,' } });
  const content = contentParagraphsOf(planned.body);
  assert.ok(content.length <= 2, '多轮内容段应 <= 2，实际 ' + content.length + '：' + JSON.stringify(content));
  assert.equal(containsPhrase(planned.body, 'free of charge'), true);
  assert.equal(containsPhrase(planned.body, 'part only'), true);
  assert.ok(planned.applied.some((item) => item.includes('压缩')));
});

test('planBody：首轮回复不压缩内容段（完整模板结构）', () => {
  const { built, reasoning } = firstReplacementCase();
  const planned = planBody({ built, reasoning, style: null });
  const content = contentParagraphsOf(planned.body);
  assert.ok(content.length > 2, '首轮不应压缩模板内容，实际 ' + content.length);
  assert.ok(planned.body.length >= 120);
});

test('planBody：改写不新增订单号/链接/金额（只允许删、不允许加）', () => {
  const { built, reasoning } = photoGivenCase();
  const planned = planBody({ built, reasoning, style: null });
  const countOrder = (text) => (String(text).match(/\b\d{3}-\d{7}-\d{7}\b/g) ?? []).length;
  assert.ok(countOrder(planned.body) <= countOrder(built.body));
  assert.ok(!/https?:\/\//i.test(planned.body));
  assert.ok(!/\$\s?\d/.test(planned.body));
  assert.equal(checkPlanGuardrails(built.body, planned.body).ok, true);
  assert.equal(planned.body.length >= 120, true);
});

test('planBody：目标长度与派生正文差距大时只记 notes，不硬删安全内容', () => {
  const { built, reasoning } = firstReplacementCase();
  const planned = planBody({ built, reasoning, style: { version: 1, greeting: '', closing: '', targetChars: 2000 } });
  assert.ok(planned.notes.some((note) => note.includes('目标长度')), '应提示长度差异');
  assert.equal(containsPhrase(planned.body, 'free of charge'), true);
});

test('planBody：幂等（第二次传入第一次的输出，正文不再变化）', () => {
  const { built, reasoning } = photoGivenCase();
  const style = { version: 1, greeting: 'Hi {name},', closing: 'Kind regards,' };
  const first = planBody({ built, reasoning, style });
  const second = planBody({ built: { ...built, body: first.body }, reasoning, style });
  assert.equal(second.body, first.body);
});

test('planBody：损坏输入不抛异常，返回原文 + notes', () => {
  const cases = [
    [null, ''],
    [undefined, ''],
    [{}, ''],
    [{ built: null }, ''],
    [{ built: { body: '' } }, ''],
    [{ built: { body: 'Hello Testbuyer, thanks.' } }, 'Hello Testbuyer, thanks.'],
    [{ built: { body: 'x' }, reasoning: null }, 'x'],
    [{ built: { body: 'Hello Testbuyer, thanks.' }, reasoning: 'bad' }, 'Hello Testbuyer, thanks.'],
    [{ built: { body: 'Hello Testbuyer, thanks.' }, reasoning: { intent: 42, strategy: 'bad', history: [] } }, 'Hello Testbuyer, thanks.'],
  ];
  for (const [input, expectedBody] of cases) {
    const planned = planBody(input);
    assert.equal(typeof planned.body, 'string');
    assert.equal(planned.body, expectedBody);
    assert.ok(Array.isArray(planned.applied));
    assert.ok(Array.isArray(planned.notes));
    assert.ok(planned.notes.length > 0);
  }
});

test('planBody：applied/notes 都是短字符串', () => {
  const { built, reasoning } = photoGivenCase();
  const planned = planBody({ built, reasoning, style: { version: 1, greeting: 'Hi {name},', closing: 'Kind regards,' } });
  for (const item of [...planned.applied, ...planned.notes]) {
    assert.equal(typeof item, 'string');
    assert.ok(item.length > 0 && item.length <= 200);
  }
});

/* ================================================================== *
 * 硬护栏
 * ================================================================== */

test('checkPlanGuardrails：删除 free of charge / part only 会被拦住', () => {
  const baseline = 'We can send you the affected part free of charge as a replacement - this covers the part only, not the whole set.';
  const bad = 'We can send you a new part.';
  const verdict = checkPlanGuardrails(baseline, bad);
  assert.equal(verdict.ok, false);
  assert.ok(verdict.notes.some((note) => note.includes('free of charge')));
  const verdictPartOnly = checkPlanGuardrails(baseline, 'We can send you the affected part free of charge as a replacement.');
  assert.equal(verdictPartOnly.ok, false);
  assert.ok(verdictPartOnly.notes.some((note) => note.includes('part only')));
});

test('checkPlanGuardrails：新增订单号/邮箱/链接/金额/时间承诺都会被拦住', () => {
  const baseline = 'Hello Testbuyer, we are sorry about the damage.';
  assert.equal(checkPlanGuardrails(baseline, baseline + ' Your order ' + ORDER + ' is on the way.').ok, false);
  assert.equal(checkPlanGuardrails(baseline, baseline + ' Email us at ' + FAKE_EMAIL + ' anytime.').ok, false);
  assert.equal(checkPlanGuardrails(baseline, baseline + ' See ' + FAKE_URL + ' for details.').ok, false);
  assert.equal(checkPlanGuardrails(baseline, baseline + ' We can refund $25 to you.').ok, false);
  assert.equal(checkPlanGuardrails(baseline, baseline + ' It will arrive within 24 hours.').ok, false);
});

test('checkPlanGuardrails：新增退款断言/money back guaranteed 会被拦住', () => {
  const baseline = 'Hello Testbuyer, we are sorry about the damage.';
  assert.equal(checkPlanGuardrails(baseline, baseline + ' A refund has been processed for you.').ok, false);
  assert.equal(checkPlanGuardrails(baseline, baseline + ' money back guaranteed.').ok, false);
});

test('checkPlanGuardrails：模板原有的订单号/时效不算违规（只拦新增）', () => {
  const baseline = 'Hello Testbuyer, your order ' + ORDER + ' was shipped. A refund normally returns within 3 to 5 business days.';
  assert.equal(checkPlanGuardrails(baseline, baseline).ok, true);
  // 删掉原有内容不算新增
  assert.equal(checkPlanGuardrails(baseline, 'Hello Testbuyer.').ok, true);
});

/* ================================================================== *
 * 缺件/少发：只识别与标注，不擅自改模板口径
 * ================================================================== */

test('analyzeConversation：缺件（少发/漏发）会在策略里标注，但不改意图判定', () => {
  const thread = {
    messages: [msg('in', 'The package arrived incomplete - the missing part is one of the side rails. Please help.')],
    subject: REPLACEMENT_SUBJECT,
  };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.equal(reasoning.intent, 'replacement');
  assert.ok(reasoning.buyer.asks.some((item) => item.includes('parts missing')), 'asks 应标注缺件');
  assert.ok(reasoning.strategy.mustMention.includes('missing part'), 'mustMention 应包含缺件件名');
  assert.ok(reasoning.strategy.mustAvoid.includes('asking for a damage photo'), 'mustAvoid 应提示不要机械索要损坏照片');
  assert.ok(reasoning.intentEvidence.some((item) => item.includes('缺件')), '证据里应写明缺件');
  assert.ok(reasoning.steps.some((step) => step.key === 'buyer' && step.detail.includes('缺件')));
});

test('analyzeConversation：中文「缺件/漏发」也能识别', () => {
  const thread = { messages: [msg('in', '收到货了但是缺件，少了两个螺丝，麻烦补发一下。')] };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.ok(reasoning.buyer.asks.some((item) => item.includes('parts missing')));
  assert.ok(reasoning.strategy.mustAvoid.includes('asking for a damage photo'));
});

test('analyzeConversation：运输损坏不误判成缺件', () => {
  const thread = { messages: [msg('in', 'The rail arrived broken and damaged, the box was crushed. I need a replacement part.')] };
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built: {} });
  assert.ok(!reasoning.buyer.asks.some((item) => item.includes('parts missing')));
  assert.ok(!reasoning.strategy.mustAvoid.includes('asking for a damage photo'));
});

test('planBody：缺件标注只进 reasoning，不额外增删模板正文（口径由模板负责）', () => {
  const inbound = 'The package arrived incomplete - the missing part is one of the side rails. Please help.';
  const thread = { messages: [msg('in', inbound)], subject: REPLACEMENT_SUBJECT };
  const built = buildFor(thread, inbound);
  const reasoning = analyzeConversation({ platform: 'amazon', thread, target: {}, built });
  const planned = planBody({ built, reasoning, style: null });
  // 缺件口径属于模板层（v0.14/v0.19 模板），reasoning.planBody 只做会话感知的安全改写：
  // 首轮、没给照片/地址时不应该动模板正文（不新增地址追问、也不越过模板删句子）。
  assert.equal(planned.body, built.body, '首轮缺件不应改写模板正文');
  assert.equal(containsPhrase(planned.body, 'free of charge'), true);
  assert.equal(containsPhrase(planned.body, 'part only'), true);
});

