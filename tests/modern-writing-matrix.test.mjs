import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildContinuityWindows,
    buildKnowledgeMatrix,
    continuityAuditPrompt,
    EARLY_NAME_CAVEAT,
    finalizeContinuityRun,
    MATRIX_NOTICE,
    parseContinuityAudit,
    runDeterministicContinuityAudit,
} from '../public/modern/actions/writing-matrix.js';
import { createWritingTask } from '../public/modern/actions/writing-task.js';
import {
    renderContinuityResults,
    renderMatrix,
    renderMatrixGrid,
    renderMatrixOverview,
    renderMatrixPreview,
    renderStaticAudit,
} from '../public/modern/components/writing-matrix.js';
import { createMatrix } from '../public/modern/routes/writing-matrix.js';

const at = '2026-01-01T00:00:00.000Z';

function deepFreeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    for (const key of Object.keys(value)) {
        deepFreeze(value[key]);
    }
    return Object.freeze(value);
}

function makeFact(id, text, extra = {}) {
    return {
        id,
        kind: 'canon',
        category: 'event',
        text,
        source: '',
        quote: '',
        url: '',
        at,
        fromSceneId: '',
        visibleTo: null,
        overrides: '',
        ...extra,
    };
}

function makeActors() {
    return [
        { id: 'lin', name: '林舟' },
        { id: 'shen', name: '沈遥' },
        { id: 'zhou', name: '周衡' },
    ];
}

function makeBaseWriting() {
    return {
        version: 1,
        kind: 'original',
        brief: '雾港旧案',
        activeSceneId: 's1',
        sources: { characterIds: ['lin', 'shen', 'zhou'], worldbookIds: [] },
        scenes: [
            {
                id: 's1',
                title: '码头初见',
                text: '雾港码头的钟声在七点敲响，林舟接过那张泛黄的船票。',
                memory: {
                    text: '林舟在码头收下船票。',
                    visibleTo: ['lin'],
                    sourceText: '雾港码头的钟声在七点敲响，林舟接过那张泛黄的船票。',
                },
            },
            {
                id: 's2',
                title: '灯塔暗室',
                text: '灯塔二层的煤油灯忽明忽暗，桌上放着一只铜哨。',
                memory: {
                    text: '众人在灯塔看到了铜哨。',
                    visibleTo: null,
                    sourceText: '灯塔二层的煤油灯忽明忽暗，桌上放着一只铜哨。',
                },
            },
            {
                id: 's3',
                title: '雨夜对峙',
                text: '暴雨倾盆，旧账本上的墨迹彻底晕开。',
            },
        ],
        research: {
            strict: true,
            publicBrief: '海港小城',
            aliases: [{ actorId: 'shen', label: '沈女士' }],
            facts: [
                makeFact('canon-c', '原作：渡轮在子夜停航', { fromSceneId: '', visibleTo: null }),
                makeFact('adapt-a', '改编：渡轮改在黎明停航', {
                    kind: 'adaptation',
                    overrides: 'canon-c',
                    fromSceneId: 's2',
                    visibleTo: ['lin'],
                }),
                makeFact('secret-1', '收据是伪造的', {
                    category: 'secret',
                    fromSceneId: 's2',
                    visibleTo: ['shen'],
                }),
                makeFact('author-only', '幕后黑手在城外', {
                    category: 'secret',
                    fromSceneId: '',
                    visibleTo: [],
                }),
                makeFact('pending-1', '待查清铜哨来历', {
                    kind: 'pending',
                    category: 'item',
                    fromSceneId: 's1',
                    visibleTo: null,
                }),
                makeFact('unknown-actor-fact', '未知角色专属线索', {
                    fromSceneId: 's1',
                    visibleTo: ['ghost-actor'],
                }),
                makeFact('dangling-scene-fact', '已删场景的设定', {
                    fromSceneId: 's-deleted',
                    visibleTo: null,
                }),
            ],
        },
        timeline: {
            id: 'main',
            name: '主线',
            checkpoints: [],
            branches: [
                {
                    id: 'alt-branch',
                    name: '平行支线',
                    at,
                    data: {
                        scenes: [
                            { id: 's1', title: '支线码头', text: '支线独有正文。' },
                            { id: 's2', title: '支线灯塔', text: '支线二场。' },
                            { id: 's3', title: '支线雨夜', text: '支线三场。' },
                        ],
                        research: {
                            strict: true,
                            publicBrief: '',
                            aliases: [],
                            facts: [
                                makeFact('branch-only-fact', '支线专属改编：全员知晓真相', {
                                    kind: 'adaptation',
                                    overrides: 'canon-c',
                                    fromSceneId: 's1',
                                    visibleTo: null,
                                }),
                            ],
                        },
                    },
                },
            ],
        },
    };
}

function getCell(matrix, actorId, sceneId) {
    const cell = matrix.cells.find(item => item.actorId === actorId && item.sceneId === sceneId);
    assert.ok(cell, `missing cell for ${actorId} @ ${sceneId}`);
    return cell;
}

test('buildKnowledgeMatrix & static/window functions are pure and idempotent on deep-frozen input', () => {
    const writing = deepFreeze(makeBaseWriting());
    const actors = deepFreeze(makeActors());

    const m1 = buildKnowledgeMatrix(writing, actors);
    const m2 = buildKnowledgeMatrix(writing, actors);
    assert.deepEqual(m1, m2);
    assert.equal(m1.notice, MATRIX_NOTICE);
    assert.match(m1.notice, /台账许可/);
    assert.match(m1.notice, /不证明/);

    const a1 = runDeterministicContinuityAudit(writing, actors);
    const a2 = runDeterministicContinuityAudit(writing, actors);
    assert.deepEqual(a1, a2);

    const w1 = buildContinuityWindows(writing, actors, { maxCharsPerWindow: 200, maxWindows: 4 });
    const w2 = buildContinuityWindows(writing, actors, { maxCharsPerWindow: 200, maxWindows: 4 });
    assert.deepEqual(w1, w2);

    const p1 = continuityAuditPrompt(w1.windows[0], writing, actors);
    const p2 = continuityAuditPrompt(w2.windows[0], writing, actors);
    assert.equal(p1, p2);
});

test('3 actors × 3 scenes per-cell projection isolates private adaptation override and ignores other branches with identical scene IDs', () => {
    const writing = makeBaseWriting();
    const actors = makeActors();
    const matrix = buildKnowledgeMatrix(writing, actors);

    assert.equal(matrix.actors.length, 3);
    assert.equal(matrix.scenes.length, 3);
    assert.equal(matrix.cells.length, 9);

    const factIds = (actorId, sceneId) => getCell(matrix, actorId, sceneId).facts.map(f => f.id);
    const memSceneIds = (actorId, sceneId) => getCell(matrix, actorId, sceneId).memories.map(m => m.sceneId);

    // Scene 1: adapt-a starts at s2, so ALL 3 actors see canon-c; pending/author-only/unknown-actor/dangling-scene/branch-only are excluded.
    assert.deepEqual(factIds('lin', 's1'), ['canon-c']);
    assert.deepEqual(factIds('shen', 's1'), ['canon-c']);
    assert.deepEqual(factIds('zhou', 's1'), ['canon-c']);
    assert.deepEqual(memSceneIds('lin', 's1'), ['s1']);
    assert.deepEqual(memSceneIds('shen', 's1'), []);
    assert.deepEqual(memSceneIds('zhou', 's1'), []);

    // Scene 2: adapt-a is visible ONLY to lin -> suppresses canon-c ONLY for lin! shen & zhou STILL see canon-c!
    assert.deepEqual(factIds('lin', 's2'), ['adapt-a']);
    assert.deepEqual(getCell(matrix, 'lin', 's2').suppressedCanonIds, ['canon-c']);
    assert.deepEqual(factIds('shen', 's2'), ['canon-c', 'secret-1']);
    assert.deepEqual(getCell(matrix, 'shen', 's2').suppressedCanonIds, []);
    assert.deepEqual(factIds('zhou', 's2'), ['canon-c']);
    assert.deepEqual(getCell(matrix, 'zhou', 's2').suppressedCanonIds, []);
    assert.deepEqual(memSceneIds('lin', 's2'), ['s1', 's2']);
    assert.deepEqual(memSceneIds('shen', 's2'), ['s2']);

    // Scene 3: same per-actor separation persists.
    assert.deepEqual(factIds('lin', 's3'), ['adapt-a']);
    assert.deepEqual(factIds('shen', 's3'), ['canon-c', 'secret-1']);
    assert.deepEqual(factIds('zhou', 's3'), ['canon-c']);

    // Overview tracks pending, secrets, adaptations, anomalies (unknown actor, dangling scene); branch facts never leak.
    assert.deepEqual(matrix.overview.pending.map(p => p.id), ['pending-1']);
    assert.deepEqual(matrix.overview.secrets.map(s => s.id), ['secret-1', 'author-only']);
    assert.ok(matrix.overview.anomalies.some(a => a.type === 'missing_scene_ref' && a.factId === 'dangling-scene-fact'));
    assert.ok(matrix.overview.anomalies.some(a => a.type === 'unknown_actor_visibility' && a.factId === 'unknown-actor-fact' && a.actorId === 'ghost-actor'));
    assert.ok(!matrix.cells.some(c => c.facts.some(f => f.id === 'branch-only-fact')));
});

test('handles empty/missing fields, 512 facts scale, parallel conflicting adaptations, one-hop only, and stale memory recovery', () => {
    // Empty / missing fields
    const emptyMatrix = buildKnowledgeMatrix({}, []);
    assert.deepEqual(emptyMatrix.scenes, []);
    assert.deepEqual(emptyMatrix.actors, []);
    assert.deepEqual(emptyMatrix.cells, []);
    assert.deepEqual(runDeterministicContinuityAudit({}, []), []);

    // Parallel conflicting adaptations + one-hop only
    const writing = makeBaseWriting();
    writing.research.facts.push(
        makeFact('adapt-b', '改编二：渡轮改为午后停航', {
            kind: 'adaptation',
            overrides: 'canon-c',
            fromSceneId: 's2',
            visibleTo: ['lin', 'zhou'],
        }),
        makeFact('adapt-two-hop', '试图覆盖改编的二跳条目', {
            kind: 'adaptation',
            overrides: 'adapt-a',
            fromSceneId: 's2',
            visibleTo: ['lin'],
        }),
    );
    const conflictMatrix = buildKnowledgeMatrix(writing, makeActors());
    const linS2 = getCell(conflictMatrix, 'lin', 's2');
    // Both adapt-a and adapt-b appear side-by-side with conflict: true (never silently pick last one!)
    const linAdaptA = linS2.facts.find(f => f.id === 'adapt-a');
    const linAdaptB = linS2.facts.find(f => f.id === 'adapt-b');
    assert.ok(linAdaptA && linAdaptA.conflict === true);
    assert.ok(linAdaptB && linAdaptB.conflict === true);
    assert.deepEqual(linAdaptA.conflictsWith, ['adapt-b']);
    assert.deepEqual(linAdaptB.conflictsWith, ['adapt-a']);
    // One-hop only: adapt-two-hop does NOT suppress adapt-a, and is recorded as invalid_override anomaly
    assert.ok(conflictMatrix.overview.anomalies.some(a => a.type === 'invalid_override' && a.factId === 'adapt-two-hop'));
    assert.equal(conflictMatrix.overview.adaptationConflicts.length, 1);
    assert.deepEqual(conflictMatrix.overview.adaptationConflicts[0].adaptationIds, ['adapt-a', 'adapt-b']);
    // For zhou at s2, only adapt-b is visible -> no conflict for zhou!
    const zhouS2 = getCell(conflictMatrix, 'zhou', 's2');
    assert.equal(zhouS2.facts.find(f => f.id === 'adapt-b')?.conflict, false);

    // Stale memory excluded & restored when text reverts
    const originalS1Text = writing.scenes[0].text;
    writing.scenes[0].text = `${originalS1Text}（已改动）`;
    const staleMatrix = buildKnowledgeMatrix(writing, makeActors());
    assert.equal(staleMatrix.overview.staleMemories.length, 1);
    assert.equal(staleMatrix.overview.staleMemories[0].sceneId, 's1');
    assert.deepEqual(getCell(staleMatrix, 'lin', 's1').memories, []);

    writing.scenes[0].text = originalS1Text;
    const restoredMatrix = buildKnowledgeMatrix(writing, makeActors());
    assert.equal(restoredMatrix.overview.staleMemories.length, 0);
    assert.deepEqual(getCell(restoredMatrix, 'lin', 's1').memories.map(m => m.sceneId), ['s1']);

    // 512 facts performance & correctness
    const largeFacts = [];
    for (let i = 0; i < 512; i++) {
        largeFacts.push(makeFact(`f-${i}`, `事实内容 ${i}`, {
            fromSceneId: i % 3 === 0 ? 's1' : i % 3 === 1 ? 's2' : 's3',
            visibleTo: i % 2 === 0 ? null : ['lin'],
        }));
    }
    const largeWriting = {
        ...makeBaseWriting(),
        research: { strict: true, publicBrief: '', aliases: [], facts: largeFacts },
    };
    const t0 = Date.now();
    const largeMatrix = buildKnowledgeMatrix(largeWriting, makeActors());
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `512 facts matrix took too long: ${elapsed}ms`);
    assert.equal(getCell(largeMatrix, 'lin', 's3').facts.length, 512);
    assert.equal(getCell(largeMatrix, 'shen', 's3').facts.length, 256);
});

test('runDeterministicContinuityAudit catches malformed/unsaved fixtures, early_adaptation as soft info, and deduplicated unclosed_review_item without fabricated resolved field', () => {
    const writing = {
        scenes: [
            { id: 's1', title: '一', text: '正文一', memory: { text: '旧记忆', visibleTo: null, sourceText: '不同原文' } },
            { id: 's2', title: '二', text: '正文二' },
        ],
        research: {
            strict: false,
            aliases: [],
            facts: [
                makeFact('canon-late', '原作晚起效', { fromSceneId: 's2', visibleTo: null }),
                makeFact('adapt-early', '提前改写', { kind: 'adaptation', overrides: 'canon-late', fromSceneId: 's1', visibleTo: null }),
                makeFact('bad-scene', '悬空场景', { fromSceneId: 'nonexistent', visibleTo: null }),
                makeFact('bad-override-missing', '悬空覆盖', { kind: 'adaptation', overrides: 'no-such-fact' }),
                makeFact('bad-override-non-adapt', '原作不应覆盖', { kind: 'canon', overrides: 'canon-late' }),
                makeFact('bad-override-non-canon', '覆盖待确认', { kind: 'adaptation', overrides: 'pend-1' }),
                makeFact('pend-1', '待确认线索', { kind: 'pending', category: 'secret', fromSceneId: 's1', visibleTo: [] }),
                makeFact('sec-1', '机密信件', { kind: 'canon', category: 'secret', fromSceneId: 's1', visibleTo: [] }),
            ],
        },
    };

    const findings = runDeterministicContinuityAudit(writing, makeActors());
    assert.ok(findings.some(f => f.type === 'missing_scene_ref' && f.factId === 'bad-scene'));
    assert.ok(findings.some(f => f.type === 'invalid_override' && f.factId === 'bad-override-missing'));
    assert.ok(findings.some(f => f.type === 'invalid_override' && f.factId === 'bad-override-non-adapt'));
    assert.ok(findings.some(f => f.type === 'invalid_override' && f.factId === 'bad-override-non-canon'));
    assert.ok(findings.some(f => f.type === 'stale_memory' && f.sceneId === 's1'));

    const early = findings.find(f => f.type === 'early_adaptation' && f.factId === 'adapt-early');
    assert.ok(early);
    assert.equal(early.severity, 'info');
    assert.match(early.label, /可能刻意提前改写/);

    const unclosed = findings.filter(f => f.type === 'unclosed_review_item');
    // pend-1 has BOTH kind==='pending' AND category==='secret' -> must appear only ONCE!
    assert.deepEqual(unclosed.map(f => f.factId), ['pend-1', 'sec-1']);
    for (const item of unclosed) {
        assert.equal(Object.hasOwn(item, 'resolved'), false);
    }
});

test('possible_early_name handles same-name/own-card, monologue vs dialogue, quoted speech, alias containing real name, separator variants, and caveat', () => {
    // 1. Alias containing real name MUST NOT be flagged as real-name leak
    const aliasContainsReal = {
        scenes: [{ id: 's1', title: '大厅', text: '林舟客气地问道：“沈遥女士，请问茶凉了吗？”' }],
        research: {
            strict: true,
            aliases: [{ actorId: 'shen', label: '沈遥女士' }],
            facts: [makeFact('know-lin', '全员皆知林舟真名', { fromSceneId: 's1', visibleTo: null })],
        },
    };
    assert.deepEqual(
        runDeterministicContinuityAudit(aliasContainsReal, makeActors()).filter(f => f.type === 'possible_early_name'),
        [],
    );

    // 2. Same-character name / own card -> NOT flagged
    const sameNameActors = [{ id: 'a1', name: '沈遥' }, { id: 'a2', name: '沈遥' }];
    const ownCardWriting = {
        scenes: [{ id: 's1', title: '独处', text: '“沈遥，”她轻声唤道。' }],
        research: { strict: true, aliases: [{ actorId: 'a1', label: '来客' }], facts: [] },
    };
    assert.deepEqual(
        runDeterministicContinuityAudit(ownCardWriting, sameNameActors).filter(f => f.type === 'possible_early_name'),
        [],
    );
    assert.deepEqual(
        runDeterministicContinuityAudit(ownCardWriting, [{ id: 'a1', name: '沈遥' }]).filter(f => f.type === 'possible_early_name'),
        [],
    );

    // 3. Monologue vs spoken dialogue vs quoted speech vs separator variants
    const edgeWriting = {
        scenes: [
            {
                id: 's1',
                title: '走廊',
                text: [
                    '沈遥心想：“千万不能暴露身份。”',
                    '林舟开口问道：“沈·遥，是你吗？”',
                    '墙上的纸条写着“沈 遥”二字。',
                ].join('\n'),
            },
        ],
        research: {
            strict: false,
            aliases: [{ actorId: 'shen', label: '沈女士' }],
            facts: [],
        },
    };
    const hits = runDeterministicContinuityAudit(edgeWriting, [{ id: 'lin', name: '林舟' }, { id: 'shen', name: '沈遥' }])
        .filter(f => f.type === 'possible_early_name' && f.actorId === 'shen');

    assert.equal(hits.length, 3);
    const byContext = new Map(hits.map(item => [item.context, item]));
    assert.ok(byContext.has('monologue'));
    assert.ok(byContext.has('dialogue'));
    assert.ok(byContext.has('quoted'));
    assert.equal(byContext.get('dialogue').matchedText, '沈·遥');
    assert.equal(byContext.get('quoted').matchedText, '沈 遥');
    assert.equal(byContext.get('dialogue').inQuote, true);
    for (const item of hits) {
        assert.equal(item.severity, 'hint');
        assert.equal(item.label, '可能提前出现');
        assert.equal(item.caveat, EARLY_NAME_CAVEAT);
        assert.match(item.caveat, /改写|化名|变体|漏检/);
    }

    // 4. Once all other actors learn the real name via visible fact, no longer flagged
    const knownWriting = {
        scenes: [{ id: 's1', title: '走廊', text: '林舟问道：“沈遥在吗？”' }],
        research: {
            strict: true,
            aliases: [{ actorId: 'shen', label: '沈女士' }],
            facts: [makeFact('reveal', '林舟已知沈遥的真名', { fromSceneId: 's1', visibleTo: ['lin'] })],
        },
    };
    assert.deepEqual(
        runDeterministicContinuityAudit(knownWriting, [{ id: 'lin', name: '林舟' }, { id: 'shen', name: '沈遥' }])
            .filter(f => f.type === 'possible_early_name' && f.actorId === 'shen'),
        [],
    );
});

test('buildContinuityWindows slices deterministically and marks incomplete when maxWindows clips manuscript', () => {
    const writing = {
        scenes: [
            { id: 's1', title: '一场', text: '甲'.repeat(40) + '\n' + '乙'.repeat(40) },
            { id: 's2', title: '二场', text: '丙'.repeat(60) },
            { id: 's3', title: '三场', text: '丁'.repeat(60) },
        ],
        research: { strict: true, aliases: [], facts: [] },
    };

    const full = buildContinuityWindows(writing, makeActors(), { maxCharsPerWindow: 70, maxWindows: 6 });
    assert.equal(full.incomplete, false);
    assert.equal(full.truncated, false);
    assert.equal(full.coverage.omittedSceneIds.length, 0);
    assert.equal(full.coverage.coveredChars, full.coverage.totalChars);
    assert.ok(full.windows.every(win => !win.truncated));

    const capped = buildContinuityWindows(writing, makeActors(), { maxCharsPerWindow: 70, maxWindows: 2 });
    assert.equal(capped.windows.length, 2);
    assert.equal(capped.incomplete, true);
    assert.equal(capped.truncated, true);
    assert.ok(capped.coverage.omittedSceneIds.includes('s3'));
    assert.ok(capped.windows.every(win => win.coverage.incomplete === true));

    const prompt = continuityAuditPrompt(full.windows[0], writing, makeActors());
    assert.match(prompt, /作者全局视角/);
    assert.match(prompt, /不裁定严格角色视角/);
    assert.match(prompt, /不切换当前 sceneId/);
});

test('parseContinuityAudit strictly validates JSON, offsets, boundaries, overlaps, evidence, factIds, and renderers escape XSS', () => {
    const writing = {
        scenes: [
            { id: 's1', title: '码头<script>alert(1)</script>', text: '前段独特引文在此。重复词出现一次，重复词出现两次。后段超出窗口引文。' },
            { id: 's2', title: '灯塔', text: '灯塔独有引文内容。' },
        ],
        research: {
            strict: true,
            aliases: [],
            facts: [makeFact('f1', '煤油灯<img src=x onerror=alert(1)>')],
        },
    };
    const win = {
        windowIndex: 0,
        scenes: [
            {
                sceneId: 's1',
                sceneIndex: 0,
                title: writing.scenes[0].title,
                startOffset: 0,
                endOffset: 24,
                text: writing.scenes[0].text.slice(0, 24),
            },
        ],
    };

    const validFinding = {
        type: 'timeline_conflict',
        sceneId: 's1',
        quote: '前段独特引文在此。',
        evidence: '与前文七点敲钟时间矛盾。',
        suggestion: '统一为同一时间节点。',
        factIds: ['f1'],
    };

    // Valid response computes exact local start/end offsets
    const parsed = parseContinuityAudit(`\`\`\`json\n${JSON.stringify({ status: 'fail', findings: [validFinding] })}\n\`\`\``, win, writing);
    assert.equal(parsed.status, 'fail');
    assert.equal(parsed.findings.length, 1);
    assert.equal(parsed.findings[0].start, 0);
    assert.equal(parsed.findings[0].end, '前段独特引文在此。'.length);
    assert.deepEqual(parsed.findings[0].factIds, ['f1']);

    const badPayloads = [
        'not json at all',
        '{"status":"pass","findings":[],"status":"fail"}',
        '{"status":"pass","findings":[],"__proto__":{"polluted":true}}',
        '{"status":"pass","findings":[],"extra":1}',
        JSON.stringify({ status: 'unknown', findings: [] }),
        JSON.stringify({ status: 'pass', findings: [validFinding] }),
        JSON.stringify({ status: 'fail', findings: [] }),
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, type: 'made_up' }] }),
        // Forged sceneId
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, sceneId: 'forged-scene' }] }),
        // Cross-window sceneId (valid in writing, outside current window)
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, sceneId: 's2', quote: '灯塔独有引文内容。' }] }),
        // Blank quote
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, quote: '   ' }] }),
        // Non-unique quote in scene
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, quote: '重复词' }] }),
        // Quote outside window [startOffset, endOffset]
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, quote: '后段超出窗口引文。' }] }),
        // Duplicate / overlapping quotes in same scene
        JSON.stringify({ status: 'fail', findings: [validFinding, { ...validFinding, quote: '独特引文' }] }),
        // Empty / hollow evidence
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, evidence: '' }] }),
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, evidence: '无' }] }),
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, evidence: '暂无证据' }] }),
        // Invalid factIds
        JSON.stringify({ status: 'fail', findings: [{ ...validFinding, factIds: ['nonexistent-fact'] }] }),
        // Exceeds 12 findings cap
        JSON.stringify({ status: 'fail', findings: Array.from({ length: 13 }, () => validFinding) }),
        // Dangerous key inside finding
        '{"status":"fail","findings":[{"type":"timeline_conflict","sceneId":"s1","quote":"前段独特引文在此。","evidence":"与前文矛盾","suggestion":"核对","constructor":{}}]}',
    ];
    for (const raw of badPayloads) {
        assert.throws(() => parseContinuityAudit(raw, win, writing), /跨场体检|引文/);
    }

    // XSS escaping across every component renderer
    const xssPayload = '<script>alert(1)</script><img src=x onerror=alert(1)>';
    const xssMatrix = buildKnowledgeMatrix(writing, [{ id: 'lin', name: `林舟${xssPayload}` }]);
    const htmlSamples = [
        renderMatrix(),
        renderMatrixGrid(xssMatrix),
        renderMatrixOverview(xssMatrix),
        renderStaticAudit([{
            type: 'possible_early_name',
            severity: 'hint',
            label: `可能提前出现${xssPayload}`,
            sceneId: 's1',
            start: 0,
            end: 4,
            message: xssPayload,
            caveat: xssPayload,
        }]),
        renderContinuityResults({
            status: 'fail',
            complete: true,
            reasons: [xssPayload],
            coverage: { windows: [{ windowIndex: 0, ok: true }] },
            findings: [{ ...parsed.findings[0], evidence: xssPayload, suggestion: xssPayload }],
        }),
        renderMatrixPreview({
            sceneId: 's1',
            sceneTitle: xssPayload,
            text: `前面${xssPayload}后面`,
            start: 2,
            end: 2 + xssPayload.length,
            quote: xssPayload,
            evidence: xssPayload,
            suggestion: xssPayload,
        }),
    ];
    for (const html of htmlSamples) {
        assert.doesNotMatch(html, /<script/i);
        assert.doesNotMatch(html, /<img\b/i);
        assert.doesNotMatch(html, /<[^>]*\bonerror\s*=/i);
    }
    assert.match(htmlSamples[1], /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(htmlSamples.at(-1), /<mark>&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('finalizeContinuityRun blocks pass on failure, truncation, budget block, finishReason=length, empty response, or incomplete coverage', () => {
    const okWin = { windowIndex: 0, status: 'pass', findings: [], coverage: { sceneIds: ['s1'], incomplete: false } };
    const clean = finalizeContinuityRun([okWin], { incomplete: false, truncated: false, budgetBlocked: false, anyFailed: false });
    assert.equal(clean.status, 'pass');
    assert.equal(clean.complete, true);

    const blockedCases = [
        finalizeContinuityRun([], {}),
        finalizeContinuityRun([okWin, { windowIndex: 1, failed: true, error: '超时' }], {}),
        finalizeContinuityRun([{ windowIndex: 0, failed: true, error: '失败' }], {}),
        finalizeContinuityRun([okWin], { incomplete: true }),
        finalizeContinuityRun([okWin], { truncated: true }),
        finalizeContinuityRun([okWin], { budgetBlocked: true }),
        finalizeContinuityRun([{ ...okWin, finishReason: 'length' }], {}),
        finalizeContinuityRun([{ windowIndex: 0, empty: true }], {}),
        finalizeContinuityRun([{ ...okWin, coverage: { sceneIds: ['s1'], incomplete: true } }], {}),
    ];
    for (const result of blockedCases) {
        assert.notEqual(result.status, 'pass');
        assert.equal(result.complete, false);
        assert.ok(result.reasons.length > 0);
        assert.equal(result.coverage.incomplete, true);
    }
});

function createRouteHarness(draftOverrides = {}, routeOptions = {}, harnessOptions = {}) {
    const controls = new Map();
    const makeEl = (extra = {}) => {
        const listeners = new Map();
        return {
            value: '',
            textContent: '',
            innerHTML: '',
            hidden: false,
            disabled: false,
            open: false,
            dataset: {},
            classList: { toggle() {} },
            addEventListener(type, fn) {
                let set = listeners.get(type);
                if (!set) {
                    set = new Set();
                    listeners.set(type, set);
                }
                set.add(fn);
            },
            removeEventListener(type, fn) {
                listeners.get(type)?.delete(fn);
            },
            dispatchEvent(type) {
                for (const fn of [...(listeners.get(type) || [])]) fn({ type, target: this });
            },
            listenerCount(type) {
                return listeners.get(type)?.size || 0;
            },
            ...extra,
        };
    };
    const find = selector => {
        if (!controls.has(selector)) {
            controls.set(selector, makeEl(selector === '[data-matrix="panel"]'
                ? { open: harnessOptions.panelOpen ?? true }
                : {}));
        }
        return controls.get(selector);
    };

    const draft = {
        id: 'work-1',
        title: '雾港旧案',
        contentRevision: 5,
        connectionId: 'conn-review',
        characters: makeActors(),
        writing: makeBaseWriting(),
        ...draftOverrides,
    };
    const view = {
        draft,
        connections: [{ id: 'conn-review', name: '审稿连接', revision: 1 }],
        busy: '',
        dirty: false,
        conflict: false,
    };

    let edits = 0;
    let lockedReason = '';
    let stateChanges = 0;
    let chooseSceneCalled = 0;
    const researchCarried = [];
    const reviewCarried = [];
    const taskSpecs = [];
    const taskFactoryQueue = [];

    const api = {
        createTask(taskDraft, spec, frozen) {
            taskSpecs.push({ taskDraft, spec, frozen });
            const next = taskFactoryQueue.shift();
            if (next) return next(taskDraft, spec, frozen);
            return {
                turn: { id: 't-default', status: 'completed' },
                finishReason: 'stop',
                truncated: false,
                stop() {},
                async run() {
                    return JSON.stringify({ status: 'pass', findings: [] });
                },
            };
        },
        chooseScene() {
            chooseSceneCalled++;
        },
    };

    const matrixRoute = createMatrix({
        find,
        api,
        view,
        locked: () => lockedReason,
        getEdits: () => edits,
        carryToResearch: payload => researchCarried.push(payload),
        carryToReview: payload => reviewCarried.push(payload),
        stateChanged: () => { stateChanges++; },
        ...routeOptions,
    });

    matrixRoute.open();

    return {
        find,
        view,
        draft,
        matrixRoute,
        taskSpecs,
        taskFactoryQueue,
        researchCarried,
        reviewCarried,
        get edits() { return edits; },
        set edits(v) { edits = v; },
        set lockedReason(v) { lockedReason = v; },
        get stateChanges() { return stateChanges; },
        get chooseSceneCalled() { return chooseSceneCalled; },
    };
}

test('route locate, carry-research, and carry-review are strictly read-only with zero draft/dirty/activeSceneId mutation', async () => {
    const h = createRouteHarness();
    const beforeDraft = structuredClone(h.draft);

    // Queue an AI audit finding targeting scene s2 while activeSceneId is s1
    h.taskFactoryQueue.push(() => ({
        turn: { id: 't-1', status: 'completed' },
        finishReason: 'stop',
        truncated: false,
        stop() {},
        async run() {
            return JSON.stringify({
                status: 'fail',
                findings: [{
                    type: 'unclosed_foreshadow',
                    sceneId: 's2',
                    quote: '桌上放着一只铜哨',
                    evidence: '灯塔出现铜哨但后续雨夜未交代去向。',
                    suggestion: '核对是否需要在第三场呼应铜哨。',
                    factIds: ['pending-1'],
                }],
            });
        },
    }));

    await h.matrixRoute.handleAction('audit');
    assert.equal(h.taskSpecs.length, 1);
    assert.equal(h.taskSpecs[0].spec.kind, 'review');
    assert.equal(h.taskSpecs[0].spec.sceneId, 's1');

    // Locate finding in s2 -> renders preview with <mark>, NEVER switches activeSceneId or sets dirty!
    await h.matrixRoute.handleAction('locate', { dataset: { matrixSource: 'ai', matrixIndex: '0' } });
    const previewEl = h.find('[data-matrix="preview"]');
    assert.equal(previewEl.hidden, false);
    assert.match(previewEl.innerHTML, /<mark>桌上放着一只铜哨<\/mark>/);
    assert.equal(h.draft.writing.activeSceneId, 's1');
    assert.equal(h.view.dirty, false);
    assert.equal(h.chooseSceneCalled, 0);
    assert.deepEqual(h.draft, beforeDraft);

    // Carry to research & review from both AI row and preview
    await h.matrixRoute.handleAction('carry-research', { dataset: { matrixSource: 'ai', matrixIndex: '0' } });
    await h.matrixRoute.handleAction('carry-review', { dataset: { matrixSource: 'preview' } });
    assert.deepEqual(h.researchCarried, [{
        sceneTitle: '灯塔暗室',
        quote: '桌上放着一只铜哨',
        evidence: '灯塔出现铜哨但后续雨夜未交代去向。',
    }]);
    assert.deepEqual(h.reviewCarried, [{
        sceneTitle: '灯塔暗室',
        quote: '桌上放着一只铜哨',
        evidence: '灯塔出现铜哨但后续雨夜未交代去向。',
    }]);
    assert.equal(h.draft.writing.activeSceneId, 's1');
    assert.equal(h.view.dirty, false);
    assert.deepEqual(h.draft, beforeDraft);

    // Close preview
    await h.matrixRoute.handleAction('close-preview');
    assert.equal(previewEl.hidden, true);
});

test('route enforces double-click lock, dirty/conflict gates, stop cancellation, stale-edit discard, branch-switch discard, and old-finally isolation', async () => {
    const h = createRouteHarness();

    // Dirty blocks audit
    h.view.dirty = true;
    await h.matrixRoute.handleAction('audit');
    assert.equal(h.taskSpecs.length, 0);
    h.view.dirty = false;

    // Double-click safety: second click while first is running does NOT create a second task
    let resolveFirst;
    let stopCount = 0;
    h.taskFactoryQueue.push(() => ({
        turn: { id: 't-1', status: 'running' },
        finishReason: 'stop',
        truncated: false,
        stop() { stopCount++; },
        run() {
            return new Promise(resolve => { resolveFirst = resolve; });
        },
    }));

    const p1 = h.matrixRoute.handleAction('audit');
    assert.equal(h.matrixRoute.active, true);
    assert.equal(h.matrixRoute.generating, true);
    await h.matrixRoute.handleAction('audit');
    assert.equal(h.taskSpecs.length, 1);

    // Stop cancels run cleanly
    await h.matrixRoute.handleAction('stop');
    assert.equal(stopCount, 1);
    resolveFirst(JSON.stringify({ status: 'pass', findings: [] }));
    await p1;
    assert.equal(h.matrixRoute.active, false);
    assert.equal(h.find('[data-matrix="results"]').innerHTML, '');

    // Stale edit mid-flight discards late results
    let resolveStale;
    h.taskFactoryQueue.push(() => ({
        turn: { id: 't-2', status: 'running' },
        finishReason: 'stop',
        truncated: false,
        stop() {},
        run() {
            return new Promise(resolve => { resolveStale = resolve; });
        },
    }));
    const p2 = h.matrixRoute.handleAction('audit');
    h.edits += 1;
    resolveStale(JSON.stringify({ status: 'pass', findings: [] }));
    await p2;
    assert.equal(h.find('[data-matrix="results"]').innerHTML, '');
    assert.match(h.find('[data-matrix="status"]').textContent, /丢弃/);

    // Old finally isolation + branch switch
    let resolveOld;
    let resolveNew;
    h.taskFactoryQueue.push(
        () => ({
            turn: { id: 't-old', status: 'running' },
            finishReason: 'stop',
            truncated: false,
            stop() {},
            run() {
                return new Promise(resolve => { resolveOld = resolve; });
            },
        }),
        () => ({
            turn: { id: 't-new', status: 'running' },
            finishReason: 'stop',
            truncated: false,
            stop() {},
            run() {
                return new Promise(resolve => { resolveNew = resolve; });
            },
        }),
    );

    const pOld = h.matrixRoute.handleAction('audit');
    assert.equal(h.matrixRoute.active, true);

    // Switch branch mid-flight -> cancels old run, clears results
    h.draft.writing.timeline.id = 'alt-branch';
    h.matrixRoute.refresh();
    assert.equal(h.matrixRoute.active, false);

    // Start new run on new branch BEFORE old promise resolves
    const pNew = h.matrixRoute.handleAction('audit');
    assert.equal(h.matrixRoute.active, true);
    assert.equal(h.matrixRoute.generating, true);

    // Old run resolves and runs its finally -> MUST NOT corrupt new run!
    resolveOld(JSON.stringify({ status: 'pass', findings: [] }));
    await pOld;
    assert.equal(h.matrixRoute.active, true);
    assert.equal(h.matrixRoute.generating, true);

    // Now new run finishes cleanly
    resolveNew(JSON.stringify({ status: 'pass', findings: [] }));
    await pNew;
    assert.equal(h.matrixRoute.active, false);
    assert.match(h.find('[data-matrix="results"]').innerHTML, /未发现明显冲突/);
});

test('route resume reuses the exact same task (clientRequestId) on unresolved error and enforces maxWindows & maxDurationMs', async () => {
    const clientRequestIds = [];
    let attempt = 0;

    const h = createRouteHarness({}, {
        maxWindows: 4,
        maxCharsPerWindow: 2000,
    });

    // Use real createWritingTask to prove same clientRequestId is reused across resume!
    h.taskFactoryQueue.push((taskDraft, spec) => createWritingTask({
        readSnapshot: async () => ({
            conversation: { activeTurnId: null, contentRevision: taskDraft.contentRevision },
            settings: {},
        }),
        isCurrent: () => true,
        async request(url, body) {
            if (url.endsWith('/turns')) {
                clientRequestIds.push(body.clientRequestId);
                attempt++;
                if (attempt === 1) {
                    throw new Error('网络临时断开');
                }
                return { turnId: 'turn-resumed', status: 'running' };
            }
            return {
                id: 'turn-resumed',
                status: 'completed',
                finishReason: 'stop',
                content: JSON.stringify({ status: 'pass', findings: [] }),
            };
        },
    }, taskDraft.id, spec, { pollMs: 1 }));

    const runPromise = h.matrixRoute.handleAction('audit');
    // Wait until phase enters unknown (unresolved)
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(h.matrixRoute.active, true);
    assert.equal(h.matrixRoute.generating, false);
    assert.equal(h.find('[data-matrix-action="resume"]').hidden, false);
    assert.equal(h.taskSpecs.length, 1);

    // Resume reuses the SAME task & clientRequestId!
    await h.matrixRoute.handleAction('resume');
    await runPromise;
    assert.equal(h.taskSpecs.length, 1);
    assert.equal(clientRequestIds.length, 2);
    assert.equal(clientRequestIds[0], clientRequestIds[1]);
    assert.match(h.find('[data-matrix="results"]').innerHTML, /未发现明显冲突/);

    // Enforce maxDurationMs timeout across multi-window run -> NEVER reports pass
    let fakeClock = 1000;
    const h2 = createRouteHarness({
        writing: {
            ...makeBaseWriting(),
            scenes: [
                { id: 's1', title: '一', text: '甲'.repeat(60) },
                { id: 's2', title: '二', text: '乙'.repeat(60) },
            ],
        },
    }, {
        maxCharsPerWindow: 60,
        maxWindows: 4,
        maxDurationMs: 100,
        now: () => fakeClock,
    });
    h2.taskFactoryQueue.push(() => ({
        turn: { id: 't-w0', status: 'completed' },
        finishReason: 'stop',
        truncated: false,
        stop() {},
        async run() {
            fakeClock += 200; // exceed maxDurationMs before window 2
            return JSON.stringify({ status: 'pass', findings: [] });
        },
    }));
    await h2.matrixRoute.handleAction('audit');
    assert.equal(h2.taskSpecs.length, 1);
    assert.match(h2.find('[data-matrix="results"]').innerHTML, /覆盖不全/);
    assert.doesNotMatch(h2.find('[data-matrix="results"]').innerHTML, /未发现明显冲突/);
});

test('route filters matrix via handleChange, passes selected connectionId, blocks pass on finishReason=length and budget-blocked, and clears/disposes cleanly', async () => {
    const h = createRouteHarness();

    // Filter by actor & scene
    h.matrixRoute.handleChange({ dataset: { matrixField: 'actor' }, value: 'lin' });
    h.matrixRoute.handleChange({ dataset: { matrixField: 'scene' }, value: 's2' });
    const gridHtml = h.find('[data-matrix="grid"]').innerHTML;
    assert.match(gridHtml, /data-matrix-cell="lin:s2"/);
    assert.doesNotMatch(gridHtml, /data-matrix-cell="shen:s2"/);
    assert.doesNotMatch(gridHtml, /data-matrix-cell="lin:s1"/);

    // Select custom connection
    h.matrixRoute.handleChange({ dataset: { matrixField: 'connection' }, value: 'conn-custom' });

    // Window hits finishReason === 'length' -> MUST NOT report pass
    h.taskFactoryQueue.push(() => ({
        turn: { id: 't-len', status: 'completed', finishReason: 'length' },
        finishReason: 'length',
        truncated: true,
        stop() {},
        async run() {
            return JSON.stringify({ status: 'pass', findings: [] });
        },
    }));
    await h.matrixRoute.handleAction('audit');
    assert.equal(h.taskSpecs[0].spec.connectionId, 'conn-custom');
    assert.doesNotMatch(h.find('[data-matrix="results"]').innerHTML, /未发现明显冲突/);
    assert.match(h.find('[data-matrix="results"]').innerHTML, /执行失败|覆盖不全/);

    // Clear removes results
    await h.matrixRoute.handleAction('clear');
    assert.equal(h.find('[data-matrix="results"]').innerHTML, '');

    // Budget-blocked window -> MUST NOT report pass
    h.taskFactoryQueue.push(() => ({
        turn: { id: 't-budget', status: 'failed' },
        finishReason: '',
        truncated: false,
        stop() {},
        async run() {
            throw Object.assign(new Error('内容超出模型的上下文预算'), { code: 'budget-blocked' });
        },
    }));
    await h.matrixRoute.handleAction('audit');
    assert.doesNotMatch(h.find('[data-matrix="results"]').innerHTML, /未发现明显冲突/);

    h.matrixRoute.dispose();
    assert.equal(h.matrixRoute.active, false);
    assert.equal(h.matrixRoute.pending, false);
});

test('M2: empty-ID adaptations dedup by fact reference preserving peer info and never collide with unrelated empty-ID facts', () => {
    const writing = {
        scenes: [
            { id: 's1', title: '一场', text: '场景一正文' },
            { id: 's2', title: '二场', text: '场景二正文' },
        ],
        research: {
            strict: false,
            aliases: [],
            facts: [
                makeFact('canon-a', '原作A：钟声在子夜响起', { fromSceneId: 's1', visibleTo: null }),
                makeFact('canon-b', '原作B：码头南门上锁', { fromSceneId: 's1', visibleTo: null }),
                // Index 2 & 3: two empty-ID adaptations overriding canon-a (visible to lin at s1)
                makeFact('', '空ID改编A1：钟声在黎明响起', {
                    kind: 'adaptation',
                    overrides: 'canon-a',
                    fromSceneId: 's1',
                    visibleTo: ['lin'],
                }),
                makeFact('', '空ID改编A2：钟声在午后响起', {
                    kind: 'adaptation',
                    overrides: 'canon-a',
                    fromSceneId: 's1',
                    visibleTo: ['lin'],
                }),
                // Index 4: unrelated empty-ID canon fact
                makeFact('', '无关空ID原作：海雾很浓', {
                    kind: 'canon',
                    overrides: '',
                    fromSceneId: 's1',
                    visibleTo: null,
                }),
                // Index 5: unrelated empty-ID adaptation fact (not overriding anything)
                makeFact('', '无关空ID改编：灯塔漆成白色', {
                    kind: 'adaptation',
                    overrides: '',
                    fromSceneId: 's1',
                    visibleTo: null,
                }),
                // Index 6: empty-ID adaptation overriding DIFFERENT canon (single override -> no conflict)
                makeFact('', '空ID单条改编B1：码头南门敞开', {
                    kind: 'adaptation',
                    overrides: 'canon-b',
                    fromSceneId: 's1',
                    visibleTo: ['lin'],
                }),
                // Index 7: invisible empty-ID adaptation overriding canon-a (only visible to zhou)
                makeFact('', '对林舟不可见的空ID改编A3', {
                    kind: 'adaptation',
                    overrides: 'canon-a',
                    fromSceneId: 's1',
                    visibleTo: ['zhou'],
                }),
                // Index 8: not-yet-effective empty-ID adaptation overriding canon-a (starts at s2)
                makeFact('', '二场起效的空ID改编A4', {
                    kind: 'adaptation',
                    overrides: 'canon-a',
                    fromSceneId: 's2',
                    visibleTo: ['lin'],
                }),
                // Index 9 & 10: a SECOND distinct pair of empty-ID adaptations overriding canon-a (visible to shen at s1)
                makeFact('', '沈遥视角空ID改编A5', {
                    kind: 'adaptation',
                    overrides: 'canon-a',
                    fromSceneId: 's1',
                    visibleTo: ['shen'],
                }),
                makeFact('', '沈遥视角空ID改编A6', {
                    kind: 'adaptation',
                    overrides: 'canon-a',
                    fromSceneId: 's1',
                    visibleTo: ['shen'],
                }),
                // Non-empty duplicate ID to verify existing duplicate_fact_id anomaly stays intact
                makeFact('dup-id', '重复编号一条', { fromSceneId: 's1', visibleTo: null }),
                makeFact('dup-id', '重复编号二条', { fromSceneId: 's1', visibleTo: null }),
            ],
        },
    };

    const matrix = buildKnowledgeMatrix(writing, makeActors());

    // lin @ s1: ONLY A1 (#2) and A2 (#3) conflict with each other; unrelated empty-ID facts & single override B1 have conflict: false
    const linS1 = getCell(matrix, 'lin', 's1');
    const byText = text => linS1.facts.find(f => f.text === text);

    const a1 = byText('空ID改编A1：钟声在黎明响起');
    const a2 = byText('空ID改编A2：钟声在午后响起');
    assert.ok(a1 && a2);
    assert.equal(a1.conflict, true);
    assert.equal(a2.conflict, true);
    assert.deepEqual(a1.conflictsWith, ['#3']);
    assert.deepEqual(a2.conflictsWith, ['#2']);

    const unrelatedCanon = byText('无关空ID原作：海雾很浓');
    const unrelatedAdapt = byText('无关空ID改编：灯塔漆成白色');
    const singleOverrideB = byText('空ID单条改编B1：码头南门敞开');
    assert.equal(unrelatedCanon?.conflict, false);
    assert.equal(Object.hasOwn(unrelatedCanon, 'conflictsWith'), false);
    assert.equal(unrelatedAdapt?.conflict, false);
    assert.equal(Object.hasOwn(unrelatedAdapt, 'conflictsWith'), false);
    assert.equal(singleOverrideB?.conflict, false);
    assert.equal(Object.hasOwn(singleOverrideB, 'conflictsWith'), false);

    // Invisible (A3) and not-yet-effective (A4) are excluded from lin @ s1
    assert.equal(byText('对林舟不可见的空ID改编A3'), undefined);
    assert.equal(byText('二场起效的空ID改编A4'), undefined);

    // zhou @ s1 sees only A3 (single override for canon-a) -> conflict: false!
    const zhouS1 = getCell(matrix, 'zhou', 's1');
    const zhouA3 = zhouS1.facts.find(f => f.text === '对林舟不可见的空ID改编A3');
    assert.equal(zhouA3?.conflict, false);

    // lin @ s2 sees A1 (#2), A2 (#3), AND A4 (#8) -> all 3 conflict with their 2 peers
    const linS2 = getCell(matrix, 'lin', 's2');
    const a4S2 = linS2.facts.find(f => f.text === '二场起效的空ID改编A4');
    assert.equal(a4S2?.conflict, true);
    assert.deepEqual(a4S2.conflictsWith, ['#2', '#3']);

    // conflictSummaryMap MUST NOT merge distinct empty-ID pairs overriding canon-a!
    // Expect 3 distinct summaries: (#2,#3) for lin@s1, (#2,#3,#8) for lin@s2, (#9,#10) for shen@s1+s2
    assert.equal(matrix.overview.adaptationConflicts.length, 3);

    // Non-empty duplicate_fact_id anomaly remains intact
    assert.ok(matrix.overview.anomalies.some(a => a.type === 'duplicate_fact_id' && a.factId === 'dup-id'));
});

test('M1: collapsed panel skips matrix build, static audit, and ALL DOM writes (containers + controls) across 100 edits, then renders ONCE on expand with latest text & filters', () => {
    let buildCalls = 0;
    let auditCalls = 0;
    let totalDomWrites = 0;

    const ALL_SELECTORS = [
        '[data-matrix="overview"]',
        '[data-matrix="grid"]',
        '[data-matrix="static"]',
        '[data-matrix="results"]',
        '[data-matrix="error"]',
        '[data-matrix="preview"]',
        '[data-matrix="status"]',
        '[data-matrix="hint"]',
        '[data-matrix-field="actor"]',
        '[data-matrix-field="scene"]',
        '[data-matrix-field="connection"]',
        '[data-matrix-action="audit"]',
        '[data-matrix-action="stop"]',
        '[data-matrix-action="resume"]',
        '[data-matrix-action="clear"]',
    ];

    function instrumentNode(el) {
        for (const prop of ['innerHTML', 'textContent', 'disabled', 'hidden', 'value']) {
            let current = el[prop];
            Object.defineProperty(el, prop, {
                get() { return current; },
                set(next) {
                    totalDomWrites++;
                    current = next;
                },
                configurable: true,
            });
        }
        el.classList = {
            toggle() { totalDomWrites++; },
            add() { totalDomWrites++; },
            remove() { totalDomWrites++; },
        };
    }

    // Build harness manually so nodes are instrumented BEFORE open() runs!
    const controls = new Map();
    const makeEl = (extra = {}) => {
        const listeners = new Map();
        const node = {
            value: '',
            textContent: '',
            innerHTML: '',
            hidden: false,
            disabled: false,
            open: false,
            dataset: {},
            classList: { toggle() {}, add() {}, remove() {} },
            addEventListener(type, fn) {
                let set = listeners.get(type);
                if (!set) { set = new Set(); listeners.set(type, set); }
                set.add(fn);
            },
            removeEventListener(type, fn) {
                listeners.get(type)?.delete(fn);
            },
            dispatchEvent(type) {
                for (const fn of [...(listeners.get(type) || [])]) fn({ type, target: this });
            },
            ...extra,
        };
        return node;
    };
    const find = selector => {
        if (!controls.has(selector)) {
            const node = makeEl(selector === '[data-matrix="panel"]' ? { open: false } : {});
            if (ALL_SELECTORS.includes(selector)) instrumentNode(node);
            controls.set(selector, node);
        }
        return controls.get(selector);
    };
    // Pre-create & instrument all nodes before open()
    for (const sel of ALL_SELECTORS) find(sel);

    const draft = {
        id: 'work-1',
        title: '雾港旧案',
        contentRevision: 5,
        connectionId: 'conn-review',
        characters: makeActors(),
        writing: makeBaseWriting(),
    };
    const view = {
        draft,
        connections: [{ id: 'conn-review', name: '审稿连接', revision: 1 }],
        busy: '',
        dirty: false,
        conflict: false,
    };
    let edits = 0;
    const matrixRoute = createMatrix({
        find,
        view,
        api: { createTask() { throw new Error('unexpected'); } },
        getEdits: () => edits,
        buildMatrix(writing, actors) {
            buildCalls++;
            return buildKnowledgeMatrix(writing, actors);
        },
        runStaticAudit(writing, actors) {
            auditCalls++;
            return runDeterministicContinuityAudit(writing, actors);
        },
    });

    // Panel started collapsed -> open() must NOT build matrix, run static audit, or write ANY DOM node!
    matrixRoute.open();
    assert.equal(buildCalls, 0);
    assert.equal(auditCalls, 0);
    assert.equal(totalDomWrites, 0);

    // Simulate 100 consecutive text edits + refresh() while collapsed
    const baseBuild = buildCalls;
    const baseAudit = auditCalls;
    const baseDomWrites = totalDomWrites;
    for (let i = 1; i <= 100; i++) {
        draft.writing.scenes[0].text = `草稿迭代第 ${i} 版，林舟在码头等待沈遥。`;
        edits = i;
        matrixRoute.refresh();
    }
    assert.equal(buildCalls - baseBuild, 0);
    assert.equal(auditCalls - baseAudit, 0);
    assert.equal(totalDomWrites - baseDomWrites, 0);

    // Change filter & connection while collapsed -> still ZERO builds and ZERO DOM writes
    matrixRoute.handleChange({ dataset: { matrixField: 'actor' }, value: 'lin' });
    matrixRoute.handleChange({ dataset: { matrixField: 'connection' }, value: 'conn-review' });
    assert.equal(buildCalls, 0);
    assert.equal(auditCalls, 0);
    assert.equal(totalDomWrites, 0);

    // Expand panel via open = true + toggle -> renders EXACTLY ONCE with latest text, connections, filter, and controls!
    const panel = find('[data-matrix="panel"]');
    panel.open = true;
    panel.dispatchEvent('toggle');
    assert.equal(buildCalls, 1);
    assert.equal(auditCalls, 1);
    assert.ok(totalDomWrites > 0);
    assert.match(find('[data-matrix="grid"]').innerHTML, /data-matrix-cell="lin:s1"/);
    assert.doesNotMatch(find('[data-matrix="grid"]').innerHTML, /data-matrix-cell="shen:s1"/);
    assert.match(find('[data-matrix-field="connection"]').innerHTML, /审稿连接/);
    // Static audit reflects latest edit (memory stale because s1 text changed)
    assert.match(find('[data-matrix="static"]').innerHTML, /场景记忆已过期/);

    // Close and re-open without edits -> zero redundant rebuilds and zero DOM writes!
    const writesAfterExpand = totalDomWrites;
    panel.open = false;
    panel.dispatchEvent('toggle');
    panel.open = true;
    panel.dispatchEvent('toggle');
    assert.equal(buildCalls, 1);
    assert.equal(auditCalls, 1);
    assert.equal(totalDomWrites, writesAfterExpand);
});

test('M1: collapsed edge cases — branch switch, stale-run abort, late async actors, hidden tab panel, and zero listener leaks', async () => {
    let buildCalls = 0;
    let auditCalls = 0;
    let totalDomWrites = 0;
    let resolveActors;
    const actorsPromise = new Promise(resolve => { resolveActors = resolve; });

    const INSTRUMENTED = new Set([
        '[data-matrix="overview"]',
        '[data-matrix="grid"]',
        '[data-matrix="static"]',
        '[data-matrix="results"]',
        '[data-matrix="error"]',
        '[data-matrix="preview"]',
        '[data-matrix="status"]',
        '[data-matrix="hint"]',
        '[data-matrix-field="actor"]',
        '[data-matrix-field="scene"]',
        '[data-matrix-field="connection"]',
        '[data-matrix-action="audit"]',
        '[data-matrix-action="stop"]',
        '[data-matrix-action="resume"]',
        '[data-matrix-action="clear"]',
    ]);

    const controls = new Map();
    const makeEl = (extra = {}, instrumented = false) => {
        const listeners = new Map();
        const node = {
            value: '',
            textContent: '',
            innerHTML: '',
            hidden: false,
            disabled: false,
            open: false,
            dataset: {},
            classList: { toggle() {}, add() {}, remove() {} },
            addEventListener(type, fn) {
                let set = listeners.get(type);
                if (!set) { set = new Set(); listeners.set(type, set); }
                set.add(fn);
            },
            removeEventListener(type, fn) {
                listeners.get(type)?.delete(fn);
            },
            dispatchEvent(type) {
                for (const fn of [...(listeners.get(type) || [])]) fn({ type, target: this });
            },
            listenerCount(type) {
                return listeners.get(type)?.size || 0;
            },
            ...extra,
        };
        if (instrumented) {
            for (const prop of ['innerHTML', 'textContent', 'disabled', 'hidden', 'value']) {
                let current = node[prop];
                Object.defineProperty(node, prop, {
                    get() { return current; },
                    set(next) {
                        totalDomWrites++;
                        current = next;
                    },
                    configurable: true,
                });
            }
            node.classList = {
                toggle() { totalDomWrites++; },
                add() { totalDomWrites++; },
                remove() { totalDomWrites++; },
            };
        }
        return node;
    };
    const find = selector => {
        if (!controls.has(selector)) controls.set(selector, makeEl({}, INSTRUMENTED.has(selector)));
        return controls.get(selector);
    };

    const draft = {
        id: 'work-lazy',
        title: '雾港',
        contentRevision: 1,
        connectionId: 'conn-1',
        // characters omitted -> triggers async api.characters()!
        writing: makeBaseWriting(),
    };
    const view = {
        draft,
        connections: [{ id: 'conn-1', name: '审稿连接', revision: 1 }],
        busy: '',
        dirty: false,
        conflict: false,
    };
    let edits = 0;
    let stopCount = 0;
    let resolveRun;
    const matrixRoute = createMatrix({
        find,
        view,
        getEdits: () => edits,
        api: {
            characters: () => actorsPromise,
            createTask: () => ({
                turn: { id: 't-lazy', status: 'running' },
                finishReason: 'stop',
                truncated: false,
                stop() { stopCount++; },
                run: () => new Promise(resolve => { resolveRun = resolve; }),
            }),
        },
        buildMatrix(w, a) {
            buildCalls++;
            return buildKnowledgeMatrix(w, a);
        },
        runStaticAudit(w, a) {
            auditCalls++;
            return runDeterministicContinuityAudit(w, a);
        },
    });

    const panel = find('[data-matrix="panel"]');
    const sourcesPanel = find('#writing-panel-sources');

    // Open while collapsed -> ZERO builds, ZERO DOM writes
    matrixRoute.open();
    assert.equal(panel.listenerCount('toggle'), 1);
    assert.equal(buildCalls, 0);
    assert.equal(auditCalls, 0);
    assert.equal(totalDomWrites, 0);

    // Late async actor arrival while collapsed -> MUST NOT build or write ANY DOM node (containers or controls)!
    resolveActors(makeActors());
    await actorsPromise;
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(buildCalls, 0);
    assert.equal(auditCalls, 0);
    assert.equal(totalDomWrites, 0);
    assert.equal(find('[data-matrix="grid"]').innerHTML, '');

    // Expand -> immediately shows loaded actors with EXACTLY ONE build!
    panel.open = true;
    panel.dispatchEvent('toggle');
    assert.equal(buildCalls, 1);
    assert.equal(auditCalls, 1);
    assert.match(find('[data-matrix="grid"]').innerHTML, /data-matrix-cell="lin:s1"/);

    // Start audit, then collapse panel & edit text -> stale run MUST still abort while collapsed with ZERO DOM writes!
    const runPromise = matrixRoute.handleAction('audit');
    assert.equal(matrixRoute.active, true);
    panel.open = false;
    panel.dispatchEvent('toggle');
    const writesBeforeCollapsedEdit = totalDomWrites;
    edits += 1;
    matrixRoute.refresh();
    assert.equal(matrixRoute.active, false);
    assert.equal(stopCount, 1);
    assert.equal(buildCalls, 1);
    assert.equal(totalDomWrites - writesBeforeCollapsedEdit, 0);
    resolveRun(JSON.stringify({ status: 'pass', findings: [] }));
    await runPromise;
    assert.equal(totalDomWrites - writesBeforeCollapsedEdit, 0);

    // Branch switch while collapsed -> resets filters, clears state, ZERO DOM writes until expanded!
    const writesBeforeBranchSwitch = totalDomWrites;
    matrixRoute.handleChange({ dataset: { matrixField: 'actor' }, value: 'lin' });
    draft.writing.timeline.id = 'alt-branch';
    matrixRoute.refresh();
    assert.equal(buildCalls, 1);
    assert.equal(totalDomWrites - writesBeforeBranchSwitch, 0);

    // Expand -> rebuilds once for new branch with cleared filter (all 3 actors visible) AND flushes branch notice!
    panel.open = true;
    panel.dispatchEvent('toggle');
    assert.equal(buildCalls, 2);
    assert.match(find('[data-matrix="status"]').textContent, /故事线或作品已切换/);
    assert.match(find('[data-matrix="grid"]').innerHTML, /data-matrix-cell="shen:s1"/);

    // Tab switch hides #writing-panel-sources even though details.open === true -> skips rebuilds & DOM writes while hidden
    sourcesPanel.hidden = true;
    const writesBeforeHiddenTab = totalDomWrites;
    draft.writing.scenes[0].text = '隐藏页签期间的新文本';
    matrixRoute.refresh();
    assert.equal(buildCalls, 2);
    assert.equal(totalDomWrites - writesBeforeHiddenTab, 0);

    // Switching back to #writing-panel-sources (hidden = false) + refresh() renders ONCE
    sourcesPanel.hidden = false;
    matrixRoute.refresh();
    assert.equal(buildCalls, 3);

    // Rapid open/close/open & re-open() / reset() / dispose() -> zero listener leaks!
    for (let i = 0; i < 5; i++) {
        matrixRoute.open();
        assert.equal(panel.listenerCount('toggle'), 1);
    }
    matrixRoute.reset();
    assert.equal(panel.listenerCount('toggle'), 0);
    matrixRoute.dispose();
    assert.equal(panel.listenerCount('toggle'), 0);
});

