import { WRITING_MAX_BYTES, WRITING_WARN_BYTES } from '../../shared/conversation/schemas/index.js';
import { isLegacyThread } from '../../shared/conversation/writing-voice.js';

export function timelineOf(writing) {
    return writing.timeline || { id: 'main', name: '主线', branches: [], checkpoints: [] };
}

export function sceneClock(writing) {
    const index = writing.scenes.findIndex(scene => scene.id === writing.activeSceneId);
    for (let i = index; i >= 0; i--) {
        if (writing.scenes[i].worldInfo) return writing.scenes[i].worldInfo;
    }
    if (index === writing.scenes.length - 1 && writing.worldInfo) return writing.worldInfo;
    return { turnIndex: 0, state: {} };
}

export function sceneProgress(scene) {
    return scene.progress || { rotation: 0, location: '', relationships: '', notes: '' };
}

export function writingByteSize(writing) {
    if (!writing) return 0;
    return new Blob([JSON.stringify(writing)]).size;
}

export function writingSizeStatus(writing) {
    const bytes = writingByteSize(writing);
    const mib = bytes / (1024 * 1024);
    return {
        bytes,
        mib,
        warn: bytes >= WRITING_WARN_BYTES,
        overLimit: bytes > WRITING_MAX_BYTES,
    };
}

export function checkWritingSize(writing, previousBytes = 0) {
    const nextBytes = writingByteSize(writing);
    if (nextBytes <= WRITING_MAX_BYTES) return;
    if (previousBytes > WRITING_MAX_BYTES && nextBytes <= previousBytes) return;
    throw new Error('作品将超过 16 MiB，请先减少版本、分支或检查点，再进行此操作。');
}

export function checkSceneSize(writing, scene, updates, worldInfo = writing.worldInfo) {
    const previousBytes = writingByteSize(writing);
    const scenes = writing.scenes.map(item => item === scene ? { ...item, ...updates } : item);
    checkWritingSize({ ...writing, scenes, worldInfo }, previousBytes);
}

const lineFields = new Set(['kind', 'brief', 'scenes', 'activeSceneId', 'review', 'research', 'worldInfo']);
const reservedFields = new Set([
    'version', 'sources', 'timeline', 'id', 'workId', 'conversationId', 'title', 'identity',
    'characterId', 'characterIds', 'groupId', 'worldbookIds', 'persona', 'personaId',
    'model', 'models', 'modelId', 'connection', 'connectionId', 'useWorkspaceConnection',
    'workflow', 'workflows', 'tiers', 'voice', 'taste', '__proto__', 'prototype', 'constructor',
]);

// 旧作品可补齐缺失的普通扩展。身份、模型和自动化配置必须由本地稿决定。
export function keepLegacyExtensions(local, remote) {
    if (local.timeline !== undefined || remote.timeline !== undefined) return;
    for (const [key, value] of Object.entries(remote)) {
        if (lineFields.has(key) || reservedFields.has(key) || Object.hasOwn(local, key)) continue;
        local[key] = structuredClone(value);
    }
}

// 轻快照只在副本中略去场景历史版本，正文和当前稿的版本都不受影响。
function snapshot(writing, { light = false } = {}) {
    const data = Object.fromEntries(Object.entries(writing).filter(([key, value]) => lineFields.has(key) && value !== undefined));
    if (light) {
        data.scenes = data.scenes.map(scene => {
            const copy = { ...scene };
            delete copy.versions;
            return copy;
        });
    }
    return structuredClone(data);
}

function throughScene(writing) {
    const data = snapshot(writing, { light: true });
    const index = data.scenes.findIndex(scene => scene.id === data.activeSceneId);
    data.worldInfo = structuredClone(sceneClock(writing));
    data.scenes.length = index + 1;
    if (data.research) {
        const scenes = new Set(data.scenes.map(scene => scene.id));
        const facts = data.research.facts.filter(item => !item.fromSceneId || scenes.has(item.fromSceneId));
        const ids = new Set(facts.map(item => item.id));
        for (const item of facts) {
            if (item.overrides && !ids.has(item.overrides)) item.overrides = '';
            // 回收场景被截掉后，这条伏笔在新线里尚未回收。原线和旧扩展保持原样。
            if (item.thread?.state === 'resolved' && !isLegacyThread(item.thread) && !scenes.has(item.thread.resolvedSceneId)) {
                item.thread = { state: 'open', resolvedSceneId: '' };
            }
        }
        data.research.facts = facts;
    }
    return data;
}

// 先构造并校验结果，失败时不改变原稿。非活动快照只读，重新启用时再复制。
export function editTimeline(writing, { action, name, selected, id, at, light = false }) {
    const current = timelineOf(writing);
    const { branches, checkpoints } = current;
    const timeline = { ...current };
    const result = { ...writing, timeline };
    const branch = branches.find(item => item.id === selected);
    const point = checkpoints.find(item => item.id === selected && item.branchId === current.id);
    if (['switch', 'delete-branch'].includes(action) && !branch) throw new Error('请先选择分支。');
    if (['restore', 'delete-point'].includes(action) && !point) throw new Error('请先选择当前线的检查点。');
    if (action === 'delete-point') {
        timeline.checkpoints = checkpoints.filter(item => item !== point);
        return result;
    }
    if (action === 'delete-branch') {
        timeline.branches = branches.filter(item => item !== branch);
        timeline.checkpoints = checkpoints.filter(item => item.branchId !== selected);
        return result;
    }
    const previousBytes = writingByteSize(writing);
    if (['checkpoint', 'restore', 'fork'].includes(action)) checkWritingSize(writing);
    if (action === 'rename') {
        if (!name) throw new Error('请填写当前线名称。');
        timeline.name = name;
    } else if (action === 'checkpoint') {
        if (checkpoints.length >= 24) throw new Error('最多保存 24 个检查点，请先删除不再需要的检查点。');
        timeline.checkpoints = [...checkpoints, { id, name, at, branchId: current.id, data: snapshot(writing, { light }) }];
    } else {
        if (action !== 'switch' && branches.length >= 11) throw new Error('最多同时保留 12 条故事线，请先删除不再需要的分支。');
        const target = action === 'switch' ? branch : { id, name };
        const data = action === 'fork' ? throughScene(writing) : snapshot(action === 'restore' ? point.data : branch.data);
        timeline.branches = [
            ...branches.filter(item => item.id !== target.id),
            { id: current.id, name: current.name, at, data: snapshot(writing) },
        ];
        timeline.id = target.id;
        timeline.name = target.name;
        // 目标线缺省的可选字段也要清除，作品级扩展留在原处。
        for (const key of lineFields) delete result[key];
        Object.assign(result, data);
    }
    if (action !== 'switch') checkWritingSize(result, previousBytes);
    return result;
}
