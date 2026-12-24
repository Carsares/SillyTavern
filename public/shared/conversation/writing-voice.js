import { fields, nonempty } from './writing-workflow.js';

// 文风、伏笔和章节标题的唯一契约，前后端共用同一套上限、计数和校验。
export const VOICE_ANCHOR_MAX_CHARS = 1200;
export const VOICE_QUIRK_MAX_CHARS = 400;
export const VOICE_QUIRKS_MAX_ITEMS = 32;
// 叙述者一次注入全部语癖时的总预算，不是存储上限。
export const VOICE_QUIRKS_MAX_INJECT_CHARS = 2400;
export const VOICE_ALLOW_MAX_ITEMS = 64;
export const VOICE_ALLOW_ITEM_MAX_CHARS = 128;
export const CHAPTER_TITLE_MAX_CHARS = 128;
export const THREAD_STATES = Object.freeze(['open', 'resolved', 'abandoned']);

/* eslint-disable no-control-regex */
const multilineControls = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const singleLineControls = /[\x00-\x1F\x7F\u2028\u2029]/;
/* eslint-enable no-control-regex */
const loneSurrogate = /\p{Surrogate}/u;

/**
 * 按 Unicode 码点计数，表情和生僻字各算一个。
 * 非字符串和残缺代理对无法无损存为 UTF-8，返回 Infinity，任何上限都不会放行。
 */
export function countVoiceChars(value) {
    if (typeof value !== 'string' || loneSurrogate.test(value)) return Infinity;
    return Array.from(value).length;
}

// 码点数不少于 UTF-16 长度的一半，先挡掉超大输入，避免无谓展开。
const within = (value, limit) => typeof value === 'string' && value.length <= limit * 2 && countVoiceChars(value) <= limit;
const multiline = (value, limit) => within(value, limit) && !multilineControls.test(value);
const singleLine = (value, limit) => within(value, limit) && !singleLineControls.test(value);
const identifier = value => nonempty(value) && value.length <= 256 && !['__proto__', 'prototype', 'constructor'].includes(value);
// 稀疏数组和挂在数组上的额外属性也不属于封闭结构。
const list = (value, limit) => Array.isArray(value) && value.length <= limit && Reflect.ownKeys(value).length === value.length + 1;

/** 返回面向作者的错误说明，合法时为空串。省略 memberIds 时不核对角色是否属于作品。 */
export function voiceError(voice, memberIds = undefined) {
    if (!fields(voice, ['anchor', 'quirks', 'allow'])) return '文风设置格式无效。';
    const { anchor, quirks, allow } = voice;
    if (!fields(anchor, ['text', 'public']) || typeof anchor.public !== 'boolean' || !multiline(anchor.text, VOICE_ANCHOR_MAX_CHARS)) {
        return `文风样段无效，最多 ${VOICE_ANCHOR_MAX_CHARS} 字，且不能含控制字符。`;
    }
    if (!list(quirks, Math.min(VOICE_QUIRKS_MAX_ITEMS, memberIds?.size ?? VOICE_QUIRKS_MAX_ITEMS))) return '角色语癖数量无效，每名角色最多一条。';
    const actors = new Set();
    for (const quirk of quirks) {
        if (!fields(quirk, ['actorId', 'text']) || !identifier(quirk.actorId) || memberIds && !memberIds.has(quirk.actorId)) {
            return '角色语癖引用了不属于作品的角色。';
        }
        if (actors.has(quirk.actorId)) return '每名角色最多一条语癖。';
        actors.add(quirk.actorId);
        if (!nonempty(quirk.text) || !multiline(quirk.text, VOICE_QUIRK_MAX_CHARS)) {
            return `角色语癖无效，请填写 1～${VOICE_QUIRK_MAX_CHARS} 字，且不能含控制字符。`;
        }
    }
    if (!list(allow, VOICE_ALLOW_MAX_ITEMS)
        || !allow.every(item => nonempty(item) && singleLine(item, VOICE_ALLOW_ITEM_MAX_CHARS))) {
        return `放行词无效，最多 ${VOICE_ALLOW_MAX_ITEMS} 条，每条为 1～${VOICE_ALLOW_ITEM_MAX_CHARS} 字的单行文字。`;
    }
    if (new Set(allow).size !== allow.length) return '放行词不能重复。';
    return '';
}

export function validVoice(voice, memberIds = undefined) {
    return !voiceError(voice, memberIds);
}

// 不符合第一版契约的旧扩展。只有与已存原稿完全一致时，调用方才可透传。
export function isLegacyVoice(value) {
    return value !== undefined && !validVoice(value);
}

// 调用方先校验再投影，来源对象上的其他键不会带出。
export function portableVoice({ anchor, quirks, allow }) {
    return {
        anchor: { text: anchor.text, public: anchor.public },
        quirks: quirks.map(({ actorId, text }) => ({ actorId, text })),
        allow: [...allow],
    };
}

export function isEmptyVoice({ anchor, quirks, allow }) {
    return !anchor.text.trim() && !quirks.length && !allow.length;
}

function threadShape(value) {
    return fields(value, ['state', 'resolvedSceneId']) && THREAD_STATES.includes(value.state)
        && (value.state === 'resolved' ? identifier(value.resolvedSceneId) : value.resolvedSceneId === '');
}

/** sceneOrder 是同一故事线的「场景 ID → 序号」Map。回收不得早于条目起效的场景。 */
export function validThread(thread, { sceneOrder = new Map(), fromSceneId = '' } = {}) {
    if (!threadShape(thread)) return false;
    if (thread.state !== 'resolved') return true;
    if (!sceneOrder.has(thread.resolvedSceneId)) return false;
    return !sceneOrder.has(fromSceneId) || sceneOrder.get(thread.resolvedSceneId) >= sceneOrder.get(fromSceneId);
}

export function isLegacyThread(value) {
    return value !== undefined && !threadShape(value);
}

export function validChapterTitle(value) {
    return singleLine(value, CHAPTER_TITLE_MAX_CHARS);
}

export function isLegacyChapterTitle(value) {
    return value !== undefined && !validChapterTitle(value);
}
