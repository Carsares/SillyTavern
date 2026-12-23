/* global globalThis */
import test from 'node:test';
import assert from 'node:assert/strict';
import { newReviewSettings, runReview } from '../public/modern/actions/writing-review.js';
import { newReviewer, reviewQuestions } from '../public/modern/actions/writing-review-panel.js';
import { runWorkflowStep } from '../public/modern/actions/writing-workflow.js';
import { renderPanel, renderQuestions, renderReviewers } from '../public/modern/components/writing-review-panel.js';
import { renderReviewSteps } from '../public/modern/components/writing-review.js';
import { createReview } from '../public/modern/routes/writing-review.js';
import { carryQuestion, readReviewers } from '../public/modern/routes/writing-review-panel.js';

// 仅用合成正文和脚本回答，不访问网络或真实模型。
const text = '雨敲着窗。林舟说：“沈遥，你来晚了。”桌上摆着怀表。';
const issue = (quote = '沈遥', suggestion = '改用姓氏。', evidence = '林舟只知道姓氏。') => ({ quote, evidence, suggestion });
const pass = JSON.stringify({ status: 'pass', issues: [] });
const answer = (status, ...issues) => JSON.stringify({ status, issues: issues.length ? issues : [issue()] });
const patch = replacement => JSON.stringify({ replacement });
const reviewer = (name, extra) => ({ name, instructions: '', checks: ['canon'], connectionId: '', when: 'always', ...extra });
const payload = call => JSON.parse(call.content.split('\n').at(-1));

function script(...answers) {
    const calls = [];
    return {
        calls,
        async generate(spec) {
            calls.push(spec);
            assert.ok(answers.length, `多余的调用：${spec.kind}`);
            const reply = answers.shift();
            if (reply instanceof Error) throw reply;
            return reply;
        },
    };
}

const settings = (reviewers, extra) => ({ ...newReviewSettings(), instructions: '共同要求', reviewers, ...extra });
const run = (model, reviewers, { mode = 'repair', extra, ...options } = {}) =>
    runReview({ mode, text, settings: settings(reviewers, extra), generate: model.generate, ...options });

test('没有其他审稿人时，请求和结果与原有单审完全相同', async () => {
    const results = [];
    for (const value of [newReviewSettings(), { ...newReviewSettings(), reviewers: [] }]) {
        const model = script(answer('fail'), patch('沈先生'), pass);
        const result = await runReview({ mode: 'repair', text, settings: value, generate: model.generate });
        results.push({ calls: model.calls, result });
    }
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(Object.keys(results[0].result), ['text', 'report', 'rounds', 'polished', 'steps']);
});

test('依次独立审稿，各用自己的要求、审项和模型，看不到他人意见', async () => {
    const model = script(pass, pass);
    const seen = [];
    const result = await run(model, [reviewer('史实', { instructions: '核对年代', connectionId: 'history' })], {
        mode: 'review', extra: { checks: ['style'], models: { review: 'first', revise: '', polish: '' } },
        onReviewer: ({ report }) => seen.push(report.status),
    });
    assert.deepEqual(model.calls.map(call => call.connectionId), ['first', 'history']);
    assert.equal(payload(model.calls[0]).instructions, '共同要求');
    assert.equal(payload(model.calls[1]).instructions, '共同要求\n\n核对年代');
    assert.match(model.calls[0].content, /文风与口吻：/);
    assert.doesNotMatch(model.calls[1].content, /文风与口吻：/);
    assert.deepEqual(seen, ['pass', 'pass']);
    assert.equal(result.report.status, 'pass');
    assert.deepEqual(result.reports.map(item => item.name), ['首审', '史实']);
});

test('按首审结论启用后续审稿人', async () => {
    const all = [reviewer('甲', { when: 'if-pass' }), reviewer('乙', { when: 'if-issue' }), reviewer('丙', { when: 'if-uncertain' })];
    for (const [first, name] of [[pass, '甲'], [answer('fail'), '乙'], [answer('uncertain'), '丙']]) {
        const result = await run(script(first, first), all, { mode: 'review' });
        assert.deepEqual(result.reports.map(item => item.name), ['首审', name]);
    }
});

test('意见有分歧或待确认时停止，不返修也不润色', async t => {
    for (const [name, replies] of [
        ['结论不同', [answer('fail'), pass]],
        ['修改建议不同', [answer('fail'), answer('fail', issue('沈遥', '改为全名。'))]],
        ['待确认', [pass, answer('uncertain')]],
        ['范围重叠', [answer('fail'), answer('fail', issue('沈遥，你来晚了。'))]],
    ]) await t.test(name, async () => {
        const model = script(...replies);
        const result = await run(model, [reviewer('史实')], { extra: { polish: true } });
        assert.equal(result.report.status, 'uncertain');
        assert.ok(result.reasons.length);
        assert.equal(result.text, text);
        assert.deepEqual(model.calls.map(call => call.kind), ['review', 'review']);
    });
});

test('意见一致才自动返修，修后和润色后都由全部审稿人重审', async () => {
    const polished = text.replace('沈遥', '沈小姐');
    const model = script(answer('fail'), answer('fail'), patch('沈先生'), pass, pass, polished, pass, pass);
    const result = await run(model, [reviewer('史实')], { extra: { polish: true } });
    assert.deepEqual(model.calls.map(call => call.kind),
        ['review', 'review', 'revise', 'review', 'review', 'polish', 'review', 'review']);
    assert.equal(payload(model.calls[4]).text, text.replace('沈遥', '沈先生'));
    assert.equal(payload(model.calls[7]).text, polished);
    assert.equal(result.report.status, 'pass');
    assert.deepEqual(result.repaired, []);
});

test('复审再次指向已修位置时交给作者，前方改动会平移已修区间', async () => {
    const again = answer('fail', issue('沈先生'));
    const model = script(answer('fail'), answer('fail'), patch('沈先生'), again, again);
    const result = await run(model, [reviewer('史实')]);
    assert.equal(result.report.status, 'uncertain');
    assert.match(result.reasons.join(), /已返修过/);
    assert.equal(result.text.slice(result.repaired[0].start, result.repaired[0].end), '沈先生');

    const moved = await run(script(patch('大雨不停地敲着窗。'), pass, pass), [reviewer('史实')], {
        text: result.text, repaired: result.repaired, issue: issue('雨敲着窗。'),
    });
    assert.deepEqual(moved.repaired.map(({ start, end }) => moved.text.slice(start, end)), ['沈先生', '大雨不停地敲着窗。']);
});

test('配置无效时不发起调用，任一人失败或停止时整轮不通过', async () => {
    for (const bad of [[reviewer('首审')], [reviewer('甲'), reviewer('甲')], [reviewer('')], [reviewer('甲', { checks: [] })]]) {
        const model = script();
        await assert.rejects(run(model, bad), /[\u4e00-\u9fff]/);
        assert.equal(model.calls.length, 0);
    }
    await assert.rejects(run(script(pass, '不是 JSON'), [reviewer('甲')]), /JSON/);
    const stop = Object.assign(new Error('stop'), { stopped: true });
    await assert.rejects(run(script(pass, stop), [reviewer('甲')]), error => error.stopped === true);
});

test('流程步骤模型不覆盖审稿人的模型，已修位置跨步骤保留', async () => {
    const draft = {
        title: '雨夜', connectionId: 'primary', writing: {
            kind: 'short', brief: '', activeSceneId: 'now', scenes: [{ id: 'now', title: '', text }],
            review: settings([reviewer('史实', { connectionId: 'history' }), reviewer('文风')]),
        },
    };
    const step = { id: 'a', kind: 'repair', enabled: true, instructions: '', connectionId: 'step' };
    const model = script(answer('fail'), answer('fail'), answer('fail'), patch('沈先生'), pass, pass, pass);
    const result = await runWorkflowStep({ draft, step, text, generate: model.generate, remainingRounds: 2 });
    assert.deepEqual(model.calls.map(call => call.connectionId), ['primary', 'history', 'primary', 'step', 'primary', 'history', 'primary']);
    assert.equal(result.report.status, 'pass');
    assert.equal(result.rounds, 1);

    const again = answer('fail', issue('沈先生'));
    const next = script(again, again, again);
    const second = await runWorkflowStep({ draft, step, text: result.text, repaired: result.repaired, generate: next.generate, remainingRounds: 1 });
    assert.equal(second.report.status, 'uncertain');
    assert.deepEqual(next.calls.map(call => call.kind), ['review', 'review', 'review']);
});

test('流程中的条件审稿人按首审结论启用，未指定模型时沿用审稿默认档', async () => {
    const draft = {
        title: '雨夜', connectionId: 'primary', writing: {
            kind: 'short', brief: '', activeSceneId: 'now', scenes: [{ id: 'now', title: '', text }],
            review: settings([reviewer('甲', { when: 'if-issue' }), reviewer('乙', { when: 'if-pass', connectionId: 'own' })]),
        },
    };
    const step = { id: 'a', kind: 'repair', enabled: true, instructions: '', connectionId: 'step' };
    const model = script(answer('fail'), answer('fail'), patch('沈先生'), pass, pass);
    const result = await runWorkflowStep({ draft, step, text, generate: model.generate });
    assert.deepEqual(model.calls.map(call => [call.kind, call.connectionId]),
        [['review', 'primary'], ['review', 'primary'], ['revise', 'step'], ['review', 'primary'], ['review', 'own']]);
    assert.deepEqual(result.reports.map(item => item.name), ['首审', '乙']);
});

// 使用真实的审稿页逻辑，只替换页面控件和模型接口。
function reviewPage(t, replies) {
    const previous = globalThis.window;
    globalThis.window = { confirm: () => true };
    t.after(() => {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    });
    const controls = new Map();
    const find = selector => {
        if (!controls.has(selector)) controls.set(selector, { value: '', textContent: '', innerHTML: '', dataset: {}, classList: { toggle() {} } });
        return controls.get(selector);
    };
    const scene = { id: 'now', title: '', text };
    const work = {
        id: 'work', title: '雨夜', connectionId: 'model',
        writing: { kind: 'short', brief: '', activeSceneId: 'now', scenes: [scene], review: settings([reviewer('史实')], { maxRounds: 0 }) },
    };
    const specs = [];
    const page = createReview({
        find, view: { connections: [], busy: '', dirty: false, conflict: false }, locked: () => '', changed() {}, stateChanged: () => page.refresh(),
        replaceText: value => { scene.text = value; },
        api: {
            createTask(_draft, spec) {
                specs.push(spec);
                return {
                    stop() {},
                    async run() {
                        assert.ok(replies.length, `多余的调用：${spec.kind}`);
                        const reply = replies.shift();
                        if (reply instanceof Error) throw reply;
                        return reply;
                    },
                };
            },
        },
    });
    page.setWork(work);
    return {
        scene, find, kinds: () => specs.splice(0).map(spec => spec.kind),
        act: (action, dataset = {}) => page.handleAction(action, { dataset }),
        button: action => find(`[data-review-action="${action}"]`),
    };
}

test('采用单条意见后由全部审稿人复检，通过才能采纳', async t => {
    const page = reviewPage(t, [answer('fail'), pass, patch('沈先生'), pass, pass]);
    await page.act('repair');
    assert.deepEqual(page.kinds(), ['review', 'review']);
    assert.equal(page.button('adopt').hidden, true);
    await page.act('use', { panelIssue: '1:0' });
    assert.deepEqual(page.kinds(), []);
    await page.act('use', { panelIssue: '0:0' });
    assert.deepEqual(page.kinds(), ['revise', 'review', 'review']);
    assert.equal(page.scene.text, text);
    assert.equal(page.button('adopt').disabled, false);
    await page.act('adopt');
    assert.equal(page.scene.text, text.replace('沈遥', '沈先生'));
});

test('采用意见后复检失败或再次指向该处时不自动修改，也不能直接采纳', async t => {
    const again = answer('fail', issue('沈先生'));
    const page = reviewPage(t, [answer('fail'), pass, patch('沈先生'), again, again]);
    await page.act('review');
    await page.act('use', { panelIssue: '0:0' });
    assert.deepEqual(page.kinds(), ['review', 'review', 'revise', 'review', 'review']);
    assert.match(page.find('[data-review="report"]').innerHTML, /已返修过/);
    assert.equal(page.button('adopt').disabled, true);
    await page.act('adopt');
    assert.equal(page.scene.text, text);

    const broken = reviewPage(t, [answer('fail'), pass, patch('沈先生'), new Error('模型异常')]);
    await broken.act('review');
    await broken.act('use', { panelIssue: '0:0' });
    assert.equal(broken.button('adopt').disabled, true);
    assert.equal(broken.button('decide').hidden, true);
    await broken.act('decide');
    assert.equal(broken.scene.text, text);
});

test('仅待确认的报告列出待核实问题，去重且不带原句', () => {
    assert.deepEqual(reviewQuestions({ status: 'fail', issues: [issue()] }), []);
    assert.deepEqual(reviewQuestions(null), []);
    const report = { status: 'uncertain', issues: [issue('怀表', '查证怀表何时普及。', '资料不足。')] };
    assert.deepEqual(reviewQuestions(report), [{ text: '需核实：查证怀表何时普及。', quote: '怀表' }]);
    const reports = [
        { name: '首审', status: 'fail', issues: [issue()] }, { name: '甲', status: 'fail', issues: [issue('怀表')] },
        { name: '乙', status: 'pass', issues: [] },
    ];
    assert.deepEqual(reviewQuestions(report, reports), [{ text: '需核实：林舟只知道姓氏。', quote: '沈遥' }]);
});

test('新审稿人名称不重复，读取时修正无效值', () => {
    const first = newReviewer();
    assert.equal(first.name, '审稿人 2');
    assert.equal(newReviewer([first]).name, '审稿人 3');
    assert.deepEqual(readReviewers({}), []);
    assert.deepEqual(readReviewers({ reviewers: 'x' }), []);
    assert.deepEqual(readReviewers({ reviewers: [{ name: 1, checks: ['x', 'canon'], when: 'never' }] }),
        [{ name: '', instructions: '', checks: ['canon'], connectionId: '', when: 'always' }]);
});

test('名称、意见和问题均转义，流程页没有采用按钮', () => {
    const evil = '"><img src=x onerror=alert(1)>';
    const report = { status: 'uncertain', issues: [issue(evil, evil, evil)] };
    const panel = { reports: [{ name: evil, status: 'fail', issues: report.issues }], reasons: [evil] };
    const html = [
        renderReviewers([reviewer(evil, { instructions: `</textarea>${evil}`, connectionId: evil })], [], ''),
        renderPanel(report, panel, [], new Set(['0:0'])), renderQuestions([{ text: evil, quote: evil }], 'data-flow'),
        renderReviewSteps([{ kind: 'review', state: 'done', turn: 0, name: evil }]),
    ].join('');
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /data-panel-issue="0:0"/);
    assert.doesNotMatch(renderPanel(report, panel), /data-panel-issue/);
});

test('同一轮审稿人共用叫法，返修后的整轮都是复检', () => {
    const done = { state: 'done', report: { status: 'pass' } };
    const html = renderReviewSteps([
        { kind: 'review', turn: 0, name: '首审', ...done }, { kind: 'review', turn: 1, name: '史实', ...done },
        { kind: 'revise', turn: 0, state: 'done' }, { kind: 'review', turn: 0, ...done }, { kind: 'review', turn: 1, state: 'running' },
    ]);
    assert.deepEqual([...html.matchAll(/<li><span>(.*?)<\/span>/g)].map(match => match[1]),
        ['审稿 · 首审', '审稿 · 史实', '局部返修', '复检', '复检 · 第 2 位']);
});

test('带去考据只填写问题并派发 input，不触发搜索，替换前先确认', t => {
    const events = [];
    const box = { open: false, parentElement: null };
    const input = {
        value: '', disabled: false, closest: () => box, focus: () => events.push('focus'),
        dispatchEvent: event => events.push(event.type),
    };
    const nodes = { '[data-writing-tab="research"]': { click: () => events.push('tab') }, '[data-research-field="query"]': input };
    const find = selector => {
        assert.doesNotMatch(selector, /data-research-action/);
        return nodes[selector] ?? null;
    };
    let allowed = false;
    globalThis.window = { confirm: () => allowed };
    t.after(() => { delete globalThis.window; });
    assert.notEqual(carryQuestion(find, '  '), '');
    assert.deepEqual(events, []);
    assert.equal(carryQuestion(find, ' 怀表何时普及 '), '');
    assert.equal(input.value, '怀表何时普及');
    assert.equal(box.open, true);
    assert.deepEqual(events, ['tab', 'input', 'focus']);
    carryQuestion(find, '另一个问题');
    assert.equal(input.value, '怀表何时普及');
    allowed = true;
    carryQuestion(find, '另一个问题');
    assert.equal(input.value, '另一个问题');
    // 考据页提供专用问题字段时优先使用。
    const question = { ...input, value: '' };
    nodes['[data-research-field="question"]'] = question;
    carryQuestion(find, '专用问题');
    assert.equal(question.value, '专用问题');
});
