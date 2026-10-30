/**
 * 回复差异分析：**确定性、零 I/O 的纯函数**。
 *
 * 周复盘要回答的核心问题是「人工把模板草稿改成了什么」—— 只有把「改」这件事拆成
 * 可累加的短语级证据，学习记忆才能跨周聚合。所以这里的每一行都必须是纯函数：
 * 同样的输入永远给出同样的输出，不读时钟、不读文件、不联网，测试可以逐条断言。
 *
 * 为什么不用「字符级编辑距离」一把梭：
 *   - 学习规则的粒度是**句/段**（applyRules 只能整段/整句替换、删除、插入），
 *     所以 diff 也必须按段 → 句两级对齐，否则算出来的相似度没法映射到可套用的规则；
 *   - 段落级 LCS 对「整段删掉」「整段新增」最稳，改动段内部再用句子级 diff 找句子级证据。
 * 相似度仍用「公共字符数」近似：2*common/(lenA+lenB)，与计划口径一致。
 *
 * @module dsh-customer-service-plugin/lib/learning/diff
 */

import crypto from 'node:crypto';

/** 可学习短语的最短长度（字符）。短于它的多半是 "Thanks!" 这种客套。 */
export const LEARNABLE_MIN_CHARS = 15;
/** 可学习短语的最长长度（字符）。超过它没法整句套用，硬截断又会永远匹配不上。 */
export const LEARNABLE_MAX_CHARS = 400;
/** 相似度低于它就算「几乎重写」：规则提炼直接放弃这类样本。 */
export const HEAVY_REWRITE_THRESHOLD = 0.45;
/** 单个 diff 最多收集多少条 removed/added 短语。 */
const MAX_PHRASES = 5;

/** 中日韩文字。这些语言的句读规则不同，模板又没有多语言学习规则，直接排除。 */
const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
/** 问候语开头。 */
const GREETING_RE = /^(?:hi|hello|hey|dear|greetings|good\s+(?:morning|afternoon|evening))\b/i;
/** 署名行（整行）。 */
const SIGNATURE_LINE_RE =
  /^(?:best|kind|warm|many|with)\s+(?:regards|wishes)\b|^(?:sincerely|respectfully|yours(?:\s+(?:truly|faithfully))?)\b|^(?:thanks|thank\s+you)[,!.\s]*$|^(?:customer\s+service|support)\s+(?:team|department)\b/i;
/** 地址行特征（门牌号 + 街道；或 suite/zip 这类地址专用词）。 */
const ADDRESS_STREET_RE =
  /\b\d{1,6}\s+[A-Za-z][A-Za-z .'-]{1,40}\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?|court|ct\.?|way|highway|hwy)\b/i;
const ADDRESS_PART_RE =
  /\b(?:suite|apt\.?|apartment|floor|unit|building|p\.?\s?o\.?\s?box|zip(?:\s*code)?|postal\s+code)\b/i;
const ADDRESS_STATE_ZIP_RE = /\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/;

/** 承诺句：删掉这些句子是复盘里最值得注意的改动（删承诺 = 风险）。 */
const PROMISE_PATTERNS = Object.freeze([
  /refund[^.!?\n]{0,80}processed/i,
  /\b(?:will|shall)\s+(?:be\s+)?refund(?:ed)?\b/i,
  /business\s+days?/i,
  /free\s+of\s+charge/i,
  /guarantee[ds]?/i,
  /replacement\s+(?:part|unit|item)/i,
  /money\s+back/i,
  /\bwithin\s+\d+\s*(?:business\s+)?(?:hours?|days?|weeks?)/i,
]);

/** 致歉句。 */
const APOLOGY_RE = /\b(?:apolog|apologies|sorry)\w*/i;
/** 要照片/视频。 */
const PHOTO_NOUN_RE = /\b(?:photos?|pictures?|images?|videos?|screenshots?)\b/i;
const PHOTO_VERB_RE = /\b(?:send|share|provide|attach|upload|include|take|record)\w*/i;
/** 时间承诺（"within 24 hours" / "by tomorrow"）。多条模式分开写，便于逐条读。 */
const TIME_COMMITMENT_PATTERNS = Object.freeze([
  /\b(?:within|in)\s+(?:\d+|one|two|three|four|five|six|seven|a\s+few)\s*(?:business\s+|calendar\s+)?(?:hours?|days?|weeks?)\b/i,
  /\bby\s+(?:tomorrow|tonight|the\s+end\s+of\s+(?:the\s+)?(?:day|week))\b/i,
  /\b(?:today|tomorrow|next\s+business\s+day)\b/i,
]);
/** 订单号 / 物流单号（删掉这类信息常意味着「不再引用旧订单」）。 */
const ORDER_TRACKING_RE =
  /\b(?:order|tracking)\s*(?:number|no\.?|id|#|status|details?|information|link)\b|\btracking\s+(?:number|link|info)/i;

/**
 * 把正文收敛成「可直接比较」的规范形式：统一换行、去首尾空白、折叠行内多空白。
 *
 * 刻意**不动大小写**：模板块里 "Amazon" / "amazon" 的区别有时是有意的，
 * 学习规则也不该因为大小写被合并。非字符串一律当空串（存进 JSON 的脏数据不抛异常）。
 * @param {unknown} value - 原始正文。
 * @returns {string} 规范化后的正文。
 */
export function normalizeBody(value) {
  if (value === null || value === undefined) return '';
  const raw = typeof value === 'string' ? value : String(value);
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 切段：一个空行分隔一段。
 * @param {unknown} value - 正文。
 * @returns {string[]} 段落数组（已去空段）。
 */
export function splitParagraphs(value) {
  const text = normalizeBody(value);
  if (!text) return [];
  return text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

/**
 * 切句：段落内按句号/叹号/问号断句。
 *
 * 刻意用「标点 + 空白」的保守规则，不引入缩写表：
 * 学习规则只用整句做证据，偶尔把 "e.g. the" 切成两句不影响聚合，反而比漏句好。
 * @param {unknown} value - 正文。
 * @returns {string[]} 句子数组（已去空句）。
 */
export function splitSentences(value) {
  const text = normalizeBody(value);
  if (!text) return [];
  const out = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    for (const piece of trimmed.split(/(?<=[.!?])[ \t]+/)) {
      const sentence = piece.trim();
      if (sentence) out.push(sentence);
    }
  }
  return out;
}

/**
 * 判断一段文本能不能作为学习短语（会被规则原样记住、原样套用）。
 *
 * 硬性条件：15–400 字、无数字、无邮箱/URL、无中日韩文字、不是问候/署名/地址行、
 * 没有模板占位符。为什么不收数字：退款单号、订单号、日期都是「一次性事实」，
 * 学进规则后套到下一封只会把别人的单号写进去。
 * @param {unknown} value - 候选文本。
 * @returns {boolean} 是否可学习。
 */
export function learnablePhrase(value) {
  if (typeof value !== 'string') return false;
  const text = normalizeBody(value).replace(/\s+/g, ' ');
  if (!text) return false;
  if (text.length < LEARNABLE_MIN_CHARS || text.length > LEARNABLE_MAX_CHARS) return false;
  if (/[0-9]/.test(text)) return false;
  if (text.includes('@')) return false;
  if (/\bhttps?:\/\//i.test(text) || /\bwww\./i.test(text)) return false;
  if (CJK_RE.test(text)) return false;
  if (text.includes('{{') || text.includes('}}')) return false;
  if (!/[A-Za-z]{2,}/.test(text)) return false;
  if (GREETING_RE.test(text)) return false;
  if (SIGNATURE_LINE_RE.test(text)) return false;
  if (looksLikeAddressLine(text)) return false;
  return true;
}

/**
 * 这一行像不像地址（门牌号+街道、suite/zip 之类）。
 * @param {unknown} value - 文本。
 * @returns {boolean} 是否像地址。
 */
export function looksLikeAddressLine(value) {
  const text = normalizeBody(value);
  if (!text) return false;
  return ADDRESS_STREET_RE.test(text) || ADDRESS_PART_RE.test(text) || ADDRESS_STATE_ZIP_RE.test(text);
}

/**
 * 这一行像不像问候语。
 * @param {unknown} value - 文本。
 * @returns {boolean} 是否问候。
 */
export function looksLikeGreeting(value) {
  return GREETING_RE.test(normalizeBody(value));
}

/**
 * 这一行像不像署名。
 * @param {unknown} value - 文本。
 * @returns {boolean} 是否署名。
 */
export function looksLikeSignature(value) {
  const text = normalizeBody(value);
  if (!text) return false;
  // 多行段：只看最后一行（"Thanks,\nCustomer Service Team"）。
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? '';
  return SIGNATURE_LINE_RE.test(last);
}

/**
 * 最长公共子序列（按字符串序列比较），返回所有匹配下标对。
 * @param {string[]} a - 序列 A。
 * @param {string[]} b - 序列 B。
 * @returns {Array<[number, number]>} 匹配对（升序）。
 */
function lcsStringPairs(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return [];
  const dp = [];
  for (let i = 0; i <= n; i += 1) dp.push(new Uint32Array(m + 1));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const pairs = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      pairs.push([i - 1, j - 1]);
      i -= 1;
      j -= 1;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return pairs.reverse();
}

/** 字符级 LCS 的规模上限：超过它就用「公共前后缀 + 长度比」估算，避免 O(n*m) 卡死周复盘。 */
const CHAR_LCS_BUDGET = 2_500_000;

/**
 * 字符级最长公共子序列长度（先剥公共前后缀，再 DP）。
 * @param {string} a - 文本 A。
 * @param {string} b - 文本 B。
 * @returns {number} 公共字符数。
 */
function charLcsLength(a, b) {
  if (!a || !b) return 0;
  let start = 0;
  const maxStart = Math.min(a.length, b.length);
  while (start < maxStart && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  const lenA = endA - start + 1;
  const lenB = endB - start + 1;
  if (lenA <= 0 || lenB <= 0) return start + (a.length - 1 - endA);
  if (lenA * lenB > CHAR_LCS_BUDGET) {
    // 规模太大：按长度比估算公共部分，再补回前后缀。只影响极端长的正文，不影响规则匹配。
    const estimate = Math.round(Math.min(lenA, lenB) * 0.6);
    return start + estimate + (a.length - 1 - endA);
  }
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  let previous = new Uint32Array(midB.length + 1);
  let current = new Uint32Array(midB.length + 1);
  for (let i = 1; i <= midA.length; i += 1) {
    for (let j = 1; j <= midB.length; j += 1) {
      current[j] = midA[i - 1] === midB[j - 1] ? previous[j - 1] + 1 : Math.max(previous[j], current[j - 1]);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  const matched = previous[midB.length];
  return start + matched + (a.length - 1 - endA);
}

/**
 * 两段文本的字符相似度：2*公共字符/(lenA+lenB)。
 * @param {string} a - 文本 A。
 * @param {string} b - 文本 B。
 * @returns {number} 0..1。
 */
function charSimilarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  return clamp01((2 * charLcsLength(a, b)) / (a.length + b.length));
}

/**
 * 求段落级 LCS 之后的「空隙」：每两个已匹配段落之间，A/B 各自没有匹配上的段落下标。
 * @param {Array<[number, number]>} matched - 已匹配段落。
 * @param {number} countA - A 的段落数。
 * @param {number} countB - B 的段落数。
 * @returns {Array<{before: number[], after: number[]}>} 空隙列表。
 */
function gapsBetween(matched, countA, countB) {
  const gaps = [];
  let prevI = -1;
  let prevJ = -1;
  for (const [i, j] of [...matched, [countA, countB]]) {
    const before = [];
    for (let k = prevI + 1; k < i; k += 1) before.push(k);
    const after = [];
    for (let k = prevJ + 1; k < j; k += 1) after.push(k);
    if (before.length > 0 || after.length > 0) gaps.push({ before, after });
    prevI = i;
    prevJ = j;
  }
  return gaps;
}

/**
 * 改动段内部的句子级 diff。
 * @param {string} before - 改动前段落。
 * @param {string} after - 改动后段落。
 * @returns {{removed: string[], added: string[]}} 删掉/新增的句子。
 */
function sentenceDiff(before, after) {
  const sentencesBefore = splitSentences(before);
  const sentencesAfter = splitSentences(after);
  const pairs = lcsStringPairs(sentencesBefore, sentencesAfter);
  const matchedBefore = new Set(pairs.map(([i]) => i));
  const matchedAfter = new Set(pairs.map(([, j]) => j));
  const removed = sentencesBefore.filter((_, i) => !matchedBefore.has(i));
  const added = sentencesAfter.filter((_, j) => !matchedAfter.has(j));
  return { removed, added };
}

/**
 * 更细的 diff：在 diffBodies 的公开字段之外，额外给出「改动段配对」。
 *
 * learning.js 提炼 replace 规则需要知道「哪一句换成了哪一句」，而公开的
 * {removed, added} 是两个扁平数组，丢掉了配对关系。所以单独导出这一层，
 * 周复盘用 diffDetails，报告/outcome 仍然用 diffBodies 的稳定形状。
 * @param {unknown} before - 改动前正文。
 * @param {unknown} after - 改动后正文。
 * @returns {object} 详细差异。
 */
export function diffDetails(before, after) {
  const beforeNorm = normalizeBody(before);
  const afterNorm = normalizeBody(after);
  const paragraphsBefore = splitParagraphs(beforeNorm);
  const paragraphsAfter = splitParagraphs(afterNorm);
  const matched = lcsStringPairs(paragraphsBefore, paragraphsAfter);
  let commonChars = 0;
  for (const [i, j] of matched) {
    commonChars += paragraphsBefore[i].length;
    // 段间空行（等价的两个换行符）也是公共字符：不算的话「完全相同」会得到 0.96x，
    // 相似度就不再是 1，重写阈值和 typo 判定都会被这个固定误差带偏。
    if (i > 0 && j > 0) commonChars += 2;
  }

  const removedParagraphs = [];
  const addedParagraphs = [];
  const replacements = [];

  for (const gap of gapsBetween(matched, paragraphsBefore.length, paragraphsAfter.length)) {
    const pairCount = Math.min(gap.before.length, gap.after.length);
    for (let k = 0; k < pairCount; k += 1) {
      const pb = paragraphsBefore[gap.before[k]];
      const pa = paragraphsAfter[gap.after[k]];
      const pairSimilarity = charSimilarity(pb, pa);
      // 问候语 / 署名是「格式行」：哪怕只改了一个词，字符相似度也可能低到 0.1。
      // 这类段落必须按「替换」而不是「删一段 + 加一段」记账，否则每个问候语改动
      // 都会同时污染 drop_paragraph / add_paragraph 两个统计。
      const formatLine =
        looksLikeGreeting(pb) || looksLikeGreeting(pa) || looksLikeSignature(pb) || looksLikeSignature(pa);
      if (formatLine || pairSimilarity >= 0.34) {
        const sentences = sentenceDiff(pb, pa);
        replacements.push({
          before: pb,
          after: pa,
          similarity: pairSimilarity,
          formatLine: Boolean(formatLine),
          removedSentences: sentences.removed,
          addedSentences: sentences.added,
        });
        commonChars += charLcsLength(pb, pa);
      } else {
        // 同一位置上完全换了一段：按「删一段 + 加一段」记账，别硬凑成替换。
        removedParagraphs.push(pb);
        addedParagraphs.push(pa);
      }
    }
    for (let k = pairCount; k < gap.before.length; k += 1) removedParagraphs.push(paragraphsBefore[gap.before[k]]);
    for (let k = pairCount; k < gap.after.length; k += 1) addedParagraphs.push(paragraphsAfter[gap.after[k]]);
  }

  const lengthBefore = beforeNorm.length;
  const lengthAfter = afterNorm.length;
  const total = lengthBefore + lengthAfter;
  const similarity = total === 0 ? 1 : clamp01((2 * commonChars) / total);
  return {
    beforeNorm,
    afterNorm,
    paragraphsBefore,
    paragraphsAfter,
    matchedParagraphs: matched.length,
    removedParagraphs,
    addedParagraphs,
    replacements,
    similarity,
    lengthBefore,
    lengthAfter,
    heavyRewrite: similarity < HEAVY_REWRITE_THRESHOLD,
  };
}

/**
 * 两段正文的相似度：段落级 LCS 的公共字符数近似，2*common/(lenA+lenB)。
 * @param {unknown} a - 文本 A。
 * @param {unknown} b - 文本 B。
 * @returns {number} 0..1。
 */
export function similarity(a, b) {
  return diffDetails(a, b).similarity;
}

/**
 * 收集可学习短语：先按句切，句子不合格时再看整段。
 * @param {string[]} fragments - 片段列表（按文档顺序）。
 * @returns {string[]} 去重、限长、最多 5 条的短语。
 */
function collectPhrases(fragments) {
  const seen = new Set();
  const out = [];
  for (const fragment of fragments) {
    const text = normalizeBody(fragment);
    if (!text) continue;
    const candidates = splitSentences(text);
    if (candidates.length === 0) candidates.push(text);
    for (const candidate of candidates) {
      const phrase = candidate.trim().replace(/\s+/g, ' ');
      if (!phrase || seen.has(phrase)) continue;
      if (!learnablePhrase(phrase)) continue;
      seen.add(phrase);
      out.push(phrase.slice(0, LEARNABLE_MAX_CHARS));
      if (out.length >= MAX_PHRASES) return out;
    }
  }
  return out;
}

/** 两条文本是否有一条命中。 */
function matchesAny(text, patterns) {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * 判断这次改动是否只是「改了个错字」：段落数不变、相似度极高、长度几乎不变。
 * @param {object} details - diffDetails 结果。
 * @returns {boolean} 是否只是笔误级改动。
 */
function isTypoOnly(details) {
  if (details.removedParagraphs.length > 0 || details.addedParagraphs.length > 0) return false;
  if (details.paragraphsBefore.length !== details.paragraphsAfter.length) return false;
  if (details.similarity < 0.97) return false;
  const delta = Math.abs(details.lengthAfter - details.lengthBefore);
  if (delta > Math.max(4, Math.round(details.lengthBefore * 0.02))) return false;
  return details.paragraphsBefore.some((paragraph, index) => paragraph !== details.paragraphsAfter[index]);
}

/**
 * 两段正文的差异（报告与 outcome 用的稳定形状）。
 * @param {unknown} before - 改动前正文。
 * @param {unknown} after - 改动后正文。
 * @returns {{similarity: number, lengthBefore: number, lengthAfter: number, heavyRewrite: boolean, tags: string[], removed: string[], added: string[]}} 差异。
 */
export function diffBodies(before, after) {
  const details = diffDetails(before, after);
  const removedFragments = [
    ...details.removedParagraphs,
    ...details.replacements.flatMap((pair) => pair.removedSentences),
  ];
  const addedFragments = [
    ...details.addedParagraphs,
    ...details.replacements.flatMap((pair) => pair.addedSentences),
  ];
  const removed = collectPhrases(removedFragments);
  const added = collectPhrases(addedFragments);
  const tags = [];

  // 完全相同：没有改动就没有标签。analyzeOutcome 会先短路成 accepted，这里主要给
  // 直接调用 diffBodies 的测试/排查用。
  if (details.beforeNorm === details.afterNorm) {
    return {
      similarity: 1,
      lengthBefore: details.lengthBefore,
      lengthAfter: details.lengthAfter,
      heavyRewrite: false,
      tags: [],
      removed,
      added,
    };
  }

  if (isTypoOnly(details)) {
    return {
      similarity: details.similarity,
      lengthBefore: details.lengthBefore,
      lengthAfter: details.lengthAfter,
      heavyRewrite: false,
      tags: ['typo_only'],
      removed,
      added,
    };
  }

  const beforeParagraphs = details.paragraphsBefore;
  const afterParagraphs = details.paragraphsAfter;
  const firstChanged =
    beforeParagraphs.length > 0 && afterParagraphs.length > 0 && beforeParagraphs[0] !== afterParagraphs[0];
  const lastChanged = beforeParagraphs.length > 0 && afterParagraphs.length > 0
    && beforeParagraphs[beforeParagraphs.length - 1] !== afterParagraphs[afterParagraphs.length - 1];
  // 在末尾「追加」一段新内容不算改署名：只有原本最后一段被替换/删除时，才算动了签名区。
  const lastAppended = details.addedParagraphs.includes(afterParagraphs[afterParagraphs.length - 1]);
  if (firstChanged && (looksLikeGreeting(beforeParagraphs[0]) || looksLikeGreeting(afterParagraphs[0]))) {
    tags.push('change_greeting');
  }
  if (
    lastChanged
    && !lastAppended
    && (looksLikeSignature(beforeParagraphs[beforeParagraphs.length - 1])
      || looksLikeSignature(afterParagraphs[afterParagraphs.length - 1]))
  ) {
    tags.push('change_signature');
  }
  if (details.removedParagraphs.length > 0) tags.push('drop_paragraph');
  if (details.addedParagraphs.length > 0) tags.push('add_paragraph');
  if (
    details.replacements.some(
      (pair) => !pair.formatLine
        && pair.removedSentences.length > 0
        && pair.addedSentences.length > 0
        && pair.similarity < 0.97,
    )
  ) {
    tags.push('replace_sentence');
  }

  const removedText = normalizeBody(removedFragments.join('\n'));
  const addedText = normalizeBody(addedFragments.join('\n'));
  if (removedText && matchesAny(removedText, PROMISE_PATTERNS)) tags.push('remove_promise');
  if (addedText && APOLOGY_RE.test(addedText)) tags.push('add_apology');
  if (addedText && PHOTO_NOUN_RE.test(addedText) && PHOTO_VERB_RE.test(addedText)) tags.push('add_photo_request');
  if (removedText && looksLikeAddressLine(removedText)) tags.push('remove_address_block');
  if (addedText && matchesAny(addedText, TIME_COMMITMENT_PATTERNS)) tags.push('add_time_commitment');
  if (removedText && ORDER_TRACKING_RE.test(removedText)) tags.push('remove_order_or_tracking');

  if (details.lengthAfter < details.lengthBefore * 0.98) tags.push('shorter');
  if (details.lengthAfter > details.lengthBefore * 1.02) tags.push('longer');
  if (details.heavyRewrite) tags.push('heavy_rewrite');
  if (tags.length === 0) tags.push('other');

  return {
    similarity: details.similarity,
    lengthBefore: details.lengthBefore,
    lengthAfter: details.lengthAfter,
    heavyRewrite: details.heavyRewrite,
    tags,
    removed,
    added,
  };
}

/** 0..1 收敛。 */
function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * 文本的稳定指纹（sha256，按规范化后的文本算）。
 *
 * 按规范化文本算而不是原文本：换行符/行尾空格的差异不应该让「同一条结论」看起来变了，
 * 否则 outcome.finalHash 会在无关痛痒的格式差异上翻来覆去。
 * @param {unknown} value - 文本。
 * @returns {string} 64 位 hex。
 */
export function hashText(value) {
  return crypto.createHash('sha256').update(normalizeBody(value), 'utf8').digest('hex');
}

/**
 * 判断人工最终发出的文本相对模板草稿是「原样采用」还是「改过」。
 * @param {unknown} generatedBody - 模板基线正文。
 * @param {unknown} finalBody - 最终正文。
 * @returns {{kind: 'accepted'|'modified', similarity: number, lengthBefore: number, lengthAfter: number, tags: string[], removed: string[], added: string[], finalHash: string}} 结论。
 */
export function analyzeOutcome(generatedBody, finalBody) {
  const before = normalizeBody(generatedBody);
  const after = normalizeBody(finalBody);
  const finalHash = hashText(after);
  if (before === after) {
    return {
      kind: 'accepted',
      similarity: 1,
      lengthBefore: before.length,
      lengthAfter: after.length,
      tags: [],
      removed: [],
      added: [],
      finalHash,
    };
  }
  const diff = diffBodies(before, after);
  return {
    kind: 'modified',
    similarity: diff.similarity,
    lengthBefore: diff.lengthBefore,
    lengthAfter: diff.lengthAfter,
    tags: diff.tags,
    removed: diff.removed,
    added: diff.added,
    finalHash,
  };
}
