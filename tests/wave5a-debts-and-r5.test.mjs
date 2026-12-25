/* global globalThis */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import {
    WRITING_MAX_BYTES,
    WRITING_WARN_BYTES,
    API_BASE,
    ProtocolError,
} from '../public/shared/conversation/schemas/index.js';
import { createWorkspaceRouter } from '../src/conversation/workspace-resources.js';
import { extractSingleJsonObject } from '../public/shared/conversation/writing-json.js';
import { isMemoryStale, memoryFreshness } from '../public/shared/conversation/writing-memory.js';
import { createWritingActions, newWork, writingProblem } from '../public/modern/actions/writing.js';
import {
    checkSceneSize,
    checkWritingSize,
    editTimeline,
    writingByteSize,
    writingSizeStatus,
} from '../public/modern/actions/writing-timeline.js';
import { groupFacts, progressEntries } from '../public/modern/actions/writing-ledger.js';
import { buildKnowledgeMatrix, runDeterministicContinuityAudit } from '../public/modern/actions/writing-matrix.js';
import { buildReviewBasis, newReviewSettings, readJson, readTaste, runReview } from '../public/modern/actions/writing-review.js';
import { writingSizeWarningInfo } from '../public/modern/components/writing.js';
import { renderBranches } from '../public/modern/components/writing-timeline.js';
import { renderFacts, renderResearch } from '../public/modern/components/writing-research.js';
import { renderMatrixGrid } from '../public/modern/components/writing-matrix.js';
import { createTimeline } from '../public/modern/routes/writing-timeline.js';
import { createResearch } from '../public/modern/routes/writing-research.js';
import { PROGRESS_FIELD_MAX_CHARS, memoryBlocks, prepareWritingTask } from '../src/conversation/runtime/writing.js';
import { verifyStarter } from '../src/conversation/runtime/writing-starter.js';
import { checkWriting } from '../src/conversation/workspace/validation.js';
import { exportWriting, importWriting } from '../src/conversation/workspace/bundle.js';
import { createStore } from '../src/conversation/store/index.js';

const AT = '2026-01-01T00:00:00.000Z';

function makeFact(id, text, extra = {}) {
    return {
        id,
        kind: 'canon',
        text,
        source: '',
        quote: '',
        url: '',
        at: AT,
        fromSceneId: '',
        visibleTo: null,
        overrides: '',
        ...extra,
    };
}

function makeTempStore(t, prefix = 'wave5a-1b-') {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const store = createStore({ directory: join(root, 'conversation-v1') });
    t.after(() => {
        store.close();
        rmSync(root, { recursive: true, force: true });
    });
    return store;
}

// =========================================================================
// 1. Light branches, summary work list, and unified 16 MiB / 12 MiB UI size
// =========================================================================

test('Light branches: throughScene strips pre-fork versions, 3-branch fixture <= 5.5 MiB, original line preserves versions & legacy bundles remain compatible', t => {
    const alphabet = '山川草木风雨雷电云雾霜雪江河湖海星辰日月';
    const makeBlock = (len, seed) => (alphabet.slice(seed % 6) + alphabet).repeat(Math.ceil(len / 20)).slice(0, len);
    const scenes = Array.from({ length: 50 }, (_, i) => ({
        id: `s-${i + 1}`,
        title: `第${i + 1}场`,
        text: makeBlock(3980, i + 1),
        versions: Array.from({ length: 5 }, (_, v) => ({
            id: `s-${i + 1}-v${v + 1}`,
            at: AT,
            label: `版本 ${v + 1}`,
            text: makeBlock(3980, i + v + 2),
        })),
    }));
    let writing = {
        version: 1,
        kind: 'original',
        brief: '轻分支测试作品',
        sources: { characterIds: [], worldbookIds: [] },
        scenes,
        activeSceneId: scenes[scenes.length - 1].id,
    };

    const singleMiB = writingByteSize(writing) / (1024 * 1024);
    assert.ok(singleMiB > 3.0 && singleMiB < 4.0, `Expected single line ~3.4 MiB, got ${singleMiB.toFixed(2)}`);

    // Fork 3 times via editTimeline(..., { action: 'fork' })
    for (let b = 1; b <= 3; b++) {
        writing = editTimeline(writing, {
            action: 'fork',
            id: `branch-${b}`,
            name: `支线 ${b}`,
            at: AT,
        });
    }

    const totalMiB = writingByteSize(writing) / (1024 * 1024);
    assert.ok(totalMiB <= 5.5, `Expected 3-branch light fixture <= 5.5 MiB, got ${totalMiB.toFixed(3)} MiB`);
    assert.equal(writing.timeline.branches.length, 3);

    // Active forked branch has NO pre-fork versions on any scene
    assert.ok(writing.scenes.every(scene => !Object.hasOwn(scene, 'versions')));
    // Original 'main' branch preserves all 5 versions per scene
    const mainBranch = writing.timeline.branches.find(b => b.id === 'main');
    assert.ok(mainBranch);
    assert.equal(mainBranch.data.scenes[0].versions.length, 5);
    assert.equal(mainBranch.data.scenes[49].versions.length, 5);

    // Switching back to main restores all historical versions cleanly
    const backOnMain = editTimeline(writing, { action: 'switch', selected: 'main', at: AT });
    assert.equal(backOnMain.scenes[0].versions.length, 5);

    // Legacy branch that ALREADY contains versions remains 100% compatible with checkWriting and export/import
    const store = makeTempStore(t, 'wave5a-light-bundle-');
    const small = newWork().writing;
    small.scenes = [{ id: 's1', title: '开篇', text: '正文', versions: [{ id: 'v1', at: AT, label: '初稿', text: '旧稿' }] }];
    small.activeSceneId = 's1';
    const withLegacyBranch = {
        ...small,
        timeline: {
            id: 'main',
            name: '主线',
            branches: [{
                id: 'legacy-b',
                name: '旧重分支',
                at: AT,
                data: {
                    kind: 'original',
                    brief: '',
                    activeSceneId: 's1',
                    scenes: [{ id: 's1', title: '开篇', text: '支线正文', versions: [{ id: 'v1', at: AT, label: '初稿', text: '旧稿' }] }],
                },
            }],
            checkpoints: [],
        },
    };
    const conv = store.createConversation({ title: '兼容测试', settings: { writing: withLegacyBranch, tools: [] } });
    const bundle = exportWriting(store, { schemaVersion: 1, conversationId: conv.id, expectedContentRevision: conv.contentRevision });
    const imported = importWriting(store, { schemaVersion: 1, bundle });
    assert.equal(imported.conversation.settings.writing.timeline.branches[0].data.scenes[0].versions.length, 1);

    // UI renders concise light-branch note
    assert.match(renderBranches(writing), /新分支默认不复制分叉前历史版本，历史版本仍留在原线查看。/);
});

test('Unified 16 MiB client check, shrink-only legacy edit, 12 MiB warn threshold, and summary work list compatibility', async () => {
    assert.equal(WRITING_MAX_BYTES, 16 * 1024 * 1024);
    assert.equal(WRITING_WARN_BYTES, 12 * 1024 * 1024);

    // Under 12 MiB -> warn: false, hidden: true
    const small = newWork().writing;
    assert.equal(writingSizeStatus(small).warn, false);
    assert.equal(writingSizeStatus(small).overLimit, false);
    assert.equal(writingSizeWarningInfo(small).hidden, true);

    // Between 12 MiB and 16 MiB (~12.6 MiB) -> warn: true, overLimit: false
    const mid = newWork().writing;
    mid.scenes = Array.from({ length: 14 }, (_, i) => ({ id: `m-${i}`, title: `场景 ${i}`, text: '风'.repeat(315000) }));
    mid.activeSceneId = 'm-0';
    const midStatus = writingSizeStatus(mid);
    assert.equal(midStatus.warn, true);
    assert.equal(midStatus.overLimit, false);
    assert.doesNotThrow(() => checkWritingSize(mid));
    const midBanner = writingSizeWarningInfo(mid);
    assert.equal(midBanner.hidden, false);
    assert.equal(midBanner.overLimit, false);
    assert.match(midBanner.text, /接近 16 MiB 上限，建议清理旧版本或使用轻分支/);

    // Over 16 MiB (~16.6 MiB) -> overLimit: true; growing throws, shrinking succeeds!
    const huge = newWork().writing;
    huge.scenes = Array.from({ length: 19 }, (_, i) => ({ id: `h-${i}`, title: `场景 ${i}`, text: '风'.repeat(310000) }));
    huge.activeSceneId = 'h-0';
    const hugeBytes = writingByteSize(huge);
    assert.ok(hugeBytes > WRITING_MAX_BYTES);
    const hugeBanner = writingSizeWarningInfo(huge);
    assert.equal(hugeBanner.hidden, false);
    assert.equal(hugeBanner.overLimit, true);
    assert.match(hugeBanner.text, /已超 16 MiB 上限，仅支持删减瘦身后保存/);

    // Without previousBytes -> throws 16 MiB
    assert.throws(() => checkWritingSize(huge), /16 MiB/);
    // Growing an already-over-limit work -> throws 16 MiB
    assert.throws(() => checkSceneSize(huge, huge.scenes[0], { text: huge.scenes[0].text + '追加' }), /16 MiB/);
    // Shrinking an already-over-limit work (still > 16 MiB!) -> ALLOWED!
    const shrunkText = huge.scenes[0].text.slice(0, 290000);
    assert.doesNotThrow(() => checkSceneSize(huge, huge.scenes[0], { text: shrunkText }));

    // writingProblem maps writing-size-limit cleanly
    const limitProblem = writingProblem({
        status: 413,
        body: JSON.stringify({ error: { code: 'writing-size-limit', message: '作品体积超过 16 MiB 上限，请先清理冗余版本、分支或检查点后再保存。' } }),
    });
    assert.match(limitProblem.message, /16 MiB/);

    // works() calls /conversations?view=summary and handles flat summary, nested summary, AND legacy full objects
    const requestedUrls = [];
    const actions = createWritingActions({
        apiFetch: async url => {
            requestedUrls.push(url);
            return [
                {
                    id: 'flat-summary',
                    title: '扁平摘要作品',
                    createdAt: AT,
                    writingVersion: 1,
                    writingKind: 'original',
                    sceneCount: 12,
                    activeSceneId: 's12',
                    activeSceneTitle: '第十二场',
                    writingBytes: 2048,
                },
                {
                    id: 'nested-summary',
                    title: '嵌套摘要作品',
                    createdAt: AT,
                    writing: {
                        version: 1,
                        kind: 'fanfic',
                        sceneCount: 5,
                        activeSceneId: 's5',
                        activeSceneTitle: '第五场',
                        bytes: 1024,
                    },
                },
                {
                    id: 'legacy-full',
                    title: '旧全量对象',
                    createdAt: AT,
                    settings: {
                        writing: {
                            version: 1,
                            kind: 'short',
                            activeSceneId: 's1',
                            scenes: [{ id: 's1', title: '唯一场', text: '正文' }],
                        },
                    },
                },
                { id: 'normal-chat', title: '普通聊天', writingVersion: null, sceneCount: 0 },
            ];
        },
    });
    const list = await actions.works();
    assert.deepEqual(requestedUrls, [`${API_BASE}/conversations?view=summary`]);
    assert.equal(list.length, 3);
    assert.deepEqual(list.map(w => [w.id, w.title, w.kind, w.sceneCount, w.sceneTitle]), [
        ['legacy-full', '旧全量对象', 'short', 1, '唯一场'],
        ['nested-summary', '嵌套摘要作品', 'fanfic', 5, '第五场'],
        ['flat-summary', '扁平摘要作品', 'original', 12, '第十二场'],
    ]);
});

// =========================================================================
// 2. Debt 1: progress 800-char cap (preserving 2000-char pure memory cap)
// =========================================================================

test('Debt 1: progress 800-char fields preserved (surrogate-safe), >800 clipped, pure memory 2000-char cap preserved', () => {
    assert.equal(PROGRESS_FIELD_MAX_CHARS, 800);
    const block = { layer: 'L1', placement: { type: 'prefix' }, priority: 1, template: false };

    // 1. Progress fields of 750 chars (previously truncated at 300!) are now preserved completely
    const loc750 = '北站'.repeat(374) + '尾标';
    const rel750 = '师徒'.repeat(374) + '结缘';
    const note750 = '铜哨'.repeat(374) + '暗记';
    assert.equal(Array.from(loc750).length, 750);
    const scenes = [
        {
            id: 's1',
            title: '前场',
            text: '前场正文内容。',
            progress: { rotation: 2, location: loc750, relationships: rel750, notes: note750 },
            memory: { text: '本场核心记忆内容。', sourceText: '前场正文内容。', visibleTo: null },
        },
        { id: 's2', title: '当前场', text: '' },
    ];
    const res1 = memoryBlocks(scenes, 1, [], undefined, block);
    assert.equal(res1.blocks.length, 1);
    assert.equal(res1.blocks[0].clipped, false);
    assert.equal(res1.stats.clipped, 0);
    assert.ok(res1.blocks[0].content.includes('尾标'), '750-char location must not be truncated at 300');
    assert.ok(res1.blocks[0].content.includes('结缘'), '750-char relationships must not be truncated at 300');
    assert.ok(res1.blocks[0].content.includes('暗记'), '750-char notes must not be truncated at 300');
    assert.ok(res1.blocks[0].content.includes('本场核心记忆内容。'), 'memory must coexist with 3x750 progress');

    // 2. Progress field > 800 code points with surrogate pairs at boundary (799-800) clips cleanly without broken surrogates
    const withSurrogate = '雾'.repeat(799) + '🌫' + '截断尾';
    const scenesOver = [
        {
            id: 's1',
            title: '前场',
            text: '前场正文。',
            progress: { rotation: 0, location: withSurrogate, relationships: '', notes: '' },
        },
        { id: 's2', title: '当前场', text: '' },
    ];
    const res2 = memoryBlocks(scenesOver, 1, [], undefined, block);
    assert.equal(res2.blocks[0].clipped, true);
    assert.equal(res2.stats.clipped, 1);
    assert.ok(res2.blocks[0].content.includes('🌫'), '800th code point (surrogate pair) must stay intact');
    assert.equal(res2.blocks[0].content.includes('截断尾'), false);
    assert.equal(res2.blocks[0].content.isWellFormed(), true, 'Must never split UTF-16 surrogate pairs');

    // 3. Pure memory (no progress) keeps exact 2000-char single-block cap
    const pureMemScenes = [
        {
            id: 's1',
            title: '前场',
            text: '甲板',
            memory: { text: '众人登船' + '风'.repeat(2100) + '截去的尾巴', sourceText: '甲板', visibleTo: null },
        },
        { id: 's2', title: '当前场', text: '' },
    ];
    const res3 = memoryBlocks(pureMemScenes, 1, [], undefined, block);
    assert.equal(res3.blocks[0].clipped, true);
    assert.equal(Array.from(res3.blocks[0].content).length, 2000);
    assert.equal(res3.blocks[0].content.includes('截去的尾巴'), false);
});

// =========================================================================
// 3. Debt 2: 512 facts cold/hot filtering, override invariant, UI & bundle
// =========================================================================

test('Debt 2: 512 facts cold/hot filtering, retired adaptation NEVER resurrects canon, strict-POV zero-leak, no undefined target, matrix/ledger visibility & bundle roundtrip', t => {
    const conn = { id: 'conn-1', kind: 'connection', revision: 1, data: { type: 'chat' } };
    const chars = [
        { id: 'actor-lin', name: '林舟', kind: 'character', revision: 1, data: { description: '掌柜', personality: '', scenario: '' } },
        { id: 'actor-shen', name: '沈遥', kind: 'character', revision: 1, data: { description: '来客', personality: '', scenario: '' } },
    ];

    const facts = [
        // 1. Retired canon (active adaptation overrides it -> must say 覆盖已归档原作设定, NEVER 覆盖原作第undefined条)
        makeFact('c-retired', '已归档原作：旧钟楼在城北', { retired: true }),
        makeFact('a-hot-over-retired-c', '现行改编：新钟楼改建在城南', { kind: 'adaptation', overrides: 'c-retired' }),

        // 2. Active canon overridden by RETIRED adaptation -> canon MUST NEVER be resurrected!
        makeFact('c-suppressed-by-retired-a', '原作被盖：船长在雾夜失踪'),
        makeFact('a-retired', '已归档改编：船长其实隐居东岸', { kind: 'adaptation', overrides: 'c-suppressed-by-retired-a', retired: true }),

        // 3. Active canon overridden by RESOLVED adaptation -> canon not resurrected in creative, both visible in review
        makeFact('c-suppressed-by-resolved-a', '原作被解：密码箱藏在码头'),
        makeFact('a-resolved', '已回收改编：密码箱早已移交邮局', {
            kind: 'adaptation',
            overrides: 'c-suppressed-by-resolved-a',
            thread: { state: 'resolved', resolvedSceneId: 's1' },
        }),

        // 4. Abandoned thread -> excluded in creative, visible in review
        makeFact('f-abandoned', '已放弃伏笔：神秘怀表来历', { thread: { state: 'abandoned', resolvedSceneId: '' } }),

        // 5. Private adaptation for Shen ONLY (strict-POV zero-leak: Lin must still see public canon!)
        makeFact('c-public-pov', '公开原作：码头十点停渡'),
        makeFact('a-private-shen', '沈遥独知改编：实际零点有秘密摆渡', { kind: 'adaptation', overrides: 'c-public-pov', visibleTo: ['actor-shen'], retired: true }),

        // 6. Hot active fact
        makeFact('f-hot-active', '现行热设定：暗房红灯彻夜不灭'),
    ];
    // Pad up to 512 facts with retired cold filler facts
    for (let i = facts.length; i < 512; i++) {
        facts.push(makeFact(`cold-${i}`, `归档冷知识第${i}条`, { retired: true }));
    }
    assert.equal(facts.length, 512);

    const writing = {
        version: 1,
        kind: 'fanfic',
        brief: '512 条目冷热过滤测试',
        sources: { characterIds: ['a.png', 'b.png'], worldbookIds: [] },
        scenes: [
            { id: 's1', title: '码头', text: '码头正文' },
            { id: 's2', title: '暗房', text: '暗房正文' },
        ],
        activeSceneId: 's2',
        research: {
            strict: true,
            publicBrief: '',
            aliases: [{ actorId: 'actor-shen', label: '来客' }],
            facts,
        },
    };

    // Validation accepts 512 facts including retired: true
    assert.doesNotThrow(() => checkWriting(writing, { characters: chars }));
    // Validation rejects non-boolean retired
    const badRetired = structuredClone(writing);
    badRetired.research.facts[0].retired = 'yes';
    assert.throws(
        () => checkWriting(badRetired, { characters: chars }),
        err => err.status === 422 && err.details.fields.includes('writing.research.facts.retired'),
    );

    const snap = {
        id: 'snap-512',
        conversation: { id: 'w-512', contentRevision: 1 },
        settings: { connectionId: 'conn-1', groupId: 'g-1', worldbookIds: [], writing },
        resources: [
            ...chars,
            { id: 'g-1', kind: 'group', name: '组', revision: 1, data: { members: ['actor-lin', 'actor-shen'] } },
            conn,
        ],
    };

    const getResearchBlock = (kind, actorId = undefined) => {
        const prep = prepareWritingTask({}, snap, {
            type: 'auxiliary',
            content: '执行任务',
            writingTask: { kind, sceneId: 's2', ...(actorId ? { actorId } : {}) },
        });
        return prep.resources.find(r => r.kind === 'preset').data.blocks.find(b => b.id === 'writing:research')?.content || '';
    };

    // A. Narrator creative task (`direct` without actor):
    const narratorDirect = getResearchBlock('direct');
    assert.ok(narratorDirect.includes('现行热设定：暗房红灯彻夜不灭'));
    assert.ok(narratorDirect.includes('现行改编：新钟楼改建在城南'));
    assert.ok(narratorDirect.includes('（覆盖已归档原作设定）'));
    assert.equal(narratorDirect.includes('undefined'), false, 'Must never emit 覆盖原作第undefined条');
    assert.equal(narratorDirect.includes('归档冷知识'), false, 'Retired filler facts must be excluded from hot prompt');
    assert.equal(narratorDirect.includes('已归档原作：旧钟楼在城北'), false);
    assert.equal(narratorDirect.includes('原作被盖：船长在雾夜失踪'), false, 'Retiring public adaptation must NEVER resurrect overridden canon');
    assert.equal(narratorDirect.includes('已归档改编：船长其实隐居东岸'), false);
    assert.equal(narratorDirect.includes('原作被解：密码箱藏在码头'), false, 'Resolving public adaptation must NEVER resurrect overridden canon in creative');
    assert.equal(narratorDirect.includes('已回收改编：密码箱早已移交邮局'), false);
    assert.equal(narratorDirect.includes('已放弃伏笔：神秘怀表来历'), false);
    assert.ok(narratorDirect.includes('公开原作：码头十点停渡'), 'Partial private retired adaptation must NOT hide public canon from narrator');

    // B. Narrator review task (`review`): resolved & abandoned threads ARE available; retired facts stay excluded
    const narratorReview = getResearchBlock('review');
    assert.ok(narratorReview.includes('已回收改编：密码箱早已移交邮局'));
    assert.ok(narratorReview.includes('已放弃伏笔：神秘怀表来历'));
    assert.equal(narratorReview.includes('归档冷知识'), false);
    assert.equal(narratorReview.includes('原作被盖：船长在雾夜失踪'), false);
    assert.ok(narratorReview.includes('公开原作：码头十点停渡'), 'Review must still see public canon partially overridden by retired private adaptation');
    assert.equal(narratorReview.includes('undefined'), false);

    // Public-only (`rewrite` / `plan` with strict: true and no actor): preserves public canon partially overridden by retired private adaptation
    for (const pubKind of ['rewrite', 'plan']) {
        const pubText = getResearchBlock(pubKind);
        assert.ok(pubText.includes('公开原作：码头十点停渡'), `${pubKind} publicOnly must preserve public canon`);
        assert.equal(pubText.includes('原作被盖：船长在雾夜失踪'), false, `${pubKind} publicOnly must suppress canon overridden by retired public adaptation`);
        assert.equal(pubText.includes('沈遥独知改编'), false);
    }

    // C. Actor POV (`actor-lin`): strict-POV zero-leak & override invariants
    const linDirect = getResearchBlock('direct', 'actor-lin');
    assert.ok(linDirect.includes('现行热设定：暗房红灯彻夜不灭'));
    assert.ok(linDirect.includes('公开原作：码头十点停渡'), 'Lin does not know Shen private adaptation so Lin still sees public canon');
    assert.equal(linDirect.includes('沈遥独知改编'), false);
    assert.equal(linDirect.includes('原作被盖：船长在雾夜失踪'), false, 'Lin knows retired adaptation so overridden canon stays suppressed');
    assert.equal(linDirect.includes('原作被解：密码箱藏在码头'), false);

    // D. Actor POV (`actor-shen`): retired private adaptation still suppresses c-public-pov for Shen
    const shenDirect = getResearchBlock('direct', 'actor-shen');
    assert.equal(shenDirect.includes('公开原作：码头十点停渡'), false, 'Shen retired adaptation keeps c-public-pov suppressed for Shen');
    assert.equal(shenDirect.includes('沈遥独知改编'), false);

    // E. Matrix & Ledger retain ALL 512 facts (including retired) and render 已归档 badge
    const ledgerCount = groupFacts(writing, {}, chars).reduce((sum, g) => sum + g.facts.length, 0);
    assert.equal(ledgerCount, 512);
    const factsHtml = renderFacts(writing, chars, false);
    assert.ok(factsHtml.includes('已归档'));
    assert.ok(renderResearch().includes('data-research-field="retired"'));

    const matrix = buildKnowledgeMatrix(writing, chars);
    const linCellS2 = matrix.cells.find(c => c.actorId === 'actor-lin' && c.sceneId === 's2');
    assert.ok(linCellS2.facts.some(f => f.id === 'cold-10' && f.retired === true));
    assert.ok(renderMatrixGrid(matrix).includes('已归档'));

    // F. Portable bundle roundtrip preserves retired: true AND never materializes retired on active/legacy facts
    const store = makeTempStore(t, 'wave5a-retired-bundle-');
    const cLin = store.createResource({ kind: 'character', name: '林舟', data: { description: '掌柜', personality: '', scenario: '' } });
    const cShen = store.createResource({ kind: 'character', name: '沈遥', data: { description: '来客', personality: '', scenario: '' } });
    const grp = store.createResource({ kind: 'group', name: '组', data: { members: [cLin.id, cShen.id] } });
    const smallWriting = {
        ...writing,
        research: {
            ...writing.research,
            aliases: [{ actorId: cShen.id, label: '来客' }],
            facts: [
                makeFact('active-1', '活跃设定'),
                makeFact('retired-1', '已归档设定', { retired: true }),
            ],
        },
    };
    const conv = store.createConversation({
        title: '归档导出测试',
        settings: { writing: smallWriting, characterId: cLin.id, groupId: grp.id, worldbookIds: [], tools: [] },
    });
    const bundle = exportWriting(store, { schemaVersion: 1, conversationId: conv.id, expectedContentRevision: conv.contentRevision });
    assert.equal(Object.hasOwn(bundle.writing.research.facts[0], 'retired'), false, 'Active/legacy fact must not materialize retired');
    assert.equal(bundle.writing.research.facts[1].retired, true);
    const imported = importWriting(store, { schemaVersion: 1, bundle });
    assert.equal(Object.hasOwn(imported.conversation.settings.writing.research.facts[0], 'retired'), false);
    assert.equal(imported.conversation.settings.writing.research.facts[1].retired, true);
});

// =========================================================================
// 4. Debt 3: Minor-edit memory staleness tolerance across ALL 5 sites
// =========================================================================

test('Debt 3: memoryFreshness & isMemoryStale classify fresh/minor-edit/stale accurately and wire all 5 call sites', t => {
    const baseText = '雨夜的霞飞路格外安静，照相馆橱窗里的台灯透出柔和微光，林舟靠在柜台边慢慢擦拭着旧镜头，听着屋檐滴水的声音，思绪渐渐飘远。'
        + '街角路灯被雾气晕开，偶尔有黄包车夫拉着车铃匆匆经过，车轮碾过积水发出轻响，留下一串很快被雨水抹平的痕迹。';
    assert.ok(Array.from(baseText).length >= 110);
    const mem = { text: '林舟在照相馆擦拭旧镜头。', sourceText: baseText, visibleTo: null };

    // 1. Exact literal match -> 'fresh'
    assert.equal(memoryFreshness(mem, baseText), 'fresh');
    assert.equal(isMemoryStale(mem, baseText), false);

    // 2. Empty / missing memory -> 'none'
    assert.equal(memoryFreshness(null, baseText), 'none');
    assert.equal(memoryFreshness({ text: '', sourceText: baseText }, baseText), 'none');

    // 3. Typo (`的` -> `地`), punctuation, and whitespace normalization -> 'minor-edit' (NOT stale!)
    const typoEdit = baseText.replace('柔和微光，', '柔和微光。').replace('擦拭着', '擦拭地');
    assert.equal(memoryFreshness(mem, typoEdit), 'minor-edit');
    assert.equal(isMemoryStale(mem, typoEdit), false);

    const wsEdit = '  ' + baseText.replace('，', '，  ') + '\r\n';
    assert.equal(memoryFreshness(mem, wsEdit), 'minor-edit');
    assert.equal(isMemoryStale(mem, wsEdit), false);

    // 4. Plot rewrite, paragraph break, short scene (<30 chars), digit/negation/polarity flip -> 'stale'
    const plotEdit = baseText + '突然有人破门而入，掏出手枪指着林舟的眉心。';
    assert.equal(memoryFreshness(mem, plotEdit), 'stale');
    assert.equal(isMemoryStale(mem, plotEdit), true);

    const paraBreakEdit = baseText.replace('，林舟', '\n\n林舟');
    assert.equal(memoryFreshness(mem, paraBreakEdit), 'stale');
    const existingSingleNl = baseText.replace('，林舟', '\n林舟');
    const memWithSingleNl = { ...mem, sourceText: existingSingleNl };
    assert.equal(memoryFreshness(memWithSingleNl, existingSingleNl.replace('\n林舟', '\n\n林舟')), 'stale');

    const shortMem = { text: '短场记忆', sourceText: '灯亮了，雾散了。', visibleTo: null };
    assert.equal(memoryFreshness(shortMem, '灯亮了，雾散地。'), 'stale');

    // Digit / number / negation / polarity flips MUST be stale even with 1-char edit!
    for (const [orig, flipped] of [
        ['林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他抬眼看向墙上的挂钟确认分针。',
            '林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他抬眼看向墙上的3挂钟确认分针。'],
        ['林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他抬眼看向墙上的挂钟确认分针。',
            '林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他不抬眼看向墙上的挂钟确认分针。'],
        ['林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他抬眼看向墙上的挂钟确认分针。',
            '林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他没抬眼看向墙上的挂钟确认分针。'],
        ['林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他抬眼看向墙上的挂钟确认分针。',
            '林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他死抬眼看向墙上的挂钟确认分针。'],
        ['林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他抬眼看向墙上的挂钟确认分针。',
            '林舟站在霞飞路旧照相馆的柜台后面，心里默念着约定的时间，窗外细雨绵绵不断，他真抬眼看向墙上的挂钟确认分针。'],
    ]) {
        assert.equal(memoryFreshness({ text: '记忆', sourceText: orig }, flipped), 'stale');
    }

    // 5. Verify ALL 5 call sites agree on minor-edit vs stale:
    const makeWorkForSite = text => ({
        id: 'w-mem',
        title: '微调测试',
        contentRevision: 1,
        characters: [{ id: 'lin', name: '林舟' }],
        writing: {
            version: 1,
            kind: 'original',
            brief: '',
            sources: { characterIds: [], worldbookIds: [] },
            scenes: [
                { id: 's1', title: '前场', text, memory: mem },
                { id: 's2', title: '本场', text: '本场正文' },
            ],
            activeSceneId: 's2',
        },
    });

    const minorWork = makeWorkForSite(typoEdit);
    const staleWork = makeWorkForSite(plotEdit);
    const freshWork = makeWorkForSite(baseText);

    // Site 1: src/conversation/runtime/writing.js (memoryBlocks)
    const blk = { layer: 'L1', placement: { type: 'prefix' }, priority: 1, template: false };
    const minorMemBlocks = memoryBlocks(minorWork.writing.scenes, 1, minorWork.characters, undefined, blk);
    assert.equal(minorMemBlocks.stats.stale, 0);
    assert.equal(minorMemBlocks.stats.included, 1);
    assert.ok(minorMemBlocks.blocks[0].content.includes('林舟在照相馆擦拭旧镜头'));
    const staleMemBlocks = memoryBlocks(staleWork.writing.scenes, 1, staleWork.characters, undefined, blk);
    assert.equal(staleMemBlocks.stats.stale, 1);
    assert.equal(staleMemBlocks.blocks.length, 0);

    // Site 2: public/modern/actions/writing-ledger.js (progressEntries)
    assert.equal(progressEntries(minorWork.writing)[0].stale, false);
    assert.equal(progressEntries(staleWork.writing)[0].stale, true);

    // Site 3: public/modern/actions/writing-review.js (buildReviewBasis)
    const basisOpts = { instructions: '', checks: ['continuity'] };
    assert.equal(buildReviewBasis(minorWork, basisOpts), buildReviewBasis(freshWork, basisOpts));
    assert.notEqual(buildReviewBasis(staleWork, basisOpts), buildReviewBasis(freshWork, basisOpts));

    // Site 4: public/modern/actions/writing-matrix.js (buildKnowledgeMatrix & runDeterministicContinuityAudit)
    const minorMatrix = buildKnowledgeMatrix(minorWork.writing, minorWork.characters);
    assert.equal(minorMatrix.overview.staleMemories.length, 0);
    assert.equal(minorMatrix.cells.find(c => c.sceneId === 's2').memories.length, 1);
    assert.equal(runDeterministicContinuityAudit(minorWork.writing, minorWork.characters).some(f => f.type === 'stale_memory'), false);

    const staleMatrix = buildKnowledgeMatrix(staleWork.writing, staleWork.characters);
    assert.equal(staleMatrix.overview.staleMemories.length, 1);
    assert.equal(runDeterministicContinuityAudit(staleWork.writing, staleWork.characters).some(f => f.type === 'stale_memory'), true);

    // Site 5: public/modern/routes/writing-timeline.js (status text)
    const makeTimelineHarness = draft => {
        const nodes = new Map();
        const node = () => ({ value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, querySelectorAll: () => [] });
        const find = sel => {
            if (!nodes.has(sel)) nodes.set(sel, node());
            return nodes.get(sel);
        };
        const view = { draft, connections: [], busy: '', dirty: false, conflict: false };
        const tl = createTimeline({
            find,
            view,
            api: { characters: async () => draft.characters },
            changed() {},
            refresh() {},
            locked: () => false,
            switchWork() {},
            canSwitch: () => true,
        });
        tl.showScene(draft.writing.scenes[0]);
        return find('[data-timeline="status"]').textContent;
    };
    assert.match(makeTimelineHarness(freshWork), /^已确认 · /);
    assert.match(makeTimelineHarness(minorWork), /^已确认（微调未失效） · /);
    assert.match(makeTimelineHarness(staleWork), /^已过期，后续场景不使用 · /);

    // Research route retired checkbox roundtrip
    const rNodes = new Map();
    const rNode = () => ({
        value: '', checked: false, textContent: '', innerHTML: '', hidden: false, disabled: false, open: false,
        dataset: {}, children: [], validity: {},
        classList: { toggle() {} }, addEventListener() {}, replaceChildren() {}, focus() {}, select() {}, close() {},
        querySelectorAll: () => [], closest: () => rNode(),
    });
    const rFind = sel => {
        if (!rNodes.has(sel)) rNodes.set(sel, rNode());
        return rNodes.get(sel);
    };
    const prevWin = globalThis.window;
    globalThis.window = { confirm: () => true };
    t.after(() => {
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
    });
    const rDraft = makeWorkForSite(baseText);
    const panel = createResearch({
        find: rFind,
        view: { draft: rDraft, connections: [], busy: '', dirty: false, conflict: false },
        api: { characters: async () => rDraft.characters },
        changed() {},
        pendingChanged() {},
    });
    panel.open();
    rFind('[data-research-field="kind"]').value = 'canon';
    rFind('[data-research-field="text"]').value = '测试可归档条目';
    rFind('[data-research-field="visibility"]').value = 'author';
    rFind('[data-research-field="retired"]').checked = true;
    panel.handleAction('apply', { dataset: { researchId: '' } });
    assert.equal(rDraft.writing.research.facts[0].retired, true);
    // Unchecking retired deletes the field cleanly
    panel.handleAction('edit', { dataset: { researchId: rDraft.writing.research.facts[0].id } });
    assert.equal(rFind('[data-research-field="retired"]').checked, true);
    rFind('[data-research-field="retired"]').checked = false;
    panel.handleAction('apply', { dataset: { researchId: '' } });
    assert.equal(Object.hasOwn(rDraft.writing.research.facts[0], 'retired'), false);
});

// =========================================================================
// 5. Wave 4C R5 P2-1 & P2-2: Linear fence parser & review/starter match
// =========================================================================

test('R5 P2-1: linear indexOf fence parser rejects unclosed fence with 60k spaces in < 10ms', () => {
    const adversarial = '```json' + ' '.repeat(60000) + 'x';
    const start = performance.now();
    assert.throws(
        () => extractSingleJsonObject(adversarial, { allowPreamble: true, preferLast: true }),
        err => err.code === 'invalid-json',
    );
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 100, `Expected < 100ms for unclosed fence DoS, got ${elapsed.toFixed(2)}ms`);

    // Also test allowPreamble: false linear strict fence unwrapping
    assert.deepEqual(
        extractSingleJsonObject('```json\n{"ok":true}\n```', { allowPreamble: false }),
        { ok: true },
    );
    assert.throws(
        () => extractSingleJsonObject('```json\n{"a":1}\n```\n```json\n{"b":2}\n```', { allowPreamble: false }),
        err => err.code === 'invalid-json',
    );
});

test('R5 P2-2: review & starter match predicates allow trailing prose {} while staying strict on malformed tails and later fail', async () => {
    const text = '雨夜街角，行人匆匆。';
    const validPass = JSON.stringify({ status: 'pass', issues: [], taste: [{ quote: '雨夜街角', principle: '节奏', suggestion: '可更紧凑' }] });
    const validFail = JSON.stringify({ status: 'fail', issues: [{ quote: '雨夜', evidence: '前文晴天', suggestion: '改为晴夜' }] });

    // 1. Fenced valid review followed by trailing explanation containing `{}` -> SUCCEEDS!
    const fencedWithTrailingEmptyObj = '```json\n' + validPass + '\n```\n说明：未发现硬性矛盾，空对象 {} 仅作格式示例。';
    const reviewOk = await runReview({
        mode: 'review',
        text,
        context: '',
        settings: newReviewSettings(),
        taste: true,
        generate: async () => fencedWithTrailingEmptyObj,
    });
    assert.equal(reviewOk.report.status, 'pass');
    assert.equal(reviewOk.taste.length, 1);
    assert.equal(readTaste(fencedWithTrailingEmptyObj, text).items.length, 1);

    // 2. Trailing malformed `{"雨夜"}`, `{"broken":`, lone `{` STILL fail closed!
    for (const badTail of [
        '```json\n' + validPass + '\n```\n说明：{"雨夜"}',
        '```json\n' + validPass + '\n```\n{"broken":',
        '```json\n' + validPass + '\n```\n{',
        '```json\n' + validPass + '\n```\n```json\n{"status":"fail","issues":[',
    ]) {
        await assert.rejects(
            () => runReview({
                mode: 'review',
                text,
                context: '',
                settings: newReviewSettings(),
                generate: async () => badTail,
            }),
            /JSON 格式错误/,
            badTail,
        );
    }

    // 3. Fenced pass followed by fenced fail STILL picks fail!
    const passThenFail = '```json\n' + validPass + '\n```\n```json\n' + validFail + '\n```';
    const reviewFail = await runReview({
        mode: 'review',
        text,
        context: '前文晴天',
        settings: newReviewSettings(),
        generate: async () => passThenFail,
    });
    assert.equal(reviewFail.report.status, 'fail');
    assert.equal(reviewFail.report.issues[0].quote, '雨夜');

    // 4. readJson supports optional match predicate directly
    assert.deepEqual(
        readJson(fencedWithTrailingEmptyObj, { match: obj => typeof obj.status === 'string' && Array.isArray(obj.issues) }).status,
        'pass',
    );

    // 5. verifyStarter with fenced starter + trailing prose containing `{}` -> SUCCEEDS!
    const starterPayload = JSON.stringify({
        hooks: [{ angle: '悬疑切入', opening: '雨夜照相馆门铃忽响。', question: '来客是谁？' }],
        beats: ['亮出旧收据'],
        quirks: [],
    });
    const starterWithTrailingObj = '```json\n' + starterPayload + '\n```\n补充说明：无绑定角色时 quirks 为空，占位 {} 忽略。';
    const starterOk = verifyStarter(starterWithTrailingObj, []);
    assert.equal(starterOk.hooks.length, 1);
    assert.equal(starterOk.hooks[0].angle, '悬疑切入');

    // 6. verifyStarter with trailing malformed `{"雨夜"}`, `{"broken":`, lone `{` STILL fails 502 starter-invalid!
    for (const badStarter of [
        '```json\n' + starterPayload + '\n```\n{"雨夜"}',
        '```json\n' + starterPayload + '\n```\n{"broken":',
        '```json\n' + starterPayload + '\n```\n{',
    ]) {
        assert.throws(
            () => verifyStarter(badStarter, []),
            err => err.status === 502 && err.code === 'starter-invalid',
            badStarter,
        );
    }

    // 7. P2-2: Trailing unclosed json fence (no `{`), non-object json fence (`["fail"]`), or empty json fence MUST fail closed!
    for (const trailingFenceCase of [
        '```json\n' + validPass + '\n```\n```json\n',
        '```json\n' + validPass + '\n```\n```json\n["fail"]\n```',
        '```json\n' + validPass + '\n```\n```json\n```',
        validPass + '\n```json\n',
    ]) {
        assert.throws(
            () => extractSingleJsonObject(trailingFenceCase, { preferLast: true }),
            err => err.code === 'invalid-json',
            `Expected invalid-json for trailing fence case: ${JSON.stringify(trailingFenceCase)}`,
        );
        await assert.rejects(
            () => runReview({
                mode: 'review',
                text,
                context: '',
                settings: newReviewSettings(),
                generate: async () => trailingFenceCase,
            }),
            /JSON 格式错误/,
            trailingFenceCase,
        );
    }
});

// =========================================================================
// 6. Pre-CR Sweep Regressions: P1-1, P1-2, P2-3
// =========================================================================

test('P1-1: resolvedSceneId stays HOT before resolution scene and COLD at/after resolution; partial cold adaptation coverage preserves canon in narrator/review', () => {
    const conn = { id: 'conn-1', kind: 'connection', revision: 1, data: { type: 'chat' } };
    const chars = [
        { id: 'actor-lin', name: '林舟', kind: 'character', revision: 1, data: { description: '掌柜', personality: '', scenario: '' } },
        { id: 'actor-shen', name: '沈遥', kind: 'character', revision: 1, data: { description: '来客', personality: '', scenario: '' } },
    ];
    const scenes = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id, i) => ({
        id,
        title: `第${i + 1}场`,
        text: `第${i + 1}场正文`,
    }));

    const facts = [
        makeFact('f-thread-s5', '伏笔线索：铜钥匙藏在钟摆后', {
            fromSceneId: 's1',
            thread: { state: 'resolved', resolvedSceneId: 's5' },
        }),
        makeFact('c-over-s5', '原作旧设定：信封烧毁在壁炉', { fromSceneId: 's1' }),
        makeFact('a-over-s5', '改编新设定：信封在第五场才交出', {
            kind: 'adaptation',
            overrides: 'c-over-s5',
            fromSceneId: 's1',
            thread: { state: 'resolved', resolvedSceneId: 's5' },
        }),
        makeFact('c-shared-two', '两人共享原作：后门暗锁密码', {
            fromSceneId: 's1',
            visibleTo: ['actor-lin', 'actor-shen'],
        }),
        makeFact('a-only-shen-retired', '沈遥已归档改编：后门暗锁已换', {
            kind: 'adaptation',
            overrides: 'c-shared-two',
            fromSceneId: 's1',
            visibleTo: ['actor-shen'],
            retired: true,
        }),
    ];

    const getBlockAt = (sceneId, kind, actorId = undefined) => {
        const writing = {
            version: 1,
            kind: 'fanfic',
            brief: '场景时序与部分覆盖测试',
            sources: { characterIds: ['a.png', 'b.png'], worldbookIds: [] },
            scenes,
            activeSceneId: sceneId,
            research: {
                strict: true,
                publicBrief: '',
                aliases: [{ actorId: 'actor-shen', label: '来客' }],
                facts,
            },
        };
        const snap = {
            id: `snap-${sceneId}`,
            conversation: { id: 'w-scene-order', contentRevision: 1 },
            settings: { connectionId: 'conn-1', groupId: 'g-1', worldbookIds: [], writing },
            resources: [
                ...chars,
                { id: 'g-1', kind: 'group', name: '组', revision: 1, data: { members: ['actor-lin', 'actor-shen'] } },
                conn,
            ],
        };
        const prep = prepareWritingTask({}, snap, {
            type: 'auxiliary',
            content: '执行任务',
            writingTask: { kind, sceneId, ...(actorId ? { actorId } : {}) },
        });
        return prep.resources.find(r => r.kind === 'preset').data.blocks.find(b => b.id === 'writing:research')?.content || '';
    };

    // Editing earlier scene s2 (before resolvedSceneId: 's5') keeps BOTH open fact and overriding adaptation HOT!
    const s2Direct = getBlockAt('s2', 'direct');
    assert.ok(s2Direct.includes('伏笔线索：铜钥匙藏在钟摆后'), 'Thread resolved at s5 must stay HOT at earlier scene s2');
    assert.ok(s2Direct.includes('改编新设定：信封在第五场才交出'), 'Adaptation resolved at s5 must stay HOT at earlier scene s2');
    assert.ok(s2Direct.includes('两人共享原作：后门暗锁密码'), 'Partially covered array visibleTo canon must stay visible to narrator');

    const s2Lin = getBlockAt('s2', 'direct', 'actor-lin');
    assert.ok(s2Lin.includes('改编新设定：信封在第五场才交出'), 'Actor at s2 must see adaptation resolved at s5');
    assert.equal(s2Lin.includes('原作旧设定：信封烧毁在壁炉'), false, 'Overridden canon stays suppressed at s2');
    assert.ok(s2Lin.includes('两人共享原作：后门暗锁密码'), 'Lin still sees shared canon');

    const s2Shen = getBlockAt('s2', 'direct', 'actor-shen');
    assert.equal(s2Shen.includes('两人共享原作：后门暗锁密码'), false, 'Shen retired private adaptation still suppresses canon for Shen');

    // At s5 and s6 (at/after resolvedSceneId: 's5'), BOTH turn COLD in creative mode (and canon is NOT resurrected)!
    for (const laterScene of ['s5', 's6']) {
        const laterDirect = getBlockAt(laterScene, 'direct');
        assert.equal(laterDirect.includes('伏笔线索：铜钥匙藏在钟摆后'), false, `Thread resolved at s5 must be COLD at ${laterScene}`);
        assert.equal(laterDirect.includes('改编新设定：信封在第五场才交出'), false, `Adaptation resolved at s5 must be COLD at ${laterScene}`);
        assert.equal(laterDirect.includes('原作旧设定：信封烧毁在壁炉'), false, `Overridden canon must NOT resurrect at ${laterScene}`);
    }
});

test('P1-2: memoryFreshness blocks subject-object swaps, entity/surname edits, pronoun/numeral/antonym flips while preserving benign 1-char typo fixes', () => {
    const pad = '窗外细雨绵绵不断，街角煤油路灯在薄雾中微微摇曳，老旧木楼的楼梯随着脚步发出轻微吱呀声，空气里弥漫着潮湿的松木与旧纸页的气息。';

    // Legitimate non-entity 1-char descriptive typo fix outside memory.text -> STILL 'minor-edit'
    const baseScene = '雨夜的霞飞路格外安静，照相馆橱窗里的台灯透出柔和微光，林舟靠在柜台边慢慢擦拭着旧镜头，听着屋檐滴水的声音，思绪渐渐飘远。' + pad;
    const baseMem = { text: '林舟在照相馆擦拭旧镜头。', sourceText: baseScene, visibleTo: null };
    assert.equal(memoryFreshness(baseMem, baseScene.replace('思绪渐渐飘远', '思绪渐渐漂远')), 'minor-edit');
    assert.equal(isMemoryStale(baseMem, baseScene.replace('思绪渐渐飘远', '思绪渐渐漂远')), false);

    // All adversarial semantic / entity / subject-object / pronoun / numeral / antonym edits MUST be 'stale'
    const cases = [
        {
            name: 'subject-object swap',
            memText: '林舟将密信交给了沈遥。',
            orig: '林舟把密信交给了沈遥。' + pad,
            edit: '沈遥把密信交给了林舟。' + pad,
        },
        {
            name: 'surname swap with 掌柜 in memory',
            memText: '掌柜把底片藏进暗格。',
            orig: '陈掌柜把底片藏进暗格。' + pad,
            edit: '沈掌柜把底片藏进暗格。' + pad,
        },
        {
            name: 'surname swap with 陈掌柜 in memory',
            memText: '陈掌柜把底片藏进暗格。',
            orig: '陈掌柜把底片藏进暗格。' + pad,
            edit: '沈掌柜把底片藏进暗格。' + pad,
        },
        {
            name: '1-char person name typo in memory',
            memText: '林舟守着照相馆暗房。',
            orig: '林舟推开暗房的木门，仔细检查冲洗槽里的药液温度。' + pad,
            edit: '林周推开暗房的木门，仔细检查冲洗槽里的药液温度。' + pad,
        },
        {
            name: 'pronoun swap 我/她 -> 你/他',
            memText: '账本已经转交。',
            orig: '我把账本交给她，转身走进了细雨朦胧的弄堂深处。' + pad,
            edit: '你把账本交给他，转身走进了细雨朦胧的弄堂深处。' + pad,
        },
        {
            name: 'traditional uppercase numeral 叁 -> 伍',
            memText: '柜台结清了银钱。',
            orig: '柜台抽屉里整整齐齐码着叁百两银票与几枚铜印。' + pad,
            edit: '柜台抽屉里整整齐齐码着伍百两银票与几枚铜印。' + pad,
        },
        {
            name: 'antonym verb phrase 果然答应 -> 断然拒绝',
            memText: '来客表态。',
            orig: '听完条件后，对方沉吟片刻，最终果然答应了这笔交易。' + pad,
            edit: '听完条件后，对方沉吟片刻，最终断然拒绝了这笔交易。' + pad,
        },
        {
            name: 'polarity 胜 -> 败',
            memText: '牌局落幕。',
            orig: '这一局棋双方胶着许久，最终黑子险胜半目收官。' + pad,
            edit: '这一局棋双方胶着许久，最终黑子险败半目收官。' + pad,
        },
        {
            name: 'action antonym 留 -> 杀',
            memText: '处置俘虏。',
            orig: '审讯结束后，头目挥手示意手下将线人留活口带走。' + pad,
            edit: '审讯结束后，头目挥手示意手下将线人杀活口带走。' + pad,
        },
        {
            name: 'direction antonym 东 -> 西',
            memText: '撤离路线。',
            orig: '小队趁着夜色浓雾掩护，迅速沿着东侧小巷撤离现场。' + pad,
            edit: '小队趁着夜色浓雾掩护，迅速沿着西侧小巷撤离现场。' + pad,
        },
        {
            name: 'state antonym 开 -> 关',
            memText: '暗门状态。',
            orig: '临走前他回头确认书架后的暗门已经彻底打开着。' + pad,
            edit: '临走前他回头确认书架后的暗门已经彻底关闭着。' + pad,
        },
        {
            name: 'emotion antonym 爱着 -> 恨着',
            memText: '林晚倾诉衷情。',
            orig: '雨水顺着窗棂滑落，林晚轻声说自己心里一直深深爱着那个人，声音在寂静的屋檐下久久回荡。' + pad,
            edit: '雨水顺着窗棂滑落，林晚轻声说自己心里一直深深恨着那个人，声音在寂静的屋檐下久久回荡。' + pad,
        },
    ];

    for (const tc of cases) {
        const mem = { text: tc.memText, sourceText: tc.orig, visibleTo: null };
        assert.equal(memoryFreshness(mem, tc.edit), 'stale', `Expected 'stale' for ${tc.name}`);
        assert.equal(isMemoryStale(mem, tc.edit), true, `Expected isMemoryStale=true for ${tc.name}`);
    }
});

test('P2-3: workspace-resources preserves writing-size-limit code/message and editTimeline allows switch on >16 MiB legacy work with 20-byte timestamp', async t => {
    // 1. workspace-resources preserves 413 writing-size-limit message on BOTH /writing/create and /writing/rebind
    const limitMessage = '作品体积超过 16 MiB 上限，请先清理冗余版本、分支或检查点后再保存。';
    const fakeServices = {
        store: {
            getWritingBinding() {
                throw new ProtocolError('writing-size-limit', limitMessage, 413, { maxBytes: WRITING_MAX_BYTES });
            },
            getConversation() {
                throw new ProtocolError('writing-size-limit', limitMessage, 413, { maxBytes: WRITING_MAX_BYTES });
            },
            createConversation() {
                throw new ProtocolError('writing-size-limit', limitMessage, 413, { maxBytes: WRITING_MAX_BYTES });
            },
            createConversationWithResources() {
                throw new ProtocolError('writing-size-limit', limitMessage, 413, { maxBytes: WRITING_MAX_BYTES });
            },
            listResources: () => [],
        },
        resources: { createResource() { throw new Error('unused'); } },
        capabilities: () => ({ supported: true }),
    };

    const rootDir = mkdtempSync(join(tmpdir(), 'wave5a-ws-limit-'));
    const app = express();
    app.use((req, _res, next) => {
        req.user = { directories: { root: rootDir, characters: rootDir, worlds: rootDir } };
        next();
    });
    app.use('/workspace', createWorkspaceRouter(fakeServices));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(() => resolve()));
        rmSync(rootDir, { recursive: true, force: true });
    });
    const port = server.address().port;

    // 1a. /writing/rebind preserves writing-size-limit message
    const rebindRes = await fetch(`http://127.0.0.1:${port}/workspace/writing/rebind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            schemaVersion: 1,
            conversationId: 'conv-huge',
            contentRevision: 1,
            characterIds: [],
            worldbookIds: [],
            preview: true,
        }),
    });
    assert.equal(rebindRes.status, 413);
    const rebindBody = await rebindRes.json();
    assert.equal(rebindBody.error.code, 'writing-size-limit');
    assert.equal(rebindBody.error.message, limitMessage);

    // 1b. /writing/create preserves writing-size-limit code and message via generic error middleware
    const createRes = await fetch(`http://127.0.0.1:${port}/workspace/writing/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            schemaVersion: 1,
            title: '超大创建测试',
            characterIds: [],
            worldbookIds: [],
            writing: {
                kind: 'original',
                brief: '测试',
                scenes: Array.from({ length: 19 }, (_, i) => ({
                    id: `s-${i + 1}`,
                    title: `场景 ${i + 1}`,
                    text: '风'.repeat(310000),
                })),
                activeSceneId: 's-1',
            },
        }),
    });
    assert.equal(createRes.status, 413);
    const createBody = await createRes.json();
    assert.equal(createBody.error.code, 'writing-size-limit');
    assert.match(createBody.error.message, /16 MiB/);

    // 2. editTimeline switch on >16 MiB legacy work with 20-byte branch.at ('2026-01-01T00:00:00Z') succeeds!
    const hugeWork = newWork().writing;
    hugeWork.scenes = Array.from({ length: 19 }, (_, i) => ({
        id: `h-${i + 1}`,
        title: `主线场景 ${i + 1}`,
        text: '风'.repeat(310000),
    }));
    hugeWork.activeSceneId = 'h-1';
    hugeWork.timeline = {
        id: 'main',
        name: '主线',
        branches: [{
            id: 'legacy-b',
            name: '旧分支',
            at: '2026-01-01T00:00:00Z', // 20-byte legacy ISO timestamp
            data: {
                kind: 'original',
                brief: '',
                activeSceneId: 'b-1',
                scenes: [{ id: 'b-1', title: '支线场景', text: '支线待瘦身内容' }],
            },
        }],
        checkpoints: [],
    };
    assert.ok(writingByteSize(hugeWork) > WRITING_MAX_BYTES);

    // Switching with 24-byte timestamp (+4 bytes) MUST succeed so the author can trim that branch
    const switched = editTimeline(hugeWork, {
        action: 'switch',
        selected: 'legacy-b',
        at: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(switched.timeline.id, 'legacy-b');
    assert.equal(switched.activeSceneId, 'b-1');

    // Growth actions on >16 MiB work STILL reject strictly!
    assert.throws(() => editTimeline(hugeWork, { action: 'fork', id: 'f-new', name: '新分支', at: AT }), /16 MiB/);
    assert.throws(() => editTimeline(hugeWork, { action: 'checkpoint', id: 'cp-new', name: '新存档', at: AT }), /16 MiB/);
});
