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
import extractPngChunks from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';

import encodePng from '../src/png/encode.js';
import { createConversationHost } from '../src/conversation/host.js';
import {
    BRIDGE_JOURNAL_SCHEMA_VERSION,
    BRIDGE_SCHEMA,
    BRIDGE_SCHEMA_VERSION,
    MAX_BRIDGE_BYTES,
    buildPlaceholderAvatarPng,
    closeBridgeState,
    createBridgeRouter,
    createBridgeState,
    ensureBridgeRecovered,
    recoverBridgeStaging,
} from '../src/conversation/workspace/bridge.js';
import { selectWorldInfo } from '../public/shared/conversation/world-info/index.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';

const DEFAULT_WAVE3_MANIFEST_PATH = '/tmp/wave3-bridge-contract/manifest.json';

function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeValidPngWithExtraChunks(extraChunks = []) {
    const base = buildPlaceholderAvatarPng();
    const chunks = extractPngChunks(new Uint8Array(base));
    chunks.splice(-1, 0, ...extraChunks);
    return Buffer.from(encodePng(chunks));
}

function verifyExternalManifestStrict(dir, manifest) {
    assert.equal(manifest.schema, BRIDGE_SCHEMA, 'External manifest schema mismatch');
    assert.equal(manifest.schemaVersion, BRIDGE_SCHEMA_VERSION, 'External manifest schemaVersion mismatch');
    assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, 'External manifest missing files');
    for (const item of manifest.files) {
        const raw = fs.readFileSync(path.join(dir, item.name));
        assert.equal(raw.length, item.bytes, `${item.name} byte length mismatch`);
        assert.equal(sha256Hex(raw), item.sha256, `${item.name} sha256 mismatch`);
    }
}

function resolveContractSuite() {
    const envManifest = process.env.BRIDGE_CONTRACT_MANIFEST?.trim();
    const envDir = process.env.BRIDGE_CONTRACT_DIR?.trim();
    if (envManifest) {
        const manifestPath = path.resolve(envManifest);
        const dir = path.dirname(manifestPath);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        verifyExternalManifestStrict(dir, manifest);
        return { dir, manifestPath, manifest, synthetic: false, cleanup: () => {} };
    }
    if (envDir) {
        const dir = path.resolve(envDir);
        const manifestPath = path.join(dir, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        verifyExternalManifestStrict(dir, manifest);
        return { dir, manifestPath, manifest, synthetic: false, cleanup: () => {} };
    }
    if (fs.existsSync(DEFAULT_WAVE3_MANIFEST_PATH)) {
        const dir = path.dirname(DEFAULT_WAVE3_MANIFEST_PATH);
        const manifest = JSON.parse(fs.readFileSync(DEFAULT_WAVE3_MANIFEST_PATH, 'utf8'));
        verifyExternalManifestStrict(dir, manifest);
        return { dir, manifestPath: DEFAULT_WAVE3_MANIFEST_PATH, manifest, synthetic: false, cleanup: () => {} };
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-l1-contract-'));
    const cleanPng = buildPlaceholderAvatarPng();
    const textChunkPng = makeValidPngWithExtraChunks([PNGtext.encode('Comment', 'forbidden-metadata')]);

    const mkEntry = overrides => ({
        id: 0,
        comment: 'Entry',
        keys: ['lantern'],
        secondary_keys: [],
        content: 'Entry content.',
        enabled: true,
        constant: false,
        selective: false,
        selective_logic: 0,
        insertion_order: 100,
        position: 1,
        case_sensitive: false,
        match_whole_words: false,
        use_regex: false,
        delay: 0,
        sticky: 0,
        cooldown: 0,
        group: '',
        probability: 100,
        use_probability: false,
        exclude_recursion: false,
        prevent_recursion: false,
        ...overrides,
    });

    const fixturePayloads = [
        {
            name: 'aggregated-v3-with-book.hp-tavern.json',
            expectedValid: true,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt: '2026-12-24T00:00:00.000Z',
                producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
                bundleKind: 'character-with-books',
                avatar: {
                    mimeType: 'image/png',
                    encoding: 'base64',
                    width: 48,
                    height: 48,
                    byteLength: cleanPng.length,
                    data: cleanPng.toString('base64'),
                },
                character: {
                    spec: 'chara_card_v3',
                    spec_version: '3.0',
                    data: {
                        name: 'Astra V3 Card',
                        description: 'Orbital cartographer and keeper of starlight archives.',
                        personality: 'Composed, observant',
                        scenario: 'Deep-space observatory',
                        first_mes: 'Starlight reflects across the archive.',
                        mes_example: '',
                        creator_notes: '',
                        system_prompt: '',
                        post_history_instructions: '',
                        creator: 'contract-synth',
                        character_version: '3.0',
                        alternate_greetings: [],
                        tags: ['scifi', 'orbital'],
                        character_book: {
                            name: 'Orbital Codex',
                            scan_depth: 4,
                            token_budget: 2048,
                            recursive_scanning: false,
                            entries: [
                                mkEntry({ id: 0, comment: 'Default pos 1', keys: ['archive'], content: 'Default position 1 entry.', position: 1 }),
                                mkEntry({
                                    id: 1,
                                    comment: 'Depth 2 timed regex',
                                    keys: ['/Starlight\\b/i'],
                                    content: 'Depth 2 timed entry.',
                                    position: 4,
                                    depth: 2,
                                    role: 0,
                                    use_regex: true,
                                    delay: 1,
                                    sticky: 3,
                                    cooldown: 2,
                                    group: 'orbit-group',
                                }),
                                mkEntry({ id: 2, comment: 'Prefix pos 0', keys: ['observatory'], content: 'Observatory prefix entry.', position: 0 }),
                                mkEntry({ id: 3, comment: 'Unsupported before AN', keys: ['before-an'], content: 'Blocked before author note.', position: 2 }),
                            ],
                        },
                        extensions: { world: 'Orbital Codex' },
                    },
                },
                linkedLorebooks: [
                    {
                        id: 'ext-atlas-1',
                        name: 'External Star Atlas',
                        scan_depth: 4,
                        token_budget: 2048,
                        recursive_scanning: false,
                        entries: [
                            mkEntry({ id: 0, comment: 'Star nursery', keys: ['Orion_42'], content: 'Star nursery sector.', position: 1 }),
                            mkEntry({ id: 1, comment: 'Unsupported after AN', keys: ['after-an'], content: 'Blocked after author note.', position: 3 }),
                        ],
                    },
                ],
            }, null, 2),
        },
        {
            name: 'ai-draft-character.hp-tavern.json',
            expectedValid: true,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt: '2026-12-24T00:00:00.000Z',
                producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
                bundleKind: 'character',
                character: {
                    spec: 'chara_card_v2',
                    spec_version: '2.0',
                    data: {
                        name: '星夜巡礼者',
                        description: '穿梭星海记录遗失航标的巡礼者。',
                        personality: '沉静',
                        scenario: '星港长廊',
                        first_mes: '夜色尚未褪去。',
                        mes_example: '',
                        creator_notes: '',
                        system_prompt: '',
                        post_history_instructions: '',
                        creator: 'contract-synth',
                        character_version: '1.0',
                        alternate_greetings: [],
                        tags: ['draft'],
                        extensions: {},
                    },
                },
                linkedLorebooks: [],
            }, null, 2),
        },
        {
            name: 'ai-draft-lorebook.hp-tavern.json',
            expectedValid: true,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt: '2026-12-24T00:00:00.000Z',
                producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
                bundleKind: 'lorebook',
                linkedLorebooks: [
                    {
                        id: 'draft-lore-1',
                        name: '星夜观测录',
                        scan_depth: 4,
                        token_budget: 2048,
                        recursive_scanning: false,
                        entries: [
                            mkEntry({ id: 0, comment: '星港', keys: ['星港'], content: '星港是外环枢纽。', position: 1 }),
                            mkEntry({ id: 1, comment: '航标', keys: ['航标'], content: '航标以脉冲计时。', position: 1 }),
                        ],
                    },
                ],
            }, null, 2),
        },
        {
            name: 'standalone-lorebook.hp-tavern.json',
            expectedValid: true,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt: '2026-12-24T00:00:00.000Z',
                producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
                bundleKind: 'lorebook',
                linkedLorebooks: [
                    {
                        id: 'standalone-1',
                        name: 'Standalone Star Ledger',
                        scan_depth: 4,
                        token_budget: 2048,
                        recursive_scanning: false,
                        entries: [
                            mkEntry({ id: 0, comment: 'Active', keys: ['ledger'], content: 'Ledger record.', position: 1 }),
                            mkEntry({ id: 1, comment: 'After AN', keys: ['after'], content: 'Blocked entry.', position: 3 }),
                        ],
                    },
                ],
            }, null, 2),
        },
        {
            name: 'neg-bad-schema-version.hp-tavern.json',
            expectedValid: false,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: 99,
                exportedAt: '2026-12-24T00:00:00.000Z',
                producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
                bundleKind: 'lorebook',
                linkedLorebooks: [],
            }),
        },
        {
            name: 'neg-proto-pollution.hp-tavern.json',
            expectedValid: false,
            raw: '{"schema":"hentai-park.tavern.handoff","schemaVersion":1,"bundleKind":"lorebook","__proto__":{"polluted":true},"linkedLorebooks":[]}',
        },
        {
            name: 'neg-conflict-position.hp-tavern.json',
            expectedValid: false,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt: '2026-12-24T00:00:00.000Z',
                producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
                bundleKind: 'lorebook',
                linkedLorebooks: [
                    { id: 'conflict-1', name: 'ConflictBook', scan_depth: 4, recursive_scanning: false, entries: [mkEntry({ id: 0, position: 0, extensions: { position: 1 } })] },
                ],
            }),
        },
        {
            name: 'neg-invalid-bundle-kind.hp-tavern.json',
            expectedValid: false,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt: '2026-12-24T00:00:00.000Z',
                producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
                bundleKind: 'character',
                character: { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Mismatch', description: '', personality: '', scenario: '', first_mes: '', mes_example: '', extensions: {} } },
                linkedLorebooks: [{ id: 'extra', name: 'Unexpected', entries: [mkEntry()] }],
            }),
        },
        {
            name: 'neg-raw-text-chunk-avatar.hp-tavern.json',
            expectedValid: false,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt: '2026-12-24T00:00:00.000Z',
                producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
                bundleKind: 'character',
                avatar: { mimeType: 'image/png', encoding: 'base64', width: 48, height: 48, byteLength: textChunkPng.length, data: textChunkPng.toString('base64') },
                character: { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'BadAvatar', description: '', personality: '', scenario: '', first_mes: '', mes_example: '', extensions: {} } },
                linkedLorebooks: [],
            }),
        },
        {
            name: 'neg-oversize-declared.hp-tavern.json',
            expectedValid: false,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt: '2026-12-24T00:00:00.000Z',
                producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
                bundleKind: 'character',
                avatar: { mimeType: 'image/png', encoding: 'base64', width: 48, height: 48, byteLength: 9_000_000, data: cleanPng.toString('base64') },
                character: { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'OversizeAvatar', description: '', personality: '', scenario: '', first_mes: '', mes_example: '', extensions: {} } },
                linkedLorebooks: [],
            }),
        },
    ];

    const files = [];
    for (const item of fixturePayloads) {
        const buf = Buffer.from(item.raw, 'utf8');
        fs.writeFileSync(path.join(dir, item.name), buf);
        files.push({ name: item.name, expectedValid: item.expectedValid, bytes: buf.length, sha256: sha256Hex(buf) });
    }
    const manifest = { schema: BRIDGE_SCHEMA, schemaVersion: BRIDGE_SCHEMA_VERSION, synthetic: true, files };
    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    return {
        dir,
        manifestPath,
        manifest,
        synthetic: true,
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    };
}

const CONTRACT_SUITE = resolveContractSuite();
after(() => CONTRACT_SUITE.cleanup());

const MANIFEST_DIR = CONTRACT_SUITE.dir;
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

    test('g) B5 cold-host read-only receipt check: GET /receipt/:id returns 404 without creating conversation-v1 or .bridge-staging', async () => {
        const coldSrv = await startIsolatedServer();
        try {
            const convDir = path.join(coldSrv.userDataRoot, 'conversation-v1');
            const stagingDir = path.join(coldSrv.userDataRoot, '.bridge-staging');

            assert.equal(fs.existsSync(convDir), false, 'Precondition: conversation-v1 must not exist on fresh cold host');
            assert.equal(fs.existsSync(stagingDir), false, 'Precondition: .bridge-staging must not exist on fresh cold host');

            const { cookie } = await fetchCsrfSession(coldSrv.port);
            const res = await rawHttpRequest({
                port: coldSrv.port,
                method: 'GET',
                urlPath: `${BRIDGE_BASE}/receipt/cold-host-check-1`,
                headers: {
                    'Host': `127.0.0.1:${coldSrv.port}`,
                    'Origin': `http://127.0.0.1:${coldSrv.port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Cookie': cookie,
                },
            });

            assert.equal(res.status, 404, res.text);
            assert.equal(res.json?.error?.code, 'receipt-not-found');
            assert.equal(fs.existsSync(convDir), false, 'GET /receipt/:id MUST NOT create conversation-v1 on cold host');
            assert.equal(fs.existsSync(stagingDir), false, 'GET /receipt/:id MUST NOT create .bridge-staging on cold host');
        } finally {
            await coldSrv.close();
        }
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

    test('M5 anti-misdeletion: onBeforeCommitFile injects same-hash external file at index 1 -> 409, index 0 rolled back, index 1 bytes & ino UNCHANGED', async t => {
        let injectedPath = null;
        let injectedInoBefore = null;
        let injectedBytes = null;

        const { port, getUserDirs } = await startBridgeTestApp(t, {
            onBeforeCommitFile: ({ index, file }) => {
                if (index === 1) {
                    // Write an external file with IDENTICAL content SHA-256 (different inode!)
                    injectedPath = file.finalPath;
                    injectedBytes = Buffer.from(file.bytes);
                    fs.writeFileSync(file.finalPath, injectedBytes);
                    injectedInoBefore = fs.lstatSync(file.finalPath, { bigint: true }).ino;
                }
            },
        });

        const aliceDirs = getUserDirs('alice');
        const raw = fs.readFileSync(AGGREGATED_BUNDLE_PATH);
        const optsHeader = encodeOptionsHeader({ options: { skipUnsupportedEntries: true } });

        const prev = await rawHttpRequest({
            port,
            urlPath: '/bridge/preview',
            headers: {
                'Host': `127.0.0.1:${port}`,
                'Origin': `http://127.0.0.1:${port}`,
                'Sec-Fetch-Site': 'same-origin',
                'Content-Type': 'application/json',
                'x-test-user': 'alice',
                'X-Bridge-Options': optsHeader,
                'Content-Length': String(raw.length),
            },
            body: raw,
        });
        assert.equal(prev.status, 200);
        assert.equal(prev.json.canCommit, true);

        const commitBody = JSON.stringify({
            schemaVersion: 1,
            token: prev.json.token,
            clientRequestId: 'same-hash-eexist-1',
            decisions: prev.json.decisions,
            options: prev.json.options,
        });
        const res = await rawHttpRequest({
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

        assert.equal(res.status, 409);
        assert.equal(res.json?.error?.code, 'target-already-exists');
        assert.ok(injectedPath && injectedInoBefore !== null);

        // Index 0 (Orbital Codex.json) was placed by THIS tx and cleanly rolled back!
        // Index 1 (External Star Atlas.json) was an external same-hash file and MUST remain 100% untouched!
        assert.equal(fs.existsSync(injectedPath), true);
        assert.deepEqual(fs.readFileSync(injectedPath), injectedBytes);
        assert.equal(fs.lstatSync(injectedPath, { bigint: true }).ino, injectedInoBefore);
        assert.deepEqual(fs.readdirSync(aliceDirs.characters), []);
        assert.deepEqual(fs.readdirSync(aliceDirs.worlds), [path.basename(injectedPath)]);
        assert.equal(listLibraryFiles(aliceDirs.root).stagingTxs.length, 0);
    });

    test('M5 fault-injection crash matrix: pre-committed, post-committed/pre-receipt, post-receipt/pre-cleanup, persistReceipt failure, and 2nd startup recovery', async t => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-m5-matrix-'));
        t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

        const mkUserRoot = name => {
            const root = path.join(tmpRoot, name);
            const characters = path.join(root, 'characters');
            const worlds = path.join(root, 'worlds');
            fs.mkdirSync(characters, { recursive: true });
            fs.mkdirSync(worlds, { recursive: true });
            return { root, characters, worlds };
        };

        async function mountForDirs(dirs, state, hooks = {}) {
            const app = express();
            app.use((req, _res, next) => {
                req.user = { profile: { handle: 'alice' }, directories: dirs };
                req.session = { handle: 'alice', csrfToken: 'matrix-csrf-1' };
                next();
            });
            app.use('/bridge', createBridgeRouter({}, { bridgeState: state, ...hooks }));
            const server = http.createServer(app);
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            t.after(() => new Promise(resolve => server.close(resolve)));
            return server.address().port;
        }

        const mkHeaders = (port, len, extra = {}) => ({
            'Host': `127.0.0.1:${port}`,
            'Origin': `http://127.0.0.1:${port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
            ...(len != null ? { 'Content-Length': String(len) } : {}),
            ...extra,
        });

        const aggRaw = fs.readFileSync(AGGREGATED_BUNDLE_PATH);
        const draftCharRaw = fs.readFileSync(DRAFT_CHAR_PATH);
        const draftLoreRaw = fs.readFileSync(DRAFT_LORE_PATH);
        const skipOptsHeader = encodeOptionsHeader({ options: { skipUnsupportedEntries: true } });

        // ------------------------------------------------------------------
        // (a) Crash BEFORE 'committed' (partial hardlink exists in target dir)
        // ------------------------------------------------------------------
        {
            const dirs = mkUserRoot('case-a');
            const txDir = path.join(dirs.root, '.bridge-staging', 'tx-crash-pre-commit');
            fs.mkdirSync(txDir, { recursive: true });
            const partialBytes = Buffer.from('{"name":"PartialBook","entries":{}}', 'utf8');
            const stagedFile = path.join(txDir, 'staged-0.json');
            const finalFile = path.join(dirs.worlds, 'PartialBook.json');
            fs.writeFileSync(stagedFile, partialBytes);
            fs.linkSync(stagedFile, finalFile);
            const st = fs.lstatSync(stagedFile, { bigint: true });
            fs.writeFileSync(path.join(txDir, 'journal.json'), JSON.stringify({
                schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
                txId: 'crash-pre-commit',
                clientRequestId: 'req-pre-commit',
                createdAt: '2026-12-24T00:00:00.000Z',
                state: 'committing',
                files: [{
                    kind: 'worldbook',
                    id: 'PartialBook',
                    stagedRelPath: 'staged-0.json',
                    finalRelPath: 'worlds/PartialBook.json',
                    sha256: sha256Hex(partialBytes),
                    bytesLength: partialBytes.length,
                    stagedDev: String(st.dev),
                    stagedIno: String(st.ino),
                }],
            }));

            const rec = recoverBridgeStaging(dirs.root);
            assert.equal(rec.recovered, 1);
            assert.equal(rec.failed, 0);
            assert.deepEqual(rec.removedFiles, [finalFile]);
            assert.equal(fs.existsSync(finalFile), false);
            assert.equal(fs.existsSync(txDir), false);
        }

        // ------------------------------------------------------------------
        // (b) Crash AFTER 'committed' journal, BEFORE independent receipt persisted
        //     -> GET /receipt/:id MUST be strictly read-only (404, ZERO staging mutations!)
        //     -> Next locked write reconstructs identical receipt & cleans txDir
        //     -> Subsequent GET /receipt/:id returns 200 with exact same receiptId!
        // ------------------------------------------------------------------
        {
            const dirs = mkUserRoot('case-b');
            let crashAfterCommitted = true;
            let expectedReceiptId = null;
            const state = createBridgeState();
            const port = await mountForDirs(dirs, state, {
                onAfterCommittedJournal: ({ receiptId }) => {
                    if (crashAfterCommitted) {
                        crashAfterCommitted = false;
                        expectedReceiptId = receiptId;
                        throw new Error('Simulated crash after committed journal, before receipt write');
                    }
                },
            });

            const prev1 = await rawHttpRequest({
                port,
                urlPath: '/bridge/preview',
                headers: mkHeaders(port, draftCharRaw.length),
                body: draftCharRaw,
            });
            assert.equal(prev1.status, 200);

            const reqIdB = 'req-crash-after-committed';
            const body1 = JSON.stringify({
                schemaVersion: 1,
                token: prev1.json.token,
                clientRequestId: reqIdB,
                decisions: prev1.json.decisions,
                options: prev1.json.options,
            });
            const crashedRes = await rawHttpRequest({
                port,
                urlPath: '/bridge/commit',
                headers: mkHeaders(port, Buffer.byteLength(body1)),
                body: body1,
            });
            assert.equal(crashedRes.status, 500);
            assert.equal(crashedRes.json?.error?.code, 'receipt-persist-failed');
            assert.equal(crashedRes.json?.error?.details?.committed, true);
            assert.ok(expectedReceiptId);

            // Target file MUST remain intact & txDir MUST still exist
            assert.deepEqual(fs.readdirSync(dirs.characters), ['星夜巡礼者.png']);
            const txsBeforeGet = listLibraryFiles(dirs.root).stagingTxs;
            assert.equal(txsBeforeGet.length, 1);
            const receiptDisk = path.join(dirs.root, '.bridge-staging', 'receipts', `${sha256Hex(reqIdB)}.json`);
            assert.equal(fs.existsSync(receiptDisk), false);

            // GET /receipt/:id MUST be 100% read-only: returns 404 & does NOT mutate .bridge-staging!
            const getBeforeRecovery = await rawHttpRequest({
                port,
                method: 'GET',
                urlPath: `/bridge/receipt/${reqIdB}`,
                headers: mkHeaders(port, null),
            });
            assert.equal(getBeforeRecovery.status, 404);
            assert.deepEqual(listLibraryFiles(dirs.root).stagingTxs, txsBeforeGet);
            assert.equal(fs.existsSync(receiptDisk), false);

            // Trigger next locked write (a separate lorebook commit) -> recovery runs under lock!
            const prev2 = await rawHttpRequest({
                port,
                urlPath: '/bridge/preview',
                headers: mkHeaders(port, draftLoreRaw.length),
                body: draftLoreRaw,
            });
            assert.equal(prev2.status, 200);
            const body2 = JSON.stringify({
                schemaVersion: 1,
                token: prev2.json.token,
                clientRequestId: 'req-next-write-triggers-recovery',
                decisions: prev2.json.decisions,
                options: prev2.json.options,
            });
            const nextCommit = await rawHttpRequest({
                port,
                urlPath: '/bridge/commit',
                headers: mkHeaders(port, Buffer.byteLength(body2)),
                body: body2,
            });
            assert.equal(nextCommit.status, 200);
            assert.equal(listLibraryFiles(dirs.root).stagingTxs.length, 0);
            assert.equal(fs.existsSync(receiptDisk), true);

            // Now GET /receipt/:id returns 200 with exact same receiptId!
            const getAfterRecovery = await rawHttpRequest({
                port,
                method: 'GET',
                urlPath: `/bridge/receipt/${reqIdB}`,
                headers: mkHeaders(port, null),
            });
            assert.equal(getAfterRecovery.status, 200);
            assert.equal(getAfterRecovery.json.receiptId, expectedReceiptId);
            assert.equal(getAfterRecovery.json.importedCharacterId, '星夜巡礼者.png');
        }

        // ------------------------------------------------------------------
        // (c) Crash AFTER receipt persisted, BEFORE txDir cleanup
        //     -> Recovery sees identical receipt, cleans txDir, ZERO duplicate writes!
        // ------------------------------------------------------------------
        {
            const dirs = mkUserRoot('case-c');
            let crashAfterPersist = true;
            let expectedReceiptId = null;
            const state = createBridgeState();
            const port = await mountForDirs(dirs, state, {
                onAfterPersistReceipt: ({ receiptId }) => {
                    if (crashAfterPersist) {
                        crashAfterPersist = false;
                        expectedReceiptId = receiptId;
                        throw new Error('Simulated crash after receipt persisted, before txDir cleanup');
                    }
                },
            });

            const prev = await rawHttpRequest({
                port,
                urlPath: '/bridge/preview',
                headers: mkHeaders(port, draftCharRaw.length),
                body: draftCharRaw,
            });
            assert.equal(prev.status, 200);
            const reqIdC = 'req-crash-after-persist';
            const body = JSON.stringify({
                schemaVersion: 1,
                token: prev.json.token,
                clientRequestId: reqIdC,
                decisions: prev.json.decisions,
                options: prev.json.options,
            });
            const res = await rawHttpRequest({
                port,
                urlPath: '/bridge/commit',
                headers: mkHeaders(port, Buffer.byteLength(body)),
                body,
            });
            assert.equal(res.status, 500);
            assert.equal(res.json?.error?.code, 'post-commit-cleanup-failed');
            assert.equal(listLibraryFiles(dirs.root).stagingTxs.length, 1);

            const targetPath = path.join(dirs.characters, '星夜巡礼者.png');
            const targetInoBefore = fs.lstatSync(targetPath, { bigint: true }).ino;

            const rec = ensureBridgeRecovered(dirs.root, state);
            assert.equal(rec.recovered, 1);
            assert.equal(rec.failed, 0);
            assert.deepEqual(rec.reusedReceipts, [expectedReceiptId]);
            assert.deepEqual(rec.restoredReceipts, []);
            assert.equal(listLibraryFiles(dirs.root).stagingTxs.length, 0);
            assert.equal(fs.lstatSync(targetPath, { bigint: true }).ino, targetInoBefore);

            const getRes = await rawHttpRequest({
                port,
                method: 'GET',
                urlPath: `/bridge/receipt/${reqIdC}`,
                headers: mkHeaders(port, null),
            });
            assert.equal(getRes.status, 200);
            assert.equal(getRes.json.receiptId, expectedReceiptId);
        }

        // ------------------------------------------------------------------
        // (d) persistReceipt failure AFTER 'committed'
        //     -> Target files NEVER rolled back, txDir retained, retry succeeds with identical receipt!
        // (e) Second startup / re-run recovery -> idempotent, zero misdeletions!
        // ------------------------------------------------------------------
        {
            const dirs = mkUserRoot('case-d-e');
            let failPersistOnce = true;
            let expectedReceiptId = null;
            const state1 = createBridgeState();
            const port1 = await mountForDirs(dirs, state1, {
                onBeforePersistReceipt: ({ receiptId }) => {
                    if (failPersistOnce) {
                        failPersistOnce = false;
                        expectedReceiptId = receiptId;
                        throw new Error('Simulated ENOSPC during persistReceipt');
                    }
                },
            });

            const prev = await rawHttpRequest({
                port: port1,
                urlPath: '/bridge/preview',
                headers: mkHeaders(port1, aggRaw.length, { 'X-Bridge-Options': skipOptsHeader }),
                body: aggRaw,
            });
            assert.equal(prev.status, 200);

            const reqIdD = 'req-persist-fail-after-commit';
            const body = JSON.stringify({
                schemaVersion: 1,
                token: prev.json.token,
                clientRequestId: reqIdD,
                decisions: prev.json.decisions,
                options: prev.json.options,
            });
            const failRes = await rawHttpRequest({
                port: port1,
                urlPath: '/bridge/commit',
                headers: mkHeaders(port1, Buffer.byteLength(body)),
                body,
            });
            assert.equal(failRes.status, 500);
            assert.equal(failRes.json?.error?.code, 'receipt-persist-failed');
            assert.equal(failRes.json?.error?.details?.committed, true);
            assert.equal(failRes.json?.error?.details?.receiptId, expectedReceiptId);

            // All 3 committed target files MUST remain intact (NEVER rolled back!) & txDir retained!
            const charFile = path.join(dirs.characters, 'Astra V3 Card.png');
            const world1 = path.join(dirs.worlds, 'Orbital Codex.json');
            const world2 = path.join(dirs.worlds, 'External Star Atlas.json');
            assert.equal(fs.existsSync(charFile), true);
            assert.equal(fs.existsSync(world1), true);
            assert.equal(fs.existsSync(world2), true);
            assert.equal(listLibraryFiles(dirs.root).stagingTxs.length, 1);

            const inosBefore = {
                char: fs.lstatSync(charFile, { bigint: true }).ino,
                w1: fs.lstatSync(world1, { bigint: true }).ino,
                w2: fs.lstatSync(world2, { bigint: true }).ino,
            };

            // Retry exact same POST /commit (fault cleared) -> recovers committed tx, persists receipt, returns exact same receiptId!
            const retryRes = await rawHttpRequest({
                port: port1,
                urlPath: '/bridge/commit',
                headers: mkHeaders(port1, Buffer.byteLength(body)),
                body,
            });
            assert.equal(retryRes.status, 200);
            assert.equal(retryRes.json.receiptId, expectedReceiptId);
            assert.equal(listLibraryFiles(dirs.root).stagingTxs.length, 0);

            // Target files were NOT rewritten or misdeleted
            assert.equal(fs.lstatSync(charFile, { bigint: true }).ino, inosBefore.char);
            assert.equal(fs.lstatSync(world1, { bigint: true }).ino, inosBefore.w1);
            assert.equal(fs.lstatSync(world2, { bigint: true }).ino, inosBefore.w2);

            // (e) Second startup / re-run recovery -> idempotent, zero misdeletions!
            const state2 = createBridgeState();
            const recAgain = ensureBridgeRecovered(dirs.root, state2);
            assert.equal(recAgain.recovered, 0);
            assert.equal(recAgain.failed, 0);
            assert.deepEqual(recAgain.removedFiles, []);
            assert.equal(fs.lstatSync(charFile, { bigint: true }).ino, inosBefore.char);
            assert.equal(fs.lstatSync(world1, { bigint: true }).ino, inosBefore.w1);
            assert.equal(fs.lstatSync(world2, { bigint: true }).ino, inosBefore.w2);

            const port2 = await mountForDirs(dirs, state2);
            const getAfterSecondStartup = await rawHttpRequest({
                port: port2,
                method: 'GET',
                urlPath: `/bridge/receipt/${reqIdD}`,
                headers: mkHeaders(port2, null),
            });
            assert.equal(getAfterSecondStartup.status, 200);
            assert.deepEqual(getAfterSecondStartup.json, retryRes.json);
        }
    });

    test('RB3: host.withUserDataChange drains and purges only the reset user bridgeState while leaving other users intact', async t => {
        const makeUserDirs = label => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), `st-bridge-rb3-${label}-`));
            const characters = path.join(root, 'characters');
            const worlds = path.join(root, 'worlds');
            fs.mkdirSync(characters, { recursive: true });
            fs.mkdirSync(worlds, { recursive: true });
            t.after(() => fs.rmSync(root, { recursive: true, force: true }));
            return { root, characters, worlds };
        };

        const userADirs = makeUserDirs('user-a');
        const userBDirs = makeUserDirs('user-b');

        const host = createConversationHost({ csrfEnabled: true });
        t.after(() => host.close());

        const app = express();
        app.use((req, _res, next) => {
            const who = String(req.headers['x-test-user'] || 'alice');
            if (who === 'bob') {
                req.user = { profile: { handle: 'bob' }, directories: userBDirs };
                req.session = { handle: 'bob', csrfToken: 'csrf-bob-rb3' };
            } else {
                req.user = { profile: { handle: 'alice' }, directories: userADirs };
                req.session = { handle: 'alice', csrfToken: 'csrf-alice-rb3' };
            }
            next();
        });
        app.use('/api/conversation/v1', host.middleware);

        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => server.close(resolve)));
        const port = server.address().port;

        const callBridge = ({ user, method = 'POST', urlPath, body = null }) => rawHttpRequest({
            port,
            method,
            urlPath: `/api/conversation/v1/workspace/writing/bridge${urlPath}`,
            headers: {
                'Host': `127.0.0.1:${port}`,
                'Origin': `http://127.0.0.1:${port}`,
                'Sec-Fetch-Site': 'same-origin',
                'X-Test-User': user,
                ...(body !== null
                    ? {
                        'Content-Type': 'application/json',
                        'Content-Length': String(Buffer.byteLength(body)),
                    }
                    : {}),
            },
            body,
        });

        const makeLoreRaw = name => Buffer.from(JSON.stringify({
            schema: BRIDGE_SCHEMA,
            schemaVersion: BRIDGE_SCHEMA_VERSION,
            exportedAt: '2026-12-24T00:00:00.000Z',
            producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
            bundleKind: 'lorebook',
            linkedLorebooks: [{
                id: `book-${name.toLowerCase()}`,
                name,
                scan_depth: 4,
                token_budget: 2048,
                recursive_scanning: false,
                entries: [{
                    id: 0,
                    comment: `${name} entry`,
                    keys: ['beacon'],
                    secondary_keys: [],
                    content: `Content for ${name}`,
                    enabled: true,
                    constant: false,
                    selective: false,
                    selective_logic: 0,
                    insertion_order: 100,
                    position: 1,
                    case_sensitive: false,
                    match_whole_words: false,
                    use_regex: false,
                    delay: 0,
                    sticky: 0,
                    cooldown: 0,
                    group: '',
                    probability: 100,
                    use_probability: false,
                    exclude_recursion: false,
                    prevent_recursion: false,
                }],
            }],
        }), 'utf8');

        // 1) User A imports bundle 1 (gets receiptIdA & clientRequestIdA) and previews bundle 2 (unused tokenA2)
        const prevA1 = await callBridge({ user: 'alice', urlPath: '/preview', body: makeLoreRaw('AliceBookOne') });
        assert.equal(prevA1.status, 200);
        const clientRequestIdA = 'rb3-user-a-req-1';
        const commitA1Body = JSON.stringify({
            schemaVersion: 1,
            token: prevA1.json.token,
            clientRequestId: clientRequestIdA,
            decisions: prevA1.json.decisions,
            options: prevA1.json.options,
        });
        const commitA1 = await callBridge({ user: 'alice', urlPath: '/commit', body: commitA1Body });
        assert.equal(commitA1.status, 200);
        const receiptIdA = commitA1.json.receiptId;
        assert.ok(receiptIdA);

        const prevA2 = await callBridge({ user: 'alice', urlPath: '/preview', body: makeLoreRaw('AliceBookTwo') });
        assert.equal(prevA2.status, 200);
        const tokenA2 = prevA2.json.token;

        // 2) User B imports bundle 1 (gets receiptIdB & clientRequestIdB) and previews bundle 2 (unused tokenB2)
        const prevB1 = await callBridge({ user: 'bob', urlPath: '/preview', body: makeLoreRaw('BobBookOne') });
        assert.equal(prevB1.status, 200);
        const clientRequestIdB = 'rb3-user-b-req-1';
        const commitB1 = await callBridge({
            user: 'bob',
            urlPath: '/commit',
            body: JSON.stringify({
                schemaVersion: 1,
                token: prevB1.json.token,
                clientRequestId: clientRequestIdB,
                decisions: prevB1.json.decisions,
                options: prevB1.json.options,
            }),
        });
        assert.equal(commitB1.status, 200);
        const receiptIdB = commitB1.json.receiptId;
        assert.ok(receiptIdB);

        const prevB2 = await callBridge({ user: 'bob', urlPath: '/preview', body: makeLoreRaw('BobBookTwo') });
        assert.equal(prevB2.status, 200);
        const tokenB2 = prevB2.json.token;

        // 3) Reset User A's account data directory via host.withUserDataChange (like users-private reset)
        await host.withUserDataChange(userADirs.root, () => {
            fs.rmSync(userADirs.root, { recursive: true, force: true });
            fs.mkdirSync(userADirs.characters, { recursive: true });
            fs.mkdirSync(userADirs.worlds, { recursive: true });
        });

        // 4) Assert User A's in-memory receipts & tokens were completely purged!
        const getA = await callBridge({
            user: 'alice',
            method: 'GET',
            urlPath: `/receipt/${clientRequestIdA}`,
        });
        assert.equal(getA.status, 404);
        assert.equal(getA.json?.error?.code, 'receipt-not-found');

        const replayA1 = await callBridge({ user: 'alice', urlPath: '/commit', body: commitA1Body });
        assert.equal(replayA1.status, 409);
        assert.equal(replayA1.json?.error?.code, 'bridge-token-invalid');

        const commitA2 = await callBridge({
            user: 'alice',
            urlPath: '/commit',
            body: JSON.stringify({
                schemaVersion: 1,
                token: tokenA2,
                clientRequestId: 'rb3-user-a-req-2',
                decisions: prevA2.json.decisions,
                options: prevA2.json.options,
            }),
        });
        assert.equal(commitA2.status, 409);
        assert.equal(commitA2.json?.error?.code, 'bridge-token-invalid');

        // 5) Assert User B is 100% unaffected!
        const getB = await callBridge({
            user: 'bob',
            method: 'GET',
            urlPath: `/receipt/${clientRequestIdB}`,
        });
        assert.equal(getB.status, 200);
        assert.equal(getB.json?.receiptId, receiptIdB);

        const commitB2 = await callBridge({
            user: 'bob',
            urlPath: '/commit',
            body: JSON.stringify({
                schemaVersion: 1,
                token: tokenB2,
                clientRequestId: 'rb3-user-b-req-2',
                decisions: prevB2.json.decisions,
                options: prevB2.json.options,
            }),
        });
        assert.equal(commitB2.status, 200);
        assert.deepEqual(commitB2.json?.importedWorldbookIds, ['BobBookTwo']);
    });

    test('RB3-A: host.withUserDataChange during partial /commit upload drains active request and returns 503 workspace-changing without mutating replacement workspace', async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-rb3-partial-reset-'));
        const characters = path.join(root, 'characters');
        const worlds = path.join(root, 'worlds');
        fs.mkdirSync(characters, { recursive: true });
        fs.mkdirSync(worlds, { recursive: true });
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const userDirs = { root, characters, worlds };

        const host = createConversationHost({ csrfEnabled: true });
        t.after(() => host.close());

        let partialChunkSeenResolve = null;
        const partialChunkSeen = new Promise(resolve => { partialChunkSeenResolve = resolve; });

        const app = express();
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'alice' }, directories: userDirs };
            req.session = { handle: 'alice', csrfToken: 'csrf-alice-partial-reset' };
            if (req.method === 'POST' && req.path.endsWith('/commit')) {
                req.once('data', () => partialChunkSeenResolve?.());
            }
            next();
        });
        app.use('/api/conversation/v1', host.middleware);

        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => server.close(resolve)));
        const port = server.address().port;

        const loreRaw = Buffer.from(JSON.stringify({
            schema: BRIDGE_SCHEMA,
            schemaVersion: BRIDGE_SCHEMA_VERSION,
            exportedAt: '2026-12-24T00:00:00.000Z',
            producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
            bundleKind: 'lorebook',
            linkedLorebooks: [{
                id: 'book-partial-reset',
                name: 'PartialResetBook',
                scan_depth: 4,
                token_budget: 2048,
                recursive_scanning: false,
                entries: [{
                    id: 0,
                    comment: 'entry',
                    keys: ['beacon'],
                    secondary_keys: [],
                    content: 'Partial reset test content',
                    enabled: true,
                    constant: false,
                    selective: false,
                    selective_logic: 0,
                    insertion_order: 100,
                    position: 1,
                    case_sensitive: false,
                    match_whole_words: false,
                    use_regex: false,
                    delay: 0,
                    sticky: 0,
                    cooldown: 0,
                    group: '',
                    probability: 100,
                    use_probability: false,
                    exclude_recursion: false,
                    prevent_recursion: false,
                }],
            }],
        }), 'utf8');

        // 1) Obtain a valid preview token
        const prev = await rawHttpRequest({
            port,
            method: 'POST',
            urlPath: `${BRIDGE_BASE}/preview`,
            headers: {
                'Host': `127.0.0.1:${port}`,
                'Origin': `http://127.0.0.1:${port}`,
                'Sec-Fetch-Site': 'same-origin',
                'Content-Type': 'application/json',
                'Content-Length': String(loreRaw.length),
            },
            body: loreRaw,
        });
        assert.equal(prev.status, 200);

        const commitBodyStr = JSON.stringify({
            schemaVersion: 1,
            token: prev.json.token,
            clientRequestId: 'rb3-partial-reset-req',
            decisions: prev.json.decisions,
            options: prev.json.options,
        });
        const commitBodyBuf = Buffer.from(commitBodyStr, 'utf8');
        const splitIdx = Math.floor(commitBodyBuf.length / 2);
        const firstHalf = commitBodyBuf.subarray(0, splitIdx);
        const secondHalf = commitBodyBuf.subarray(splitIdx);

        // 2) Start POST /commit with ONLY the first half of the JSON body, keeping socket open
        let commitResResolve;
        let commitResReject;
        const commitResPromise = new Promise((resolve, reject) => {
            commitResResolve = resolve;
            commitResReject = reject;
        });
        const partialReq = http.request({
            hostname: '127.0.0.1',
            port,
            method: 'POST',
            path: `${BRIDGE_BASE}/commit`,
            headers: {
                'Host': `127.0.0.1:${port}`,
                'Origin': `http://127.0.0.1:${port}`,
                'Sec-Fetch-Site': 'same-origin',
                'Content-Type': 'application/json',
                'Content-Length': String(commitBodyBuf.length),
            },
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* non-JSON */ }
                commitResResolve({ status: res.statusCode || 0, text, json });
            });
        });
        partialReq.on('error', commitResReject);
        partialReq.write(firstHalf);

        // Wait deterministically until express.json() has received the first half and is waiting for the rest
        await partialChunkSeen;

        // 3) Start host.withUserDataChange while the partial /commit upload is still open
        let resetStarted = false;
        let resetDone = false;
        const resetPromise = host.withUserDataChange(userDirs.root, () => {
            resetStarted = true;
            fs.rmSync(userDirs.root, { recursive: true, force: true });
            fs.mkdirSync(userDirs.characters, { recursive: true });
            fs.mkdirSync(userDirs.worlds, { recursive: true });
        }).then(() => {
            resetDone = true;
        });

        // Give event loop a chance to run; reset MUST wait for the active partial upload to drain!
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(resetStarted, false, 'withUserDataChange must wait for active partial /commit upload to drain before mutating disk');
        assert.equal(resetDone, false, 'withUserDataChange must not complete while partial /commit upload is open');

        // 4) Send remaining half of JSON body -> post-parser gate must immediately return 503 workspace-changing
        partialReq.end(secondHalf);
        const commitRes = await commitResPromise;
        assert.equal(commitRes.status, 503);
        assert.equal(commitRes.json?.error?.code, 'workspace-changing');

        // 5) Now withUserDataChange must finish cleanly
        await resetPromise;
        assert.equal(resetStarted, true);
        assert.equal(resetDone, true);

        // Replacement workspace must have ZERO imported files and ZERO .bridge-staging directory
        assert.deepEqual(fs.readdirSync(userDirs.characters), []);
        assert.deepEqual(fs.readdirSync(userDirs.worlds), []);
        assert.equal(fs.existsSync(path.join(userDirs.root, '.bridge-staging')), false);
    });

    test('RB3-B: host.close() and closeBridgeState during partial /commit upload drain cleanly, return 503 shutting-down, and clear rootGenerations', async t => {
        const makeFixture = label => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), `st-bridge-rb3-partial-close-${label}-`));
            const characters = path.join(root, 'characters');
            const worlds = path.join(root, 'worlds');
            fs.mkdirSync(characters, { recursive: true });
            fs.mkdirSync(worlds, { recursive: true });
            t.after(() => fs.rmSync(root, { recursive: true, force: true }));
            return { root, characters, worlds };
        };

        const loreRaw = Buffer.from(JSON.stringify({
            schema: BRIDGE_SCHEMA,
            schemaVersion: BRIDGE_SCHEMA_VERSION,
            exportedAt: '2026-12-24T00:00:00.000Z',
            producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
            bundleKind: 'lorebook',
            linkedLorebooks: [{
                id: 'book-partial-close',
                name: 'PartialCloseBook',
                scan_depth: 4,
                token_budget: 2048,
                recursive_scanning: false,
                entries: [{
                    id: 0,
                    comment: 'entry',
                    keys: ['beacon'],
                    secondary_keys: [],
                    content: 'Partial close test content',
                    enabled: true,
                    constant: false,
                    selective: false,
                    selective_logic: 0,
                    insertion_order: 100,
                    position: 1,
                    case_sensitive: false,
                    match_whole_words: false,
                    use_regex: false,
                    delay: 0,
                    sticky: 0,
                    cooldown: 0,
                    group: '',
                    probability: 100,
                    use_probability: false,
                    exclude_recursion: false,
                    prevent_recursion: false,
                }],
            }],
        }), 'utf8');

        // Part 1: Direct bridgeState verification (asserting rootGenerations.size === 0 & recoveredRoots.size === 0)
        {
            const userDirs = makeFixture('state');
            const bridgeState = createBridgeState();
            let partialChunkSeenResolve = null;
            const partialChunkSeen = new Promise(resolve => { partialChunkSeenResolve = resolve; });

            const app = express();
            app.use((req, _res, next) => {
                req.user = { profile: { handle: 'alice' }, directories: userDirs };
                req.session = { handle: 'alice', csrfToken: 'csrf-partial-close-state' };
                if (req.method === 'POST' && req.path.endsWith('/commit')) {
                    req.once('data', () => partialChunkSeenResolve?.());
                }
                next();
            });
            app.use('/bridge', createBridgeRouter(null, { csrfEnabled: true, bridgeState }));

            const server = http.createServer(app);
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            t.after(() => new Promise(resolve => server.close(resolve)));
            const port = server.address().port;

            const prev = await rawHttpRequest({
                port,
                method: 'POST',
                urlPath: '/bridge/preview',
                headers: {
                    'Host': `127.0.0.1:${port}`,
                    'Origin': `http://127.0.0.1:${port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    'Content-Length': String(loreRaw.length),
                },
                body: loreRaw,
            });
            assert.equal(prev.status, 200);

            const commitBodyBuf = Buffer.from(JSON.stringify({
                schemaVersion: 1,
                token: prev.json.token,
                clientRequestId: 'rb3-partial-close-state-req',
                decisions: prev.json.decisions,
                options: prev.json.options,
            }), 'utf8');
            const splitIdx = Math.floor(commitBodyBuf.length / 2);

            let commitResResolve;
            let commitResReject;
            const commitResPromise = new Promise((resolve, reject) => {
                commitResResolve = resolve;
                commitResReject = reject;
            });
            const partialReq = http.request({
                hostname: '127.0.0.1',
                port,
                method: 'POST',
                path: '/bridge/commit',
                headers: {
                    'Host': `127.0.0.1:${port}`,
                    'Origin': `http://127.0.0.1:${port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    'Content-Length': String(commitBodyBuf.length),
                },
            }, res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try { json = JSON.parse(text); } catch { /* non-JSON */ }
                    commitResResolve({ status: res.statusCode || 0, text, json });
                });
            });
            partialReq.on('error', commitResReject);
            partialReq.write(commitBodyBuf.subarray(0, splitIdx));
            await partialChunkSeen;

            let closeDone = false;
            const closePromise = closeBridgeState(bridgeState).then(() => { closeDone = true; });
            await new Promise(resolve => setTimeout(resolve, 30));
            assert.equal(closeDone, false, 'closeBridgeState must wait while partial /commit upload is open');

            partialReq.end(commitBodyBuf.subarray(splitIdx));
            const commitRes = await commitResPromise;
            assert.equal(commitRes.status, 503);
            assert.equal(commitRes.json?.error?.code, 'shutting-down');

            await closePromise;
            assert.equal(closeDone, true);
            assert.equal(bridgeState.closed, true);
            assert.equal(bridgeState.activeRequests.size, 0);
            assert.equal(bridgeState.recoveredRoots.size, 0);
            assert.equal(bridgeState.rootGenerations.size, 0);
            assert.deepEqual(fs.readdirSync(userDirs.worlds), []);
            assert.equal(fs.existsSync(path.join(userDirs.root, '.bridge-staging')), false);
        }

        // Part 2: Full host.close() integration during partial /commit upload
        {
            const userDirs = makeFixture('host');
            const host = createConversationHost({ csrfEnabled: true });
            let partialChunkSeenResolve = null;
            const partialChunkSeen = new Promise(resolve => { partialChunkSeenResolve = resolve; });

            const app = express();
            app.use((req, _res, next) => {
                req.user = { profile: { handle: 'alice' }, directories: userDirs };
                req.session = { handle: 'alice', csrfToken: 'csrf-partial-close-host' };
                if (req.method === 'POST' && req.path.endsWith('/commit')) {
                    req.once('data', () => partialChunkSeenResolve?.());
                }
                next();
            });
            app.use('/api/conversation/v1', host.middleware);

            const server = http.createServer(app);
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            t.after(() => new Promise(resolve => server.close(resolve)));
            const port = server.address().port;

            const prev = await rawHttpRequest({
                port,
                method: 'POST',
                urlPath: `${BRIDGE_BASE}/preview`,
                headers: {
                    'Host': `127.0.0.1:${port}`,
                    'Origin': `http://127.0.0.1:${port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    'Content-Length': String(loreRaw.length),
                },
                body: loreRaw,
            });
            assert.equal(prev.status, 200);

            const commitBodyBuf = Buffer.from(JSON.stringify({
                schemaVersion: 1,
                token: prev.json.token,
                clientRequestId: 'rb3-partial-close-host-req',
                decisions: prev.json.decisions,
                options: prev.json.options,
            }), 'utf8');
            const splitIdx = Math.floor(commitBodyBuf.length / 2);

            let commitResResolve;
            let commitResReject;
            const commitResPromise = new Promise((resolve, reject) => {
                commitResResolve = resolve;
                commitResReject = reject;
            });
            const partialReq = http.request({
                hostname: '127.0.0.1',
                port,
                method: 'POST',
                path: `${BRIDGE_BASE}/commit`,
                headers: {
                    'Host': `127.0.0.1:${port}`,
                    'Origin': `http://127.0.0.1:${port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    'Content-Length': String(commitBodyBuf.length),
                },
            }, res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try { json = JSON.parse(text); } catch { /* non-JSON */ }
                    commitResResolve({ status: res.statusCode || 0, text, json });
                });
            });
            partialReq.on('error', commitResReject);
            partialReq.write(commitBodyBuf.subarray(0, splitIdx));
            await partialChunkSeen;

            let closeDone = false;
            const closePromise = host.close().then(() => { closeDone = true; });
            await new Promise(resolve => setTimeout(resolve, 30));
            assert.equal(closeDone, false, 'host.close() must wait while partial /commit upload is open');

            partialReq.end(commitBodyBuf.subarray(splitIdx));
            const commitRes = await commitResPromise;
            assert.equal(commitRes.status, 503);
            assert.equal(commitRes.json?.error?.code, 'shutting-down');

            await closePromise;
            assert.equal(closeDone, true);
            assert.deepEqual(fs.readdirSync(userDirs.worlds), []);
            assert.equal(fs.existsSync(path.join(userDirs.root, '.bridge-staging')), false);
        }
    });

    test('NB1: recoverBridgeStaging distinguishes journal filesystem read error from JSON parse error', t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-nb1-journal-'));
        const staging = path.join(root, '.bridge-staging');
        const txSyntax = path.join(staging, 'tx-syntax-err');
        const txIo = path.join(staging, 'tx-io-err');
        fs.mkdirSync(txSyntax, { recursive: true });
        fs.mkdirSync(txIo, { recursive: true });
        const ioJournalPath = path.join(txIo, 'journal.json');
        fs.writeFileSync(path.join(txSyntax, 'journal.json'), '{malformed-json', 'utf8');
        fs.writeFileSync(ioJournalPath, '{"valid":true}', 'utf8');
        t.after(() => {
            try { fs.chmodSync(ioJournalPath, 0o600); } catch { /* ignore */ }
            fs.rmSync(root, { recursive: true, force: true });
        });

        const isNonRoot = typeof process.getuid === 'function' && process.getuid() !== 0;
        if (isNonRoot) {
            fs.chmodSync(ioJournalPath, 0o000);
        }

        const result = recoverBridgeStaging(root);
        assert.ok(result.retainedTxDirs.some(r => r.txName === 'tx-syntax-err' && r.reason === 'corrupt-journal'));
        if (isNonRoot) {
            assert.equal(result.failed, 1);
            assert.ok(result.retainedTxDirs.some(r => r.txName === 'tx-io-err' && r.reason === 'journal-read-failed'));
        }
    });
});
