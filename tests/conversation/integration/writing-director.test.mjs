import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prepareWriting } from '../../../src/conversation/workspace/writing.js';
import { startFixture } from './fixture.mjs';

const pier = { id: 'pier', title: '码头', text: '  有船靠岸。\n\n船上空无一人。' };
const brief = '潮退之前，送出最后一封信。';
const instruction = `作品简述：${brief}\n规则：限知视角。\n当前场景：${pier.title}\n${pier.text}\n停笔要求：信封拆开前停笔。`;
const cards = [
    { kind: 'character', name: '信使', data: { description: '密信藏在左靴', personality: '习惯数台阶', scenario: '曾在盐仓过夜' } },
    { kind: 'character', name: '守塔人', data: { description: '暗门藏在壁炉后', personality: '害怕钟声', scenario: '曾为海盗领航' } },
];
const book = { kind: 'worldbook', name: '港志', data: { entries: [
    { id: 'fog', constant: true, content: '港口终年有雾。' },
    { id: 'blue', keys: ['蓝焰'], content: '白塔即将封港。{{set::port::closed}}', cooldown: 3 },
    { id: 'reef', keys: ['暗礁'], content: '水底有残骸。' },
] } };

async function fixture(t, { connected = true, characters = cards } = {}) {
    const app = await startFixture();
    t.after(() => app.close());
    const services = app.application.services;
    const { build } = prepareWriting(services, {
        title: '雾港来信', characters, worldbooks: [book], connectionId: connected ? app.connection.id : undefined,
        writing: { version: 1, kind: 'short', brief, activeSceneId: pier.id,
            scenes: [pier, { id: 'tower', title: '灯塔', text: '另一幕的暗礁线索' }],
            sources: { characterIds: characters.map(card => card.name + '.png'), worldbookIds: [book.name] } },
    });
    const { id } = services.store.createConversationWithResources(build);
    const before = await app.snapshot(id);
    const members = before.resources.find(resource => resource.kind === 'group')?.data.members ?? [];
    const path = `/conversations/${id}`;
    async function api(route, body, status = 200) {
        const response = await app.api(route, body);
        assert.doesNotMatch(JSON.stringify(response.value), /local-protocol-test-key|private-director-key|"(apiKey|authorization)"\s*:/i);
        assert.equal(response.status, status, `${route}: ${JSON.stringify(response.value.error)}`);
        return response.value;
    }
    async function run(writingTask, content = instruction, revision = before.conversation.contentRevision) {
        const input = { ...request(writingTask, content), expectedContentRevision: revision };
        const { turnId } = await api(path + '/turns', input, 202);
        await app.wait(turnId);
        const turn = await api(`/turns/${turnId}`);
        assert.equal(turn.status, 'completed', JSON.stringify(turn.error));
        assert.equal(turn.content, 'Local answer');
        assert.equal(turn.request.content, content);
        assert.deepEqual(turn.request.writingTask, input.writingTask);
        const { messages } = app.captured.at(-1).body;
        const text = message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('');
        assert.deepEqual(messages.filter(message => message.role === 'user').map(text), [content]);
        return { content: turn.content, prompt: messages.map(text).join('\n') };
    }
    async function unchanged(expected = before) {
        const after = await api(path);
        // Each read allocates a snapshot ID. All persisted state, including world timing, must match.
        assert.deepEqual(after, { ...expected, id: after.id });
    }
    return { app, api, run, unchanged, path, before, members };
}

function request(task, content = instruction) {
    return { type: 'auxiliary', clientRequestId: randomUUID(), expectedContentRevision: 0,
        content, writingTask: { kind: 'direct', sceneId: pier.id, ...task } };
}

test('director follows explicit actor order, isolates private cards and scans each draft without advancing the work', async t => {
    const { app, run, members, unchanged } = await fixture(t);
    assert.equal(members.length, 2);
    let previous = '';
    for (const index of [1, 0, 1]) {
        const content = instruction + previous + (index ? '\n导演指令：点燃蓝焰。' : '\n步间干预：让船离岸。');
        const result = await run({ actorId: members[index] }, content);
        for (const [i, card] of cards.entries()) {
            for (const detail of Object.values(card.data)) assert.equal(result.prompt.includes(detail), i === index, detail);
        }
        assert.match(result.prompt, /港口终年有雾/);
        assert.equal(result.prompt.includes('白塔即将封港'), index === 1);
        assert.doesNotMatch(result.prompt, /另一幕的暗礁线索|水底有残骸/);
        previous += '\n前稿：' + result.content;
        await unchanged();
    }
    assert.equal(app.captured.length, 3);
});

test('narrator receives the cast in project order and uses a selected Agent connection for one task only', async t => {
    const { app, api, run, unchanged } = await fixture(t);
    const other = await api('/resources', { kind: 'connection', name: '短篇专用', data: {
        ...app.connectionData, model: 'story-model', apiKey: 'private-director-key',
    } }, 201);
    const { prompt } = await run({ kind: 'compose', connectionId: other.id }, instruction + '\n写一篇约八百字的短篇。');
    assert.match(prompt, /密信藏在左靴[\s\S]*暗门藏在壁炉后/);
    for (const card of cards) {
        for (const detail of Object.values(card.data)) assert.equal(prompt.split(detail).length, 2, detail);
    }
    assert.doesNotMatch(prompt, /private-director-key|白塔即将封港|水底有残骸/);
    await unchanged();
    await run({ kind: 'direct' });
    assert.deepEqual(app.captured.map(call => call.body.model), ['story-model', app.connectionData.model]);
    await unchanged();
});

test('a model-free, card-free manuscript accepts an explicit connection and reusable editorial tasks', async t => {
    const { app, run, unchanged } = await fixture(t, { connected: false, characters: [] });
    for (const kind of ['compose', 'review', 'revise', 'polish', 'summarize']) {
        const { prompt } = await run({ kind, connectionId: app.connection.id });
        assert.match(prompt, /港口终年有雾/);
        assert.doesNotMatch(prompt, /密信藏在左靴|暗门藏在壁炉后/);
    }
    assert.equal(app.captured.length, 5);
    await unchanged();
});

test('existing chat stays intact and private history does not enter the selected viewpoint', async t => {
    const { app, api, path, before, members, run, unchanged } = await fixture(t);
    const sent = await app.send('旧对话里才有的暗礁坐标', {}, before.conversation.id);
    assert.equal(sent.status, 202);
    assert.equal((await app.wait(sent.value.turnId)).status, 'completed');
    const saved = await api(path);
    assert.deepEqual(saved.messages.map(message => message.content), ['旧对话里才有的暗礁坐标', 'Local answer']);
    assert.equal(saved.settings.worldInfo.turnIndex, 1);
    const { prompt } = await run({ actorId: members[1] }, instruction, saved.conversation.contentRevision);
    assert.doesNotMatch(prompt, /旧对话里才有的暗礁坐标|Local answer|水底有残骸|密信藏在左靴/);
    assert.match(prompt, /暗门藏在壁炉后/);
    await unchanged(saved);
});

test('invalid writing tasks never reach a model or create chat messages', async t => {
    const { app, api, path, before, unchanged } = await fixture(t);
    const reader = await startFixture();
    t.after(() => reader.close());
    const outsider = await api('/resources', { kind: 'character', name: '他作角色', data: { description: '他作秘密' } }, 201);
    const image = await api('/resources', { kind: 'connection', name: '绘图', data: { ...app.connectionData, type: 'image' } }, 201);
    for (const sceneId of ['tower', 'missing']) {
        const { error } = await api(path + '/turns', request({ sceneId }), 409);
        assert.equal(error.code, 'revision-conflict');
    }
    for (const actorId of [before.settings.writing.sources.characterIds[0], outsider.id, before.settings.worldbookIds[0]]) {
        const { error } = await api(path + '/turns', request({ actorId }), 422);
        assert.equal(error.code, 'invalid-member');
    }
    for (const connectionId of [outsider.id, image.id]) {
        await api(path + '/turns', request({ connectionId }), 422);
    }
    await api(path + '/turns', request({ connectionId: reader.connection.id }), 422);
    for (const input of [request({ sceneId: undefined }), request({ kind: 'unknown' }), request({}, '  '), { ...request(), type: 'send' }]) {
        await api(path + '/turns', input, 400);
    }
    const chat = await app.snapshot();
    await api(`/conversations/${chat.conversation.id}/turns`, request(), 422);
    assert.deepEqual((await app.snapshot()).messages, chat.messages);
    assert.deepEqual(app.captured, []);
    assert.deepEqual(reader.captured, []);
    await unchanged();
});

test('an outdated scene revision cannot start generation or overwrite a newer save', async t => {
    const { app, api, before, path, members, unchanged } = await fixture(t);
    const writing = structuredClone(before.settings.writing);
    writing.scenes[0].text += '\n船尾多了一行字。';
    const saved = await api(path + '/commands', { type: 'conversation.configure', settings: { writing }, expectedContentRevision: 0 });
    assert.equal(saved.conversation.contentRevision, 1);
    const stale = await api(path + '/turns', request({ actorId: members[0] }), 409);
    assert.equal(stale.error.code, 'revision-conflict');
    assert.deepEqual(app.captured, []);
    await unchanged(saved);
});

test('a failed override stays failed without falling back to the default connection or editing the work', async t => {
    const { app, api, path, unchanged } = await fixture(t);
    const broken = await api('/resources', { kind: 'connection', name: '失效连接', data: {
        ...app.connectionData, baseUrl: app.connectionData.baseUrl + '/missing', apiKey: 'private-director-key',
    } }, 201);
    const { turnId } = await api(path + '/turns', request({ kind: 'compose', connectionId: broken.id }), 202);
    await app.wait(turnId);
    const turn = await api(`/turns/${turnId}`);
    assert.equal(turn.status, 'failed');
    assert.ok(turn.error.code);
    assert.deepEqual(app.captured.map(call => call.path), ['/v1/missing/chat/completions']);
    await unchanged();
});

test('a running director turn rejects conflicts, stops with a separate partial draft and releases the work', async t => {
    const { app, api, run, path, members, unchanged } = await fixture(t);
    const input = request({ actorId: members[1] }, instruction + '\nWAIT_FOR_STOP');
    const partial = Promise.withResolvers();
    const unsubscribe = app.application.services.store.subscribe(event => {
        if (event.type === 'text.delta') partial.resolve(event.turnId);
    });
    const { turnId } = await api(path + '/turns', input, 202);
    const timeout = setTimeout(() => partial.reject(new Error('No director output')), 5000);
    try {
        assert.equal(await partial.promise, turnId);
        assert.equal((await api(`/turns/${turnId}`)).status, 'generating');
        const replay = await api(path + '/turns', input, 202);
        assert.equal(replay.turnId, turnId);
        assert.equal(replay.replayed, true);
        const busy = await api(path + '/turns', request({ kind: 'compose' }), 409);
        assert.equal(busy.error.code, 'conversation-busy');
    } finally {
        clearTimeout(timeout);
        unsubscribe();
        await api(`/turns/${turnId}/stop`, {});
    }
    await app.wait(turnId);
    const stopped = await api(`/turns/${turnId}`);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.content, 'Local ');
    await unchanged();
    await run({ actorId: members[0] });
    assert.equal(app.captured.length, 2);
    await unchanged();
});
