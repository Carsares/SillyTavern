import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConversationServices } from '../../../src/conversation/composition/index.js';
import { startFixture } from './fixture.mjs';

const writing = { version: 1, sources: { characterIds: [], worldbookIds: [] }, kind: 'short', brief: '', activeSceneId: 's',
    scenes: [{ id: 's', title: '场景', text: '原稿' }] };
const input = (content, task = {}) => ({ schemaVersion: 1, type: 'auxiliary', content, clientRequestId: randomUUID(),
    expectedContentRevision: 0, writingTask: { kind: 'direct', sceneId: 's', ...task } });

test('真实 PI 链路仅对已知写作模型校准，辅助连接受版本约束，审计和进度经 HTTP 可读', async t => {
    const app = await startFixture();
    t.after(() => app.close());
    const { store } = app.application.services;
    const helper = store.createResource({ kind: 'connection', name: '写作', data: { ...app.connectionData, model: 'grok-4-test', workingBudget: 4500 } });
    const { id } = store.createConversation({ title: '标题', settings: { connectionId: app.connection.id, writing: {
        ...writing, tiers: { assistantConnectionId: helper.id, overrides: {} },
    } } });
    const start = request => app.api('/conversations/' + id + '/turns', request);
    const text = '长中文'.repeat(750);
    const response = await start(input(text, { kind: 'extract' }));
    assert.equal(response.status, 202);
    const { turnId } = response.value;
    await app.wait(turnId);
    const { value: turn } = await app.api('/turns/' + turnId);
    assert.equal(turn.status, 'completed', turn.error?.code);
    const recovered = await app.api('/conversations/' + id + '/turns/by-request/' + turn.request.clientRequestId);
    assert.equal(recovered.value.id, turn.id);
    assert.equal(turn.progress.stage, 'finalizing');
    assert.ok(Date.parse(turn.progress.startedAt) <= Date.parse(turn.progress.updatedAt));
    assert.equal(turn.reasoning, undefined);
    assert.equal(turn.writingContext.memoryStats.included, 0);
    assert.ok(turn.writingContext.calibration.calibrated);
    assert.equal(app.captured[0].body.model, helper.data.model);
    assert.deepEqual(store.events(id).filter(e => e.type === 'turn.stage').map(e => e.payload.stage), ['connecting', 'writing', 'finalizing']);
    const stale = await start(input(text, { kind: 'extract', connectionRevision: 2 }));
    assert.equal(stale.status, 409);
    const blocked = await start(input(text.repeat(2), { kind: 'extract' }));
    assert.equal((await app.wait(blocked.value.turnId)).error.code, 'budget-blocked');
    const normal = store.createConversation({ title: '对话', settings: { connectionId: helper.id } });
    const chat = await app.api('/conversations/' + normal.id + '/turns', { type: 'send', content: text, clientRequestId: randomUUID(), expectedContentRevision: 0 });
    assert.equal((await app.wait(chat.value.turnId)).error.code, 'budget-blocked');
    store.deleteResource(helper.id, 1);
    assert.equal((await start(input('提取', { kind: 'extract' }))).status, 422);
    assert.equal(app.captured.length, 1);
});

test('取消队列、末包竞争、晚到停止与有字和空字截断均只落一个终态', async t => {
    const root = await mkdtemp(join(tmpdir(), 'writing-wave1-'));
    let services;
    t.after(async () => {
        try { await services?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    });
    let calls = 0;
    const gate = Promise.withResolvers();
    const release = Promise.withResolvers();
    services = createConversationServices({ directory: join(root, 'conversation-v1'), fetch: () => assert.fail('不得出站'),
        executor: { async runTurn({ onEvent }) {
            calls++;
            if (calls === 1) {
                await onEvent({ type: 'text.delta', text: '末包' });
                gate.resolve();
                await release.promise;
            }
            return { content: calls === 3 ? '<think>未完成的推理' : '片段', finishReason: calls === 4 ? 'stop' : 'length' };
        } },
    });
    const { runtime, store } = services;
    const connection = store.createResource({ name: '离线', kind: 'connection', data: { type: 'chat', provider: 'openai-compatible', executor: 'pi',
        baseUrl: 'http://127.0.0.1:9/v1', model: 'fixture', contextWindow: 8192, maxOutputTokens: 512, workingBudget: 6000 } });
    const { id } = store.createConversation({ title: '写作', settings: { writing, connectionId: connection.id } });
    const start = task => runtime.start(id, input('开始', task)).turnId;
    const queued = start();
    runtime.stop(queued);
    assert.equal((await runtime.wait(queued)).status, 'stopped');
    assert.equal(calls, 0);
    const pending = start();
    await gate.promise;
    runtime.stop(pending);
    release.resolve();
    assert.equal((await runtime.wait(pending)).status, 'stopped');
    const partial = await runtime.wait(start());
    assert.equal(partial.content, '片段');
    assert.equal(partial.finishReason, 'length');
    assert.equal(partial.writingWorldInfo, undefined);
    assert.throws(() => start({ previousTurnId: partial.id }), { code: 'revision-conflict' });
    const empty = await runtime.wait(start());
    assert.equal(empty.status, 'failed');
    assert.equal(empty.finishReason, 'length');
    assert.equal(empty.error.code, 'writing-truncated');
    const completed = await runtime.wait(start());
    assert.equal(runtime.stop(completed.id).status, 'completed');
    for (const tid of [queued, pending, partial.id, empty.id, completed.id]) {
        assert.equal(store.events(id).filter(event => event.turnId === tid && /^turn\.(completed|stopped|failed)$/.test(event.type)).length, 1);
    }
    assert.equal(store.getConversation(id).settings.writing.scenes[0].text, '原稿');
});
