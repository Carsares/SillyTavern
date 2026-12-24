import fs from 'node:fs/promises';
import path from 'node:path';
import { expect } from '@playwright/test';
import { button, connection, createWork, downloadWriting, field, saveWork, startWork, test } from './modern-writing-fixture.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const cast = [
    { avatar: 'lin.png', name: '林舟', description: '守塔人，沉稳谨慎。' },
    { avatar: 'shen.png', name: '沈遥', description: '记者，手握旧收据。' },
    { avatar: 'gu.png', name: '顾衡', description: '巡捕，负责港口案件。' },
].map(({ avatar, name, description }) => ({ avatar, name, description, data: { name, description } }));

test.describe.configure({ mode: 'default', timeout: 60_000 });
test.use({
    serviceWorkers: 'block',
    writingCharacters: [cast, { scope: 'test' }],
});

test.beforeEach(async ({ page }) => {
    await page.route('/api/characters/chats', route => route.fulfill({ json: [] }));
});

async function seedThreeActorWork(page, writing) {
    const agent = writing.addAgentConnection('跨场审稿连接', 'fake-review');
    const lowBudget = writing.store.createResource({
        kind: 'connection',
        name: '极低预算连接',
        data: {
            provider: 'openai-compatible',
            executor: 'pi',
            type: 'chat',
            model: 'fake-low',
            baseUrl: 'http://127.0.0.1:9/v1',
            contextWindow: 128,
            maxOutputTokens: 32,
            workingBudget: 64,
        },
    });

    await startWork(page, '三幕矩阵测试');
    await connection(page).selectOption(`agent:${agent.id}`);
    for (const { name } of cast) {
        await page.getByRole('checkbox', { name: new RegExp(name) }).check();
    }
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景标题').fill('第一场·雨夜码头');
    await field(page, '场景正文').fill('码头的雾气很浓，林舟提着煤油灯站在栈桥边，听见远处的汽笛声。');
    const work = await createWork(page, writing);

    const [lin, shen, gu] = writing.store.getResource(work.settings.groupId).data.members;
    const conv = writing.store.getConversation(work.id).conversation;
    const scenes = [
        {
            id: 'scene-1',
            title: '第一场·雨夜码头',
            text: '码头的雾气很浓，林舟提着煤油灯站在栈桥边，听见远处的汽笛声。',
            memory: {
                text: '过期记忆：林舟已经见过红漆木匣。',
                sourceText: '已经修改前的旧正文',
                visibleTo: [lin],
            },
        },
        {
            id: 'scene-2',
            title: '第二场·暗房对峙',
            text: '暗房红灯亮起，顾衡推门进来，提到昨天午夜钟楼停摆的异常记录。',
        },
        {
            id: 'scene-3',
            title: '第三场·清晨钟楼',
            text: '清晨薄雾散去，三人在钟楼下清点底片，只剩一枚铜钥匙还没找到去向。',
        },
    ];
    const research = {
        strict: true,
        publicBrief: '三人围绕灯塔底片展开调查。',
        aliases: [{ actorId: shen, label: '姓沈的来客' }],
        facts: [
            {
                id: 'canon-c',
                kind: 'canon',
                text: '原作C：底片存放在旧栈桥库房',
                source: '卷宗一',
                quote: '',
                url: '',
                at: '2026-01-01T00:00:00.000Z',
                fromSceneId: 'scene-1',
                visibleTo: null,
                overrides: '',
            },
            {
                id: 'adapt-a',
                kind: 'adaptation',
                text: '改编A：林舟暗中把底片转移到暗房夹层',
                source: '作者改编',
                quote: '',
                url: '',
                at: '2026-01-01T00:00:00.000Z',
                fromSceneId: 'scene-2',
                visibleTo: [lin],
                overrides: 'canon-c',
            },
            {
                id: 'canon-d',
                kind: 'canon',
                text: '原作D：钟楼钥匙由守塔人保管',
                source: '卷宗二',
                quote: '',
                url: '',
                at: '2026-01-01T00:00:00.000Z',
                fromSceneId: 'scene-1',
                visibleTo: null,
                overrides: '',
            },
            {
                id: 'adapt-d1',
                kind: 'adaptation',
                text: '并行改编D1：钥匙落入记者口袋',
                source: '作者改编',
                quote: '',
                url: '',
                at: '2026-01-01T00:00:00.000Z',
                fromSceneId: 'scene-3',
                visibleTo: null,
                overrides: 'canon-d',
            },
            {
                id: 'adapt-d2',
                kind: 'adaptation',
                text: '并行改编D2：钥匙沉入码头海底',
                source: '作者改编',
                quote: '',
                url: '',
                at: '2026-01-01T00:00:00.000Z',
                fromSceneId: 'scene-3',
                visibleTo: null,
                overrides: 'canon-d',
            },
            {
                id: 'pending-1',
                kind: 'pending',
                text: '待确认条目：钟楼表盘是否被人为拨慢',
                source: '笔记',
                quote: '',
                url: '',
                at: '2026-01-01T00:00:00.000Z',
                fromSceneId: '',
                visibleTo: [],
                overrides: '',
            },
            {
                id: 'secret-1',
                kind: 'canon',
                category: 'secret',
                text: '秘密条目：沈遥其实持有备用印章',
                source: '作者设定',
                quote: '',
                url: '',
                at: '2026-01-01T00:00:00.000Z',
                fromSceneId: 'scene-1',
                visibleTo: [shen],
                overrides: '',
            },
        ],
    };

    writing.store.command(work.id, {
        schemaVersion: 1,
        type: 'conversation.configure',
        expectedContentRevision: conv.contentRevision,
        title: conv.title,
        settings: {
            writing: {
                ...conv.settings.writing,
                scenes,
                activeSceneId: 'scene-1',
                research,
            },
        },
    });

    // Reload work cleanly via list -> open so UI reflects full seeded 3x3 state
    await button(page, '作品列表').click();
    await page.locator(`[data-writing-open="${work.id}"]`).click();
    await expect(field(page, '场景正文')).toHaveValue(scenes[0].text);

    return { workId: work.id, lin, shen, gu, scenes, agent, lowBudget };
}

for (const viewport of [
    { width: 1280, height: 900, label: '1280' },
    { width: 390, height: 844, label: '390' },
]) {
    test(`L3 offline knowledge matrix & read-only cross-scene audit at ${viewport.width}x${viewport.height}`, async ({ page, writing }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });

        const nonLoopback = [];
        const pageErrors = [];
        page.on('pageerror', err => pageErrors.push(err.message));
        page.on('request', req => {
            const url = new URL(req.url());
            if (['http:', 'https:'].includes(url.protocol) && !LOOPBACK_HOSTS.has(url.hostname)) {
                nonLoopback.push(req.url());
            }
        });

        const seeded = await seedThreeActorWork(page, writing);

        // Expand 知情矩阵与跨场体检 in 资料 tab
        const matrixPanel = page.locator('[data-matrix="panel"]');
        await matrixPanel.locator('summary').click();
        await expect(matrixPanel).toHaveAttribute('open', '');

        // Verify matrix grid: cell (lin, scene-2) shows adapt-a and suppresses canon-c,
        // while cell (shen, scene-2) STILL shows canon-c!
        const linScene2 = matrixPanel.locator(`[data-matrix-cell="${seeded.lin}:scene-2"]`);
        const shenScene2 = matrixPanel.locator(`[data-matrix-cell="${seeded.shen}:scene-2"]`);
        await expect(linScene2).toContainText('改编A：林舟暗中把底片转移到暗房夹层');
        await expect(linScene2).not.toContainText('原作C：底片存放在旧栈桥库房');
        await expect(shenScene2).toContainText('原作C：底片存放在旧栈桥库房');
        await expect(shenScene2).not.toContainText('改编A：林舟暗中把底片转移到暗房夹层');

        // Verify parallel conflicting adaptations in scene-3 show BOTH with conflict marker
        const guScene3 = matrixPanel.locator(`[data-matrix-cell="${seeded.gu}:scene-3"]`);
        await expect(guScene3).toContainText('并行改编D1：钥匙落入记者口袋');
        await expect(guScene3).toContainText('并行改编D2：钥匙沉入码头海底');
        await expect(guScene3.locator('[data-matrix-conflict="true"]')).toHaveCount(2);

        // Verify overview & deterministic audit findings (stale memory, pending/secret items)
        const overview = matrixPanel.locator('[data-matrix="overview"]');
        await expect(overview).toContainText('改编冲突');
        await expect(overview).toContainText('过期记忆');
        await expect(overview).toContainText('待确认');
        await expect(overview).toContainText('秘密条目');
        await expect(matrixPanel.locator('[data-matrix="static"]')).toContainText('场景记忆已过期');

        // Verify 0px horizontal overflow at this viewport with matrix expanded
        for (const selector of ['html', '#content', '#writing-panel-sources']) {
            const overflow = await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth);
            expect(overflow, `${selector} overflow at ${viewport.width}x${viewport.height}`).toBe(0);
        }

        // 1. Run normal cross-scene audit via stub
        const targetQuote = '昨天午夜钟楼停摆的异常记录';
        const findingEvidence = '第二场提到钟楼停摆，但第三场并未交代停摆缘由与钥匙去向。';
        const findingSuggestion = '在第三场补写钟楼停摆与铜钥匙之间的关联。';
        writing.model.reply(JSON.stringify({
            status: 'fail',
            findings: [
                {
                    type: 'timeline_conflict',
                    sceneId: 'scene-2',
                    quote: targetQuote,
                    evidence: findingEvidence,
                    suggestion: findingSuggestion,
                    factIds: ['pending-1'],
                },
            ],
        }));

        const auditBtn = matrixPanel.locator('[data-matrix-action="audit"]');
        await auditBtn.click();
        const resultsEl = matrixPanel.locator('[data-matrix="results"]');
        await expect(resultsEl).toContainText(targetQuote);
        await expect(resultsEl).toContainText(findingEvidence);
        expect(writing.requests.turns.at(-1).writingTask.kind).toBe('review');

        // Snapshot exact state BEFORE locate + carry-research + carry-review
        const editorTextarea = field(page, '场景正文');
        await editorTextarea.evaluate(el => {
            el.focus();
            el.setSelectionRange(3, 9);
        });
        const beforeSnapshot = async () => {
            const conv = writing.store.getConversation(seeded.workId).conversation;
            const domState = await page.evaluate(() => {
                const ta = document.querySelector('[data-writing-field="text"]');
                const status = document.querySelector('[data-writing-status]')?.textContent || '';
                const queryVal = document.querySelector('[data-research-field="query"]')?.value || '';
                const reviewInstr = document.querySelector('[data-review-field="instructions"]')?.value || '';
                return {
                    selectionStart: ta?.selectionStart,
                    selectionEnd: ta?.selectionEnd,
                    status,
                    queryVal,
                    reviewInstr,
                };
            });
            return {
                activeSceneId: conv.settings.writing.activeSceneId,
                versions: conv.settings.writing.scenes.map(s => s.versions ?? null),
                worldInfo: conv.settings.writing.worldInfo ?? null,
                timeline: conv.settings.writing.timeline ?? null,
                domState,
            };
        };

        await page.getByText('导出作品与正文', { exact: true }).click();
        const exportBefore = await downloadWriting(page, /导出作品/, '.json');
        const stateBefore = await beforeSnapshot();

        // Click 只读定位 -> verify [data-matrix="preview"] highlights quote safely without switching scene
        await resultsEl.locator('[data-matrix-action="locate"]').first().click();
        const previewEl = matrixPanel.locator('[data-matrix="preview"]');
        await expect(previewEl).toBeVisible();
        await expect(previewEl.locator('mark')).toHaveText(targetQuote);

        if (process.env.ITEM11_SHOTS_DIR) {
            await fs.mkdir(process.env.ITEM11_SHOTS_DIR, { recursive: true });
            await page.screenshot({
                path: path.join(process.env.ITEM11_SHOTS_DIR, `matrix-${viewport.label}.png`),
                fullPage: false,
            });
        }

        // Click 带去考据 -> verify ephemeral banner appears without mutating query input
        await previewEl.locator('[data-matrix-action="carry-research"]').click();
        const carryResearch = page.locator('[data-writing-carry-research]');
        await expect(carryResearch).toBeVisible();
        await expect(carryResearch).toContainText(targetQuote);
        await expect(page.locator('[data-research-field="query"]')).toHaveValue('');
        await carryResearch.locator('[data-writing-action="close-carry"]').click();
        await expect(carryResearch).toBeHidden();

        // Return to 资料 tab and click 带去审稿 -> verify ephemeral banner appears without mutating review form
        await page.getByRole('tab', { name: '资料', exact: true }).click();
        await previewEl.locator('[data-matrix-action="carry-review"]').click();
        const carryReview = page.locator('[data-writing-carry-review]');
        await expect(carryReview).toBeVisible();
        await expect(carryReview).toContainText(targetQuote);
        await expect(page.locator('[data-review-field="instructions"]')).toHaveValue('');
        await carryReview.locator('[data-writing-action="close-carry"]').click();
        await expect(carryReview).toBeHidden();

        // Return to 资料 tab and verify byte-identical export & zero mutation across all fields
        await page.getByRole('tab', { name: '资料', exact: true }).click();
        const exportAfter = await downloadWriting(page, /导出作品/, '.json');
        const stateAfter = await beforeSnapshot();
        expect(exportAfter).toBe(exportBefore);
        expect(stateAfter.activeSceneId).toBe(stateBefore.activeSceneId);
        expect(stateAfter.versions).toEqual(stateBefore.versions);
        expect(stateAfter.worldInfo).toEqual(stateBefore.worldInfo);
        expect(stateAfter.timeline).toEqual(stateBefore.timeline);
        expect(stateAfter.domState).toEqual(stateBefore.domState);

        // 2. Low-budget / budget-blocked run MUST NEVER claim pass
        await matrixPanel.locator('[data-matrix-field="connection"]').selectOption(seeded.lowBudget.id);
        await auditBtn.click();
        await expect(matrixPanel.locator('[data-matrix-status]')).not.toHaveAttribute('data-matrix-status', 'pass');
        await expect(matrixPanel.locator('[data-matrix-status]')).toHaveAttribute('data-matrix-status', /failed|incomplete/);
        await matrixPanel.locator('[data-matrix-field="connection"]').selectOption('');

        // 3. Stop/cancel + double-click guard: zero follow-up calls after stop, zero draft mutation
        const callsBeforeStop = writing.model.calls.length;
        const releaseStop = writing.model.hold();
        await auditBtn.click();
        // Second click while running is disabled / ignored
        await expect(auditBtn).toBeDisabled();
        const stopBtn = matrixPanel.locator('[data-matrix-action="stop"]');
        await expect(stopBtn).toBeVisible();
        await stopBtn.click();
        releaseStop(JSON.stringify({ status: 'pass', findings: [] }));
        await expect(matrixPanel.locator('[data-matrix="status"]')).toContainText('已停止跨场体检');
        expect(writing.model.calls.length).toBe(callsBeforeStop + 1);

        // 4. Stale edit during in-flight run discards late result cleanly
        const releaseStale = writing.model.hold();
        await auditBtn.click();
        await expect(stopBtn).toBeVisible();
        const originalText = seeded.scenes[0].text;
        await editorTextarea.fill(`${originalText}新增未保存句。`);
        releaseStale(JSON.stringify({
            status: 'fail',
            findings: [{
                type: 'alias_drift',
                sceneId: 'scene-2',
                quote: targetQuote,
                evidence: '迟到结果不应渲染。',
                suggestion: '忽略',
                factIds: [],
            }],
        }));
        await expect(matrixPanel.locator('[data-matrix="results"]')).toBeEmpty();
        await expect(matrixPanel.locator('[data-matrix="status"]')).toContainText('过时');

        // Restore original text & save, then test branch switch cancels/clears matrix state
        await editorTextarea.fill(originalText);
        await saveWork(page);
        await page.getByRole('tab', { name: '分支', exact: true }).click();
        await page.getByRole('textbox', { name: '新分支或检查点名称（可选）', exact: true }).fill('矩阵对照支线');
        await page.getByRole('button', { name: '新建分支', exact: true }).click();
        await page.getByRole('tab', { name: '资料', exact: true }).click();
        await matrixPanel.locator('summary').click();
        await expect(matrixPanel.locator('[data-matrix="results"]')).toBeEmpty();

        // Final overflow & telemetry assertions
        for (const selector of ['html', '#content', '#writing-panel-sources']) {
            const overflow = await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth);
            expect(overflow, `${selector} final overflow at ${viewport.width}x${viewport.height}`).toBe(0);
        }
        expect(nonLoopback).toEqual([]);
        expect(pageErrors).toEqual([]);
    });

    test(`M1 collapsed matrix lazy rendering at ${viewport.width}x${viewport.height}`, async ({ page, writing }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });

        const pageErrors = [];
        page.on('pageerror', err => pageErrors.push(err.message));

        const seeded = await seedThreeActorWork(page, writing);

        // Matrix panel starts collapsed; grid MUST NOT be rendered yet
        const matrixPanel = page.locator('[data-matrix="panel"]');
        await expect(matrixPanel).not.toHaveAttribute('open', '');
        await expect(matrixPanel.locator('[data-matrix="grid"]')).toBeEmpty();

        // Perform multiple edits while collapsed
        const editorTextarea = field(page, '场景正文');
        for (let i = 1; i <= 5; i++) {
            await editorTextarea.fill(`折叠编辑第${i}次：林舟开口问道：“沈遥，底片还在吗？”`);
        }

        // Still collapsed -> grid remains empty (lazy)
        await expect(matrixPanel).not.toHaveAttribute('open', '');
        await expect(matrixPanel.locator('[data-matrix="grid"]')).toBeEmpty();

        // Expand panel -> immediately renders latest text & deterministic findings cleanly
        await matrixPanel.locator('summary').click();
        await expect(matrixPanel).toHaveAttribute('open', '');
        await expect(matrixPanel.locator(`[data-matrix-cell="${seeded.lin}:scene-2"]`)).toContainText('改编A：林舟暗中把底片转移到暗房夹层');
        await expect(matrixPanel.locator('[data-matrix="static"]')).toContainText('可能提前出现');
        await expect(matrixPanel.locator('[data-matrix="static"]')).toContainText('沈遥');

        for (const selector of ['html', '#content', '#writing-panel-sources']) {
            const overflow = await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth);
            expect(overflow, `${selector} lazy overflow at ${viewport.width}x${viewport.height}`).toBe(0);
        }

        if (process.env.ITEM23_SHOTS_DIR) {
            await fs.mkdir(process.env.ITEM23_SHOTS_DIR, { recursive: true });
            await page.screenshot({
                path: path.join(process.env.ITEM23_SHOTS_DIR, `matrix-lazy-${viewport.label}.png`),
                fullPage: false,
            });
        }

        expect(pageErrors).toEqual([]);
    });
}
