import { writingProgress } from '../public/modern/routes/writing-progress.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTierPreset, assertValidConnection, buildTierPresetPatch, resolveWritingConnection, WRITING_TASK_TIERS } from '../public/shared/conversation/writing-tiers.js';
import { exportWorkflow, importWorkflow, runWorkflowStep } from '../public/modern/actions/writing-workflow.js';
import { createWritingTask, freezeWritingRun } from '../public/modern/actions/writing-task.js';
import { createWritingActions } from '../public/modern/actions/writing.js';
import { newReviewSettings } from '../public/modern/actions/writing-review.js';
import { exportWriting, importWriting } from '../src/conversation/workspace/bundle.js';
import { checkWriting } from '../src/conversation/workspace/validation.js';

const settings = { connectionId: 'main' };
const tiers = { assistantConnectionId: 'helper', overrides: {} };
const scene = { id: 's', title: '题', text: '正文提到 connectionId 与 tiers。' };
const line = { kind: 'short', brief: '', activeSceneId: 's', scenes: [scene] };
const writing = { version: 1, sources: { characterIds: [], worldbookIds: [] }, ...line };
const step = { id: 'a', kind: 'repair', enabled: true, instructions: '', connectionId: '' };

test('旧稿、辅助默认、阶段、显式与版本冻结', () => {
    for (const [kind, tier] of Object.entries(WRITING_TASK_TIERS)) {
        assert.equal(resolveWritingConnection({ settings, writing, kind }), 'main');
        assert.equal(resolveWritingConnection({ settings, writing: { tiers }, kind }), tier === 'assistant' ? 'helper' : 'main');
        assert.equal(resolveWritingConnection({ settings, writing: { tiers }, kind, stageOverride: 'stage' }), 'stage');
        assert.equal(resolveWritingConnection({ settings, kind, stageOverride: 'stage', explicitConnectionId: 'own' }), 'own');
    }
    const draft = { id: 'work', contentRevision: 5, ...settings, writing: { ...writing, tiers: structuredClone(tiers) } };
    const frozen = freezeWritingRun(draft, [{ id: 'helper', revision: 7 }]);
    draft.writing.tiers.assistantConnectionId = 'new';
    assert.equal(frozen.resolvedConnections.plan, 'helper');
    assert.equal(frozen.connectionRevision.helper, 7);
    assert.ok(freezeWritingRun(draft).runId > frozen.runId);
});

test('返修主干与首审复检独立选档', async () => {
    for (const connectionId of ['', 'fixed']) {
        const calls = [];
        const answers = [
            { status: 'fail', issues: [{ quote: '正文', evidence: '称呼不符', suggestion: '换称呼' }] },
            { replacement: '新稿' }, { status: 'pass', issues: [] },
        ];
        await runWorkflowStep({ draft: { title: '标题', ...settings, writing: { ...writing, tiers } }, text: scene.text, step: { ...step, connectionId },
            generate(spec) { calls.push(spec.connectionId); return JSON.stringify(answers.shift()); } });
        assert.deepEqual(calls, ['helper', connectionId || 'main', 'helper']);
    }
});

test('预设只补空项、重复幂等且可准确撤销', () => {
    const draft = { ...writing, tiers: { ...tiers, overrides: { direct: 'custom' } }, review: newReviewSettings() };
    draft.review.models.review = 'critic';
    const before = structuredClone(draft);
    const build = () => buildTierPresetPatch({ writing: draft, primaryId: 'main', assistantId: 'other' });
    const patch = build();
    const result = applyTierPreset(draft, patch);
    assert.deepEqual(result.changes, patch.changes);
    assert.equal(draft.tiers.overrides.direct, 'custom');
    assert.equal(draft.tiers.overrides.review, undefined);
    assert.equal(draft.tiers.overrides.plan, 'helper');
    assert.deepEqual(build().changes, []);
    assert.deepEqual(applyTierPreset(draft, patch).changes, []);
    result.undo();
    assert.deepEqual(draft, before);
});

test('连接越权、失效和非法档位均拒绝，不调用网络', async () => {
    for (const invalid of [undefined, { id: 'x', kind: 'character' }, { id: 'x', kind: 'connection', missing: true, data: {} }]) {
        assert.throws(() => assertValidConnection('x', () => invalid), { status: 422 });
    }
    for (const value of [tiers, { ...tiers, overrides: { repair: 'x' } }, { ...tiers, extra: true }]) {
        assert.throws(() => checkWriting({ ...writing, tiers: value }, { lookup: () => undefined }), { status: 422 });
    }
    const draft = { id: 'w', ...settings, writing: { ...writing, tiers } };
    const task = createWritingActions({ apiFetch: () => assert.fail('不得发送') })
        .createTask(draft, { kind: 'plan', sceneId: 's', content: '调度' }, freezeWritingRun(draft, [{ id: 'main', revision: 1 }]));
    await assert.rejects(task.run(), /连接不可用/);
});

test('双击只提交一次，停止晚到确认完成后回读', async () => {
    let posts = 0;
    let reads = 0;
    const task = createWritingTask({
        readSnapshot: () => ({ conversation: { contentRevision: 1 }, settings: {} }), isCurrent: () => true,
        request(url) {
            if (url.endsWith('/turns')) { posts++; return { turnId: 't' }; }
            if (url.endsWith('/stop')) return { id: 't', status: 'completed' };
            return ++reads === 1 ? { id: 't', status: 'generating' } : { id: 't', status: 'completed', content: '已完成' };
        },
    }, 'work', { kind: 'direct', sceneId: 's', content: '写' });
    assert.deepEqual(await Promise.all([task.run(() => task.stop()), task.run()]), ['已完成', '已完成']);
    assert.equal(posts, 1);
    assert.equal(reads, 2);
});

test('流程与作品所有历史线导出无绑定，新旧格式可读且拒绝注入', () => {
    const binding = 'local-binding-sentinel';
    const workflow = { skills: [], steps: [{ ...step, connectionId: binding }] };
    const review = { ...newReviewSettings(), models: { review: binding, revise: '', polish: '' },
        reviewers: [{ name: '审稿', when: 'always', checks: ['style'], instructions: '', connectionId: binding }] };
    const data = { ...line, review };
    const at = '2026-01-01T00:00:00Z';
    const timeline = { id: 'main', name: '主线', branches: [{ id: 'b', name: '支线', at, data }], checkpoints: [{ id: 'c', branchId: 'b', name: '存档', at, data }] };
    const source = { ...writing, review, workflow, timeline, tiers: { ...tiers, assistantConnectionId: binding } };
    const store = { getConversation: () => ({ conversation: { title: '作品', contentRevision: 0 }, resources: [], settings: { writing: source } }) };
    const bundle = exportWriting(store, { conversationId: 'w', expectedContentRevision: 0 });
    const preset = exportWorkflow(workflow);
    function scan(value) {
        if (typeof value === 'string') return assert.ok(!value.includes(binding));
        if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
            assert.ok(!['tiers', 'connectionId', 'models'].includes(key));
            scan(item);
        }
    }
    scan([bundle, preset]);
    assert.equal(bundle.writing.scenes[0].text, scene.text);
    assert.deepEqual(importWorkflow(preset).steps, [step]);
    preset.workflow.steps[0].connectionId = '';
    assert.deepEqual(importWorkflow(preset).steps, [step]);
    preset.workflow.steps[0].connectionId = binding;
    assert.throws(() => importWorkflow(preset));
    const preview = bundle => importWriting({}, { bundle, preview: true });
    preview(bundle);
    const legacy = structuredClone(bundle);
    legacy.writing.workflow.steps[0].connectionId = '';
    legacy.writing.review.models = newReviewSettings().models;
    legacy.writing.review.reviewers[0].connectionId = '';
    preview(legacy);
    for (const inject of [
        w => w.tiers = tiers, w => w.connectionId = binding, w => w.workflow.steps[0].connectionId = binding,
        w => w.review.models.review = binding, w => w.review.reviewers[0].connectionId = binding,
        w => w.timeline.branches[0].data.review.reviewers[0].connectionId = binding,
        w => w.timeline.checkpoints[0].data.review.models = review.models,
    ]) {
        const bad = structuredClone(legacy);
        inject(bad.writing);
        assert.throws(() => preview(bad), { status: 422 });
    }
});

test('已提交但回执丢失，停止时只查询原请求', async () => {
    let posts = 0;
    let accepted;
    const task = createWritingTask({
        readSnapshot: () => ({ conversation: { contentRevision: 1 }, settings: {} }), isCurrent: () => true,
        request(url, request) {
            if (request) {
                posts++;
                accepted = { id: 'finished', request, status: 'completed', content: '候选' };
                throw new TypeError('回执丢失');
            }
            assert.ok(url.endsWith('/by-request/' + accepted.request.clientRequestId) || url === '/turns/finished');
            return accepted;
        },
    }, 'w', { sceneId: 's', kind: 'direct', content: '正文' });
    await assert.rejects(task.run(), { unresolved: true });
    task.stop();
    assert.equal(await task.run(), '候选');
    assert.equal(posts, 1);
});

test('过时回包和 finally 不改动下一轮计时、阶段和告警', async () => {
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    const controls = new Map();
    const find = key => {
        if (!controls.has(key)) controls.set(key, { dataset: {} });
        return controls.get(key);
    };
    const draft = { id: 'w', ...settings, writing };
    const monitor = writingProgress({ find, view: { draft }, api: {
        createTask(_, { index }) {
            return {
                turn: { id: 't' + index, writingContext: { omittedSummary: { budget: { total: 1 } } } },
                async run(update) {
                    update({ progress: { stage: index ? 'writing' : 'connecting', attempt: 1, maxAttempts: 3 } });
                    await gates[index].promise;
                    return '结果';
                },
            };
        },
    } });
    try {
        const old = monitor.createTask(draft, { index: 0 }).run();
        const next = monitor.createTask(draft, { index: 1 }).run();
        gates[0].resolve();
        await old;
        assert.match(find('[data-writing-progress]').textContent, /正在写作/);
        assert.ok(find('[data-writing-budget]').hidden);
        gates[1].resolve();
        await next;
        assert.equal(find('[data-writing-progress]').textContent, '');
        assert.equal(find('[data-writing-audit]').dataset.contextTurn, 't1');
    } finally {
        monitor.reset();
    }
});
