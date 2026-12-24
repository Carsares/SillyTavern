import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { write as writeCard } from '../src/character-card-parser.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';

const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
    'base64',
);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function createLoopbackWikiStub() {
    const hits = [];
    let handler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ query: { search: [] } }));
    };

    const server = http.createServer((req, res) => {
        const hit = {
            method: req.method,
            url: req.url,
            headers: { ...req.headers },
            aborted: false,
        };
        const markAborted = () => {
            if (!res.writableEnded) hit.aborted = true;
        };
        req.once('close', markAborted);
        res.once('close', markAborted);
        hits.push(hit);
        handler(req, res, hit);
    });

    return {
        hits,
        setHandler(fn) {
            handler = fn;
        },
        resetHits() {
            hits.length = 0;
        },
        async start() {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(0, '127.0.0.1', resolve);
            });
            const addr = server.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            return { port, origin: `http://127.0.0.1:${port}` };
        },
        async close() {
            if (!server.listening) return;
            await new Promise(resolve => server.close(resolve));
        },
    };
}

async function importCharacter(client, name, description) {
    const card = writeCard(TINY_PNG, JSON.stringify({
        spec: 'chara_card_v2',
        data: { name, description, first_mes: '', tags: [] },
    }));
    const form = new FormData();
    form.set('avatar', new File([card], `${name}.png`, { type: 'image/png' }));
    form.set('file_type', 'png');
    const res = await client.postMultipart('/api/characters/import', form);
    assert.equal(res.status, 200, `importCharacter(${name}) failed: ${res.text}`);
    return `${res.data.file_name}.png`;
}

async function createSeededWork(client, characterAvatar, suffix) {
    const workTitle = `潮汐密档${suffix}`;
    const sceneId = `scene-wiki-${suffix}`;
    const manuscript = '雨夜中，银色铜哨藏在旧灯塔暗格里，无人知晓。';
    const linkedFactText = '法租界旧码头密码本编号九七';

    const createRes = await client.post('/api/conversation/v1/workspace/writing/create', {
        schemaVersion: 1,
        title: workTitle,
        characterIds: [characterAvatar],
        worldbookIds: [],
        writing: {
            kind: 'original',
            brief: '隐秘港口调查简述。',
            scenes: [{ id: sceneId, title: '第一幕', text: manuscript }],
            activeSceneId: sceneId,
        },
    });
    assert.equal(createRes.status, 201, `createSeededWork failed: ${createRes.text}`);
    const workId = createRes.data.conversationId;
    const snap = await client.get(`/api/conversation/v1/conversations/${workId}`);
    assert.equal(snap.status, 200);
    const writing = structuredClone(snap.data.conversation.settings.writing);
    writing.research = {
        strict: true,
        publicBrief: '海港夜雨。',
        aliases: [],
        facts: [
            {
                id: `fact-linked-${suffix}`,
                kind: 'canon',
                text: linkedFactText,
                source: '码头旧志',
                quote: '编号九七记录在案',
                url: 'https://example.org/archive/97',
                at: '2026-01-01T00:00:00.000Z',
                fromSceneId: '',
                visibleTo: null,
                overrides: '',
            },
        ],
    };
    const cfgRes = await client.post(`/api/conversation/v1/conversations/${workId}/commands`, {
        schemaVersion: 1,
        type: 'conversation.configure',
        expectedContentRevision: snap.data.conversation.contentRevision,
        title: workTitle,
        settings: { writing },
    });
    assert.equal(cfgRes.status, 200, `configureSeededWork failed: ${cfgRes.text}`);
    return {
        workId,
        workTitle,
        manuscript,
        linkedFactText,
    };
}

test.describe.configure({ mode: 'serial', timeout: 90_000 });

let stub;
let stubInfo;
let server;
let shenAvatar;

test.beforeAll(async () => {
    stub = createLoopbackWikiStub();
    stubInfo = await stub.start();
    server = await startIsolatedServer({
        extraEnv: {
            ST_TEST_MODE: '1',
            ST_WIKI_ISOLATED_STUB: '1',
            ST_WIKI_STUB_ORIGIN: stubInfo.origin,
        },
    });
    shenAvatar = await importCharacter(server.client, '沈遥', '随身携带旧底片的记者。');
});

test.afterAll(async () => {
    await server?.close();
    await stub?.close();
});

for (const viewport of [
    { width: 1280, height: 900, label: '1280' },
    { width: 390, height: 844, label: '390' },
]) {
    test(`L3 offline real-stack wiki research workflow at ${viewport.width}x${viewport.height}`, async ({ page }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });

        const nonLoopback = [];
        const pageErrors = [];
        const consoleErrors = [];
        const serverErrors = [];
        let secretWrites = 0;

        page.on('pageerror', err => pageErrors.push(err.message));
        page.on('console', msg => {
            if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        page.on('response', res => {
            if (res.status() >= 500) {
                serverErrors.push(`${res.status()} ${res.url()}`);
            }
        });
        page.on('request', req => {
            const url = new URL(req.url());
            if (!['http:', 'https:'].includes(url.protocol)) return;
            if (!LOOPBACK_HOSTS.has(url.hostname)) {
                nonLoopback.push(req.url());
            }
            if (url.pathname === '/api/secrets/write') {
                secretWrites += 1;
            }
        });

        await page.route('**/*', route => {
            const url = new URL(route.request().url());
            if (['http:', 'https:'].includes(url.protocol) && !LOOPBACK_HOSTS.has(url.hostname)) {
                nonLoopback.push(route.request().url());
                return route.abort();
            }
            if (url.pathname === '/api/extensions/discover') {
                return route.fulfill({ json: [] });
            }
            return route.continue();
        });

        const seeded = await createSeededWork(server.client, shenAvatar, viewport.label);

        await page.goto(`${server.baseUrl}/modern/?view=writing`, { waitUntil: 'domcontentloaded' });
        await expect(page.locator(`[data-writing-open="${seeded.workId}"]`)).toBeVisible({ timeout: 15_000 });
        await page.locator(`[data-writing-open="${seeded.workId}"]`).click();
        await expect(page.locator('[data-writing-field="text"]')).toHaveValue(seeded.manuscript, { timeout: 15_000 });

        // Create a second branch first so branch-switch abort can be exercised cleanly
        await page.getByRole('tab', { name: '分支', exact: true }).click();
        await page.getByRole('textbox', { name: '新分支或检查点名称（可选）', exact: true }).fill('对照支线');
        await page.getByRole('button', { name: '新建分支', exact: true }).click();
        await Promise.all([
            page.waitForResponse(r => r.url().endsWith('/commands') && r.status() === 200),
            page.getByRole('button', { name: '保存作品', exact: true }).click(),
        ]);
        await expect(page.locator('[data-writing-status]')).toContainText('已保存');

        // Go to 考据 tab and open 搜索公开资料
        await page.getByRole('tab', { name: '考据', exact: true }).click();
        const research = page.locator('#writing-panel-research');
        await research.getByText('搜索公开资料', { exact: true }).click();

        // Wait for characters to finish loading so privacy checks are active
        await research.getByText('角色视角与公开称呼', { exact: true }).click();
        await expect(research.locator('[data-research="aliases"]')).toContainText('沈遥', { timeout: 10_000 });
        await research.getByText('角色视角与公开称呼', { exact: true }).click();

        // 1. Select 公开百科（免密钥）, verify 配置搜索密钥 hidden & wiki-lang visible
        const providerSelect = research.locator('[data-research-field="provider"]');
        const langWrap = research.locator('[data-research="wiki-lang-wrap"]');
        const langSelect = research.locator('[data-research-field="wiki-lang"]');
        const keyBtn = research.locator('[data-research-action="key"]');
        const queryInput = research.locator('[data-research-field="query"]');
        const searchBtn = research.locator('[data-research-action="search"]');
        const searchStatus = research.locator('[data-research="search-status"]');
        const resultsList = research.locator('[data-research="results"]');

        await providerSelect.selectOption('wiki');
        await expect(keyBtn).toBeHidden();
        await expect(langWrap).toBeVisible();
        await expect(langSelect).toBeVisible();

        // 2. Privacy hard-block: title, character name, 8-char manuscript overlap, AND linked fact with URL -> 0 stub hits
        stub.resetHits();
        const blockedQueries = [
            `${seeded.workTitle} 背景`,
            '沈遥 相关考据',
            '银色铜哨藏在旧灯塔是什么',
            '旧码头密码本编号九七 历史',
        ];
        for (const blocked of blockedQueries) {
            await queryInput.fill(blocked);
            await searchBtn.click();
            await expect(searchStatus).toContainText('已阻断公开百科搜索');
        }
        expect(stub.hits).toHaveLength(0);

        // 3. Abort/clear on provider switch, lang switch, query edit, and branch switch while slow stub request is in flight
        const holdSlowStub = () => {
            let receivedResolve;
            let releaseResolve;
            const received = new Promise(resolve => { receivedResolve = resolve; });
            const gate = new Promise(resolve => { releaseResolve = resolve; });
            stub.setHandler(async (_req, res) => {
                receivedResolve();
                await gate;
                if (!res.writableEnded && !res.destroyed) {
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({
                        query: {
                            search: [{ pageid: 555, title: '迟到条目', snippet: '不应出现的迟到结果' }],
                        },
                    }));
                }
            });
            return { received, release: () => releaseResolve() };
        };

        // 3a. Provider switch aborts in-flight wiki search
        {
            const slow = holdSlowStub();
            await providerSelect.selectOption('wiki');
            await queryInput.fill('民国上海码头史');
            await searchBtn.click();
            await slow.received;
            await providerSelect.selectOption('tavily');
            slow.release();
            await expect(keyBtn).toBeVisible();
            await expect(langWrap).toBeHidden();
            await expect(resultsList).not.toContainText('迟到条目');
            await providerSelect.selectOption('wiki');
        }

        // 3b. Lang switch aborts in-flight wiki search
        {
            const slow = holdSlowStub();
            await queryInput.fill('民国上海码头史');
            await searchBtn.click();
            await slow.received;
            await langSelect.selectOption('en');
            slow.release();
            await expect(resultsList).not.toContainText('迟到条目');
            await langSelect.selectOption('zh');
        }

        // 3c. Query edit aborts in-flight wiki search
        {
            const slow = holdSlowStub();
            await queryInput.fill('民国上海码头史');
            await searchBtn.click();
            await slow.received;
            await queryInput.fill('上海有轨电车');
            slow.release();
            await expect(resultsList).not.toContainText('迟到条目');
        }

        // 3d. Branch switch aborts in-flight wiki search
        {
            const slow = holdSlowStub();
            await queryInput.fill('民国电车通车年份');
            await searchBtn.click();
            await slow.received;
            await page.getByRole('tab', { name: '分支', exact: true }).click();
            const branchSelect = page.locator('[data-timeline-field="branch"]');
            const firstOptionValue = await branchSelect.locator('option').first().getAttribute('value');
            await branchSelect.selectOption(firstOptionValue);
            await page.getByRole('button', { name: '切换分支', exact: true }).click();
            slow.release();
            await page.getByRole('tab', { name: '考据', exact: true }).click();
            await research.getByText('搜索公开资料', { exact: true }).click();
            await expect(resultsList).not.toContainText('迟到条目');
        }

        // Wait for characters again after branch switch re-rendered editor
        await research.getByText('角色视角与公开称呼', { exact: true }).click();
        await expect(research.locator('[data-research="aliases"]')).toContainText('沈遥', { timeout: 10_000 });
        await research.getByText('角色视角与公开称呼', { exact: true }).click();

        // 4. Clean public query with XSS payload in stub snippet -> sanitized, 0 XSS execution, 0 secondary requests
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
                query: {
                    search: [
                        {
                            pageid: 98765,
                            title: '上海有轨电车',
                            snippet: '<span class="searchmatch">上海</span>第一条有轨电车于 1908 年通车。<img src=x onerror="window.__wikiXss=1"><script>window.__wikiXss=2</script>',
                            url: 'https://evil.example/hijacked',
                        },
                    ],
                },
            }));
        });

        await providerSelect.selectOption('wiki');
        await langSelect.selectOption('zh');
        await queryInput.fill('上海有轨电车');
        await searchBtn.click();
        await expect(resultsList).toContainText('上海第一条有轨电车于 1908 年通车。');
        const link = resultsList.locator('a').first();
        await expect(link).toHaveAttribute('href', 'https://zh.wikipedia.org/?curid=98765');
        await expect(resultsList.locator('img, script')).toHaveCount(0);
        const xssFlag = await page.evaluate(() => window.__wikiXss);
        expect(xssFlag).toBeUndefined();
        expect(stub.hits).toHaveLength(1);

        // Assert zero horizontal overflow at current viewport
        for (const selector of ['html', '#content', '#writing-panel-research']) {
            const overflow = await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth);
            expect(overflow, `${selector} horizontal overflow at ${viewport.width}x${viewport.height}`).toBe(0);
        }

        if (process.env.ITEM11_SHOTS_DIR) {
            await fs.mkdir(process.env.ITEM11_SHOTS_DIR, { recursive: true });
            await page.screenshot({
                path: path.join(process.env.ITEM11_SHOTS_DIR, `wiki-${viewport.label}.png`),
                fullPage: false,
            });
        }

        // 5. Click 记为待确认 once -> adds 1 pending fact (visibleTo: []), button disabled, 撤销上次条目改动 removes cleanly
        const recordBtn = resultsList.locator('[data-research-action="record"]').first();
        await recordBtn.click();
        await expect(recordBtn).toBeDisabled();
        await expect(recordBtn).toHaveText('已记为待确认');
        const factsList = research.locator('[data-research="facts"]');
        await expect(factsList).toContainText('待确认');
        await expect(factsList).toContainText('仅作者和叙述者');
        await expect(factsList).toContainText('上海第一条有轨电车于 1908 年通车。');

        const undoBtn = research.locator('[data-research-action="undo"]');
        await expect(undoBtn).toBeVisible();
        await undoBtn.click();
        await expect(factsList).not.toContainText('上海第一条有轨电车于 1908 年通车。');

        // 6. Re-record -> save -> reload -> persisted!
        await searchBtn.click();
        await expect(resultsList.locator('[data-research-action="record"]').first()).toBeEnabled();
        await resultsList.locator('[data-research-action="record"]').first().click();
        await expect(factsList).toContainText('上海第一条有轨电车于 1908 年通车。');

        await Promise.all([
            page.waitForResponse(r => r.url().endsWith('/commands') && r.status() === 200),
            page.getByRole('button', { name: '保存作品', exact: true }).click(),
        ]);
        await expect(page.locator('[data-writing-status]')).toContainText('已保存');

        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.locator(`[data-writing-open="${seeded.workId}"]`)).toBeVisible({ timeout: 15_000 });
        await page.locator(`[data-writing-open="${seeded.workId}"]`).click();
        await page.getByRole('tab', { name: '考据', exact: true }).click();
        await expect(page.locator('#writing-panel-research [data-research="facts"]')).toContainText('上海第一条有轨电车于 1908 年通车。');

        // Verify persisted data on server has kind: 'pending' and visibleTo: []
        const persisted = await server.client.get(`/api/conversation/v1/conversations/${seeded.workId}`);
        assert.equal(persisted.status, 200);
        const wikiFact = persisted.data.conversation.settings.writing.research.facts.find(
            f => f.url === 'https://zh.wikipedia.org/?curid=98765',
        );
        assert.ok(wikiFact, 'Expected persisted wiki fact');
        assert.equal(wikiFact.kind, 'pending');
        assert.deepEqual(wikiFact.visibleTo, []);

        // Final strict telemetry assertions
        expect(nonLoopback).toEqual([]);
        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
        expect(serverErrors).toEqual([]);
        expect(secretWrites).toBe(0);
    });
}
