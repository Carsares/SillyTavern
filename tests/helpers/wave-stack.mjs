import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { actorPng, budget, names, parameters } from '../fixtures/wave1/fixture.mjs';

export const api = '/api/conversation/v1';
export async function connection(client, { baseUrl, model, apiKey, workingBudget = budget.workingBudget }) {
    return client.apiFetch(api + '/resources', { body: {
        schemaVersion: 1, kind: 'connection', name: model + '-' + workingBudget,
        data: { provider: 'openai-compatible', executor: 'pi', type: 'chat', model, baseUrl, apiKey,
            ...budget, workingBudget, parameters, maxRetries: 2 },
    } });
}

export async function createStack(server, options) {
    const { client } = server;
    const { texts = ['夜雨未歇。'], book, actors = 3, brief = '', title = '暗流' } = options;
    const primary = await connection(client, options);
    const characterIds = [], worldbookIds = [];
    for (let i = 0; i < actors; i++) {
        const form = new FormData();
        form.set('avatar', new File([actorPng(i)], 'actor' + i + '.png', { type: 'image/png' }));
        form.set('file_type', 'png');
        const res = await client.postMultipart('/api/characters/import', form);
        assert.ok(res.ok && res.data?.file_name);
        characterIds.push(res.data.file_name + '.png');
    }
    if (book) {
        const form = new FormData();
        form.set('avatar', new File([JSON.stringify(book)], 'wave-' + randomUUID() + '.json', { type: 'application/json' }));
        const res = await client.postMultipart('/api/worldinfo/import', form);
        assert.ok(res.ok && res.data?.name);
        worldbookIds.push(res.data.name);
    }
    const scenes = texts.map((text, i) => ({ id: 'scene' + (i + 1), title: '雨夜' + (i + 1), text }));
    const { conversationId } = await client.apiFetch(api + '/workspace/writing/create', { body: {
        schemaVersion: 1, title, connectionId: primary.id, characterIds, worldbookIds, useWritingTiming: true, useWritingWorldInfo: true,
        writing: { kind: 'original', brief, scenes, activeSceneId: scenes.at(-1).id },
    } });
    const url = api + '/conversations/' + conversationId;
    const snapshot = () => client.apiFetch(url);
    const initial = await snapshot();
    const ids = initial.resources.find(r => r.kind === 'group')?.data.members ?? [initial.conversation.settings.characterId];
    const characters = ids.map((id, i) => ({ id, name: names[i] }));
    async function save(edit, revision) {
        const { conversation } = await snapshot();
        const writing = conversation.settings.writing;
        edit(writing);
        return (await client.apiFetch(url + '/commands', { body: {
            schemaVersion: 1, type: 'conversation.configure', title, expectedContentRevision: revision ?? conversation.contentRevision, settings: { writing },
        } })).conversation;
    }
    async function start(kind, content, task = {}, revision) {
        const { conversation } = await snapshot();
        return client.apiFetch(url + '/turns', { body: {
            schemaVersion: 1, clientRequestId: randomUUID(), type: 'auxiliary', content,
            expectedContentRevision: revision ?? conversation.contentRevision,
            writingTask: { kind, sceneId: conversation.settings.writing.activeSceneId, ...task },
        } });
    }
    const read = id => client.apiFetch(api + '/turns/' + id);
    async function poll(id, predicate = t => ['completed', 'failed', 'stopped', 'interrupted'].includes(t.status), timeout = 180000) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            const turn = await read(id);
            if (predicate(turn)) return turn;
            await sleep(80);
        }
        throw new Error('Turn timeout');
    }
    async function run(kind, content, task, revision) {
        const index = server.wire?.length;
        const { turnId } = await start(kind, content, task, revision);
        const turn = await poll(turnId);
        assert.equal(turn.status, 'completed', turn.error?.code);
        assert.notEqual(turn.finishReason, 'length');
        assert.ok(turn.content.trim());
        if (server.wire) {
            turn.wire = server.wire.slice(index);
            assert.ok(turn.wire.length > 0);
        }
        return turn;
    }
    const stop = id => client.apiFetch(api + '/turns/' + id + '/stop', { body: { schemaVersion: 1 } });
    return { client, primary, initial, snapshot, ids, characters, url, start, save, poll, run, stop, read };
}
