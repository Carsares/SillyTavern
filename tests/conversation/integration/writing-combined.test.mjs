import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { write as writeCard } from '../../../src/character-card-parser.js';
import { createConversationServices } from '../../../src/conversation/composition/index.js';
import { createConversationHost } from '../../../src/conversation/host.js';
import { cardFile, extractPrompt, parseExtraction, worldbookFile } from '../../../public/shared/conversation/writing-extract.js';
import { selectWorldInfo } from '../../../public/shared/conversation/world-info/index.js';
import { writingCandidate } from '../../../src/conversation/runtime/writing.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'writing-combined-'));
    let server;
    const runtimes = new Map();
    const host = createConversationHost({ createServices(options) {
        const services = createConversationServices({ ...options,
            fetch: () => assert.fail('Unexpected provider request'),
            executor: { async runTurn({ requestPlan, beforeRequest, onEvent }) {
                await beforeRequest({ messages: requestPlan.messages });
                await onEvent({ type: 'text.delta', text: raw });
                return { content: raw, usage: { input: 1, output: 1 }, finishReason: 'stop' };
            } },
        });
        runtimes.set(options.directory, services.runtime);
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
        const result = JSON.parse(raw);
        assert.equal(response.status, status, `${path} expected ${status}, got ${response.status} (${result.error?.code})`);
        assert.ok(!/private-agent-key|writing-combined-|"apiKey"\s*:/.test(raw));
        return result;
    }
    const connect = options => api('/resources', { kind: 'connection', name: '本地测试', data: {
        provider: 'openai', executor: 'pi', type: 'chat', model: 'agent-model', apiKey: 'private-agent-key',
        baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 8192, inputLimit: 8192, outputLimit: 512, maxOutputTokens: 512, workingBudget: 4096,
    } }, 201, options);
    const { id: connectionId } = await connect();
    const reopen = account => host.withUserDataChange(accounts.get(account).directories.root, async () => {});
    const create = async sources => (await api('/workspace/writing/create', {
        title: '归港', connectionId, writing: line, ...options, ...sources,
    }, 201)).conversation;
    const draft = await create({ characterIds: [], worldbookIds: [] });
    const { turnId } = await api('/conversations/' + draft.id + '/turns', {
        type: 'auxiliary', clientRequestId: randomUUID(), expectedContentRevision: 0,
        writingTask: { kind: 'extract', sceneId: 's' }, content: extractPrompt(source),
    }, 202);
    const turn = await runtimes.get(join(directories.root, 'conversation-v1')).wait(turnId);
    assert.equal(turn.status, 'completed', turn.error?.message);
    await reopen('writer');
    const saved = await api('/turns/' + turnId);
    assert.equal(saved.writingContext.kind, 'extract');
    assert.deepEqual(saved.writingContext, turn.writingContext);
    const { characters, entries } = parseExtraction(saved.content, source);
    const card = (file, character, extra = {}) => {
        const v2 = cardFile(character);
        Object.assign(v2.data, extra);
        return writeFile(join(directories.characters, file), writeCard(png, JSON.stringify(v2)));
    };
    const path = join(directories.worlds, '港志.json');
    const book = worldbookFile(entries);
    await writeFile(path, JSON.stringify(book));
    const actor = (description, name = '灯志') => card('甲.png', { ...characters[0], description }, {
        extensions: { world: '港志' },
        character_book: { name, entries: [{ id: 7, keys: ['/灯[0-9]+/u'], enabled: true, use_regex: true,
            content: '亮起蓝光', extensions: { delay: 1, sticky: 2, cooldown: 1 } }] },
    });
    await Promise.all([actor(characters[0].description), card('乙.png', characters[1]), card('丙.png', characters[1])]);
    const rebind = async (conversationId, contentRevision, sources, syncWorldbookIds = []) => {
        const request = { conversationId, contentRevision, ...options, ...sources, syncCharacterIds: ['甲.png'], syncWorldbookIds };
        const route = '/workspace/writing/rebind';
        const { token } = await api(route, { ...request, preview: true });
        assert.ok(token);
        const before = await api('/conversations/' + conversationId);
        assert.equal(before.conversation.contentRevision, contentRevision);
        await api(route, { ...request, preview: false, token });
        return api('/conversations/' + conversationId);
    };
    return { api, actor, saveCard: extra => card('甲.png', characters[0], extra), path, create, connect, connectionId, rebind, reopen };
}

const source = '林舟是守灯人。白芷是船长。雾港终年有雾。';
const raw = JSON.stringify({
    characters: ['林舟是守灯人。', '白芷是船长。'].map(quote => ({
        name: quote.slice(0, 2), description: quote.slice(3, -1), personality: '', scenario: '', quote,
    })),
    entries: [{ title: '雾港', keys: ['雾港'], content: '终年有雾', quote: '雾港终年有雾。' }],
});
const options = { useWritingTiming: true, useWritingWorldInfo: true };
const line = { kind: 'short', brief: '', scenes: [{ id: 's', title: '夜', text: '靠岸。' }], activeSceneId: 's' };
const at = '2026-01-01T00:00:00Z';
const reader = { account: 'reader' };
const resource = (snapshot, id) => snapshot.resources.find(item => item.id === id);
const members = snapshot => resource(snapshot, snapshot.settings.groupId).data.members;
const books = snapshot => snapshot.settings.worldbookIds.map(id => resource(snapshot, id));
const lines = writing => [writing, writing.timeline.branches[0].data, writing.timeline.checkpoints[0].data];

for (const sameName of [false, true]) {
    test('仅刷新角色时冻结已离线的关联书' + (sameName ? '，同名内嵌书不得替代' : '，保留独立内嵌书'), { timeout: 15000 }, async t => {
        const { api, actor, path, create, rebind } = await fixture(t);
        const sources = { characterIds: ['甲.png'], worldbookIds: [] };
        if (sameName) await actor('旧版', '港志');
        const { id } = await create(sources);
        const original = await api('/conversations/' + id);
        assert.deepEqual(books(original).map(b => b.name), sameName ? ['港志'] : ['港志', '灯志']);
        assert.equal(books(original)[0].data.entries[0].content, '终年有雾');
        await unlink(path);
        await actor('新版', sameName ? '港志' : '灯志');
        const updated = await rebind(id, 0, sources);
        assert.equal(resource(updated, updated.settings.characterId).data.description, '新版');
        assert.deepEqual(books(updated), books(original));
        if (sameName) {
            const explicit = { ...sources, worldbookIds: ['港志'] };
            await api('/workspace/writing/rebind', { conversationId: id, contentRevision: 1, ...options, ...explicit,
                preview: true, syncCharacterIds: ['甲.png'], syncWorldbookIds: ['港志'] }, 422);
            await writeFile(path, JSON.stringify({ entries: { fog: { key: ['雾港'], content: '雾散了' } } }));
            const synced = await rebind(id, 1, explicit, ['港志']);
            assert.deepEqual(books(synced).map(book => book.data.entries[0].content), ['雾散了']);
            assert.notEqual(books(synced)[0].id, books(original)[0].id);
        }
    });
}

function manuscript(actor, removed, clock, connections) {
    const data = index => {
        const [model, first, second] = connections;
        const scene = line.scenes[0];
        return {
            ...line, worldInfo: clock,
            scenes: [{ ...scene, worldInfo: clock,
                versions: [{ id: 'v', label: '初稿', text: '旧稿' + index, at }],
                memory: { text: '约定', sourceText: scene.text, visibleTo: removed ? [removed] : [] } }],
            research: { strict: true, publicBrief: '',
                aliases: [{ actorId: actor, label: '守灯人' }, ...(removed ? [{ actorId: removed, label: '船长' }] : [])],
                facts: [{ id: 'k', kind: 'canon', text: '暗号' + index, category: 'secret', visibleTo: removed ? [actor, removed] : [actor],
                    source: '', url: '', quote: '', at, overrides: '', fromSceneId: '' }] },
            review: { checks: ['canon'], instructions: '', maxRounds: 1, polish: true,
                models: { review: model, revise: first, polish: second },
                reviewers: [
                    { name: '史实', checks: ['canon'], instructions: '', when: 'always', connectionId: first },
                    { name: '文风', checks: ['style'], instructions: '', when: 'if-pass', connectionId: second },
                ] },
        };
    };
    return { ...data(0), timeline: { id: 'a', name: '主线',
        branches: [{ id: 'b', name: '分支', at, data: data(1) }],
        checkpoints: [{ id: 'c', branchId: 'b', name: '存档', at, data: data(2) }] } };
}

test('提取、选择性换绑、跨账号迁移后重映射各线秘密和计时，拒绝夹带模型与配置', { timeout: 20000 }, async t => {
    const { api, actor, create, connect, connectionId, rebind, reopen } = await fixture(t);
    const connections = [connectionId, (await connect()).id, (await connect()).id];
    assert.equal(new Set(connections).size, 3);
    const { id } = await create({ characterIds: ['甲.png', '乙.png'], worldbookIds: [] });
    const original = await api('/conversations/' + id);
    const [a, b] = members(original);
    const [, lamp] = books(original);
    const select = (snapshot, clock, text) => selectWorldInfo(books(snapshot), { ...clock, history: [text] });
    const initial = original.settings.writing;
    assert.deepEqual(select(original, initial.worldInfo, '灯42').entries, []);
    const ready = writingCandidate(initial);
    assert.deepEqual(select(original, ready, '灯').entries, []);
    const hit = select(original, ready, '灯42');
    assert.deepEqual(hit.entries.map(e => e.content), ['亮起蓝光']);
    const clock = writingCandidate({ worldInfo: ready }, hit.effects);
    assert.deepEqual(Object.keys(clock.state), [lamp.id + ':7']);
    const writing = { ...initial, ...manuscript(a, b, clock, connections) };
    await api('/conversations/' + id + '/commands', {
        type: 'conversation.configure', expectedContentRevision: 0, settings: { writing },
    });
    await actor('新任守灯人');
    const sources = { characterIds: ['丙.png', '甲.png'], worldbookIds: [] };
    const updated = await rebind(id, 1, sources);
    const [replacement, refreshed] = members(updated);
    assert.equal(resource(updated, replacement).name, resource(original, b).name);
    assert.equal(new Set([a, b, replacement, refreshed]).size, 4);
    assert.deepEqual(books(updated), books(original));
    const expected = { ...initial, sources, ...manuscript(refreshed, null, clock, connections) };
    assert.deepEqual(updated.settings.writing, expected);
    const bundle = await api('/workspace/writing/export', { conversationId: id, expectedContentRevision: 2 });
    const cleared = ['', '', ''];
    const portable = { ...expected, ...manuscript(refreshed, null, clock, cleared) };
    for (const data of lines(portable)) {
        delete data.review.models;
        for (const reviewer of data.review.reviewers) delete reviewer.connectionId;
    }
    assert.deepEqual(bundle.writing, portable);
    for (const key of connections) assert.ok(!JSON.stringify(bundle).includes(key));
    const transfer = (value, preview, status) => api('/workspace/writing/import', { bundle: value, preview }, status, reader);
    const inventory = async () => Promise.all(['/resources', '/conversations'].map(path => api(path, undefined, 200, reader)));
    const before = await inventory();
    for (const change of [
        value => lines(value.writing)[0].review.models = { review: '', revise: '', polish: connectionId },
        value => lines(value.writing)[1].review.reviewers[1].connectionId = connections[2],
        value => lines(value.writing)[2].review.reviewers[0].connectionId = connections[1],
        value => lines(value.writing)[2].review.reviewers[0].headers = {},
        value => lines(value.writing)[1].research.facts[0].category = 'unknown',
        value => value.worldbooks[1].data.entries[0].keys = ['/(?=灯)/'],
        value => value.characters[0].data.extensions = { regex_scripts: [{}] },
    ]) {
        const bad = structuredClone(bundle);
        change(bad);
        for (const preview of [true, false]) await transfer(bad, preview, 422);
    }
    const preview = await transfer(bundle, true, 200);
    assert.equal(preview.worldbooks, 2);
    assert.deepEqual(await inventory(), before);
    const { conversationId } = await transfer(bundle, false, 201);
    await reopen('reader');
    const copy = await api('/conversations/' + conversationId, undefined, 200, reader);
    assert.equal(copy.settings.connectionId ?? null, null);
    for (const item of copy.resources) assert.ok(!updated.resources.some(old => old.id === item.id));
    const [, importedActor] = members(copy);
    const [, importedLamp] = books(copy);
    assert.deepEqual(importedLamp.data, lamp.data);
    const remapped = { ...clock, state: { [importedLamp.id + ':7']: clock.state[lamp.id + ':7'] } };
    assert.deepEqual(copy.settings.writing, { ...expected, ...manuscript(importedActor, null, remapped, cleared) });
    for (const data of lines(copy.settings.writing)) {
        const active = data.worldInfo;
        assert.deepEqual(select(copy, active, '').entries.map(e => e.content), ['亮起蓝光']);
        const cooldown = writingCandidate(data);
        assert.deepEqual(select(copy, cooldown, '灯42').entries, []);
        const next = writingCandidate({ worldInfo: cooldown });
        assert.deepEqual(select(copy, next, '灯42').effects.map(e => e.entryId), ['7']);
    }
});

test('只取角色基础资料跳过扩展和自动关联，仍校验基础正文及手选书', { timeout: 15000 }, async t => {
    const { api, saveCard, path } = await fixture(t);
    const preview = '/workspace/writing/preview';
    const create = '/workspace/writing/create';
    const request = { title: '灯', writing: line, ...options, characterIds: ['甲.png'], worldbookIds: ['港志'] };
    const basic = { ...request, basicCharactersOnly: true };
    const data = { description: '守灯人', personality: '沉稳', scenario: '海边' };
    const save = extra => saveCard({ ...data, ...extra });
    const extensions = { world: '缺书', depth_prompt: { prompt: '隐藏提示' }, regex_scripts: [{ disabled: false }] };
    for (const value of [{ world: '缺书' }, { depth_prompt: extensions.depth_prompt }, extensions]) {
        await save({ extensions: value, character_book: { name: '内嵌', entries: [] } });
        await api(preview, request, 422);
        const result = await api(preview, basic);
        assert.deepEqual(result.worldbooks.map(book => book.name), ['港志']);
        assert.match(result.notices.join(''), /只取角色基础资料.*深度提示.*手选世界书/);
    }
    await api(create, request, 422);
    const created = await api(create, basic, 201);
    assert.match(created.notices.join(''), /只取角色基础资料/);
    const snapshot = await api('/conversations/' + created.conversationId);
    assert.deepEqual(resource(snapshot, snapshot.settings.characterId).data, data);
    assert.deepEqual(books(snapshot).map(book => book.name), ['港志']);
    assert.doesNotMatch(JSON.stringify(snapshot), /basicCharactersOnly|隐藏提示|regex_scripts|缺书/);
    await api(preview, request, 422);
    await api(preview, { ...basic, characterIds: ['../甲.png'] }, 422);
    await api(create, { ...basic, worldbookIds: ['内嵌'] }, 422);
    await writeFile(path, JSON.stringify({ entries: { x: { key: ['灯'], content: '{{unsafe}}' } } }));
    await api(preview, basic, 422);
    for (const description of ['{{unsafe}}', '灯'.repeat(100001)]) {
        await save({ description });
        await api(preview, { ...basic, worldbookIds: [] }, 422);
    }
    await save({});
    for (const basicCharactersOnly of [null, 1, 'true']) {
        await api(preview, { ...basic, worldbookIds: [], basicCharactersOnly }, 422);
    }
});

test('基础资料调整绑定预览开关，部分同步冻结旧书，全部同步解除旧关联', { timeout: 15000 }, async t => {
    const { api, create, saveCard, path, reopen } = await fixture(t);
    const sources = { characterIds: ['甲.png', '乙.png'], worldbookIds: [] };
    const { id } = await create(sources);
    const route = '/workspace/writing/rebind';
    const snapshot = () => api('/conversations/' + id);
    const before = await snapshot();
    await unlink(path);
    await saveCard({ description: '新版' });
    const request = { ...sources, ...options, conversationId: id, contentRevision: 0, syncCharacterIds: ['甲.png'], syncWorldbookIds: [] };
    const partial = { ...request, basicCharactersOnly: true };
    await api(route, { ...request, preview: true, basicCharactersOnly: 'false' }, 422);
    const preview = await api(route, { ...partial, preview: true });
    assert.match(preview.notices.join(''), /只取角色基础资料.*保留 2 本旧关联书快照/);
    await api(route, { ...request, preview: false, token: preview.token }, 409);
    await reopen('writer');
    const rejected = await snapshot();
    assert.deepEqual(rejected.conversation, before.conversation);
    assert.deepEqual(rejected.resources, before.resources);
    await api(route, { ...partial, preview: false, token: preview.token });
    const updated = await snapshot();
    assert.deepEqual(books(updated), books(before));
    assert.equal(resource(updated, members(updated)[0]).data.description, '新版');
    assert.equal(members(updated)[1], members(before)[1]);
    await saveCard({ description: '再版', extensions: { world: '缺书' } });
    const full = { ...sources, ...options, conversationId: id, contentRevision: 1 };
    await api(route, { ...full, preview: true }, 422);
    const basic = { ...full, basicCharactersOnly: true };
    const result = await api(route, { ...basic, preview: true });
    assert.match(result.notices.join(''), /解除 2 本旧关联书/);
    assert.equal(result.changes.filter(change => change.status === 'removed').length, 2);
    await api(route, { ...basic, preview: false, token: result.token });
    assert.deepEqual(books(await snapshot()), []);
});
