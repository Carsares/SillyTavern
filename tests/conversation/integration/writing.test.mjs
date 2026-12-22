import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import express from 'express';
import { write as writeCard } from '../../../src/character-card-parser.js';
import { createConversationServices } from '../../../src/conversation/composition/index.js';
import { createConversationHost } from '../../../src/conversation/host.js';
import encodePng from '../../../src/png/encode.js';

const preview = '/workspace/writing/preview';
const create = '/workspace/writing/create';
const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
const png = Buffer.from(encodePng([
    { name: 'IHDR', data: header },
    { name: 'IDAT', data: deflateSync(Buffer.from([0, 0, 0, 0, 255])) },
    { name: 'IEND', data: Buffer.alloc(0) },
]));

function project(kind, options = {}) {
    return { title: '雾港来信', characterIds: [], worldbookIds: [], ...options,
        writing: { kind, brief: '潮退之前，送出最后一封信。', scenes: [
            { id: 'pier', title: '码头', text: '  有船靠岸。\n\n船上空无一人。' },
            { id: 'tower', title: '灯塔', text: '' },
        ], activeSceneId: 'tower' } };
}

function expectedWriting({ characterIds, worldbookIds, writing }) {
    return { version: 1, ...writing, sources: { characterIds, worldbookIds } };
}

async function fixture(t, { configured = false } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'conversation-writing-'));
    const calls = [];
    let server, writer;
    const host = createConversationHost({ createServices(options) {
        const services = createConversationServices({ ...options,
            fetch: () => assert.fail('Unexpected provider request'),
            executor: { async runTurn({ requestPlan, connection, beforeRequest, onEvent }) {
                calls.push({ model: connection.model, key: connection.apiKey, messages: requestPlan.messages });
                await beforeRequest({ messages: requestPlan.messages });
                await onEvent({ type: 'text.delta', text: '灯亮了。' });
                return { content: '灯亮了。', usage: { input: 1, output: 1 }, finishReason: 'stop' };
            } },
        });
        if (options.directory === join(root, 'writer', 'conversation-v1')) writer = services;
        return services;
    } });
    t.after(async () => {
        try {
            if (server?.listening) {
                const closed = once(server, 'close');
                server.close(); server.closeAllConnections();
                await closed;
            }
        } finally {
            try { await host.close(); } finally { await rm(root, { recursive: true, force: true }); }
        }
    });
    const accounts = new Map();
    for (const name of ['writer', 'reader']) {
        const path = join(root, name);
        const directories = { root: path, characters: join(path, 'characters'), worlds: join(path, 'worlds') };
        await Promise.all([directories.characters, directories.worlds].map(dir => mkdir(dir, { recursive: true })));
        accounts.set(name, { directories });
    }
    const { directories } = accounts.get('writer');
    const settings = configured ? { main_api: 'openai', oai_settings: {
        chat_completion_source: 'custom', custom_model: 'workspace-model', custom_url: 'http://127.0.0.1:9/v1',
        openai_max_context: 8192, openai_max_tokens: 512, prompts: [{ identifier: 'main', role: 'system', content: '海港故事。' }],
    } } : {};
    await writeFile(join(directories.root, 'settings.json'), JSON.stringify(settings));
    if (configured) await writeFile(join(directories.root, 'secrets.json'), JSON.stringify({
        api_key_custom: [{ active: false, value: 'private-inactive-key' }, { active: true, value: 'private-workspace-key' }],
        api_key_openai: [{ active: true, value: 'private-unrelated-key' }],
    }));
    const card = (file, name, extensions) => writeFile(join(directories.characters, file), writeCard(png, JSON.stringify({
        spec: 'chara_card_v2', data: { name, description: name + '的角色设定', first_mes: '不应自动导入的开场白', extensions },
    })));
    const book = (name, entries) => writeFile(join(directories.worlds, name + '.json'), JSON.stringify({ entries }));
    await card('post.png', '信使', { world: '港志' });
    await card('keeper.png', '守塔人', { world: '灯塔史' });
    await book('港志', { 0: { key: ['海港'], constant: true, content: '港口终年有雾。' } });
    await book('灯塔史', { 0: { key: ['塔'], content: '白塔建于冬天。' }, 1: { key: ['光'], content: '灯光是蓝色的。' } });
    const app = express();
    app.use('/api/conversation/v1', (req, res, next) => {
        req.user = accounts.get(req.get('X-Fixture-User'));
        host.middleware(req, res, next);
    });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/conversation/v1`;
    async function api(path, body, status = 200, { account = 'writer', method = body === undefined ? 'GET' : 'POST' } = {}) {
        const response = await fetch(base + path, {
            method, signal: AbortSignal.timeout(5000),
            headers: { 'Content-Type': 'application/json', 'X-Fixture-User': account },
            body: body === undefined ? undefined : JSON.stringify({ schemaVersion: 1, ...body }),
        });
        const raw = await response.text();
        assert.equal(response.status, status, `${path}: ${response.status} ${raw.slice(0, 300)}`);
        assert.doesNotMatch(raw, /private-|conversation-writing-|secrets\.json|"(apiKey|api_key|authorization|password|headers|secret|token)"\s*:/i);
        return JSON.parse(raw);
    }
    async function send(conversation) {
        const { turnId } = await api(`/conversations/${conversation.id}/turns`, {
            type: 'send', clientRequestId: randomUUID(), content: '海港的灯塔', expectedContentRevision: conversation.contentRevision,
        }, 202);
        const result = await writer.runtime.wait(turnId);
        assert.equal(result.status, 'completed', JSON.stringify(result.error));
        return api(`/conversations/${conversation.id}`);
    }
    return { api, calls, directories, card, book, send,
        reopen: () => host.withUserDataChange(directories.root, async () => {}),
        inventory: async () => ({ conversations: await api('/conversations'), resources: await api('/resources') }),
    };
}

function checkNotices(value) {
    assert.ok(Array.isArray(value.notices) && value.notices.every(notice => typeof notice === 'string'));
    assert.doesNotMatch(JSON.stringify(value), /的角色设定|不应自动导入的开场白|港口终年有雾|灯光是蓝色|127\.0\.0\.1:9/);
}

async function createProject(f, body) {
    const result = await f.api(create, body, 201);
    checkNotices(result);
    assert.ok(result.conversationId);
    assert.equal(result.conversationId, result.conversation.id);
    assert.equal(result.conversation.title, body.title);
    assert.equal(result.conversation.contentRevision, 0);
    assert.deepEqual(result.conversation.settings.writing, expectedWriting(body));
    const snapshot = await f.api(`/conversations/${result.conversationId}`);
    assert.deepEqual(snapshot.conversation, result.conversation);
    assert.deepEqual(snapshot.messages, []);
    return snapshot;
}

test('ordinary chat survives writing creation, explicit workspace connection use and reopening', async t => {
    const f = await fixture(t, { configured: true });
    const { conversation } = await f.api('/workspace/start', { characterId: 'post.png', title: '原有对话' }, 201);
    const before = await f.send(conversation);
    assert.deepEqual(before.messages.map(message => message.content), ['海港的灯塔', '灯亮了。']);
    assert.equal(Object.hasOwn(before.settings, 'writing'), false);
    const body = project('continuation', { useWorkspaceConnection: true });
    checkNotices(await f.api(preview, body));
    const writing = await createProject(f, body);
    assert.ok(writing.settings.connectionId);
    assert.equal(f.calls.length, 1);
    const draft = await f.send(writing.conversation);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].model, 'workspace-model');
    assert.equal(f.calls[1].key, 'private-workspace-key');
    assert.deepEqual(draft.settings.writing, expectedWriting(body));
    await f.reopen();
    const after = await f.api(`/conversations/${conversation.id}`);
    assert.deepEqual(after.conversation, before.conversation);
    assert.deepEqual(after.messages, before.messages);
    assert.deepEqual(after.resources, before.resources);
    const list = await f.api('/conversations');
    assert.equal(list.length, 2);
    assert.equal(Object.hasOwn(list.find(item => item.id === conversation.id).settings, 'writing'), false);
    assert.deepEqual(list.find(item => item.id === draft.conversation.id).settings.writing, expectedWriting(body));
});

test('manual writing needs no model, persists edits across a store reopen and rejects stale saves', async t => {
    const f = await fixture(t);
    const body = project('original');
    const summary = await f.api(preview, body);
    checkNotices(summary);
    assert.deepEqual(summary.characters, []);
    assert.deepEqual(summary.worldbooks, []);
    assert.deepEqual(await f.inventory(), { conversations: [], resources: [] });
    const { conversation } = await createProject(f, body);
    assert.equal(conversation.settings.connectionId ?? null, null);
    const path = `/conversations/${conversation.id}`;
    const writing = structuredClone(conversation.settings.writing);
    writing.scenes[1].text = '灯下有一封新信。\n{{user}} 亲启。\n';
    writing.activeSceneId = 'pier';
    const edit = { type: 'conversation.configure', title: '雾港回信', settings: { writing }, expectedContentRevision: conversation.contentRevision };
    const saved = await f.api(path + '/commands', edit);
    assert.equal(saved.conversation.contentRevision, conversation.contentRevision + 1);
    assert.equal(saved.conversation.title, edit.title);
    assert.deepEqual(saved.conversation.settings.writing, writing);
    await f.reopen();
    const stale = await f.api(path + '/commands', { ...edit, title: '过期标题', settings: { writing: conversation.settings.writing } }, 409);
    assert.equal(stale.error.code, 'revision-conflict');
    const reloaded = await f.api(path);
    assert.deepEqual(reloaded.conversation, saved.conversation);
    assert.deepEqual(reloaded.messages, []);
    assert.deepEqual(await f.api('/conversations'), [saved.conversation]);
    assert.deepEqual(await f.api('/conversations', undefined, 200, { account: 'reader' }), []);
    await f.api(path, undefined, 404, { account: 'reader' });
    assert.deepEqual(await f.api('/resources?kind=connection'), []);
    assert.deepEqual(f.calls, []);
});

async function rejectSave(f, conversation, patch, field) {
    const { error } = await f.api(`/conversations/${conversation.id}/commands`, {
        type: 'conversation.configure', expectedContentRevision: conversation.contentRevision, ...patch,
    }, 422);
    assert.match(error.details.fields.join(' '), field);
}

test('writing saves reject malformed manuscripts and invalid titles without committing any part of the edit', async t => {
    const f = await fixture(t);
    const { conversation } = await createProject(f, project('original'));
    const path = `/conversations/${conversation.id}`;
    const { writing } = conversation.settings;
    const [pier, tower] = writing.scenes;
    for (const invalid of [
        null, [], {}, { ...writing, version: 2 }, { ...writing, kind: 'screenplay' }, { ...writing, brief: null },
        { ...writing, scenes: {} }, { ...writing, scenes: [] }, { ...writing, scenes: [null, tower] },
        { ...writing, scenes: [{ ...pier, id: '  ' }, tower] },
        { ...writing, scenes: [{ ...pier, id: 'x'.repeat(257) }, tower] },
        { ...writing, scenes: [{ ...pier, title: 123 }, tower] },
        { ...writing, scenes: [{ ...pier, text: false }, tower] },
        { ...writing, scenes: [pier, tower, { ...pier, text: '同一标识的另一幕' }] },
        { ...writing, activeSceneId: 'missing' },
    ]) {
        await rejectSave(f, conversation, { title: '不应写入的标题', settings: { writing: invalid } }, /writing/);
    }
    for (const title of [null, 42, '', ' \t\n', '雾'.repeat(257)]) {
        await rejectSave(f, conversation, { title, settings: { writing: { ...writing, brief: '不应写入的简述' } } }, /title/);
    }
    await rejectSave(f, conversation, { title: ' ', settings: {} }, /title/);
    await f.reopen();
    assert.deepEqual((await f.api(path)).conversation, conversation);
    assert.deepEqual(f.calls, []);
});

test('writing saves cannot remove or replace the original character and worldbook sources', async t => {
    const f = await fixture(t);
    const body = project('fanfic', { characterIds: ['post.png', 'keeper.png'], worldbookIds: ['灯塔史'] });
    const { conversation } = await createProject(f, body);
    const before = await f.inventory();
    const { writing } = conversation.settings;
    const { sources } = writing;
    for (const replacement of [
        undefined, null, { characterIds: sources.characterIds },
        { ...sources, characterIds: [] }, { ...sources, characterIds: ['keeper.png'] },
        { ...sources, characterIds: sources.characterIds.toReversed() },
        { ...sources, worldbookIds: [] }, { ...sources, worldbookIds: ['港志'] },
    ]) {
        await rejectSave(f, conversation, { settings: { writing: { ...writing, sources: replacement } } }, /sources/);
    }
    await f.reopen();
    assert.deepEqual(await f.inventory(), before);
    assert.deepEqual(f.calls, []);
});

test('ordinary chat can still be configured but cannot acquire forged writing sources through a save', async t => {
    const f = await fixture(t);
    const chat = await f.api('/conversations', { title: '普通会话' }, 201);
    const writing = expectedWriting(project('fanfic', { characterIds: ['post.png'], worldbookIds: ['港志'] }));
    await rejectSave(f, chat, { settings: { writing } }, /sources/);
    const { conversation } = await f.api(`/conversations/${chat.id}/commands`, {
        type: 'conversation.configure', expectedContentRevision: chat.contentRevision, title: '已改名的会话', settings: { tools: [] },
    });
    assert.equal(conversation.title, '已改名的会话');
    assert.equal(Object.hasOwn(conversation.settings, 'writing'), false);
    assert.deepEqual(await f.inventory(), { conversations: [conversation], resources: [] });
    assert.deepEqual(f.calls, []);
});

test('writing saves preserve extension fields and equivalent sources across partial updates', async t => {
    const f = await fixture(t);
    const body = project('fanfic', { characterIds: ['post.png'], worldbookIds: ['灯塔史'] });
    const { conversation } = await createProject(f, body);
    const path = `/conversations/${conversation.id}`;
    const writing = structuredClone(conversation.settings.writing);
    writing.sources = { worldbookIds: body.worldbookIds, characterIds: body.characterIds };
    writing.outline = { chapters: ['退潮', '归航'] };
    writing.scenes[0].notes = ['保留空行'];
    writing.scenes[1].text = '  远处有灯。\n';
    const title = '海'.repeat(256);
    const saved = await f.api(path + '/commands', {
        type: 'conversation.configure', expectedContentRevision: conversation.contentRevision, settings: { writing },
    });
    assert.equal(saved.conversation.contentRevision, conversation.contentRevision + 1);
    assert.equal(saved.conversation.title, conversation.title);
    assert.deepEqual(saved.conversation.settings.writing, writing);
    const updated = await f.api(path + '/commands', {
        type: 'conversation.configure', expectedContentRevision: saved.conversation.contentRevision, title, settings: { variables: { tide: 'low' } },
    });
    await f.reopen();
    const reloaded = await f.api(path);
    assert.deepEqual(reloaded.conversation, updated.conversation);
    assert.equal(reloaded.conversation.title, title);
    assert.deepEqual(reloaded.settings.writing, writing);
    assert.deepEqual(reloaded.settings.variables, { tide: 'low' });
    assert.deepEqual(reloaded.conversation.resourceRefs, conversation.resourceRefs);
    assert.deepEqual(f.calls, []);
});

test('preview is read-only and multi-card writing resolves linked books once while retaining only explicit sources', async t => {
    const f = await fixture(t, { configured: true });
    const body = project('fanfic', { characterIds: ['post.png', 'keeper.png'], worldbookIds: ['港志'] });
    const { root, characters, worlds } = f.directories;
    const files = [join(root, 'settings.json'), join(root, 'secrets.json'), join(characters, 'post.png'), join(characters, 'keeper.png'),
        join(worlds, '港志.json'), join(worlds, '灯塔史.json')];
    const originals = new Map();
    for (const path of files) originals.set(path, await readFile(path));
    const summary = await f.api(preview, body);
    checkNotices(summary);
    assert.deepEqual(summary.characters, [{ name: '信使' }, { name: '守塔人' }]);
    assert.deepEqual(summary.worldbooks.toSorted((a, b) => a.entryCount - b.entryCount), [{ name: '港志', entryCount: 1 }, { name: '灯塔史', entryCount: 2 }]);
    assert.deepEqual(await f.inventory(), { conversations: [], resources: [] });
    const { settings, resources, conversation } = await createProject(f, body);
    assert.equal(settings.connectionId ?? null, null);
    const byId = id => resources.find(resource => resource.id === id);
    const group = byId(settings.groupId);
    assert.equal(group.kind, 'group');
    assert.equal(settings.characterId, group.data.members[0]);
    assert.deepEqual(group.data.members.map(id => byId(id).name), ['信使', '守塔人']);
    assert.deepEqual(group.data.members.map(id => byId(id).data.description), ['信使的角色设定', '守塔人的角色设定']);
    assert.deepEqual(settings.worldbookIds.map(id => byId(id).name).sort(), ['港志', '灯塔史'].sort());
    assert.deepEqual(resources.filter(item => item.kind === 'worldbook').map(item => item.data.entries.length).sort(), [1, 2]);
    for (const resource of resources) {
        assert.ok(conversation.resourceRefs.some(ref => ref.id === resource.id && ref.revision === resource.revision));
    }
    assert.equal((await f.api('/resources')).length, resources.length);
    assert.deepEqual(await f.api('/resources?kind=connection'), []);
    for (const [path, bytes] of originals) assert.deepEqual(await readFile(path), bytes);
    await f.card('keeper.png', '后来替换的角色', {});
    await f.book('灯塔史', { 0: { key: ['塔'], content: '后来改写的设定。' } });
    await f.reopen();
    const reopened = await f.api(`/conversations/${conversation.id}`);
    assert.deepEqual(reopened.settings, settings);
    assert.deepEqual(reopened.resources, resources);
    assert.deepEqual(f.calls, []);
});

test('a selected Agent connection is reused and the real runtime receives the card and linked worldbook', async t => {
    const f = await fixture(t, { configured: true });
    const original = await f.api('/resources', { kind: 'connection', name: '测试连接', data: {
        provider: 'openai', executor: 'pi', type: 'chat', model: 'agent-model', apiKey: 'private-agent-key',
        baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 8192, inputLimit: 8192, outputLimit: 512, maxOutputTokens: 512, workingBudget: 4096,
    } }, 201);
    const connection = await f.api(`/resources/${original.id}`, { expectedRevision: original.revision, name: '已更新的连接' }, 200, { method: 'PATCH' });
    assert.equal(connection.revision, original.revision + 1);
    const body = project('interactive', { connectionId: connection.id, characterIds: ['post.png'] });
    const summary = await f.api(preview, body);
    checkNotices(summary);
    assert.deepEqual(summary.worldbooks, [{ name: '港志', entryCount: 1 }]);
    assert.deepEqual(await f.inventory(), { conversations: [], resources: [connection] });
    const { conversation, resources, settings } = await createProject(f, body);
    assert.equal(settings.connectionId, connection.id);
    assert.ok(conversation.resourceRefs.some(ref => ref.id === connection.id && ref.revision === connection.revision));
    assert.equal(resources.find(item => item.id === settings.characterId).name, '信使');
    assert.equal(settings.groupId ?? null, null);
    assert.deepEqual(await f.api('/resources?kind=connection'), [connection]);
    assert.deepEqual(f.calls, []);
    const after = await f.send(conversation);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].model, 'agent-model');
    assert.equal(f.calls[0].key, 'private-agent-key');
    assert.match(JSON.stringify(f.calls[0].messages), /信使的角色设定/);
    assert.match(JSON.stringify(f.calls[0].messages), /港口终年有雾/);
    assert.deepEqual(after.settings.writing, expectedWriting(body));
    assert.deepEqual(after.messages.map(message => message.content), ['海港的灯塔', '灯亮了。']);
    await rejectBoth(f, { ...body, useWorkspaceConnection: true }, /connectionId|useWorkspaceConnection/);
    await rejectBoth(f, project('short', { connectionId: connection.id }), /connectionId/, { account: 'reader' });
    assert.deepEqual(await f.api('/conversations', undefined, 200, { account: 'reader' }), []);
});

test('a short story can use only a selected worldbook without importing the configured model', async t => {
    const f = await fixture(t, { configured: true });
    const body = project('short', { worldbookIds: ['港志'], useWorkspaceConnection: false });
    const summary = await f.api(preview, body);
    assert.deepEqual(summary.characters, []);
    assert.deepEqual(summary.worldbooks, [{ name: '港志', entryCount: 1 }]);
    const { settings, resources } = await createProject(f, body);
    assert.equal(settings.connectionId ?? null, null);
    assert.equal(settings.characterId ?? null, null);
    assert.equal(settings.groupId ?? null, null);
    assert.equal(settings.worldbookIds.length, 1);
    const book = resources.find(resource => resource.id === settings.worldbookIds[0]);
    assert.equal(book.kind, 'worldbook');
    assert.equal(book.name, '港志');
    assert.equal(book.data.entries[0].content, '港口终年有雾。');
    assert.deepEqual(await f.api('/resources?kind=connection'), []);
    assert.deepEqual(f.calls, []);
});

async function rejectBoth(f, body, field, options) {
    for (const path of [create, preview]) {
        const { error } = await f.api(path, body, 422, options);
        const fields = error.details?.fields;
        assert.ok(Array.isArray(fields) && fields.length > 0, JSON.stringify(error));
        assert.ok(fields.every(value => typeof value === 'string' && value.trim()));
        if (field) assert.match(fields.join(' '), field);
    }
}

test('both writing endpoints require a signed-in account and the supported schema', async t => {
    const f = await fixture(t);
    const body = project('original');
    for (const path of [preview, create]) {
        await f.api(path, body, 401, { account: 'anonymous' });
        const { error } = await f.api(path, { ...body, schemaVersion: 0 }, 409);
        assert.equal(error.code, 'schema-version');
    }
    assert.deepEqual(await f.inventory(), { conversations: [], resources: [] });
});

test('invalid source paths, symlinks and client-supplied credentials cannot leak data or allocate resources', async t => {
    const f = await fixture(t, { configured: true });
    const { root, characters, worlds } = f.directories;
    await writeFile(join(root, 'private-card.png'), await readFile(join(characters, 'post.png')));
    const outside = join(root, 'private-book.json');
    await writeFile(outside, JSON.stringify({ entries: { 0: { key: ['港'], content: 'private-outside-content' } } }));
    await symlink(outside, join(worlds, 'escape.json'));
    const body = project('fanfic', { characterIds: ['post.png'] });
    for (const patch of [
        { characterIds: ['../private-card.png'] }, { characterIds: ['..\\private-card.png'] },
        { characterIds: ['post.json'] }, { worldbookIds: ['港志.json'] },
        { worldbookIds: ['../private-book'] }, { worldbookIds: ['escape'] },
        { apiKey: 'private-client-key' }, { directories: f.directories },
        { writing: { ...body.writing, apiKey: 'private-nested-key' } },
    ]) await rejectBoth(f, { ...body, ...patch });
    assert.deepEqual(await f.inventory(), { conversations: [], resources: [] });
    assert.deepEqual(f.calls, []);
});

test('advanced character and linked book rules return actionable fields before creating any Agent data', async t => {
    const f = await fixture(t, { configured: true });
    await f.card('rule.png', '规则角色', { regex_scripts: [{ disabled: false, findRegex: 'private-regex' }] });
    const body = project('interactive', { characterIds: ['post.png', 'rule.png'], useWorkspaceConnection: true });
    await rejectBoth(f, body, /character|regex/i);
    const changed = { ...body, characterIds: ['post.png', 'keeper.png'] };
    await f.api(preview, changed);
    await f.book('灯塔史', { 0: { key: ['塔'], content: 'private-sticky-content', sticky: 3 } });
    await rejectBoth(f, changed, /worldbook|sticky/i);
    assert.deepEqual(await f.inventory(), { conversations: [], resources: [] });
    assert.deepEqual(f.calls, []);
});

test('invalid scene identity, unsupported kind or unavailable model choices never silently change the project', async t => {
    const f = await fixture(t);
    const body = project('short');
    const { writing } = body;
    const character = await f.api('/resources', { kind: 'character', name: '信使', data: { description: '送信人' } }, 201);
    const image = await f.api('/resources', { kind: 'connection', name: '图片模型', data: {
        provider: 'openai', type: 'image', model: 'local-image', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'private-image-key',
    } }, 201);
    const before = await f.inventory();
    for (const patch of [
        { kind: 'screenplay' }, { activeSceneId: 'missing' },
        { scenes: [...writing.scenes, { ...writing.scenes[0], text: '重复标识' }] },
    ]) await rejectBoth(f, { ...body, writing: { ...writing, ...patch } });
    for (const connectionId of [character.id, image.id, randomUUID()]) await rejectBoth(f, { ...body, connectionId }, /connection/i);
    await rejectBoth(f, { ...body, useWorkspaceConnection: true });
    assert.deepEqual(await f.inventory(), before);
    assert.deepEqual(f.calls, []);
});

test('preview performs no database writes and a failed resource insert rolls back the whole project', async t => {
    const f = await fixture(t, { configured: true });
    await f.api('/conversations', { title: '既有聊天' }, 201);
    const before = await f.inventory();
    const body = project('fanfic', { characterIds: ['post.png', 'keeper.png'], useWorkspaceConnection: true });
    const db = new DatabaseSync(join(f.directories.root, 'conversation-v1', 'store.sqlite'));
    try {
        const version = db.prepare('PRAGMA data_version');
        const initial = version.get().data_version;
        await f.api(preview, body);
        assert.equal(version.get().data_version, initial);
        // Fail only after one real resource insert. A partial commit must not survive a reopen.
        db.exec(`CREATE TRIGGER reject_second_resource BEFORE INSERT ON resources
            WHEN (SELECT COUNT(*) FROM resources) = 1
            BEGIN SELECT RAISE(ABORT, 'private-storage-error'); END`);
        const { error } = await f.api(create, body, 500);
        assert.ok(error.code);
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM resources').get().count, 0);
        assert.equal(version.get().data_version, initial);
        db.exec('DROP TRIGGER reject_second_resource');
    } finally { db.close(); }
    await f.reopen();
    assert.deepEqual(await f.inventory(), before);
    await createProject(f, body);
    assert.deepEqual(f.calls, []);
});
