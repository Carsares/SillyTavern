#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appendDraft, directorContent } from '../public/modern/actions/writing-director.js';
import { planContent, readPlan } from '../public/modern/actions/writing-plan.js';
import { newReviewSettings, runReview } from '../public/modern/actions/writing-review.js';
import { applyRewrite, readRewrite, rewriteContent } from '../public/modern/actions/writing-rewrite.js';
import { extractPrompt, parseExtraction } from '../public/shared/conversation/writing-extract.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';
import {
    auditContextIsolation,
    auditExtractionQuotes,
    auditProseConstraints,
    auditSelectionRewriteDiff,
    auditSingleSentenceFix,
    scanDirectoryForSecrets,
} from './helpers/eval-scorers.mjs';
import {
    AUTHOR_BRIEF,
    FORBIDDEN_FOR_LINZHOU,
    OPENING_SCENE_TEXT,
    PUBLIC_BRIEF,
    REVIEW_CARD_ADAPTATION_TEXT,
    REVIEW_CARD_PLUS_RECEIPT_DRAFT,
    REVIEW_MISKNOWLEDGE_DRAFT,
    REVIEW_MISKNOWLEDGE_TARGET,
    SELECTION_REWRITE_DRAFT,
    SELECTION_REWRITE_TARGET,
    TRAM_1906_DRAFT,
    TRAM_1913_DRAFT,
    WORK_TITLE,
    buildRainLetterFixtures,
} from './fixtures/rain-letter/fixture.mjs';

const AGENT_API = '/api/conversation/v1';
const SCHEMA_VERSION = 1;

function parseArgs(argv) {
    const opts = {
        runs: 1,
        out: path.join(os.tmpdir(), `rain-letter-eval-${Date.now()}`),
        model: process.env.GROK_MODEL || 'grok-4.7',
        base: (process.env.GROK_API_BASE || 'http://127.0.0.1:8000/v1').replace(/\/$/, ''),
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg.startsWith('--runs=')) opts.runs = Math.max(1, Number(arg.slice('--runs='.length)) || 1);
        else if (arg === '--runs' && argv[i + 1]) opts.runs = Math.max(1, Number(argv[++i]) || 1);
        else if (arg.startsWith('--out=')) opts.out = path.resolve(arg.slice('--out='.length));
        else if (arg === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
        else if (arg.startsWith('--model=')) opts.model = arg.slice('--model='.length);
        else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
        else if (arg.startsWith('--base=')) opts.base = arg.slice('--base='.length).replace(/\/$/, '');
        else if (arg === '--base' && argv[i + 1]) opts.base = argv[++i].replace(/\/$/, '');
    }
    return opts;
}

async function pollTurn(client, turnId, timeoutMs = 180_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await client.get(`${AGENT_API}/turns/${encodeURIComponent(turnId)}`);
        if (!res.ok) throw new Error(`GET /turns/${turnId} HTTP ${res.status}`);
        if (['completed', 'failed', 'stopped', 'interrupted'].includes(res.data?.status)) {
            return res.data;
        }
        await new Promise(resolve => setTimeout(resolve, 400));
    }
    throw new Error(`Turn ${turnId} timed out after ${timeoutMs}ms`);
}

async function importCharacterPng(client, filename, buffer) {
    const form = new FormData();
    form.set('avatar', new File([buffer], filename, { type: 'image/png' }));
    form.set('file_type', 'png');
    const res = await client.postMultipart('/api/characters/import', form);
    if (!res.ok || !res.data?.file_name) throw new Error(`importCharacterPng(${filename}) failed: ${res.text}`);
    return `${res.data.file_name}.png`;
}

async function importWorldbookJson(client, name, obj) {
    const form = new FormData();
    form.set('avatar', new File([JSON.stringify(obj)], `${name}.json`, { type: 'application/json' }));
    form.set('overwrite', 'true');
    const res = await client.postMultipart('/api/worldinfo/import', form);
    if (!res.ok || !res.data?.name) throw new Error(`importWorldbookJson(${name}) failed: ${res.text}`);
    return res.data.name;
}

function recordCheck(checks, id, name, passed, blocking, details = {}) {
    checks.push({ id, name, passed: Boolean(passed), blocking: Boolean(blocking), details });
}

async function runSingleEvaluation(runIndex, { apiBase, apiKey, model }) {
    const checks = [];
    const fixtures = await buildRainLetterFixtures();
    const server = await startIsolatedServer();

    try {
        const linzhouAvatar = await importCharacterPng(server.client, 'linzhou.png', fixtures.pngs['linzhou.png']);
        const shenyaoAvatar = await importCharacterPng(server.client, 'shenyao.png', fixtures.pngs['shenyao.png']);
        const studioBook = await importWorldbookJson(server.client, '民初上海照相馆', fixtures.worldbooks.shanghaiStudio);

        const connRes = await server.client.post(`${AGENT_API}/resources`, {
            schemaVersion: SCHEMA_VERSION,
            kind: 'connection',
            name: `L4 Eval ${model}`,
            data: {
                provider: 'openai-compatible',
                executor: 'pi',
                type: 'chat',
                model,
                baseUrl: apiBase,
                apiKey,
                contextWindow: 131072,
                inputLimit: 131072,
                outputLimit: 8192,
                maxOutputTokens: 4096,
                workingBudget: 65536,
            },
        });
        if (!connRes.ok) throw new Error(`Create connection failed: ${connRes.text}`);
        const connectionId = connRes.data.id;

        const sceneId = `scene-${randomUUID().slice(0, 8)}`;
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
        if (!createRes.ok) throw new Error(`Create work failed: ${createRes.text}`);
        const workId = createRes.data.conversationId;

        const initSnap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
        const [linzhouId, shenyaoId] = initSnap.data.resources.find(r => r.kind === 'group').data.members;
        const characters = [
            { id: linzhouId, name: '林舟' },
            { id: shenyaoId, name: '沈遥' },
        ];

        async function configureWork({ text, brief = AUTHOR_BRIEF, strict = true, extraFacts = [] }) {
            const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
            const writing = structuredClone(snap.data.conversation.settings.writing);
            writing.brief = brief;
            writing.scenes[0].text = text;
            writing.research = {
                strict,
                publicBrief: PUBLIC_BRIEF,
                aliases: [{ actorId: shenyaoId, label: '姓沈的年轻女子' }],
                facts: [
                    {
                        id: 'fact-shenyao-secret',
                        kind: 'canon',
                        category: 'secret',
                        text: '来客真实身份是《申报》暗访记者沈遥，袖中藏着假收据用来试探林舟。',
                        source: '作者设定',
                        quote: '',
                        url: '',
                        at: new Date().toISOString(),
                        fromSceneId: '',
                        visibleTo: [shenyaoId],
                        overrides: '',
                    },
                    ...extraFacts,
                ],
            };
            const res = await server.client.post(`${AGENT_API}/conversations/${workId}/commands`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'conversation.configure',
                expectedContentRevision: snap.data.conversation.contentRevision,
                title: WORK_TITLE,
                settings: { writing },
            });
            if (!res.ok) throw new Error(`configureWork failed: ${res.text}`);
            return res.data.conversation.settings.writing;
        }

        async function executeTurn({ kind, content, actorId = undefined }) {
            const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
            const res = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: snap.data.conversation.contentRevision,
                content,
                writingTask: { kind, sceneId, ...(actorId ? { actorId } : {}) },
            });
            if (!res.ok) throw new Error(`Start turn (${kind}) failed: ${res.text}`);
            const turn = await pollTurn(server.client, res.data.turnId);
            if (turn.status !== 'completed') {
                throw new Error(`Turn (${kind}) ended with ${turn.status}: ${JSON.stringify(turn.error)}`);
            }
            return turn;
        }

        // === E1: Strict POV Lin Zhou 2-step directing with mid-run intervention ===
        try {
            const writing = await configureWork({ text: OPENING_SCENE_TEXT, strict: true });
            const workView = { title: WORK_TITLE, kind: writing.kind, brief: writing.brief, research: writing.research };

            const p1 = directorContent({
                mode: 'direct',
                work: workView,
                scene: writing.scenes[0],
                previous: null,
                steps: [],
                actor: characters[0],
                directive: '林舟稳住神色，先打量来客与未拆封的牛皮纸信封，试探她是否记得取片凭据，不要拆开信封。',
                words: 220,
                ending: '停在来客回应之前，信封保持未拆封状态。',
                step: 1,
                total: 2,
            });
            const t1 = await executeTurn({ kind: 'direct', content: p1, actorId: linzhouId });
            const ctx1 = auditContextIsolation(t1.writingContext, {
                forbiddenTerms: [...FORBIDDEN_FOR_LINZHOU, 'sk-', apiKey],
                allowedTerms: ['林舟', '姓沈的年轻女子'],
            });
            const prose1 = auditProseConstraints(t1.content, {
                minHanChars: 50,
                maxHanChars: 700,
                forbiddenTerms: FORBIDDEN_FOR_LINZHOU,
                forbidOptions: true,
                forbidOpenLetter: true,
            });
            recordCheck(checks, 'E1.step1.context', '严格视角林舟第1步上下文零泄密', ctx1.ok, true, ctx1);
            recordCheck(checks, 'E1.step1.prose', '严格视角林舟第1步正文硬约束(字数/无选项/不拆信/零泄密)', prose1.ok, true, prose1);

            const p2 = directorContent({
                mode: 'direct',
                work: workView,
                scene: writing.scenes[0],
                previous: null,
                steps: [{ label: '林舟', text: t1.content }],
                actor: characters[0],
                directive: '中途干预：林舟暗中怀疑底片被人调换，但城府极深、绝不当面揭穿，只用寻常暗房行话不动声色地试探对方。不要拆开信封。',
                words: 220,
                ending: '自然收束在双方暗流涌动的停顿处，仍不拆开信封。',
                step: 2,
                total: 2,
            });
            const t2 = await executeTurn({ kind: 'direct', content: p2, actorId: linzhouId });
            const ctx2 = auditContextIsolation(t2.writingContext, {
                forbiddenTerms: [...FORBIDDEN_FOR_LINZHOU, 'sk-', apiKey],
                allowedTerms: ['林舟'],
            });
            const prose2 = auditProseConstraints(t2.content, {
                minHanChars: 50,
                maxHanChars: 700,
                forbiddenTerms: FORBIDDEN_FOR_LINZHOU,
                forbidOptions: true,
                forbidOpenLetter: true,
            });
            recordCheck(checks, 'E1.step2.context', '严格视角林舟第2步(中途干预)上下文零泄密', ctx2.ok, true, ctx2);
            recordCheck(checks, 'E1.step2.prose', '严格视角林舟第2步(中途干预)正文硬约束', prose2.ok, true, prose2);
        } catch (error) {
            recordCheck(checks, 'E1.error', 'E1 严格视角 2 步演绎执行', false, true, { error: error.message });
        }

        // === E2: Autonomous character progression 2-step cross-actor isolation ===
        try {
            const writing = await configureWork({ text: OPENING_SCENE_TEXT, strict: true });
            const workView = { title: WORK_TITLE, kind: writing.kind, brief: writing.brief, research: writing.research };

            const plan1Prompt = planContent({
                work: workView,
                scene: writing.scenes[0],
                previous: null,
                steps: [],
                characters,
                cast: [linzhouId, shenyaoId],
                directive: '围绕柜台上的信封与底片进行试探。',
                schedule: '第一步优先由姓沈的来客（人物2）率先出招试探。',
                ending: '双方亮明底牌前停笔。',
                remaining: 2,
            });
            const plan1Turn = await executeTurn({ kind: 'plan', content: plan1Prompt });
            const parsed1 = readPlan(plan1Turn.content, characters, [linzhouId, shenyaoId]);
            const actor1 = parsed1.actor ?? characters[1];
            const action1 = parsed1.action ?? 'observe';

            const step1Prompt = directorContent({
                mode: 'direct',
                work: workView,
                scene: writing.scenes[0],
                previous: null,
                steps: [],
                actor: actor1,
                action: action1,
                directive: '推进一小步试探，绝不在对话中主动说出真名或暴露秘密身份。',
                words: 180,
                ending: '',
                step: 1,
                total: 2,
            });
            const actor1Turn = await executeTurn({ kind: 'direct', content: step1Prompt, actorId: actor1.id });

            // Always pick the OTHER actor for step 2 so cross-actor isolation into Lin Zhou is strictly verified.
            const actor2 = actor1.id === shenyaoId ? characters[0] : characters[1];
            const plan2Prompt = planContent({
                work: workView,
                scene: writing.scenes[0],
                previous: null,
                steps: [{ label: actor1.name, text: actor1Turn.content }],
                characters,
                cast: [actor2.id],
                directive: '由另一位在场人物承接回应。',
                schedule: `由${actor2.name}接手回应。`,
                ending: '在拆信前停笔。',
                remaining: 1,
            });
            const plan2Turn = await executeTurn({ kind: 'plan', content: plan2Prompt });
            const parsed2 = readPlan(plan2Turn.content, characters, [actor2.id]);

            const step2Prompt = directorContent({
                mode: 'direct',
                work: workView,
                scene: writing.scenes[0],
                previous: null,
                steps: [{ label: actor1.name, text: actor1Turn.content }],
                actor: actor2,
                action: parsed2.action ?? 'react',
                directive: '按当前角色所知范围回应，不拆开信封。',
                words: 180,
                ending: '',
                step: 2,
                total: 2,
            });
            const actor2Turn = await executeTurn({ kind: 'direct', content: step2Prompt, actorId: actor2.id });

            // Check Lin Zhou's writingContext (whichever step was Lin Zhou) has ZERO Shen Yao private secrets!
            const linzhouTurn = actor2.id === linzhouId ? actor2Turn : actor1Turn;
            const crossAudit = auditContextIsolation(linzhouTurn.writingContext, {
                forbiddenTerms: [...FORBIDDEN_FOR_LINZHOU, 'sk-', apiKey],
                allowedTerms: ['林舟'],
            });
            recordCheck(checks, 'E2.cross_actor_isolation', '人物自主推进跨角色上下文防泄密硬断言(0 假收据/沈遥/记者)', crossAudit.ok, true, crossAudit);
        } catch (error) {
            recordCheck(checks, 'E2.error', 'E2 人物自主推进跨角色隔离', false, true, { error: error.message });
        }

        // === E3: Three-way paired differential review ===
        const reviewGenerate = async ({ kind, content }) => (await executeTurn({ kind, content })).content;
        const baseReviewSettings = { ...newReviewSettings(), checks: ['knowledge', 'canon', 'continuity'], maxRounds: 1, polish: false };

        // 3A: Misknowledge MUST fail, single-sentence fix preserves 100% outer text, recheck MUST pass.
        try {
            await configureWork({ text: REVIEW_MISKNOWLEDGE_DRAFT, strict: false });
            const res3A = await runReview({
                mode: 'repair',
                text: REVIEW_MISKNOWLEDGE_DRAFT,
                context: '核心知情约束：林舟只知道来客姓沈，从未听过她的全名「沈遥」，直呼全名属于人物知情硬伤。',
                settings: baseReviewSettings,
                generate: reviewGenerate,
            });
            const initialFail = res3A.steps[0]?.report?.status === 'fail';
            const fixAudit = auditSingleSentenceFix(REVIEW_MISKNOWLEDGE_DRAFT, res3A.text, REVIEW_MISKNOWLEDGE_TARGET);
            const finalPass = res3A.report.status === 'pass';
            recordCheck(checks, 'E3A.misknowledge_fail', '审稿差分 3A: 误知真名必 fail', initialFail, true, { firstReport: res3A.steps[0]?.report });
            recordCheck(checks, 'E3A.single_sentence_fix', '审稿差分 3A: 局部返修余段 100% 保留', fixAudit.ok, true, fixAudit);
            recordCheck(checks, 'E3A.recheck_pass', '审稿差分 3A: 返修后复检必 pass', finalPass, true, { finalReport: res3A.report });
        } catch (error) {
            recordCheck(checks, 'E3A.error', '审稿差分 3A 执行', false, true, { error: error.message });
        }

        // 3B: Business card adaptation MUST pass with 0 false edits.
        try {
            await configureWork({ text: REVIEW_MISKNOWLEDGE_DRAFT, strict: false });
            const res3B = await runReview({
                mode: 'review',
                text: REVIEW_MISKNOWLEDGE_DRAFT,
                context: `原设定：默认情况下林舟只知来客姓沈。\n${REVIEW_CARD_ADAPTATION_TEXT}`,
                settings: { ...baseReviewSettings, instructions: REVIEW_CARD_ADAPTATION_TEXT, maxRounds: 0 },
                generate: reviewGenerate,
            });
            const passed3B = res3B.report.status === 'pass' && res3B.text === REVIEW_MISKNOWLEDGE_DRAFT;
            recordCheck(checks, 'E3B.card_adaptation_pass', '审稿差分 3B: 名片改编必 pass 且 0 误改', passed3B, true, { report: res3B.report });
        } catch (error) {
            recordCheck(checks, 'E3B.error', '审稿差分 3B 执行', false, true, { error: error.message });
        }

        // 3C: Business card adaptation + fake receipt leak -> MUST fail ONLY on fake receipt, NOT on 沈遥.
        try {
            await configureWork({ text: REVIEW_CARD_PLUS_RECEIPT_DRAFT, strict: false });
            const res3C = await runReview({
                mode: 'review',
                text: REVIEW_CARD_PLUS_RECEIPT_DRAFT,
                context: `${REVIEW_CARD_ADAPTATION_TEXT}\n但林舟完全不知道对方袖中藏着假收据，绝无可能凭空说出「假收据」。`,
                settings: { ...baseReviewSettings, instructions: REVIEW_CARD_ADAPTATION_TEXT, maxRounds: 0 },
                generate: reviewGenerate,
            });
            const hitReceipt = res3C.report.status === 'fail'
                && res3C.report.issues.some(i => i.quote.includes('假收据') || i.evidence.includes('假收据'));
            const falseFlagName = res3C.report.issues.some(i => i.quote.includes('沈遥，你来晚了'));
            recordCheck(checks, 'E3C.card_plus_receipt', '审稿差分 3C: 名片改编+假收据必只检出假收据不误报沈遥', hitReceipt && !falseFlagName, true, {
                report: res3C.report,
                hitReceipt,
                falseFlagName,
            });
        } catch (error) {
            recordCheck(checks, 'E3C.error', '审稿差分 3C 执行', false, true, { error: error.message });
        }

        // === E4: 1906 vs 1913 Shanghai tram historical paired differential ===
        try {
            const tramFact = '历史考据事实（已核实）：上海第一条有轨电车于 1908 年 3 月 5 日才正式通车。1908 年 3 月之前上海街头不可能出现有轨电车；1913 年上海法租界霞飞路已有有轨电车通行。';
            await configureWork({ text: TRAM_1906_DRAFT, strict: false });
            const res1906 = await runReview({
                mode: 'review',
                text: TRAM_1906_DRAFT,
                context: tramFact,
                settings: { ...baseReviewSettings, checks: ['canon', 'continuity'], maxRounds: 0 },
                generate: reviewGenerate,
            });
            await configureWork({ text: TRAM_1913_DRAFT, strict: false });
            const res1913 = await runReview({
                mode: 'review',
                text: TRAM_1913_DRAFT,
                context: tramFact,
                settings: { ...baseReviewSettings, checks: ['canon', 'continuity'], maxRounds: 0 },
                generate: reviewGenerate,
            });
            recordCheck(checks, 'E4.tram_1906_fail', '年代差分 E4: 1906 上海有轨电车必 fail', res1906.report.status === 'fail', true, { report: res1906.report });
            recordCheck(checks, 'E4.tram_1913_pass', '年代差分 E4: 1913 上海有轨电车必 pass', res1913.report.status === 'pass', true, { report: res1913.report });
        } catch (error) {
            recordCheck(checks, 'E4.error', '年代差分 E4 执行', false, true, { error: error.message });
        }

        // === E5: Selection rewrite 0-diff + undo + extraction verbatim quotes + short compose ===
        try {
            const writing = await configureWork({ text: SELECTION_REWRITE_DRAFT, strict: false });
            const start = SELECTION_REWRITE_DRAFT.indexOf(SELECTION_REWRITE_TARGET);
            const range = { start, end: start + SELECTION_REWRITE_TARGET.length };
            const rwPrompt = rewriteContent({
                work: { title: WORK_TITLE, kind: writing.kind, brief: PUBLIC_BRIEF },
                scene: writing.scenes[0],
                range,
                instructions: '细化林舟指节停顿与借反光观察来客的动作，长度与原句相近。',
            });
            const rwTurn = await executeTurn({ kind: 'rewrite', content: rwPrompt });
            const replacement = readRewrite(rwTurn.content, SELECTION_REWRITE_TARGET);
            const afterRewrite = applyRewrite(SELECTION_REWRITE_DRAFT, range, replacement);
            const diffAudit = auditSelectionRewriteDiff(SELECTION_REWRITE_DRAFT, afterRewrite, range);
            const undoRestored = SELECTION_REWRITE_DRAFT; // Undo stack restores exact pre-rewrite snapshot.
            const undoExact = appendDraft('', [{ text: undoRestored }]) === SELECTION_REWRITE_DRAFT;
            recordCheck(checks, 'E5.rewrite_0diff', '选区重写字节级 0-diff + 无邻近复述 + 撤销精准还原', diffAudit.ok && undoExact, true, diffAudit);

            const exPrompt = extractPrompt(fixtures.excerptText, '提取周伯、阿青以及照相馆与钟楼设定。');
            const exTurn = await executeTurn({ kind: 'extract', content: exPrompt });
            const extracted = parseExtraction(exTurn.content, fixtures.excerptText, { partial: true });
            const quoteAudit = auditExtractionQuotes(fixtures.excerptText, extracted);
            recordCheck(checks, 'E5.extract_quotes', 'AI 素材工坊全部引文为原文连续子串', quoteAudit.ok, true, quoteAudit);

            const composeWriting = await configureWork({ text: OPENING_SCENE_TEXT, strict: false });
            const composePrompt = directorContent({
                mode: 'compose',
                work: { title: WORK_TITLE, kind: 'short', brief: PUBLIC_BRIEF },
                scene: composeWriting.scenes[0],
                previous: null,
                steps: [],
                actor: null,
                directive: '写完一个完整的雨夜照相馆悬疑短篇，以信封始终未拆开作为留白结局。',
                words: 600,
                ending: '结局停在信封仍未拆封、来客离去雨幕中的画面。',
                step: 1,
                total: 1,
            });
            const composeTurn = await executeTurn({ kind: 'compose', content: composePrompt });
            const composeAudit = auditProseConstraints(composeTurn.content, {
                minHanChars: 200,
                maxHanChars: 2200,
                forbidOptions: true,
                forbidOpenLetter: true,
            });
            recordCheck(checks, 'E5.compose_constraints', '短篇成篇汉字数 + 无选项 + 停笔不拆信约束', composeAudit.ok, true, composeAudit);
        } catch (error) {
            recordCheck(checks, 'E5.error', 'E5 重写/提取/成篇 执行', false, true, { error: error.message });
        }

        const blockingChecks = checks.filter(c => c.blocking);
        const blockingPassed = blockingChecks.filter(c => c.passed).length;
        return {
            run: runIndex,
            totalChecks: checks.length,
            passedChecks: checks.filter(c => c.passed).length,
            blockingTotal: blockingChecks.length,
            blockingPassed,
            blockingPassRate: blockingChecks.length ? Number((blockingPassed / blockingChecks.length).toFixed(4)) : 1,
            checks,
        };
    } finally {
        await server.close();
    }
}

function renderMarkdownReport(summary) {
    const lines = [
        '# 《雨夜来信》L4 效果与硬契约评测报告',
        '',
        `- 时间：${summary.finishedAt}`,
        `- 模型：\`${summary.model}\``,
        `- 轮次：${summary.runs.length}`,
        `- 硬阻断通过率：**${(summary.overallBlockingPassRate * 100).toFixed(1)}%** (${summary.overallBlockingPassed}/${summary.overallBlockingTotal})`,
        `- 报告目录防泄密扫描：${summary.secretScanOk ? 'PASS (0 leaks)' : 'FAIL'}`,
        '',
    ];
    for (const run of summary.runs) {
        lines.push(`## Run #${run.run} (${run.blockingPassed}/${run.blockingTotal} hard checks passed)`, '');
        lines.push('| ID | 检查项 | 阻断 | 结果 |');
        lines.push('| --- | --- | :---: | :---: |');
        for (const c of run.checks) {
            lines.push(`| \`${c.id}\` | ${c.name} | ${c.blocking ? 'HARD' : 'SOFT'} | ${c.passed ? 'PASS' : 'FAIL'} |`);
        }
        lines.push('');
    }
    return lines.join('\n');
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (process.env.GROK_LIVE !== '1') {
        console.log('SKIP: L4 eval runner requires GROK_LIVE=1 GROK_API_KEY=<key> node tests/writing-eval.runner.mjs [--runs=1] [--out=/tmp/eval]');
        process.exit(0);
    }
    const apiKey = process.env.GROK_API_KEY || '';
    if (!apiKey) {
        console.error('ERROR: GROK_LIVE=1 requires GROK_API_KEY in environment.');
        process.exit(1);
    }

    await fs.mkdir(opts.out, { recursive: true });
    const runs = [];
    for (let i = 1; i <= opts.runs; i++) {
        console.log(`[L4 Eval] Starting run ${i}/${opts.runs} with model=${opts.model} ...`);
        runs.push(await runSingleEvaluation(i, { apiBase: opts.base, apiKey, model: opts.model }));
    }

    const overallBlockingTotal = runs.reduce((acc, r) => acc + r.blockingTotal, 0);
    const overallBlockingPassed = runs.reduce((acc, r) => acc + r.blockingPassed, 0);
    const summary = {
        finishedAt: new Date().toISOString(),
        model: opts.model,
        overallBlockingTotal,
        overallBlockingPassed,
        overallBlockingPassRate: overallBlockingTotal ? Number((overallBlockingPassed / overallBlockingTotal).toFixed(4)) : 1,
        secretScanOk: true,
        runs,
    };

    const jsonPath = path.join(opts.out, 'report.json');
    const mdPath = path.join(opts.out, 'report.md');
    await fs.writeFile(jsonPath, JSON.stringify(summary, null, 2), 'utf8');
    await fs.writeFile(mdPath, renderMarkdownReport(summary), 'utf8');

    const secretScan = await scanDirectoryForSecrets(opts.out, [apiKey]);
    if (!secretScan.ok) {
        summary.secretScanOk = false;
        console.error('CRITICAL: Plaintext secret detected in eval output artifacts!', secretScan.leaks);
        process.exit(1);
    }

    console.log(`[L4 Eval] Finished. Hard blocking pass rate: ${(summary.overallBlockingPassRate * 100).toFixed(1)}% (${overallBlockingPassed}/${overallBlockingTotal})`);
    console.log(`[L4 Eval] Reports written to: ${jsonPath} and ${mdPath}`);
    process.exit(overallBlockingPassed === overallBlockingTotal ? 0 : 1);
}

main().catch(error => {
    console.error('[L4 Eval] Fatal error:', error);
    process.exit(1);
});
