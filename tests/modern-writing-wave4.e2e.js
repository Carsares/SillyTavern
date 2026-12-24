import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
    BRIDGE_SCHEMA,
    BRIDGE_SCHEMA_VERSION,
    buildPlaceholderAvatarPng,
} from '../src/conversation/workspace/bridge.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';
import { startOpenAiStubServer } from './helpers/openai-stub-server.mjs';

test.describe.configure({ mode: 'serial', timeout: 180_000 });
test.use({
    serviceWorkers: 'block',
    launchOptions: { executablePath: '/usr/bin/google-chrome-stable' },
});

const MATRIX_COMBOS = [
    { prefix: 'desktop-1280-light', width: 1280, height: 900, theme: 'light' },
    { prefix: 'desktop-1280-dark', width: 1280, height: 900, theme: 'dark' },
    { prefix: 'mobile-390-light', width: 390, height: 844, theme: 'light' },
    { prefix: 'mobile-390-dark', width: 390, height: 844, theme: 'dark' },
];

const AGENT_API = '/api/conversation/v1';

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

function writeSyntheticBridgeBundle(tmpDir) {
    const cleanPng = buildPlaceholderAvatarPng();
    const bundle = {
        schema: BRIDGE_SCHEMA,
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        exportedAt: '2026-12-24T00:00:00.000Z',
        producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
        bundleKind: 'character',
        character: {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: '林舟',
                description: '霞飞路老照相馆的掌柜，言辞克制。',
                personality: '沉稳、警觉',
                scenario: '雨夜照相馆内的试探。',
                first_mes: '林舟抬眼看了看{{user}}。',
                alternate_greetings: [
                    '   ',
                    '{{user}}推门而入时，雨声正急。你听见{{random:雨,雾}}敲在窗棂上，桌上放着<b>安全转义</b>字条。',
                ],
                mes_example: [
                    '<START>',
                    '{{user}}: 今晚下雨吗？',
                    '{{char}}: 雨早下了，只是你没听见。',
                    '<START>',
                    '{{user}}: 底片在哪？',
                    '{{char}}: 柜台后面第二格，别碰错了。',
                ].join('\n'),
                creator_notes: 'Wave 4 L3 synthetic starter fixture',
                system_prompt: '',
                post_history_instructions: '',
                creator: 'wave4-e2e',
                character_version: '1.0',
                tags: ['mystery'],
                extensions: {},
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
        linkedLorebooks: [],
    };
    const filePath = path.join(tmpDir, 'linzhou-wave4.hp-tavern.json');
    fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2), 'utf8');
    return filePath;
}

async function assertNoOverflowAndVisible(page, label, selectors = []) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${label}: horizontal overflow`).toBeLessThanOrEqual(0);

    for (const sel of selectors) {
        const loc = page.locator(sel).first();
        await expect(loc, `${label}: ${sel} should be visible`).toBeVisible();
        const box = await loc.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, `${label}: ${sel} has zero bounding box`);
        const vw = await page.evaluate(() => window.innerWidth);
        expect(box.x, `${label}: ${sel} clipped on left`).toBeGreaterThanOrEqual(-1);
        expect(box.x + box.width, `${label}: ${sel} clipped on right`).toBeLessThanOrEqual(vw + 1);
    }
}

async function saveShot(page, comboPrefix, name) {
    const dir = process.env.WAVE4_SCREENSHOT_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({
        path: path.join(dir, `${comboPrefix}-${name}.png`),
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
    test(`Wave 4 L3 Full E2E [${combo.prefix}] (${combo.width}x${combo.height}, ${combo.theme})`, async ({ page }) => {
        await page.setViewportSize({ width: combo.width, height: combo.height });

        const tmpBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-wave4-e2e-'));
        const bundlePath = writeSyntheticBridgeBundle(tmpBundleDir);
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
            // Seed a loopback stub connection on the isolated server
            const connRes = await srv.client.post(`${AGENT_API}/resources`, {
                schemaVersion: 1,
                kind: 'connection',
                name: 'Wave4 Loopback Stub',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-gpt',
                    baseUrl: stub.baseUrl,
                    apiKey: 'sk-wave4-e2e-stub-key-12345678',
                    contextWindow: 32768,
                    inputLimit: 32768,
                    outputLimit: 2048,
                    maxOutputTokens: 1024,
                    workingBudget: 24000,
                },
            });
            expect(connRes.status).toBe(201);
            const stubConnId = connRes.data.id;

            await page.goto(`${srv.baseUrl}/modern/?view=writing`, { waitUntil: 'networkidle' });
            await expect(page.getByRole('heading', { name: '创作工作台' })).toBeVisible();

            // Apply requested theme via the real #themeButton toggle and verify data-theme + localStorage
            const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme);
            if (initialTheme !== combo.theme) {
                await page.locator('#themeButton').click();
            } else {
                await page.locator('#themeButton').click();
                await page.locator('#themeButton').click();
            }
            await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(combo.theme);
            const storedTheme = await page.evaluate(() => localStorage.getItem('st-modern-theme'));
            expect(storedTheme).toBe(combo.theme);

            // Keyboard Tab navigation smoke check
            await page.keyboard.press('Tab');
            const focusedTag = await page.evaluate(() => document.activeElement?.tagName || '');
            expect(['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA']).toContain(focusedTag);

            // =================================================================
            // 1. M-1 Bridge Direct-Launch & Starter Card (0 model calls)
            // =================================================================
            await page.locator('[data-bridge-file]').setInputFiles(bundlePath);
            const bridgePanel = page.locator('[data-bridge="panel"]');
            await expect(bridgePanel).toContainText('林舟');
            await expect(bridgePanel.locator('[data-bridge-action="confirm"]')).toBeEnabled();
            await bridgePanel.locator('[data-bridge-action="confirm"]').click();
            await expect(bridgePanel.locator('.writing-bridge-receipt')).toBeVisible();
            expect(stub.requests.length).toBe(0);

            await bridgePanel.locator('[data-bridge-action="create-work"]').click();
            await expect(page.getByRole('heading', { name: '新建作品' })).toBeVisible();

            const starterPanel = page.locator('[data-starter="panel"]');
            await expect(starterPanel).toBeVisible();
            expect(stub.requests.length).toBe(0);

            // Expand starter details panel if not already open
            const starterOpen = await starterPanel.evaluate(el => Boolean(el.open));
            if (!starterOpen) {
                await starterPanel.locator('summary').click();
            }
            await expect(starterPanel.locator('[data-starter-field="greeting"]')).toBeVisible();

            // Select the rich alternate greeting (index 2, since blank alt at index 0 is skipped)
            await starterPanel.locator('[data-starter-field="greeting"]').selectOption('2');
            await starterPanel.locator('[data-starter-field="user-name"]').fill('$&测试者');

            const starterPreview = starterPanel.locator('[data-starter="preview"]');
            await expect(starterPreview).toContainText('$&测试者');
            await expect(starterPreview).toContainText('<b>安全转义</b>');
            expect(await starterPreview.locator('b').count()).toBe(0);
            await expect(starterPanel).toContainText('{{random:雨,雾}}');
            await expect(starterPanel).toContainText('第二人称「你」');

            // Check 2 mes_example dialogue lines
            await starterPanel.locator('[data-starter-sample="0"]').check();
            await starterPanel.locator('[data-starter-sample="1"]').check();

            await assertNoOverflowAndVisible(page, `${combo.prefix}-01-starter`, [
                '[data-starter="panel"]',
                '[data-writing-action="create"]',
            ]);
            await saveShot(page, combo.prefix, '01-starter');

            // Bind loopback stub connection & create work
            const workTitle = `Wave4 实测作品-${combo.prefix}`;
            await page.locator('[data-writing-field="title"]').fill(workTitle);
            await page.locator('[data-writing-field="connection"]').selectOption(`agent:${stubConnId}`);
            await page.locator('[data-writing-action="create"]').click();
            await expect(page.locator('[data-writing-heading]')).toHaveText(workTitle);

            // Verify post-create quirk confirmation banner appears with 0 model calls
            const postQuirkBanner = page.locator('[data-post-quirk="banner"]');
            await expect(postQuirkBanner).toBeVisible();
            await expect(postQuirkBanner).toContainText('雨早下了，只是你没听见。');
            await expect(postQuirkBanner).toContainText('柜台后面第二格，别碰错了。');
            expect(stub.requests.length).toBe(0);

            await postQuirkBanner.locator('[data-post-quirk-action="confirm"]').click();
            await expect(postQuirkBanner).toHaveCount(0);
            expect(stub.requests.length).toBe(0);

            // Reload and verify quirks persisted + folded lazy rendering of Voice panel
            await page.reload({ waitUntil: 'networkidle' });
            await expect(page.locator(`[data-writing-open]`, { hasText: workTitle }).first()).toBeVisible();
            await page.locator(`[data-writing-open]`, { hasText: workTitle }).first().click();
            await expect(page.locator('[data-writing-heading]')).toHaveText(workTitle);

            // =================================================================
            // 2. M-2 Voice Panel & Strictly 6 Tabs
            // =================================================================
            const tabs = page.locator('.writing-tabs [role="tab"]');
            await expect(tabs).toHaveCount(6);
            expect(await tabs.allTextContents()).toEqual(['资料', '导演', '审稿', '流程', '考据', '分支']);

            const voicePanel = page.locator('[data-voice="panel"]');
            await expect(voicePanel).not.toHaveAttribute('open', '');
            await expect(voicePanel.locator('[data-voice="body"]')).toBeEmpty();

            await voicePanel.locator('summary').click();
            await expect(voicePanel).toHaveAttribute('open', '');
            const quirkTextarea = voicePanel.locator('[data-voice-quirk]').first();
            await expect(quirkTextarea).toHaveValue(/雨早下了，只是你没听见。/);
            await expect(quirkTextarea).toHaveValue(/柜台后面第二格，别碰错了。/);

            const anchorSample = '句式简短克制，少用虚饰。';
            const anchor = voicePanel.locator('[data-voice-field="anchor-text"]');
            await anchor.fill('甲'.repeat(1201));
            await expect(voicePanel.locator('[data-voice-field="anchorPublic"]')).toBeDisabled();
            await page.locator('[data-writing-action="save"]').click();
            await expect(page.locator('[data-writing-feedback]')).toContainText('请先修正');
            await page.locator('[data-writing-tab="director"]').click();
            await expect(page.locator('[data-director="hint"]')).toContainText('请先修正');
            await page.locator('[data-writing-tab="sources"]').click();
            await anchor.fill(anchorSample);
            await voicePanel.locator('[data-voice-field="anchorPublic"]').check();
            await expect(voicePanel.locator('[data-voice="anchor-count"]')).toHaveText(`${Array.from(anchorSample).length}/1200`);
            await saveWorkAndWait(page);

            // Verify persistence after reload
            await page.reload({ waitUntil: 'networkidle' });
            await page.locator(`[data-writing-open]`, { hasText: workTitle }).first().click();
            await expect(page.locator('[data-writing-heading]')).toHaveText(workTitle);
            await page.locator('[data-voice="panel"] summary').click();
            await expect(page.locator('[data-voice-field="anchor-text"]')).toHaveValue(anchorSample);
            await expect(page.locator('[data-voice-field="anchorPublic"]')).toBeChecked();

            // =================================================================
            // 3. M-3 Pure-Local Deslop, Read-Only Locate & Targeted Rewrite
            // =================================================================
            const scene1Slop = [
                '雨夜码头灯火昏暗。这不是一场普通的会面，而是蓄谋已久的试探。林舟并不是害怕，而是不想打草惊蛇。那张字条并非善意提醒，而是暗藏威胁。',
                '他指节微微泛白，眸光一闪，喉结微微滚动，呼吸微微一滞，心头一震。',
            ].join('\n');
            const scene2Slop = [
                '暗房红灯亮起。这绝非偶然的巧合，而是精心布置的陷阱。门外的人不是过客，而是旧识。',
                '掌柜下意识地攥紧衣角，眼底闪过一丝寒意，唇角微微勾起一抹冷笑，指尖微微发凉。',
            ].join('\n');

            // Populate Scene 1 + chapterTitle
            await page.locator('[data-writing-field="sceneTitle"]').fill('第一场·雨夜');
            await page.locator('[data-writing-field="chapterTitle"]').fill('第一章 雨夜');
            await page.locator('[data-writing-field="text"]').fill(scene1Slop);

            // Add Scene 2 + chapterTitle + slop text
            await page.locator('[data-writing-action="add-scene"]').click();
            await page.locator('[data-writing-field="sceneTitle"]').fill('第二场·暗房');
            await page.locator('[data-writing-field="chapterTitle"]').fill('第二章 回响');
            await page.locator('[data-writing-field="text"]').fill(scene2Slop);

            // Switch back to Scene 1 and save (still 0 model calls!)
            await page.locator('[data-writing-scene]').first().click();
            await saveWorkAndWait(page);
            expect(stub.requests.length).toBe(0);

            // Capture 02-voice-chapters screenshot (Sources tab + expanded Voice + chapter TOC)
            await page.locator('[data-writing-tab="sources"]').click();
            const voiceIsOpen = await page.locator('[data-voice="panel"]').evaluate(el => Boolean(el.open));
            if (!voiceIsOpen) await page.locator('[data-voice="panel"] summary').click();
            await expect(page.locator('details.writing-chapter-group')).toHaveCount(2);
            await assertNoOverflowAndVisible(page, `${combo.prefix}-02-voice-chapters`, [
                '[data-writing-heading]',
                '[data-voice="panel"]',
                'details.writing-chapter-group',
            ]);
            await voicePanel.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
            await expect(voicePanel.locator('[data-voice-field="anchor-text"]')).toBeInViewport();
            await saveShot(page, combo.prefix, '02-voice-chapters');

            // Open Review tab -> expand Deslop panel
            await page.locator('[data-writing-tab="review"]').click();
            const deslopPanel = page.locator('[data-deslop="panel"]');
            await deslopPanel.locator('summary').click();
            await expect(deslopPanel).toHaveAttribute('open', '');
            const deslopItems = deslopPanel.locator('[data-deslop="list"] > ul > li');
            await expect(deslopItems.nth(1)).toBeVisible();
            expect(stub.requests.length).toBe(0);

            // Record Scene 1 state before clicking 定位 on a Scene 2 finding
            const manuscript = page.locator('[data-writing-field="text"]');
            await manuscript.evaluate(el => {
                el.focus();
                el.setSelectionRange(2, 8);
                el.scrollTop = 0;
            });
            const beforeLocate = await page.evaluate(() => {
                const ta = document.querySelector('[data-writing-field="text"]');
                const activeBtn = document.querySelector('[data-writing-scene][aria-current="true"]');
                return {
                    activeSceneId: activeBtn?.dataset?.writingScene || '',
                    status: document.querySelector('[data-writing-status]')?.textContent || '',
                    selectionStart: ta?.selectionStart,
                    selectionEnd: ta?.selectionEnd,
                    scrollTop: ta?.scrollTop,
                    candidateHidden: document.querySelector('[data-writing-candidate]')?.hidden,
                };
            });

            // Click 定位 on a finding belonging to Scene 2 ("第 2 场")
            const scene2Finding = deslopItems.filter({ hasText: '第 2 场' }).first();
            await expect(scene2Finding).toBeVisible();
            await scene2Finding.locator('[data-deslop-action="locate"]').click();

            const deslopPreview = deslopPanel.locator('[data-deslop="preview"]');
            await expect(deslopPreview).toBeVisible();
            await expect(deslopPreview.locator('mark')).toHaveCount(1);

            const afterLocate = await page.evaluate(() => {
                const ta = document.querySelector('[data-writing-field="text"]');
                const activeBtn = document.querySelector('[data-writing-scene][aria-current="true"]');
                return {
                    activeSceneId: activeBtn?.dataset?.writingScene || '',
                    status: document.querySelector('[data-writing-status]')?.textContent || '',
                    selectionStart: ta?.selectionStart,
                    selectionEnd: ta?.selectionEnd,
                    scrollTop: ta?.scrollTop,
                    candidateHidden: document.querySelector('[data-writing-candidate]')?.hidden,
                };
            });
            expect(afterLocate).toEqual(beforeLocate);
            expect(stub.requests.length).toBe(0);

            await assertNoOverflowAndVisible(page, `${combo.prefix}-03-deslop-locate`, [
                '[data-deslop="panel"]',
                '[data-deslop="preview"]',
            ]);
            await deslopPreview.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
            await expect(deslopPreview.locator('mark')).toBeInViewport();
            await saveShot(page, combo.prefix, '03-deslop-locate');

            // Click 本作保留 on one finding -> verify literal added to allow & hint disappears after save
            const firstFinding = deslopItems.first();
            const allowedQuote = (await firstFinding.locator('blockquote').textContent()).trim();
            await firstFinding.locator('[data-deslop-action="allow"]').click();
            await saveWorkAndWait(page);
            expect(stub.requests.length).toBe(0);

            // Confirm literal is in writing.voice.allow via Voice panel
            await page.locator('[data-writing-tab="sources"]').click();
            await expect(page.locator('[data-voice="allow-list"]')).toContainText(allowedQuote);

            // Return to Review tab -> allowedQuote hint is gone
            await page.locator('[data-writing-tab="review"]').click();
            await expect(deslopPanel.locator('[data-deslop="list"]')).not.toContainText(allowedQuote);

            // Click 带去重写 on a finding in active scene (第 1 场)
            const scene1Finding = deslopItems.filter({ hasText: '第 1 场' }).first();
            await expect(scene1Finding).toBeVisible();
            await scene1Finding.locator('[data-deslop-action="rewrite"]').click();

            // Must switch to Director tab, select exact paragraph, pre-fill instruction, with 0 model calls!
            await expect(page.locator('#writing-panel-director')).toBeVisible();
            const rewriteInstruction = await page.locator('[data-director-field="rewrite"]').inputValue();
            expect(rewriteInstruction.length).toBeGreaterThan(5);
            expect(stub.requests.length).toBe(0);

            // Refusing to discard a pending memory must leave both scene and memory untouched.
            await page.locator('[data-writing-tab="timeline"]').click();
            const memory = page.locator('[data-timeline-field="memory"]');
            await memory.fill('尚未确认');
            await page.locator('[data-writing-tab="review"]').click();
            const crossRewrite = scene2Finding.locator('[data-deslop-action="rewrite"]');
            const prompts = [];
            const handleDialog = async dialog => {
                prompts.push(dialog.message());
                if (prompts.length === 2) await dialog.dismiss();
                else await dialog.accept();
            };
            page.on('dialog', handleDialog);
            await crossRewrite.click();
            expect(prompts[1]).toContain('放弃尚未确认的记忆');
            await expect(memory).toHaveValue('尚未确认');
            await expect(manuscript).toHaveValue(scene1Slop);
            const secondId = await page.locator('[data-writing-scene]').nth(1).getAttribute('data-writing-scene');
            const [switchResponse] = await Promise.all([
                page.waitForResponse(res => res.request().method() === 'POST' && res.url().endsWith('/commands')),
                crossRewrite.click(),
            ]);
            page.off('dialog', handleDialog);
            expect(switchResponse.status()).toBe(200);
            expect(switchResponse.request().postDataJSON().settings.writing.activeSceneId).toBe(secondId);
            await expect(page.locator('#writing-panel-director')).toBeVisible();
            await expect(page.locator('[data-writing-status]')).toContainText('已保存');
            await expect(manuscript).toHaveValue(scene2Slop);
            expect(stub.requests.length).toBe(0);

            const selInfo = await manuscript.evaluate(el => ({
                start: el.selectionStart,
                end: el.selectionEnd,
                value: el.value,
            }));
            expect(selInfo.value.slice(selInfo.start, selInfo.end)).toBe(scene2Slop.split('\n')[0]);
            expect(selInfo.end).toBeGreaterThan(selInfo.start);
            const expectedPrefix = selInfo.value.slice(0, selInfo.start);
            const expectedSuffix = selInfo.value.slice(selInfo.end);

            // Explicitly click 重写选区 against loopback stub -> diff preview -> adopt -> 0 non-selection diff!
            const rewrittenParagraph = '林舟抬手合上木匣，只听门外雨声渐紧。';
            stub.clearQueue();
            stub.enqueue({ mode: 'normal-sse', content: rewrittenParagraph });
            await page.locator('[data-director-action="rewrite"]').click();

            await expect(page.locator('[data-director="diff"]')).toBeVisible();
            await expect(page.locator('[data-director-action="adopt"]')).toBeEnabled();
            expect(stub.requests.length).toBe(1);

            await page.locator('[data-writing-tab="review"]').click();
            await scene1Finding.locator('[data-deslop-action="rewrite"]').click();
            await expect(deslopPanel.locator('[data-deslop="error"]')).toContainText('未处理的候选结果');
            await expect(manuscript).toHaveValue(scene2Slop);
            await page.locator('[data-writing-tab="director"]').click();
            await expect(page.locator('[data-director="diff"]')).toBeVisible();
            await page.locator('[data-director-action="adopt"]').click();
            const adoptedText = await manuscript.inputValue();
            expect(adoptedText).toBe(expectedPrefix + rewrittenParagraph + expectedSuffix);
            await saveWorkAndWait(page);

            // =================================================================
            // 4. M-4 Multi-Chapter Light Evolution
            // =================================================================
            // Switch to Scene 2, fill progress fields, check 承接上一场状态, add Scene 3
            await page.locator('[data-writing-scene]').nth(1).click();
            await page.locator('[data-writing-tab="timeline"]').click();
            await page.locator('[data-progress-field="location"]').fill('霞飞路暗房');
            await page.locator('[data-progress-field="relationships"]').fill('林舟怀疑来客');
            await page.locator('[data-progress-field="notes"]').fill('牛皮纸信封未拆');

            await page.locator('[data-writing-field="carryProgress"]').check();
            await page.locator('[data-writing-action="add-scene"]').click();
            await page.locator('[data-writing-field="sceneTitle"]').fill('第三场·清晨');

            await expect(page.locator('[data-progress-field="location"]')).toHaveValue('霞飞路暗房');
            await expect(page.locator('[data-progress-field="relationships"]')).toHaveValue('林舟怀疑来客');
            await expect(page.locator('[data-progress-field="notes"]')).toHaveValue('牛皮纸信封未拆');
            await expect(page.locator('[data-timeline="rotation"]')).toHaveText('0');
            await expect(page.locator('[data-timeline-field="memory"]')).toHaveValue('');
            await saveWorkAndWait(page);

            // Research tab: add secret fact & mark threadState = resolved at Scene 2
            await page.locator('[data-writing-tab="research"]').click();
            const researchEditor = page.locator('[data-research="editor"]');
            const editorOpen = await researchEditor.evaluate(el => Boolean(el.open));
            if (!editorOpen) await researchEditor.locator('summary').click();

            const sceneButtons = await page.locator('[data-writing-scene]').evaluateAll(els =>
                els.map(el => el.dataset.writingScene),
            );
            const [s1Id, s2Id] = sceneButtons;
            await page.locator('[data-research-field="kind"]').selectOption('canon');
            await page.locator('[data-research-field="category"]').selectOption('secret');
            await page.locator('[data-research-field="text"]').fill('红漆木匣里的密信已被调包');
            await page.locator('[data-research-field="fromSceneId"]').selectOption(s1Id);
            await page.locator('[data-research-field="threadState"]').selectOption('resolved');
            await page.locator('[data-research-field="resolvedScene"]').selectOption(s2Id);
            await page.locator('[data-research-action="apply"]').click();
            await saveWorkAndWait(page);

            // Verify Matrix deterministic audit suppresses unclosed_review_item for this resolved secret
            await page.locator('[data-writing-tab="sources"]').click();
            const matrixPanel = page.locator('[data-matrix="panel"]');
            const matrixOpen = await matrixPanel.evaluate(el => Boolean(el.open));
            if (!matrixOpen) await matrixPanel.locator('summary').click();
            await expect(matrixPanel.locator('[data-matrix="static"]')).not.toContainText('红漆木匣里的密信已被调包');

            // Timeline tab: select 轻快照, save light checkpoint
            await page.locator('[data-writing-tab="timeline"]').click();
            await page.locator('[data-timeline-field="light"]').check();
            await page.locator('[data-timeline-field="name"]').fill('轻快照检查点');
            await page.locator('[data-timeline-action="checkpoint"]').click();
            await saveWorkAndWait(page);

            // Fork branch at Scene 1 -> verify forked branch reopens truncated resolved thread back to open!
            await page.locator('[data-writing-scene]').first().click();
            await page.locator('[data-writing-tab="timeline"]').click();
            await page.locator('[data-timeline-field="name"]').fill('雨夜分歧线');
            await page.locator('[data-timeline-action="fork"]').click();
            await saveWorkAndWait(page);

            await page.locator('[data-writing-tab="research"]').click();
            const factsList = page.locator('[data-research="facts"]');
            await expect(factsList).toContainText('红漆木匣里的密信已被调包');
            await expect(factsList).toContainText('待回收');
            await expect(factsList).not.toContainText('已回收');

            // Timeline tab: click 对比分支 -> verify read-only comparison without switching branch or setting dirty
            await page.locator('[data-writing-tab="timeline"]').click();
            const branchBeforeCompare = await page.locator('[data-writing-branch]').textContent();
            await page.locator('[data-timeline-action="compare-branch"]').click();

            const diffHost = page.locator('[data-timeline="branch-diff"]');
            await expect(diffHost).toBeVisible();
            await expect(diffHost.locator('.writing-branch-compare')).toBeVisible();
            expect(await diffHost.locator('.writing-branch-compare-list').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(1);
            await expect(page.locator('[data-writing-branch]')).toHaveText(branchBeforeCompare);
            await expect(page.locator('[data-writing-status]')).toContainText('已保存');

            await assertNoOverflowAndVisible(page, `${combo.prefix}-04-branch-diff`, [
                '[data-timeline="branch-diff"] .writing-branch-compare',
            ]);
            await saveShot(page, combo.prefix, '04-branch-diff');

            // Final telemetry assertions
            expect(stub.requests.length, 'Only the 1 explicit rewrite should have called the stub').toBe(1);
            expect(nonLoopbackRequests, '0 non-loopback requests').toEqual([]);
            expect(pageErrors, '0 pageerror events').toEqual([]);
            expect(consoleErrors, '0 unexpected console.error events').toEqual([]);
        } finally {
            await srv.close();
            await stub.close();
            fs.rmSync(tmpBundleDir, { recursive: true, force: true });
        }
    });
}
