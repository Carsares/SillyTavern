import { isDeepStrictEqual } from 'node:util';
import { ProtocolError, WRITING_MAX_BYTES } from '../../../public/shared/conversation/schemas/index.js';
import { WRITING_TASK_TIERS } from '../../../public/shared/conversation/writing-tiers.js';
import { WRITING_KINDS, isLegacyWorkflow, workflowError } from '../../../public/shared/conversation/writing-workflow.js';
import { isLegacyChapterTitle, isLegacyThread, isLegacyVoice, validChapterTitle, validThread, validVoice } from '../../../public/shared/conversation/writing-voice.js';
import { isLegacyTaste, validTaste } from '../../../public/shared/conversation/writing-taste.js';
import { FACT_CATEGORIES, reviewersError, validReviewChecks } from '../../../public/shared/conversation/writing-panel.js';

export function unsupported(...fields) { throw new ProtocolError('workspace-unsupported', 'Selected workspace settings cannot be represented by this Agent adapter', 422, { fields }); }
export function check(ok, field) { if (!ok) unsupported(field); }
export function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

export function checkWritingTitle(title) {
    check(typeof title === 'string' && title.trim() && title.length <= 256, 'title');
}

// Only the selected group (or single card) defines the cast. Extra resource refs
// and the original workspace filenames are not membership credentials.
export function writingCharacters({ groupId, characterId }, lookup) {
    const group = groupId && lookup(groupId);
    const ids = groupId ? group?.data?.members : characterId ? [characterId] : [];
    check(!groupId || group?.kind === 'group' && !group.missing, 'writing.sources');
    check(Array.isArray(ids) && ids.length <= 32 && new Set(ids).size === ids.length, 'writing.sources');
    return ids.map(id => {
        const card = typeof id === 'string' && lookup(id);
        check(card?.kind === 'character' && !card.missing, 'writing.sources');
        return card;
    });
}

const text = (value, limit, required = false) => typeof value === 'string' && value.length <= limit && (!required || value.trim().length > 0);
const safeKey = value => !['__proto__', 'prototype', 'constructor'].includes(value);
const identifier = value => text(value, 256, true) && safeKey(value);

function timestamp(value) {
    if (!text(value, 40) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
    // Date.parse alone silently normalizes impossible dates such as February 30.
    const day = value.slice(0, 10);
    return Number.isFinite(Date.parse(value)) && new Date(day).toISOString().startsWith(day);
}

function checkVisibility(ids, members, field) {
    check(ids === null || Array.isArray(ids) && ids.length <= members.size && new Set(ids).size === ids.length
        && ids.every(id => members.has(id)), field);
}

function checkResearch(research, sceneOrder, characters, unchanged) {
    check(object(research), 'writing.research');
    const { aliases, facts, strict, publicBrief } = research;
    check(typeof strict === 'boolean', 'writing.research.strict');
    check(text(publicBrief, 16000), 'writing.research.publicBrief');
    const members = new Set(characters.map(card => card.id));
    const named = new Set();
    check(Array.isArray(aliases) && aliases.length <= members.size, 'writing.research.aliases');
    for (const alias of aliases) {
        check(object(alias) && members.has(alias.actorId) && !named.has(alias.actorId) && text(alias.label, 128, true), 'writing.research.aliases');
        named.add(alias.actorId);
    }
    check(Array.isArray(facts) && facts.length <= 512, 'writing.research.facts');
    const kinds = new Map();
    for (const fact of facts) {
        check(object(fact) && identifier(fact.id) && !kinds.has(fact.id), 'writing.research.facts.id');
        check(['canon', 'adaptation', 'pending'].includes(fact.kind), 'writing.research.facts.kind');
        check(!Object.hasOwn(fact, 'category') || FACT_CATEGORIES.includes(fact.category), 'writing.research.facts.category');
        check(!Object.hasOwn(fact, 'retired') || typeof fact.retired === 'boolean', 'writing.research.facts.retired');
        kinds.set(fact.id, fact.kind);
        check(text(fact.text, 8000, true), 'writing.research.facts.text');
        check(text(fact.source, 512), 'writing.research.facts.source');
        check(text(fact.quote, 8000), 'writing.research.facts.quote');
        const url = text(fact.url, 2048) && /^https?:\/\/[^\s/]\S*$/i.test(fact.url) && URL.parse(fact.url);
        check(fact.url === '' || url && !url.username && !url.password, 'writing.research.facts.url');
        check(timestamp(fact.at), 'writing.research.facts.at');
        check(fact.fromSceneId === '' || sceneOrder.has(fact.fromSceneId), 'writing.research.facts.fromSceneId');
        if (fact.thread !== undefined && !(isLegacyThread(fact.thread) && unchanged(line => line.research?.facts, fact, 'thread'))) {
            check(validThread(fact.thread, { sceneOrder, fromSceneId: fact.fromSceneId }), 'writing.research.facts.thread');
        }
        checkVisibility(fact.visibleTo, members, 'writing.research.facts.visibleTo');
    }
    for (const fact of facts) {
        check(fact.overrides === '' || fact.kind === 'adaptation' && kinds.get(fact.overrides) === 'canon', 'writing.research.facts.overrides');
    }
}

function checkModel(id, lookup, field) {
    if (id === '') return;
    check(identifier(id), field);
    if (!lookup) return;
    const connection = lookup(id);
    check(connection?.kind === 'connection' && !connection.missing && object(connection.data) && ['chat', 'text'].includes(connection.data.type ?? 'chat'), field);
}

function checkWorkflow(workflow, lookup) {
    check(!workflowError(workflow), 'writing.workflow');
    for (const step of workflow.steps) checkModel(step.connectionId, lookup, 'writing.workflow.steps.connectionId');
}

function checkReview(review, lookup) {
    check(object(review), 'writing.review');
    const { checks, instructions, maxRounds, polish, models } = review;
    check(validReviewChecks(checks), 'writing.review.checks');
    check(!reviewersError(review.reviewers), 'writing.review.reviewers');
    for (const reviewer of review.reviewers ?? []) {
        checkModel(reviewer.connectionId, lookup, 'writing.review.reviewers.connectionId');
    }
    check(text(instructions, 16000), 'writing.review.instructions');
    check([0, 1, 2].includes(maxRounds), 'writing.review.maxRounds');
    check(typeof polish === 'boolean', 'writing.review.polish');
    check(object(models), 'writing.review.models');
    for (const step of ['review', 'revise', 'polish']) {
        checkModel(models[step], lookup, 'writing.review.models');
    }
}

function checkVersions(versions) {
    check(Array.isArray(versions) && versions.length <= 20, 'writing.scenes.versions');
    const ids = new Set();
    for (const version of versions) {
        check(object(version) && identifier(version.id) && !ids.has(version.id), 'writing.scenes.versions.id');
        ids.add(version.id);
        check(timestamp(version.at), 'writing.scenes.versions.at');
        check(text(version.label, 256, true), 'writing.scenes.versions.label');
        check(text(version.text, 1000000), 'writing.scenes.versions.text');
    }
}

function checkPublicProjections(projections, members, portable) {
    const field = 'writing.scenes.publicProjections';
    check(Array.isArray(projections) && projections.length <= 200, field);
    for (const item of projections) {
        check(only(item, ['actorId', 'text', 'publicText'])
            && Object.hasOwn(item, 'actorId') && Object.hasOwn(item, 'text') && Object.hasOwn(item, 'publicText')
            && identifier(item.actorId)
            && text(item.text, 65536)
            && text(item.publicText, 65536), field);
        if (portable) check(members.has(item.actorId), 'writing.scenes.publicProjections.actorId');
    }
}

const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const count = value => Number.isSafeInteger(value) && value >= 0;

function checkClock(clock, entries) {
    if (clock === undefined) return;
    const field = 'writing.worldInfo';
    check(only(clock, ['turnIndex', 'state']) && count(clock.turnIndex) && object(clock.state), field);
    for (const [key, value] of Object.entries(clock.state)) {
        check(entries.has(key) && only(value, ['bookRevision', 'activatedTurn', 'activeUntil', 'nextEligibleTurn']), field);
        const { bookRevision, activatedTurn, activeUntil, nextEligibleTurn } = value;
        check([bookRevision, activatedTurn, activeUntil, nextEligibleTurn].every(count) && bookRevision > 0
            && activatedTurn < clock.turnIndex && activatedTurn < activeUntil && activeUntil <= nextEligibleTurn
            && nextEligibleTurn > clock.turnIndex, field);
        const { revision, entry } = entries.get(key);
        check(bookRevision < revision || bookRevision === revision && activeUntil === activatedTurn + Math.max(1, entry.duration ?? 0)
            && nextEligibleTurn === activeUntil + (entry.cooldown ?? 0), field);
    }
}

function checkLine(writing, { creating, characters, entries, lookup, previous, portable, unchanged }) {
    check(object(writing), 'writing');
    checkClock(writing.worldInfo, entries);
    const members = new Set(characters.map(card => card.id));
    if (writing.review?.reviewers !== undefined || ((lookup || portable) && writing.review !== undefined && !isDeepStrictEqual(writing.review, previous?.review))) {
        checkReview(writing.review, lookup);
    }
    const oldScenes = new Map(previous?.scenes?.map(scene => [scene.id, scene.versions]));
    const { kind, brief, scenes, activeSceneId } = writing;
    check(WRITING_KINDS.includes(kind), 'writing.kind');
    check(typeof brief === 'string', 'writing.brief');
    check(Array.isArray(scenes) && scenes.length > 0, 'writing.scenes');
    const ids = new Set();
    for (const scene of scenes) {
        check(object(scene), 'writing.scenes');
        if (creating) check(Object.keys(scene).every(key => ['id', 'title', 'text'].includes(key)), 'writing.scenes');
        check(identifier(scene.id) && !ids.has(scene.id), 'writing.scenes.id');
        check(typeof scene.title === 'string', 'writing.scenes.title');
        check(typeof scene.text === 'string', 'writing.scenes.text');
        ids.add(scene.id);
        if (scene.chapterTitle !== undefined && !(isLegacyChapterTitle(scene.chapterTitle) && unchanged(line => line.scenes, scene, 'chapterTitle'))) {
            check(validChapterTitle(scene.chapterTitle), 'writing.scenes.chapterTitle');
        }
        checkClock(scene.worldInfo, entries);
        const { progress, memory, versions, publicProjections } = scene;
        if (progress !== undefined) {
            check(only(progress, ['rotation', 'location', 'relationships', 'notes']) && count(progress.rotation)
                && [progress.location, progress.relationships, progress.notes].every(value => text(value, 16000)), 'writing.scenes.progress');
        }
        if (memory !== undefined) {
            check(only(memory, ['text', 'sourceText', 'visibleTo']) && text(memory.text, 16000, true)
                && text(memory.sourceText, 1000000), 'writing.scenes.memory');
            checkVisibility(memory.visibleTo, members, 'writing.scenes.memory.visibleTo');
        }
        if (publicProjections !== undefined) checkPublicProjections(publicProjections, members, portable);
        if ((lookup || portable) && versions !== undefined && !isDeepStrictEqual(versions, oldScenes.get(scene.id))) checkVersions(versions);
    }
    check(ids.has(activeSceneId), 'writing.activeSceneId');
    if (writing.research !== undefined) {
        const sceneOrder = new Map(scenes.map((scene, index) => [scene.id, index]));
        checkResearch(writing.research, sceneOrder, characters, unchanged);
    }
}

// Reject nested timelines even inside opaque extension fields. Keep ordinary legacy extensions intact.
function checkKeys(writing) {
    const pending = [writing];
    while (pending.length) {
        const item = pending.pop();
        for (const [key, value] of Object.entries(item)) {
            check(safeKey(key) && (key !== 'timeline' || item === writing), 'writing.timeline');
            if (value && typeof value === 'object') pending.push(value);
        }
    }
}

export function checkWriting(writing, { creating = false, characters = [], books = [], lookup, previous, portable = false } = {}) {
    check(object(writing), 'writing');
    if (creating) check(only(writing, ['kind', 'brief', 'scenes', 'activeSceneId']), 'writing');
    else check(writing.version === 1, 'writing.version');
    checkKeys(writing);
    if (writing.tiers !== undefined) {
        const tiers = writing.tiers;
        check(!portable && object(tiers) && only(tiers, ['assistantConnectionId', 'overrides'])
            && object(tiers.overrides), 'writing.tiers');
        checkModel(tiers.assistantConnectionId, lookup, 'writing.tiers.assistantConnectionId');
        for (const [kind, id] of Object.entries(tiers.overrides)) {
            check(Object.hasOwn(WRITING_TASK_TIERS, kind), 'writing.tiers.overrides');
            checkModel(id, lookup, 'writing.tiers.overrides');
        }
    }
    if (writing.workflow !== undefined) {
        const unchanged = !portable && isLegacyWorkflow(writing.workflow) && isDeepStrictEqual(writing.workflow, previous?.workflow);
        if (!unchanged) checkWorkflow(writing.workflow, lookup);
    }
    if (writing.voice !== undefined) {
        const unchanged = !portable && isLegacyVoice(writing.voice) && isDeepStrictEqual(writing.voice, previous?.voice);
        check(unchanged || validVoice(writing.voice, new Set(characters.map(card => card.id))), 'writing.voice');
    }
    if (writing.taste !== undefined) {
        const unchanged = !portable && isLegacyTaste(writing.taste) && isDeepStrictEqual(writing.taste, previous?.taste);
        check(unchanged || validTaste(writing.taste), 'writing.taste');
    }
    const entries = new Map();
    for (const book of books) {
        if (book?.kind !== 'worldbook' || book.missing) continue;
        for (const entry of book.data.entries ?? []) {
            if (entry?.id && safeKey(entry.id)) entries.set(book.id + ':' + entry.id, { revision: book.revision, entry });
        }
    }
    const activeId = previous?.timeline?.id ?? 'main';
    const oldLines = new Map();
    const points = previous?.timeline?.checkpoints ?? [];
    if (previous && !portable) {
        oldLines.set(activeId, previous);
        for (const item of [...previous.timeline?.branches ?? [], ...points]) oldLines.set(item.id, item.data);
    }
    function lineOptions(id, sourceId = activeId, restoring = false) {
        const sources = oldLines.has(id) ? [oldLines.get(id)] : [oldLines.get(sourceId)];
        if (restoring && !portable && !oldLines.has(id)) {
            for (const point of points) if (point.branchId === activeId) sources.push(point.data);
        }
        const unchanged = (list, current, key) => sources.some(line => line &&
            (list(line) ?? []).some(item => item.id === current.id && Object.hasOwn(item, key) && isDeepStrictEqual(item[key], current[key])));
        return { creating, characters, entries, lookup, portable, unchanged };
    }
    checkLine(writing, { ...lineOptions(writing.timeline?.id ?? 'main', activeId, true), previous: writing.timeline === undefined ? previous : undefined });
    const { timeline } = writing;
    if (timeline === undefined) return;
    const field = 'writing.timeline';
    check(only(timeline, ['id', 'name', 'branches', 'checkpoints']) && identifier(timeline.id) && text(timeline.name, 256, true), field);
    const { branches, checkpoints } = timeline;
    check(Array.isArray(branches) && branches.length < 12 && Array.isArray(checkpoints) && checkpoints.length <= 24, field);
    const lines = new Set([timeline.id]);
    const ids = new Set(lines);
    for (const list of [branches, checkpoints]) {
        for (const item of list) {
            const checkpoint = list === checkpoints;
            check(only(item, checkpoint ? ['id', 'name', 'at', 'data', 'branchId'] : ['id', 'name', 'at', 'data'])
                && identifier(item.id) && !ids.has(item.id) && text(item.name, 256, true) && timestamp(item.at), field);
            ids.add(item.id);
            if (checkpoint) check(lines.has(item.branchId), 'writing.timeline.branchId');
            else lines.add(item.id);
            check(only(item.data, ['kind', 'brief', 'scenes', 'activeSceneId', 'review', 'research', 'worldInfo']), 'writing.timeline.data');
            checkLine(item.data, lineOptions(item.id, item.branchId));
        }
    }
}

function checkWritingSizeLimit(writing, previous) {
    if (!object(writing)) return;
    const nextBytes = Buffer.byteLength(JSON.stringify(writing), 'utf8');
    if (nextBytes <= WRITING_MAX_BYTES) return;
    const prevBytes = object(previous) ? Buffer.byteLength(JSON.stringify(previous), 'utf8') : 0;
    if (prevBytes > WRITING_MAX_BYTES && nextBytes <= prevBytes) return;
    throw new ProtocolError(
        'writing-size-limit',
        '作品体积超过 16 MiB 上限，请先清理冗余版本、分支或检查点后再保存。',
        413,
        { bytes: nextBytes, maxBytes: WRITING_MAX_BYTES },
    );
}

export function checkStoredWriting(settings, lookup, previous) {
    checkWritingSizeLimit(settings.writing, previous);
    const characters = writingCharacters(settings, lookup);
    check(settings.worldbookIds === undefined || Array.isArray(settings.worldbookIds), 'writing.sources');
    const books = (settings.worldbookIds ?? []).map(lookup);
    checkWriting(settings.writing, { characters, books, lookup, previous });
}

export function checkWritingUpdate(conversation, { title, settings }, lookup) {
    const current = conversation.settings.writing;
    const changesWriting = Object.hasOwn(settings ?? {}, 'writing');
    if (current !== undefined) {
        if (settings?.connectionId != null) checkModel(settings.connectionId, lookup, 'connectionId');
        for (const key of ['groupId', 'characterId', 'worldbookIds']) {
            check(!Object.hasOwn(settings ?? {}, key) || isDeepStrictEqual(settings[key], conversation.settings[key]), 'writing.sources');
        }
    }
    if (!changesWriting && (current === undefined || title === undefined)) return;
    checkWritingTitle(title === undefined ? conversation.title : title);
    if (!changesWriting) return;
    const { writing } = settings;
    checkStoredWriting({ ...conversation.settings, writing }, lookup, current);
    // Only workspace creation binds sources. Key order is immaterial, member order is significant.
    check(object(current?.sources) && isDeepStrictEqual(writing.sources, current.sources), 'writing.sources');
}
