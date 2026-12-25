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
import { createTransportCache, createLeasedConnectionFetch, MAX_TRANSPORTS } from '../src/conversation/composition/index.js';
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

test('P1-1: finishTurn compacts O(1) snapshots (only current writing turn + 1 newly-slid-out turn) and maintenance.pruneSnapshots compacts 65+ legacy snapshots in bounded batches', async t => {
    const { dir, cleanup } = makeTempDir(t, 'wave5a-p1-1-');
    const store = createStore({ directory: dir });
    cleanup(() => store.close());
    const conn = makeConnection(store);
    const writing = makeWriting({ sceneCount: 3, charsPerScene: 200, versionsPerScene: 1, branchCount: 0 });
    const conv = store.createConversation({ title: 'O(1) 快照测试', settings: { connectionId: conn.id, writing, tools: [] } });

    // Create 80 terminal writing turns.
    const turnRecords = [];
    for (let i = 1; i <= 80; i++) {
        const { turn } = store.beginTurn(conv.id, writingTurnRequest(conv.contentRevision, writing.activeSceneId, `o1-turn-${i}`));
        store.finishTurn(turn.id, { status: 'completed' }, turn.attemptEpoch);
        turnRecords.push({ turnId: turn.id, snapshotId: turn.snapshotId });
    }
    store.close();

    // Re-inflate ALL 80 snapshots to legacy double-copy state directly in SQLite so we can prove
    // which exact snapshots finishTurn touches on turn #81.
    const db = new DatabaseSync(join(dir, 'store.sqlite'));
    cleanup(() => { if (db.isOpen) db.close(); });
    const selSnap = db.prepare('SELECT data FROM snapshots WHERE id=?');
    const updSnap = db.prepare('UPDATE snapshots SET data=? WHERE id=?');
    for (const rec of turnRecords) {
        const snap = JSON.parse(selSnap.get(rec.snapshotId).data);
        snap.settings.writing = structuredClone(writing);
        snap.conversation.settings = structuredClone(snap.settings);
        delete snap.writingPrunedAt;
        updSnap.run(JSON.stringify(snap), rec.snapshotId);
    }
    db.exec('CREATE TABLE audit_snap_updates (snap_id TEXT)');
    db.exec("CREATE TRIGGER aud_snap_upd AFTER UPDATE ON snapshots BEGIN INSERT INTO audit_snap_updates VALUES (NEW.id); END");
    db.close();

    // Reopen store and run turn #81 (a writing turn).
    // With 81 terminal turns and retainRecent = 50:
    // - Retained window = turns #32..#81 (0-indexed 31..80).
    // - Newly slid-out turn = turn #31 (0-indexed 30 = 81 - 50 - 1).
    // - Older turns #1..#30 (0-indexed 0..29) MUST NOT be touched!
    const reopened = createStore({ directory: dir });
    cleanup(() => reopened.close());
    const turn81 = reopened.beginTurn(conv.id, writingTurnRequest(conv.contentRevision, writing.activeSceneId, 'o1-turn-81'));
    reopened.finishTurn(turn81.turn.id, { status: 'completed' }, turn81.turn.attemptEpoch);

    const observer = new DatabaseSync(join(dir, 'store.sqlite'));
    cleanup(() => { if (observer.isOpen) observer.close(); });
    const updatedSnapIds = observer.prepare('SELECT snap_id FROM audit_snap_updates').all().map(r => r.snap_id);
    // ONLY turn #81's snapshot (current writing turn) + turn #31's snapshot (newly slid-out N-51) were updated!
    assert.deepEqual(
        [...new Set(updatedSnapIds)].sort(),
        [turnRecords[30].snapshotId, turn81.turn.snapshotId].sort(),
        `finishTurn must update ONLY current writing turn + 1 slid-out turn, got ${updatedSnapIds.length} updates`,
    );

    // Confirm older turns #1..#30 (0-indexed 0..29) were NOT compacted by finishTurn!
    for (let i = 0; i < 30; i++) {
        const snap = JSON.parse(observer.prepare('SELECT data FROM snapshots WHERE id=?').get(turnRecords[i].snapshotId).data);
        assert.ok(Object.hasOwn(snap.conversation, 'settings'), `Older turn #${i + 1} must NOT be scanned/compacted on finishTurn`);
        assert.ok(Object.hasOwn(snap.settings, 'writing'), `Older turn #${i + 1} must NOT be scanned/compacted on finishTurn`);
    }
    // Confirm newly slid-out turn #31 (0-indexed 30) WAS compacted!
    const slidOutSnap = JSON.parse(observer.prepare('SELECT data FROM snapshots WHERE id=?').get(turnRecords[30].snapshotId).data);
    assert.equal(Object.hasOwn(slidOutSnap.conversation, 'settings'), false);
    assert.equal(Object.hasOwn(slidOutSnap.settings, 'writing'), false);

    // Drop audit trigger before running maintenance.pruneSnapshots, then verify batched pruning on 65+ legacy snapshots!
    observer.exec('DROP TRIGGER aud_snap_upd; DROP TABLE audit_snap_updates;');
    observer.close();

    // Currently turns #1..#30 (30 turns) + #32..#80 (49 turns) = 79 uncompacted legacy double-copy snapshots exist.
    // With retainRecent = 10, candidate count = 81 - 10 = 71 (>= 65!), and 70 of them are uncompacted (all except #31).
    const maintenance = createMaintenance({ store: reopened, directory: dir });
    const pruneResult = maintenance.pruneSnapshots({ retainRecent: 10, batchSize: 10 });
    assert.equal(pruneResult.batches, Math.ceil(71 / 10), 'pruneSnapshots must execute in bounded batches of 10');
    assert.equal(pruneResult.pruned, 70, 'All 70 uncompacted legacy snapshots outside retainRecent=10 must be compacted');

    // Verify backup + restore compatibility after batched maintenance.pruneSnapshots!
    const backup = maintenance.backup();
    const { dir: dirRestore, cleanup: cleanupRestore } = makeTempDir(t, 'wave5a-p1-1-restore-');
    const restoredStore = createStore({ directory: dirRestore });
    cleanupRestore(() => restoredStore.close());
    const restoredMaint = createMaintenance({ store: restoredStore, directory: dirRestore });
    const restored = await restoredMaint.restore(backup);
    assert.equal(restored.restored, true);
    assert.equal(restoredStore.getConversation(conv.id).settings.writing.scenes.length, 3);
});

test('P1-2: SSE subscription handles 150,000 backlog events without call stack overflow and streams cleanly', async t => {
    const TOTAL = 150_000;
    const backlog = new Array(TOTAL);
    for (let i = 0; i < TOTAL; i++) {
        backlog[i] = { seq: i + 1, conversationId: 'conv-huge', type: 't', payload: {} };
    }
    let subscribers = 0;
    const stubStore = {
        latestSeq: cid => {
            if (cid !== 'conv-huge') throw Object.assign(new Error('not found'), { status: 404 });
            return TOTAL;
        },
        events: (_cid, after) => (after === 0 ? backlog : []),
        subscribe: () => {
            subscribers++;
            return () => { subscribers--; };
        },
    };

    const app = express();
    app.use('/api/conversation/v1', createRouter({ store: stubStore, runtime: {}, capabilities: () => ({}) }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(() => resolve())); });
    const port = server.address().port;

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/conversation/v1/conversations/conv-huge/events?after=0`, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let count = 0;
    let firstSeq = 0;
    let lastSeq = 0;
    try {
        while (count < TOTAL) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n\n')) !== -1) {
                const frame = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 2);
                const idLine = frame.split('\n').find(line => line.startsWith('id: '));
                if (idLine) {
                    const seq = Number(idLine.slice(4));
                    if (!firstSeq) firstSeq = seq;
                    lastSeq = seq;
                    count++;
                }
            }
        }
    } finally {
        controller.abort();
    }
    assert.equal(count, TOTAL, `Expected all ${TOTAL} SSE backlog events to stream cleanly`);
    assert.equal(firstSeq, 1);
    assert.equal(lastSeq, TOTAL);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(subscribers, 0, 'SSE subscriber must be cleaned up on close');
});

test('P2-1: SSE closes cleanly with zero leaked listeners when conversation is deleted or store is closed', async t => {
    async function runCloseCase(mode) {
        const { dir, cleanup } = makeTempDir(t, `wave5a-p2-1-${mode}-`);
        const rawStore = createStore({ directory: dir });
        cleanup(() => { try { rawStore.close(); } catch { /* already closed */ } });
        const conv = rawStore.createConversation({ title: `SSE ${mode}` });

        let activeListeners = 0;
        const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(rawStore)), rawStore, {
            subscribe(fn) {
                activeListeners++;
                const unsub = rawStore.subscribe(fn);
                let unsubbed = false;
                return () => {
                    if (unsubbed) return;
                    unsubbed = true;
                    activeListeners--;
                    unsub();
                };
            },
        });

        const app = express();
        app.use('/api/conversation/v1', createRouter({
            store: wrappedStore,
            runtime: {},
            capabilities: () => ({}),
            sseHeartbeatMs: 25,
        }));
        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup(() => { server.closeAllConnections(); return new Promise(resolve => server.close(() => resolve())); });
        const port = server.address().port;

        const res = await fetch(`http://127.0.0.1:${port}/api/conversation/v1/conversations/${conv.id}/events?after=0`);
        assert.equal(res.status, 200);
        const reader = res.body.getReader();
        // Read initial event (seq 1: conversation.changed) so the stream is confirmed open.
        const first = await reader.read();
        assert.equal(first.done, false);
        assert.equal(activeListeners, 1, `${mode}: listener should be active while SSE is open`);

        if (mode === 'delete') {
            rawStore.deleteConversation(conv.id, conv.contentRevision);
        } else {
            rawStore.close();
        }

        // Stream MUST end cleanly on next heartbeat tick without client aborting.
        const drained = await Promise.race([
            (async () => {
                while (true) {
                    const { done } = await reader.read();
                    if (done) return 'closed';
                }
            })(),
            new Promise(resolve => setTimeout(() => resolve('timeout'), 1500)),
        ]);
        assert.equal(drained, 'closed', `${mode}: SSE stream must close cleanly on heartbeat`);
        assert.equal(activeListeners, 0, `${mode}: zero leaked store listeners after SSE closes`);
    }

    await runCloseCase('delete');
    await runCloseCase('close');
});

test('P2-2: listConversationSummaries guards non-object elements in settings.writing.scenes without throwing malformed JSON', t => {
    const { dir, cleanup } = makeTempDir(t, 'wave5a-p2-2-');
    const store = createStore({ directory: dir });
    cleanup(() => store.close());
    const conn = makeConnection(store);
    const validWriting = makeWriting({ sceneCount: 2, charsPerScene: 50, versionsPerScene: 0, branchCount: 0 });
    const validConv = store.createConversation({ title: '正常作品', settings: { connectionId: conn.id, writing: validWriting, tools: [] } });
    store.close();

    // Inject malformed conversation rows directly into SQLite:
    // 1. scenes = ["abc"] (non-object array element)
    // 2. settings.writing = "not-an-object"
    const db = new DatabaseSync(join(dir, 'store.sqlite'));
    cleanup(() => { if (db.isOpen) db.close(); });
    const badScenesConv = {
        id: 'bad-scenes-conv',
        title: '异常场景数组',
        contentRevision: 0,
        memoryRevision: 0,
        activeTurnId: null,
        resourceRefs: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        settings: {
            writing: {
                version: 1,
                kind: 'original',
                activeSceneId: 's1',
                scenes: ['abc', 123, null],
            },
        },
    };
    const badWritingConv = {
        id: 'bad-writing-conv',
        title: '非对象写作字段',
        contentRevision: 0,
        memoryRevision: 0,
        activeTurnId: null,
        resourceRefs: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        settings: { writing: 'broken' },
    };
    db.prepare('INSERT INTO conversations(id, conversation_id, data) VALUES (?, ?, ?)').run(badScenesConv.id, badScenesConv.id, JSON.stringify(badScenesConv));
    db.prepare('INSERT INTO conversations(id, conversation_id, data) VALUES (?, ?, ?)').run(badWritingConv.id, badWritingConv.id, JSON.stringify(badWritingConv));
    db.close();

    const reopened = createStore({ directory: dir });
    cleanup(() => reopened.close());
    const summaries = reopened.listConversationSummaries();
    assert.equal(summaries.length, 3);

    const validSummary = summaries.find(s => s.id === validConv.id);
    assert.equal(validSummary.title, '正常作品');
    assert.equal(validSummary.sceneCount, 2);
    assert.equal(validSummary.activeSceneTitle, '场景标题 2');

    const badScenesSummary = summaries.find(s => s.id === 'bad-scenes-conv');
    assert.equal(badScenesSummary.sceneCount, 3);
    assert.equal(badScenesSummary.activeSceneTitle, null);

    const badWritingSummary = summaries.find(s => s.id === 'bad-writing-conv');
    assert.equal(badWritingSummary.writingVersion, null);
    assert.equal(badWritingSummary.sceneCount, 0);
    assert.equal(badWritingSummary.writingBytes, 0);
});

test('P2-4: connectionFetch holds transport lease until response body stream completes or is cancelled', async () => {
    const encoder = new TextEncoder();

    // 1. Body read to completion: connection #0 stays open across 35 other connections until body finishes!
    {
        const closed = [];
        const controllers = new Map();
        const cache = createTransportCache(conn => {
            let isClosed = false;
            return {
                id: conn.id,
                async fetch() {
                    if (isClosed) throw new Error('transport closed');
                    const stream = new ReadableStream({
                        start(controller) {
                            controllers.set(conn.id, controller);
                            controller.enqueue(encoder.encode('part-1:'));
                        },
                    });
                    return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
                },
                close() {
                    isClosed = true;
                    closed.push(conn.id);
                    const ctrl = controllers.get(conn.id);
                    if (ctrl) {
                        try { ctrl.error(new Error('transport closed mid-stream')); } catch { /* already closed */ }
                    }
                },
            };
        }, MAX_TRANSPORTS);

        const fetch0 = createLeasedConnectionFetch(cache, { id: 0 });
        const res0 = await fetch0('https://example.test/stream');

        // Push 35 other connections into cache while res0.body is still open and unread!
        for (let i = 1; i <= 35; i++) {
            cache.get(JSON.stringify({ id: i }), { id: i });
        }
        assert.equal(closed.includes(0), false, 'Connection #0 MUST NOT be closed while response body is still open');

        // Complete stream and read full body -> succeeds without abort!
        const ctrl0 = controllers.get(0);
        ctrl0.enqueue(encoder.encode('part-2'));
        ctrl0.close();
        const text = await res0.text();
        assert.equal(text, 'part-1:part-2');

        // Once body completed, lease is released so filling 32 fresh keys evicts and closes #0 cleanly!
        for (let i = 100; i < 132; i++) {
            cache.get(JSON.stringify({ id: i }), { id: i });
        }
        assert.equal(closed.includes(0), true, 'Connection #0 should be evictable/closable after body completes');
        cache.clear();
    }

    // 2. All 32 entries actively leased + eviction sets pendingClose: #0 closes ONLY when body is cancelled!
    {
        const closed = [];
        const cache = createTransportCache(conn => ({
            id: conn.id,
            async fetch() {
                const stream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(encoder.encode('open-chunk'));
                    },
                });
                return new Response(stream, { status: 200 });
            },
            close() { closed.push(conn.id); },
        }), MAX_TRANSPORTS);

        const fetch0 = createLeasedConnectionFetch(cache, { id: 0 });
        const res0 = await fetch0('https://example.test/cancel');

        // Hold 35 other active leases to force #0 to be evicted with pendingClose = true!
        const otherLeases = [];
        for (let i = 1; i <= 35; i++) {
            otherLeases.push(cache.acquire(JSON.stringify({ id: i }), { id: i }));
        }
        assert.equal(closed.includes(0), false, 'Evicted connection #0 must NOT close while response body is still open');

        // Cancelling response body releases lease and triggers deferred close immediately!
        await res0.body.cancel();
        assert.equal(closed.includes(0), true, 'Evicted connection #0 must close immediately once body is cancelled');

        for (const lease of otherLeases) lease.release();
        cache.clear();
    }

    // 3. Fetch rejection & AbortSignal abort release lease immediately (zero leaks).
    {
        const closed = [];
        const cache = createTransportCache(conn => ({
            id: conn.id,
            async fetch() {
                if (conn.fail) throw new Error('network boom');
                return new Response(new ReadableStream({ start() {} }), { status: 200 });
            },
            close() { closed.push(conn.id); },
        }), MAX_TRANSPORTS);

        const failFetch = createLeasedConnectionFetch(cache, { id: 'fail', fail: true });
        await assert.rejects(() => failFetch('https://example.test/fail'), /network boom/);

        const ac = new AbortController();
        const abortFetch = createLeasedConnectionFetch(cache, { id: 'abort' });
        await abortFetch('https://example.test/abort', { signal: ac.signal });
        // Evict both with 35 idle keys: 'fail' closes immediately (already released), 'abort' stays open until ac.abort()!
        const extraLeases = [];
        for (let i = 0; i < 35; i++) extraLeases.push(cache.acquire(`x-${i}`, { id: `x-${i}` }));
        assert.equal(closed.includes('fail'), true, 'Rejected fetch must release lease immediately');
        assert.equal(closed.includes('abort'), false, 'Open stream must hold lease before signal abort');
        ac.abort();
        assert.equal(closed.includes('abort'), true, 'AbortSignal abort must release lease even if body was never read');
        for (const lease of extraLeases) lease.release();
        cache.clear();
    }
});
