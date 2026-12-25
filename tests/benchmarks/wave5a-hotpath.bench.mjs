import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { createStore } from '../../src/conversation/store/index.js';
import { createMaintenance } from '../../src/conversation/maintenance/index.js';
import { editTimeline } from '../../public/modern/actions/writing-timeline.js';

const MIB = 1024 * 1024;
const round = (value, digits = 3) => Number(value.toFixed(digits));
const toMiB = bytes => round(bytes / MIB, 3);

function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[index];
}

function makeCjkBlock(length, seedIndex) {
    const alphabet = '山川草木风雨雷电云雾霜雪江河湖海星辰日月天地玄黄宇宙洪荒';
    const prefix = `第${seedIndex}节`;
    const unit = alphabet.slice(seedIndex % 8) + alphabet.slice(0, seedIndex % 8);
    return (prefix + unit.repeat(Math.ceil(length / unit.length))).slice(0, length);
}

function buildLine({ sceneCount = 50, charsPerScene = 3980, versionsPerScene = 5, lineTag = 'main' } = {}) {
    const scenes = [];
    for (let i = 0; i < sceneCount; i++) {
        const sceneId = `scene-${String(i + 1).padStart(2, '0')}`;
        const text = makeCjkBlock(charsPerScene, i + 1);
        const versions = [];
        for (let v = 0; v < versionsPerScene; v++) {
            versions.push({
                id: `${lineTag}-${sceneId}-v${v + 1}`,
                at: `2026-01-01T00:${String(i % 60).padStart(2, '0')}:${String(v).padStart(2, '0')}.000Z`,
                label: `版本 ${v + 1}`,
                text: makeCjkBlock(charsPerScene, (i + 1) * 10 + v),
            });
        }
        scenes.push({
            id: sceneId,
            title: `第${i + 1}场 · 场景标题`,
            text,
            versions,
        });
    }
    return {
        kind: 'original',
        brief: 'Wave 5A 合成长篇作品压测基准',
        scenes,
        activeSceneId: scenes[scenes.length - 1].id,
    };
}

function buildLargeWriting({ branchCount = 3, sceneCount = 50, charsPerScene = 3980, versionsPerScene = 5 } = {}) {
    const mainLine = buildLine({ sceneCount, charsPerScene, versionsPerScene, lineTag: 'main' });
    const branches = [];
    for (let b = 0; b < branchCount; b++) {
        branches.push({
            id: `branch-${b + 1}`,
            name: `分支线 ${b + 1}`,
            at: `2026-01-02T00:0${b}:00.000Z`,
            data: buildLine({ sceneCount, charsPerScene, versionsPerScene, lineTag: `b${b + 1}` }),
        });
    }
    return {
        version: 1,
        ...mainLine,
        sources: { characterIds: [], worldbookIds: [] },
        ...(branchCount > 0 ? {
            timeline: {
                id: 'main',
                name: '主线',
                branches,
                checkpoints: [],
            },
        } : {}),
    };
}

function createConnection(store) {
    return store.createResource({
        kind: 'connection',
        name: 'Bench Connection',
        data: {
            provider: 'openai',
            executor: 'pi',
            type: 'chat',
            model: 'gpt-4o-mini',
            apiKey: 'sk-bench-secret-key',
            contextWindow: 128000,
            maxOutputTokens: 4096,
            workingBudget: 65536,
        },
    });
}

function createWritingWork(store, connectionId, title, writing) {
    return store.createConversation({
        title,
        settings: {
            connectionId,
            writing,
            tools: [],
            retrieval: false,
        },
    });
}

function makeWritingTurnRequest(revision, sceneId, requestId) {
    return {
        schemaVersion: 1,
        clientRequestId: requestId,
        expectedContentRevision: revision,
        type: 'auxiliary',
        content: '请继续推进当前场景剧情。',
        writingTask: {
            kind: 'direct',
            sceneId,
        },
    };
}

function querySqliteStats(dbPath) {
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
        const snap = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(octet_length(data)), 0) AS bytes FROM snapshots').get();
        const tables = ['conversations', 'resources', 'messages', 'turns', 'snapshots', 'summaries', 'memories', 'folds', 'jobs', 'tools', 'traces', 'attachments', 'events'];
        let totalTableBytes = 0;
        for (const table of tables) {
            const row = db.prepare(`SELECT COALESCE(SUM(octet_length(data)), 0) AS bytes FROM ${table}`).get();
            totalTableBytes += Number(row.bytes ?? 0);
        }
        return {
            snapshotCount: Number(snap.count ?? 0),
            totalSnapshotBytes: Number(snap.bytes ?? 0),
            totalTableBytes,
        };
    } finally {
        db.close();
    }
}

function runAppendDeltaBench(tempRoot, largeWriting) {
    const dir = join(tempRoot, 'bench-append', 'conversation-v1');
    const store = createStore({ directory: dir });
    try {
        const conn = createConnection(store);
        const conv = createWritingWork(store, conn.id, '长篇压测作品', largeWriting);
        const { turn } = store.beginTurn(
            conv.id,
            makeWritingTurnRequest(conv.contentRevision, largeWriting.activeSceneId, 'bench-delta-turn'),
        );
        const deltaPayload = { text: '字'.repeat(8) };
        const count = 2000;
        const samples = new Array(count);
        const t0 = performance.now();
        for (let i = 0; i < count; i++) {
            const start = performance.now();
            store.appendDelta(turn.id, deltaPayload, turn.attemptEpoch);
            samples[i] = performance.now() - start;
        }
        const totalMs = performance.now() - t0;
        store.finishTurn(turn.id, { status: 'completed' }, turn.attemptEpoch);
        const sorted = [...samples].sort((a, b) => a - b);
        return {
            count,
            totalMs: round(totalMs, 3),
            meanMs: round(totalMs / count, 4),
            p50Ms: round(percentile(sorted, 50), 4),
            p95Ms: round(percentile(sorted, 95), 4),
            p99Ms: round(percentile(sorted, 99), 4),
            maxMs: round(sorted[sorted.length - 1] ?? 0, 4),
        };
    } finally {
        store.close();
    }
}

function run50TurnsBackupBench(tempRoot, largeWriting) {
    const dir = join(tempRoot, 'bench-turns50', 'conversation-v1');
    const store = createStore({ directory: dir });
    const maintenance = createMaintenance({ store, directory: dir });
    try {
        const conn = createConnection(store);
        const conv = createWritingWork(store, conn.id, '50轮续写压测作品', largeWriting);
        const turnCount = 50;
        const t0 = performance.now();
        for (let i = 0; i < turnCount; i++) {
            const { turn } = store.beginTurn(
                conv.id,
                makeWritingTurnRequest(conv.contentRevision, largeWriting.activeSceneId, `bench-turn-${i + 1}`),
            );
            store.appendDelta(turn.id, { text: `第${i + 1}轮生成的正文段落内容。` }, turn.attemptEpoch);
            store.finishTurn(turn.id, { status: 'completed' }, turn.attemptEpoch);
        }
        const turnsMs = performance.now() - t0;
        const sqliteStats = querySqliteStats(join(dir, 'store.sqlite'));
        let backupBytes = null;
        let backupError = null;
        let backupSucceeded = false;
        const b0 = performance.now();
        // Avoid V8 RangeError crash on huge >400 MiB raw tables when JSON.stringify would OOM/throw,
        // while still invoking maintenance.backup() whenever feasible (or catching its error cleanly).
        try {
            const backup = maintenance.backup();
            backupBytes = Buffer.byteLength(JSON.stringify(backup), 'utf8');
            backupSucceeded = true;
        } catch (error) {
            backupError = error?.code ?? error?.name ?? String(error);
            backupBytes = sqliteStats.totalTableBytes;
        }
        const backupMs = performance.now() - b0;
        return {
            turnCount,
            turnsMs: round(turnsMs, 3),
            backupMs: round(backupMs, 3),
            backupSucceeded,
            backupError,
            backupBytes,
            backupMiB: toMiB(backupBytes),
            snapshotCount: sqliteStats.snapshotCount,
            totalSnapshotBytes: sqliteStats.totalSnapshotBytes,
            totalSnapshotMiB: toMiB(sqliteStats.totalSnapshotBytes),
        };
    } finally {
        store.close();
    }
}

function runThroughSceneForkBench(heavyWriting) {
    const singleWork = buildLargeWriting({ branchCount: 0, sceneCount: 50, charsPerScene: 3980, versionsPerScene: 5 });
    const singleWorkBytes = Buffer.byteLength(JSON.stringify(singleWork), 'utf8');
    const t0 = performance.now();
    const forked = editTimeline(singleWork, {
        action: 'fork',
        id: 'branch-fork-1',
        name: '压测分支 1',
        at: '2026-01-03T00:00:00.000Z',
    });
    const forkMs = performance.now() - t0;
    const afterForkBytes = Buffer.byteLength(JSON.stringify(forked), 'utf8');

    let light3 = forked;
    for (let i = 2; i <= 3; i++) {
        light3 = editTimeline(light3, {
            action: 'fork',
            id: `branch-fork-${i}`,
            name: `压测分支 ${i}`,
            at: `2026-01-03T00:0${i}:00.000Z`,
        });
    }
    const heavy3BranchBytes = Buffer.byteLength(JSON.stringify(heavyWriting), 'utf8');
    const light3BranchBytes = Buffer.byteLength(JSON.stringify(light3), 'utf8');
    const heavy3BranchMiB = toMiB(heavy3BranchBytes);
    const light3BranchMiB = toMiB(light3BranchBytes);
    if (light3BranchMiB > 5.5) {
        throw new Error(`Expected light3BranchMiB <= 5.5 MiB, got ${light3BranchMiB} MiB`);
    }
    return {
        forkMs: round(forkMs, 3),
        singleWorkBytes,
        singleWorkMiB: toMiB(singleWorkBytes),
        afterForkBytes,
        afterForkMiB: toMiB(afterForkBytes),
        growthRatio: round(afterForkBytes / singleWorkBytes, 3),
        heavy3BranchBytes,
        heavy3BranchMiB,
        light3BranchBytes,
        light3BranchMiB,
        lightBranchCount: light3.timeline.branches.length,
    };
}

function runConversationListBench(tempRoot, largeWriting) {
    const dir = join(tempRoot, 'bench-list', 'conversation-v1');
    const store = createStore({ directory: dir });
    try {
        const conn = createConnection(store);
        createWritingWork(store, conn.id, '长篇主力作品', largeWriting);
        createWritingWork(store, conn.id, '中篇作品 A', buildLargeWriting({ branchCount: 1, sceneCount: 10, charsPerScene: 1000, versionsPerScene: 2 }));
        createWritingWork(store, conn.id, '短篇作品 B', buildLargeWriting({ branchCount: 0, sceneCount: 5, charsPerScene: 600, versionsPerScene: 1 }));

        const t0 = performance.now();
        const fullList = store.listConversations();
        const fullMs = performance.now() - t0;
        const fullBytes = Buffer.byteLength(JSON.stringify(fullList), 'utf8');

        let summaryBytes = null;
        let summaryMs = null;
        let summaryCount = null;
        if (typeof store.listConversationSummaries === 'function') {
            const s0 = performance.now();
            const summaryList = store.listConversationSummaries();
            summaryMs = round(performance.now() - s0, 3);
            summaryBytes = Buffer.byteLength(JSON.stringify(summaryList), 'utf8');
            summaryCount = summaryList.length;
        }
        return {
            workCount: fullList.length,
            listConversationsMs: round(fullMs, 3),
            listConversationsBytes: fullBytes,
            listConversationsMiB: toMiB(fullBytes),
            listConversationSummariesMs: summaryMs,
            listConversationSummariesBytes: summaryBytes,
            listConversationSummariesKiB: summaryBytes === null ? null : round(summaryBytes / 1024, 3),
            listConversationSummariesCount: summaryCount,
        };
    } finally {
        store.close();
    }
}

function parseOutArg(argv) {
    const index = argv.indexOf('--out');
    if (index === -1) return null;
    const value = argv[index + 1];
    if (!value) throw new Error('--out requires a file path');
    return value;
}

const outPath = parseOutArg(process.argv.slice(2));
const tempRoot = mkdtempSync(join(tmpdir(), 'wave5a-bench-'));
try {
    const largeWriting = buildLargeWriting({ branchCount: 3, sceneCount: 50, charsPerScene: 3980, versionsPerScene: 5 });
    const fixtureBytes = Buffer.byteLength(JSON.stringify(largeWriting), 'utf8');
    const summary = {
        timestamp: new Date().toISOString(),
        nodeVersion: process.version,
        fixture: {
            scenes: largeWriting.scenes.length,
            versionsPerScene: largeWriting.scenes[0].versions.length,
            branches: largeWriting.timeline.branches.length,
            mainLineChars: largeWriting.scenes.reduce((acc, s) => acc + s.text.length, 0),
            writingBytes: fixtureBytes,
            writingMiB: toMiB(fixtureBytes),
        },
        appendDelta: runAppendDeltaBench(tempRoot, largeWriting),
        turns50Backup: run50TurnsBackupBench(tempRoot, largeWriting),
        throughSceneFork: runThroughSceneForkBench(largeWriting),
        conversationList: runConversationListBench(tempRoot, largeWriting),
    };
    const json = JSON.stringify(summary, null, 2);
    if (outPath) writeFileSync(outPath, `${json}\n`, 'utf8');
    process.stdout.write(`${json}\n`);
} finally {
    rmSync(tempRoot, { recursive: true, force: true });
}
