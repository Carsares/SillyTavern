import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConversationServices } from '../../../src/conversation/composition/index.js';
import { prepareWriting } from '../../../src/conversation/workspace/writing.js';
import { applyWritingSkills } from '../../../public/modern/actions/writing-workflow.js';
import { startFixture } from './fixture.mjs';

const characters = [
    { kind: 'character', name: '阿禾', data: { description: '{{char}}擅长辨风。' } },
    { kind: 'character', name: '密使', data: { description: '袖中藏有私印。' } },
];
const worldbooks = [{ kind: 'worldbook', name: '港志', data: { entries: [
    { id: 'private-id', keys: ['灯塔'], content: '塔顶有钟。', cooldown: 3 },
    { id: 'unmatched', keys: ['山神'], content: '林中有鹿。' },
    { id: 'too-big', constant: true, content: '未注入'.repeat(9000) },
] } }];
const skill = { id: 'skill', name: '节奏', kinds: ['direct'], text: '多用短句。', when: '', enabled: true };
const writing = {
    version: 1, kind: 'short', activeSceneId: 'now', brief: '作者大纲',
    scenes: [
        { id: 'past', title: '暗室', text: '旧稿', memory: { text: '仅叙述者知道的下落', sourceText: '旧稿', visibleTo: [] } },
        { id: 'last', title: '启程', text: '甲板', memory: { text: '众人登船' + '风'.repeat(2100) + '截去的尾巴', sourceText: '甲板', visibleTo: null } },
        { id: 'now', title: '抵达', text: '本作原稿' },
    ],
    workflow: { skills: [skill, { ...skill, id: 'off', enabled: false, name: '未启用技能' }], steps: [] },
    sources: { characterIds: ['甲.png', '乙.png'], worldbookIds: ['港志'] },
};

function createWork(services, connectionId) {
    const { build } = prepareWriting(services, { title: '私稿', characters, worldbooks, connectionId, writing });
    return services.store.createConversationWithResources(build).id;
}

async function fixture(t) {
    const app = await startFixture();
    t.after(() => app.close());
    const { services } = app.application;
    const id = createWork(services, app.connection.id);
    const path = '/conversations/' + id;
    const snapshot = await app.snapshot(id);
    const [actorId, other] = snapshot.resources.find(item => item.kind === 'group').data.members;
    const research = { strict: true, publicBrief: '', aliases: [{ actorId: other, label: '来客' }], facts: [
        { id: 'evidence', kind: 'canon', text: '私印是假的。', visibleTo: [other], fromSceneId: '',
            overrides: '', source: '秘密来源', quote: '', url: '', at: '2026-12-01T00:00:00.000Z' },
    ] };
    const saved = await app.api(path + '/commands', { type: 'conversation.configure', expectedContentRevision: 0,
        settings: { writing: { ...writing, research } } });
    assert.equal(saved.status, 200);
    const input = (kind, content, task = {}) => ({
        type: 'auxiliary', clientRequestId: randomUUID(), expectedContentRevision: 1, content,
        writingTask: { kind, sceneId: 'now', ...task },
    });
    async function run(body) {
        const response = await app.api(path + '/turns', body);
        assert.equal(response.status, 202, response.value.error?.message);
        const { turnId } = response.value;
        await app.wait(turnId);
        const turn = (await app.api('/turns/' + turnId)).value;
        assert.equal(turn.status, 'completed', turn.error?.message);
        assert.ok(turn.writingContext);
        assert.doesNotMatch(JSON.stringify(turn.writingContext), /local-protocol-test-key|127\.0\.0\.1|apiKey|connectionId|private-id|too-big|未注入|林中有鹿|未启用技能|截去的尾巴/);
        const plan = services.store.listTraces(id).find(item => item.turnId === turnId && item.requestPlan).requestPlan;
        assert.deepEqual(turn.writingContext.messages.map(({ role, content }) => ({ role, content })), plan.messages);
        assert.deepEqual(turn.writingContext.budget, plan.budget);
        assert.equal(turn.writingContext.estimatedTokens, plan.estimatedTokens);
        assert.deepEqual(plan.tools, []);
        const peer = app.captured.at(-1).body;
        assert.ok(!peer.tools?.length);
        assert.deepEqual(peer.messages.map(({ role, content }) => ({
            role, content: typeof content === 'string' ? content : content.map(part => part.text).join(''),
        })), plan.messages);
        return turn;
    }
    return { app, id, path, input, run, actorId, other };
}

test('叙述者调度与演员各编译一次，严格视角隔离，技能只标记实际注入的文本', async t => {
    const { app, input, run, actorId, other } = await fixture(t);
    const plan = await run(input('plan', '灯塔旁谁先行动？'));
    assert.equal(plan.writingWorldInfo, undefined);
    const context = plan.writingContext;
    assert.equal(context.mode, 'chat');
    assert.equal(context.truncated, false);
    assert.deepEqual(context.omitted, [{ source: 'world', reason: 'budget' }]);
    assert.deepEqual(context.messages.filter(item => item.source === 'world').map(item => item.content), ['塔顶有钟。']);
    assert.match(JSON.stringify(context), /密使.*私印.*秘密来源.*仅叙述者知道的下落/);
    const { content } = applyWritingSkills({ writing }, { kind: 'direct', content: '走向灯塔' });
    const first = await run(input('direct', content, { actorId }));
    assert.equal(first.writingWorldInfo.turnIndex, 1);
    assert.deepEqual(first.writingContext.skills, ['节奏']);
    assert.ok(first.writingContext.messages.find(item => item.source === 'memory').clipped);
    assert.match(JSON.stringify(first.writingContext), /来客.*阿禾擅长辨风.*众人登船.*多用短句/);
    assert.doesNotMatch(JSON.stringify(first.writingContext), /下落|秘密来源|密使|私印|塔顶|world|谁先行动|作者大纲/);
    const second = await run(input('direct', '灯塔', { actorId: other, previousTurnId: first.id }));
    assert.equal(second.writingWorldInfo.turnIndex, 2);
    assert.deepEqual(second.writingContext.skills, []);
    assert.match(JSON.stringify(second.writingContext), /私印是假的/);
    assert.doesNotMatch(JSON.stringify(second.writingContext), /秘密来源|辨风|多用短句|塔顶/);
    assert.equal(app.captured.length, 3);
});

test('提取只含原作与指令，重写和考据不推进计时；翻页、重放和跨账户查询', async t => {
    const { app, id, path, input, run } = await fixture(t);
    const before = await app.snapshot(id);
    const body = input('extract', '原作：灯塔{{char}}。请摘录。');
    // A pre-upgrade completion has no frozen view. Never reconstruct one from live resources.
    const { store } = app.application.services;
    const { turn: legacy } = store.beginTurn(id, { schemaVersion: 1, ...input('review', '旧任务') });
    store.finishTurn(legacy.id, { status: 'completed', content: '旧答案' }, legacy.attemptEpoch);
    assert.equal((await app.api('/turns/' + legacy.id)).value.writingContext, undefined);
    const extracted = await run(body);
    const messages = extracted.writingContext.messages;
    assert.deepEqual(messages.map(item => item.source), ['draft', 'instruction']);
    assert.equal(messages[0].content, body.content);
    assert.deepEqual(extracted.writingContext.omitted, []);
    const rewrite = await run(input('rewrite', '重写选区：灯塔亮了。'));
    const research = await run(input('research', '灯塔用什么燃料？'));
    for (const turn of [extracted, rewrite, research]) assert.equal(turn.writingWorldInfo, undefined);
    assert.match(JSON.stringify(rewrite.writingContext), /替换文本/);
    assert.match(JSON.stringify(research.writingContext), /查证建议/);
    const replay = await app.api(path + '/turns', body);
    assert.equal(replay.value.replayed, true);
    assert.equal(replay.value.turnId, extracted.id);
    const history = path + '/writing-contexts';
    const first = (await app.api(history + '?limit=2')).value;
    assert.deepEqual(first.items.map(item => item.turnId), [research.id, rewrite.id]);
    assert.ok(Number.isSafeInteger(first.nextBefore));
    const last = (await app.api(history + '?before=' + first.nextBefore)).value;
    assert.deepEqual(last, { items: [{ turnId: extracted.id, completedAt: extracted.completedAt, kind: 'extract', sceneId: 'now' }], nextBefore: null });
    assert.deepEqual((await app.api('/turns/' + extracted.id)).value.writingContext, extracted.writingContext);
    assert.deepEqual((await app.api('/conversations/' + app.conversation.id + '/writing-contexts')).value.items, []);
    const other = await startFixture();
    t.after(() => other.close());
    assert.equal((await other.api(history)).status, 404);
    assert.equal((await other.api('/turns/' + extracted.id)).status, 404);
    const after = await app.snapshot(id);
    assert.deepEqual(after, { ...before, id: after.id });
    assert.equal(app.captured.length, 3);
});

test('拒绝不合法视角、计时、分页和上下文伪造，不发起调用', async t => {
    const { app, input, actorId, path } = await fixture(t);
    assert.equal((await app.api(path + '/turns', { ...input('direct', '请求'), writingContext: {} })).status, 400);
    for (const kind of ['extract', 'plan', 'research', 'rewrite']) {
        const task = ['extract', 'plan'].includes(kind) ? { actorId } : { previousTurnId: 'x' };
        assert.equal((await app.api(path + '/turns', input(kind, '请求', task))).status, 400);
        assert.equal((await app.api(path + '/turns', input(kind, '请求', { writingContext: {} }))).status, 400);
    }
    for (const query of ['before=-1', 'before=1.2', 'limit=101', 'limit=2&limit=1', 'limit=0']) {
        assert.equal((await app.api(path + '/writing-contexts?' + query)).status, 400);
    }
    assert.equal(app.captured.length, 0);
});

test('记忆超预算只留类别和原因，必需输入超限不生成历史记录', async t => {
    const { app, path, input, run } = await fixture(t);
    const { value: limited } = await app.api('/resources', { name: '小预算', kind: 'connection',
        data: { ...app.connectionData, workingBudget: 2500 } });
    const task = { connectionId: limited.id };
    const result = await run(input('review', '审稿', task));
    assert.ok(result.writingContext.omitted.some(item => item.source === 'memory' && item.reason === 'budget'));
    assert.doesNotMatch(JSON.stringify(result.writingContext), /众人登船/);
    const { value } = await app.api(path + '/turns', input('rewrite', '长'.repeat(3000), task));
    const failed = await app.wait(value.turnId);
    assert.equal(failed.error.code, 'budget-blocked');
    assert.equal(failed.writingContext, undefined);
    assert.equal(app.captured.length, 1);
    const history = await app.api(path + '/writing-contexts');
    assert.deepEqual(history.value.items.map(item => item.turnId), [result.id]);
});

test('文本模式保存送往执行器的模板，展示先脱敏再截断，不裁剪实际请求', async t => {
    const root = await mkdtemp(join(tmpdir(), 'writing-context-'));
    let services;
    t.after(async () => {
        try { await services?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    });
    const plans = [];
    services = createConversationServices({
        directory: join(root, 'conversation-v1'),
        fetch: () => assert.fail('不应发起外部请求'),
        executor: { async runTurn({ requestPlan, beforeRequest }) {
            plans.push(requestPlan);
            await beforeRequest({ messages: requestPlan.messages });
            return { content: '完成', finishReason: 'stop' };
        } },
    });
    const { store, runtime } = services;
    const connection = store.createResource({ kind: 'connection', name: '离线', data: {
        type: 'text', provider: 'generic', executor: 'pi', baseUrl: 'http://127.0.0.1:1', model: 'fixture',
        apiKey: 'fixture-key-123', headers: { 'X-Test': 'fixture-header' },
        contextWindow: 131072, workingBudget: 100000, maxOutputTokens: 2048,
    } });
    const id = createWork(services, connection.id);
    async function run(content) {
        const { turnId } = runtime.start(id, { schemaVersion: 1, type: 'auxiliary', expectedContentRevision: 0,
            clientRequestId: randomUUID(), content, writingTask: { kind: 'extract', sceneId: 'now' } });
        const turn = await runtime.wait(turnId);
        assert.equal(turn.status, 'completed', turn.error?.message);
        return turn.writingContext;
    }
    const view = await run('原文 {{char}}');
    assert.equal(view.mode, 'text');
    assert.equal(view.prompt, plans[0].prompt);
    assert.ok(view.prompt.includes('原文 {{char}}'));
    assert.doesNotMatch(view.prompt, /私印|阿禾|塔顶|下落|本作原稿|众人登船/);
    const masked = await run('fixture-key-123 fixture-header Bearer synthetic-auth\nhttps://demo:synthetic-pass@local.test/?token=synthetic-query\n'
        + 'a'.repeat(70000) + '末尾');
    assert.ok(plans[1].prompt.includes('末尾'));
    assert.equal(masked.truncated, true);
    assert.equal(masked.prompt.length, 65536);
    assert.equal(masked.messages[0].content.length, 65536);
    assert.doesNotMatch(JSON.stringify(masked), /fixture|synthetic|末尾|127\.0\.0\.1|headers|apiKey/);
    assert.equal(plans.length, 2);
    const [first] = store.events(id).filter(event => event.type === 'turn.completed');
    await services.close();
    services = createConversationServices({ directory: join(root, 'conversation-v1'), fetch: () => assert.fail('历史读取不应请求模型') });
    assert.deepEqual(services.store.getTurn(first.turnId).writingContext, view);
});
