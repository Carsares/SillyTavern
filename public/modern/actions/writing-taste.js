import {
    DEFAULT_TASTE_PROFILE,
    TASTE_MAX_CHARS,
    isLegacyTaste,
    portableTaste,
    tasteError,
    validTaste,
} from '../../shared/conversation/writing-taste.js';
import { countVoiceChars } from '../../shared/conversation/writing-voice.js';
import { nonempty } from '../../shared/conversation/writing-workflow.js';

export {
    DEFAULT_TASTE_PROFILE,
    TASTE_MAX_CHARS,
    isLegacyTaste,
    portableTaste,
    tasteError,
    validTaste,
};

export function countTasteChars(text) {
    return countVoiceChars(typeof text === 'string' ? text : '');
}

/** Read normalized taste state from a `writing` object without mutating it. */
export function readTasteState(writing) {
    const raw = writing?.taste;
    if (raw === undefined) {
        return { configured: false, legacy: false, taste: { enabled: false, text: '' } };
    }
    if (isLegacyTaste(raw)) {
        return { configured: true, legacy: true, raw, taste: null };
    }
    return { configured: true, legacy: false, taste: portableTaste(raw) };
}

/**
 * Write a normalized taste object onto `writing`.
 * Clearing text deletes `writing.taste` completely — never materializes `{ enabled: false, text: '' }`.
 */
export function writeTasteToWriting(writing, nextTaste) {
    if (!writing || typeof writing !== 'object') return writing;
    if (!nextTaste || typeof nextTaste.text !== 'string' || !nonempty(nextTaste.text)) {
        delete writing.taste;
        return writing;
    }
    const candidate = { enabled: Boolean(nextTaste.enabled), text: nextTaste.text };
    const err = tasteError(candidate);
    if (err) throw new Error(err);
    writing.taste = portableTaste(candidate);
    return writing;
}

/** True when work has non-empty valid taste text that differs from the built-in template. */
export function hasCustomTasteText(writing) {
    const raw = writing?.taste;
    return Boolean(raw && !isLegacyTaste(raw) && typeof raw.text === 'string' && raw.text.trim() && raw.text !== DEFAULT_TASTE_PROFILE);
}
