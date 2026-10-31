/**
 * 用量差分：把「宿主的累计用量」变成「这次值得上报多少」。
 *
 * 为什么不能直接把累计值发上去：多端看板要把几台机器的用量加起来，而每台机器的
 * 累计值是**各自从零开始**的 —— 直接相加会把同一段历史算好几遍。所以同步的是**增量**。
 *
 * 差分的做法是「高水位」：
 *   - 每个 (sessionId, day) 是一个桶，桶里是一份**单调不减**的累计值（宿主重算/回填
 *     理论上会让它变大或不变，不会变小）；
 *   - 记住上一次已经上报过的高水位 baseline；
 *   - 本次增量 = max(0, 当前值 − 高水位)。
 *   - 新出现的桶：高水位按 0 起算，全部算增量。
 *   - 消失的桶（宿主清了缓存 / 会话被删）：**不报负增量**，把 baseline 里那条删掉即可 ——
 *     看板上已经记过的那部分不该被撤回，否则会出现「数字往回跳」。
 *
 * nextBaseline 必须和 current 完全对齐（哪怕这次不值得上报）：下一次是从它继续往上走的，
 * 留着旧 baseline 会让同一段用量被反复上报。
 *
 * 本模块是纯函数：不读盘、不写盘、不看时钟，同样的输入永远得到同样的输出。
 *
 * @module dsh-customer-service-plugin/lib/store/sync-usage
 */

/** 四个计数桶（顺序固定，序列化稳定）。 */
export const USAGE_BUCKETS = Object.freeze([
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
]);

/**
 * 「值得上报」的阈值：**只看绝对量**。
 *
 * 早期还有一道「≥ 本机累计用量 5%」的相对门槛，分母是 lifetime 累计 —— 本机累计到
 * 8.5 亿 token 时门槛就是 4270 万，每分钟几百到几万的增量**永远**够不着，用量从此不再
 * 上报（看板一直是 0，而心跳和设备绑定看起来都正常）。更糟的是未达门槛那轮还会把
 * current 写回基线，于是这段用量被永久丢掉。
 * 现在只保留绝对门槛：达到 `minTokens` 就发；未达则**不推进基线**（见 lib/sync.js），
 * 让小增量累积到下一轮一起发 —— 宁可晚一点，不可丢。
 */
export const USAGE_THRESHOLD = Object.freeze({
  // 0 = 关闭相对门槛（字段保留，兼容显式传入的调用方与测试）。
  ratio: 0,
  // 绝对量：小于 1000 token 的变化先攒着，攒够再发。
  minTokens: 1000,
});

/**
 * 把一个桶对象收敛成四个非负整数（坏值一律当 0）。
 * @param {unknown} value - 原始桶。
 * @returns {{input_tokens: number, output_tokens: number, cache_read_tokens: number, cache_write_tokens: number}} 结果。
 */
export function bucketOf(value) {
  const source = value && typeof value === 'object' ? value : {};
  const out = {};
  for (const key of USAGE_BUCKETS) {
    const raw = source[key];
    out[key] = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  }
  return out;
}

/**
 * 四个桶加起来（判断「值不值得上报」用的就是这个数）。
 * @param {{input_tokens?: number}} bucket - 桶。
 * @returns {number} 总和。
 */
export function totalOf(bucket) {
  let sum = 0;
  for (const key of USAGE_BUCKETS) {
    const value = bucket?.[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) sum += value;
  }
  return sum;
}

/**
 * 高水位差分。
 *
 * 入参 `current` / `prevBaseline` 的形状都是 `{ [sessionId]: { [day]: { input_tokens, ... } } }`；
 * 任何一层不是对象时都按空处理（同步是附带能力，坏数据不该抛）。
 * @param {unknown} prevBaseline - 上一次已经上报过的高水位。
 * @param {unknown} current - 本次读到的累计值。
 * @returns {{delta: object, nextBaseline: object, changed: boolean, deltaTokens: number}} 结果。
 *   - `delta`：本次要上报的增量（只含 >0 的 bucket）；
 *   - `nextBaseline`：写回用的新高水位（恒等于 current 的收敛形式）；
 *   - `changed`：是否有非零增量；
 *   - `deltaTokens`：四个桶增量之和（调用方据此套阈值）。
 */
export function diffUsage(prevBaseline, current) {
  const previous = prevBaseline && typeof prevBaseline === 'object' && !Array.isArray(prevBaseline) ? prevBaseline : {};
  const present = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const delta = { sessions: {} };
  const nextBaseline = {};
  let deltaSessions = 0;
  let deltaTokens = 0;

  for (const [sessionId, daysRaw] of Object.entries(present)) {
    if (!sessionId || !daysRaw || typeof daysRaw !== 'object') continue;
    const prevDays = previous[sessionId] && typeof previous[sessionId] === 'object' ? previous[sessionId] : {};
    const baseDays = {};
    const sessionDelta = {};
    for (const [day, bucketRaw] of Object.entries(daysRaw)) {
      if (!day || !bucketRaw || typeof bucketRaw !== 'object') continue;
      const currentBucket = bucketOf(bucketRaw);
      const prevBucket = bucketOf(prevDays[day]);
      const added = {};
      let sessionHasDelta = false;
      for (const key of USAGE_BUCKETS) {
        // 高水位：只往上走。宿主回填导致变小的情况按「没有新用量」处理，
        // 绝不出负增量 —— 看板上的数字往回跳比少记一点难解释得多。
        const grown = Math.max(0, currentBucket[key] - prevBucket[key]);
        added[key] = grown;
        if (grown > 0) {
          deltaTokens += grown;
          sessionHasDelta = true;
        }
      }
      baseDays[day] = currentBucket;
      if (sessionHasDelta) sessionDelta[day] = added;
    }
    // 即使这一天没有增量也要记下 baseline：它是下次的比较基准。
    nextBaseline[sessionId] = baseDays;
    if (Object.keys(sessionDelta).length > 0) {
      delta.sessions[sessionId] = sessionDelta;
      deltaSessions += 1;
    }
  }

  delta.sessions_count = deltaSessions;
  for (const key of USAGE_BUCKETS) {
    let sum = 0;
    for (const days of Object.values(delta.sessions)) {
      for (const bucket of Object.values(days)) sum += bucket[key];
    }
    delta[key] = sum;
  }

  return { delta, nextBaseline, changed: deltaTokens > 0, deltaTokens };
}

/**
 * 这次增量值不值得上报？
 *
 * 阈值是「相对 + 绝对」两道，必须**同时**满足：
 *   - 只有相对：新机器上第一次同步 800 token，占比 100% 也会被发上去，没必要；
 *   - 只有绝对：一个大累计值上抖 1000 token，占比 0.2%，发上去只是噪声。
 *
 * 分母是「到现在为止的累计量」（nextBaseline 的总和），不是上一次的增量 ——
 * 以增量为分母会变成「增量自己比自己」，相对阈值永远满足，等于没这道判据。
 * 第一次同步（累计为 0）时只看绝对阈值。
 * @param {{deltaTokens: number, nextBaseline?: object}} result - diffUsage 的结果。
 * @param {{ratio?: number, minTokens?: number}} [threshold] - 覆盖默认阈值。
 * @returns {boolean} 是否值得上报。
 */
export function worthReporting(result, threshold = {}) {
  const minTokens = Number.isFinite(threshold.minTokens) ? threshold.minTokens : USAGE_THRESHOLD.minTokens;
  const added = Number.isFinite(result?.deltaTokens) ? result.deltaTokens : 0;
  if (added < minTokens) return false;
  // 相对门槛默认关闭；显式传入 >0 时才按「本机累计用量」比较（测试/特例用）。
  const ratio = Number.isFinite(threshold.ratio) ? threshold.ratio : USAGE_THRESHOLD.ratio;
  if (!(ratio > 0)) return true;
  let cumulative = 0;
  const baseline = result?.nextBaseline;
  if (baseline && typeof baseline === 'object') {
    for (const days of Object.values(baseline)) {
      if (!days || typeof days !== 'object') continue;
      for (const bucket of Object.values(days)) cumulative += totalOf(bucket);
    }
  }
  if (cumulative <= 0) return true;
  return added / cumulative >= ratio;
}
