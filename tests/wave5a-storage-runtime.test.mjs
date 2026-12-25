import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { createStore } from '../src/conversation/store/index.js';
import { ENTITY_TABLES, STORAGE_VERSION, initializeDatabase } from '../src/conversation/store/persistence.js';
import { createRuntime, DELTA_COALESCE_CHARS, DELTA_COALESCE_MS } from '../src/conversation/runtime/index.js';
import { createMaintenance } from '../src/conversation/maintenance/index.js';
import { createRouter } from '../src/conversation/api/index.js';
import { createTransportCache, MAX_TRANSPORTS } from '../src/conversation/composition/index.js';
import { startServer } from '../src/conversation/server.js';
import { WRITING_MAX_BYTES, WRITING_WARN_BYTES } from '../public/shared/conversation/schemas/index.js';
import express from 'express';

function makeTempDir(t, prefix = 'wave5a-test-') {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const cleanups = [];
    t.after(async () => {
        for (const fn of cleanups.reverse()) await fn();
        rmSync(root, { recursive: true, force: true });
    });
    return { dir: join(root, 'conversation-v1'), cleanup: fn => cleanups.push(fn) };
}

function makeConnection(store, apiKey = 'sk-top-secret-key') {
    return store.createResource({
        kind: 'connection',
        name: 'Test Conn',
        data: {
            provider: 'openai',
            executor: 'pi',
            type: 'chat',
            model: 'gpt-4o-mini',
            apiKey,
            contextWindow: 128000,
            maxOutputTokens: 4096,
            workingBudget: 65536,
        },
    });
}

function makeWriting({ sceneCount = 10, charsPerScene = 2000, versionsPerScene = 2, branchCount = 1 } = {}) {
    const buildLine = tag => {
        const scenes = [];
        for (let i = 0; i < sceneCount; i++) {
            const id = `scene-${i + 1}`;
            const text = `第${i + 1}场` + '山川风月'.repeat(Math.ceil(charsPerScene / 4)).slice(0, charsPerScene);
            const versions = [];
            for (let v = 0; v < versionsPerScene; v++) {
                versions.push({
                    id: `${tag}-${id}-v${v + 1}`,
                    at: `2026-01-01T00:00:0${v}.000Z`,
                    label: `版本${v + 1}`,
                    text,
                });
            }
            scenes.push({ id, title: `场景标题 ${i + 1}`, text, versions });
        }
        return { kind: 'original', brief: '简介', scenes, activeSceneId: scenes[scenes.length - 1].id };
    };
    const main = buildLine('main');
    const branches = [];
    for (let b = 0; b < branchCount; b++) {
        branches.push({ id: `branch-${b + 1}`, name: `分支${b + 1}`, at: '2026-01-02T00:00:00.000Z', data: buildLine(`b${b + 1}`) });
    }
    return {
        version: 1,
        ...main,
        sources: { characterIds: [], worldbookIds: [] },
        ...(branchCount > 0 ? { timeline: { id: 'main', name: '主线', branches, checkpoints: [] } } : {}),
    };
}

function writingTurnRequest(revision, sceneId, clientRequestId) {
    return {
        schemaVersion: 1,
        clientRequestId,
        expectedContentRevision: revision,
        type: 'auxiliary',
        content: '继续创作当前场景',
        writingTask: { kind: 'direct', sceneId },
    };
}

test('SQLite WAL PRAGMAs and STORAGE_VERSION = 3 remain intact', t => {
    assert.equal(STORAGE_VERSION, '3');
    const { dir, cleanup } = makeTempDir(t, 'wave5a-pragma-');
    const store = createStore({ directory: dir });
    cleanup(() => store.close());
    const dbFile = join(dir, 'store.sqlite');
    const conn = makeConnection(store);
    store.createConversation({ title: 'pragma-check', settings: { connectionId: conn.id } });
    store.close();

    const db = new DatabaseSync(dbFile);
    cleanup(() => { if (db.isOpen) db.close(); });
    initializeDatabase(db);
    assert.equal(db.prepare("SELECT value FROM metadata WHERE key='storageVersion'").get().value, '3');
    assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
    assert.equal(Number(db.prepare('PRAGMA synchronous').get().synchronous), 2);
    assert.equal(Number(db.prepare('PRAGMA busy_timeout').get().timeout), 5000);
    assert.equal(Number(db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint), 1000);
    assert.equal(Number(db.prepare('PRAGMA journal_size_limit').get().journal_size_limit), 67108864);
});

test('appendDelta hotpath skips conversation parse, stays durable and recovers on reopen', t => {
    const { dir, cleanup } = makeTempDir(t, 'wave5a-delta-');
    const store = createStore({ directory: dir });
    cleanup(() => store.close());
    const conn = makeConnection(store);
    const largeWriting = makeWriting({ sceneCount: 30, charsPerScene: 4000, versionsPerScene: 4, branchCount: 2 });
    const conv = store.createConversation({ title: '大体积作品', settings: { connectionId: conn.id, writing: largeWriting, tools: [] } });
    const { turn } = store.beginTurn(conv.id, writingTurnRequest(conv.contentRevision, largeWriting.activeSceneId, 'delta-hotpath'));

    const observer = new DatabaseSync(join(dir, 'store.sqlite'));
    cleanup(() => { if (observer.isOpen) observer.close(); });
    observer.exec('CREATE TABLE audit_writes (entity TEXT, op TEXT)');
    for (const table of [...ENTITY_TABLES, 'events']) {
        for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
            observer.exec(`CREATE TRIGGER aud_${table}_${op} AFTER ${op} ON ${table} BEGIN INSERT INTO audit_writes VALUES ('${table}', '${op}'); END`);
        }
    }

    const start = performance.now();
    for (let i = 0; i < 200; i++) {
        store.appendDelta(turn.id, { text: '字'.repeat(8) }, turn.attemptEpoch);
    }
    const elapsedMs = performance.now() - start;
    const meanMs = elapsedMs / 200;
    assert.ok(meanMs < 50, `Expected appendDelta mean < 50 ms without conv parse, got ${meanMs.toFixed(3)} ms`);

    const writes = observer.prepare('SELECT DISTINCT entity, op FROM audit_writes ORDER BY entity, op').all().map(r => ({ ...r }));
    assert.deepEqual(writes, [
        { entity: 'events', op: 'INSERT' },
        { entity: 'turns', op: 'UPDATE' },
    ]);
    observer.close();
    // Simulate unclean crash (close without finishTurn) and verify recoverInterrupted restores integrity.
    store.close();
    const reopened = createStore({ directory: dir });
    cleanup(() => reopened.close());
    const recoveredTurn = reopened.getTurn(turn.id);
    assert.equal(recoveredTurn.status, 'interrupted');
    assert.equal(recoveredTurn.content.length, 200 * 8);
    assert.equal(reopened.getConversation(conv.id).conversation.activeTurnId, null);
});

test('runtime 150ms delta coalescer batches rapid chunks, flushes on threshold/stage/stop/error/close/SIGTERM with zero listener leaks', async () => {
    assert.equal(DELTA_COALESCE_MS, 150);
    assert.equal(DELTA_COALESCE_CHARS, 4096);
    const sigtermBefore = process.listenerCount('SIGTERM');
    const sigintBefore = process.listenerCount('SIGINT');

    function makeMockRuntime(executor) {
        const snapshot = { conversation: { id: 'c', contentRevision: 0 }, settings: { connectionId: 'conn' }, resources: [{ id: 'conn', revision: 1, kind: 'connection' }], messages: [], folds: [] };
        const deltaCalls = [];
        const allEvents = [];
        let current = null;
        let seq = 0;
        const store = {
            getConversation: () => snapshot,
            getConnection: () => ({ id: 'conn', revision: 1, data: { model: 'test', contextWindow: 8192, maxOutputTokens: 512, workingBudget: 4096 } }),
            beginTurn(cid, req, preflight) {
                preflight(snapshot, req);
                current = { id: 'turn-1', conversationId: cid, type: req.type, status: 'queued', attemptEpoch: 1, content: '', reasoning: '', cancelRequested: false };
                return { turn: current, snapshot, replayed: false };
            },
            getTurn: () => current,
            appendDelta(_id, delta) {
                if (current.cancelRequested || current.status === 'stopped' || current.status === 'completed') {
                    const err = new Error('Turn no longer accepts callbacks');
                    err.code = 'late-callback';
                    throw err;
                }
                if (delta.text) current.content += delta.text;
                if (delta.reasoning) current.reasoning += delta.reasoning;
                deltaCalls.push(delta);
                allEvents.push({ type: 'delta', delta, seq: ++seq });
            },
            updateProgress(_id, stage) { allEvents.push({ type: 'turn.stage', stage: stage.stage, seq: ++seq }); },
            appendEvent(_cid, type, payload) { allEvents.push({ type, payload, seq: ++seq }); },
            advanceTurn(_id, status) { current.status = status; },
            finishTurn(_id, result) { Object.assign(current, result); },
            requestStop() { current.cancelRequested = true; return current; },
            latestSeq: () => seq,
            events: () => allEvents,
        };
        const runtime = createRuntime({ store, executor, compile: () => ({ messages: [], effects: [], budget: {} }), capabilities: () => ({ supported: true, tools: true }) });
        return { runtime, store, deltaCalls, allEvents };
    }

    const req = { schemaVersion: 1, clientRequestId: 'r1', expectedContentRevision: 0, type: 'send', content: 'hi' };

    // 1. Rapid chunks coalesce into 1 call; non-delta stage flushes before stage; 4096-char threshold flushes immediately.
    {
        const { runtime, deltaCalls, allEvents } = makeMockRuntime({
            async runTurn({ onEvent }) {
                await onEvent({ type: 'reasoning.delta', text: 'R1' });
                await onEvent({ type: 'reasoning.delta', text: 'R2' });
                await onEvent({ type: 'text.delta', text: 'A' });
                await onEvent({ type: 'text.delta', text: 'B' });
                await onEvent({ type: 'turn.stage', stage: 'writing', attempt: 1, maxAttempts: 1 });
                await onEvent({ type: 'text.delta', text: 'X'.repeat(DELTA_COALESCE_CHARS) });
                await onEvent({ type: 'text.delta', text: 'tail' });
                return { content: 'AB' + 'X'.repeat(DELTA_COALESCE_CHARS) + 'tail', reasoning: 'R1R2', finishReason: 'stop', usage: null };
            },
        });
        runtime.start('c', req);
        const turn = await runtime.wait('turn-1');
        assert.equal(turn.status, 'completed');
        assert.deepEqual(deltaCalls.map(d => (d.reasoning ? `R:${d.reasoning}` : `T:${d.text.length}`)), [
            'R:R1R2',
            'T:2',
            `T:${DELTA_COALESCE_CHARS}`,
            'T:4',
        ]);
        const stageIdx = allEvents.findIndex(e => e.type === 'turn.stage');
        const abIdx = allEvents.findIndex(e => e.type === 'delta' && e.delta.text === 'AB');
        assert.ok(abIdx >= 0 && abIdx < stageIdx, 'Pending text delta must flush BEFORE non-delta turn.stage event');
        await runtime.close();
    }

    // 2. stop() flushes pending buffered deltas BEFORE requestStop so zero confirmed text is lost.
    {
        let emitted;
        const ready = new Promise(resolve => { emitted = resolve; });
        const { runtime, deltaCalls } = makeMockRuntime({
            async runTurn({ onEvent, signal }) {
                await onEvent({ type: 'text.delta', text: 'buffered-' });
                await onEvent({ type: 'text.delta', text: 'before-stop' });
                emitted();
                await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
            },
        });
        runtime.start('c', req);
        await ready;
        assert.equal(deltaCalls.length, 0, 'Chunks should still be coalesced in memory before 150ms');
        runtime.stop('turn-1');
        const turn = await runtime.wait('turn-1');
        assert.equal(turn.status, 'stopped');
        assert.equal(turn.content, 'buffered-before-stop');
        await runtime.close();
    }

    // 3. Error path flushes buffered deltas before failing.
    {
        const { runtime } = makeMockRuntime({
            async runTurn({ onEvent }) {
                await onEvent({ type: 'text.delta', text: 'before-error' });
                throw new Error('upstream boom');
            },
        });
        runtime.start('c', req);
        const turn = await runtime.wait('turn-1');
        assert.equal(turn.status, 'failed');
        assert.equal(turn.content, 'before-error');
        await runtime.close();
    }

    // 4. SIGTERM flushes buffered deltas synchronously and runtime.close() leaves zero leaked listeners.
    {
        let emitted;
        const ready = new Promise(resolve => { emitted = resolve; });
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const { runtime, store, deltaCalls } = makeMockRuntime({
            async runTurn({ onEvent, signal }) {
                await onEvent({ type: 'text.delta', text: 'sigterm-safe' });
                emitted();
                await Promise.race([
                    gate,
                    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
                ]);
                return { content: 'sigterm-safe', finishReason: 'stop', usage: null };
            },
        });
        runtime.start('c', req);
        await ready;
        assert.equal(deltaCalls.length, 0);
        process.emit('SIGTERM');
        assert.equal(deltaCalls.length, 1);
        assert.equal(store.getTurn('turn-1').content, 'sigterm-safe');
        release();
        await runtime.close();
    }

    assert.equal(process.listenerCount('SIGTERM'), sigtermBefore, 'No leaked SIGTERM listeners');
    assert.equal(process.listenerCount('SIGINT'), sigintBefore, 'No leaked SIGINT listeners');
});

test('snapshots single-copy on disk, terminal writing strip, 50-turn backup < 45 MiB, legacy v3 restore & pruneSnapshots', t => {
    const { dir, cleanup } = makeTempDir(t, 'wave5a-snap-');
    const store = createStore({ directory: dir });
    cleanup(() => store.close());
    const maintenance = createMaintenance({ store, directory: dir });
    const conn = makeConnection(store);
    const writing = makeWriting({ sceneCount: 15, charsPerScene: 2000, versionsPerScene: 3, branchCount: 1 });
    const conv = store.createConversation({ title: '快照测试', settings: { connectionId: conn.id, writing, tools: [] } });

    // Check active turn snapshot on disk has NO duplicate conversation.settings, while in-memory return still has it.
    const started = store.beginTurn(conv.id, writingTurnRequest(conv.contentRevision, writing.activeSceneId, 'snap-turn-0'));
    assert.ok(started.snapshot.conversation.settings.writing, 'In-memory snapshot preserves conversation.settings');
    const rawActiveSnap = store.exportData().snapshots[started.turn.snapshotId];
    assert.equal(Object.hasOwn(rawActiveSnap.conversation, 'settings'), false, 'Persisted snapshot must not duplicate conversation.settings');
    assert.ok(rawActiveSnap.settings.writing, 'Active writing turn keeps single copy at snap.settings.writing');
    store.finishTurn(started.turn.id, { status: 'completed' }, started.turn.attemptEpoch);

    // After terminal writing turn, snap.settings.writing is stripped and writingPrunedAt is set.
    const compactedSnap = store.exportData().snapshots[started.turn.snapshotId];
    assert.equal(Object.hasOwn(compactedSnap.settings, 'writing'), false, 'Terminal writing snapshot must strip settings.writing');
    assert.deepEqual(compactedSnap.messages, []);
    assert.deepEqual(compactedSnap.attachments, {});
    assert.ok(compactedSnap.writingPrunedAt, 'writingPrunedAt must be stamped');

    // Run 50 consecutive writing turns (mix of completed, failed, stopped).
    for (let i = 1; i <= 50; i++) {
        const { turn } = store.beginTurn(conv.id, writingTurnRequest(conv.contentRevision, writing.activeSceneId, `snap-turn-${i}`));
        store.appendDelta(turn.id, { text: `轮次 ${i}` }, turn.attemptEpoch);
        const status = i % 10 === 0 ? 'failed' : i % 7 === 0 ? 'stopped' : 'completed';
        store.finishTurn(turn.id, { status }, turn.attemptEpoch);
    }

    const backup = maintenance.backup();
    const backupBytes = Buffer.byteLength(JSON.stringify(backup), 'utf8');
    assert.ok(backupBytes < 45 * 1024 * 1024, `50-turn backup must be << 45 MiB, got ${(backupBytes / (1024 * 1024)).toFixed(2)} MiB`);

    // Restore into a fresh store to prove 100% validateBackup + restoreData compatibility.
    const { dir: dirRestore, cleanup: cleanupRestore } = makeTempDir(t, 'wave5a-restore-');
    const restored = createStore({ directory: dirRestore });
    cleanupRestore(() => restored.close());
    restored.validateBackup(backup.repository);
    restored.restoreData(backup.repository);
    assert.equal(restored.getConversation(conv.id).settings.writing.scenes.length, 15);

    // Legacy v3 backup compatibility: re-add duplicate conversation.settings & settings.writing to snapshots,
    // verify validateBackup + restoreData succeed, then verify store.pruneSnapshots({ retainRecent: 2 }) compacts older turns.
    const legacyBackup = structuredClone(store.exportData());
    const turnIds = Object.keys(legacyBackup.turns);
    for (const tid of turnIds) {
        const snap = legacyBackup.snapshots[legacyBackup.turns[tid].snapshotId];
        snap.settings.writing = structuredClone(writing);
        snap.conversation.settings = structuredClone(snap.settings);
        delete snap.writingPrunedAt;
    }
    const { dir: dirLegacy, cleanup: cleanupLegacy } = makeTempDir(t, 'wave5a-legacy-');
    const legacyStore = createStore({ directory: dirLegacy });
    cleanupLegacy(() => legacyStore.close());
    legacyStore.validateBackup(legacyBackup);
    legacyStore.restoreData(legacyBackup);

    const pruned = legacyStore.pruneSnapshots({ retainRecent: 2 });
    assert.equal(pruned.pruned, turnIds.length - 2);
    const afterPruneExport = legacyStore.exportData();
    // Validate that pruned store still passes validateBackup completely.
    const { dir: dirVerify, cleanup: cleanupVerify } = makeTempDir(t, 'wave5a-verify-');
    const verifyStore = createStore({ directory: dirVerify });
    cleanupVerify(() => verifyStore.close());
    assert.deepEqual(verifyStore.validateBackup(afterPruneExport), { valid: true });

    // Verify maintenance.cleanup() integrates snapshotsPruned.
    const legacyMaint = createMaintenance({ store: legacyStore, directory: dirLegacy });
    const preview = legacyMaint.previewCleanup({ snapshotRetainRecent: 0 });
    const cleaned = legacyMaint.cleanup({ token: preview.token });
    assert.equal(cleaned.snapshotsPruned, 2);
});

test('GET /conversations?view=summary returns compact redacted metadata (< 30 KiB) while default stays intact', async t => {
    const { dir, cleanup } = makeTempDir(t, 'wave5a-summary-');
    const store = createStore({ directory: dir });
    cleanup(() => store.close());
    const conn = makeConnection(store, 'sk-super-secret-value');
    const bigWriting = makeWriting({ sceneCount: 25, charsPerScene: 3000, versionsPerScene: 3, branchCount: 1 });
    const c1 = store.createConversation({ title: '大作品', settings: { connectionId: conn.id, writing: bigWriting, tools: [] } });
    const c2 = store.createConversation({ title: '普通聊天', settings: { connectionId: conn.id, tools: [] } });

    const app = express();
    app.use('/api/conversation/v1', createRouter({ store, runtime: {}, capabilities: () => ({}) }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup(() => { server.closeAllConnections(); return new Promise(resolve => server.close(() => resolve())); });
    const port = server.address().port;

    const summaryRes = await fetch(`http://127.0.0.1:${port}/api/conversation/v1/conversations?view=summary`);
    assert.equal(summaryRes.status, 200);
    const summaryText = await summaryRes.text();
    const summaryBytes = Buffer.byteLength(summaryText, 'utf8');
    assert.ok(summaryBytes < 30 * 1024, `Expected summary payload < 30 KiB, got ${summaryBytes} bytes`);
    assert.equal(summaryText.includes('sk-super-secret-value'), false);
    assert.equal(summaryText.includes('山川风月山川风月'), false, 'Summary must not include full scene text');

    const summaries = JSON.parse(summaryText);
    assert.equal(summaries.length, 2);
    const s1 = summaries.find(item => item.id === c1.id);
    assert.equal(s1.title, '大作品');
    assert.equal(s1.writingVersion, 1);
    assert.equal(s1.writingKind, 'original');
    assert.equal(s1.activeSceneId, 'scene-25');
    assert.equal(s1.sceneCount, 25);
    assert.equal(s1.activeSceneTitle, '场景标题 25');
    assert.ok(s1.writingBytes > 500 * 1024);

    const s2 = summaries.find(item => item.id === c2.id);
    assert.equal(s2.title, '普通聊天');
    assert.equal(s2.writingVersion, null);
    assert.equal(s2.sceneCount, 0);
    assert.equal(s2.writingBytes, 0);

    const fullRes = await fetch(`http://127.0.0.1:${port}/api/conversation/v1/conversations`);
    assert.equal(fullRes.status, 200);
    const fullList = await fullRes.json();
    assert.equal(fullList.length, 2);
    assert.equal(fullList.find(item => item.id === c1.id).settings.writing.scenes.length, 25);
});

test('SSE store.subscribe delivers backlog + live events with zero gaps/duplicates and enforces 404/409', async t => {
    const { dir, cleanup } = makeTempDir(t, 'wave5a-sse-');
    const store = createStore({ directory: dir });
    cleanup(() => store.close());
    const conv = store.createConversation({ title: 'SSE Test' });
    store.appendEvent(conv.id, 'custom.before', { n: 1 });

    const app = express();
    app.use('/api/conversation/v1', createRouter({ store, runtime: {}, capabilities: () => ({}) }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup(() => { server.closeAllConnections(); return new Promise(resolve => server.close(() => resolve())); });
    const port = server.address().port;

    // 404 for missing conversation
    const missing = await fetch(`http://127.0.0.1:${port}/api/conversation/v1/conversations/no-such-id/events?after=0`);
    assert.equal(missing.status, 404);

    // 409 cursor-expired when after > latestSeq
    const expired = await fetch(`http://127.0.0.1:${port}/api/conversation/v1/conversations/${conv.id}/events?after=999`);
    assert.equal(expired.status, 409);
    assert.equal((await expired.json()).error.code, 'cursor-expired');

    // Subscribe via SSE, emit live events, verify exact sequential seqs with zero duplicates.
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/conversation/v1/conversations/${conv.id}/events?after=0`, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const received = [];

    // Emit live events right after stream connects
    const liveTimer = setTimeout(() => {
        store.appendEvent(conv.id, 'custom.live', { n: 2 });
        store.appendEvent(conv.id, 'custom.live', { n: 3 });
    }, 30);

    try {
        while (received.length < 4) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split('\n\n');
            buffer = frames.pop() ?? '';
            for (const frame of frames) {
                const dataLine = frame.split('\n').find(line => line.startsWith('data: '));
                if (dataLine) received.push(JSON.parse(dataLine.slice(6)));
            }
        }
    } finally {
        clearTimeout(liveTimer);
        controller.abort();
    }

    assert.deepEqual(received.map(e => e.seq), [1, 2, 3, 4]);
    assert.deepEqual(received.map(e => e.type), ['conversation.changed', 'custom.before', 'custom.live', 'custom.live']);
});

test('transports LRU(32) refreshes on hit and evicts least-recently-used entry with close()', () => {
    assert.equal(MAX_TRANSPORTS, 32);
    const closed = [];
    const cache = createTransportCache(conn => ({
        id: conn.id,
        fetch: () => conn.id,
        close() { closed.push(conn.id); },
    }), MAX_TRANSPORTS);

    for (let i = 0; i < 32; i++) {
        cache.get(`k-${i}`, { id: i });
    }
    assert.equal(cache.size, 32);
    assert.deepEqual(closed, []);

    // Access k-0 so k-1 becomes the least recently used entry.
    assert.equal(cache.get('k-0', { id: 0 }).id, 0);

    // Insert 33rd transport -> must evict k-1 (NOT k-0!).
    cache.get('k-32', { id: 32 });
    assert.equal(cache.size, 32);
    assert.deepEqual(closed, [1]);

    // Insert 34th transport -> must evict k-2.
    cache.get('k-33', { id: 33 });
    assert.equal(cache.size, 32);
    assert.deepEqual(closed, [1, 2]);

    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(closed.length, 34);
});

test('transports LRU(32) lease protection prevents premature close during in-flight operations and closes on release/clear', () => {
    // 1. Prefer evicting idle entries while connection #0 holds an active lease across 35+ distinct keys.
    {
        const closed = [];
        const aborted = [];
        const cache = createTransportCache(conn => {
            let isClosed = false;
            return {
                id: conn.id,
                fetch() {
                    if (isClosed) {
                        aborted.push(conn.id);
                        throw new Error('transport closed prematurely');
                    }
                    return conn.id;
                },
                close() {
                    isClosed = true;
                    closed.push(conn.id);
                },
            };
        }, MAX_TRANSPORTS);

        const lease0 = cache.acquire('k-0', { id: 0 });
        for (let i = 1; i <= 36; i++) {
            cache.get(`k-${i}`, { id: i });
        }
        assert.equal(cache.size, MAX_TRANSPORTS);
        assert.equal(closed.includes(0), false, 'Active leased transport #0 must NOT be closed while in-flight');
        assert.equal(lease0.fetch(), 0, 'Active leased transport #0 must remain usable');
        assert.deepEqual(aborted, []);

        lease0.release();
        // Now that #0 is idle, filling 32 fresh keys evicts and closes #0 cleanly.
        for (let i = 100; i < 132; i++) {
            cache.get(`k-${i}`, { id: i });
        }
        assert.equal(closed.includes(0), true, 'Released transport #0 should be evicted and closed cleanly');
        cache.clear();
    }

    // 2. When ALL 32 entries are actively leased and more connections arrive, evicted #0 defers close() until release().
    {
        const closed = [];
        const cache = createTransportCache(conn => ({
            id: conn.id,
            fetch: () => conn.id,
            close() { closed.push(conn.id); },
        }), MAX_TRANSPORTS);

        const leases = [];
        for (let i = 0; i < MAX_TRANSPORTS; i++) {
            leases.push(cache.acquire(`k-${i}`, { id: i }));
        }
        // Create 4 more entries beyond maxSize -> evicts k-0..k-3 from Map with pendingClose, MUST NOT call close() yet!
        for (let i = MAX_TRANSPORTS; i < MAX_TRANSPORTS + 4; i++) {
            leases.push(cache.acquire(`k-${i}`, { id: i }));
        }
        assert.equal(cache.size, MAX_TRANSPORTS);
        assert.deepEqual(closed, [], 'Evicted in-flight transports must NOT close while refCount > 0');

        // Releasing lease #0 triggers deferred close() cleanly (once even on duplicate release()).
        leases[0].release();
        leases[0].release();
        assert.deepEqual(closed, [0]);

        // clear() on shutdown closes both cached entries and remaining evicted pending-close entries (#1..#3).
        cache.clear();
        assert.equal(cache.size, 0);
        assert.equal(closed.length, MAX_TRANSPORTS + 4);
    }
});

test('/health returns numeric rssMb, heapUsedMb and sqliteWalMb without leaking paths', async t => {
    const { dir, cleanup } = makeTempDir(t, 'wave5a-health-');
    const server = await startServer({ directory: dir, port: 0, host: '127.0.0.1' });
    cleanup(() => server.close());
    const port = server.address.port;

    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.status, 'ok');
    assert.equal(body.schemaVersion, 1);
    assert.equal(typeof body.rssMb, 'number');
    assert.ok(body.rssMb > 0);
    assert.equal(typeof body.heapUsedMb, 'number');
    assert.ok(body.heapUsedMb > 0);
    assert.equal(typeof body.sqliteWalMb, 'number');
    assert.ok(body.sqliteWalMb >= 0);
    assert.equal(text.includes(dir), false, '/health must never expose filesystem paths');
});

test('unified 16 MiB writing limit rejects oversized new/growing works and allows legacy shrink-only saves', t => {
    assert.equal(WRITING_MAX_BYTES, 16 * 1024 * 1024);
    assert.equal(WRITING_WARN_BYTES, 12 * 1024 * 1024);

    const { dir, cleanup } = makeTempDir(t, 'wave5a-limit-');
    const store = createStore({ directory: dir });
    cleanup(() => store.close());
    const conn = makeConnection(store);

    // Build a > 16 MiB writing object (~16.6 MiB: 18 scenes * ~960 KiB UTF-8 = ~17.3 MiB).
    const makeSizedWriting = (sceneCount, cjkCharsPerScene) => {
        const scenes = [];
        for (let i = 0; i < sceneCount; i++) {
            scenes.push({
                id: `s-${i + 1}`,
                title: `场景 ${i + 1}`,
                text: '风'.repeat(cjkCharsPerScene),
            });
        }
        return {
            version: 1,
            kind: 'original',
            brief: 'limit test',
            sources: { characterIds: [], worldbookIds: [] },
            scenes,
            activeSceneId: scenes[0].id,
        };
    };

    const oversized = makeSizedWriting(20, 300000); // 20 * 900,000 bytes ≈ 18 MiB
    assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') > WRITING_MAX_BYTES);

    // 1. Creating a brand-new > 16 MiB work fails with 413 writing-size-limit.
    assert.throws(
        () => store.createConversation({ title: '超大新作品', settings: { connectionId: conn.id, writing: oversized } }),
        error => error.code === 'writing-size-limit' && error.status === 413 && error.details.maxBytes === WRITING_MAX_BYTES,
    );

    // 2. Growing a normal work past 16 MiB fails with 413 writing-size-limit.
    const normal = makeSizedWriting(2, 100);
    const conv = store.createConversation({ title: '普通作品', settings: { connectionId: conn.id, writing: normal } });
    assert.throws(
        () => store.command(conv.id, {
            type: 'conversation.configure',
            expectedContentRevision: conv.contentRevision,
            settings: { writing: oversized },
        }),
        error => error.code === 'writing-size-limit' && error.status === 413,
    );

    // 3. Seed a legacy oversized work (> 16 MiB) directly into SQLite, then verify shrink-only save is ALLOWED
    //    while growing it further is REJECTED with 413.
    store.close();
    const db = new DatabaseSync(join(dir, 'store.sqlite'));
    cleanup(() => { if (db.isOpen) db.close(); });
    const row = db.prepare('SELECT data FROM conversations WHERE id=?').get(conv.id);
    const parsed = JSON.parse(row.data);
    parsed.settings.writing = oversized;
    db.prepare('UPDATE conversations SET data=? WHERE id=?').run(JSON.stringify(parsed), conv.id);
    db.close();

    const reopened = createStore({ directory: dir });
    cleanup(() => reopened.close());
    const rev = reopened.getConversation(conv.id).conversation.contentRevision;

    // 3a. Growing legacy oversized work (21 scenes > 20 scenes) -> REJECTED 413.
    const evenLarger = makeSizedWriting(21, 300000);
    assert.throws(
        () => reopened.command(conv.id, {
            type: 'conversation.configure',
            expectedContentRevision: rev,
            settings: { writing: evenLarger },
        }),
        error => error.code === 'writing-size-limit' && error.status === 413,
    );

    // 3b. Shrinking legacy oversized work (19 scenes < 20 scenes, still > 16 MiB!) -> ALLOWED ("只减不增")!
    const shrunkStillOver = makeSizedWriting(19, 300000); // ~17.1 MiB (> 16 MiB, < 18 MiB)
    assert.ok(Buffer.byteLength(JSON.stringify(shrunkStillOver), 'utf8') > WRITING_MAX_BYTES);
    assert.ok(Buffer.byteLength(JSON.stringify(shrunkStillOver), 'utf8') < Buffer.byteLength(JSON.stringify(oversized), 'utf8'));
    const saved = reopened.command(conv.id, {
        type: 'conversation.configure',
        expectedContentRevision: rev,
        settings: { writing: shrunkStillOver },
    });
    assert.equal(saved.settings.writing.scenes.length, 19);
});
