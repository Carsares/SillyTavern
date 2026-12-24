import {
    VOICE_ALLOW_ITEM_MAX_CHARS,
    VOICE_ALLOW_MAX_ITEMS,
    VOICE_QUIRK_MAX_CHARS,
    countVoiceChars,
    isEmptyVoice,
    isLegacyVoice,
    portableVoice,
    voiceError,
} from '../../shared/conversation/writing-voice.js';

const MACRO_PAIR_RE = /\{\{(user|char)\}\}/gi;
const RESIDUAL_MACRO_RE = /\{\{[^{}]+\}\}/g;
const CHAR_MACRO_RE = /\{\{char\}\}/gi;
/* eslint-disable no-control-regex */
const SINGLE_LINE_CONTROLS_RE = /[\x00-\x1F\x7F\u2028\u2029]/;
/* eslint-enable no-control-regex */

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sliceCodePoints(text, limit) {
    if (limit <= 0) return '';
    return Array.from(text).slice(0, limit).join('');
}

function emptyVoice() {
    return { anchor: { text: '', public: false }, quirks: [], allow: [] };
}

/**
 * Single-pass literal replacement for `{{user}}` and `{{char}}` (case-insensitive).
 * Replacement strings containing `$&`, `$$`, `$'`, `` $` ``, or nested `{{user}}`/`{{char}}`
 * are never interpreted or re-substituted.
 */
export function replaceCardMacrosLiteral(rawText, { charName = '', userName = '' } = {}) {
    if (typeof rawText !== 'string' || !rawText) return '';
    const resolvedChar = String(charName ?? '');
    const resolvedUser = String(userName ?? '');
    return rawText.replace(MACRO_PAIR_RE, (_, key) => (
        key.toLowerCase() === 'user' ? resolvedUser : resolvedChar
    ));
}

/** Find all remaining `{{...}}` tokens in order of first appearance (deduplicated). */
export function findResidualMacros(text) {
    if (typeof text !== 'string' || !text) return [];
    const seen = new Set();
    const out = [];
    for (const match of text.matchAll(RESIDUAL_MACRO_RE)) {
        const token = match[0];
        if (!seen.has(token)) {
            seen.add(token);
            out.push(token);
        }
    }
    return out;
}

/**
 * Conservative heuristic detecting RP 2nd-person `"你"` addressing.
 * Read-only hint only; never mutates user text.
 */
export function hasSecondPersonRpCue(text) {
    if (typeof text !== 'string' || !text) return false;
    return /你/.test(text.replace(/迷你/g, ''));
}

/**
 * Parse Tavern `mes_example` (`<START>`, `{{char}}:`, `${charName}:`, `{{user}}:`) and extract
 * only the target character's spoken/action lines.
 */
export function extractCharacterDialogueSamples(mesExample, charName = '', limit = 12) {
    if (typeof mesExample !== 'string' || !mesExample.trim() || limit <= 0) return [];
    const resolvedName = String(charName ?? '').trim();
    const namePattern = resolvedName ? `|\\{\\{char\\}\\}|${escapeRegExp(resolvedName)}` : '|\\{\\{char\\}\\}';
    const charLineRe = new RegExp(`^\\s*(?:${namePattern.slice(1)})\\s*[:：]\\s*(.*)$`, 'i');
    const userLineRe = /^\s*\{\{user\}\}\s*[:：]\s*(.*)$/i;
    const startRe = /^\s*<START>\s*$/i;

    const lines = mesExample.replace(/\r\n?/g, '\n').split('\n');
    const seen = new Set();
    const samples = [];
    let speaker = null;
    let buffer = [];

    const flush = () => {
        if (speaker !== 'char' || !buffer.length) {
            buffer = [];
            return;
        }
        const joined = buffer.join('\n').trim();
        buffer = [];
        if (!joined) return;
        const normalized = joined.replace(CHAR_MACRO_RE, () => resolvedName).trim();
        if (!normalized) return;
        const capped = countVoiceChars(normalized) > VOICE_QUIRK_MAX_CHARS
            ? sliceCodePoints(normalized, VOICE_QUIRK_MAX_CHARS).trim()
            : normalized;
        if (!capped || seen.has(capped)) return;
        seen.add(capped);
        samples.push(capped);
    };

    for (const line of lines) {
        if (samples.length >= limit) break;
        if (startRe.test(line)) {
            flush();
            speaker = null;
            continue;
        }
        if (userLineRe.test(line)) {
            flush();
            speaker = 'user';
            continue;
        }
        const charMatch = charLineRe.exec(line);
        if (charMatch) {
            flush();
            if (samples.length >= limit) break;
            speaker = 'char';
            if (charMatch[1].trim()) buffer.push(charMatch[1].trim());
            continue;
        }
        if (speaker === 'char' && line.trim()) {
            buffer.push(line.trim());
        }
    }
    if (samples.length < limit) flush();
    return samples.slice(0, limit);
}

/**
 * Extract pure-local starter candidates from a full Tavern character card (`/api/characters/get`).
 * Filters only genuinely empty raw entries before macro substitution so switching `userName`
 * always re-computes deterministically from `raw`.
 */
export function extractCardStarter(card, { userName = '' } = {}) {
    const data = card?.data && typeof card.data === 'object' ? card.data : {};
    const charName = String(card?.name || data.name || '').trim();
    const firstRaw = typeof data.first_mes === 'string'
        ? data.first_mes
        : (typeof card?.first_mes === 'string' ? card.first_mes : '');
    const alternates = Array.isArray(data.alternate_greetings) ? data.alternate_greetings : [];

    const rawEntries = [];
    if (firstRaw.trim()) {
        rawEntries.push({ index: 0, kind: 'first_mes', label: '开场白 1', raw: firstRaw });
    }
    for (const [altIndex, altRaw] of alternates.entries()) {
        if (typeof altRaw === 'string' && altRaw.trim()) {
            rawEntries.push({
                index: altIndex + 1,
                kind: 'alternate',
                label: `备用开场 ${altIndex + 1}`,
                raw: altRaw,
            });
        }
    }

    const greetings = rawEntries.map(entry => {
        const text = replaceCardMacrosLiteral(entry.raw, { charName, userName }).trim();
        return {
            ...entry,
            text,
            residualMacros: findResidualMacros(text),
            hasSecondPerson: hasSecondPersonRpCue(text),
        };
    });

    const scenarioRaw = typeof data.scenario === 'string'
        ? data.scenario
        : (typeof card?.scenario === 'string' ? card.scenario : '');
    const suggestedBrief = replaceCardMacrosLiteral(scenarioRaw, { charName, userName }).trim();
    const mesExampleRaw = typeof data.mes_example === 'string'
        ? data.mes_example
        : (typeof card?.mes_example === 'string' ? card.mes_example : '');
    const dialogueSamples = extractCharacterDialogueSamples(mesExampleRaw, charName);

    return {
        charName,
        suggestedTitle: charName,
        suggestedBrief,
        greetings,
        dialogueSamples,
    };
}

/** Read normalized voice state from a `writing` object without mutating it. */
export function readVoiceState(writing) {
    const raw = writing?.voice;
    if (raw === undefined) {
        return { legacy: false, voice: emptyVoice() };
    }
    if (isLegacyVoice(raw)) {
        return { legacy: true, raw, voice: null };
    }
    return { legacy: false, voice: portableVoice(raw) };
}

/**
 * Write a normalized voice object onto `writing`.
 * Deletes `writing.voice` when empty so legacy/empty works never materialize an empty field.
 */
export function writeVoiceToWriting(writing, nextVoice) {
    if (!writing || typeof writing !== 'object') return writing;
    if (!nextVoice || isEmptyVoice(nextVoice)) {
        delete writing.voice;
    } else {
        writing.voice = portableVoice(nextVoice);
    }
    return writing;
}

/** Add a single-line allow-list literal to `writing.voice.allow` (immutable on error). */
export function addVoiceAllowLiteral(writing, literal) {
    if (!writing || typeof writing !== 'object') {
        return { ok: false, error: '当前没有可编辑的作品。' };
    }
    const state = readVoiceState(writing);
    if (state.legacy) {
        return { ok: false, error: '当前作品包含旧版文风扩展，请先重置为新版文风卡再编辑。' };
    }
    const value = typeof literal === 'string' ? literal.trim() : '';
    if (!value) {
        return { ok: false, error: '请输入非空的放行词。' };
    }
    if (SINGLE_LINE_CONTROLS_RE.test(value) || countVoiceChars(value) > VOICE_ALLOW_ITEM_MAX_CHARS) {
        return { ok: false, error: `放行词需为 1～${VOICE_ALLOW_ITEM_MAX_CHARS} 字的单行文字，且不能含控制字符。` };
    }
    if (state.voice.allow.includes(value)) {
        return { ok: false, duplicate: true, error: '该放行词已在列表中。' };
    }
    if (state.voice.allow.length >= VOICE_ALLOW_MAX_ITEMS) {
        return { ok: false, error: `放行词最多 ${VOICE_ALLOW_MAX_ITEMS} 条。` };
    }
    const nextVoice = {
        ...state.voice,
        allow: [...state.voice.allow, value],
    };
    const err = voiceError(nextVoice);
    if (err) {
        return { ok: false, error: err };
    }
    writeVoiceToWriting(writing, nextVoice);
    return { ok: true, voice: nextVoice, value };
}

/** Remove an allow-list literal from `writing.voice.allow` (immutable on error). */
export function removeVoiceAllowLiteral(writing, literal) {
    if (!writing || typeof writing !== 'object') {
        return { ok: false, error: '当前没有可编辑的作品。' };
    }
    const state = readVoiceState(writing);
    if (state.legacy) {
        return { ok: false, error: '当前作品包含旧版文风扩展，请先重置为新版文风卡再编辑。' };
    }
    const index = state.voice.allow.indexOf(literal);
    if (index < 0) {
        return { ok: false, error: '未找到该放行词。' };
    }
    const nextVoice = {
        ...state.voice,
        allow: state.voice.allow.filter((_, i) => i !== index),
    };
    writeVoiceToWriting(writing, nextVoice);
    return { ok: true, voice: nextVoice };
}

/** Append checked dialogue samples into a character's quirk text within `VOICE_QUIRK_MAX_CHARS`. */
export function mergeSelectedQuirkSamples(existingText, samples) {
    const base = typeof existingText === 'string' ? existingText.trim() : '';
    const list = Array.isArray(samples)
        ? samples.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
        : [];
    let current = countVoiceChars(base) > VOICE_QUIRK_MAX_CHARS
        ? sliceCodePoints(base, VOICE_QUIRK_MAX_CHARS).trim()
        : base;
    const existingLines = new Set(current ? current.split('\n').map(line => line.trim()).filter(Boolean) : []);

    for (const sample of list) {
        if (existingLines.has(sample)) continue;
        const candidate = current ? `${current}\n${sample}` : sample;
        if (countVoiceChars(candidate) <= VOICE_QUIRK_MAX_CHARS) {
            current = candidate;
            existingLines.add(sample);
            continue;
        }
        if (!current) {
            current = sliceCodePoints(sample, VOICE_QUIRK_MAX_CHARS).trim();
            if (current) existingLines.add(current);
        }
        break;
    }
    return current;
}

/**
 * After `api.create(draft)` finishes, re-read the created work via `api.open(workId)` and locate
 * the bound character resource by exact index in `work.writing.sources.characterIds`.
 * Never guesses by display name, never auto-saves, and never triggers any model call.
 */
export async function resolvePostCreateQuirkTarget({ api, workId, characterFilename, selectedSamples, isCurrent }) {
    if (typeof isCurrent === 'function' && !isCurrent()) return null;
    if (!api?.open || !workId || !characterFilename || !Array.isArray(selectedSamples) || !selectedSamples.length) {
        return null;
    }
    const work = await api.open(workId);
    if (typeof isCurrent === 'function' && !isCurrent()) return null;

    const sourceIds = Array.isArray(work?.writing?.sources?.characterIds) ? work.writing.sources.characterIds : [];
    const chars = Array.isArray(work?.characters) ? work.characters : [];
    const idx = sourceIds.indexOf(characterFilename);
    if (idx < 0 || idx >= chars.length) return null;

    const actor = chars[idx];
    if (!actor?.id) return null;

    const voiceState = readVoiceState(work.writing);
    if (voiceState.legacy) return null;

    const existing = voiceState.voice.quirks.find(item => item.actorId === actor.id)?.text || '';
    const proposedText = mergeSelectedQuirkSamples(existing, selectedSamples);
    if (!proposedText.trim()) return null;

    return {
        work,
        actorId: actor.id,
        actorName: actor.name || characterFilename,
        proposedText,
    };
}
