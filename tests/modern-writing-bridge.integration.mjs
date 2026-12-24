import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';

import express from 'express';

import {
    MAX_BRIDGE_BYTES,
    createBridgeRouter,
    createBridgeState,
    recoverBridgeStaging,
} from '../src/conversation/workspace/bridge.js';
import { selectWorldInfo } from '../public/shared/conversation/world-info/index.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';

const MANIFEST_DIR = '/tmp/wave2-bridge-contract';
const AGGREGATED_BUNDLE_PATH = path.join(MANIFEST_DIR, 'aggregated-v3-with-book.hp-tavern.json');
const DRAFT_CHAR_PATH = path.join(MANIFEST_DIR, 'ai-draft-character.hp-tavern.json');
const DRAFT_LORE_PATH = path.join(MANIFEST_DIR, 'ai-draft-lorebook.hp-tavern.json');

const BRIDGE_BASE = '/api/conversation/v1/workspace/writing/bridge';

function encodeOptionsHeader(payload) {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function rawHttpRequest({ port, method = 'POST', urlPath, headers = {}, body = null, timeoutMs = 20_000 }) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            method,
            path: urlPath,
            headers,
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* non-JSON */ }
                resolve({ status: res.statusCode || 0, headers: res.headers, text, json });
            });
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error(`Timeout on ${method} ${urlPath}`)));
        req.on('error', reject);
        if (body !== null && body !== undefined) req.write(body);
        req.end();
    });
}

async function fetchCsrfSession(port) {
    const res = await rawHttpRequest({ port, method: 'GET', urlPath: '/csrf-token' });
    assert.equal(res.status, 200);
    const setCookies = Array.isArray(res.headers['set-cookie'])
        ? res.headers['set-cookie']
        : res.headers['set-cookie']
            ? [res.headers['set-cookie']]
            : [];
    const cookie = setCookies.map(c => c.split(';', 1)[0]).join('; ');
    const token = String(res.json?.token || '');
    assert.ok(token);
    return { token, cookie };
}

function listLibraryFiles(userRoot) {
    const list = sub => {
        const dir = path.join(userRoot, sub);
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir).sort();
    };
    return {
        characters: list('characters'),
        worlds: list('worlds'),
        stagingTxs: fs.existsSync(path.join(userRoot, '.bridge-staging'))
            ? fs.readdirSync(path.join(userRoot, '.bridge-staging')).filter(n => n.startsWith('tx-'))
            : [],
    };
}

// ============================================================================
// 1. Real Isolated Stack Security, Streaming, Idempotency & Full Round-Trip
// ============================================================================

describe('L1 Track M-Bridge real isolated stack', { timeout: 120_000 }, () => {
    let srv;

    before(async () => {
        srv = await startIsolatedServer();
    });

    after(async () => {
        await srv?.close();
    });

    test('a) enableUserAccounts: true rejects unauthenticated bridge preview with 0 library writes', async () => {
        const authSrv = await startIsolatedServer({ enableUserAccounts: true });
        try {
            const beforeFiles = listLibraryFiles(authSrv.userDataRoot);
            const { token, cookie } = await fetchCsrfSession(authSrv.port);
            const raw = fs.readFileSync(DRAFT_CHAR_PATH);
            const res = await rawHttpRequest({
                port: authSrv.port,
                urlPath: `${BRIDGE_BASE}/preview`,
                headers: {
                    'Host': `127.0.0.1:${authSrv.port}`,
                    'Origin': `http://127.0.0.1:${authSrv.port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Cookie': cookie,
                    'X-CSRF-Token': token,
                    'Content-Type': 'application/json',
                    'Content-Length': String(raw.length),
                },
                body: raw,
            });
            assert.ok(res.status === 401 || res.status === 403, `Expected 401/403, got ${res.status}`);
            assert.deepEqual(listLibraryFiles(authSrv.userDataRoot), beforeFiles);
        } finally {
            await authSrv.close();
        }
    });

    test('b) disableCsrfProtection: true fails closed with 403 and 0 library writes', async () => {
        const noCsrfSrv = await startIsolatedServer({ disableCsrfProtection: true });
        try {
            const beforeFiles = listLibraryFiles(noCsrfSrv.userDataRoot);
            const raw = fs.readFileSync(DRAFT_CHAR_PATH);
            const res = await rawHttpRequest({
                port: noCsrfSrv.port,
                urlPath: `${BRIDGE_BASE}/preview`,
                headers: {
                    'Host': `127.0.0.1:${noCsrfSrv.port}`,
                    'Origin': `http://127.0.0.1:${noCsrfSrv.port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    'Content-Length': String(raw.length),
                },
                body: raw,
            });
            assert.equal(res.status, 403);
            assert.equal(res.json?.error?.code, 'bridge-disabled-without-csrf');
            assert.deepEqual(listLibraryFiles(noCsrfSrv.userDataRoot), beforeFiles);
        } finally {
            await noCsrfSrv.close();
        }
    });

    test('c) rejects missing/wrong CSRF, bad Origin/port/Host/Sec-Fetch-Site, compressed gzip (415), and wrong Content-Type (415)', async () => {
        const { token, cookie } = await fetchCsrfSession(srv.port);
        const raw = fs.readFileSync(DRAFT_LORE_PATH);
        const beforeFiles = listLibraryFiles(srv.userDataRoot);

        const validHeaders = {
            'Host': `127.0.0.1:${srv.port}`,
            'Origin': `http://127.0.0.1:${srv.port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Cookie': cookie,
            'X-CSRF-Token': token,
            'Content-Type': 'application/json',
            'Content-Length': String(raw.length),
        };

        // Missing & wrong CSRF -> 403
        const { 'X-CSRF-Token': _ignored, ...noCsrfHeaders } = validHeaders;
        assert.equal((await rawHttpRequest({ port: srv.port, urlPath: `${BRIDGE_BASE}/preview`, headers: noCsrfHeaders, body: raw })).status, 403);
        assert.equal((await rawHttpRequest({ port: srv.port, urlPath: `${BRIDGE_BASE}/preview`, headers: { ...validHeaders, 'X-CSRF-Token': 'bad' }, body: raw })).status, 403);

        // Bad Origin / null Origin / wrong port / bad Host / cross-site Sec-Fetch-Site -> 403
        const forbiddenHeaderOverrides = [
            { Origin: 'https://evil.example' },
            { Origin: 'null' },
            { Origin: `http://127.0.0.1:${srv.port === 65535 ? 65534 : srv.port + 1}` },
            { Host: 'evil.example:80' },
            { Host: `127.0.0.1:${srv.port === 65535 ? 65534 : srv.port + 1}` },
            { 'Sec-Fetch-Site': 'cross-site' },
        ];
        for (const override of forbiddenHeaderOverrides) {
            const res = await rawHttpRequest({
                port: srv.port,
                urlPath: `${BRIDGE_BASE}/preview`,
                headers: { ...validHeaders, ...override },
                body: raw,
            });
            assert.equal(res.status, 403, `Expected 403 for ${JSON.stringify(override)}, got ${res.status}`);
        }

        // Compressed gzip request -> 415
        const gz = zlib.gzipSync(raw);
        const resGz = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/preview`,
            headers: { ...validHeaders, 'Content-Encoding': 'gzip', 'Content-Length': String(gz.length) },
            body: gz,
        });
        assert.equal(resGz.status, 415);

        // Non-JSON Content-Type -> 415
        const resText = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/preview`,
            headers: { ...validHeaders, 'Content-Type': 'text/plain' },
            body: raw,
        });
        assert.equal(resText.status, 415);

        assert.deepEqual(listLibraryFiles(srv.userDataRoot), beforeFiles);
    });

    test('d) chunked (no Content-Length) stream > 16 MiB returns 413 immediately & client abort leaves 0 files', async () => {
        const { token, cookie } = await fetchCsrfSession(srv.port);
        const beforeFiles = listLibraryFiles(srv.userDataRoot);

        // 1) Chunked upload > 16 MiB without Content-Length
        const chunkedStatus = await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port: srv.port,
                method: 'POST',
                path: `${BRIDGE_BASE}/preview`,
                headers: {
                    'Host': `127.0.0.1:${srv.port}`,
                    'Origin': `http://127.0.0.1:${srv.port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Cookie': cookie,
                    'X-CSRF-Token': token,
                    'Content-Type': 'application/json',
                    'Transfer-Encoding': 'chunked',
                },
            }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
                });
            });
            let gotResponse = false;
            req.on('response', () => { gotResponse = true; });
            req.on('error', err => {
                if (!gotResponse) reject(err);
            });

            const oneMib = Buffer.alloc(1_048_576, 0x20);
            oneMib[0] = 0x7b; // '{'
            let sent = 0;
            function pump() {
                if (gotResponse || req.destroyed) return;
                if (sent > MAX_BRIDGE_BYTES + 2 * 1_048_576) {
                    req.end();
                    return;
                }
                sent += oneMib.length;
                const ok = req.write(oneMib);
                if (ok) setImmediate(pump);
                else req.once('drain', pump);
            }
            pump();
        });
        assert.equal(chunkedStatus.status, 413);

        // 2) Client abort mid-stream leaves 0 library writes and 0 staging dirs
        await new Promise(resolve => {
            const req = http.request({
                hostname: '127.0.0.1',
                port: srv.port,
                method: 'POST',
                path: `${BRIDGE_BASE}/preview`,
                headers: {
                    'Host': `127.0.0.1:${srv.port}`,
                    'Origin': `http://127.0.0.1:${srv.port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Cookie': cookie,
                    'X-CSRF-Token': token,
                    'Content-Type': 'application/json',
                    'Transfer-Encoding': 'chunked',
                },
            });
            req.on('error', () => resolve());
            req.write('{"schema":"hentai-park.tavern.handoff",');
            setTimeout(() => {
                req.destroy();
                setTimeout(resolve, 100);
            }, 40);
        });

        assert.deepEqual(listLibraryFiles(srv.userDataRoot), beforeFiles);
    });

    test('e) full round-trip with real aggregated-v3-with-book.hp-tavern.json -> /characters/all, /worldinfo/get, /writing/create & trigger', async () => {
        const { token: csrf, cookie } = await fetchCsrfSession(srv.port);
        const raw = fs.readFileSync(AGGREGATED_BUNDLE_PATH);
        const baseHeaders = {
            'Host': `127.0.0.1:${srv.port}`,
            'Origin': `http://127.0.0.1:${srv.port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Cookie': cookie,
            'X-CSRF-Token': csrf,
            'Content-Type': 'application/json',
        };

        // 1) Preview with default options -> canCommit=false (2 blocked entries), 0 writes
        const beforeFiles = listLibraryFiles(srv.userDataRoot);
        const prevBlocked = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/preview`,
            headers: { ...baseHeaders, 'Content-Length': String(raw.length) },
            body: raw,
        });
        assert.equal(prevBlocked.status, 200);
        assert.equal(prevBlocked.json.canCommit, false);
        assert.equal(prevBlocked.json.blockedEntries.length, 2);
        assert.deepEqual(listLibraryFiles(srv.userDataRoot), beforeFiles);

        // 2) Attempting commit with mutated options (flipping skipUnsupportedEntries=true without re-preview) -> 409!
        const mutatedCommitBody = JSON.stringify({
            schemaVersion: 1,
            token: prevBlocked.json.token,
            clientRequestId: 'req-mutated-1',
            decisions: prevBlocked.json.decisions,
            options: { ...prevBlocked.json.options, skipUnsupportedEntries: true },
        });
        const mutatedRes = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/commit`,
            headers: { ...baseHeaders, 'Content-Length': String(Buffer.byteLength(mutatedCommitBody)) },
            body: mutatedCommitBody,
        });
        assert.equal(mutatedRes.status, 409);
        assert.equal(mutatedRes.json?.error?.code, 'bridge-plan-mismatch');

        // 3) Attempting commit with matching uncommittable options -> 422!
        const blockedCommitBody = JSON.stringify({
            schemaVersion: 1,
            token: prevBlocked.json.token,
            clientRequestId: 'req-blocked-1',
            decisions: prevBlocked.json.decisions,
            options: prevBlocked.json.options,
        });
        const blockedRes = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/commit`,
            headers: { ...baseHeaders, 'Content-Length': String(Buffer.byteLength(blockedCommitBody)) },
            body: blockedCommitBody,
        });
        assert.equal(blockedRes.status, 422);
        assert.equal(blockedRes.json?.error?.code, 'unsupported-entries-blocked');

        // 4) Preview with skipUnsupportedEntries: true -> canCommit=true!
        const optsHeader = encodeOptionsHeader({ options: { skipUnsupportedEntries: true } });
        const prevOk = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/preview`,
            headers: { ...baseHeaders, 'X-Bridge-Options': optsHeader, 'Content-Length': String(raw.length) },
            body: raw,
        });
        assert.equal(prevOk.status, 200);
        assert.equal(prevOk.json.canCommit, true);
        assert.deepEqual(prevOk.json.recommendedWorkOptions, {
            useWritingTiming: true,
            useWritingWorldInfo: true,
            basicCharactersOnly: false,
        });

        // 5) Double-click / concurrent commit with same clientRequestId -> single write + identical receipt!
        const commitReqId = `req-agg-${crypto.randomUUID()}`;
        const commitBody = JSON.stringify({
            schemaVersion: 1,
            token: prevOk.json.token,
            clientRequestId: commitReqId,
            decisions: prevOk.json.decisions,
            options: prevOk.json.options,
        });
        const commitHeaders = { ...baseHeaders, 'Content-Length': String(Buffer.byteLength(commitBody)) };
        const [commit1, commit2] = await Promise.all([
            rawHttpRequest({ port: srv.port, urlPath: `${BRIDGE_BASE}/commit`, headers: commitHeaders, body: commitBody }),
            rawHttpRequest({ port: srv.port, urlPath: `${BRIDGE_BASE}/commit`, headers: commitHeaders, body: commitBody }),
        ]);
        assert.equal(commit1.status, 200, commit1.text);
        assert.equal(commit2.status, 200, commit2.text);
        assert.deepEqual(commit1.json, commit2.json);
        assert.equal(commit1.json.importedCharacterId, 'Astra V3 Card.png');
        assert.deepEqual(commit1.json.importedWorldbookIds, ['Orbital Codex', 'External Star Atlas']);
        assert.equal(listLibraryFiles(srv.userDataRoot).stagingTxs.length, 0);

        // 6) Token replay with a NEW clientRequestId -> 409!
        const replayBody = JSON.stringify({
            schemaVersion: 1,
            token: prevOk.json.token,
            clientRequestId: 'req-replay-new-id',
            decisions: prevOk.json.decisions,
            options: prevOk.json.options,
        });
        const replayRes = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/commit`,
            headers: { ...baseHeaders, 'Content-Length': String(Buffer.byteLength(replayBody)) },
            body: replayBody,
        });
        assert.equal(replayRes.status, 409);
        assert.equal(replayRes.json?.error?.code, 'bridge-token-already-used');

        // 7) Lost-response receipt recovery via GET /receipt/:clientRequestId (ZERO writes!)
        const receiptRes = await rawHttpRequest({
            port: srv.port,
            method: 'GET',
            urlPath: `${BRIDGE_BASE}/receipt/${encodeURIComponent(commitReqId)}`,
            headers: {
                'Host': `127.0.0.1:${srv.port}`,
                'Origin': `http://127.0.0.1:${srv.port}`,
                'Sec-Fetch-Site': 'same-origin',
                'Cookie': cookie,
            },
        });
        assert.equal(receiptRes.status, 200);
        assert.deepEqual(receiptRes.json, commit1.json);

        // 8) Verify card readable via /api/characters/all
        const charsRes = await srv.client.post('/api/characters/all', {});
        assert.equal(charsRes.status, 200);
        const astra = charsRes.data.find(c => c.avatar === 'Astra V3 Card.png');
        assert.ok(astra, 'Imported character should appear in /api/characters/all');
        assert.equal(astra.name, 'Astra V3 Card');

        // 9) Verify worldbooks readable via /api/worldinfo/get
        const codexRes = await srv.client.post('/api/worldinfo/get', { name: 'Orbital Codex' });
        assert.equal(codexRes.status, 200);
        assert.equal(Object.keys(codexRes.data.entries).length, 3);
        const atlasRes = await srv.client.post('/api/worldinfo/get', { name: 'External Star Atlas' });
        assert.equal(atlasRes.status, 200);
        assert.equal(Object.keys(atlasRes.data.entries).length, 1);

        // 10) Re-preview exact same bundle -> all identical (0 new files to write)
        const rePrev = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/preview`,
            headers: { ...baseHeaders, 'X-Bridge-Options': optsHeader, 'Content-Length': String(raw.length) },
            body: raw,
        });
        assert.equal(rePrev.status, 200);
        assert.equal(rePrev.json.character.status, 'identical');
        assert.deepEqual(rePrev.json.books.map(b => b.status), ['identical', 'identical']);

        // 11) Create writing work via /api/conversation/v1/workspace/writing/create
        const createRes = await srv.client.post('/api/conversation/v1/workspace/writing/create', {
            schemaVersion: 1,
            title: 'Orbital Bridge Round-Trip',
            characterIds: [commit1.json.importedCharacterId],
            worldbookIds: commit1.json.importedWorldbookIds,
            useWritingTiming: true,
            useWritingWorldInfo: true,
            writing: {
                kind: 'short',
                brief: 'Archive verification',
                activeSceneId: 'scene-1',
                scenes: [{ id: 'scene-1', title: 'Opening', text: 'Starlight reflects across the archive near Orion_42.' }],
            },
        });
        assert.equal(createRes.status, 201, createRes.text);
        const convId = createRes.data.conversationId;
        assert.ok(convId);

        // 12) Inspect stored conversation & verify data.tavern === true, sticky -> duration (3), delay: 1, cooldown: 2, and real trigger!
        const convRes = await srv.client.get(`/api/conversation/v1/conversations/${convId}`);
        assert.equal(convRes.status, 200);
        const worldbooks = convRes.data.resources.filter(r => r.kind === 'worldbook');
        assert.equal(worldbooks.length, 2);
        const orbitalBook = worldbooks.find(b => b.name === 'Orbital Codex');
        const atlasBook = worldbooks.find(b => b.name === 'External Star Atlas');
        assert.ok(orbitalBook && atlasBook);
        assert.equal(orbitalBook.data.tavern, true);
        assert.equal(atlasBook.data.tavern, true);

        const timedEntry = orbitalBook.data.entries.find(e => e.content.includes('Depth 2 timed entry.'));
        assert.ok(timedEntry, 'Expected timed entry in Orbital Codex');
        assert.equal(timedEntry.duration, 3);
        assert.equal(timedEntry.delay, 1);
        assert.equal(timedEntry.cooldown, 2);
        assert.deepEqual(timedEntry.placement, { type: 'depth', depth: 2 });
        assert.equal(timedEntry.group, 'orbit-group');

        // Verify real worldbook entry triggers with selectWorldInfo (turn 0 triggers archive + Orion_42, turn 1 triggers Starlight!)
        const turn0 = selectWorldInfo([orbitalBook, atlasBook], {
            history: ['Starlight shines in the archive near Orion_42.'],
            turnIndex: 0,
            state: {},
            seed: 'bridge-test',
        });
        const turn0Texts = turn0.entries.map(e => e.content);
        assert.ok(turn0Texts.includes('Default position 1 entry.'));
        assert.ok(turn0Texts.includes('Star nursery sector.'));
        assert.ok(!turn0Texts.includes('Depth 2 timed entry.'), 'delay=1 should wait until turn 1');

        const stateAfterTurn0 = Object.fromEntries(turn0.effects.map(eff => [eff.key, eff.value]));
        const turn1 = selectWorldInfo([orbitalBook, atlasBook], {
            history: ['Starlight returns to the archive.'],
            turnIndex: 1,
            state: stateAfterTurn0,
            seed: 'bridge-test',
        });
        assert.ok(turn1.entries.some(e => e.content === 'Depth 2 timed entry.'), 'regex /Starlight\\b/i should trigger at turn 1');
        const timedEffect = turn1.effects.find(eff => eff.entryId === timedEntry.id && eff.bookId === orbitalBook.id);
        assert.ok(timedEffect, 'Expected activation timing effect for timed entry');
        assert.equal(timedEffect.value.activeUntil, 4); // turn 1 + duration 3
        assert.equal(timedEffect.value.nextEligibleTurn, 6); // activeUntil 4 + cooldown 2
    });

    test('f) concurrent duplicate-name race: 2 tokens targeting same filename -> 1 succeeds (200), 1 fails (409), 0 overwrites', async () => {
        const { token: csrf, cookie } = await fetchCsrfSession(srv.port);
        const raw = fs.readFileSync(DRAFT_LORE_PATH);
        const baseHeaders = {
            'Host': `127.0.0.1:${srv.port}`,
            'Origin': `http://127.0.0.1:${srv.port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Cookie': cookie,
            'X-CSRF-Token': csrf,
            'Content-Type': 'application/json',
        };

        const p1 = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/preview`,
            headers: { ...baseHeaders, 'Content-Length': String(raw.length) },
            body: raw,
        });
        const p2 = await rawHttpRequest({
            port: srv.port,
            urlPath: `${BRIDGE_BASE}/preview`,
            headers: { ...baseHeaders, 'Content-Length': String(raw.length) },
            body: raw,
        });
        assert.equal(p1.status, 200);
        assert.equal(p2.status, 200);

        const body1 = JSON.stringify({ schemaVersion: 1, token: p1.json.token, clientRequestId: 'race-1', decisions: p1.json.decisions, options: p1.json.options });
        const body2 = JSON.stringify({ schemaVersion: 1, token: p2.json.token, clientRequestId: 'race-2', decisions: p2.json.decisions, options: p2.json.options });

        const [r1, r2] = await Promise.all([
            rawHttpRequest({ port: srv.port, urlPath: `${BRIDGE_BASE}/commit`, headers: { ...baseHeaders, 'Content-Length': String(Buffer.byteLength(body1)) }, body: body1 }),
            rawHttpRequest({ port: srv.port, urlPath: `${BRIDGE_BASE}/commit`, headers: { ...baseHeaders, 'Content-Length': String(Buffer.byteLength(body2)) }, body: body2 }),
        ]);

        const statuses = [r1.status, r2.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [200, 409]);
    });
});

// ============================================================================
// 2. Deterministic Router Integration: Expiry, Cross-User, Rate Limit, Fault Injection & Crash Recovery
// ============================================================================

describe('L1 Bridge Router deterministic edge cases (expiry, cross-user, 429, target drift, fault injection)', () => {
    async function startBridgeTestApp(t, opts = {}) {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-l1-'));
        t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

        const userDirs = new Map();
        const getUserDirs = handle => {
            if (!userDirs.has(handle)) {
                const root = path.join(tmpRoot, handle);
                const characters = path.join(root, 'characters');
                const worlds = path.join(root, 'worlds');
                fs.mkdirSync(characters, { recursive: true });
                fs.mkdirSync(worlds, { recursive: true });
                userDirs.set(handle, { root, characters, worlds });
            }
            return userDirs.get(handle);
        };

        const state = createBridgeState();
        const app = express();
        app.use((req, _res, next) => {
            const handle = String(req.headers['x-test-user'] || 'alice');
            const sessionCsrf = String(req.headers['x-test-session'] || `sess-${handle}`);
            req.user = { profile: { handle }, directories: getUserDirs(handle) };
            req.session = { handle, csrfToken: sessionCsrf };
            next();
        });
        app.use('/bridge', createBridgeRouter({}, { bridgeState: state, ...opts }));

        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => server.close(resolve)));
        const port = server.address().port;
        return { port, getUserDirs, state };
    }

    test('enforces token expiry (409), cross-user rejection (403 without consuming owner token), target-dir drift (409), and rate limit (429)', async t => {
        let clock = 1_700_000_000_000;
        const { port, getUserDirs } = await startBridgeTestApp(t, {
            now: () => clock,
            rateLimit: { userPerMin: 8, globalPerMin: 12 },
        });
        const raw = fs.readFileSync(DRAFT_CHAR_PATH);

        const mkHeaders = (user, len, extra = {}) => ({
            'Host': `127.0.0.1:${port}`,
            'Origin': `http://127.0.0.1:${port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
            'x-test-user': user,
            ...(len != null ? { 'Content-Length': String(len) } : {}),
            ...extra,
        });

        // 1) Alice previews
        const prevAlice = await rawHttpRequest({
            port,
            urlPath: '/bridge/preview',
            headers: mkHeaders('alice', raw.length),
            body: raw,
        });
        assert.equal(prevAlice.status, 200);

        // 2) Bob attempts to commit Alice's token -> 403 (and does NOT consume Alice's token!)
        const crossBody = JSON.stringify({
            schemaVersion: 1,
            token: prevAlice.json.token,
            clientRequestId: 'bob-steal-1',
            decisions: prevAlice.json.decisions,
            options: prevAlice.json.options,
        });
        const bobRes = await rawHttpRequest({
            port,
            urlPath: '/bridge/commit',
            headers: mkHeaders('bob', Buffer.byteLength(crossBody)),
            body: crossBody,
        });
        assert.equal(bobRes.status, 403);
        assert.equal(bobRes.json?.error?.code, 'bridge-token-forbidden');

        // 3) Target directory changes externally before Alice commits -> 409!
        fs.writeFileSync(path.join(getUserDirs('alice').worlds, 'UnexpectedDrift.json'), '{"entries":{}}');
        const driftBody = JSON.stringify({
            schemaVersion: 1,
            token: prevAlice.json.token,
            clientRequestId: 'alice-drift-1',
            decisions: prevAlice.json.decisions,
            options: prevAlice.json.options,
        });
        const driftRes = await rawHttpRequest({
            port,
            urlPath: '/bridge/commit',
            headers: mkHeaders('alice', Buffer.byteLength(driftBody)),
            body: driftBody,
        });
        assert.equal(driftRes.status, 409);
        assert.equal(driftRes.json?.error?.code, 'target-snapshot-changed');

        // 4) Expired token -> 409!
        const prevExpire = await rawHttpRequest({
            port,
            urlPath: '/bridge/preview',
            headers: mkHeaders('alice', raw.length),
            body: raw,
        });
        assert.equal(prevExpire.status, 200);
        clock += 5 * 60 * 1000 + 1;
        const expBody = JSON.stringify({
            schemaVersion: 1,
            token: prevExpire.json.token,
            clientRequestId: 'alice-expired-1',
            decisions: prevExpire.json.decisions,
            options: prevExpire.json.options,
        });
        const expRes = await rawHttpRequest({
            port,
            urlPath: '/bridge/commit',
            headers: mkHeaders('alice', Buffer.byteLength(expBody)),
            body: expBody,
        });
        assert.equal(expRes.status, 409);
        assert.equal(expRes.json?.error?.code, 'bridge-token-expired');

        // 5) Sliding-window rate limit -> 429!
        let got429 = false;
        for (let i = 0; i < 10; i++) {
            const r = await rawHttpRequest({
                port,
                urlPath: '/bridge/preview',
                headers: mkHeaders('carol', raw.length),
                body: raw,
            });
            if (r.status === 429) {
                got429 = true;
                assert.equal(r.json?.error?.code, 'bridge-rate-limited');
                break;
            }
        }
        assert.equal(got429, true, 'Expected 429 rate limit to trigger');
    });

    test('Nth-file commit failure rolls back ONLY newly placed files, leaves pre-existing files untouched, 0 orphans', async t => {
        let failOnce = true;
        const { port, getUserDirs } = await startBridgeTestApp(t, {
            onBeforeCommitFile: ({ index }) => {
                // Fail on the 2nd file AFTER the 1st file has already been linked into place!
                if (failOnce && index === 1) {
                    failOnce = false;
                    throw new Error('Simulated disk write failure on 2nd file');
                }
            },
        });

        const aliceDirs = getUserDirs('alice');
        const preExistingWorld = path.join(aliceDirs.worlds, 'PreExisting.json');
        const preExistingBytes = Buffer.from('{"name":"PreExisting","entries":{}}', 'utf8');
        fs.writeFileSync(preExistingWorld, preExistingBytes);

        const raw = fs.readFileSync(AGGREGATED_BUNDLE_PATH);
        const optsHeader = encodeOptionsHeader({ options: { skipUnsupportedEntries: true } });
        const headers = {
            'Host': `127.0.0.1:${port}`,
            'Origin': `http://127.0.0.1:${port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
            'x-test-user': 'alice',
            'X-Bridge-Options': optsHeader,
            'Content-Length': String(raw.length),
        };

        const prev = await rawHttpRequest({ port, urlPath: '/bridge/preview', headers, body: raw });
        assert.equal(prev.status, 200);
        assert.equal(prev.json.canCommit, true);

        const commitBody = JSON.stringify({
            schemaVersion: 1,
            token: prev.json.token,
            clientRequestId: 'fault-inject-1',
            decisions: prev.json.decisions,
            options: prev.json.options,
        });
        const failRes = await rawHttpRequest({
            port,
            urlPath: '/bridge/commit',
            headers: {
                'Host': `127.0.0.1:${port}`,
                'Origin': `http://127.0.0.1:${port}`,
                'Sec-Fetch-Site': 'same-origin',
                'Content-Type': 'application/json',
                'x-test-user': 'alice',
                'Content-Length': String(Buffer.byteLength(commitBody)),
            },
            body: commitBody,
        });
        assert.equal(failRes.status, 500);
        assert.equal(failRes.json?.error?.code, 'bridge-commit-failed');

        // Verify ALL newly placed files were rolled back, pre-existing file is 100% intact, and 0 staging txs remain!
        assert.deepEqual(fs.readdirSync(aliceDirs.characters), []);
        assert.deepEqual(fs.readdirSync(aliceDirs.worlds), ['PreExisting.json']);
        assert.deepEqual(fs.readFileSync(preExistingWorld), preExistingBytes);
        assert.equal(recoverBridgeStaging(aliceDirs.root).recovered, 0);
    });
});
