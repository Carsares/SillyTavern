import { expandMacros } from '../../../public/shared/conversation/macros/index.js';
import { invariant, requireObject, requireString } from '../../../public/shared/conversation/schemas/index.js';
import { checkWriting, writingCharacters } from '../workspace/validation.js';

const KINDS = ['direct', 'compose', 'review', 'revise', 'polish', 'summarize'];
const FACT_LABELS = {
    canon: '原作', adaptation: '作者改编优先', pending: '待确认（未证实，仅供审稿提出疑点，不能判为硬伤）',
};

function castText(characters, actor, research) {
    const aliases = new Map(research?.aliases.map(item => [item.actorId, item.label]));
    if (actor) {
        // The compiler renders the selected character's own card and binds worldbook macros to it.
        const others = characters.flatMap((item, index) => item === actor ? []
            : [aliases.get(item.id) ?? (research?.strict ? `人物${index + 1}` : item.name)]);
        return [`当前视点：${actor.name}`, ...(others.length ? [`其他人物：${others.join('、')}`] : [])].join('\n');
    }
    return characters.map(({ id, name, data }, index) => {
        const bindings = { char: name, user: '', scenario: data.scenario ?? '', type: 'auxiliary' };
        const fields = [data.description, data.personality, data.scenario].filter(Boolean)
            .map(text => expandMacros(text, { bindings, allowWrites: false }).content);
        const label = aliases.get(id);
        const heading = research ? `人物${index + 1}：${name}${label ? `（公开称呼：${label}）` : ''}` : `人物：${name}`;
        return [heading, ...fields].join('\n');
    }).join('\n\n');
}

function researchText({ research, scenes, activeSceneId }, characters, actor, kind) {
    const order = new Map(scenes.map((scene, index) => [scene.id, index]));
    const current = order.get(activeSceneId);
    // Filter before resolving overrides. A later or private adaptation cannot
    // even suppress the original for a character who has not learned it.
    const facts = research.facts.filter(fact =>
        (!fact.fromSceneId || order.get(fact.fromSceneId) <= current)
        && (fact.kind !== 'pending' || !actor && kind === 'review')
        && (!actor || fact.visibleTo === null || fact.visibleTo.includes(actor.id)));
    const overridden = new Set(facts.map(fact => fact.overrides).filter(Boolean));
    if (actor) {
        // Titles, citations and internal IDs can themselves reveal an identity.
        return ['只按当前视点已知的事实行动，未经告知不得推断其他人物的真实身份。',
            ...facts.filter(fact => !overridden.has(fact.id)).map(fact => `【${FACT_LABELS[fact.kind]}】${fact.text}`)].join('\n');
    }

    const names = new Map(characters.map((card, index) => [card.id, `人物${index + 1}（${card.name}）`]));
    const numbers = new Map(facts.map((fact, index) => [fact.id, index + 1]));
    const lines = [`当前为第${current + 1}场。请按知情范围和首次知情场景区分叙述者与人物所知。来源和引文仅供考据。`,
        '使用公开称呼，除非人物已获知真名。作者改编优先于原作，未获知改编的人物仍按其可见的原作行动。'];
    for (const fact of facts) {
        const { id, text, fromSceneId, visibleTo, source, quote, url } = fact;
        const index = order.get(fromSceneId);
        const since = fromSceneId ? `第${index + 1}场「${scenes[index].title.slice(0, 256)}」起` : '全程';
        const scope = visibleTo === null ? '公开' : visibleTo.map(id => names.get(id)).join('、') || '仅作者和叙述者';
        const target = numbers.get(fact.overrides);
        const status = overridden.has(id) ? '（仅在改编适用范围内被覆盖）' : target ? `（覆盖原作第${target}条）` : '';
        lines.push([`第${numbers.get(id)}条【${FACT_LABELS[fact.kind]}】${status}${text}`, `知情范围：${scope}。首次知情：${since}。`,
            source && `来源：${source}`, quote && `引文：${quote}`, url && `网址：${url}`].filter(Boolean).join('\n'));
    }
    return lines.join('\n');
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

    const { writing, turnTimeoutMs } = snapshot.settings;
    const characters = writing?.research === undefined ? snapshot.resources.filter(item => item.kind === 'character' && !item.missing)
        : writingCharacters(snapshot.settings, id => snapshot.resources.find(item => item.id === id));
    checkWriting(writing, { characters });
    invariant(writing.activeSceneId === task.sceneId, 'revision-conflict', '当前场景已变化，请刷新作品后重试', 409);
    const actor = characters.find(item => item.id === task.actorId);
    invariant(task.actorId === undefined || actor, 'invalid-member', '所选角色不属于当前作品', 422);

    // The account store returns a redacted versioned resource. Only connectionFor resolves its credentials.
    const connectionId = task.connectionId ?? snapshot.settings.connectionId;
    invariant(connectionId, 'connection-required', '请先选择写作连接', 422);
    const connection = snapshot.resources.find(item => item.id === connectionId) ?? store.getResource(connectionId);
    const mode = connection.data.type ?? 'chat';
    invariant(connection.kind === 'connection' && ['chat', 'text'].includes(mode), 'unsupported-connection', '请选择聊天或文本连接', 422);

    const cast = castText(characters, actor, writing.research);
    const block = { layer: 'L1', placement: { type: 'prefix' }, priority: 1, template: false };
    const blocks = cast ? [{ ...block, id: 'writing:cast', content: cast }] : [];
    if (writing.research) blocks.push({ ...block, id: 'writing:research', content: researchText(writing, characters, actor, task.kind) });
    const preset = { id: 'writing-task', kind: 'preset', data: { mode, blocks } };
    const strict = actor && writing.research?.strict;
    const worldbookIds = strict ? [] : snapshot.settings.worldbookIds ?? [];
    const worldInfo = strict ? undefined : snapshot.settings.worldInfo;
    const books = snapshot.resources.filter(item => item.kind === 'worldbook' && worldbookIds.includes(item.id));
    const settings = { connectionId, presetId: preset.id, characterId: actor?.id, worldbookIds, worldInfo, turnTimeoutMs, tools: [], retrieval: false };
    const resources = [connection, preset, ...books, ...(actor ? [actor] : [])];
    return {
        id: snapshot.id, conversationId: snapshot.conversation.id, conversation: { id: snapshot.conversation.id, settings },
        settings, resources, messages: [], summaries: [], folds: [], memories: [],
    };
}
