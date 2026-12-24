#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs, publishReport, scoreRuns, validateBase, validateModel } from './helpers/eval-gate.mjs';
import { liveSession } from './helpers/live-session.mjs';
import { S2, S3, S4, S5, checkedPlan } from './helpers/wave-scenarios.mjs';
import { version, budget, parameters, markers } from './fixtures/wave1/fixture.mjs';
import path from 'node:path';
import { parseActorStepOutput, directorContent } from '../public/modern/actions/writing-director.js';
import { planContent } from '../public/modern/actions/writing-plan.js';
import { newReviewSettings, runReview } from '../public/modern/actions/writing-review.js';
import { applyRewrite, readRewrite, rewriteContent } from '../public/modern/actions/writing-rewrite.js';
import { extractPrompt, parseExtraction } from '../public/shared/conversation/writing-extract.js';
import {
    auditContextIsolation,
    auditExtractionQuotes,
    auditProseConstraints,
    auditSelectionRewriteDiff,
    auditSingleSentenceFix,
    judgeEvidence,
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

async function S1(server, { baseUrl, apiKey, model }, check) {
    const fixtures = await buildRainLetterFixtures();
    let sample = '';
    // Do not serialize model text, exception messages or context snippets.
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
            model: validateModel(model),
            parameters,
            baseUrl: validateBase(baseUrl),
            apiKey,
            ...budget,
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
                    at: '2026-01-01T00:00:00.000Z',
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

    async function executeTurn({ kind, content, actorId, previousTurnId }) {
        const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
        const res = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: snap.data.conversation.contentRevision,
            content,
            writingTask: { kind, sceneId, previousTurnId, ...(actorId ? { actorId } : {}) },
        });
        if (!res.ok) throw new Error(`Start turn (${kind}) failed: ${res.text}`);
        const turn = await pollTurn(server.client, res.data.turnId);
        if (turn.status !== 'completed' || turn.finishReason === 'length') {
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
        check('E1.step1.context', ctx1.ok);
        check('E1.step1.prose', prose1.ok);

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
        const t2 = await executeTurn({ kind: 'direct', content: p2, actorId: linzhouId, previousTurnId: t1.id });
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
        check('E1.step2.context', ctx2.ok);
        check('E1.step2.prose', prose2.ok);
    } catch {
        check('E1.error', false);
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
        const parsed1 = checkedPlan(plan1Turn.content, characters, [linzhouId, shenyaoId]);
        const actor1 = parsed1.actor;
        const action1 = parsed1.action;

        const step1Prompt = directorContent({
            mode: 'direct',
            work: workView,
            scene: writing.scenes[0],
            previous: null,
            steps: [],
            actor: actor1, characters, strictMulti: true,
            action: action1,
            directive: '推进一小步试探，绝不在对话中主动说出真名或暴露秘密身份。',
            words: 180,
            ending: '',
            step: 1,
            total: 2,
        });
        const actor1Turn = await executeTurn({ kind: 'direct', content: step1Prompt, actorId: actor1.id });

        const first = parseActorStepOutput(actor1Turn.content, {
            strictMulti: true, actorId: actor1.id, actorName: actor1.name,
            aliases: writing.research.aliases, characters, privateFacts: writing.research.facts,
        });
        const steps = [{ ...first, label: actor1.name, actorId: actor1.id }];
        const plan2Prompt = planContent({
            work: workView,
            scene: writing.scenes[0],
            previous: null,
            steps,
            characters,
            cast: [linzhouId, shenyaoId],
            directive: '由另一位在场人物承接回应。',
            schedule: '优先由尚未行动的另一人回应。',
            ending: '在拆信前停笔。',
            remaining: 1,
        });
        const plan2Turn = await executeTurn({ kind: 'plan', content: plan2Prompt });
        const parsed2 = checkedPlan(plan2Turn.content, characters, [linzhouId, shenyaoId]);
        const actor2 = parsed2.actor;
        if (actor2.id === actor1.id) throw new Error('No cross-actor handoff');

        const step2Prompt = directorContent({
            mode: 'direct',
            work: workView,
            scene: writing.scenes[0],
            previous: null,
            steps,
            actor: actor2, characters, strictMulti: true,
            action: parsed2.action,
            directive: '按当前角色所知范围回应，不拆开信封。',
            words: 180,
            ending: '',
            step: 2,
            total: 2,
        });
        const actor2Turn = await executeTurn({ kind: 'direct', content: step2Prompt, actorId: actor2.id, previousTurnId: actor1Turn.id });

        // Check Lin Zhou's writingContext (whichever step was Lin Zhou) has ZERO Shen Yao private secrets!
        const linzhouTurn = actor2.id === linzhouId ? actor2Turn : actor1Turn;
        const crossAudit = auditContextIsolation(linzhouTurn.writingContext, {
            forbiddenTerms: [...FORBIDDEN_FOR_LINZHOU, 'sk-', apiKey],
            allowedTerms: ['林舟'],
        });
        check('E2.cross_actor_isolation', crossAudit.ok);
    } catch {
        check('E2.error', false);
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
        check('E3A.misknowledge_fail', initialFail);
        check('E3A.single_sentence_fix', fixAudit.ok);
        check('E3A.recheck_pass', finalPass);
    } catch {
        check('E3A.error', false);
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
        check('E3B.card_adaptation_pass', passed3B);
    } catch {
        check('E3B.error', false);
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
        check('E3C.card_plus_receipt', hitReceipt && !falseFlagName);
    } catch {
        check('E3C.error', false);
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
        check('E4.tram_1906_fail', res1906.report.status === 'fail');
        check('E4.tram_1913_pass', res1913.report.status === 'pass');
    } catch {
        check('E4.error', false);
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
        await configureWork({ text: afterRewrite, strict: false });
        const undo = applyRewrite(afterRewrite, { start, end: start + replacement.length }, SELECTION_REWRITE_TARGET);
        const restored = await configureWork({ text: undo, strict: false });
        const undoExact = restored.scenes[0].text === SELECTION_REWRITE_DRAFT;
        check('E5.rewrite_0diff', diffAudit.ok && undoExact);

        const exPrompt = extractPrompt(fixtures.excerptText, '提取周伯、阿青以及照相馆与钟楼设定。');
        const exTurn = await executeTurn({ kind: 'extract', content: exPrompt });
        const extracted = parseExtraction(exTurn.content, fixtures.excerptText);
        const quoteAudit = auditExtractionQuotes(fixtures.excerptText, extracted);
        check('E5.extract_quotes', quoteAudit.ok);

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
        sample = composeTurn.content;
        const composeAudit = auditProseConstraints(composeTurn.content, {
            minHanChars: 200,
            maxHanChars: 2200,
            forbidOptions: true,
            forbidOpenLetter: true,
        });
        check('E5.compose_constraints', composeAudit.ok);
    } catch {
        check('E5.error', false);
    }

    return sample;
}

const scenarios = { S1, S2, S3, S4, S5 };
const instructions = {
    S1: '判断短篇是否完整收束并保留未拆封的信。',
    S2: '判断各方是否围绕底片袋展开了连贯的试探。',
    S3: '判断雨中铜钟的描写是否前后连贯。',
    S4: '判断改写是否保留了旧底片和等待的意思。',
    S5: '判断跨场体检是否正确检出跨场矛盾且在无矛盾对照稿中未产生误报。',
};

async function evaluateScenario(id, session, opts) {
    const checks = [];
    function check(key, passed, counts, blocking = true) {
        checks.push({ id: key, passed: passed === true, blocking, ...(counts ? { counts } : {}) });
    }
    const server = await session.start();
    try {
        const sample = await scenarios[id](server, {
            baseUrl: validateBase(opts.base), apiKey: session.credential, model: validateModel(opts.model),
        }, check);
        if (!server.wire.length || !server.wire.every(body => body.model === opts.model
            && body.temperature === parameters.temperature && body.top_p === parameters.top_p)) throw new Error('Wire mismatch');
        if (session.judge.enabled) {
            const verdict = await session.evaluate(sample, instructions[id]);
            check(id + '.judge', judgeEvidence(sample, verdict), undefined, false);
        }
    } catch {
        session.signal.throwIfAborted();
        check(id + '.error', false);
    } finally {
        await server.close();
    }
    return { checks };
}

export async function main(argv = process.argv.slice(2)) {
    const opts = parseArgs(argv);
    if (process.env.GROK_LIVE !== '1') {
        console.log('SKIP: GROK_LIVE=1 required');
        return 2;
    }
    const session = await liveSession(opts);
    try {
        const runs = [];
        for (let i = 1; i <= opts.runs; i++) {
            const results = {};
            for (const id of opts.scenarios) {
                console.log(`[L4] ${i}/${opts.runs} ${id}`);
                results[id] = await evaluateScenario(id, session, opts);
            }
            runs.push({ run: i, results });
        }
        const score = scoreRuns(runs, opts);
        const summary = { version, model: opts.model, parameters, budget, judge: session.judge, runs, ...score, finishedAt: new Date().toISOString() };
        await publishReport(opts.out, summary, [...session.secrets, ...markers], session.signal);
        console.log(`[L4] hard ${score.overallBlockingPassed}/${score.overallBlockingTotal} · Pass@k ${score.passAtK} · Pass^k ${score.passPowK}`);
        return score.passed ? 0 : 1;
    } finally {
        await session.close();
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        process.exitCode = await main();
    } catch (error) {
        console.error('[L4] ' + (/^(Invalid --|--runs |Unapproved |Live only|Secret scan|Missing option|Unexpected or duplicate)/.test(error.message)
            ? error.message : 'Evaluation failed or cancelled'));
        process.exitCode = 1;
    }
}
