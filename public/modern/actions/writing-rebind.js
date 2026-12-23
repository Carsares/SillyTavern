import { SCHEMA_VERSION } from '../../shared/conversation/schemas/index.js';

export const sourceKeys = ['characterIds', 'worldbookIds'];
export const maxSources = 32;

/**
 * 换绑预览的请求体，确认时原样重发。
 * mode：frozen 已绑定素材全部沿用作品内快照；selected 只同步 synced 中的素材；
 *       all 全部重新读取，两项 sync 均省略，角色关联的世界书才会一并更新。
 * @param {{ id: string }} work
 * @param {number} contentRevision
 * @param {{ sources: Record<string, string[]>, synced: Record<string, Set<string>>, mode: string, timing: boolean, advanced: boolean, basic?: boolean }} choice
 */
export function rebindBody(work, contentRevision, { sources, synced, mode, timing, advanced, basic = false }) {
    const picked = key => mode === 'selected' ? sources[key].filter(id => synced[key].has(id)) : [];
    return {
        schemaVersion: SCHEMA_VERSION, conversationId: work.id, contentRevision,
        characterIds: [...sources.characterIds], worldbookIds: [...sources.worldbookIds],
        ...(mode === 'all' ? {} : { syncCharacterIds: picked('characterIds'), syncWorldbookIds: picked('worldbookIds') }),
        useWritingTiming: timing,
        ...(advanced ? { useWritingWorldInfo: true } : {}),
        ...(basic ? { basicCharactersOnly: true } : {}),
    };
}

export function moveSource(ids, id, step) {
    const from = ids.indexOf(id);
    const to = from + step;
    if (from < 0 || to < 0 || to >= ids.length) return false;
    ids.splice(to, 0, ...ids.splice(from, 1));
    return true;
}
