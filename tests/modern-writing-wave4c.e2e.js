import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { write as writeCard } from '../src/character-card-parser.js';
import { buildPlaceholderAvatarPng } from '../src/conversation/workspace/bridge.js';
import { DEFAULT_TASTE_PROFILE } from '../public/shared/conversation/writing-taste.js';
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
const SCREENSHOT_DIR = process.env.WAVE4C_SCREENSHOT_DIR || '/tmp/wave4c-screenshots';
const XSS_PAYLOAD = '<img src=x onerror="window.__xss=1">';
const VERBATIM_QUOTE = '遇到可疑来客总先问存根日期';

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
            description: '霞飞路老照相馆的掌柜，常年守着暗房，袖口沾着显影液气味。',
            personality: `言辞克制警惕，${VERBATIM_QUOTE}。`,
            scenario: '雨夜十点的霞飞路照相馆柜台，门铃忽然响起。',
            first_mes: '林舟抬头看了来客一眼。',
            mes_example: '{{char}}: 绝不应发送到起稿卡的示例台词。',
            creator_notes: 'Wave 4C E2E character fixture',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['mystery'],
            creator: 'wave4c-e2e',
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

async function assertNoOverflowAndVisible(page, label, selectors = [], { checkTopNotClipped = [] } = {}) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${label}: horizontal overflow`).toBeLessThanOrEqual(0);
    const stickyBottom = await page.evaluate(() => {
        const bottoms = [document.querySelector('.topbar'), document.querySelector('.writing-editor-head')]
            .filter(Boolean)
            .map(el => el.getBoundingClientRect().bottom);
        return bottoms.length ? Math.max(...bottoms) : 0;
    });
    for (const sel of selectors) {
        const loc = page.locator(sel).first();
        await expect(loc, `${label}: ${sel} should be visible`).toBeVisible();
        const box = await loc.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, `${label}: ${sel} has zero bounding box`);
        const vw = await page.evaluate(() => window.innerWidth);
        expect(box.x, `${label}: ${sel} clipped on left`).toBeGreaterThanOrEqual(-1);
        expect(box.x + box.width, `${label}: ${sel} clipped on right`).toBeLessThanOrEqual(vw + 1);
    }
    for (const sel of checkTopNotClipped) {
        const loc = page.locator(sel).first();
        await expect(loc, `${label}: ${sel} should be visible`).toBeVisible();
        const rectTop = await loc.evaluate(el => el.getBoundingClientRect().top);
        expect(rectTop, `${label}: ${sel} top (${rectTop}) clipped under sticky header (${stickyBottom})`).toBeGreaterThanOrEqual(stickyBottom - 1);
    }
}

async function scrollBelowStickyHeader(page, locator, padding = 12) {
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
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({
        path: path.join(SCREENSHOT_DIR, `${comboPrefix}-${name}.png`),
        fullPage: false,
    });
}

async function saveWorkAndWait(page) {
    const [res] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/commands')),
        page.locator('[data-writing-action="save"]').click(),
    ]);
    expect(res.status()).toBe(200);
    await expect(page.locator('[data-writing-status]')).toContainText('已保存');
}

for (const combo of MATRIX_COMBOS) {
    test(`Wave 4C L3 E2E [${combo.prefix}] (${combo.width}x${combo.height}, ${combo.theme})`, async ({ browser }) => {
        const context = await browser.newContext({
            viewport: { width: combo.width, height: combo.height },
            hasTouch: combo.isMobile,
            isMobile: combo.isMobile,
            serviceWorkers: 'block',
        });
        const page = await context.newPage();

        const stub = await startOpenAiStubServer({ models: ['stub-gpt'] });
        const srv = await startIsolatedServer({ configOverrides: { enableExtensions: true } });

        const nonLoopbackRequests = [];
        const pageErrors = [];
        const consoleErrors = [];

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

        try {
            // Seed loopback stub connection + character card on isolated server
            const connRes = await srv.client.post(`${AGENT_API}/resources`, {
                schemaVersion: 1,
                kind: 'connection',
                name: 'Wave4C Loopback Stub',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-gpt',
                    baseUrl: stub.baseUrl,
                    apiKey: 'sk-wave4c-e2e-stub-key-12345678',
                    contextWindow: 32768,
                    inputLimit: 32768,
                    outputLimit: 2048,
                    maxOutputTokens: 1024,
                    workingBudget: 24000,
                },
            });
            expect(connRes.status).toBe(201);
            const stubConnId = connRes.data.id;
            const charFile = await importCharacterPng(srv.client, 'linzhou-wave4c.png', makeCharacterPng('林舟'));

            // Create work cleanly via API so Scene 1 starts empty and character is bound
            const workTitle = `Wave4C 实测-${combo.prefix}`;
            const createRes = await srv.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: 1,
                title: workTitle,
                characterIds: [charFile],
                worldbookIds: [],
                connectionId: stubConnId,
                writing: {
                    kind: 'original',
                    brief: '雨夜十点，霞飞路旧照相馆来了一位手持旧存根的陌生客人。',
                    scenes: [{ id: 's1', title: '第一场·雨夜柜台', text: '' }],
                    activeSceneId: 's1',
                },
            });
            expect(createRes.status).toBe(201);

            await page.goto(`${srv.baseUrl}/modern/?view=writing`, { waitUntil: 'networkidle' });
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();

            // Apply requested theme
            const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme);
            if (initialTheme !== combo.theme) {
                await page.locator('#themeButton').click();
            }
            await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(combo.theme);

            // Open the created work
            await page.locator('[data-writing-open]', { hasText: workTitle }).first().click();
            await expect(page.locator('[data-writing-heading]')).toHaveText(workTitle);

            // Strictly 6 writing tabs
            const tabs = page.locator('.writing-tabs [role="tab"]');
            await expect(tabs).toHaveCount(6);
            expect(await tabs.allTextContents()).toEqual(['资料', '导演', '审稿', '流程', '考据', '分支']);

            // =================================================================
            // 1. Module 2 Starter Card: Pre-send preview (0 model calls)
            // =================================================================
            await page.locator('[data-writing-tab="director"]').click();
            const starterPanel = page.locator('[data-starter-card="panel"]');
            await expect(starterPanel).toBeVisible();
            const openIcon = starterPanel.locator('[data-starter-card-action="open"] i.fa-wand-magic-sparkles');
            await expect(openIcon).toBeVisible();
            const iconGlyph = await openIcon.evaluate(el => getComputedStyle(el, '::before').content);
            expect(iconGlyph && iconGlyph !== 'none' && iconGlyph !== '""', 'fa-wand-magic-sparkles glyph must render').toBe(true);
            if (combo.isMobile) {
                const openBtnBox = await starterPanel.locator('[data-starter-card-action="open"]').boundingBox();
                expect(openBtnBox.height, `${combo.prefix}: mobile starter trigger touch height`).toBeGreaterThanOrEqual(40);
            }
            await starterPanel.locator('[data-starter-card-action="open"]').click();

            const previewBox = starterPanel.locator('[data-starter-card="preview"]');
            await expect(previewBox).toBeVisible();
            expect(stub.requests.length).toBe(0);
            await expect(previewBox).toContainText('林舟');
            await expect(previewBox).toContainText('Wave4C Loopback Stub');
            await expect(previewBox).toContainText('不发送的内容');

            await scrollBelowStickyHeader(page, starterPanel);
            await assertNoOverflowAndVisible(page, `${combo.prefix}-03-starter-preview`, [
                '[data-starter-card="panel"]',
                '[data-starter-card-action="open"]',
                '[data-starter-card="preview"]',
                '[data-starter-card-action="confirm"]',
            ], {
                checkTopNotClipped: ['[data-starter-card="panel"]', '[data-starter-card="preview"]'],
            });
            await saveShot(page, combo.prefix, '03-starter-preview');

            // Cancel preview -> 0 model calls
            await previewBox.locator('[data-starter-card-action="close"]').click();
            await expect(previewBox).toHaveCount(0);
            expect(stub.requests.length).toBe(0);

            // Re-open preview and confirm send with deterministic verified starter JSON
            const hook1Opening = '雨点敲在霞飞路照相馆的玻璃门上。林舟擦净手指上的显影液，抬头望向来客手中的旧存根。';
            const hook2Opening = '门铃轻响时，暗房红灯刚好熄灭。林舟合上木匣，低声问起三年前那张未取走的底片。';
            stub.enqueue({
                mode: 'normal-sse',
                content: JSON.stringify({
                    hooks: [
                        { angle: '雨夜试探', opening: hook1Opening, question: `存根编号究竟指向谁？${XSS_PAYLOAD}` },
                        { angle: '暗房旧账', opening: hook2Opening, question: '底片里藏着什么秘密？' },
                        { angle: '错位重逢', opening: '来客收起黑伞，把一张泛黄收据推到柜台边缘。', question: '对方为何避谈真名？' },
                    ],
                    beats: [
                        '林舟不动声色核对存根日期，先试探来客是否知道暗房规矩。',
                        '来客提及旧照背景里的第三个人，引发短暂僵持。',
                    ],
                    quirks: [
                        { actorId: 'A1', rule: `先问存根日期再接话 ${XSS_PAYLOAD}`, quote: VERBATIM_QUOTE },
                        { actorId: 'A1', rule: '编造的无依据口癖', quote: '原卡中完全不存在的编造引文' },
                    ],
                }),
            });

            await starterPanel.locator('[data-starter-card-action="open"]').click();
            await expect(previewBox).toBeVisible();
            await previewBox.locator('[data-starter-card-action="confirm"]').click();

            const resultBox = starterPanel.locator('[data-starter-card="result"]');
            await expect(resultBox).toBeVisible({ timeout: 15_000 });
            expect(stub.requests.length).toBe(1);
            await expect(resultBox.locator('[data-starter-card="quirk-note"]')).toContainText('引文已核对原卡，规则为模型归纳');
            await expect(resultBox.locator('[data-starter-card="rejected"]')).toContainText('已自动过滤 1 条');
            await expect(resultBox).toContainText(XSS_PAYLOAD);
            expect(await page.evaluate(() => window.__xss)).toBeUndefined();
            expect(await resultBox.locator('img').count()).toBe(0);

            await scrollBelowStickyHeader(page, starterPanel);
            await assertNoOverflowAndVisible(page, `${combo.prefix}-04-starter-result`, [
                '[data-starter-card="result"]',
                '[data-starter-card="quirk-note"]',
            ], {
                checkTopNotClipped: ['[data-starter-card="panel"]', '[data-starter-card="result"]'],
            });
            await saveShot(page, combo.prefix, '04-starter-result');

            // Adopt Hook 1 on empty Scene 1 -> fills manuscript & keeps panel visible
            await resultBox.locator('[data-starter-card-action="adopt-hook"][data-starter-card-hook="0"]').click();
            await expect(page.locator('[data-writing-field="text"]')).toHaveValue(hook1Opening);
            await expect(resultBox).toBeVisible();

            // Verify 1-step Undo works
            const undoBtn = resultBox.locator('[data-starter-card-action="undo-hook"]');
            await expect(undoBtn).toBeVisible();
            await undoBtn.click();
            await expect(page.locator('[data-writing-field="text"]')).toHaveValue('');

            // Re-adopt Hook 1 so Scene 1 is non-empty, then click Hook 2 -> explicit replace vs append choice
            await resultBox.locator('[data-starter-card-action="adopt-hook"][data-starter-card-hook="0"]').click();
            await expect(page.locator('[data-writing-field="text"]')).toHaveValue(hook1Opening);
            await resultBox.locator('[data-starter-card-action="adopt-hook"][data-starter-card-hook="1"]').click();

            const hookChoice = resultBox.locator('[data-starter-card="hook-choice"]');
            await expect(hookChoice).toBeVisible();
            await expect(hookChoice).toContainText('替换首场');
            await expect(hookChoice).toContainText('追加到首场');
            await scrollBelowStickyHeader(page, resultBox.locator('[data-starter-card-hook-item="1"]'));
            await assertNoOverflowAndVisible(page, `${combo.prefix}-05-starter-nonempty-choice`, [
                '[data-starter-card="hook-choice"]',
                '[data-starter-card-action="hook-replace"]',
                '[data-starter-card-action="hook-append"]',
            ], {
                checkTopNotClipped: ['[data-starter-card="hook-choice"]'],
            });
            if (!combo.isMobile) {
                const [b1, b2, b3] = await Promise.all([
                    hookChoice.locator('[data-starter-card-action="hook-replace"]').boundingBox(),
                    hookChoice.locator('[data-starter-card-action="hook-append"]').boundingBox(),
                    hookChoice.locator('[data-starter-card-action="hook-cancel"]').boundingBox(),
                ]);
                expect(Math.abs(b1.y - b2.y), `${combo.prefix}: desktop hook buttons aligned on one row`).toBeLessThanOrEqual(2);
                expect(Math.abs(b1.y - b3.y), `${combo.prefix}: desktop hook cancel aligned on one row`).toBeLessThanOrEqual(2);
            }
            await saveShot(page, combo.prefix, '05-starter-nonempty-choice');
            await hookChoice.locator('[data-starter-card-action="hook-cancel"]').click();

            // Enable strict POV in Research tab -> return to Director tab -> test strict beat warning
            await page.locator('[data-writing-tab="research"]').click();
            await page.locator('#writing-panel-research summary', { hasText: '角色视角与公开称呼' }).click();
            await page.locator('[data-research-field="strict"]').check();
            await page.locator('[data-writing-tab="director"]').click();

            await resultBox.locator('[data-starter-card-beat="0"]').check();
            await resultBox.locator('[data-starter-card-action="adopt-beats"]').click();
            const beatConfirm = resultBox.locator('[data-starter-card="beat-confirm"]');
            await expect(beatConfirm).toBeVisible();
            await expect(beatConfirm).toContainText('导演指令会发给当前视点角色，请先删去幕后秘密');
            // R1-15: no duplicate static warning directly above beat-confirm
            await expect(resultBox.locator('[data-starter-card="strict-beat"]')).toHaveCount(0);
            await scrollBelowStickyHeader(page, resultBox.locator('[data-starter-card="block-beats"]'));
            await assertNoOverflowAndVisible(page, `${combo.prefix}-06-starter-strict-warning`, [
                '[data-starter-card="beat-confirm"]',
            ], {
                checkTopNotClipped: ['[data-starter-card="block-beats"]', '[data-starter-card="beat-confirm"]'],
            });
            await saveShot(page, combo.prefix, '06-starter-strict-warning');

            await beatConfirm.locator('[data-starter-card-action="beat-confirm-replace"]').click();
            await expect(page.locator('[data-director-field="directive"]')).toHaveValue(/先试探来客是否知道暗房规矩/);

            // Adopt Quirk 1 into Voice card
            await resultBox.locator('[data-starter-card-quirk="0"]').check();
            await resultBox.locator('[data-starter-card-action="adopt-quirks"]').click();
            await expect(resultBox.locator('[data-starter-card="quirk-preview"]')).toBeVisible();
            await resultBox.locator('[data-starter-card-action="quirk-confirm"]').click();

            // Close starter card and save work
            await resultBox.locator('[data-starter-card-action="close"]').click();
            await saveWorkAndWait(page);

            // =================================================================
            // 2. Module 1 Taste Panel (Lazy render, Default OFF, 0 model calls)
            // =================================================================
            await page.locator('[data-writing-tab="review"]').click();
            const tastePanel = page.locator('[data-taste="panel"]');
            await expect(tastePanel).not.toHaveAttribute('open', '');
            await expect(tastePanel.locator('[data-taste="body"]')).toBeEmpty();

            const reqCountBeforeTaste = stub.requests.length;
            await tastePanel.locator('summary').click();
            await expect(tastePanel).toHaveAttribute('open', '');
            await tastePanel.locator('[data-taste-action="load-default"]').click();
            await expect(tastePanel.locator('[data-taste-field="text"]')).toHaveValue(DEFAULT_TASTE_PROFILE);
            await expect(tastePanel.locator('[data-taste-field="enabled"]')).not.toBeChecked();
            expect(stub.requests.length).toBe(reqCountBeforeTaste);

            await scrollBelowStickyHeader(page, tastePanel);
            await assertNoOverflowAndVisible(page, `${combo.prefix}-01-taste-panel`, [
                '[data-taste="panel"]',
                '[data-taste-field="text"]',
                '[data-taste-field="enabled"]',
            ], {
                checkTopNotClipped: ['[data-taste="panel"]'],
            });
            if (combo.isMobile) {
                const loadBtnBox = await tastePanel.locator('[data-taste-action="load-default"]').boundingBox();
                expect(loadBtnBox.height, `${combo.prefix}: mobile taste button touch height`).toBeGreaterThanOrEqual(40);
            }
            await saveShot(page, combo.prefix, '01-taste-panel');

            // Enable taste & save
            await tastePanel.locator('[data-taste-field="enabled"]').check();
            await saveWorkAndWait(page);

            // =================================================================
            // 3. Review with Taste Perspective (Read-only, No auto-repair, XSS-safe)
            // =================================================================
            stub.enqueue({
                mode: 'normal-sse',
                content: JSON.stringify({
                    status: 'fail',
                    issues: [
                        {
                            quote: '雨点敲在霞飞路照相馆的玻璃门上。',
                            evidence: '测试硬性对照条目，用于验证硬伤与口味参考并排展示。',
                            suggestion: '可保留原句并补充门铃细节。',
                        },
                    ],
                    taste: [
                        {
                            quote: '林舟擦净手指上的显影液，抬头望向来客手中的旧存根。',
                            principle: '活人感与棱角',
                            suggestion: `强化人物警惕反应，并转义 ${XSS_PAYLOAD}`,
                        },
                        {
                            quote: '正文中不存在的口味引文',
                            principle: '应被忽略',
                            suggestion: '无法定位时直接忽略计数',
                        },
                    ],
                }),
            });

            await page.locator('[data-review-action="review"]').click();
            const tasteReport = page.locator('[data-review="taste-report"]');
            await expect(tasteReport).toBeVisible({ timeout: 15_000 });
            await expect(tasteReport).toContainText('口味参考（不影响审稿结论）');
            await expect(tasteReport.locator('[data-review="taste-dropped"]')).toContainText('已忽略 1 条');
            await expect(tasteReport).toContainText(XSS_PAYLOAD);
            expect(await tasteReport.locator('[data-review-action="fix"]').count()).toBe(0);
            expect(await tasteReport.locator('button').count()).toBe(0);
            expect(await tasteReport.locator('img').count()).toBe(0);
            expect(await page.evaluate(() => window.__xss)).toBeUndefined();

            // Hard issue still has its own fix button
            expect(await page.locator('[data-review="report"] [data-review-action="fix"]').count()).toBe(1);

            await scrollBelowStickyHeader(page, page.locator('[data-review="result"]'));
            await assertNoOverflowAndVisible(page, `${combo.prefix}-02-review-with-taste`, [
                '[data-review="result"]',
                '[data-review="taste-report"]',
            ], {
                checkTopNotClipped: ['[data-review="result"]'],
            });
            await saveShot(page, combo.prefix, '02-review-with-taste');

            // Verify Version History restore works (created automatically when hook was adopted)
            const versionSelect = page.locator('[data-review-field="version"]');
            await expect(versionSelect).toBeVisible();
            const versionCount = await versionSelect.locator('option').count();
            expect(versionCount).toBeGreaterThanOrEqual(1);
            await versionSelect.selectOption({ index: versionCount - 1 });
            await page.locator('[data-review-action="restore"]').click();
            await expect(page.locator('[data-writing-field="text"]')).toHaveValue('');

            // R1-4: Verify genuine branch create/switch resets starter preview cleanly with 0 outbound requests
            const reqCountBeforeSwitches = stub.requests.length;
            await page.locator('[data-writing-tab="director"]').click();
            await page.locator('[data-starter-card-action="open"]').click();
            await expect(page.locator('[data-starter-card="preview"]')).toBeVisible();

            await page.locator('[data-writing-tab="timeline"]').click();
            await page.locator('[data-timeline-field="name"]').fill('实测新分支');
            page.once('dialog', dialog => dialog.accept());
            await page.locator('[data-timeline-action="fork"]').click();
            await expect(page.locator('[data-writing-branch]')).toContainText('实测新分支');
            await page.locator('[data-writing-tab="director"]').click();
            await expect(page.locator('[data-starter-card="preview"]')).toHaveCount(0);
            expect(stub.requests.length).toBe(reqCountBeforeSwitches);

            // Also verify work-list switch (`back`) cancels preview cleanly with 0 outbound requests
            await page.locator('[data-starter-card-action="open"]').click();
            await expect(page.locator('[data-starter-card="preview"]')).toBeVisible();
            page.once('dialog', dialog => dialog.accept());
            await page.locator('[data-writing-action="back"]').click();
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();
            expect(stub.requests.length).toBe(reqCountBeforeSwitches);

            // Zero console errors, zero page errors, zero non-loopback requests
            expect(pageErrors, `${combo.prefix}: pageerror`).toEqual([]);
            expect(consoleErrors, `${combo.prefix}: console.error`).toEqual([]);
            expect(nonLoopbackRequests, `${combo.prefix}: non-loopback requests`).toEqual([]);
        } finally {
            await context.close();
            await srv.close();
            await stub.close();
        }
    });
}
