/**
 * 身份：这台机器是「谁」，以及事件是谁产生的。
 *
 * 有两层身份，刻意分开、**不能互相冒充**：
 *   1. **安装实例**（installationId）—— 一台机器的身份。第一次绑定同步令牌时生成，
 *      之后随同步事件一起上报，平台侧靠它区分「这台机器」。
 *   2. **操作者**（operatorId/operatorKind）—— 一条事件是**哪个客服**造成的。
 *      一机一人：一台机器绑一个客服的同步令牌，绑了就是 `token`，没绑就是 `unbound`。
 *
 * 为什么 operatorId 不用令牌原文：审计文件是「可以随便看、可以整份发给别人排障」的东西，
 * 令牌的任何一个可用形态都不能落进去。所以取 tokenHash 的前 12 位拼一个**不可逆**的短标识 ——
 * 它能回答「这几条是不是同一个客服干的」，但拿它发不了任何请求。
 *
 * ⚠️ **设备级标识绝不能冒充操作者**。控制台令牌 `x-cs-token`、来源 IP、User-Agent 都是
 * 「这台机器的这次控制台会话」，同一台机器上三个人共用同一个值。拿它派生 operatorId，
 * 会把三个人记成一个人 —— 多端看板的「谁干了多少」直接算错。设备本来就由 installation_id
 * 区分，不需要 operatorId 再重复一次。所以这里**没有**任何从请求头派生身份的入口。
 *
 * 本模块全部是纯函数：不读盘、不抛异常、没有副作用。调用方（审计、同步、路由）
 * 各自决定拿到什么。
 *
 * @module dsh-customer-service-plugin/lib/identity
 */

import crypto from 'node:crypto';

/** 操作者 id 的前缀（便于在日志/看板上肉眼区分「这是操作者、不是设备」）。 */
export const OPERATOR_PREFIX = 'ag_';
/** 取 tokenHash 前多少位作为操作者 id。 */
const OPERATOR_SLICE = 12;
/** 「没有绑定操作者」的 id。 */
export const UNBOUND_OPERATOR_ID = 'unbound';

/**
 * 把一段文本哈希成短标识（不可逆）。
 *
 * 两个用途：把令牌原文转成不可逆标识（绑定令牌时算 tokenHash），以及其它需要「短指纹」
 * 的地方。刻意**不**拿它去哈希请求头 —— 见文件头的说明。
 * @param {string} value - 原文。
 * @param {number} [length] - 取前多少位。
 * @returns {string} 小写 hex 前缀。
 */
export function shortHash(value, length = 64) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex').slice(0, length);
}

/**
 * 令牌原文 → 不可逆标识（只用于「确认是不是同一把钥匙」，不参与 operatorId 的最终取用）。
 * @param {unknown} token - 令牌原文。
 * @returns {string|null} `ag_xxxxxxx` 或 null（空令牌）。
 */
export function operatorIdOfToken(token) {
  const text = typeof token === 'string' ? token.trim() : '';
  if (!text) return null;
  return `${OPERATOR_PREFIX}${shortHash(text, OPERATOR_SLICE)}`;
}

/**
 * 从 tokenHash（sha256 十六进制）派生操作者 id。
 *
 * 用 tokenHash 而不是令牌原文：tokenHash 已经在 settings.sync 里（绑定令牌时算好的），
 * 派生时不需要再读令牌文件，也不会把令牌原文带到任何一个计算路径上。
 * @param {unknown} tokenHash - 64 位十六进制（大小写不敏感）。
 * @returns {string} `ag_` + 前 12 位小写 hex。
 */
export function operatorIdOfHash(tokenHash) {
  const text = typeof tokenHash === 'string' ? tokenHash.trim().toLowerCase() : '';
  return `${OPERATOR_PREFIX}${text.slice(0, OPERATOR_SLICE)}`;
}

/**
 * 兼容层：路由层的旧调用点还在调它。
 *
 * 它**刻意不再看任何请求信息**（x-cs-token / x-forwarded-for / user-agent 一概忽略）——
 * 设备级标识不能冒充操作者。返回 null 表示「这次请求没有额外线索」，由 operatorOf
 * 统一按 settings.sync.tokenHash 判定。
 * @param {unknown} [_context] - 路由上下文（不再使用，保留参数位以免调用点报错）。
 * @returns {{operatorId: null, operatorKind: 'unbound'}} 恒定的「无线索」。
 */
export function operatorHints(_context) {
  return { operatorId: null, operatorKind: 'unbound' };
}

/**
 * 当前事件的「操作者」。
 *
 * 判定顺序（**只有两级**，都只认「绑了哪个客服」）：
 *   1. settings.sync.tokenHash 存在（这台机器绑定了操作者令牌）→ kind=`token`，id=`ag_`+前 12 位；
 *   2. 否则 → kind=`unbound`，id=`unbound`。
 *
 * 没有「从请求里猜」这一级：同一台机器的控制台令牌对所有操作者都一样，猜出来的一定是错的。
 * 纯函数、不抛：审计/同步链路上任何一次身份计算失败都不该拖垮真正的业务动作。
 * @param {object} runtime - 运行时状态（只需要 settings）。
 * @returns {{operatorId: string, operatorKind: 'token'|'unbound'}} 身份。
 */
export function operatorOf(runtime) {
  try {
    const tokenHash = runtime?.settings?.sync?.tokenHash;
    if (typeof tokenHash === 'string' && /[0-9a-f]/i.test(tokenHash.trim())) {
      return { operatorId: operatorIdOfHash(tokenHash), operatorKind: 'token' };
    }
    return { operatorId: UNBOUND_OPERATOR_ID, operatorKind: 'unbound' };
  } catch {
    return { operatorId: UNBOUND_OPERATOR_ID, operatorKind: 'unbound' };
  }
}

/**
 * 这台机器 + 当前操作者的完整身份（同步事件、健康检查都用它）。
 *
 * installationId 在**第一次绑定令牌时**生成并写回 settings.sync；在那之前是 null ——
 * 刻意不提前生成：「没绑定的机器上报一个 id」等于凭空造出一台机器，多端看板上会多出幽灵行。
 * @param {object} runtime - 运行时状态。
 * @returns {{installationId: string|null, operatorId: string, operatorKind: string, fingerprint: string|null, supportAgentId: string|null, label: string|null}} 身份。
 */
export function getIdentity(runtime) {
  const operator = operatorOf(runtime);
  const sync = runtime?.settings?.sync ?? {};
  return {
    installationId: typeof sync.installationId === 'string' ? sync.installationId : null,
    operatorId: operator.operatorId,
    operatorKind: operator.operatorKind,
    fingerprint: typeof sync.fingerprint === 'string' ? sync.fingerprint : null,
    supportAgentId: typeof sync.supportAgentId === 'string' ? sync.supportAgentId : null,
    label: typeof sync.label === 'string' ? sync.label : null,
  };
}

/**
 * 给审计事件补上操作者字段 —— **事件主体一个字段都不改**。
 *
 * 只在顶层追加两个字段，不碰 detail：审计的 detail 是有白名单语义的（绝不写正文/主题/
 * 收件人/令牌），身份信息属于「元数据」，放顶层最合适，也最不容易被后面的截断逻辑吃掉。
 * @param {object} event - 审计事件。
 * @param {object} runtime - 运行时状态。
 * @returns {object} 补过身份的新事件（不影响入参）。
 */
export function withOperator(event, runtime) {
  const base = event && typeof event === 'object' ? event : {};
  const operator = operatorOf(runtime);
  return { ...base, operatorId: operator.operatorId, operatorKind: operator.operatorKind };
}
