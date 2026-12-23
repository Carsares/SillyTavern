import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import express from 'express';
import { write as writeCard } from '../../../src/character-card-parser.js';
import { startServer } from '../../../src/conversation/server.js';
import { createConversationServices } from '../../../src/conversation/composition/index.js';
import { createConversationHost } from '../../../src/conversation/host.js';
import { prepareWriting } from '../../../src/conversation/workspace/writing.js';
import encodePng from '../../../src/png/encode.js';
import { startFixture } from './fixture.mjs';

const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
const png = Buffer.from(encodePng([
    { name: 'IHDR', data: header },
    { name: 'IDAT', data: deflateSync(Buffer.from([0, 0, 0, 0, 255])) },
    { name: 'IEND', data: Buffer.alloc(0) },
]));

function sseReply(res, text, finishReason = 'stop') {
    const chunk = delta => ({ id: 'resp', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason: null }] });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', content: '' }))}\n\n`);
    res.write(`data: ${JSON.stringify(chunk({ content: text }))}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`);
    res.end('data: [DONE]\n\n');
}

test('HTTP publicTurn exposes finishReason=length, maxTokensField wire compat, sanitized 429/502 errors and timeoutMs', async t => {
    const root = await mkdtemp(join(tmpdir(), 'backend-fixes-http-'));
    const requests = [];
    let mode = 'length';
    let hits = 0;
    const provider = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        requests.push(body);
        hits++;
        if (mode === 'length') {
            sseReply(res, 'Truncated draft', 'length');
            return;
        }
        if (mode === '429-always') {
            res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Rate limit secret-api-key-999' } }));
            return;
        }
        if (mode === '502-always') {
            res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Bad gateway secret-api-key-999' } }));
            return;
        }
        if (mode === 'hang') {
            const timer = setTimeout(() => { if (!res.writableEnded) res.end(); }, 30000);
            res.once('close', () => clearTimeout(timer));
            return;
        }
        sseReply(res, 'OK', 'stop');
    });
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    const app = await startServer({ port: 0, directory: join(root, 'conversation-v1') });
    t.after(async () => {
        await app.close();
        provider.closeAllConnections();
        await new Promise(resolve => provider.close(resolve));
        await rm(root, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${app.address.port}`;
    const { token } = await (await fetch(`${base}/csrf-token`)).json();
    async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
        const res = await fetch(`${base}/api/conversation/v1${path}`, {
            method,
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
            ...(body === undefined ? {} : { body: JSON.stringify({ schemaVersion: 1, ...body }) }),
        });
        const text = await res.text();
        assert.ok(!text.includes('secret-api-key-999'), `Credential leaked in ${path}`);
        return { status: res.status, value: JSON.parse(text) };
    }
    const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
    const created = await api('/resources', {
        kind: 'connection',
        name: 'Compat connection',
        data: {
            provider: 'openai-compatible',
            executor: 'pi',
            type: 'chat',
            model: 'test-model',
            baseUrl,
            apiKey: 'secret-api-key-999',
            contextWindow: 32000,
            inputLimit: 24000,
            outputLimit: 2048,
            maxOutputTokens: 1024,
            workingBudget: 16000,
            maxTokensField: 'max_tokens',
            compat: { supportsUsageInStreaming: false, supportsStore: true },
            maxRetries: 0,
        },
    });
    assert.equal(created.status, 201);
    const conn = created.value;
    const conv = (await api('/conversations', { title: 'Test', settings: { connectionId: conn.id, memoryFrequency: 1000 } })).value;

    // 1) finishReason === 'length' + maxTokensField/compat on wire
    mode = 'length';
    let snap = (await api(`/conversations/${conv.id}`)).value;
    let started = await api(`/conversations/${conv.id}/turns`, {
        clientRequestId: randomUUID(), expectedContentRevision: snap.conversation.contentRevision, type: 'send', content: 'Generate long',
    });
    assert.equal(started.status, 202);
    await app.services.runtime.wait(started.value.turnId);
    let turn = (await api(`/turns/${started.value.turnId}`)).value;
    assert.equal(turn.status, 'completed');
    assert.equal(turn.finishReason, 'length');
    assert.equal(requests[0].max_tokens, 1024);
    assert.equal(requests[0].max_completion_tokens, undefined);
    assert.equal(requests[0].stream_options, undefined);

    // 2) HTTP 429 mapped cleanly through publicTurn
    mode = '429-always';
    snap = (await api(`/conversations/${conv.id}`)).value;
    started = await api(`/conversations/${conv.id}/turns`, {
        clientRequestId: randomUUID(), expectedContentRevision: snap.conversation.contentRevision, type: 'send', content: 'Hit 429',
    });
    await app.services.runtime.wait(started.value.turnId);
    turn = (await api(`/turns/${started.value.turnId}`)).value;
    assert.equal(turn.status, 'failed');
    assert.equal(turn.finishReason, 'error');
    assert.deepEqual(turn.error, {
        code: 'provider-rate-limited',
        message: '上游模型服务限流（HTTP 429），请稍后重试',
        details: { status: 429, retryable: true, category: 'rate-limit' },
    });

    // 3) HTTP 502 mapped cleanly through publicTurn
    mode = '502-always';
    snap = (await api(`/conversations/${conv.id}`)).value;
    started = await api(`/conversations/${conv.id}/turns`, {
        clientRequestId: randomUUID(), expectedContentRevision: snap.conversation.contentRevision, type: 'send', content: 'Hit 502',
    });
    await app.services.runtime.wait(started.value.turnId);
    turn = (await api(`/turns/${started.value.turnId}`)).value;
    assert.equal(turn.status, 'failed');
    assert.deepEqual(turn.error, {
        code: 'provider-gateway-error',
        message: '上游模型网关异常（HTTP 502），请检查本地代理或稍后重试',
        details: { status: 502, retryable: true, category: 'gateway' },
    });

    // 4) connection.timeoutMs enforced end-to-end
    const fastConn = (await api('/resources', {
        kind: 'connection',
        name: 'Fast timeout connection',
        data: {
            provider: 'openai-compatible',
            executor: 'pi',
            type: 'chat',
            model: 'test-model',
            baseUrl,
            apiKey: 'secret-api-key-999',
            contextWindow: 32000,
            inputLimit: 24000,
            outputLimit: 2048,
            maxOutputTokens: 1024,
            workingBudget: 16000,
            timeoutMs: 60,
            maxRetries: 0,
        },
    })).value;
    const convTimeout = (await api('/conversations', { title: 'Timeout', settings: { connectionId: fastConn.id, memoryFrequency: 1000 } })).value;
    mode = 'hang';
    const beforeTimeout = Date.now();
    started = await api(`/conversations/${convTimeout.id}/turns`, {
        clientRequestId: randomUUID(), expectedContentRevision: 0, type: 'send', content: 'Hang please',
    });
    await app.services.runtime.wait(started.value.turnId);
    turn = (await api(`/turns/${started.value.turnId}`)).value;
    assert.equal(turn.status, 'failed');
    assert.equal(turn.finishReason, 'error');
    assert.deepEqual(turn.error, {
        code: 'provider-timeout',
        message: '模型请求超时，可调大连接超时或更换响应更快的模型',
        details: { retryable: true, category: 'timeout' },
    });
    assert.ok(Date.now() - beforeTimeout < 3000);
    assert.ok(hits >= 4);
});

test('strict viewpoint rewrite strips private research and memories without actorId and isolates actor viewpoint with actorId', async t => {
    const app = await startFixture();
    t.after(() => app.close());
    const { services } = app.application;
    const cards = [
        { kind: 'character', name: '林舟', data: { description: '林舟擅长听风。' } },
        { kind: 'character', name: '沈遥', data: { description: '沈遥藏有密诏。' } },
    ];
    const book = { kind: 'worldbook', name: '站志', data: { entries: [{ id: 'vault', constant: true, content: '密库在站长室下。' }] } };
    const scenes = [
        { id: 's1', title: '序幕', text: '旧稿内容。',
            progress: { rotation: 1, location: '暗房', relationships: '暗通款曲', notes: '作者私密备忘' },
            memory: { text: '作者独知暗门位置。', sourceText: '旧稿内容。', visibleTo: [] } },
        { id: 's2', title: '雨夜', text: '站台灯灭。',
            memory: { text: '公开记忆：站台停电三分钟。', sourceText: '站台灯灭。', visibleTo: null } },
        { id: 's3', title: '当下', text: '两人对视。' },
    ];
    const { build } = prepareWriting(services, {
        title: '雾夜', characters: cards, worldbooks: [book], connectionId: app.connection.id,
        writing: { version: 1, kind: 'fanfic', brief: '作者大纲', activeSceneId: 's3', scenes,
            sources: { characterIds: ['林舟.png', '沈遥.png'], worldbookIds: ['站志'] } },
    });
    const { id } = services.store.createConversationWithResources(build);
    const snap = await app.snapshot(id);
    const [lin, shen] = snap.resources.find(item => item.kind === 'group').data.members;
    const at = '2026-12-01T00:00:00.000Z';
    const research = {
        strict: true,
        publicBrief: '雨夜站台。',
        aliases: [{ actorId: shen, label: '黑衣客' }],
        facts: [
            { id: 'pub', kind: 'canon', text: '公开事实：末班车延误半小时。', source: '时刻表', quote: '', url: '', at, fromSceneId: '', visibleTo: null, overrides: '' },
            { id: 'author-secret', kind: 'canon', text: '作者私有秘密：凶手是车长。', source: '密档', quote: '', url: '', at, fromSceneId: '', visibleTo: [], overrides: '' },
            { id: 'shen-secret', kind: 'canon', text: '仅沈遥知情：怀表里藏着钥匙。', source: '私录', quote: '', url: '', at, fromSceneId: '', visibleTo: [shen], overrides: '' },
            { id: 'lin-secret', kind: 'canon', text: '仅林舟知情：站牌背面有刻痕。', source: '手记', quote: '', url: '', at, fromSceneId: '', visibleTo: [lin], overrides: '' },
        ],
    };
    const configured = await app.api(`/conversations/${id}/commands`, {
        type: 'conversation.configure',
        expectedContentRevision: snap.conversation.contentRevision,
        settings: { writing: { ...snap.settings.writing, research } },
    });
    assert.equal(configured.status, 200);

    // Case 1: rewrite without actorId under strict mode -> only public facts & public memories
    const r1 = await app.api(`/conversations/${id}/turns`, {
        type: 'auxiliary',
        clientRequestId: randomUUID(),
        expectedContentRevision: configured.value.conversation.contentRevision,
        content: '重写选区：站台上一片寂静。',
        writingTask: { kind: 'rewrite', sceneId: 's3' },
    });
    assert.equal(r1.status, 202);
    await app.wait(r1.value.turnId);
    const turn1 = (await app.api(`/turns/${r1.value.turnId}`)).value;
    assert.equal(turn1.status, 'completed');
    assert.equal(turn1.finishReason, 'stop');
    const prompt1 = JSON.stringify(app.captured.at(-1).body.messages);
    const ctx1 = JSON.stringify(turn1.writingContext);
    for (const payload of [prompt1, ctx1]) {
        assert.match(payload, /公开事实：末班车延误半小时/);
        assert.match(payload, /公开记忆：站台停电三分钟/);
        assert.doesNotMatch(payload, /凶手是车长|怀表里藏着钥匙|站牌背面有刻痕|作者独知暗门位置|作者私密备忘|暗通款曲/);
    }

    // Case 2: rewrite with actorId = lin under strict mode -> strict actor viewpoint
    const r2 = await app.api(`/conversations/${id}/turns`, {
        type: 'auxiliary',
        clientRequestId: randomUUID(),
        expectedContentRevision: configured.value.conversation.contentRevision,
        content: '重写林舟的动作。',
        writingTask: { kind: 'rewrite', sceneId: 's3', actorId: lin },
    });
    assert.equal(r2.status, 202);
    await app.wait(r2.value.turnId);
    const turn2 = (await app.api(`/turns/${r2.value.turnId}`)).value;
    assert.equal(turn2.status, 'completed');
    const prompt2 = JSON.stringify(app.captured.at(-1).body.messages);
    const ctx2 = JSON.stringify(turn2.writingContext);
    for (const payload of [prompt2, ctx2]) {
        assert.match(payload, /公开事实：末班车延误半小时/);
        assert.match(payload, /仅林舟知情：站牌背面有刻痕/);
        assert.match(payload, /林舟擅长听风/);
        assert.match(payload, /黑衣客/);
        assert.doesNotMatch(payload, /沈遥|密诏|凶手是车长|怀表里藏着钥匙|作者独知暗门位置|密库在站长室下/);
    }

    // Verify writing-contexts history lists both rewrite turns
    const history = (await app.api(`/conversations/${id}/writing-contexts`)).value;
    assert.deepEqual(history.items.map(item => item.turnId), [turn2.id, turn1.id]);
});

test('scene.publicProjections validates schema, remaps actorIds on export/import and prunes removed actors on rebind', async t => {
    const root = await mkdtemp(join(tmpdir(), 'backend-fixes-proj-'));
    let server;
    const host = createConversationHost({
        createServices(options) {
            return createConversationServices({ ...options, fetch: () => assert.fail('Unexpected provider request') });
        },
    });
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
    for (const [file, name] of [['a.png', '林舟'], ['b.png', '沈遥']]) {
        await writeFile(join(directories.characters, file), writeCard(png, JSON.stringify({ spec: 'chara_card_v2', data: { name, description: name + '设定' } })));
    }
    const app = express();
    app.use('/api/conversation/v1', (req, res, next) => { req.user = accounts.get(req.get('X-Fixture-User')); host.middleware(req, res, next); });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/conversation/v1`;
    async function api(path, body, status = 200, account = 'writer') {
        const res = await fetch(base + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Fixture-User': account },
            body: body === undefined ? undefined : JSON.stringify({ schemaVersion: 1, ...body }),
        });
        const value = await res.json();
        assert.equal(res.status, status, `${path}: ${JSON.stringify(value.error)}`);
        return value;
    }

    const { conversation } = await api('/workspace/writing/create', {
        title: '投影测试',
        characterIds: ['a.png', 'b.png'],
        worldbookIds: [],
        writing: { kind: 'short', brief: '测试', scenes: [{ id: 's1', title: '第一场', text: '正文' }], activeSceneId: 's1' },
    }, 201);
    const snap = await api(`/conversations/${conversation.id}`);
    const [lin, shen] = snap.resources.find(r => r.kind === 'group').data.members;

    // Reject malformed publicProjections (extra keys, wrong types, > 200 items)
    for (const badProjections of [
        'not-array',
        [{ actorId: lin, text: 'a', publicText: 'b', extra: 1 }],
        [{ actorId: '', text: 'a', publicText: 'b' }],
        [{ actorId: lin, text: 123, publicText: 'b' }],
        [{ actorId: lin, text: 'a' }],
        Array.from({ length: 201 }, () => ({ actorId: lin, text: 'a', publicText: 'b' })),
    ]) {
        const badWriting = structuredClone(snap.settings.writing);
        badWriting.scenes[0].publicProjections = badProjections;
        const rejected = await api(`/conversations/${conversation.id}/commands`, {
            type: 'conversation.configure',
            expectedContentRevision: snap.conversation.contentRevision,
            settings: { writing: badWriting },
        }, 422);
        assert.deepEqual(rejected.error.details.fields, ['writing.scenes.publicProjections']);
    }

    // Save valid publicProjections including in a timeline branch
    const at = '2026-12-01T00:00:00.000Z';
    const projections = [
        { actorId: lin, text: '林舟暗自拔刀', publicText: '林舟按住了衣袖' },
        { actorId: shen, text: '沈遥藏好密信', publicText: '沈遥低头喝茶' },
    ];
    const validWriting = structuredClone(snap.settings.writing);
    validWriting.scenes[0].publicProjections = projections;
    validWriting.timeline = {
        id: 'main',
        name: '主线',
        branches: [{
            id: 'alt',
            name: '支线',
            at,
            data: { kind: 'short', brief: '支线', activeSceneId: 's1', scenes: [{ id: 's1', title: '第一场', text: '支线正文', publicProjections: [projections[1]] }] },
        }],
        checkpoints: [],
    };
    const saved = await api(`/conversations/${conversation.id}/commands`, {
        type: 'conversation.configure',
        expectedContentRevision: snap.conversation.contentRevision,
        settings: { writing: validWriting },
    });
    assert.deepEqual(saved.settings.writing.scenes[0].publicProjections, projections);

    // Export -> Import into reader account -> verify actorId remapped and re-export succeeds without 422
    const bundle = await api('/workspace/writing/export', {
        conversationId: conversation.id,
        expectedContentRevision: saved.conversation.contentRevision,
    });
    assert.deepEqual(bundle.writing.scenes[0].publicProjections, projections);

    const imported = await api('/workspace/writing/import', { bundle }, 201, 'reader');
    const readerSnap = await api(`/conversations/${imported.conversationId}`, undefined, 200, 'reader');
    const [newLin, newShen] = readerSnap.resources.find(r => r.kind === 'group').data.members;
    assert.notEqual(newLin, lin);
    assert.notEqual(newShen, shen);
    assert.deepEqual(readerSnap.settings.writing.scenes[0].publicProjections, [
        { actorId: newLin, text: '林舟暗自拔刀', publicText: '林舟按住了衣袖' },
        { actorId: newShen, text: '沈遥藏好密信', publicText: '沈遥低头喝茶' },
    ]);
    assert.deepEqual(readerSnap.settings.writing.timeline.branches[0].data.scenes[0].publicProjections, [
        { actorId: newShen, text: '沈遥藏好密信', publicText: '沈遥低头喝茶' },
    ]);
    const reExported = await api('/workspace/writing/export', {
        conversationId: imported.conversationId,
        expectedContentRevision: readerSnap.conversation.contentRevision,
    }, 200, 'reader');
    assert.deepEqual(reExported.writing.scenes[0].publicProjections, readerSnap.settings.writing.scenes[0].publicProjections);

    // Rebind removing b.png -> prunes removed actor's projection without 422
    const rebindReq = {
        conversationId: conversation.id,
        contentRevision: saved.conversation.contentRevision,
        characterIds: ['a.png'],
        worldbookIds: [],
        preview: true,
    };
    const preview = await api('/workspace/writing/rebind', rebindReq);
    const rebound = await api('/workspace/writing/rebind', { ...rebindReq, preview: false, token: preview.token });
    assert.deepEqual(rebound.conversation.settings.writing.scenes[0].publicProjections, [
        { actorId: lin, text: '林舟暗自拔刀', publicText: '林舟按住了衣袖' },
    ]);
    assert.deepEqual(rebound.conversation.settings.writing.timeline.branches[0].data.scenes[0].publicProjections, []);
});
