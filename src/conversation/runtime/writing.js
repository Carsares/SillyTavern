import { expandMacros } from '../../../public/shared/conversation/macros/index.js';
import { invariant, requireObject, requireString } from '../../../public/shared/conversation/schemas/index.js';
import { checkWriting } from '../workspace/validation.js';

const KINDS = ['direct', 'compose', 'review', 'revise', 'polish', 'summarize'];

function castText(characters, actor) {
    if (actor) {
        // The compiler renders the selected character's own card and binds worldbook macros to it.
        const others = characters.filter(item => item !== actor).map(item => item.name);
        return [`当前视点：${actor.name}`, ...(others.length ? [`其他人物：${others.join('、')}`] : [])].join('\n');
    }
    return characters.map(({ name, data }) => {
        const bindings = { char: name, user: '', scenario: data.scenario ?? '', type: 'auxiliary' };
        const fields = [data.description, data.personality, data.scenario].filter(Boolean)
            .map(text => expandMacros(text, { bindings, allowWrites: false }).content);
        return [`人物：${name}`, ...fields].join('\n');
    }).join('\n\n');
}

/** Project only the selected work's model inputs. The caller supplies the manuscript once, as a literal draft. */
export function prepareWritingTask(store, snapshot, request) {
    const task = requireObject(request.writingTask, 'writingTask');
    invariant(request.type === 'auxiliary' && KINDS.includes(task.kind)
        && Object.keys(task).every(key => ['kind', 'sceneId', 'actorId', 'connectionId'].includes(key)), 'invalid-request', '无效的写作任务');
    invariant(request.targetMessageId === undefined && (request.media === undefined || Array.isArray(request.media) && !request.media.length),
        'invalid-request', '写作任务仅接受文本指令');
    requireString(request.content, 'content');
    requireString(task.sceneId, 'writingTask.sceneId', 256);
    if (task.actorId !== undefined) requireString(task.actorId, 'writingTask.actorId', 256);
    if (task.connectionId !== undefined) requireString(task.connectionId, 'writingTask.connectionId', 256);

    const { writing, worldbookIds = [], worldInfo, turnTimeoutMs } = snapshot.settings;
    checkWriting(writing);
    invariant(writing.activeSceneId === task.sceneId, 'revision-conflict', '当前场景已变化，请刷新作品后重试', 409);
    const characters = snapshot.resources.filter(item => item.kind === 'character' && !item.missing);
    const actor = characters.find(item => item.id === task.actorId);
    invariant(task.actorId === undefined || actor, 'invalid-member', '所选角色不属于当前作品', 422);

    // The account store returns a redacted versioned resource. Only connectionFor resolves its credentials.
    const connectionId = task.connectionId ?? snapshot.settings.connectionId;
    invariant(connectionId, 'connection-required', '请先选择写作连接', 422);
    const connection = snapshot.resources.find(item => item.id === connectionId) ?? store.getResource(connectionId);
    const mode = connection.data.type ?? 'chat';
    invariant(connection.kind === 'connection' && ['chat', 'text'].includes(mode), 'unsupported-connection', '请选择聊天或文本连接', 422);

    const cast = castText(characters, actor);
    const blocks = cast ? [{ id: 'writing:cast', layer: 'L1', placement: { type: 'prefix' }, priority: 1, template: false, content: cast }] : [];
    const preset = { id: 'writing-task', kind: 'preset', data: { mode, blocks } };
    const books = snapshot.resources.filter(item => item.kind === 'worldbook' && worldbookIds.includes(item.id));
    const settings = { connectionId, presetId: preset.id, characterId: actor?.id, worldbookIds, worldInfo, turnTimeoutMs, tools: [], retrieval: false };
    const resources = [connection, preset, ...books, ...(actor ? [actor] : [])];
    return {
        id: snapshot.id, conversationId: snapshot.conversation.id, conversation: { id: snapshot.conversation.id, settings },
        settings, resources, messages: [], summaries: [], folds: [], memories: [],
    };
}
