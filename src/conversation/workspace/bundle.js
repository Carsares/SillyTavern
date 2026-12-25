import { portableWorkflow, normalizeWorkflow } from '../../../public/shared/conversation/writing-workflow.js';
import { portableVoice } from '../../../public/shared/conversation/writing-voice.js';
import { portableTaste, tasteError } from '../../../public/shared/conversation/writing-taste.js';
import { ProtocolError, WRITING_MAX_BYTES } from '../../../public/shared/conversation/schemas/index.js';
import { validateResource } from '../resources/index.js';
import { CARD_MATCH_FIELDS } from '../../../public/shared/conversation/world-info/index.js';
import { checkTavernBooks, sourceIds, text as projectedText, writingFilenames } from './projection.js';
import { check, checkWriting, checkWritingTitle, object, writingCharacters } from './validation.js';

const MAX_BYTES = WRITING_MAX_BYTES;
const safeId = id => typeof id === 'string' && id.trim() && !['__proto__', 'prototype', 'constructor'].includes(id);
const factFields = ['id', 'kind', 'category', 'text', 'source', 'quote', 'url', 'at', 'fromSceneId', 'visibleTo', 'overrides', 'thread', 'retired'];
const sceneFields = ['id', 'title', 'text', 'worldInfo', 'progress', 'memory', 'versions', 'publicProjections', 'chapterTitle'];
const natural = value => Number.isSafeInteger(value) && value >= 0;

function fields(value, keys, field) {
    check(object(value) && Object.keys(value).every(key => keys.includes(key)), field);
}

function checkText(value, field) {
    check(typeof value === 'string' && projectedText(value, field) === value, field);
}

// Only projected fields are portable. Raw cards, extensions and script rules never
// cross this boundary. Advanced books also pass through the bounded matcher below.
function checkBook(data) {
    const field = 'worldbook';
    fields(data, ['entries', 'scanDepth', 'maxRecursion', 'tavern'], field);
    check(data.tavern === undefined || data.tavern === true, 'worldbook.tavern');
    const advanced = data.tavern ? ['delay', 'scanDepth', 'excludeRecursion', 'preventRecursion',
        'delayUntilRecursion', 'group', 'groupOverride', 'groupWeight', 'useGroupScoring',
        'characterFilter', 'triggers', ...Object.keys(CARD_MATCH_FIELDS)] : [];
    check(natural(data.scanDepth) && natural(data.maxRecursion) && data.maxRecursion <= 32 && data.entries.length <= 2000, field);
    const ids = new Set();
    for (const entry of data.entries) {
        check(object(entry) && safeId(entry.id) && !ids.has(entry.id) && typeof entry.enabled === 'boolean', field);
        check(!data.tavern || entry.id.length <= 256, 'worldbook.entry.id');
        ids.add(entry.id);
        checkText(entry.content, field);
        const base = ['id', 'enabled', 'content'];
        if (!entry.enabled) {
            fields(entry, base, field);
            continue;
        }
        const flags = ['constant', 'matchWholeWords', 'recursive', 'caseSensitive'];
        fields(entry, [...base, ...flags, ...advanced, 'keys', 'secondaryKeys', 'secondaryMode', 'probability', 'priority',
            'duration', 'cooldown', 'role', 'placement'], field);
        check(flags.every(key => typeof entry[key] === 'boolean') && (['any', 'none', 'all'].includes(entry.secondaryMode) || data.tavern && entry.secondaryMode === 'notAll')
            && ['system', 'user', 'assistant'].includes(entry.role) && Number.isFinite(entry.priority)
            && Number.isFinite(entry.probability) && entry.probability >= 0 && entry.probability <= 100, field);
        for (const keys of [entry.keys, entry.secondaryKeys]) {
            check(Array.isArray(keys) && keys.every(key => typeof key === 'string' && key && (data.tavern || !/^\/.*\/[a-z]*$/i.test(key))), field);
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
    return [writing, ...branches.map(item => item?.data), ...checkpoints.map(item => item?.data)];
}

// Ordinary saves tolerate legacy extensions. Portable copies have a closed schema,
// including historical lines, even when a particular field is currently inactive.
function checkPortable(writing, exporting, books) {
    fields(writing, ['version', 'kind', 'brief', 'sources', 'scenes', 'activeSceneId', 'worldInfo',
        'research', 'review', 'timeline', 'workflow', 'voice', 'taste'], 'writing');
    if (writing.voice !== undefined) {
        const { voice } = writing;
        fields(voice, ['anchor', 'quirks', 'allow'], 'writing.voice');
        fields(voice.anchor, ['text', 'public'], 'writing.voice.anchor');
        for (const quirk of voice.quirks) fields(quirk, ['actorId', 'text'], 'writing.voice.quirks');
        check(voice.allow.every(item => typeof item === 'string'), 'writing.voice.allow');
    }
    if (writing.taste !== undefined) {
        check(!tasteError(writing.taste), 'writing.taste');
    }
    fields(writing.sources, ['characterIds', 'worldbookIds'], 'writing.sources');
    for (const key of ['characterIds', 'worldbookIds']) {
        const values = writing.sources[key];
        check(Array.isArray(values) && values.length <= 32 && sourceIds(values, key).length === values.length, 'writing.sources');
    }
    const delays = new Map();
    for (const book of books) {
        if (!book.data.tavern) continue;
        for (const entry of book.data.entries) if (entry.delay) delays.set(book.id + ':' + entry.id, entry.delay);
    }
    const checkDelay = clock => {
        if (!clock || !delays.size) return;
        for (const [key, timing] of Object.entries(clock.state)) check(timing.activatedTurn >= (delays.get(key) ?? 0), 'worldbook.entry.delay');
    };
    for (const line of lines(writing)) {
        checkDelay(line.worldInfo);
        const { review, research } = line;
        if (review !== undefined) {
            fields(review, ['checks', 'instructions', 'maxRounds', 'polish', 'models', 'reviewers'], 'writing.review');
            for (const reviewer of review.reviewers ?? []) {
                fields(reviewer, ['name', 'instructions', 'checks', 'connectionId', 'when'], 'writing.review.reviewers');
                check(exporting || reviewer.connectionId === '', 'writing.models');
            }
            const models = ['review', 'revise', 'polish'];
            fields(review.models, models, 'writing.review.models');
            for (const key of models) check(exporting || review.models[key] === '', 'writing.models');
        }
        if (research !== undefined) {
            fields(research, ['aliases', 'facts', 'strict', 'publicBrief'], 'writing.research');
            for (const alias of research.aliases) fields(alias, ['actorId', 'label'], 'writing.research.aliases');
            for (const fact of research.facts) {
                fields(fact, factFields, 'writing.research.facts');
                if (fact.thread !== undefined) fields(fact.thread, ['state', 'resolvedSceneId'], 'writing.research.facts.thread');
            }
        }
        for (const scene of line.scenes) {
            checkDelay(scene.worldInfo);
            fields(scene, sceneFields, 'writing.scenes');
            for (const version of scene.versions ?? []) fields(version, ['id', 'at', 'label', 'text'], 'writing.scenes.versions');
            for (const projection of scene.publicProjections ?? []) fields(projection, ['actorId', 'text', 'publicText'], 'writing.scenes.publicProjections');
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
    // A quirk is an instruction about one actor. Dropping or guessing its target would change the work silently.
    for (const quirk of writing.voice?.quirks ?? []) {
        check(actors.has(quirk.actorId), 'writing.voice.quirks.actorId');
        quirk.actorId = actors.get(quirk.actorId);
    }
    for (const line of lines(writing)) {
        clock(line.worldInfo);
        for (const alias of line.research?.aliases ?? []) alias.actorId = actors.get(alias.actorId);
        for (const fact of line.research?.facts ?? []) visibility(fact);
        for (const scene of line.scenes) {
            clock(scene.worldInfo);
            if (scene.memory) visibility(scene.memory);
            if (Array.isArray(scene.publicProjections)) {
                scene.publicProjections = scene.publicProjections.map(item => {
                    check(actors.has(item.actorId), 'writing.scenes.publicProjections.actorId');
                    return { ...item, actorId: actors.get(item.actorId) };
                });
            }
        }
    }
}

// Portable documents use the same closed schema on every historical line.
function restoreLocalSlots(writing) {
    if (writing.workflow !== undefined) {
        writing.workflow = normalizeWorkflow(writing.workflow);
        check(Array.isArray(writing.workflow?.steps) && writing.workflow.steps.every(step => step?.connectionId === ''), 'writing.models');
    }
    for (const key of ['branches', 'checkpoints']) {
        if (writing.timeline !== undefined) check(Array.isArray(writing.timeline?.[key]), 'writing.timeline');
    }
    for (const line of lines(writing)) {
        check(object(line), 'writing');
        if (line.review === undefined) continue;
        const review = line.review;
        check(object(review), 'writing.review');
        if (!Object.hasOwn(review, 'models')) review.models = { review: '', revise: '', polish: '' };
        if (review.reviewers !== undefined) {
            check(Array.isArray(review.reviewers), 'writing.review.reviewers');
            for (const reviewer of review.reviewers) {
                check(object(reviewer), 'writing.review.reviewers');
                if (!Object.hasOwn(reviewer, 'connectionId')) reviewer.connectionId = '';
            }
        }
    }
}

// Absent optional fields stay absent.
function pick(value, keys) {
    return Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}

function portableScene(scene) {
    const data = pick(scene, sceneFields);
    if (data.versions) data.versions = data.versions.map(item => pick(item, ['id', 'at', 'label', 'text']));
    if (data.publicProjections) data.publicProjections = data.publicProjections.map(item => pick(item, ['actorId', 'text', 'publicText']));
    return data;
}

function portableFact(fact) {
    const data = pick(fact, factFields);
    if (data.retired !== true) delete data.retired;
    if (data.thread) data.thread = pick(data.thread, ['state', 'resolvedSceneId']);
    return data;
}

function portableLine(line) {
    const { kind, brief, scenes, activeSceneId, worldInfo, research, review } = line;
    const data = { kind, brief, scenes: scenes.map(portableScene), activeSceneId };
    if (worldInfo) data.worldInfo = worldInfo;
    if (research) {
        const { aliases, facts, strict, publicBrief } = research;
        data.research = { aliases: aliases.map(item => pick(item, ['actorId', 'label'])), facts: facts.map(portableFact), strict, publicBrief };
    }
    if (review) {
        const { checks, instructions, maxRounds, polish, reviewers } = review;
        data.review = { checks, instructions, maxRounds, polish };
        if (reviewers) data.review.reviewers = reviewers.map(({ name, instructions, checks, when }) => ({ name, instructions, checks, when }));
    }
    return data;
}

function portableWriting(writing) {
    const { version, sources, timeline, workflow, voice, taste } = writing;
    const result = { version, sources, ...portableLine(writing) };
    if (workflow) result.workflow = portableWorkflow(workflow);
    if (voice) result.voice = portableVoice(voice);
    if (taste) result.taste = portableTaste(taste);
    if (timeline) {
        const project = ({ data, ...metadata }) => ({ ...metadata, data: portableLine(data) });
        result.timeline = { id: timeline.id, name: timeline.name, branches: timeline.branches.map(project), checkpoints: timeline.checkpoints.map(project) };
    }
    return result;
}

function validate(bundle, originals, notices = []) {
    fields(bundle, ['format', 'version', 'title', 'writing', 'characters', 'worldbooks'], 'bundle');
    check(bundle.format === 'modern-writing' && bundle.version === 1, 'bundle.version');
    checkWritingTitle(bundle.title);
    checkResources(bundle);
    checkTavernBooks(bundle.worldbooks, notices);
    const books = originals ?? bundle.worldbooks.map(book => ({ ...book, kind: 'worldbook', revision: 1 }));
    // No lookup of account resources during preview, even for malicious model IDs.
    check(object(bundle.writing), 'writing');
    if (!originals) restoreLocalSlots(bundle.writing);
    checkWriting(bundle.writing, { characters: bundle.characters, books, portable: true });
    checkPortable(bundle.writing, Boolean(originals), books);
    if (hasFilters(books)) {
        const ids = bundle.writing.sources.characterIds;
        check(ids.length === bundle.characters.length && new Set(ids.map(id => id.slice(0, -4))).size === ids.length, 'writing.sources');
    }
    if (originals) {
        remap(bundle.writing, new Map(bundle.characters.map(card => [card.id, card.id])),
            new Map(books.map(book => [book.id, { id: book.id, sourceRevision: book.revision, revision: 1 }])));
    }
    check(Buffer.byteLength(JSON.stringify(bundle)) <= MAX_BYTES, 'bundle.size');
}

function hasFilters(books) {
    return books.some(book => book.data.tavern && book.data.entries.some(entry => entry.characterFilter));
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
    const verified = writingFilenames(store, { settings, resources }, characters);
    if (hasFilters(books)) check(verified, 'writing.sources');
    const writing = structuredClone(settings.writing);
    // writingFilenames returns stems. Keep the full verified filenames for rebind.
    if (characters.length && !verified && writing.sources) writing.sources.characterIds = [];
    delete writing.tiers;
    const bundle = { format: 'modern-writing', version: 1, title: conversation.title, writing,
        characters: characters.map(snapshot), worldbooks: books.map(snapshot) };
    validate(bundle, books);
    return { ...bundle, writing: portableWriting(writing) };
}

export function importWriting(store, body) {
    fields(body, ['schemaVersion', 'bundle', 'preview'], 'request');
    check(body.preview === undefined || typeof body.preview === 'boolean', 'preview');
    const bundle = structuredClone(body.bundle);
    const notices = ['仅新建作品和素材副本，来源文件名仅供参考。请重新选择模型连接。'];
    validate(bundle, undefined, notices);
    const { title, writing, characters, worldbooks } = bundle;
    if (writing.workflow?.skills.length || writing.workflow?.steps.length) notices.push('含自定义技能或流程文本指令，请阅读并确认可信后再导入。');
    if (writing.voice?.anchor.text || writing.voice?.quirks.length) notices.push('含作品文风样段或角色语癖指令，请阅读并确认可信后再导入。');
    if (writing.taste) {
        writing.taste = { ...portableTaste(writing.taste), enabled: false };
        notices.push('已导入个人口味标尺，默认停用，请检查后再开启。');
    }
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
