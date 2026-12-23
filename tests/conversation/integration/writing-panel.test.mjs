import test from 'node:test';
import assert from 'node:assert/strict';
import { startFixture } from './fixture.mjs';
import { prepareWriting } from '../../../src/conversation/workspace/writing.js';
import { checkWriting } from '../../../src/conversation/workspace/validation.js';
import { FACT_CATEGORIES } from '../../../public/shared/conversation/writing-panel.js';

const at = '2026-12-01T00:00:00Z';
const fact = { id: 'old', kind: 'canon', text: '灯已灭。', source: '', quote: '', url: '', at, fromSceneId: '', visibleTo: null, overrides: '' };
const line = {
    kind: 'short', brief: '', scenes: [{ id: 'one', title: '入夜', text: '无人。' }], activeSceneId: 'one',
    review: { checks: ['style'], instructions: '', maxRounds: 1, polish: false, models: { review: '', revise: '', polish: '' } },
    research: { strict: false, publicBrief: '', aliases: [], facts: [fact] },
};
const writing = { ...line, version: 1, sources: { characterIds: [], worldbookIds: [] } };

test('保存主线、支线和检查点的审稿人及设定分类，拒绝无效配置且不改变原稿', { timeout: 15000 }, async t => {
    const app = await startFixture();
    t.after(() => app.close());
    const { services } = app.application;
    const { build } = prepareWriting(services, { title: '夜', writing, characters: [], worldbooks: [], connectionId: app.connection.id });
    const { id } = services.store.createConversationWithResources(build);
    let saved = await app.snapshot(id);
    async function save(value, field) {
        const expectedContentRevision = saved.conversation.contentRevision;
        const response = await app.api('/conversations/' + id + '/commands', {
            type: 'conversation.configure', settings: { writing: value }, expectedContentRevision,
        });
        assert.equal(response.status, field ? 422 : 200, JSON.stringify(response.value.error));
        if (field) assert.deepEqual(response.value.error.details.fields, [field]);
        const after = await app.snapshot(id);
        assert.deepEqual(after.settings.writing, field ? saved.settings.writing : value);
        assert.equal(after.conversation.contentRevision, expectedContentRevision + (field ? 0 : 1));
        saved = after;
    }
    await save(writing);
    const current = structuredClone(writing);
    current.review.reviewers = [{ name: '史实', instructions: '', checks: ['canon'], when: 'always', connectionId: app.connection.id }];
    current.research.facts.push(...FACT_CATEGORIES.map(category => ({ ...fact, category, id: category })));
    const { kind, brief, scenes, activeSceneId, review, research } = current;
    const branch = { id: 'b', at, name: '分支', data: { kind, brief, scenes, activeSceneId, review, research } };
    current.timeline = { id: 'a', name: '主线', branches: [structuredClone(branch)],
        checkpoints: [{ ...structuredClone(branch), id: 'c', branchId: 'b' }] };
    await save(current);
    for (const select of [w => w, w => w.timeline.branches[0].data, w => w.timeline.checkpoints[0].data]) {
        for (const [field, change] of [
            ['review.reviewers.connectionId', data => data.review.reviewers[0].connectionId = 'missing'],
            ['review.reviewers', data => data.review.reviewers[0].extra = true],
            ['research.facts.category', data => data.research.facts[0].category = 'unknown'],
        ]) {
            const invalid = structuredClone(current);
            change(select(invalid));
            await save(invalid, 'writing.' + field);
            if (!field.endsWith('connectionId')) assert.throws(() => checkWriting(invalid, { portable: true }));
        }
    }
    for (const resource of [{ kind: 'connection', missing: true, data: {} }, { kind: 'connection', data: { type: 'embedding' } }, { kind: 'character' }]) {
        assert.throws(() => checkWriting(current, { lookup: () => resource }));
    }
    await save(writing);
    assert.equal(app.captured.length, 0);
});
