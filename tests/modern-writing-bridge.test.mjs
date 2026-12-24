import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { Buffer } from 'node:buffer';

import express from 'express';
import extractPngChunks from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';

import encodePng from '../src/png/encode.js';
import { read as readCard } from '../src/character-card-parser.js';
import {
    BRIDGE_JOURNAL_SCHEMA_VERSION,
    BRIDGE_SCHEMA,
    BRIDGE_SCHEMA_VERSION,
    BridgeError,
    MAX_BRIDGE_BYTES,
    buildPlaceholderAvatarPng,
    computeSessionBinding,
    createBridgeRouter,
    createBridgeState,
    embedCharacterCardPng,
    ensureBridgeRecovered,
    isSafeReceiptId,
    normalizeCollisionKey,
    parseBridgeOptionsHeader,
    parseStrictJson,
    planBridgeImport,
    recoverBridgeStaging,
    sanitizeBridgeName,
    validateAndCleanAvatar,
    validateBridgeBundle,
    validateSanitizedReceiptRecord,
} from '../src/conversation/workspace/bridge.js';

const DEFAULT_WAVE3_MANIFEST_PATH = '/tmp/wave3-bridge-contract/manifest.json';

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTempUserDirs(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-l0-'));
    const characters = path.join(root, 'characters');
    const worlds = path.join(root, 'worlds');
    fs.mkdirSync(characters, { recursive: true });
    fs.mkdirSync(worlds, { recursive: true });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, characters, worlds };
}

function makeValidPngWithExtraChunks(extraChunks = []) {
    const base = buildPlaceholderAvatarPng();
    const chunks = extractPngChunks(new Uint8Array(base));
    chunks.splice(-1, 0, ...extraChunks);
    return Buffer.from(encodePng(chunks));
}

function resolveContractSuite() {
    const envManifest = process.env.BRIDGE_CONTRACT_MANIFEST?.trim();
    const envDir = process.env.BRIDGE_CONTRACT_DIR?.trim();
    if (envManifest) {
        const manifestPath = path.resolve(envManifest);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        return { dir: path.dirname(manifestPath), manifestPath, manifest, synthetic: false, cleanup: () => {} };
    }
    if (envDir) {
        const dir = path.resolve(envDir);
        const manifestPath = path.join(dir, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        return { dir, manifestPath, manifest, synthetic: false, cleanup: () => {} };
    }
    if (fs.existsSync(DEFAULT_WAVE3_MANIFEST_PATH)) {
        const manifest = JSON.parse(fs.readFileSync(DEFAULT_WAVE3_MANIFEST_PATH, 'utf8'));
        return {
            dir: path.dirname(DEFAULT_WAVE3_MANIFEST_PATH),
            manifestPath: DEFAULT_WAVE3_MANIFEST_PATH,
            manifest,
            synthetic: false,
            cleanup: () => {},
        };
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-contract-synth-'));
    const cleanPng = buildPlaceholderAvatarPng();
    const textChunkPng = makeValidPngWithExtraChunks([PNGtext.encode('Comment', 'forbidden-metadata')]);

    const mkContractEntry = overrides => ({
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
                                mkContractEntry({
                                    id: 0,
                                    comment: 'Default pos 1',
                                    keys: ['archive'],
                                    content: 'Default position 1 entry.',
                                    position: 1,
                                }),
                                mkContractEntry({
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
                                mkContractEntry({
                                    id: 2,
                                    comment: 'Prefix pos 0',
                                    keys: ['observatory'],
                                    content: 'Observatory prefix entry.',
                                    position: 0,
                                }),
                                mkContractEntry({
                                    id: 3,
                                    comment: 'Unsupported before AN',
                                    keys: ['before-an'],
                                    content: 'Blocked before author note.',
                                    position: 2,
                                }),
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
                            mkContractEntry({
                                id: 0,
                                comment: 'Star nursery',
                                keys: ['Orion_42'],
                                content: 'Star nursery sector.',
                                position: 1,
                            }),
                            mkContractEntry({
                                id: 1,
                                comment: 'Unsupported after AN',
                                keys: ['after-an'],
                                content: 'Blocked after author note.',
                                position: 3,
                            }),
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
                            mkContractEntry({ id: 0, comment: '星港', keys: ['星港'], content: '星港是外环枢纽。', position: 1 }),
                            mkContractEntry({ id: 1, comment: '航标', keys: ['航标'], content: '航标以脉冲计时。', position: 1 }),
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
                            mkContractEntry({ id: 0, comment: 'Active', keys: ['ledger'], content: 'Ledger record.', position: 1 }),
                            mkContractEntry({ id: 1, comment: 'After AN', keys: ['after'], content: 'Blocked entry.', position: 3 }),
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
                    {
                        id: 'conflict-1',
                        name: 'ConflictBook',
                        scan_depth: 4,
                        recursive_scanning: false,
                        entries: [
                            mkContractEntry({ id: 0, position: 0, extensions: { position: 1 } }),
                        ],
                    },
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
                character: {
                    spec: 'chara_card_v2',
                    spec_version: '2.0',
                    data: { name: 'Mismatch', description: '', personality: '', scenario: '', first_mes: '', mes_example: '', extensions: {} },
                },
                linkedLorebooks: [
                    { id: 'extra', name: 'Unexpected', entries: [mkContractEntry()] },
                ],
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
                avatar: {
                    mimeType: 'image/png',
                    encoding: 'base64',
                    width: 48,
                    height: 48,
                    byteLength: textChunkPng.length,
                    data: textChunkPng.toString('base64'),
                },
                character: {
                    spec: 'chara_card_v2',
                    spec_version: '2.0',
                    data: { name: 'BadAvatar', description: '', personality: '', scenario: '', first_mes: '', mes_example: '', extensions: {} },
                },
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
                avatar: {
                    mimeType: 'image/png',
                    encoding: 'base64',
                    width: 48,
                    height: 48,
                    byteLength: 9_000_000,
                    data: cleanPng.toString('base64'),
                },
                character: {
                    spec: 'chara_card_v2',
                    spec_version: '2.0',
                    data: { name: 'OversizeAvatar', description: '', personality: '', scenario: '', first_mes: '', mes_example: '', extensions: {} },
                },
                linkedLorebooks: [],
            }),
        },
    ];

    const files = [];
    for (const item of fixturePayloads) {
        const buf = Buffer.from(item.raw, 'utf8');
        fs.writeFileSync(path.join(dir, item.name), buf);
        files.push({
            name: item.name,
            expectedValid: item.expectedValid,
            bytes: buf.length,
            sha256: sha256(buf),
        });
    }
    const manifest = {
        schema: BRIDGE_SCHEMA,
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        synthetic: true,
        files,
    };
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

function makeMinimalCharacterBundle(overrides = {}) {
    return {
        schema: BRIDGE_SCHEMA,
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        exportedAt: '2026-12-24T00:00:00.000Z',
        producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
        bundleKind: 'character',
        character: {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Lyra',
                description: 'Starlight archivist',
                personality: 'Calm',
                scenario: 'Observatory',
                first_mes: 'Hello.',
                mes_example: '',
                creator_notes: '',
                system_prompt: '',
                post_history_instructions: '',
                creator: 'unit-test',
                character_version: '1.0',
                alternate_greetings: [],
                tags: ['scifi'],
                extensions: {},
            },
        },
        linkedLorebooks: [],
        ...overrides,
    };
}

function makeMinimalLorebookBundle(entries = [], overrides = {}) {
    return {
        schema: BRIDGE_SCHEMA,
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        exportedAt: '2026-12-24T00:00:00.000Z',
        producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
        bundleKind: 'lorebook',
        linkedLorebooks: [
            {
                id: 'book-1',
                name: 'Chronicle',
                scan_depth: 4,
                token_budget: 2048,
                recursive_scanning: false,
                entries,
            },
        ],
        ...overrides,
    };
}

function makeEntry(overrides = {}) {
    return {
        id: 0,
        comment: 'Entry',
        keys: ['lantern'],
        secondary_keys: [],
        content: 'The lantern glows.',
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
    };
}

// ============================================================================
// 1. Contract Manifest Byte-Level Verification (4+ & 6-) — Env / Wave3 / Synthetic
// ============================================================================

describe('Hentai-Park contract manifest verification (env / wave3 / synthetic fallback)', () => {
    const contractSuite = resolveContractSuite();
    const MANIFEST_DIR = contractSuite.dir;
    const manifest = contractSuite.manifest;

    after(() => {
        contractSuite.cleanup();
    });

    test('manifest contains 10 files (4 positive, 6 negative) matching exact bytes and sha256', () => {
        assert.equal(manifest.schema, BRIDGE_SCHEMA);
        assert.equal(manifest.schemaVersion, BRIDGE_SCHEMA_VERSION);
        assert.equal(manifest.files.length, 10);
        const pos = manifest.files.filter(f => f.expectedValid);
        const neg = manifest.files.filter(f => !f.expectedValid);
        assert.equal(pos.length, 4);
        assert.equal(neg.length, 6);

        for (const item of manifest.files) {
            const raw = fs.readFileSync(path.join(MANIFEST_DIR, item.name));
            assert.equal(raw.length, item.bytes, `${item.name} byte length mismatch`);
            assert.equal(sha256(raw), item.sha256, `${item.name} sha256 mismatch`);
        }
    });

    test('all 4 positive contract samples pass validateBridgeBundle with expected structure', () => {
        const expectedNegCodes = new Set();
        assert.equal(expectedNegCodes.size, 0);

        const aggRaw = fs.readFileSync(path.join(MANIFEST_DIR, 'aggregated-v3-with-book.hp-tavern.json'));
        const agg = validateBridgeBundle(aggRaw);
        assert.equal(agg.valid, true);
        assert.equal(agg.bundleKind, 'character-with-books');
        assert.equal(agg.character.spec, 'chara_card_v3');
        assert.equal(agg.character.sanitizedName, 'Astra V3 Card');
        assert.equal(agg.character.hasAvatar, true);
        assert.equal(agg.character.avatar.width, 48);
        assert.equal(agg.character.avatar.height, 48);
        assert.equal(agg.books.length, 2);
        assert.equal(agg.books[0].source, 'embedded');
        assert.equal(agg.books[0].sanitizedName, 'Orbital Codex');
        assert.equal(agg.books[1].source, 'linked');
        assert.equal(agg.books[1].sanitizedName, 'External Star Atlas');
        assert.equal(agg.blockedEntries.length, 2);
        assert.deepEqual(agg.blockedEntries.map(b => b.codes), [['position_before_an'], ['position_after_an']]);
        assert.equal(agg.hasUnresolvedBlocked, true);
        assert.equal(agg.recommendedWorkOptions.useWritingTiming, true);
        assert.equal(agg.recommendedWorkOptions.useWritingWorldInfo, true);

        // With skipUnsupportedEntries: true -> all blocked entries resolved and dropped cleanly
        const aggSkipped = validateBridgeBundle(aggRaw, { options: { skipUnsupportedEntries: true } });
        assert.equal(aggSkipped.hasUnresolvedBlocked, false);
        assert.equal(aggSkipped.books[0].entries.length, 3);
        assert.equal(aggSkipped.books[1].entries.length, 1);

        const draftCharRaw = fs.readFileSync(path.join(MANIFEST_DIR, 'ai-draft-character.hp-tavern.json'));
        const draftChar = validateBridgeBundle(draftCharRaw);
        assert.equal(draftChar.valid, true);
        assert.equal(draftChar.bundleKind, 'character');
        assert.equal(draftChar.character.spec, 'chara_card_v2');
        assert.equal(draftChar.character.sanitizedName, '星夜巡礼者');
        assert.equal(draftChar.character.hasAvatar, false);
        assert.equal(draftChar.books.length, 0);
        assert.equal(draftChar.hasUnresolvedBlocked, false);

        const draftLoreRaw = fs.readFileSync(path.join(MANIFEST_DIR, 'ai-draft-lorebook.hp-tavern.json'));
        const draftLore = validateBridgeBundle(draftLoreRaw);
        assert.equal(draftLore.valid, true);
        assert.equal(draftLore.bundleKind, 'lorebook');
        assert.equal(draftLore.character, null);
        assert.equal(draftLore.books.length, 1);
        assert.equal(draftLore.books[0].sanitizedName, '星夜观测录');
        assert.equal(draftLore.books[0].entries.length, 2);
        assert.equal(draftLore.hasUnresolvedBlocked, false);

        const standaloneRaw = fs.readFileSync(path.join(MANIFEST_DIR, 'standalone-lorebook.hp-tavern.json'));
        const standalone = validateBridgeBundle(standaloneRaw);
        assert.equal(standalone.valid, true);
        assert.equal(standalone.bundleKind, 'lorebook');
        assert.equal(standalone.character, null);
        assert.equal(standalone.books.length, 1);
        assert.equal(standalone.blockedEntries.length, 1);
        assert.deepEqual(standalone.blockedEntries[0].codes, ['position_after_an']);
    });

    test('all 6 negative contract samples are rejected with exact reason codes', () => {
        const expectedCodes = {
            'neg-bad-schema-version.hp-tavern.json': 'unsupported-schema-version',
            'neg-proto-pollution.hp-tavern.json': 'forbidden-key',
            'neg-conflict-position.hp-tavern.json': 'worldbook-field-conflict',
            'neg-invalid-bundle-kind.hp-tavern.json': 'invalid-bundle-combination',
            'neg-raw-text-chunk-avatar.hp-tavern.json': 'avatar-forbidden-png-chunk',
            'neg-oversize-declared.hp-tavern.json': 'avatar-size-invalid',
        };

        for (const [name, expectedCode] of Object.entries(expectedCodes)) {
            const raw = fs.readFileSync(path.join(MANIFEST_DIR, name));
            assert.throws(
                () => validateBridgeBundle(raw),
                err => err instanceof BridgeError && err.status === 422 && err.code === expectedCode,
                `Expected ${name} to fail with ${expectedCode}`,
            );
        }
    });
});

// ============================================================================
// 2. Strict Raw JSON Parser
// ============================================================================

describe('parseStrictJson', () => {
    test('parses valid JSON including escapes, unicode, numbers, booleans, null', () => {
        const parsed = parseStrictJson('{"a":1,"b":-2.5e3,"c":[true,false,null,"hi\\n\\u4e2d\\u6587"],"d":{"a":2}}');
        assert.deepEqual(parsed, { a: 1, b: -2500, c: [true, false, null, 'hi\n中文'], d: { a: 2 } });
    });

    test('rejects duplicate keys in the same object while allowing identical keys in sibling objects', () => {
        assert.deepEqual(parseStrictJson('[{"k":1},{"k":2}]'), [{ k: 1 }, { k: 2 }]);
        assert.throws(
            () => parseStrictJson('{"k":1,"k":2}'),
            err => err instanceof BridgeError && err.code === 'duplicate-key',
        );
        assert.throws(
            () => parseStrictJson('{"nested":{"dup":true,"other":1,"dup":false}}'),
            err => err instanceof BridgeError && err.code === 'duplicate-key',
        );
    });

    test('rejects __proto__, constructor, and prototype anywhere', () => {
        for (const bad of ['__proto__', 'constructor', 'prototype']) {
            assert.throws(
                () => parseStrictJson(`{"safe":{"${bad}":1}}`),
                err => err instanceof BridgeError && err.code === 'forbidden-key',
                `Expected ${bad} to be rejected`,
            );
        }
    });

    test('enforces maxDepth (<= 32), maxNodes, and string byte limits (1 MiB vs 12 MiB for avatar.data)', () => {
        const okDepth = '['.repeat(32) + ']'.repeat(32);
        assert.ok(Array.isArray(parseStrictJson(okDepth)));
        const deep = '['.repeat(33) + ']'.repeat(33);
        assert.throws(
            () => parseStrictJson(deep),
            err => err instanceof BridgeError && err.code === 'json-max-depth',
        );

        assert.throws(
            () => parseStrictJson('[1,2,3,4,5]', { maxNodes: 4 }),
            err => err instanceof BridgeError && err.code === 'json-too-many-nodes',
        );

        const over1MiB = 'a'.repeat(1_048_577);
        assert.throws(
            () => parseStrictJson(JSON.stringify({ note: over1MiB })),
            err => err instanceof BridgeError && err.code === 'json-string-too-long',
        );
        // avatar.data allows > 1 MiB up to 12 MiB
        const avatarBig = 'A'.repeat(1_500_000);
        const parsedAvatar = parseStrictJson(JSON.stringify({ avatar: { data: avatarBig } }));
        assert.equal(parsedAvatar.avatar.data.length, 1_500_000);

        // Invalid UTF-8 rejected
        assert.throws(
            () => parseStrictJson(Buffer.from([0x7b, 0xff, 0x7d])),
            err => err instanceof BridgeError && err.code === 'invalid-utf8',
        );
    });
});

// ============================================================================
// 3. Avatar PNG Validation & Clean Re-Encoding
// ============================================================================

describe('Avatar PNG strict validation & clean re-encoding', () => {
    test('rejects text/metadata chunks (tEXt/zTXt/iTXt/eXIf), bad CRC, bad IHDR dims, bad IDAT, bad base64', () => {
        const clean = buildPlaceholderAvatarPng();
        const validPayload = {
            mimeType: 'image/png',
            encoding: 'base64',
            width: 48,
            height: 48,
            byteLength: clean.length,
            data: clean.toString('base64'),
        };
        const ok = validateAndCleanAvatar(validPayload);
        assert.equal(ok.width, 48);
        assert.equal(ok.height, 48);

        // Ancillary non-metadata chunk (pHYs) is accepted and stripped on clean re-encoding
        const physData = new Uint8Array(9);
        const withPhys = makeValidPngWithExtraChunks([{ name: 'pHYs', data: physData }]);
        const cleanedPhys = validateAndCleanAvatar({
            ...validPayload,
            byteLength: withPhys.length,
            data: withPhys.toString('base64'),
        });
        const reChunks = extractPngChunks(new Uint8Array(cleanedPhys.cleanPngBuffer)).map(c => c.name);
        assert.deepEqual(reChunks, ['IHDR', 'IDAT', 'IEND']);

        // Forbidden chunks rejected
        const forbiddenCases = [
            PNGtext.encode('Comment', 'secret'),
            { name: 'zTXt', data: new Uint8Array([0x61, 0x00, 0x00, 0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]) },
            { name: 'iTXt', data: new Uint8Array([0x61, 0x00, 0x00, 0x00, 0x00, 0x00, 0x62]) },
            { name: 'eXIf', data: new Uint8Array([0x4d, 0x4d, 0x00, 0x2a]) },
        ];
        for (const badChunk of forbiddenCases) {
            const badPng = makeValidPngWithExtraChunks([badChunk]);
            assert.throws(
                () => validateAndCleanAvatar({ ...validPayload, byteLength: badPng.length, data: badPng.toString('base64') }),
                err => err instanceof BridgeError && err.code === 'avatar-forbidden-png-chunk',
            );
        }

        // Corrupt CRC32 rejected
        const badCrc = Buffer.from(clean);
        badCrc[badCrc.length - 1] ^= 0xff;
        assert.throws(
            () => validateAndCleanAvatar({ ...validPayload, byteLength: badCrc.length, data: badCrc.toString('base64') }),
            err => err instanceof BridgeError && err.code === 'invalid-avatar-png-crc',
        );

        // Dimension mismatch rejected
        assert.throws(
            () => validateAndCleanAvatar({ ...validPayload, width: 64 }),
            err => err instanceof BridgeError && err.code === 'avatar-dimensions-mismatch',
        );

        // Corrupt IDAT zlib stream rejected
        const chunksBadIdat = extractPngChunks(new Uint8Array(clean)).map(c => (
            c.name === 'IDAT' ? { name: 'IDAT', data: new Uint8Array([0x00, 0x01, 0x02, 0x03]) } : c
        ));
        const badIdatBuf = Buffer.from(encodePng(chunksBadIdat));
        assert.throws(
            () => validateAndCleanAvatar({ ...validPayload, byteLength: badIdatBuf.length, data: badIdatBuf.toString('base64') }),
            err => err instanceof BridgeError && err.code === 'invalid-avatar-png-idat',
        );

        // Non-canonical base64 (whitespace) rejected
        assert.throws(
            () => validateAndCleanAvatar({ ...validPayload, data: ` ${validPayload.data}` }),
            err => err instanceof BridgeError && err.code === 'invalid-avatar-base64',
        );

        // Pixel memory > 64 MiB rejected (4096 * 4096 * 4 = 67,108,864 ok; 4097 rejected)
        assert.throws(
            () => validateAndCleanAvatar({ ...validPayload, width: 4097, height: 4097 }),
            err => err instanceof BridgeError && err.code === 'invalid-avatar-dimensions',
        );
    });

    test('embedCharacterCardPng embeds canonical chara & ccv3 readable by SillyTavern character-card-parser', () => {
        const placeholder = buildPlaceholderAvatarPng();
        const card = {
            name: 'Lyra',
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Lyra', description: 'Archive keeper', personality: '', scenario: '', extensions: {} },
        };
        const embedded = embedCharacterCardPng(placeholder, card);
        const parsed = JSON.parse(readCard(embedded));
        assert.equal(parsed.spec, 'chara_card_v3');
        assert.equal(parsed.data.name, 'Lyra');
        assert.equal(parsed.data.description, 'Archive keeper');
    });
});

// ============================================================================
// 4. Synthetic Bundle & Worldbook Edge Cases (Item 10 §四.1)
// ============================================================================

describe('Synthetic validation & worldbook V3 interop edge cases', () => {
    test('validates bundleKind combinations, unknown top-level keys, and forged compatReport', () => {
        // Unknown top-level key rejected
        assert.throws(
            () => validateBridgeBundle(JSON.stringify(makeMinimalCharacterBundle({ extraPayload: true }))),
            err => err instanceof BridgeError && err.code === 'unknown-top-level-key',
        );

        // character with non-empty linkedLorebooks rejected
        assert.throws(
            () => validateBridgeBundle(JSON.stringify(makeMinimalCharacterBundle({
                linkedLorebooks: [{ id: 'b1', name: 'Extra', entries: [makeEntry()] }],
            }))),
            err => err instanceof BridgeError && err.code === 'invalid-bundle-combination',
        );

        // character-with-books with 0 books rejected
        assert.throws(
            () => validateBridgeBundle(JSON.stringify(makeMinimalCharacterBundle({
                bundleKind: 'character-with-books',
                linkedLorebooks: [],
            }))),
            err => err instanceof BridgeError && err.code === 'invalid-bundle-combination',
        );

        // lorebook with empty linkedLorebooks rejected
        assert.throws(
            () => validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([], { linkedLorebooks: [] }))),
            err => err instanceof BridgeError && err.code === 'invalid-bundle-combination',
        );

        // Forged compatReport claiming 0 unsupported entries CANNOT bypass independent validation!
        const forged = makeMinimalLorebookBundle([
            makeEntry({ position: 2, keys: ['/(?=lookahead)foo/i'] }),
        ], {
            compatReport: {
                loreV3FeaturesUsed: [],
                unsupportedEntries: [],
                positionSummary: { mappable: 1, unsupportedBeforeAfterAn: 0 },
                strippedFieldCodes: [],
                strippedCount: 0,
                avatarStatus: 'absent',
            },
        });
        const res = validateBridgeBundle(JSON.stringify(forged));
        assert.equal(res.hasUnresolvedBlocked, true);
        assert.equal(res.blockedEntries.length, 1);
        assert.deepEqual(res.blockedEntries[0].codes, ['position_before_an', 'incompatible_regex_key']);
    });

    test('rejects malicious names (path traversal, NUL, >128 chars) and normalizes Unicode/case collisions', () => {
        for (const bad of ['../evil', 'a/b', 'a\\b', 'bad\u0000name', 'a'.repeat(129), '..', '.', '   ', '__proto__']) {
            assert.throws(
                () => sanitizeBridgeName(bad, 'test'),
                err => err instanceof BridgeError && (err.code === 'invalid-name' || err.code === 'forbidden-key'),
                `Expected malicious name ${JSON.stringify(bad)} to be rejected`,
            );
        }
        // Unicode NFC vs NFD and full-width NFKC + case collision
        assert.equal(normalizeCollisionKey('Cafe\u0301'), normalizeCollisionKey('Caf\u00e9'));
        assert.equal(normalizeCollisionKey('\uFF21stra'), normalizeCollisionKey('astra'));
    });

    test('merges equal top-level & extensions fields and rejects any conflicting values', () => {
        const equalBundle = makeMinimalLorebookBundle([
            makeEntry({ position: 1, delay: 2, sticky: undefined, extensions: { position: 1, delay: 2, sticky: 3 } }),
        ]);
        const ok = validateBridgeBundle(JSON.stringify(equalBundle));
        assert.equal(ok.books[0].entries[0].position, 1);
        assert.equal(ok.books[0].entries[0].delay, 2);
        assert.equal(ok.books[0].entries[0].sticky, 3);

        const conflictSticky = makeMinimalLorebookBundle([
            makeEntry({ sticky: 2, extensions: { sticky: 4 } }),
        ]);
        assert.throws(
            () => validateBridgeBundle(JSON.stringify(conflictSticky)),
            err => err instanceof BridgeError && err.code === 'worldbook-field-conflict',
        );
    });

    test('enforces regex key cap (24 PASS vs 25 REJECT) and blocks incompatible regex unless skipIncompatibleRegex', () => {
        const makeRegexKeys = n => Array.from({ length: n }, (_, i) => `/token_${i}/i`);

        const ok24 = makeMinimalLorebookBundle([
            makeEntry({ keys: makeRegexKeys(20), secondary_keys: makeRegexKeys(4), selective: true }),
        ]);
        const res24 = validateBridgeBundle(JSON.stringify(ok24));
        assert.equal(res24.books[0].regexKeyCount, 24);
        assert.equal(res24.hasUnresolvedBlocked, false);

        const bad25 = makeMinimalLorebookBundle([
            makeEntry({ keys: makeRegexKeys(20), secondary_keys: makeRegexKeys(5), selective: true }),
        ]);
        assert.throws(
            () => validateBridgeBundle(JSON.stringify(bad25)),
            err => err instanceof BridgeError && err.code === 'too-many-regex-keys',
        );

        // Incompatible regex (lookahead & repeated group) blocked by default, dropped when skipIncompatibleRegex=true
        const badRegex = makeMinimalLorebookBundle([
            makeEntry({ keys: ['safe', '/(?=ahead)foo/i', '/(ab)+/i'] }),
        ]);
        const blocked = validateBridgeBundle(JSON.stringify(badRegex));
        assert.equal(blocked.hasUnresolvedBlocked, true);
        assert.deepEqual(blocked.blockedEntries[0].codes, ['incompatible_regex_key']);
        assert.deepEqual(blocked.blockedEntries[0].incompatibleRegexKeys, ['/(?=ahead)foo/i', '/(ab)+/i']);

        const skipped = validateBridgeBundle(JSON.stringify(badRegex), { options: { skipIncompatibleRegex: true } });
        assert.equal(skipped.hasUnresolvedBlocked, false);
        assert.deepEqual(skipped.books[0].entries[0].key, ['safe']);
    });

    test('validates positions 0/1/2/3/4, timing 0/1/10000/10001/-1/float, group >128, and delayUntilRecursion', () => {
        // Positions 0, 1, 4 valid
        const posOk = validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([
            makeEntry({ position: 0 }),
            makeEntry({ position: 1 }),
            makeEntry({ position: 4, depth: 0, role: 2 }),
        ])));
        assert.equal(posOk.hasUnresolvedBlocked, false);
        assert.ok(posOk.notices.some(n => n.includes('prefix')));

        // Position 4 with negative depth or invalid role rejected
        assert.throws(
            () => validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([makeEntry({ position: 4, depth: -1 })]))),
            err => err instanceof BridgeError && err.code === 'invalid-worldbook-depth',
        );
        assert.throws(
            () => validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([makeEntry({ position: 4, depth: 2, role: 3 })]))),
            err => err instanceof BridgeError && err.code === 'invalid-worldbook-role',
        );

        // Positions 2 and 3 NEVER silently downgraded to 0
        const pos23 = validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([
            makeEntry({ position: 2 }),
            makeEntry({ position: 3 }),
        ])));
        assert.equal(pos23.hasUnresolvedBlocked, true);
        assert.deepEqual(pos23.blockedEntries.map(b => b.codes), [['position_before_an'], ['position_after_an']]);
        assert.equal(pos23.books[0].entries[0].position, 2);
        assert.equal(pos23.books[0].entries[1].position, 3);

        // Timing boundaries: 0, 1, 10000 pass; -1, 10001, 1.5 fail
        const timingOk = validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([
            makeEntry({ delay: 0, sticky: 1, cooldown: 10000 }),
        ])));
        assert.equal(timingOk.recommendedWorkOptions.useWritingTiming, true);
        for (const badTiming of [{ delay: -1 }, { sticky: 10001 }, { cooldown: 1.5 }, { delay: '1' }]) {
            assert.throws(
                () => validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([makeEntry(badTiming)]))),
                err => err instanceof BridgeError && err.code === 'invalid-worldbook-timing',
            );
        }

        // Group length 128 passes, 129 rejected
        assert.equal(
            validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([makeEntry({ group: 'g'.repeat(128) })]))).valid,
            true,
        );
        assert.throws(
            () => validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([makeEntry({ group: 'g'.repeat(129) })]))),
            err => err instanceof BridgeError && err.code === 'invalid-worldbook-group',
        );

        // delayUntilRecursion truthy flagged as blocked unless skipUnsupportedEntries
        const dur = validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([
            makeEntry({ delayUntilRecursion: true }),
        ])));
        assert.equal(dur.hasUnresolvedBlocked, true);
        assert.deepEqual(dur.blockedEntries[0].codes, ['delay_until_recursion']);
        const durSkipped = validateBridgeBundle(JSON.stringify(makeMinimalLorebookBundle([
            makeEntry({ delayUntilRecursion: 2 }),
        ])), { options: { skipUnsupportedEntries: true } });
        assert.equal(durSkipped.hasUnresolvedBlocked, false);
        assert.equal(durSkipped.books[0].entries.length, 0);
    });

    test('enforces exact 16 MiB raw byte boundary (16 MiB - 1 PASS, 16 MiB PASS, 16 MiB + 1 REJECT without avatar)', () => {
        function buildExactSizeLorebookBytes(targetBytes) {
            // 18 entries * ~900 KiB each keeps every string strictly below 1 MiB while reaching 16 MiB!
            const entries = [];
            const chunkText = 'x'.repeat(900_000);
            for (let i = 0; i < 18; i++) {
                entries.push(makeEntry({ id: i, comment: `E${i}`, content: chunkText }));
            }
            const baseObj = makeMinimalLorebookBundle(entries);
            // Measure with empty last entry content
            entries.push(makeEntry({ id: 18, comment: 'Pad', content: '' }));
            const baseLen = Buffer.byteLength(JSON.stringify(baseObj), 'utf8');
            const need = targetBytes - baseLen;
            assert.ok(need >= 0 && need <= 1_000_000, `Unexpected pad length: ${need}`);
            entries[18].content = 'p'.repeat(need);
            const buf = Buffer.from(JSON.stringify(baseObj), 'utf8');
            assert.equal(buf.length, targetBytes);
            return buf;
        }

        const minus1 = buildExactSizeLorebookBytes(MAX_BRIDGE_BYTES - 1);
        assert.equal(validateBridgeBundle(minus1).valid, true);

        const exact = buildExactSizeLorebookBytes(MAX_BRIDGE_BYTES);
        assert.equal(validateBridgeBundle(exact).valid, true);

        const plus1 = buildExactSizeLorebookBytes(MAX_BRIDGE_BYTES + 1);
        assert.throws(
            () => validateBridgeBundle(plus1),
            err => err instanceof BridgeError && err.status === 413 && err.code === 'payload-too-large',
        );
    });
});

// ============================================================================
// 5. Deduplication, Conflicts, Rename/Skip, stripCharacterExtras vs basicCharactersOnly
// ============================================================================

describe('planBridgeImport deduplication, conflicts, and option semantics', () => {
    test('detects identical reuse, local conflict, intra-bundle conflict, rename, and skip without binding local book', t => {
        const dirs = makeTempUserDirs(t);

        // Pre-populate a local worldbook with name "SharedBook"
        fs.writeFileSync(path.join(dirs.worlds, 'SharedBook.json'), JSON.stringify({
            name: 'SharedBook',
            scan_depth: 4,
            recursive_scanning: false,
            entries: { 0: { key: ['old'], content: 'Local pre-existing content', position: 1 } },
        }));

        const bundleWithConflict = makeMinimalCharacterBundle({
            bundleKind: 'character-with-books',
            character: {
                spec: 'chara_card_v3',
                spec_version: '3.0',
                data: {
                    name: 'Nova',
                    description: 'Explorer',
                    personality: '',
                    scenario: '',
                    first_mes: '',
                    mes_example: '',
                    creator_notes: '',
                    system_prompt: '',
                    post_history_instructions: '',
                    creator: '',
                    character_version: '',
                    alternate_greetings: [],
                    tags: [],
                    character_book: {
                        name: 'SharedBook',
                        scan_depth: 4,
                        recursive_scanning: false,
                        entries: [makeEntry({ keys: ['new'], content: 'Incoming embedded content' })],
                    },
                    extensions: { world: 'SharedBook', customTag: 'keep-me' },
                },
            },
            linkedLorebooks: [
                {
                    id: 'linked-dup',
                    name: 'sharedbook', // Case-insensitive intra-bundle + local collision!
                    scan_depth: 4,
                    recursive_scanning: false,
                    entries: [makeEntry({ keys: ['other'], content: 'Incoming linked content' })],
                },
            ],
        });
        const raw = Buffer.from(JSON.stringify(bundleWithConflict), 'utf8');

        // 1) Default preview flags both conflicts and blocks commit
        const p1 = planBridgeImport(raw, dirs);
        assert.equal(p1.canCommit, false);
        assert.equal(p1.conflicts.length, 2);
        assert.equal(p1.books[0].status, 'conflict');
        assert.equal(p1.books[0].conflictType, 'local-exists');
        assert.equal(p1.books[1].status, 'conflict');

        // 2) Rename to existing name still conflicts
        const pBadRename = planBridgeImport(raw, dirs, {
            decisions: {
                books: {
                    'embedded:0': { action: 'rename', targetName: 'SHAREDBOOK' },
                    'linked:0': { action: 'skip' },
                },
            },
        });
        assert.equal(pBadRename.canCommit, false);
        assert.equal(pBadRename.books[0].conflictType, 'rename-target-exists');

        // 3) Skip embedded book & rename linked book -> canCommit=true; card MUST NOT bind local SharedBook!
        // Because linked:0 ("sharedbook") matches extensions.world ("SharedBook") by collision key and was renamed,
        // extensions.world is rewritten to the renamed active linked book ("Nova Linked Lore"), never local SharedBook.
        const pSkip = planBridgeImport(raw, dirs, {
            decisions: {
                books: {
                    'embedded:0': { action: 'skip' },
                    'linked:0': { action: 'rename', targetName: 'Nova Linked Lore' },
                },
            },
        });
        assert.equal(pSkip.canCommit, true);
        assert.deepEqual(pSkip.plan.importedWorldbookIds, ['Nova Linked Lore']);
        assert.ok(pSkip.plan.skippedIds.includes('worldbook:embedded:0'));
        const charWrite = pSkip.plan.filesToWrite.find(f => f.kind === 'character');
        assert.ok(charWrite);
        const writtenCard = JSON.parse(readCard(charWrite.bytes));
        assert.equal(writtenCard.data.character_book, undefined);
        assert.equal(writtenCard.data.extensions.world, 'Nova Linked Lore');
        assert.equal(writtenCard.data.extensions.customTag, 'keep-me');

        // 4) stripCharacterExtras strips extensions & character_book; basicCharactersOnly keeps card intact!
        const pStrip = planBridgeImport(raw, dirs, {
            decisions: { books: { 'linked:0': { action: 'rename', targetName: 'Nova Linked 2' } } },
            options: { stripCharacterExtras: true, basicCharactersOnly: false },
        });
        assert.equal(pStrip.canCommit, true);
        assert.equal(pStrip.character.strippedExtras, true);
        assert.equal(pStrip.recommendedWorkOptions.basicCharactersOnly, false);
        const strippedCard = JSON.parse(readCard(pStrip.plan.filesToWrite.find(f => f.kind === 'character').bytes));
        assert.deepEqual(strippedCard.data.extensions, {});
        assert.equal(strippedCard.data.character_book, undefined);

        const pBasic = planBridgeImport(raw, dirs, {
            decisions: {
                books: {
                    'embedded:0': { action: 'rename', targetName: 'Nova Embedded Renamed' },
                    'linked:0': { action: 'rename', targetName: 'Nova Linked Renamed' },
                },
            },
            options: { stripCharacterExtras: false, basicCharactersOnly: true },
        });
        assert.equal(pBasic.canCommit, true);
        assert.equal(pBasic.character.strippedExtras, false);
        assert.equal(pBasic.recommendedWorkOptions.basicCharactersOnly, true);
        const basicCard = JSON.parse(readCard(pBasic.plan.filesToWrite.find(f => f.kind === 'character').bytes));
        assert.equal(basicCard.data.extensions.customTag, 'keep-me');
        assert.equal(basicCard.data.extensions.world, 'Nova Embedded Renamed');
        assert.equal(basicCard.data.character_book.name, 'Nova Embedded Renamed');

        // 5) After writing those files, re-planning identical bundle reuses them with 0 writes!
        for (const f of pBasic.plan.filesToWrite) {
            fs.writeFileSync(f.finalPath, f.bytes);
        }
        const pIdentical = planBridgeImport(raw, dirs, {
            decisions: {
                books: {
                    'embedded:0': { action: 'rename', targetName: 'Nova Embedded Renamed' },
                    'linked:0': { action: 'rename', targetName: 'Nova Linked Renamed' },
                },
            },
        });
        // Renaming onto an already-existing name is a rename conflict, whereas default auto-match on identical content reuses!
        assert.equal(pIdentical.canCommit, false);
        const identicalCharRaw = Buffer.from(JSON.stringify(makeMinimalCharacterBundle({
            character: {
                ...makeMinimalCharacterBundle().character,
                data: { ...makeMinimalCharacterBundle().character.data, name: 'SoloIdentical' },
            },
        })));
        const firstPlan = planBridgeImport(identicalCharRaw, dirs);
        assert.equal(firstPlan.plan.filesToWrite.length, 1);
        fs.writeFileSync(firstPlan.plan.filesToWrite[0].finalPath, firstPlan.plan.filesToWrite[0].bytes);
        const secondPlan = planBridgeImport(identicalCharRaw, dirs);
        assert.equal(secondPlan.canCommit, true);
        assert.equal(secondPlan.character.status, 'identical');
        assert.equal(secondPlan.plan.filesToWrite.length, 0);
    });

    test('parseBridgeOptionsHeader validates Base64, 4 KiB cap, and strict JSON', () => {
        const encoded = Buffer.from(JSON.stringify({
            options: { skipUnsupportedEntries: true },
            decisions: { character: { action: 'rename', targetName: 'NewChar' } },
        })).toString('base64');
        const parsed = parseBridgeOptionsHeader(encoded);
        assert.equal(parsed.options.skipUnsupportedEntries, true);
        assert.deepEqual(parsed.decisions.character, { action: 'rename', targetName: 'NewChar' });

        assert.throws(
            () => parseBridgeOptionsHeader('A'.repeat(4097)),
            err => err instanceof BridgeError && err.code === 'bridge-options-too-large',
        );
        const protoHeader = Buffer.from('{"__proto__":{"x":1}}').toString('base64');
        assert.throws(
            () => parseBridgeOptionsHeader(protoHeader),
            err => err instanceof BridgeError && err.code === 'forbidden-key',
        );
    });

    test('recoverBridgeStaging v2 committing handles all 5 ownership cases (hardlink, same-hash external, replaced, symlink, missing staged)', t => {
        const dirs = makeTempUserDirs(t);

        // Case (a): Real hardlink (same dev/ino + matching hash) -> cleanly unlinked & tx cleaned
        const txHardlinkDir = path.join(dirs.root, '.bridge-staging', 'tx-v2-hardlink');
        fs.mkdirSync(txHardlinkDir, { recursive: true });
        const hardlinkBytes = Buffer.from('{"name":"RealHardlink","entries":{}}', 'utf8');
        const stagedHardlink = path.join(txHardlinkDir, 'staged-0.json');
        const finalHardlink = path.join(dirs.worlds, 'RealHardlink.json');
        fs.writeFileSync(stagedHardlink, hardlinkBytes);
        fs.linkSync(stagedHardlink, finalHardlink);
        const stHardlink = fs.lstatSync(stagedHardlink, { bigint: true });
        fs.writeFileSync(path.join(txHardlinkDir, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'v2-hardlink',
            clientRequestId: 'req-v2-hardlink',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committing',
            files: [{
                kind: 'worldbook',
                id: 'RealHardlink',
                stagedRelPath: 'staged-0.json',
                finalRelPath: 'worlds/RealHardlink.json',
                sha256: sha256(hardlinkBytes),
                bytesLength: hardlinkBytes.length,
                stagedDev: String(stHardlink.dev),
                stagedIno: String(stHardlink.ino),
            }],
        }));

        // Case (b): External same-hash file (IDENTICAL content SHA-256, DIFFERENT inode!) -> PRESERVED untouched!
        const txSameHashDir = path.join(dirs.root, '.bridge-staging', 'tx-v2-same-hash');
        fs.mkdirSync(txSameHashDir, { recursive: true });
        const identicalBytes = Buffer.from('{"name":"SameHashExternal","entries":{}}', 'utf8');
        const stagedSameHash = path.join(txSameHashDir, 'staged-0.json');
        const finalSameHash = path.join(dirs.worlds, 'SameHashExternal.json');
        fs.writeFileSync(stagedSameHash, identicalBytes);
        fs.writeFileSync(finalSameHash, identicalBytes); // Separate write => DIFFERENT inode, IDENTICAL SHA-256!
        const stStagedSame = fs.lstatSync(stagedSameHash, { bigint: true });
        const stFinalSameBefore = fs.lstatSync(finalSameHash, { bigint: true });
        assert.notEqual(stFinalSameBefore.ino, stStagedSame.ino);
        fs.writeFileSync(path.join(txSameHashDir, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'v2-same-hash',
            clientRequestId: 'req-v2-same-hash',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committing',
            files: [{
                kind: 'worldbook',
                id: 'SameHashExternal',
                stagedRelPath: 'staged-0.json',
                finalRelPath: 'worlds/SameHashExternal.json',
                sha256: sha256(identicalBytes),
                bytesLength: identicalBytes.length,
                stagedDev: String(stStagedSame.dev),
                stagedIno: String(stStagedSame.ino),
            }],
        }));

        // Case (c): Replaced file (different content & different inode) -> PRESERVED untouched!
        const txReplacedDir = path.join(dirs.root, '.bridge-staging', 'tx-v2-replaced');
        fs.mkdirSync(txReplacedDir, { recursive: true });
        const origBytes = Buffer.from('{"name":"ReplacedBook","entries":{}}', 'utf8');
        const replacedBytes = Buffer.from('{"name":"ReplacedBook","entries":{"0":{"content":"user-edited"}}}', 'utf8');
        const stagedReplaced = path.join(txReplacedDir, 'staged-0.json');
        const finalReplaced = path.join(dirs.worlds, 'ReplacedBook.json');
        fs.writeFileSync(stagedReplaced, origBytes);
        fs.writeFileSync(finalReplaced, replacedBytes);
        const stReplaced = fs.lstatSync(stagedReplaced, { bigint: true });
        fs.writeFileSync(path.join(txReplacedDir, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'v2-replaced',
            clientRequestId: 'req-v2-replaced',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committing',
            files: [{
                kind: 'worldbook',
                id: 'ReplacedBook',
                stagedRelPath: 'staged-0.json',
                finalRelPath: 'worlds/ReplacedBook.json',
                sha256: sha256(origBytes),
                bytesLength: origBytes.length,
                stagedDev: String(stReplaced.dev),
                stagedIno: String(stReplaced.ino),
            }],
        }));

        // Case (d): Symlink at finalPath -> PRESERVED untouched!
        const txSymlinkDir = path.join(dirs.root, '.bridge-staging', 'tx-v2-symlink');
        fs.mkdirSync(txSymlinkDir, { recursive: true });
        const symTarget = path.join(dirs.root, 'outside-target.json');
        const symBytes = Buffer.from('{"name":"SymBook","entries":{}}', 'utf8');
        fs.writeFileSync(symTarget, symBytes);
        const stagedSym = path.join(txSymlinkDir, 'staged-0.json');
        const finalSym = path.join(dirs.worlds, 'SymBook.json');
        fs.writeFileSync(stagedSym, symBytes);
        fs.symlinkSync(symTarget, finalSym);
        const stSym = fs.lstatSync(stagedSym, { bigint: true });
        fs.writeFileSync(path.join(txSymlinkDir, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'v2-symlink',
            clientRequestId: 'req-v2-symlink',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committing',
            files: [{
                kind: 'worldbook',
                id: 'SymBook',
                stagedRelPath: 'staged-0.json',
                finalRelPath: 'worlds/SymBook.json',
                sha256: sha256(symBytes),
                bytesLength: symBytes.length,
                stagedDev: String(stSym.dev),
                stagedIno: String(stSym.ino),
            }],
        }));

        // Case (e1): Missing staged file evidence in v2 journal -> PRESERVED untouched & txDir retained!
        const txMissingEvidenceDir = path.join(dirs.root, '.bridge-staging', 'tx-v2-missing-staged');
        fs.mkdirSync(txMissingEvidenceDir, { recursive: true });
        const orphanBytes = Buffer.from('{"name":"NoEvidence","entries":{}}', 'utf8');
        const finalNoEvidence = path.join(dirs.worlds, 'NoEvidence.json');
        fs.writeFileSync(finalNoEvidence, orphanBytes);
        fs.writeFileSync(path.join(txMissingEvidenceDir, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'v2-missing-staged',
            clientRequestId: 'req-v2-missing-staged',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committing',
            files: [{
                kind: 'worldbook',
                id: 'NoEvidence',
                stagedRelPath: 'staged-0.json', // intentionally missing on disk!
                finalRelPath: 'worlds/NoEvidence.json',
                sha256: sha256(orphanBytes),
                bytesLength: orphanBytes.length,
                stagedDev: '1',
                stagedIno: '2',
            }],
        }));

        // Case (e2): Legacy v1 committing journal lacking stagedRelPath / hardlink proof -> PRESERVED & txDir retained!
        const txLegacyDir = path.join(dirs.root, '.bridge-staging', 'tx-legacy-committing');
        fs.mkdirSync(txLegacyDir, { recursive: true });
        const legacyBytes = Buffer.from('{"name":"LegacyKeep","entries":{}}', 'utf8');
        const finalLegacy = path.join(dirs.worlds, 'LegacyKeep.json');
        fs.writeFileSync(finalLegacy, legacyBytes);
        fs.writeFileSync(path.join(txLegacyDir, 'journal.json'), JSON.stringify({
            txId: 'legacy-committing',
            state: 'committing',
            files: [
                { kind: 'worldbook', id: 'LegacyKeep', finalPath: finalLegacy, sha256: sha256(legacyBytes) },
            ],
        }));

        const rec = recoverBridgeStaging(dirs.root);

        // (a) Real hardlink unlinked & tx cleaned
        assert.deepEqual(rec.removedFiles, [finalHardlink]);
        assert.equal(fs.existsSync(finalHardlink), false);
        assert.equal(fs.existsSync(txHardlinkDir), false);

        // (b) External same-hash file preserved with exact bytes & inode
        assert.equal(fs.existsSync(finalSameHash), true);
        assert.deepEqual(fs.readFileSync(finalSameHash), identicalBytes);
        assert.equal(fs.lstatSync(finalSameHash, { bigint: true }).ino, stFinalSameBefore.ino);
        assert.ok(rec.skippedRollback.some(s => s.txName === 'tx-v2-same-hash' && s.reason === 'inode-mismatch'));
        assert.equal(fs.existsSync(txSameHashDir), false);

        // (c) Replaced file preserved
        assert.equal(fs.existsSync(finalReplaced), true);
        assert.deepEqual(fs.readFileSync(finalReplaced), replacedBytes);
        assert.ok(rec.skippedRollback.some(s => s.txName === 'tx-v2-replaced' && s.reason === 'inode-mismatch'));
        assert.equal(fs.existsSync(txReplacedDir), false);

        // (d) Symlink & target preserved
        assert.equal(fs.lstatSync(finalSym).isSymbolicLink(), true);
        assert.deepEqual(fs.readFileSync(symTarget), symBytes);
        assert.ok(rec.skippedRollback.some(s => s.txName === 'tx-v2-symlink' && s.reason === 'symlink-preserved'));
        assert.equal(fs.existsSync(txSymlinkDir), false);

        // (e1) & (e2) Missing staged evidence & legacy journal preserved AND txDirs retained
        assert.equal(fs.existsSync(finalNoEvidence), true);
        assert.equal(fs.existsSync(txMissingEvidenceDir), true);
        assert.ok(rec.skippedRollback.some(s => s.txName === 'tx-v2-missing-staged' && s.reason === 'missing-staged-evidence'));
        assert.ok(rec.retainedTxDirs.some(r => r.txName === 'tx-v2-missing-staged' && r.reason === 'missing-rollback-evidence'));

        assert.equal(fs.existsSync(finalLegacy), true);
        assert.equal(fs.existsSync(txLegacyDir), true);
        assert.ok(rec.skippedRollback.some(s => s.txName === 'tx-legacy-committing' && s.reason === 'legacy-journal-no-hardlink-proof'));
        assert.ok(rec.retainedTxDirs.some(r => r.txName === 'tx-legacy-committing' && r.reason === 'legacy-uncommitted-journal'));

        assert.equal(rec.recovered, 4);
        assert.equal(rec.failed, 0);
        assert.equal(rec.retainedTxDirs.length, 2);
    });

    test('recoverBridgeStaging committed journals: reconstruct, reuse, conflict, legacy-missing-receipt, corrupt, persist failure', t => {
        const dirs = makeTempUserDirs(t);
        const committedFile = path.join(dirs.worlds, 'CommittedKeep.json');
        const committedBytes = Buffer.from('{"name":"CommittedKeep","entries":{}}', 'utf8');
        fs.writeFileSync(committedFile, committedBytes);

        const makeReceiptRecord = (clientRequestId, receiptHex, planHex = 'a'.repeat(64)) => {
            const receiptId = `rcpt_${receiptHex.padEnd(24, '0').slice(0, 24)}`;
            return {
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                receiptId,
                clientRequestId,
                committedAt: '2026-12-24T00:00:00.000Z',
                sessionBinding: computeSessionBinding(dirs.root, 'sess-1'),
                planDigest: planHex,
                response: {
                    schemaVersion: BRIDGE_SCHEMA_VERSION,
                    receiptId,
                    clientRequestId,
                    importedCharacterId: null,
                    importedWorldbookIds: ['CommittedKeep'],
                    reusedIds: { character: null, worldbooks: [] },
                    createdIds: { character: null, worldbooks: ['CommittedKeep'] },
                    skippedIds: [],
                    recommendedWorkOptions: { useWritingTiming: false, useWritingWorldInfo: false, basicCharactersOnly: false },
                    notices: [],
                },
            };
        };

        // 1) Missing independent receipt -> reconstructed & tx cleaned
        const txRestore = path.join(dirs.root, '.bridge-staging', 'tx-committed-restore');
        const restoreReceipt = makeReceiptRecord('req-restore', '1111');
        fs.mkdirSync(txRestore, { recursive: true });
        fs.writeFileSync(path.join(txRestore, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'committed-restore',
            clientRequestId: 'req-restore',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committed',
            files: [],
            receipt: restoreReceipt,
        }));

        // 2) Identical existing receipt -> reused & tx cleaned
        const txReuse = path.join(dirs.root, '.bridge-staging', 'tx-committed-reuse');
        const reuseReceipt = makeReceiptRecord('req-reuse', '2222');
        const receiptsDir = path.join(dirs.root, '.bridge-staging', 'receipts');
        fs.mkdirSync(receiptsDir, { recursive: true });
        fs.writeFileSync(path.join(receiptsDir, `${sha256('req-reuse')}.json`), JSON.stringify(reuseReceipt, null, 2));
        fs.mkdirSync(txReuse, { recursive: true });
        fs.writeFileSync(path.join(txReuse, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'committed-reuse',
            clientRequestId: 'req-reuse',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committed',
            files: [],
            receipt: reuseReceipt,
        }));

        // 3) Conflicting existing receipt -> NOT overwritten & tx retained
        const txConflict = path.join(dirs.root, '.bridge-staging', 'tx-committed-conflict');
        const existingConflictReceipt = makeReceiptRecord('req-conflict', '3333', 'b'.repeat(64));
        const journalConflictReceipt = makeReceiptRecord('req-conflict', '4444', 'c'.repeat(64));
        const conflictDiskPath = path.join(receiptsDir, `${sha256('req-conflict')}.json`);
        fs.writeFileSync(conflictDiskPath, JSON.stringify(existingConflictReceipt, null, 2));
        fs.mkdirSync(txConflict, { recursive: true });
        fs.writeFileSync(path.join(txConflict, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'committed-conflict',
            clientRequestId: 'req-conflict',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committed',
            files: [],
            receipt: journalConflictReceipt,
        }));

        // 4) Legacy committed journal missing receipt -> retained, target files untouched!
        const txLegacyCommitted = path.join(dirs.root, '.bridge-staging', 'tx-legacy-committed');
        fs.mkdirSync(txLegacyCommitted, { recursive: true });
        fs.writeFileSync(path.join(txLegacyCommitted, 'journal.json'), JSON.stringify({
            txId: 'legacy-committed',
            state: 'committed',
            files: [{ kind: 'worldbook', id: 'CommittedKeep', finalPath: committedFile, sha256: sha256(committedBytes) }],
        }));

        // 5) Corrupted / unparseable journal.json -> retained, target files untouched!
        const txCorrupt = path.join(dirs.root, '.bridge-staging', 'tx-corrupt');
        fs.mkdirSync(txCorrupt, { recursive: true });
        fs.writeFileSync(path.join(txCorrupt, 'journal.json'), '{not-valid-json');

        // 6) Persist failure during recovery -> retained, then succeeds on retry!
        const txRetry = path.join(dirs.root, '.bridge-staging', 'tx-persist-retry');
        const retryReceipt = makeReceiptRecord('req-retry-persist', '5555');
        fs.mkdirSync(txRetry, { recursive: true });
        fs.writeFileSync(path.join(txRetry, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'persist-retry',
            clientRequestId: 'req-retry-persist',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committed',
            files: [],
            receipt: retryReceipt,
        }));

        const rec1 = recoverBridgeStaging(dirs.root, {
            onBeforePersistReceipt: ({ txName }) => {
                if (txName === 'tx-persist-retry') throw new Error('Simulated disk full');
            },
        });

        assert.deepEqual(rec1.restoredReceipts, [restoreReceipt.receiptId]);
        assert.deepEqual(rec1.reusedReceipts, [reuseReceipt.receiptId]);
        assert.equal(rec1.recovered, 2);
        assert.equal(rec1.failed, 1);
        assert.equal(rec1.retainedTxDirs.length, 4);
        assert.equal(fs.existsSync(txRestore), false);
        assert.equal(fs.existsSync(txReuse), false);
        assert.equal(fs.existsSync(path.join(receiptsDir, `${sha256('req-restore')}.json`)), true);
        assert.deepEqual(JSON.parse(fs.readFileSync(conflictDiskPath, 'utf8')), existingConflictReceipt);
        assert.equal(fs.existsSync(txConflict), true);
        assert.equal(fs.existsSync(txLegacyCommitted), true);
        assert.equal(fs.existsSync(txCorrupt), true);
        assert.equal(fs.existsSync(txRetry), true);
        assert.equal(fs.existsSync(committedFile), true);
        assert.ok(rec1.conflicts.some(c => c.txName === 'tx-committed-conflict' && c.reason === 'receipt-conflict'));
        assert.ok(rec1.retainedTxDirs.some(r => r.txName === 'tx-legacy-committed' && r.reason === 'legacy-committed-missing-receipt'));
        assert.ok(rec1.retainedTxDirs.some(r => r.txName === 'tx-corrupt' && r.reason === 'corrupt-journal'));
        assert.ok(rec1.retainedTxDirs.some(r => r.txName === 'tx-persist-retry' && r.reason === 'receipt-persist-failed'));

        // Retry without fault -> tx-persist-retry restores cleanly while conflict/legacy/corrupt stay retained!
        const rec2 = recoverBridgeStaging(dirs.root);
        assert.deepEqual(rec2.restoredReceipts, [retryReceipt.receiptId]);
        assert.equal(fs.existsSync(txRetry), false);
        assert.equal(fs.existsSync(path.join(receiptsDir, `${sha256('req-retry-persist')}.json`)), true);
        assert.equal(rec2.failed, 0);
        assert.equal(rec2.retainedTxDirs.length, 3);
    });

    test('journal & receipt allowlist redaction, restart session readability, cross-session 403, plan-conflict 409, and 0-file commit', async t => {
        const dirs = makeTempUserDirs(t);
        const secretCsrf = 'SECRET_CSRF_TOKEN_VALUE_998877';
        const secretCookie = 'session=SECRET_COOKIE_VALUE_445566';
        const secretDesc = 'TOP_SECRET_MANUSCRIPT_CONTENT_NEVER_PERSIST_IN_JOURNAL';
        let capturedJournalRaw = null;

        async function mountRouter(bridgeState, extraOpts = {}) {
            const app = express();
            app.use((req, _res, next) => {
                const handle = String(req.headers['x-test-user'] || 'alice');
                const csrf = String(req.headers['x-test-csrf'] || secretCsrf);
                req.user = { profile: { handle }, directories: dirs };
                req.session = { handle, csrfToken: csrf };
                next();
            });
            app.use('/bridge', createBridgeRouter({}, { bridgeState, ...extraOpts }));
            const server = http.createServer(app);
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            t.after(() => new Promise(resolve => server.close(resolve)));
            return { port: server.address().port };
        }

        function reqJson(port, { method = 'POST', urlPath, headers = {}, body = null }) {
            return new Promise((resolve, reject) => {
                const req = http.request({ hostname: '127.0.0.1', port, method, path: urlPath, headers }, res => {
                    const chunks = [];
                    res.on('data', c => chunks.push(c));
                    res.on('end', () => {
                        const text = Buffer.concat(chunks).toString('utf8');
                        let json = null;
                        try { json = JSON.parse(text); } catch { /* ignore */ }
                        resolve({ status: res.statusCode, json, text });
                    });
                });
                req.on('error', reject);
                if (body !== null) req.write(body);
                req.end();
            });
        }

        const state1 = createBridgeState();
        const { port: port1 } = await mountRouter(state1, {
            onAfterCommittedJournal: ({ txDir }) => {
                capturedJournalRaw = fs.readFileSync(path.join(txDir, 'journal.json'), 'utf8');
            },
        });

        const avatarPng = buildPlaceholderAvatarPng();
        const avatarB64 = avatarPng.toString('base64');
        const bundleA = makeMinimalCharacterBundle({
            avatar: {
                mimeType: 'image/png',
                encoding: 'base64',
                width: 48,
                height: 48,
                byteLength: avatarPng.length,
                data: avatarB64,
            },
            character: {
                ...makeMinimalCharacterBundle().character,
                data: {
                    ...makeMinimalCharacterBundle().character.data,
                    name: 'RedactedHero',
                    description: secretDesc,
                },
            },
        });
        const rawA = Buffer.from(JSON.stringify(bundleA), 'utf8');
        const mkHeaders = (port, len, extra = {}) => ({
            'Host': `127.0.0.1:${port}`,
            'Origin': `http://127.0.0.1:${port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Cookie': secretCookie,
            'Content-Type': 'application/json',
            ...(len != null ? { 'Content-Length': String(len) } : {}),
            ...extra,
        });

        const prevA = await reqJson(port1, {
            urlPath: '/bridge/preview',
            headers: mkHeaders(port1, rawA.length),
            body: rawA,
        });
        assert.equal(prevA.status, 200);
        const previewTokenA = prevA.json.token;

        const clientReqId = 'req-redaction-1';
        const commitBodyA = JSON.stringify({
            schemaVersion: 1,
            token: previewTokenA,
            clientRequestId: clientReqId,
            decisions: prevA.json.decisions,
            options: prevA.json.options,
        });
        const commitA = await reqJson(port1, {
            urlPath: '/bridge/commit',
            headers: mkHeaders(port1, Buffer.byteLength(commitBodyA)),
            body: commitBodyA,
        });
        assert.equal(commitA.status, 200);
        assert.ok(capturedJournalRaw, 'Expected committed journal.json to be captured');

        const receiptDiskFile = path.join(dirs.root, '.bridge-staging', 'receipts', `${sha256(clientReqId)}.json`);
        const receiptRaw = fs.readFileSync(receiptDiskFile, 'utf8');

        // Verify ZERO leaks in BOTH journal.json and receipts/<hash>.json!
        for (const [label, serialized] of [['journal.json', capturedJournalRaw], ['receipt.json', receiptRaw]]) {
            assert.equal(serialized.includes(dirs.root), false, `${label} leaked absolute userRoot`);
            assert.equal(serialized.includes(secretCsrf), false, `${label} leaked CSRF token`);
            assert.equal(serialized.includes(secretCookie), false, `${label} leaked Cookie`);
            assert.equal(serialized.includes(previewTokenA), false, `${label} leaked preview token`);
            assert.equal(serialized.includes(secretDesc), false, `${label} leaked raw bundle content`);
            assert.equal(serialized.includes(avatarB64.slice(0, 32)), false, `${label} leaked avatar base64`);
            assert.equal(serialized.includes('sessionKey'), false, `${label} leaked raw sessionKey field`);
            assert.equal(serialized.includes('userRoot'), false, `${label} leaked raw userRoot field`);
            assert.equal(serialized.includes('finalPath'), false, `${label} leaked absolute finalPath field`);
        }

        // Verify strict allowlist fields in journal.json and receipt.json
        const parsedJournal = JSON.parse(capturedJournalRaw);
        assert.equal(parsedJournal.schemaVersion, BRIDGE_JOURNAL_SCHEMA_VERSION);
        assert.equal(parsedJournal.state, 'committed');
        assert.equal(parsedJournal.files.length, 1);
        assert.equal(parsedJournal.files[0].finalRelPath, 'characters/RedactedHero.png');
        assert.equal(parsedJournal.files[0].stagedRelPath, 'staged-0.png');
        assert.match(parsedJournal.files[0].stagedDev, /^\d+$/);
        assert.match(parsedJournal.files[0].stagedIno, /^\d+$/);
        assert.equal(parsedJournal.receipt.receiptId, commitA.json.receiptId);

        const parsedReceipt = JSON.parse(receiptRaw);
        assert.deepEqual(
            Object.keys(parsedReceipt).sort(),
            [
                'clientRequestId',
                'committedAt',
                'planDigest',
                'receiptId',
                'response',
                'schemaVersion',
                'sessionBinding',
                'submittedFingerprint',
                'tokenHash',
            ],
        );

        // Simulate server restart: fresh router with brand-new empty createBridgeState()!
        const state2 = createBridgeState();
        const { port: port2 } = await mountRouter(state2);

        // Same user + same session -> GET /receipt/:id returns 200 with exact same receipt!
        const getAfterRestart = await reqJson(port2, {
            method: 'GET',
            urlPath: `/bridge/receipt/${clientReqId}`,
            headers: mkHeaders(port2, null),
        });
        assert.equal(getAfterRestart.status, 200);
        assert.deepEqual(getAfterRestart.json, commitA.json);

        // Different session -> GET /receipt/:id returns 403!
        const getOtherSession = await reqJson(port2, {
            method: 'GET',
            urlPath: `/bridge/receipt/${clientReqId}`,
            headers: mkHeaders(port2, null, { 'x-test-csrf': 'DIFFERENT_SESSION_CSRF' }),
        });
        assert.equal(getOtherSession.status, 403);
        assert.equal(getOtherSession.json?.error?.code, 'bridge-session-mismatch');

        // Different user -> GET /receipt/:id returns 403!
        const getOtherUser = await reqJson(port2, {
            method: 'GET',
            urlPath: `/bridge/receipt/${clientReqId}`,
            headers: mkHeaders(port2, null, { 'x-test-user': 'bob' }),
        });
        assert.equal(getOtherUser.status, 403);
        assert.equal(getOtherUser.json?.error?.code, 'bridge-session-mismatch');

        // Same clientRequestId with a DIFFERENT bundle/plan -> 409 receipt-plan-conflict!
        const bundleB = makeMinimalCharacterBundle({
            character: {
                ...makeMinimalCharacterBundle().character,
                data: { ...makeMinimalCharacterBundle().character.data, name: 'DifferentPlanHero' },
            },
        });
        const rawB = Buffer.from(JSON.stringify(bundleB), 'utf8');
        const prevB = await reqJson(port2, {
            urlPath: '/bridge/preview',
            headers: mkHeaders(port2, rawB.length),
            body: rawB,
        });
        assert.equal(prevB.status, 200);
        const conflictCommitBody = JSON.stringify({
            schemaVersion: 1,
            token: prevB.json.token,
            clientRequestId: clientReqId, // Reused with a DIFFERENT plan!
            decisions: prevB.json.decisions,
            options: prevB.json.options,
        });
        const conflictCommitRes = await reqJson(port2, {
            urlPath: '/bridge/commit',
            headers: mkHeaders(port2, Buffer.byteLength(conflictCommitBody)),
            body: conflictCommitBody,
        });
        assert.equal(conflictCommitRes.status, 409);
        assert.equal(conflictCommitRes.json?.error?.code, 'receipt-plan-conflict');
        // Ensure DifferentPlanHero was NOT written!
        assert.equal(fs.existsSync(path.join(dirs.characters, 'DifferentPlanHero.png')), false);

        // 0-new-file all-reused commit: preview identical bundleA again -> commit persists receipt & readable across restart!
        const prevReused = await reqJson(port2, {
            urlPath: '/bridge/preview',
            headers: mkHeaders(port2, rawA.length),
            body: rawA,
        });
        assert.equal(prevReused.status, 200);
        assert.equal(prevReused.json.character.status, 'identical');
        const reusedReqId = 'req-zero-file-reused';
        const reusedBody = JSON.stringify({
            schemaVersion: 1,
            token: prevReused.json.token,
            clientRequestId: reusedReqId,
            decisions: prevReused.json.decisions,
            options: prevReused.json.options,
        });
        const reusedCommit1 = await reqJson(port2, {
            urlPath: '/bridge/commit',
            headers: mkHeaders(port2, Buffer.byteLength(reusedBody)),
            body: reusedBody,
        });
        assert.equal(reusedCommit1.status, 200);
        assert.equal(reusedCommit1.json.reusedIds.character, 'RedactedHero.png');
        assert.equal(reusedCommit1.json.createdIds.character, null);

        // Idempotent retry + fresh restart GET /receipt/:id returns exact same receiptId!
        const reusedCommit2 = await reqJson(port2, {
            urlPath: '/bridge/commit',
            headers: mkHeaders(port2, Buffer.byteLength(reusedBody)),
            body: reusedBody,
        });
        assert.equal(reusedCommit2.status, 200);
        assert.deepEqual(reusedCommit2.json, reusedCommit1.json);

        const state3 = createBridgeState();
        const { port: port3 } = await mountRouter(state3);
        const reusedGet = await reqJson(port3, {
            method: 'GET',
            urlPath: `/bridge/receipt/${reusedReqId}`,
            headers: mkHeaders(port3, null),
        });
        assert.equal(reusedGet.status, 200);
        assert.deepEqual(reusedGet.json, reusedCommit1.json);

        // ensureBridgeRecovered marks state.recoveredRoots on clean root
        const recResult = ensureBridgeRecovered(dirs.root, state3);
        assert.equal(recResult.failed, 0);
        assert.equal(state3.recoveredRoots.has(path.resolve(dirs.root)), true);
    });

    test('reconciles extensions.world when embedded book is skipped with omitted or differing name', t => {
        const dirs = makeTempUserDirs(t);

        // Case 1: embedded character_book.name omitted (uses fallback name) while extensions.world points elsewhere
        const omittedNameBundle = makeMinimalCharacterBundle({
            bundleKind: 'character-with-books',
            character: {
                ...makeMinimalCharacterBundle().character,
                spec: 'chara_card_v3',
                spec_version: '3.0',
                data: {
                    ...makeMinimalCharacterBundle().character.data,
                    name: 'FallbackHero',
                    character_book: {
                        scan_depth: 4,
                        recursive_scanning: false,
                        entries: [makeEntry({ keys: ['moon'], content: 'Embedded lore.' })],
                    },
                    extensions: { world: 'PreExistingLocalBook', keepField: 1 },
                },
            },
        });
        const pOmitted = planBridgeImport(Buffer.from(JSON.stringify(omittedNameBundle), 'utf8'), dirs, {
            decisions: { books: { 'embedded:0': { action: 'skip' } } },
        });
        assert.equal(pOmitted.canCommit, true);
        const cardOmitted = JSON.parse(readCard(pOmitted.plan.filesToWrite.find(f => f.kind === 'character').bytes));
        assert.equal(cardOmitted.data.character_book, undefined);
        assert.equal('world' in cardOmitted.data.extensions, false);
        assert.equal(cardOmitted.data.extensions.keepField, 1);

        // Case 2: embedded character_book.name differs from character.data.extensions.world
        const differingNameBundle = makeMinimalCharacterBundle({
            bundleKind: 'character-with-books',
            character: {
                ...makeMinimalCharacterBundle().character,
                spec: 'chara_card_v3',
                spec_version: '3.0',
                data: {
                    ...makeMinimalCharacterBundle().character.data,
                    name: 'DifferingHero',
                    character_book: {
                        name: 'ActualEmbeddedBook',
                        scan_depth: 4,
                        recursive_scanning: false,
                        entries: [makeEntry({ keys: ['sun'], content: 'Embedded lore.' })],
                    },
                    extensions: { world: 'DifferentLocalWorld', keepField: 2 },
                },
            },
        });
        const pDiff = planBridgeImport(Buffer.from(JSON.stringify(differingNameBundle), 'utf8'), dirs, {
            decisions: { books: { 'embedded:0': { action: 'skip' } } },
        });
        assert.equal(pDiff.canCommit, true);
        const cardDiff = JSON.parse(readCard(pDiff.plan.filesToWrite.find(f => f.kind === 'character').bytes));
        assert.equal(cardDiff.data.character_book, undefined);
        assert.equal('world' in cardDiff.data.extensions, false);
        assert.equal(cardDiff.data.extensions.keepField, 2);
    });

    test('rewrites extensions.world to renamed linked book targetName on local conflict', t => {
        const dirs = makeTempUserDirs(t);

        fs.writeFileSync(path.join(dirs.worlds, 'StarAtlas.json'), JSON.stringify({
            name: 'StarAtlas',
            scan_depth: 4,
            recursive_scanning: false,
            entries: { 0: { key: ['old'], content: 'Pre-existing local atlas', position: 1 } },
        }));

        const linkedRenameBundle = makeMinimalCharacterBundle({
            bundleKind: 'character-with-books',
            character: {
                ...makeMinimalCharacterBundle().character,
                data: {
                    ...makeMinimalCharacterBundle().character.data,
                    name: 'Navigator',
                    extensions: { world: 'StarAtlas', note: 'linked-only' },
                },
            },
            linkedLorebooks: [
                {
                    id: 'atlas-1',
                    name: 'StarAtlas',
                    scan_depth: 4,
                    recursive_scanning: false,
                    entries: [makeEntry({ keys: ['nebula'], content: 'Incoming atlas entry' })],
                },
            ],
        });

        const planned = planBridgeImport(Buffer.from(JSON.stringify(linkedRenameBundle), 'utf8'), dirs, {
            decisions: {
                books: {
                    'linked:0': { action: 'rename', targetName: 'StarAtlas Imported' },
                },
            },
        });
        assert.equal(planned.canCommit, true);
        assert.deepEqual(planned.plan.importedWorldbookIds, ['StarAtlas Imported']);
        const charWrite = planned.plan.filesToWrite.find(f => f.kind === 'character');
        assert.ok(charWrite);
        const writtenCard = JSON.parse(readCard(charWrite.bytes));
        assert.equal(writtenCard.data.extensions.world, 'StarAtlas Imported');
        assert.equal(writtenCard.data.extensions.note, 'linked-only');
    });

    test('removes dangling extensions.world and reconciles mixed active/skipped/dangling extensions.extra_worlds', t => {
        const dirs = makeTempUserDirs(t);

        // 1) Character-only bundle with dangling/unshipped world and extra_worlds -> both removed
        const danglingBundle = makeMinimalCharacterBundle({
            bundleKind: 'character',
            character: {
                ...makeMinimalCharacterBundle().character,
                data: {
                    ...makeMinimalCharacterBundle().character.data,
                    name: 'SoloTraveler',
                    extensions: {
                        world: 'UnshippedLocalWorld',
                        extra_worlds: ['GhostBookA', 'GhostBookB'],
                        custom: 'preserved',
                    },
                },
            },
        });
        const pDangling = planBridgeImport(Buffer.from(JSON.stringify(danglingBundle), 'utf8'), dirs);
        assert.equal(pDangling.canCommit, true);
        const cardDangling = JSON.parse(readCard(pDangling.plan.filesToWrite.find(f => f.kind === 'character').bytes));
        assert.equal('world' in cardDangling.data.extensions, false);
        assert.equal('extra_worlds' in cardDangling.data.extensions, false);
        assert.equal(cardDangling.data.extensions.custom, 'preserved');

        // 2) Mixed active (renamed + duplicate reference), skipped, and dangling entries in extra_worlds
        const mixedBundle = makeMinimalCharacterBundle({
            bundleKind: 'character-with-books',
            character: {
                ...makeMinimalCharacterBundle().character,
                spec: 'chara_card_v3',
                spec_version: '3.0',
                data: {
                    ...makeMinimalCharacterBundle().character.data,
                    name: 'Archivist',
                    character_book: {
                        name: 'EmbeddedCodex',
                        scan_depth: 4,
                        recursive_scanning: false,
                        entries: [makeEntry({ keys: ['codex'], content: 'Codex content' })],
                    },
                    extensions: {
                        world: 'EmbeddedCodex',
                        extra_worlds: ['ActiveBook', 'SkippedBook', 'DanglingBook', 'activebook', 'EmbeddedCodex'],
                    },
                },
            },
            linkedLorebooks: [
                {
                    id: 'b-active',
                    name: 'ActiveBook',
                    scan_depth: 4,
                    recursive_scanning: false,
                    entries: [makeEntry({ keys: ['a'], content: 'Active content' })],
                },
                {
                    id: 'b-skipped',
                    name: 'SkippedBook',
                    scan_depth: 4,
                    recursive_scanning: false,
                    entries: [makeEntry({ keys: ['s'], content: 'Skipped content' })],
                },
            ],
        });
        const pMixed = planBridgeImport(Buffer.from(JSON.stringify(mixedBundle), 'utf8'), dirs, {
            decisions: {
                books: {
                    'embedded:0': { action: 'rename', targetName: 'EmbeddedCodex V2' },
                    'linked:0': { action: 'rename', targetName: 'ActiveBook Renamed' },
                    'linked:1': { action: 'skip' },
                },
            },
        });
        assert.equal(pMixed.canCommit, true);
        const cardMixed = JSON.parse(readCard(pMixed.plan.filesToWrite.find(f => f.kind === 'character').bytes));
        assert.equal(cardMixed.data.extensions.world, 'EmbeddedCodex V2');
        assert.deepEqual(cardMixed.data.extensions.extra_worlds, ['ActiveBook Renamed', 'EmbeddedCodex V2']);
    });

    test('sanitizeBridgeName rejects names that sanitize into forbidden keys such as "__proto__:"', () => {
        assert.throws(
            () => sanitizeBridgeName('__proto__:', 'test'),
            err => err instanceof BridgeError && err.status === 422 && err.code === 'invalid-bridge-name',
        );
    });

    test('B1: failed or pending recovery fails closed, never marks root clean, and blocks subsequent commits', async t => {
        const dirs = makeTempUserDirs(t);
        const state = createBridgeState();

        // 1) Unreadable .bridge-staging -> recoverBridgeStaging returns failed > 0 and does NOT mark root clean
        const stagingBase = path.join(dirs.root, '.bridge-staging');
        fs.mkdirSync(stagingBase, { recursive: true });
        if (process.getuid?.() !== 0) {
            fs.chmodSync(stagingBase, 0o000);
            t.after(() => {
                try { fs.chmodSync(stagingBase, 0o700); } catch { /* ignore */ }
            });
            const unreadableRec = ensureBridgeRecovered(dirs.root, state);
            assert.ok(unreadableRec.failed > 0, 'Unreadable staging dir must fail with failed > 0');
            assert.ok(unreadableRec.warnings.length > 0);
            assert.equal(state.recoveredRoots.has(path.resolve(dirs.root)), false);
            fs.chmodSync(stagingBase, 0o700);
        }

        // 2) Retained corrupt tx dir -> POST /commit fails closed (409 bridge-recovery-pending) with ZERO target writes!
        const corruptTx = path.join(stagingBase, 'tx-corrupt-block');
        fs.mkdirSync(corruptTx, { recursive: true });
        fs.writeFileSync(path.join(corruptTx, 'journal.json'), '{corrupt');

        const app = express();
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'alice' }, directories: dirs };
            req.session = { handle: 'alice', csrfToken: 'b1-csrf' };
            next();
        });
        app.use('/bridge', createBridgeRouter({}, { bridgeState: state }));
        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => server.close(resolve)));
        const port = server.address().port;

        const reqJson = ({ urlPath, body }) => new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                method: 'POST',
                path: urlPath,
                headers: {
                    'Host': `127.0.0.1:${port}`,
                    'Origin': `http://127.0.0.1:${port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    'Content-Length': String(Buffer.byteLength(body)),
                },
            }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try { json = JSON.parse(text); } catch { /* ignore */ }
                    resolve({ status: res.statusCode, json, text });
                });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
        });

        const raw = Buffer.from(JSON.stringify(makeMinimalCharacterBundle()), 'utf8');
        const prev = await reqJson({ urlPath: '/bridge/preview', body: raw });
        assert.equal(prev.status, 200);

        const commitBody = JSON.stringify({
            schemaVersion: 1,
            token: prev.json.token,
            clientRequestId: 'b1-blocked-commit-1',
            decisions: prev.json.decisions,
            options: prev.json.options,
        });
        const commitRes = await reqJson({ urlPath: '/bridge/commit', body: commitBody });
        assert.equal(commitRes.status, 409);
        assert.equal(commitRes.json?.error?.code, 'bridge-recovery-pending');
        assert.equal(state.recoveredRoots.has(path.resolve(dirs.root)), false);
        assert.deepEqual(fs.readdirSync(dirs.characters), []);

        // 3) Directory-validation / I/O error during recovery (non-directory tx-* entry) -> POST /commit fails closed with 500 bridge-recovery-failed!
        const invalidTxFile = path.join(stagingBase, 'tx-not-a-dir');
        fs.writeFileSync(invalidTxFile, 'not-a-dir');
        try {
            const ioFailRes = await reqJson({ urlPath: '/bridge/commit', body: commitBody });
            assert.equal(ioFailRes.status, 500);
            assert.equal(ioFailRes.json?.error?.code, 'bridge-recovery-failed');
            assert.equal(state.recoveredRoots.has(path.resolve(dirs.root)), false);
            assert.deepEqual(fs.readdirSync(dirs.characters), []);
        } finally {
            fs.rmSync(invalidTxFile, { force: true });
        }
    });

    test('B2: plan-conflict enforcement survives token eviction and server restart', async t => {
        const dirs = makeTempUserDirs(t);

        async function mountFreshRouter(bridgeState) {
            const app = express();
            app.use((req, _res, next) => {
                req.user = { profile: { handle: 'alice' }, directories: dirs };
                req.session = { handle: 'alice', csrfToken: 'b2-session-csrf' };
                next();
            });
            app.use('/bridge', createBridgeRouter({}, { bridgeState }));
            const server = http.createServer(app);
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            t.after(() => new Promise(resolve => server.close(resolve)));
            return server.address().port;
        }

        function reqJson(port, { method = 'POST', urlPath, body = null }) {
            return new Promise((resolve, reject) => {
                const headers = {
                    'Host': `127.0.0.1:${port}`,
                    'Origin': `http://127.0.0.1:${port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    ...(body !== null ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
                };
                const req = http.request({ hostname: '127.0.0.1', port, method, path: urlPath, headers }, res => {
                    const chunks = [];
                    res.on('data', c => chunks.push(c));
                    res.on('end', () => {
                        const text = Buffer.concat(chunks).toString('utf8');
                        let json = null;
                        try { json = JSON.parse(text); } catch { /* ignore */ }
                        resolve({ status: res.statusCode, json, text });
                    });
                });
                req.on('error', reject);
                if (body !== null) req.write(body);
                req.end();
            });
        }

        // 1) Preview and commit Plan A on instance 1
        const port1 = await mountFreshRouter(createBridgeState());
        const rawA = Buffer.from(JSON.stringify(makeMinimalCharacterBundle({
            character: {
                ...makeMinimalCharacterBundle().character,
                data: { ...makeMinimalCharacterBundle().character.data, name: 'RestartPlanA' },
            },
        })), 'utf8');
        const prevA = await reqJson(port1, { urlPath: '/bridge/preview', body: rawA });
        assert.equal(prevA.status, 200);

        const reqId = 'b2-restart-req-1';
        const exactBodyA = JSON.stringify({
            schemaVersion: 1,
            token: prevA.json.token,
            clientRequestId: reqId,
            decisions: prevA.json.decisions,
            options: prevA.json.options,
        });
        const commit1 = await reqJson(port1, { urlPath: '/bridge/commit', body: exactBodyA });
        assert.equal(commit1.status, 200);

        // 2) Simulate server restart (brand-new empty createBridgeState -> preview token is NOT in memory!)
        const port2 = await mountFreshRouter(createBridgeState());

        // (a) Replay exact same clientRequestId + same token + same decisions/options -> 200 identical receipt
        const replayExact = await reqJson(port2, { urlPath: '/bridge/commit', body: exactBodyA });
        assert.equal(replayExact.status, 200);
        assert.deepEqual(replayExact.json, commit1.json);

        // (b) Replay same clientRequestId with syntactically valid UNKNOWN 64-hex token -> 409 receipt-plan-conflict
        const unknownTokenBody = JSON.stringify({
            schemaVersion: 1,
            token: 'f'.repeat(64),
            clientRequestId: reqId,
            decisions: prevA.json.decisions,
            options: prevA.json.options,
        });
        const replayUnknownToken = await reqJson(port2, { urlPath: '/bridge/commit', body: unknownTokenBody });
        assert.equal(replayUnknownToken.status, 409);
        assert.equal(replayUnknownToken.json?.error?.code, 'receipt-plan-conflict');

        // (c) Replay same clientRequestId + same token + altered options -> 409 receipt-plan-conflict
        const alteredOptionsBody = JSON.stringify({
            schemaVersion: 1,
            token: prevA.json.token,
            clientRequestId: reqId,
            decisions: prevA.json.decisions,
            options: { ...prevA.json.options, basicCharactersOnly: true },
        });
        const replayAlteredOptions = await reqJson(port2, { urlPath: '/bridge/commit', body: alteredOptionsBody });
        assert.equal(replayAlteredOptions.status, 409);
        assert.equal(replayAlteredOptions.json?.error?.code, 'receipt-plan-conflict');

        // (d) Legacy receipt lacking tokenHash/submittedFingerprint -> POST retry fails closed with 409 (GET still 200)
        const legacyReqId = 'b2-legacy-receipt-1';
        const receiptsDir = path.join(dirs.root, '.bridge-staging', 'receipts');
        const legacyReceipt = {
            schemaVersion: BRIDGE_SCHEMA_VERSION,
            receiptId: 'rcpt_abcdef0123456789abcdef01',
            clientRequestId: legacyReqId,
            committedAt: '2026-12-24T00:00:00.000Z',
            sessionBinding: computeSessionBinding(
                dirs.root,
                sha256(JSON.stringify([path.resolve(dirs.root), 'alice', 'alice', '', 'b2-session-csrf'])),
            ),
            planDigest: 'a'.repeat(64),
            response: {
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                receiptId: 'rcpt_abcdef0123456789abcdef01',
                clientRequestId: legacyReqId,
                importedCharacterId: 'RestartPlanA.png',
                importedWorldbookIds: [],
                reusedIds: { character: null, worldbooks: [] },
                createdIds: { character: 'RestartPlanA.png', worldbooks: [] },
                skippedIds: [],
                recommendedWorkOptions: { useWritingTiming: false, useWritingWorldInfo: false, basicCharactersOnly: false },
                notices: [],
            },
        };
        fs.writeFileSync(path.join(receiptsDir, `${sha256(legacyReqId)}.json`), JSON.stringify(legacyReceipt, null, 2));

        const legacyPostRetry = await reqJson(port2, {
            urlPath: '/bridge/commit',
            body: JSON.stringify({
                schemaVersion: 1,
                token: 'e'.repeat(64),
                clientRequestId: legacyReqId,
                decisions: {},
                options: {},
            }),
        });
        assert.equal(legacyPostRetry.status, 409);
        assert.equal(legacyPostRetry.json?.error?.code, 'receipt-plan-conflict');

        const legacyGet = await reqJson(port2, { method: 'GET', urlPath: `/bridge/receipt/${legacyReqId}` });
        assert.equal(legacyGet.status, 200);
        assert.equal(legacyGet.json.receiptId, legacyReceipt.receiptId);
    });

    test('B3: validateV2JournalEnvelope rejects mismatched receipt.clientRequestId, legacy embedded receipt, mismatched txId, and bad committing entries BEFORE recovery', t => {
        const dirs = makeTempUserDirs(t);
        const stagingBase = path.join(dirs.root, '.bridge-staging');
        const receiptsDir = path.join(stagingBase, 'receipts');

        const mkReceipt = (clientRequestId, receiptHex) => {
            const receiptId = `rcpt_${receiptHex.padEnd(24, '0').slice(0, 24)}`;
            return {
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                receiptId,
                clientRequestId,
                committedAt: '2026-12-24T00:00:00.000Z',
                sessionBinding: computeSessionBinding(dirs.root, 'b3-sess'),
                planDigest: 'a'.repeat(64),
                tokenHash: 'b'.repeat(64),
                submittedFingerprint: 'c'.repeat(64),
                response: {
                    schemaVersion: BRIDGE_SCHEMA_VERSION,
                    receiptId,
                    clientRequestId,
                    importedCharacterId: null,
                    importedWorldbookIds: [],
                    reusedIds: { character: null, worldbooks: [] },
                    createdIds: { character: null, worldbooks: [] },
                    skippedIds: [],
                    recommendedWorkOptions: { useWritingTiming: false, useWritingWorldInfo: false, basicCharactersOnly: false },
                    notices: [],
                },
            };
        };

        // 1) Committed v2 journal with mismatched receipt.clientRequestId
        const txMismatchClient = path.join(stagingBase, 'tx-mismatch-client');
        fs.mkdirSync(txMismatchClient, { recursive: true });
        fs.writeFileSync(path.join(txMismatchClient, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'mismatch-client',
            clientRequestId: 'req-journal-a',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committed',
            files: [],
            receipt: mkReceipt('req-receipt-b', '1111'),
        }));

        // 2) Legacy schemaVersion (1) committed journal carrying an embedded valid receipt
        const txLegacyWithReceipt = path.join(stagingBase, 'tx-legacy-with-receipt');
        fs.mkdirSync(txLegacyWithReceipt, { recursive: true });
        fs.writeFileSync(path.join(txLegacyWithReceipt, 'journal.json'), JSON.stringify({
            schemaVersion: 1,
            txId: 'legacy-with-receipt',
            clientRequestId: 'req-legacy-embedded',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committed',
            files: [],
            receipt: mkReceipt('req-legacy-embedded', '2222'),
        }));

        // 3) Committed v2 journal whose txId does not match directory name
        const txWrongDir = path.join(stagingBase, 'tx-dir-actual');
        fs.mkdirSync(txWrongDir, { recursive: true });
        fs.writeFileSync(path.join(txWrongDir, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'different-tx-id',
            clientRequestId: 'req-wrong-dir',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committed',
            files: [],
            receipt: mkReceipt('req-wrong-dir', '3333'),
        }));

        // 4) Committing v2 journal with a valid file[0] AND invalid file[1] (missing stagedDev/stagedIno)
        //    -> Envelope validation MUST fail BEFORE file[0] is unlinked!
        const txPartialInvalid = path.join(stagingBase, 'tx-partial-invalid');
        fs.mkdirSync(txPartialInvalid, { recursive: true });
        const keepBytes = Buffer.from('{"name":"EnvelopeKeep","entries":{}}', 'utf8');
        const staged0 = path.join(txPartialInvalid, 'staged-0.json');
        const final0 = path.join(dirs.worlds, 'EnvelopeKeep.json');
        fs.writeFileSync(staged0, keepBytes);
        fs.linkSync(staged0, final0);
        const st0 = fs.lstatSync(staged0, { bigint: true });
        fs.writeFileSync(path.join(txPartialInvalid, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'partial-invalid',
            clientRequestId: 'req-partial-invalid',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committing',
            files: [
                {
                    kind: 'worldbook',
                    id: 'EnvelopeKeep',
                    stagedRelPath: 'staged-0.json',
                    finalRelPath: 'worlds/EnvelopeKeep.json',
                    sha256: sha256(keepBytes),
                    bytesLength: keepBytes.length,
                    stagedDev: String(st0.dev),
                    stagedIno: String(st0.ino),
                },
                {
                    kind: 'worldbook',
                    id: 'MissingStat',
                    stagedRelPath: 'staged-1.json',
                    finalRelPath: 'worlds/MissingStat.json',
                    sha256: sha256(keepBytes),
                    bytesLength: keepBytes.length,
                    // Missing stagedDev & stagedIno in committing journal!
                },
            ],
        }));

        const rec = recoverBridgeStaging(dirs.root);
        assert.equal(rec.recovered, 0);
        assert.equal(rec.failed, 0);
        assert.equal(rec.retainedTxDirs.length, 4);
        assert.deepEqual(rec.restoredReceipts, []);
        assert.deepEqual(rec.removedFiles, []);

        // None of the receipts were persisted, none of the txDirs were deleted, and final0 was NOT unlinked!
        assert.equal(fs.existsSync(receiptsDir), false);
        assert.equal(fs.existsSync(txMismatchClient), true);
        assert.equal(fs.existsSync(txLegacyWithReceipt), true);
        assert.equal(fs.existsSync(txWrongDir), true);
        assert.equal(fs.existsSync(txPartialInvalid), true);
        assert.equal(fs.existsSync(final0), true);
        assert.ok(rec.retainedTxDirs.some(r => r.txName === 'tx-mismatch-client' && r.reason === 'journal-receipt-mismatch'));
        assert.ok(rec.retainedTxDirs.some(r => r.txName === 'tx-legacy-with-receipt' && r.reason === 'legacy-journal-schema-version'));
        assert.ok(rec.retainedTxDirs.some(r => r.txName === 'tx-dir-actual' && r.reason === 'journal-txid-mismatch'));
        assert.ok(rec.retainedTxDirs.some(r => r.txName === 'tx-partial-invalid' && r.reason === 'invalid-journal-file-entry'));
    });

    test('B4 + rollback accuracy: rejects symlinked .bridge-staging, receipts, and worlds with zero out-of-root writes/deletions, and reports incomplete rollback', async t => {
        const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-outside-'));
        t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
        const outsideSentinel = path.join(outsideDir, 'OutsideKeep.json');
        const sentinelBytes = Buffer.from('{"name":"OutsideKeep","entries":{}}', 'utf8');
        fs.writeFileSync(outsideSentinel, sentinelBytes);

        async function mountForDirs(dirs, extraOpts = {}) {
            const app = express();
            app.use((req, _res, next) => {
                req.user = { profile: { handle: 'alice' }, directories: dirs };
                req.session = { handle: 'alice', csrfToken: 'b4-csrf' };
                next();
            });
            app.use('/bridge', createBridgeRouter({}, { bridgeState: createBridgeState(), ...extraOpts }));
            const server = http.createServer(app);
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            t.after(() => new Promise(resolve => server.close(resolve)));
            return server.address().port;
        }

        function reqJson(port, { method = 'POST', urlPath, body = null }) {
            return new Promise((resolve, reject) => {
                const headers = {
                    'Host': `127.0.0.1:${port}`,
                    'Origin': `http://127.0.0.1:${port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    ...(body !== null ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
                };
                const req = http.request({ hostname: '127.0.0.1', port, method, path: urlPath, headers }, res => {
                    const chunks = [];
                    res.on('data', c => chunks.push(c));
                    res.on('end', () => {
                        const text = Buffer.concat(chunks).toString('utf8');
                        let json = null;
                        try { json = JSON.parse(text); } catch { /* ignore */ }
                        resolve({ status: res.statusCode, json, text });
                    });
                });
                req.on('error', reject);
                if (body !== null) req.write(body);
                req.end();
            });
        }

        const charRaw = Buffer.from(JSON.stringify(makeMinimalCharacterBundle()), 'utf8');
        const loreRaw = Buffer.from(JSON.stringify(makeMinimalLorebookBundle([makeEntry()])), 'utf8');

        // 1) Symlinked .bridge-staging -> recoverBridgeStaging fails closed, POST /commit & GET /receipt reject with 409!
        {
            const dirs = makeTempUserDirs(t);
            fs.symlinkSync(outsideDir, path.join(dirs.root, '.bridge-staging'));

            const rec = recoverBridgeStaging(dirs.root);
            assert.ok(rec.failed > 0);
            assert.deepEqual(fs.readdirSync(outsideDir), ['OutsideKeep.json']);

            const port = await mountForDirs(dirs);
            const prev = await reqJson(port, { urlPath: '/bridge/preview', body: charRaw });
            assert.equal(prev.status, 200);

            const commitBody = JSON.stringify({
                schemaVersion: 1,
                token: prev.json.token,
                clientRequestId: 'b4-sym-staging-1',
                decisions: prev.json.decisions,
                options: prev.json.options,
            });
            const commitRes = await reqJson(port, { urlPath: '/bridge/commit', body: commitBody });
            assert.equal(commitRes.status, 409);
            assert.equal(commitRes.json?.error?.code, 'bridge-symlink-rejected');

            const getRes = await reqJson(port, { method: 'GET', urlPath: '/bridge/receipt/b4-sym-staging-1' });
            assert.equal(getRes.status, 409);
            assert.equal(getRes.json?.error?.code, 'bridge-symlink-rejected');

            assert.deepEqual(fs.readdirSync(outsideDir), ['OutsideKeep.json']);
            assert.deepEqual(fs.readdirSync(dirs.characters), []);
        }

        // 2) Symlinked .bridge-staging/receipts -> recoverBridgeStaging fails closed, POST /commit & GET /receipt reject with 409!
        {
            const dirs = makeTempUserDirs(t);
            const stagingBase = path.join(dirs.root, '.bridge-staging');
            fs.mkdirSync(stagingBase, { recursive: true });
            fs.symlinkSync(outsideDir, path.join(stagingBase, 'receipts'));

            const rec = recoverBridgeStaging(dirs.root);
            assert.ok(rec.failed > 0);
            assert.deepEqual(fs.readdirSync(outsideDir), ['OutsideKeep.json']);

            const port = await mountForDirs(dirs);
            const prev = await reqJson(port, { urlPath: '/bridge/preview', body: charRaw });
            assert.equal(prev.status, 200);

            const commitBody = JSON.stringify({
                schemaVersion: 1,
                token: prev.json.token,
                clientRequestId: 'b4-sym-receipts-1',
                decisions: prev.json.decisions,
                options: prev.json.options,
            });
            const commitRes = await reqJson(port, { urlPath: '/bridge/commit', body: commitBody });
            assert.equal(commitRes.status, 409);
            assert.equal(commitRes.json?.error?.code, 'bridge-symlink-rejected');

            const getRes = await reqJson(port, { method: 'GET', urlPath: '/bridge/receipt/b4-sym-receipts-1' });
            assert.equal(getRes.status, 409);
            assert.equal(getRes.json?.error?.code, 'bridge-symlink-rejected');

            assert.deepEqual(fs.readdirSync(outsideDir), ['OutsideKeep.json']);
        }

        // 3) Symlinked worlds -> POST /preview rejects 409, and recovery on symlinked worlds refuses deletion of outside file!
        {
            const dirs = makeTempUserDirs(t);
            fs.rmSync(dirs.worlds, { recursive: true, force: true });
            fs.symlinkSync(outsideDir, dirs.worlds);

            const port = await mountForDirs(dirs);
            const prev = await reqJson(port, { urlPath: '/bridge/preview', body: loreRaw });
            assert.equal(prev.status, 409);
            assert.equal(prev.json?.error?.code, 'bridge-symlink-rejected');

            // Even if a hardlink existed from staging into outsideDir via symlinked worlds, rollback MUST NOT delete it!
            const txDir = path.join(dirs.root, '.bridge-staging', 'tx-sym-worlds-rb');
            fs.mkdirSync(txDir, { recursive: true });
            const stagedFile = path.join(txDir, 'staged-0.json');
            fs.linkSync(outsideSentinel, stagedFile);
            const st = fs.lstatSync(stagedFile, { bigint: true });
            fs.writeFileSync(path.join(txDir, 'journal.json'), JSON.stringify({
                schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
                txId: 'sym-worlds-rb',
                clientRequestId: 'req-sym-worlds-rb',
                createdAt: '2026-12-24T00:00:00.000Z',
                state: 'committing',
                files: [{
                    kind: 'worldbook',
                    id: 'OutsideKeep',
                    stagedRelPath: 'staged-0.json',
                    finalRelPath: 'worlds/OutsideKeep.json',
                    sha256: sha256(sentinelBytes),
                    bytesLength: sentinelBytes.length,
                    stagedDev: String(st.dev),
                    stagedIno: String(st.ino),
                }],
            }));

            const rec = recoverBridgeStaging(dirs.root);
            assert.equal(rec.recovered, 0);
            assert.equal(rec.failed, 0);
            assert.equal(rec.retainedTxDirs.length, 1);
            assert.deepEqual(rec.removedFiles, []);
            assert.equal(fs.existsSync(outsideSentinel), true);
            assert.deepEqual(fs.readFileSync(outsideSentinel), sentinelBytes);
            assert.equal(fs.existsSync(txDir), true);
        }

        // 4) Non-blocking rollback accuracy: if staged evidence disappears before rollback, error reports rollbackIncomplete!
        {
            const dirs = makeTempUserDirs(t);
            const twoBookBundle = makeMinimalCharacterBundle({
                bundleKind: 'character-with-books',
                linkedLorebooks: [
                    {
                        id: 'book-a',
                        name: 'RollbackBookA',
                        scan_depth: 4,
                        recursive_scanning: false,
                        entries: [makeEntry({ keys: ['alpha'], content: 'Alpha' })],
                    },
                ],
            });
            const rawTwo = Buffer.from(JSON.stringify(twoBookBundle), 'utf8');
            const port = await mountForDirs(dirs, {
                onBeforeCommitFile: ({ index, txDir }) => {
                    if (index === 1) {
                        // Remove staged-0.json so rollback of file 0 cannot prove ownership and must preserve + retain!
                        fs.rmSync(path.join(txDir, 'staged-0.json'), { force: true });
                        throw new Error('Simulated failure with incomplete rollback evidence');
                    }
                },
            });

            const prev = await reqJson(port, { urlPath: '/bridge/preview', body: rawTwo });
            assert.equal(prev.status, 200);
            const commitBody = JSON.stringify({
                schemaVersion: 1,
                token: prev.json.token,
                clientRequestId: 'nb1-incomplete-rollback',
                decisions: prev.json.decisions,
                options: prev.json.options,
            });
            const failRes = await reqJson(port, { urlPath: '/bridge/commit', body: commitBody });
            assert.equal(failRes.status, 500);
            assert.equal(failRes.json?.error?.code, 'bridge-commit-failed');
            assert.equal(failRes.json?.error?.details?.rollbackIncomplete, true);
            assert.match(failRes.json?.error?.message || '', /部分回滚未完全完成/);
            // Staging tx dir must be retained for inspection!
            const remainingTxs = fs.readdirSync(path.join(dirs.root, '.bridge-staging')).filter(n => n.startsWith('tx-'));
            assert.equal(remainingTxs.length, 1);
        }
    });

    test('RB1 + NB1: rejects receipt-bearing uncommitted (staging & committing) journals without unlinking hardlinks or mutating receipts, and blocks POST /commit with 409', async t => {
        const dirs = makeTempUserDirs(t);
        const state = createBridgeState();
        const stagingBase = path.join(dirs.root, '.bridge-staging');
        const receiptsDir = path.join(stagingBase, 'receipts');

        const makeValidReceipt = (clientRequestId, receiptHex, worldName) => {
            const receiptId = `rcpt_${receiptHex.padEnd(24, '0').slice(0, 24)}`;
            return {
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                receiptId,
                clientRequestId,
                committedAt: '2026-12-24T00:00:00.000Z',
                sessionBinding: computeSessionBinding(dirs.root, 'sess-rb1'),
                planDigest: 'a'.repeat(64),
                response: {
                    schemaVersion: BRIDGE_SCHEMA_VERSION,
                    receiptId,
                    clientRequestId,
                    importedCharacterId: null,
                    importedWorldbookIds: [worldName],
                    reusedIds: { character: null, worldbooks: [] },
                    createdIds: { character: null, worldbooks: [worldName] },
                    skippedIds: [],
                    recommendedWorkOptions: { useWritingTiming: false, useWritingWorldInfo: false, basicCharactersOnly: false },
                    notices: [],
                },
            };
        };

        // 1) state: 'staging' carrying a structurally valid matching receipt + real hardlinked target file
        const txStaging = path.join(stagingBase, 'tx-rb1-staging');
        fs.mkdirSync(txStaging, { recursive: true });
        const stagingBytes = Buffer.from('{"name":"KeepStaging","entries":{}}', 'utf8');
        const stagingStaged = path.join(txStaging, 'staged-0.json');
        const stagingFinal = path.join(dirs.worlds, 'KeepStaging.json');
        fs.writeFileSync(stagingStaged, stagingBytes);
        fs.linkSync(stagingStaged, stagingFinal);
        const stStaging = fs.lstatSync(stagingStaged, { bigint: true });
        fs.writeFileSync(path.join(txStaging, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'rb1-staging',
            clientRequestId: 'req-rb1-staging',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'staging',
            files: [{
                kind: 'worldbook',
                id: 'KeepStaging',
                stagedRelPath: 'staged-0.json',
                finalRelPath: 'worlds/KeepStaging.json',
                sha256: sha256(stagingBytes),
                bytesLength: stagingBytes.length,
                stagedDev: String(stStaging.dev),
                stagedIno: String(stStaging.ino),
            }],
            receipt: makeValidReceipt('req-rb1-staging', 'aaaa', 'KeepStaging'),
        }));

        // 2) state: 'committing' carrying a structurally valid matching receipt + real hardlinked target file
        const txCommitting = path.join(stagingBase, 'tx-rb1-committing');
        fs.mkdirSync(txCommitting, { recursive: true });
        const committingBytes = Buffer.from('{"name":"KeepCommitting","entries":{}}', 'utf8');
        const committingStaged = path.join(txCommitting, 'staged-0.json');
        const committingFinal = path.join(dirs.worlds, 'KeepCommitting.json');
        fs.writeFileSync(committingStaged, committingBytes);
        fs.linkSync(committingStaged, committingFinal);
        const stCommitting = fs.lstatSync(committingStaged, { bigint: true });
        fs.writeFileSync(path.join(txCommitting, 'journal.json'), JSON.stringify({
            schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
            txId: 'rb1-committing',
            clientRequestId: 'req-rb1-committing',
            createdAt: '2026-12-24T00:00:00.000Z',
            state: 'committing',
            files: [{
                kind: 'worldbook',
                id: 'KeepCommitting',
                stagedRelPath: 'staged-0.json',
                finalRelPath: 'worlds/KeepCommitting.json',
                sha256: sha256(committingBytes),
                bytesLength: committingBytes.length,
                stagedDev: String(stCommitting.dev),
                stagedIno: String(stCommitting.ino),
            }],
            receipt: makeValidReceipt('req-rb1-committing', 'bbbb', 'KeepCommitting'),
        }));

        const rec = ensureBridgeRecovered(dirs.root, state);
        assert.equal(rec.recovered, 0);
        assert.equal(rec.failed, 0);
        assert.deepEqual(rec.removedFiles, []);
        assert.deepEqual(rec.restoredReceipts, []);
        assert.equal(rec.retainedTxDirs.length, 2);
        assert.ok(rec.retainedTxDirs.some(r => r.txName === 'tx-rb1-staging' && r.reason === 'uncommitted-journal-has-receipt'));
        assert.ok(rec.retainedTxDirs.some(r => r.txName === 'tx-rb1-committing' && r.reason === 'uncommitted-journal-has-receipt'));
        assert.equal(state.recoveredRoots.has(path.resolve(dirs.root)), false);

        // Hardlinked targets untouched, txDirs retained, zero receipt mutations!
        assert.equal(fs.existsSync(stagingFinal), true);
        assert.deepEqual(fs.readFileSync(stagingFinal), stagingBytes);
        assert.equal(fs.existsSync(committingFinal), true);
        assert.deepEqual(fs.readFileSync(committingFinal), committingBytes);
        assert.equal(fs.existsSync(txStaging), true);
        assert.equal(fs.existsSync(txCommitting), true);
        assert.equal(fs.existsSync(receiptsDir), false);

        // Subsequent POST /commit must fail closed with 409 bridge-recovery-pending!
        const app = express();
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'alice' }, directories: dirs };
            req.session = { handle: 'alice', csrfToken: 'rb1-csrf' };
            next();
        });
        app.use('/bridge', createBridgeRouter({}, { bridgeState: state }));
        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => server.close(resolve)));
        const port = server.address().port;

        const reqJson = ({ urlPath, body }) => new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                method: 'POST',
                path: urlPath,
                headers: {
                    'Host': `127.0.0.1:${port}`,
                    'Origin': `http://127.0.0.1:${port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    'Content-Length': String(Buffer.byteLength(body)),
                },
            }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try { json = JSON.parse(text); } catch { /* ignore */ }
                    resolve({ status: res.statusCode, json, text });
                });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
        });

        const raw = Buffer.from(JSON.stringify(makeMinimalCharacterBundle()), 'utf8');
        const prev = await reqJson({ urlPath: '/bridge/preview', body: raw });
        assert.equal(prev.status, 200);

        const commitRes = await reqJson({
            urlPath: '/bridge/commit',
            body: JSON.stringify({
                schemaVersion: 1,
                token: prev.json.token,
                clientRequestId: 'rb1-blocked-commit-1',
                decisions: prev.json.decisions,
                options: prev.json.options,
            }),
        });
        assert.equal(commitRes.status, 409);
        assert.equal(commitRes.json?.error?.code, 'bridge-recovery-pending');
        assert.deepEqual(fs.readdirSync(dirs.characters), []);
    });

    test('RB2 parity: isSafeReceiptId and validateSanitizedReceiptRecord enforce exact 1..255 length and reject surrounding whitespace', () => {
        const id255 = 'a'.repeat(255);
        const id256 = 'a'.repeat(256);

        assert.equal(isSafeReceiptId(id255), true);
        assert.equal(isSafeReceiptId(id256), false);
        assert.equal(isSafeReceiptId(''), false);
        assert.equal(isSafeReceiptId(' Astra'), false);
        assert.equal(isSafeReceiptId('Astra '), false);
        assert.equal(isSafeReceiptId(' Astra '), false);
        assert.equal(isSafeReceiptId('\tAstra'), false);
        assert.equal(isSafeReceiptId('Astra\n'), false);
        assert.equal(isSafeReceiptId('Astra\u0000'), false);
        assert.equal(isSafeReceiptId('../Astra'), false);
        assert.equal(isSafeReceiptId('a/b'), false);
        assert.equal(isSafeReceiptId('a\\b'), false);

        const makeRecord = (responseOverrides = {}) => ({
            schemaVersion: BRIDGE_SCHEMA_VERSION,
            receiptId: 'rcpt_0123456789abcdef01234567',
            clientRequestId: 'req-rb2-parity-001',
            committedAt: '2026-12-24T00:00:00.000Z',
            sessionBinding: 'a'.repeat(64),
            planDigest: 'b'.repeat(64),
            tokenHash: 'c'.repeat(64),
            submittedFingerprint: 'd'.repeat(64),
            response: {
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                receiptId: 'rcpt_0123456789abcdef01234567',
                clientRequestId: 'req-rb2-parity-001',
                importedCharacterId: id255,
                importedWorldbookIds: [id255],
                reusedIds: { character: null, worldbooks: [] },
                createdIds: { character: id255, worldbooks: [id255] },
                skippedIds: [`worldbook:${'w'.repeat(245)}`],
                recommendedWorkOptions: {
                    useWritingTiming: false,
                    useWritingWorldInfo: false,
                    basicCharactersOnly: false,
                },
                notices: [],
                ...responseOverrides,
            },
        });

        // Exact 255-char identifiers pass
        assert.notEqual(validateSanitizedReceiptRecord(makeRecord()), null);

        // 256-char identifiers rejected across all receipt ID fields
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ importedCharacterId: id256 })), null);
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ importedWorldbookIds: [id256] })), null);
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ reusedIds: { character: id256, worldbooks: [] } })), null);
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ createdIds: { character: null, worldbooks: [id256] } })), null);
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ skippedIds: [`worldbook:${'w'.repeat(246)}`] })), null);

        // Surrounding whitespace rejected across receipt ID fields
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ importedCharacterId: ' Astra.png' })), null);
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ importedCharacterId: 'Astra.png ' })), null);
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ importedWorldbookIds: [' Astra'] })), null);
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ reusedIds: { character: null, worldbooks: [' Astra'] } })), null);
        assert.equal(validateSanitizedReceiptRecord(makeRecord({ skippedIds: [' character:Astra'] })), null);
    });

    test('RB2 parity: semantically identical existing local worldbook or character with leading space is treated as local-exists conflict and rename commits cleanly', async t => {
        const dirs = makeTempUserDirs(t);
        const bookBundle = makeMinimalLorebookBundle([makeEntry()], {
            linkedLorebooks: [
                {
                    id: 'book-astra',
                    name: 'Astra',
                    scan_depth: 4,
                    token_budget: 2048,
                    recursive_scanning: false,
                    entries: [makeEntry()],
                },
            ],
        });
        const rawBook = Buffer.from(JSON.stringify(bookBundle), 'utf8');

        // Obtain the exact semantically identical ST worldbook bytes from a clean plan
        const cleanBookPlan = planBridgeImport(rawBook, dirs);
        assert.equal(cleanBookPlan.books[0].status, 'create');
        const identicalWorldBytes = cleanBookPlan.plan.filesToWrite[0].bytes;

        // Place semantically identical worldbook under an unsafe filename with leading space
        fs.writeFileSync(path.join(dirs.worlds, ' Astra.json'), identicalWorldBytes);

        // Planning must NOT allow identical reuse of ' Astra'
        const conflictPlan = planBridgeImport(rawBook, dirs);
        assert.equal(conflictPlan.canCommit, false);
        assert.equal(conflictPlan.blockReason, 'unresolved-conflicts');
        assert.equal(conflictPlan.books[0].status, 'conflict');
        assert.equal(conflictPlan.books[0].conflictType, 'local-exists');
        assert.equal(conflictPlan.books[0].existingName, ' Astra');
        assert.equal(conflictPlan.conflicts.length, 1);
        assert.deepEqual(conflictPlan.conflicts[0], {
            kind: 'worldbook',
            key: 'linked:0',
            originalName: 'Astra',
            targetName: 'Astra',
            conflictType: 'local-exists',
            existingName: ' Astra',
        });

        // Choosing rename commits cleanly through HTTP router with a strictly valid receipt
        const app = express();
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'alice' }, directories: dirs };
            req.session = { handle: 'alice', csrfToken: 'rb2-rename-csrf' };
            next();
        });
        app.use('/bridge', createBridgeRouter({}, { bridgeState: createBridgeState() }));
        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => server.close(resolve)));
        const port = server.address().port;

        const reqJson = ({ urlPath, body, extraHeaders = {} }) => new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                method: 'POST',
                path: urlPath,
                headers: {
                    'Host': `127.0.0.1:${port}`,
                    'Origin': `http://127.0.0.1:${port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    'Content-Length': String(Buffer.byteLength(body)),
                    ...extraHeaders,
                },
            }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try { json = JSON.parse(text); } catch { /* ignore */ }
                    resolve({ status: res.statusCode, json, text });
                });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
        });

        const renameDecisions = { books: { 'linked:0': { action: 'rename', targetName: 'Astra Renamed' } } };
        const prev = await reqJson({
            urlPath: '/bridge/preview',
            body: rawBook,
            extraHeaders: {
                'X-Bridge-Options': Buffer.from(JSON.stringify({ decisions: renameDecisions }), 'utf8').toString('base64'),
            },
        });
        assert.equal(prev.status, 200);
        assert.equal(prev.json.canCommit, true);
        assert.equal(prev.json.books[0].status, 'create');
        assert.equal(prev.json.books[0].finalName, 'Astra Renamed');

        const commitRes = await reqJson({
            urlPath: '/bridge/commit',
            body: JSON.stringify({
                schemaVersion: 1,
                token: prev.json.token,
                clientRequestId: 'rb2-rename-commit-1',
                decisions: prev.json.decisions,
                options: prev.json.options,
            }),
        });
        assert.equal(commitRes.status, 200);
        assert.deepEqual(commitRes.json.importedWorldbookIds, ['Astra Renamed']);
        assert.deepEqual(commitRes.json.createdIds, { character: null, worldbooks: ['Astra Renamed'] });
        assert.deepEqual(commitRes.json.reusedIds, { character: null, worldbooks: [] });
        assert.equal(fs.existsSync(path.join(dirs.worlds, ' Astra.json')), true);
        assert.equal(fs.existsSync(path.join(dirs.worlds, 'Astra Renamed.json')), true);

        // Same check for character card with leading space (' Astra.png')
        const charDirs = makeTempUserDirs(t);
        const charBundle = makeMinimalCharacterBundle();
        charBundle.character.data.name = 'Astra';
        const rawChar = Buffer.from(JSON.stringify(charBundle), 'utf8');
        const cleanCharPlan = planBridgeImport(rawChar, charDirs);
        assert.equal(cleanCharPlan.character.status, 'create');
        fs.writeFileSync(path.join(charDirs.characters, ' Astra.png'), cleanCharPlan.plan.filesToWrite[0].bytes);

        const charConflictPlan = planBridgeImport(rawChar, charDirs);
        assert.equal(charConflictPlan.canCommit, false);
        assert.equal(charConflictPlan.blockReason, 'unresolved-conflicts');
        assert.equal(charConflictPlan.character.status, 'conflict');
        assert.equal(charConflictPlan.character.conflictType, 'local-exists');
        assert.equal(charConflictPlan.character.existingFilename, ' Astra.png');
        assert.deepEqual(charConflictPlan.conflicts[0], {
            kind: 'character',
            key: 'character',
            originalName: 'Astra',
            targetName: 'Astra',
            conflictType: 'local-exists',
            existingName: ' Astra',
        });
    });
});
