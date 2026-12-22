import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from 'express';
import { createWorkspaceRouter } from '../../../src/conversation/workspace-resources.js';
import { startFixture } from './fixture.mjs';

const scene = { id: 'station', title: '候车', text: '林舟只知道来人姓沈。' };
const entry = { key: ['汽笛'], content: '末班车亮起紫灯。', sticky: 2, cooldown: 1 };

async function fixture(t) {
    const app = await startFixture();
    t.after(() => app.close());
    // The standalone test server lacks authenticated imports. Mount the host's
    // workspace routes against the same temporary store and local model.
    const directories = { root: app.root, worlds: join(app.root, 'worlds') };
    await mkdir(directories.worlds);
    const book = value => writeFile(join(directories.worlds, '站志.json'), JSON.stringify({ entries: { 0: value } }));
    await book(entry);
    const host = express();
    host.use('/workspace', (req, res, next) => { req.user = { directories }; next(); }, createWorkspaceRouter(app.application.services));
    const server = host.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, 'listening');
    async function workspace(action, useWritingTiming, status) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/workspace/writing/${action}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
            body: JSON.stringify({ schemaVersion: 1, title: '末班车', characterIds: [], worldbookIds: ['站志'],
                useWritingTiming, connectionId: app.connection.id,
                writing: { kind: 'short', brief: '寻找失物', activeSceneId: scene.id, scenes: [scene] } }),
        });
        const body = await response.json();
        assert.equal(response.status, status, JSON.stringify(body.error));
        return body;
    }
    const create = async () => app.snapshot((await workspace('create', true, 201)).conversationId);
    function start(snapshot, kind, content, previousTurnId) {
        return app.api(`/conversations/${snapshot.conversation.id}/turns`, {
            type: 'auxiliary', clientRequestId: randomUUID(), expectedContentRevision: snapshot.conversation.contentRevision,
            writingTask: { kind, sceneId: snapshot.settings.writing.activeSceneId, previousTurnId }, content,
        });
    }
    async function run(snapshot, kind, content, previousTurnId) {
        const { status, value } = await start(snapshot, kind, content, previousTurnId);
        assert.equal(status, 202, JSON.stringify(value.error));
        await app.wait(value.turnId);
        const { value: turn } = await app.api(`/turns/${value.turnId}`);
        assert.equal(turn.status, 'completed', JSON.stringify(turn.error));
        return { turn, prompt: JSON.stringify(app.captured.at(-1).body.messages) };
    }
    function save(snapshot, patch) {
        return app.api(`/conversations/${snapshot.conversation.id}/commands`, {
            type: 'conversation.configure', expectedContentRevision: snapshot.conversation.contentRevision,
            settings: { writing: { ...snapshot.settings.writing, ...patch } },
        });
    }
    async function unchanged(snapshot) {
        const after = await app.snapshot(snapshot.conversation.id);
        assert.deepEqual(after, { ...snapshot, id: after.id });
    }
    return { app, book, workspace, create, start, run, save, unchanged };
}

test('workspace timing requires explicit consent and still rejects unsupported Tavern rules', async t => {
    const { app, book, workspace } = await fixture(t);
    const before = (await app.api('/conversations')).value;
    for (const action of ['preview', 'create']) {
        for (const flag of [undefined, false, 'true']) await workspace(action, flag, 422);
        for (const extra of [{ delay: 1 }, { use_regex: true }, { cooldown: -1 }, { sticky: 1.5 }]) {
            await book({ ...entry, ...extra });
            await workspace(action, true, 422);
        }
        await book(entry);
    }
    const preview = await workspace('preview', true, 200);
    assert.match(preview.notices.join(' '), /采纳.*消息/);
    assert.deepEqual((await app.api('/conversations')).value, before);
    await book({ ...entry, sticky: 0, duration: 2 });
    const { conversationId } = await workspace('create', true, 201);
    const saved = await app.snapshot(conversationId);
    const [converted] = saved.resources.find(resource => resource.kind === 'worldbook').data.entries;
    assert.equal(converted.duration, 2);
    assert.equal(converted.cooldown, 1);
    assert.deepEqual(saved.settings.writing.worldInfo, { turnIndex: 0, state: {} });
    assert.deepEqual(app.captured, []);
});

test('only an explicit save adopts the last preview clock and cooldown survives the save', async t => {
    const { app, create, run, save, unchanged } = await fixture(t);
    const work = await create();
    const first = await run(work, 'direct', '汽笛响起，留下黑色信封。');
    assert.match(first.prompt, /紫灯/);
    assert.equal(first.turn.writingWorldInfo?.turnIndex, 1);
    const discarded = await run(work, 'compose', '沈女士上车。');
    assert.doesNotMatch(discarded.prompt, /紫灯/);
    assert.deepEqual(discarded.turn.writingWorldInfo, { turnIndex: 1, state: {} });
    const second = await run(work, 'direct', '沈女士上车。', first.turn.id);
    assert.match(second.prompt, /紫灯/);
    assert.doesNotMatch(second.prompt, /黑色信封/);
    const worldInfo = second.turn.writingWorldInfo;
    assert.equal(worldInfo.turnIndex, 2);
    assert.deepEqual(worldInfo.state, first.turn.writingWorldInfo.state);
    await unchanged(work);

    const adopted = { ...scene, text: scene.text + second.turn.content, worldInfo };
    const result = await save(work, { scenes: [adopted], worldInfo });
    assert.equal(result.status, 200, JSON.stringify(result.value.error));
    const saved = await app.snapshot(work.conversation.id);
    assert.deepEqual(saved.settings.writing.worldInfo, worldInfo);
    assert.deepEqual(saved.settings.worldInfo, work.settings.worldInfo);
    for (const kind of ['review', 'revise', 'polish', 'summarize']) {
        const { turn } = await run(saved, kind, '检查汽笛。');
        assert.equal(turn.writingWorldInfo, undefined);
    }
    const third = await run(saved, 'direct', '汽笛再次响起。');
    assert.doesNotMatch(third.prompt, /紫灯/);
    assert.equal(third.turn.writingWorldInfo.turnIndex, 3);
    const fourth = await run(saved, 'direct', '汽笛再次响起。', third.turn.id);
    assert.match(fourth.prompt, /紫灯/);
    assert.equal(fourth.turn.writingWorldInfo.turnIndex, 4);
    await unchanged(saved);
});

test('a previous turn cannot donate timing across accounts, works, kinds or revisions', async t => {
    let foreignId;
    await t.test('create a completed turn in a separate account store', async child => {
        const donor = await fixture(child);
        foreignId = (await donor.run(await donor.create(), 'direct', '汽笛。')).turn.id;
        assert.ok(foreignId);
    });
    const { app, create, start, run, save, unchanged } = await fixture(t);
    const work = await create();
    const other = await create();
    const { turn } = await run(work, 'direct', '汽笛响起。');
    const composed = await run(work, 'compose', '汽笛响起。');
    async function reject(snapshot, id, status = 409, kind = 'direct') {
        const response = await start(snapshot, kind, '继续。', id);
        assert.equal(response.status, status, JSON.stringify(response.value));
        await unchanged(snapshot);
    }
    await reject(other, turn.id);
    await reject(work, composed.turn.id);
    await reject(work, foreignId, 404);
    await reject(work, turn.id, 400, 'compose');
    const changed = await save(work, { brief: '改稿' });
    assert.equal(changed.status, 200);
    await reject(changed.value, turn.id);
    assert.equal(app.captured.length, 2);
});

test('editing an earlier scene uses only its adopted clock or the nearest previous one', async t => {
    const { create, run, save, unchanged } = await fixture(t);
    const work = await create();
    const { turn } = await run(work, 'direct', '汽笛。');
    const middle = { id: 'platform', title: '站台', text: '有人挥手。' };
    const last = { id: 'exit', title: '出口', text: '未来私稿', worldInfo: { turnIndex: 7, state: {} } };
    const first = { ...scene, worldInfo: turn.writingWorldInfo };
    const saved = await save(work, { activeSceneId: middle.id, scenes: [first, middle, last], worldInfo: last.worldInfo });
    assert.equal(saved.status, 200, JSON.stringify(saved.value.error));
    const earlier = await run(saved.value, 'compose', '继续挥手。');
    assert.match(earlier.prompt, /紫灯/);
    assert.doesNotMatch(earlier.prompt, /未来私稿/);
    assert.equal(earlier.turn.writingWorldInfo.turnIndex, 2);
    await unchanged(saved.value);
    const empty = await save(saved.value, { activeSceneId: scene.id, scenes: [scene, middle, last] });
    assert.equal(empty.status, 200);
    const initial = await run(empty.value, 'direct', '进站。');
    assert.deepEqual(initial.turn.writingWorldInfo, { turnIndex: 1, state: {} });
});

test('invalid clocks, audiences and nested or excess snapshots reject the whole edit', async t => {
    const { app, create, save, unchanged } = await fixture(t);
    const work = await create();
    const { kind, brief, scenes, activeSceneId, worldInfo } = work.settings.writing;
    const data = { kind, brief, scenes, activeSceneId, worldInfo };
    const snapshot = { at: '2026-12-01T00:00:00.000Z', name: '存档', data };
    const branches = Array.from({ length: 11 }, (_, i) => ({ ...snapshot, id: 'line-' + i }));
    const checkpoints = Array.from({ length: 24 }, (_, i) => ({ ...snapshot, id: 'point-' + i, branchId: 'main' }));
    const timeline = { id: 'main', name: '主线', branches, checkpoints };
    const full = await save(work, { timeline });
    assert.equal(full.status, 200, JSON.stringify(full.value.error));
    assert.deepEqual(full.value.settings.writing.timeline, timeline);
    for (const patch of [
        { worldInfo: { turnIndex: -1, state: {} } },
        { scenes: [{ ...scene, progress: { rotation: 0.5, location: '', relationships: '', notes: '' } }] },
        { scenes: [{ ...scene, memory: { text: '密语', sourceText: scene.text, visibleTo: [app.connection.id] } }] },
        { timeline: { ...timeline, branches: [...branches, { ...snapshot, id: 'overflow' }] } },
        { timeline: { ...timeline, checkpoints: [...checkpoints, { ...checkpoints[0], id: 'overflow' }] } },
        { timeline: { ...timeline, checkpoints: [{ ...checkpoints[0], branchId: 'unknown' }] } },
        { timeline: { ...timeline, branches: [{ ...branches[0], data: { ...data, timeline } }] } },
        { timeline: { ...timeline, branches: [{ ...branches[0], data: { ...data, connectionId: app.connection.id } }] } },
    ]) {
        const result = await save(full.value, { brief: '不应写入', ...patch });
        assert.equal(result.status, 422);
        assert.match(result.value.error.details.fields.join(' '), /writing\./);
        await unchanged(full.value);
    }
    assert.deepEqual(app.captured, []);
});
