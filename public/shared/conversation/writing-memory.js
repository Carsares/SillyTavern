/**
 * Bounded O(N) scene-memory freshness classification.
 * Tolerates whitespace/newline normalization and tiny typo/punctuation edits
 * on scenes >= 30 code points while strictly invalidating plot, paragraph-break,
 * numeric, or polarity-flipping edits.
 */

const MIN_SCENE_CODE_POINTS = 30;
const MAX_DIFF_SLICE_CODE_POINTS = 64;
const MAX_EDIT_DISTANCE = 6;
const MAX_EDIT_RATIO = 0.02;
const FACT_POLARITY_NUMBER_RE = /[0-9０-９一二三四五六七八九十百千万亿两零壹贰叁肆伍陆柒捌玖拾佰仟廿卅半我你他她它咱们不没未非无别勿否死活真假莫休毋甭岂何曾亡杀逃胜败赢输是有东西南北左右前后开关借还买卖收放拒允退进爱恨喜厌哭笑信疑敌友恩仇褒贬善恶忠奸]/u;
const NON_CONTENT_CHAR_RE = /^[\p{P}\p{S}\s的地得着了过吗呢吧啊呀哦嘛]$/u;
const PERSON_TITLE_2CHAR_RE = /^(?:掌柜|老板|先生|女士|小姐|夫人|太太|大夫|医生|老师|师傅|师父|师兄|师姐|师弟|师妹|警官|警长|探长|局长|队长|班长|连长|团长|师长|厂长|院长|校长|馆长|经理|主任|书记|秘书|管家|少爷|公子|姑娘|大人|将军|元帅|陛下|殿下|王爷|侯爷|道长|法师|和尚|神父|修女|博士|教授|记者|律师|法官|船长|车夫|伙计|丫鬟|婆子|阿姨|叔叔|大叔|大爷|大妈|奶奶|爷爷|哥哥|姐姐|弟弟|妹妹|同学|同志|掌门|长老|宗主|前辈)$/;
const PERSON_SUFFIX_1CHAR_RE = /^[哥姐弟妹叔伯姨婶爷奶氏某总]$/;
const PERSON_PREFIX_1CHAR_RE = /^[老小阿]$/;

function isHighSurrogate(code) {
    return code >= 0xD800 && code <= 0xDBFF;
}

function isLowSurrogate(code) {
    return code >= 0xDC00 && code <= 0xDFFF;
}

function codePointLength(text) {
    let count = 0;
    for (let i = 0; i < text.length; i++) {
        if (isHighSurrogate(text.charCodeAt(i)) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) {
            i++;
        }
        count++;
    }
    return count;
}

function normalizeWhitespace(text) {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t\u00A0\u3000]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .trim();
}

function levenshtein(a, b) {
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    let prev = new Uint16Array(n + 1);
    let curr = new Uint16Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;
    for (let i = 1; i <= m; i++) {
        curr[0] = i;
        const ai = a[i - 1];
        for (let j = 1; j <= n; j++) {
            const cost = ai === b[j - 1] ? 0 : 1;
            const del = prev[j] + 1;
            const ins = curr[j - 1] + 1;
            const sub = prev[j - 1] + cost;
            curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
        }
        const tmp = prev;
        prev = curr;
        curr = tmp;
    }
    return prev[n];
}

function extractContentEntries(codePoints, baseOffset) {
    const entries = [];
    let offset = baseOffset;
    for (const ch of codePoints) {
        const end = offset + ch.length;
        if (!NON_CONTENT_CHAR_RE.test(ch)) {
            entries.push({ ch, start: offset, end });
        }
        offset = end;
    }
    return entries;
}

function scanLeftContent(text, pos, count) {
    const chars = [];
    let i = pos;
    while (i > 0 && chars.length < count) {
        let start = i - 1;
        if (start > 0 && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
            start--;
        }
        const ch = text.slice(start, i);
        if (NON_CONTENT_CHAR_RE.test(ch)) break;
        chars.unshift(ch);
        i = start;
    }
    return chars;
}

function scanRightContent(text, pos, count) {
    const chars = [];
    let i = pos;
    while (i < text.length && chars.length < count) {
        let end = i + 1;
        if (end < text.length && isHighSurrogate(text.charCodeAt(i)) && isLowSurrogate(text.charCodeAt(end))) {
            end++;
        }
        const ch = text.slice(i, end);
        if (NON_CONTENT_CHAR_RE.test(ch)) break;
        chars.push(ch);
        i = end;
    }
    return chars;
}

function isSensitiveSingleContentEdit(a, pre, endA, contentAEntries, contentBEntries, memoryText) {
    let cPre = 0;
    const minContent = Math.min(contentAEntries.length, contentBEntries.length);
    while (cPre < minContent && contentAEntries[cPre].ch === contentBEntries[cPre].ch) cPre++;
    let cSuf = 0;
    const maxContentSuf = minContent - cPre;
    while (cSuf < maxContentSuf
        && contentAEntries[contentAEntries.length - 1 - cSuf].ch === contentBEntries[contentBEntries.length - 1 - cSuf].ch) {
        cSuf++;
    }
    const diffA = contentAEntries.slice(cPre, contentAEntries.length - cSuf);
    const diffB = contentBEntries.slice(cPre, contentBEntries.length - cSuf);

    const memoryContentChars = new Set();
    for (const ch of memoryText) {
        if (!NON_CONTENT_CHAR_RE.test(ch)) memoryContentChars.add(ch);
    }

    const changedChars = [...diffA.map(item => item.ch), ...diffB.map(item => item.ch)];
    for (const ch of changedChars) {
        if (memoryContentChars.has(ch)) return true;
    }

    let leftPosA;
    let rightPosA;
    if (diffA.length > 0) {
        leftPosA = diffA[0].start;
        rightPosA = diffA[diffA.length - 1].end;
    } else if (cPre < contentAEntries.length) {
        leftPosA = contentAEntries[cPre].start;
        rightPosA = leftPosA;
    } else if (cPre > 0) {
        leftPosA = contentAEntries[cPre - 1].end;
        rightPosA = leftPosA;
    } else {
        leftPosA = pre;
        rightPosA = endA;
    }

    const leftChars = scanLeftContent(a, leftPosA, 2);
    const rightChars = scanRightContent(a, rightPosA, 2);
    const left1 = leftChars[leftChars.length - 1] ?? '';
    const leftWord = leftChars.length === 2 ? leftChars.join('') : '';
    const right1 = rightChars[0] ?? '';
    const rightWord = rightChars.length === 2 ? rightChars.join('') : '';

    if (leftWord && memoryText.includes(leftWord)) return true;
    if (rightWord && memoryText.includes(rightWord)) return true;
    for (const ch of changedChars) {
        if (left1 && memoryText.includes(left1 + ch)) return true;
        if (right1 && memoryText.includes(ch + right1)) return true;
    }

    if (rightWord && PERSON_TITLE_2CHAR_RE.test(rightWord)) return true;
    if (leftWord && PERSON_TITLE_2CHAR_RE.test(leftWord)) return true;
    if (right1 && PERSON_SUFFIX_1CHAR_RE.test(right1)) return true;
    if (left1 && PERSON_PREFIX_1CHAR_RE.test(left1)) return true;

    return false;
}

/**
 * Classifies how fresh a scene's confirmed memory is relative to current `sceneText`.
 * @param {{ text?: unknown, sourceText?: unknown } | null | undefined} memory
 * @param {unknown} sceneText
 * @returns {'none' | 'fresh' | 'minor-edit' | 'stale'}
 */
export function memoryFreshness(memory, sceneText) {
    if (!memory || typeof memory.text !== 'string' || !memory.text) return 'none';
    if (typeof memory.sourceText !== 'string' || typeof sceneText !== 'string') return 'stale';
    if (memory.sourceText === sceneText) return 'fresh';

    const a = normalizeWhitespace(memory.sourceText);
    const b = normalizeWhitespace(sceneText);
    if (a === b) {
        return 'minor-edit';
    }

    const baseLen = codePointLength(a);
    if (baseLen < MIN_SCENE_CODE_POINTS) return 'stale';

    const minLen = Math.min(a.length, b.length);
    let pre = 0;
    while (pre < minLen && a.charCodeAt(pre) === b.charCodeAt(pre)) pre++;
    if (pre > 0 && ((pre < a.length && isLowSurrogate(a.charCodeAt(pre)))
        || (pre < b.length && isLowSurrogate(b.charCodeAt(pre))))) {
        pre--;
    }

    const maxSuf = minLen - pre;
    let suf = 0;
    while (suf < maxSuf && a.charCodeAt(a.length - 1 - suf) === b.charCodeAt(b.length - 1 - suf)) suf++;
    if (suf > 0 && ((a.length - suf > pre && isLowSurrogate(a.charCodeAt(a.length - suf)))
        || (b.length - suf > pre && isLowSurrogate(b.charCodeAt(b.length - suf))))) {
        suf--;
    }

    const endA = a.length - suf;
    const endB = b.length - suf;
    const sliceA = a.slice(pre, endA);
    const sliceB = b.slice(pre, endB);

    if (sliceA.includes('\n\n') || sliceB.includes('\n\n')) return 'stale';
    if (sliceA.includes('\n') || sliceB.includes('\n')) {
        const winA = a.slice(Math.max(0, pre - 1), Math.min(a.length, endA + 1));
        const winB = b.slice(Math.max(0, pre - 1), Math.min(b.length, endB + 1));
        if (winA.includes('\n\n') || winB.includes('\n\n')) return 'stale';
    }

    if (sliceA.length > MAX_DIFF_SLICE_CODE_POINTS * 2 || sliceB.length > MAX_DIFF_SLICE_CODE_POINTS * 2) {
        return 'stale';
    }
    const cpA = Array.from(sliceA);
    const cpB = Array.from(sliceB);
    if (cpA.length > MAX_DIFF_SLICE_CODE_POINTS || cpB.length > MAX_DIFF_SLICE_CODE_POINTS) {
        return 'stale';
    }

    if (FACT_POLARITY_NUMBER_RE.test(sliceA) || FACT_POLARITY_NUMBER_RE.test(sliceB)) {
        return 'stale';
    }

    const dist = levenshtein(cpA, cpB);
    if (dist > MAX_EDIT_DISTANCE || dist / baseLen > MAX_EDIT_RATIO) {
        return 'stale';
    }

    const contentAEntries = extractContentEntries(cpA, pre);
    const contentBEntries = extractContentEntries(cpB, pre);
    const contentDist = levenshtein(
        contentAEntries.map(item => item.ch),
        contentBEntries.map(item => item.ch),
    );
    if (contentDist === 0) return 'minor-edit';
    if (contentDist > 1) return 'stale';

    return isSensitiveSingleContentEdit(a, pre, endA, contentAEntries, contentBEntries, memory.text)
        ? 'stale'
        : 'minor-edit';
}

/**
 * Returns true strictly when `memoryFreshness(memory, sceneText) === 'stale'`.
 * @param {{ text?: unknown, sourceText?: unknown } | null | undefined} memory
 * @param {unknown} sceneText
 * @returns {boolean}
 */
export function isMemoryStale(memory, sceneText) {
    return memoryFreshness(memory, sceneText) === 'stale';
}
