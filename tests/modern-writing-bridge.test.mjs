import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';

import extractPngChunks from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';

import encodePng from '../src/png/encode.js';
import { read as readCard } from '../src/character-card-parser.js';
import {
    BRIDGE_SCHEMA,
    BRIDGE_SCHEMA_VERSION,
    BridgeError,
    MAX_BRIDGE_BYTES,
    buildPlaceholderAvatarPng,
    embedCharacterCardPng,
    normalizeCollisionKey,
    parseBridgeOptionsHeader,
    parseStrictJson,
    planBridgeImport,
    recoverBridgeStaging,
    sanitizeBridgeName,
    validateAndCleanAvatar,
    validateBridgeBundle,
} from '../src/conversation/workspace/bridge.js';

const MANIFEST_DIR = '/tmp/wave2-bridge-contract';
const MANIFEST_PATH = path.join(MANIFEST_DIR, 'manifest.json');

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
// 1. Real Hentai-Park Contract Manifest Byte-Level Verification (4+ & 6-)
// ============================================================================

describe('Real Hentai-Park contract manifest (/tmp/wave2-bridge-contract)', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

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

    test('recoverBridgeStaging cleans uncommitted partial files by exact SHA-256 and never deletes pre-existing files', t => {
        const dirs = makeTempUserDirs(t);
        const preExistingPath = path.join(dirs.worlds, 'KeepMe.json');
        const partialNewPath = path.join(dirs.worlds, 'PartialNew.json');
        const committedKeepPath = path.join(dirs.worlds, 'CommittedKeep.json');

        const preExistingBytes = Buffer.from('{"name":"KeepMe","entries":{}}', 'utf8');
        const partialBytes = Buffer.from('{"name":"PartialNew","entries":{}}', 'utf8');
        const committedBytes = Buffer.from('{"name":"CommittedKeep","entries":{}}', 'utf8');

        fs.writeFileSync(preExistingPath, preExistingBytes);
        fs.writeFileSync(partialNewPath, partialBytes);
        fs.writeFileSync(committedKeepPath, committedBytes);

        // Crashed tx in 'committing' state referencing BOTH partialNewPath (matching hash) and preExistingPath (mismatched hash!)
        const crashedTxDir = path.join(dirs.root, '.bridge-staging', 'tx-crashed-1');
        fs.mkdirSync(crashedTxDir, { recursive: true });
        fs.writeFileSync(path.join(crashedTxDir, 'journal.json'), JSON.stringify({
            txId: 'crashed-1',
            state: 'committing',
            files: [
                { kind: 'worldbook', id: 'PartialNew', finalPath: partialNewPath, sha256: sha256(partialBytes) },
                { kind: 'worldbook', id: 'KeepMe', finalPath: preExistingPath, sha256: '0'.repeat(64) },
            ],
        }));

        // Completed tx in 'committed' state whose cleanup didn't finish before crash
        const doneTxDir = path.join(dirs.root, '.bridge-staging', 'tx-done-2');
        fs.mkdirSync(doneTxDir, { recursive: true });
        fs.writeFileSync(path.join(doneTxDir, 'journal.json'), JSON.stringify({
            txId: 'done-2',
            state: 'committed',
            files: [
                { kind: 'worldbook', id: 'CommittedKeep', finalPath: committedKeepPath, sha256: sha256(committedBytes) },
            ],
        }));

        const rec = recoverBridgeStaging(dirs.root);
        assert.equal(rec.recovered, 2);
        assert.deepEqual(rec.removedFiles, [partialNewPath]);
        assert.equal(fs.existsSync(partialNewPath), false);
        assert.equal(fs.existsSync(preExistingPath), true);
        assert.deepEqual(fs.readFileSync(preExistingPath), preExistingBytes);
        assert.equal(fs.existsSync(committedKeepPath), true);
        assert.equal(fs.existsSync(crashedTxDir), false);
        assert.equal(fs.existsSync(doneTxDir), false);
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
});
