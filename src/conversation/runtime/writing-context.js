import { writingCalibration } from '../../../public/shared/conversation/tokens/writing-calibration.js';
import { createRedactor } from '../providers/core/index.js';
import { redact } from '../traces/index.js';

const MAX_ITEMS = 256;
const MAX_TEXT = 65536;

// IDs can include private names or original entry keys. Only expose their category.
export function blockCategory(id) {
    if (id === 'draft') return 'draft';
    if (id === 'writing:cast') return 'cast';
    if (id === 'writing:voice') return 'voice';
    if (id === 'writing:taste') return 'taste';
    if (id === 'writing:research') return 'research';
    if (id.startsWith('writing:memory:')) return 'memory';
    if (id.startsWith('character:')) return 'character';
    if (id.startsWith('world:')) return 'world';
    return 'instruction';
}
const source = blockCategory;

export function summarizeOmissions(omitted) {
    const budget = { world: 0, memory: 0, other: 0, total: 0 };
    const nonBudget = { duplicateSource: 0, staleSource: 0, other: 0 };
    let muted = 0;
    const reasons = new Map();
    for (const { id, reason } of omitted) {
        if (!reasons.has(id) || reasons.get(id) === 'budget') reasons.set(id, reason);
    }
    for (const [id, reason] of reasons) {
        if (reason === 'budget') {
            const category = source(id);
            budget[category === 'world' || category === 'memory' ? category : 'other']++;
            budget.total++;
        } else if (reason === 'duplicate-source') nonBudget.duplicateSource++;
        else if (reason === 'stale-source') nonBudget.staleSource++;
        else if (reason === 'muted') {
            muted++;
            nonBudget.other++;
        } else nonBudget.other++;
    }
    return { budget, nonBudget, totalUnique: reasons.size, ...(muted > 0 ? { muted } : {}) };
}

/** Freeze a display-only projection of the plan handed to the executor, never the snapshot or wire request. */
export function writingContext(plan, kind, skills, connection, memoryStats, audit = undefined) {
    const scrub = createRedactor(connection);
    const clean = value => redact(scrub(value))
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
        .replace(/\bsk-[\w-]{16,}/g, '[REDACTED]')
        .replace(/\b(?:api[-_]?key|(?:(?:access|refresh)[-_]?)?token|password|secret|authorization|cookie)["']?\s*[:=]\s*[^\r\n]+/gi, '[REDACTED]');
    let truncated = plan.omitted.length > MAX_ITEMS;
    function clip(value, limit) {
        const text = clean(value);
        if (text.length <= limit) return text;
        truncated = true;
        return text.slice(0, limit).toWellFormed();
    }
    const messages = [];
    let remaining = MAX_TEXT;
    for (const [index, message] of plan.messages.entries()) {
        const block = plan.blocks[index];
        const category = source(block.id);
        // Reserve space for the draft and generation instruction even with many world entries.
        const reserved = block.id === 'draft' || block.id === 'runtime:generation-type';
        if (!reserved && (messages.length >= MAX_ITEMS - 2 || !remaining)) {
            truncated = true;
            continue;
        }
        const content = clip(message.content, reserved ? MAX_TEXT : remaining);
        if (!reserved) remaining -= content.length;
        messages.push({ role: message.role, source: category, content, ...(block.clipped ? { clipped: true } : {}) });
    }
    const mappedOmitted = plan.omitted.map(item => ({ source: source(item.id), reason: item.reason }));
    let omitted = mappedOmitted.slice(0, MAX_ITEMS);
    if (mappedOmitted.length > MAX_ITEMS && !omitted.some(item => item.source === 'taste')) {
        const tasteOmission = mappedOmitted.slice(MAX_ITEMS).find(item => item.source === 'taste');
        if (tasteOmission) {
            omitted = [...omitted.slice(0, MAX_ITEMS - 1), tasteOmission];
        }
    }
    const { workingBudget, hardInputBudget, safetyTokens } = plan.budget;
    const auditFields = audit ? {
        ...(typeof audit.planFingerprint === 'string' ? { planFingerprint: audit.planFingerprint } : {}),
        ...(audit.overrides ? {
            overrides: {
                muteCategories: [...(audit.overrides.muteCategories ?? [])],
                slimMode: audit.overrides.slimMode ?? 'none',
                pinMemorySceneIds: [...(audit.overrides.pinMemorySceneIds ?? [])],
            },
        } : {}),
        ...(Array.isArray(audit.pinnedMemorySceneIds) ? { pinnedMemorySceneIds: [...audit.pinnedMemorySceneIds] } : {}),
    } : {};
    return {
        version: 1, kind, mode: plan.mode, messages,
        ...(plan.mode === 'text' ? { prompt: clip(plan.prompt, MAX_TEXT) } : {}),
        skills: skills.map(name => clip(name, 128)), estimatedTokens: plan.estimatedTokens,
        budget: { workingBudget, hardInputBudget, safetyTokens },
        calibration: writingCalibration(plan.tokenCount?.method),
        memoryStats, omittedSummary: summarizeOmissions(plan.omitted),
        omitted,
        truncated,
        ...auditFields,
    };
}
