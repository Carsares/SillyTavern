import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';

import extractPngChunks from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';

import encodePng from '../src/png/encode.js';
import {
    BRIDGE_SCHEMA,
    BRIDGE_SCHEMA_VERSION,
    buildPlaceholderAvatarPng,
} from '../src/conversation/workspace/bridge.js';
import { selectWorldInfo } from '../public/shared/conversation/world-info/index.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';

const DEFAULT_WAVE3_MANIFEST = '/tmp/wave3-bridge-contract/manifest.json';

test.describe.configure({ mode: 'serial', timeout: 120_000 });
test.use({ serviceWorkers: 'block' });

function sha256Hex(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makePngWithTextChunk() {
    const base = buildPlaceholderAvatarPng();
    const chunks = extractPngChunks(new Uint8Array(base));
    chunks.splice(-1, 0, PNGtext.encode('chara', 'ZmFrZS1jYXJk'));
    return Buffer.from(encodePng(chunks));
}

function makeSyntheticEntry(overrides = {}) {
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

function generateSyntheticContractSuite() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-contract-synth-'));
    const cleanPng = buildPlaceholderAvatarPng();
    const dirtyPng = makePngWithTextChunk();
    const exportedAt = '2026-12-24T00:00:00.000Z';
    const producer = { app: 'hentai-park-web', compatVersion: '0.17.5' };

    const externalStarAtlasBook = {
        id: 'ext-star-atlas',
        name: 'External Star Atlas',
        scan_depth: 4,
        token_budget: 2048,
        recursive_scanning: false,
        entries: [
            makeSyntheticEntry({
                id: 0,
                comment: 'StarNursery',
                keys: ['Starlight'],
                content: 'Star nursery sector.',
                position: 1,
            }),
            makeSyntheticEntry({
                id: 1,
                comment: 'AfterAnNote',
                keys: ['after_an_key'],
                content: 'After author note blocked entry.',
                position: 3,
            }),
        ],
    };

    const files = [
        {
            name: 'aggregated-v3-with-book.hp-tavern.json',
            expectedValid: true,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt,
                producer,
                bundleKind: 'character-with-books',
                character: {
                    spec: 'chara_card_v3',
                    spec_version: '3.0',
                    data: {
                        name: 'Astra V3 Card',
                        description: 'Orbital cartographer and archive keeper.',
                        personality: 'Analytical, curious',
                        scenario: 'High-orbit archive station',
                        first_mes: 'Welcome to the orbital archive.',
                        mes_example: '',
                        creator_notes: 'Synthetic isomorphic v1 contract sample.',
                        system_prompt: '',
                        post_history_instructions: '',
                        creator: 'synthetic-contract',
                        character_version: '3.0',
                        alternate_greetings: [],
                        tags: ['scifi', 'archive'],
                        extensions: {},
                        character_book: {
                            name: 'Orbital Codex',
                            scan_depth: 4,
                            token_budget: 2048,
                            recursive_scanning: false,
                            entries: [
                                makeSyntheticEntry({
                                    id: 0,
                                    comment: 'DefaultPos1',
                                    keys: ['Orion_42'],
                                    content: 'Default position 1 entry.',
                                    position: 1,
                                }),
                                makeSyntheticEntry({
                                    id: 1,
                                    comment: 'TimedStarlight',
                                    keys: ['/Starlight\\b/i'],
                                    use_regex: true,
                                    content: 'Depth 2 timed entry.',
                                    position: 4,
                                    depth: 2,
                                    delay: 1,
                                    sticky: 3,
                                    cooldown: 2,
                                }),
                                makeSyntheticEntry({
                                    id: 2,
                                    comment: 'ConstantArchive',
                                    keys: ['archive'],
                                    constant: true,
                                    content: 'Constant orbital archive rule.',
                                    position: 0,
                                }),
                                makeSyntheticEntry({
                                    id: 3,
                                    comment: 'BeforeAnEntry',
                                    keys: ['before_an_key'],
                                    content: 'Before author note blocked entry.',
                                    position: 2,
                                }),
                            ],
                        },
                    },
                },
                avatar: {
                    mimeType: 'image/png',
                    encoding: 'base64',
                    width: 48,
                    height: 48,
                    byteLength: cleanPng.length,
                    data: cleanPng.toString('base64'),
                },
                linkedLorebooks: [externalStarAtlasBook],
            }, null, 2),
        },
        {
            name: 'standalone-lorebook.hp-tavern.json',
            expectedValid: true,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt,
                producer,
                bundleKind: 'lorebook',
                linkedLorebooks: [externalStarAtlasBook],
            }, null, 2),
        },
        {
            name: 'ai-draft-character.hp-tavern.json',
            expectedValid: true,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt,
                producer,
                bundleKind: 'character',
                character: {
                    spec: 'chara_card_v2',
                    spec_version: '2.0',
                    data: {
                        name: '星夜巡礼者',
                        description: '穿梭在星际观测站之间的记录者。',
                        personality: '冷静、敏锐',
                        scenario: '观测站穹顶',
                        first_mes: '今晚的星图比昨日更清晰。',
                        mes_example: '',
                        creator_notes: '',
                        system_prompt: '',
                        post_history_instructions: '',
                        creator: 'synthetic-contract',
                        character_version: '1.0',
                        alternate_greetings: [],
                        tags: ['scifi'],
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
                exportedAt,
                producer,
                bundleKind: 'lorebook',
                linkedLorebooks: [
                    {
                        id: 'draft-lore-1',
                        name: '星夜观测录',
                        scan_depth: 4,
                        token_budget: 2048,
                        recursive_scanning: false,
                        entries: [
                            makeSyntheticEntry({ id: 0, comment: '观测站', keys: ['观测站'], content: '穹顶高悬在轨道之上。' }),
                            makeSyntheticEntry({ id: 1, comment: '星图', keys: ['星图'], content: '星图每夜重新校准。' }),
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
                schemaVersion: 2,
                exportedAt,
                producer,
                bundleKind: 'lorebook',
                linkedLorebooks: [],
            }, null, 2),
        },
        {
            name: 'neg-proto-pollution.hp-tavern.json',
            expectedValid: false,
            raw: `{"schema":"${BRIDGE_SCHEMA}","schemaVersion":1,"bundleKind":"lorebook","__proto__":{"polluted":true},"linkedLorebooks":[]}`,
        },
        {
            name: 'neg-conflict-position.hp-tavern.json',
            expectedValid: false,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt,
                producer,
                bundleKind: 'lorebook',
                linkedLorebooks: [
                    {
                        id: 'conflict-pos',
                        name: 'Conflict Book',
                        scan_depth: 4,
                        token_budget: 2048,
                        recursive_scanning: false,
                        entries: [
                            makeSyntheticEntry({
                                id: 0,
                                position: 0,
                                extensions: { position: 1 },
                            }),
                        ],
                    },
                ],
            }, null, 2),
        },
        {
            name: 'neg-invalid-bundle-kind.hp-tavern.json',
            expectedValid: false,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt,
                producer,
                bundleKind: 'character',
                linkedLorebooks: [],
            }, null, 2),
        },
        {
            name: 'neg-raw-text-chunk-avatar.hp-tavern.json',
            expectedValid: false,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt,
                producer,
                bundleKind: 'character',
                character: {
                    spec: 'chara_card_v2',
                    spec_version: '2.0',
                    data: {
                        name: 'Dirty Avatar',
                        description: 'Contains forbidden PNG tEXt chunk.',
                        personality: '',
                        scenario: '',
                        first_mes: 'Hi',
                        mes_example: '',
                        creator_notes: '',
                        system_prompt: '',
                        post_history_instructions: '',
                        creator: 'synthetic-contract',
                        character_version: '1.0',
                        alternate_greetings: [],
                        tags: [],
                        extensions: {},
                    },
                },
                avatar: {
                    mimeType: 'image/png',
                    encoding: 'base64',
                    width: 48,
                    height: 48,
                    byteLength: dirtyPng.length,
                    data: dirtyPng.toString('base64'),
                },
                linkedLorebooks: [],
            }, null, 2),
        },
        {
            name: 'neg-oversize-declared.hp-tavern.json',
            expectedValid: false,
            raw: JSON.stringify({
                schema: BRIDGE_SCHEMA,
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                exportedAt,
                producer,
                bundleKind: 'character',
                character: {
                    spec: 'chara_card_v2',
                    spec_version: '2.0',
                    data: {
                        name: 'Oversize Avatar',
                        description: 'Declared byteLength exceeds limit.',
                        personality: '',
                        scenario: '',
                        first_mes: 'Hi',
                        mes_example: '',
                        creator_notes: '',
                        system_prompt: '',
                        post_history_instructions: '',
                        creator: 'synthetic-contract',
                        character_version: '1.0',
                        alternate_greetings: [],
                        tags: [],
                        extensions: {},
                    },
                },
                avatar: {
                    mimeType: 'image/png',
                    encoding: 'base64',
                    width: 48,
                    height: 48,
                    byteLength: 99_999_999,
                    data: cleanPng.toString('base64'),
                },
                linkedLorebooks: [],
            }, null, 2),
        },
    ];

    const manifestEntries = [];
    for (const item of files) {
        const buf = Buffer.from(item.raw, 'utf8');
        fs.writeFileSync(path.join(dir, item.name), buf);
        manifestEntries.push({
            name: item.name,
            expectedValid: item.expectedValid,
            bytes: buf.length,
            sha256: sha256Hex(buf),
        });
    }

    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
        schema: BRIDGE_SCHEMA,
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        files: manifestEntries,
    }, null, 2), 'utf8');

    return { manifestDir: dir, manifestPath, synthetic: true };
}

function resolveContractSuite() {
    if (process.env.BRIDGE_CONTRACT_MANIFEST) {
        const manifestPath = path.resolve(process.env.BRIDGE_CONTRACT_MANIFEST);
        return { manifestDir: path.dirname(manifestPath), manifestPath, synthetic: false };
    }
    if (process.env.BRIDGE_CONTRACT_DIR) {
        const manifestDir = path.resolve(process.env.BRIDGE_CONTRACT_DIR);
        return { manifestDir, manifestPath: path.join(manifestDir, 'manifest.json'), synthetic: false };
    }
    if (fs.existsSync(DEFAULT_WAVE3_MANIFEST)) {
        return {
            manifestDir: path.dirname(DEFAULT_WAVE3_MANIFEST),
            manifestPath: DEFAULT_WAVE3_MANIFEST,
            synthetic: false,
        };
    }
    return generateSyntheticContractSuite();
}

let contractSuite;

test.beforeAll(() => {
    contractSuite = resolveContractSuite();
});

test.afterAll(() => {
    if (contractSuite?.synthetic && contractSuite.manifestDir) {
        fs.rmSync(contractSuite.manifestDir, { recursive: true, force: true });
    }
});

function isLoopbackUrl(rawUrl) {
    if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('about:')) {
        return true;
    }
    try {
        const parsed = new URL(rawUrl);
        return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    } catch {
        return false;
    }
}

function listDirFiles(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).sort();
}

async function assertNoHorizontalOverflow(page, label) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${label} horizontal overflow`).toBeLessThanOrEqual(0);
}

async function saveShotIfRequested(page, filename, envVar = 'ITEM10_SHOTS_DIR') {
    const dir = process.env[envVar];
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(dir, filename), fullPage: true });
}

test('verifies every file in contract manifest.json by exact byte length and SHA-256', async () => {
    assert.ok(fs.existsSync(contractSuite.manifestPath), `Missing contract manifest: ${contractSuite.manifestPath}`);
    const manifest = JSON.parse(fs.readFileSync(contractSuite.manifestPath, 'utf8'));
    assert.equal(manifest.schema, 'hentai-park.tavern.handoff');
    assert.equal(manifest.schemaVersion, 1);
    assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, 'manifest.files must be non-empty');

    for (const entry of manifest.files) {
        const filePath = path.join(contractSuite.manifestDir, entry.name);
        assert.ok(fs.existsSync(filePath), `Missing manifest fixture file: ${entry.name}`);
        const bytes = fs.readFileSync(filePath);
        assert.equal(bytes.length, entry.bytes, `Byte length mismatch for ${entry.name}`);
        assert.equal(sha256Hex(bytes), entry.sha256, `SHA-256 mismatch for ${entry.name}`);
    }
});

for (const viewport of [
    { label: '1280', width: 1280, height: 900 },
    { label: '390', width: 390, height: 844 },
]) {
    test(`L3 cross-repo bridge E2E at ${viewport.width}x${viewport.height}`, async ({ page }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });

        const srv = await startIsolatedServer({ configOverrides: { enableExtensions: true } });
        const nonLoopbackRequests = [];
        const pageErrors = [];
        const consoleErrors = [];
        const http5xx = [];
        let allowExpected422PreviewConsole = false;

        page.on('request', req => {
            const url = req.url();
            if (!isLoopbackUrl(url)) {
                nonLoopbackRequests.push(url);
            }
        });
        page.on('response', res => {
            if (res.status() >= 500) {
                http5xx.push(`${res.status()} ${res.url()}`);
            }
        });
        page.on('pageerror', err => {
            pageErrors.push(err.message || String(err));
        });
        page.on('console', msg => {
            if (msg.type() !== 'error') return;
            const text = msg.text();
            const locUrl = msg.location()?.url || '';
            if (
                allowExpected422PreviewConsole
                && /status of 422/i.test(text)
                && locUrl.includes('/workspace/writing/bridge/preview')
            ) {
                return;
            }
            consoleErrors.push(`${text} (${locUrl})`);
        });

        try {
            // 1. Pre-seed a conflicting local worldbook with SAME name ("External Star Atlas") but DIFFERENT content
            const worldsDir = path.join(srv.userDataRoot, 'worlds');
            const charsDir = path.join(srv.userDataRoot, 'characters');
            fs.mkdirSync(worldsDir, { recursive: true });
            fs.mkdirSync(charsDir, { recursive: true });
            const preExistingAtlasPath = path.join(worldsDir, 'External Star Atlas.json');
            const preExistingAtlasPayload = JSON.stringify({
                name: 'External Star Atlas',
                scan_depth: 4,
                recursive_scanning: false,
                entries: {
                    0: {
                        uid: 0,
                        key: ['local-preexisting-key'],
                        keysecondary: [],
                        comment: 'PreExistingLocalEntry',
                        content: 'Local preexisting atlas content that must never be overwritten or bound.',
                        constant: false,
                        selective: false,
                        order: 100,
                        position: 0,
                        disable: false,
                    },
                },
            }, null, 2);
            fs.writeFileSync(preExistingAtlasPath, preExistingAtlasPayload, 'utf8');
            const preExistingAtlasBytes = fs.readFileSync(preExistingAtlasPath);

            const initialChars = listDirFiles(charsDir);
            const initialWorlds = listDirFiles(worldsDir);

            await page.goto(`${srv.baseUrl}/modern/?view=writing`, { waitUntil: 'networkidle' });
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();
            await expect(page.locator('[data-bridge-file]')).toHaveCount(1);
            await assertNoHorizontalOverflow(page, `${viewport.label}-initial`);

            // 2. Upload negative bundles -> clear Chinese error, no confirm button, 0 new library files
            const fileInput = page.locator('[data-bridge-file]');
            allowExpected422PreviewConsole = true;
            await fileInput.setInputFiles(path.join(contractSuite.manifestDir, 'neg-proto-pollution.hp-tavern.json'));
            await expect(page.locator('[data-bridge="error"]')).toBeVisible();
            await expect(page.locator('[data-bridge="error"]')).toContainText(/__proto__|禁止/);
            await expect(page.locator('[data-bridge-action="confirm"]')).toHaveCount(0);
            expect(listDirFiles(charsDir)).toEqual(initialChars);
            expect(listDirFiles(worldsDir)).toEqual(initialWorlds);

            await fileInput.setInputFiles(path.join(contractSuite.manifestDir, 'neg-raw-text-chunk-avatar.hp-tavern.json'));
            await expect(page.locator('[data-bridge="error"]')).toBeVisible();
            await expect(page.locator('[data-bridge="error"]')).toContainText(/PNG|元数据块|禁止/);
            await expect(page.locator('[data-bridge-action="confirm"]')).toHaveCount(0);
            expect(listDirFiles(charsDir)).toEqual(initialChars);
            expect(listDirFiles(worldsDir)).toEqual(initialWorlds);
            allowExpected422PreviewConsole = false;

            // 3. Upload real aggregated-v3-with-book.hp-tavern.json -> verify independent preview
            await fileInput.setInputFiles(path.join(contractSuite.manifestDir, 'aggregated-v3-with-book.hp-tavern.json'));
            const panel = page.locator('[data-bridge="panel"]');
            await expect(panel).toContainText('Astra V3 Card');
            await expect(panel).toContainText('CCv3');
            await expect(panel).toContainText('清洁 PNG 头像');
            await expect(panel).toContainText('Orbital Codex');
            await expect(panel).toContainText('External Star Atlas');
            await expect(panel).toContainText('BeforeAnEntry');
            await expect(panel).toContainText('AfterAnNote');
            await expect(panel).toContainText('位置 2');
            await expect(panel).toContainText('位置 3');

            const conflictCard = panel.locator('[data-bridge-conflict="linked:0"]');
            await expect(conflictCard).toBeVisible();
            await expect(conflictCard).toContainText('External Star Atlas');

            const confirmBtn = panel.locator('[data-bridge-action="confirm"]');
            await expect(confirmBtn).toBeDisabled();
            await assertNoHorizontalOverflow(page, `${viewport.label}-preview`);
            await saveShotIfRequested(page, `bridge-${viewport.label}-preview.png`);

            // 4. Resolve conflict with rename + check skipUnsupportedEntries -> confirm stays disabled until repreview
            await conflictCard.locator('[data-bridge-decision-action]').selectOption('rename');
            const renameInput = conflictCard.locator('[data-bridge-decision-name]');
            await expect(renameInput).toBeVisible();
            await renameInput.fill('External Star Atlas Renamed');
            await panel.locator('[data-bridge-option="skipUnsupportedEntries"]').check();

            // Mutating options/decisions MUST keep confirm disabled until re-previewed with fresh token!
            await expect(confirmBtn).toBeDisabled();
            await expect(panel.locator('[data-bridge="status"]')).toContainText('重新预检');

            await panel.locator('[data-bridge-action="repreview"]').click();
            await expect(confirmBtn).toBeEnabled();

            // 5. Commit import -> verify receipt & untouched pre-existing local worldbook
            await confirmBtn.click();
            const receiptPanel = panel.locator('.writing-bridge-receipt');
            await expect(receiptPanel).toBeVisible();
            await expect(receiptPanel).toContainText('Astra V3 Card.png');
            await expect(receiptPanel).toContainText('Orbital Codex');
            await expect(receiptPanel).toContainText('External Star Atlas Renamed');
            await assertNoHorizontalOverflow(page, `${viewport.label}-receipt`);
            await saveShotIfRequested(page, `bridge-${viewport.label}-receipt.png`);

            // Pre-existing conflicting local worldbook MUST remain byte-for-byte untouched!
            expect(fs.readFileSync(preExistingAtlasPath).equals(preExistingAtlasBytes)).toBe(true);

            // 6. Click "用导入素材新建作品" -> verify pre-selection, options, and real server work creation + trigger!
            await receiptPanel.locator('[data-bridge-action="create-work"]').click();
            await expect(page.getByRole('heading', { name: '新建作品' })).toBeVisible();
            await expect(page.locator('[data-writing-chips="characterIds"]')).toContainText('Astra V3 Card');
            await expect(page.locator('[data-writing-chips="worldbookIds"]')).toContainText('Orbital Codex');
            await expect(page.locator('[data-writing-chips="worldbookIds"]')).toContainText('External Star Atlas Renamed');
            await expect(page.locator('[data-writing-chips="worldbookIds"] button')).toHaveCount(2);
            await expect(page.locator('[data-writing-field="useWritingTiming"]')).toBeChecked();
            await expect(page.locator('[data-writing-field="useWritingWorldInfo"]')).toBeChecked();

            const workTitle = `星轨交接作品-${viewport.label}`;
            await page.locator('[data-writing-field="title"]').fill(workTitle);
            await page.locator('[data-writing-action="create"]').click();
            await expect(page.locator('[data-writing-heading]')).toHaveText(workTitle);

            // Verify created work on server via API
            const listRes = await srv.client.get('/api/conversation/v1/conversations');
            expect(listRes.status).toBe(200);
            const conversations = Array.isArray(listRes.data) ? listRes.data : listRes.data?.conversations;
            const createdConv = conversations.find(item => item?.title === workTitle);
            assert.ok(createdConv, `Created work "${workTitle}" not found on server`);

            const detailRes = await srv.client.get(`/api/conversation/v1/conversations/${encodeURIComponent(createdConv.id)}`);
            expect(detailRes.status).toBe(200);
            const { conversation, resources } = detailRes.data;
            expect(conversation.settings.writing.sources.characterIds).toEqual(['Astra V3 Card.png']);
            expect(conversation.settings.writing.sources.worldbookIds).toEqual(['Orbital Codex', 'External Star Atlas Renamed']);

            const projectedBooks = resources.filter(r => r.kind === 'worldbook');
            expect(projectedBooks).toHaveLength(2);
            const orbitalBook = projectedBooks.find(b => b.name === 'Orbital Codex');
            const renamedAtlasBook = projectedBooks.find(b => b.name === 'External Star Atlas Renamed');
            assert.ok(orbitalBook && renamedAtlasBook, 'Projected books missing');
            expect(orbitalBook.data.tavern).toBe(true);
            expect(renamedAtlasBook.data.tavern).toBe(true);
            expect(orbitalBook.data.entries).toHaveLength(3); // pos 2 BeforeAnEntry excluded!
            expect(renamedAtlasBook.data.entries).toHaveLength(1); // pos 3 AfterAnNote excluded!

            const timedEntry = orbitalBook.data.entries.find(e => e.content.includes('Depth 2 timed entry.'));
            assert.ok(timedEntry, 'Timed entry missing in projected Orbital Codex');
            expect(timedEntry.duration).toBe(3);
            expect(timedEntry.delay).toBe(1);
            expect(timedEntry.cooldown).toBe(2);
            expect(timedEntry.placement).toEqual({ type: 'depth', depth: 2 });

            // Verify real worldbook trigger with keyword "Starlight" (delay=1 waits for turn 1)
            const turn0 = selectWorldInfo([orbitalBook, renamedAtlasBook], {
                history: ['Starlight shines across the archive near Orion_42.'],
                turnIndex: 0,
                state: {},
                seed: `e2e-${viewport.label}`,
            });
            expect(turn0.entries.map(e => e.content)).toContain('Default position 1 entry.');
            expect(turn0.entries.map(e => e.content)).toContain('Star nursery sector.');
            expect(turn0.entries.map(e => e.content)).not.toContain('Depth 2 timed entry.');

            const stateAfterTurn0 = Object.fromEntries(turn0.effects.map(eff => [eff.key, eff.value]));
            const turn1 = selectWorldInfo([orbitalBook, renamedAtlasBook], {
                history: ['Starlight returns to the archive.'],
                turnIndex: 1,
                state: stateAfterTurn0,
                seed: `e2e-${viewport.label}`,
            });
            expect(turn1.entries.map(e => e.content)).toContain('Depth 2 timed entry.');
            const timedEffect = turn1.effects.find(eff => eff.entryId === timedEntry.id && eff.bookId === orbitalBook.id);
            assert.ok(timedEffect, 'Expected timing effect after Starlight match');
            expect(timedEffect.value.activeUntil).toBe(4);
            expect(timedEffect.value.nextEligibleTurn).toBe(6);

            // Reload page and verify imported character & renamed worldbook persist in reloaded library
            await page.reload({ waitUntil: 'networkidle' });
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();
            await page.locator('[data-writing-action="new"]').click();
            await expect(page.locator('[data-writing-options="characterIds"]')).toContainText('Astra V3 Card');
            await expect(page.locator('[data-writing-options="worldbookIds"]')).toContainText('Orbital Codex');
            await expect(page.locator('[data-writing-options="worldbookIds"]')).toContainText('External Star Atlas Renamed');
            await page.locator('[data-writing-action="back"]').click();
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();

            // 7a. Verify standalone-lorebook.hp-tavern.json imports cleanly (resolving conflict with pre-seeded External Star Atlas + pos 3)
            await page.locator('[data-bridge-file]').setInputFiles(path.join(contractSuite.manifestDir, 'standalone-lorebook.hp-tavern.json'));
            const standalonePanel = page.locator('[data-bridge="panel"]');
            await expect(standalonePanel).toContainText('独立世界书封包');
            await expect(standalonePanel).toContainText('AfterAnNote');
            await standalonePanel.locator('[data-bridge-conflict="linked:0"] [data-bridge-decision-action]').selectOption('rename');
            await standalonePanel.locator('[data-bridge-conflict="linked:0"] [data-bridge-decision-name]').fill('Standalone Star Atlas');
            await standalonePanel.locator('[data-bridge-option="skipUnsupportedEntries"]').check();
            await standalonePanel.locator('[data-bridge-action="repreview"]').click();
            await expect(standalonePanel.locator('[data-bridge-action="confirm"]')).toBeEnabled();
            await standalonePanel.locator('[data-bridge-action="confirm"]').click();
            await expect(standalonePanel.locator('.writing-bridge-receipt')).toContainText('Standalone Star Atlas');
            await standalonePanel.locator('[data-bridge-action="dismiss"]').click();

            // 7b. Verify ai-draft-character.hp-tavern.json (CCv2, no avatar) imports cleanly without conflicts
            await page.locator('[data-bridge-file]').setInputFiles(path.join(contractSuite.manifestDir, 'ai-draft-character.hp-tavern.json'));
            const draftPanel = page.locator('[data-bridge="panel"]');
            await expect(draftPanel).toContainText('星夜巡礼者');
            await expect(draftPanel).toContainText('CCv2');
            await expect(draftPanel).toContainText('无头像');
            await expect(draftPanel.locator('[data-bridge-action="confirm"]')).toBeEnabled();
            await draftPanel.locator('[data-bridge-action="confirm"]').click();
            await expect(draftPanel.locator('.writing-bridge-receipt')).toContainText('星夜巡礼者.png');
            await assertNoHorizontalOverflow(page, `${viewport.label}-final`);

            // 8. Strict telemetry assertions: 0 non-loopback requests, 0 pageerror, 0 console.error, 0 HTTP 5xx
            expect(nonLoopbackRequests, 'non-loopback requests').toEqual([]);
            expect(pageErrors, 'pageerror events').toEqual([]);
            expect(consoleErrors, 'console.error events').toEqual([]);
            expect(http5xx, 'HTTP 5xx responses').toEqual([]);
        } finally {
            await srv.close();
        }
    });

    test(`M4 preserves receipt and dirty manuscript when New Work navigation is cancelled at ${viewport.width}x${viewport.height}`, async ({ page }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });

        const srv = await startIsolatedServer({ configOverrides: { enableExtensions: true } });
        const nonLoopbackRequests = [];
        const pageErrors = [];
        const consoleErrors = [];
        const http5xx = [];
        let commitRequestCount = 0;

        page.on('request', req => {
            const url = req.url();
            if (!isLoopbackUrl(url)) {
                nonLoopbackRequests.push(url);
            }
            if (req.method() === 'POST' && url.includes('/workspace/writing/bridge/commit')) {
                commitRequestCount += 1;
            }
        });
        page.on('response', res => {
            if (res.status() >= 500) {
                http5xx.push(`${res.status()} ${res.url()}`);
            }
        });
        page.on('pageerror', err => {
            pageErrors.push(err.message || String(err));
        });
        page.on('console', msg => {
            if (msg.type() !== 'error') return;
            consoleErrors.push(`${msg.text()} (${msg.location()?.url || ''})`);
        });

        try {
            // 1. Create and open an existing work
            await page.goto(`${srv.baseUrl}/modern/?view=writing`, { waitUntil: 'networkidle' });
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();
            await page.locator('[data-writing-action="new"]').click();
            const existingTitle = `M4保留测试作品-${viewport.label}`;
            await page.locator('[data-writing-field="title"]').fill(existingTitle);
            await page.locator('[data-writing-action="create"]').click();
            await expect(page.locator('[data-writing-heading]')).toHaveText(existingTitle);

            // 2. Make an unsaved edit so view.dirty === true
            const unsavedText = `尚未保存的正文段落-${viewport.label}：取消新建作品时必须完整保留。`;
            const editor = page.locator('[data-writing-field="text"]');
            await editor.fill(unsavedText);
            await expect(page.locator('[data-writing-status]')).toContainText('有未保存的修改');

            // 3. Import a bundle inside #writing-panel-sources [data-writing-bridge-slot]
            await page.locator('[data-writing-tab="sources"]').click();
            const bridgeSlot = page.locator('#writing-panel-sources [data-writing-bridge-slot]');
            await expect(bridgeSlot).toBeVisible();
            await bridgeSlot.locator('[data-bridge-file]').setInputFiles(
                path.join(contractSuite.manifestDir, 'ai-draft-character.hp-tavern.json'),
            );
            await expect(bridgeSlot.locator('[data-bridge-action="confirm"]')).toBeEnabled();
            await bridgeSlot.locator('[data-bridge-action="confirm"]').click();

            const receiptPanel = bridgeSlot.locator('.writing-bridge-receipt');
            const createWorkBtn = receiptPanel.locator('[data-bridge-action="create-work"]');
            await expect(receiptPanel).toBeVisible();
            await expect(receiptPanel).toContainText('星夜巡礼者.png');
            await expect(createWorkBtn).toBeVisible();
            expect(commitRequestCount).toBe(1);

            // 4. Click "用导入素材新建作品" and CANCEL confirm dialog -> everything preserved!
            page.once('dialog', dialog => dialog.dismiss());
            await createWorkBtn.click();

            await expect(page.locator('[data-writing-heading]')).toHaveText(existingTitle);
            await expect(editor).toHaveValue(unsavedText);
            await expect(page.locator('[data-writing-status]')).toContainText('有未保存的修改');
            await expect(receiptPanel).toBeVisible();
            await expect(createWorkBtn).toBeVisible();
            expect(commitRequestCount).toBe(1);
            await assertNoHorizontalOverflow(page, `m4-cancel-${viewport.label}`);
            await saveShotIfRequested(page, `bridge-cancel-${viewport.label}.png`, 'ITEM23_SHOTS_DIR');

            // 5. Click "用导入素材新建作品" again and ACCEPT confirm -> switches cleanly, commit count still 1!
            page.once('dialog', dialog => dialog.accept());
            await createWorkBtn.click();

            await expect(page.getByRole('heading', { name: '新建作品' })).toBeVisible();
            await expect(page.locator('[data-writing-chips="characterIds"]')).toContainText('星夜巡礼者');
            expect(commitRequestCount).toBe(1);
            await assertNoHorizontalOverflow(page, `m4-confirm-${viewport.label}`);

            expect(nonLoopbackRequests, 'non-loopback requests').toEqual([]);
            expect(pageErrors, 'pageerror events').toEqual([]);
            expect(consoleErrors, 'console.error events').toEqual([]);
            expect(http5xx, 'HTTP 5xx responses').toEqual([]);
        } finally {
            await srv.close();
        }
    });
}
