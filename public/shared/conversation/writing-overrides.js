/** Shared closed-schema validation & presets for per-send writing context overrides. Browser + Node pure ESM. */
import { ProtocolError, invariant } from './schemas/index.js';

export const MUTEABLE_CATEGORIES = Object.freeze(['voice', 'taste', 'memory', 'world']);
export const NON_MUTEABLE_CATEGORIES = Object.freeze(['cast', 'research', 'draft', 'character', 'instruction']);
export const SLIM_MODES = Object.freeze(['none', 'balanced', 'compact']);
export const SLIM_MODE_MUTES = Object.freeze({
    none: Object.freeze([]),
    balanced: Object.freeze(['taste', 'voice']),
    compact: Object.freeze(['taste', 'voice', 'world', 'memory']),
});
export const MAX_PIN_MEMORY_SCENES = 3;
export const MAX_PIN_SCENE_ID_LENGTH = 128;
export const PLAN_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
export const UNIFORM_PIN_MEMORY_ERROR = '所选置顶前情记忆不可用、已过期或超出当前视角权限。';
export const PLAN_FINGERPRINT_MISMATCH_MESSAGE = '发送前上下文已变化，请重新预览确认后再发送。';

const MUTEABLE_SET = new Set(MUTEABLE_CATEGORIES);
const SLIM_MODE_SET = new Set(SLIM_MODES);
const CONTEXT_OVERRIDE_KEYS = new Set(['muteCategories', 'slimMode', 'pinMemorySceneIds']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function failOverrides(message) {
    throw new ProtocolError('invalid-context-overrides', message, 422);
}

/** Validate closed contextOverrides object. Rejects any unknown key or non-muteable category with HTTP 422. */
export function validateContextOverrides(value) {
    if (value === undefined) return undefined;
    const proto = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
    if (
        value === null
        || typeof value !== 'object'
        || Array.isArray(value)
        || (proto !== Object.prototype && proto !== null)
        || Object.getOwnPropertySymbols(value).length > 0
    ) {
        failOverrides('contextOverrides 必须是普通对象');
    }
    const keys = Object.getOwnPropertyNames(value);
    for (const key of keys) {
        if (!CONTEXT_OVERRIDE_KEYS.has(key)) {
            failOverrides(`不支持的 contextOverrides 字段：${key}`);
        }
    }
    if (value.muteCategories !== undefined) {
        if (!Array.isArray(value.muteCategories)) {
            failOverrides('muteCategories 必须是数组');
        }
        const seen = new Set();
        for (const item of value.muteCategories) {
            if (typeof item !== 'string' || !MUTEABLE_SET.has(item)) {
                failOverrides('仅允许静音可选上下文类别（voice、taste、memory、world）');
            }
            if (seen.has(item)) {
                failOverrides('muteCategories 不允许重复项');
            }
            seen.add(item);
        }
    }
    if (value.slimMode !== undefined) {
        if (typeof value.slimMode !== 'string' || !SLIM_MODE_SET.has(value.slimMode)) {
            failOverrides('slimMode 仅支持 none、balanced 或 compact');
        }
    }
    if (value.pinMemorySceneIds !== undefined) {
        if (!Array.isArray(value.pinMemorySceneIds)) {
            failOverrides('pinMemorySceneIds 必须是数组');
        }
        if (value.pinMemorySceneIds.length > MAX_PIN_MEMORY_SCENES) {
            failOverrides(`最多置顶 ${MAX_PIN_MEMORY_SCENES} 个前情记忆场景`);
        }
        const seen = new Set();
        for (const sceneId of value.pinMemorySceneIds) {
            if (
                typeof sceneId !== 'string'
                || sceneId.trim().length === 0
                || sceneId.length > MAX_PIN_SCENE_ID_LENGTH
                || FORBIDDEN_KEYS.has(sceneId)
            ) {
                failOverrides('pinMemorySceneIds 包含无效的场景 ID');
            }
            if (seen.has(sceneId)) {
                failOverrides('pinMemorySceneIds 不允许重复项');
            }
            seen.add(sceneId);
        }
    }
    return value;
}

/** Return canonical normalized overrides (sorted muteCategories, preserved pin order). */
export function normalizeContextOverrides(value) {
    validateContextOverrides(value);
    const muteCategories = Array.isArray(value?.muteCategories) ? [...value.muteCategories].sort() : [];
    const slimMode = value?.slimMode ?? 'none';
    const pinMemorySceneIds = Array.isArray(value?.pinMemorySceneIds) ? [...value.pinMemorySceneIds] : [];
    return { muteCategories, slimMode, pinMemorySceneIds };
}

/** Compute effective muted categories from explicit muteCategories union slimMode preset. */
export function effectiveMutedCategories(overrides) {
    const normalized = overrides ?? { muteCategories: [], slimMode: 'none', pinMemorySceneIds: [] };
    const result = new Set(normalized.muteCategories ?? []);
    for (const category of SLIM_MODE_MUTES[normalized.slimMode ?? 'none'] ?? []) {
        result.add(category);
    }
    return result;
}

export function validateExpectedPlanFingerprint(value) {
    if (value === undefined) return undefined;
    invariant(
        typeof value === 'string' && PLAN_FINGERPRINT_RE.test(value),
        'invalid-plan-fingerprint',
        'expectedPlanFingerprint 必须是 64 位小写十六进制 SHA-256 摘要',
        422,
    );
    return value;
}

/** Extract & validate overrides and expectedPlanFingerprint from a writing turn or preview request. */
export function resolveWritingRequestOverrides(body) {
    const task = body?.writingTask;
    const hasTaskOverrides = task && Object.hasOwn(task, 'contextOverrides') && task.contextOverrides !== undefined;
    const hasBodyOverrides = body && Object.hasOwn(body, 'contextOverrides') && body.contextOverrides !== undefined;
    if (hasTaskOverrides && hasBodyOverrides) {
        failOverrides('contextOverrides 不能同时出现在请求顶层与 writingTask 中');
    }
    const rawOverrides = hasTaskOverrides ? task.contextOverrides : (hasBodyOverrides ? body.contextOverrides : undefined);

    const hasTaskFp = task && Object.hasOwn(task, 'expectedPlanFingerprint') && task.expectedPlanFingerprint !== undefined;
    const hasBodyFp = body && Object.hasOwn(body, 'expectedPlanFingerprint') && body.expectedPlanFingerprint !== undefined;
    if (hasTaskFp && hasBodyFp) {
        throw new ProtocolError('invalid-plan-fingerprint', 'expectedPlanFingerprint 不能同时出现在请求顶层与 writingTask 中', 422);
    }
    const rawFingerprint = hasTaskFp ? task.expectedPlanFingerprint : (hasBodyFp ? body.expectedPlanFingerprint : undefined);

    return {
        overrides: normalizeContextOverrides(rawOverrides),
        expectedPlanFingerprint: validateExpectedPlanFingerprint(rawFingerprint),
    };
}
