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
 * JSON string literals and backslash escapes. Always starts with fresh local
 * parser state so an unclosed quote in an earlier malformed `{` never bleeds
 * into later candidates. When `nestedStarts` is provided, records every
 * structurally nested `{` index encountered while `depth >= 1 && !inString`
 * (never recording `{` inside a broken/unclosed string literal).
 * Returns `-1` if unbalanced or budget exceeded.
 * @param {string} text
 * @param {number} start
 * @param {{ steps: number, exceeded: boolean } | null} [budget]
 * @param {number[] | null} [nestedStarts]
 * @returns {number}
 */
function findBalancedEnd(text, start, budget = null, nestedStarts = null) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let hasRawNewline = false;
    for (let i = start; i < text.length; i++) {
        if (budget) {
            if (budget.steps <= 0) {
                budget.exceeded = true;
                return -1;
            }
            budget.steps--;
        }
        const ch = text[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            } else if (ch === '\n' || ch === '\r') {
                // RFC 8259 forbids unescaped line breaks inside JSON strings.
                // Mark invalid but continue scanning so nested `{` after the
                // string closes are still recorded in `nestedStarts`.
                hasRawNewline = true;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
        } else if (ch === '{') {
            if (depth >= 1 && nestedStarts) nestedStarts.push(i);
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0) return hasRawNewline ? -1 : i;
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

/**
 * Checks whether `{` at `pos` begins a JSON object candidate (including a
 * truncated `{` + optional whitespace right before EOF, or consecutive `{`
 * leading into `"`, `}`, or EOF). For non-JSON prose like `{{char}}`, returns
 * the non-brace index `next` so the caller skips the run in O(1) amortized.
 * @param {string} text
 * @param {number} pos
 * @returns {{ ok: boolean, next: number }}
 */
function inspectJsonObjectStart(text, pos) {
    let i = pos + 1;
    while (i < text.length) {
        const ch = text[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '{') {
            i++;
            continue;
        }
        if (ch === '"' || ch === '}') return { ok: true, next: pos };
        return { ok: false, next: i };
    }
    // Top-level `{` followed only by optional whitespace up to EOF is a
    // truncated/malformed trailing object candidate.
    return { ok: true, next: pos };
}

/**
 * Scans text for balanced `{...}` segments that parse as plain JSON objects.
 * Each candidate `{` starts with fresh local string/brace state so an unclosed
 * quote never swallows a later valid object, while suppressing structurally
 * nested `{` inside failed/unclosed outer JSON objects so an inner object is
 * never promoted to a standalone top-level result.
 * @param {string} text
 * @returns {{ found: Array<{ value: Record<string, unknown>, json: string, start: number, end: number }>, budgetExceeded: boolean, hasTrailingMalformed: boolean, lastMalformedStart: number }}
 */
function scanJsonObjects(text) {
    const len = text.length;
    const lastClose = text.lastIndexOf('}');
    if (lastClose < 0) {
        let lastMalformedStart = -1;
        for (let i = 0; i < len; i++) {
            if (text.charCodeAt(i) !== 123) continue; // '{'
            const startCheck = inspectJsonObjectStart(text, i);
            if (!startCheck.ok) {
                i = startCheck.next;
                continue;
            }
            lastMalformedStart = i;
            break;
        }
        return {
            found: [],
            budgetExceeded: false,
            hasTrailingMalformed: lastMalformedStart >= 0,
            lastMalformedStart,
        };
    }

    const found = [];
    const budget = {
        steps: Math.max(len * 16, 262144),
        parseChars: Math.max(len * 8, 262144),
        exceeded: false,
    };
    /** @type {Uint8Array | null} */
    let suppressed = null;
    /** @type {number[]} */
    const nestedStarts = [];
    let lastFailedCandidateStart = -1;

    const suppressNested = () => {
        if (!nestedStarts.length) return;
        if (!suppressed) suppressed = new Uint8Array(len);
        for (let k = 0; k < nestedStarts.length; k++) {
            suppressed[nestedStarts[k]] = 1;
        }
    };

    for (let i = 0; i < len; i++) {
        if (text.charCodeAt(i) !== 123) continue; // '{'
        if (suppressed && suppressed[i]) continue;
        const startCheck = inspectJsonObjectStart(text, i);
        if (!startCheck.ok) {
            i = startCheck.next;
            continue;
        }
        if (i >= lastClose) {
            lastFailedCandidateStart = i;
            break;
        }
        if (budget.steps <= 0) {
            budget.exceeded = true;
            break;
        }
        nestedStarts.length = 0;
        const end = findBalancedEnd(text, i, budget, nestedStarts);
        if (budget.exceeded) break;
        if (end < 0) {
            suppressNested();
            lastFailedCandidateStart = i;
            continue;
        }
        const sliceLen = end - i + 1;
        if (sliceLen > budget.parseChars) {
            budget.exceeded = true;
            break;
        }
        const slice = text.slice(i, end + 1);
        const value = parsePlainObject(slice);
        if (value !== null) {
            found.push({ value, json: slice, start: i, end: end + 1 });
            i = end;
        } else {
            suppressNested();
            budget.parseChars -= sliceLen;
            lastFailedCandidateStart = i;
            if (budget.parseChars <= 0) {
                budget.exceeded = true;
                break;
            }
        }
    }

    const lastFound = found.length ? found[found.length - 1] : null;
    const hasTrailingMalformed = lastFound !== null
        ? lastFailedCandidateStart >= lastFound.end
        : lastFailedCandidateStart >= 0;
    return {
        found,
        budgetExceeded: budget.exceeded,
        hasTrailingMalformed,
        lastMalformedStart: lastFailedCandidateStart,
    };
}

function selectJsonCandidate(found, { preferLast, match }) {
    const matched = match ? found.filter(item => match(item.value)) : found;
    const hasMatch = matched.length > 0;
    const chosen = hasMatch ? matched : found;
    const selected = preferLast ? chosen[chosen.length - 1] : chosen[0];
    return { selected, hasMatch };
}

/**
 * Strictly linear O(n) single-fence unwrapper for `allowPreamble: false`.
 * @param {string} cleaned
 * @returns {string}
 */
function unwrapStrictFence(cleaned) {
    if (!cleaned.startsWith('```') || !cleaned.endsWith('```') || cleaned.length < 6) {
        return cleaned;
    }
    let i = 3;
    if (cleaned.slice(i, i + 4).toLowerCase() === 'json') i += 4;
    while (i < cleaned.length && (cleaned[i] === ' ' || cleaned[i] === '\t')) i++;
    if (cleaned[i] === '\r') i++;
    if (cleaned[i] !== '\n') return cleaned;
    i++;
    let end = cleaned.length - 3;
    while (end > i && (cleaned[end - 1] === ' ' || cleaned[end - 1] === '\t')) end--;
    if (end <= i || cleaned[end - 1] !== '\n') return cleaned;
    end--;
    if (end > i && cleaned[end - 1] === '\r') end--;
    return cleaned.slice(i, end);
}

/**
 * Strictly linear O(n) fenced code-block extractor using `indexOf('```')`.
 * Zero regex backtracking even on unclosed fences with tens of thousands of spaces.
 * @param {string} cleaned
 * @returns {{ blocks: Array<{ start: number, end: number, isJson: boolean, body: string }>, unclosedStart: number }}
 */
function extractFencedBlocks(cleaned) {
    const blocks = [];
    const len = cleaned.length;
    let pos = 0;
    let unclosedStart = -1;
    while (pos < len) {
        const open = cleaned.indexOf('```', pos);
        if (open === -1) break;
        let i = open + 3;
        const tagStart = i;
        while (i < len) {
            const ch = cleaned[i];
            if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '{' || ch === '}' || ch === '[') break;
            if (ch === '`' && cleaned.startsWith('```', i)) break;
            i++;
        }
        const tag = cleaned.slice(tagStart, i);
        const isJson = tag.toLowerCase() === 'json';
        while (i < len && (cleaned[i] === ' ' || cleaned[i] === '\t')) i++;
        if (i < len && cleaned[i] === '\r') i++;
        if (i < len && cleaned[i] === '\n') i++;

        const close = cleaned.indexOf('```', i);
        if (close === -1) {
            unclosedStart = open;
            break;
        }
        blocks.push({
            start: open,
            end: close + 3,
            isJson,
            body: cleaned.slice(i, close).trim(),
        });
        pos = close + 3;
    }
    return { blocks, unclosedStart };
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
        const candidate = unwrapStrictFence(cleaned).trim();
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
    const { blocks: fencedBlocks, unclosedStart } = extractFencedBlocks(cleaned);

    if (!preferLast) {
        const orderedFences = [
            ...fencedBlocks.filter(block => block.isJson),
            ...fencedBlocks.filter(block => !block.isJson),
        ];
        for (const block of orderedFences) {
            const scan = scanJsonObjects(block.body);
            if (scan.budgetExceeded) throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
            if (!scan.found.length) continue;
            const { selected } = selectJsonCandidate(scan.found, { preferLast: false, match });
            return selected.value;
        }
    } else if (fencedBlocks.length) {
        let chosenFence = null;
        let chosenFenceHasMatch = false;
        for (const block of fencedBlocks) {
            const scan = scanJsonObjects(block.body);
            if (scan.budgetExceeded) throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
            if (!scan.found.length) continue;
            const { selected, hasMatch } = selectJsonCandidate(scan.found, { preferLast: true, match });
            if (!chosenFence || hasMatch || !chosenFenceHasMatch) {
                chosenFence = { block, scan, selected };
                chosenFenceHasMatch = hasMatch;
            }
        }
        if (chosenFence) {
            const { block, scan, selected } = chosenFence;
            if (scan.lastMalformedStart >= selected.end) {
                throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
            }
            if (unclosedStart >= block.end) {
                throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
            }
            if (fencedBlocks.some(other => other.start >= block.end && other.isJson)) {
                throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
            }
            const tail = cleaned.slice(block.end);
            if (tail) {
                const tailScan = scanJsonObjects(tail);
                if (tailScan.budgetExceeded) throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
                if (tailScan.found.length) {
                    const { selected: tailSelected, hasMatch: tailHasMatch } = selectJsonCandidate(tailScan.found, { preferLast: true, match });
                    if (match && chosenFenceHasMatch && !tailHasMatch) {
                        if (tailScan.lastMalformedStart >= 0) {
                            throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
                        }
                        return selected.value;
                    }
                    if (tailScan.lastMalformedStart >= tailSelected.end) {
                        throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
                    }
                    return tailSelected.value;
                }
                if (tailScan.lastMalformedStart >= 0) {
                    throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
                }
            }
            return selected.value;
        }
    }

    // 2. Fall back to balanced-brace scanning on the cleaned text.
    const scan = scanJsonObjects(cleaned);
    if (scan.budgetExceeded || !scan.found.length) {
        throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
    }
    const { selected } = selectJsonCandidate(scan.found, { preferLast, match });
    if (preferLast && (scan.lastMalformedStart >= selected.end || unclosedStart >= selected.end)) {
        throw makeError('invalid-json', '模型返回的 JSON 格式错误。');
    }
    return selected.value;
}
