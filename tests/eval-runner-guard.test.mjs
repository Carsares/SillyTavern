import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hard, semantic, markers, range, repeated, fragment } from './fixtures/wave1/fixture.mjs';
import { BASE, parseArgs, scoreRuns, publishReport } from './helpers/eval-gate.mjs';
import { auditPayload, auditExtractionQuotes, judgeEvidence, scanDirectoryForSecrets, tailControl } from './helpers/eval-scorers.mjs';
import { verifyJudge } from './helpers/live-session.mjs';
import { checkedPlan } from './helpers/wave-scenarios.mjs';

function records(k, scenarios = Object.keys(hard)) {
    return Array.from({ length: k }, (_, i) => ({ run: i + 1, results: Object.fromEntries(scenarios.map(key => [key, {
        checks: [...hard[key], ...semantic[key]].map(id => ({ id, passed: true, blocking: hard[key].includes(id) })),
    }])) }));
}
const opts = { runs: 3, scenarios: Object.keys(hard) };

test('only exact approved base, model, scenarios and canonical run count', () => {
    assert.deepEqual(parseArgs(['--scenarios=S2,S1'], {}).scenarios, ['S2', 'S1']);
    assert.equal(parseArgs(['--base', BASE + '/', '--runs=20'], {}).runs, 20);
    assert.equal(parseArgs([], {}).judge, false);
    for (const base of ['https://example.com/v1', 'http://127.0.0.1:8001/v1', 'http://localhost:8000/v1',
        'http://127.1:8000/v1', BASE + '/..', BASE + '?x', BASE + '#', BASE + '//', BASE.replace('127', 'user@127'), '']) {
        assert.throws(() => parseArgs(['--base=' + base], {}));
        assert.throws(() => parseArgs(['--base', BASE], { GROK_API_BASE: base }));
    }
    for (const args of [['--model=unknown'], ['--model', 'grok-4.7-alias'], ['--scenarios=S1,S1'], ['--scenarios=S6'],
        ['--base', BASE, '--base', BASE], ['--stub'], ['--judge=false'], ['--runs']]) assert.throws(() => parseArgs(args, {}));
    for (const env of [{ GROK_MODEL: 'bad' }, { GROK_VCR_REPLAY: 'a' }, { GROK_VCR_RECORD: 'b' }, { GROK_STUB: '1' }]) {
        assert.throws(() => parseArgs([], env));
    }
    for (const value of ['0', '-1', '1.5', 'NaN', 'Infinity', '21', '999', 'abc', '', '2e0', '+1', ' 2', '01']) {
        assert.throws(() => parseArgs(['--runs=' + value], {}));
        assert.throws(() => parseArgs(['--runs', value], {}));
    }
});

test('CLI skip always exits 2, invalid options exit 1', () => {
    const runner = fileURLToPath(new URL('./writing-eval.runner.mjs', import.meta.url));
    const run = args => spawnSync(process.execPath, [runner, ...args], { env: {}, encoding: 'utf8', timeout: 10000 });
    const skipped = run([]);
    assert.equal(skipped.status, 2);
    assert.match(skipped.stdout, /SKIP/);
    assert.equal(run(['--runs=0']).status, 1);
    assert.equal(run(['--base=https://example.com']).status, 1);
});

test('S1 45/45, one failure cannot be offset by other scenarios', () => {
    const runs = records(3);
    const clean = scoreRuns(runs, opts);
    assert.equal(clean.groups.S1.blockingPassed, 45);
    assert.equal(clean.groups.S1.blockingTotal, 45);
    assert.ok(clean.passed && clean.passPowK && clean.passAtK);
    runs[0].results.S1.checks[0].passed = false;
    const failed = scoreRuns(runs, opts);
    assert.ok(!failed.passed && !failed.passPowK && failed.passAtK);
    assert.equal(failed.groups.S1.blockingPassed, 44);
    runs[0].results.S1.checks.splice(0, 1);
    assert.equal(scoreRuns(runs, opts).passed, false);
    runs[0].results.S1.checks.push(runs[0].results.S1.checks[0]);
    assert.equal(scoreRuns(runs, opts).passed, false);
    assert.equal(scoreRuns(records(2), opts).passed, false);
});

test('empty denominator or any empty scenario fails with rate zero', () => {
    for (const result of [scoreRuns([], { runs: 0, scenarios: [] }), scoreRuns([], { runs: 0, scenarios: ['S1'] }),
        scoreRuns(records(3), opts, { ...hard, S3: [] }), scoreRuns(records(3), { ...opts, scenarios: [] })]) {
        assert.equal(result.passRate, 0);
        assert.equal(result.passed, false);
    }
});

test('semantic thresholds are per rule and require full denominator', () => {
    for (const k of [3, 5]) {
        const runs = records(k);
        runs[0].results.S2.checks.at(-1).passed = false;
        const args = { ...opts, runs: k };
        assert.equal(scoreRuns(runs, args).passed, k === 5);
        runs[0].results.S2.checks.pop();
        assert.equal(scoreRuns(runs, args).passed, false);
        assert.equal(scoreRuns(records(k), { ...args, judge: true }).passed, false);
    }
});

test('empty, forged, shifted and non-boolean evidence never counts', () => {
    const source = '原文。';
    const good = { passed: true, start: 0, end: 2, quote: '原文' };
    assert.ok(judgeEvidence(source, good));
    for (const change of [{ passed: 1 }, { passed: 'true' }, { passed: false }, { quote: '伪造' }, { quote: '', end: 0 },
        { quote: ' ' }, { start: 1 }, { end: '2' }, { start: -1 }, { end: 99 }]) assert.ok(!judgeEvidence(source, { ...good, ...change }));
    for (const quote of ['', ' ', '伪造']) assert.ok(!auditExtractionQuotes(source, { entries: [{ quote }] }).ok);
    assert.ok(!auditExtractionQuotes(source, {}).ok);
});

test('judge rejects same family, aliases and unverified metadata', () => {
    const model = { id: 'gpt-4.1', root: 'gpt-4.1', owned_by: 'openai' };
    assert.equal(verifyJudge([model], model.id).enabled, true);
    for (const change of [{ root: 'grok-4.7' }, { owned_by: 'xai' }, { alias: true }, { id: 'grok-4.6' }]) {
        assert.throws(() => verifyJudge([{ ...model, ...change }], change.id ?? model.id));
    }
    assert.throws(() => verifyJudge([], model.id));
});

test('missing action, stop or unknown actor cannot use parser defaults', () => {
    const characters = [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }];
    const read = value => checkedPlan(JSON.stringify(value), characters, ['a', 'b']);
    assert.equal(read({ next: '人物2', action: 'act' }).actor.id, 'b');
    for (const value of [{ next: '停笔' }, { next: '人物1' }, { next: '人物2', action: 'bad' }, { next: '人物3', action: 'act' }]) {
        assert.throws(() => read(value));
    }
});

test('long tail leakage fails even with positive control and never enters diagnostics', () => {
    assert.ok(tailControl());
    const result = auditPayload({ model: 'test', messages: [{ role: 'user', content: markers[0] + '雨'.repeat(200000) + markers[1] }] },
        { required: [markers[0]], forbidden: [markers[1]] });
    assert.ok(!result.ok && result.hits === 1 && result.missing === 0);
    assert.ok(markers.every(marker => !JSON.stringify(result).includes(marker)));
    assert.equal(repeated.slice(range.start, range.end), fragment);
    assert.equal(repeated.split(fragment).length, 3);
    assert.ok(range.start > repeated.indexOf(fragment));
});

test('scan failure or cancellation never publishes, binary scans fail closed', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wave-guard-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const out = path.join(root, 'published');
    const secret = 'synthetic-sensitive-marker';
    const runs = records(3);
    const report = { runs, ...scoreRuns(runs, opts), judge: { enabled: false, reason: 'default-disabled' }, model: 'grok-4.7' };
    await assert.rejects(publishReport(out, { ...report, leaked: secret }, [secret]), /Secret scan failed/);
    await assert.rejects(publishReport(out, report, [secret], AbortSignal.abort()));
    assert.deepEqual(await fs.readdir(root), []);
    await publishReport(out, report, [secret]);
    assert.equal(JSON.parse(await fs.readFile(path.join(out, 'report.json'))).secretScanOk, true);
    assert.equal((await scanDirectoryForSecrets(out, [secret])).scannedFiles, 2);
    await fs.writeFile(path.join(out, 'shot.png'), Buffer.concat([Buffer.from([137, 80, 78, 71, 0]), Buffer.from(secret)]));
    assert.equal((await scanDirectoryForSecrets(out, [secret])).ok, false);
    await fs.symlink('shot.png', path.join(out, 'link'));
    await assert.rejects(scanDirectoryForSecrets(out, [secret]));
    await assert.rejects(publishReport(out, report, [secret]));
    assert.deepEqual(await fs.readdir(root), ['published']);
});

test('S1-S4 counts stay intact and S5 reports explicit falseNegatives and falsePositives', async t => {
    assert.equal(hard.S1.length, 15);
    assert.equal(semantic.S1.length, 0);
    assert.equal(hard.S2.length, 15);
    assert.equal(semantic.S2.length, 1);
    assert.equal(hard.S3.length, 15);
    assert.equal(semantic.S3.length, 1);
    assert.equal(hard.S4.length, 6);
    assert.equal(semantic.S4.length, 1);
    assert.equal(hard.S5.length, 4);
    assert.equal(semantic.S5.length, 2);

    const runs = records(5, ['S5']);
    runs[0].results.S5.checks.find(c => c.id === 'S5.conflict.detect').passed = false;
    runs[1].results.S5.checks.find(c => c.id === 'S5.clean.no_false_positive').passed = false;
    const scored = scoreRuns(runs, { runs: 5, scenarios: ['S5'] });
    assert.deepEqual(scored.groups.S5.continuityMetrics, {
        totalRuns: 5,
        falseNegatives: 1,
        falseNegativeRate: 0.2,
        falsePositives: 1,
        falsePositiveRate: 0.2,
    });
    assert.equal(scored.passed, true);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wave-s5-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const out = path.join(root, 'published');
    await publishReport(out, { runs, ...scored, judge: { enabled: false, reason: 'default-disabled' }, model: 'grok-4.7' }, []);
    const md = await fs.readFile(path.join(out, 'report.md'), 'utf8');
    assert.match(md, /falseNegatives.*1\/5/);
    assert.match(md, /falsePositives.*1\/5/);
});
