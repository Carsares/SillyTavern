import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import express from 'express';
import { write as writeCard } from '../../../src/character-card-parser.js';
import { createConversationServices } from '../../../src/conversation/composition/index.js';
import { createWorkspaceRouter } from '../../../src/conversation/workspace-resources.js';
import encodePng from '../../../src/png/encode.js';

const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
const png = Buffer.from(encodePng([
    { name: 'IHDR', data: header },
    { name: 'IDAT', data: deflateSync(Buffer.from([0, 0, 0, 0, 255])) },
    { name: 'IEND', data: Buffer.alloc(0) },
]));
const line = { kind: 'short', brief: '失物', scenes: [{ id: 's', title: '小屋', text: '雪停了。' }], activeSceneId: 's' };
const at = '2026-01-01T00:00:00Z';

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'writing-rebind-'));
    let services, server;
    t.after(async () => {
        try {
            if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        } finally {
            try { await services?.close(); } finally { await rm(root, { recursive: true, force: true }); }
        }
    });
    const directories = { root, characters: join(root, 'characters'), worlds: join(root, 'worlds') };
    await Promise.all([mkdir(directories.characters), mkdir(directories.worlds)]);
    const directory = join(root, 'conversation-v1');
    services = createConversationServices({ directory, fetch: () => assert.fail('Unexpected provider call') });
    const { store } = services;
    const app = express();
    app.use('/workspace', (req, res, next) => { req.user = { directories }; next(); }, createWorkspaceRouter(services));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    async function post(body, status = 200, action = 'rebind') {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/workspace/writing/${action}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
            body: JSON.stringify({ schemaVersion: 1, ...body }),
        });
        const raw = await response.text();
        assert.doesNotMatch(raw, /writing-rebind-|synthetic-key|"apiKey"|synthetic-credential|opaque-secret/);
        const result = JSON.parse(raw);
        assert.equal(response.status, status, JSON.stringify(result.error));
        return result;
    }
    const card = (id, description, extra = {}) => writeFile(join(directories.characters, id), writeCard(png,
        JSON.stringify({ spec: 'chara_card_v2', data: { name: '同名', description, ...extra } })));
    const book = (name, entries) => writeFile(join(directories.worlds, name + '.json'), JSON.stringify({ entries }));
    const create = async (characterIds = [], worldbookIds = [], options = {}) => {
        const { conversationId } = await post({ title: '雪', characterIds, worldbookIds, writing: line, ...options }, 201, 'create');
        return { conversationId, contentRevision: 0, characterIds, worldbookIds, preview: true };
    };
    const confirm = (request, { token }, status) => post({ ...request, preview: false, token }, status);
    return { store, card, book, create, post, confirm, directories, directory };
}

test('rebind updates all lines without granting secrets to namesakes or overwriting shared snapshots', async t => {
    const { store, card, book, create, post, confirm } = await fixture(t);
    const connection = store.createResource({ kind: 'connection', name: '本地', data: { provider: 'openai', executor: 'pi', type: 'chat',
        model: 'fixture', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-key', contextWindow: 8192, inputLimit: 8192, outputLimit: 512, maxOutputTokens: 512, workingBudget: 4096 } });
    const entry = { key: ['雪'], content: '白雪', sticky: 2 };
    await Promise.all([card('a.png', '旧甲'), card('b.png', '旧乙'), card('c.png', '新丙'), book('山', { snow: entry }), book('海', { snow: entry })]);
    const request = await create(['a.png', 'b.png'], ['山', '海'], { connectionId: connection.id, useWritingTiming: true });
    const cid = request.conversationId;
    const { settings } = store.getConversation(cid);
    const shared = store.createConversation({ title: '另一本', settings });
    const [a, b] = store.getResource(settings.groupId).data.members;
    const [mountain, sea] = settings.worldbookIds;
    const clock = { turnIndex: 1, state: Object.fromEntries([mountain, sea].map(id =>
        [id + ':snow', { activatedTurn: 0, activeUntil: 2, nextEligibleTurn: 2, bookRevision: 1 }])) };
    const fact = { id: 'key', kind: 'canon', text: '密信', source: '', quote: '', url: '', at, fromSceneId: '', visibleTo: [a, b], overrides: '' };
    const data = {
        ...line, worldInfo: clock, scenes: [{ ...line.scenes[0], worldInfo: clock,
            memory: { text: '密钥', sourceText: line.scenes[0].text, visibleTo: [b] }, versions: [{ id: 'v', at, label: '初稿', text: '雪。' }] }],
        research: { aliases: [{ actorId: a, label: '甲' }, { actorId: b, label: '乙' }], strict: true, publicBrief: '',
            facts: [fact, { ...fact, id: 'public', visibleTo: null }] },
        review: { checks: ['canon'], instructions: '', maxRounds: 1, polish: false, models: { review: connection.id, revise: '', polish: '' } },
    };
    const writing = { ...settings.writing, ...data, timeline: { id: 'main', name: '主线',
        branches: [{ id: 'other', name: '支线', at, data }], checkpoints: [{ id: 'check', name: '检查点', at, branchId: 'other', data }] } };
    store.command(cid, { type: 'conversation.configure', expectedContentRevision: 0, settings: { writing } });
    store.command(cid, { type: 'memory.create', expectedMemoryRevision: 0, content: '作者笔记', kind: 'world-state' });
    await card('a.png', '新甲');
    await book('山', { snow: { ...entry, content: '红雪' }, ice: { content: '海冰' } });
    Object.assign(request, { contentRevision: 1, characterIds: ['c.png', 'a.png'], useWritingTiming: true });
    const before = store.exportData();
    const preview = await post(request);
    assert.deepEqual(store.exportData(), before);
    assert.deepEqual(preview.changes.map(item => [item.sourceId, item.status]), [
        ['c.png', 'added'], ['a.png', 'changed'], ['b.png', 'removed'], ['山', 'changed'], ['海', 'unchanged'],
    ]);
    assert.match(preview.changes[1].details.join(''), /旧甲.*新甲/);
    assert.match(preview.changes[3].details.join(''), /白雪.*红雪.*海冰/);
    assert.match(preview.notices.join(''), /知情.*计时/);
    const { conversation } = await confirm(request, preview);
    const saved = store.getConversation(cid);
    assert.deepEqual(conversation, saved.conversation);
    assert.equal(conversation.contentRevision, 2);
    assert.equal(saved.memories[0].content, '作者笔记');
    assert.equal(saved.settings.connectionId, connection.id);
    assert.equal(saved.settings.worldbookIds[1], sea);
    assert.notEqual(saved.settings.worldbookIds[0], mountain);
    const [c, updated] = store.getResource(saved.settings.groupId).data.members;
    assert.equal(saved.settings.characterId, c);
    assert.notEqual(updated, a);
    assert.equal(store.getResource(updated).data.description, '新甲');
    const next = saved.settings.writing;
    for (const item of [next, next.timeline.branches[0].data, next.timeline.checkpoints[0].data]) {
        assert.deepEqual(item.research.aliases, [{ actorId: updated, label: '甲' }]);
        assert.deepEqual(item.research.facts.map(f => f.visibleTo), [[updated], null]);
        assert.deepEqual(item.scenes[0].memory.visibleTo, []);
        assert.equal(item.scenes[0].text, line.scenes[0].text);
        assert.deepEqual(item.scenes[0].versions, data.scenes[0].versions);
        assert.deepEqual(item.review, data.review);
        assert.deepEqual(item.worldInfo, { turnIndex: 1, state: { [sea + ':snow']: clock.state[sea + ':snow'] } });
        assert.deepEqual(item.scenes[0].worldInfo, item.worldInfo);
    }
    assert.deepEqual(store.getConversation(shared.id).settings, settings);
    assert.equal(store.getResource(a).data.description, '旧甲');
    await post({ conversationId: cid, expectedContentRevision: 2 }, 200, 'export');
    const remove = { ...request, contentRevision: 2, characterIds: [], worldbookIds: [] };
    const cleared = (await confirm(remove, await post(remove))).conversation.settings;
    assert.equal(cleared.groupId, undefined);
    assert.equal(cleared.characterId, undefined);
    assert.deepEqual(cleared.worldbookIds, []);
    assert.deepEqual(cleared.writing.worldInfo, { turnIndex: 1, state: {} });
    assert.deepEqual(cleared.writing.research.facts[0].visibleTo, []);
});

test('partial sync keeps missing card files, old linked books and untouched IDs, and bounds text previews', async t => {
    const { store, card, book, create, post, confirm, directories } = await fixture(t);
    const prefix = '海'.repeat(180);
    await Promise.all([card('a.png', prefix + '旧'), card('b.png', '乙', { extensions: { world: '港志' } }),
        book('港志', { 0: { content: '旧港' } }), book('图', { 0: { content: '旧图' } })]);
    const request = await create(['a.png', 'b.png'], ['图']);
    const { settings } = store.getConversation(request.conversationId);
    const [a, b] = store.getResource(settings.groupId).data.members;
    await unlink(join(directories.characters, 'b.png'));
    await unlink(join(directories.worlds, '港志.json'));
    await book('图', { 0: { content: '新图' } });
    await card('a.png', prefix + '新', { scenario: 'apiKey=synthetic-credential', first_mes: 'opaque-secret' });
    Object.assign(request, { syncCharacterIds: ['a.png'], syncWorldbookIds: [] });
    const preview = await post(request);
    assert.equal(preview.worldbooks.length, 2);
    assert.match(preview.changes[0].details[0], /旧.*新/);
    assert.ok(preview.changes[0].details.every(detail => detail.length < 180));
    assert.match(preview.changes[0].details[1], /隐藏/);
    assert.deepEqual(preview.changes.map(c => c.status), ['changed', 'unchanged', 'unchanged', 'unchanged']);
    const next = (await confirm(request, preview)).conversation.settings;
    const members = store.getResource(next.groupId).data.members;
    assert.notEqual(members[0], a);
    assert.equal(members[1], b);
    assert.deepEqual(next.worldbookIds, settings.worldbookIds);
    const syncBook = { ...request, contentRevision: 1, syncCharacterIds: [], syncWorldbookIds: ['图'] };
    const saved = (await confirm(syncBook, await post(syncBook))).conversation.settings;
    assert.equal(saved.groupId, next.groupId);
    assert.notEqual(saved.worldbookIds[0], next.worldbookIds[0]);
    assert.equal(saved.worldbookIds[1], next.worldbookIds[1]);
    assert.equal(store.getResource(saved.worldbookIds[0]).data.entries[0].content, '新图');
});

test('preview binds even non-projected file changes, options, revisions and live resources and rejects active turns', async t => {
    const { store, card, create, post, confirm } = await fixture(t);
    await card('a.png', '甲');
    const request = await create(['a.png']);
    const { conversationId: cid } = request;
    const first = await post(request);
    const before = store.exportData();
    await confirm({ ...request, useWritingTiming: true }, first, 409);
    await confirm({ ...request, characterIds: [] }, first, 409);
    await confirm({ ...request, contentRevision: 1 }, first, 409);
    await card('a.png', '甲', { first_mes: '仅改开场白' });
    await confirm(request, first, 409);
    const second = await post(request);
    await card('a.png', '甲的新描述');
    await confirm(request, second, 409);
    assert.deepEqual(store.exportData(), before);
    const third = await post(request);
    store.updateResource(store.getConversation(cid).settings.characterId, { expectedRevision: 1, name: '新名字' });
    await confirm(request, third, 409);
    const latest = await post(request);
    store.beginTurn(cid, { schemaVersion: 1, type: 'auxiliary', clientRequestId: 'busy', expectedContentRevision: 0 });
    const busy = store.exportData();
    assert.equal((await post(request, 409)).error.code, 'conversation-busy');
    assert.equal((await confirm(request, latest, 409)).error.code, 'conversation-busy');
    assert.deepEqual(store.exportData(), busy);
});

test('a failed SQLite write rolls back allocated cards, group, book, revision and events, then allows retry', async t => {
    const { store, directory, card, book, create, post, confirm } = await fixture(t);
    const request = await create();
    await Promise.all([card('a.png', '甲'), card('b.png', '乙'), book('海', [])]);
    Object.assign(request, { characterIds: ['a.png', 'b.png'], worldbookIds: ['海'] });
    const preview = await post(request);
    const before = store.exportData();
    const events = [];
    const unsubscribe = store.subscribe(event => events.push(event));
    t.after(unsubscribe);
    const db = new DatabaseSync(join(directory, 'store.sqlite'));
    try {
        db.exec('CREATE TRIGGER fail_alloc AFTER INSERT ON resources WHEN json_extract(NEW.data, \'$.versions.1.kind\') = \'worldbook\' BEGIN SELECT RAISE(ABORT, \'opaque-secret\'); END');
        await confirm(request, preview, 500);
        assert.deepEqual(store.exportData(), before);
        assert.deepEqual(events, []);
        db.exec('DROP TRIGGER fail_alloc');
    } finally { db.close(); }
    const { conversation } = await confirm(request, preview);
    assert.equal(conversation.contentRevision, 1);
    assert.equal(store.listResources().length, 4);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'conversation.changed');
    await confirm(request, preview, 409);
});

test('legacy works without sources can bind new material without inheriting namesake permissions', async t => {
    const { store, card, post, confirm } = await fixture(t);
    await card('a.png', '甲');
    const old = store.createResource({ kind: 'character', name: '同名', data: { description: '甲' } });
    const writing = { version: 1, ...line, scenes: [{ ...line.scenes[0], memory: { text: '仅旧角色', sourceText: '旧稿', visibleTo: [old.id] } }] };
    const work = store.createConversation({ title: '老作品', settings: { characterId: old.id, writing } });
    const request = { conversationId: work.id, contentRevision: 0, characterIds: ['a.png'], worldbookIds: [], preview: true };
    const preview = await post(request);
    assert.match(preview.notices.join(''), /来源.*无法核实/);
    const { settings } = (await confirm(request, preview)).conversation;
    assert.notEqual(settings.characterId, old.id);
    assert.deepEqual(settings.writing.scenes[0].memory.visibleTo, []);
    assert.deepEqual(settings.writing.sources, { characterIds: ['a.png'], worldbookIds: [] });
});

test('rejects non-writing conversations, traversal, ambiguous selections, unsupported fields and missing confirmation', async t => {
    const { store, create, post } = await fixture(t);
    const request = await create();
    const chat = store.createConversation();
    const before = store.exportData();
    for (const patch of [{ conversationId: chat.id }, { characterIds: ['../bad.png'] }, { worldbookIds: ['__proto__'] },
        { worldbookIds: ['a', 'a'] }, { syncCharacterIds: ['other.png'] }, { syncWorldbookIds: null }, { preview: false },
        { preview: 1 }, { token: 'opaque-secret' }, { connectionId: 'opaque-secret' }, { writing: line }, { contentRevision: -1 }]) {
        await post({ ...request, ...patch }, 422);
    }
    await post({ ...request, characterIds: ['missing.png'] }, 422);
    assert.deepEqual(store.exportData(), before);
});

test('advanced embedded books bind through the card only, and changing the advanced option invalidates preview', async t => {
    const { store, card, create, post, confirm } = await fixture(t);
    const request = await create();
    await card('a.png', '甲', { character_book: { name: '内志', entries: [{ id: 3, keys: ['雪'], content: '大雪', extensions: { delay: 1 } }] } });
    Object.assign(request, { characterIds: ['a.png'], useWritingWorldInfo: true });
    assert.match((await post(request, 422)).error.message, /延迟/);
    request.useWritingTiming = true;
    const preview = await post(request);
    assert.match(preview.notices.join(''), /内嵌.*高级世界书/);
    assert.deepEqual(preview.worldbooks, [{ name: '内志', entryCount: 1 }]);
    await confirm({ ...request, useWritingWorldInfo: false }, preview, 409);
    const { settings } = (await confirm(request, preview)).conversation;
    assert.deepEqual(settings.writing.sources.worldbookIds, []);
    assert.equal(store.getResource(settings.worldbookIds[0]).data.tavern, true);
    await post({ conversationId: request.conversationId, expectedContentRevision: 1 }, 200, 'export');
});

test('a preview cannot be exchanged between works, altered, or used for two competing confirmations', async t => {
    const { store, card, create, post, confirm } = await fixture(t);
    const first = await create(), second = await create();
    await card('a.png', '新卡');
    first.characterIds = second.characterIds = ['a.png'];
    const preview = await post(first);
    await confirm(second, preview, 409);
    await confirm(first, { token: '0'.repeat(64) }, 409);
    const competing = { ...first, syncCharacterIds: [] };
    const other = await post(competing);
    await confirm(first, preview);
    await confirm(competing, other, 409);
    assert.equal(store.listResources().length, 1);
    assert.equal(store.getConversation(second.conversationId).conversation.contentRevision, 0);
});

test('store rechecks resource versions and idleness inside the transaction before allocating', async t => {
    const { store, create, card } = await fixture(t);
    await card('a.png', '旧卡');
    const { conversationId: cid } = await create(['a.png']);
    const { resourceRefs, characterId } = store.getWritingBinding(cid, 0);
    store.updateResource(characterId, { expectedRevision: 1, name: '修改后' });
    const build = () => assert.fail('stale plan reached allocator');
    assert.throws(() => store.rebindWriting(cid, 0, resourceRefs, build), { code: 'revision-conflict' });
    const current = store.getWritingBinding(cid, 0);
    store.beginTurn(cid, { schemaVersion: 1, type: 'auxiliary', clientRequestId: 'busy', expectedContentRevision: 0 });
    assert.throws(() => store.rebindWriting(cid, 0, current.resourceRefs, build), { code: 'conversation-busy' });
});

test('selective card refresh retains an old implicit book after the link is removed until a full sync', async t => {
    const { card, book, create, post, confirm, store } = await fixture(t);
    await card('a.png', '甲', { extensions: { world: '港志' } });
    await book('港志', { entry: { content: '港口' } });
    const request = await create(['a.png']);
    const original = store.getConversation(request.conversationId).settings;
    await card('a.png', '新甲');
    const selective = { ...request, syncWorldbookIds: [], syncCharacterIds: ['a.png'] };
    const preview = await post(selective);
    assert.match(preview.notices.join(''), /保留旧关联书/);
    assert.deepEqual((await confirm(selective, preview)).conversation.settings.worldbookIds, original.worldbookIds);
    request.contentRevision = 1;
    const full = await post(request);
    assert.equal(full.changes.find(change => change.kind === 'worldbook').status, 'removed');
    assert.deepEqual((await confirm(request, full)).conversation.settings.worldbookIds, []);
});
