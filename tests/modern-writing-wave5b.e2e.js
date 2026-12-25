import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { write as writeCard } from '../src/character-card-parser.js';
import { buildPlaceholderAvatarPng } from '../src/conversation/workspace/bridge.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';
import { startOpenAiStubServer } from './helpers/openai-stub-server.mjs';

test.describe.configure({ mode: 'serial', timeout: 180_000 });
test.use({
    serviceWorkers: 'block',
    launchOptions: { executablePath: '/usr/bin/google-chrome-stable' },
});

const MATRIX_COMBOS = [
    { prefix: 'desktop-light', width: 1280, height: 900, theme: 'light', isMobile: false },
    { prefix: 'desktop-dark', width: 1280, height: 900, theme: 'dark', isMobile: false },
    { prefix: 'mobile-light', width: 390, height: 844, theme: 'light', isMobile: true },
    { prefix: 'mobile-dark', width: 390, height: 844, theme: 'dark', isMobile: true },
];

const AGENT_API = '/api/conversation/v1';
const EXPLICIT_SCREENSHOT_DIR = process.env.WAVE5B_SCREENSHOT_DIR || '';
let tempScreenshotDir = '';

function getScreenshotDir() {
    if (EXPLICIT_SCREENSHOT_DIR) return EXPLICIT_SCREENSHOT_DIR;
    if (!tempScreenshotDir) {
        tempScreenshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave5b-e2e-shots-'));
    }
    return tempScreenshotDir;
}

test.afterAll(() => {
    if (tempScreenshotDir) {
        fs.rmSync(tempScreenshotDir, { recursive: true, force: true });
        tempScreenshotDir = '';
    }
});

// > 450 CJK chars so Ghost Peek verifies exact 400 code point tail slice.
const SCENE_1_PREFIX = '雾港旧码头开篇引子：'.padEnd(90, '潮');
const SCENE_1_TAIL = '海雾顺着石阶漫过零号船坞，铜钟在浓雾里敲了三声，余音沿着湿冷的铁链一路散开。林舟提着煤油灯站上防波堤，目光掠过停泊在阴影里的旧驳船，记下船舷编号与潮水涨落的时刻。远处灯塔的光束每隔十秒扫过水面一次，照亮水面漂浮的木屑与半截残破的缆绳，也照出石堤尽头那道迟迟未曾离去的黑影。他将潮湿的笔记本塞回大衣内袋，听见暗巷深处传来轻微的脚步声，节奏沉稳而克制，仿佛早就料到今夜会有人在此等候。雨丝再度落下来，打湿了帽檐与袖口，雾港彻底沉入寂静之中，只剩灯塔指针缓慢转动的齿轮微响。风吹过码头的木桩，带着铁锈与咸涩海水的味道，林舟知道，真正要找的人已经近在咫尺。最后一眼望向钟楼方向，蓝灯仍未亮起，夜色深不见底，前场末尾标记结束。';
const SCENE_1_TEXT = SCENE_1_PREFIX + SCENE_1_TAIL;
const EXPECTED_GHOST_TAIL_400 = Array.from(SCENE_1_TEXT).slice(-400).join('');

const SCENE_2_P1_ORIG = '雨声敲打着照相馆的后窗，暗房红灯微微发亮。';
const SCENE_2_P2_KEEP = '林舟盯着水盆里逐渐浮现的旧底片，呼吸微微一滞。';
const SCENE_2_P3_KEEP = '桌角的怀表停在十点一刻，表盖内侧刻着一行细小编号。';
const SCENE_2_P4_ORIG = '门外忽然传来三声轻叩，节奏不疾不徐。';
const SCENE_2_TEXT = [SCENE_2_P1_ORIG, SCENE_2_P2_KEEP, SCENE_2_P3_KEEP, SCENE_2_P4_ORIG].join('\n\n');

const SCENE_2_P1_PROP = '雨声拍打着照相馆的后窗，暗房红灯静静亮着。';
const SCENE_2_P4_PROP = '门外忽然响起三下短促敲门声，随即陷入死寂。';
const SCENE_2_POLISHED = [SCENE_2_P1_PROP, SCENE_2_P2_KEEP, SCENE_2_P3_KEEP, SCENE_2_P4_PROP].join('\n\n');
const SCENE_2_EXPECTED_COMPOSED = [SCENE_2_P1_PROP, SCENE_2_P2_KEEP, SCENE_2_P3_KEEP, SCENE_2_P4_ORIG].join('\n\n');

const SCENE_3_TEXT = '北塔钟楼的旋转木梯早已受潮发脆，每踏一步都发出低沉吱呀声。推开顶层铁门时，海风卷着冷雨扑面而来，铜钟内壁那行模糊刻字在手电光束下终于显露真容。';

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

function makeCharacterPng(name) {
    const basePng = buildPlaceholderAvatarPng();
    const cardJson = JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name,
            description: '雾港老照相馆的掌柜兼夜巡线人，常年守着暗房。',
            personality: '沉稳克制，善于观察细节。',
            scenario: '雾港雨夜照相馆与码头。',
            first_mes: '林舟抬头看了来客一眼。',
            mes_example: '',
            creator_notes: 'Wave 5B E2E character fixture',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['mystery'],
            creator: 'wave5b-e2e',
            character_version: '1.0',
            extensions: {},
        },
    });
    return writeCard(basePng, cardJson);
}

async function importCharacterPng(client, filename, buffer) {
    const form = new FormData();
    form.set('avatar', new File([buffer], filename, { type: 'image/png' }));
    form.set('file_type', 'png');
    const res = await client.postMultipart('/api/characters/import', form);
    assert.equal(res.status, 200, `importCharacterPng failed: HTTP ${res.status} ${res.text}`);
    return `${res.data.file_name}.png`;
}

async function assertNoOverflowAndVisible(page, label, selectors = []) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${label}: horizontal overflow`).toBeLessThanOrEqual(0);
    const vw = await page.evaluate(() => window.innerWidth);
    for (const sel of selectors) {
        const loc = page.locator(sel).first();
        await expect(loc, `${label}: ${sel} should be visible`).toBeVisible();
        const box = await loc.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, `${label}: ${sel} has zero bounding box`);
        expect(box.x, `${label}: ${sel} clipped on left`).toBeGreaterThanOrEqual(-1);
        expect(box.x + box.width, `${label}: ${sel} clipped on right`).toBeLessThanOrEqual(vw + 1);
    }
}

async function scrollBelowStickyHeader(page, locator, padding = 10) {
    await locator.evaluate((el, pad) => {
        const stickyBottom = Math.max(
            0,
            ...[document.querySelector('.topbar'), document.querySelector('.writing-editor-head')]
                .filter(Boolean)
                .map(node => node.getBoundingClientRect().bottom),
        );
        const rect = el.getBoundingClientRect();
        const targetY = window.scrollY + rect.top - stickyBottom - pad;
        window.scrollTo({ top: Math.max(0, targetY), behavior: 'instant' });
    }, padding);
}

async function saveShot(page, comboPrefix, name) {
    const dir = getScreenshotDir();
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({
        path: path.join(dir, `${comboPrefix}-${name}.png`),
        fullPage: false,
    });
}

for (const combo of MATRIX_COMBOS) {
    test(`Wave 5B L3 E2E [${combo.prefix}] (${combo.width}x${combo.height}, ${combo.theme})`, async ({ browser }) => {
        let context;
        let stub;
        let srv;

        const nonLoopbackRequests = [];
        const pageErrors = [];
        const consoleErrors = [];
        const http5xx = [];
        let allowExpected409DriftConsole = false;

        try {
            context = await browser.newContext({
                viewport: { width: combo.width, height: combo.height },
                hasTouch: combo.isMobile,
                isMobile: combo.isMobile,
                serviceWorkers: 'block',
            });
            const page = await context.newPage();

            stub = await startOpenAiStubServer({ models: ['stub-gpt'] });
            srv = await startIsolatedServer({ configOverrides: { enableExtensions: true } });

            await page.route('**/*', route => {
                const url = route.request().url();
                if (!isLoopbackUrl(url)) {
                    nonLoopbackRequests.push(url);
                    return route.abort();
                }
                return route.continue();
            });
            page.on('pageerror', err => pageErrors.push(err.message || String(err)));
            page.on('console', msg => {
                if (msg.type() !== 'error') return;
                const text = msg.text();
                const locUrl = msg.location()?.url || '';
                if (allowExpected409DriftConsole && /status of 409/i.test(text) && locUrl.includes('/turns')) {
                    return;
                }
                consoleErrors.push(`${text} (${locUrl})`);
            });
            page.on('response', res => {
                if (res.status() >= 500) {
                    http5xx.push(`${res.status()} ${res.url()}`);
                }
            });
            // Seed loopback stub connection + character card
            const connRes = await srv.client.post(`${AGENT_API}/resources`, {
                schemaVersion: 1,
                kind: 'connection',
                name: 'Wave5B Loopback Stub',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-gpt',
                    baseUrl: stub.baseUrl,
                    apiKey: 'sk-wave5b-e2e-stub-key-12345678',
                    contextWindow: 32768,
                    inputLimit: 32768,
                    outputLimit: 2048,
                    maxOutputTokens: 1024,
                    workingBudget: 24000,
                },
            });
            expect(connRes.status).toBe(201);
            const stubConnId = connRes.data.id;
            const charFile = await importCharacterPng(srv.client, 'linzhou-wave5b.png', makeCharacterPng('林舟'));

            const workTitle = `雾港暗潮-${combo.prefix}`;
            const createRes = await srv.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: 1,
                title: workTitle,
                characterIds: [charFile],
                worldbookIds: [],
                connectionId: stubConnId,
                writing: {
                    kind: 'original',
                    brief: '雨夜雾港，旧底片与钟楼刻字揭开十年前的悬案。',
                    scenes: [
                        { id: 's1', title: '第一场·雾港码头', text: SCENE_1_TEXT },
                    ],
                    activeSceneId: 's1',
                },
            });
            expect(createRes.status, `createRes: ${createRes.text}`).toBe(201);
            const convId = createRes.data.conversationId;
            const snap = (await srv.client.get(`${AGENT_API}/conversations/${encodeURIComponent(convId)}`)).data;
            const charRes = snap.resources.find(r => r.kind === 'character');
            assert.ok(charRes?.id, 'Bound character resource must exist');

            const richWriting = structuredClone(snap.conversation.settings.writing);
            richWriting.scenes = [
                {
                    id: 's1',
                    title: '第一场·雾港码头',
                    chapterTitle: '第一章·雾港来客',
                    text: SCENE_1_TEXT,
                    memory: {
                        text: '林舟在雾港码头记下铜钟敲响三声与石堤黑影。',
                        sourceText: SCENE_1_TEXT,
                        visibleTo: null,
                    },
                },
                {
                    id: 's2',
                    title: '第二场·暗房显影',
                    chapterTitle: '第二章·暗房旧照',
                    text: SCENE_2_TEXT,
                    memory: {
                        text: '暗房显影出现怀表编号，门外响起三声轻叩。',
                        sourceText: SCENE_2_TEXT,
                        visibleTo: null,
                    },
                },
                {
                    id: 's3',
                    title: '第三场·北塔钟楼',
                    chapterTitle: '第三章·钟楼真相',
                    text: SCENE_3_TEXT,
                },
            ];
            richWriting.activeSceneId = 's2';
            richWriting.voice = {
                anchor: { text: '短句克制，多写光影与器物细节。', public: true },
                quirks: [],
                allow: [],
            };
            richWriting.taste = {
                enabled: true,
                text: '减少情绪直白解释，保留冷峻留白。',
            };
            richWriting.research = {
                strict: false,
                publicBrief: '雾港今夜戒严。',
                aliases: [],
                facts: [
                    {
                        id: 'fact-open-thread',
                        kind: 'canon',
                        category: 'secret',
                        text: '铜钟底部的刻字尚未查明出处。',
                        source: '码头笔记',
                        quote: '',
                        url: '',
                        at: '2026-12-01T00:00:00.000Z',
                        fromSceneId: 's1',
                        visibleTo: null,
                        overrides: '',
                        thread: { state: 'open', resolvedSceneId: '' },
                    },
                    {
                        id: 'fact-resolved-thread',
                        kind: 'canon',
                        category: 'event',
                        text: '旧存根日期已核实为十年前。',
                        source: '暗房台账',
                        quote: '',
                        url: '',
                        at: '2026-12-01T00:01:00.000Z',
                        fromSceneId: 's1',
                        visibleTo: null,
                        overrides: '',
                        thread: { state: 'resolved', resolvedSceneId: 's2' },
                    },
                ],
            };
            const seedSaveRes = await srv.client.post(`${AGENT_API}/conversations/${encodeURIComponent(convId)}/commands`, {
                schemaVersion: 1,
                type: 'conversation.configure',
                expectedContentRevision: snap.conversation.contentRevision,
                title: workTitle,
                settings: { writing: richWriting },
            });
            expect(seedSaveRes.status).toBe(200);

            // Open Modern Writing Workbench and apply theme
            await page.goto(`${srv.baseUrl}/modern/?view=writing`, { waitUntil: 'networkidle' });
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();
            const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme);
            if (initialTheme !== combo.theme) {
                await page.locator('#themeButton').click();
            }
            await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(combo.theme);

            await page.locator('[data-writing-open]', { hasText: workTitle }).first().click();
            await expect(page.locator('[data-writing-heading]')).toHaveText(workTitle);

            // [P1-4] Verify Light vs Dark --writing-warning-text contrast token!
            const warningToken = await page.evaluate(() => {
                const ws = document.querySelector('.writing-workspace');
                return ws ? getComputedStyle(ws).getPropertyValue('--writing-warning-text').trim().toLowerCase() : '';
            });
            expect(warningToken, `${combo.prefix}: --writing-warning-text`).toBe(combo.theme === 'dark' ? '#f5c26b' : '#92400e');

            // Strictly 6 writing tabs
            const tabs = page.locator('.writing-tabs [role="tab"]');
            await expect(tabs).toHaveCount(6);
            expect(await tabs.allTextContents()).toEqual(['资料', '导演', '审稿', '流程', '考据', '分支']);

            // =================================================================
            // Journey 1 (5B-1): 24px Fuel Bar + Preview Drawer + 409 Drift Guard
            // =================================================================
            await page.locator('[data-writing-tab="director"]').click();
            const directorBar = page.locator('[data-writing-budget-bar="director"]');
            await expect(directorBar).toBeVisible();

            const [previewRes1] = await Promise.all([
                page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context')),
                directorBar.click(),
            ]);
            expect(previewRes1.status()).toBe(200);

            const drawer = page.locator('[data-budget-drawer="director"]');
            await expect(drawer).toBeVisible();

            // Verify non-muteable categories (cast, research, draft) show locked badge & have NO mute checkboxes
            for (const lockedCat of ['cast', 'research', 'draft']) {
                const blockRow = drawer.locator(`[data-budget-block-category="${lockedCat}"]`).first();
                await expect(blockRow).toBeVisible();
                await expect(blockRow.locator('[data-budget-locked="true"]')).toBeVisible();
                await expect(drawer.locator(`[data-budget-mute="${lockedCat}"]`)).toHaveCount(0);
            }

            // Toggle slim preset -> balanced
            await Promise.all([
                page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context') && r.status() === 200),
                drawer.locator('[data-budget-slim="balanced"]').click(),
            ]);
            await expect(drawer.locator('[data-budget-slim="balanced"]')).toHaveAttribute('aria-pressed', 'true');

            // Mute optional category 'world'
            await Promise.all([
                page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context') && r.status() === 200),
                drawer.locator('[data-budget-mute="world"]').check(),
            ]);

            // [P2-3] Muted count > 0 must be reflected in budget drawer summary ("已静音 N 项")
            await expect(drawer.locator('.writing-budget-omitted')).toContainText(/已静音 [1-9]\d* 项/);

            // Pin eligible memory scene s1
            await Promise.all([
                page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context') && r.status() === 200),
                drawer.locator('[data-budget-pin="s1"]').check(),
            ]);
            await expect(drawer.locator('[data-budget-pin-count]')).toContainText('已置顶 1 / 3');

            await assertNoOverflowAndVisible(page, `${combo.prefix}-01-budget-drawer`, [
                '[data-budget-drawer="director"]',
                '[data-budget-ledger]',
            ]);
            await saveShot(page, combo.prefix, '01-budget-drawer');

            // Close drawer and verify focus restores to fuel bar
            await drawer.locator('[data-budget-action="close"]').first().click();
            await expect(drawer).toHaveCount(0);
            await expect(directorBar).toBeFocused();

            // Trigger REAL HTTP 409 plan-fingerprint-mismatch by bumping bound character resource revision server-side
            const patchCharRes = await srv.client.patch(`${AGENT_API}/resources/${encodeURIComponent(charRes.id)}`, {
                schemaVersion: 1,
                expectedRevision: charRes.revision,
                data: { ...charRes.data, personality: '沉稳克制，善于观察细节，此刻警觉性更高。' },
            });
            expect(patchCharRes.status).toBe(200);

            allowExpected409DriftConsole = true;
            try {
                const [driftTurnRes, refreshPreviewRes] = await Promise.all([
                    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/turns')),
                    page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context')),
                    page.locator('[data-director-action="step"]').click(),
                ]);
                expect(driftTurnRes.status()).toBe(409);
                expect(refreshPreviewRes.status()).toBe(200);
            } finally {
                allowExpected409DriftConsole = false;
            }

            const driftBanner = page.locator('[data-budget-drift="director"]');
            await expect(driftBanner).toBeVisible();
            await expect(driftBanner).toContainText('发送前上下文已变化，已刷新预检，请确认后再发送。');
            // Draft untouched & 0 upstream LLM calls
            await expect(page.locator('[data-writing-field="text"]')).toHaveValue(SCENE_2_TEXT);
            expect(stub.requests.length).toBe(0);

            // Reset overrides cleanly so subsequent checks start fresh & confirm server writing has no contextOverrides
            await Promise.all([
                page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context') && r.status() === 200),
                directorBar.click(),
            ]);
            await Promise.all([
                page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context') && r.status() === 200),
                page.locator('[data-budget-drawer="director"] [data-budget-action="reset"]').click(),
            ]);
            await page.locator('[data-budget-drawer="director"] [data-budget-action="close"]').first().click();

            const afterPreviewSnap = (await srv.client.get(`${AGENT_API}/conversations/${encodeURIComponent(convId)}`)).data;
            expect(afterPreviewSnap.conversation.settings.writing.contextOverrides).toBeUndefined();

            // =================================================================
            // Journey 2 (5B-2): Hunk Adjudication (2+ hunks) + Exact Compose + 1-Step Atomic Undo
            // =================================================================
            await page.locator('[data-writing-tab="review"]').click();
            stub.enqueueMany([
                SCENE_2_POLISHED,
                JSON.stringify({ status: 'pass', issues: [] }),
            ]);
            await page.locator('[data-review-action="polish"]').click();

            const hunkPanel = page.locator('[data-hunk-panel="review"]');
            await expect(hunkPanel).toBeVisible({ timeout: 15_000 });
            await expect(hunkPanel.locator('li[data-hunk-id]')).toHaveCount(2);

            // Hunk 0 = accept (default), toggle Hunk 1 = keep
            await expect(hunkPanel.locator('li[data-hunk-id="hunk-0"] [data-hunk-decision="accept"]')).toHaveAttribute('aria-pressed', 'true');
            await hunkPanel.locator('li[data-hunk-id="hunk-1"] [data-hunk-decision="keep"]').click();
            await expect(hunkPanel.locator('li[data-hunk-id="hunk-1"] [data-hunk-decision="keep"]')).toHaveAttribute('aria-pressed', 'true');
            await expect(hunkPanel.locator('[data-hunk-summary="review"]')).toContainText('共 2 处改动 · 已采纳 1 处');

            // Verify responsive layout: desktop 2-col side-by-side vs mobile stacked cards
            const hunk0OrigBox = await hunkPanel.locator('li[data-hunk-id="hunk-0"] .writing-hunk-col.is-orig').boundingBox();
            const hunk0PropBox = await hunkPanel.locator('li[data-hunk-id="hunk-0"] .writing-hunk-col.is-prop').boundingBox();
            assert.ok(hunk0OrigBox && hunk0PropBox);
            if (combo.isMobile) {
                expect(hunk0PropBox.y, `${combo.prefix}: mobile hunk cols must be stacked`).toBeGreaterThanOrEqual(hunk0OrigBox.y + hunk0OrigBox.height - 2);
            } else {
                expect(hunk0PropBox.x, `${combo.prefix}: desktop hunk cols must be side-by-side`).toBeGreaterThan(hunk0OrigBox.x + 10);
            }

            await scrollBelowStickyHeader(page, hunkPanel);
            await assertNoOverflowAndVisible(page, `${combo.prefix}-02-hunk-adjudication`, [
                '[data-hunk-panel="review"]',
                'li[data-hunk-id="hunk-0"]',
                'li[data-hunk-id="hunk-1"]',
            ]);
            await saveShot(page, combo.prefix, '02-hunk-adjudication');

            // Apply hunk decisions -> verify exact byte-for-byte composed text + version recorded
            await hunkPanel.locator('[data-hunk-action="apply"]').click();
            const manuscript = page.locator('[data-writing-field="text"]');
            await expect(manuscript).toHaveValue(SCENE_2_EXPECTED_COMPOSED);
            const versionOptions = await page.locator('[data-review-field="version"] option').count();
            expect(versionOptions).toBeGreaterThanOrEqual(1);

            // 1-step atomic undo -> exact byte-for-byte restoration of SCENE_2_TEXT
            const undoBtn = page.locator('[data-hunk-undo="review"]');
            await expect(undoBtn).toBeVisible();
            await undoBtn.click();
            await expect(manuscript).toHaveValue(SCENE_2_TEXT);
            await expect(undoBtn).toHaveCount(0);

            // =================================================================
            // Journey 3 (5B-3): Ghost Peek 400 chars + peekSceneId Zero-Pollution + Cmd+K + Unresolved Thread Filter
            // =================================================================
            // Re-save so dirty state is clean before measuring zero-pollution invariants
            const [resaveRes] = await Promise.all([
                page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/commands')),
                page.locator('[data-writing-action="save"]').click(),
            ]);
            expect(resaveRes.status()).toBe(200);

            // Refresh director preview once so planFingerprint is a real 64-hex hash
            await page.locator('[data-writing-tab="director"]').click();
            await Promise.all([
                page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context') && r.status() === 200),
                directorBar.click(),
            ]);
            await page.locator('[data-budget-drawer="director"] [data-budget-action="close"]').first().click();

            // Expand Ghost Peek on Scene 2 and verify exact last 400 chars of Scene 1
            const ghostPeek = page.locator('[data-writing-ghost-peek]');
            await expect(ghostPeek).toBeVisible();
            await ghostPeek.locator('> summary').click();
            const ghostBody = ghostPeek.locator('[data-ghost-peek-text]');
            await expect(ghostBody).toBeVisible();
            const ghostText = await ghostBody.textContent();
            expect(ghostText).toContain(EXPECTED_GHOST_TAIL_400);
            expect(ghostText.replace(/^…/, '')).toBe(EXPECTED_GHOST_TAIL_400);

            // Set explicit textarea selection and snapshot all 6 zero-pollution invariants
            await manuscript.evaluate(el => {
                el.setSelectionRange(5, 16);
            });
            const readInvariants = () => page.evaluate(() => {
                const activeBtn = document.querySelector('[data-writing-scene][aria-current="true"]');
                const statusEl = document.querySelector('[data-writing-status]');
                const editorEl = document.querySelector('[data-writing-field="text"]');
                const barEl = document.querySelector('[data-writing-budget-bar="director"]');
                return {
                    activeSceneId: activeBtn?.getAttribute('data-writing-scene') || '',
                    dirty: Boolean(statusEl?.classList.contains('is-dirty')),
                    text: editorEl?.value || '',
                    selectionStart: editorEl?.selectionStart ?? -1,
                    selectionEnd: editorEl?.selectionEnd ?? -1,
                    planFingerprint: barEl?.dataset?.planFingerprint || '',
                };
            });
            const beforePeek = await readInvariants();
            expect(beforePeek.activeSceneId).toBe('s2');
            expect(beforePeek.dirty).toBe(false);
            expect(beforePeek.selectionStart).toBe(5);
            expect(beforePeek.selectionEnd).toBe(16);
            expect(beforePeek.planFingerprint).toMatch(/^[0-9a-f]{64}$/);

            // Open peekSceneId for s1 -> switch to s3 -> close peek
            await page.locator('[data-peek-open="s1"]').first().click();
            await expect(page.locator('[data-writing-peek-pane="s1"]')).toBeVisible();
            await expect(page.locator('[data-peek-body]')).toContainText('海雾顺着石阶漫过零号船坞');

            await page.locator('[data-peek-select]').selectOption('s3');
            await expect(page.locator('[data-writing-peek-pane="s3"]')).toBeVisible();
            await expect(page.locator('[data-peek-body]')).toContainText('北塔钟楼的旋转木梯');

            await page.locator('[data-peek-close]').click();
            await expect(page.locator('[data-writing-peek-pane]')).toHaveCount(0);

            // Assert ALL 6 invariants remain 100% UNCHANGED!
            const afterPeek = await readInvariants();
            expect(afterPeek).toEqual(beforePeek);

            // Open Cmd+K Quick Jump (Control+k on Linux Chromium) and filter by chapter/scene title
            await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
            await page.keyboard.press('Control+k');
            const cmdk = page.locator('[data-writing-cmdk]');
            await expect(cmdk).toBeVisible();
            await cmdk.locator('[data-cmdk-input]').fill('钟楼');
            await expect(cmdk.locator('[data-cmdk-scene="s3"]')).toBeVisible();

            // [P1-3] IME isComposing keydown inside Cmd+K MUST NOT jump or close!
            await cmdk.locator('[data-cmdk-input]').evaluate(input => {
                input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
                input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
            });
            await expect(cmdk).toBeVisible();
            await expect(page.locator('[data-writing-scene][aria-current="true"]')).toHaveAttribute('data-writing-scene', 's2');

            await assertNoOverflowAndVisible(page, `${combo.prefix}-03-ghost-peek-and-cmdk`, [
                '[data-writing-ghost-peek]',
                '[data-writing-cmdk]',
                '[data-cmdk-scene="s3"]',
            ]);
            await saveShot(page, combo.prefix, '03-ghost-peek-and-cmdk');

            // Press Enter to jump cleanly to s3
            await page.keyboard.press('Enter');
            await expect(cmdk).toHaveCount(0);
            await expect(page.locator('[data-writing-scene][aria-current="true"]')).toHaveAttribute('data-writing-scene', 's3');
            await expect(manuscript).toHaveValue(SCENE_3_TEXT);

            // Save activeSceneId = s3 so subsequent budget preview requests on s3 succeed with HTTP 200
            const [saveS3Res] = await Promise.all([
                page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/commands')),
                page.locator('[data-writing-action="save"]').click(),
            ]);
            expect(saveS3Res.status()).toBe(200);

            // Research tab "未回收伏笔" filter
            await page.locator('[data-writing-tab="research"]').click();
            const researchPanel = page.locator('#writing-panel-research');
            await expect(researchPanel.locator('[data-research="facts"]')).toContainText('铜钟底部的刻字尚未查明出处。');
            await expect(researchPanel.locator('[data-research="facts"]')).toContainText('旧存根日期已核实为十年前。');
            await researchPanel.locator('[data-research-unresolved]').click();
            await expect(researchPanel.locator('[data-research-unresolved]')).toHaveAttribute('aria-pressed', 'true');
            await expect(researchPanel.locator('[data-research="facts"]')).toContainText('铜钟底部的刻字尚未查明出处。');
            await expect(researchPanel.locator('[data-research="facts"]')).not.toContainText('旧存根日期已核实为十年前。');

            // =================================================================
            // Journey 4 (5B-4): Mobile Bottom Drawer (390x844) / Desktop Readonly Peek Side Pane
            // =================================================================
            if (combo.isMobile) {
                const toolsBtn = page.locator('[data-writing-action="tools"]');
                await expect(toolsBtn).toBeVisible();
                await toolsBtn.click();
                const settingsDrawer = page.locator('.writing-settings.is-mobile-drawer-open');
                const toolsBackdrop = page.locator('[data-wave5b-backdrop="tools"]');
                await expect(settingsDrawer).toBeVisible();
                await expect(toolsBackdrop).toBeVisible();

                await assertNoOverflowAndVisible(page, `${combo.prefix}-04-drawer-and-peek-pane`, [
                    '.writing-settings.is-mobile-drawer-open',
                    '[data-wave5b-action="close-tools"]',
                ]);
                await saveShot(page, combo.prefix, '04-drawer-and-peek-pane');

                // [P1-5] Opening Budget Drawer from inside Mobile Tools Drawer keeps Mobile Tools Drawer open & non-inverted z-index!
                await page.locator('[data-writing-tab="director"]').click();
                await Promise.all([
                    page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context') && r.status() === 200),
                    page.locator('[data-writing-budget-bar="director"]').click(),
                ]);
                const stackedBudgetDrawer = page.locator('[data-budget-drawer="director"]');
                await expect(stackedBudgetDrawer).toBeVisible();
                await expect(settingsDrawer, `${combo.prefix}: mobile tools drawer must stay open when focusing budget drawer`).toBeVisible();
                const zOrder = await page.evaluate(() => ({
                    tools: Number(getComputedStyle(document.querySelector('.writing-settings.is-mobile-drawer-open')).zIndex),
                    budgetBackdrop: Number(getComputedStyle(document.querySelector('[data-wave5b-backdrop="budget"]')).zIndex),
                    budget: Number(getComputedStyle(document.querySelector('[data-budget-drawer="director"]')).zIndex),
                }));
                expect(zOrder.budgetBackdrop).toBeGreaterThan(zOrder.tools);
                expect(zOrder.budget).toBeGreaterThan(zOrder.budgetBackdrop);

                // First Escape closes top Budget Drawer ONLY; Mobile Tools Drawer stays open!
                await page.keyboard.press('Escape');
                await expect(stackedBudgetDrawer).toHaveCount(0);
                await expect(settingsDrawer).toBeVisible();

                // Second Escape dismisses Mobile Tools Drawer & restores focus to tools button
                await page.keyboard.press('Escape');
                await expect(settingsDrawer).toHaveCount(0);
                await expect(toolsBtn).toBeFocused();

                // Re-open & verify backdrop click dismisses drawer & restores focus
                await toolsBtn.click();
                await expect(settingsDrawer).toBeVisible();
                await toolsBackdrop.click({ position: { x: 16, y: 16 } });
                await expect(settingsDrawer).toHaveCount(0);
                await expect(toolsBtn).toBeFocused();
            } else {
                await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
                await page.locator('[data-peek-open="s1"]').first().click();
                const peekPane = page.locator('[data-writing-peek-pane="s1"]');
                await expect(peekPane).toBeVisible();
                await expect(page.locator('.writing-editor.has-peek-pane')).toBeVisible();

                // [P2-1] 1280px peek scene title must NOT be clipped; chapter input wraps cleanly below it
                const titleBox = await page.locator('[data-writing-field="sceneTitle"]').boundingBox();
                const chapterBox = await page.locator('[data-writing-field="chapterTitle"]').boundingBox();
                assert.ok(titleBox && chapterBox);
                expect(titleBox.width, `${combo.prefix}: peek sceneTitle width`).toBeGreaterThanOrEqual(200);
                expect(chapterBox.y, `${combo.prefix}: chapter input should wrap to 2nd row under peek`).toBeGreaterThanOrEqual(titleBox.y + titleBox.height - 2);

                await assertNoOverflowAndVisible(page, `${combo.prefix}-04-drawer-and-peek-pane`, [
                    '.writing-manuscript',
                    '[data-writing-peek-pane="s1"]',
                ]);
                await saveShot(page, combo.prefix, '04-drawer-and-peek-pane');

                // [P1-5] Desktop Escape priority: top Budget Drawer closes BEFORE background side Peek Pane!
                await page.locator('[data-writing-tab="director"]').click();
                await Promise.all([
                    page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/writing-preview-context') && r.status() === 200),
                    page.locator('[data-writing-budget-bar="director"]').click(),
                ]);
                const topBudget = page.locator('[data-budget-drawer="director"]');
                await expect(topBudget).toBeVisible();
                await page.keyboard.press('Escape');
                await expect(topBudget).toHaveCount(0);
                await expect(peekPane, `${combo.prefix}: background peek pane must remain open after first Escape`).toBeVisible();
                await page.keyboard.press('Escape');
                await expect(peekPane).toHaveCount(0);
            }

            const finalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            expect(finalOverflow, `${combo.prefix}: final horizontal overflow`).toBeLessThanOrEqual(0);
        } finally {
            await Promise.allSettled([context?.close(), srv?.close(), stub?.close()]);
        }

        expect(nonLoopbackRequests, `${combo.prefix}: non-loopback requests`).toEqual([]);
        expect(pageErrors, `${combo.prefix}: page errors`).toEqual([]);
        expect(consoleErrors, `${combo.prefix}: console errors`).toEqual([]);
        expect(http5xx, `${combo.prefix}: HTTP 5xx responses`).toEqual([]);
    });
}
