import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { write as writeCard } from '../src/character-card-parser.js';
import { buildPlaceholderAvatarPng } from '../src/conversation/workspace/bridge.js';
import { DEFAULT_TASTE_PROFILE } from '../public/shared/conversation/writing-taste.js';
import { starterResourceRevisions } from '../public/shared/conversation/schemas/index.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';
import { startOpenAiStubServer } from './helpers/openai-stub-server.mjs';

const AGENT_API = '/api/conversation/v1';
const SCHEMA_VERSION = 1;

const SECRET_API_KEY = 'sk-wave4c-secret-sentinel-777888999';
const TASTE_SENTINEL = 'TASTE_SENTINEL_WAVE4C_4444';
const WB_SENTINEL = 'WB_SENTINEL_WAVE4C_9001';
const SIDE_BRANCH_SENTINEL = 'SIDE_BRANCH_SENTINEL_WAVE4C_9002';
const FACT_PUB_SENTINEL = 'FACT_PUB_SENTINEL_WAVE4C_1001';
const FACT_PRIV_SENTINEL = 'FACT_PRIV_SENTINEL_WAVE4C_1002';
const MEM_SENTINEL = 'MEM_SENTINEL_WAVE4C_2001';
const PROGRESS_SENTINEL = 'PROGRESS_SENTINEL_WAVE4C_2002';
const VOICE_ANCHOR_SENTINEL = 'VOICE_ANCHOR_SENTINEL_WAVE4C_3001';
const VOICE_QUIRK_SENTINEL = 'VOICE_QUIRK_SENTINEL_WAVE4C_3002';
const SCENE2_SENTINEL = 'SCENE2_SENTINEL_WAVE4C_5001';
const MES_EXAMPLE_SENTINEL = 'MES_EXAMPLE_SENTINEL_WAVE4C_6001';
const FIRST_MES_SENTINEL = 'FIRST_MES_SENTINEL_WAVE4C_6002';
const FAKE_QUOTE_SENTINEL = 'FAKE_QUOTE_SENTINEL_WAVE4C_9999';
const TRUNCATED_SENTINEL = 'TRUNCATED_UNVERIFIED_SENTINEL_8888';

function makeCharacterPng(name, { description, personality, scenario = '', first_mes = '', mes_example = '' }) {
    const basePng = buildPlaceholderAvatarPng();
    const cardJson = JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name,
            description,
            personality,
            scenario,
            first_mes,
            mes_example,
            creator_notes: '',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: [],
            creator: 'wave4c-l1',
            character_version: '1.0',
            extensions: {},
        },
    });
    return writeCard(basePng, cardJson);
}

async function importCharacterPng(client, filename, buffer) {
    const form = new FormData();
    form.set('avatar', new File([buffer], filename, { type: 'image/png' }));
    form.set('file_type', 'png');
    const res = await client.postMultipart('/api/characters/import', form);
    assert.equal(res.status, 200, `importCharacterPng(${filename}) HTTP ${res.status}: ${res.text}`);
    return `${res.data.file_name}.png`;
}

async function importWorldbookJson(client, name, worldbookObj) {
    const form = new FormData();
    form.set('avatar', new File([JSON.stringify(worldbookObj)], `${name}.json`, { type: 'application/json' }));
    form.set('overwrite', 'true');
    const res = await client.postMultipart('/api/worldinfo/import', form);
    assert.equal(res.status, 200, `importWorldbookJson(${name}) HTTP ${res.status}: ${res.text}`);
    return res.data.name;
}

async function pollTurn(client, turnId, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await client.get(`${AGENT_API}/turns/${encodeURIComponent(turnId)}`);
        assert.equal(res.status, 200, `GET /turns/${turnId} failed: ${res.text}`);
        if (['completed', 'failed', 'stopped', 'interrupted'].includes(res.data?.status)) {
            return res.data;
        }
        await new Promise(resolve => setTimeout(resolve, 60));
    }
    throw new Error(`Turn ${turnId} did not reach terminal state within ${timeoutMs}ms`);
}

function wireTextOf(reqRecord) {
    return JSON.stringify(reqRecord?.body?.messages ?? reqRecord?.body ?? '');
}

async function scanDirForSecret(dirPath, secret) {
    const hits = [];
    async function walk(current) {
        let entries;
        try {
            entries = await fs.readdir(current, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile()) {
                if (full.endsWith('.sqlite') || full.endsWith('.sqlite-wal') || full.endsWith('.sqlite-shm') || full.endsWith('.db')) {
                    continue;
                }
                try {
                    const buf = await fs.readFile(full);
                    if (buf.includes(Buffer.from(secret, 'utf8'))) hits.push(full);
                } catch {
                    // Ignore transient files.
                }
            }
        }
    }
    await walk(dirPath);
    return hits;
}

describe('Wave 4C L1 Real-Stack Integration Suite (Zero External Network)', () => {
    let server;
    let stub;
    let stub2;
    let aliceAvatar;
    let bobAvatar;
    let bookName;
    let stubConnectionId;
    let stubConnectionRev;
    let workId;
    let actorAId;
    let actorBId;
    let scene1Id;
    let scene2Id;
    let currentRevision;
    let collectedAuditPayloads = [];
    let collectedExportJson = '';

    const scene1Text = '雨夜码头雾气沉重，旧照相馆的门半掩着。';
    const scene2Text = `${SCENE2_SENTINEL} 暗房红灯亮起，木匣里躺着一卷未冲洗的胶片。`;

    async function saveWriting(nextWriting, expectedRevision = currentRevision, title = 'Wave4C 隔离测试作品') {
        const res = await server.client.post(`${AGENT_API}/conversations/${workId}/commands`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'conversation.configure',
            expectedContentRevision: expectedRevision,
            title,
            settings: { writing: nextWriting },
        });
        if (res.status === 200) {
            currentRevision = res.data.conversation.contentRevision;
        }
        return res;
    }

    async function getWritingSnapshot() {
        const res = await server.client.get(`${AGENT_API}/conversations/${workId}`);
        assert.equal(res.status, 200, `GET conversation failed: ${res.text}`);
        currentRevision = res.data.conversation.contentRevision;
        return res.data;
    }

    async function setActiveScene(targetSceneId, patchFn = undefined) {
        const snap = await getWritingSnapshot();
        const next = structuredClone(snap.conversation.settings.writing);
        next.activeSceneId = targetSceneId;
        patchFn?.(next);
        const res = await saveWriting(next);
        assert.equal(res.status, 200, `setActiveScene failed: ${res.text}`);
        return res.data.conversation.settings.writing;
    }

    async function getStarterResourceRevisions() {
        const snap = await getWritingSnapshot();
        return starterResourceRevisions(snap.conversation.settings, snap.resources);
    }

    async function runTurn({
        kind,
        sceneId,
        actorId = undefined,
        taste = undefined,
        connectionId = undefined,
        connectionRevision = undefined,
        resourceRevisions = undefined,
        content = `执行 ${kind} 任务。`,
        scenario = { mode: 'normal-sse', content: '确定性输出。' },
    }) {
        const resolvedRevs = kind === 'starter'
            ? (resourceRevisions !== undefined ? resourceRevisions : await getStarterResourceRevisions())
            : resourceRevisions;
        stub.clearQueue();
        stub.clearRequests();
        stub.enqueue(scenario);
        const writingTask = {
            kind,
            sceneId,
            ...(actorId !== undefined ? { actorId } : {}),
            ...(taste !== undefined ? { taste } : {}),
            ...(connectionId !== undefined ? { connectionId } : {}),
            ...(connectionRevision !== undefined ? { connectionRevision } : {}),
            ...(resolvedRevs !== undefined ? { resourceRevisions: resolvedRevs } : {}),
        };
        const startRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: currentRevision,
            content,
            writingTask,
        });
        assert.equal(startRes.status, 202, `Start turn(${kind}) failed: HTTP ${startRes.status} ${startRes.text}`);
        const finished = await pollTurn(server.client, startRes.data.turnId);
        if (finished.writingContext) collectedAuditPayloads.push(JSON.stringify(finished.writingContext));
        return {
            turn: finished,
            wireReq: stub.requests[0],
            wireText: stub.requests[0] ? wireTextOf(stub.requests[0]) : '',
            requestCount: stub.requests.length,
        };
    }

    before(async () => {
        stub = await startOpenAiStubServer({ models: ['stub-gpt'] });
        stub2 = await startOpenAiStubServer({ models: ['stub-gpt'] });
        server = await startIsolatedServer();

        aliceAvatar = await importCharacterPng(server.client, 'linzhou-w4c.png', makeCharacterPng('林舟', {
            description: '{{char}}常年守着旧照相馆暗房，\n   袖口总沾着淡淡显影液味。描述尾',
            personality: '性格头：话少警惕，遇到可疑来客总先问「存根日期可还记得？」。',
            scenario: '雨夜十点的霞飞路照相馆柜台。',
            first_mes: `${FIRST_MES_SENTINEL} 你来取底片？`,
            mes_example: `{{char}}: ${MES_EXAMPLE_SENTINEL} 绝不该外泄的台词示例`,
        }));
        bobAvatar = await importCharacterPng(server.client, 'shenyao-w4c.png', makeCharacterPng('沈遥', {
            description: '{{char}}撑着黑油纸伞，衣领扣得一丝不苟。',
            personality: '温言试探，善于观察细节与停顿。',
            scenario: '袖中夹着一张编号模糊的旧收据。',
            first_mes: `${FIRST_MES_SENTINEL} 掌柜还没打烊。`,
            mes_example: `{{char}}: ${MES_EXAMPLE_SENTINEL} 另一段示例台词`,
        }));
        bookName = await importWorldbookJson(server.client, '波次四C世界书', {
            entries: {
                0: {
                    uid: 0,
                    key: ['照相馆', '暗房'],
                    keysecondary: [],
                    comment: 'W4CWorldbook',
                    content: `${WB_SENTINEL} 霞飞路底片档案库秘录。`,
                    constant: true,
                    selective: false,
                    order: 100,
                    position: 0,
                    disable: false,
                },
            },
        });

        const connRes = await server.client.post(`${AGENT_API}/resources`, {
            schemaVersion: SCHEMA_VERSION,
            kind: 'connection',
            name: 'Wave4C L1 Stub Connection',
            data: {
                provider: 'openai-compatible',
                executor: 'pi',
                type: 'chat',
                model: 'stub-gpt',
                baseUrl: stub.baseUrl,
                apiKey: SECRET_API_KEY,
                contextWindow: 32768,
                inputLimit: 32768,
                outputLimit: 4096,
                maxOutputTokens: 1024,
                workingBudget: 24000,
            },
        });
        assert.equal(connRes.status, 201, `Create connection failed: ${connRes.text}`);
        assert.equal(connRes.text.includes(SECRET_API_KEY), false);
        stubConnectionId = connRes.data.id;
        stubConnectionRev = connRes.data.revision;

        stub.clearRequests();
        stub2.clearRequests();
        scene1Id = `scene-${randomUUID().slice(0, 8)}`;
        scene2Id = `scene-${randomUUID().slice(0, 8)}`;
        const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
            schemaVersion: SCHEMA_VERSION,
            title: 'Wave4C 隔离测试作品',
            characterIds: [aliceAvatar, bobAvatar],
            worldbookIds: [bookName],
            connectionId: stubConnectionId,
            writing: {
                kind: 'original',
                brief: '作者总纲：雨夜照相馆的交锋。',
                scenes: [
                    { id: scene1Id, title: '第一场·雨夜来客', text: scene1Text },
                    { id: scene2Id, title: '第二场·暗房查档', text: scene2Text },
                ],
                activeSceneId: scene1Id,
            },
        });
        assert.equal(createRes.status, 201, `Create work failed: ${createRes.text}`);
        workId = createRes.data.conversationId;

        const snap = await getWritingSnapshot();
        const group = snap.resources.find(r => r.kind === 'group');
        [actorAId, actorBId] = group.data.members;

        const baseWriting = structuredClone(snap.conversation.settings.writing);
        const nowIso = new Date().toISOString();
        baseWriting.scenes[0].memory = { text: MEM_SENTINEL, sourceText: scene1Text, visibleTo: null };
        baseWriting.scenes[0].progress = { rotation: 1, location: PROGRESS_SENTINEL, relationships: '试探', notes: '密档' };
        baseWriting.research = {
            strict: false,
            publicBrief: '公开背景：雨夜霞飞路。',
            aliases: [
                { actorId: actorAId, label: '掌柜别名' },
                { actorId: actorBId, label: '来客别名' },
            ],
            facts: [
                {
                    id: 'fact-pub', kind: 'canon', category: 'location',
                    text: `${FACT_PUB_SENTINEL} 照相馆十点后锁门。`,
                    source: '公开', quote: '', url: '', at: nowIso, fromSceneId: scene1Id, visibleTo: null, overrides: '',
                },
                {
                    id: 'fact-priv', kind: 'canon', category: 'secret',
                    text: `${FACT_PRIV_SENTINEL} 沈遥实为暗访记者。`,
                    source: '密档', quote: '', url: '', at: nowIso, fromSceneId: scene1Id, visibleTo: [actorBId], overrides: '',
                },
            ],
        };
        baseWriting.voice = {
            anchor: { text: `${VOICE_ANCHOR_SENTINEL} 句式短促克制。`, public: true },
            quirks: [{ actorId: actorAId, text: `${VOICE_QUIRK_SENTINEL} 习惯先沉默半拍。` }],
            allow: ['罢了'],
        };
        baseWriting.taste = {
            enabled: true,
            text: `${TASTE_SENTINEL}\n${DEFAULT_TASTE_PROFILE.slice(0, 600)}`,
        };
        baseWriting.timeline = {
            id: 'main',
            name: '主线',
            branches: [{
                id: 'side-1',
                name: '旁支线',
                at: nowIso,
                data: {
                    kind: baseWriting.kind,
                    brief: `${SIDE_BRANCH_SENTINEL} 旁支总纲`,
                    scenes: [{ id: scene1Id, title: '旁支场', text: `${SIDE_BRANCH_SENTINEL} 旁支正文` }],
                    activeSceneId: scene1Id,
                },
            }],
            checkpoints: [],
        };

        // Save, edit, toggle taste, read snapshot, export & preview import -> MUST trigger 0 model calls!
        assert.equal((await saveWriting(baseWriting)).status, 200);
        baseWriting.taste.enabled = false;
        assert.equal((await saveWriting(baseWriting)).status, 200);
        baseWriting.taste.enabled = true;
        assert.equal((await saveWriting(baseWriting)).status, 200);
        await getWritingSnapshot();
        const expRes = await server.client.post(`${AGENT_API}/workspace/writing/export`, {
            schemaVersion: SCHEMA_VERSION,
            conversationId: workId,
            expectedContentRevision: currentRevision,
        });
        assert.equal(expRes.status, 200);
        collectedExportJson = expRes.text;
        const impPreview = await server.client.post(`${AGENT_API}/workspace/writing/import`, {
            schemaVersion: SCHEMA_VERSION,
            bundle: expRes.data,
            preview: true,
        });
        assert.equal(impPreview.status, 200);
        assert.ok(impPreview.data.notices.some(n => n.includes('已导入个人口味标尺') && n.includes('默认停用')));

        assert.equal(stub.requests.length, 0, 'Loading/editing/toggling taste and reading starter preview MUST make 0 model requests');
        assert.equal(stub2.requests.length, 0);
    });

    after(async () => {
        try {
            if (server) {
                const logs = server.getLogs();
                const allText = [logs.stdout, logs.stderr, collectedExportJson, ...collectedAuditPayloads].join('\n');
                assert.equal(allText.includes(SECRET_API_KEY), false, 'API key sentinel leaked!');
                const leaked = await scanDirForSecret(server.tmpDir, SECRET_API_KEY);
                assert.deepEqual(leaked, [], `Secret leaked into temp files: ${leaked.join(', ')}`);
            }
        } finally {
            await server?.close();
            await stub?.close();
            await stub2?.close();
        }
    });

    test('1. 全 11 类写作任务 × 非严格/严格模式哨兵隔离矩阵（taste 仅 review+taste:true；starter 零串味）', async () => {
        const validStarterJson = JSON.stringify({
            hooks: [{ angle: '悬疑', opening: '雨夜橱窗映出人影。', question: '来客为何深夜造访？' }],
            beats: ['核对底片存根'],
            quirks: [{ actorId: 'A1', rule: '暗房习惯', quote: '袖口总沾着淡淡显影液味。' }],
        });

        for (const strict of [false, true]) {
            await setActiveScene(scene2Id, w => {
                w.research.strict = strict;
                w.taste.enabled = true;
            });

            // 10 non-starter kinds without taste:true -> ZERO TASTE_SENTINEL
            for (const kind of ['direct', 'compose', 'review', 'revise', 'polish', 'rewrite', 'plan', 'extract', 'research', 'summarize']) {
                const reply = kind === 'plan'
                    ? '{"next":"人物1","action":"observe"}'
                    : kind === 'review'
                        ? '{"status":"pass","issues":[]}'
                        : '测试正文。';
                const res = await runTurn({
                    kind,
                    sceneId: scene2Id,
                    content: `执行 ${kind} (strict=${strict})`,
                    scenario: { mode: 'normal-sse', content: reply },
                });
                assert.equal(res.turn.status, 'completed', `${kind} strict=${strict} failed: ${JSON.stringify(res.turn.error)}`);
                assert.equal(res.wireText.includes(TASTE_SENTINEL), false, `${kind} (strict=${strict}) leaked taste without opt-in`);
                assert.equal(res.wireText.includes(SECRET_API_KEY), false);
            }

            // R1-17: actor-targeted tasks WITH real actorId exercise strict-POV isolation (no worldbook, no other-actor private facts, no taste)
            for (const kind of ['direct', 'compose', 'rewrite', 'review', 'revise']) {
                const reply = kind === 'review' ? '{"status":"pass","issues":[]}' : '角色视角正文。';
                const res = await runTurn({
                    kind,
                    sceneId: scene2Id,
                    actorId: actorAId,
                    content: `执行角色定向 ${kind} (strict=${strict}, actor=A)`,
                    scenario: { mode: 'normal-sse', content: reply },
                });
                assert.equal(res.turn.status, 'completed', `actor ${kind} strict=${strict} failed: ${JSON.stringify(res.turn.error)}`);
                assert.equal(res.wireText.includes(TASTE_SENTINEL), false, `actor ${kind} (strict=${strict}) leaked taste`);
                assert.equal(res.wireText.includes(SECRET_API_KEY), false);
                if (strict) {
                    assert.equal(res.wireText.includes(WB_SENTINEL), false, `actor ${kind} strict=true leaked worldbook`);
                    assert.equal(res.wireText.includes(FACT_PRIV_SENTINEL), false, `actor ${kind} strict=true leaked other actor's private fact`);
                }
            }

            // review with taste: true (narrator) -> MUST include TASTE_SENTINEL & writingContext source: 'taste'
            const reviewWithTaste = await runTurn({
                kind: 'review',
                sceneId: scene2Id,
                taste: true,
                content: `执行带口味标尺的审稿 (strict=${strict})`,
                scenario: { mode: 'normal-sse', content: '{"status":"pass","issues":[],"taste":[]}' },
            });
            assert.equal(reviewWithTaste.turn.status, 'completed');
            assert.equal(reviewWithTaste.wireText.includes(TASTE_SENTINEL), true, `review+taste:true (strict=${strict}) missing taste sentinel`);
            assert.ok(reviewWithTaste.turn.writingContext.messages.some(m => m.source === 'taste' && m.content.includes(TASTE_SENTINEL)));

            // Switch to scene1 for starter in both strict & non-strict modes
            await setActiveScene(scene1Id, w => {
                w.research.strict = strict;
                w.taste.enabled = true;
            });
            const starterRun = await runTurn({
                kind: 'starter',
                sceneId: scene1Id,
                content: '请为作品首场生成起稿卡。',
                scenario: { mode: 'normal-sse', content: validStarterJson },
            });
            assert.equal(starterRun.turn.status, 'completed', `starter (strict=${strict}) failed: ${JSON.stringify(starterRun.turn.error)}`);
            assert.equal(starterRun.wireText.includes('A1'), true);
            assert.equal(starterRun.wireText.includes('A2'), true);
            assert.equal(starterRun.wireText.includes('林舟常年守着旧照相馆暗房'), true);

            for (const forbidden of [
                TASTE_SENTINEL,
                WB_SENTINEL,
                SIDE_BRANCH_SENTINEL,
                FACT_PUB_SENTINEL,
                FACT_PRIV_SENTINEL,
                '掌柜别名',
                '来客别名',
                '公开背景：雨夜霞飞路',
                MEM_SENTINEL,
                PROGRESS_SENTINEL,
                VOICE_ANCHOR_SENTINEL,
                VOICE_QUIRK_SENTINEL,
                SCENE2_SENTINEL,
                MES_EXAMPLE_SENTINEL,
                FIRST_MES_SENTINEL,
                actorAId,
                actorBId,
                SECRET_API_KEY,
            ]) {
                assert.equal(starterRun.wireText.includes(forbidden), false, `starter (strict=${strict}) leaked: ${forbidden}`);
            }
        }
    });

    test('2. 门禁错误码：taste 参数非法 400、标尺未启用/缺失 409、starter 指定第二场 422（零上游调用）', async () => {
        await setActiveScene(scene2Id, w => { w.taste.enabled = true; });
        stub.clearRequests();

        const postTurn = writingTask => server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: currentRevision,
            content: '测试门禁。',
            writingTask,
        });

        // 400 cases
        const validStarterRevs = await getStarterResourceRevisions();
        for (const badTask of [
            { kind: 'review', sceneId: scene2Id, actorId: actorAId, taste: true },
            { kind: 'direct', sceneId: scene2Id, taste: true },
            { kind: 'rewrite', sceneId: scene2Id, taste: true },
            { kind: 'review', sceneId: scene2Id, taste: false },
            { kind: 'review', sceneId: scene2Id, resourceRevisions: validStarterRevs },
            { kind: 'starter', sceneId: scene1Id },
            { kind: 'starter', sceneId: scene1Id, taste: true, resourceRevisions: validStarterRevs },
            { kind: 'starter', sceneId: scene1Id, actorId: actorAId, resourceRevisions: validStarterRevs },
        ]) {
            const res = await postTurn(badTask);
            assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(badTask)}, got ${res.status}: ${res.text}`);
        }

        // starter targeting Scene 2 -> 422
        const scene2Starter = await postTurn({ kind: 'starter', sceneId: scene2Id, resourceRevisions: validStarterRevs });
        assert.equal(scene2Starter.status, 422, `Expected 422 for starter on Scene 2, got ${scene2Starter.status}: ${scene2Starter.text}`);

        // taste: true when taste.enabled === false -> 409
        await setActiveScene(scene2Id, w => { w.taste.enabled = false; });
        const disabledRes = await postTurn({ kind: 'review', sceneId: scene2Id, taste: true });
        assert.equal(disabledRes.status, 409, `Expected 409 for disabled taste, got ${disabledRes.status}: ${disabledRes.text}`);

        // taste: true when taste missing -> 409
        const snap = await getWritingSnapshot();
        const savedTaste = structuredClone(snap.conversation.settings.writing.taste);
        await setActiveScene(scene2Id, w => { delete w.taste; });
        const missingRes = await postTurn({ kind: 'review', sceneId: scene2Id, taste: true });
        assert.equal(missingRes.status, 409, `Expected 409 for missing taste, got ${missingRes.status}: ${missingRes.text}`);

        // Restore taste
        await setActiveScene(scene2Id, w => { w.taste = savedTaste; w.taste.enabled = true; });
        assert.equal(stub.requests.length, 0, 'All rejected requests must trigger 0 stub requests');
    });

    test('3. 低预算优先裁剪 writing:taste，出站不含标尺且 writingContext.omitted 记录 { source: "taste", reason: "budget" }', async () => {
        const snap = await getWritingSnapshot();
        const origTaste = structuredClone(snap.conversation.settings.writing.taste);
        await setActiveScene(scene2Id, w => {
            w.research.strict = true;
            w.taste = {
                enabled: true,
                text: `${TASTE_SENTINEL} ${'注重活人感与真实专业肌理，拒绝空洞套路与后期注水。'.repeat(60)}`,
            };
        });

        try {
            const tightConn = await server.client.post(`${AGENT_API}/resources`, {
                schemaVersion: SCHEMA_VERSION,
                kind: 'connection',
                name: 'Wave4C Tight Budget Conn',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-gpt',
                    baseUrl: stub.baseUrl,
                    apiKey: SECRET_API_KEY,
                    contextWindow: 8192,
                    inputLimit: 8192,
                    outputLimit: 512,
                    maxOutputTokens: 256,
                    workingBudget: 2400,
                },
            });
            assert.equal(tightConn.status, 201);

            const res = await runTurn({
                kind: 'review',
                sceneId: scene2Id,
                taste: true,
                connectionId: tightConn.data.id,
                content: '请对当前场景进行简短审稿。',
                scenario: { mode: 'normal-sse', content: '{"status":"pass","issues":[],"taste":[]}' },
            });
            assert.equal(res.turn.status, 'completed', `Tight budget review failed: ${JSON.stringify(res.turn.error)}`);
            assert.equal(res.wireText.includes(TASTE_SENTINEL), false, 'Tight budget must omit writing:taste from wire payload');
            assert.ok(
                res.turn.writingContext.omitted.some(item => item.source === 'taste' && item.reason === 'budget'),
                `Expected { source: "taste", reason: "budget" } in omitted, got: ${JSON.stringify(res.turn.writingContext.omitted)}`,
            );
            assert.ok(res.turn.writingContext.omittedSummary.budget.other >= 1);
            assert.ok(res.turn.writingContext.omittedSummary.budget.total >= 1);
        } finally {
            await setActiveScene(scene2Id, w => {
                w.research.strict = false;
                w.taste = origTaste;
            });
        }
    });

    test('4. starter Option B 混合真假引文校验：保留真引文原卡切片，伪造引文与 mes_example 零泄露到 turn/GET/SSE', async () => {
        await setActiveScene(scene1Id);

        // Capture event cursor before starting turn
        const beforeEvents = await server.client.eventsUntil(`${AGENT_API}/conversations/${workId}/events`, () => true).catch(() => []);
        const afterSeq = beforeEvents.at(-1)?.seq ?? 0;

        const mixedStarterOutput = JSON.stringify({
            hooks: [
                {
                    angle: '物件切入',
                    opening: '旧柜台上的煤油灯微微一跳，\n\t门外雨声把一张泛黄收据推到眼前。',
                    question: '这张收据背后的底片究竟拍下了什么？',
                },
                {
                    angle: '对话切入',
                    opening: '「存根日期可还记得？」林舟头也不抬地问。',
                    question: '来客能否答出正确的拍摄日期？',
                },
            ],
            beats: [
                '雨夜来客递出编号模糊的收据',
                '林舟借核对日期试探对方虚实',
                '暗房红灯下发现底片边角刻痕',
            ],
            quirks: [
                // Real quote with collapsed whitespace (card has \n   ) -> exact original slice from description
                { actorId: 'A1', rule: '暗房显影液习惯', quote: '林舟常年守着旧照相馆暗房， 袖口总沾着淡淡显影液味。' },
                // Real quote from personality
                { actorId: 'A1', rule: '核对日期口头禅', quote: '「存根日期可还记得？」' },
                // Real quote from A2 scenario
                { actorId: 'A2', rule: '关键随身物证', quote: '袖中夹着一张编号模糊的旧收据。' },
                // Fabricated fake quote -> MUST be rejected & NEVER appear anywhere
                { actorId: 'A1', rule: '编造武器', quote: `${FAKE_QUOTE_SENTINEL} 抽屉里藏着左轮手枪` },
                // Wrong actor (A1 quote attributed to A2) -> rejected
                { actorId: 'A2', rule: '错配引文', quote: '雨夜十点的霞飞路照相馆柜台。' },
                // Cross-field concatenation (description tail + personality head) -> rejected
                { actorId: 'A1', rule: '跨字段拼接', quote: '描述尾 性格头：话少警惕' },
                // Quoting mes_example -> rejected (never sent and not in fields)
                { actorId: 'A1', rule: '偷引示例台词', quote: `${MES_EXAMPLE_SENTINEL} 绝不该外泄的台词示例` },
            ],
        });

        const res = await runTurn({
            kind: 'starter',
            sceneId: scene1Id,
            content: '请结合首场与角色卡生成起稿卡。',
            scenario: {
                mode: 'think-tag-in-content',
                reasoning: `思考中也包含 ${FAKE_QUOTE_SENTINEL}`,
                content: mixedStarterOutput,
            },
        });

        assert.equal(res.requestCount, 1);
        assert.equal(res.turn.status, 'completed', `starter failed: ${JSON.stringify(res.turn.error)}`);
        assert.equal(res.wireText.includes(MES_EXAMPLE_SENTINEL), false);

        const sr = res.turn.starterResult;
        assert.ok(sr, 'Expected turn.starterResult');
        assert.equal(sr.version, 1);
        assert.equal(sr.hooks.length, 2);
        assert.equal(sr.beats.length, 3);
        assert.equal(sr.quirks.length, 3);
        assert.deepEqual(sr.rejected, { hooks: 0, beats: 0, quirks: 4 });

        assert.deepEqual(sr.quirks[0], {
            actorId: actorAId,
            rule: '暗房显影液习惯',
            quote: '林舟常年守着旧照相馆暗房，\n   袖口总沾着淡淡显影液味。',
            field: 'description',
        });
        assert.equal(sr.quirks[1].field, 'personality');
        assert.equal(sr.quirks[2].actorId, actorBId);
        assert.equal(sr.quirks[2].field, 'scenario');

        // Verify GET /turns/:id raw text & turn.content have ZERO fake/mes_example sentinels
        const rawTurnRes = await server.client.get(`${AGENT_API}/turns/${encodeURIComponent(res.turn.id)}`);
        assert.equal(rawTurnRes.status, 200);
        assert.equal(rawTurnRes.text.includes(FAKE_QUOTE_SENTINEL), false, 'GET /turns/:id leaked FAKE_QUOTE_SENTINEL');
        assert.equal(rawTurnRes.text.includes(MES_EXAMPLE_SENTINEL), false, 'GET /turns/:id leaked MES_EXAMPLE_SENTINEL');
        assert.deepEqual(JSON.parse(rawTurnRes.data.content), sr);

        // Verify SSE event stream had ZERO text.delta and ZERO fake/mes_example sentinels
        const turnEvents = await server.client.eventsUntil(
            `${AGENT_API}/conversations/${workId}/events?after=${afterSeq}`,
            event => event.turnId === res.turn.id && event.type === 'turn.completed',
        );
        const forThisTurn = turnEvents.filter(e => e.turnId === res.turn.id);
        assert.equal(forThisTurn.some(e => e.type === 'text.delta'), false, 'Option B: starter must NOT broadcast text.delta over SSE');
        const sseJson = JSON.stringify(forThisTurn);
        assert.equal(sseJson.includes(FAKE_QUOTE_SENTINEL), false, 'SSE stream leaked FAKE_QUOTE_SENTINEL');
        assert.equal(sseJson.includes(MES_EXAMPLE_SENTINEL), false, 'SSE stream leaked MES_EXAMPLE_SENTINEL');
    });

    test('5. starter 失败路径（length 截断 / 非 JSON / 中止 / 超时 / 流中途止）：仅 1 次请求、场景正文不变、全路径 SSE 与落盘零未校验文本泄露', async () => {
        await setActiveScene(scene1Id);
        const beforeText = (await getWritingSnapshot()).conversation.settings.writing.scenes[0].text;
        const MID_STREAM_SENTINEL = 'MID_STREAM_PARTIAL_UNVERIFIED_7777';

        async function getEventSeq() {
            const evs = await server.client.eventsUntil(`${AGENT_API}/conversations/${workId}/events`, () => true).catch(() => []);
            return evs.at(-1)?.seq ?? 0;
        }

        async function assertZeroSseLeak(turnId, afterSeq, terminalTypes, sentinel) {
            const events = await server.client.eventsUntil(
                `${AGENT_API}/conversations/${workId}/events?after=${afterSeq}`,
                event => event.turnId === turnId && terminalTypes.includes(event.type),
            );
            const forTurn = events.filter(e => e.turnId === turnId);
            assert.equal(forTurn.some(e => e.type === 'text.delta'), false, `SSE leaked text.delta for ${turnId}`);
            assert.equal(JSON.stringify(forTurn).includes(sentinel), false, `SSE leaked sentinel ${sentinel} for ${turnId}`);
        }

        // 5a. R1-12: finishReason: 'length' with COMPLETE syntactically valid JSON MUST STILL fail with 达到长度上限
        const seq5a = await getEventSeq();
        const truncRun = await runTurn({
            kind: 'starter',
            sceneId: scene1Id,
            content: '生成起稿卡（截断测试）',
            scenario: {
                mode: 'length-truncated',
                content: JSON.stringify({
                    hooks: [{ angle: '长度截断角', opening: `完整语法的开篇 ${TRUNCATED_SENTINEL}`, question: '为何截断？' }],
                    beats: ['节拍一'],
                    quirks: [],
                }),
            },
        });
        assert.equal(truncRun.requestCount, 1);
        assert.equal(truncRun.turn.status, 'failed');
        assert.equal(truncRun.turn.error?.code, 'starter-invalid');
        assert.match(truncRun.turn.error?.message ?? '', /达到长度上限/);
        assert.equal(truncRun.turn.content, '');
        assert.equal(truncRun.turn.starterResult, undefined);
        const truncGet = await server.client.get(`${AGENT_API}/turns/${encodeURIComponent(truncRun.turn.id)}`);
        assert.equal(truncGet.text.includes(TRUNCATED_SENTINEL), false);
        await assertZeroSseLeak(truncRun.turn.id, seq5a, ['turn.failed'], TRUNCATED_SENTINEL);

        // 5b. Non-JSON output -> failed, zero SSE/content leak
        const seq5b = await getEventSeq();
        const badJsonRun = await runTurn({
            kind: 'starter',
            sceneId: scene1Id,
            content: '生成起稿卡（非 JSON 测试）',
            scenario: {
                mode: 'normal-sse',
                content: `这不是 JSON，含未校验内容 ${TRUNCATED_SENTINEL}`,
            },
        });
        assert.equal(badJsonRun.requestCount, 1);
        assert.equal(badJsonRun.turn.status, 'failed');
        assert.equal(badJsonRun.turn.error?.code, 'starter-invalid');
        assert.equal(badJsonRun.turn.content, '');
        assert.equal(badJsonRun.turn.starterResult, undefined);
        const badJsonGet = await server.client.get(`${AGENT_API}/turns/${encodeURIComponent(badJsonRun.turn.id)}`);
        assert.equal(badJsonGet.text.includes(TRUNCATED_SENTINEL), false);
        await assertZeroSseLeak(badJsonRun.turn.id, seq5b, ['turn.failed'], TRUNCATED_SENTINEL);

        // 5c. Aborted via POST /turns/:id/stop while delayed, zero SSE/content leak
        const starterRevs5 = await getStarterResourceRevisions();
        const seq5c = await getEventSeq();
        stub.clearQueue();
        stub.clearRequests();
        stub.enqueue({ mode: 'delay', delayMs: 5000, nextMode: 'normal-sse', content: TRUNCATED_SENTINEL });
        const abortStart = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: currentRevision,
            content: '生成起稿卡（中止测试）',
            writingTask: { kind: 'starter', sceneId: scene1Id, resourceRevisions: starterRevs5 },
        });
        assert.equal(abortStart.status, 202);
        await new Promise(resolve => setTimeout(resolve, 150));
        const stopRes = await server.client.post(`${AGENT_API}/turns/${encodeURIComponent(abortStart.data.turnId)}/stop`, {
            schemaVersion: SCHEMA_VERSION,
        });
        assert.equal(stopRes.status, 200);
        const abortedTurn = await pollTurn(server.client, abortStart.data.turnId);
        assert.equal(abortedTurn.status, 'stopped');
        assert.equal(abortedTurn.content, '');
        assert.equal(abortedTurn.starterResult, undefined);
        assert.ok(stub.requests.length <= 1);
        const abortGet = await server.client.get(`${AGENT_API}/turns/${encodeURIComponent(abortedTurn.id)}`);
        assert.equal(abortGet.text.includes(TRUNCATED_SENTINEL), false);
        await assertZeroSseLeak(abortedTurn.id, seq5c, ['turn.stopped'], TRUNCATED_SENTINEL);

        // 5d. Timeout via short connection timeoutMs, zero SSE/content leak
        const seq5d = await getEventSeq();
        const shortTimeoutConn = await server.client.post(`${AGENT_API}/resources`, {
            schemaVersion: SCHEMA_VERSION,
            kind: 'connection',
            name: 'Wave4C Short Timeout Conn',
            data: {
                provider: 'openai-compatible',
                executor: 'pi',
                type: 'chat',
                model: 'stub-gpt',
                baseUrl: stub.baseUrl,
                apiKey: SECRET_API_KEY,
                contextWindow: 16384,
                inputLimit: 16384,
                outputLimit: 2048,
                maxOutputTokens: 512,
                workingBudget: 12000,
                timeoutMs: 400,
                maxRetries: 0,
            },
        });
        assert.equal(shortTimeoutConn.status, 201);
        const timeoutRun = await runTurn({
            kind: 'starter',
            sceneId: scene1Id,
            connectionId: shortTimeoutConn.data.id,
            content: '生成起稿卡（超时测试）',
            scenario: { mode: 'delay', delayMs: 3000, nextMode: 'normal-sse', content: TRUNCATED_SENTINEL },
        });
        assert.equal(timeoutRun.requestCount, 1);
        assert.equal(timeoutRun.turn.status, 'failed');
        assert.equal(timeoutRun.turn.content, '');
        assert.equal(timeoutRun.turn.starterResult, undefined);
        const timeoutGet = await server.client.get(`${AGENT_API}/turns/${encodeURIComponent(timeoutRun.turn.id)}`);
        assert.equal(timeoutGet.text.includes(TRUNCATED_SENTINEL), false);
        await assertZeroSseLeak(timeoutRun.turn.id, seq5d, ['turn.failed'], TRUNCATED_SENTINEL);

        // 5e. R1-3: Mid-stream abort AFTER stub already streamed a partial text.delta containing MID_STREAM_SENTINEL
        const seq5e = await getEventSeq();
        stub.clearQueue();
        stub.clearRequests();
        let notifyPartial;
        const partialSent = new Promise(resolve => { notifyPartial = resolve; });
        stub.enqueue({
            mode: 'mid-stream-delay',
            partialContent: `{"hooks":[{"angle":"流中","opening":"${MID_STREAM_SENTINEL}`,
            delayMs: 5000,
            onPartialSent: notifyPartial,
        });
        const midStart = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: currentRevision,
            content: '生成起稿卡（流中途止测试）',
            writingTask: { kind: 'starter', sceneId: scene1Id, resourceRevisions: starterRevs5 },
        });
        assert.equal(midStart.status, 202);
        await partialSent;
        // Wait briefly so runtime consumes the partial SSE chunk before client requests /stop
        await new Promise(resolve => setTimeout(resolve, 120));
        const midStopRes = await server.client.post(`${AGENT_API}/turns/${encodeURIComponent(midStart.data.turnId)}/stop`, {
            schemaVersion: SCHEMA_VERSION,
        });
        assert.equal(midStopRes.status, 200);
        const midStoppedTurn = await pollTurn(server.client, midStart.data.turnId);
        assert.equal(midStoppedTurn.status, 'stopped');
        assert.equal(midStoppedTurn.content, '');
        assert.equal(midStoppedTurn.starterResult, undefined);
        const midGet = await server.client.get(`${AGENT_API}/turns/${encodeURIComponent(midStoppedTurn.id)}`);
        assert.equal(midGet.text.includes(MID_STREAM_SENTINEL), false);
        await assertZeroSseLeak(midStoppedTurn.id, seq5e, ['turn.stopped'], MID_STREAM_SENTINEL);

        // Scene text untouched across all 5 failure/abort paths
        const afterText = (await getWritingSnapshot()).conversation.settings.writing.scenes[0].text;
        assert.equal(afterText, beforeText);
    });

    test('6. 连接缺失/已删除或 connectionRevision 变化 -> 对两个 Stub 均发送 0 请求', async () => {
        await setActiveScene(scene1Id);
        const tempConn = await server.client.post(`${AGENT_API}/resources`, {
            schemaVersion: SCHEMA_VERSION,
            kind: 'connection',
            name: 'Wave4C Temp Conn on Stub2',
            data: {
                provider: 'openai-compatible',
                executor: 'pi',
                type: 'chat',
                model: 'stub-gpt',
                baseUrl: stub2.baseUrl,
                apiKey: SECRET_API_KEY,
                contextWindow: 16384,
                inputLimit: 16384,
                outputLimit: 2048,
                maxOutputTokens: 512,
                workingBudget: 12000,
            },
        });
        assert.equal(tempConn.status, 201);
        const tempConnId = tempConn.data.id;
        const tempConnRev1 = tempConn.data.revision;

        // Update tempConn to bump revision to 2
        const updated = await server.client.patch(`${AGENT_API}/resources/${tempConnId}`, {
            schemaVersion: SCHEMA_VERSION,
            expectedRevision: tempConnRev1,
            name: 'Wave4C Temp Conn v2',
            data: {
                provider: 'openai-compatible',
                executor: 'pi',
                type: 'chat',
                model: 'stub-gpt',
                baseUrl: stub2.baseUrl,
                contextWindow: 16384,
                inputLimit: 16384,
                outputLimit: 2048,
                maxOutputTokens: 512,
                workingBudget: 12000,
            },
        });
        assert.equal(updated.status, 200);
        const tempConnRev2 = updated.data.revision;
        assert.notEqual(tempConnRev2, tempConnRev1);

        stub.clearRequests();
        stub2.clearRequests();
        const starterRevs6 = await getStarterResourceRevisions();

        // Stale connectionRevision -> 409, 0 requests to either stub
        const staleRevRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: currentRevision,
            content: '测试过时连接版本',
            writingTask: { kind: 'starter', sceneId: scene1Id, connectionId: tempConnId, connectionRevision: tempConnRev1, resourceRevisions: starterRevs6 },
        });
        assert.equal(staleRevRes.status, 409, `Expected 409 for stale connectionRevision, got ${staleRevRes.status}: ${staleRevRes.text}`);

        // Delete tempConn -> 422, 0 requests to either stub
        const delRes = await server.client.request('DELETE', `${AGENT_API}/resources/${tempConnId}`, {
            body: {
                schemaVersion: SCHEMA_VERSION,
                expectedRevision: tempConnRev2,
            },
        });
        assert.equal(delRes.status, 200);

        const deletedConnRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: currentRevision,
            content: '测试已删除连接',
            writingTask: { kind: 'starter', sceneId: scene1Id, connectionId: tempConnId, resourceRevisions: starterRevs6 },
        });
        assert.equal(deletedConnRes.status, 422, `Expected 422 for deleted connection, got ${deletedConnRes.status}: ${deletedConnRes.text}`);

        // Missing nonexistent connection -> 422, 0 requests
        const missingConnRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: currentRevision,
            content: '测试不存在连接',
            writingTask: { kind: 'starter', sceneId: scene1Id, connectionId: 'nonexistent-conn-id', resourceRevisions: starterRevs6 },
        });
        assert.equal(missingConnRes.status, 422);

        // Stale revision on primary connection -> 409, 0 requests
        const stalePrimaryRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: currentRevision,
            content: '测试主连接版本不符',
            writingTask: { kind: 'starter', sceneId: scene1Id, connectionId: stubConnectionId, connectionRevision: stubConnectionRev + 99, resourceRevisions: starterRevs6 },
        });
        assert.equal(stalePrimaryRes.status, 409);

        assert.equal(stub.requests.length, 0, 'Stub 1 must receive 0 requests');
        assert.equal(stub2.requests.length, 0, 'Stub 2 must receive 0 requests');
    });

    test('7. taste 并发保存 409 冲突保护 + 角色换绑保持 taste 完好无损', async () => {
        const snap = await getWritingSnapshot();
        const revA = snap.conversation.contentRevision;
        const base = structuredClone(snap.conversation.settings.writing);

        // Concurrent save A succeeds
        const saveA = await saveWriting({
            ...base,
            taste: { enabled: true, text: `${TASTE_SENTINEL} 修订版本A` },
        }, revA);
        assert.equal(saveA.status, 200);

        // Concurrent save B with stale revA fails with 409 and does NOT overwrite A
        const saveB = await saveWriting({
            ...base,
            taste: { enabled: true, text: `${TASTE_SENTINEL} 修订版本B` },
        }, revA);
        assert.equal(saveB.status, 409, `Expected 409 for stale taste save, got ${saveB.status}: ${saveB.text}`);

        const afterConflict = await getWritingSnapshot();
        assert.deepEqual(afterConflict.conversation.settings.writing.taste, {
            enabled: true,
            text: `${TASTE_SENTINEL} 修订版本A`,
        });

        // Rebind characters (drop Actor B) -> taste must stay completely intact
        const revBeforeRebind = afterConflict.conversation.contentRevision;
        const previewRes = await server.client.post(`${AGENT_API}/workspace/writing/rebind`, {
            schemaVersion: SCHEMA_VERSION,
            conversationId: workId,
            contentRevision: revBeforeRebind,
            characterIds: [aliceAvatar],
            worldbookIds: [bookName],
            preview: true,
        });
        assert.equal(previewRes.status, 200, `Rebind preview failed: ${previewRes.text}`);

        const commitRes = await server.client.post(`${AGENT_API}/workspace/writing/rebind`, {
            schemaVersion: SCHEMA_VERSION,
            conversationId: workId,
            contentRevision: revBeforeRebind,
            characterIds: [aliceAvatar],
            worldbookIds: [bookName],
            preview: false,
            token: previewRes.data.token,
        });
        assert.equal(commitRes.status, 200, `Rebind commit failed: ${commitRes.text}`);
        currentRevision = commitRes.data.conversation.contentRevision;

        const afterRebind = await getWritingSnapshot();
        assert.deepEqual(afterRebind.conversation.settings.writing.taste, {
            enabled: true,
            text: `${TASTE_SENTINEL} 修订版本A`,
        });
    });

    test('8. P1-01: 绑定角色与群组资源在预览后独立修改（作品 contentRevision 不变）-> 原子 409 且 0 上游请求，重读快照后成功', async () => {
        // Restore both characters into a bound group so we test BOTH character and group drift on real stack
        const beforeSnap = await getWritingSnapshot();
        const revBefore = beforeSnap.conversation.contentRevision;
        const rebindPreview = await server.client.post(`${AGENT_API}/workspace/writing/rebind`, {
            schemaVersion: SCHEMA_VERSION,
            conversationId: workId,
            contentRevision: revBefore,
            characterIds: [aliceAvatar, bobAvatar],
            worldbookIds: [bookName],
            preview: true,
        });
        assert.equal(rebindPreview.status, 200);
        const rebindCommit = await server.client.post(`${AGENT_API}/workspace/writing/rebind`, {
            schemaVersion: SCHEMA_VERSION,
            conversationId: workId,
            contentRevision: revBefore,
            characterIds: [aliceAvatar, bobAvatar],
            worldbookIds: [bookName],
            preview: false,
            token: rebindPreview.data.token,
        });
        assert.equal(rebindCommit.status, 200);
        currentRevision = rebindCommit.data.conversation.contentRevision;

        await setActiveScene(scene1Id);

        // 1. Open starter snapshot: capture work contentRevision + bound character & group revisions
        const snap1 = await getWritingSnapshot();
        const workRev1 = snap1.conversation.contentRevision;
        const staleRevs1 = starterResourceRevisions(snap1.conversation.settings, snap1.resources);
        const groupRes1 = snap1.resources.find(r => r.kind === 'group' && r.id === snap1.conversation.settings.groupId);
        assert.ok(groupRes1, 'Expected bound group resource');
        const char1Id = groupRes1.data.members[0];
        const char1Res = snap1.resources.find(r => r.kind === 'character' && r.id === char1Id);
        assert.ok(char1Res, 'Expected bound character resource');
        assert.equal(staleRevs1[groupRes1.id], groupRes1.revision);
        assert.equal(staleRevs1[char1Id], char1Res.revision);

        // 2. Independently edit bound character resource in another tab with a secret sentinel
        const UNPREVIEWED_CHAR_SENTINEL = 'UNPREVIEWED_CHAR_DRIFT_SENTINEL_P101';
        const patchChar = await server.client.patch(`${AGENT_API}/resources/${encodeURIComponent(char1Id)}`, {
            schemaVersion: SCHEMA_VERSION,
            expectedRevision: char1Res.revision,
            name: char1Res.name,
            data: {
                ...char1Res.data,
                description: `${char1Res.data.description}\n${UNPREVIEWED_CHAR_SENTINEL}`,
            },
        });
        assert.equal(patchChar.status, 200, `PATCH character failed: ${patchChar.text}`);
        assert.equal(patchChar.data.revision, char1Res.revision + 1);

        // Confirm work contentRevision did NOT change!
        const snapAfterChar = await getWritingSnapshot();
        assert.equal(snapAfterChar.conversation.contentRevision, workRev1);

        // 3. POST starter with stale preview resourceRevisions -> MUST reject with 409 and ZERO upstream requests
        stub.clearRequests();
        const charDriftRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: workRev1,
            content: '测试角色设定漂移拦截',
            writingTask: { kind: 'starter', sceneId: scene1Id, resourceRevisions: staleRevs1 },
        });
        assert.equal(charDriftRes.status, 409, `Expected 409 on character drift, got ${charDriftRes.status}: ${charDriftRes.text}`);
        assert.equal(charDriftRes.data?.error?.code, 'conflict');
        assert.match(charDriftRes.data?.error?.message ?? '', /重新预览后再发送/);
        assert.equal(stub.requests.length, 0, 'Character drift MUST send 0 upstream LLM requests');
        assert.equal(charDriftRes.text.includes(UNPREVIEWED_CHAR_SENTINEL), false);

        // 4. Refresh snapshot after char edit, then independently update bound group resource (work contentRevision STILL unchanged)
        const staleRevs2 = starterResourceRevisions(snapAfterChar.conversation.settings, snapAfterChar.resources);
        const patchGroup = await server.client.patch(`${AGENT_API}/resources/${encodeURIComponent(groupRes1.id)}`, {
            schemaVersion: SCHEMA_VERSION,
            expectedRevision: groupRes1.revision,
            name: `${groupRes1.name}-已更新`,
            data: { ...groupRes1.data },
        });
        assert.equal(patchGroup.status, 200, `PATCH group failed: ${patchGroup.text}`);
        assert.equal(patchGroup.data.revision, groupRes1.revision + 1);

        const snapAfterGroup = await getWritingSnapshot();
        assert.equal(snapAfterGroup.conversation.contentRevision, workRev1);

        // POST starter with stale group revision -> MUST reject with 409 and ZERO upstream requests
        stub.clearRequests();
        const groupDriftRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: workRev1,
            content: '测试群组设定漂移拦截',
            writingTask: { kind: 'starter', sceneId: scene1Id, resourceRevisions: staleRevs2 },
        });
        assert.equal(groupDriftRes.status, 409, `Expected 409 on group drift, got ${groupDriftRes.status}: ${groupDriftRes.text}`);
        assert.equal(groupDriftRes.data?.error?.code, 'conflict');
        assert.match(groupDriftRes.data?.error?.message ?? '', /重新预览后再发送/);
        assert.equal(stub.requests.length, 0, 'Group drift MUST send 0 upstream LLM requests');

        // 5. Re-fetch snapshot with fresh resourceRevisions -> starter succeeds cleanly!
        const freshRevs = starterResourceRevisions(snapAfterGroup.conversation.settings, snapAfterGroup.resources);
        const okRun = await runTurn({
            kind: 'starter',
            sceneId: scene1Id,
            resourceRevisions: freshRevs,
            content: '重新预览后发送起稿卡',
            scenario: {
                mode: 'normal-sse',
                content: JSON.stringify({
                    hooks: [{ angle: '新设定切入', opening: '雨夜橱窗映出更新后的影子。', question: '来客是谁？' }],
                    beats: ['核对更新后的档案'],
                    quirks: [{ actorId: 'A1', rule: '最新描述依据', quote: UNPREVIEWED_CHAR_SENTINEL }],
                }),
            },
        });
        assert.equal(okRun.requestCount, 1);
        assert.equal(okRun.turn.status, 'completed', `Fresh starter failed: ${JSON.stringify(okRun.turn.error)}`);
        assert.equal(okRun.wireText.includes(UNPREVIEWED_CHAR_SENTINEL), true);
        assert.equal(okRun.turn.starterResult.quirks.length, 1);
        assert.equal(okRun.turn.starterResult.quirks[0].quote, UNPREVIEWED_CHAR_SENTINEL);
    });

    test('9. P1-01 (R3): 绑定角色或群组在预览后被删除 -> starter 返回原子 HTTP 409 conflict 且 0 上游请求（非 404）', async () => {
        async function createIsolatedWork(title, characterIds) {
            const s1 = `scene-${randomUUID().slice(0, 8)}`;
            const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: SCHEMA_VERSION,
                title,
                characterIds,
                worldbookIds: [],
                connectionId: stubConnectionId,
                writing: {
                    kind: 'original',
                    brief: '用于验证删除绑定资源时返回 409 冲突。',
                    scenes: [{ id: s1, title: '第一场', text: '' }],
                    activeSceneId: s1,
                },
            });
            assert.equal(createRes.status, 201, `Create work(${title}) failed: ${createRes.text}`);
            const cid = createRes.data.conversationId;
            const snapRes = await server.client.get(`${AGENT_API}/conversations/${encodeURIComponent(cid)}`);
            assert.equal(snapRes.status, 200, `GET work(${title}) failed: ${snapRes.text}`);
            return { cid, sceneId: s1, snap: snapRes.data };
        }

        // (a) Single-character work: freeze starter resourceRevisions -> DELETE bound character -> 409 conflict & 0 upstream calls
        {
            const { cid, sceneId, snap } = await createIsolatedWork('Wave4C 删除单角色测试', [aliceAvatar]);
            const frozenRevs = starterResourceRevisions(snap.conversation.settings, snap.resources);
            const charId = snap.conversation.settings.characterId;
            const charRes = snap.resources.find(r => r.kind === 'character' && r.id === charId);
            assert.ok(charRes, 'Expected bound single character');
            assert.deepEqual(frozenRevs, { [charId]: charRes.revision });

            const delChar = await server.client.request('DELETE', `${AGENT_API}/resources/${encodeURIComponent(charId)}`, {
                body: { schemaVersion: SCHEMA_VERSION, expectedRevision: charRes.revision },
            });
            assert.equal(delChar.status, 200, `DELETE character failed: ${delChar.text}`);

            stub.clearRequests();
            const starterRes = await server.client.post(`${AGENT_API}/conversations/${encodeURIComponent(cid)}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: snap.conversation.contentRevision,
                content: '测试已删除单角色的起稿卡拦截',
                writingTask: { kind: 'starter', sceneId, resourceRevisions: frozenRevs },
            });
            assert.equal(starterRes.status, 409, `Expected 409 on deleted character, got ${starterRes.status}: ${starterRes.text}`);
            assert.equal(starterRes.data?.error?.code, 'conflict');
            assert.match(starterRes.data?.error?.message ?? '', /重新预览后再发送/);
            assert.equal(stub.requests.length, 0, 'Deleted bound character MUST send 0 upstream LLM requests');

            // Even with empty resourceRevisions {}, missing bound character still fails closed with 409 conflict
            const emptyRevsRes = await server.client.post(`${AGENT_API}/conversations/${encodeURIComponent(cid)}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: snap.conversation.contentRevision,
                content: '测试空映射对已删除角色的拦截',
                writingTask: { kind: 'starter', sceneId, resourceRevisions: {} },
            });
            assert.equal(emptyRevsRes.status, 409, `Expected 409 for {} on deleted character, got ${emptyRevsRes.status}: ${emptyRevsRes.text}`);
            assert.equal(emptyRevsRes.data?.error?.code, 'conflict');

            // Non-starter task on the same work keeps strict 404 for missing character resource, and 0 upstream requests
            const nonStarterRes = await server.client.post(`${AGENT_API}/conversations/${encodeURIComponent(cid)}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: snap.conversation.contentRevision,
                content: '非起稿卡任务应保持严格资源校验',
                writingTask: { kind: 'direct', sceneId },
            });
            assert.equal(nonStarterRes.status, 404, `Expected 404 for non-starter with deleted character, got ${nonStarterRes.status}: ${nonStarterRes.text}`);
            assert.equal(stub.requests.length, 0);
        }

        // (b) Group-bound work: DELETE bound member character -> 409 conflict & 0 upstream calls
        {
            const { cid, sceneId, snap } = await createIsolatedWork('Wave4C 删除群成员测试', [aliceAvatar, bobAvatar]);
            const frozenRevs = starterResourceRevisions(snap.conversation.settings, snap.resources);
            const groupRes = snap.resources.find(r => r.kind === 'group' && r.id === snap.conversation.settings.groupId);
            assert.ok(groupRes, 'Expected bound group');
            const memberId = groupRes.data.members[1];
            const memberRes = snap.resources.find(r => r.kind === 'character' && r.id === memberId);
            assert.ok(memberRes, 'Expected bound group member character');

            const delMember = await server.client.request('DELETE', `${AGENT_API}/resources/${encodeURIComponent(memberId)}`, {
                body: { schemaVersion: SCHEMA_VERSION, expectedRevision: memberRes.revision },
            });
            assert.equal(delMember.status, 200, `DELETE group member failed: ${delMember.text}`);

            stub.clearRequests();
            const starterRes = await server.client.post(`${AGENT_API}/conversations/${encodeURIComponent(cid)}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: snap.conversation.contentRevision,
                content: '测试已删除群成员的起稿卡拦截',
                writingTask: { kind: 'starter', sceneId, resourceRevisions: frozenRevs },
            });
            assert.equal(starterRes.status, 409, `Expected 409 on deleted group member, got ${starterRes.status}: ${starterRes.text}`);
            assert.equal(starterRes.data?.error?.code, 'conflict');
            assert.match(starterRes.data?.error?.message ?? '', /重新预览后再发送/);
            assert.equal(stub.requests.length, 0, 'Deleted group member MUST send 0 upstream LLM requests');
        }

        // (c) Group-bound work: DELETE bound group resource -> 409 conflict & 0 upstream calls
        {
            const { cid, sceneId, snap } = await createIsolatedWork('Wave4C 删除群组测试', [aliceAvatar, bobAvatar]);
            const frozenRevs = starterResourceRevisions(snap.conversation.settings, snap.resources);
            const groupRes = snap.resources.find(r => r.kind === 'group' && r.id === snap.conversation.settings.groupId);
            assert.ok(groupRes, 'Expected bound group');
            assert.equal(frozenRevs[groupRes.id], groupRes.revision);

            const delGroup = await server.client.request('DELETE', `${AGENT_API}/resources/${encodeURIComponent(groupRes.id)}`, {
                body: { schemaVersion: SCHEMA_VERSION, expectedRevision: groupRes.revision },
            });
            assert.equal(delGroup.status, 200, `DELETE group failed: ${delGroup.text}`);

            stub.clearRequests();
            const starterRes = await server.client.post(`${AGENT_API}/conversations/${encodeURIComponent(cid)}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: snap.conversation.contentRevision,
                content: '测试已删除群组的起稿卡拦截',
                writingTask: { kind: 'starter', sceneId, resourceRevisions: frozenRevs },
            });
            assert.equal(starterRes.status, 409, `Expected 409 on deleted group, got ${starterRes.status}: ${starterRes.text}`);
            assert.equal(starterRes.data?.error?.code, 'conflict');
            assert.match(starterRes.data?.error?.message ?? '', /重新预览后再发送/);
            assert.equal(stub.requests.length, 0, 'Deleted bound group MUST send 0 upstream LLM requests');

            // Missing connection still rejects with 422 and 0 upstream requests
            const missingConnRes = await server.client.post(`${AGENT_API}/conversations/${encodeURIComponent(cid)}/turns`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'auxiliary',
                clientRequestId: randomUUID(),
                expectedContentRevision: snap.conversation.contentRevision,
                content: '测试缺失连接优先级',
                writingTask: { kind: 'starter', sceneId, connectionId: 'missing-conn-p101', resourceRevisions: frozenRevs },
            });
            assert.equal(missingConnRes.status, 422, `Expected 422 on missing connection, got ${missingConnRes.status}: ${missingConnRes.text}`);
            assert.equal(stub.requests.length, 0);
        }
    });
});
