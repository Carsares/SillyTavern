import { isLegacyWorkflow } from '../../shared/conversation/writing-workflow.js';
import { SCHEMA_VERSION, canonicalJson, hasMissingStarterResource, starterResourceRevisions } from '../../shared/conversation/schemas/index.js';
import { AGENT_API } from '../core/chat-agent-state.js';
import { describeAgentError } from '../core/chat-agent-errors.js';
import { applyWritingSkills, validateWorkflow } from './writing-workflow.js';
import { createWritingTask, describeTurnError } from './writing-task.js';
import { rebindBody } from './writing-rebind.js';
import { createExtractActions } from './writing-extract.js';

export const writingKinds = new Map([
    ['original', '原创'],
    ['fanfic', '同人'],
    ['short', '短篇'],
    ['interactive', '互动故事'],
    ['continuation', '续写'],
]);

export const searchProviders = new Map([
    ['tavily', 'Tavily'],
    ['serpapi', 'SerpApi'],
    ['wiki', '公开百科（免密钥）'],
]);

export const keyedSearchProviders = new Set(['tavily', 'serpapi']);

export const wikiLanguages = new Map([
    ['zh', '中文'],
    ['en', '英文'],
]);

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
        // 素材换绑或同步都会换用新的资源标识，旧稿里的角色引用随之失效。
        binding: canonicalJson([item.sources, conversation.settings.characterId ?? '', conversation.settings.groupId ?? '', conversation.settings.worldbookIds ?? []]),
        // 留本地稿会更新冲突基线，旧扩展仍须与本地打开的作品一致。
        ...(isLegacyWorkflow(item.workflow) ? { originalWorkflow: canonicalJson([id, item.workflow]) } : {}),
    };
}

// 演绎时按资源 ID 选人，顺序与作品内的角色编组一致。
function readCharacters({ conversation, resources = [] }) {
    const { characterId, groupId } = conversation.settings;
    const ids = resources.find(item => item.kind === 'group' && item.id === groupId)?.data?.members || [characterId];
    if (!Array.isArray(ids)) return [];
    return ids.flatMap(id => {
        const item = resources.find(value => value.kind === 'character' && value.id === id && !value.missing);
        return item ? [{ id, name: item.name }] : [];
    });
}

function characterBindings({ conversation, resources = [] }) {
    const { characterId, groupId, writing } = conversation.settings;
    const names = writing.sources.characterIds;
    if (!isIdList(names) || names.some(name => !name.trim()) || new Set(names).size !== names.length) return null;
    let ids = [characterId];
    if (groupId) {
        const group = resources.find(item => item.kind === 'group' && item.id === groupId);
        if (!group || group.missing || group.revision !== 1) return null;
        ids = group.data?.members;
    }
    if (!isIdList(ids) || ids.length !== names.length) return null;
    const present = new Set(resources.filter(item => item.kind === 'character' && !item.missing).map(item => item.id));
    if (!ids.every(id => present.has(id))) return null;
    return new Map(names.map((name, index) => [name, ids[index]]));
}

function creationBody(draft) {
    const { kind, brief, sources, scenes, activeSceneId } = draft.writing;
    return {
        schemaVersion: SCHEMA_VERSION,
        ...(draft.useWritingTiming ? { useWritingTiming: true } : {}),
        ...(draft.useWritingWorldInfo ? { useWritingWorldInfo: true } : {}),
        ...(draft.basicCharactersOnly ? { basicCharactersOnly: true } : {}),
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
        const conversations = items(await request('/conversations?view=summary'), 'conversations');
        return conversations.flatMap(item => {
            if (!item?.id) return [];
            if (item.writingVersion === 1) {
                return [{
                    id: item.id,
                    title: item.title,
                    kind: item.writingKind,
                    createdAt: item.createdAt,
                    sceneCount: Number(item.sceneCount) || 0,
                    sceneTitle: item.activeSceneTitle || '',
                    bytes: Number(item.writingBytes) || 0,
                }];
            }
            if (item.writing?.version === 1) {
                return [{
                    id: item.id,
                    title: item.title,
                    kind: item.writing.kind,
                    createdAt: item.createdAt,
                    sceneCount: Number(item.writing.sceneCount) || 0,
                    sceneTitle: item.writing.activeSceneTitle || '',
                    bytes: Number(item.writing.bytes) || 0,
                }];
            }
            if (item.settings?.writing?.version === 1) {
                const { kind, scenes, activeSceneId } = item.settings.writing;
                const scene = Array.isArray(scenes) && scenes.find(value => value?.id === activeSceneId);
                return [{
                    id: item.id, title: item.title, kind, createdAt: item.createdAt,
                    sceneCount: scenes?.length || 0, sceneTitle: scene?.title || '',
                }];
            }
            return [];
        }).reverse();
    }

    async function connections() {
        const resources = items(await request('/resources?kind=connection'), 'resources');
        return resources.filter(item => item?.kind === 'connection' && item.id && ['chat', 'text'].includes(item.data?.type ?? 'chat'))
            .map(({ id, name, revision }) => ({ id, name, revision }));
    }

    async function open(id) {
        const snapshot = await request(path(id));
        const work = readWork(snapshot?.conversation, id);
        const books = snapshot.conversation.settings.worldbookIds || [];
        return {
            ...work, characters: readCharacters(snapshot), reliableCharacterBindings: characterBindings(snapshot),
            useWritingWorldInfo: (snapshot.resources || []).some(item => item.data?.tavern === true && books.includes(item.id)),
        };
    }

    // 新建接口不返回素材资源，首次选人时再读取。
    async function characters(id) {
        return (await open(id)).characters;
    }

    // 供起稿卡发送前预览只读拉取已保存作品与绑定角色卡基础字段，不触发模型调用。
    async function starterSnapshot(id) {
        const snapshot = await request(path(id));
        const work = readWork(snapshot?.conversation, id);
        const { characterId, groupId } = snapshot.conversation.settings;
        const resources = snapshot.resources || [];
        const group = groupId
            ? resources.find(item => item.kind === 'group' && item.id === groupId && !item.missing)
            : null;
        const ids = groupId ? group?.data?.members : (characterId ? [characterId] : []);
        const chars = (Array.isArray(ids) ? ids : []).flatMap(charId => {
            const item = resources.find(value => value.kind === 'character' && value.id === charId && !value.missing);
            if (!item) return [];
            const data = item.data || {};
            return [{
                id: item.id,
                name: item.name,
                revision: item.revision,
                description: typeof data.description === 'string' ? data.description : '',
                personality: typeof data.personality === 'string' ? data.personality : '',
                scenario: typeof data.scenario === 'string' ? data.scenario : '',
            }];
        });
        const resourceRevisions = starterResourceRevisions(snapshot.conversation.settings, resources);
        const hasMissingResources = hasMissingStarterResource(snapshot.conversation.settings, resources);
        return { work, characters: chars, resourceRevisions, hasMissingResources };
    }

    // 只对已保存且未被他处改动的作品发起，提交版本取自刚核对的快照。
    function createTask(draft, spec, frozen) {
        const { id, baseline } = draft;
        if (frozen) {
            const connectionId = spec.connectionId || frozen.resolvedConnections[spec.kind];
            const connectionRevision = frozen.connectionRevision[connectionId];
            const resourceRevisions = spec.kind === 'starter'
                ? (spec.resourceRevisions ?? frozen.resourceRevisions)
                : spec.resourceRevisions;
            spec = { ...spec, connectionId, connectionRevision,
                ...(resourceRevisions !== undefined ? { resourceRevisions } : {}),
                invalidConnection: !connectionId || !Object.hasOwn(frozen.connectionRevision, connectionId) };
        }
        return createWritingTask({
            request,
            readSnapshot: workId => request(path(workId)),
            isCurrent: conversation => workBaseline(conversation) === baseline && (!frozen ||
                frozen.workId === id && frozen.sceneId === spec.sceneId && frozen.contentRevision === conversation.contentRevision)
                && (!spec.validateBeforeSend || spec.validateBeforeSend()),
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
        const work = readWork(result?.conversation, result?.conversationId);
        return { work: { ...work, useWritingWorldInfo: Boolean(draft.useWritingWorldInfo) }, notices: result.notices || [] };
    }

    // 聊天消息也会推进版本。作品与基线一致时按刚核对的版本重试一次，否则交给作者处理。
    async function sendCurrent(draft, send) {
        try {
            return await send(draft.contentRevision);
        } catch (error) {
            if (!writingProblem(error).conflict) throw error;
            const latest = await open(draft.id).catch(() => null);
            if (!latest || latest.baseline !== draft.baseline) throw error;
            return send(latest.contentRevision);
        }
    }

    function previewRebind(draft, choice) {
        return sendCurrent(draft, async contentRevision => {
            const body = rebindBody(draft, contentRevision, choice);
            const result = await request('/workspace/writing/rebind', { ...body, preview: true });
            if (typeof result?.token !== 'string' || !['characters', 'worldbooks', 'notices', 'changes'].every(key => Array.isArray(result[key]))) {
                throw new Error('未收到完整的换绑预览，请检查服务状态。');
            }
            return { ...result, body };
        });
    }

    async function confirmRebind({ body, token }) {
        const result = await request('/workspace/writing/rebind', { ...body, preview: false, token });
        const work = readWork(result?.conversation, body.conversationId);
        if (work.contentRevision <= body.contentRevision) throw new Error('没有收到新的作品版本。');
        // 换绑已经生效。补读人物组失败时，各面板会在打开时重试。
        const latest = await open(work.id).catch(() => null);
        return { work: latest || { ...work, useWritingWorldInfo: Boolean(body.useWritingWorldInfo) }, notices: result.notices || [] };
    }

    async function previewContext(id, { expectedContentRevision = undefined, content = '', writingTask } = {}) {
        const body = {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            content,
            writingTask,
            ...(expectedContentRevision !== undefined ? { expectedContentRevision } : {}),
        };
        return request(`${path(id)}/writing-preview-context`, body);
    }

    async function contexts(id, before = undefined) {
        const query = before === undefined ? '' : `&before=${encodeURIComponent(before)}`;
        const result = await request(`${path(id)}/writing-contexts?limit=30${query}`);
        const list = items(result, 'items').filter(item => typeof item?.turnId === 'string' && item.turnId);
        return { items: list, nextBefore: Number.isSafeInteger(result.nextBefore) ? result.nextBefore : null };
    }

    async function context(id, turnId) {
        const turn = await request(`/turns/${encodeURIComponent(turnId)}`);
        const value = turn?.writingContext;
        if (turn?.id !== turnId || turn.conversationId !== id || value?.version !== 1 || !['messages', 'skills', 'omitted'].every(key => Array.isArray(value[key]))
            || !value.messages.every(item => typeof item?.content === 'string')) {
            throw new Error('这条记录不完整或不属于当前作品，请刷新后重试。');
        }
        return value;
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
        return sendCurrent(draft, write);
    }

    // 搜索独立于作品和模型请求，始终只发送作者手填的问题。
    async function searchResearch(provider, question, { lang = 'zh', signal = undefined } = {}) {
        const query = String(question ?? '').trim();
        if (!query || !searchProviders.has(provider)) throw new Error('请选择来源并填写公开问题。');
        const isWiki = provider === 'wiki';
        if (isWiki && !wikiLanguages.has(lang)) throw new Error('请选择有效的百科语言。');
        const tavily = provider === 'tavily';
        const timeoutSignal = AbortSignal.timeout(30000);
        const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const body = isWiki ? { query, lang } : { query };
        const data = await apiFetch(`/api/search/${provider}`, {
            method: 'POST', body, signal: requestSignal,
        });
        const results = isWiki || tavily ? data?.results : data?.organic_results;
        const at = new Date().toISOString();
        const clean = (value, limit) => {
            const text = typeof value === 'string' ? value.trim() : '';
            return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
        };
        return Array.isArray(results) ? results.flatMap(item => {
            const source = clean(item?.title, 512);
            const quote = clean(isWiki ? item?.snippet : tavily ? item?.content : item?.snippet, 8000);
            const url = sourceUrl(isWiki || tavily ? item?.url : item?.link);
            return source || quote ? [{ source, quote, url, at }] : [];
        }) : [];
    }

    async function writeSearchKey(provider, secret) {
        if (!keyedSearchProviders.has(provider)) throw new Error('该搜索来源无需配置密钥。');
        const value = String(secret ?? '').trim();
        if (!value) throw new Error('请选择来源并填写密钥。');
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
        const work = readWork(result?.conversation, result?.conversationId);
        const advanced = Array.isArray(bundle.worldbooks) && bundle.worldbooks.some(book => book?.data?.tavern === true);
        return { work: { ...work, useWritingWorldInfo: advanced }, notices: result.notices || [] };
    }

    return {
        ...createExtractActions({ apiFetch }),
        apiFetch,
        previewContext,
        previewRebind, confirmRebind, contexts, context, exportWork, importWork, works, connections, open, characters, starterSnapshot, preview, create, save, createTask, searchResearch, writeSearchKey,
    };
}

// 创作页可以开启高级世界书和步数计时，提示要指向这里能做的操作。
// 服务端不区分「开关未开」和「开了但数值无效」，两种处理都要写明。规则对应 workspace/projection.js 和 world-info。
const needsAdvanced = '请先勾选「启用酒馆高级世界书」。已勾选时，';
const timingHint = '世界书条目含持续或冷却设置。请勾选「按采纳步数计时」。已勾选时，请检查数值是否为非负整数、是否过大或重复设置不一致，也可在素材副本中关闭';
const cardMatchHint = `世界书条目会额外扫描角色描述、性格或场景。${needsAdvanced}请检查该选项是否为开或关`;
const noCardMatchHint = '创作不扫描用户人设、创作者备注和角色深度提示。请在素材副本中关闭该选项，改用角色描述、性格或场景匹配，或在原聊天中使用';
const recursionHint = `世界书条目设置了递归限制。${needsAdvanced}请检查该选项是否为开或关`;
const worldbookHints = {
    sticky: timingHint, duration: timingHint, cooldown: timingHint,
    delay: '世界书条目含延迟设置。请同时勾选「按采纳步数计时」和「启用酒馆高级世界书」。均已勾选时，请检查数值是否为非负整数或重复设置不一致，也可在素材副本中关闭',
    'keys.regex': '世界书的正则关键词无效或过于复杂。请简化正则，或改用普通关键词。最多 256 个不同的正则，每个不超过 256 个字符，不支持环视、反向引用和重复分组',
    keys: `世界书关键词含正则、空白项或数量过多。使用正则时，${needsAdvanced}请删除空关键词和关键词中的宏，每条最多 256 个关键词、每个不超过 1024 个字符，仍失败时减少关键词、扫描深度或递归层数`,
    use_regex: `世界书使用了正则关键词。${needsAdvanced}请检查正则开关是否为开或关。也可在素材副本中关闭正则，改用普通关键词`,
    group: `世界书条目使用了分组。${needsAdvanced}一个条目可属于多个分组，请用英文逗号分隔，删除空组名和重复组名，最多 32 个，总长不超过 256 个字符`,
    groupWeight: '世界书条目的分组权重无效。请改为 1 到 10000 的整数',
    groupOverride: '世界书条目的分组优先设置无效。请在素材副本中重新选择开或关',
    useGroupScoring: `世界书条目使用了分组评分。${needsAdvanced}请检查该选项是否为开或关`,
    characterFilter: `世界书条目设置了角色过滤。${needsAdvanced}请填写角色卡文件名，不带路径和 .png，最多 256 个，并删除空项和互相冲突的过滤设置`,
    'characterFilter.tags': '世界书条目按角色标签过滤，作品无法读取酒馆的角色标签。请在素材副本中清空标签，改填角色卡文件名（不带 .png），或在原聊天中使用',
    triggers: `世界书条目限定了生成类型。${needsAdvanced}请只保留不重复的 normal、continue、regenerate 或 quiet。swipe（换回复）和 impersonate（代用户发言）请在原聊天中使用`,
    matchCharacterDescription: cardMatchHint, matchCharacterPersonality: cardMatchHint, matchScenario: cardMatchHint,
    matchPersonaDescription: noCardMatchHint, matchCreatorNotes: noCardMatchHint, matchCharacterDepthPrompt: noCardMatchHint,
    vectorized: '创作不支持向量激活。请在素材副本中关闭，改用关键词或常驻，或在原聊天中使用',
    automationId: '创作不执行世界书自动化脚本。请在素材副本中清空自动化 ID，或在原聊天中使用',
    outletName: '创作不支持自定义出口。请在素材副本中清空出口名称，改用角色前、角色后或指定深度，或在原聊天中使用',
    ignoreBudget: '创作不支持免预算插入。请在素材副本中关闭「忽略预算」，或在原聊天中使用',
    excludeRecursion: recursionHint, preventRecursion: recursionHint,
    delayUntilRecursion: `世界书条目设置了递归延迟。${needsAdvanced}请开启递归扫描、关闭该条目的「排除递归」，并检查延迟层级是否为非负整数，也可取消递归延迟`,
    scanDepth: `世界书条目单独设置了扫描深度。${needsAdvanced}请改为非负整数，也可清空后沿用全局深度`,
    depth: '世界书条目的插入深度无效。请改为非负整数，或改用角色前、角色后',
    position: '世界书条目的插入位置不受支持。请在素材副本中改为角色前、角色后或指定深度，其他位置请在原聊天中使用',
    secondaryLogic: `世界书次要关键词使用了「非全部」等逻辑。${needsAdvanced}请重新选择次要关键词逻辑`,
    decorators: '世界书条目开头的 @@ 指令不受支持。请只保留单行 @@activate 或 @@dont_activate，或改用常驻、停用开关',
    extensions: '世界书条目有重复命名的设置。请在素材副本中只保留一套字段',
    'content.macros': '世界书内容含不支持的宏，或单条超过 10 万字符。宏仅支持 {{char}}、{{user}}、{{scenario}} 和 {{type}}，请将其他宏改成普通文本或精简内容',
    probability: '世界书条目的触发概率无效。请改为 0 到 100 的数字',
    order: '世界书条目的顺序无效。请改为数字',
    role: '世界书条目的消息角色无效。请改为系统、用户或助手',
    id: '世界书条目编号无效。请在素材副本中为条目改用不超过 256 个字符的普通编号',
};
const worldSettingHints = {
    world_info_min_activations: '创作不为凑足激活数扩大扫描。请在世界书全局设置中将最少激活数改为 0，或在原聊天中使用',
    world_info_use_group_scoring: '世界书全局设置开启了分组评分。请勾选「启用酒馆高级世界书」，或关闭全局分组评分',
    world_info_depth: '世界书扫描深度无效。请在全局设置或该世界书中改为非负整数',
    world_info_recursive: '世界书递归扫描设置无效。请在全局设置或该世界书中重新选择开或关',
    world_info_max_recursion_steps: '世界书最大递归步数无效。请在全局设置中改为 0 到 33 的整数',
};
const basicOption = '勾选「只取角色基础资料」';
const cardHints = {
    extensions: `角色卡扩展设置的格式无效。请${basicOption}跳过，或修正角色卡`,
    'extensions.regex_scripts': `创作不执行角色卡正则脚本。请${basicOption}跳过，或在角色卡副本中停用全部脚本并改选该副本，也可在原聊天中使用原卡`,
    depth_prompt: `创作不插入角色深度提示。请${basicOption}跳过，或在角色卡副本中清空、转写到角色描述后改选该副本，也可在原聊天中使用原卡`,
    character_book: `角色卡内嵌世界书的格式无效。请${basicOption}跳过，或修正角色卡，也可关闭「启用酒馆高级世界书」`,
    'character_book.name': `角色卡内嵌世界书的名称无效。请${basicOption}跳过，或改为不含斜杠、不超过 256 个字符的名称，也可关闭「启用酒馆高级世界书」`,
};

function worldbookHint(field) {
    const [, scope, name] = /^(worldbook(?:\.entry)?|world_info_settings|character)\.(.+)$/.exec(field) || [];
    const hints = { world_info_settings: worldSettingHints, character: cardHints }[scope] || worldbookHints;
    if (name && Object.hasOwn(hints, name)) return hints[name];
    if (/^worldbook\.entry(\.\w+)?$/.test(field)) return '世界书条目设置无效。请在素材副本中检查条目格式、编号和各项开关，修正后重试，或在原聊天中使用';
    return '';
}

export function writingProblem(error) {
    let problem;
    try { problem = JSON.parse(error.body)?.error; } catch { /* 本地校验错误或网络中断。 */ }
    if (error?.code === 'plan-fingerprint-mismatch' || problem?.code === 'plan-fingerprint-mismatch') {
        return { code: 'plan-fingerprint-mismatch', message: '发送前上下文已变化，已刷新预检，请确认后再发送。' };
    }
    if (problem?.code === 'invalid-writing-bundle') return { message: problem.message || '作品包格式无效。' };
    if (problem?.code === 'writing-size-limit') return { message: problem.message || '作品体积超过 16 MiB 上限，请先清理冗余版本、分支或检查点后再保存。' };
    if (problem?.code === 'conversation-busy') return { message: 'Agent 正在处理这个作品，请等本轮结束再保存。' };
    if (error.status === 409 && (!problem?.code || problem.code === 'revision-conflict')) {
        return { conflict: true, message: '版本冲突，服务器上的作品已有更新。本地草稿已保留。' };
    }
    if (error.status === 401 || error.status === 403) return { message: '登录状态已失效，请确认当前账号。' };
    if (error.status === 413) return { message: '请求内容过大（HTTP 413）。请先在本地保留完整内容，再精简后重试。' };
    if (error.name === 'TimeoutError') return { message: '等待服务器响应超时。' };
    const fields = Array.isArray(problem?.details?.fields) ? problem.details.fields.filter(field => typeof field === 'string') : [];
    const hints = fields.map(worldbookHint);
    // 服务端不说明出错的书由谁带入，关联书和内嵌书可以跳过，手选的书不行。
    const linked = `若该书由角色卡关联或内嵌，也可${basicOption}跳过，手选的书仍需可用。`;
    if (hints.length && hints.every(Boolean)) {
        const message = hints.map((hint, index) => `${hint}（${fields[index]}）`).join('；') + '。';
        return { message: message + (fields.some(field => field.startsWith('worldbook.')) ? linked : '') };
    }
    if (problem?.code && (problem.code.startsWith('provider-') || problem.code === 'turn-timeout')) {
        return { message: describeTurnError(problem) };
    }
    const detail = problem && describeAgentError({ code: problem.code, details: problem.details });
    if (detail) return { message: problem.code === 'workspace-resource-unavailable' && fields.includes('worldbookIds') ? `${detail}。${linked}` : detail };
    if (/[\u4e00-\u9fff]/.test(problem?.message)) return { message: problem.message };
    if (error.status) return { message: `请求失败（HTTP ${error.status}），请检查当前账号和服务状态。` };
    return { message: error instanceof TypeError ? '无法连接服务器，请检查网络后重试。' : error.message };
}
