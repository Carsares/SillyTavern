import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import express from 'express';
import { write as writeCard } from '../../../src/character-card-parser.js';
import { createConversationServices } from '../../../src/conversation/composition/index.js';
import { createConversationHost } from '../../../src/conversation/host.js';
import encodePng from '../../../src/png/encode.js';

const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
const png = Buffer.from(encodePng([
    { name: 'IHDR', data: header },
    { name: 'IDAT', data: deflateSync(Buffer.from([0, 0, 0, 0, 255])) },
    { name: 'IEND', data: Buffer.alloc(0) },
]));

async function fixture(t, { emptyTower = false } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'writing-transfer-'));
    const calls = [];
    let server;
    const runtimes = new Map();
    const host = createConversationHost({ createServices(options) {
        const services = createConversationServices({ ...options,
            fetch: () => assert.fail('Unexpected provider request'),
            executor: { async runTurn({ requestPlan, beforeRequest, onEvent }) {
                calls.push(JSON.stringify(requestPlan.messages));
                await beforeRequest({ messages: requestPlan.messages });
                await onEvent({ type: 'text.delta', text: '灯亮了。' });
                return { content: '灯亮了。', usage: { input: 1, output: 1 }, finishReason: 'stop' };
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
    const card = (file, name, extensions) => writeFile(join(directories.characters, file), writeCard(png, JSON.stringify({
        spec: 'chara_card_v2', data: { name, description: name + '的角色设定', first_mes: '不应自动导入的开场白', extensions },
    })));
    const book = (name, entries) => writeFile(join(directories.worlds, name + '.json'), JSON.stringify({ entries }));
    await card('post.png', '信使', { world: '港志' });
    await card('keeper.png', '守塔人', { world: '塔志' });
    await book('港志', { fog: { key: ['汽笛'], content: '港口亮起紫灯。', sticky: 3, cooldown: 1 } });
    await book('塔志', emptyTower ? [] : { tower: { key: ['灯塔'], content: '塔高七层。' } });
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
        assert.ok(!/private-agent-key|writing-transfer-|"apiKey"\s*:/.test(raw));
        return result;
    }
    const connect = options => api('/resources', { kind: 'connection', name: '本地测试', data: {
        provider: 'openai', executor: 'pi', type: 'chat', model: 'agent-model', apiKey: 'private-agent-key',
        baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 8192, inputLimit: 8192, outputLimit: 512, maxOutputTokens: 512, workingBudget: 4096,
    } }, 201, options);
    const connection = await connect();
    const { conversation } = await api('/workspace/writing/create', {
        title: '雾港', ...sources, useWritingTiming: true, connectionId: connection.id,
        writing: { kind: 'short', brief: '寻找失物', scenes, activeSceneId: 'tower' },
    }, 201);
    const reader = { account: 'reader' };
    const snapshot = (id, options) => api('/conversations/' + id, undefined, 200, options);
    const inventory = async options => ({
        conversations: await api('/conversations', undefined, 200, options),
        resources: await api('/resources', undefined, 200, options),
    });
    const save = writing => api(`/conversations/${conversation.id}/commands`, {
        type: 'conversation.configure', expectedContentRevision: conversation.contentRevision, settings: { writing },
    });
    return { api, calls, connect, snapshot, inventory, save, connection, conversation, reader,
        wait: (id, account = 'writer') => runtimes.get(join(root, account, 'conversation-v1')).wait(id),
        reopen: () => host.withUserDataChange(accounts.get('reader').directories.root, async () => {}),
        database: () => new DatabaseSync(join(root, 'reader', 'conversation-v1', 'store.sqlite')),
    };
}

const sources = { characterIds: ['post.png', 'keeper.png'], worldbookIds: [] };
const scenes = [{ id: 'pier', title: '码头', text: '小船靠岸。' }, { id: 'tower', title: '灯塔', text: '门已关上。' }];
const at = '2026-12-01T00:00:00.000Z';
const exporting = '/workspace/writing/export';
const importing = '/workspace/writing/import';
const revision = conversation => ({ conversationId: conversation.id, expectedContentRevision: conversation.contentRevision });

function workflow(connectionId) {
    return {
        skills: [{ id: 'style', name: '文风', enabled: true, text: '使用短句', when: 'short', kinds: ['compose'] }],
        steps: ['direct', 'compose', 'direct'].map((kind, i) => ({ id: 'step-' + i, enabled: true, kind, instructions: '续写', connectionId })),
    };
}

// Construct expectations independently for the stored original, portable package and rebound copy.
function manuscript([post, keeper], book, bookRevision, connectionId) {
    function line(brief, turnIndex) {
        const worldInfo = { turnIndex, state: { [book + ':fog']: { activatedTurn: 0, activeUntil: 3, nextEligibleTurn: 4, bookRevision } } };
        return { kind: 'short', activeSceneId: 'tower', brief, worldInfo,
            scenes: [{ ...scenes[0], worldInfo,
                memory: { text: '信使独知暗号', sourceText: scenes[0].text, visibleTo: [post] },
                versions: [{ id: 'v1', label: '初稿', text: brief + '旧稿', at }],
            }, { ...scenes[1], progress: { rotation: 1, location: '塔顶', relationships: '旧识', notes: brief } }],
            review: { checks: ['canon'], instructions: '查证', maxRounds: 1, polish: true,
                models: { review: connectionId, revise: connectionId, polish: connectionId } },
            research: { strict: true, publicBrief: '雾港旧事', aliases: [{ actorId: keeper, label: '老周' }],
                facts: [{ id: 'key', kind: 'canon', text: '钥匙在塔顶', source: '港志上卷', quote: '塔顶藏钥', url: '',
                    at, fromSceneId: 'pier', visibleTo: [keeper], overrides: '' }] },
        };
    }
    return { version: 1, sources, ...line('寻人', 3), workflow: workflow(connectionId),
        timeline: { id: 'main', name: '主线',
            branches: [{ id: 'alt', name: '支线', at, data: line('寻物', 2) }],
            checkpoints: [{ id: 'start', branchId: 'alt', name: '起点', at, data: line('出发', 1) }] } };
}

function portable(writing) {
    const copy = structuredClone(writing);
    for (const step of copy.workflow.steps) delete step.connectionId;
    for (const line of [copy, ...copy.timeline.branches.map(b => b.data), ...copy.timeline.checkpoints.map(c => c.data)]) delete line.review.models;
    return copy;
}

async function transfer(t) {
    const f = await fixture(t);
    const { api, conversation, connection, reader } = f;
    const { worldbookIds, groupId } = conversation.settings;
    const original = await f.snapshot(conversation.id);
    const { members } = original.resources.find(r => r.id === groupId).data;
    const book = await api('/resources/' + worldbookIds[0], { name: '港志修订', expectedRevision: 1 }, 200, { method: 'PATCH' });
    assert.equal(book.revision, 2);
    const writing = manuscript(members, book.id, 2, connection.id);
    const saved = await f.save(writing);
    assert.deepEqual(saved.settings.writing, writing);
    const request = revision(saved.conversation);
    const bundle = await api(exporting, request);
    assert.deepEqual(bundle.writing, portable(manuscript(members, book.id, 1, '')));
    assert.ok(!JSON.stringify(bundle).includes(connection.id));
    assert.deepEqual(bundle.characters.map(r => r.id), members);
    assert.deepEqual(bundle.worldbooks.map(r => r.id), worldbookIds);
    assert.deepEqual(bundle.worldbooks.map(r => r.name), ['港志修订', '塔志']);
    await api('/resources', { kind: 'character', name: '信使', data: { description: '既有角色' } }, 201, reader);
    await api('/workspace/writing/create', { title: '雾港', characterIds: [], worldbookIds: [],
        writing: { kind: 'short', brief: '既有作品', scenes, activeSceneId: 'pier' } }, 201, reader);
    return { ...f, bundle, request, before: await f.inventory(reader) };
}

test('portable writing preserves history and rebinds only fresh account resources after reopen', async t => {
    const { api, reader, snapshot, reopen, inventory, before, bundle, request, conversation, calls, connect, wait } = await transfer(t);
    const source = await inventory();
    const guest = { account: 'guest' };
    await api(exporting, revision(conversation), 409);
    await api(exporting, request, 401, guest);
    await api(importing, { bundle }, 401, guest);
    await api(exporting, request, 404, reader);
    const preview = await api(importing, { bundle, preview: true }, 200, reader);
    assert.deepEqual([preview.title, preview.characters, preview.worldbooks, preview.scenes], ['雾港', 2, 2, 2]);
    assert.match(preview.notices.join(' '), /流程/);
    assert.deepEqual(await inventory(reader), before);
    const { conversationId } = await api(importing, { bundle }, 201, reader);
    await reopen();
    const { settings, resources, conversation: copy } = await snapshot(conversationId, reader);
    assert.notEqual(copy.id, conversation.id);
    assert.equal(copy.title, bundle.title);
    assert.equal(settings.connectionId ?? null, null);
    assert.deepEqual(settings.tools, []);
    const members = resources.find(r => r.id === settings.groupId && r.kind === 'group').data.members;
    assert.equal(settings.characterId, members[0]);
    const ids = [...members, ...settings.worldbookIds, settings.groupId];
    assert.equal(new Set(ids).size, 5);
    assert.equal(resources.length, 5);
    for (const id of ids) {
        assert.ok(!source.resources.some(r => r.id === id));
        assert.ok(copy.resourceRefs.some(ref => ref.id === id && ref.revision === 1));
        await api('/resources/' + id, undefined, 404);
    }
    const rebound = (list, ids, kind) => list.map(({ name, data }, i) => {
        const resource = resources.find(r => r.id === ids[i]);
        assert.equal(resource.kind, kind);
        assert.deepEqual(resource.data, data);
        return { id: ids[i], name, data };
    });
    const writing = manuscript(members, settings.worldbookIds[0], 1, '');
    assert.deepEqual(settings.writing, writing);
    assert.deepEqual(await api(exporting, revision(copy), 200, reader), { ...bundle, writing: portable(writing),
        characters: rebound(bundle.characters, members, 'character'), worldbooks: rebound(bundle.worldbooks, settings.worldbookIds, 'worldbook') });
    const after = await inventory(reader);
    assert.deepEqual(after.conversations.filter(c => c.id !== copy.id), before.conversations);
    assert.deepEqual(after.resources.filter(r => !ids.includes(r.id)), before.resources);
    assert.deepEqual(await inventory(), source);
    assert.deepEqual(calls, []);

    // Reconnect explicitly in the new account and verify the effective audience in model input.
    const local = await connect(reader);
    for (const actorId of members) {
        const { turnId } = await api(`/conversations/${copy.id}/turns`, {
            type: 'auxiliary', clientRequestId: randomUUID(), expectedContentRevision: copy.contentRevision,
            writingTask: { kind: 'direct', sceneId: 'tower', actorId, connectionId: local.id }, content: '继续。',
        }, 202, reader);
        assert.equal((await wait(turnId, reader.account)).status, 'completed');
    }
    assert.match(calls[0], /老周/);
    assert.match(calls[0], /信使独知暗号/);
    assert.doesNotMatch(calls[0], /钥匙在塔顶/);
    assert.match(calls[1], /钥匙在塔顶/);
    assert.doesNotMatch(calls[1], /信使独知暗号/);
});

test('an empty source worldbook survives preview, import, reopen and re-export', async t => {
    const { api, reader, conversation, inventory, database, reopen, snapshot, calls } = await fixture(t, { emptyTower: true });
    const bundle = await api(exporting, revision(conversation));
    const tower = bundle.worldbooks[1];
    assert.equal(tower.name, '塔志');
    assert.deepEqual(tower.data.entries, []);
    const before = await inventory(reader);
    const db = database();
    try {
        const version = db.prepare('PRAGMA data_version');
        const initial = version.get().data_version;
        const preview = await api(importing, { bundle, preview: true }, 200, reader);
        assert.equal(preview.worldbooks, 2);
        assert.equal(version.get().data_version, initial);
    } finally { db.close(); }
    assert.deepEqual(await inventory(reader), before);
    const { conversationId } = await api(importing, { bundle }, 201, reader);
    assert.notEqual(conversationId, conversation.id);
    await reopen();
    const { conversation: copy, settings, resources } = await snapshot(conversationId, reader);
    const id = settings.worldbookIds[1];
    assert.notEqual(id, tower.id);
    assert.deepEqual(resources.find(r => r.kind === 'worldbook' && r.id === id).data, tower.data);
    const exported = await api(exporting, revision(copy), 200, reader);
    assert.deepEqual(exported.worldbooks[1], { ...tower, id });
    assert.deepEqual(calls, []);
});

test('preview and import reject malformed or executable copies without writing', async t => {
    const { api, reader, before, inventory, bundle, connection, database, calls } = await transfer(t);
    const corruptions = {
        'missing sources': b => delete b.writing.sources,
        'missing source list': b => delete b.writing.sources.characterIds,
        'missing entries': b => delete b.worldbooks[1].data.entries,
        'null entries': b => b.worldbooks[1].data.entries = null,
        'dangling fog clock': b => b.worldbooks[0].data.entries = [],
        'invalid placement': b => b.worldbooks[1].data.entries[0].placement = null,
        'duplicate resource': b => b.characters[1].id = b.characters[0].id,
        'invalid actor': b => b.writing.research.aliases[0].actorId = connection.id,
        'secret field': b => b.characters[0].data.apiKey = 'synthetic',
        'executable entry': b => b.worldbooks[0].data.entries[0].regex = true,
        'executable skill': b => b.writing.workflow.skills[0].script = 'run',
        'step connection': b => b.writing.workflow.steps[0].connectionId = connection.id,
        'unknown field': b => b.extra = {},
        'nested timeline': b => b.writing.timeline.branches[0].data.timeline = {},
        'branch audience': b => b.writing.timeline.branches[0].data.scenes[0].memory.visibleTo = ['unknown'],
        'branch version': b => b.writing.timeline.branches[0].data.scenes[0].versions[0].at = 'invalid',
        'branch extension': b => b.writing.timeline.branches[0].data.scenes[0].versions[0].tools = [],
        'checkpoint model': b => b.writing.timeline.checkpoints[0].data.review.models = { review: '', revise: '', polish: connection.id },
        'checkpoint clock': b => Object.values(b.writing.timeline.checkpoints[0].data.scenes[0].worldInfo.state)[0].bookRevision = 2,
        'checkpoint branch': b => b.writing.timeline.checkpoints[0].branchId = 'missing',
    };
    const db = database();
    try {
        const version = db.prepare('PRAGMA data_version');
        const initial = version.get().data_version;
        for (const [name, mutate] of Object.entries(corruptions)) {
            const bad = structuredClone(bundle);
            mutate(bad);
            for (const preview of [true, false]) {
                await t.test((preview ? 'preview ' : 'import ') + name, async () => {
                    const { error } = await api(importing, { bundle: bad, preview }, 422, reader);
                    assert.equal(error.code, 'invalid-writing-bundle');
                });
            }
        }
        await api(importing, { bundle, connectionId: connection.id }, 422, reader);
        assert.equal(version.get().data_version, initial);
    } finally { db.close(); }
    assert.deepEqual(await inventory(reader), before);
    assert.deepEqual(calls, []);
});

test('SQLite failure after the first imported resource leaves no orphan or partial work', async t => {
    const { api, reader, before, inventory, bundle, database, reopen } = await transfer(t);
    const db = database();
    try {
        const count = db.prepare('SELECT COUNT(*) AS n FROM resources');
        const initial = count.get().n;
        assert.equal(initial, before.resources.length);
        db.exec(`CREATE TRIGGER fail_transfer BEFORE INSERT ON resources
            WHEN (SELECT COUNT(*) FROM resources) = ${initial + 1}
            BEGIN SELECT RAISE(ABORT, 'synthetic transfer failure'); END`);
        const { error } = await api(importing, { bundle }, 500, reader);
        assert.equal(error.code, 'workspace-start-failed');
        assert.equal(count.get().n, initial);
        db.exec('DROP TRIGGER fail_transfer');
    } finally { db.close(); }
    await reopen();
    assert.deepEqual(await inventory(reader), before);
    await api(importing, { bundle }, 201, reader);
    assert.equal((await inventory(reader)).resources.length, before.resources.length + 5);
});

test('only an enabled workflow can chain direct, compose and direct preview clocks in one scene', async t => {
    const { api, conversation, connection, calls, save, wait, snapshot } = await fixture(t);
    function start(work, kind, previousTurnId, status = 202) {
        return api(`/conversations/${work.id}/turns`, {
            type: 'auxiliary', clientRequestId: randomUUID(), expectedContentRevision: work.contentRevision,
            writingTask: { kind, sceneId: 'tower', previousTurnId }, content: previousTurnId ? '继续。' : '汽笛响起。',
        }, status);
    }
    async function run(work, kind, previousTurnId) {
        const { turnId } = await start(work, kind, previousTurnId);
        assert.equal((await wait(turnId)).status, 'completed');
        return api('/turns/' + turnId);
    }
    const standalone = await run(conversation, 'direct');
    await start(conversation, 'compose', standalone.id, 400);
    const { conversation: work } = await save({ ...conversation.settings.writing, workflow: workflow(connection.id) });
    const first = await run(work, 'direct');
    const second = await run(work, 'compose', first.id);
    const third = await run(work, 'direct', second.id);
    assert.equal(calls.length, 4);
    assert.equal(Object.keys(first.writingWorldInfo.state).length, 1);
    for (const [i, turn] of [first, second, third].entries()) {
        assert.deepEqual(turn.writingWorldInfo, { turnIndex: i + 1, state: first.writingWorldInfo.state });
        assert.match(calls[i + 1], /紫灯/);
    }
    assert.deepEqual((await snapshot(work.id)).settings.writing.worldInfo, { turnIndex: 0, state: {} });
});
