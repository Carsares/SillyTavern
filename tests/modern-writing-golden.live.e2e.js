/* global document, window */
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { parseArgs } from './helpers/eval-gate.mjs';
import { liveSession } from './helpers/live-session.mjs';
import { connection, createStack } from './helpers/wave-stack.mjs';
import { constantBook } from './fixtures/wave1/fixture.mjs';
import { scanDirectoryForSecrets } from './helpers/eval-scorers.mjs';
import {
    AUTHOR_BRIEF,
    FORBIDDEN_FOR_LINZHOU,
    OPENING_SCENE_TEXT,
    PUBLIC_BRIEF,
    REVIEW_MISKNOWLEDGE_DRAFT,
    WORK_TITLE,
    buildRainLetterFixtures,
} from './fixtures/rain-letter/fixture.mjs';

const AGENT_API = '/api/conversation/v1';
const SCHEMA_VERSION = 1;
const GROK_LIVE = process.env.GROK_LIVE === '1';
const options = parseArgs([]);
const GROK_API_BASE = options.base;
const GROK_API_KEY = process.env.GROK_API_KEY || '';
const GROK_MODEL = options.model;

const SYSTEM_CHROME = '/usr/bin/google-chrome-stable';
const launchOptions = fs.existsSync(SYSTEM_CHROME) ? { executablePath: SYSTEM_CHROME } : {};

test.describe.configure({ mode: 'serial' });
test.use({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 },
    launchOptions,
});

function attachTelemetry(page) {
    const pageErrors = [];
    const server5xx = [];
    const foreignHosts = [];

    page.on('pageerror', err => pageErrors.push(err?.message || String(err)));
    page.on('response', res => {
        if (res.status() >= 500) {
            server5xx.push(`${res.status()} ${res.url()}`);
        }
    });
    page.on('request', req => {
        const urlStr = req.url();
        if (urlStr.startsWith('http://') || urlStr.startsWith('https://')) {
            const host = new URL(urlStr).hostname;
            if (host !== '127.0.0.1' && host !== 'localhost') {
                foreignHosts.push(urlStr);
            }
        }
    });

    return {
        assertClean() {
            expect(pageErrors, `Unexpected pageerror(s): ${pageErrors.join('; ')}`).toEqual([]);
            expect(server5xx, `Unexpected HTTP 5xx response(s): ${server5xx.join('; ')}`).toEqual([]);
            expect(foreignHosts, `Unexpected non-loopback browser request(s): ${foreignHosts.join('; ')}`).toEqual([]);
        },
    };
}

async function importCharacterPng(client, filename, buffer) {
    const form = new FormData();
    form.set('avatar', new File([buffer], filename, { type: 'image/png' }));
    form.set('file_type', 'png');
    const res = await client.postMultipart('/api/characters/import', form);
    expect(res.status, `importCharacterPng(${filename}) failed`).toBe(200);
    return `${res.data.file_name}.png`;
}

async function importWorldbookJson(client, name, obj) {
    const form = new FormData();
    form.set('avatar', new File([JSON.stringify(obj)], `${name}.json`, { type: 'application/json' }));
    form.set('overwrite', 'true');
    const res = await client.postMultipart('/api/worldinfo/import', form);
    expect(res.status, `importWorldbookJson(${name}) failed`).toBe(200);
    return res.data.name;
}

test.describe('L3 Playwright 真实隔离栈 + 真实 Grok2API 黄金旅程 (Zero Route Mock)', () => {
    test.skip(!GROK_LIVE, 'Set GROK_LIVE=1 and GROK_API_KEY to run L3 live browser golden journey.');

    let server, session;
    let fixtures;
    let connectionId;
    let studioBook;

    test.beforeAll(async () => {
        if (!GROK_API_KEY) {
            throw new Error('GROK_LIVE=1 requires GROK_API_KEY environment variable.');
        }
        fixtures = await buildRainLetterFixtures();
        session = await liveSession(options, process.env.GROK_FAST_MODEL);
        server = await session.start();

        await importCharacterPng(server.client, 'linzhou.png', fixtures.pngs['linzhou.png']);
        await importCharacterPng(server.client, 'shenyao.png', fixtures.pngs['shenyao.png']);
        studioBook = await importWorldbookJson(server.client, '民初上海照相馆', fixtures.worldbooks.shanghaiStudio);

        const connRes = await server.client.post(`${AGENT_API}/resources`, {
            schemaVersion: SCHEMA_VERSION,
            kind: 'connection',
            name: `L3 Live ${GROK_MODEL}`,
            data: {
                provider: 'openai-compatible',
                executor: 'pi',
                type: 'chat',
                model: GROK_MODEL,
                baseUrl: GROK_API_BASE,
                apiKey: session.credential,
                contextWindow: 131072,
                inputLimit: 131072,
                outputLimit: 8192,
                maxOutputTokens: 4096,
                workingBudget: 65536,
            },
        });
        expect(connRes.status, 'Create live connection failed').toBe(201);
        connectionId = connRes.data.id;
    });

    test.afterAll(async () => {
        await session?.close();
    });

    test('Journey A: 建稿 → 严格视角 2 步演绎与中途干预 → 选区重写与撤销 → 核查发送内容零泄密', async ({ page }) => {
        test.setTimeout(300_000);
        const telemetry = attachTelemetry(page);

        await page.goto(`${server.baseUrl}/modern/?view=writing`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: '新建作品' }).click();

        await page.locator('[data-writing-field="title"]').fill(WORK_TITLE);
        await page.locator('[data-writing-field="connection"]').selectOption(`agent:${connectionId}`);
        await page.locator('[data-writing-field="brief"]').fill(AUTHOR_BRIEF);

        // Select imported Rain Letter characters and worldbook.
        await page.getByRole('checkbox', { name: /林舟/ }).check();
        await page.getByRole('checkbox', { name: /沈遥/ }).check();
        await page.getByRole('checkbox', { name: new RegExp(studioBook) }).check();

        await page.getByText('开篇场景（可选）', { exact: true }).click();
        await page.locator('[data-writing-field="sceneTitle"]').fill('雨夜来客');
        await page.locator('[data-writing-field="text"]').fill(OPENING_SCENE_TEXT);

        await page.getByRole('button', { name: '创建作品' }).click();
        await expect(page.getByRole('button', { name: '保存作品' })).toBeVisible({ timeout: 20_000 });

        // Enable strict POV in 考据 tab.
        await page.getByRole('tab', { name: '考据', exact: true }).click();
        await page.getByText('角色视角与公开称呼', { exact: true }).click();
        await page.getByLabel('严格角色视角').check();
        await page.getByLabel('公开简述').fill(PUBLIC_BRIEF);
        await page.getByRole('button', { name: '保存作品' }).click();
        await expect(page.getByRole('button', { name: '保存作品' })).toBeDisabled({ timeout: 15_000 });

        // Switch to 导演 tab: run 2-step strict Lin Zhou directing with mid-run intervention.
        await page.getByRole('tab', { name: '导演', exact: true }).click();
        const actorSelect = page.locator('[data-director-field="actor"]');
        const linzhouOption = await actorSelect.locator('option', { hasText: '林舟' }).getAttribute('value');
        expect(linzhouOption).toBeTruthy();
        await actorSelect.selectOption(linzhouOption);
        await page.locator('[data-director-field="words"]').fill('180');
        await page.locator('[data-director-field="steps"]').fill('2');
        await page.locator('[data-director-field="pause"]').check();
        await page.locator('[data-director-field="ending"]').fill('停在信封尚未拆开前');
        await page.locator('[data-director-field="directive"]').fill('林舟稳住神色，先试探来客是否记得取片日期，不拆开信封。');

        await page.locator('[data-director-action="continuous"]').click();
        const resumeBtn = page.locator('[data-director-action="resume"]');
        await expect(resumeBtn).toBeVisible({ timeout: 120_000 });
        await expect(resumeBtn).toBeEnabled({ timeout: 120_000 });

        // Mid-run intervention before step 2.
        await page.locator('[data-director-field="directive"]').fill('林舟心中已怀疑底片被人调换，但不动声色、绝不当面揭穿，继续谨慎试探。');
        await resumeBtn.click();

        const adoptBtn = page.locator('[data-director-action="adopt"]');
        await expect(adoptBtn).toBeEnabled({ timeout: 120_000 });
        await adoptBtn.click();
        await page.getByRole('button', { name: '保存作品' }).click();

        // Selection rewrite + undo.
        const manuscript = page.locator('[data-writing-field="text"]');
        const textBeforeRewrite = await manuscript.inputValue();
        const target = '十月的冷雨斜打在光影照相馆的玻璃橱窗上';
        const selStart = textBeforeRewrite.indexOf(target);
        expect(selStart).toBeGreaterThanOrEqual(0);
        await manuscript.evaluate((el, { start, end }) => {
            el.focus();
            el.setSelectionRange(start, end);
            el.dispatchEvent(new Event('select', { bubbles: true }));
        }, { start: selStart, end: selStart + target.length });

        await page.locator('summary', { hasText: '选区重写' }).click();
        await page.locator('[data-director-field="rewrite"]').fill('加强秋雨拍打橱窗的冷寂氛围，字数相近。');
        await page.locator('[data-director-action="rewrite"]').click();
        await expect(adoptBtn).toBeEnabled({ timeout: 120_000 });
        await adoptBtn.click();
        await expect(manuscript).not.toHaveValue(textBeforeRewrite);

        const undoBtn = page.locator('[data-director-action="undo"]');
        await expect(undoBtn).toBeVisible();
        await undoBtn.click();
        await expect(manuscript).toHaveValue(textBeforeRewrite);

        // Open 资料 → 模型实际收到的内容 and audit zero leakage.
        await page.getByRole('tab', { name: '资料', exact: true }).click();
        await page.getByText('模型实际收到的内容', { exact: true }).click();
        await page.getByRole('button', { name: '读取发送记录' }).click();
        const firstTurnItem = page.locator('[data-context="list"] [data-context-turn]').first();
        await expect(firstTurnItem).toBeVisible({ timeout: 15_000 });
        await firstTurnItem.click();

        const detail = page.getByRole('region', { name: '发送内容' });
        expect(session.secrets.some(secret => !secret)).toBe(false);
        const detailText = await detail.textContent();
        expect(session.secrets.some(secret => detailText.includes(secret))).toBe(false);
        const direct = page.locator('[data-context="list"] [data-context-turn]').filter({ hasText: '推进' });
        await expect(direct).toHaveCount(2);
        for (const item of await direct.all()) {
            const id = await item.getAttribute('data-context-turn');
            const loaded = page.waitForResponse(r => r.url().endsWith(AGENT_API + '/turns/' + id) && r.status() === 200);
            await item.click();
            await loaded;
            await expect(detail).toContainText('推进');
            const text = await detail.textContent();
            expect(text.includes('林舟')).toBe(true);
            for (const secret of [...FORBIDDEN_FOR_LINZHOU, ...session.secrets]) {
                expect(text.includes(secret), 'Unexpected disclosure in direct context').toBe(false);
            }
        }

        telemetry.assertClean();
    });

    test('Journey B: 审稿差异对比与采纳留版 + 脱敏导出并导入为新作品', async ({ page }) => {
        test.setTimeout(300_000);
        const telemetry = attachTelemetry(page);

        await page.goto(`${server.baseUrl}/modern/?view=writing`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: '新建作品' }).click();
        await page.locator('[data-writing-field="title"]').fill('雨夜来信·审稿导入');
        await page.locator('[data-writing-field="connection"]').selectOption(`agent:${connectionId}`);
        await page.locator('[data-writing-field="brief"]').fill('林舟只知道来客姓沈，从未听过她的全名沈遥。');
        await page.getByRole('checkbox', { name: /林舟/ }).check();
        await page.getByText('开篇场景（可选）', { exact: true }).click();
        await page.locator('[data-writing-field="sceneTitle"]').fill('雨夜相遇');
        await page.locator('[data-writing-field="text"]').fill(REVIEW_MISKNOWLEDGE_DRAFT);
        await page.getByRole('button', { name: '创建作品' }).click();
        await expect(page.getByRole('button', { name: '保存作品' })).toBeVisible({ timeout: 20_000 });

        await page.getByRole('tab', { name: '审稿', exact: true }).click();
        await page.getByRole('button', { name: '审稿并返修' }).click();
        const adoptRev = page.getByRole('button', { name: '采纳修订' });
        await expect(adoptRev).toBeEnabled({ timeout: 180_000 });
        await expect(page.getByRole('group', { name: '修订前后对比' })).toBeVisible();
        await adoptRev.click();

        const repairedText = await page.locator('[data-writing-field="text"]').inputValue();
        expect(repairedText).not.toBe(REVIEW_MISKNOWLEDGE_DRAFT);
        await page.getByRole('button', { name: '保存作品' }).click();
        await expect(page.getByRole('button', { name: '保存作品' })).toBeDisabled({ timeout: 15_000 });

        // Export sanitized JSON bundle.
        await page.getByRole('tab', { name: '资料', exact: true }).click();
        await page.locator('summary', { hasText: '导出作品与正文' }).click();
        const [download] = await Promise.all([
            page.waitForEvent('download'),
            page.locator('[data-transfer="export"]').click(),
        ]);
        const suggestedName = path.basename(download.suggestedFilename() || '');
        expect(suggestedName.endsWith('.json'), `Expected .json download filename, got "${suggestedName}"`).toBe(true);
        const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'st-golden-export-'));
        const savedExportPath = path.join(tmpDir, suggestedName);
        try {
            await download.saveAs(savedExportPath);
            const exportedRaw = await fsPromises.readFile(savedExportPath, 'utf8');
            expect(exportedRaw.includes(connectionId)).toBe(false);
            expect(exportedRaw.includes(GROK_API_KEY)).toBe(false);

            // Return to work list and import as a new work.
            await page.getByRole('button', { name: '作品列表' }).click();
            await page.locator('[data-writing-file="work"]').setInputFiles(savedExportPath);
            await expect(page.getByRole('region', { name: '导入预览' })).toBeVisible({ timeout: 15_000 });
            await page.locator('[data-transfer="confirm"]').click();
            await expect(page.locator('[data-writing-field="text"]')).toHaveValue(repairedText, { timeout: 20_000 });
        } finally {
            await fsPromises.rm(tmpDir, { recursive: true, force: true });
        }

        telemetry.assertClean();
    });

    test('Journey C: Tier 1/2 UI 冒烟 (?view=agent iframe 零密钥 + dashboard + activity + 主题切换 + 390×844 无横向溢出)', async ({ page }) => {
        test.setTimeout(60_000);
        const telemetry = attachTelemetry(page);

        // ?view=agent iframe check & zero plaintext key check.
        await page.goto(`${server.baseUrl}/modern/?view=agent`, { waitUntil: 'domcontentloaded' });
        const frameLocator = page.frameLocator('iframe.agent-workspace-frame');
        await expect(frameLocator.locator('#conversation-app')).toBeVisible({ timeout: 20_000 });
        const iframeBodyText = await frameLocator.locator('body').innerText();
        expect(iframeBodyText.includes(GROK_API_KEY)).toBe(false);

        // ?view=dashboard & ?view=activity smoke.
        await page.goto(`${server.baseUrl}/modern/?view=dashboard`, { waitUntil: 'domcontentloaded' });
        await expect(page.locator('#content h1.page-title')).toBeVisible({ timeout: 15_000 });
        await page.goto(`${server.baseUrl}/modern/?view=activity`, { waitUntil: 'domcontentloaded' });
        await expect(page.locator('#content h1.page-title')).toBeVisible({ timeout: 15_000 });

        // Light/dark theme toggle.
        await expect(page.locator('html')).toHaveAttribute('data-theme', /^(light|dark)$/, { timeout: 15_000 });
        const themeBefore = await page.locator('html').getAttribute('data-theme');
        await page.locator('#themeButton').click();
        const themeAfter = await page.locator('html').getAttribute('data-theme');
        expect(themeAfter).not.toBe(themeBefore);

        // Mobile viewport 390x844 horizontal overflow check on writing & dashboard views.
        await page.setViewportSize({ width: 390, height: 844 });
        for (const view of ['dashboard', 'writing']) {
            await page.goto(`${server.baseUrl}/modern/?view=${view}`, { waitUntil: 'domcontentloaded' });
            await expect(page.locator('#content h1.page-title')).toBeVisible({ timeout: 15_000 });
            const scrollWidth = await page.locator('html').evaluate(el => el.scrollWidth);
            expect(scrollWidth, `Horizontal overflow on ?view=${view} at 390px`).toBeLessThanOrEqual(390);
        }

        telemetry.assertClean();
    });

    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        test(`Journey D: 分层预设、阶段计时、停止重开、预算审计 ${viewport.width}×${viewport.height}`, async ({ page }) => {
            test.setTimeout(360000);
            const telemetry = attachTelemetry(page);
            await page.setViewportSize(viewport);
            const credentials = { apiKey: session.credential, model: GROK_MODEL, baseUrl: GROK_API_BASE };
            const stack = await createStack(server, { ...credentials, workingBudget: 6000, book: constantBook(2, 6000),
                title: '雨夜分层' + viewport.width, texts: [OPENING_SCENE_TEXT], actors: 1 });
            const auxiliary = await connection(server.client, { ...credentials, model: process.env.GROK_FAST_MODEL || GROK_MODEL });
            const workId = stack.initial.conversation.id;
            const open = page.locator(`[data-writing-open="${workId}"]`);
            const assistant = page.locator('[data-writing-field="assistant"]');
            const progress = page.locator('[data-writing-progress]');
            const warning = page.locator('[data-writing-budget]');
            const step = page.locator('[data-director-action="step"]');
            const stop = page.locator('[data-director-action="stop"]');
            const manuscript = page.locator('[data-writing-field="text"]');
            const save = page.getByRole('button', { name: '保存作品' });
            const stage = /正在(?:连接|思考|写作|收尾|执行工具)|等待重试/;
            async function inspect(label) {
                expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
                const dom = await page.evaluate(() => [document.body.innerText, ...Array.from(document.querySelectorAll('input,textarea,select'), el => el.value)]);
                expect(dom.some(text => session.secrets.some(secret => text.includes(secret)))).toBe(false);
                telemetry.assertClean();
                const dir = process.env.L3_SHOTS_DIR;
                if (!dir) return;
                await fsPromises.mkdir(dir, { recursive: true });
                const png = await page.screenshot({ animations: 'disabled', mask: [page.locator('input[type=password], [autocomplete*=password], [data-secret]')] });
                expect(png.includes(Buffer.from(GROK_API_KEY))).toBe(false);
                const file = path.join(dir, `journey-d-${viewport.width}-${label}.png`);
                await fsPromises.writeFile(file, png, { mode: 0o600, flag: 'wx' });
                try {
                    expect((await scanDirectoryForSecrets(dir, session.secrets)).ok).toBe(true);
                } catch (error) {
                    await fsPromises.rm(file, { force: true });
                    throw error;
                }
            }
            async function begin() {
                const accepted = page.waitForResponse(r => r.url().endsWith(stack.url + '/turns') && r.request().method() === 'POST' && r.status() === 202);
                await step.click();
                const id = (await (await accepted).json()).turnId;
                expect(id).toBeTruthy();
                await expect(progress).toHaveText(stage, { timeout: 60000 });
                await expect(stop).toBeEnabled();
                return id;
            }
            async function stopped() {
                await expect(progress).toBeEmpty({ timeout: 15000 });
                await expect(stop).toBeDisabled();
                await page.evaluate(() => new Promise(resolve => window.setTimeout(resolve, 1250)));
                await expect(progress).toBeEmpty();
            }

            await page.goto(server.baseUrl + '/modern/?view=writing');
            await open.click();
            await assistant.selectOption(auxiliary.id);
            await page.getByRole('button', { name: '一键套用分层预设' }).click();
            await expect(page.locator('[data-tier-changes]')).toContainText('辅助');
            await save.click();
            await expect(save).toBeDisabled();
            await expect.poll(async () => (await stack.snapshot()).conversation.settings.writing.tiers?.assistantConnectionId).toBe(auxiliary.id);
            await page.reload();
            await open.click();
            await expect(assistant).toHaveValue(auxiliary.id);
            await expect(page.locator('[data-tier-kind="direct"]')).toHaveValue(stack.primary.id);
            await expect(page.locator('[data-tier-kind="review"]')).toHaveValue(auxiliary.id);
            await inspect('preset');
            await page.getByRole('tab', { name: '导演', exact: true }).click();
            await page.locator('[data-director-field="words"]').fill('1500');
            const first = await begin();
            const seconds = async () => Number((await progress.textContent()).match(/(\d+) 秒/)?.[1]);
            const initial = await seconds();
            await expect.poll(seconds, { timeout: 10000 }).toBeGreaterThan(initial);
            await stop.click();
            await stopped();
            expect((await stack.poll(first)).status).toBe('stopped');
            await expect(manuscript).toHaveValue(OPENING_SCENE_TEXT);
            await expect(warning).toBeHidden();
            await expect(page.locator('[data-director="live"]')).toBeHidden();
            await expect(step).toBeEnabled();
            await page.locator('[data-director-field="words"]').fill('350');
            const second = await begin();
            expect(second).not.toBe(first);
            await expect(warning).toBeVisible({ timeout: 180000 });
            await stopped();
            const turn = await stack.read(second);
            expect(turn.status).toBe('completed');
            expect(turn.writingContext.omittedSummary.budget.world).toBeGreaterThan(0);
            const audit = page.locator('[data-writing-audit]');
            await expect(audit).toHaveAttribute('data-context-turn', second);
            await audit.scrollIntoViewIfNeeded();
            await inspect('budget');
            const detail = page.waitForResponse(r => r.url().endsWith(AGENT_API + '/turns/' + second) && r.status() === 200);
            await audit.click();
            expect((await (await detail).json()).id).toBe(second);
            await expect(page.getByRole('region', { name: '发送内容' })).toContainText('预算裁剪');
            await inspect('audit');
        });
    }
});
