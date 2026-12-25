import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { write as writeCard } from '../src/character-card-parser.js';
import { buildPlaceholderAvatarPng } from '../src/conversation/workspace/bridge.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';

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
const EXPLICIT_SCREENSHOT_DIR = process.env.WAVE5A_SCREENSHOT_DIR || '';
let tempScreenshotDir = '';

function getScreenshotDir() {
    if (EXPLICIT_SCREENSHOT_DIR) return EXPLICIT_SCREENSHOT_DIR;
    if (!tempScreenshotDir) {
        tempScreenshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave5a-e2e-shots-'));
    }
    return tempScreenshotDir;
}

test.afterAll(() => {
    if (tempScreenshotDir) {
        fs.rmSync(tempScreenshotDir, { recursive: true, force: true });
        tempScreenshotDir = '';
    }
});
const BASE_SCENE_TEXT = '雨夜的霞飞路格外安静，照相馆橱窗里的台灯透出柔和微光，林舟靠在柜台边慢慢擦拭着旧镜头，听着屋檐滴水的声音，思绪渐渐飘远。街角路灯被雾气晕开，偶尔有黄包车夫拉着车铃匆匆经过，车轮碾过积水发出轻响，留下一串很快被雨水抹平的痕迹。';
const TYPO_SCENE_TEXT = BASE_SCENE_TEXT.replace('擦拭着旧镜头', '擦拭地旧镜头');
const PLOT_EDIT_TEXT = BASE_SCENE_TEXT + '突然有人破门而入，掏出一封带血的电报拍在柜台上。';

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
            description: '霞飞路老照相馆的掌柜，常年守着暗房。',
            personality: '沉稳克制，善于观察细节。',
            scenario: '雨夜霞飞路照相馆柜台。',
            first_mes: '林舟抬头看了来客一眼。',
            mes_example: '',
            creator_notes: 'Wave 5A E2E character fixture',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['mystery'],
            creator: 'wave5a-e2e',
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

async function waitForTransitionsToSettle(page) {
    await page.evaluate(async () => {
        const raf = () => new Promise(resolve => requestAnimationFrame(resolve));
        await raf();
        const animations = document.getAnimations().filter(a => a.effect?.getTiming?.().iterations !== Infinity);
        await Promise.all(animations.map(a => a.finished.catch(() => {})));
        await raf();
        await raf();
    });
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
    test(`Wave 5A L3 E2E [${combo.prefix}] (${combo.width}x${combo.height}, ${combo.theme})`, async ({ browser }) => {
        const context = await browser.newContext({
            viewport: { width: combo.width, height: combo.height },
            hasTouch: combo.isMobile,
            isMobile: combo.isMobile,
            serviceWorkers: 'block',
        });
        const page = await context.newPage();

        const srv = await startIsolatedServer({ configOverrides: { enableExtensions: true } });

        const nonLoopbackRequests = [];
        const pageErrors = [];
        const consoleErrors = [];
        const http5xx = [];
        const summaryPayloads = [];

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
            if (msg.type() === 'error') {
                consoleErrors.push(`${msg.text()} (${msg.location()?.url || ''})`);
            }
        });
        page.on('response', async res => {
            const status = res.status();
            if (status >= 500) {
                http5xx.push(`${status} ${res.url()}`);
            }
            if (res.request().method() === 'GET' && res.url().includes(`${AGENT_API}/conversations?view=summary`)) {
                try {
                    const body = await res.body();
                    summaryPayloads.push({ status, bytes: body.byteLength, url: res.url() });
                } catch {
                    // ignore cancelled stream on teardown
                }
            }
        });

        try {
            const charFile = await importCharacterPng(srv.client, 'linzhou-wave5a.png', makeCharacterPng('林舟'));

            // 1. Seed Work A: ~12.6 MiB work (triggers 12..16 MiB size warning banner)
            const bigWorkTitle = `体积预警长篇-${combo.prefix}`;
            const createBigRes = await srv.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: 1,
                title: bigWorkTitle,
                characterIds: [],
                worldbookIds: [],
                writing: {
                    kind: 'original',
                    brief: '超过 12 MiB 但未满 16 MiB 的长篇作品，用于验收体积提醒横幅。',
                    scenes: [{ id: 'big-s1', title: '第一章·风暴将至', text: '起始段落。' }],
                    activeSceneId: 'big-s1',
                },
            });
            expect(createBigRes.status).toBe(201);
            const bigConvId = createBigRes.data.conversationId;
            const bigWriting = structuredClone(createBigRes.data.conversation.settings.writing);
            // 14 scenes × 315,000 CJK chars × 3 bytes ≈ 13.23 MB ≈ 12.6 MiB
            const bigBlock = '风'.repeat(315000);
            bigWriting.scenes = Array.from({ length: 14 }, (_, i) => ({
                id: `big-s${i + 1}`,
                title: `第${i + 1}场·长篇手稿`,
                text: i === 0 ? '第一章正文开头：雨声敲打着玻璃窗。\n' + bigBlock : bigBlock,
            }));
            bigWriting.activeSceneId = 'big-s1';
            const bigSaveRes = await srv.client.post(`${AGENT_API}/conversations/${encodeURIComponent(bigConvId)}/commands`, {
                schemaVersion: 1,
                type: 'conversation.configure',
                expectedContentRevision: createBigRes.data.conversation.contentRevision,
                title: bigWorkTitle,
                settings: { writing: bigWriting },
            });
            expect(bigSaveRes.status).toBe(200);

            // 2. Seed Work B: Interactive light-branch, minor-edit memory & retired fact work
            const workTitle = `雨夜照相馆-${combo.prefix}`;
            const createRes = await srv.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: 1,
                title: workTitle,
                characterIds: [charFile],
                worldbookIds: [],
                writing: {
                    kind: 'original',
                    brief: '雨夜十点，霞飞路旧照相馆来了一位手持旧存根的陌生客人。',
                    scenes: [{ id: 's1', title: '第一场·雨夜柜台', text: BASE_SCENE_TEXT }],
                    activeSceneId: 's1',
                },
            });
            expect(createRes.status).toBe(201);
            const workConvId = createRes.data.conversationId;
            const seededWriting = structuredClone(createRes.data.conversation.settings.writing);
            seededWriting.scenes[0].memory = {
                text: '林舟在雨夜照相馆柜台擦拭旧镜头，等待来客。',
                sourceText: BASE_SCENE_TEXT,
                visibleTo: null,
            };
            seededWriting.scenes[0].versions = [
                { id: 'v-1', at: '2026-01-01T00:00:00.000Z', label: '初稿留版', text: '旧初稿正文。' },
                { id: 'v-2', at: '2026-01-01T01:00:00.000Z', label: '二稿留版', text: '旧二稿正文。' },
            ];
            const seedSaveRes = await srv.client.post(`${AGENT_API}/conversations/${encodeURIComponent(workConvId)}/commands`, {
                schemaVersion: 1,
                type: 'conversation.configure',
                expectedContentRevision: createRes.data.conversation.contentRevision,
                title: workTitle,
                settings: { writing: seededWriting },
            });
            expect(seedSaveRes.status).toBe(200);

            // =================================================================
            // Shot 01: Summary work list (`GET /conversations?view=summary` < 30 KiB)
            // =================================================================
            await page.goto(`${srv.baseUrl}/modern/?view=writing`, { waitUntil: 'networkidle' });
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();

            const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme);
            if (initialTheme !== combo.theme) {
                await page.locator('#themeButton').click();
            }
            await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(combo.theme);
            await waitForTransitionsToSettle(page);

            await expect(page.locator('[data-writing-open]', { hasText: bigWorkTitle })).toBeVisible();
            await expect(page.locator('[data-writing-open]', { hasText: workTitle })).toBeVisible();
            expect(summaryPayloads.length, `${combo.prefix}: must hit GET /conversations?view=summary`).toBeGreaterThanOrEqual(1);
            for (const item of summaryPayloads) {
                expect(item.status).toBe(200);
                expect(item.bytes, `${combo.prefix}: summary payload must be < 30 KiB (got ${item.bytes})`).toBeLessThan(30 * 1024);
            }

            await assertNoOverflowAndVisible(page, `${combo.prefix}-01-summary-list`, [
                '[data-writing-works]',
                '[data-writing-open]',
            ]);
            await saveShot(page, combo.prefix, '01-summary-list');

            // =================================================================
            // Shot 02: 12–16 MiB Size Warning Banner
            // =================================================================
            await page.locator('[data-writing-open]', { hasText: bigWorkTitle }).first().click();
            await expect(page.locator('[data-writing-heading]')).toHaveText(bigWorkTitle);

            // Strictly 6 writing tabs
            const tabs = page.locator('.writing-tabs [role="tab"]');
            await expect(tabs).toHaveCount(6);
            expect(await tabs.allTextContents()).toEqual(['资料', '导演', '审稿', '流程', '考据', '分支']);

            const sizeBanner = page.locator('[data-writing-size-warning]');
            await expect(sizeBanner).toBeVisible();
            await expect(sizeBanner).toContainText('接近 16 MiB 上限，建议清理旧版本或使用轻分支');

            await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
            await assertNoOverflowAndVisible(page, `${combo.prefix}-02-size-warning`, [
                '[data-writing-size-warning]',
                '.writing-tabs',
            ]);
            await saveShot(page, combo.prefix, '02-size-warning');

            // Return to list and open Work B
            await page.locator('[data-writing-action="back"]').click();
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();
            await page.locator('[data-writing-open]', { hasText: workTitle }).first().click();
            await expect(page.locator('[data-writing-heading]')).toHaveText(workTitle);
            await expect(page.locator('[data-writing-size-warning]')).toBeHidden();
            await expect(page.locator('.writing-tabs [role="tab"]')).toHaveCount(6);

            // =================================================================
            // Shot 03: Light branch note + minor-edit memory tolerance + plot-edit stale flip
            // =================================================================
            await page.locator('[data-writing-tab="timeline"]').click();
            const timelinePanel = page.locator('#writing-panel-timeline');
            await expect(timelinePanel).toBeVisible();
            await expect(timelinePanel).toContainText('新分支默认不复制分叉前历史版本，历史版本仍留在原线查看。');
            await expect(timelinePanel.locator('[data-timeline="status"]')).toContainText('已确认 · 公开');

            // Create a light branch via fork
            await timelinePanel.locator('[data-timeline-field="name"]').fill('轻分支实测线');
            await timelinePanel.locator('[data-timeline-action="fork"]').click();
            await expect(page.locator('[data-writing-branch]')).toContainText('轻分支实测线');
            await expect(timelinePanel).toContainText('新分支默认不复制分叉前历史版本，历史版本仍留在原线查看。');

            // Apply 1-char typo edit -> memory stays valid with `已确认（微调未失效）`
            const manuscript = page.locator('[data-writing-field="text"]');
            await manuscript.fill(TYPO_SCENE_TEXT);
            await expect(timelinePanel.locator('[data-timeline="status"]')).toContainText('已确认（微调未失效）');

            // Collapse middle 人物状态 details so both light-branch note and 已确认（微调未失效） fit in one frame
            await timelinePanel.locator('details', { hasText: '人物状态' }).locator('> summary').click();
            await scrollBelowStickyHeader(page, timelinePanel.locator('[data-timeline="branches"] p', { hasText: '新分支默认不复制' }));
            await assertNoOverflowAndVisible(page, `${combo.prefix}-03-light-branch-and-memory`, [
                '#writing-panel-timeline',
                '[data-timeline="status"]',
            ]);
            await saveShot(page, combo.prefix, '03-light-branch-and-memory');

            // Apply a plot edit -> memory MUST flip to `已过期，后续场景不使用`
            await manuscript.fill(PLOT_EDIT_TEXT);
            await expect(timelinePanel.locator('[data-timeline="status"]')).toContainText('已过期，后续场景不使用');

            // Restore typo text so work remains clean
            await manuscript.fill(TYPO_SCENE_TEXT);
            await expect(timelinePanel.locator('[data-timeline="status"]')).toContainText('已确认（微调未失效）');

            // =================================================================
            // Shot 04: Retired fact checkbox & 已归档 badge + Matrix retains it
            // =================================================================
            await page.locator('[data-writing-tab="research"]').click();
            const researchPanel = page.locator('#writing-panel-research');
            await expect(researchPanel).toBeVisible();

            const editorDetails = researchPanel.locator('[data-research="editor"]');
            await editorDetails.locator('> summary').click();
            await editorDetails.locator('[data-research-field="kind"]').selectOption('canon');
            await editorDetails.locator('[data-research-field="text"]').fill('旧码头钟楼每晚十点停摆（已归档设定）');
            await editorDetails.locator('[data-research-field="visibility"]').selectOption('public');
            const retiredCheckbox = editorDetails.locator('[data-research-field="retired"]');
            await expect(retiredCheckbox).toBeVisible();
            await retiredCheckbox.check();
            await editorDetails.locator('[data-research-action="apply"]').click();

            const retiredBadge = researchPanel.locator('[data-research="facts"] [data-research-retired="true"]');
            await expect(retiredBadge).toBeVisible();
            await expect(retiredBadge).toHaveText('已归档');

            // Re-open editor on the retired fact so both the retired checkbox and 已归档 badge appear
            await researchPanel.locator('[data-research="facts"] [data-research-action="edit"]').first().click();
            await expect(retiredCheckbox).toBeChecked();

            await scrollBelowStickyHeader(page, retiredBadge);
            await assertNoOverflowAndVisible(page, `${combo.prefix}-04-retired-fact`, [
                '[data-research="facts"]',
                '[data-research-retired="true"]',
            ]);
            await saveShot(page, combo.prefix, '04-retired-fact');

            // Close editor cleanly, switch to Sources tab, open Matrix and verify retired fact is STILL shown!
            await editorDetails.locator('[data-research-action="cancel"]').click();
            await page.locator('[data-writing-tab="sources"]').click();
            const matrixPanel = page.locator('[data-matrix="panel"]');
            await matrixPanel.locator('> summary').click();
            await expect(matrixPanel.locator('[data-matrix="grid"]')).toContainText('旧码头钟楼每晚十点停摆（已归档设定）');
            await expect(matrixPanel.locator('[data-matrix-retired="true"]')).toHaveText('已归档');

            const finalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            expect(finalOverflow, `${combo.prefix}: final horizontal overflow`).toBeLessThanOrEqual(0);
        } finally {
            await context.close();
            await srv.close();
        }

        expect(nonLoopbackRequests, `${combo.prefix}: non-loopback requests`).toEqual([]);
        expect(pageErrors, `${combo.prefix}: page errors`).toEqual([]);
        expect(consoleErrors, `${combo.prefix}: console errors`).toEqual([]);
        expect(http5xx, `${combo.prefix}: HTTP 5xx responses`).toEqual([]);
    });
}
