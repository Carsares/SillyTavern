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
const FACT_POLARITY_NUMBER_RE = /[0-9０-９一二三四五六七八九十百千万亿两零不没未非无别勿否死活真假]/u;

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
    if (dist <= MAX_EDIT_DISTANCE && dist / baseLen <= MAX_EDIT_RATIO) {
        return 'minor-edit';
    }
    return 'stale';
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
