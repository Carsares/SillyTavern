import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { compileContext } from '../public/shared/conversation/assembly/index.js';
import {
    MUTEABLE_CATEGORIES,
    NON_MUTEABLE_CATEGORIES,
    PLAN_FINGERPRINT_MISMATCH_MESSAGE,
    SLIM_MODES,
    UNIFORM_PIN_MEMORY_ERROR,
} from '../public/shared/conversation/writing-overrides.js';
import {
    MAX_HUNK_PARTS,
    applyHunkDecisions,
    buildHunks,
    composeHunks,
    sha256Hex,
    sha256HexSyncFallback,
} from '../public/modern/actions/writing-hunk.js';
import { compileWritingPlan } from '../src/conversation/runtime/writing.js';
import { summarizeOmissions } from '../src/conversation/runtime/writing-context.js';
import { prepareWriting } from '../src/conversation/workspace/writing.js';
import { createHunkController } from '../public/modern/components/writing-hunk.js';
import { renderBudgetDrawer } from '../public/modern/components/writing-budget.js';
import { renderContext } from '../public/modern/components/writing-context.js';
import { createBudgetController } from '../public/modern/routes/writing-budget.js';
import { createPeekController } from '../public/modern/routes/writing-peek.js';
import { createWave5b } from '../public/modern/routes/writing-wave5b.js';
import { createDirector } from '../public/modern/routes/writing-director.js';
import { createReview } from '../public/modern/routes/writing-review.js';
import { projectSceneTextForActor } from '../public/modern/actions/writing-director.js';
import { startFixture } from './conversation/integration/fixture.mjs';

function makeSeededRng(seed) {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

function buildAdversarialFixtureData() {
    const characters = [
        { kind: 'character', name: '林舟', data: { description: '林舟是码头巡夜人。', personality: '沉稳警觉。', scenario: '雾港夜巡。' } },
        { kind: 'character', name: '沈遥', data: { description: '沈遥暗中持有旧印信。', personality: '不动声色。', scenario: '隐秘潜伏。' } },
    ];
    const worldbooks = [{
        kind: 'worldbook',
        name: '雾港档案',
        data: {
            entries: [
                {
                    id: 'wb-secret-entry-id',
                    keys: ['灯塔'],
                    content: 'WB_OPTIONAL_SECRET_33 塔顶铜钟只敲三声。',
                    cooldown: 3,
                    duration: 2,
                    required: false,
                },
                {
                    id: 'wb-required-entry-id',
                    constant: true,
                    content: 'WB_REQUIRED_CORE_99 雾港潮汐规则必须遵守。',
                    required: true,
                },
            ],
        },
    }];

    // 12 scenes: indices 0..9 are past scenes, index 10 is activeSceneId, index 11 is future scene.
    const scenes = [];
    for (let i = 0; i < 12; i++) {
        const id = `scene-${i}`;
        const baseText = `第${i + 1}场正文：雾港夜色深沉，灯火映照石阶与潮水，远处传来隐约汽笛声与木桨拍水声。`;
        const scene = {
            id,
            title: i === 2 || i === 5 ? `SECRET_PRIVATE_TITLE_X99_${i}` : `雾港第${i + 1}场`,
            text: baseText,
        };
        if (i === 0) {
            scene.memory = { text: `PUBLIC_OLD_MEM_0 最初线索在零号船坞。`, sourceText: baseText, visibleTo: null };
        } else if (i === 1) {
            scene.memory = { text: `PUBLIC_MEM_1 码头钟楼响过一次。`, sourceText: baseText, visibleTo: null };
        } else if (i === 2) {
            // Private to Shen (filled after actor IDs exist)
            scene.memory = { text: `SECRET_MEM_SHEN_66 沈遥在暗巷藏好密信。`, sourceText: baseText, visibleTo: ['__SHEN__'] };
        } else if (i === 3) {
            // Narrator-only memory
            scene.memory = { text: `SECRET_MEM_NARRATOR_55 仅叙述者知晓幕后交易。`, sourceText: baseText, visibleTo: [] };
        } else if (i === 4) {
            // Stale memory: scene text diverges completely from sourceText
            scene.text = '第5场已彻底重写为白日集市与喧嚣人潮，与旧草稿剧情完全不同，人物关系亦全部推翻。';
            scene.memory = { text: `SECRET_STALE_MEM_44 旧版已作废的错误记忆。`, sourceText: baseText, visibleTo: null };
        } else if (i === 5) {
            // Scene with NO memory at all
        } else if (i >= 6 && i <= 9) {
            scene.memory = { text: `PUBLIC_RECENT_MEM_${i} 第${i + 1}场公开推进记录。`, sourceText: baseText, visibleTo: null };
            if (i === 9) {
                scene.progress = { rotation: 0, location: '雾港北码头', relationships: '林舟疑心未消', notes: '潮水将涨' };
            }
        } else if (i === 10) {
            // Active scene (cannot be pinned)
            scene.memory = { text: `ACTIVE_SCENE_MEM_10 当前场景记忆不可置顶。`, sourceText: baseText, visibleTo: null };
        } else if (i === 11) {
            // Future scene (cannot be pinned)
            scene.memory = { text: `FUTURE_SCENE_MEM_11 未来场景记忆不可置顶。`, sourceText: baseText, visibleTo: null };
        }
        scenes.push(scene);
    }

    const baseWriting = {
        version: 1,
        kind: 'original',
        activeSceneId: 'scene-10',
        brief: '雾港悬疑长篇大纲',
        scenes,
        taste: { enabled: true, text: 'TASTE_PROFILE_MARKER 保持克制留白，减少过度解释。' },
        sources: { characterIds: ['lin.png', 'shen.png'], worldbookIds: ['雾港档案'] },
    };
    return { characters, worldbooks, baseWriting };
}

async function setupRichWork(t, { strict = true, publicAnchor = false } = {}) {
    const app = await startFixture();
    t.after(() => app.close());
    const { services } = app.application;
    const { characters, worldbooks, baseWriting } = buildAdversarialFixtureData();

    // Create with empty visibleTo placeholder resolved after character IDs are allocated.
    const initialWriting = structuredClone(baseWriting);
    for (const s of initialWriting.scenes) {
        if (Array.isArray(s.memory?.visibleTo) && s.memory.visibleTo.includes('__SHEN__')) {
            s.memory.visibleTo = [];
        }
    }

    const { build } = prepareWriting(services, {
        title: '雾港暗潮',
        characters,
        worldbooks,
        connectionId: app.connection.id,
        writing: initialWriting,
    });
    const conversationId = services.store.createConversationWithResources(build).id;
    const path = `/conversations/${conversationId}`;
    const snap = await app.snapshot(conversationId);
    const [actorLin, actorShen] = snap.resources.find(r => r.kind === 'group').data.members;
    const bookResource = snap.resources.find(r => r.kind === 'worldbook');
    const linResource = snap.resources.find(r => r.id === actorLin);

    const configuredWriting = structuredClone(baseWriting);
    for (const s of configuredWriting.scenes) {
        if (Array.isArray(s.memory?.visibleTo) && s.memory.visibleTo.includes('__SHEN__')) {
            s.memory.visibleTo = [actorShen];
        }
    }
    configuredWriting.voice = {
        anchor: { text: 'SECRET_PRIVATE_ANCHOR_42 潮声压过铁链，短句收尾。', public: publicAnchor },
        quirks: [
            { actorId: actorLin, text: 'QUIRK_LIN 习惯先看风向再开口。' },
            { actorId: actorShen, text: 'QUIRK_SHEN_SECRET 语尾极轻，从不正面作答。' },
        ],
        allow: [],
    };
    configuredWriting.research = {
        strict,
        publicBrief: '公开卷宗：雾港今夜戒严。',
        aliases: [{ actorId: actorShen, label: '来客' }],
        facts: [
            {
                id: 'fact-public-canon',
                kind: 'canon',
                text: 'OVERRIDDEN_CANON_HOT_11 旧设定称北塔今夜熄灯。',
                visibleTo: null,
                fromSceneId: '',
                overrides: '',
                source: '旧志',
                quote: '',
                url: '',
                at: '2026-12-01T00:00:00.000Z',
            },
            {
                id: 'fact-public-adapt-hot',
                kind: 'adaptation',
                text: 'ADAPTATION_HOT_11 改编设定：北塔今夜亮起蓝灯。',
                visibleTo: null,
                fromSceneId: '',
                overrides: 'fact-public-canon',
                source: '',
                quote: '',
                url: '',
                at: '2026-12-01T00:00:01.000Z',
            },
            {
                id: 'fact-canon-covered-by-retired',
                kind: 'canon',
                text: 'OVERRIDDEN_CANON_RETIRED_22 已彻底被归档改编覆盖的旧设定。',
                visibleTo: null,
                fromSceneId: '',
                overrides: '',
                source: '旧志',
                quote: '',
                url: '',
                at: '2026-12-01T00:00:02.000Z',
            },
            {
                id: 'fact-adapt-retired',
                kind: 'adaptation',
                retired: true,
                text: 'ADAPTATION_RETIRED_22 已归档改编条目。',
                visibleTo: null,
                fromSceneId: '',
                overrides: 'fact-canon-covered-by-retired',
                source: '',
                quote: '',
                url: '',
                at: '2026-12-01T00:00:03.000Z',
            },
            {
                id: 'fact-shen-secret',
                kind: 'canon',
                text: 'SECRET_FACT_SHEN_88 沈遥实为督察署密探。',
                visibleTo: [actorShen],
                fromSceneId: 'scene-2',
                overrides: '',
                source: '密档',
                quote: '',
                url: '',
                at: '2026-12-01T00:00:04.000Z',
            },
            {
                id: 'fact-narrator-secret',
                kind: 'canon',
                text: 'SECRET_FACT_NARRATOR_77 幕后黑手藏在南仓。',
                visibleTo: [],
                fromSceneId: 'scene-3',
                overrides: '',
                source: '大纲密注',
                quote: '',
                url: '',
                at: '2026-12-01T00:00:05.000Z',
            },
            {
                id: 'fact-public-steady',
                kind: 'canon',
                text: 'PUBLIC_STEADY_FACT 码头每晚子时换防。',
                visibleTo: null,
                fromSceneId: '',
                overrides: '',
                source: '港规',
                quote: '',
                url: '',
                at: '2026-12-01T00:00:06.000Z',
            },
        ],
    };

    const saveRes = await app.api(`${path}/commands`, {
        type: 'conversation.configure',
        expectedContentRevision: 0,
        settings: { writing: configuredWriting },
    });
    assert.equal(saveRes.status, 200, JSON.stringify(saveRes.value));

    return {
        app,
        services,
        conversationId,
        path,
        actorLin,
        actorShen,
        bookResource,
        linResource,
        writing: configuredWriting,
    };
}

test('5B-1 Same-Source Parity + Zero Side Effects on Preview', async t => {
    const { app, services, conversationId, path, actorLin } = await setupRichWork(t, { strict: true });

    const beforeConv = services.store.getConversation(conversationId);
    const beforeEvents = services.store.events(conversationId, 0);
    const beforeWriting = structuredClone(beforeConv.settings.writing);
    const beforeWorldInfo = structuredClone(beforeConv.settings.worldInfo);
    const beforeTurns = services.store.listTraces(conversationId);

    const reqContent = '灯塔旁海雾渐浓，继续推进当前场景。';
    const overrides = {
        muteCategories: ['voice'],
        slimMode: 'none',
        pinMemorySceneIds: ['scene-0', 'scene-1'],
    };

    // Call preview multiple times with different overrides, including worldbook-active narrator mode
    const previewRes1 = await app.api(`${path}/writing-preview-context`, {
        expectedContentRevision: beforeConv.conversation.contentRevision,
        content: reqContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: overrides },
    });
    assert.equal(previewRes1.status, 200, JSON.stringify(previewRes1.value));

    const previewRes2 = await app.api(`${path}/writing-preview-context`, {
        content: reqContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', actorId: actorLin, contextOverrides: { slimMode: 'compact' } },
    });
    assert.equal(previewRes2.status, 200, JSON.stringify(previewRes2.value));

    const previewRes3 = await app.api(`${path}/writing-preview-context`, {
        content: reqContent,
        writingTask: { kind: 'review', sceneId: 'scene-10', taste: true, contextOverrides: { muteCategories: ['world', 'taste'] } },
    });
    assert.equal(previewRes3.status, 200, JSON.stringify(previewRes3.value));

    // Zero side effects verification
    const afterConv = services.store.getConversation(conversationId);
    const afterEvents = services.store.events(conversationId, 0);
    assert.equal(afterConv.conversation.contentRevision, beforeConv.conversation.contentRevision);
    assert.equal(afterConv.conversation.activeTurnId, null);
    assert.deepEqual(afterConv.settings.writing, beforeWriting);
    assert.deepEqual(afterConv.settings.worldInfo, beforeWorldInfo);
    assert.equal(afterEvents.length, beforeEvents.length);
    assert.equal(services.store.listTraces(conversationId).length, beforeTurns.length);
    assert.equal(app.captured.length, 0, 'Preview MUST make 0 upstream LLM requests');

    // Now run a real turn with identical inputs & overrides and verify 100% same-source parity
    const preview = previewRes1.value;
    assert.match(preview.planFingerprint, /^[0-9a-f]{64}$/);
    assert.equal(preview.contentRevision, beforeConv.conversation.contentRevision);
    assert.equal(preview.kind, 'direct');
    assert.equal(preview.sceneId, 'scene-10');
    assert.equal(preview.actorId, null);
    assert.deepEqual(preview.overrides, {
        muteCategories: ['voice'],
        slimMode: 'none',
        pinMemorySceneIds: ['scene-0', 'scene-1'],
    });
    // Voice was muted; memory pins scene-0 & scene-1 are included
    assert.ok(preview.blocks.some(b => b.category === 'voice' && b.included === false && b.reason === 'muted' && b.canMute === true));
    assert.ok(preview.blocks.some(b => b.key === 'memory:0' && b.included === true));
    assert.ok(preview.blocks.some(b => b.key === 'memory:1' && b.included === true));

    const startRes = await app.api(`${path}/turns`, {
        clientRequestId: randomUUID(),
        expectedContentRevision: beforeConv.conversation.contentRevision,
        type: 'auxiliary',
        content: reqContent,
        writingTask: {
            kind: 'direct',
            sceneId: 'scene-10',
            contextOverrides: overrides,
            expectedPlanFingerprint: preview.planFingerprint,
        },
    });
    assert.equal(startRes.status, 202, JSON.stringify(startRes.value));
    await app.wait(startRes.value.turnId);
    const turn = (await app.api(`/turns/${startRes.value.turnId}`)).value;
    assert.equal(turn.status, 'completed', JSON.stringify(turn.error));

    // Exact same-source parity checks
    assert.equal(turn.writingContext.planFingerprint, preview.planFingerprint);
    assert.deepEqual(turn.writingContext.overrides, preview.overrides);
    assert.deepEqual(turn.writingContext.pinnedMemorySceneIds, ['scene-0', 'scene-1']);
    assert.equal(turn.writingContext.estimatedTokens, preview.budget.usedTokens);
    assert.deepEqual(turn.writingContext.omittedSummary, preview.omittedSummary);
    assert.deepEqual(turn.writingContext.memoryStats, preview.memoryStats);

    const previewIncludedCategories = preview.blocks.filter(b => b.included).map(b => b.category);
    const turnMessageCategories = turn.writingContext.messages.map(m => m.source);
    assert.deepEqual(turnMessageCategories, previewIncludedCategories);

    // Confirm contextOverrides NEVER persisted into conversation.settings.writing
    const postTurnConv = services.store.getConversation(conversationId);
    assert.deepEqual(postTurnConv.settings.writing, beforeWriting);
    assert.equal(postTurnConv.settings.writing.contextOverrides, undefined);
});

test('5B-1 Hard 422 Security Rejections & Uniform Pin Error Oracle Prevention', async t => {
    const { app, conversationId, path, actorLin, actorShen } = await setupRichWork(t, { strict: true });
    const rev = (await app.snapshot(conversationId)).conversation.contentRevision;

    const previewPost = (writingTask, extra = {}) => app.api(`${path}/writing-preview-context`, {
        content: '测试输入',
        writingTask: { kind: 'direct', sceneId: 'scene-10', ...writingTask },
        ...extra,
    });
    const turnPost = (writingTask, extra = {}) => app.api(`${path}/turns`, {
        clientRequestId: randomUUID(),
        expectedContentRevision: rev,
        type: 'auxiliary',
        content: '测试输入',
        writingTask: { kind: 'direct', sceneId: 'scene-10', ...writingTask },
        ...extra,
    });

    // 1. Non-muteable categories, fact IDs, unknown values
    for (const forbidden of [...NON_MUTEABLE_CATEGORIES, 'canon', 'adaptation', 'fact-public-canon', 'unknown-cat', '', 123]) {
        const p = await previewPost({ contextOverrides: { muteCategories: [forbidden] } });
        assert.equal(p.status, 422, `preview should reject muteCategories=[${String(forbidden)}]`);
        assert.equal(p.value.error.code, 'invalid-context-overrides');

        const s = await turnPost({ contextOverrides: { muteCategories: [forbidden] } });
        assert.equal(s.status, 422, `turns should reject muteCategories=[${String(forbidden)}]`);
        assert.equal(s.value.error.code, 'invalid-context-overrides');
    }

    // 2. Malformed contextOverrides shapes & unknown keys
    for (const badOverride of [
        null,
        [],
        'compact',
        42,
        { unknownKey: true },
        { muteCategories: 'voice' },
        { muteCategories: ['voice', 'voice'] },
        { slimMode: 'ultra' },
        { slimMode: 1 },
        { pinMemorySceneIds: 'scene-0' },
        { pinMemorySceneIds: ['scene-0', 'scene-0'] },
        { pinMemorySceneIds: ['scene-0', 'scene-1', 'scene-6', 'scene-7'] }, // > 3
        { pinMemorySceneIds: [''] },
        { pinMemorySceneIds: ['x'.repeat(129)] },
        { pinMemorySceneIds: ['__proto__'] },
        { pinMemorySceneIds: ['constructor'] },
        { pinMemorySceneIds: [123] },
    ]) {
        const res = await previewPost({ contextOverrides: badOverride });
        assert.equal(res.status, 422, `should reject ${JSON.stringify(badOverride)}`);
        assert.equal(res.value.error.code, 'invalid-context-overrides');
    }

    // 3. Malformed expectedPlanFingerprint
    for (const badFp of ['', 'abc', '0'.repeat(63), '0'.repeat(65), 'A'.repeat(64), 'z'.repeat(64), 123, null]) {
        const res = await turnPost({ expectedPlanFingerprint: badFp });
        assert.equal(res.status, 422, `should reject expectedPlanFingerprint=${JSON.stringify(badFp)}`);
        assert.equal(res.value.error.code, 'invalid-plan-fingerprint');
    }

    // 4. Duplicate placement (both top-level and writingTask)
    const dupRes = await turnPost(
        { contextOverrides: { slimMode: 'balanced' } },
        { contextOverrides: { slimMode: 'compact' } },
    );
    assert.equal(dupRes.status, 422);
    assert.equal(dupRes.value.error.code, 'invalid-context-overrides');

    // 5. Uniform generic 422 message for EVERY invalid pin scenario (zero existence/staleness/auth oracle!)
    const badPinCases = [
        { label: 'nonexistent scene', task: { kind: 'direct', actorId: actorLin, contextOverrides: { pinMemorySceneIds: ['scene-does-not-exist'] } } },
        { label: 'active scene', task: { kind: 'direct', actorId: actorLin, contextOverrides: { pinMemorySceneIds: ['scene-10'] } } },
        { label: 'future scene', task: { kind: 'direct', actorId: actorLin, contextOverrides: { pinMemorySceneIds: ['scene-11'] } } },
        { label: 'no memory scene', task: { kind: 'direct', actorId: actorLin, contextOverrides: { pinMemorySceneIds: ['scene-5'] } } },
        { label: 'stale memory scene', task: { kind: 'direct', actorId: actorLin, contextOverrides: { pinMemorySceneIds: ['scene-4'] } } },
        { label: 'private Shen scene queried by Lin', task: { kind: 'direct', actorId: actorLin, contextOverrides: { pinMemorySceneIds: ['scene-2'] } } },
        { label: 'narrator-only scene queried by Shen', task: { kind: 'direct', actorId: actorShen, contextOverrides: { pinMemorySceneIds: ['scene-3'] } } },
        { label: 'private Shen scene in publicOnlyPlan', task: { kind: 'plan', contextOverrides: { pinMemorySceneIds: ['scene-2'] } } },
        { label: 'private Shen scene in publicOnlyRewrite', task: { kind: 'rewrite', contextOverrides: { pinMemorySceneIds: ['scene-2'] } } },
        { label: 'extract zero memory window', task: { kind: 'extract', contextOverrides: { pinMemorySceneIds: ['scene-0'] } } },
        { label: 'summarize zero memory window', task: { kind: 'summarize', contextOverrides: { pinMemorySceneIds: ['scene-0'] } } },
    ];
    for (const { label, task } of badPinCases) {
        const res = await previewPost(task);
        assert.equal(res.status, 422, `${label} must fail 422`);
        assert.equal(res.value.error.code, 'invalid-context-overrides', `${label} code`);
        assert.equal(res.value.error.message, UNIFORM_PIN_MEMORY_ERROR, `${label} must return uniform generic message`);
        assert.deepEqual(res.value.error.details, {}, `${label} must not leak details`);
        assert.doesNotMatch(JSON.stringify(res.value), /SECRET_PRIVATE_TITLE_X99|SECRET_MEM|scene-2|scene-3|scene-4|scene-5/);
    }

    // Starter zero-memory window rejection check (must target scene-0 as activeSceneId for starter)
    const snapBefore = await app.snapshot(conversationId);
    const starterWriting = structuredClone(snapBefore.conversation.settings.writing);
    starterWriting.activeSceneId = 'scene-0';
    // Even if scene-0 had memory, starter has 0 memory window; configure temporarily on a fresh copy via direct compileWritingPlan or API:
    const startCopy = structuredClone(snapBefore);
    startCopy.settings.writing.activeSceneId = 'scene-0';
    const starterRevs = {};
    for (const r of startCopy.resources) {
        if (r.kind === 'group' || r.kind === 'character') starterRevs[r.id] = r.revision;
    }
    assert.throws(
        () => compileWritingPlan(
            app.application.services.store,
            startCopy,
            {
                schemaVersion: 1,
                type: 'auxiliary',
                content: '生成起稿卡',
                writingTask: {
                    kind: 'starter',
                    sceneId: 'scene-0',
                    resourceRevisions: starterRevs,
                    contextOverrides: { pinMemorySceneIds: ['scene-0'] },
                },
            },
            { compile: compileContext, preflight: () => ({ connection: app.connection.data, capability: { supported: true }, chosen: {} }) },
        ),
        error => error.status === 422 && error.code === 'invalid-context-overrides' && error.message === UNIFORM_PIN_MEMORY_ERROR,
    );

    assert.equal(app.captured.length, 0);
});

test('5B-1 Strict-Perspective Adversarial Matrix + 120 Randomized Property Tests + Pin Cap Promotion + Required Worldbook Preservation', async t => {
    const { app, services, conversationId, path, actorLin, actorShen } = await setupRichWork(t, { strict: true, publicAnchor: false });
    const snapshot = services.store.getConversation(conversationId);

    // Pre-verify worldbook optional vs required muting in narrator mode
    const narratorBase = await app.api(`${path}/writing-preview-context`, {
        content: '灯塔海雾弥漫，继续叙述。',
        writingTask: { kind: 'direct', sceneId: 'scene-10' },
    });
    assert.equal(narratorBase.status, 200);
    const baseWorldBlocks = narratorBase.value.blocks.filter(b => b.category === 'world');
    assert.ok(baseWorldBlocks.some(b => b.required === true && b.canMute === false && b.included === true), 'required worldbook entry must have canMute=false');
    assert.ok(baseWorldBlocks.some(b => b.required === false && b.canMute === true && b.included === true), 'optional worldbook entry must have canMute=true');
    // Raw worldbook entry IDs must NEVER appear in preview response
    assert.doesNotMatch(JSON.stringify(narratorBase.value), /wb-secret-entry-id|wb-required-entry-id/);

    // Mute 'world' -> optional entry muted, required:true entry STILL included!
    const narratorWorldMuted = await app.api(`${path}/writing-preview-context`, {
        content: '灯塔海雾弥漫，继续叙述。',
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: { muteCategories: ['world'] } },
    });
    assert.equal(narratorWorldMuted.status, 200);
    const mutedWorldBlocks = narratorWorldMuted.value.blocks.filter(b => b.category === 'world');
    assert.ok(mutedWorldBlocks.some(b => b.required === true && b.canMute === false && b.included === true), 'muting world MUST NOT mute required:true worldbook entry');
    assert.ok(mutedWorldBlocks.some(b => b.required === false && b.canMute === true && b.included === false && b.reason === 'muted'), 'optional worldbook entry must be marked muted');

    // Verify pin promotion beyond 8-block memory cap!
    // In narrator mode, scenes 0,1,2,3,6,7,8,9 = 8 eligible memories. Add one more eligible scene (total 9) by checking scene-0 promotion:
    // Actually let's test with a dedicated 11-memory-scene snapshot via compileWritingPlan to guarantee > 8 eligible memories!
    const manyMemSnap = structuredClone(snapshot);
    manyMemSnap.settings.writing.scenes = [];
    for (let i = 0; i < 12; i++) {
        const text = `第${i + 1}场正文内容足够长以保证记忆新鲜稳定，夜雨海风与石阶灯光交错。`;
        manyMemSnap.settings.writing.scenes.push({
            id: `m-${i}`,
            title: `SECRET_PRIVATE_TITLE_X99_${i}`,
            text,
            memory: { text: `MEM_MARKER_${i} ` + '风'.repeat(700), sourceText: text, visibleTo: null },
        });
    }
    manyMemSnap.settings.writing.activeSceneId = 'm-11';
    manyMemSnap.settings.writing.research.facts = []; // avoid sceneId ref mismatch
    const dummyPreflight = () => ({
        connection: { ...app.connection.data, id: app.connection.id, revision: 1 },
        capability: { supported: true, types: ['auxiliary'], tools: false, media: [] },
        chosen: {},
    });
    const unpinnedMany = compileWritingPlan(services.store, manyMemSnap, {
        schemaVersion: 1, type: 'auxiliary', content: '继续', writingTask: { kind: 'direct', sceneId: 'm-11' },
    }, { compile: compileContext, preflight: dummyPreflight });
    const unpinnedMemIds = unpinnedMany.plan.blocks.filter(b => b.id.startsWith('writing:memory:')).map(b => b.id);
    assert.equal(unpinnedMemIds.length, 8, 'unpinned memory capped at 8 blocks');
    assert.ok(!unpinnedMemIds.includes('writing:memory:0'), 'oldest scene-0 is dropped without pin');

    const pinnedMany = compileWritingPlan(services.store, manyMemSnap, {
        schemaVersion: 1,
        type: 'auxiliary',
        content: '继续',
        writingTask: { kind: 'direct', sceneId: 'm-11', contextOverrides: { pinMemorySceneIds: ['m-0', 'm-1'] } },
    }, { compile: compileContext, preflight: dummyPreflight });
    const pinnedMemBlocks = pinnedMany.plan.blocks.filter(b => b.id.startsWith('writing:memory:'));
    const pinnedMemIds = pinnedMemBlocks.map(b => b.id);
    assert.ok(pinnedMemIds.length <= 8, 'pinned memory MUST stay <= 8 blocks');
    const totalCodePoints = pinnedMemBlocks.reduce((sum, b) => sum + Array.from(String(b.content)).length, 0);
    assert.ok(totalCodePoints <= 6000, `pinned memory MUST stay <= 6000 code points, got ${totalCodePoints}`);
    assert.ok(pinnedMemIds.includes('writing:memory:0'), 'pinned m-0 MUST be promoted into active blocks');
    assert.ok(pinnedMemIds.includes('writing:memory:1'), 'pinned m-1 MUST be promoted into active blocks');
    assert.deepEqual(pinnedMany.pinnedMemorySceneIds, ['m-0', 'm-1']);

    // Build all 6 adversarial perspectives
    const perspectives = [
        {
            name: 'strict-actor-lin',
            task: { kind: 'direct', sceneId: 'scene-10', actorId: actorLin },
            forbiddenInPreviewAndPrompt: [
                'SECRET_PRIVATE_TITLE_X99',
                'SECRET_FACT_SHEN_88',
                'SECRET_FACT_NARRATOR_77',
                'SECRET_MEM_SHEN_66',
                'SECRET_MEM_NARRATOR_55',
                'SECRET_STALE_MEM_44',
                'SECRET_PRIVATE_ANCHOR_42',
                'QUIRK_SHEN_SECRET',
                'WB_OPTIONAL_SECRET_33',
                'WB_REQUIRED_CORE_99',
                'wb-secret-entry-id',
                'OVERRIDDEN_CANON_HOT_11',
                'OVERRIDDEN_CANON_RETIRED_22',
            ],
        },
        {
            name: 'strict-actor-shen',
            task: { kind: 'direct', sceneId: 'scene-10', actorId: actorShen },
            forbiddenInPreviewAndPrompt: [
                'SECRET_PRIVATE_TITLE_X99',
                'SECRET_FACT_NARRATOR_77',
                'SECRET_MEM_NARRATOR_55',
                'SECRET_STALE_MEM_44',
                'SECRET_PRIVATE_ANCHOR_42',
                'QUIRK_LIN',
                'WB_OPTIONAL_SECRET_33',
                'WB_REQUIRED_CORE_99',
                'wb-secret-entry-id',
                'OVERRIDDEN_CANON_HOT_11',
                'OVERRIDDEN_CANON_RETIRED_22',
            ],
        },
        {
            name: 'publicOnlyRewrite',
            task: { kind: 'rewrite', sceneId: 'scene-10' },
            forbiddenInPreviewAndPrompt: [
                'SECRET_PRIVATE_TITLE_X99',
                'SECRET_FACT_SHEN_88',
                'SECRET_FACT_NARRATOR_77',
                'SECRET_MEM_SHEN_66',
                'SECRET_MEM_NARRATOR_55',
                'SECRET_STALE_MEM_44',
                'SECRET_PRIVATE_ANCHOR_42',
                'QUIRK_LIN',
                'QUIRK_SHEN_SECRET',
                'WB_OPTIONAL_SECRET_33',
                'WB_REQUIRED_CORE_99',
                'wb-secret-entry-id',
                'OVERRIDDEN_CANON_HOT_11',
                'OVERRIDDEN_CANON_RETIRED_22',
            ],
        },
        {
            name: 'publicOnlyPlan',
            task: { kind: 'plan', sceneId: 'scene-10' },
            forbiddenInPreviewAndPrompt: [
                'SECRET_PRIVATE_TITLE_X99',
                'SECRET_FACT_SHEN_88',
                'SECRET_FACT_NARRATOR_77',
                'SECRET_MEM_SHEN_66',
                'SECRET_MEM_NARRATOR_55',
                'SECRET_STALE_MEM_44',
                'SECRET_PRIVATE_ANCHOR_42',
                'QUIRK_LIN',
                'QUIRK_SHEN_SECRET',
                'WB_OPTIONAL_SECRET_33',
                'WB_REQUIRED_CORE_99',
                'wb-secret-entry-id',
                'OVERRIDDEN_CANON_HOT_11',
                'OVERRIDDEN_CANON_RETIRED_22',
            ],
        },
        {
            name: 'narrator-direct',
            task: { kind: 'direct', sceneId: 'scene-10' },
            forbiddenInPreviewAndPrompt: [
                'SECRET_STALE_MEM_44',
                'wb-secret-entry-id',
                'OVERRIDDEN_CANON_RETIRED_22',
            ],
            forbiddenInPreviewOnly: ['SECRET_PRIVATE_TITLE_X99', 'SECRET_FACT_SHEN_88', 'SECRET_MEM_SHEN_66', 'SECRET_PRIVATE_ANCHOR_42'],
        },
        {
            name: 'review-with-taste',
            task: { kind: 'review', sceneId: 'scene-10', taste: true },
            forbiddenInPreviewAndPrompt: [
                'SECRET_STALE_MEM_44',
                'wb-secret-entry-id',
                'OVERRIDDEN_CANON_RETIRED_22',
            ],
            forbiddenInPreviewOnly: ['SECRET_PRIVATE_TITLE_X99', 'SECRET_FACT_SHEN_88', 'SECRET_MEM_SHEN_66', 'TASTE_PROFILE_MARKER'],
        },
    ];

    // Capture authorized baseline candidate sets for each perspective (without overrides)
    const baselines = new Map();
    for (const p of perspectives) {
        const basePreview = await app.api(`${path}/writing-preview-context`, {
            content: '灯塔雾气重重，请执行当前任务。',
            writingTask: p.task,
        });
        assert.equal(basePreview.status, 200, `${p.name} baseline preview failed: ${JSON.stringify(basePreview.value)}`);
        const baseCompiled = compileWritingPlan(services.store, snapshot, {
            schemaVersion: 1,
            type: 'auxiliary',
            content: '灯塔雾气重重，请执行当前任务。',
            writingTask: p.task,
        }, { compile: compileContext, preflight: dummyPreflight });

        const eligibleIds = basePreview.value.availableMemoryPins.map(x => x.sceneId);
        // Under strict, availableMemoryPins labels MUST be strictly `第 N 场记忆`
        for (const pin of basePreview.value.availableMemoryPins) {
            assert.equal(pin.label, `第 ${pin.sceneIndex + 1} 场记忆`, `${p.name} strict pin label must not leak scene title`);
        }

        const baselineBlockIds = new Set(baseCompiled.plan.blocks.map(b => b.id));
        const baselineContents = new Map(baseCompiled.plan.blocks.map(b => [b.id, String(b.content)]));
        // Also allow eligible memories that might have been dropped only by 8-block cap (none dropped here since <=8)
        for (const pin of basePreview.value.availableMemoryPins) {
            baselineBlockIds.add(`writing:memory:${pin.sceneIndex}`);
        }
        baselines.set(p.name, { eligibleIds, baselineBlockIds, baselineContents });
    }

    // 120 randomized valid override/pin combinations across all 6 perspectives
    const rng = makeSeededRng(20260512);
    for (let trial = 0; trial < 120; trial++) {
        const p = perspectives[trial % perspectives.length];
        const base = baselines.get(p.name);

        const muteCategories = MUTEABLE_CATEGORIES.filter(() => rng() < 0.35);
        const slimMode = SLIM_MODES[Math.floor(rng() * SLIM_MODES.length)];
        const pinCount = Math.min(base.eligibleIds.length, Math.floor(rng() * 4)); // 0..3
        const shuffledEligible = [...base.eligibleIds].sort(() => rng() - 0.5);
        const pinMemorySceneIds = shuffledEligible.slice(0, pinCount);
        const contextOverrides = { muteCategories, slimMode, pinMemorySceneIds };

        const previewRes = await app.api(`${path}/writing-preview-context`, {
            content: '灯塔雾气重重，请执行当前任务。',
            writingTask: { ...p.task, contextOverrides },
        });
        assert.equal(previewRes.status, 200, `trial ${trial} (${p.name}) preview failed: ${JSON.stringify(previewRes.value)}`);
        const previewJson = JSON.stringify(previewRes.value);

        const compiled = compileWritingPlan(services.store, snapshot, {
            schemaVersion: 1,
            type: 'auxiliary',
            content: '灯塔雾气重重，请执行当前任务。',
            writingTask: { ...p.task, contextOverrides },
        }, { compile: compileContext, preflight: dummyPreflight });
        const promptJson = JSON.stringify(compiled.plan.messages);

        // Invariant 1: Every emitted block ID & content is a subset of authorized baseline (NEVER elevates privilege!)
        for (const block of compiled.plan.blocks) {
            assert.ok(base.baselineBlockIds.has(block.id), `trial ${trial} (${p.name}): block ${block.id} must be in baseline`);
            if (base.baselineContents.has(block.id)) {
                assert.equal(String(block.content), base.baselineContents.get(block.id), `trial ${trial} (${p.name}): content of ${block.id} must not escalate`);
            }
        }

        // Invariant 2: Preview block canMute invariants
        for (const b of previewRes.value.blocks) {
            if (b.required || NON_MUTEABLE_CATEGORIES.includes(b.category)) {
                assert.equal(b.canMute, false, `trial ${trial}: block ${b.key} (${b.category}) MUST have canMute=false`);
            } else {
                assert.ok(MUTEABLE_CATEGORIES.includes(b.category));
                assert.equal(b.canMute, true, `trial ${trial}: optional block ${b.key} must have canMute=true`);
            }
        }

        // Invariant 3: Zero secret sentinels or resurrected canons in preview OR prompt
        for (const sentinel of p.forbiddenInPreviewAndPrompt) {
            assert.ok(!previewJson.includes(sentinel), `trial ${trial} (${p.name}): preview leaked ${sentinel}`);
            assert.ok(!promptJson.includes(sentinel), `trial ${trial} (${p.name}): prompt leaked ${sentinel}`);
        }
        for (const sentinel of p.forbiddenInPreviewOnly ?? []) {
            assert.ok(!previewJson.includes(sentinel), `trial ${trial} (${p.name}): preview leaked ${sentinel}`);
        }

        // Invariant 4: Pin memory cap bounds
        const memBlocks = compiled.plan.blocks.filter(b => b.id.startsWith('writing:memory:'));
        assert.ok(memBlocks.length <= 8);
        assert.ok(memBlocks.reduce((s, b) => s + Array.from(String(b.content)).length, 0) <= 6000);
    }

    assert.equal(app.captured.length, 0, 'All 120+ preview trials MUST trigger 0 LLM requests');
});

test('5B-1 Non-strict narrator/review preview shows truncated scene title in availableMemoryPins while actor hides it', async t => {
    const { app, path, actorLin } = await setupRichWork(t, { strict: false });

    const narratorPreview = await app.api(`${path}/writing-preview-context`, {
        content: '审稿检查。',
        writingTask: { kind: 'review', sceneId: 'scene-10' },
    });
    assert.equal(narratorPreview.status, 200);
    const pin0 = narratorPreview.value.availableMemoryPins.find(p => p.sceneId === 'scene-0');
    assert.equal(pin0.label, '第 1 场·雾港第1场');

    const actorPreview = await app.api(`${path}/writing-preview-context`, {
        content: '林舟视角推进。',
        writingTask: { kind: 'direct', sceneId: 'scene-10', actorId: actorLin },
    });
    assert.equal(actorPreview.status, 200);
    const actorPin0 = actorPreview.value.availableMemoryPins.find(p => p.sceneId === 'scene-0');
    assert.equal(actorPin0.label, '第 1 场记忆');
});

test('5B-1 HTTP 409 expectedPlanFingerprint Drift Guard blocks stale sends with 0 LLM calls and 0 persisted turns', async t => {
    const { app, services, conversationId, path, linResource } = await setupRichWork(t, { strict: true });

    const getRev = () => services.store.getConversation(conversationId).conversation.contentRevision;
    const baseContent = '灯塔旁海雾渐浓，继续写下去。';
    const baseOverrides = { muteCategories: ['voice'], slimMode: 'none', pinMemorySceneIds: ['scene-0'] };

    const preview1 = await app.api(`${path}/writing-preview-context`, {
        expectedContentRevision: getRev(),
        content: baseContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: baseOverrides },
    });
    assert.equal(preview1.status, 200);
    const fp1 = preview1.value.planFingerprint;

    // Preview with mismatched expectedContentRevision -> 409
    const stalePreview = await app.api(`${path}/writing-preview-context`, {
        expectedContentRevision: getRev() + 99,
        content: baseContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10' },
    });
    assert.equal(stalePreview.status, 409);
    assert.equal(stalePreview.value.error.code, 'revision-conflict');

    const countTurns = () => services.store.events(conversationId, 0).filter(e => e.type === 'turn.accepted').length;

    // Drift 1: request.content mutated
    const driftContent = await app.api(`${path}/turns`, {
        clientRequestId: randomUUID(),
        expectedContentRevision: getRev(),
        type: 'auxiliary',
        content: baseContent + '（多加一句）',
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: baseOverrides, expectedPlanFingerprint: fp1 },
    });
    assert.equal(driftContent.status, 409);
    assert.equal(driftContent.value.error.code, 'plan-fingerprint-mismatch');
    assert.equal(driftContent.value.error.message, PLAN_FINGERPRINT_MISMATCH_MESSAGE);
    assert.equal(app.captured.length, 0);
    assert.equal(countTurns(), 0);

    // Drift 2: contextOverrides mutated
    const driftOverrides = await app.api(`${path}/turns`, {
        clientRequestId: randomUUID(),
        expectedContentRevision: getRev(),
        type: 'auxiliary',
        content: baseContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: { slimMode: 'compact' }, expectedPlanFingerprint: fp1 },
    });
    assert.equal(driftOverrides.status, 409);
    assert.equal(driftOverrides.value.error.code, 'plan-fingerprint-mismatch');
    assert.equal(app.captured.length, 0);
    assert.equal(countTurns(), 0);

    // Drift 3: bound character resource revision mutated
    const patchChar = await app.api(`/resources/${linResource.id}`, {
        expectedRevision: linResource.revision,
        data: { ...linResource.data, personality: '更加沉稳警觉。' },
    }, 'PATCH');
    assert.equal(patchChar.status, 200);
    const driftChar = await app.api(`${path}/turns`, {
        clientRequestId: randomUUID(),
        expectedContentRevision: getRev(),
        type: 'auxiliary',
        content: baseContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: baseOverrides, expectedPlanFingerprint: fp1 },
    });
    assert.equal(driftChar.status, 409);
    assert.equal(driftChar.value.error.code, 'plan-fingerprint-mismatch');
    assert.equal(app.captured.length, 0);
    assert.equal(countTurns(), 0);

    // Drift 4: connection revision mutated
    const preview2 = await app.api(`${path}/writing-preview-context`, {
        content: baseContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: baseOverrides },
    });
    assert.equal(preview2.status, 200);
    const fp2 = preview2.value.planFingerprint;
    assert.notEqual(fp2, fp1);

    const patchConn = await app.api(`/resources/${app.connection.id}`, {
        expectedRevision: app.connection.revision,
        data: { ...app.connectionData, workingBudget: app.connectionData.workingBudget - 100 },
    }, 'PATCH');
    assert.equal(patchConn.status, 200);
    const driftConn = await app.api(`${path}/turns`, {
        clientRequestId: randomUUID(),
        expectedContentRevision: getRev(),
        type: 'auxiliary',
        content: baseContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: baseOverrides, expectedPlanFingerprint: fp2 },
    });
    assert.equal(driftConn.status, 409);
    assert.equal(driftConn.value.error.code, 'plan-fingerprint-mismatch');
    assert.equal(app.captured.length, 0);
    assert.equal(countTurns(), 0);

    // Drift 5: work contentRevision mutated (scene edited)
    const preview3 = await app.api(`${path}/writing-preview-context`, {
        content: baseContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: baseOverrides },
    });
    assert.equal(preview3.status, 200);
    const fp3 = preview3.value.planFingerprint;

    const currentWriting = structuredClone(services.store.getConversation(conversationId).settings.writing);
    currentWriting.brief += '（已更新）';
    const editRes = await app.api(`${path}/commands`, {
        type: 'conversation.configure',
        expectedContentRevision: getRev(),
        settings: { writing: currentWriting },
    });
    assert.equal(editRes.status, 200);

    const driftWork = await app.api(`${path}/turns`, {
        clientRequestId: randomUUID(),
        expectedContentRevision: getRev(),
        type: 'auxiliary',
        content: baseContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: baseOverrides, expectedPlanFingerprint: fp3 },
    });
    assert.equal(driftWork.status, 409);
    assert.equal(driftWork.value.error.code, 'plan-fingerprint-mismatch');
    assert.equal(app.captured.length, 0);
    assert.equal(countTurns(), 0);

    // Finally, re-preview & send with fresh matching expectedPlanFingerprint -> succeeds!
    const freshPreview = await app.api(`${path}/writing-preview-context`, {
        expectedContentRevision: getRev(),
        content: baseContent,
        writingTask: { kind: 'direct', sceneId: 'scene-10', contextOverrides: baseOverrides },
    });
    assert.equal(freshPreview.status, 200);
    const okRes = await app.api(`${path}/turns`, {
        clientRequestId: randomUUID(),
        expectedContentRevision: getRev(),
        type: 'auxiliary',
        content: baseContent,
        writingTask: {
            kind: 'direct',
            sceneId: 'scene-10',
            contextOverrides: baseOverrides,
            expectedPlanFingerprint: freshPreview.value.planFingerprint,
        },
    });
    assert.equal(okRes.status, 202, JSON.stringify(okRes.value));
    await app.wait(okRes.value.turnId);
    const completedTurn = (await app.api(`/turns/${okRes.value.turnId}`)).value;
    assert.equal(completedTurn.status, 'completed');
    assert.equal(completedTurn.writingContext.planFingerprint, freshPreview.value.planFingerprint);
    assert.equal(app.captured.length, 1);
    assert.equal(countTurns(), 1);
});

test('5B-2 Pure Hunk Engine (writing-hunk.js) SHA-256 parity, 22+ byte-for-byte round-trips, bounded fallback & baseline guard', async () => {
    // 1. Verify both Web Crypto sha256Hex and pure-JS fallback match Node crypto bit-for-bit
    for (const sample of ['', 'hello', '雾港夜雨未歇。\r\n林舟站在灯塔下🌧️𠮷', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), '中'.repeat(500)]) {
        const expected = createHash('sha256').update(sample, 'utf8').digest('hex');
        assert.equal(await sha256Hex(sample), expected);
        assert.equal(sha256HexSyncFallback(new TextEncoder().encode(sample)), expected);
    }

    // 2. 22+ round-trip cases (all-accept === proposedText, all-keep === originalText byte-for-byte!)
    const hugeOrig = Array.from({ length: 2200 }, (_, i) => `第${i + 1}行旧稿内容。\n`).join('');
    const hugeProp = Array.from({ length: 2200 }, (_, i) => (i < 5 || i >= 2195 ? `第${i + 1}行旧稿内容。\n` : `第${i + 1}行新稿改写！\n`)).join('');
    const manyPartsOrig = Array.from({ length: 260 }, (_, i) => `稳行${i}\n变行旧${i}\n`).join('');
    const manyPartsProp = Array.from({ length: 260 }, (_, i) => `稳行${i}\n变行新${i}\n`).join('');

    const cases = [
        { name: 'empty to empty', orig: '', prop: '', expectIdentical: true },
        { name: 'empty to single line', orig: '', prop: '第一句' },
        { name: 'empty to multiline', orig: '', prop: '第一行\n第二行\n' },
        { name: 'text to empty', orig: '旧正文\n第二段', prop: '' },
        { name: 'identical multiline', orig: '甲\r\n乙\n丙', prop: '甲\r\n乙\n丙', expectIdentical: true },
        { name: 'single line edit no newline', orig: '夜雨未歇', prop: '夜雨骤歇' },
        { name: 'trailing LF added', orig: '夜雨未歇', prop: '夜雨未歇\n' },
        { name: 'trailing LF removed', orig: '夜雨未歇\n', prop: '夜雨未歇' },
        { name: 'trailing CRLF added', orig: '夜雨未歇', prop: '夜雨未歇\r\n' },
        { name: 'multiple trailing newlines', orig: '第一段\n', prop: '第一段\n\n\n' },
        { name: 'CRLF preserved across hunks', orig: '一\r\n二\r\n三\r\n四\r\n五\r\n', prop: '一\r\n二改\r\n三\r\n四改\r\n五\r\n' },
        { name: 'CRLF to LF conversion', orig: '甲\r\n乙\r\n丙\r\n', prop: '甲\n乙\n丙\n' },
        { name: 'LF to CRLF conversion', orig: '甲\n乙\n丙\n', prop: '甲\r\n乙\r\n丙\r\n' },
        { name: 'standalone CR line endings', orig: '甲\r乙\r丙', prop: '甲\r乙改\r丙' },
        { name: 'mixed CRLF/LF/no-EOF', orig: '首行\r\n次行\n末行无换行', prop: '首行\r\n次行改\n末行改无换行' },
        { name: 'emoji & surrogate pairs', orig: '雨夜🌧️灯火𠮷\n次行\n', prop: '雨夜🌩️灯火𠮷改\n次行\n' },
        { name: 'delete first line', orig: '删首行\n保留A\n保留B\n', prop: '保留A\n保留B\n' },
        { name: 'insert middle line no EOF newline', orig: '首\n尾', prop: '首\n插中\n尾' },
        { name: 'delete middle line no EOF newline', orig: '首\n删中\n尾', prop: '首\n尾' },
        { name: 'contiguous multi-line hunk merge', orig: '一\n二\n三\n四\n五\n', prop: '一\n贰\n叁\n肆\n五\n' },
        {
            name: 'multi-paragraph Chinese prose (3 hunks)',
            orig: '第一段：雾港的钟声刚落。\n\n第二段：林舟收起手电，看向北塔。\n\n第三段：石阶湿滑。\n\n第四段：沈遥没有回头。',
            prop: '第一段：雾港的钟声刚落，海风更冷。\n\n第二段：林舟收起手电，看向北塔。\n\n第三段：石阶湿滑，苔痕泛青。\n\n第四段：沈遥微微侧身，没有回头。',
        },
        { name: 'oversized >MAX_LCS_LINES bounded fallback', orig: hugeOrig, prop: hugeProp, expectBoundedFallback: true },
        { name: 'oversized >MAX_HUNK_PARTS bounded fallback', orig: manyPartsOrig, prop: manyPartsProp, expectBoundedFallback: true },
    ];
    assert.ok(cases.length >= 22);

    for (const c of cases) {
        const plan = buildHunks(c.orig, c.prop);
        assert.equal(plan.identical, Boolean(c.expectIdentical), `${c.name}: identical flag`);
        if (c.expectIdentical) {
            assert.equal(plan.hunks.length, 0, `${c.name}: 0 hunks`);
        } else {
            assert.ok(plan.hunks.length >= 1, `${c.name}: >= 1 hunk`);
        }
        if (c.expectBoundedFallback) {
            assert.equal(plan.boundedFallback, true, `${c.name}: boundedFallback must be true`);
            assert.ok(plan.hunks.length <= MAX_HUNK_PARTS / 2, `${c.name}: bounded hunk count`);
        }

        const allAccept = Object.fromEntries(plan.hunks.map(h => [h.id, 'accept']));
        const allKeep = Object.fromEntries(plan.hunks.map(h => [h.id, 'keep']));
        assert.strictEqual(composeHunks(plan, allAccept), c.prop, `${c.name}: all-accept === proposedText`);
        assert.strictEqual(composeHunks(plan, allKeep), c.orig, `${c.name}: all-keep === originalText`);
        assert.strictEqual(composeHunks(plan), c.prop, `${c.name}: default decisions === proposedText`);
    }

    // 3. Mixed accept/keep adjudication (both Map and plain object) + context lines check
    const origProse = [
        '第一行：序幕。\n',
        '第二行：灯火。\n',
        '第三行：旧句甲。\n',
        '第四行：中段衔接一。\n',
        '第五行：中段衔接二。\n',
        '第六行：中段衔接三。\n',
        '第七行：旧句乙。\n',
        '第八行：尾声一。\n',
        '第九行：尾声二。\n',
        '第十行：旧句丙。',
    ].join('');
    const propProse = [
        '第一行：序幕。\n',
        '第二行：灯火。\n',
        '第三行：新句甲。\n',
        '第四行：中段衔接一。\n',
        '第五行：中段衔接二。\n',
        '第六行：中段衔接三。\n',
        '第七行：新句乙。\n',
        '第八行：尾声一。\n',
        '第九行：尾声二。\n',
        '第十行：新句丙。',
    ].join('');

    const plan = buildHunks(origProse, propProse, { contextLines: 2 });
    assert.equal(plan.hunks.length, 3);
    assert.deepEqual(plan.hunks[0].beforeContext, ['第一行：序幕。\n', '第二行：灯火。\n']);
    assert.deepEqual(plan.hunks[0].afterContext, ['第四行：中段衔接一。\n', '第五行：中段衔接二。\n']);

    const mixedDecisions = new Map([
        ['hunk-0', 'accept'],
        ['hunk-1', 'keep'],
        ['hunk-2', 'accept'],
    ]);
    const expectedMixed = [
        '第一行：序幕。\n',
        '第二行：灯火。\n',
        '第三行：新句甲。\n',
        '第四行：中段衔接一。\n',
        '第五行：中段衔接二。\n',
        '第六行：中段衔接三。\n',
        '第七行：旧句乙。\n',
        '第八行：尾声一。\n',
        '第九行：尾声二。\n',
        '第十行：新句丙。',
    ].join('');
    assert.strictEqual(composeHunks(plan, mixedDecisions), expectedMixed);

    // 4. applyHunkDecisions SHA-256 baseline guard
    const baselineHash = await sha256Hex(origProse);
    const applied = await applyHunkDecisions({
        currentText: origProse,
        baselineHash,
        plan,
        decisions: mixedDecisions,
    });
    assert.deepEqual(applied, {
        text: expectedMixed,
        acceptedCount: 2,
        keptCount: 1,
        totalCount: 3,
        changed: true,
    });

    const allKeepApplied = await applyHunkDecisions({
        currentText: origProse,
        baselineHash,
        plan,
        decisions: { 'hunk-0': 'keep', 'hunk-1': 'keep', 'hunk-2': 'keep' },
    });
    assert.equal(allKeepApplied.text, origProse);
    assert.equal(allKeepApplied.changed, false);
    assert.equal(allKeepApplied.acceptedCount, 0);
    assert.equal(allKeepApplied.keptCount, 3);

    // Drift by a single character or trailing newline -> reject with hunk-baseline-mismatch!
    for (const drifted of [origProse + '\n', origProse.replace('灯火', '微光'), '']) {
        await assert.rejects(
            () => applyHunkDecisions({ currentText: drifted, baselineHash, plan, decisions: mixedDecisions }),
            err => err.code === 'hunk-baseline-mismatch' && /当前正文已被修改/.test(err.message),
        );
    }
});

// =========================================================================
// Pre-CR Sweep Regression Suite (P1-1 ~ P1-3, P2-2 ~ P2-5)
// =========================================================================

function makeFakeElement(tag = 'div') {
    const attrs = new Map();
    const classes = new Set();
    return {
        tagName: tag.toUpperCase(),
        value: '',
        checked: false,
        disabled: false,
        hidden: false,
        inert: false,
        innerHTML: '',
        textContent: '',
        selectionStart: 0,
        selectionEnd: 0,
        scrollTop: 0,
        scrollHeight: 0,
        isConnected: true,
        min: '1',
        max: '10000',
        options: [{ textContent: '' }],
        dataset: {},
        style: {},
        classList: {
            add: (...c) => c.forEach(x => classes.add(x)),
            remove: (...c) => c.forEach(x => classes.delete(x)),
            toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
            contains: c => classes.has(c),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: k => attrs.get(k) ?? null,
        hasAttribute: k => attrs.has(k),
        addEventListener() {},
        focus() {},
        setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
        scrollIntoView() {},
        querySelector() { return null; },
        closest() { return null; },
        contains() { return false; },
    };
}

test('Regression [P1-1]: Director strict multi-actor hunk apply preserves publicProjections/worldInfo/rotation, atomic undo restores them, and stale/conflict blocks apply', async () => {
    const elements = new Map();
    const find = sel => {
        if (!elements.has(sel)) elements.set(sel, makeFakeElement());
        return elements.get(sel);
    };
    find('[data-director-field="actor"]').value = 'char-lin';
    find('[data-director-field="words"]').value = '300';
    find('[data-director-field="steps"]').value = '1';
    find('[data-director-field="pause"]').checked = false;
    find('[data-director-field="connection"]').value = 'conn-1';

    const characters = [
        { id: 'char-lin', name: '林舟' },
        { id: 'char-shen', name: '沈遥' },
    ];
    const origText = '旧开篇：雾港钟声刚落。';
    const work = {
        id: 'work-1',
        title: '雾港',
        connectionId: 'conn-1',
        contentRevision: 1,
        characters,
        writing: {
            kind: 'original',
            brief: '简述',
            activeSceneId: 's1',
            scenes: [{
                id: 's1',
                title: '第一场',
                text: origText,
                progress: { rotation: 2, location: '码头', relationships: '', notes: '' },
            }],
            research: {
                strict: true,
                publicBrief: '雾港戒严',
                aliases: [{ actorId: 'char-lin', label: '巡夜人' }, { actorId: 'char-shen', label: '来客' }],
                facts: [{ id: 'f1', text: '密信藏在怀表夹层', visibleTo: ['char-lin'] }],
            },
        },
    };
    const view = { draft: work, connections: [{ id: 'conn-1', name: 'Stub' }], dirty: false, conflict: false, busy: '' };
    let clockCalls = 0;
    const stepWorldInfo = { turnIndex: 3, state: { 'wb:e1': { bookRevision: 1, activatedTurn: 2, activeUntil: 4, nextEligibleTurn: 6 } } };

    const api = {
        characters: async () => characters,
        createTask: () => ({
            turn: { id: 'turn-1', writingWorldInfo: stepWorldInfo, finishReason: 'stop' },
            truncated: false,
            async run() {
                return [
                    '<正文>',
                    '林舟抬手压低帽檐，目光扫过石阶。',
                    '',
                    '林舟心里暗想：绝不能让沈遥知道密信藏在怀表夹层。',
                    '</正文>',
                    '<公开可见>',
                    '巡夜人抬手压低帽檐，目光扫过石阶。',
                    '</公开可见>',
                ].join('\n');
            },
            stop() {},
        }),
    };

    const replaceText = (value, _label, updates = {}) => {
        const scene = work.writing.scenes[0];
        Object.assign(scene, updates, { text: value });
        if (updates.worldInfo) work.writing.worldInfo = structuredClone(updates.worldInfo);
    };

    const director = createDirector({
        find,
        api,
        view,
        adopt: (v, u) => replaceText(v, 'adopt', u),
        replaceText,
        showClock: () => { clockCalls++; },
        locked: () => '',
        pendingChanged: () => {},
    });
    director.setWork(work);
    await director.open();
    await director.handleAction('step');

    const slot = find('[data-hunk-slot="director"]');
    assert.match(slot.innerHTML, /data-hunk-action="apply"/);
    assert.doesNotMatch(slot.innerHTML, /data-hunk-action="apply"\s+disabled/);

    // Conflict flips -> refresh() MUST disable hunk apply button immediately
    view.conflict = true;
    director.refresh();
    assert.match(slot.innerHTML, /data-hunk-action="apply"\s+disabled/);
    const blockedClick = await director.handleHunkClick({
        target: { closest: () => ({ dataset: { hunkScope: 'director', hunkAction: 'apply' } }) },
    });
    assert.equal(blockedClick, true);
    assert.equal(work.writing.scenes[0].text, origText, 'conflicted state MUST block hunk apply');

    // Clear conflict -> stale scene text edit MUST also disable hunk apply
    view.conflict = false;
    work.writing.scenes[0].text = origText + '（手动修改）';
    director.refresh();
    assert.match(slot.innerHTML, /data-hunk-action="apply"\s+disabled/);

    // Restore baseline -> enabled again
    work.writing.scenes[0].text = origText;
    director.refresh();
    assert.doesNotMatch(slot.innerHTML, /data-hunk-action="apply"\s+disabled/);

    // Apply hunk -> preserves publicProjections, worldInfo, rotation, and calls showClock()
    await director.handleHunkClick({
        target: { closest: () => ({ dataset: { hunkScope: 'director', hunkAction: 'apply' } }) },
    });
    const appliedScene = work.writing.scenes[0];
    assert.equal(appliedScene.progress.rotation, 3, 'hunk apply MUST advance rotation');
    assert.deepEqual(appliedScene.worldInfo, stepWorldInfo, 'hunk apply MUST save worldInfo');
    assert.deepEqual(work.writing.worldInfo, stepWorldInfo, 'hunk apply MUST update writing.worldInfo');
    assert.ok(Array.isArray(appliedScene.publicProjections) && appliedScene.publicProjections.length >= 1, 'strict multi-actor hunk apply MUST populate publicProjections');
    assert.equal(clockCalls, 1, 'hunk apply MUST call showClock()');

    // Verify next actor's projected <当前场景正文> leaks ZERO private inner monologue or secret
    const projectedForShen = projectSceneTextForActor(appliedScene, { id: 'char-shen' }, true);
    assert.doesNotMatch(projectedForShen, /心里暗想|绝不能让|怀表夹层/);
    assert.match(projectedForShen, /巡夜人抬手压低帽檐/);

    // 1-step atomic undo -> restores exact pre-apply text, rotation, worldInfo, publicProjections, and calls showClock()
    await director.handleHunkClick({
        target: { closest: () => ({ dataset: { hunkScope: 'director', hunkUndo: 'director' } }) },
    });
    assert.equal(appliedScene.text, origText);
    assert.equal(appliedScene.progress.rotation, 2, 'undo MUST restore pre-apply rotation');
    assert.equal(appliedScene.worldInfo, undefined, 'undo MUST remove newly added scene worldInfo');
    assert.equal(work.writing.worldInfo, undefined, 'undo MUST remove newly added writing.worldInfo');
    assert.equal(appliedScene.publicProjections, undefined, 'undo MUST restore pre-apply publicProjections');
    assert.equal(clockCalls, 2, 'undo MUST call showClock()');
});

test('Regression [P1-1]: Review disputed hunk apply requires confirmation and cancelling leaves text & candidate intact', async () => {
    const elements = new Map();
    const find = sel => {
        if (!elements.has(sel)) elements.set(sel, makeFakeElement());
        return elements.get(sel);
    };
    const origText = '旧句甲。\n\n旧句乙。';
    const revisedText = '新句甲。\n\n旧句乙。';
    const work = {
        id: 'work-r1',
        title: '审稿测试',
        connectionId: 'conn-1',
        contentRevision: 1,
        writing: {
            kind: 'original',
            brief: '简述',
            activeSceneId: 's1',
            scenes: [{ id: 's1', title: '第一场', text: origText }],
            review: {
                checks: ['continuity'],
                instructions: '',
                maxRounds: 1,
                polish: false,
                models: { review: '', revise: '', polish: '' },
                reviewers: [{
                    name: '审稿人B',
                    instructions: '',
                    checks: ['continuity'],
                    connectionId: 'conn-1',
                    when: 'always',
                }],
            },
        },
    };
    const view = { draft: work, connections: [{ id: 'conn-1', name: 'Stub' }], dirty: false, conflict: false, busy: '' };
    const queue = [
        JSON.stringify({ status: 'fail', issues: [{ quote: '旧句甲。', evidence: '两处事实冲突', suggestion: '改为新句甲。' }] }),
        JSON.stringify({ status: 'fail', issues: [{ quote: '旧句甲。', evidence: '两处事实冲突', suggestion: '改为新句甲。' }] }),
        JSON.stringify({ replacement: '新句甲。' }),
        JSON.stringify({ status: 'pass', issues: [] }),
        JSON.stringify({ status: 'uncertain', issues: [{ quote: '旧句乙。', evidence: '分歧依据', suggestion: '待定' }] }),
    ];
    let replaceCalls = 0;
    const api = {
        createTask: () => ({
            turn: { finishReason: 'stop' },
            truncated: false,
            async run() { return queue.shift(); },
            stop() {},
        }),
    };
    const prevWindow = globalThis.window;
    let confirmAnswer = false;
    let confirmCalls = 0;
    globalThis.window = {
        confirm() { confirmCalls++; return confirmAnswer; },
    };
    try {
        const review = createReview({
            find,
            api,
            view,
            locked: () => '',
            replaceText: value => { replaceCalls++; work.writing.scenes[0].text = value; },
            changed: () => {},
            stateChanged: () => {},
        });
        review.setWork(work);
        await review.handleAction('repair');

        const slot = find('[data-hunk-slot="review"]');
        assert.match(slot.innerHTML, /data-hunk-action="apply"/);

        // Cancel confirm -> text untouched, candidate intact
        confirmAnswer = false;
        await review.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'review', hunkAction: 'apply' } }) },
        });
        assert.equal(confirmCalls, 1);
        assert.equal(replaceCalls, 0);
        assert.equal(work.writing.scenes[0].text, origText);
        assert.match(slot.innerHTML, /data-hunk-action="apply"/, 'cancelled confirm MUST keep hunk panel intact');

        // Confirm -> applies cleanly
        confirmAnswer = true;
        await review.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'review', hunkAction: 'apply' } }) },
        });
        assert.equal(confirmCalls, 2);
        assert.equal(replaceCalls, 1);
        assert.equal(work.writing.scenes[0].text, revisedText);
    } finally {
        globalThis.window = prevWindow;
    }
});

test('Regression [P1-2]: Budget getTurnAttachment dynamically filters pinMemorySceneIds per task/scene/actor and omits mismatched fingerprint', async () => {
    const work = {
        id: 'work-p12',
        writing: {
            activeSceneId: 's3',
            research: { strict: true },
            scenes: [
                { id: 's0', title: '场0', text: '正文0', memory: { text: '公开记忆0', sourceText: '正文0', visibleTo: null } },
                { id: 's1', title: '场1', text: '正文1', memory: { text: '沈遥私密记忆1', sourceText: '正文1', visibleTo: ['shen'] } },
                { id: 's2', title: '场2', text: '正文2已改写', memory: { text: '过期记忆2', sourceText: '完全不同的旧正文2内容很长很长很长', visibleTo: null } },
                { id: 's3', title: '场3', text: '正文3' },
            ],
        },
    };
    const view = { draft: work, dirty: false };
    const fp = 'a'.repeat(64);
    const budget = createBudgetController({
        find: () => makeFakeElement(),
        api: {
            previewContext: async () => ({
                planFingerprint: fp,
                budget: { usedTokens: 100, workingBudget: 1000, hardInputBudget: 2000, overBudget: false, clippedCount: 0 },
                availableMemoryPins: [{ sceneId: 's0' }, { sceneId: 's1' }],
                blocks: [],
                omittedSummary: { budget: { total: 0 }, nonBudget: { duplicateSource: 0, staleSource: 0, other: 0 }, totalUnique: 0 },
            }),
        },
        view,
        getSpec: () => ({ kind: 'direct', sceneId: 's3', content: '推进' }),
    });
    budget.setWork(work);
    budget.open('director');
    await budget.fetchPreview('director');
    // Pin both public s0 and Shen-private s1 while in narrator mode
    budget.handleChange({ dataset: { budgetPin: 's0' }, checked: true });
    budget.handleChange({ dataset: { budgetPin: 's1' }, checked: true });
    await budget.fetchPreview('director');

    // 1. Narrator direct on s3 keeps both s0 & s1 and keeps fingerprint
    const narratorAttach = budget.getTurnAttachment('director', { kind: 'direct', sceneId: 's3', content: '推进' });
    assert.deepEqual(narratorAttach.contextOverrides.pinMemorySceneIds, ['s0', 's1']);
    assert.equal(narratorAttach.expectedPlanFingerprint, fp);

    // 2. Public-only plan in strict mode drops private s1 and omits expectedPlanFingerprint
    const planAttach = budget.getTurnAttachment('director', { kind: 'plan', sceneId: 's3', content: '调度' });
    assert.deepEqual(planAttach.contextOverrides.pinMemorySceneIds, ['s0']);
    assert.equal(planAttach.expectedPlanFingerprint, undefined);

    // 3. Public-only rewrite in strict mode drops private s1
    const rewriteAttach = budget.getTurnAttachment('director', { kind: 'rewrite', sceneId: 's3', content: '重写' });
    assert.deepEqual(rewriteAttach.contextOverrides.pinMemorySceneIds, ['s0']);
    assert.equal(rewriteAttach.expectedPlanFingerprint, undefined);

    // 4. Actor 'lin' drops Shen-private s1
    const linAttach = budget.getTurnAttachment('director', { kind: 'direct', sceneId: 's3', actorId: 'lin', content: '推进' });
    assert.deepEqual(linAttach.contextOverrides.pinMemorySceneIds, ['s0']);
    assert.equal(linAttach.expectedPlanFingerprint, undefined);

    // 5. Switched to earlier scene s0 -> drops all pins (zero unexpected 422!)
    const earlierAttach = budget.getTurnAttachment('director', { kind: 'direct', sceneId: 's0', content: '推进' });
    assert.equal(earlierAttach.contextOverrides, undefined);
    assert.equal(earlierAttach.expectedPlanFingerprint, undefined);

    // 6. Zero-memory task 'extract' -> drops all pins
    const extractAttach = budget.getTurnAttachment('director', { kind: 'extract', sceneId: 's3', content: '提取' });
    assert.equal(extractAttach.contextOverrides, undefined);
});

test('Regression [P1-3]: IME isComposing / keyCode=229 inside open Cmd+K does NOT jump or close', () => {
    let jumped = '';
    const elements = new Map();
    const find = sel => {
        if (!elements.has(sel)) elements.set(sel, makeFakeElement());
        return elements.get(sel);
    };
    const prevDoc = globalThis.document;
    globalThis.document = { activeElement: null };
    try {
        const peek = createPeekController({
            find,
            view: {
                draft: {
                    id: 'w1',
                    writing: {
                        activeSceneId: 's1',
                        scenes: [
                            { id: 's1', title: '雾港码头', text: '一' },
                            { id: 's2', title: '北塔钟楼', text: '二' },
                        ],
                    },
                },
            },
            jumpToScene: id => { jumped = id; },
        });
        peek.openCmdK();
        assert.equal(peek.cmdkOpen, true);

        for (const ev of [
            { key: 'Enter', isComposing: true, preventDefault() {}, stopPropagation() {} },
            { key: 'Escape', isComposing: true, preventDefault() {}, stopPropagation() {} },
            { key: 'ArrowDown', isComposing: true, preventDefault() {}, stopPropagation() {} },
            { key: 'Enter', isComposing: false, keyCode: 229, preventDefault() {}, stopPropagation() {} },
        ]) {
            assert.equal(peek.handleKeydown(ev), false);
            assert.equal(peek.cmdkOpen, true, 'IME composing key MUST keep Cmd+K open');
            assert.equal(jumped, '', 'IME composing key MUST NOT jump scene');
        }
    } finally {
        globalThis.document = prevDoc;
    }
});

test('Regression [P2-2]: Hunk onApply error preserves hunk panel & displays error without clearing candidate', async () => {
    const slot = makeFakeElement();
    const undoSlot = makeFakeElement();
    const find = sel => (sel === '[data-hunk-slot="review"]' ? slot : undoSlot);
    const scene = { id: 's1', text: '旧句一\n旧句二' };

    const hunk = createHunkController({
        scope: 'review',
        find,
        getCurrentScene: () => scene,
        canApply: () => true,
        onApply() {
            throw new Error('作品总大小超过 16 MiB 上限');
        },
        onUndo() {},
    });
    hunk.setCandidate({ sceneId: 's1', originalText: '旧句一\n旧句二', proposedText: '新句一\n旧句二' });
    assert.match(slot.innerHTML, /data-hunk-action="apply"/);

    await hunk.handleClick({
        target: { closest: () => ({ dataset: { hunkScope: 'review', hunkAction: 'apply' } }) },
    });
    assert.match(slot.innerHTML, /data-hunk-error="review"/, 'error MUST render inside intact hunk panel');
    assert.match(slot.innerHTML, /16 MiB/, 'error message MUST be displayed');
    assert.match(slot.innerHTML, /data-hunk-action="apply"/, 'hunk panel MUST remain intact on apply failure');
    assert.equal(hunk.hasUndo, false, 'failed apply MUST NOT create undo entry');
});

test('Regression [P2-3]: Muted omission count > 0 in summarizeOmissions & budget drawer, plus Chinese muted label in context audit', () => {
    const summaryNoMute = summarizeOmissions([
        { id: 'world:b:1', reason: 'budget' },
        { id: 'derived:1', reason: 'duplicate-source' },
    ]);
    assert.equal(summaryNoMute.muted, undefined);

    const summaryMuted = summarizeOmissions([
        { id: 'writing:voice', reason: 'muted' },
        { id: 'world:b:1', reason: 'muted' },
    ]);
    assert.equal(summaryMuted.muted, 2);

    const drawerHtml = renderBudgetDrawer({
        scope: 'director',
        preview: {
            budget: { usedTokens: 500, workingBudget: 2000, hardInputBudget: 4000, overBudget: false, clippedCount: 0 },
            omittedSummary: summaryMuted,
            blocks: [
                { key: 'voice', category: 'voice', label: '文风与语癖参考', required: false, canMute: true, included: false, clipped: false, estimatedTokens: 80, reason: 'muted' },
                { key: 'world:0', category: 'world', label: '世界书条目 #1', required: false, canMute: true, included: false, clipped: false, estimatedTokens: 120, reason: 'muted' },
            ],
            availableMemoryPins: [],
            muteableCategories: [],
        },
        overrides: { slimMode: 'none', muteCategories: ['voice', 'world'], pinMemorySceneIds: [] },
        loading: false,
        error: '',
        driftNotice: '',
        dirty: false,
        hasOverrides: true,
    });
    assert.match(drawerHtml, /已静音 2 项/);

    const contextHtml = renderContext({
        kind: 'direct',
        mode: 'chat',
        messages: [],
        skills: [],
        estimatedTokens: 100,
        budget: { workingBudget: 1000, hardInputBudget: 2000, safetyTokens: 200 },
        omitted: [{ source: 'voice', reason: 'muted' }],
        truncated: false,
        calibration: { calibrated: false, method: 'est' },
        omittedSummary: summaryMuted,
    });
    assert.match(contextHtml, /本次已静音/);
    assert.doesNotMatch(contextHtml, /（muted）/);
});

test('Regression [P2-4]: Review summary strip updates on scene switch and omits dead locate buttons when quote missing', async () => {
    const elements = new Map();
    const find = sel => {
        if (!elements.has(sel)) elements.set(sel, makeFakeElement());
        return elements.get(sel);
    };
    const work = {
        id: 'work-p24',
        title: '摘要条测试',
        connectionId: 'conn-1',
        contentRevision: 1,
        writing: {
            kind: 'original',
            brief: '简述',
            activeSceneId: 's1',
            scenes: [
                { id: 's1', title: '第一场·码头', text: '旧句甲存在于本场。\n\n旧句乙也存在于本场。' },
                { id: 's2', title: '第二场·钟楼', text: '完全不同的第二场正文。' },
            ],
            review: { checks: ['continuity'], instructions: '', maxRounds: 1, polish: false, models: { review: '', revise: '', polish: '' } },
        },
    };
    const view = { draft: work, connections: [{ id: 'conn-1', name: 'Stub' }], dirty: false, conflict: false, busy: '' };
    const queue = [
        JSON.stringify({ status: 'fail', issues: [{ quote: '旧句甲存在于本场。', evidence: '依据1', suggestion: '改1' }] }),
        JSON.stringify({ replacement: '返修后新句甲。' }),
        JSON.stringify({
            status: 'fail',
            issues: [
                { quote: '旧句乙也存在于本场。', evidence: '仍在原稿中', suggestion: '改乙' },
                { quote: '返修后新句甲。', evidence: '仅在候选稿中不在原稿', suggestion: '改新甲' },
            ],
        }),
    ];
    const api = {
        createTask: () => ({
            turn: { finishReason: 'stop' },
            truncated: false,
            async run() { return queue.shift(); },
            stop() {},
        }),
    };
    const review = createReview({
        find,
        api,
        view,
        locked: () => '',
        replaceText: () => {},
        changed: () => {},
        stateChanged: () => {},
    });
    review.setWork(work);
    await review.handleAction('repair');

    const strip = find('[data-review-summary-strip]');
    assert.equal(strip.hidden, false);
    // Only the quote present in currentScene().text renders a locate button; revised-only quote has NO locate button
    assert.equal((strip.innerHTML.match(/data-review-action="locate-quote"/g) || []).length, 1);

    // Switch scene -> refresh() MUST hide locate buttons and label original scene title
    work.writing.activeSceneId = 's2';
    review.refresh();
    assert.equal((strip.innerHTML.match(/data-review-action="locate-quote"/g) || []).length, 0);
    assert.match(strip.innerHTML, /所属场景：第一场·码头/);
});

test('Regression [P2-5]: Muting world preserves subset monotonicity with mutually-exclusive group and recursively-triggered required:true entry', async t => {
    const app = await startFixture();
    t.after(() => app.close());
    const { services } = app.application;
    const { build } = prepareWriting(services, {
        title: '世界书单调性测试',
        characters: [{ kind: 'character', name: '林舟', data: { description: '巡夜人' } }],
        worldbooks: [{
            kind: 'worldbook',
            name: '互斥与递归世界书',
            data: {
                entries: [
                    // Higher priority optional entry wins group 'weather' in unmuted baseline
                    { id: 'opt-winner', keys: ['灯塔'], group: 'weather', priority: 20, required: false, content: 'OPT_WINNER 触发关键词：密约暗号' },
                    // Lower priority required:true entry is BLOCKED by opt-winner in unmuted baseline -> MUST NOT be promoted when muting 'world'!
                    { id: 'req-blocked', keys: ['灯塔'], group: 'weather', priority: 1, required: true, content: 'REQ_BLOCKED_MUST_NOT_PROMOTE' },
                    // Recursively-triggered required:true entry activated by opt-winner -> MUST remain included when muting 'world'!
                    { id: 'req-recursive', keys: ['密约暗号'], recursive: true, priority: 5, required: true, content: 'REQ_RECURSIVE_MUST_STAY' },
                ],
            },
        }],
        connectionId: app.connection.id,
        writing: {
            version: 1,
            kind: 'original',
            brief: '简述',
            activeSceneId: 's1',
            scenes: [{ id: 's1', title: '场1', text: '灯塔夜雾。' }],
            sources: { characterIds: ['lin.png'], worldbookIds: ['互斥与递归世界书'] },
        },
    });
    const conversationId = services.store.createConversationWithResources(build).id;
    const snapshot = services.store.getConversation(conversationId);
    const dummyPreflight = () => ({
        connection: { ...app.connection.data, id: app.connection.id, revision: 1 },
        capability: { supported: true, types: ['auxiliary'], tools: false, media: [] },
        chosen: {},
    });

    const unmuted = compileWritingPlan(services.store, snapshot, {
        schemaVersion: 1, type: 'auxiliary', content: '灯塔雾浓', writingTask: { kind: 'direct', sceneId: 's1' },
    }, { compile: compileContext, preflight: dummyPreflight });
    const unmutedWorldIds = unmuted.plan.blocks.filter(b => b.id.startsWith('world:')).map(b => b.id);
    assert.ok(unmutedWorldIds.some(id => id.endsWith(':opt-winner')));
    assert.ok(unmutedWorldIds.some(id => id.endsWith(':req-recursive')));
    assert.ok(!unmutedWorldIds.some(id => id.endsWith(':req-blocked')), 'baseline must block req-blocked');

    const muted = compileWritingPlan(services.store, snapshot, {
        schemaVersion: 1,
        type: 'auxiliary',
        content: '灯塔雾浓',
        writingTask: { kind: 'direct', sceneId: 's1', contextOverrides: { muteCategories: ['world'] } },
    }, { compile: compileContext, preflight: dummyPreflight });
    const mutedWorldIds = muted.plan.blocks.filter(b => b.id.startsWith('world:')).map(b => b.id);
    assert.ok(!mutedWorldIds.some(id => id.endsWith(':opt-winner')), 'optional world entry must be muted');
    assert.ok(!mutedWorldIds.some(id => id.endsWith(':req-blocked')), 'muting world MUST NOT promote blocked group entry');
    assert.ok(mutedWorldIds.some(id => id.endsWith(':req-recursive')), 'muting world MUST preserve recursively-triggered required:true entry');
    for (const id of mutedWorldIds) {
        assert.ok(unmutedWorldIds.includes(id), `subset monotonicity violated: ${id} not in unmuted baseline`);
    }
});

// =========================================================================
// Formal R1 Claude CR Regression Suite (W5B-R1-01 ~ W5B-R1-06)
// =========================================================================

test('Regression [W5B-R1-01]: Director hunk undo rolls back text & rotation while preserving hand-edited scene.progress text fields and rewrite leaves progress/worldInfo untouched', async () => {
    const makeDirectorHarness = ({ initialProgress, initialWorldInfo } = {}) => {
        const elements = new Map();
        const find = sel => {
            if (!elements.has(sel)) elements.set(sel, makeFakeElement());
            return elements.get(sel);
        };
        find('[data-director-field="actor"]').value = '';
        find('[data-director-field="words"]').value = '300';
        find('[data-director-field="steps"]').value = '1';
        find('[data-director-field="pause"]').checked = false;
        find('[data-director-field="connection"]').value = 'conn-1';

        const origText = '第一段：雾港夜色正沉。';
        const scene = {
            id: 's1',
            title: '第一场',
            text: origText,
            ...(initialProgress !== undefined ? { progress: structuredClone(initialProgress) } : {}),
            ...(initialWorldInfo !== undefined ? { worldInfo: structuredClone(initialWorldInfo) } : {}),
        };
        const work = {
            id: 'work-r101',
            title: '雾港',
            connectionId: 'conn-1',
            contentRevision: 1,
            characters: [],
            writing: {
                kind: 'original',
                brief: '简述',
                activeSceneId: 's1',
                scenes: [scene],
                ...(initialWorldInfo !== undefined ? { worldInfo: structuredClone(initialWorldInfo) } : {}),
            },
        };
        const view = { draft: work, connections: [{ id: 'conn-1', name: 'Stub' }], dirty: false, conflict: false, busy: '' };
        let clockCalls = 0;
        let stepReply = '新续写：北塔灯火忽明忽暗。';
        const api = {
            characters: async () => [],
            createTask: () => ({
                turn: { id: 'turn-r101', writingWorldInfo: { turnIndex: 5, state: {} }, finishReason: 'stop' },
                truncated: false,
                async run() { return stepReply; },
                stop() {},
            }),
        };
        const replaceText = (value, _label, updates = {}) => {
            Object.assign(scene, updates, { text: value });
            if (updates.worldInfo) work.writing.worldInfo = structuredClone(updates.worldInfo);
        };
        const director = createDirector({
            find,
            api,
            view,
            adopt: (v, u) => replaceText(v, 'adopt', u),
            replaceText,
            showClock: () => { clockCalls++; },
            locked: () => '',
            pendingChanged: () => {},
        });
        director.setWork(work);
        return { director, work, scene, find, origText, setReply: r => { stepReply = r; }, getClockCalls: () => clockCalls };
    };

    // Case A: Existing scene.progress -> apply hunk -> hand-edit location/relationships/notes -> undo
    {
        const h = makeDirectorHarness({
            initialProgress: { rotation: 2, location: '旧码头', relationships: '初遇', notes: '风急' },
        });
        await h.director.open();
        await h.director.handleAction('step');
        await h.director.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'director', hunkAction: 'apply' } }) },
        });
        assert.equal(h.scene.progress.rotation, 3);

        // Author hand-edits progress text fields after hunk apply
        h.scene.progress.location = '北塔顶层';
        h.scene.progress.relationships = '林舟已起疑';
        h.scene.progress.notes = '怀表停在子时';

        await h.director.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'director', hunkUndo: 'director' } }) },
        });
        assert.equal(h.scene.text, h.origText);
        assert.equal(h.scene.progress.rotation, 2, 'rotation MUST roll back to pre-apply value');
        assert.equal(h.scene.progress.location, '北塔顶层', 'hand-edited location MUST be preserved');
        assert.equal(h.scene.progress.relationships, '林舟已起疑', 'hand-edited relationships MUST be preserved');
        assert.equal(h.scene.progress.notes, '怀表停在子时', 'hand-edited notes MUST be preserved');
        assert.equal(h.getClockCalls(), 2, 'showClock MUST be called on apply and undo');
    }

    // Case B: No initial scene.progress -> apply hunk -> hand-edit notes -> undo keeps progress with rotation 0
    {
        const h = makeDirectorHarness();
        await h.director.open();
        await h.director.handleAction('step');
        await h.director.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'director', hunkAction: 'apply' } }) },
        });
        assert.equal(h.scene.progress.rotation, 1);
        h.scene.progress.notes = '临时手记';

        await h.director.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'director', hunkUndo: 'director' } }) },
        });
        assert.equal(h.scene.text, h.origText);
        assert.deepEqual(h.scene.progress, { rotation: 0, location: '', relationships: '', notes: '临时手记' });
    }

    // Case C: No initial scene.progress -> apply hunk -> NO hand-edits -> undo removes scene.progress cleanly
    {
        const h = makeDirectorHarness();
        await h.director.open();
        await h.director.handleAction('step');
        await h.director.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'director', hunkAction: 'apply' } }) },
        });
        await h.director.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'director', hunkUndo: 'director' } }) },
        });
        assert.equal(h.scene.text, h.origText);
        assert.equal(h.scene.progress, undefined);
    }

    // Case D: Rewrite mode hunk undo NEVER touches scene.progress or worldInfo
    {
        const initWi = { turnIndex: 4, state: {} };
        const h = makeDirectorHarness({
            initialProgress: { rotation: 2, location: '旧码头', relationships: '', notes: '' },
            initialWorldInfo: initWi,
        });
        await h.director.open();
        const editor = h.find('[data-writing-field="text"]');
        editor.selectionStart = 0;
        editor.selectionEnd = h.origText.length;
        h.find('[data-director-field="rewrite"]').value = '改得更冷峻';
        h.setReply('第一段：雾港寒夜如铁。');
        await h.director.handleAction('rewrite');
        await h.director.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'director', hunkAction: 'apply' } }) },
        });
        h.scene.progress.location = '改写后手改地点';
        h.scene.progress.rotation = 9;
        await h.director.handleHunkClick({
            target: { closest: () => ({ dataset: { hunkScope: 'director', hunkUndo: 'director' } }) },
        });
        assert.equal(h.scene.text, h.origText);
        assert.deepEqual(h.scene.progress, { rotation: 9, location: '改写后手改地点', relationships: '', notes: '' });
        assert.deepEqual(h.scene.worldInfo, initWi);
        assert.deepEqual(h.work.writing.worldInfo, initWi);
    }
});

test('Regression [W5B-R1-02]: Hunk undo respects canUndo guard and preserves undo state & error message when onUndo throws', async () => {
    const slot = makeFakeElement();
    const undoSlot = makeFakeElement();
    const find = sel => (sel === '[data-hunk-slot="director"]' ? slot : undoSlot);
    const scene = { id: 's1', text: '旧句一\n旧句二' };
    let allowUndo = true;
    let shouldThrow = true;
    let undoCalls = 0;

    const hunk = createHunkController({
        scope: 'director',
        find,
        getCurrentScene: () => scene,
        canApply: () => true,
        canUndo: () => allowUndo,
        onApply(text) {
            scene.text = text;
            return true;
        },
        onUndo(text) {
            undoCalls++;
            if (shouldThrow) throw new Error('作品将超过 16 MiB，请先减少版本、分支或检查点，再进行此操作。');
            scene.text = text;
        },
    });

    hunk.setCandidate({ sceneId: 's1', originalText: '旧句一\n旧句二', proposedText: '新句一\n旧句二' });
    await hunk.handleClick({
        target: { closest: () => ({ dataset: { hunkScope: 'director', hunkAction: 'apply' } }) },
    });
    assert.equal(scene.text, '新句一\n旧句二');
    assert.equal(hunk.hasUndo, true);
    assert.doesNotMatch(undoSlot.innerHTML, /data-hunk-undo="director"\s+disabled/);

    // canUndo() === false disables button AND blocks click
    allowUndo = false;
    hunk.syncState();
    assert.match(undoSlot.innerHTML, /data-hunk-undo="director"\s+disabled/);
    await hunk.handleClick({
        target: { closest: () => ({ dataset: { hunkScope: 'director', hunkUndo: 'director' } }) },
    });
    assert.equal(undoCalls, 0, 'canUndo() === false MUST block onUndo');
    assert.equal(hunk.hasUndo, true, 'blocked undo MUST keep undo state');

    // Re-enable canUndo, trigger throwing onUndo -> preserves undo & surfaces error
    allowUndo = true;
    hunk.syncState();
    await hunk.handleClick({
        target: { closest: () => ({ dataset: { hunkScope: 'director', hunkUndo: 'director' } }) },
    });
    assert.equal(undoCalls, 1);
    assert.equal(hunk.hasUndo, true, 'throwing onUndo MUST preserve undo state');
    assert.equal(scene.text, '新句一\n旧句二');
    assert.match(undoSlot.innerHTML, /data-hunk-undo-error="director"/);
    assert.match(undoSlot.innerHTML, /16 MiB/);

    // Subsequent retry succeeds cleanly and clears undo + error
    shouldThrow = false;
    await hunk.handleClick({
        target: { closest: () => ({ dataset: { hunkScope: 'director', hunkUndo: 'director' } }) },
    });
    assert.equal(undoCalls, 2);
    assert.equal(hunk.hasUndo, false);
    assert.equal(scene.text, '旧句一\n旧句二');
    assert.equal(undoSlot.hidden, true);
});

test('Regression [W5B-R1-03]: Wave5b top-level IME composition guard prevents Escape during composition from closing Cmd+K or underlying peek/budget drawers', () => {
    const elements = new Map();
    const find = sel => {
        if (!elements.has(sel)) elements.set(sel, makeFakeElement());
        return elements.get(sel);
    };
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.document = { activeElement: null, addEventListener() {}, removeEventListener() {} };
    globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }) };
    try {
        const view = {
            draft: {
                id: 'w-ime',
                writing: {
                    activeSceneId: 's1',
                    scenes: [
                        { id: 's1', title: '第一场', text: '一' },
                        { id: 's2', title: '第二场', text: '二' },
                    ],
                },
            },
        };
        const wave5b = createWave5b({
            find,
            api: { previewContext: async () => ({}) },
            view,
            getDirector: () => null,
            getReview: () => null,
            chooseScene: () => {},
        });
        wave5b.setWork(view.draft);
        wave5b.peek.openPeek('s2');
        wave5b.peek.openCmdK();
        assert.equal(wave5b.peek.peekSceneId, 's2');
        assert.equal(wave5b.peek.cmdkOpen, true);

        let prevented = false;
        const res1 = wave5b.handleKeydown({
            key: 'Escape',
            isComposing: true,
            preventDefault() { prevented = true; },
            stopPropagation() {},
        });
        assert.equal(res1, false);
        assert.equal(prevented, false);
        assert.equal(wave5b.peek.cmdkOpen, true, 'IME composing Escape MUST leave Cmd+K open');
        assert.equal(wave5b.peek.peekSceneId, 's2', 'IME composing Escape MUST NOT fall through to close peek pane');

        const res2 = wave5b.handleKeydown({
            key: 'Escape',
            isComposing: false,
            keyCode: 229,
            preventDefault() { prevented = true; },
            stopPropagation() {},
        });
        assert.equal(res2, false);
        assert.equal(wave5b.peek.cmdkOpen, true);
        assert.equal(wave5b.peek.peekSceneId, 's2');
        wave5b.dispose();
    } finally {
        globalThis.document = prevDoc;
        globalThis.window = prevWin;
    }
});

test('Regression [W5B-R1-04]: Hunk and Budget drawers preserve scrollTop & focus across re-renders and hunk closeDrawer re-queries detached opener', async () => {
    const prevDoc = globalThis.document;
    try {
        // 1. Hunk controller scroll, focus, and detached opener recovery on closeDrawer
        const hunkState = {
            panel: { scrollTop: 180 },
            activeBtn: { dataset: { hunkId: 'hunk-0', hunkDecision: 'keep' }, disabled: false, focused: 0, focus() { this.focused++; } },
            openBtn: { dataset: { hunkAction: 'open-drawer' }, isConnected: true, focused: 0, focus() { this.focused++; } },
        };
        const slot = {
            ...makeFakeElement(),
            contains: el => el === hunkState.activeBtn,
            querySelector: sel => {
                if (sel === '.writing-hunk-panel') return hunkState.panel;
                if (sel === '[data-hunk-id="hunk-0"][data-hunk-decision="keep"]') return hunkState.activeBtn;
                if (sel === '[data-hunk-action="open-drawer"]') return hunkState.openBtn;
                return null;
            },
        };
        const undoSlot = makeFakeElement();
        const hunk = createHunkController({
            scope: 'review',
            find: sel => (sel === '[data-hunk-slot="review"]' ? slot : undoSlot),
            getCurrentScene: () => ({ id: 's1', text: '旧一\n旧二' }),
            canApply: () => true,
            onApply: () => true,
            onUndo: () => {},
        });
        hunk.setCandidate({ sceneId: 's1', originalText: '旧一\n旧二', proposedText: '新一\n旧二' });

        // Open drawer with an opener that becomes detached after innerHTML replacement
        const detachedOpener = { dataset: { hunkScope: 'review', hunkAction: 'open-drawer' }, isConnected: false, focus() { throw new Error('must not focus detached opener'); } };
        await hunk.handleClick({ target: { closest: () => detachedOpener } });
        assert.equal(hunk.isDrawerOpen, true);

        // Simulate scrolled drawer with focus on hunk-0 keep decision button -> click re-renders
        hunkState.panel.scrollTop = 240;
        globalThis.document = { activeElement: hunkState.activeBtn };
        const freshPanel = { scrollTop: 0 };
        const originalQuery = slot.querySelector;
        slot.querySelector = sel => {
            if (sel === '.writing-hunk-panel') return slot.innerHTML.includes('is-keep') ? freshPanel : hunkState.panel;
            return originalQuery(sel);
        };
        await hunk.handleClick({
            target: { closest: () => ({ dataset: { hunkScope: 'review', hunkId: 'hunk-0', hunkDecision: 'keep' } }) },
        });
        assert.equal(freshPanel.scrollTop, 240, 'hunk re-render MUST preserve drawer scrollTop');
        assert.equal(hunkState.activeBtn.focused, 1, 'hunk re-render MUST restore focus to matching decision button');

        // Close drawer -> opener was detached, so MUST re-query [data-hunk-action="open-drawer"] and focus it
        hunk.closeDrawer({ restoreFocus: true });
        assert.equal(hunk.isDrawerOpen, false);
        assert.equal(hunkState.openBtn.focused, 1, 'closeDrawer MUST re-query and focus live open-drawer button');

        // 2. Budget drawer scroll & focus preservation across loading=true -> loading=false
        const bodyEl = { scrollTop: 310 };
        const muteInput = { dataset: { budgetMute: 'voice' }, disabled: false, focused: 0, focus() { this.focused++; } };
        const drawerHost = {
            ...makeFakeElement(),
            contains: el => el === muteInput,
            querySelector: sel => {
                if (sel === '.writing-budget-drawer-body') return bodyEl;
                if (sel === '[data-budget-mute="voice"]') {
                    return { ...muteInput, disabled: drawerHost.innerHTML.includes('data-budget-mute="voice" checked disabled'), focus: () => { muteInput.focused++; } };
                }
                return null;
            },
        };
        const work = { id: 'w-b4', writing: { activeSceneId: 's1', scenes: [{ id: 's1', title: '场1', text: '正文' }] } };
        const budget = createBudgetController({
            find: sel => (sel === '[data-wave5b-budget-host]' ? drawerHost : makeFakeElement()),
            api: {
                previewContext: async () => ({
                    planFingerprint: 'b'.repeat(64),
                    budget: { usedTokens: 100, workingBudget: 1000, hardInputBudget: 2000, overBudget: false, clippedCount: 0 },
                    availableMemoryPins: [],
                    blocks: [],
                    omittedSummary: { budget: { total: 0 }, nonBudget: { duplicateSource: 0, staleSource: 0, other: 0 }, totalUnique: 0 },
                }),
            },
            view: { draft: work, dirty: false },
            getSpec: () => ({ kind: 'direct', sceneId: 's1', content: '推进' }),
        });
        budget.setWork(work);
        budget.open('director');
        await budget.fetchPreview('director');

        globalThis.document = { activeElement: muteInput };
        bodyEl.scrollTop = 310;
        budget.handleChange({ dataset: { budgetMute: 'voice' }, checked: true });
        // During loading=true render, scrollTop stays 310 and pending focus is retained until loading completes
        assert.equal(bodyEl.scrollTop, 310);
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(bodyEl.scrollTop, 310, 'budget drawer MUST preserve scrollTop after async preview refresh');
        assert.ok(muteInput.focused >= 1, 'budget drawer MUST restore focus to toggled control once loading finishes');
    } finally {
        globalThis.document = prevDoc;
    }
});

test('Regression [W5B-R1-05]: Director previewSpec includes accumulated un-adopted steps & previousTurnId and budget forwards & matches previousTurnId', async () => {
    const elements = new Map();
    const find = sel => {
        if (!elements.has(sel)) elements.set(sel, makeFakeElement());
        return elements.get(sel);
    };
    find('[data-director-field="actor"]').value = '';
    find('[data-director-field="words"]').value = '300';
    find('[data-director-field="steps"]').value = '1';
    find('[data-director-field="pause"]').checked = false;
    find('[data-director-field="connection"]').value = 'conn-1';

    const work = {
        id: 'work-r105',
        title: '雾港',
        connectionId: 'conn-1',
        contentRevision: 2,
        characters: [],
        writing: {
            kind: 'original',
            brief: '简述',
            activeSceneId: 's1',
            scenes: [{ id: 's1', title: '第一场', text: '旧正文。' }],
        },
    };
    const view = { draft: work, connections: [{ id: 'conn-1', name: 'Stub' }], dirty: false, conflict: false, busy: '' };
    const previewRequests = [];
    const createdSpecs = [];
    const fpStep2 = 'c'.repeat(64);
    let stepIndex = 0;

    let director;
    const api = {
        characters: async () => [],
        previewContext: async (_workId, body) => {
            previewRequests.push(body);
            return {
                planFingerprint: fpStep2,
                budget: { usedTokens: 220, workingBudget: 2000, hardInputBudget: 4000, overBudget: false, clippedCount: 0 },
                availableMemoryPins: [],
                blocks: [],
                omittedSummary: { budget: { total: 0 }, nonBudget: { duplicateSource: 0, staleSource: 0, other: 0 }, totalUnique: 0 },
            };
        },
        createTask: (_draft, spec) => {
            createdSpecs.push(spec);
            stepIndex++;
            return {
                turn: { id: `turn-step-${stepIndex}`, writingWorldInfo: { turnIndex: stepIndex, state: {} }, finishReason: 'stop' },
                truncated: false,
                async run() { return `第${stepIndex}步生成的未采纳新稿。`; },
                stop() {},
            };
        },
    };
    const budget = createBudgetController({
        find,
        api,
        view,
        getSpec: scope => (scope === 'director' ? director.previewSpec() : null),
    });
    director = createDirector({
        find,
        api,
        view,
        adopt: () => {},
        replaceText: () => {},
        showClock: () => {},
        locked: () => '',
        pendingChanged: () => {},
        budget,
    });
    budget.setWork(work);
    director.setWork(work);
    await director.open();

    // Run step 1 (leave un-adopted in ready phase)
    await director.handleAction('step');
    const step2PreviewSpec = director.previewSpec();
    assert.equal(step2PreviewSpec.previousTurnId, 'turn-step-1', 'previewSpec MUST include previousTurnId from un-adopted step 1');
    assert.match(step2PreviewSpec.content, /<接在正文后的新稿>[\s\S]*第1步生成的未采纳新稿。/, 'previewSpec MUST include accumulated un-adopted steps');

    // Preview step 2 through budget controller -> forwards previousTurnId to API
    await budget.fetchPreview('director');
    assert.equal(previewRequests.length, 1);
    assert.equal(previewRequests[0].writingTask.previousTurnId, 'turn-step-1');

    // Mismatched previousTurnId MUST NOT attach expectedPlanFingerprint
    const mismatchedAttach = budget.getTurnAttachment('director', { ...step2PreviewSpec, previousTurnId: 'turn-other' });
    assert.equal(mismatchedAttach.expectedPlanFingerprint, undefined);

    // Executing step 2 MUST attach matching expectedPlanFingerprint for 409 drift protection!
    await director.handleAction('step');
    assert.equal(createdSpecs.length, 2);
    assert.equal(createdSpecs[1].previousTurnId, 'turn-step-1');
    assert.equal(createdSpecs[1].expectedPlanFingerprint, fpStep2);
});

test('Regression [W5B-R1-06]: Changing overrides while preview fetch is in-flight immediately invalidates old planFingerprint', async () => {
    const work = {
        id: 'work-r106',
        writing: {
            activeSceneId: 's1',
            scenes: [{ id: 's1', title: '场1', text: '正文' }],
        },
    };
    const view = { draft: work, dirty: false };
    const fp1 = '1'.repeat(64);
    const fp2 = '2'.repeat(64);
    let deferNext = false;
    let resolveDeferred;

    const budget = createBudgetController({
        find: () => makeFakeElement(),
        api: {
            previewContext: () => {
                if (!deferNext) {
                    return Promise.resolve({
                        planFingerprint: fp1,
                        budget: { usedTokens: 100, workingBudget: 1000, hardInputBudget: 2000, overBudget: false, clippedCount: 0 },
                        availableMemoryPins: [],
                        blocks: [],
                        omittedSummary: { budget: { total: 0 }, nonBudget: { duplicateSource: 0, staleSource: 0, other: 0 }, totalUnique: 0 },
                    });
                }
                return new Promise(resolve => { resolveDeferred = resolve; });
            },
        },
        view,
        getSpec: () => ({ kind: 'direct', sceneId: 's1', content: '推进' }),
    });
    budget.setWork(work);
    budget.open('director');
    await budget.fetchPreview('director');

    // Initial preview valid -> attaches fp1
    const beforeAttach = budget.getTurnAttachment('director', { kind: 'direct', sceneId: 's1', content: '推进' });
    assert.equal(beforeAttach.expectedPlanFingerprint, fp1);

    // Toggle override while next preview fetch stays in-flight
    deferNext = true;
    budget.handleChange({ dataset: { budgetMute: 'voice' }, checked: true });
    assert.equal(budget.getPlanFingerprint('director'), '', 'old fingerprint MUST be invalidated synchronously when refresh starts');

    // Closing drawer & sending while in-flight MUST attach new contextOverrides WITHOUT stale fp1!
    budget.close({ restoreFocus: false });
    const inFlightAttach = budget.getTurnAttachment('director', { kind: 'direct', sceneId: 's1', content: '推进' });
    assert.deepEqual(inFlightAttach.contextOverrides, { muteCategories: ['voice'] });
    assert.equal(inFlightAttach.expectedPlanFingerprint, undefined, 'MUST NOT pair new contextOverrides with stale expectedPlanFingerprint');

    // Once the in-flight refresh finishes, fresh fp2 becomes valid
    resolveDeferred({
        planFingerprint: fp2,
        budget: { usedTokens: 80, workingBudget: 1000, hardInputBudget: 2000, overBudget: false, clippedCount: 0 },
        availableMemoryPins: [],
        blocks: [],
        omittedSummary: { budget: { total: 0 }, nonBudget: { duplicateSource: 0, staleSource: 0, other: 0 }, totalUnique: 0 },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const afterAttach = budget.getTurnAttachment('director', { kind: 'direct', sceneId: 's1', content: '推进' });
    assert.deepEqual(afterAttach.contextOverrides, { muteCategories: ['voice'] });
    assert.equal(afterAttach.expectedPlanFingerprint, fp2);
});
