import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { directorContent } from '../public/modern/actions/writing-director.js';
import { planContent, readPlan } from '../public/modern/actions/writing-plan.js';
import { questionContent, parseQuestions } from '../public/modern/actions/writing-questions.js';
import { newReviewSettings, runReview } from '../public/modern/actions/writing-review.js';
import { applyRewrite, readRewrite, rewriteContent } from '../public/modern/actions/writing-rewrite.js';
import { extractPrompt, parseExtraction } from '../public/shared/conversation/writing-extract.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';
import { startOpenAiStubServer } from './helpers/openai-stub-server.mjs';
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

const GROK_VCR_REPLAY = process.env.GROK_VCR_REPLAY || '';
const GROK_VCR_RECORD = process.env.GROK_VCR_RECORD || '';
const LIVE_ENABLED = process.env.GROK_LIVE === '1' || Boolean(GROK_VCR_REPLAY);

const GROK_API_BASE = (process.env.GROK_API_BASE || 'http://127.0.0.1:8000/v1').replace(/\/$/, '');
const GROK_API_KEY = process.env.GROK_API_KEY || '';
const GROK_MODEL = process.env.GROK_MODEL || 'grok-4.7';

async function pollTurn(client, turnId, timeoutMs = 180_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await client.get(`${AGENT_API}/turns/${encodeURIComponent(turnId)}`);
        assert.equal(res.status, 200, `GET /turns/${turnId} failed: ${res.text}`);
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
    assert.equal(res.status, 200, `importCharacterPng(${filename}) failed: ${res.text}`);
    return `${res.data.file_name}.png`;
}

async function importWorldbookJson(client, name, obj) {
    const form = new FormData();
    form.set('avatar', new File([JSON.stringify(obj)], `${name}.json`, { type: 'application/json' }));
    form.set('overwrite', 'true');
    const res = await client.postMultipart('/api/worldinfo/import', form);
    assert.equal(res.status, 200, `importWorldbookJson(${name}) failed: ${res.text}`);
    return res.data.name;
}

function summarizeMetrics(taskName, startedAt, turn) {
    const durationMs = Date.now() - startedAt;
    const contentLen = (turn.content || '').length;
    const reasoningLen = (turn.reasoning || '').length;
    const thinkingRatio = contentLen + reasoningLen > 0 ? Number((reasoningLen / (contentLen + reasoningLen)).toFixed(3)) : 0;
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
    let vcrProxy;
    let fixtures;
    let connectionId;
    let workId;
    let sceneId;
    let linzhouId;
    let shenyaoId;
    let characters;
    const metrics = [];

    async function runWritingTurn({ kind, content, actorId = undefined, targetWorkId = workId, targetSceneId = sceneId }) {
        const snap = await server.client.get(`${AGENT_API}/conversations/${targetWorkId}`);
        assert.equal(snap.status, 200);
        const rev = snap.data.conversation.contentRevision;
        const startedAt = Date.now();

        const accepted = await server.client.post(`${AGENT_API}/conversations/${targetWorkId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: rev,
            content,
            writingTask: {
                kind,
                sceneId: targetSceneId,
                ...(actorId ? { actorId } : {}),
            },
        });
        assert.equal(accepted.status, 202, `Start ${kind} turn failed: ${accepted.text}`);

        const turn = await pollTurn(server.client, accepted.data.turnId);
        const stat = summarizeMetrics(kind, startedAt, turn);
        metrics.push(stat);

        assert.equal(turn.status, 'completed', `${kind} turn failed: ${JSON.stringify(turn.error)}`);
        assert.ok(typeof turn.content === 'string' && turn.content.trim().length > 0, `${kind} returned empty content`);
        if (GROK_API_KEY) {
            assert.equal(JSON.stringify(turn).includes(GROK_API_KEY), false, `${kind} turn response leaked GROK_API_KEY`);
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
        assert.equal(res.status, 200, `updateSceneText failed: ${res.text}`);
        return res.data.conversation.settings.writing;
    }

    before(async () => {
        if (!GROK_VCR_REPLAY && !GROK_API_KEY) {
            throw new Error('GROK_LIVE=1 requires GROK_API_KEY environment variable (never hardcode keys in files).');
        }

        fixtures = await buildRainLetterFixtures();
        server = await startIsolatedServer();

        let effectiveBaseUrl = GROK_API_BASE;
        let effectiveKey = GROK_API_KEY || 'vcr-replay-placeholder';

        if (GROK_VCR_REPLAY) {
            vcrProxy = await startOpenAiStubServer({ mode: 'replay', vcrPath: GROK_VCR_REPLAY });
            effectiveBaseUrl = vcrProxy.baseUrl;
        } else if (GROK_VCR_RECORD) {
            vcrProxy = await startOpenAiStubServer({
                mode: 'record',
                vcrPath: GROK_VCR_RECORD,
                upstreamBaseUrl: GROK_API_BASE,
                upstreamApiKey: GROK_API_KEY,
            });
            effectiveBaseUrl = vcrProxy.baseUrl;
        }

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
                model: GROK_MODEL,
                baseUrl: effectiveBaseUrl,
                apiKey: effectiveKey,
                contextWindow: 131072,
                inputLimit: 131072,
                outputLimit: 8192,
                maxOutputTokens: 4096,
                workingBudget: 65536,
            },
        });
        assert.equal(connRes.status, 201, `Create live connection failed: ${connRes.text}`);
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
        assert.equal(createRes.status, 201, `Create live work failed: ${createRes.text}`);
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
        if (metrics.length) {
            console.log('\n[L2 Live Contract Metrics]', JSON.stringify(metrics, null, 2));
        }
        await server?.close();
        await vcrProxy?.close();
        if (GROK_VCR_RECORD && GROK_API_KEY) {
            const raw = await fs.readFile(GROK_VCR_RECORD, 'utf8');
            assert.equal(raw.includes(GROK_API_KEY), false, 'Recorded VCR cassette leaked GROK_API_KEY!');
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
        assert.equal(proseAudit.ok, true, `direct prose constraint failed: ${JSON.stringify(proseAudit)}`);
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
        assert.equal(proseAudit.ok, true, `compose prose constraint failed: ${JSON.stringify(proseAudit)}`);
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
        assert.ok(parsed.stop === true || Boolean(parsed.actor?.id), `Unexpected readPlan output: ${JSON.stringify(parsed)}`);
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
        assert.equal(diffAudit.ok, true, `rewrite diff audit failed: ${JSON.stringify(diffAudit)}`);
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
        assert.equal(quoteAudit.ok, true, `extract quote audit failed: ${JSON.stringify(quoteAudit)}`);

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
});
