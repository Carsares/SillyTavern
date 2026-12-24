export const WRITING_KINDS = Object.freeze(['fanfic', 'original', 'short', 'interactive', 'continuation']);

// 任一声明字段出现就必须校验整个流程。旧扩展只有在与原稿一致时才可透传。
export function isLegacyWorkflow(value) {
    return value !== undefined && (value === null || !Object.hasOwn(value, 'skills') && !Object.hasOwn(value, 'steps'));
}

const skillKinds = new Set(['direct', 'compose', 'review', 'revise', 'polish', 'summarize', 'rewrite']);
const stepKinds = new Set(['direct', 'compose', 'review', 'repair', 'polish']);

export function fields(value, keys) {
    return value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))
        && Reflect.ownKeys(value).length === keys.length
        && keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) || {}, 'value'));
}

export function nonempty(value) {
    return typeof value === 'string' && /[^\s\u200B-\u200D\u2060]/u.test(value);
}

function identifier(value, limit) {
    return nonempty(value) && value.length <= limit && !['__proto__', 'prototype', 'constructor'].includes(value);
}

function validItem(item) {
    return identifier(item.id, 128) && !/\s/u.test(item.id)
        && typeof item.enabled === 'boolean';
}

export function validStep(step) {
    return fields(step, ['id', 'kind', 'enabled', 'instructions', 'connectionId'])
        && validItem(step) && stepKinds.has(step.kind)
        && typeof step.instructions === 'string' && step.instructions.length <= 4000
        && (step.connectionId === '' || identifier(step.connectionId, 256));
}

// Caller validates the closed schema before projecting a portable workflow.
export function portableWorkflow({ skills, steps }) {
    return { skills: structuredClone(skills), steps: steps.map(({ id, kind, enabled, instructions }) => ({ id, kind, enabled, instructions })) };
}

export function normalizeWorkflow(workflow) {
    if (!fields(workflow, ['skills', 'steps']) || !Array.isArray(workflow.steps)) return workflow;
    return { ...workflow, steps: workflow.steps.map(step =>
        fields(step, ['id', 'kind', 'enabled', 'instructions']) ? { ...step, connectionId: '' } : step) };
}

export function workflowError(workflow) {
    if (!fields(workflow, ['skills', 'steps']) || !Array.isArray(workflow.skills) || workflow.skills.length > 16
        || !Array.isArray(workflow.steps) || workflow.steps.length > 8) {
        return '流程格式无效，最多可设置 16 个技能和 8 个步骤。';
    }
    const ids = new Set();
    for (const skill of workflow.skills) {
        if (!fields(skill, ['id', 'name', 'text', 'kinds', 'enabled', 'when']) || !validItem(skill) || ids.has(skill.id)
            || !nonempty(skill.name) || skill.name.length > 128 || !nonempty(skill.text) || skill.text.length > 4000
            || !Array.isArray(skill.kinds) || !skill.kinds.length || skill.kinds.length > skillKinds.size
            || new Set(skill.kinds).size !== skill.kinds.length || !Array.from(skill.kinds).every(kind => skillKinds.has(kind))
            || (skill.when !== '' && !WRITING_KINDS.includes(skill.when))) {
            return '技能无效，请检查唯一标识、名称（1～128 字）、正文（1～4000 字）、适用类型和启用状态。';
        }
        ids.add(skill.id);
    }
    for (const step of workflow.steps) {
        if (!validStep(step) || ids.has(step.id)) {
            return '流程步骤无效，请检查唯一标识、类型、指令（最多 4000 字）、模型和启用状态。';
        }
        ids.add(step.id);
    }
    return '';
}
