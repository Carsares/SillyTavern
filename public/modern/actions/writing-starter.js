import { resolveWritingConnection } from '../../shared/conversation/writing-tiers.js';
import { VOICE_QUIRK_MAX_CHARS, countVoiceChars } from '../../shared/conversation/writing-voice.js';
import { writingKinds } from './writing.js';

export const STARTER_PREVIEW_MAX_CHARS = 4000;
export const STARTER_STRICT_BEAT_WARNING = '导演指令会发给当前视点角色，请先删去幕后秘密';
export const STARTER_STRICT_HOOK_REMINDER = '严格视角已开启：采纳开头会写入首场正文，正文对当前视点角色可见，请先删去不应公开的幕后秘密。';
export const STARTER_STRICT_QUIRK_REMINDER = '严格视角已开启：合并到角色语癖的规则会随该角色发给模型，请先核对未夹带幕后秘密。';
export const STARTER_EXCLUDED_ITEMS = Object.freeze([
    '考据', '记忆', '世界书', '声线', '口味标尺', '技能', '其他场景/分支', 'mes_example', '资源 ID 与密钥',
]);
export const STARTER_FIELD_LABELS = Object.freeze({
    description: '描述',
    personality: '性格',
    scenario: '背景',
});

export function sliceCodePoints(text, limit) {
    if (typeof text !== 'string' || limit <= 0) return '';
    return Array.from(text).slice(0, limit).join('');
}

export function truncateStarterField(text, limit = STARTER_PREVIEW_MAX_CHARS) {
    const raw = typeof text === 'string' ? text : '';
    const chars = Array.from(raw);
    if (chars.length <= limit) {
        return { text: raw, totalChars: chars.length, truncated: false };
    }
    return {
        text: chars.slice(0, limit).join(''),
        totalChars: chars.length,
        truncated: true,
    };
}

/**
 * Visibility eligibility for Module 2 One-Click Starter Card (top of Director tab).
 */
export function isStarterCardEligible(work, { sessionImportedGreeting = '' } = {}) {
    if (!work?.id || !work.writing) return false;
    const { scenes = [], activeSceneId, sources, kind } = work.writing;
    const first = scenes[0];
    if (!first || activeSceneId !== first.id) return false;
    const text = typeof first.text === 'string' ? first.text : '';
    return Boolean(
        text.trim() === ''
        || (sessionImportedGreeting && text === sessionImportedGreeting)
        || (work.contentRevision === 0 && scenes.length === 1 && (sources?.characterIds?.length || 0) > 0 && kind !== 'continuation'),
    );
}

export function isStarterCardVisible(work, { sessionImportedGreeting = '', phase = 'idle' } = {}) {
    return isStarterCardEligible(work, { sessionImportedGreeting }) || phase !== 'idle';
}

export function starterBindingKey(work, characters = []) {
    const branchId = work?.writing?.timeline?.id || 'main';
    const sceneId = work?.writing?.scenes?.[0]?.id || '';
    const sourceCharIds = Array.isArray(work?.writing?.sources?.characterIds) ? work.writing.sources.characterIds : [];
    const actorIds = Array.isArray(characters) && characters.length
        ? characters.map(item => item.id)
        : (Array.isArray(work?.characters) ? work.characters.map(item => item.id) : []);
    return JSON.stringify([work?.id || '', branchId, sceneId, sourceCharIds, actorIds]);
}

export function resolveStarterConnectionInfo(work, connections = []) {
    const connectionId = work ? resolveWritingConnection({ settings: work, kind: 'starter' }) : '';
    const found = connectionId ? connections.find(item => item.id === connectionId) : null;
    const valid = Boolean(connectionId && found);
    let tierLabel = '未配置';
    if (work?.writing?.tiers?.overrides?.starter) tierLabel = '辅助档（起稿卡指定）';
    else if (work?.writing?.tiers?.assistantConnectionId) tierLabel = '辅助档';
    else if (work?.connectionId) tierLabel = '主力档（回退）';
    const connectionName = found?.name || (connectionId ? '连接不可用' : '未选择模型连接');
    return { connectionId, valid, connectionName, tierLabel };
}

/**
 * Build the frozen pre-send preview and exact outbound prompt string for `starter`.
 * Pure local computation — ZERO model calls.
 */
export function buildStarterPreview(work, { characters = [], connections = [] } = {}) {
    const writing = work.writing;
    const first = writing.scenes[0] || { id: '', title: '', text: '' };
    const briefPreview = truncateStarterField(writing.brief || '', STARTER_PREVIEW_MAX_CHARS);
    const scenePreview = truncateStarterField(first.text || '', STARTER_PREVIEW_MAX_CHARS);
    const charSummaries = characters.map((char, index) => {
        const desc = typeof char.description === 'string' ? char.description : '';
        const pers = typeof char.personality === 'string' ? char.personality : '';
        const scen = typeof char.scenario === 'string' ? char.scenario : '';
        const snippetSource = (scen || desc || pers).trim();
        const snippetChars = Array.from(snippetSource);
        return {
            ref: `A${index + 1}`,
            id: char.id,
            name: char.name || '未命名角色',
            descriptionChars: Array.from(desc).length,
            personalityChars: Array.from(pers).length,
            scenarioChars: Array.from(scen).length,
            snippet: snippetChars.length > 100 ? `${snippetChars.slice(0, 100).join('')}…` : snippetSource,
        };
    });

    const lines = [
        '请根据以下作品信息与首场状态，生成起稿卡 JSON（hooks、beats、quirks）。',
        `作品标题：${work.title || '未命名作品'}`,
        `作品类型：${writingKinds.get(writing.kind) || writing.kind}`,
        `创作简述：${briefPreview.text || '（未填写）'}${briefPreview.truncated ? '\n（以上简述已按 4000 字上限截断）' : ''}`,
        `首场标题：${first.title || '未命名场景'}`,
        `首场正文：${scenePreview.text || '（当前为空白首场）'}${scenePreview.truncated ? '\n（以上首场正文已按 4000 字上限截断）' : ''}`,
    ];
    if (charSummaries.length) {
        lines.push(`已绑定角色：${charSummaries.map(item => `${item.ref} ${item.name}`).join('、')}`);
    } else {
        lines.push('当前未绑定角色，quirks 请返回空数组 []。');
    }

    const content = lines.join('\n\n');
    const connection = resolveStarterConnectionInfo(work, connections);
    const bindingKey = starterBindingKey(work, characters);

    return {
        workId: work.id,
        branchId: writing.timeline?.id || 'main',
        sceneId: first.id,
        contentRevision: work.contentRevision,
        briefPreview,
        scenePreview,
        characters: charSummaries,
        connection,
        excluded: STARTER_EXCLUDED_ITEMS,
        content,
        bindingKey,
    };
}

export function applyHookToSceneText(currentText, opening, mode = 'replace') {
    const text = typeof currentText === 'string' ? currentText : '';
    const hookText = typeof opening === 'string' ? opening : '';
    if (mode === 'append' && text.trim()) {
        return `${text.trimEnd()}\n\n${hookText}`;
    }
    return hookText;
}

export function applyBeatsToDirective(currentDirective, beats, mode = 'append') {
    const existing = typeof currentDirective === 'string' ? currentDirective : '';
    const joined = (Array.isArray(beats) ? beats : []).map(item => String(item ?? '').trim()).filter(Boolean).join('\n');
    if (!joined) return existing;
    if (mode === 'replace' || !existing.trim()) return joined;
    return `${existing.trimEnd()}\n${joined}`;
}

/**
 * G10: Strict no-truncation quirk merger.
 * Checks exact Unicode code-point length BEFORE applying; rejects items that would exceed
 * VOICE_QUIRK_MAX_CHARS (400) with a clear explanation instead of silently truncating.
 */
export function planQuirkMerge(existingText, rules) {
    const base = typeof existingText === 'string' ? existingText.trim() : '';
    const list = Array.isArray(rules)
        ? rules.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
        : [];
    const baseLen = countVoiceChars(base);
    if (!Number.isFinite(baseLen) || baseLen > VOICE_QUIRK_MAX_CHARS) {
        return {
            ok: false,
            nextText: base,
            added: [],
            skippedDuplicate: [],
            rejected: list.map(rule => ({
                rule,
                reason: `当前角色语癖已超过 ${VOICE_QUIRK_MAX_CHARS} 字上限，无法追加（未截断）。`,
            })),
        };
    }

    let current = base;
    const existingLines = new Set(base ? base.split('\n').map(line => line.trim()).filter(Boolean) : []);
    const added = [];
    const skippedDuplicate = [];
    const rejected = [];

    for (const rule of list) {
        if (existingLines.has(rule)) {
            skippedDuplicate.push(rule);
            continue;
        }
        const candidate = current ? `${current}\n${rule}` : rule;
        const len = countVoiceChars(candidate);
        if (!Number.isFinite(len) || len > VOICE_QUIRK_MAX_CHARS) {
            rejected.push({
                rule,
                reason: `合并后将达 ${Number.isFinite(len) ? len : '超限'} 字，超过 ${VOICE_QUIRK_MAX_CHARS} 字上限，已拒绝且未截断。`,
            });
            continue;
        }
        current = candidate;
        existingLines.add(rule);
        added.push(rule);
    }

    return {
        ok: rejected.length === 0,
        nextText: current,
        added,
        skippedDuplicate,
        rejected,
    };
}
