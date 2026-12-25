import { ProtocolError } from './schemas/index.js';

export const WRITING_TASK_TIERS = Object.freeze({
    direct: 'primary', compose: 'primary', revise: 'primary', polish: 'primary', rewrite: 'primary',
    plan: 'assistant', review: 'assistant', extract: 'assistant', research: 'assistant', summarize: 'assistant', starter: 'assistant',
});

export const WRITING_TIER_LABELS = {
    direct: '推进', compose: '成篇', revise: '返修', polish: '润色', rewrite: '重写',
    plan: '调度', review: '审稿', extract: '提取', research: '考据', summarize: '摘要', starter: '起稿卡',
};

export function resolveWritingConnection({ settings, writing = settings.writing, kind, explicitConnectionId, stageOverride }) {
    if (!Object.hasOwn(WRITING_TASK_TIERS, kind)) throw new Error('无效的写作环节。');
    return explicitConnectionId || stageOverride || writing?.review?.models?.[kind] || writing?.tiers?.overrides?.[kind]
        || (WRITING_TASK_TIERS[kind] === 'assistant' && writing?.tiers?.assistantConnectionId) || settings.connectionId || '';
}

export function assertValidConnection(connectionId, lookup) {
    let item;
    try { item = connectionId && lookup(connectionId); } catch (error) {
        if (![403, 404, 410].includes(error.status)) throw error;
    }
    if (!item || item.id !== connectionId || item.missing || item.kind !== 'connection'
        || !item.data || !['chat', 'text'].includes(item.data.type ?? 'chat')) {
        throw new ProtocolError('unsupported-connection', '写作连接不可用或无权访问，请重新选择。', 422);
    }
    return item;
}

// Only populate local defaults. Reviewer, step and stage selections stay independent.
export function buildTierPresetPatch({ writing, primaryId, assistantId }) {
    const assistant = writing.tiers?.assistantConnectionId || assistantId;
    const changes = [];
    const overrides = {};
    if (assistant && !writing.tiers?.assistantConnectionId) changes.push('设置辅助连接');
    for (const [kind, tier] of Object.entries(WRITING_TASK_TIERS)) {
        const id = tier === 'assistant' ? assistant : primaryId;
        if (!id || writing.tiers?.overrides?.[kind] || writing.review?.models?.[kind]) continue;
        overrides[kind] = id;
        changes.push(WRITING_TIER_LABELS[kind] + ' → ' + (tier === 'assistant' ? '辅助' : '主力'));
    }
    return { assistantConnectionId: assistant || '', overrides, changes };
}

export function applyTierPreset(writing, patch) {
    const before = structuredClone(writing.tiers);
    const assistantConnectionId = writing.tiers?.assistantConnectionId || patch.assistantConnectionId || '';
    const overrides = { ...writing.tiers?.overrides };
    const changes = assistantConnectionId && !writing.tiers?.assistantConnectionId ? ['设置辅助连接'] : [];
    for (const [kind, id] of Object.entries(patch.overrides)) {
        if (!Object.hasOwn(WRITING_TIER_LABELS, kind) || !id || overrides[kind] || writing.review?.models?.[kind]) continue;
        overrides[kind] = id;
        changes.push(WRITING_TIER_LABELS[kind] + ' → ' + (WRITING_TASK_TIERS[kind] === 'assistant' ? '辅助' : '主力'));
    }
    if (changes.length) writing.tiers = { assistantConnectionId, overrides };
    const applied = writing.tiers;
    return { changes, undo() {
        if (!changes.length || writing.tiers !== applied) return;
        if (before === undefined) delete writing.tiers;
        else writing.tiers = before;
    } };
}
