/* global globalThis */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../src/conversation/store/index.js';
import { createRuntime } from '../src/conversation/runtime/index.js';
import { compileContext } from '../public/shared/conversation/assembly/index.js';
import { SCHEMA_VERSION } from '../public/shared/conversation/schemas/index.js';
import { createWritingActions } from '../public/modern/actions/writing.js';
import { newReviewSettings } from '../public/modern/actions/writing-review.js';
import { freezeWritingRun, PROSE_TRUNCATION_WARNING, STRUCTURED_TRUNCATION_MESSAGE } from '../public/modern/actions/writing-task.js';
import { writingProgress } from '../public/modern/routes/writing-progress.js';
import { createReview } from '../public/modern/routes/writing-review.js';

const PRIMARY_SECRET = 'sk-m1-primary-secret-never-revive-111';
const AUX_SECRET = 'sk-m1-aux-secret-live-222';
const SCENE_TEXT = '雨敲着窗。林舟抬头，说：“沈遥，你来晚了。”\n来人收起伞，把信放在桌上。';
const POLISH_EMPTY_TRUNCATION_MESSAGE = '达到输出上限，润色输出被截断且没有可恢复的文字。';

function connectionInput(name, apiKey, extra = {}) {
    return {
        kind: 'connection',
        name,
        data: {
            provider: 'openai-compatible',
            executor: 'pi',
            type: 'chat',
            model: `model-${name}`,
            baseUrl: `http://127.0.0.1:9999/${name}`,
            apiKey,
            contextWindow: 16384,
            inputLimit: 16384,
            outputLimit: 2048,
            maxOutputTokens: 1024,
            workingBudget: 12000,
            ...extra,
        },
    };
}

function createWritingFixture(t, { withTiers = false } = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'conversation-v1-m1-m2-'));
    const store = createStore({ directory });

    const calls = [];
    const executor = {
        async runTurn(options) {
            calls.push({
                connectionId: options.connection.id,
                connectionRevision: options.connection.revision,
                apiKey: options.connection.apiKey,
                model: options.connection.model,
            });
            await options.beforeRequest?.(options.requestPlan);
            const content = `来自 ${options.connection.model} 的输出。`;
            await options.onEvent?.({ type: 'text.delta', text: content });
            return { content, reasoning: '', usage: { inputTokens: 10, outputTokens: 5, complete: true }, finishReason: 'stop' };
        },
    };

    const runtime = createRuntime({
        store,
        executor,
        compile: compileContext,
        capabilities: () => ({ supported: true, tools: false, types: ['send', 'regenerate', 'continue', 'impersonate', 'auxiliary', 'group'] }),
    });
    t.after(async () => {
        await runtime.close();
        store.close();
        rmSync(directory, { recursive: true, force: true });
    });

    const primary = store.createResource(connectionInput('primary', PRIMARY_SECRET));
    const aux = store.createResource(connectionInput('aux', AUX_SECRET));
    const character = store.createResource({ kind: 'character', name: '林舟', data: { description: '照相馆老板' } });
    const worldbook = store.createResource({
        kind: 'worldbook',
        name: '霞飞路设定',
        data: { entries: [{ id: 'e1', keys: ['雨'], content: '霞飞路常年多雨。', enabled: true, constant: true }] },
    });

    const sceneId = 'scene-1';
    const writing = {
        version: 1,
        kind: 'original',
        brief: '雨夜照相馆。',
        sources: { characterIds: ['linzhou.png'], worldbookIds: ['霞飞路设定'] },
        scenes: [{ id: sceneId, title: '雨夜', text: SCENE_TEXT }],
        activeSceneId: sceneId,
        ...(withTiers ? { tiers: { assistantConnectionId: aux.id, overrides: {} } } : {}),
    };

    const conversation = store.createConversation({
        title: '雨夜来信',
        settings: {
            connectionId: primary.id,
            characterId: character.id,
            worldbookIds: [worldbook.id],
            writing,
        },
    });

    const turnRequest = (writingTask = {}) => ({
        schemaVersion: SCHEMA_VERSION,
        type: 'auxiliary',
        clientRequestId: randomUUID(),
        expectedContentRevision: store.getConversation(conversation.id).conversation.contentRevision,
        content: '请继续处理当前场景。',
        writingTask: { kind: 'direct', sceneId, ...writingTask },
    });

    return { store, runtime, calls, primary, aux, character, worldbook, conversation, sceneId, turnRequest };
}

test('M1: 删主连接 + 合法显式覆盖连接成功执行，冻结覆盖版本且保留原主连接绑定、不复活旧密钥', async t => {
    const f = createWritingFixture(t);
    f.store.deleteResource(f.primary.id, f.primary.revision);

    const accepted = f.runtime.start(f.conversation.id, f.turnRequest({
        kind: 'direct',
        connectionId: f.aux.id,
        connectionRevision: f.aux.revision,
    }));
    const turn = await f.runtime.wait(accepted.turnId);
    assert.equal(turn.status, 'completed');
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0], {
        connectionId: f.aux.id,
        connectionRevision: f.aux.revision,
        apiKey: AUX_SECRET,
        model: 'model-aux',
    });

    // After turn finishes, persistent primary binding is untouched and getConversation stays clean without reviving secrets.
    const after = f.store.getConversation(f.conversation.id);
    assert.equal(after.conversation.settings.connectionId, f.primary.id);
    const primaryRes = after.resources.find(r => r.id === f.primary.id);
    assert.equal(primaryRes?.missing, true);
    assert.deepEqual(primaryRes?.data, {});
    assert.equal(JSON.stringify(after).includes(PRIMARY_SECRET), false);
    assert.equal(JSON.stringify(after).includes(AUX_SECRET), false);
    assert.equal(after.conversation.resourceRefs.some(r => r.id === f.aux.id), false);
});

test('M1: 删主连接 + 合法辅助档位（writing.tiers.assistantConnectionId）在 review / plan 上成功路由到辅助连接', async t => {
    const f = createWritingFixture(t, { withTiers: true });
    f.store.deleteResource(f.primary.id, f.primary.revision);

    for (const kind of ['review', 'plan']) {
        const accepted = f.runtime.start(f.conversation.id, f.turnRequest({ kind }));
        const turn = await f.runtime.wait(accepted.turnId);
        assert.equal(turn.status, 'completed', `${kind} failed: ${JSON.stringify(turn.error)}`);
    }
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls.map(c => c.connectionId), [f.aux.id, f.aux.id]);
    assert.equal(f.store.getConversation(f.conversation.id).conversation.settings.connectionId, f.primary.id);
});

test('M1: 删主连接且无覆盖时拒绝 422 unsupported-connection', t => {
    const f = createWritingFixture(t);
    f.store.deleteResource(f.primary.id, f.primary.revision);

    assert.throws(
        () => f.runtime.start(f.conversation.id, f.turnRequest({ kind: 'direct' })),
        error => error.status === 422 && error.code === 'unsupported-connection',
    );
    assert.equal(f.calls.length, 0);
});

test('M1: 删主连接 + 失效/缺失/错类型/跨账号不存在显式覆盖均拒绝 422 unsupported-connection，绝不静默回退', t => {
    const f = createWritingFixture(t);
    const deletedOverride = f.store.createResource(connectionInput('dead-override', 'sk-dead'));
    f.store.deleteResource(deletedOverride.id, deletedOverride.revision);
    const embeddingConn = f.store.createResource(connectionInput('embed', 'sk-embed', { type: 'embedding' }));
    f.store.deleteResource(f.primary.id, f.primary.revision);

    const invalidTargets = [
        ['已删除连接', deletedOverride.id],
        ['缺失连接', 'conn-does-not-exist'],
        ['错误资源类型 character', f.character.id],
        ['错误连接类型 embedding', embeddingConn.id],
        ['跨账号不存在连接', 'other-account-conn-999'],
    ];

    for (const [label, badId] of invalidTargets) {
        assert.throws(
            () => f.runtime.start(f.conversation.id, f.turnRequest({ kind: 'direct', connectionId: badId })),
            error => error.status === 422 && error.code === 'unsupported-connection',
            `${label} 应被 422 unsupported-connection 拒绝`,
        );
    }
    // Even with a live primary, an invalid explicit override must NEVER silently fall back to primary.
    const fLive = createWritingFixture(t);
    assert.throws(
        () => fLive.runtime.start(fLive.conversation.id, fLive.turnRequest({ kind: 'direct', connectionId: 'missing-override' })),
        error => error.status === 422 && error.code === 'unsupported-connection',
    );
    assert.equal(f.calls.length, 0);
    assert.equal(fLive.calls.length, 0);
});

test('M1: 删主连接 + 版本漂移显式覆盖拒绝 409 revision-conflict', t => {
    const f = createWritingFixture(t);
    f.store.deleteResource(f.primary.id, f.primary.revision);
    const updated = f.store.updateResource(f.aux.id, {
        expectedRevision: f.aux.revision,
        name: 'aux-v2',
        data: { ...f.store.getConnection(f.aux.id).data, model: 'model-aux-v2' },
    });
    assert.equal(updated.revision, 2);

    assert.throws(
        () => f.runtime.start(f.conversation.id, f.turnRequest({
            kind: 'direct',
            connectionId: f.aux.id,
            connectionRevision: 1,
        })),
        error => error.status === 409 && error.code === 'revision-conflict',
    );
    assert.equal(f.calls.length, 0);
});

test('M1: 删主连接 + 合法显式覆盖 + 删除世界书或删除角色仍严格失败（strict 未全局关闭）', t => {
    // Case 1: deleted worldbook
    const fBook = createWritingFixture(t);
    fBook.store.deleteResource(fBook.primary.id, fBook.primary.revision);
    fBook.store.deleteResource(fBook.worldbook.id, fBook.worldbook.revision);
    assert.throws(
        () => fBook.runtime.start(fBook.conversation.id, fBook.turnRequest({
            kind: 'direct',
            connectionId: fBook.aux.id,
            connectionRevision: fBook.aux.revision,
        })),
        error => [404, 422].includes(error.status),
    );
    assert.equal(fBook.calls.length, 0);

    // Case 2: deleted character
    const fChar = createWritingFixture(t);
    fChar.store.deleteResource(fChar.primary.id, fChar.primary.revision);
    fChar.store.deleteResource(fChar.character.id, fChar.character.revision);
    assert.throws(
        () => fChar.runtime.start(fChar.conversation.id, fChar.turnRequest({
            kind: 'direct',
            connectionId: fChar.aux.id,
            connectionRevision: fChar.aux.revision,
        })),
        error => [404, 422].includes(error.status),
    );
    assert.equal(fChar.calls.length, 0);
});

test('M1 前端：主连接已删时，显式有效覆盖连接正常发起，无效覆盖在发送前被拒绝', async () => {
    const sent = [];
    const writing = {
        version: 1,
        kind: 'original',
        brief: '',
        sources: { characterIds: [], worldbookIds: [] },
        scenes: [{ id: 's1', title: '场一', text: SCENE_TEXT }],
        activeSceneId: 's1',
    };
    const conversation = {
        id: 'work-1',
        title: '雨夜',
        contentRevision: 2,
        settings: { writing: structuredClone(writing), connectionId: 'deleted-primary', worldInfo: { turnIndex: 0 } },
    };
    const actions = createWritingActions({
        apiFetch: async (url, { method, body } = {}) => {
            sent.push({ url, method, body });
            if (url.endsWith('/conversations/work-1')) return { conversation, settings: conversation.settings, resources: [] };
            if (url.endsWith('/turns')) return { turnId: 't-1', status: 'queued' };
            if (url.endsWith('/turns/t-1')) return { id: 't-1', status: 'completed', content: '覆盖连接成功返回。' };
            throw new Error(`Unexpected url ${url}`);
        },
    });
    const draft = await actions.open('work-1');
    const frozen = freezeWritingRun(draft, [{ id: 'aux-valid', revision: 3 }]);

    // Valid explicit override sends cleanly even though draft.connectionId ('deleted-primary') is absent from live connections.
    const okTask = actions.createTask(draft, { kind: 'polish', sceneId: 's1', connectionId: 'aux-valid', content: '润色正文' }, frozen);
    assert.equal(await okTask.run(), '覆盖连接成功返回。');
    const post = sent.find(item => item.url.endsWith('/turns'));
    assert.equal(post.body.writingTask.connectionId, 'aux-valid');
    assert.equal(post.body.writingTask.connectionRevision, 3);

    // Invalid explicit override is rejected before any network request.
    const beforeCount = sent.length;
    const badTask = actions.createTask(draft, { kind: 'polish', sceneId: 's1', connectionId: 'deleted-override', content: '润色正文' }, frozen);
    await assert.rejects(badTask.run(), /连接不可用/);
    assert.equal(sent.length, beforeCount);
});

function createReviewHarness(t, taskFactory, { workPatch = {}, connections = [{ id: 'conn-1', revision: 1 }] } = {}) {
    const previous = globalThis.window;
    globalThis.window = { confirm: () => true };
    t.after(() => {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    });
    const controls = new Map();
    const find = selector => {
        if (!controls.has(selector)) {
            controls.set(selector, {
                value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, inert: false,
                dataset: {}, classList: { toggle() {} }, setAttribute() {},
            });
        }
        return controls.get(selector);
    };
    const scene = { id: 's1', title: '雨夜', text: SCENE_TEXT };
    const work = {
        id: 'work-1',
        title: '雨夜来信',
        connectionId: 'conn-1',
        contentRevision: 1,
        writing: {
            version: 1,
            kind: 'short',
            brief: '',
            sources: { characterIds: [], worldbookIds: [] },
            activeSceneId: 's1',
            scenes: [scene],
            review: newReviewSettings(),
        },
        ...workPatch,
    };
    const view = { draft: work, connections, busy: '', dirty: false, conflict: false };
    const calls = [];
    const progress = writingProgress({
        find,
        view,
        api: {
            createTask(draft, spec, frozen) {
                calls.push(spec);
                return taskFactory(draft, spec, frozen);
            },
        },
    });
    t.after(() => progress.reset());
    const page = createReview({
        find,
        view,
        api: { createTask: progress.createTask },
        locked: () => '',
        changed() {},
        stateChanged: () => page.refresh(),
        replaceText: value => { scene.text = value; },
    });
    page.setWork(work);
    return {
        page,
        work,
        scene,
        find,
        calls,
        act: (action, dataset = {}) => page.handleAction(action, { dataset }),
        errorHtml: () => find('[data-review="error"]').innerHTML,
    };
}

test('M2: writing-review.js polish 触发 length 截断且有可恢复正文时抛 PROSE_TRUNCATION_WARNING、不复检、不覆盖草稿并展示可恢复片段', async t => {
    const partialProse = '夜雨敲窗，林舟抬起头，声音低了几分：“沈小姐，';
    const h = createReviewHarness(t, () => ({
        turn: { id: 't-polish', status: 'completed', finishReason: 'length', content: partialProse },
        truncated: true,
        stop() {},
        async run() { return partialProse; },
    }));

    await h.act('polish');

    assert.deepEqual(h.calls.map(c => c.kind), ['polish']);
    assert.ok(h.errorHtml().includes(PROSE_TRUNCATION_WARNING), `Expected PROSE_TRUNCATION_WARNING, got: ${h.errorHtml()}`);
    assert.equal(h.errorHtml().includes(STRUCTURED_TRUNCATION_MESSAGE), false);
    assert.equal(h.scene.text, SCENE_TEXT);
    assert.equal(h.find('[data-writing-fragment]').hidden, false);
    assert.equal(h.find('[data-writing-recovery]').textContent, partialProse);
});

test('M2: writing-review.js polish 触发 length 截断且无正文（空文本或仅空白 / writing-truncated）时提示不可恢复截断且不复检', async t => {
    // Subcase 1: task resolves with whitespace-only text and truncated = true
    const hEmptyResolve = createReviewHarness(t, () => ({
        turn: { id: 't-polish-empty', status: 'completed', finishReason: 'length', content: '   \n' },
        truncated: true,
        stop() {},
        async run() { return '   \n'; },
    }));
    await hEmptyResolve.act('polish');
    assert.deepEqual(hEmptyResolve.calls.map(c => c.kind), ['polish']);
    assert.ok(hEmptyResolve.errorHtml().includes(POLISH_EMPTY_TRUNCATION_MESSAGE), `Got: ${hEmptyResolve.errorHtml()}`);
    assert.equal(hEmptyResolve.errorHtml().includes(PROSE_TRUNCATION_WARNING), false);
    assert.equal(hEmptyResolve.scene.text, SCENE_TEXT);

    // Subcase 2: real writing-task.js throws writing-truncated on empty length turn
    const hEmptyThrow = createReviewHarness(t, () => ({
        turn: {
            id: 't-polish-fail',
            status: 'failed',
            finishReason: 'length',
            content: '',
            error: { code: 'writing-truncated', message: '达到输出上限，正文被截断且没有可恢复的文字。' },
        },
        truncated: true,
        stop() {},
        async run() { throw new Error('达到输出上限，正文被截断且没有可恢复的文字。'); },
    }));
    await hEmptyThrow.act('polish');
    assert.deepEqual(hEmptyThrow.calls.map(c => c.kind), ['polish']);
    assert.ok(hEmptyThrow.errorHtml().includes(POLISH_EMPTY_TRUNCATION_MESSAGE), `Got: ${hEmptyThrow.errorHtml()}`);
    assert.equal(hEmptyThrow.errorHtml().includes(PROSE_TRUNCATION_WARNING), false);
    assert.equal(hEmptyThrow.find('[data-writing-fragment]').hidden, true);
    assert.equal(hEmptyThrow.scene.text, SCENE_TEXT);
});

test('M2: writing-review.js review 与 revise 截断仍保持 STRUCTURED_TRUNCATION_MESSAGE', async t => {
    const hReview = createReviewHarness(t, () => ({
        turn: { id: 't-rev', status: 'completed', finishReason: 'length', content: '{"status":"fail"' },
        truncated: true,
        stop() {},
        async run() { return '{"status":"fail"'; },
    }));
    await hReview.act('review');
    assert.deepEqual(hReview.calls.map(c => c.kind), ['review']);
    assert.ok(hReview.errorHtml().includes(STRUCTURED_TRUNCATION_MESSAGE), `Got: ${hReview.errorHtml()}`);

    const replies = [
        { text: JSON.stringify({ status: 'fail', issues: [{ quote: '沈遥，你来晚了。', evidence: '人物未知全名', suggestion: '改为沈小姐' }] }), truncated: false },
        { text: '{"replacement":"沈小姐', truncated: true },
    ];
    const hRevise = createReviewHarness(t, () => {
        const next = replies.shift();
        return {
            turn: { id: 't-step', status: 'completed', finishReason: next.truncated ? 'length' : 'stop', content: next.text },
            truncated: next.truncated,
            stop() {},
            async run() { return next.text; },
        };
    });
    await hRevise.act('repair');
    assert.deepEqual(hRevise.calls.map(c => c.kind), ['review', 'revise']);
    assert.ok(hRevise.errorHtml().includes(STRUCTURED_TRUNCATION_MESSAGE), `Got: ${hRevise.errorHtml()}`);
    assert.equal(hRevise.scene.text, SCENE_TEXT);
});

test('M2: 正常（未截断）polish 顺利进入润色后 review 复检并允许采纳', async t => {
    const polished = SCENE_TEXT.replace('雨敲着窗。', '夜雨轻叩窗棂。');
    const replies = [polished, JSON.stringify({ status: 'pass', issues: [] })];
    const h = createReviewHarness(t, () => {
        const text = replies.shift();
        return {
            turn: { id: 't-ok', status: 'completed', finishReason: 'stop', content: text },
            truncated: false,
            stop() {},
            async run() { return text; },
        };
    });

    await h.act('polish');
    assert.deepEqual(h.calls.map(c => c.kind), ['polish', 'review']);
    assert.equal(h.errorHtml(), '');
    assert.equal(h.find('[data-review-action="adopt"]').disabled, false);
    assert.equal(h.scene.text, SCENE_TEXT);

    await h.act('adopt');
    assert.equal(h.scene.text, polished);
});
