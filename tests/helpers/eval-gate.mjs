import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hard, semantic } from '../fixtures/wave1/fixture.mjs';
import { scanDirectoryForSecrets } from './eval-scorers.mjs';

export const BASE = 'http://127.0.0.1:8000/v1';
const models = ['grok-4.5', 'grok-4.6', 'grok-4.7', 'grok-4.7-build-fast', 'grok-composer-2.5-fast', 'grok-chat-fast'];

export function validateBase(value) {
    if (value !== BASE && value !== BASE + '/') throw new Error('Invalid --base / GROK_API_BASE');
    return BASE;
}
export function validateModel(value) {
    if (!models.includes(value)) throw new Error('Unapproved Grok model');
    return value;
}
export function parseArgs(argv, env = process.env) {
    if (env.GROK_VCR_REPLAY || env.GROK_VCR_RECORD || env.GROK_STUB) throw new Error('Live only, VCR and stubs forbidden');
    const opts = { runs: 1, out: path.join(os.tmpdir(), 'wave1-' + Date.now()), scenarios: Object.keys(hard),
        base: validateBase(env.GROK_API_BASE ?? BASE), model: validateModel(env.GROK_MODEL ?? 'grok-4.7'), judge: false };
    const seen = new Set();
    for (let i = 0; i < argv.length; i++) {
        const [key, raw] = argv[i].split(/=(.*)/s);
        if (!['--base', '--model', '--out', '--runs', '--scenarios', '--judge'].includes(key) || seen.has(key)) throw new Error('Unexpected or duplicate option');
        seen.add(key);
        if (key === '--judge' && raw === undefined) { opts.judge = true; continue; }
        const value = raw ?? argv[++i];
        if (!value?.trim() || value.startsWith('--')) throw new Error('Missing option value');
        if (key === '--base') opts.base = validateBase(value);
        if (key === '--model') opts.model = validateModel(value);
        if (key === '--out') opts.out = path.resolve(value);
        if (key === '--judge') throw new Error('Use --judge with GROK_JUDGE_MODEL');
        if (key === '--runs') {
            if (!/^(?:[1-9]|1\d|20)$/.test(value)) throw new Error('--runs must be an integer from 1 to 20');
            opts.runs = Number(value);
        }
        if (key === '--scenarios') {
            const ids = value.split(',');
            if (ids.some(id => !Object.hasOwn(hard, id)) || new Set(ids).size !== ids.length) throw new Error('Invalid --scenarios');
            opts.scenarios = ids;
        }
    }
    return opts;
}

export function scoreRuns(runs, { scenarios, runs: k, judge = false }, plan = hard) {
    let overallBlockingTotal = 0, overallBlockingPassed = 0;
    if (!Number.isInteger(k) || k < 0 || k > 20) throw new Error('Invalid --runs');
    let valid = scenarios.length > 0 && k > 0 && runs.length === k;
    const roundPass = Array(k).fill(true);
    const groups = {};
    for (const scenario of scenarios) {
        const ids = plan[scenario] ?? [];
        const soft = [...(semantic[scenario] ?? []), ...(judge ? [scenario + '.judge'] : [])];
        const rules = {};
        const rows = Array.from({ length: k }, (_, i) => runs[i]?.results?.[scenario]?.checks ?? []);
        const planned = [...ids, ...soft];
        const rounds = rows.map((row, i) => {
            const complete = row.length === planned.length && planned.every(id => row.filter(c => c.id === id
                && c.blocking === ids.includes(id) && typeof c.passed === 'boolean').length === 1);
            if (!ids.length || !complete) valid = false;
            const blockingPassed = ids.filter(id => row.some(c => c.id === id && c.blocking === true && c.passed === true)).length;
            const passed = complete && ids.length > 0 && row.every(c => c.passed === true);
            roundPass[i] &&= passed;
            return { run: i + 1, blockingPassed, blockingTotal: ids.length, passed };
        });
        for (const id of planned) {
            const blocking = ids.includes(id);
            const passed = rows.filter(row => row.some(c => c.id === id && c.passed === true && c.blocking === blocking)).length;
            rules[id] = { blocking, passed, planned: k, passAtK: passed > 0, passPowK: passed === k && k > 0,
                meetsThreshold: k > 0 && passed >= k * (blocking ? 1 : 0.8) };
        }
        const blockingTotal = ids.length * k;
        const blockingPassed = ids.reduce((n, id) => n + rules[id].passed, 0);
        overallBlockingPassed += blockingPassed;
        overallBlockingTotal += blockingTotal;
        let continuityMetrics;
        if (scenario === 'S5') {
            const detectPassed = rules['S5.conflict.detect']?.passed ?? 0;
            const cleanPassed = rules['S5.clean.no_false_positive']?.passed ?? 0;
            const falseNegatives = Math.max(0, k - detectPassed);
            const falsePositives = Math.max(0, k - cleanPassed);
            continuityMetrics = {
                totalRuns: k,
                falseNegatives,
                falseNegativeRate: k > 0 ? Number((falseNegatives / k).toFixed(4)) : 0,
                falsePositives,
                falsePositiveRate: k > 0 ? Number((falsePositives / k).toFixed(4)) : 0,
            };
        }
        groups[scenario] = {
            rounds,
            passAtK: rounds.some(r => r.passed),
            passPowK: k > 0 && rounds.every(r => r.passed),
            blockingTotal,
            blockingPassed,
            passRate: blockingTotal ? blockingPassed / blockingTotal : 0,
            rules,
            ...(continuityMetrics ? { continuityMetrics } : {}),
        };
    }
    const rules = Object.values(groups).flatMap(group => Object.values(group.rules));
    const nonempty = overallBlockingTotal > 0 && Object.values(groups).every(g => g.blockingTotal > 0);
    const passRate = nonempty ? overallBlockingPassed / overallBlockingTotal : 0;
    return { groups, overallBlockingTotal, overallBlockingPassed, overallBlockingPassRate: passRate, passRate,
        passAtK: nonempty && roundPass.some(Boolean), passPowK: valid && nonempty && rules.every(rule => rule.passPowK),
        passed: valid && nonempty && rules.every(rule => rule.meetsThreshold) };
}

function markdown(report) {
    const lines = ['# Wave 1 L4', '', `模型 ${report.model} · ${report.runs.length} 轮 · ${report.passed ? 'PASS' : 'FAIL'}`,
        `硬检查 ${report.overallBlockingPassed}/${report.overallBlockingTotal} · Pass@k ${report.passAtK} · Pass^k ${report.passPowK}`,
        `Judge ${report.judge.model ?? report.judge.reason} · 密钥扫描 ${report.secretScanOk ? 'PASS' : 'pending'}`, ''];
    for (const [id, group] of Object.entries(report.groups)) {
        lines.push(`## ${id} (${group.blockingPassed}/${group.blockingTotal})`, '');
        if (group.continuityMetrics) {
            const m = group.continuityMetrics;
            lines.push(`漏报 (falseNegatives): ${m.falseNegatives}/${m.totalRuns} (${(m.falseNegativeRate * 100).toFixed(1)}%) · 误报 (falsePositives): ${m.falsePositives}/${m.totalRuns} (${(m.falsePositiveRate * 100).toFixed(1)}%)`, '');
        }
        lines.push('| 规则 | 类型 | 实过/计划 | Pass@k | Pass^k |', '|---|---|---|---|---|');
        for (const [key, r] of Object.entries(group.rules)) lines.push(`| ${key} | ${r.blocking ? '硬' : '语义'} | ${r.passed}/${r.planned} | ${r.passAtK} | ${r.passPowK} |`);
    }
    return lines.join('\n');
}

export async function publishReport(out, summary, secrets, signal) {
    await fs.mkdir(path.dirname(out), { recursive: true });
    const temp = await fs.mkdtemp(path.join(path.dirname(out), '.wave1-'));
    try {
        const report = { ...summary };
        delete report.secretScanOk;
        for (let pass = 0; pass < 2; pass++) {
            signal?.throwIfAborted();
            await fs.writeFile(path.join(temp, 'report.json'), JSON.stringify(report, null, 2));
            await fs.writeFile(path.join(temp, 'report.md'), markdown(report));
            const scan = await scanDirectoryForSecrets(temp, secrets);
            if (!scan.ok || scan.scannedFiles < 2) throw new Error('Secret scan failed');
            report.secretScanOk = true;
        }
        signal?.throwIfAborted();
        await fs.rename(temp, out);
    } finally {
        await fs.rm(temp, { recursive: true, force: true });
    }
}
