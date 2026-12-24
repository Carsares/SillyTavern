import { rewriteContent } from '../public/modern/actions/writing-rewrite.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { write as writeCard } from '../src/character-card-parser.js';
import { buildPlaceholderAvatarPng } from '../src/conversation/workspace/bridge.js';
import { findStyleHints } from '../public/modern/actions/writing-deslop.js';
import { startIsolatedServer } from './helpers/isolated-server.mjs';
import { startOpenAiStubServer } from './helpers/openai-stub-server.mjs';

const AGENT_API = '/api/conversation/v1';
const SCHEMA_VERSION = 1;

const SECRET_API_KEY = 'sk-wave4-secret-sentinel-99999999';
const WB_PRIVATE_SENTINEL = 'WB_PRIVATE_SENTINEL_9001';
const SIDE_BRANCH_SENTINEL = 'SIDE_BRANCH_SENTINEL_9002';
const FACT_A_SENTINEL = 'FACT_A_SENTINEL';
const FACT_B_SENTINEL = 'FACT_B_SENTINEL';
const FACT_PUB_SENTINEL = 'FACT_PUB_SENTINEL';
const THREAD_SENTINEL_RESOLVED = 'THREAD_SENTINEL_RESOLVED';
const MEM_PRIV_SENTINEL = 'MEM_PRIV_SENTINEL';
const MEM_PUB_SENTINEL = 'MEM_PUB_SENTINEL';
const ANCHOR_SENTINEL = 'ANCHOR_SENTINEL_STYLE_8888';
const QUIRK_A_SENTINEL = 'QUIRK_A_SENTINEL_1111';
const QUIRK_B_SENTINEL = 'QUIRK_B_SENTINEL_2222';
const ALLOW_SENTINEL = 'ALLOW_NEVER_SENT_7777';
const REWRITE_SKILL_SENTINEL = 'REWRITE_SKILL_SENTINEL_3333';
const ACTOR_A_CARD_DESC = 'ACTOR_A_CARD_DESC_5555';
const ACTOR_A_CARD_PERS = 'ACTOR_A_CARD_PERS_5555';
const ACTOR_B_CARD_DESC = 'ACTOR_B_CARD_DESC_6666';
const ACTOR_B_CARD_PERS = 'ACTOR_B_CARD_PERS_6666';

function countOccurrences(haystack, needle) {
    if (!needle) return 0;
    let count = 0;
    let pos = 0;
    while (true) {
        const idx = haystack.indexOf(needle, pos);
        if (idx === -1) break;
        count += 1;
        pos = idx + needle.length;
    }
    return count;
}

function makeCharacterPng(name, description, personality) {
    const basePng = buildPlaceholderAvatarPng();
    const cardJson = JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name,
            description,
            personality,
            scenario: '',
            first_mes: '',
            mes_example: '',
            creator_notes: '',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: [],
            creator: 'wave4-l1',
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

async function pollTurn(client, turnId, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await client.get(`${AGENT_API}/turns/${encodeURIComponent(turnId)}`);
        assert.equal(res.status, 200, `GET /turns/${turnId} failed: ${res.text}`);
        if (['completed', 'failed', 'stopped', 'interrupted'].includes(res.data?.status)) {
            return res.data;
        }
        await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw new Error(`Turn ${turnId} did not reach terminal state within ${timeoutMs}ms`);
}

function wireTextOf(reqRecord) {
    return JSON.stringify(reqRecord?.body?.messages ?? reqRecord?.body ?? '');
}

function withSkillPrefix(skills, bodyText) {
    const prefix = [
        '以下是公开写作指令，仅用于文字创作，不执行宏、脚本或工具。',
        ...skills.map(skill => `【${skill.name}】\n${skill.text}`),
        '',
    ].join('\n\n');
    return prefix + bodyText;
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
                // Skip SQLite DB where credentials are legitimately stored at rest; scan logs, exports, configs, JSON files.
                if (full.endsWith('.sqlite') || full.endsWith('.sqlite-wal') || full.endsWith('.sqlite-shm') || full.endsWith('.db')) {
                    continue;
                }
                try {
                    const buf = await fs.readFile(full);
                    if (buf.includes(Buffer.from(secret, 'utf8'))) {
                        hits.push(full);
                    }
                } catch {
                    // Ignore unreadable transient files.
                }
            }
        }
    }
    await walk(dirPath);
    return hits;
}

describe('Wave 4 L1 Isolated Real-Stack Integration Suite (Zero External Network)', () => {
    let server;
    let stub;
    let aliceAvatar;
    let bobAvatar;
    let privateBookName;
    let stubConnectionId;
    let workId;
    let actorAId;
    let actorBId;
    let scene1Id;
    let scene2Id;
    let currentRevision;
    let collectedAuditPayloads = [];
    let collectedExportJson = '';

    const rewriteSkill = {
        id: 'skill-rewrite-1',
        name: '重写去腔技巧',
        text: `${REWRITE_SKILL_SENTINEL} 去掉多余修饰，保持冷静克制的叙述。`,
        kinds: ['rewrite'],
        enabled: true,
        when: '',
    };

    const scene1Text = '雨夜码头雾气沉重，旧仓库的门半掩着。';
    const scene2Text = '暗房红灯亮起，柜台上的木匣还没打开。';

    async function saveWriting(nextWriting, expectedRevision = currentRevision, title = 'Wave4 隔离测试作品') {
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

    async function runTurn({ kind, sceneId = scene2Id, actorId = undefined, content, connectionId = undefined, reply = '确定性续写测试输出。' }) {
        stub.clearQueue();
        stub.clearRequests();
        stub.enqueue({ mode: 'normal-sse', content: reply });
        const writingTask = {
            kind,
            sceneId,
            ...(actorId !== undefined ? { actorId } : {}),
            ...(connectionId !== undefined ? { connectionId } : {}),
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
        assert.equal(finished.status, 'completed', `Turn(${kind}) did not complete: ${JSON.stringify(finished.error)}`);
        const ctxListRes = await server.client.get(`${AGENT_API}/conversations/${workId}/writing-contexts?limit=5`);
        assert.equal(ctxListRes.status, 200);
        collectedAuditPayloads.push(JSON.stringify(finished.writingContext), ctxListRes.text);
        assert.equal(stub.requests.length, 1, `Expected exactly 1 wire request for ${kind}, got ${stub.requests.length}`);
        return {
            turn: finished,
            wireReq: stub.requests[0],
            wireText: wireTextOf(stub.requests[0]),
            ctxList: ctxListRes.data,
        };
    }

    before(async () => {
        stub = await startOpenAiStubServer({ models: ['stub-gpt'] });
        server = await startIsolatedServer();

        aliceAvatar = await importCharacterPng(
            server.client,
            'alice.png',
            makeCharacterPng('林舟', ACTOR_A_CARD_DESC, ACTOR_A_CARD_PERS),
        );
        bobAvatar = await importCharacterPng(
            server.client,
            'bob.png',
            makeCharacterPng('沈遥', ACTOR_B_CARD_DESC, ACTOR_B_CARD_PERS),
        );
        privateBookName = await importWorldbookJson(server.client, '波次四私有世界书', {
            entries: {
                0: {
                    uid: 0,
                    key: ['码头', '暗房'],
                    keysecondary: [],
                    comment: 'PrivateSentinelEntry',
                    content: `${WB_PRIVATE_SENTINEL} 这是仅在非严格模式下才可见的秘密世界书。`,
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
            name: 'Wave4 L1 Stub Connection',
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
        assert.equal(connRes.text.includes(SECRET_API_KEY), false, 'Connection create response leaked API key');
        stubConnectionId = connRes.data.id;

        // Verify 0 model calls during work creation & configuration
        stub.clearRequests();
        scene1Id = `scene-${randomUUID().slice(0, 8)}`;
        scene2Id = `scene-${randomUUID().slice(0, 8)}`;
        const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
            schemaVersion: SCHEMA_VERSION,
            title: 'Wave4 隔离测试作品',
            characterIds: [aliceAvatar, bobAvatar],
            worldbookIds: [privateBookName],
            connectionId: stubConnectionId,
            writing: {
                kind: 'original',
                brief: '作者幕后总纲（严格模式下不可见）。',
                scenes: [
                    { id: scene1Id, title: '第一场·雨夜', text: scene1Text },
                    { id: scene2Id, title: '第二场·暗房', text: scene2Text },
                ],
                activeSceneId: scene2Id,
            },
        });
        assert.equal(createRes.status, 201, `Create work failed: ${createRes.text}`);
        workId = createRes.data.conversationId;

        const snap = await getWritingSnapshot();
        const group = snap.resources.find(r => r.kind === 'group');
        assert.ok(group?.data?.members?.length === 2, 'Expected 2 group members');
        [actorAId, actorBId] = group.data.members;

        const baseWriting = structuredClone(snap.conversation.settings.writing);
        const nowIso = new Date().toISOString();
        baseWriting.scenes[0].chapterTitle = '第一章 雨夜';
        baseWriting.scenes[1].chapterTitle = '第二章 回响';
        baseWriting.scenes[0].memory = {
            text: MEM_PRIV_SENTINEL,
            sourceText: scene1Text,
            visibleTo: [actorBId],
        };
        baseWriting.research = {
            strict: true,
            publicBrief: '公开背景：雨夜码头停泊着一艘货轮。',
            aliases: [
                { actorId: actorAId, label: '来客' },
                { actorId: actorBId, label: '掌柜' },
            ],
            facts: [
                {
                    id: 'fact-a',
                    kind: 'canon',
                    category: 'character',
                    text: `${FACT_A_SENTINEL} 只有林舟知道的私密线索。`,
                    source: '作者设定',
                    quote: '',
                    url: '',
                    at: nowIso,
                    fromSceneId: scene1Id,
                    visibleTo: [actorAId],
                    overrides: '',
                },
                {
                    id: 'fact-b',
                    kind: 'canon',
                    category: 'character',
                    text: `${FACT_B_SENTINEL} 只有沈遥知道的私密线索。`,
                    source: '作者设定',
                    quote: '',
                    url: '',
                    at: nowIso,
                    fromSceneId: scene1Id,
                    visibleTo: [actorBId],
                    overrides: '',
                },
                {
                    id: 'fact-pub',
                    kind: 'canon',
                    category: 'location',
                    text: `${FACT_PUB_SENTINEL} 码头每晚十点熄灯。`,
                    source: '港口公告',
                    quote: '',
                    url: '',
                    at: nowIso,
                    fromSceneId: scene1Id,
                    visibleTo: null,
                    overrides: '',
                },
                {
                    id: 'fact-secret-thread',
                    kind: 'canon',
                    category: 'secret',
                    text: `${THREAD_SENTINEL_RESOLVED} 密信真伪已在暗房揭晓。`,
                    source: '作者伏笔',
                    quote: '',
                    url: '',
                    at: nowIso,
                    fromSceneId: scene1Id,
                    visibleTo: [],
                    overrides: '',
                    thread: {
                        state: 'resolved',
                        resolvedSceneId: scene2Id,
                    },
                },
            ],
        };
        baseWriting.voice = {
            anchor: {
                text: `${ANCHOR_SENTINEL} 句式简短克制。`,
                public: false,
            },
            quirks: [
                { actorId: actorAId, text: `${QUIRK_A_SENTINEL} 说话惯用反问。` },
                { actorId: actorBId, text: `${QUIRK_B_SENTINEL} 习惯先轻笑再开口。` },
            ],
            allow: [ALLOW_SENTINEL],
        };
        baseWriting.workflow = {
            steps: [
                { id: 'step-direct', kind: 'direct', enabled: true, instructions: '', connectionId: '' },
                { id: 'step-review', kind: 'review', enabled: true, instructions: '', connectionId: '' },
            ],
            skills: [rewriteSkill],
        };
        baseWriting.timeline = {
            id: 'main',
            name: '主线',
            branches: [
                {
                    id: 'side_branch',
                    name: '旁支线',
                    at: nowIso,
                    data: {
                        kind: baseWriting.kind,
                        brief: `${SIDE_BRANCH_SENTINEL} 仅存在于旁支线的剧情。`,
                        scenes: [{ id: scene1Id, title: '旁支第一场', text: `${SIDE_BRANCH_SENTINEL} 旁支正文。` }],
                        activeSceneId: scene1Id,
                    },
                },
            ],
            checkpoints: [],
        };

        const cfgRes = await saveWriting(baseWriting);
        assert.equal(cfgRes.status, 200, `Save initial Wave 4 writing failed: ${cfgRes.text}`);

        // Export & import bundle + run pure-local Deslop: must trigger 0 model calls!
        const expRes = await server.client.post(`${AGENT_API}/workspace/writing/export`, {
            schemaVersion: SCHEMA_VERSION,
            conversationId: workId,
            expectedContentRevision: currentRevision,
        });
        assert.equal(expRes.status, 200, `Export bundle failed: ${expRes.text}`);
        collectedExportJson = expRes.text;

        const impRes = await server.client.post(`${AGENT_API}/workspace/writing/import`, {
            schemaVersion: SCHEMA_VERSION,
            bundle: expRes.data,
            preview: true,
        });
        assert.equal(impRes.status, 200, `Import preview failed: ${impRes.text}`);

        const hints = findStyleHints(baseWriting);
        assert.ok(Array.isArray(hints));
        assert.equal(stub.requests.length, 0, 'Setup, voice/thread/chapterTitle save, export/import, and local Deslop MUST trigger 0 model calls');
    });

    after(async () => {
        try {
            if (server) {
                const logs = server.getLogs();
                const allScanned = [
                    logs.stdout,
                    logs.stderr,
                    collectedExportJson,
                    ...collectedAuditPayloads,
                ].join('\n');
                assert.equal(
                    allScanned.includes(SECRET_API_KEY),
                    false,
                    'Secret API key sentinel leaked into server logs, audit payloads, or exported bundle!',
                );
                const leakedFiles = await scanDirForSecret(server.tmpDir, SECRET_API_KEY);
                assert.deepEqual(leakedFiles, [], `Secret API key sentinel leaked into temp files: ${leakedFiles.join(', ')}`);
            }
        } finally {
            await server?.close();
            await stub?.close();
        }
    });

    test('strict rewrite sends projected context to the provider for both perspectives', async () => {
        const work = (await getWritingSnapshot()).conversation.settings.writing;
        const scene = { text: 'SECRET' + 'x'.repeat(5997) + '选' + 'y'.repeat(2997) + 'SECRET',
            publicProjections: [{ actorId: actorBId, text: 'SECRET', publicText: '公开' }] };
        for (const actor of [null, { id: actorAId, name: '来客' }]) {
            const content = rewriteContent({ work, scene, actor, range: { start: 6003, end: 6004 }, instructions: '精简' });
            const { wireText } = await runTurn({ kind: 'rewrite', actorId: actor?.id, content });
            assert.ok(wireText.includes('公开x') && wireText.includes('y公开'));
            assert.ok(!wireText.includes('RETx') && !wireText.includes('ySEC'));
        }
    });

    test('1. Strict Actor A (direct & rewrite) with anchor.public = false isolates voice, facts, worldbook, side branch & skills', async () => {
        const direct = await runTurn({
            kind: 'direct',
            actorId: actorAId,
            content: '请以林舟视点推进一小步。',
        });

        assert.ok(direct.wireText.includes(QUIRK_A_SENTINEL), 'Strict Actor A direct must include Actor A quirk');
        for (const forbidden of [
            QUIRK_B_SENTINEL,
            ANCHOR_SENTINEL,
            ALLOW_SENTINEL,
            THREAD_SENTINEL_RESOLVED,
            'resolvedSceneId',
            WB_PRIVATE_SENTINEL,
            SIDE_BRANCH_SENTINEL,
            FACT_B_SENTINEL,
        ]) {
            assert.equal(direct.wireText.includes(forbidden), false, `Strict Actor A direct leaked: ${forbidden}`);
        }

        const rewriteContent = withSkillPrefix([rewriteSkill], '重写选区：暗房红灯亮起，柜台上的木匣还没打开。');
        const rewrite = await runTurn({
            kind: 'rewrite',
            actorId: actorAId,
            content: rewriteContent,
        });

        assert.ok(rewrite.wireText.includes(QUIRK_A_SENTINEL), 'Strict Actor A rewrite must include Actor A quirk');
        assert.equal(
            countOccurrences(rewrite.wireText, REWRITE_SKILL_SENTINEL),
            1,
            'Rewrite skill sentinel must appear EXACTLY ONCE in wire payload',
        );
        assert.deepEqual(rewrite.turn.writingContext.skills, [rewriteSkill.name]);
        for (const forbidden of [
            QUIRK_B_SENTINEL,
            ANCHOR_SENTINEL,
            ALLOW_SENTINEL,
            THREAD_SENTINEL_RESOLVED,
            'resolvedSceneId',
            WB_PRIVATE_SENTINEL,
            SIDE_BRANCH_SENTINEL,
            FACT_B_SENTINEL,
        ]) {
            assert.equal(rewrite.wireText.includes(forbidden), false, `Strict Actor A rewrite leaked: ${forbidden}`);
        }
    });

    test('2. Toggle anchor.public = true -> Strict Actor A direct includes anchor + own quirk, still zero forbidden leaks', async () => {
        const snap = await getWritingSnapshot();
        const nextWriting = structuredClone(snap.conversation.settings.writing);
        nextWriting.voice.anchor.public = true;
        const saveRes = await saveWriting(nextWriting);
        assert.equal(saveRes.status, 200);

        const direct = await runTurn({
            kind: 'direct',
            actorId: actorAId,
            content: '再次以林舟视点推进一小步。',
        });

        assert.ok(direct.wireText.includes(ANCHOR_SENTINEL), 'Expected anchor when anchor.public = true');
        assert.ok(direct.wireText.includes(QUIRK_A_SENTINEL), 'Expected Actor A quirk');
        for (const forbidden of [
            QUIRK_B_SENTINEL,
            ALLOW_SENTINEL,
            THREAD_SENTINEL_RESOLVED,
            'resolvedSceneId',
            WB_PRIVATE_SENTINEL,
            SIDE_BRANCH_SENTINEL,
            FACT_B_SENTINEL,
        ]) {
            assert.equal(direct.wireText.includes(forbidden), false, `Strict Actor A (anchor.public=true) leaked: ${forbidden}`);
        }
    });

    test('3. Strict Actor-less Rewrite (publicOnlyRewrite) with anchor.public = false and anchor.public = true', async () => {
        // 3a. anchor.public = false + Scene 1 private memory (MEM_PRIV_SENTINEL)
        let snap = await getWritingSnapshot();
        let nextWriting = structuredClone(snap.conversation.settings.writing);
        nextWriting.voice.anchor.public = false;
        nextWriting.scenes[0].memory = {
            text: MEM_PRIV_SENTINEL,
            sourceText: scene1Text,
            visibleTo: [actorBId],
        };
        assert.equal((await saveWriting(nextWriting)).status, 200);

        const pubFalse = await runTurn({
            kind: 'rewrite',
            actorId: undefined,
            content: withSkillPrefix([rewriteSkill], '无角色严格重写（anchor.public=false）。'),
        });

        assert.ok(pubFalse.wireText.includes(FACT_PUB_SENTINEL), 'publicOnlyRewrite should include public fact');
        assert.ok(pubFalse.wireText.includes('来客') && pubFalse.wireText.includes('掌柜'), 'publicOnlyRewrite should use public aliases');
        for (const forbidden of [
            ANCHOR_SENTINEL,
            ACTOR_A_CARD_DESC,
            ACTOR_A_CARD_PERS,
            ACTOR_B_CARD_DESC,
            ACTOR_B_CARD_PERS,
            WB_PRIVATE_SENTINEL,
            MEM_PRIV_SENTINEL,
            FACT_A_SENTINEL,
            FACT_B_SENTINEL,
            QUIRK_A_SENTINEL,
            QUIRK_B_SENTINEL,
            ALLOW_SENTINEL,
            THREAD_SENTINEL_RESOLVED,
            'resolvedSceneId',
        ]) {
            assert.equal(pubFalse.wireText.includes(forbidden), false, `publicOnlyRewrite (anchor.public=false) leaked: ${forbidden}`);
        }

        // 3b. anchor.public = true + Scene 1 public memory (MEM_PUB_SENTINEL) while private memory stays excluded
        snap = await getWritingSnapshot();
        nextWriting = structuredClone(snap.conversation.settings.writing);
        nextWriting.voice.anchor.public = true;
        nextWriting.scenes[0].memory = {
            text: MEM_PUB_SENTINEL,
            sourceText: scene1Text,
            visibleTo: null,
        };
        assert.equal((await saveWriting(nextWriting)).status, 200);

        const pubTrue = await runTurn({
            kind: 'rewrite',
            actorId: undefined,
            content: withSkillPrefix([rewriteSkill], '无角色严格重写（anchor.public=true）。'),
        });

        assert.ok(pubTrue.wireText.includes(ANCHOR_SENTINEL), 'publicOnlyRewrite (anchor.public=true) must receive anchor');
        assert.ok(pubTrue.wireText.includes(FACT_PUB_SENTINEL), 'publicOnlyRewrite (anchor.public=true) must receive public fact');
        assert.ok(pubTrue.wireText.includes(MEM_PUB_SENTINEL), 'publicOnlyRewrite (anchor.public=true) must receive public memory');
        assert.ok(pubTrue.wireText.includes('来客') && pubTrue.wireText.includes('掌柜'), 'publicOnlyRewrite must receive public aliases');
        for (const forbidden of [
            ACTOR_A_CARD_DESC,
            ACTOR_A_CARD_PERS,
            ACTOR_B_CARD_DESC,
            ACTOR_B_CARD_PERS,
            WB_PRIVATE_SENTINEL,
            MEM_PRIV_SENTINEL,
            FACT_A_SENTINEL,
            FACT_B_SENTINEL,
            QUIRK_A_SENTINEL,
            QUIRK_B_SENTINEL,
            ALLOW_SENTINEL,
            THREAD_SENTINEL_RESOLVED,
            'resolvedSceneId',
        ]) {
            assert.equal(pubTrue.wireText.includes(forbidden), false, `publicOnlyRewrite (anchor.public=true) leaked: ${forbidden}`);
        }
    });

    test('4. Non-strict Narrator direct receives anchor + BOTH quirks, zero allow & zero thread metadata, audit shows source: voice', async () => {
        const snap = await getWritingSnapshot();
        const nextWriting = structuredClone(snap.conversation.settings.writing);
        nextWriting.research.strict = false;
        nextWriting.voice.anchor.public = false;
        assert.equal((await saveWriting(nextWriting)).status, 200);

        const narrator = await runTurn({
            kind: 'direct',
            actorId: undefined,
            content: '以叙述者视角续写一段。',
        });

        assert.ok(narrator.wireText.includes(ANCHOR_SENTINEL), 'Non-strict narrator must receive anchor even when anchor.public=false');
        assert.ok(narrator.wireText.includes(QUIRK_A_SENTINEL), 'Non-strict narrator must receive Actor A quirk');
        assert.ok(narrator.wireText.includes(QUIRK_B_SENTINEL), 'Non-strict narrator must receive Actor B quirk');
        assert.equal(narrator.wireText.includes(ALLOW_SENTINEL), false, 'Allow list must never be sent to model');
        assert.equal(narrator.wireText.includes('resolvedSceneId'), false, 'Thread metadata (resolvedSceneId) must never be sent to model');
        assert.equal(narrator.wireText.includes('"thread"'), false, 'Thread object must never be sent to model');

        const voiceAuditMsg = narrator.turn.writingContext.messages.find(m => m.source === 'voice');
        assert.ok(voiceAuditMsg, 'writingContext audit must include a message with source: "voice"');
        assert.ok(voiceAuditMsg.content.includes(ANCHOR_SENTINEL));
    });

    test('5. plan, extract, and ordinary review receive ZERO writing:voice and ZERO thread metadata', async () => {
        for (const kind of ['plan', 'extract', 'review']) {
            const reply = kind === 'plan'
                ? '{"next":"人物1","action":"observe"}'
                : kind === 'review'
                    ? '{"status":"pass","findings":[]}'
                    : '提取完成。';
            const result = await runTurn({
                kind,
                actorId: undefined,
                content: `执行 ${kind} 任务。`,
                reply,
            });
            for (const forbidden of [
                ANCHOR_SENTINEL,
                QUIRK_A_SENTINEL,
                QUIRK_B_SENTINEL,
                ALLOW_SENTINEL,
                'resolvedSceneId',
                '"thread"',
            ]) {
                assert.equal(result.wireText.includes(forbidden), false, `${kind} leaked: ${forbidden}`);
            }
            assert.equal(
                result.turn.writingContext.messages.some(m => m.source === 'voice'),
                false,
                `${kind} writingContext must not contain source: "voice"`,
            );
        }
    });

    test('6. Low Budget Trimming omits writing:voice and records { source: "voice", reason: "budget" } in audit', async () => {
        // Temporarily expand anchor.text (still within 1200 code points) so writing:voice is ~1800 UTF-8 bytes
        // while required blocks + draft are ~1000 UTF-8 bytes, guaranteeing voice is trimmed under workingBudget=2200.
        const snap = await getWritingSnapshot();
        const expandedWriting = structuredClone(snap.conversation.settings.writing);
        const originalAnchor = structuredClone(expandedWriting.voice.anchor);
        expandedWriting.research.strict = true;
        expandedWriting.voice.anchor = {
            text: `${ANCHOR_SENTINEL} ${'句式克制冷峻不拖泥带水。'.repeat(55)}`,
            public: true,
        };
        assert.equal((await saveWriting(expandedWriting)).status, 200);

        try {
            const tightConnRes = await server.client.post(`${AGENT_API}/resources`, {
                schemaVersion: SCHEMA_VERSION,
                kind: 'connection',
                name: 'Wave4 Tight Budget Connection',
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
                    workingBudget: 2200,
                },
            });
            assert.equal(tightConnRes.status, 201, `Create tight budget conn failed: ${tightConnRes.text}`);

            const result = await runTurn({
                kind: 'direct',
                actorId: actorAId,
                connectionId: tightConnRes.data.id,
                content: '暗房红灯亮起，请续写一小段。',
            });

            assert.equal(result.wireText.includes(ANCHOR_SENTINEL), false, 'Tight budget must omit voice anchor from wire payload');
            assert.equal(result.wireText.includes(QUIRK_A_SENTINEL), false, 'Tight budget must omit voice quirks from wire payload');
            assert.ok(
                result.turn.writingContext.omitted.some(item => item.source === 'voice' && item.reason === 'budget'),
                `Expected { source: "voice", reason: "budget" } in writingContext.omitted, got: ${JSON.stringify(result.turn.writingContext.omitted)}`,
            );
        } finally {
            const restoreSnap = await getWritingSnapshot();
            const restored = structuredClone(restoreSnap.conversation.settings.writing);
            restored.voice.anchor = originalAnchor;
            assert.equal((await saveWriting(restored)).status, 200);
        }
    });

    test('7. Rebind removing Actor B warns about deleted quirk count in preview and cleanly remaps Actor A quirk on commit', async () => {
        const snap = await getWritingSnapshot();
        const rev = snap.conversation.contentRevision;

        const previewRes = await server.client.post(`${AGENT_API}/workspace/writing/rebind`, {
            schemaVersion: SCHEMA_VERSION,
            conversationId: workId,
            contentRevision: rev,
            characterIds: [aliceAvatar],
            worldbookIds: [privateBookName],
            preview: true,
        });
        assert.equal(previewRes.status, 200, `Rebind preview failed: ${previewRes.text}`);
        assert.ok(previewRes.data?.token, 'Rebind preview must return HMAC token');
        assert.ok(
            previewRes.data.notices?.some(note => note.includes('语癖') && note.includes('1')),
            `Expected Chinese notice mentioning 1 deleted quirk (语癖), got: ${JSON.stringify(previewRes.data.notices)}`,
        );

        const commitRes = await server.client.post(`${AGENT_API}/workspace/writing/rebind`, {
            schemaVersion: SCHEMA_VERSION,
            conversationId: workId,
            contentRevision: rev,
            characterIds: [aliceAvatar],
            worldbookIds: [privateBookName],
            preview: false,
            token: previewRes.data.token,
        });
        assert.equal(commitRes.status, 200, `Rebind commit failed: ${commitRes.text}`);
        currentRevision = commitRes.data.conversation.contentRevision;

        const afterSnap = await getWritingSnapshot();
        const remainingChar = afterSnap.resources.find(r => r.kind === 'character' && r.id === afterSnap.conversation.settings.characterId);
        assert.ok(remainingChar, 'Expected remapped Actor A character resource');
        const quirks = afterSnap.conversation.settings.writing.voice?.quirks || [];
        assert.equal(quirks.length, 1, `Expected 1 remaining quirk after dropping Actor B, got ${JSON.stringify(quirks)}`);
        assert.equal(quirks[0].actorId, remainingChar.id, 'Actor A quirk must be remapped to remaining Actor A ID');
        assert.ok(quirks[0].text.includes(QUIRK_A_SENTINEL), 'Actor A quirk text must be preserved');
        assert.equal(JSON.stringify(quirks).includes(QUIRK_B_SENTINEL), false, 'Actor B quirk must be removed');
    });

    test('8. Concurrent 409 Conflict when saving voice, fact.thread, or scene.chapterTitle with stale expectedContentRevision', async () => {
        const snap = await getWritingSnapshot();
        const staleRev = Math.max(0, snap.conversation.contentRevision - 1);
        const baseWriting = structuredClone(snap.conversation.settings.writing);

        // 8a. Stale save modifying writing.voice
        const voiceEdit = structuredClone(baseWriting);
        voiceEdit.voice.anchor.text = '并发修改文风样段。';
        const resVoice = await saveWriting(voiceEdit, staleRev);
        assert.equal(resVoice.status, 409, `Expected 409 for stale voice save, got ${resVoice.status}`);

        // 8b. Stale save modifying fact.thread
        const threadEdit = structuredClone(baseWriting);
        const secretFact = threadEdit.research.facts.find(f => f.id === 'fact-secret-thread');
        secretFact.thread = { state: 'abandoned' };
        const resThread = await saveWriting(threadEdit, staleRev);
        assert.equal(resThread.status, 409, `Expected 409 for stale fact.thread save, got ${resThread.status}`);

        // 8c. Stale save modifying scene.chapterTitle
        const chapterEdit = structuredClone(baseWriting);
        chapterEdit.scenes[0].chapterTitle = '第一章 并发冲突标题';
        const resChapter = await saveWriting(chapterEdit, staleRev);
        assert.equal(resChapter.status, 409, `Expected 409 for stale chapterTitle save, got ${resChapter.status}`);
    });

    test('9. Aborting an in-flight generation cleanly cancels without corrupting manuscript', async () => {
        const beforeSnap = await getWritingSnapshot();
        const beforeScenes = structuredClone(beforeSnap.conversation.settings.writing.scenes);

        stub.clearQueue();
        stub.clearRequests();
        stub.enqueue({ mode: 'delay', delayMs: 8000, content: '不应被写入的延迟内容。' });

        const startRes = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
            schemaVersion: SCHEMA_VERSION,
            type: 'auxiliary',
            clientRequestId: randomUUID(),
            expectedContentRevision: currentRevision,
            content: '开始一个将被中止的生成任务。',
            writingTask: { kind: 'direct', sceneId: scene2Id },
        });
        assert.equal(startRes.status, 202, `Start delayed turn failed: ${startRes.text}`);

        // Wait briefly until stub receives request, then stop the turn
        const waitDeadline = Date.now() + 5000;
        while (stub.requests.length === 0 && Date.now() < waitDeadline) {
            await new Promise(resolve => setTimeout(resolve, 40));
        }
        const stopRes = await server.client.post(`${AGENT_API}/turns/${encodeURIComponent(startRes.data.turnId)}/stop`, {
            schemaVersion: SCHEMA_VERSION,
        });
        assert.equal(stopRes.status, 200, `POST /turns/:id/stop failed: ${stopRes.text}`);

        const terminal = await pollTurn(server.client, startRes.data.turnId);
        assert.ok(['stopped', 'interrupted', 'failed'].includes(terminal.status), `Expected stopped/interrupted turn, got ${terminal.status}`);

        const afterSnap = await getWritingSnapshot();
        assert.deepEqual(
            afterSnap.conversation.settings.writing.scenes,
            beforeScenes,
            'Manuscript scenes must remain 100% intact after cancelling an in-flight turn',
        );
    });
});
