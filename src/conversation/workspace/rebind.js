import { createHmac, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ProtocolError, invariant } from '../../../public/shared/conversation/schemas/index.js';
import { isLegacyVoice } from '../../../public/shared/conversation/writing-voice.js';
import { createRedactor } from '../providers/core/index.js';
import { projectWriting, sourceIds } from './projection.js';
import { check, object, writingCharacters } from './validation.js';
import { prepareWriting } from './writing.js';
import { describeChange, excerpt } from './rebind-diff.js';

const previewKey = randomBytes(32);
const fields = new Set(['schemaVersion', 'conversationId', 'contentRevision', 'characterIds', 'worldbookIds',
    'syncCharacterIds', 'syncWorldbookIds', 'useWritingTiming', 'useWritingWorldInfo', 'basicCharactersOnly', 'preview', 'token']);

function selection(body, field, sync) {
    const validate = values => {
        check(Array.isArray(values) && values.length <= 32 && sourceIds(values, field).length === values.length, field);
        return values;
    };
    const ids = validate(body[field]);
    const selected = body[sync] === undefined ? ids : validate(body[sync]);
    check(selected.every(id => ids.includes(id)), sync);
    return { ids, selected, all: body[sync] === undefined };
}

// Projection validates every path before we stat it. Bind even non-projected edits
// (e.g. a replaced PNG with identical character text) to this server's preview.
async function fileVersions(directories, cards, books) {
    const paths = [...cards.map(id => join(directories.characters, id)), ...books.map(book => join(directories.worlds, book.name + '.json'))];
    return Promise.all(paths.map(async path => {
        try {
            const stat = await lstat(path, { bigint: true });
            if (stat.isFile()) return [stat.ino, stat.size, stat.ctimeNs].join('/');
        } catch { /* Do not include filesystem paths in errors. */ }
        throw new ProtocolError('revision-conflict', '素材文件已变更，请重新预览。', 409);
    }));
}

function previousBindings(store, current, notices) {
    const lookup = id => current.resources.find(resource => resource.id === id);
    const cast = writingCharacters(current, lookup);
    const books = current.worldbookIds.map(lookup);
    check(books.length <= 32 && books.every(book => book?.kind === 'worldbook'), 'writing.sources');
    const { characterIds = [], worldbookIds = [] } = current.writing.sources ?? {};
    // A separately edited group may no longer follow the original filename order.
    // A display name is never sufficient evidence to transfer a character's secrets.
    const group = lookup(current.groupId);
    const reliable = Array.isArray(characterIds) && characterIds.length === cast.length
        && new Set(characterIds).size === cast.length && (!group || group.revision === 1
            || isDeepStrictEqual(group.data.members, store.getResource(group.id, 1).data.members));
    if (!reliable) notices.push('旧作品的角色来源或顺序无法核实。原角色将移除，新卡不继承别名和知情授权。');
    const characters = cast.map((resource, index) => ({ resource, sourceId: reliable ? characterIds[index] : undefined }));
    const worldbooks = books.map((resource, index) => {
        // Explicit books precede card-linked books. The latter use the original book filename.
        const explicit = Array.isArray(worldbookIds) && index < worldbookIds.length;
        const sourceId = explicit ? worldbookIds[index] : resource.revision === 1 ? resource.name : store.getResource(resource.id, 1).name;
        return { resource, sourceId, explicit };
    });
    return { characters: sources(characters), worldbooks: sources(worldbooks) };
}

function sources(items) {
    const unique = new Map();
    for (const item of items) {
        const id = item.sourceId;
        if (typeof id === 'string') unique.set(id, unique.has(id) ? undefined : item);
    }
    return { items, unique };
}

function merge({ items, unique }, ids, fresh, changes) {
    const remaining = new Set(items);
    const result = ids.map((id, index) => {
        const item = unique.get(id);
        remaining.delete(item);
        const old = item?.resource;
        const updated = fresh.get(id);
        check(old || updated, 'writing.sources');
        const resource = !updated || old?.name === updated.name && isDeepStrictEqual(old.data, updated.data) ? old : updated;
        const change = describeChange(id, old, resource, !updated);
        if (item && items[index] !== item) change.details.push(`顺序 ${items.indexOf(item) + 1} → ${index + 1}`);
        changes.push(change);
        return { old, resource };
    });
    for (const { sourceId, resource } of remaining) changes.push(describeChange(sourceId, resource, undefined));
    return result;
}

function remap(writing, worldInfo, actors, reset, notices) {
    let aliases = 0, permissions = 0, timers = 0;
    const visibility = item => {
        if (!item || item.visibleTo === null) return;
        const ids = item.visibleTo.filter(id => actors.has(id)).map(id => actors.get(id));
        permissions += item.visibleTo.length - ids.length;
        item.visibleTo = ids; // [] remains author-only. Never promote it to null (public).
    };
    const clean = clock => {
        for (const key of Object.keys(clock?.state ?? {})) {
            if (!reset.has(key.split(':', 1)[0])) continue;
            delete clock.state[key];
            timers++;
        }
    };
    clean(worldInfo);
    const { branches = [], checkpoints = [] } = writing.timeline ?? {};
    for (const line of [writing, ...branches.map(item => item.data), ...checkpoints.map(item => item.data)]) {
        clean(line.worldInfo);
        for (const scene of line.scenes) {
            clean(scene.worldInfo);
            visibility(scene.memory);
            if (Array.isArray(scene.publicProjections)) {
                scene.publicProjections = scene.publicProjections
                    .filter(item => actors.has(item.actorId))
                    .map(item => ({ ...item, actorId: actors.get(item.actorId) }));
            }
        }
        if (!line.research) continue;
        const research = line.research;
        const kept = research.aliases.filter(alias => actors.has(alias.actorId));
        aliases += research.aliases.length - kept.length;
        research.aliases = kept.map(alias => ({ ...alias, actorId: actors.get(alias.actorId) }));
        for (const fact of research.facts) visibility(fact);
    }
    // Voice belongs to the whole work. An opaque legacy extension has no known actor references.
    if (writing.voice && !isLegacyVoice(writing.voice)) {
        const { quirks } = writing.voice;
        const kept = quirks.filter(item => actors.has(item.actorId));
        const removedQuirks = quirks.length - kept.length;
        writing.voice.quirks = kept.map(item => ({ ...item, actorId: actors.get(item.actorId) }));
        if (removedQuirks) notices.push(`移除角色会删除作品文风设置中的 ${removedQuirks} 条对应角色语癖。`);
    }
    if (aliases || permissions) notices.push(`移除角色会在各分线和检查点删除 ${aliases} 个别名、撤销 ${permissions} 项事实或记忆知情授权。无人知情的内容仅作者和叙述者可见。`);
    if (timers) notices.push(`变更或移除世界书会清除各分线、场景和检查点中该书的 ${timers} 条计时记录，保留已采纳步数。`);
}

/** Project only requested files. Reuse unchanged resources and allocate replacements in one store transaction. */
export async function rebindWriting(services, directories, body) {
    const { conversationId, contentRevision, preview, token, useWritingTiming = false, useWritingWorldInfo = false, basicCharactersOnly = false } = body;
    check(object(body) && Object.keys(body).every(key => fields.has(key)), 'request.fields');
    check(typeof conversationId === 'string' && conversationId.trim() && conversationId.length <= 256
        && Number.isSafeInteger(contentRevision) && contentRevision >= 0, 'conversationId');
    check(typeof preview === 'boolean', 'preview');
    check(typeof basicCharactersOnly === 'boolean', 'basicCharactersOnly');
    check(typeof useWritingTiming === 'boolean', 'useWritingTiming');
    check(typeof useWritingWorldInfo === 'boolean', 'useWritingWorldInfo');
    check(preview ? token === undefined : typeof token === 'string' && /^[a-f0-9]{64}$/.test(token), 'token');
    const cards = selection(body, 'characterIds', 'syncCharacterIds');
    const books = selection(body, 'worldbookIds', 'syncWorldbookIds');
    const current = services.store.getWritingBinding(conversationId, contentRevision);
    const notices = ['本次调整适用于整部作品及全部分线、检查点。保留旧素材副本，不改写源文件。需要恢复原绑定时，请先导出作品包。'];
    const previous = previousBindings(services.store, current, notices);
    const needsRead = (selection, { unique }) => selection.ids.filter(id => selection.selected.includes(id) || !unique.get(id));
    const readCards = needsRead(cards, previous.characters);
    const readBooks = needsRead(books, previous.worldbooks);
    // A card may reference an offline book or carry an older embedded copy.
    // Resolve such links from the saved snapshot before opening any world files.
    const retainedBooks = new Map();
    if (!books.all) {
        for (const [sourceId, item] of previous.worldbooks.unique) {
            if (!readBooks.includes(sourceId) && item) {
                retainedBooks.set(sourceId, { ...item.resource, name: sourceId });
            }
        }
    }
    // Use a minimal valid manuscript: projection must not rebuild or normalize the saved manuscript.
    const projection = await projectWriting(directories, {
        title: current.title, characterIds: readCards, worldbookIds: readBooks, useWritingTiming, useWritingWorldInfo, basicCharactersOnly,
        writing: { kind: current.writing.kind, brief: '', scenes: [{ id: 'preview', title: '', text: '' }], activeSceneId: 'preview' },
    }, { retainedBooks });
    const projectedBooks = projection.worldbooks.filter(book => !retainedBooks.has(book.name));
    const external = projectedBooks.filter(book => !projection.embeddedWorldbookNames?.includes(book.name));
    const versions = await fileVersions(directories, readCards, external);
    const hmac = createHmac('sha256', previewKey).update(JSON.stringify([
        directories.root, conversationId, contentRevision, current.resourceRefs, cards, books, useWritingTiming, useWritingWorldInfo, basicCharactersOnly,
        versions, projection.worldbooks.map(book => book.name), projection.embeddedWorldbookNames,
    ]));
    for (const resource of [...projection.characters, ...projectedBooks]) hmac.update(JSON.stringify(resource));
    const signature = hmac.digest('hex');
    invariant(preview || token === signature, 'revision-conflict', '预览已失效，请重新预览。', 409);

    const changes = [];
    const characters = merge(previous.characters, cards.ids, new Map(readCards.map((id, i) => [id, projection.characters[i]])), changes);
    const bookIds = new Set(books.ids);
    const fresh = new Map(projectedBooks.map(book => [book.name, book]));
    for (const book of projection.worldbooks) bookIds.add(book.name);
    // Old projects only recorded explicit books, not which card contributed each
    // linked one. A partial sync must not drop an unselected card's private copy.
    if (readCards.length < cards.ids.length || !books.all && characters.some(item => item.old)) {
        for (const item of previous.worldbooks.items) if (!item.explicit && item.sourceId) bookIds.add(item.sourceId);
    }
    check(bookIds.size <= 32, 'worldbookIds.limit');
    const worldbooks = merge(previous.worldbooks, [...bookIds], fresh, changes);
    for (const notice of projection.notices) {
        if (/^只取角色基础资料|内嵌|高级世界书|按创作输入扫描|按各书设置|延迟、持续/.test(notice)) notices.push(excerpt(notice, 0, 384));
    }
    if (basicCharactersOnly) {
        if (readCards.length < cards.ids.length || readBooks.length < books.ids.length) notices.push('未更新的角色和手选世界书沿用旧快照。');
        const retained = bookIds.size - books.ids.length;
        const removed = previous.worldbooks.items.filter(item => !item.explicit && !bookIds.has(item.sourceId)).length;
        if (retained) notices.push(`本次部分同步保留 ${retained} 本旧关联书快照。勾选此项并全部更新时仅保留手选世界书。`);
        if (removed) notices.push(`本次将解除 ${removed} 本旧关联书的绑定，仅保留手选世界书。`);
    } else if (bookIds.size > books.ids.length) notices.push(`另含 ${bookIds.size - books.ids.length} 本角色关联世界书。部分同步会保留旧关联书，完整同步可按角色当前关联重新核对。`);
    if (useWritingTiming) notices.push('世界书持续与冷却按采纳步数计时，与原聊天消息数不等价。');
    if (characters.length > 1) notices.push('按选择顺序组成群组，第一张角色卡为默认角色。');
    if (characters.some(item => item.old && item.old !== item.resource)) notices.push('同一来源文件的角色更新后继承原有别名和知情范围。若已换人，请使用新文件名。');

    const { preview: summary, build } = prepareWriting(services, {
        title: current.title, writing: current.writing, connectionId: current.connectionId, notices,
        characters: characters.map(item => item.resource), worldbooks: worldbooks.map(item => item.resource),
    });
    const reset = new Set(current.worldbookIds.filter(id => !worldbooks.some(item => item.resource.id === id)));
    const bind = add => {
        const members = [];
        const { settings } = build(resource => {
            if (resource.kind === 'group' && current.groupId && isDeepStrictEqual(resource.data.members,
                previous.characters.items.map(item => item.resource.id))) return { id: current.groupId };
            const result = resource.id ? resource : add(resource);
            if (resource.kind === 'character') members.push(result.id);
            return result;
        });
        const actors = new Map();
        characters.forEach(({ old }, index) => { if (old) actors.set(old.id, members[index]); });
        settings.worldInfo = current.worldInfo;
        settings.writing.sources = { characterIds: cards.ids, worldbookIds: books.ids };
        if (useWritingTiming) settings.writing.worldInfo ??= { turnIndex: 0, state: {} };
        remap(settings.writing, settings.worldInfo, actors, reset, notices);
        return settings;
    };
    if (preview) {
        // The binding read is detached from SQLite. Simulate the identical reference migration.
        let index = 0;
        bind(() => ({ id: 'preview-' + index++ }));
        for (const item of [...summary.characters, ...summary.worldbooks]) item.name = excerpt(item.name, 0, 256);
        if (current.connectionId) {
            const scrub = createRedactor(services.store.getConnection(current.connectionId).data);
            for (const item of changes) {
                item.name = scrub(item.name);
                item.sourceId = scrub(item.sourceId);
                item.details = scrub(item.details);
            }
            return { ...scrub(summary), changes, token: signature };
        }
        return { ...summary, changes, token: signature };
    }
    const conversation = services.store.rebindWriting(conversationId, contentRevision, current.resourceRefs, bind);
    return { conversationId, conversation, notices };
}
