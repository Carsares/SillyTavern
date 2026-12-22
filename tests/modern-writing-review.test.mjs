import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewChecks, newReviewSettings, runReview } from '../public/modern/actions/writing-review.js';

// Synthetic scene only. `generate` is the sole boundary: no network, DOM or real model.
const QUOTE = '沈遥，你来晚了。';
const TEXT = `雨敲着窗。林舟抬头，说：“${QUOTE}”\n来人收起伞，把信放在桌上。`;
const CONTEXT = '约束：林舟只知道来客姓沈，不知道全名。';
const CANON = '作者指定改编：林舟已看过来客的名片，知道全名沈遥。';

const issue = (quote = QUOTE) => ({ quote, evidence: '约束写明林舟只知道姓沈。', suggestion: '改用姓氏称呼。' });
const pass = () => JSON.stringify({ status: 'pass', issues: [] });
const fail = (...issues) => JSON.stringify({ status: 'fail', issues: issues.length ? issues : [issue()] });
const uncertain = (quote = QUOTE) => JSON.stringify({ status: 'uncertain', issues: [{ ...issue(quote), evidence: '两条设定冲突，需要作者决定。' }] });
const replacement = value => JSON.stringify({ replacement: value });

function freeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

/** Scripted model. An unexpected extra call fails the test. */
function script(...replies) {
    const calls = [];
    const generate = async request => {
        calls.push({ ...request });
        assert.ok(calls.length <= replies.length, `多余的模型调用：${request.kind}`);
        const reply = replies[calls.length - 1];
        if (reply instanceof Error) throw reply;
        return reply;
    };
    return { calls, generate, kinds: () => calls.map(call => call.kind) };
}

function run(model, options = {}) {
    const { settings, ...rest } = options;
    return runReview({
        mode: 'repair', text: TEXT, context: CONTEXT,
        settings: freeze({ ...newReviewSettings(), ...settings }),
        generate: model.generate,
        ...rest,
    });
}

/** Unresolvable input may either throw or return, but must never pass or alter the text. */
async function assertNeverPasses(promise, text = TEXT) {
    let result;
    try {
        result = await promise;
    } catch (error) {
        assert.equal(error.name === 'AssertionError', false, error.message);
        assert.match(error.message, /[\u4e00-\u9fff]/, '错误信息应为中文');
        return;
    }
    assert.notEqual(result.report.status, 'pass');
    assert.equal(result.text, text);
    assert.equal(result.polished, false);
}

test('审稿项与默认设置：四类检查，每次返回全新对象', () => {
    assert.ok(reviewChecks instanceof Map);
    assert.deepEqual([...reviewChecks.keys()].sort(), ['canon', 'continuity', 'knowledge', 'style']);
    const first = newReviewSettings();
    assert.ok(Array.isArray(first.checks));
    assert.ok(first.checks.every(key => reviewChecks.has(key)));
    assert.equal(first.instructions, '');
    assert.equal(first.maxRounds, 2);
    assert.equal(first.polish, false);
    assert.deepEqual(first.models, { review: '', revise: '', polish: '' });
    const expected = structuredClone(first);
    first.checks.push('脏数据');
    first.models.review = 'x';
    assert.deepEqual(newReviewSettings(), expected);
});

test('只审稿：误知问题带原句和证据，只调用一次且不改稿', async () => {
    const model = script(fail());
    const result = await run(model, { mode: 'review', settings: { polish: true, instructions: '重点核对称呼' } });
    assert.deepEqual(model.kinds(), ['review']);
    assert.equal(result.text, TEXT);
    assert.equal(result.report.status, 'fail');
    assert.deepEqual(result.report.issues, [issue()]);
    assert.equal(result.rounds, 0);
    assert.equal(result.polished, false);
    assert.deepEqual(result.steps.map(step => step.kind), ['review']);
    for (const part of [QUOTE, '林舟只知道来客姓沈', '重点核对称呼']) {
        assert.ok(model.calls[0].content.includes(part), `审稿请求缺少：${part}`);
    }
});

test('允许的改编：作者指定看过名片时通过并保留真名', async () => {
    const model = script(pass());
    const result = await run(model, { context: CANON });
    assert.deepEqual(model.kinds(), ['review']);
    assert.ok(model.calls[0].content.includes('名片'));
    assert.equal(result.report.status, 'pass');
    assert.equal(result.text, TEXT);
    assert.equal(result.rounds, 0);
});

test('接受外层 Markdown JSON 围栏', async () => {
    const fence = body => '```json\n' + body + '\n```';
    const model = script(fence(fail()), fence(replacement('沈小姐，你来晚了。')), fence(pass()));
    const result = await run(model);
    assert.equal(result.report.status, 'pass');
    assert.equal(result.text, TEXT.replace(QUOTE, '沈小姐，你来晚了。'));
});

test('单处返修：仅替换定位原句并强制复检', async () => {
    const model = script(fail(), replacement('沈小姐，你来晚了。'), pass());
    const seen = [];
    const result = await run(model, { onStep: step => seen.push(step) });
    const revised = TEXT.replace(QUOTE, '沈小姐，你来晚了。');
    assert.deepEqual(model.kinds(), ['review', 'revise', 'review']);
    assert.ok(model.calls[1].content.includes(QUOTE));
    assert.ok(model.calls[1].content.includes('改用姓氏称呼'));
    assert.ok(model.calls[2].content.includes('沈小姐'));
    assert.equal(result.text, revised);
    assert.equal(result.report.status, 'pass');
    assert.equal(result.rounds, 1);
    assert.deepEqual(result.steps.map(step => step.kind), ['review', 'revise', 'review']);
    assert.deepEqual(seen.map(step => step.kind), ['review', 'revise', 'review']);
    assert.equal(seen.at(-1).text, revised);
    assert.equal(seen.at(-1).report.status, 'pass');
});

test('每轮只修一个问题', async () => {
    const other = issue('来人收起伞');
    const model = script(fail(issue(), other), replacement('沈小姐，你来晚了。'), pass());
    const result = await run(model, { settings: { maxRounds: 1 } });
    assert.deepEqual(model.kinds(), ['review', 'revise', 'review']);
    assert.equal(result.text, TEXT.replace(QUOTE, '沈小姐，你来晚了。'));
});

test('两轮上限：持续不合格时停止并保持 fail', async () => {
    const model = script(
        fail(), replacement('沈同学，你来晚了。'),
        fail(issue('沈同学，你来晚了。')), replacement('沈小姐，你来晚了。'),
        fail(issue('沈小姐，你来晚了。')),
    );
    const result = await run(model);
    assert.deepEqual(model.kinds(), ['review', 'revise', 'review', 'revise', 'review']);
    assert.equal(result.rounds, 2);
    assert.equal(result.report.status, 'fail');
    assert.equal(result.text, TEXT.replace(QUOTE, '沈小姐，你来晚了。'));
});

test('零轮返修：只做审稿', async () => {
    const model = script(fail());
    const result = await run(model, { settings: { maxRounds: 0, polish: true } });
    assert.deepEqual(model.kinds(), ['review']);
    assert.equal(result.text, TEXT);
    assert.equal(result.report.status, 'fail');
    assert.equal(result.rounds, 0);
});

test('定向修单条：不修其他问题，复检失败也不追加返修', async () => {
    const chosen = freeze(issue());
    const model = script(replacement('沈小姐，你来晚了。'), fail(issue('来人收起伞')));
    const result = await run(model, { issue: chosen });
    assert.deepEqual(model.kinds(), ['revise', 'review']);
    assert.equal(result.text, TEXT.replace(QUOTE, '沈小姐，你来晚了。'));
    assert.equal(result.report.status, 'fail');
});

test('待作者决定：不返修、不润色、不通过', async () => {
    const model = script(uncertain());
    const result = await run(model, { settings: { polish: true } });
    assert.deepEqual(model.kinds(), ['review']);
    assert.equal(result.report.status, 'uncertain');
    assert.equal(result.text, TEXT);
    assert.equal(result.polished, false);
});

test('返修后复检转为 uncertain 时立即停止', async () => {
    const model = script(fail(), replacement('沈小姐，你来晚了。'), uncertain('沈小姐，你来晚了。'));
    const result = await run(model, { settings: { polish: true } });
    assert.deepEqual(model.kinds(), ['review', 'revise', 'review']);
    assert.equal(result.report.status, 'uncertain');
    assert.equal(result.polished, false);
});

test('通过后润色并再次复核', async () => {
    const polished = TEXT.replace('雨敲着窗。', '夜雨轻叩窗棂。');
    const model = script(pass(), polished, pass());
    const result = await run(model, { settings: { polish: true } });
    assert.deepEqual(model.kinds(), ['review', 'polish', 'review']);
    assert.ok(model.calls[2].content.includes('夜雨轻叩窗棂'));
    assert.equal(result.text, polished);
    assert.equal(result.polished, true);
    assert.equal(result.report.status, 'pass');
});

test('单独润色也复核；复核发现问题时不得标为通过', async () => {
    const polished = TEXT.replace('雨敲着窗。', '沈遥推门时，雨敲着窗。');
    const model = script(polished, fail(issue('沈遥推门时')));
    const result = await run(model, { mode: 'polish' });
    assert.deepEqual(model.kinds(), ['polish', 'review']);
    assert.equal(result.text, polished);
    assert.equal(result.polished, true);
    assert.equal(result.report.status, 'fail');
});

test('审稿空结果或坏格式直接抛出中文错误', async t => {
    const bad = {
        空: '', 空白: '  \n ', 非JSON: '看起来没问题', 截断: '{"status":"pass"', null值: 'null', 数组: '[]',
        未知状态: '{"status":"ok","issues":[]}', 缺问题列表: '{"status":"pass"}',
        问题非数组: '{"status":"fail","issues":"有问题"}',
    };
    for (const [name, raw] of Object.entries(bad)) {
        await t.test(name, async () => {
            const model = script(raw);
            await assert.rejects(run(model), /[\u4e00-\u9fff]/);
            assert.equal(model.calls.length, 1);
        });
    }
});

test('缺证据、缺原句或空问题列表不能误判通过，也不返修', async t => {
    const bad = {
        缺证据: { status: 'fail', issues: [{ quote: QUOTE, suggestion: '改称呼' }] },
        空证据: { status: 'fail', issues: [{ ...issue(), evidence: '  ' }] },
        缺原句: { status: 'fail', issues: [{ evidence: '约束', suggestion: '改称呼' }] },
        fail无问题: { status: 'fail', issues: [] },
        uncertain无问题: { status: 'uncertain', issues: [] },
    };
    for (const [name, report] of Object.entries(bad)) {
        await t.test(name, async () => {
            const model = script(JSON.stringify(report));
            await assertNeverPasses(run(model));
            assert.deepEqual(model.kinds(), ['review']);
        });
    }
});

test('重复锚点或不存在的原句：不得任选一处替换', async t => {
    const doubled = `${QUOTE}\n他又说了一遍：${QUOTE}`;
    for (const [name, text, quote] of [['重复', doubled, QUOTE], ['不存在', TEXT, '原文没有这句话']]) {
        await t.test(name, async () => {
            // Extra replies allow an implementation to ask for a replacement, but it must not apply it.
            const model = script(fail(issue(quote)), replacement('沈小姐。'), pass());
            await assertNeverPasses(run(model, { text }), text);
        });
    }
});

test('拒绝无意义替换和返修坏格式', async t => {
    const bad = {
        原样替换: replacement(QUOTE), 空结果: '', 非JSON: '沈小姐，你来晚了。', 缺字段: '{}',
        类型错误: '{"replacement":42}',
    };
    for (const [name, raw] of Object.entries(bad)) {
        await t.test(name, async () => {
            const model = script(fail(), raw, pass());
            await assertNeverPasses(run(model, { settings: { maxRounds: 1 } }));
        });
    }
});

test('润色空结果抛出中文错误', async () => {
    const model = script('  \n', pass());
    await assert.rejects(run(model, { mode: 'polish' }), /[\u4e00-\u9fff]/);
    assert.deepEqual(model.kinds(), ['polish']);
});

test('执行异常抛出中文错误且不继续调用', async () => {
    const model = script(fail(), new TypeError('fetch failed'));
    await assert.rejects(run(model), /[\u4e00-\u9fff]/);
    assert.deepEqual(model.kinds(), ['review', 'revise']);
});

test('取消与普通异常可区分', async () => {
    const aborted = Object.assign(new Error('已停止'), { name: 'AbortError' });
    const model = script(fail(), aborted);
    await assert.rejects(run(model), error => error.name === 'AbortError' || /停止/.test(error.message));
    assert.deepEqual(model.kinds(), ['review', 'revise']);

    const broken = script(new Error('模型服务异常'));
    await assert.rejects(run(broken), error => error.name !== 'AbortError' && !/停止/.test(error.message));
});

test('各步骤可分别指定模型或继承默认', async () => {
    const replies = () => script(fail(), replacement('沈小姐，你来晚了。'), pass(), TEXT.replace(QUOTE, '沈小姐，您来晚了。'), pass());
    const specific = replies();
    await run(specific, { settings: { polish: true, models: { review: 'm-review', revise: 'm-revise', polish: 'm-polish' } } });
    assert.deepEqual(specific.calls.map(call => call.connectionId), ['m-review', 'm-revise', 'm-review', 'm-polish', 'm-review']);

    const inherited = replies();
    await run(inherited, { settings: { polish: true } });
    assert.ok(inherited.calls.every(call => !call.connectionId));
});

test('特殊字符按字面替换，输入保持不变', async () => {
    const quote = '他写下“$& (.*) [a]\\n”——🌧️';
    const value = '她写下 $1 $$ $` \\ "雨" <b>';
    const text = `开头。\n${quote}\n结尾。`;
    const settings = freeze({ ...newReviewSettings(), maxRounds: 1 });
    const before = structuredClone(settings);
    const model = script(fail(issue(quote)), replacement(value), pass());
    const input = freeze({ mode: 'repair', text, context: CONTEXT, settings, generate: model.generate });
    const result = await runReview(input);
    assert.equal(result.text, `开头。\n${value}\n结尾。`);
    assert.equal(input.text, text);
    assert.deepEqual(settings, before);
});
