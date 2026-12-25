import { ProtocolError } from '../../../public/shared/conversation/schemas/index.js';
import { extractSingleJsonObject, visibleWritingText } from '../../../public/shared/conversation/writing-json.js';
import { countVoiceChars } from '../../../public/shared/conversation/writing-voice.js';
import { nonempty } from '../../../public/shared/conversation/writing-workflow.js';

export const STARTER_MAX_RAW_LENGTH = 64000;
const HOOKS_MAX_ITEMS = 3;
const HOOK_ANGLE_MAX = 80;
const HOOK_OPENING_MAX = 600;
const HOOK_QUESTION_MAX = 200;
const BEATS_MAX_ITEMS = 8;
const BEAT_MAX = 200;
const QUIRKS_MAX_ITEMS = 12;
const QUIRKS_MAX_PER_ACTOR = 3;
const QUIRK_RULE_MAX = 120;
const QUIRK_QUOTE_MIN = 4;
const QUIRK_QUOTE_MAX = 200;
const QUIRK_SIGNAL_MIN = 4;
const CARD_FIELDS = ['description', 'personality', 'scenario'];

/* eslint-disable no-control-regex */
const SINGLE_LINE_CONTROLS = /[\x00-\x1F\x7F-\x9F\u2028\u2029]/;
const OPENING_CONTROLS = /[\x00-\x08\x0B-\x1F\x7F-\x9F]/;
const QUOTE_CONTROLS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/;
/* eslint-enable no-control-regex */
const WS_CHAR = /\s/;
const SIGNAL_STRIP = /[\s\p{P}]/gu;

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function validSingleLine(value, maxChars) {
    if (typeof value !== 'string' || !nonempty(value)) return false;
    if (SINGLE_LINE_CONTROLS.test(value)) return false;
    const len = countVoiceChars(value);
    return len <= maxChars;
}

function validOpening(value) {
    if (typeof value !== 'string' || !nonempty(value)) return false;
    if (OPENING_CONTROLS.test(value)) return false;
    const len = countVoiceChars(value);
    return len <= HOOK_OPENING_MAX;
}

/**
 * Collapses contiguous whitespace into a single ASCII space and trims ends,
 * while tracking exact UTF-16 [start, end) slices back into the original text.
 * Never normalizes punctuation, case, full/half width, or Unicode NFC/NFD.
 * @param {string} text
 * @returns {{ norm: string, startMap: number[], endMap: number[] }}
 */
export function normalizeWithMap(text) {
    const chars = [];
    const startMap = [];
    const endMap = [];
    const len = text.length;
    let i = 0;

    while (i < len && WS_CHAR.test(text[i])) i++;
    while (i < len) {
        if (WS_CHAR.test(text[i])) {
            const wsStart = i;
            while (i < len && WS_CHAR.test(text[i])) i++;
            if (i < len) {
                chars.push(' ');
                startMap.push(wsStart);
                endMap.push(i);
            }
        } else {
            chars.push(text[i]);
            startMap.push(i);
            endMap.push(i + 1);
            i++;
        }
    }
    return { norm: chars.join(''), startMap, endMap };
}

function normalizeForMatch(text) {
    return text.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

function signalCodePoints(normalizedQuote) {
    return Array.from(normalizedQuote.replace(SIGNAL_STRIP, '')).length;
}

function indexStarterCards(starterCards) {
    const map = new Map();
    for (const card of starterCards ?? []) {
        if (!card || typeof card.ref !== 'string' || typeof card.actorId !== 'string') continue;
        const fields = {};
        for (const field of CARD_FIELDS) {
            const raw = typeof card.fields?.[field] === 'string' ? card.fields[field] : '';
            fields[field] = { raw, ...normalizeWithMap(raw) };
        }
        map.set(card.ref, { ref: card.ref, actorId: card.actorId, fields });
    }
    return map;
}

function matchQuoteInCard(indexedCard, normQuote) {
    for (const field of CARD_FIELDS) {
        const entry = indexedCard.fields[field];
        if (!entry?.norm) continue;
        const idx = entry.norm.indexOf(normQuote);
        if (idx === -1) continue;
        const origStart = entry.startMap[idx];
        const origEnd = entry.endMap[idx + normQuote.length - 1];
        return { field, quote: entry.raw.slice(origStart, origEnd) };
    }
    return null;
}

/**
 * Pure server-side anti-hallucination verifier for `starter` task output.
 * Extracts a single JSON object, enforces closed projection, caps, and verbatim
 * single-field quote grounding against the exact macro-expanded `starterCards`.
 *
 * @param {unknown} rawText
 * @param {Array<{ ref: string, actorId: string, fields: { description?: string, personality?: string, scenario?: string } }>} starterCards
 */
export function verifyStarter(rawText, starterCards = []) {
    if (typeof rawText !== 'string' || rawText.length > STARTER_MAX_RAW_LENGTH) {
        throw new ProtocolError('starter-invalid', '起稿卡返回内容为空或超过长度上限。', 502);
    }
    const visible = visibleWritingText(rawText);
    if (!visible.trim()) {
        throw new ProtocolError('starter-invalid', '起稿卡未返回有效正文。', 502);
    }

    let parsed;
    try {
        parsed = extractSingleJsonObject(visible, {
            maxLength: STARTER_MAX_RAW_LENGTH,
            match: obj => Array.isArray(obj.hooks),
        });
    } catch (error) {
        throw new ProtocolError(
            'starter-invalid',
            error?.code === 'duplicate-key' ? '起稿卡 JSON 包含重复字段，未通过校验。' : '起稿卡返回的不是合法的 JSON 对象。',
            502,
        );
    }

    const rejected = { hooks: 0, beats: 0, quirks: 0 };

    // 1. hooks: 1..3 valid items; 0 valid hooks fails the turn.
    const hooks = [];
    if (Array.isArray(parsed.hooks)) {
        for (const item of parsed.hooks) {
            if (hooks.length >= HOOKS_MAX_ITEMS) {
                rejected.hooks++;
                continue;
            }
            if (!isPlainObject(item)
                || !validSingleLine(item.angle, HOOK_ANGLE_MAX)
                || !validOpening(item.opening)
                || !validSingleLine(item.question, HOOK_QUESTION_MAX)) {
                rejected.hooks++;
                continue;
            }
            hooks.push({
                angle: item.angle.trim(),
                opening: item.opening.trim(),
                question: item.question.trim(),
            });
        }
    }
    if (hooks.length === 0) {
        throw new ProtocolError('starter-invalid', '起稿卡缺少有效的开篇切入点。', 502);
    }

    // 2. beats: 0..8 valid items.
    const beats = [];
    if (parsed.beats !== undefined) {
        if (!Array.isArray(parsed.beats)) {
            rejected.beats++;
        } else {
            for (const item of parsed.beats) {
                if (beats.length >= BEATS_MAX_ITEMS) {
                    rejected.beats++;
                    continue;
                }
                if (!validSingleLine(item, BEAT_MAX)) {
                    rejected.beats++;
                    continue;
                }
                beats.push(item.trim());
            }
        }
    }

    // 3. quirks: 0..12 total, max 3 per actor, verbatim single-field match with offset mapping.
    const quirks = [];
    const cardsByRef = indexStarterCards(starterCards);
    const perActor = new Map();
    const seen = new Set();

    if (parsed.quirks !== undefined) {
        if (!Array.isArray(parsed.quirks)) {
            rejected.quirks++;
        } else {
            for (const item of parsed.quirks) {
                if (quirks.length >= QUIRKS_MAX_ITEMS || !isPlainObject(item)) {
                    rejected.quirks++;
                    continue;
                }
                const card = typeof item.actorId === 'string' ? cardsByRef.get(item.actorId) : undefined;
                if (!card || !validSingleLine(item.rule, QUIRK_RULE_MAX)) {
                    rejected.quirks++;
                    continue;
                }
                if (typeof item.quote !== 'string' || QUOTE_CONTROLS.test(item.quote)) {
                    rejected.quirks++;
                    continue;
                }
                const trimmedQuote = item.quote.trim();
                const quoteLen = countVoiceChars(trimmedQuote);
                if (quoteLen < QUIRK_QUOTE_MIN || quoteLen > QUIRK_QUOTE_MAX) {
                    rejected.quirks++;
                    continue;
                }
                const normQuote = normalizeForMatch(trimmedQuote);
                if (signalCodePoints(normQuote) < QUIRK_SIGNAL_MIN) {
                    rejected.quirks++;
                    continue;
                }
                const match = matchQuoteInCard(card, normQuote);
                if (!match) {
                    rejected.quirks++;
                    continue;
                }
                const actorCount = perActor.get(card.actorId) ?? 0;
                if (actorCount >= QUIRKS_MAX_PER_ACTOR) {
                    rejected.quirks++;
                    continue;
                }
                const trimmedRule = item.rule.trim();
                const dedupKey = JSON.stringify([card.actorId, trimmedRule, match.quote]);
                if (seen.has(dedupKey)) {
                    rejected.quirks++;
                    continue;
                }
                seen.add(dedupKey);
                perActor.set(card.actorId, actorCount + 1);
                quirks.push({
                    actorId: card.actorId,
                    rule: trimmedRule,
                    quote: match.quote,
                    field: match.field,
                });
            }
        }
    }

    return {
        version: 1,
        hooks,
        beats,
        quirks,
        rejected,
    };
}
