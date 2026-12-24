import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { directorContent } from '../public/modern/actions/writing-director.js';
import {
    buildContinuityWindows,
    continuityAuditPrompt,
    finalizeContinuityRun,
    parseContinuityAudit,
} from '../public/modern/actions/writing-matrix.js';
import { planContent, readPlan } from '../public/modern/actions/writing-plan.js';
import { questionContent, parseQuestions } from '../public/modern/actions/writing-questions.js';
import { newReviewSettings, runReview } from '../public/modern/actions/writing-review.js';
import { applyRewrite, readRewrite, rewriteContent } from '../public/modern/actions/writing-rewrite.js';
import { extractPrompt, parseExtraction } from '../public/shared/conversation/writing-extract.js';
import { estimateTokens } from '../public/shared/conversation/tokens/index.js';
import { parseArgs } from './helpers/eval-gate.mjs';
import { liveSession } from './helpers/live-session.mjs';
import { connection } from './helpers/wave-stack.mjs';
import { holdout, budget, parameters } from './fixtures/wave1/fixture.mjs';
import { median, scanDirectoryForSecrets } from './helpers/eval-scorers.mjs';
import { auditExtractionQuotes, auditProseConstraints, auditSelectionRewriteDiff } from './helpers/eval-scorers.mjs';
import {
    AUTHOR_BRIEF,
    OPENING_SCENE_TEXT,
    PUBLIC_BRIEF,
    REVIEW_MISKNOWLEDGE_DRAFT,
    SELECTION_REWRITE_DRAFT,
    SELECTION_REWRITE_TARGET,
    WORK_TITLE,
    buildRainLetterFixtures,
} from './fixtures/rain-letter/fixture.mjs';

const AGENT_API = '/api/conversation/v1';
const SCHEMA_VERSION = 1;

const LIVE_ENABLED = process.env.GROK_LIVE === '1';
const options = parseArgs([]);
const GROK_API_BASE = options.base;
const GROK_MODEL = options.model;
const GROK_FAST_MODEL = process.env.GROK_FAST_MODEL || '';
const GROK_API_KEY = process.env.GROK_API_KEY || '';

async function pollTurn(client, turnId, timeoutMs = 180_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await client.get(`${AGENT_API}/turns/${encodeURIComponent(turnId)}`);
        assert.equal(res.status, 200, `GET /turns/${turnId} failed`);
        if (['completed', 'failed', 'stopped', 'interrupted'].includes(res.data?.status)) {
            return res.data;
        }
        await new Promise(resolve => setTimeout(resolve, 400));
    }
    throw new Error(`Live turn ${turnId} timed out after ${timeoutMs}ms`);
}

async function importCharacterPng(client, filename, buffer) {
    const form = new FormData();
    form.set('avatar', new File([buffer], filename, { type: 'image/png' }));
    form.set('file_type', 'png');
    const res = await client.postMultipart('/api/characters/import', form);
    assert.equal(res.status, 200, `importCharacterPng(${filename}) failed`);
    return `${res.data.file_name}.png`;
}

async function importWorldbookJson(client, name, obj) {
    const form = new FormData();
    form.set('avatar', new File([JSON.stringify(obj)], `${name}.json`, { type: 'application/json' }));
    form.set('overwrite', 'true');
    const res = await client.postMultipart('/api/worldinfo/import', form);
    assert.equal(res.status, 200, `importWorldbookJson(${name}) failed`);
    return res.data.name;
}

function summarizeMetrics(taskName, startedAt, turn) {
    const durationMs = Date.now() - startedAt;
    const contentLen = (turn.content || '').length;
    const reasoningLen = turn.reasoning?.length ?? null;
    const thinkingRatio = reasoningLen !== null && contentLen + reasoningLen > 0 ? Number((reasoningLen / (contentLen + reasoningLen)).toFixed(3)) : null;
    const usage = turn.usage ?? {};
    return {
        task: taskName,
        durationMs,
        status: turn.status,
        contentChars: contentLen,
        reasoningChars: reasoningLen,
        thinkingRatio,
        inputTokens: usage.inputTokens ?? null,
        outputTokens: usage.outputTokens ?? null,
        reasoningTokens: usage.reasoningTokens ?? null,
    };
}

describe('L2 真实 Grok2API 全 7 类 writingTask 协议与解析契约测试', { skip: !LIVE_ENABLED }, () => {
    let server;
    let session;
    let fixtures;
    let connectionId;
    let workId;
    let sceneId;
    let linzhouId;
    let shenyaoId;
    let characters;
    const metrics = [];

    async function runWritingTurn({ kind, content, actorId = undefined, targetWorkId = workId, targetSceneId = sceneId, override, expectedModel = GROK_MODEL }) {
        const snap = await server.client.get(`${AGENT_API}/conversations/${targetWorkId}`);
        assert.equal(snap.status, 200);
        const rev = snap.data.conversation.contentRevision;
        const startedAt = Date.now();
        const begin = server.wire.length;
        const statusIndex = server.statuses.length;

        const accepted = await server.client.post(`${AGENT_API}/conversations/${targetWorkId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: rev,
            content,
            writingTask: {
                kind,
                sceneId: targetSceneId, connectionId: override,
                ...(actorId ? { actorId } : {}),
            },
        });
        assert.equal(accepted.status, 202, `Start ${kind} turn failed`);

        const id = accepted.data.turnId;
        const events = await server.client.eventsUntil(AGENT_API + '/conversations/' + targetWorkId + '/events?after=' + accepted.data.eventCursor,
            e => e.turnId === id && ['text.delta', 'turn.completed', 'turn.failed', 'turn.stopped'].includes(e.type), 180000);
        const firstTextMs = events.at(-1).type === 'text.delta' ? Date.now() - startedAt : null;
        const turn = await pollTurn(server.client, id);
        const stat = summarizeMetrics(kind, startedAt, turn);
        const requests = server.wire.slice(begin);
        assert.ok(requests.length && requests.every(body => body.model === expectedModel), 'Unexpected model routing');
        Object.assign(stat, { model: expectedModel, firstTextMs, http429: server.statuses.slice(statusIndex).filter(s => s === 429).length });
        metrics.push(stat);
        assert.notEqual(turn.finishReason, 'length');

        assert.equal(turn.status, 'completed', `${kind} turn failed`);
        assert.ok(typeof turn.content === 'string' && turn.content.trim().length > 0, `${kind} returned empty content`);
        if (GROK_API_KEY) {
            assert.equal(session.secrets.some(secret => JSON.stringify(turn).includes(secret)), false, `${kind} turn response leaked GROK_API_KEY`);
        }
        return turn;
    }

    async function updateSceneText(newText, { brief = AUTHOR_BRIEF } = {}) {
        const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
        assert.equal(snap.status, 200);
        const writing = structuredClone(snap.data.conversation.settings.writing);
        writing.brief = brief;
        writing.scenes[0].text = newText;
        const res = await server.client.post(`${AGENT_API}/conversations/${workId}/commands`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'conversation.configure',
            expectedContentRevision: snap.data.conversation.contentRevision,
            title: WORK_TITLE,
            settings: { writing },
        });
        assert.equal(res.status, 200, 'updateSceneText failed');
        return res.data.conversation.settings.writing;
    }

    before(async () => {
        session = await liveSession(options, GROK_FAST_MODEL);
        fixtures = await buildRainLetterFixtures();
        server = await session.start();

        const linzhouAvatar = await importCharacterPng(server.client, 'linzhou.png', fixtures.pngs['linzhou.png']);
        const shenyaoAvatar = await importCharacterPng(server.client, 'shenyao.png', fixtures.pngs['shenyao.png']);
        const studioBook = await importWorldbookJson(server.client, '民初上海照相馆', fixtures.worldbooks.shanghaiStudio);

        const connRes = await server.client.post(`${AGENT_API}/resources`, {
            schemaVersion: SCHEMA_VERSION,
            kind: 'connection',
            name: `L2 Live ${GROK_MODEL}`,
            data: {
                provider: 'openai-compatible',
                executor: 'pi',
                type: 'chat',
                model: GROK_MODEL, parameters,
                baseUrl: GROK_API_BASE,
                apiKey: session.credential,
                contextWindow: 131072,
                inputLimit: 131072,
                outputLimit: 8192,
                maxOutputTokens: 4096,
                workingBudget: 65536,
            },
        });
        assert.equal(connRes.status, 201, 'Create live connection failed');
        connectionId = connRes.data.id;

        sceneId = `scene-${randomUUID().slice(0, 8)}`;
        const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
            schemaVersion: SCHEMA_VERSION,
            title: WORK_TITLE,
            characterIds: [linzhouAvatar, shenyaoAvatar],
            worldbookIds: [studioBook],
            connectionId,
            writing: {
                kind: 'original',
                brief: AUTHOR_BRIEF,
                scenes: [{ id: sceneId, title: '雨夜来客', text: OPENING_SCENE_TEXT }],
                activeSceneId: sceneId,
            },
        });
        assert.equal(createRes.status, 201, 'Create live work failed');
        workId = createRes.data.conversationId;

        const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
        const group = snap.data.resources.find(r => r.kind === 'group');
        [linzhouId, shenyaoId] = group.data.members;
        characters = [
            { id: linzhouId, name: '林舟' },
            { id: shenyaoId, name: '沈遥' },
        ];
    });

    after(async () => {
        try {
            if (!server) return;
            const dir = await fs.mkdtemp(server.tmpDir + '/artifacts-');
            await fs.writeFile(dir + '/metrics.json', JSON.stringify(metrics));
            for (const [file, url] of [['resources', '/resources'], ['traces', '/conversations/' + workId + '/traces']]) {
                const res = await server.client.get(AGENT_API + url);
                assert.ok(res.ok && !res.text.includes(GROK_API_KEY));
                await fs.writeFile(dir + '/' + file + '.json', res.text);
            }
            assert.ok((await scanDirectoryForSecrets(dir, session.secrets)).ok);
            console.log('[L2]', JSON.stringify(metrics));
        } finally {
            await session?.close();
        }
    });

    test('1/8 direct: 严格导演续写契约', async () => {
        const writing = await updateSceneText(OPENING_SCENE_TEXT);
        const prompt = directorContent({
            mode: 'direct',
            work: { title: WORK_TITLE, kind: writing.kind, brief: writing.brief, research: { strict: true, publicBrief: PUBLIC_BRIEF } },
            scene: writing.scenes[0],
            previous: null,
            steps: [],
            actor: characters[0],
            directive: '林舟稳住神色，试探来客是否记得底片寄存时的细节，先不拆开信封。',
            words: 220,
            ending: '停在来客抬眼回应之前，不要拆开信封。',
            step: 1,
            total: 1,
        });
        const turn = await runWritingTurn({ kind: 'direct', content: prompt, actorId: linzhouId });
        const proseAudit = auditProseConstraints(turn.content, {
            minHanChars: 40,
            forbidOptions: true,
            forbidOpenLetter: true,
        });
        assert.equal(proseAudit.ok, true, 'direct prose constraint failed');
    });

    test('2/8 compose: 短篇一次成篇契约', async () => {
        const writing = await updateSceneText(OPENING_SCENE_TEXT);
        const prompt = directorContent({
            mode: 'compose',
            work: { title: WORK_TITLE, kind: 'short', brief: PUBLIC_BRIEF },
            scene: writing.scenes[0],
            previous: null,
            steps: [],
            actor: null,
            directive: '写完一个完整的雨夜取底片悬疑短篇，以信封仍未拆封作为留白收束。',
            words: 500,
            ending: '收束在信封仍压在柜台上未拆开的一刻。',
            step: 1,
            total: 1,
        });
        const turn = await runWritingTurn({ kind: 'compose', content: prompt });
        const proseAudit = auditProseConstraints(turn.content, {
            minHanChars: 120,
            forbidOptions: true,
        });
        assert.equal(proseAudit.ok, true, 'compose prose constraint failed');
    });

    test('3/8 plan: 人物调度 JSON 输出与真实 readPlan 解析契约', async () => {
        const writing = await updateSceneText(OPENING_SCENE_TEXT);
        const prompt = planContent({
            work: { title: WORK_TITLE, brief: AUTHOR_BRIEF },
            scene: writing.scenes[0],
            previous: null,
            steps: [],
            characters,
            cast: [linzhouId, shenyaoId],
            directive: '让在场人物围绕底片与未拆的信封展开试探。',
            schedule: '优先选择最有行动动机的人物。',
            ending: '双方亮明底牌前停笔。',
            remaining: 2,
        });
        const turn = await runWritingTurn({ kind: 'plan', content: prompt });
        const parsed = readPlan(turn.content, characters, [linzhouId, shenyaoId]);
        assert.ok(parsed.stop === true || Boolean(parsed.actor?.id), 'Unexpected readPlan output: ');
    });

    test('4/8 rewrite: 选区局部重写与真实 readRewrite / applyRewrite 契约', async () => {
        const writing = await updateSceneText(SELECTION_REWRITE_DRAFT);
        const start = SELECTION_REWRITE_DRAFT.indexOf(SELECTION_REWRITE_TARGET);
        const range = { start, end: start + SELECTION_REWRITE_TARGET.length };
        const prompt = rewriteContent({
            work: { title: WORK_TITLE, kind: writing.kind, brief: PUBLIC_BRIEF },
            scene: writing.scenes[0],
            range,
            instructions: '加强林舟擦拭镜头时的克制与暗中观察细节，篇幅相近。',
        });
        const turn = await runWritingTurn({ kind: 'rewrite', content: prompt });
        const replacement = readRewrite(turn.content, SELECTION_REWRITE_TARGET);
        const afterText = applyRewrite(SELECTION_REWRITE_DRAFT, range, replacement);
        const diffAudit = auditSelectionRewriteDiff(SELECTION_REWRITE_DRAFT, afterText, range);
        assert.equal(diffAudit.ok, true, 'rewrite diff audit failed');
    });

    test('5/8 review + 6/8 revise: 审稿与局部返修走通真实 runReview 状态机', async () => {
        await updateSceneText(REVIEW_MISKNOWLEDGE_DRAFT);
        const settings = { ...newReviewSettings(), maxRounds: 1, polish: false };
        const result = await runReview({
            mode: 'repair',
            text: REVIEW_MISKNOWLEDGE_DRAFT,
            context: '林舟只知道来客姓沈，从未听过她的全名沈遥。',
            settings,
            generate: async ({ kind, content }) => {
                const turn = await runWritingTurn({ kind, content });
                return turn.content;
            },
        });
        assert.ok(['pass', 'fail', 'uncertain'].includes(result.report.status));
        assert.ok(result.steps.length >= 1);
    });

    test('7/8 polish: 润色保事实走通真实 runReview polish 契约', async () => {
        await updateSceneText(OPENING_SCENE_TEXT);
        const settings = { ...newReviewSettings(), maxRounds: 0, polish: true };
        const result = await runReview({
            mode: 'polish',
            text: OPENING_SCENE_TEXT,
            context: PUBLIC_BRIEF,
            settings,
            generate: async ({ kind, content }) => {
                const turn = await runWritingTurn({ kind, content });
                return turn.content;
            },
        });
        assert.equal(result.polished, true);
        assert.ok(result.text.trim().length > 20);
    });

    test('8/8 extract & research: AI 素材工坊提取 (parseExtraction) + 考据问题建议 (parseQuestions)', async () => {
        // extract
        const exPrompt = extractPrompt(fixtures.excerptText, '提取人物周伯、阿青与照相馆相关词条。');
        const exTurn = await runWritingTurn({ kind: 'extract', content: exPrompt });
        const extracted = parseExtraction(exTurn.content, fixtures.excerptText, { partial: true });
        const quoteAudit = auditExtractionQuotes(fixtures.excerptText, extracted);
        assert.equal(quoteAudit.ok, true, 'extract quote audit failed');

        // research
        await updateSceneText(OPENING_SCENE_TEXT);
        const qPrompt = questionContent(OPENING_SCENE_TEXT);
        const qTurn = await runWritingTurn({ kind: 'research', content: qPrompt });
        const questions = parseQuestions(qTurn.content, OPENING_SCENE_TEXT);
        assert.ok(Array.isArray(questions));

        // Final sanitization check across traces and resources.
        if (GROK_API_KEY) {
            const traces = await server.client.get(`${AGENT_API}/conversations/${workId}/traces`);
            const resources = await server.client.get(`${AGENT_API}/resources`);
            assert.equal(traces.text.includes(GROK_API_KEY), false, 'Traces leaked GROK_API_KEY');
            assert.equal(resources.text.includes(GROK_API_KEY), false, 'Resources leaked GROK_API_KEY');
        }
    });
    test('两档路由，同材料三对对照，单模型不推断提速', async () => {
        const paired = GROK_FAST_MODEL && GROK_FAST_MODEL !== GROK_MODEL;
        if (!paired) {
            metrics.push({ task: 'tier-latency', status: '未验证', pairs: 0 });
            return;
        }
        const fast = await connection(server.client, { baseUrl: GROK_API_BASE, apiKey: session.credential, model: GROK_FAST_MODEL });
        const { conversation } = await server.client.apiFetch(AGENT_API + '/conversations/' + workId);
        const writing = conversation.settings.writing;
        writing.tiers = { assistantConnectionId: fast.id, overrides: {} };
        await server.client.apiFetch(AGENT_API + '/conversations/' + workId + '/commands', { body: {
            schemaVersion: 1, type: 'conversation.configure', title: WORK_TITLE, settings: { writing },
            expectedContentRevision: conversation.contentRevision,
        } });
        await runWritingTurn({ kind: 'direct', content: '续写一句。' });
        const content = '将下文概括成一句中文。\n' + OPENING_SCENE_TEXT;
        for (let pair = 1; pair <= 3; pair++) {
            const order = pair % 2 ? [false, true] : [true, false];
            for (const auxiliary of order) {
                await runWritingTurn({ kind: 'summarize', content, override: auxiliary ? undefined : connectionId,
                    expectedModel: auxiliary ? GROK_FAST_MODEL : GROK_MODEL });
                metrics.at(-1).pair = pair;
            }
        }
        const pairs = metrics.filter(m => m.pair);
        assert.equal(pairs.length, 6);
        const times = model => metrics.filter(m => m.pair && m.model === model).map(m => m.durationMs);
        metrics.push({ task: 'tier-latency', pairs: 3, primaryMedianMs: median(times(GROK_MODEL)), auxiliaryMedianMs: median(times(GROK_FAST_MODEL)) });
    });

    test('固定中文留出集，真实 usage 与原 UTF-8 误差中位数', async () => {
        const samples = [];
        for (const text of holdout) {
            await updateSceneText(text);
            const turn = await runWritingTurn({ kind: 'direct', content: '承接下文写一句。\n' + text });
            const ctx = turn.writingContext;
            const usage = turn.usage.inputTokens;
            assert.equal(ctx.calibration.calibrated, true);
            assert.ok(Number.isSafeInteger(usage) && usage > 0 && !turn.usage.estimated);
            assert.ok(!ctx.truncated && ctx.budget.safetyTokens > 0 && metrics.at(-1).firstTextMs !== null);
            const legacy = estimateTokens({ messages: ctx.messages.map(({ role, content }) => ({ role, content })), tools: [] });
            assert.ok(usage <= ctx.budget.hardInputBudget && usage + budget.maxOutputTokens + ctx.budget.safetyTokens <= budget.contextWindow);
            assert.ok(ctx.estimatedTokens <= ctx.budget.workingBudget);
            const stat = metrics.at(-1);
            Object.assign(stat, { chars: text.length, estimated: ctx.estimatedTokens, legacy, safety: ctx.budget.safetyTokens,
                error: Math.abs(ctx.estimatedTokens - usage), legacyError: Math.abs(legacy - usage) });
            samples.push(stat);
        }
        const calibrated = median(samples.map(s => s.error));
        const legacy = median(samples.map(s => s.legacyError));
        metrics.push({ task: 'median-absolute-error', calibrated, legacy });
        assert.ok(calibrated < legacy);
    });

    test('跨场作者全局体检：走 review 辅助路由、长稿分窗覆盖与原文精确落地', async () => {
        const expectedModel = GROK_FAST_MODEL || GROK_MODEL;
        const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
        assert.equal(snap.status, 200);
        const writing = structuredClone(snap.data.conversation.settings.writing);

        if (GROK_FAST_MODEL && GROK_FAST_MODEL !== GROK_MODEL && !writing.tiers?.assistantConnectionId) {
            const fast = await connection(server.client, {
                baseUrl: GROK_API_BASE,
                apiKey: session.credential,
                model: GROK_FAST_MODEL,
            });
            writing.tiers = { assistantConnectionId: fast.id, overrides: {} };
        }

        const continuityScenes = [
            {
                id: 'continuity-scene-1',
                title: '第一场·河畔弃钥',
                text: '三月五日黄昏，林舟在黄浦江码头亲手将那枚刻着丙字号的黄铜钥匙抛进江心，再也无法捞回。',
            },
            {
                id: 'continuity-scene-2',
                title: '第二场·暗房取匣',
                text: '三月六日清晨，林舟从大衣口袋里掏出那枚刻着丙字号的黄铜钥匙，顺利打开了暗房地窖的铁锁。',
            },
            {
                id: 'continuity-scene-3',
                title: '第三场·雨停收尾',
                text: '午后雨势渐歇，林舟把整理好的玻璃底片放回柜台抽屉，静静等待次日开市。',
            },
        ];
        writing.scenes = continuityScenes;
        writing.activeSceneId = continuityScenes[0].id;

        const saveRes = await server.client.post(`${AGENT_API}/conversations/${workId}/commands`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'conversation.configure',
            expectedContentRevision: snap.data.conversation.contentRevision,
            title: WORK_TITLE,
            settings: { writing },
        });
        assert.equal(saveRes.status, 200, 'save continuity scenes failed');
        const savedWriting = saveRes.data.conversation.settings.writing;
        const beforeRev = saveRes.data.conversation.contentRevision;
        const beforeScenes = structuredClone(savedWriting.scenes);

        const plan = buildContinuityWindows(savedWriting, characters, { maxCharsPerWindow: 4000, maxWindows: 4 });
        assert.ok(plan.windows.length >= 1, 'Expected at least 1 continuity window');
        assert.equal(plan.incomplete, false, 'Expected complete multi-scene window coverage');

        const sceneById = new Map(savedWriting.scenes.map(s => [s.id, s]));
        const windowResults = [];
        for (const win of plan.windows) {
            const prompt = continuityAuditPrompt(win, savedWriting, characters);
            const turn = await runWritingTurn({
                kind: 'review',
                content: prompt,
                targetSceneId: savedWriting.activeSceneId,
                expectedModel,
            });
            const parsed = parseContinuityAudit(turn.content, win, savedWriting);
            for (const finding of parsed.findings) {
                const targetScene = sceneById.get(finding.sceneId);
                assert.ok(targetScene, `Missing scene ${finding.sceneId}`);
                assert.equal(targetScene.text.slice(finding.start, finding.end), finding.quote, 'Quote must ground exactly in target scene');
            }
            windowResults.push({
                windowIndex: win.windowIndex,
                status: parsed.status,
                findings: parsed.findings,
                truncated: win.truncated,
                finishReason: turn.finishReason || 'stop',
                coverage: win.coverage,
                scenes: win.scenes,
            });
        }

        const finalized = finalizeContinuityRun(windowResults, {
            incomplete: plan.incomplete,
            coverage: plan.coverage,
        });
        assert.equal(finalized.complete, true, 'Expected complete continuity audit run');

        const afterSnap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
        assert.equal(afterSnap.status, 200);
        assert.equal(afterSnap.data.conversation.contentRevision, beforeRev, 'Continuity audit must not mutate revision');
        assert.deepEqual(afterSnap.data.conversation.settings.writing.scenes, beforeScenes, 'Continuity audit must never mutate saved scenes');
    });
});
