import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { startIsolatedServer } from './helpers/isolated-server.mjs';
import { startOpenAiStubServer } from './helpers/openai-stub-server.mjs';
import { auditContextIsolation } from './helpers/eval-scorers.mjs';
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
const EXPECT_WORKER_AB = process.env.EXPECT_WORKER_AB === '1';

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
            assert.ok(finished.reasoning.includes('林舟'), 'Expected streamed reasoning_content');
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
            if (EXPECT_WORKER_AB) {
                assert.equal(lenTurn.finishReason, 'length', 'Post-merge: turn must preserve finishReason=length');
            } else if (lenTurn.finishReason !== undefined) {
                assert.equal(lenTurn.finishReason, 'length');
            }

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

            // 3. HTTP 429 followed by success: pre-merge fails cleanly without locking conversation; post-merge retries and completes!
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
            if (EXPECT_WORKER_AB) {
                assert.equal(retryTurn.status, 'completed', 'Post-merge: 429 must auto-retry and succeed');
                assert.ok(stub.requests.length >= 2, 'Post-merge: expected >=2 wire requests on 429 retry');
            } else {
                assert.ok(['completed', 'failed'].includes(retryTurn.status));
                if (retryTurn.status === 'failed') {
                    assert.ok(retryTurn.error?.code, 'Failed 429 turn must report structured error code');
                    // Consume the queued fallback via a fresh turn to prove no conversation lock/deadlock.
                    const recoveryRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                        schemaVersion: SCHEMA_VERSION,
                        type: 'auxiliary',
                        clientRequestId: randomUUID(),
                        expectedContentRevision: rev,
                        content: '429 后新回合恢复。',
                        writingTask: { kind: 'direct', sceneId },
                    });
                    assert.equal(recoveryRes.status, 202);
                    const recoveryTurn = await pollTurn(server.client, recoveryRes.data.turnId);
                    assert.equal(recoveryTurn.status, 'completed');
                    assert.ok(recoveryTurn.content.includes('重试后成功续写'));
                }
            }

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
            assert.equal(bundle.writing.review.models.review, '');
            assert.equal(bundle.writing.review.models.revise, '');
            assert.equal(bundle.writing.timeline.branches[0].data.review.models.review, '');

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
            polluted.writing.review.models.review = stubConnectionId;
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
