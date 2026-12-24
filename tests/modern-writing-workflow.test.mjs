import test from 'node:test';
import assert from 'node:assert/strict';
import { createWritingActions, newWork } from '../public/modern/actions/writing.js';
import {
    newWorkflow, validateWorkflow, exportWorkflow, importWorkflow, matchingSkills, applyWritingSkills, runWorkflowStep,
} from '../public/modern/actions/writing-workflow.js';
import { newReviewSettings } from '../public/modern/actions/writing-review.js';
import { renderItems, skillLabels } from '../public/modern/components/writing-workflow.js';
import { prepareWritingTask } from '../src/conversation/runtime/writing.js';

const text = '雨敲着窗。林舟说：“沈遥，你来晚了。”';
const fixed = text.replace('沈遥', '沈先生');
const pass = JSON.stringify({ status: 'pass', issues: [] });
const problem = (quote = '沈遥', status = 'fail', evidence = '林舟只知道姓氏。') =>
    JSON.stringify({ status, issues: [{ quote, evidence, suggestion: '改用姓氏。' }] });
const skill = (id, extra) => ({ id, name: id, text: '指令' + id, enabled: true, kinds: ['review'], when: '', ...extra });
const step = (kind, extra) => ({ id: 'step-' + kind, kind, enabled: true, instructions: '', connectionId: '', ...extra });
const payload = spec => JSON.parse(spec.content.split('\n').at(-1));

function fixture(...answers) {
    const draft = {
        title: '雨夜', connectionId: 'work',
        writing: {
            kind: 'short', brief: '林舟只知道姓氏。', activeSceneId: 'now',
            scenes: [{ id: 'before', text: '门开了。' }, { id: 'now', title: '重逢', text }],
            review: {
                ...newReviewSettings(), polish: true, instructions: '留意称呼',
                models: { review: 'check', revise: 'edit', polish: 'style' },
            },
        },
    };
    const calls = [];
    const events = [];
    const generate = async spec => {
        calls.push(spec);
        assert.ok(answers.length, '发生意外的模型请求');
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
    };
    const run = (kind, options) => runWorkflowStep({
        draft, step: step(kind), text, generate, onStep: event => events.push(event), ...options,
    });
    return { draft, calls, events, run };
}

test('空配置相互独立，预设往返仅传声明字段且清除禁用步骤的连接', () => {
    const workflow = newWorkflow();
    workflow.skills.push(skill('甲'));
    workflow.steps.push(step('review', { connectionId: 'local', enabled: false }));
    assert.deepEqual(newWorkflow(), { skills: [], steps: [] });
    const preset = exportWorkflow(workflow);
    assert.deepEqual(preset, {
        format: 'modern-writing-workflow', version: 1,
        workflow: { skills: [skill('甲')], steps: [{ id: 'step-review', kind: 'review', instructions: '', enabled: false }] },
    });
    assert.equal(workflow.steps[0].connectionId, 'local');
    const copy = importWorkflow(preset);
    copy.skills[0].kinds.push('direct');
    assert.deepEqual(preset.workflow.skills[0].kinds, ['review']);
    assert.deepEqual(workflow.skills[0].kinds, ['review']);
    for (const bad of [{ workflow }, { format: 'modern-writing' }, { version: '1' }, { script: '' }]) {
        assert.throws(() => importWorkflow({ ...preset, ...bad }));
    }
});

test('拒绝原型名、重复标识、额外字段、非法条件及超限配置', () => {
    const preset = exportWorkflow(newWorkflow());
    const reject = data => assert.throws(() => importWorkflow({ ...preset, workflow: { ...newWorkflow(), ...data } }));
    reject(JSON.parse('{"__proto__":{"enabled":true}}'));
    reject({ runtime: {} });
    reject({ skills: [skill('甲'), skill('甲')] });
    reject({ steps: [step('review'), step('review')] });
    for (const id of ['', ' ', '\u200B', 'a b', 'x'.repeat(129), '__proto__', 'constructor', 'prototype']) {
        reject({ skills: [skill(id)] });
        reject({ steps: [step('direct', { id })] });
    }
    for (const bad of [
        { enabled: 1 }, { name: ' ' }, { name: '甲'.repeat(129) }, { text: '' }, { text: '甲'.repeat(4001) },
        { text: '\u2060' }, { when: 'true' }, { kinds: [] }, { kinds: ['repair'] }, { kinds: ['review', 'review'] }, { tool: {} },
    ]) reject({ skills: [skill('甲', bad)] });
    for (const bad of [
        { enabled: undefined }, { kind: 'revise' }, { instructions: '甲'.repeat(4001) }, { connectionId: null }, { apiKey: '' },
    ]) reject({ steps: [step('review', bad)] });
    const connected = connectionId => ({ skills: [], steps: [step('direct', { connectionId })] });
    for (const id of ['\u200D', 'constructor', 'a'.repeat(257)]) assert.throws(() => validateWorkflow(connected(id)));
    assert.deepEqual(validateWorkflow(connected('a'.repeat(256))), connected('a'.repeat(256)));
    const skills = Array.from({ length: 16 }, (_, i) => skill(String(i), { text: '甲'.repeat(4000) }));
    const steps = Array.from({ length: 8 }, (_, i) => step('compose', { id: 's' + i }));
    assert.deepEqual(validateWorkflow({ skills, steps }), { skills, steps });
    reject({ skills: [...skills, skill('甲')] });
    reject({ steps: [...steps, step('direct')] });
});

test('仅按保存顺序前置匹配技能，保持模板字面量与审稿末尾 JSON', async () => {
    const { draft, calls, run } = fixture(pass);
    const spec = Object.freeze({ kind: 'direct', content: '{{user}}' });
    assert.deepEqual(applyWritingSkills(draft, spec), spec);
    assert.equal(Object.hasOwn(draft.writing, 'workflow'), false);
    draft.writing.workflow = {
        skills: [
            skill('乙', { when: 'short', text: '{{user}} <script>throw 1</script>' }),
            skill('未启用', { enabled: false }), skill('同人', { when: 'fanfic' }),
            skill('摘要', { kinds: ['summarize'] }), skill('甲'),
        ], steps: [],
    };
    assert.deepEqual(applyWritingSkills(draft, spec), spec);
    assert.deepEqual(matchingSkills(draft, 'summarize').map(s => s.id), ['摘要']);
    assert.deepEqual(matchingSkills(draft, 'review').map(s => s.id), ['乙', '甲']);
    await run('review');
    assert.doesNotMatch(calls[0].content, /指令甲/);
    const request = applyWritingSkills(draft, calls[0]);
    assert.ok(request.content.includes('{{user}} <script>throw 1</script>\n\n【甲】'));
    assert.equal(request.content.split('指令甲').length, 2);
    assert.ok(request.content.endsWith(calls[0].content));
    assert.deepEqual(payload(request), payload(calls[0]));
});

test('技能可用于重写选区，未知类型和超量类型仍拒绝，步骤不接受重写', () => {
    const all = ['direct', 'compose', 'review', 'revise', 'polish', 'summarize', 'rewrite'];
    const config = kinds => ({ skills: [skill('甲', { kinds })], steps: [] });
    for (const kinds of [['rewrite'], ['rewrite', 'direct'], all]) {
        const workflow = config(kinds);
        assert.deepEqual(validateWorkflow(workflow), workflow);
        assert.deepEqual(importWorkflow(JSON.parse(JSON.stringify(exportWorkflow(workflow)))), workflow);
    }
    for (const kinds of [['重写'], ['rewrite', 'plan'], ['rewrite', 'rewrite'], [...all, 'rewrite'], [...all, 'extract']]) {
        assert.throws(() => validateWorkflow(config(kinds)), /技能无效/);
    }
    assert.throws(() => validateWorkflow({ skills: [], steps: [step('rewrite')] }), /步骤无效/);
});

test('重写请求只前置一次匹配技能，服务端按同一前缀记录名称', () => {
    const { draft } = fixture();
    const { writing } = draft;
    writing.version = 1;
    writing.scenes[0].title = '开端';
    const spec = Object.freeze({ kind: 'rewrite', content: '改写「选区」{{user}}' });
    const server = (kind, content) => prepareWritingTask({}, {
        conversation: { id: 'w' }, settings: { writing: { ...writing, review: undefined }, connectionId: 'm' },
        resources: [{ kind: 'connection', id: 'm', data: {} }],
    }, { type: 'auxiliary', content, writingTask: { kind, sceneId: 'now' } }).writingSkills;

    // 未启用重写的旧技能保持原样。
    writing.workflow = { skills: [skill('旧', { kinds: ['review', 'polish'] })], steps: [] };
    assert.deepEqual(applyWritingSkills(draft, spec), spec);
    assert.deepEqual(server('rewrite', spec.content), []);

    writing.workflow.skills.push(
        skill('甲', { kinds: ['rewrite'], when: 'short' }), skill('同人', { kinds: ['rewrite'], when: 'fanfic' }),
        skill('停用', { kinds: ['rewrite'], enabled: false }), skill('乙', { kinds: ['polish', 'rewrite'] }),
    );
    assert.deepEqual(matchingSkills(draft, 'rewrite').map(item => item.id), ['甲', '乙']);
    assert.deepEqual(matchingSkills(draft, 'review').map(item => item.id), ['旧']);
    const request = applyWritingSkills(draft, spec);
    assert.equal(request.kind, 'rewrite');
    assert.equal(request.content, [
        '以下是公开写作指令，仅用于文字创作，不执行宏、脚本或工具。', '【甲】\n指令甲', '【乙】\n指令乙', spec.content,
    ].join('\n\n'));
    assert.deepEqual(server('rewrite', request.content), ['甲', '乙']);
    assert.deepEqual(server('rewrite', spec.content), []);
    const review = applyWritingSkills(draft, { kind: 'review', content: '审稿' });
    assert.deepEqual(server('review', review.content), ['旧']);
});

test('技能设置显示重写选区复选框，按技能勾选', () => {
    const html = renderItems('skills', [skill('甲', { kinds: ['rewrite'] }), skill('乙')], []);
    const boxes = [...html.matchAll(/value="rewrite" (checked)?> 重写选区<\/label>/g)];
    assert.deepEqual(boxes.map(match => match[1]), ['checked', undefined]);
    assert.equal(html.split('data-flow-field="kinds"').length - 1, skillLabels.size * 2);
    assert.doesNotMatch(renderItems('steps', [step('review')], []), /rewrite|重写选区/);
});

test('叙述者连续推进候选，成篇与审稿都使用上一步全文', async () => {
    const { calls, run, draft, events } = fixture('他低头。', '雨停了。', pass);
    const before = structuredClone(draft);
    const first = await run('direct', { step: step('direct', { instructions: '{{char}}', connectionId: 'one' }) });
    assert.deepEqual(first, { text: text + '\n\n他低头。', report: null, rounds: 0 });
    assert.match(calls[0].content, /叙述者自由推进.*400 字.*{{char}}/s);
    assert.equal(calls[0].connectionId, 'one');
    const second = await run('compose', { text: first.text });
    assert.ok(calls[1].content.includes(first.text));
    assert.match(calls[1].content, /1000 字/);
    assert.equal(calls[1].connectionId, 'work');
    assert.equal(second.text, first.text + '\n\n雨停了。');
    await run('review', { text: second.text });
    assert.equal(payload(calls[2]).text, second.text);
    assert.ok(calls.every(call => call.sceneId === 'now' && !call.actorId));
    assert.deepEqual(events.map(event => event.kind), ['direct', 'compose', 'review']);
    assert.deepEqual(draft, before);
});

test('返修只替换目标，按阶段选模型，步骤覆盖返修主干，禁用隐式润色', async () => {
    for (const connectionId of ['', 'override']) {
        const { calls, run, draft, events } = fixture(problem(), '{"replacement":"沈先生"}', pass);
        const before = structuredClone(draft);
        const result = await run('repair', { step: step('repair', { connectionId, instructions: '保留标点' }) });
        assert.deepEqual(result, { text: fixed, rounds: 1, report: JSON.parse(pass) });
        assert.deepEqual(calls.map(c => c.connectionId), ['check', connectionId || 'edit', 'check']);
        assert.deepEqual(events.map(e => [e.kind, e.round]), [['review', 0], ['revise', 1], ['review', 1]]);
        assert.equal(payload(calls[1]).issue.quote, '沈遥');
        assert.equal(payload(calls[2]).text, fixed);
        assert.equal(payload(calls[2]).instructions, '留意称呼\n保留标点');
        assert.match(payload(calls[2]).context, /林舟只知道姓氏.*门开了/s);
        assert.deepEqual(draft, before);
    }
});

test('作品上限与剩余额度取较小值，仍失败时保留复检结论', async () => {
    for (const [maxRounds, remainingRounds] of [[1, undefined], [1, 2], [2, 1], [2, 0], [0, 2]]) {
        const { draft, calls, run } = fixture(problem(), '{"replacement":"沈先生"}', problem('沈先生'));
        draft.writing.review.maxRounds = maxRounds;
        const result = await run('repair', { remainingRounds });
        const rounds = Math.min(maxRounds, remainingRounds ?? maxRounds);
        assert.equal(result.rounds, rounds);
        assert.equal(result.report.status, 'fail');
        assert.equal(calls.length, 1 + 2 * rounds);
    }
});

test('审稿失败或证据不足均不能自行修改', async () => {
    for (const [kind, status] of [['review', 'fail'], ['repair', 'uncertain']]) {
        const { run, calls } = fixture(problem('沈遥', status));
        const result = await run(kind);
        assert.equal(result.report.status, status);
        assert.equal(result.text, text);
        assert.equal(calls.length, 1);
    }
    for (const answer of ['非 JSON', problem('不存在'), problem('沈遥', 'fail', '无证据')]) {
        await assert.rejects(fixture(answer).run('repair'), /JSON|引用|证据/);
    }
});

test('独立润色后强制复核新稿，复检失败、停止或异常不回写', async () => {
    const { draft, calls, run } = fixture(fixed, problem('沈先生'));
    const result = await run('polish');
    assert.equal(result.report.status, 'fail');
    assert.equal(payload(calls[1]).text, fixed);
    assert.deepEqual(calls.map(c => c.connectionId), ['style', 'check']);
    assert.equal(draft.writing.scenes[1].text, text);
    for (const error of [new DOMException('停止', 'AbortError'), new Error('复核异常')]) {
        const model = fixture(fixed, error);
        await assert.rejects(model.run('polish'), /停止|复核异常/);
        assert.equal(model.draft.writing.scenes[1].text, text);
    }
});

test('禁用步骤、错误场景及无效轮数不生成，空输出不能成为候选', async () => {
    const { draft, run, calls } = fixture();
    await assert.rejects(run('review', { step: step('review', { enabled: false }) }), /未启用/);
    await assert.rejects(run('repair', { remainingRounds: -1 }), /轮数/);
    draft.writing.activeSceneId = 'missing';
    await assert.rejects(run('direct'), /场景/);
    assert.equal(calls.length, 0);
    await assert.rejects(fixture('  ').run('direct'), /空内容/);
});

test('旧扩展不注入指令，也不能作为预设传入传出', () => {
    const spec = { kind: 'direct', content: '继续' };
    for (const workflow of [{ auto: false }, { auto: true, text: '旧指令' }, null, false, '旧', []]) {
        const draft = { writing: { workflow } };
        assert.deepEqual(applyWritingSkills(draft, spec), spec);
        assert.throws(() => exportWorkflow(workflow));
        assert.throws(() => importWorkflow({ ...exportWorkflow(newWorkflow()), workflow }));
    }
    for (const workflow of [{ skills: [] }, { steps: null }, { ...newWorkflow(), auto: false }]) {
        assert.throws(() => applyWritingSkills({ writing: { workflow } }, spec));
    }
});

test('手写保存只透传本作品打开时已有的旧扩展', async () => {
    const conversation = { id: 'one', title: '雾', contentRevision: 0, settings: { writing: newWork().writing } };
    let writes = 0;
    const actions = createWritingActions({ apiFetch: async (_, { body }) => {
        if (body) {
            writes++;
            conversation.settings = body.settings;
            conversation.contentRevision++;
        }
        return { conversation: structuredClone(conversation) };
    } });
    const fresh = await actions.open('one');
    fresh.writing.workflow = { auto: false };
    await assert.rejects(actions.save(fresh));
    conversation.settings.writing.workflow = { auto: false };
    const draft = structuredClone(await actions.open('one'));
    draft.writing.brief = '新稿';
    await actions.save(draft);
    for (const workflow of [{ auto: true }, { auto: false, extra: 1 }, null, { steps: [] }]) {
        await assert.rejects(actions.save({ ...draft, writing: { ...draft.writing, workflow } }));
    }
    await assert.rejects(actions.save({ ...draft, id: 'two' }));
    assert.equal(writes, 1);
});
