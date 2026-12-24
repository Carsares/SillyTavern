import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { startIsolatedServer } from './helpers/isolated-server.mjs';
import { startOpenAiStubServer } from './helpers/openai-stub-server.mjs';
import { runWorkflowStep } from '../public/modern/actions/writing-workflow.js';
import { createWritingActions } from '../public/modern/actions/writing.js';
import { newReviewSettings } from '../public/modern/actions/writing-review.js';
import { PROSE_TRUNCATION_WARNING } from '../public/modern/actions/writing-task.js';
import { writingProgress } from '../public/modern/routes/writing-progress.js';
import { createReview } from '../public/modern/routes/writing-review.js';
import { planContent } from '../public/modern/actions/writing-plan.js';
import { createStack, connection } from './helpers/wave-stack.mjs';
import { authorOnly, bookMarker, budget, constantBook, isolationRules, manuscript, memoryMarker, strictResearch } from './fixtures/wave1/fixture.mjs';
import { auditPayload, auditContextIsolation } from './helpers/eval-scorers.mjs';
import {
    AUTHOR_BRIEF,
    FORBIDDEN_FOR_LINZHOU,
    OPENING_SCENE_TEXT,
    PUBLIC_BRIEF,
    TINY_PNG_BUFFER,
    WORK_TITLE,
    buildHeavyWorldbook,
    buildLongChineseManuscript,
    buildRainLetterFixtures,
} from './fixtures/rain-letter/fixture.mjs';

const AGENT_API = '/api/conversation/v1';
const SCHEMA_VERSION = 1;

const TEST_AGENT_SECRET = 'sk-test-never-leak-agent-999111222';
const TEST_CUSTOM_SECRET = 'sk-test-never-leak-custom-888333444';

async function pollTurn(client, turnId, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await client.get(`${AGENT_API}/turns/${encodeURIComponent(turnId)}`);
        assert.equal(res.status, 200, `GET /turns/${turnId} failed: ${res.text}`);
        if (['completed', 'failed', 'stopped', 'interrupted'].includes(res.data?.status)) {
            return res.data;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Turn ${turnId} did not reach terminal state within ${timeoutMs}ms`);
}

async function importCharacterPng(client, filename, buffer) {
    const form = new FormData();
    form.set('avatar', new File([buffer], filename, { type: 'image/png' }));
    form.set('file_type', 'png');
    const res = await client.postMultipart('/api/characters/import', form);
    assert.equal(res.status, 200, `importCharacterPng(${filename}) HTTP ${res.status}: ${res.text}`);
    assert.ok(res.data?.file_name, `importCharacterPng(${filename}) missing file_name: ${res.text}`);
    return `${res.data.file_name}.png`;
}

async function importWorldbookJson(client, name, worldbookObj) {
    const form = new FormData();
    form.set('avatar', new File([JSON.stringify(worldbookObj)], `${name}.json`, { type: 'application/json' }));
    form.set('overwrite', 'true');
    const res = await client.postMultipart('/api/worldinfo/import', form);
    assert.equal(res.status, 200, `importWorldbookJson(${name}) HTTP ${res.status}: ${res.text}`);
    assert.ok(res.data?.name, `importWorldbookJson(${name}) missing name: ${res.text}`);
    return res.data.name;
}

describe('L1 全应用无 Mock 真实隔离后端集成测试 (Zero API Cost)', () => {
    let server;
    let stub;
    let fixtures;
    let linzhouAvatar;
    let shenyaoAvatar;
    let complexAvatar;
    let studioBookName;
    let illegalMacroBookName;
    let stubConnectionId;

    before(async () => {
        fixtures = await buildRainLetterFixtures();
        stub = await startOpenAiStubServer({ models: ['stub-gpt'] });
        server = await startIsolatedServer();

        // Pre-import standard Rain Letter character PNGs and worldbooks via real multipart endpoints.
        linzhouAvatar = await importCharacterPng(server.client, 'linzhou.png', fixtures.pngs['linzhou.png']);
        shenyaoAvatar = await importCharacterPng(server.client, 'shenyao.png', fixtures.pngs['shenyao.png']);
        complexAvatar = await importCharacterPng(server.client, 'complex-scripted.png', fixtures.pngs['complex-scripted.png']);
        studioBookName = await importWorldbookJson(server.client, '民初上海照相馆', fixtures.worldbooks.shanghaiStudio);
        illegalMacroBookName = await importWorldbookJson(server.client, '非法宏对照世界书', fixtures.worldbooks.illegalMacro);
    });

    after(async () => {
        await server?.close();
        await stub?.close();
    });

    describe('板块 A · 写作核心真实栈 (server.js + CSRF + pi 执行器 + SSE Stub)', () => {
        test('A1: 复杂 PNG 角色卡默认 422 拦截，basicCharactersOnly 放行 200，非法宏世界书 422', async () => {
            const sceneId = `scene-${randomUUID().slice(0, 8)}`;
            const basePayload = {
                schemaVersion: SCHEMA_VERSION,
                title: '预检测试作品',
                characterIds: [complexAvatar],
                worldbookIds: [],
                writing: {
                    kind: 'original',
                    brief: PUBLIC_BRIEF,
                    scenes: [{ id: sceneId, title: '测试场', text: OPENING_SCENE_TEXT }],
                    activeSceneId: sceneId,
                },
            };

            // Default preview must reject active regex_scripts / depth_prompt on complex card.
            const blocked = await server.client.post(`${AGENT_API}/workspace/writing/preview`, basePayload);
            assert.equal(blocked.status, 422, `Expected 422 for scripted card, got ${blocked.status}: ${blocked.text}`);
            assert.equal(blocked.data?.error?.code, 'workspace-unsupported');

            // With basicCharactersOnly: true, scripts/depth_prompt/embedded book are stripped and preview succeeds.
            const downgraded = await server.client.post(`${AGENT_API}/workspace/writing/preview`, {
                ...basePayload,
                basicCharactersOnly: true,
            });
            assert.equal(downgraded.status, 200, `Expected 200 with basicCharactersOnly, got ${downgraded.status}: ${downgraded.text}`);
            assert.equal(downgraded.data?.characters?.length, 1);
            assert.ok(downgraded.data?.notices?.some(note => note.includes('只取角色基础资料')));

            // Illegal macro worldbook must be rejected with 422.
            const badBook = await server.client.post(`${AGENT_API}/workspace/writing/preview`, {
                ...basePayload,
                characterIds: [linzhouAvatar],
                worldbookIds: [illegalMacroBookName],
            });
            assert.equal(badBook.status, 422, `Expected 422 for illegal macro worldbook, got ${badBook.status}: ${badBook.text}`);
            assert.equal(badBook.data?.error?.code, 'workspace-unsupported');
            assert.ok(badBook.data?.error?.details?.fields?.includes('worldbook.content.macros'));
        });

        test('A2: 注册 pi/openai-compatible 连接，走通 reasoning_content+text SSE 流并审计 writing-contexts 隔离', async () => {
            const connRes = await server.client.post(`${AGENT_API}/resources`, {
                schemaVersion: SCHEMA_VERSION,
                kind: 'connection',
                name: 'L1 Stub OpenAI-Compatible',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-gpt',
                    baseUrl: stub.baseUrl,
                    apiKey: TEST_AGENT_SECRET,
                    contextWindow: 32768,
                    inputLimit: 32768,
                    outputLimit: 4096,
                    maxOutputTokens: 2048,
                    workingBudget: 24000,
                },
            });
            assert.equal(connRes.status, 201, `Create connection failed: ${connRes.text}`);
            stubConnectionId = connRes.data.id;
            assert.ok(stubConnectionId);
            assert.equal(connRes.text.includes(TEST_AGENT_SECRET), false, 'POST /resources response leaked apiKey');

            const sceneId = `scene-${randomUUID().slice(0, 8)}`;
            const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: SCHEMA_VERSION,
                title: WORK_TITLE,
                characterIds: [linzhouAvatar, shenyaoAvatar],
                worldbookIds: [studioBookName],
                connectionId: stubConnectionId,
                writing: {
                    kind: 'original',
                    brief: AUTHOR_BRIEF,
                    scenes: [{ id: sceneId, title: '雨夜来客', text: OPENING_SCENE_TEXT }],
                    activeSceneId: sceneId,
                },
            });
            assert.equal(createRes.status, 201, `Create work failed: ${createRes.text}`);
            const workId = createRes.data.conversationId;

            const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
            assert.equal(snap.status, 200);
            const group = snap.data.resources.find(r => r.kind === 'group');
            const [linzhouId, shenyaoId] = group.data.members;
            assert.ok(linzhouId && shenyaoId);

            // Enable strict character POV with research ledger containing private secret visible ONLY to Shen Yao.
            const updatedWriting = {
                ...snap.data.conversation.settings.writing,
                research: {
                    strict: true,
                    publicBrief: PUBLIC_BRIEF,
                    aliases: [{ actorId: shenyaoId, label: '姓沈的年轻女子' }],
                    facts: [
                        {
                            id: 'fact-secret-receipt',
                            kind: 'canon',
                            category: 'secret',
                            text: '沈遥是《申报》暗访记者，袖中藏着假收据用来试探林舟。',
                            source: '作者设定',
                            quote: '',
                            url: '',
                            at: new Date().toISOString(),
                            fromSceneId: '',
                            visibleTo: [shenyaoId],
                            overrides: '',
                        },
                    ],
                },
            };
            const cfgRes = await server.client.post(`${AGENT_API}/conversations/${workId}/commands`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'conversation.configure',
                expectedContentRevision: snap.data.conversation.contentRevision,
                title: WORK_TITLE,
                settings: { writing: updatedWriting },
            });
            assert.equal(cfgRes.status, 200, `Configure research failed: ${cfgRes.text}`);

            // Enqueue reasoning-then-text SSE stream.
            stub.clearRequests();
            stub.enqueue({
                mode: 'reasoning-then-text',
                reasoning: '先确认林舟只知道来客姓沈，绝不能提及未公开姓名或幕后身份。',
                content: '林舟没有立刻去碰那封牛皮纸信封，只淡淡道：“沈小姐若是来取底片，不妨先报个日期。”',
            });

            const turnRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: cfgRes.data.conversation.contentRevision,
                content: '请以林舟的视点继续写一小段，只推进一小步。',
                writingTask: { kind: 'direct', sceneId, actorId: linzhouId },
            });
            assert.equal(turnRes.status, 202, `Start turn failed: ${turnRes.text}`);

            const finished = await pollTurn(server.client, turnRes.data.turnId);
            assert.equal(finished.status, 'completed', `Turn failed: ${JSON.stringify(finished.error)}`);
            assert.ok(finished.content.includes('沈小姐'), 'Expected streamed content');
            assert.equal(finished.reasoning, undefined);
            const events = await server.client.eventsUntil(`${AGENT_API}/conversations/${workId}/events`, event => event.type === 'turn.completed' && event.turnId === finished.id);
            assert.ok(events.some(event => event.type === 'turn.stage' && event.payload.stage === 'reasoning' && event.turnId === finished.id));
            assert.equal(finished.writingContext?.version, 1, 'Expected persisted writingContext v1');

            // Verify writing-contexts index matches persisted turn.
            const ctxList = await server.client.get(`${AGENT_API}/conversations/${workId}/writing-contexts?limit=10`);
            assert.equal(ctxList.status, 200);
            assert.equal(ctxList.data.items[0].turnId, finished.id);

            // Strict isolation audit: Lin Zhou's context MUST NOT contain Shen Yao's full name, fake receipt, journalist, or API key.
            const audit = auditContextIsolation(finished.writingContext, {
                forbiddenTerms: [...FORBIDDEN_FOR_LINZHOU, 'sk-', TEST_AGENT_SECRET],
                allowedTerms: ['林舟', '姓沈的年轻女子'],
            });
            assert.equal(audit.ok, true, `Context isolation violated: ${JSON.stringify(audit)}`);

            // Also verify the raw wire request sent to Stub had zero secret leakage and valid stream flag.
            assert.equal(stub.requests.length, 1);
            const wireReq = stub.requests[0];
            assert.equal(wireReq.body.stream, true);
            assert.equal(wireReq.authHash, stub.authHashFor(TEST_AGENT_SECRET));
            const wireCombined = JSON.stringify(wireReq.body.messages);
            for (const forbidden of FORBIDDEN_FOR_LINZHOU) {
                assert.equal(wireCombined.includes(forbidden), false, `Wire payload leaked forbidden term: ${forbidden}`);
            }
        });

        test('A3: 协议边界 (token 字段透传 / length 截断 / think 标签 / 429 与 502 错误处理及重试兼容)', async () => {
            const sceneId = `scene-${randomUUID().slice(0, 8)}`;
            const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: SCHEMA_VERSION,
                title: '协议边界测试',
                characterIds: [linzhouAvatar],
                worldbookIds: [],
                connectionId: stubConnectionId,
                writing: {
                    kind: 'short',
                    brief: PUBLIC_BRIEF,
                    scenes: [{ id: sceneId, title: '边界场', text: OPENING_SCENE_TEXT }],
                    activeSceneId: sceneId,
                },
            });
            assert.equal(createRes.status, 201);
            const workId = createRes.data.conversationId;
            const rev = createRes.data.conversation.contentRevision;

            // 1. Check max_tokens / max_completion_tokens passthrough & length-truncated handling.
            stub.clearRequests();
            stub.enqueue({
                mode: 'length-truncated',
                content: '雨点敲在玻璃上，林舟刚想抬手去够柜台上的信封，话音却戛然而止',
            });
            const lenRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '继续写一段雨夜场景。',
                writingTask: { kind: 'direct', sceneId },
            });
            assert.equal(lenRes.status, 202);
            const lenTurn = await pollTurn(server.client, lenRes.data.turnId);
            assert.equal(lenTurn.status, 'completed');
            assert.ok(lenTurn.content.includes('雨点敲在玻璃上'));

            const wireBody = stub.requests[0].body;
            const sentTokenLimit = wireBody.max_tokens ?? wireBody.max_completion_tokens;
            assert.equal(sentTokenLimit, 2048, `Expected token limit 2048 in wire body, got ${JSON.stringify(wireBody)}`);
            assert.equal(wireBody.stream, true);
            assert.equal(lenTurn.finishReason, 'length');

            // 2. think-tag-in-content mode passes through cleanly.
            stub.enqueue({
                mode: 'think-tag-in-content',
                reasoning: '检查语气是否克制',
                content: '柜台上的煤油灯轻轻一跳。',
            });
            const thinkRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '补写环境细节。',
                writingTask: { kind: 'direct', sceneId },
            });
            assert.equal(thinkRes.status, 202);
            const thinkTurn = await pollTurn(server.client, thinkRes.data.turnId);
            assert.equal(thinkTurn.status, 'completed');
            assert.ok(thinkTurn.content.includes('煤油灯轻轻一跳'));

            // 3. HTTP 429 followed by success within the same turn.
            stub.clearRequests();
            stub.enqueueMany([
                { mode: 'http-error', status: 429, retryAfter: 0, message: 'Rate limit exceeded' },
                { mode: 'normal-sse', content: '重试后成功续写：门外的雨声小了些许。' },
            ]);
            const retryRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '测试 429 边界。',
                writingTask: { kind: 'direct', sceneId },
            });
            assert.equal(retryRes.status, 202);
            const retryTurn = await pollTurn(server.client, retryRes.data.turnId);
            assert.equal(retryTurn.status, 'completed');
            assert.equal(stub.requests.length, 2);
            assert.ok(retryTurn.content.includes('重试后成功续写'));

            // 4. Persistent 502 error fails cleanly with structured error code.
            stub.clearQueue();
            stub.enqueueMany([
                { mode: 'http-error', status: 502, message: 'Bad Gateway' },
                { mode: 'http-error', status: 502, message: 'Bad Gateway' },
                { mode: 'http-error', status: 502, message: 'Bad Gateway' },
                { mode: 'http-error', status: 502, message: 'Bad Gateway' },
            ]);
            const err502Res = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '测试持续 502 失败。',
                writingTask: { kind: 'direct', sceneId },
            });
            assert.equal(err502Res.status, 202);
            const err502Turn = await pollTurn(server.client, err502Res.data.turnId);
            assert.equal(err502Turn.status, 'failed');
            assert.ok(err502Turn.error?.code, `Expected error.code on 502 failure, got ${JSON.stringify(err502Turn)}`);
            stub.clearQueue();
        });

        test('A4: 1.2 万字中文长稿 + 多条高级世界书验证真实 UTF-8 预算与裁剪报告', async () => {
            const heavyBook = buildHeavyWorldbook(12, 900);
            const heavyBookName = await importWorldbookJson(server.client, '高压预算档案库', heavyBook);
            const longText = buildLongChineseManuscript(12_000);
            assert.ok(longText.length >= 12_000, 'Expected >=12000 Chinese chars');

            // Create a tight-budget connection so UTF-8 upper-bound budget actively trims optional worldbook entries.
            // 12,000 Chinese chars ~= 36,000 UTF-8 bytes; with workingBudget 44,000, draft fits while several heavy world entries get omitted!
            const tightConn = await server.client.post(`${AGENT_API}/resources`, {
                schemaVersion: SCHEMA_VERSION,
                kind: 'connection',
                name: 'L1 UTF-8 Budget Conn',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-gpt',
                    baseUrl: stub.baseUrl,
                    apiKey: TEST_AGENT_SECRET,
                    contextWindow: 64000,
                    inputLimit: 64000,
                    outputLimit: 4096,
                    maxOutputTokens: 2048,
                    workingBudget: 44000,
                },
            });
            assert.equal(tightConn.status, 201, `Create tight budget conn failed: ${tightConn.text}`);

            const sceneId = `scene-${randomUUID().slice(0, 8)}`;
            const workRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: SCHEMA_VERSION,
                title: '长稿与预算裁剪验证',
                characterIds: [linzhouAvatar],
                worldbookIds: [heavyBookName],
                connectionId: tightConn.data.id,
                useWritingWorldInfo: true,
                writing: {
                    kind: 'original',
                    brief: PUBLIC_BRIEF,
                    scenes: [{ id: sceneId, title: '长篇场景', text: longText }],
                    activeSceneId: sceneId,
                },
            });
            assert.equal(workRes.status, 201, `Create long work failed: ${workRes.text}`);
            const workId = workRes.data.conversationId;
            const rev = workRes.data.conversation.contentRevision;

            stub.clearQueue();
            stub.enqueue({ mode: 'normal-sse', content: '长稿续写测试通过。' });
            const turnRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: `照相馆底片档案如下：\n${longText}`,
                writingTask: { kind: 'direct', sceneId },
            });
            assert.equal(turnRes.status, 202, `Start long-draft turn failed: ${turnRes.text}`);
            const turn = await pollTurn(server.client, turnRes.data.turnId);
            assert.equal(turn.status, 'completed', `Long-draft turn failed: ${JSON.stringify(turn.error)}`);
            assert.ok(turn.writingContext.estimatedTokens > 30_000, `Expected UTF-8 token estimate > 30000, got ${turn.writingContext.estimatedTokens}`);
            assert.ok(turn.writingContext.estimatedTokens <= turn.writingContext.budget.workingBudget);
            assert.ok(Array.isArray(turn.writingContext.omitted));
            assert.ok(turn.writingContext.omitted.length > 0, 'Expected some optional worldbook entries to be omitted under tight UTF-8 budget');
            assert.ok(turn.writingContext.omitted.some(item => item.source === 'world'));
        });

        test('A5: 多分支 + 检查点 + 历史版本 + 约 3.5 MiB 大型作品包脱敏导出与导入往返一致 + 超限保护', async () => {
            const scene1Id = `scene-${randomUUID().slice(0, 8)}`;
            const scene2Id = `scene-${randomUUID().slice(0, 8)}`;
            const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: SCHEMA_VERSION,
                title: '雨夜来信·大型包往返',
                characterIds: [linzhouAvatar, shenyaoAvatar],
                worldbookIds: [studioBookName],
                connectionId: stubConnectionId,
                writing: {
                    kind: 'original',
                    brief: PUBLIC_BRIEF,
                    scenes: [
                        { id: scene1Id, title: '第一场·雨夜', text: OPENING_SCENE_TEXT },
                        { id: scene2Id, title: '第二场·暗房', text: '红灯下，玻璃底片的边角露出一道浅刻痕。' },
                    ],
                    activeSceneId: scene1Id,
                },
            });
            assert.equal(createRes.status, 201);
            const workId = createRes.data.conversationId;
            const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
            const baseWriting = snap.data.conversation.settings.writing;

            // Build ~3.5 MiB portable work using versions, branches, and checkpoints (each scene version <= 1,000,000 chars).
            const bigBlock = '雨夜霞飞路照相馆玻璃干版档案记录。'.repeat(10_000); // ~170K chars (~510 KiB UTF-8)
            const nowIso = new Date().toISOString();
            const versions = [
                { id: 'ver-1', at: nowIso, label: '初稿存档 1', text: bigBlock },
                { id: 'ver-2', at: nowIso, label: '初稿存档 2', text: bigBlock },
            ];
            const scenesWithVersions = [
                { ...baseWriting.scenes[0], versions },
                baseWriting.scenes[1],
            ];
            const lineSnapshot = {
                kind: baseWriting.kind,
                brief: baseWriting.brief,
                scenes: scenesWithVersions,
                activeSceneId: scene1Id,
                review: {
                    checks: ['knowledge', 'canon', 'continuity'],
                    instructions: '核对人物知情边界',
                    maxRounds: 2,
                    polish: false,
                    models: { review: stubConnectionId, revise: stubConnectionId, polish: '' },
                },
            };

            const richWriting = {
                ...baseWriting,
                scenes: scenesWithVersions,
                review: structuredClone(lineSnapshot.review),
                timeline: {
                    id: 'main',
                    name: '主线',
                    branches: [
                        { id: 'branch-alt-1', name: '分歧线·先查账簿', at: nowIso, data: structuredClone(lineSnapshot) },
                        { id: 'branch-alt-2', name: '分歧线·追问来历', at: nowIso, data: structuredClone(lineSnapshot) },
                    ],
                    checkpoints: [
                        { id: 'cp-1', name: '检查点·雨夜初见', at: nowIso, branchId: 'main', data: structuredClone(lineSnapshot) },
                    ],
                },
            };

            const saveRes = await server.client.post(`${AGENT_API}/conversations/${workId}/commands`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'conversation.configure',
                expectedContentRevision: snap.data.conversation.contentRevision,
                title: '雨夜来信·大型包往返',
                settings: { writing: richWriting },
            });
            assert.equal(saveRes.status, 200, `Save large rich writing failed: ${saveRes.text}`);

            // Export sanitized bundle.
            const expRes = await server.client.post(`${AGENT_API}/workspace/writing/export`, {
                schemaVersion: SCHEMA_VERSION,
                conversationId: workId,
                expectedContentRevision: saveRes.data.conversation.contentRevision,
            });
            assert.equal(expRes.status, 200, `Export writing failed: ${expRes.text}`);
            const bundle = expRes.data;
            const bundleBytes = Buffer.byteLength(expRes.text, 'utf8');
            assert.ok(bundleBytes >= 3 * 1024 * 1024 && bundleBytes <= 10 * 1024 * 1024, `Expected 3~10 MiB bundle, got ${(bundleBytes / 1024 / 1024).toFixed(2)} MiB`);

            // Sanitization guarantees: 0 connectionId, 0 secret keys!
            assert.equal(expRes.text.includes(stubConnectionId), false, 'Exported bundle must strip connectionId');
            assert.equal(expRes.text.includes(TEST_AGENT_SECRET), false, 'Exported bundle must not contain secrets');
            assert.doesNotMatch(JSON.stringify(bundle.writing), /"(?:connectionId|tiers|models)"\s*:/);

            // Preview import & real import as a brand new work.
            const previewImp = await server.client.post(`${AGENT_API}/workspace/writing/import`, {
                schemaVersion: SCHEMA_VERSION,
                bundle,
                preview: true,
            });
            assert.equal(previewImp.status, 200, `Import preview failed: ${previewImp.text}`);
            assert.equal(previewImp.data.scenes, 2);
            assert.equal(previewImp.data.characters, 2);
            assert.equal(previewImp.data.worldbooks, 1);

            const realImp = await server.client.post(`${AGENT_API}/workspace/writing/import`, {
                schemaVersion: SCHEMA_VERSION,
                bundle,
            });
            assert.equal(realImp.status, 201, `Import work failed: ${realImp.text}`);
            assert.notEqual(realImp.data.conversationId, workId);

            const importedSnap = await server.client.get(`${AGENT_API}/conversations/${realImp.data.conversationId}`);
            assert.equal(importedSnap.status, 200);
            const impWriting = importedSnap.data.conversation.settings.writing;
            assert.equal(impWriting.scenes.length, 2);
            assert.equal(impWriting.scenes[0].versions.length, 2);
            assert.equal(impWriting.scenes[0].versions[0].text, bigBlock);
            assert.equal(impWriting.timeline.branches.length, 2);
            assert.equal(impWriting.timeline.checkpoints.length, 1);
            assert.equal(importedSnap.data.conversation.settings.connectionId ?? '', '');

            // Reject unsanitized bundle carrying connectionId on import (422).
            const polluted = structuredClone(bundle);
            polluted.writing.review.models = { review: stubConnectionId, revise: '', polish: '' };
            const rejectPolluted = await server.client.post(`${AGENT_API}/workspace/writing/import`, {
                schemaVersion: SCHEMA_VERSION,
                bundle: polluted,
            });
            assert.equal(rejectPolluted.status, 422);
            assert.equal(rejectPolluted.data?.error?.field, 'writing.models');
        });

        test('A6: 跨角色自主推进隔离 (plan → 演员1 → 演员2) + 脱敏 VCR 录放回放验证', async () => {
            const sceneId = `scene-${randomUUID().slice(0, 8)}`;
            const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: SCHEMA_VERSION,
                title: '跨角色自主推进隔离测试',
                characterIds: [linzhouAvatar, shenyaoAvatar],
                worldbookIds: [studioBookName],
                connectionId: stubConnectionId,
                writing: {
                    kind: 'original',
                    brief: AUTHOR_BRIEF,
                    scenes: [{ id: sceneId, title: '柜台对峙', text: OPENING_SCENE_TEXT }],
                    activeSceneId: sceneId,
                },
            });
            assert.equal(createRes.status, 201);
            const workId = createRes.data.conversationId;
            const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
            const [linzhouId, shenyaoId] = snap.data.resources.find(r => r.kind === 'group').data.members;

            const cfgRes = await server.client.post(`${AGENT_API}/conversations/${workId}/commands`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'conversation.configure',
                expectedContentRevision: snap.data.conversation.contentRevision,
                title: '跨角色自主推进隔离测试',
                settings: {
                    writing: {
                        ...snap.data.conversation.settings.writing,
                        research: {
                            strict: true,
                            publicBrief: PUBLIC_BRIEF,
                            aliases: [{ actorId: shenyaoId, label: '姓沈的年轻女子' }],
                            facts: [
                                {
                                    id: 'fact-shenyao-only',
                                    kind: 'canon',
                                    category: 'secret',
                                    text: '沈遥袖中藏着假收据，真实身份是《申报》暗访记者。',
                                    source: '作者设定',
                                    quote: '',
                                    url: '',
                                    at: new Date().toISOString(),
                                    fromSceneId: '',
                                    visibleTo: [shenyaoId],
                                    overrides: '',
                                },
                            ],
                        },
                    },
                },
            });
            assert.equal(cfgRes.status, 200);
            const rev = cfgRes.data.conversation.contentRevision;

            // Step 1: plan selects Shen Yao; Step 2: Shen Yao acts (her context MAY see her own secret);
            // Step 3: Lin Zhou acts next (his writingContext MUST have 0 leakage of Shen Yao's private secret!).
            stub.clearQueue();
            stub.enqueueMany([
                { mode: 'normal-sse', content: '{"next":"人物2","action":"observe"}' },
                { mode: 'normal-sse', content: '她指尖轻叩伞柄，目光扫过柜台后那只上锁的木抽屉。' },
                { mode: 'normal-sse', content: '林舟留意到她的视线，神色不变，只问：“沈小姐可还记得存根日期？”' },
            ]);

            const planRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '选择下一位行动者并输出 JSON。',
                writingTask: { kind: 'plan', sceneId },
            });
            assert.equal(planRes.status, 202);
            const planTurn = await pollTurn(server.client, planRes.data.turnId);
            assert.equal(planTurn.status, 'completed');

            const actor1Res = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '由沈遥推进一小步，不要暴露真实身份。',
                writingTask: { kind: 'direct', sceneId, actorId: shenyaoId },
            });
            assert.equal(actor1Res.status, 202);
            const actor1Turn = await pollTurn(server.client, actor1Res.data.turnId);
            assert.equal(actor1Turn.status, 'completed');

            const actor2Res = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: `接在正文后的新稿：\n${actor1Turn.content}\n\n请以林舟视点推进一小步。`,
                writingTask: { kind: 'direct', sceneId, actorId: linzhouId },
            });
            assert.equal(actor2Res.status, 202);
            const actor2Turn = await pollTurn(server.client, actor2Res.data.turnId);
            assert.equal(actor2Turn.status, 'completed');

            const linzhouAudit = auditContextIsolation(actor2Turn.writingContext, {
                forbiddenTerms: [...FORBIDDEN_FOR_LINZHOU, 'sk-'],
                allowedTerms: ['林舟', '姓沈的年轻女子'],
            });
            assert.equal(linzhouAudit.ok, true, `Lin Zhou cross-actor context leaked secret: ${JSON.stringify(linzhouAudit)}`);

            // Verify sanitized VCR record -> replay roundtrip with zero plaintext key or local port leakage.
            const vcrFile = `${server.tmpDir}/vcr-smoke.json`;
            stub.enqueue({ mode: 'normal-sse', content: 'VCR 录制回放内容校验成功。' });
            const recorder = await startOpenAiStubServer({
                mode: 'record',
                vcrPath: vcrFile,
                upstreamBaseUrl: stub.baseUrl,
                upstreamApiKey: TEST_AGENT_SECRET,
            });
            try {
                const liveRes = await fetch(`${recorder.baseUrl}/chat/completions`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', authorization: `Bearer ${TEST_AGENT_SECRET}` },
                    body: JSON.stringify({ model: 'stub-gpt', stream: false, messages: [{ role: 'user', content: 'hello' }] }),
                });
                assert.equal(liveRes.status, 200);
            } finally {
                await recorder.close();
            }

            const vcrRaw = await fs.readFile(vcrFile, 'utf8');
            assert.equal(vcrRaw.includes(TEST_AGENT_SECRET), false, 'VCR cassette leaked API key');
            assert.equal(vcrRaw.includes(`127.0.0.1:${stub.port}`), false, 'VCR cassette leaked host:port');

            const replayer = await startOpenAiStubServer({ mode: 'replay', vcrPath: vcrFile });
            try {
                const replayRes = await fetch(`${replayer.baseUrl}/chat/completions`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ model: 'stub-gpt', stream: false, messages: [{ role: 'user', content: 'hello' }] }),
                });
                assert.equal(replayRes.status, 200);
                const replayData = await replayRes.json();
                assert.equal(replayData.choices[0].message.content, 'VCR 录制回放内容校验成功。');
            } finally {
                await replayer.close();
            }
        });
    });

    describe('板块 B · Tier 1 强耦合支撑真实后端', () => {
        test('B1: Agent 资源管理零密钥回显 + 留空密钥二次更新保留原密钥并可调用 SSE Stub', async () => {
            const isolatedSecret = 'sk-test-never-leak-tier1-777666555';
            const created = await server.client.post(`${AGENT_API}/resources`, {
                schemaVersion: SCHEMA_VERSION,
                kind: 'connection',
                name: 'Tier1 Secret Check Conn',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-gpt',
                    baseUrl: stub.baseUrl,
                    apiKey: isolatedSecret,
                    contextWindow: 16384,
                    inputLimit: 16384,
                    outputLimit: 2048,
                    maxOutputTokens: 1024,
                    workingBudget: 12000,
                },
            });
            assert.equal(created.status, 201);
            const connId = created.data.id;
            const rev1 = created.data.revision;

            // Update resource while omitting apiKey -> must preserve original secret!
            const updated = await server.client.patch(`${AGENT_API}/resources/${connId}`, {
                schemaVersion: SCHEMA_VERSION,
                expectedRevision: rev1,
                name: 'Tier1 Secret Check Conn (Renamed)',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-gpt',
                    baseUrl: stub.baseUrl,
                    contextWindow: 16384,
                    inputLimit: 16384,
                    outputLimit: 2048,
                    maxOutputTokens: 1024,
                    workingBudget: 12000,
                },
            });
            assert.equal(updated.status, 200, `PATCH /resources/${connId} failed: ${updated.text}`);
            assert.equal(updated.text.includes(isolatedSecret), false, 'PATCH response leaked secret');

            // Create a work bound to this updated connection and run a real turn to verify original apiKey is still sent!
            const sceneId = `scene-${randomUUID().slice(0, 8)}`;
            const workRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: SCHEMA_VERSION,
                title: '密钥保留验证作品',
                characterIds: [linzhouAvatar],
                worldbookIds: [],
                connectionId: connId,
                writing: {
                    kind: 'short',
                    brief: PUBLIC_BRIEF,
                    scenes: [{ id: sceneId, title: '验证场', text: OPENING_SCENE_TEXT }],
                    activeSceneId: sceneId,
                },
            });
            assert.equal(workRes.status, 201);
            const workId = workRes.data.conversationId;

            stub.clearRequests();
            stub.enqueue({ mode: 'normal-sse', content: '原密钥已成功保留并完成鉴权调用。' });
            const turnRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: workRes.data.conversation.contentRevision,
                content: '验证密钥保留。',
                writingTask: { kind: 'direct', sceneId },
            });
            assert.equal(turnRes.status, 202);
            const doneTurn = await pollTurn(server.client, turnRes.data.turnId);
            assert.equal(doneTurn.status, 'completed');
            assert.equal(stub.requests[0].authHash, stub.authHashFor(isolatedSecret), 'Updated connection did not preserve original apiKey');

            // Audit all read/backup endpoints for 0 occurrences of plaintext secret!
            const endpoints = [
                await server.client.get(`${AGENT_API}/resources`),
                await server.client.get(`${AGENT_API}/resources/${connId}`),
                await server.client.get(`${AGENT_API}/conversations`),
                await server.client.get(`${AGENT_API}/conversations/${workId}/traces`),
                await server.client.post(`${AGENT_API}/maintenance/backup`, { schemaVersion: SCHEMA_VERSION, includeCredentials: false }),
            ];
            for (const [idx, res] of endpoints.entries()) {
                assert.equal(res.status, 200, `Endpoint #${idx} returned ${res.status}: ${res.text}`);
                assert.equal(res.text.includes(isolatedSecret), false, `Plaintext secret leaked in endpoint #${idx}`);
                assert.equal(res.text.includes(TEST_AGENT_SECRET), false, `Plaintext agent secret leaked in endpoint #${idx}`);
            }
        });

        test('B2: 主 API 配置持久化 + useWorkspaceConnection 投影并走通真实调用', async () => {
            const secretWrite = await server.client.post('/api/secrets/write', {
                key: 'api_key_custom',
                value: TEST_CUSTOM_SECRET,
                label: 'L1 Custom Stub Key',
                activate: true,
            });
            assert.equal(secretWrite.status, 200, `secrets/write failed: ${secretWrite.text}`);

            const getBefore = await server.client.post('/api/settings/get', {});
            assert.equal(getBefore.status, 200);
            const settings = JSON.parse(getBefore.data.settings);
            const nextSettings = {
                ...settings,
                main_api: 'openai',
                oai_settings: {
                    ...(settings.oai_settings ?? {}),
                    chat_completion_source: 'custom',
                    custom_url: stub.baseUrl,
                    custom_model: 'stub-gpt',
                    openai_max_context: 16384,
                    openai_max_tokens: 1024,
                    temp_openai: 0.7,
                    reverse_proxy: '',
                    custom_include_body: '',
                    custom_exclude_body: '',
                    custom_include_headers: '',
                    assistant_prefill: '',
                    assistant_impersonation: '',
                    squash_system_messages: false,
                    top_a_openai: 0,
                    reasoning_effort: 'auto',
                },
            };
            const saveRes = await server.client.post('/api/settings/save', nextSettings);
            assert.equal(saveRes.status, 200);

            const getAfter = await server.client.post('/api/settings/get', {});
            const reloaded = JSON.parse(getAfter.data.settings);
            assert.equal(reloaded.main_api, 'openai');
            assert.equal(reloaded.oai_settings.custom_url, stub.baseUrl);
            assert.equal(reloaded.oai_settings.custom_model, 'stub-gpt');

            const sceneId = `scene-${randomUUID().slice(0, 8)}`;
            const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: SCHEMA_VERSION,
                title: '主连接投影验证',
                characterIds: [linzhouAvatar],
                worldbookIds: [],
                useWorkspaceConnection: true,
                writing: {
                    kind: 'short',
                    brief: PUBLIC_BRIEF,
                    scenes: [{ id: sceneId, title: '主连接场', text: OPENING_SCENE_TEXT }],
                    activeSceneId: sceneId,
                },
            });
            assert.equal(createRes.status, 201, `useWorkspaceConnection create failed: ${createRes.text}`);
            assert.equal(createRes.text.includes(TEST_CUSTOM_SECRET), false, 'Projected workspace response leaked custom key');

            stub.clearRequests();
            stub.enqueue({ mode: 'normal-sse', content: '主工作区连接投影生成成功。' });
            const turnRes = await server.client.post(`${AGENT_API}/conversations/${createRes.data.conversationId}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: createRes.data.conversation.contentRevision,
                content: '验证主连接投影调用。',
                writingTask: { kind: 'direct', sceneId },
            });
            assert.equal(turnRes.status, 202);
            const done = await pollTurn(server.client, turnRes.data.turnId);
            assert.equal(done.status, 'completed');
            assert.equal(stub.requests[0].authHash, stub.authHashFor(TEST_CUSTOM_SECRET));
        });

        test('B3: 聊天保存完整性校验 + 设置快照创建/恢复 + 用户全量 ZIP 备份 (PK 魔数)', async () => {
            const chatFileName = `l1-chat-${Date.now()}`;
            const chatData = [
                { user_name: '作者', character_name: '林舟', create_date: '2026-01-01@00h00m00s', chat_metadata: {} },
                { name: '林舟', is_user: false, mes: '霞飞路底片暗号已妥善封存在柜台暗格里。', send_date: '2026-01-01 00:01:00' },
            ];
            const save1 = await server.client.post('/api/chats/save', {
                avatar_url: linzhouAvatar,
                file_name: chatFileName,
                chat: chatData,
                force: false,
            });
            assert.equal(save1.status, 200, `chats/save failed: ${save1.text}`);
            assert.equal(save1.data?.ok, true);
            assert.ok(save1.data?.integrity, 'Expected integrity token from chats/save');

            const loaded = await server.client.post('/api/chats/get', {
                avatar_url: linzhouAvatar,
                file_name: chatFileName,
            });
            assert.equal(loaded.status, 200);
            assert.equal(loaded.data.length, 2);
            assert.ok(loaded.data[1].mes.includes('霞飞路底片暗号'));

            // Integrity check: passing a stale/wrong integrity header in chat_metadata without force should return 400 integrity error.
            const tampered = structuredClone(chatData);
            tampered[0].chat_metadata = { integrity: '00000000-0000-0000-0000-000000000000' };
            const mismatch = await server.client.post('/api/chats/save', {
                avatar_url: linzhouAvatar,
                file_name: chatFileName,
                chat: tampered,
                force: false,
            });
            assert.equal(mismatch.status, 400);
            assert.equal(mismatch.data?.error, 'integrity');

            // Settings snapshot create -> mutate -> restore -> verify restored.
            const beforeSnap = JSON.parse((await server.client.post('/api/settings/get', {})).data.settings);
            const originalUserName = beforeSnap.username ?? 'User';
            const mkSnap = await server.client.post('/api/settings/make-snapshot', {});
            assert.equal(mkSnap.status, 204);
            const snapshotsRes = await server.client.post('/api/settings/get-snapshots', {});
            assert.equal(snapshotsRes.status, 200);
            assert.ok(Array.isArray(snapshotsRes.data) && snapshotsRes.data.length > 0);
            const latestSnapshot = [...snapshotsRes.data].sort((a, b) => b.date - a.date)[0];

            await server.client.post('/api/settings/save', { ...beforeSnap, username: 'TempMutatedUser' });
            const mutated = JSON.parse((await server.client.post('/api/settings/get', {})).data.settings);
            assert.equal(mutated.username, 'TempMutatedUser');

            const restoreRes = await server.client.post('/api/settings/restore-snapshot', { name: latestSnapshot.name });
            assert.equal(restoreRes.status, 204);
            const restored = JSON.parse((await server.client.post('/api/settings/get', {})).data.settings);
            assert.equal(restored.username ?? 'User', originalUserName);

            // Non-destructive full user backup returns valid ZIP (starts with PK\x03\x04).
            const backupRes = await server.client.post('/api/users/backup', { handle: 'default-user' });
            assert.equal(backupRes.status, 200, `users/backup failed: ${backupRes.status}`);
            assert.ok(backupRes.buffer.length > 100, 'Expected non-empty ZIP archive');
            assert.equal(backupRes.buffer[0], 0x50, 'Expected ZIP magic byte P');
            assert.equal(backupRes.buffer[1], 0x4b, 'Expected ZIP magic byte K');
        });
    });

    describe('板块 C · Tier 2 低风险外围真实后端冒烟 (零触碰 Tier 3)', () => {
        test('C1: /api/stats/recreate 与 /api/stats/get', async () => {
            const recreate = await server.client.post('/api/stats/recreate', {});
            assert.equal(recreate.status, 200);
            const getStats = await server.client.post('/api/stats/get', {});
            assert.equal(getStats.status, 200);
            assert.equal(typeof getStats.data, 'object');
        });

        test('C2: 跨角色聊天搜索 POST /api/chats/search-all 命中中文关键词', async () => {
            const searchRes = await server.client.post('/api/chats/search-all', {
                query: '霞飞路底片暗号',
                scope: 'all',
            });
            assert.equal(searchRes.status, 200, `search-all failed: ${searchRes.text}`);
            assert.ok(Array.isArray(searchRes.data?.results));
            assert.ok(searchRes.data.results.length >= 1, 'Expected search-all to find the saved Chinese keyword');
        });

        test('C3: 用户人设 CRUD 并还原', async () => {
            const initial = JSON.parse((await server.client.post('/api/settings/get', {})).data.settings);
            const testKey = 'l1-persona-test.png';
            const withPersona = structuredClone(initial);
            withPersona.power_user = withPersona.power_user ?? {};
            withPersona.power_user.personas = { ...(withPersona.power_user.personas ?? {}), [testKey]: '租界巡捕' };
            withPersona.power_user.persona_descriptions = {
                ...(withPersona.power_user.persona_descriptions ?? {}),
                [testKey]: { description: '熟悉霞飞路一带夜巡路线。', position: 0, depth: 2, role: 0 },
            };

            assert.equal((await server.client.post('/api/settings/save', withPersona)).status, 200);
            const check = JSON.parse((await server.client.post('/api/settings/get', {})).data.settings);
            assert.equal(check.power_user.personas[testKey], '租界巡捕');

            // Restore clean settings.
            assert.equal((await server.client.post('/api/settings/save', initial)).status, 200);
            const afterRestore = JSON.parse((await server.client.post('/api/settings/get', {})).data.settings);
            assert.equal(afterRestore.power_user?.personas?.[testKey], undefined);
        });

        test('C4: 聊天预设保存/启用/删除并还原', async () => {
            const presetName = `L1-Test-Preset-${Date.now()}`;
            const savePreset = await server.client.post('/api/presets/save', {
                apiId: 'openai',
                name: presetName,
                overwrite: false,
                preset: {
                    temperature: 0.8,
                    top_p: 0.95,
                    prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: '测试预设提示' }],
                    prompt_order: [{ character_id: 100000, order: [{ identifier: 'main', enabled: true }] }],
                },
            });
            assert.equal(savePreset.status, 200, `presets/save failed: ${savePreset.text}`);
            assert.equal(savePreset.data?.name, presetName);

            const settingsBundle = (await server.client.post('/api/settings/get', {})).data;
            assert.ok(settingsBundle.openai_setting_names.includes(presetName), 'Saved preset should appear in settings/get');

            const delPreset = await server.client.post('/api/presets/delete', {
                apiId: 'openai',
                name: presetName,
            });
            assert.equal(delPreset.status, 200);

            const afterDel = (await server.client.post('/api/settings/get', {})).data;
            assert.equal(afterDel.openai_setting_names.includes(presetName), false);
        });

        test('C5: 群组创建 + 群聊文件读写 + 删除清理', async () => {
            const created = await server.client.post('/api/groups/create', {
                name: 'L1 雨夜测试群组',
                members: [linzhouAvatar, shenyaoAvatar],
            });
            assert.equal(created.status, 200, `groups/create failed: ${created.text}`);
            const groupId = created.data.id;
            const groupChatId = created.data.chat_id;
            assert.ok(groupId && groupChatId);

            const saveGroupChat = await server.client.post('/api/chats/group/save', {
                id: groupChatId,
                chat: [
                    { user_name: '作者', character_name: 'Group', chat_metadata: {} },
                    { name: '林舟', is_user: false, mes: '群聊首条测试消息。' },
                ],
                force: true,
            });
            assert.equal(saveGroupChat.status, 200);
            assert.equal(saveGroupChat.data?.ok, true);

            const readGroupChat = await server.client.post('/api/chats/group/get', { id: groupChatId });
            assert.equal(readGroupChat.status, 200);
            assert.ok(Array.isArray(readGroupChat.data) && readGroupChat.data.length === 2);

            const delGroup = await server.client.post('/api/groups/delete', { id: groupId });
            assert.equal(delGroup.status, 200);
            assert.equal(delGroup.data?.ok, true);
        });

        test('C6: 本地 1×1 PNG 背景图上传、建虚拟目录归类并清理 (零远程下载)', async () => {
            const bgName = `l1-bg-${Date.now()}.png`;
            const form = new FormData();
            form.set('avatar', new File([TINY_PNG_BUFFER], bgName, { type: 'image/png' }));
            const uploadRes = await server.client.postMultipart('/api/backgrounds/upload', form);
            assert.equal(uploadRes.status, 200, `backgrounds/upload failed: ${uploadRes.text}`);
            assert.equal(uploadRes.text.trim(), bgName);

            const allBgs = await server.client.post('/api/backgrounds/all', {});
            assert.equal(allBgs.status, 200);
            assert.ok(allBgs.data.images.some(item => item.filename === bgName));

            const folderRes = await server.client.post('/api/image-metadata/folders/create', { name: 'L1 雨夜背景目录' });
            assert.equal(folderRes.status, 200, `folders/create failed: ${folderRes.text}`);
            const folderId = folderRes.data.id;
            assert.ok(folderId);

            const assignRes = await server.client.post('/api/image-metadata/folders/assign', {
                id: folderId,
                paths: [`backgrounds/${bgName}`],
            });
            assert.equal(assignRes.status, 200);

            const bgFolders = await server.client.post('/api/backgrounds/folders', {});
            assert.equal(bgFolders.status, 200);
            assert.ok(bgFolders.data.imageFolderMap[bgName]?.includes(folderId));

            // Cleanup folder and background image.
            assert.equal((await server.client.post('/api/image-metadata/folders/delete', { id: folderId })).status, 200);
            assert.equal((await server.client.post('/api/backgrounds/delete', { bg: bgName })).status, 200);

            const afterCleanup = await server.client.post('/api/backgrounds/all', {});
            assert.equal(afterCleanup.data.images.some(item => item.filename === bgName), false);
        });
    });

    test('收尾安全核验: 隔离数据目录内存在并将在 after 清理，非凭据文件无明文 Agent 密钥残留', async () => {
        const stat = await fs.stat(server.userDataRoot);
        assert.equal(stat.isDirectory(), true);
        // Verify non-secret settings.json never stores the API keys.
        const settingsRaw = await fs.readFile(`${server.userDataRoot}/settings.json`, 'utf8');
        assert.equal(settingsRaw.includes(TEST_AGENT_SECRET), false);
        assert.equal(settingsRaw.includes(TEST_CUSTOM_SECRET), false);
    });
});

describe('Wave 1 · 真实出站和持久化状态', () => {
    let server, primary, assistant, opts;
    before(async () => {
        server = await startIsolatedServer();
        primary = await startOpenAiStubServer();
        assistant = await startOpenAiStubServer();
        opts = { baseUrl: primary.baseUrl, model: 'stub-primary', apiKey: TEST_AGENT_SECRET };
    });
    after(async () => {
        await Promise.all([server?.close(), primary?.close(), assistant?.close()]);
    });

    test('12000 汉字 + 20 条固定世界书 + 记忆，线载荷与持久化审计同一组 ID', async () => {
        const stack = await createStack(server, { ...opts, workingBudget: 108000, book: constantBook(20, 800), texts: ['前场', manuscript] });
        await stack.save(w => { w.scenes[0].memory = { text: memoryMarker + '稿'.repeat(1000), sourceText: '前场', visibleTo: null }; });
        const tight = await connection(server.client, { ...opts, workingBudget: 42800 });
        const all = Array.from({ length: 20 }, (_, i) => 'ID-' + String(i).padStart(3, '0'));
        for (const [connectionId, expected, memory] of [[stack.primary.id, all, 0], [tight.id, ['ID-000', 'ID-001'], 1]]) {
            const turn = await stack.run('direct', manuscript, { connectionId });
            const history = await server.client.apiFetch(stack.url + '/writing-contexts');
            assert.equal(history.items[0].turnId, turn.id);
            const ctx = (await stack.read(history.items[0].turnId)).writingContext;
            for (const payload of [primary.requests.at(-1).body, ctx.messages]) {
                const raw = JSON.stringify(payload);
                assert.ok(raw.includes(manuscript));
                assert.deepEqual(raw.match(/ID-\d{3}/g), expected);
                assert.equal(raw.includes(memoryMarker), !memory);
            }
            const world = all.length - expected.length;
            assert.deepEqual(ctx.omittedSummary.budget, { world, memory, total: world + memory, other: 0 });
            assert.equal(ctx.omitted.filter(o => o.source === 'world' && o.reason === 'budget').length, world);
            assert.equal(ctx.omitted.filter(o => o.source === 'memory' && o.reason === 'budget').length, memory);
            assert.deepEqual(ctx.memoryStats, { included: 1, stale: 0, permissionFiltered: 0, clipped: 0, capDropped: 0 });
        }
    });

    test('超过 256 项的完整统计，过期、权限、封顶、截短及重复来源分列', async () => {
        const stack = await createStack(server, { ...opts, workingBudget: 4096, book: constantBook(260, 1500),
            texts: Array.from({ length: 12 }, (_, i) => '场' + i) });
        await stack.save(w => {
            w.scenes.slice(0, -1).forEach((scene, i) => {
                scene.memory = { text: i === 10 ? '长'.repeat(2200) : '条' + i,
                    sourceText: i === 0 ? '过期' : scene.text, visibleTo: i === 1 ? [stack.ids[1]] : null };
            });
        });
        const { writingContext: ctx } = await stack.run('direct', '推进', { actorId: stack.ids[0] });
        assert.equal(ctx.omitted.length, 256);
        assert.equal(ctx.truncated, true);
        assert.deepEqual(ctx.omittedSummary.budget, { world: 260, memory: 1, other: 0, total: 261 });
        assert.deepEqual(ctx.memoryStats, { included: 8, stale: 1, permissionFiltered: 1, capDropped: 1, clipped: 1 });
        assert.doesNotMatch(JSON.stringify(primary.requests.at(-1).body), /ID-\d{3}/);
        // Writing snapshots have no history. Inject duplicate and stale history at the real projection boundary.
        const { writingContext } = await import('../src/conversation/runtime/writing-context.js');
        const omitted = Array.from({ length: 260 }, (_, i) => ({ id: 'world:' + i, reason: 'budget' }));
        omitted.push(omitted[0], { id: 'writing:memory:1', reason: 'duplicate-source' }, { id: 'world:stale', reason: 'stale-source' });
        const view = writingContext({ omitted, messages: [], budget: ctx.budget }, 'direct', [], {});
        assert.deepEqual(view.omittedSummary, { budget: { world: 260, memory: 0, other: 0, total: 260 },
            nonBudget: { duplicateSource: 1, staleSource: 1, other: 0 }, totalUnique: 262 });
    });

    test('双端口分流全部十类任务和真实 repair 首审、返修、复检', async () => {
        const stack = await createStack(server, opts);
        const aux = await connection(server.client, { ...opts, model: 'stub-assistant', baseUrl: assistant.baseUrl });
        const { settings } = await stack.save(w => { w.tiers = { assistantConnectionId: aux.id, overrides: {} }; });
        const main = ['direct', 'compose', 'revise', 'polish', 'rewrite'];
        async function generate({ kind, content, connectionId }) {
            primary.clearRequests();
            assistant.clearRequests();
            const t = await stack.run(kind, content, { connectionId });
            const expected = main.includes(kind) ? primary : assistant;
            const requests = [...primary.requests, ...assistant.requests];
            assert.equal(requests.length, 1);
            assert.equal(requests[0].port, expected.port, kind);
            assert.equal(requests[0].body.model, expected === primary ? 'stub-primary' : 'stub-assistant', kind);
            return t.content;
        }
        for (const kind of [...main, 'plan', 'review', 'extract', 'research', 'summarize']) await generate({ kind, content: '分流核验' });
        assistant.enqueueMany(['{"status":"fail","issues":[{"quote":"晴","evidence":"正在下雨","suggestion":"改为雨"}]}', '{"status":"pass","issues":[]}']);
        primary.enqueue('{"replacement":"雨"}');
        const stages = [];
        const result = await runWorkflowStep({ draft: { ...settings, title: '分流' }, text: '晴天。',
            step: { id: 'fix', kind: 'repair', enabled: true, instructions: '', connectionId: '' },
            generate: spec => { stages.push(spec.kind); return generate(spec); } });
        assert.equal(result.text, '雨天。');
        assert.deepEqual(stages, ['review', 'revise', 'review']);
    });

    test('严格 plan 只发送公开投影，包含作者简述、未公开真名、私密记忆、角色卡和普通世界书的反例', async () => {
        const book = constantBook();
        book.entries[0].content = bookMarker;
        const stack = await createStack(server, { ...opts, book, brief: authorOnly, title: authorOnly, texts: ['前场', '藏在袖中的密函'] });
        const { settings: { writing: work } } = await stack.save(w => {
            w.research = strictResearch(stack.ids);
            w.scenes[0].memory = { sourceText: '前场', text: '私密记忆', visibleTo: [stack.ids[0]] };
            w.scenes[1].publicProjections = [{ actorId: stack.ids[0], text: '藏在袖中的密函', publicText: '来客抬手' }];
        });
        const prompt = planContent({ work: { ...work, title: authorOnly }, scene: work.scenes[1], characters: stack.characters, cast: stack.ids,
            steps: [{ actorId: stack.ids[0], label: '林舟', text: '私密独白', publicText: '雨声渐响' }], remaining: 2 });
        const rules = isolationRules();
        rules.required.push('来客抬手', '雨声渐响');
        rules.forbidden.push('私密记忆', '藏在袖中的密函', '私密独白');
        primary.clearRequests();
        const t = await stack.run('plan', prompt);
        assert.equal(t.writingContext.memoryStats.permissionFiltered, 1);
        assert.equal(primary.requests.length, 1);
        assert.ok(auditPayload(primary.requests[0].body, rules).ok);
    });

    async function fresh() {
        primary.clearQueue();
        primary.clearRequests();
        return createStack(server, { ...opts, actors: 1 });
    }
    async function events(stack, id) {
        const rows = await server.client.eventsUntil(stack.url + '/events', e => e.turnId === id && /^turn\.(completed|failed|stopped)$/.test(e.type));
        return rows.filter(e => e.turnId === id);
    }
    for (const status of [429, 502]) test(status + ' 退避后成功，只落一次产物', async () => {
        const stack = await fresh();
        primary.enqueueMany([{ mode: 'http-error', status, retryAfter: 1 }, '唯一产物']);
        const { turnId } = await stack.start('direct', '继续');
        const waiting = await stack.poll(turnId, t => t.progress?.stage === 'waiting_retry', 5000);
        assert.equal(waiting.progress.retryDelayMs, 1000);
        assert.equal(waiting.progress.maxAttempts, 3);
        const t = await stack.poll(turnId);
        assert.equal(t.content, '唯一产物');
        assert.equal(t.status, 'completed');
        assert.equal(primary.requests.length, 2);
        assert.ok(Date.parse(primary.requests[1].at) - Date.parse(primary.requests[0].at) >= 990);
        const rows = await events(stack, turnId);
        const retries = rows.filter(e => e.type === 'turn.stage' && e.payload.stage === 'waiting_retry');
        assert.equal(retries.length, 1);
        assert.equal(retries[0].payload.status, status);
        assert.equal(retries[0].payload.attempt, 1);
        assert.equal(t.progress.attempt, 2);
        assert.deepEqual((await server.client.apiFetch(stack.url + '/writing-contexts')).items.map(i => i.turnId), [turnId]);
    });

    for (const status of [401, 403, 502]) test('鉴权失败 ' + status + ' 不重试', async () => {
        const stack = await fresh();
        primary.enqueue({ mode: 'http-error', status, message: 'Unauthorized', errorCode: 'invalid_api_key' });
        const t = await stack.poll((await stack.start('direct', '核查')).turnId);
        assert.equal(t.status, 'failed');
        assert.equal(t.error.code, 'provider-auth-error');
        assert.equal(primary.requests.length, 1);
    });

    test('推理增量后断流不重试，无输出连续失败在第三次耗尽', async () => {
        const stack = await fresh();
        primary.enqueue({ mode: 'reasoning-drop' });
        const dropped = await stack.poll((await stack.start('direct', '继续')).turnId);
        assert.equal(dropped.status, 'failed');
        assert.equal(primary.requests.length, 1);
        const droppedEvents = await events(stack, dropped.id);
        assert.ok(droppedEvents.some(e => e.type === 'turn.stage' && e.payload?.stage === 'reasoning'));
        assert.equal(droppedEvents.some(e => e.type === 'reasoning.delta'), false);
        primary.clearRequests();
        primary.enqueueMany(Array(3).fill({ mode: 'http-error', status: 502, retryAfter: 0 }));
        const failed = await stack.poll((await stack.start('direct', '继续')).turnId);
        assert.equal(failed.status, 'failed');
        assert.equal(primary.requests.length, 3);
        assert.equal((await events(stack, failed.id)).filter(e => e.payload.stage === 'waiting_retry').length, 2);
    });

    for (const phase of ['before', 'backoff', 'finish']) test('取消时序 ' + phase + ' 仅一个终态且可立即重开', async () => {
        const stack = await fresh();
        const ended = Promise.withResolvers();
        primary.enqueue(phase === 'before' ? { mode: 'delay', delayMs: 30000 } : phase === 'backoff'
            ? { mode: 'http-error', status: 429, retryAfter: 120 } : { mode: 'normal-sse', content: '末包', onFinish: ended.resolve });
        const { turnId } = await stack.start('direct', '继续');
        if (phase === 'finish') {
            const deadline = setTimeout(() => ended.reject(new Error('Missing final frame')), 5000);
            try { await ended.promise; } finally { clearTimeout(deadline); }
        }
        else await stack.poll(turnId, t => phase === 'before' ? primary.requests.length > 0 : t.progress?.stage === 'waiting_retry', 5000);
        await stack.stop(turnId);
        const terminal = await stack.poll(turnId, t => ['completed', 'stopped'].includes(t.status), 3000);
        if (phase !== 'finish') assert.equal(terminal.status, 'stopped');
        if (terminal.status === 'completed') assert.equal(terminal.content, '末包');
        assert.equal(primary.requests.length, 1);
        const next = await stack.run('direct', '重开');
        assert.equal(primary.requests.length, 2);
        if (phase === 'before') assert.equal(primary.requests[0].aborted, true);
        assert.equal((await stack.stop(turnId)).status, terminal.status);
        const rows = await events(stack, next.id);
        assert.equal(rows.at(-1).type, 'turn.completed');
        const history = await server.client.eventsUntil(stack.url + '/events', e => e.turnId === next.id && e.type === 'turn.completed');
        assert.equal(history.filter(e => e.turnId === turnId && /^turn\.(completed|failed|stopped)$/.test(e.type)).length, 1);
    });

    test('旧修订冲突和有字、空字 length 均不能续步或改动旧稿', async () => {
        const stack = await fresh();
        const rev = stack.initial.conversation.contentRevision;
        await stack.save(w => { w.brief = '改动'; });
        await assert.rejects(stack.start('direct', '旧稿', {}, rev), e => e.status === 409);
        for (const content of ['半句', '']) {
            primary.enqueue({ mode: 'length-truncated', content });
            const t = await stack.poll((await stack.start('direct', '继续')).turnId);
            assert.equal(t.finishReason, 'length');
            assert.equal(t.status, content ? 'completed' : 'failed');
            if (content) assert.equal(t.content, content);
            else assert.equal(t.error.code, 'writing-truncated');
            await assert.rejects(stack.start('direct', '继承', { previousTurnId: t.id }), e => e.status === 409);
            assert.equal((await stack.snapshot()).conversation.settings.writing.scenes[0].text, '夜雨未歇。');
        }
        assert.equal(primary.requests.length, 2);
    });

    test('受控时钟推进超过退避上限后不再派发', async t => {
        const { createPiExecutor } = await import('../src/conversation/executors/pi/index.js');
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const controller = new AbortController();
        let attempts = 0;
        const executor = createPiExecutor({ fetch: async () => {
            attempts++;
            return Response.json({ error: { message: 'slow' } }, { status: 429, headers: { 'retry-after': '600' } });
        } });
        let delay;
        const task = executor.runTurn({ connection: { ...opts, ...budget, executor: 'pi', provider: 'openai-compatible', type: 'chat' },
            signal: controller.signal, requestPlan: { type: 'auxiliary', messages: [{ role: 'user', content: '继续' }] },
            onEvent(event) {
                if (event.stage === 'waiting_retry') {
                    delay = event.retryDelayMs;
                    setImmediate(() => controller.abort());
                }
            } });
        await assert.rejects(task);
        assert.ok(delay > 0 && delay <= 10000);
        t.mock.timers.tick(601000);
        assert.equal(attempts, 1);
    });

    describe('M1 + M2 · 真实栈回归验收 (双 HTTP Stub + 真实 SSE)', () => {
        test('M1 真实栈：删主连接后合法显式覆盖命中有且仅一次辅助 Stub，失效/错类型/版本漂移/删世界书均不触网且主连接绑定不变', async () => {
            primary.clearQueue();
            primary.clearRequests();
            assistant.clearQueue();
            assistant.clearRequests();

            const book = constantBook(1, 200);
            const stack = await createStack(server, { ...opts, actors: 1, book });
            const aux = await connection(server.client, { ...opts, model: 'stub-assistant', baseUrl: assistant.baseUrl });
            const deadAux = await connection(server.client, { ...opts, model: 'stub-dead', baseUrl: assistant.baseUrl });

            // Delete primary connection and deadAux connection via real HTTP DELETE /resources/:id.
            const delPrimary = await server.client.request('DELETE', `${AGENT_API}/resources/${stack.primary.id}`, {
                body: { schemaVersion: SCHEMA_VERSION, expectedRevision: stack.primary.revision },
            });
            assert.equal(delPrimary.status, 200, `Delete primary failed: ${delPrimary.text}`);
            const delDead = await server.client.request('DELETE', `${AGENT_API}/resources/${deadAux.id}`, {
                body: { schemaVersion: SCHEMA_VERSION, expectedRevision: deadAux.revision },
            });
            assert.equal(delDead.status, 200, `Delete deadAux failed: ${delDead.text}`);

            // 1. Deleted primary + valid explicit override -> hits assistant stub exactly once, primary stub 0 times.
            assistant.enqueue({ mode: 'normal-sse', content: '显式覆盖连接真实出站成功。' });
            const okTurn = await stack.run('direct', '验证显式覆盖出站', {
                connectionId: aux.id,
                connectionRevision: aux.revision,
            });
            assert.equal(okTurn.content, '显式覆盖连接真实出站成功。');
            assert.equal(assistant.requests.length, 1);
            assert.equal(primary.requests.length, 0);

            // Persistent primary binding remains untouched and redacted/missing in snapshot.
            const snapAfterOk = await stack.snapshot();
            assert.equal(snapAfterOk.conversation.settings.connectionId, stack.primary.id);
            assert.equal(snapAfterOk.resources.find(r => r.id === stack.primary.id)?.missing, true);

            // 2. Deleted primary + no override / deleted override / wrong-kind (character) / revision-drifted -> hit neither stub!
            primary.clearRequests();
            assistant.clearRequests();
            const rev = snapAfterOk.conversation.contentRevision;
            const sceneId = snapAfterOk.conversation.settings.writing.activeSceneId;

            const noOverride = await server.client.post(`${stack.url}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '无覆盖应拒绝',
                writingTask: { kind: 'direct', sceneId },
            });
            assert.equal(noOverride.status, 422);
            assert.equal(noOverride.data?.error?.code, 'unsupported-connection');

            const deadOverride = await server.client.post(`${stack.url}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '已删覆盖应拒绝',
                writingTask: { kind: 'direct', sceneId, connectionId: deadAux.id },
            });
            assert.equal(deadOverride.status, 422);
            assert.equal(deadOverride.data?.error?.code, 'unsupported-connection');

            const wrongKind = await server.client.post(`${stack.url}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '错误类型应拒绝',
                writingTask: { kind: 'direct', sceneId, connectionId: stack.ids[0] },
            });
            assert.equal(wrongKind.status, 422);
            assert.equal(wrongKind.data?.error?.code, 'unsupported-connection');

            // Drift aux revision from 1 -> 2, then submit with stale connectionRevision: 1 -> 409 revision-conflict.
            const patchedAux = await server.client.patch(`${AGENT_API}/resources/${aux.id}`, {
                schemaVersion: SCHEMA_VERSION,
                expectedRevision: aux.revision,
                name: 'stub-assistant-v2',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-assistant',
                    baseUrl: assistant.baseUrl,
                    ...budget,
                    maxRetries: 2,
                },
            });
            assert.equal(patchedAux.status, 200, `Patch aux failed: ${patchedAux.text}`);
            assert.equal(patchedAux.data.revision, 2);

            const drifted = await server.client.post(`${stack.url}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '旧版本覆盖应拒绝',
                writingTask: { kind: 'direct', sceneId, connectionId: aux.id, connectionRevision: 1 },
            });
            assert.equal(drifted.status, 409);
            assert.equal(drifted.data?.error?.code, 'revision-conflict');

            // 3. Delete bound worldbook -> valid explicit override MUST STILL fail (strict not disabled) and hit neither stub.
            const bookId = snapAfterOk.conversation.settings.worldbookIds[0];
            const bookResource = snapAfterOk.resources.find(r => r.id === bookId);
            const delBook = await server.client.request('DELETE', `${AGENT_API}/resources/${bookId}`, {
                body: { schemaVersion: SCHEMA_VERSION, expectedRevision: bookResource.revision },
            });
            assert.equal(delBook.status, 200, `Delete worldbook failed: ${delBook.text}`);

            const missingBook = await server.client.post(`${stack.url}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: rev,
                content: '缺世界书仍须严格拒绝',
                writingTask: { kind: 'direct', sceneId, connectionId: aux.id, connectionRevision: 2 },
            });
            assert.ok([404, 422].includes(missingBook.status), `Expected 404/422 on deleted worldbook, got ${missingBook.status}: ${missingBook.text}`);

            assert.equal(primary.requests.length, 0);
            assert.equal(assistant.requests.length, 0);
            const snapEnd = await stack.snapshot();
            assert.equal(snapEnd.conversation.settings.connectionId, stack.primary.id);
        });

        test('M2 真实栈：polish 在真实 SSE length 截断（有正文与空正文）下按区分提示中止且不触发复检', async t => {
            primary.clearQueue();
            primary.clearRequests();
            const stack = await createStack(server, { ...opts, actors: 1, texts: ['雨敲着窗。林舟抬头看着柜台上的旧底片。'] });
            const workId = stack.initial.conversation.id;

            const previousWindow = globalThis.window;
            globalThis.window = { confirm: () => true };
            t.after(() => {
                if (previousWindow === undefined) delete globalThis.window;
                else globalThis.window = previousWindow;
            });

            const actions = createWritingActions({ apiFetch: (url, init) => server.client.apiFetch(url, init) });
            const work = await actions.open(workId);
            work.writing.review = newReviewSettings();
            const liveConnections = await actions.connections();

            const controls = new Map();
            const find = selector => {
                if (!controls.has(selector)) {
                    controls.set(selector, {
                        value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, inert: false,
                        dataset: {}, classList: { toggle() {} }, setAttribute() {},
                    });
                }
                return controls.get(selector);
            };
            const view = { draft: work, connections: liveConnections, busy: '', dirty: false, conflict: false };
            const progress = writingProgress({ find, view, api: actions });
            t.after(() => progress.reset());
            const page = createReview({
                find,
                view,
                api: { createTask: progress.createTask },
                locked: () => '',
                changed() {},
                stateChanged: () => page.refresh(),
                replaceText: value => { work.writing.scenes[0].text = value; },
            });
            page.setWork(work);

            // Case 1: polish truncated with recoverable prose text via real SSE stub
            const partialText = '夜雨轻叩窗棂，林舟缓缓抬眸望向柜台上的旧底片，';
            primary.enqueue({ mode: 'length-truncated', content: partialText });
            await page.handleAction('polish', { dataset: {} });

            assert.equal(primary.requests.length, 1, 'Truncated polish must stop before post-polish review recheck');
            assert.ok(find('[data-review="error"]').innerHTML.includes(PROSE_TRUNCATION_WARNING), `Got: ${find('[data-review="error"]').innerHTML}`);
            assert.equal(find('[data-writing-fragment]').hidden, false);
            assert.equal(find('[data-writing-recovery]').textContent, partialText);
            assert.equal(work.writing.scenes[0].text, '雨敲着窗。林舟抬头看着柜台上的旧底片。');

            // Case 2: polish truncated with empty visible text via real SSE stub
            primary.clearRequests();
            primary.enqueue({ mode: 'length-truncated', content: '' });
            await page.handleAction('polish', { dataset: {} });

            assert.equal(primary.requests.length, 1, 'Empty truncated polish must stop before post-polish review recheck');
            const emptyError = find('[data-review="error"]').innerHTML;
            assert.ok(emptyError.includes('达到输出上限，润色输出被截断且没有可恢复的文字。'), `Got: ${emptyError}`);
            assert.equal(emptyError.includes(PROSE_TRUNCATION_WARNING), false);
            assert.equal(find('[data-writing-fragment]').hidden, true);
            assert.equal(work.writing.scenes[0].text, '雨敲着窗。林舟抬头看着柜台上的旧底片。');
        });
    });
});
