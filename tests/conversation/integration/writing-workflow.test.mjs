import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startFixture } from './fixture.mjs';
import { checkWriting } from '../../../src/conversation/workspace/validation.js';

test('既存旧扩展可原样保存和导演生成，禁止改写、导入和启用流程串联', async t => {
    const app = await startFixture();
    t.after(() => app.close());
    const { id } = app.conversation;
    const path = '/conversations/' + id;
    const workflow = { auto: false, text: '旧扩展不可注入' };
    const writing = {
        version: 1, kind: 'short', brief: '', sources: { characterIds: [], worldbookIds: [] },
        activeSceneId: 'one', scenes: [{ id: 'one', title: '初遇', text: '' }], workflow,
    };
    // 模拟升级前已经落库的作品，之后全部走真实 HTTP 接口。
    const db = new DatabaseSync(join(app.root, 'conversation-v1', 'store.sqlite'));
    try {
        db.prepare('UPDATE conversations SET data=json_set(data, \'$.settings.writing\', json(?)) WHERE id=?').run(JSON.stringify(writing), id);
    } finally {
        db.close();
    }
    assert.throws(() => checkWriting(writing, { portable: true, previous: writing }));
    assert.throws(() => checkWriting(writing));
    for (const workflow of [{ skills: [] }, { steps: null }, { skills: [], steps: [], auto: false }]) {
        const malformed = { ...writing, workflow };
        assert.throws(() => checkWriting(malformed, { previous: malformed }));
    }
    const save = (workflow, expectedContentRevision = 0) => app.api(path + '/commands', {
        type: 'conversation.configure', expectedContentRevision, settings: { writing: { ...writing, brief: '手写', workflow } },
    });
    for (const bad of [{ auto: true }, { ...workflow, extra: 1 }, { ...workflow, steps: [] }, null]) {
        assert.equal((await save(bad)).status, 422);
    }
    const saved = await save(workflow);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.value.conversation.settings.writing.workflow, workflow);
    const revision = saved.value.conversation.contentRevision;
    const start = (kind, previousTurnId) => app.api(path + '/turns', {
        type: 'auxiliary', clientRequestId: randomUUID(), expectedContentRevision: revision,
        writingTask: { kind, sceneId: 'one', previousTurnId }, content: '继续',
    });
    const direct = await start('direct');
    assert.equal(direct.status, 202);
    await app.wait(direct.value.turnId);
    assert.equal((await app.api('/turns/' + direct.value.turnId)).value.status, 'completed');
    assert.doesNotMatch(JSON.stringify(app.captured.at(-1).body.messages), /旧扩展不可注入/);
    assert.equal((await start('compose', direct.value.turnId)).status, 400);
    assert.equal((await save({ skills: [], steps: [] }, revision)).status, 200);
    assert.equal((await save(workflow, revision + 1)).status, 422);
});
