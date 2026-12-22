import { ProtocolError } from '../../../public/shared/conversation/schemas/index.js';
import { validateResource } from '../resources/index.js';
import { sourceIds, text as projectedText } from './projection.js';
import { check, checkWriting, checkWritingTitle, object, writingCharacters } from './validation.js';

const MAX_BYTES = 16 * 1024 * 1024;
const safeId = id => typeof id === 'string' && id.trim() && !['__proto__', 'prototype', 'constructor'].includes(id);
const natural = value => Number.isSafeInteger(value) && value >= 0;

function fields(value, keys, field) {
    check(object(value) && Object.keys(value).every(key => keys.includes(key)), field);
}

function checkText(value, field) {
    check(typeof value === 'string' && projectedText(value, field) === value, field);
}

// Accept only the literal subset produced by the workspace projection. Never interpret
// an imported entry as a raw Tavern card, regex, extension or template program.
function checkBook(data) {
    const field = 'worldbook';
    fields(data, ['entries', 'scanDepth', 'maxRecursion'], field);
    check(natural(data.scanDepth) && natural(data.maxRecursion) && data.maxRecursion <= 32 && data.entries.length <= 2000, field);
    const ids = new Set();
    for (const entry of data.entries) {
        check(object(entry) && safeId(entry.id) && !ids.has(entry.id) && typeof entry.enabled === 'boolean', field);
        ids.add(entry.id);
        checkText(entry.content, field);
        const base = ['id', 'enabled', 'content'];
        if (!entry.enabled) {
            fields(entry, base, field);
            continue;
        }
        const flags = ['constant', 'matchWholeWords', 'recursive', 'caseSensitive'];
        fields(entry, [...base, ...flags, 'keys', 'secondaryKeys', 'secondaryMode', 'probability', 'priority',
            'duration', 'cooldown', 'role', 'placement'], field);
        check(flags.every(key => typeof entry[key] === 'boolean') && ['any', 'none', 'all'].includes(entry.secondaryMode)
            && ['system', 'user', 'assistant'].includes(entry.role) && Number.isFinite(entry.priority)
            && Number.isFinite(entry.probability) && entry.probability >= 0 && entry.probability <= 100, field);
        for (const keys of [entry.keys, entry.secondaryKeys]) {
            check(Array.isArray(keys) && keys.every(key => typeof key === 'string' && key && !/^\/.*\/[a-z]*$/i.test(key)), field);
        }
        const { duration = 1, cooldown = 0, placement } = entry;
        check(natural(duration) && natural(cooldown) && natural(Math.max(1, duration) + cooldown), field);
        const depth = placement?.type === 'depth';
        fields(placement, depth ? ['type', 'depth'] : ['type'], field);
        check(depth ? natural(placement.depth) : placement.type === 'prefix', field);
    }
}

function checkResources(bundle) {
    const ids = new Set();
    for (const kind of ['character', 'worldbook']) {
        const list = bundle[kind + 's'];
        check(Array.isArray(list) && list.length <= 32, kind);
        for (const resource of list) {
            fields(resource, ['id', 'name', 'data'], kind);
            const { id, name, data } = resource;
            check(safeId(id) && id.length <= 256 && !id.includes(':') && !ids.has(id), kind);
            ids.add(id);
            validateResource({ kind, name, data });
            if (kind === 'worldbook') checkBook(data);
            else {
                const keys = ['description', 'personality', 'scenario'];
                fields(data, keys, kind);
                for (const key of keys) checkText(data[key], kind);
            }
        }
    }
}

function lines(writing) {
    const { branches = [], checkpoints = [] } = writing.timeline ?? {};
    return [writing, ...branches.map(item => item.data), ...checkpoints.map(item => item.data)];
}

// Ordinary saves tolerate legacy extensions. Portable copies have a closed schema,
// including historical lines, even when a particular field is currently inactive.
function checkPortable(writing, exporting) {
    fields(writing, ['version', 'kind', 'brief', 'sources', 'scenes', 'activeSceneId', 'worldInfo',
        'research', 'review', 'timeline', 'workflow'], 'writing');
    fields(writing.sources, ['characterIds', 'worldbookIds'], 'writing.sources');
    for (const key of ['characterIds', 'worldbookIds']) {
        const values = writing.sources[key];
        check(Array.isArray(values) && values.length <= 32 && sourceIds(values, key).length === values.length, 'writing.sources');
    }
    const clear = (item, key) => {
        check(exporting || item[key] === '', 'writing.models');
        if (exporting) item[key] = '';
    };
    for (const step of writing.workflow?.steps ?? []) clear(step, 'connectionId');
    for (const line of lines(writing)) {
        const { review, research } = line;
        if (review !== undefined) {
            fields(review, ['checks', 'instructions', 'maxRounds', 'polish', 'models'], 'writing.review');
            const models = ['review', 'revise', 'polish'];
            fields(review.models, models, 'writing.review.models');
            for (const key of models) clear(review.models, key);
        }
        if (research !== undefined) {
            fields(research, ['aliases', 'facts', 'strict', 'publicBrief'], 'writing.research');
            for (const alias of research.aliases) fields(alias, ['actorId', 'label'], 'writing.research.aliases');
            for (const fact of research.facts) fields(fact, ['id', 'kind', 'text', 'source', 'quote', 'url', 'at',
                'fromSceneId', 'visibleTo', 'overrides'], 'writing.research.facts');
        }
        for (const scene of line.scenes) {
            fields(scene, ['id', 'title', 'text', 'worldInfo', 'progress', 'memory', 'versions'], 'writing.scenes');
            for (const version of scene.versions ?? []) fields(version, ['id', 'at', 'label', 'text'], 'writing.scenes.versions');
        }
    }
}

function remap(writing, actors, books) {
    const visibility = item => {
        if (item.visibleTo !== null) item.visibleTo = item.visibleTo.map(id => actors.get(id));
    };
    const clock = info => {
        if (!info) return;
        info.state = Object.fromEntries(Object.entries(info.state).map(([key, value]) => {
            const split = key.indexOf(':');
            const book = books.get(key.slice(0, split));
            check(book && split > 0 && natural(value.bookRevision) && value.bookRevision > 0, 'writing.worldInfo');
            // A stale activation must never become live again on the destination.
            check(!book.sourceRevision || book.sourceRevision === value.bookRevision, 'writing.worldInfo.bookRevision');
            return [book.id + key.slice(split), { ...value, bookRevision: book.revision }];
        }));
    };
    for (const line of lines(writing)) {
        clock(line.worldInfo);
        for (const alias of line.research?.aliases ?? []) alias.actorId = actors.get(alias.actorId);
        for (const fact of line.research?.facts ?? []) visibility(fact);
        for (const scene of line.scenes) {
            clock(scene.worldInfo);
            if (scene.memory) visibility(scene.memory);
        }
    }
}

function validate(bundle, originals) {
    fields(bundle, ['format', 'version', 'title', 'writing', 'characters', 'worldbooks'], 'bundle');
    check(bundle.format === 'modern-writing' && bundle.version === 1, 'bundle.version');
    checkWritingTitle(bundle.title);
    checkResources(bundle);
    const books = originals ?? bundle.worldbooks.map(book => ({ ...book, kind: 'worldbook', revision: 1 }));
    // No lookup of account resources during preview, even for malicious model IDs.
    checkWriting(bundle.writing, { characters: bundle.characters, books, portable: true });
    checkPortable(bundle.writing, Boolean(originals));
    if (originals) {
        remap(bundle.writing, new Map(bundle.characters.map(card => [card.id, card.id])),
            new Map(books.map(book => [book.id, { id: book.id, sourceRevision: book.revision, revision: 1 }])));
    }
    check(Buffer.byteLength(JSON.stringify(bundle)) <= MAX_BYTES, 'bundle.size');
}

export function exportWriting(store, body) {
    fields(body, ['schemaVersion', 'conversationId', 'expectedContentRevision'], 'request');
    check(safeId(body.conversationId) && body.conversationId.length <= 256 && natural(body.expectedContentRevision), 'request');
    const { conversation, settings, resources } = store.getConversation(body.conversationId);
    if (conversation.contentRevision !== body.expectedContentRevision) throw new ProtocolError('revision-conflict', '作品已更新，请刷新后再导出。', 409);
    const lookup = id => resources.find(item => item.id === id);
    const characters = writingCharacters(settings, lookup);
    const books = (settings.worldbookIds ?? []).map(id => {
        const book = lookup(id);
        check(book?.kind === 'worldbook' && !book.missing, 'worldbook');
        return book;
    });
    const snapshot = ({ id, name, data }) => ({ id, name, data });
    const writing = structuredClone(settings.writing);
    const bundle = { format: 'modern-writing', version: 1, title: conversation.title, writing,
        characters: characters.map(snapshot), worldbooks: books.map(snapshot) };
    validate(bundle, books);
    return bundle;
}

export function importWriting(store, body) {
    fields(body, ['schemaVersion', 'bundle', 'preview'], 'request');
    check(body.preview === undefined || typeof body.preview === 'boolean', 'preview');
    const { bundle } = body;
    validate(bundle);
    const { title, writing, characters, worldbooks } = bundle;
    const notices = ['仅新建作品和素材副本，来源文件名仅供参考。请重新选择模型连接。'];
    if (writing.workflow?.skills.length || writing.workflow?.steps.length) notices.push('含自定义技能或流程文本指令，请阅读并确认可信后再导入。');
    if (body.preview) return { title, scenes: writing.scenes.length, characters: characters.length, worldbooks: worldbooks.length, notices };
    const conversation = store.createConversationWithResources(add => {
        const actors = new Map(characters.map(({ id, name, data }) => [id, add({ kind: 'character', name, data }).id]));
        const books = new Map(worldbooks.map(({ id, name, data }) => [id, add({ kind: 'worldbook', name, data })]));
        const members = [...actors.values()];
        const settings = { writing, tools: [], worldbookIds: [...books.values()].map(book => book.id) };
        if (members.length) settings.characterId = members[0];
        if (members.length > 1) settings.groupId = add({ kind: 'group', name: title, data: { members } }).id;
        remap(writing, actors, books);
        return { title, settings };
    });
    return { conversationId: conversation.id, conversation, notices };
}
