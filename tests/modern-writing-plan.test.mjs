import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { planContent, readPlan } from '../public/modern/actions/writing-plan.js';
import { createWritingActions } from '../public/modern/actions/writing.js';
import { renderActors, renderCast } from '../public/modern/components/writing-director.js';
import { createDirector } from '../public/modern/routes/writing-director.js';
import { createRouter } from '../src/conversation/api/index.js';
import { createConversationServices } from '../src/conversation/composition/index.js';
import { prepareWriting } from '../src/conversation/workspace/writing.js';

const people = [{ id: 'a', name: '信使' }, { id: 'b', name: '守塔人' }, { id: 'c', name: '守塔人' }];
const ids = people.map(item => item.id);
const next = (name, action = 'act') => JSON.stringify({ next: name, action });
const halt = JSON.stringify({ next: '停笔', reason: '信已送达。' });

test('只接受可选范围内的人物，停笔保留理由', () => {
    assert.deepEqual(readPlan(next('人物2', 'speak'), people, ids), { actor: people[1], action: 'speak' });
    assert.deepEqual(readPlan('<think>{乱}</think>```json\n' + next('信使') + '\n```', people, ids), { actor: people[0], action: 'act' });
    // 自由文字不能借行动类型传给演员。
    assert.equal(readPlan(next('人物1', '去揭穿守塔人是凶手'), people, ids).action, 'act');
    assert.deepEqual(readPlan(halt, people, ids), { stop: true, reason: '信已送达' });
    for (const raw of [next('人物4'), next('人物0'), next('守塔人'), next('叙述者'), next(''), '{"next":2}', '{}']) {
        assert.throws(() => readPlan(raw, people, ids), /不在可行动的范围内/, raw);
    }
    assert.throws(() => readPlan(next('人物3'), people, ['a']), /不在可行动的范围内/);
    for (const raw of ['人物1', '[1]', '{坏}']) assert.throws(() => readPlan(raw, people, ids), /有效的人物选择/, raw);
});

test('规划提示保留原编号并只列出勾选人物', () => {
    const content = planContent({
        work: { title: '雾港', brief: '' }, scene: { title: '', text: '' }, steps: [], characters: people, cast: ['a', 'c'],
        directive: '', schedule: '', ending: '', remaining: 2,
    });
    assert.match(content, /<可选人物>\n人物1：信使\n人物3：守塔人\n<\/可选人物>/);
    assert.match(renderActors(people, 'auto'), /value="auto" selected>人物自主/);
    assert.doesNotMatch(renderActors([], ''), /auto/);
    assert.doesNotMatch(renderCast(people, ids, true), /叙述者/);
});

const TEXT = '灯塔下有人敲门。';
const secrets = ['简述机密', '调度机密', '停笔机密'];

// 界面控制器、写作接口和会话服务均为真实实现，只替换页面控件和模型。
async function studio(t, replies) {
    const root = await mkdtemp(join(tmpdir(), 'modern-plan-'));
    const calls = [];
    const services = createConversationServices({
        directory: join(root, 'conversation-v1'),
        fetch: () => { throw new Error('测试不允许访问模型服务'); },
        executor: {
            async runTurn({ requestPlan, beforeRequest, onEvent, signal }) {
                const { messages } = requestPlan;
                await beforeRequest({ messages });
                calls.push(JSON.stringify(messages));
                const content = await replies.shift();
                signal.throwIfAborted();
                assert.ok(content, '多余的模型调用');
                await onEvent({ type: 'text.delta', text: content });
                return { content, usage: { input: 1, output: 1 }, finishReason: 'stop' };
            },
        },
    });
    const app = express();
    app.use('/api/conversation/v1', createRouter(services));
    const server = app.listen(0, '127.0.0.1');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await services.close();
        await rm(root, { recursive: true, force: true });
    });
    await once(server, 'listening');
    const connection = services.resources.createResource({
        kind: 'connection', name: '合成连接',
        data: { provider: 'openai-compatible', executor: 'pi', type: 'chat', model: 'fake', baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxOutputTokens: 512, workingBudget: 16000 },
    });
    const { build } = prepareWriting(services, {
        title: '雾港', connectionId: connection.id, worldbooks: [],
        characters: [
            { kind: 'character', name: '信使', data: { description: '信使私档' } },
            { kind: 'character', name: '守塔人', data: { description: '守塔人私档' } },
        ],
        writing: {
            version: 1, kind: 'original', brief: secrets[0], activeSceneId: 's', scenes: [{ id: 's', title: '敲门', text: TEXT }],
            sources: { characterIds: ['甲.png', '乙.png'], worldbookIds: [] },
        },
    });
    const { id } = services.store.createConversationWithResources(build);
    const turns = [];
    let dropped = '';
    const api = createWritingActions({
        async apiFetch(url, { method, body }) {
            const posting = method === 'POST' && url.endsWith('/turns');
            if (posting) turns.push(structuredClone(body));
            const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
                method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
            });
            const text = await response.text();
            if (!response.ok) throw Object.assign(new Error(text), { status: response.status, body: text });
            // 服务器已受理，但浏览器没有收到回执。
            if (posting && body.writingTask.kind === dropped) {
                dropped = '';
                throw new TypeError('断网');
            }
            return JSON.parse(text);
        },
    });
    const work = await api.open(id);
    const controls = new Map();
    const find = selector => {
        if (!controls.has(selector)) controls.set(selector, { value: '', textContent: '', innerHTML: '', hidden: false, classList: { toggle() {} }, focus() {} });
        return controls.get(selector);
    };
    const field = name => find(`[data-director-field="${name}"]`);
    const part = name => find(`[data-director="${name}"]`);
    Object.assign(field('words'), { value: '200', min: '50', max: '10000' });
    Object.assign(field('steps'), { value: '3', min: '1', max: '6' });
    field('schedule').value = secrets[1];
    field('ending').value = secrets[2];
    field('directive').value = '去开门。';
    const adopted = [];
    let lock = '';
    const director = createDirector({
        find, api, view: { connections: await api.connections(), busy: '', dirty: false, conflict: false },
        adopt: (...args) => adopted.push(args), locked: () => lock, pendingChanged() {},
    });
    director.setWork(work);
    director.open();
    field('actor').value = 'auto';
    await director.handleAction('characters');
    return {
        director, field, part, calls, turns, adopted, work,
        act: action => director.handleAction(action),
        status: () => part('status').textContent,
        kinds: () => turns.map(turn => turn.writingTask.kind),
        drop(kind) { dropped = kind; },
        lock(value) { lock = value; },
    };
}

const until = async check => {
    for (let count = 0; !check(); count++) {
        assert.ok(count < 200, '等待超时');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
};

test('自主选人后独立演绎并主动停笔，规划内容不进入演员请求、正文和计时', { timeout: 30000 }, async t => {
    const s = await studio(t, [next('人物2', 'speak'), '守塔人问：“谁？”', next('人物2', 'move'), '他拉开门闩。', halt]);
    await s.act('continuous');
    assert.deepEqual(s.kinds(), ['plan', 'direct', 'plan', 'direct', 'plan']);
    const [first, one, second, two] = s.turns.map(turn => turn.writingTask);
    const actors = (await s.work.characters).map(item => item.id);
    assert.deepEqual([first.actorId, one.actorId, second.actorId, two.actorId], [undefined, actors[1], undefined, actors[1]]);
    assert.equal(second.previousTurnId, undefined);
    assert.ok(two.previousTurnId);
    for (const index of [0, 2]) for (const secret of secrets) assert.ok(s.calls[index].includes(secret), secret);
    for (const index of [1, 3]) {
        for (const secret of [...secrets, '信使私档', '人物2', 'speak', 'move']) assert.ok(!s.calls[index].includes(secret), secret);
        assert.ok(s.calls[index].includes('守塔人私档'));
        assert.ok(s.calls[index].includes('去开门。'));
    }
    assert.match(s.calls[1], /开口说话/);
    assert.match(s.status(), /人物自主停笔：信已送达。/);
    assert.doesNotMatch(s.part('steps').innerHTML, /next|人物2/);
    s.lock('审稿还在进行');
    await s.act('adopt');
    assert.equal(s.adopted.length, 0);
    s.lock('');
    await s.act('adopt');
    const [[text, updates]] = s.adopted;
    assert.equal(text, `${TEXT}\n\n守塔人问：“谁？”\n\n他拉开门闩。`);
    assert.equal(updates.progress.rotation, 2);
    assert.equal(updates.worldInfo.turnIndex, 2);
});

test('达到步数上限即结束，首次就停笔时正文不变', { timeout: 30000 }, async t => {
    const s = await studio(t, [next('人物1'), '信使后退。', halt]);
    await s.act('step');
    assert.deepEqual(s.kinds(), ['plan', 'direct']);
    await s.act('discard');
    await s.act('step');
    assert.match(s.status(), /停笔.*正文没有改动/);
    assert.equal(s.director.pending, false);
});

test('选人途中可暂停，未改要求则沿用选择，改动后重新选人', { timeout: 30000 }, async t => {
    let release;
    const gate = () => new Promise(resolve => { release = resolve; });
    const replies = [gate(), '信使后退。', next('人物1'), '信使叹气。'];
    const s = await studio(t, replies);
    let running = s.act('continuous');
    await until(() => s.calls.length === 1);
    await s.act('pause');
    assert.match(s.status(), /正在选择下一位人物…完成后暂停/);
    release(next('人物1'));
    await running;
    assert.match(s.status(), /已暂停，还有 3 步/);
    assert.deepEqual(s.kinds(), ['plan']);
    s.field('pause').checked = true;
    await s.act('resume');
    assert.deepEqual(s.kinds(), ['plan', 'direct']);
    assert.match(s.status(), /已暂停，还有 2 步/);

    replies.unshift(gate());
    running = s.act('resume');
    await until(() => s.calls.length === 3);
    await s.act('pause');
    release(next('人物2'));
    await running;
    s.field('directive').value = '改由信使说话。';
    await s.act('resume');
    assert.deepEqual(s.kinds(), ['plan', 'direct', 'plan', 'plan', 'direct']);
    assert.match(s.turns[4].content, /改由信使说话。/);
    assert.match(s.part('steps').innerHTML, /信使叹气。/);
    await s.act('stop');
    assert.match(s.status(), /已停止，已完成的部分可以采纳或放弃/);
});

test('规划回执丢失后查询原任务，不重复调用', { timeout: 30000 }, async t => {
    const s = await studio(t, [next('人物1'), '信使后退。']);
    s.drop('plan');
    await s.act('step');
    assert.match(s.part('error').innerHTML, /不会重复生成/);
    assert.equal(s.calls.length <= 1, true);
    await s.act('resume');
    assert.equal(s.calls.length, 2);
    assert.equal(s.turns[0].clientRequestId, s.turns[1].clientRequestId);
    assert.match(s.part('steps').innerHTML, /信使后退。/);
});

test('停止或无效选择都不会开始演绎', { timeout: 30000 }, async t => {
    let release;
    const s = await studio(t, [next('人物9'), new Promise(resolve => { release = resolve; })]);
    await s.act('step');
    assert.match(s.part('error').innerHTML, /不在可行动的范围内/);
    const running = s.act('continuous');
    await until(() => s.calls.length === 2);
    await s.act('stop');
    release(next('人物1'));
    await running;
    assert.deepEqual(s.kinds(), ['plan', 'plan']);
    assert.match(s.status(), /已停止，正文没有改动/);
});
