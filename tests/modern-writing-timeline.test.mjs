import test from 'node:test';
import assert from 'node:assert/strict';
import { newWork } from '../public/modern/actions/writing.js';
import { newReviewSettings } from '../public/modern/actions/writing-review.js';
import { editTimeline } from '../public/modern/actions/writing-timeline.js';

test('forking an undated early scene cannot inherit the final worldbook clock', () => {
    const { writing } = newWork();
    writing.worldInfo = { turnIndex: 8, state: { 'book:future': { bookRevision: 1, activatedTurn: 7, activeUntil: 9, nextEligibleTurn: 10 } } };
    writing.scenes.push({ id: 'later', title: '终章', text: '', worldInfo: writing.worldInfo });
    const fork = editTimeline(writing, { action: 'fork', id: 'early', name: '开篇' });
    assert.deepEqual(fork.worldInfo, { turnIndex: 0, state: {} });
    assert.deepEqual(fork.scenes, writing.scenes.slice(0, 1));
    assert.deepEqual(fork.timeline.branches[0].data.worldInfo, writing.worldInfo);
});

test('restore and repeated switches exchange the entire line and keep extensions on the work only', () => {
    const { writing } = newWork();
    const { version, sources, ...original } = structuredClone(writing);
    writing.workflow = { auto: false };
    const main = editTimeline(writing, { action: 'checkpoint', id: 'point', name: '开篇' });
    const work = { version, sources, workflow: { auto: false }, glossary: ['海雾'] };
    const revised = {
        kind: 'short', brief: '雾港', activeSceneId: 'end',
        scenes: [...original.scenes, { id: 'end', title: '尾声', text: '夜深。' }],
        review: newReviewSettings(), research: { strict: false, publicBrief: '', aliases: [], facts: [] },
        worldInfo: { turnIndex: 7, state: {} },
    };
    Object.assign(main, structuredClone(revised), { glossary: ['海雾'] });
    let current = editTimeline(main, { action: 'restore', selected: 'point', id: 'copy', name: '重写' });
    for (const selected of ['main', 'copy', 'main', 'copy']) {
        const { timeline, ...active } = current;
        const onMain = selected === 'copy';
        assert.deepEqual(active, { ...work, ...(onMain ? revised : original) });
        assert.equal(timeline.branches.length, 1);
        assert.deepEqual(timeline.branches[0].data, onMain ? original : revised);
        assert.deepEqual(timeline.checkpoints[0].data, original);
        current = editTimeline(current, { action: 'switch', selected });
    }
});

test('branch and checkpoint limits leave the manuscript intact', () => {
    let { writing } = newWork();
    for (let i = 0; i < 24; i++) writing = editTimeline(writing, { action: 'checkpoint', id: 'p' + i, name: '存档' });
    for (let i = 0; i < 11; i++) writing = editTimeline(writing, { action: 'fork', id: 'b' + i, name: '支线' });
    const before = structuredClone(writing);
    assert.throws(() => editTimeline(writing, { action: 'checkpoint' }), /24/);
    assert.throws(() => editTimeline(writing, { action: 'fork' }), /12/);
    assert.deepEqual(writing, before);
});

test('a checkpoint that would exceed 15 MiB leaves the original under the limit and unchanged', () => {
    const { writing } = newWork();
    const text = '雾'.repeat(900000);
    writing.scenes = ['a', 'b', 'c'].map(id => ({ id, title: id, text }));
    writing.activeSceneId = 'c';
    const before = structuredClone(writing);
    assert.doesNotThrow(() => editTimeline(writing, { action: 'rename', name: '主线' }));
    assert.throws(() => editTimeline(writing, { action: 'checkpoint', id: 'large', name: '存档' }), /15 MiB/);
    assert.deepEqual(writing, before);
});
