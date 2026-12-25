/**
 * Shared helpers for stripping model thinking blocks and extracting a single
 * JSON object without greedy regexes or silent duplicate-key overwrites.
 */

// Never surface an unfinished reasoning prefix during streaming or truncation.
export function visibleWritingText(raw) {
    const text = stripThinking(raw);
    return /^\s*<think>/iu.test(text) ? '' : text;
}

const LEADING_THINK = /^\s*<think>[\s\S]*?<\/think>/iu;

/**
 * Safely strips one or more leading `<think>...</think>` blocks without
 * modifying later body content.
 * @param {unknown} raw
 * @returns {string}
 */
export function stripThinking(raw) {
    if (typeof raw !== 'string') return '';
    let text = raw;
    let stripped = false;
    while (LEADING_THINK.test(text)) {
        text = text.replace(LEADING_THINK, '');
        stripped = true;
    }
    return stripped ? text.replace(/^(?:[^\S\n]*\n)+/, '').trimStart() : text;
}

/**
 * Lexes a valid JSON string and detects duplicate keys within any object
 * literal (top-level or nested) without rejecting harmless extra properties.
 * @param {string} json
 * @returns {boolean}
 */
export function hasDuplicateKeysInJson(json) {
    /** @type {Array<{ type: 'object', keys: Set<string>, expectKey: boolean } | { type: 'array' }>} */
    const stack = [];
    let i = 0;
    const len = json.length;

    const skipWs = () => {
        while (i < len && (json[i] === ' ' || json[i] === '\t' || json[i] === '\r' || json[i] === '\n')) i++;
    };

    const readString = () => {
        const start = i;
        i++; // opening quote
        while (i < len) {
            const ch = json[i];
            if (ch === '\\') {
                i += 2;
                continue;
            }
            if (ch === '"') {
                i++;
                return json.slice(start, i);
            }
            i++;
        }
        return null;
    };

    while (i < len) {
        skipWs();
        if (i >= len) break;
        const ch = json[i];
        const top = stack[stack.length - 1];
        if (ch === '{') {
            if (top?.type === 'object') top.expectKey = false;
            stack.push({ type: 'object', keys: new Set(), expectKey: true });
            i++;
        } else if (ch === '}') {
            stack.pop();
            i++;
        } else if (ch === '[') {
            if (top?.type === 'object') top.expectKey = false;
            stack.push({ type: 'array' });
            i++;
        } else if (ch === ']') {
            stack.pop();
            i++;
        } else if (ch === ',') {
            if (top?.type === 'object') top.expectKey = true;
            i++;
        } else if (ch === ':') {
            if (top?.type === 'object') top.expectKey = false;
            i++;
        } else if (ch === '"') {
            const rawToken = readString();
            if (rawToken === null) return false;
            if (top?.type === 'object' && top.expectKey) {
                let key;
                try {
                    key = JSON.parse(rawToken);
                } catch {
                    return false;
                }
                if (top.keys.has(key)) return true;
                top.keys.add(key);
                top.expectKey = false;
            }
        } else {
            if (top?.type === 'object') top.expectKey = false;
            i++;
        }
    }
    return false;
}

/**
 * Finds the matching closing `}` for an opening `{` at `start`, respecting
 * JSON string literals and backslash escapes. Returns `-1` if unbalanced.
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function findBalancedEnd(text, start) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
        } else if (ch === '{') {
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function makeError(code, message) {
    return Object.assign(new Error(message), { code });
}

function parsePlainObject(slice) {
    let parsed;
    try {
        parsed = JSON.parse(slice);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (hasDuplicateKeysInJson(slice)) {
        throw makeError('duplicate-key', 'JSON 包含重复字段。');
    }
    return parsed;
}

function startsJsonObject(text, pos) {
    for (let i = pos + 1; i < text.length; i++) {
        const ch = text[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') continue;
        return ch === '"' || ch === '}';
    }
    return false;
}

/**
 * Scans text in O(n) for balanced `{...}` segments that parse as plain JSON objects.
 * @param {string} text
 * @returns {Array<{ value: Record<string, unknown>, json: string, start: number, end: number }>}
 */
function scanJsonObjects(text) {
    const found = [];
    const openStack = [];
    /** @type {Array<{ start: number, end: number }>} */
    let pendingPairs = [];
    let inString = false;
    let escaped = false;
    const failedBudgetMax = Math.max(text.length * 4, 262144);
    let failedBudgetUsed = 0;

    function flushPendingPairs() {
        if (!pendingPairs.length) return;
        pendingPairs.sort((a, b) => a.start - b.start || b.end - a.end);
        let coveredUntil = -1;
        for (const pair of pendingPairs) {
            if (pair.end <= coveredUntil || pair.start < coveredUntil) continue;
            if (failedBudgetUsed > failedBudgetMax) break;
            const slice = text.slice(pair.start, pair.end);
            const value = parsePlainObject(slice);
            if (value !== null) {
                found.push({ value, json: slice, start: pair.start, end: pair.end });
                coveredUntil = pair.end;
            } else {
                failedBudgetUsed += slice.length;
            }
        }
        pendingPairs = [];
    }

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"' || ch === '\n' || ch === '\r') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            if (openStack.length > 0) inString = true;
            continue;
        }
        if (ch === '{') {
            if (openStack.length > 0 || startsJsonObject(text, i)) {
                openStack.push(i);
            }
            continue;
        }
        if (ch === '}' && openStack.length > 0) {
            const start = openStack.pop();
            const end = i + 1;
            if (openStack.length === 0) {
                const slice = text.slice(start, end);
                const value = parsePlainObject(slice);
                if (value !== null) {
                    found.push({ value, json: slice, start, end });
                    pendingPairs = [];
                } else {
                    failedBudgetUsed += slice.length;
                    flushPendingPairs();
                }
            } else if (startsJsonObject(text, start)) {
                pendingPairs.push({ start, end });
            }
        }
    }
    flushPendingPairs();
    return found;
}

/**
 * Strips leading `<think>...</think>`, prefers fenced JSON code blocks, then
 * extracts a balanced `{...}` object while rejecting duplicate object keys.
 *
 * @param {unknown} raw
 * @param {{ maxLength?: number, allowPreamble?: boolean, preferLast?: boolean, match?: (value: Record<string, unknown>) => boolean }} [options]
 * @returns {Record<string, unknown>}
 */
export function extractSingleJsonObject(raw, {
    maxLength = 256000,
    allowPreamble = true,
    preferLast = true,
    match = undefined,
} = {}) {
    if (typeof raw !== 'string') throw makeError('invalid-json', '模型返回不是文本。');
    if (raw.length > maxLength) throw makeError('too-large', `模型返回超过 ${maxLength} 字上限。`);

    const cleaned = stripThinking(raw).trim();
    if (!cleaned) throw makeError('invalid-json', '模型返回为空。');

    if (!allowPreamble) {
        const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(cleaned);
        const candidate = (fenced ? fenced[1] : cleaned).trim();
        if (!candidate.startsWith('{') || !candidate.endsWith('}')) {
            throw makeError('invalid-json', '模型返回的不是单个 JSON 对象。');
        }
        const end = findBalancedEnd(candidate, 0);
        if (end !== candidate.length - 1) {
            throw makeError('invalid-json', '模型返回的不是单个 JSON 对象。');
        }
        const value = parsePlainObject(candidate);
        if (!value) throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
        return value;
    }

    // 1. Prefer fenced code blocks (preferring ```json blocks when present).
    const fencedBlocks = [];
    const fenceRe = /```(json)?[ \t]*(?:\r?\n)?([\s\S]*?)[ \t]*```/gi;
    let fenceMatch;
    while ((fenceMatch = fenceRe.exec(cleaned)) !== null) {
        fencedBlocks.push({ isJson: Boolean(fenceMatch[1]), body: fenceMatch[2].trim() });
    }
    const orderedFences = [
        ...fencedBlocks.filter(block => block.isJson),
        ...fencedBlocks.filter(block => !block.isJson),
    ];
    for (const block of orderedFences) {
        const candidates = scanJsonObjects(block.body);
        if (!candidates.length) continue;
        const matched = match ? candidates.filter(item => match(item.value)) : candidates;
        const chosen = matched.length ? matched : candidates;
        return (preferLast ? chosen[chosen.length - 1] : chosen[0]).value;
    }

    // 2. Fall back to balanced-brace scanning on the cleaned text.
    const candidates = scanJsonObjects(cleaned);
    if (!candidates.length) throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
    const matched = match ? candidates.filter(item => match(item.value)) : candidates;
    const chosen = matched.length ? matched : candidates;
    return (preferLast ? chosen[chosen.length - 1] : chosen[0]).value;
}
