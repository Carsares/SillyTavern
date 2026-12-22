import { isDeepStrictEqual } from 'node:util';
import { ProtocolError } from '../../../public/shared/conversation/schemas/index.js';

const WRITING_KINDS = ['fanfic', 'original', 'short', 'interactive', 'continuation'];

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
const identifier = value => text(value, 256, true);

function timestamp(value) {
    if (!text(value, 40) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
    // Date.parse alone silently normalizes impossible dates such as February 30.
    const day = value.slice(0, 10);
    return Number.isFinite(Date.parse(value)) && new Date(day).toISOString().startsWith(day);
}

function checkResearch(research, scenes, characters) {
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
        kinds.set(fact.id, fact.kind);
        check(text(fact.text, 8000, true), 'writing.research.facts.text');
        check(text(fact.source, 512), 'writing.research.facts.source');
        check(text(fact.quote, 8000), 'writing.research.facts.quote');
        const url = text(fact.url, 2048) && /^https?:\/\/[^\s/]\S*$/i.test(fact.url) && URL.parse(fact.url);
        check(fact.url === '' || url && !url.username && !url.password, 'writing.research.facts.url');
        check(timestamp(fact.at), 'writing.research.facts.at');
        check(fact.fromSceneId === '' || scenes.has(fact.fromSceneId), 'writing.research.facts.fromSceneId');
        const ids = fact.visibleTo;
        check(ids === null || Array.isArray(ids) && ids.length <= members.size && new Set(ids).size === ids.length
            && ids.every(id => members.has(id)), 'writing.research.facts.visibleTo');
    }
    for (const fact of facts) {
        check(fact.overrides === '' || fact.kind === 'adaptation' && kinds.get(fact.overrides) === 'canon', 'writing.research.facts.overrides');
    }
}

function checkReview(review, lookup) {
    check(object(review), 'writing.review');
    const { checks, instructions, maxRounds, polish, models } = review;
    check(Array.isArray(checks) && checks.length > 0 && checks.length <= 4 && new Set(checks).size === checks.length
        && checks.every(key => ['knowledge', 'canon', 'continuity', 'style'].includes(key)), 'writing.review.checks');
    check(text(instructions, 16000), 'writing.review.instructions');
    check([0, 1, 2].includes(maxRounds), 'writing.review.maxRounds');
    check(typeof polish === 'boolean', 'writing.review.polish');
    check(object(models), 'writing.review.models');
    for (const step of ['review', 'revise', 'polish']) {
        const id = models[step];
        if (id === '') continue;
        const connection = identifier(id) && lookup(id);
        check(connection?.kind === 'connection' && ['chat', 'text'].includes(connection.data.type ?? 'chat'), 'writing.review.models');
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

// Creation accepts only the workspace input fields. Saved manuscripts may carry extensions.
export function checkWriting(writing, { creating = false, characters = [] } = {}) {
    check(object(writing), 'writing');
    if (creating) check(Object.keys(writing).every(key => ['kind', 'brief', 'scenes', 'activeSceneId'].includes(key)), 'writing');
    else check(writing.version === 1, 'writing.version');
    const { kind, brief, scenes, activeSceneId } = writing;
    check(WRITING_KINDS.includes(kind), 'writing.kind');
    check(typeof brief === 'string', 'writing.brief');
    check(Array.isArray(scenes) && scenes.length > 0, 'writing.scenes');
    const ids = new Set();
    for (const scene of scenes) {
        check(object(scene), 'writing.scenes');
        if (creating) check(Object.keys(scene).every(key => ['id', 'title', 'text'].includes(key)), 'writing.scenes');
        check(typeof scene.id === 'string' && scene.id.trim() && scene.id.length <= 256 && !ids.has(scene.id), 'writing.scenes.id');
        check(typeof scene.title === 'string', 'writing.scenes.title');
        check(typeof scene.text === 'string', 'writing.scenes.text');
        ids.add(scene.id);
    }
    check(ids.has(activeSceneId), 'writing.activeSceneId');
    if (writing.research !== undefined) checkResearch(writing.research, ids, characters);
}

export function checkWritingUpdate(conversation, { title, settings }, lookup) {
    const current = conversation.settings.writing;
    const changesWriting = Object.hasOwn(settings ?? {}, 'writing');
    if (current?.research !== undefined || settings?.writing?.research !== undefined) {
        for (const key of ['groupId', 'characterId']) {
            check(!Object.hasOwn(settings ?? {}, key) || settings[key] === conversation.settings[key], 'writing.sources');
        }
    }
    if (!changesWriting && (current === undefined || title === undefined)) return;
    checkWritingTitle(title === undefined ? conversation.title : title);
    if (!changesWriting) return;
    const { writing } = settings;
    const characters = writing?.research === undefined ? [] : writingCharacters(conversation.settings, lookup);
    checkWriting(writing, { characters });
    // Only workspace creation binds sources. Key order is immaterial, member order is significant.
    check(object(current?.sources) && isDeepStrictEqual(writing.sources, current.sources), 'writing.sources');
    // Earlier manuscripts allowed arbitrary extensions. Preserve untouched legacy
    // review/version data on unrelated edits without interpreting or rewriting it.
    if (writing.review !== undefined && !isDeepStrictEqual(writing.review, current.review)) checkReview(writing.review, lookup);
    const previous = new Map(current.scenes.map(scene => [scene.id, scene.versions]));
    for (const scene of writing.scenes) {
        if (scene.versions !== undefined && !isDeepStrictEqual(scene.versions, previous.get(scene.id))) checkVersions(scene.versions);
    }
}
