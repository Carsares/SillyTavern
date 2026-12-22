import { isLegacyWorkflow } from '../../shared/conversation/writing-workflow.js';
import { SCHEMA_VERSION, canonicalJson } from '../../shared/conversation/schemas/index.js';
import { AGENT_API } from '../core/chat-agent-state.js';
import { describeAgentError } from '../core/chat-agent-errors.js';
import { applyWritingSkills, validateWorkflow } from './writing-workflow.js';
import { createWritingTask } from './writing-task.js';

export const writingKinds = new Map([
    ['original', '原创'],
    ['fanfic', '同人'],
    ['short', '短篇'],
    ['interactive', '互动故事'],
    ['continuation', '续写'],
]);

export const searchProviders = new Map([['tavily', 'Tavily'], ['serpapi', 'SerpApi']]);

export function sourceUrl(value) {
    if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\/[^\s/]+\S*$/i.test(value)) return '';
    try {
        const url = new URL(value);
        return !url.username && !url.password ? value : '';
    } catch {
        return '';
    }
}

export function newScene(number) {
    // 局域网 HTTP 页面也应能手写，randomUUID 只在安全上下文提供。
    const id = globalThis.crypto?.randomUUID?.() || `scene-${Date.now().toString(36)}-${number}`;
    return { id, title: `场景 ${number}`, text: '' };
}

export function newWork() {
    const scene = newScene(1);
    return {
        id: '', title: '', connectionId: '', useWorkspaceConnection: false,
        writing: {
            version: 1, kind: 'original', brief: '',
            sources: { characterIds: [], worldbookIds: [] },
            scenes: [scene], activeSceneId: scene.id,
        },
    };
}

function isIdList(values) {
    return Array.isArray(values) && values.every(value => typeof value === 'string' && value);
}

// 聊天只推进世界书时效和变量，保存也不会写这两项。其余设置（含日后新增的）都算作品内容。
// 存成字符串，本地继续编辑或复制草稿都不会改动基线。
function workBaseline({ title, settings }) {
    const rest = { ...settings, worldInfo: { ...settings.worldInfo } };
    delete rest.variables;
    delete rest.worldInfo.turnIndex;
    delete rest.worldInfo.state;
    return canonicalJson({ title, settings: rest });
}

// 只取创作需要的字段，不把会话消息、连接配置或其他设置带回写入请求。
function readWork(conversation, id) {
    const item = conversation?.settings?.writing;
    if (!id || conversation?.id !== id || !Number.isSafeInteger(conversation.contentRevision)
        || typeof conversation.title !== 'string' || item?.version !== 1
        || !writingKinds.has(item.kind) || typeof item.brief !== 'string'
        || !isIdList(item.sources?.characterIds) || !isIdList(item.sources?.worldbookIds)
        || !Array.isArray(item.scenes) || !item.scenes.every(scene => typeof scene?.id === 'string' && scene.id
            && typeof scene.title === 'string' && typeof scene.text === 'string')
        || new Set(item.scenes.map(scene => scene.id)).size !== item.scenes.length
        || !item.scenes.some(scene => scene.id === item.activeSceneId)) {
        throw new Error('作品数据不完整或版本不受支持，请刷新作品列表后重试。');
    }
    const connectionId = conversation.settings.connectionId || '';
    return {
        id, title: conversation.title, contentRevision: conversation.contentRevision,
        writing: item, connectionId, savedConnectionId: connectionId,
        baseline: workBaseline(conversation),
        // 留本地稿会更新冲突基线，旧扩展仍须与本地打开的作品一致。
        ...(isLegacyWorkflow(item.workflow) ? { originalWorkflow: canonicalJson([id, item.workflow]) } : {}),
    };
}

// 演绎时按资源 ID 选人，顺序与作品内的角色编组一致。
function readCharacters({ conversation, resources = [] }) {
    const { characterId, groupId } = conversation.settings;
    const ids = resources.find(item => item.kind === 'group' && item.id === groupId)?.data?.members || [characterId];
    return ids.flatMap(id => {
        const item = resources.find(value => value.kind === 'character' && value.id === id && !value.missing);
        return item ? [{ id, name: item.name }] : [];
    });
}

function creationBody(draft) {
    const { kind, brief, sources, scenes, activeSceneId } = draft.writing;
    return {
        schemaVersion: SCHEMA_VERSION,
        ...(draft.useWritingTiming ? { useWritingTiming: true } : {}),
        title: draft.title,
        characterIds: sources.characterIds,
        worldbookIds: sources.worldbookIds,
        ...(draft.useWorkspaceConnection ? { useWorkspaceConnection: true } : draft.connectionId ? { connectionId: draft.connectionId } : {}),
        writing: { kind, brief, scenes, activeSceneId },
    };
}

function items(value, key) {
    const result = Array.isArray(value) ? value : value?.[key];
    if (!Array.isArray(result)) throw new Error('服务器未返回有效列表，请刷新重试。');
    return result;
}

export function createWritingActions({ apiFetch }) {
    const path = id => `/conversations/${encodeURIComponent(id)}`;
    // 仅 403 会由公共客户端刷新令牌后重发一次。网络中断或超时时结果不明，不自动重发。
    const request = (url, body = undefined) => apiFetch(AGENT_API + url, {
        method: body ? 'POST' : 'GET', body, signal: AbortSignal.timeout(30000),
    });

    async function works() {
        const conversations = items(await request('/conversations'), 'conversations');
        return conversations.filter(item => item?.id && item.settings?.writing?.version === 1).map(item => {
            const { kind, scenes, activeSceneId } = item.settings.writing;
            const scene = Array.isArray(scenes) && scenes.find(value => value?.id === activeSceneId);
            return {
                id: item.id, title: item.title, kind, createdAt: item.createdAt,
                sceneCount: scenes?.length || 0, sceneTitle: scene?.title || '',
            };
        }).reverse();
    }

    async function connections() {
        const resources = items(await request('/resources?kind=connection'), 'resources');
        return resources.filter(item => item?.kind === 'connection' && item.id && ['chat', 'text'].includes(item.data?.type ?? 'chat'))
            .map(({ id, name, revision }) => ({ id, name, revision }));
    }

    async function open(id) {
        const snapshot = await request(path(id));
        return { ...readWork(snapshot?.conversation, id), characters: readCharacters(snapshot) };
    }

    // 新建接口不返回素材资源，首次选人时再读取。
    async function characters(id) {
        return (await open(id)).characters;
    }

    // 只对已保存且未被他处改动的作品发起，提交版本取自刚核对的快照。
    function createTask(draft, spec) {
        const { id, baseline } = draft;
        return createWritingTask({
            request,
            readSnapshot: workId => request(path(workId)),
            isCurrent: conversation => workBaseline(conversation) === baseline,
        }, id, applyWritingSkills(draft, spec));
    }

    async function preview(draft) {
        const result = await request('/workspace/writing/preview', creationBody(draft));
        if (!Array.isArray(result?.characters) || !Array.isArray(result.worldbooks) || !Array.isArray(result.notices)) {
            throw new Error('未收到完整的预检结果，请检查服务状态。');
        }
        return result;
    }

    async function create(draft) {
        const result = await request('/workspace/writing/create', creationBody(draft));
        return { work: readWork(result?.conversation, result?.conversationId), notices: result.notices || [] };
    }

    async function save(draft) {
        const workflow = draft.writing.workflow;
        if (isLegacyWorkflow(workflow)) {
            if (canonicalJson([draft.id, workflow]) !== draft.originalWorkflow) throw new Error('旧流程扩展只能原样保留，请使用新版流程配置。');
        } else if (workflow !== undefined) validateWorkflow(workflow);
        const settings = { writing: draft.writing };
        if (draft.connectionId !== draft.savedConnectionId) settings.connectionId = draft.connectionId || null;
        const write = async expectedContentRevision => {
            const result = await request(`${path(draft.id)}/commands`, {
                schemaVersion: SCHEMA_VERSION, type: 'conversation.configure',
                expectedContentRevision, title: draft.title, settings,
            });
            const saved = readWork(result?.conversation, draft.id);
            if (saved.contentRevision <= expectedContentRevision) throw new Error('没有收到新的作品版本。');
            return saved;
        };
        try {
            return await write(draft.contentRevision);
        } catch (error) {
            if (!writingProblem(error).conflict) throw error;
            // 聊天消息也会推进版本。作品与基线一致时按刚核对的版本重试一次，否则交给作者处理。
            const latest = await open(draft.id).catch(() => null);
            if (!latest || latest.baseline !== draft.baseline) throw error;
            return write(latest.contentRevision);
        }
    }

    // 搜索独立于作品和模型请求，始终只发送作者手填的问题。
    async function searchResearch(provider, question) {
        const query = question.trim();
        if (!query || !searchProviders.has(provider)) throw new Error('请选择来源并填写公开问题。');
        const tavily = provider === 'tavily';
        const data = await apiFetch(`/api/search/${provider}`, {
            method: 'POST', body: { query }, signal: AbortSignal.timeout(30000),
        });
        const results = tavily ? data?.results : data?.organic_results;
        const at = new Date().toISOString();
        const clean = (value, limit) => {
            const text = typeof value === 'string' ? value.trim() : '';
            return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
        };
        return Array.isArray(results) ? results.flatMap(item => {
            const source = clean(item?.title, 512);
            const quote = clean(tavily ? item?.content : item?.snippet, 8000);
            const url = sourceUrl(tavily ? item?.url : item?.link);
            return source || quote ? [{ source, quote, url, at }] : [];
        }) : [];
    }

    async function writeSearchKey(provider, secret) {
        const value = secret.trim();
        if (!value || !searchProviders.has(provider)) throw new Error('请选择来源并填写密钥。');
        const result = await apiFetch('/api/secrets/write', {
            method: 'POST', body: { key: `api_key_${provider}`, value, activate: true }, signal: AbortSignal.timeout(30000),
        });
        if (!result?.id) throw new Error('未收到密钥保存确认。');
    }

    function exportWork({ id, contentRevision }) {
        return request('/workspace/writing/export', {
            schemaVersion: SCHEMA_VERSION, conversationId: id, expectedContentRevision: contentRevision,
        });
    }

    async function importWork(bundle, preview = false) {
        const result = await request('/workspace/writing/import', {
            schemaVersion: SCHEMA_VERSION, bundle, ...(preview ? { preview: true } : {}),
        });
        if (preview) return result;
        return { work: readWork(result?.conversation, result?.conversationId), notices: result.notices || [] };
    }

    return { exportWork, importWork, works, connections, open, characters, preview, create, save, createTask, searchResearch, writeSearchKey };
}

export function writingProblem(error) {
    let problem;
    try { problem = JSON.parse(error.body)?.error; } catch { /* 本地校验错误或网络中断。 */ }
    if (problem?.code === 'invalid-writing-bundle') return { message: problem.message || '作品包格式无效。' };
    if (problem?.code === 'conversation-busy') return { message: 'Agent 正在处理这个作品，请等本轮结束再保存。' };
    if (error.status === 409 && (!problem?.code || problem.code === 'revision-conflict')) {
        return { conflict: true, message: '版本冲突，服务器上的作品已有更新。本地草稿已保留。' };
    }
    if (error.status === 401 || error.status === 403) return { message: '登录状态已失效，请确认当前账号。' };
    if (error.status === 413) return { message: '请求内容过大（HTTP 413）。请先在本地保留完整内容，再精简后重试。' };
    if (error.name === 'TimeoutError') return { message: '等待服务器响应超时。' };
    const detail = problem && describeAgentError({ code: problem.code, details: problem.details });
    if (detail) return { message: detail };
    if (error.status) return { message: `请求失败（HTTP ${error.status}），请检查当前账号和服务状态。` };
    return { message: error instanceof TypeError ? '无法连接服务器，请检查网络后重试。' : error.message };
}
