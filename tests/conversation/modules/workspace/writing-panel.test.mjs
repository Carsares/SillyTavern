import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewersError, runReviewPanel } from '../../../../public/shared/conversation/writing-panel.js';

const base = { checks: ['style'], instructions: '保留称呼', models: { review: 'main', revise: '', polish: '' }, maxRounds: 2, polish: false };
const reviewer = { name: ' 二审 ', instructions: '查年代', checks: ['canon'], connectionId: 'second', when: 'always' };
const text = '他推门。她转身。';
const pass = { status: 'pass', issues: [] };
const issue = { quote: '他推门', evidence: '上文门已锁死', suggestion: '改为敲门' };
const fail = { status: 'fail', issues: [issue] };
const uncertain = { ...fail, status: 'uncertain' };
const change = patch => ({ status: 'fail', issues: [{ ...issue, ...patch }] });

test('审稿人严格字段、数量、签名、条件和模型边界', () => {
    for (const valid of [undefined, [], [reviewer]]) assert.equal(reviewersError(valid), '');
    for (const invalid of [null, {}, [null], Array(1), [reviewer, { ...reviewer, name: '二审' }],
        Array.from({ length: 5 }, (_, i) => ({ ...reviewer, name: String(i) })), [{}]]) assert.ok(reviewersError(invalid));
    for (const patch of [{ name: '首审' }, { name: ' '.repeat(5) }, { name: '名'.repeat(65) }, { extra: true },
        { instructions: '文'.repeat(16001) }, { instructions: null }, { when: 'sometimes' }, { checks: ['unknown'] },
        { checks: [] }, { checks: ['style', 'style'] }, { checks: Array(1) }, { connectionId: ' ' },
        { connectionId: 'x'.repeat(257) }, { connectionId: '__proto__' }]) {
        assert.ok(reviewersError([{ ...reviewer, ...patch }]));
    }
});

test('只看首审决定后续人选，串行隔离要求、检查项与连接', async () => {
    const reviewers = ['always', 'if-pass', 'if-issue', 'if-uncertain'].map(when => ({ ...reviewer, when, name: when, instructions: when }));
    for (const [first, selected] of [[pass, 'if-pass'], [fail, 'if-issue'], [uncertain, 'if-uncertain']]) {
        const received = [];
        let active = false;
        const { reports } = await runReviewPanel({ settings: { ...base, reviewers }, text, review: async single => {
            assert.equal(active, false);
            active = true;
            await Promise.resolve();
            received.push(structuredClone(single));
            single.checks.pop();
            single.models.review = '';
            active = false;
            return received.length === 1 ? first : first === pass ? fail : pass;
        } });
        assert.deepEqual(reports.map(item => item.name), ['首审', 'always', selected]);
        assert.deepEqual(received[0], base);
        for (const i of [1, 2]) {
            assert.deepEqual(received[i], { ...base, checks: ['canon'], instructions: '保留称呼\n\n' + reports[i].name,
                models: { ...base.models, review: 'second' } });
        }
    }
});

async function panel(results, options = {}) {
    const reviewers = results.slice(1).map((_, i) => ({ ...reviewer, name: ' 读者' + i + ' ' }));
    return runReviewPanel({ settings: { ...base, reviewers }, text, review: () => results.shift(), ...options });
}

test('通过、相同意见合并和不相交问题保留署名与稳定次序', async () => {
    assert.deepEqual((await panel([pass, pass])).report, pass);
    const other = change({ quote: '她转身', suggestion: '改为回头' });
    const result = await panel([fail, change({ evidence: '钥匙不在场' }), other]);
    assert.deepEqual(result.report, { status: 'fail', issues: [issue, ...other.issues] });
    assert.deepEqual(result.reasons, []);
    assert.equal(result.reports[1].name, '读者0');
    assert.equal(result.reports[1].issues[0].evidence, '钥匙不在场');
});

test('少数反对、证据不足、重叠、建议分歧及重复返修均需确认', async () => {
    for (const results of [[fail, pass, pass], [pass, fail, fail], [uncertain, fail], [fail, change({ quote: '门。她' })],
        [fail, change({ suggestion: '开锁' })], [change({ evidence: '证据不足' })], [change({ evidence: '' })],
        [change({ quote: '缺失' })], [change({ quote: '。' })]]) {
        const result = await panel(results);
        assert.equal(result.report.status, 'uncertain');
        assert.ok(result.reasons.length);
    }
    assert.equal((await panel([fail], { repaired: [{ start: 2, end: 4 }] })).report.status, 'uncertain');
    assert.equal((await panel([fail], { repaired: [{ start: 3, end: 4 }] })).report.status, 'fail');
    await assert.rejects(panel([fail], { repaired: [{ start: 2, end: 1 }] }));
});

test('旧设置单审，拒绝重入，失败释放并中止后续请求', async () => {
    const settings = { ...base, reviewers: [reviewer] };
    let calls = 0;
    await assert.rejects(runReviewPanel({ settings, text, review: async () => {
        calls++;
        await assert.rejects(panel([pass], { settings }), /重复启动/);
        throw new Error('已停止');
    } }), /已停止/);
    assert.equal(calls, 1);
    assert.deepEqual((await panel([pass, pass], { settings })).report, pass);
    assert.deepEqual((await panel([fail], { settings: base })).report, fail);
    await assert.rejects(panel([{ status: 'pass', issues: [issue] }]), /格式无效/);
});
