import { createResearch } from '../public/modern/routes/writing-research.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareBranches } from '../public/modern/actions/writing-branch-diff.js';
import {
    formatExportManuscript,
    groupScenesByChapter,
    latestEffectiveProgress,
} from '../public/modern/actions/writing-chapter.js';
import {
    buildContinuityWindows,
    buildKnowledgeMatrix,
    continuityAuditPrompt,
    effectiveThreadState,
    runDeterministicContinuityAudit,
} from '../public/modern/actions/writing-matrix.js';
import { editTimeline } from '../public/modern/actions/writing-timeline.js';
import { renderMatrixOverview } from '../public/modern/components/writing-matrix.js';
import { renderFacts, renderResolvedScenes } from '../public/modern/components/writing-research.js';
import { renderBranchComparison, renderBranches } from '../public/modern/components/writing-timeline.js';
import { createTimeline } from '../public/modern/routes/writing-timeline.js';
import { createTransfer } from '../public/modern/routes/writing-transfer.js';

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
    ];
}

// ============================================================================
// 1. Branch Scene Diff & Light Checkpoints
// ============================================================================

test('compareBranches aligns strictly by scene.id, detects modified/added/removed/reordered and never conflates same-title different-id scenes', () => {
    const writing = deepFreeze({
        version: 1,
        kind: 'original',
        brief: '雾港旧案',
        activeSceneId: 's2',
        scenes: [
            { id: 's2', title: '灯塔暗室', chapterTitle: '第二章', text: '煤油灯熄灭了，铜哨还在桌上。' },
            { id: 's1', title: '码头初见', chapterTitle: '第一章', text: '钟声在七点敲响。' },
            { id: 's-new', title: '雨夜重逢', text: '当前线的新雨夜。' },
        ],
        timeline: {
            id: 'main',
            name: '主线',
            branches: [
                {
                    id: 'alt',
                    name: '支线A',
                    at,
                    data: {
                        kind: 'original',
                        brief: '雾港旧案',
                        activeSceneId: 's1',
                        scenes: [
                            { id: 's1', title: '码头初见', chapterTitle: '第一章', text: '钟声在七点敲响。' },
                            { id: 's2', title: '灯塔暗室', chapterTitle: '第一章', text: '煤油灯亮着，铜哨不见了。' },
                            { id: 's-old', title: '雨夜重逢', text: '支线的旧雨夜。' },
                        ],
                    },
                },
            ],
            checkpoints: [],
        },
    });

    const comparison = compareBranches(writing, 'alt');
    assert.equal(comparison.currentName, '主线');
    assert.equal(comparison.otherName, '支线A');
    assert.equal(comparison.otherBranchId, 'alt');
    assert.deepEqual(comparison.summary, {
        total: 4,
        modified: 1,
        onlyCurrent: 1,
        onlyOther: 1,
        reordered: 2,
        unchanged: 1,
    });

    const byId = new Map(comparison.items.map(item => [item.sceneId, item]));
    assert.equal(byId.get('s2').status, 'modified');
    assert.equal(byId.get('s2').reordered, true);
    assert.equal(byId.get('s2').beforeText, '煤油灯亮着，铜哨不见了。');
    assert.equal(byId.get('s2').afterText, '煤油灯熄灭了，铜哨还在桌上。');
    assert.equal(byId.get('s1').status, 'unchanged');
    assert.equal(byId.get('s1').reordered, true);
    // Same title '雨夜重逢' with different scene.id MUST stay separate!
    assert.equal(byId.get('s-new').status, 'only-current');
    assert.equal(byId.get('s-new').afterText, '当前线的新雨夜。');
    assert.equal(byId.get('s-old').status, 'only-other');
    assert.equal(byId.get('s-old').beforeText, '支线的旧雨夜。');

    const html = renderBranchComparison(comparison);
    assert.match(html, /class="writing-branch-compare"/);
    assert.match(html, /data-timeline-action="close-compare"/);
    assert.match(html, /writing-audit-diff/);
    assert.match(html, /<del>.*<\/del>/);
    assert.match(html, /<ins>.*<\/ins>/);
    assert.match(html, /顺序已调/);
});

test('renderBranchComparison escapes HTML in branch names, titles, and scene text', () => {
    const writing = {
        scenes: [{ id: 's1', title: '<img src=x onerror=alert(1)>', text: '<b>now</b>' }],
        timeline: {
            id: 'main',
            name: '<script>a</script>',
            branches: [{
                id: 'b1',
                name: '<svg onload=1>',
                at,
                data: { scenes: [{ id: 's1', title: '<i>old</i>', text: '<b>old</b>' }] },
            }],
            checkpoints: [],
        },
    };
    const html = renderBranchComparison(compareBranches(writing, 'b1'));
    assert.doesNotMatch(html, /<script>|<svg|<img|<\/?b>|<\/?i>/);
    assert.match(html, /&lt;script&gt;a&lt;\/script&gt;/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('timeline route compare-branch is strictly read-only and light checkpoint checkbox forwards light option', async () => {
    const writing = {
        version: 1,
        kind: 'original',
        brief: '',
        activeSceneId: 's1',
        scenes: [
            {
                id: 's1',
                title: '开篇',
                text: '当前线正文',
                versions: [{ id: 'v1', at, label: '初稿', text: '旧正文' }],
            },
        ],
        timeline: {
            id: 'main',
            name: '主线',
            branches: [{
                id: 'b1',
                name: '支线',
                at,
                data: {
                    kind: 'original',
                    brief: '',
                    activeSceneId: 's1',
                    scenes: [{ id: 's1', title: '开篇', text: '支线正文' }],
                },
            }],
            checkpoints: [],
        },
    };

    const branchesHtml = renderBranches(writing);
    assert.match(branchesHtml, /data-timeline-action="compare-branch"/);
    assert.match(branchesHtml, /data-timeline="branch-diff" hidden/);
    assert.match(branchesHtml, /data-timeline-field="light">/);

    const diffBox = { innerHTML: '', hidden: true };
    const noticeBox = { textContent: '' };
    const branchesBox = { innerHTML: '' };
    const fields = {
        branch: { value: 'b1' },
        name: { value: '轻快照1' },
        current: { value: '主线' },
        light: { checked: true },
    };
    const view = { draft: { id: 'w1', writing }, busy: false, conflict: false, dirty: false, connections: [] };
    let changedCount = 0;
    let switchCount = 0;
    const timeline = createTimeline({
        find(selector) {
            if (selector === '[data-timeline="branch-diff"]') return diffBox;
            if (selector === '[data-timeline="notice"]') return noticeBox;
            if (selector === '[data-timeline="branches"]') return branchesBox;
            if (selector === '[data-writing-branch]') return { textContent: '' };
            const fieldMatch = selector.match(/^\[data-timeline-field="(.+)"\]$/);
            if (fieldMatch) return fields[fieldMatch[1]];
            return null;
        },
        view,
        api: {},
        changed: () => { changedCount++; },
        refresh: () => {},
        locked: () => '',
        switchWork: () => { switchCount++; },
        canSwitch: () => true,
    });

    const beforeSnapshot = structuredClone(view.draft.writing);
    await timeline.handleAction('compare-branch');
    assert.equal(diffBox.hidden, false);
    assert.match(diffBox.innerHTML, /writing-branch-compare/);
    assert.equal(changedCount, 0);
    assert.equal(switchCount, 0);
    assert.deepEqual(view.draft.writing, beforeSnapshot);

    await timeline.handleAction('close-compare');
    assert.equal(diffBox.hidden, true);
    assert.equal(diffBox.innerHTML, '');
    assert.equal(changedCount, 0);

    // Save light checkpoint: checkpoint drops scene.versions, current line keeps scene.versions
    await timeline.handleAction('checkpoint');
    assert.equal(changedCount, 1);
    const cp = view.draft.writing.timeline.checkpoints[0];
    assert.equal(cp.name, '轻快照1');
    assert.equal(cp.data.scenes[0].versions, undefined);
    assert.equal(view.draft.writing.scenes[0].versions.length, 1);

    // Restoring light checkpoint works transparently
    const restored = editTimeline(view.draft.writing, { action: 'restore', selected: cp.id, id: 'b2', name: '从轻快照恢复', at });
    assert.equal(restored.scenes[0].text, '当前线正文');
    assert.equal(restored.scenes[0].versions, undefined);
});

// ============================================================================
// 2. Foreshadowing / Promise Lifecycle `thread`
// ============================================================================

test('thread lifecycle: legacy secret/pending default to open without mutation, resolved/abandoned suppress unclosed_review_item, and visibility cells stay untouched', () => {
    const actors = makeActors();
    const baseFacts = [
        makeFact('f-secret-legacy', '收据是伪造的', { category: 'secret', fromSceneId: 's1', visibleTo: ['shen'] }),
        makeFact('f-pending-legacy', '铜哨归属待查', { kind: 'pending', category: 'item', fromSceneId: 's1', visibleTo: null }),
        makeFact('f-resolved', '旧怀表之谜', {
            category: 'secret',
            fromSceneId: 's1',
            visibleTo: ['lin'],
            thread: { state: 'resolved', resolvedSceneId: 's2' },
        }),
        makeFact('f-abandoned', '弃用的密室线索', {
            category: 'secret',
            fromSceneId: 's1',
            visibleTo: ['lin'],
            thread: { state: 'abandoned', resolvedSceneId: '' },
        }),
        makeFact('f-plain', '港口七点鸣钟', { category: 'event', fromSceneId: 's1', visibleTo: null }),
    ];

    const writing = deepFreeze({
        version: 1,
        kind: 'original',
        brief: '雾港',
        activeSceneId: 's2',
        scenes: [
            { id: 's1', title: '码头', text: '码头起雾了。' },
            { id: 's2', title: '灯塔', text: '怀表在灯塔里找到。' },
        ],
        research: { strict: true, publicBrief: '', aliases: [], facts: baseFacts },
    });

    assert.equal(effectiveThreadState(baseFacts[0]), 'open');
    assert.equal(effectiveThreadState(baseFacts[1]), 'open');
    assert.equal(effectiveThreadState(baseFacts[2]), 'resolved');
    assert.equal(effectiveThreadState(baseFacts[3]), 'abandoned');
    assert.equal(effectiveThreadState(baseFacts[4]), '');

    const matrix = buildKnowledgeMatrix(writing, actors);
    assert.deepEqual(matrix.overview.threads.open.map(item => item.id), ['f-secret-legacy', 'f-pending-legacy']);
    assert.deepEqual(matrix.overview.threads.resolved.map(item => item.id), ['f-resolved']);
    assert.deepEqual(matrix.overview.threads.abandoned.map(item => item.id), ['f-abandoned']);

    // Verify visibleTo & actor cells are 100% identical to facts without thread
    const writingWithoutThread = {
        ...writing,
        research: {
            ...writing.research,
            facts: baseFacts.map(({ thread: _ignored, ...rest }) => rest),
        },
    };
    const matrixWithoutThread = buildKnowledgeMatrix(writingWithoutThread, actors);
    assert.deepEqual(matrix.cells, matrixWithoutThread.cells);

    // Deterministic audit: only effectiveThreadState === 'open' produces unclosed_review_item
    const findings = runDeterministicContinuityAudit(writing, actors);
    const unclosedIds = findings.filter(f => f.type === 'unclosed_review_item').map(f => f.factId);
    assert.deepEqual(unclosedIds, ['f-secret-legacy', 'f-pending-legacy']);
    assert.equal(findings.some(f => f.type === 'invalid_thread_ref'), false);

    // Overview HTML keeps existing labels and shows thread counts
    const overviewHtml = renderMatrixOverview(matrix);
    assert.match(overviewHtml, /秘密条目/);
    assert.match(overviewHtml, /待确认/);
    assert.match(overviewHtml, /待回收伏笔.*2/);
    assert.match(overviewHtml, /已回收伏笔.*1/);
    assert.match(overviewHtml, /已放弃伏笔.*1/);

    // continuityAuditPrompt includes thread metadata and rule
    const win = buildContinuityWindows(writing, actors).windows[0];
    const prompt = continuityAuditPrompt(win, writing, actors);
    assert.match(prompt, /thread\.state/);
    assert.match(prompt, /"resolved"/);
    assert.match(prompt, /"abandoned"/);
    const payloadJson = JSON.parse(prompt.slice(prompt.indexOf('{"brief":')));
    const resolvedFact = payloadJson.facts.find(f => f.id === 'f-resolved');
    const legacyFact = payloadJson.facts.find(f => f.id === 'f-secret-legacy');
    assert.deepEqual(resolvedFact.thread, { state: 'resolved', resolvedSceneId: 's2' });
    assert.equal(legacyFact.thread, null);

    // renderFacts shows subtle badge only when thread is set
    const factsHtml = renderFacts(writing, actors);
    assert.match(factsHtml, /已回收/);
    assert.match(factsHtml, /已放弃/);
    assert.match(factsHtml, /回收于：/);

    // renderResolvedScenes filters to index >= fromSceneId
    const resolvedOpts = renderResolvedScenes(writing, 's2');
    assert.doesNotMatch(resolvedOpts, /value="s1"/);
    assert.match(resolvedOpts, /value="s2"/);
});

test('runDeterministicContinuityAudit flags invalid_thread_ref for missing or earlier resolvedSceneId', () => {
    const writing = {
        scenes: [
            { id: 's1', title: '第一章', text: '一' },
            { id: 's2', title: '第二章', text: '二' },
        ],
        research: {
            strict: true,
            publicBrief: '',
            aliases: [],
            facts: [
                makeFact('bad-missing', '缺失回收场', {
                    fromSceneId: 's1',
                    thread: { state: 'resolved', resolvedSceneId: 's-missing' },
                }),
                makeFact('bad-early', '倒序回收场', {
                    fromSceneId: 's2',
                    thread: { state: 'resolved', resolvedSceneId: 's1' },
                }),
            ],
        },
    };
    const findings = runDeterministicContinuityAudit(writing, []);
    const invalid = findings.filter(f => f.type === 'invalid_thread_ref');
    assert.equal(invalid.length, 2);
    assert.deepEqual(invalid.map(f => f.factId), ['bad-missing', 'bad-early']);
    assert.equal(invalid.every(f => f.severity === 'warning'), true);
});

// ============================================================================
// 3. Chapter Grouping, Manuscript Export & Progress Carry
// ============================================================================

test('groupScenesByChapter keeps flat zero-chapter mode and groups multi-chapter scenes with leading prologue', () => {
    const flatScenes = deepFreeze([
        { id: 's1', title: '开篇', text: '一' },
        { id: 's2', title: '续篇', chapterTitle: '   ', text: '二' },
    ]);
    const flat = groupScenesByChapter(flatScenes);
    assert.equal(flat.hasChapters, false);
    assert.equal(flat.groups.length, 1);
    assert.equal(flat.groups[0].chapterTitle, '');
    assert.deepEqual(flat.groups[0].scenes.map(item => item.index), [0, 1]);

    const chapterScenes = deepFreeze([
        { id: 's0', title: '楔子', text: '雾起' },
        { id: 's1', title: '码头', chapterTitle: '第一章 雾港', text: '钟声' },
        { id: 's2', title: '暗巷', text: '脚步' },
        { id: 's3', title: '灯塔', chapterTitle: '第二章 铜哨', text: '灯光' },
    ]);
    const grouped = groupScenesByChapter(chapterScenes);
    assert.equal(grouped.hasChapters, true);
    assert.equal(grouped.groups.length, 3);
    assert.equal(grouped.groups[0].chapterTitle, '');
    assert.deepEqual(grouped.groups[0].scenes.map(item => item.scene.id), ['s0']);
    assert.equal(grouped.groups[1].chapterTitle, '第一章 雾港');
    assert.deepEqual(grouped.groups[1].scenes.map(item => item.scene.id), ['s1', 's2']);
    assert.equal(grouped.groups[2].chapterTitle, '第二章 铜哨');
    assert.deepEqual(grouped.groups[2].scenes.map(item => item.scene.id), ['s3']);
});

test('formatExportManuscript preserves byte-for-byte parity when chapterTitle is absent/empty and adds clean chapter headings when present', () => {
    const title = '雾港旧案';
    const noChapterScenes = [
        { id: 's1', title: '码头初见', text: '第一段正文。' },
        { id: 's2', title: '灯塔暗室', chapterTitle: '', text: '第二段正文。' },
    ];
    for (const format of ['md', 'txt']) {
        const md = format === 'md';
        const legacy = [(md ? '# ' : '') + title, ...noChapterScenes.flatMap(scene => [(md ? '## ' : '') + scene.title, scene.text])].join('\n\n');
        assert.equal(formatExportManuscript(title, noChapterScenes, format), legacy);
    }

    const chapterScenes = [
        { id: 's0', title: '楔子', text: '引子正文。' },
        { id: 's1', title: '码头初见', chapterTitle: '第一章 雾港', text: '第一场正文。' },
        { id: 's2', title: '暗巷追踪', text: '第二场正文。' },
        { id: 's3', title: '灯塔对峙', chapterTitle: '第二章 铜哨', text: '第三场正文。' },
    ];
    assert.equal(
        formatExportManuscript(title, chapterScenes, 'md'),
        [
            '# 雾港旧案',
            '## 楔子',
            '引子正文。',
            '## 第一章 雾港',
            '### 码头初见',
            '第一场正文。',
            '### 暗巷追踪',
            '第二场正文。',
            '## 第二章 铜哨',
            '### 灯塔对峙',
            '第三场正文。',
        ].join('\n\n'),
    );
    assert.equal(
        formatExportManuscript(title, chapterScenes, 'txt'),
        [
            '雾港旧案',
            '楔子',
            '引子正文。',
            '第一章 雾港',
            '码头初见',
            '第一场正文。',
            '暗巷追踪',
            '第二场正文。',
            '第二章 铜哨',
            '灯塔对峙',
            '第三场正文。',
        ].join('\n\n'),
    );
});

test('latestEffectiveProgress skips empty scenes, copies only location/relationships/notes with rotation 0, and never copies memory/versions/worldInfo', () => {
    const scenes = deepFreeze([
        {
            id: 's1',
            title: '第一场',
            text: '一',
            progress: { rotation: 5, location: '码头', relationships: '林舟警惕沈遥', notes: '铜哨在口袋里' },
            memory: { text: '秘密记忆', visibleTo: ['lin'], sourceText: '一' },
            versions: [{ id: 'v1', at, label: '初稿', text: '旧' }],
            worldInfo: { turnIndex: 3, state: { a: 1 } },
            publicProjections: { leak: true },
        },
        {
            id: 's2',
            title: '第二场',
            text: '二',
            progress: { rotation: 2, location: '   ', relationships: '', notes: '' },
        },
        {
            id: 's3',
            title: '第三场',
            text: '三',
        },
    ]);

    const carried = latestEffectiveProgress(scenes);
    assert.deepEqual(carried, {
        rotation: 0,
        location: '码头',
        relationships: '林舟警惕沈遥',
        notes: '铜哨在口袋里',
    });
    assert.deepEqual(Object.keys(carried).sort(), ['location', 'notes', 'relationships', 'rotation']);

    assert.equal(latestEffectiveProgress(scenes, 0), null);
    assert.equal(latestEffectiveProgress([{ id: 'e1', title: '空', text: '' }]), null);
});

// ============================================================================
// 4. Private-anchor Export Confirmation Gate in writing-transfer.js
// ============================================================================

test('writing-transfer export gate warns on private voice anchor, aborts on cancel, and skips warning for public anchor', async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevCreateObjectURL = URL.createObjectURL;
    const prevRevokeObjectURL = URL.revokeObjectURL;

    const confirmCalls = [];
    let confirmReturn = false;
    let exportCalls = 0;
    const downloads = [];

    globalThis.window = {
        confirm(message) {
            confirmCalls.push(message);
            return confirmReturn;
        },
    };
    globalThis.document = {
        body: { appendChild() {} },
        createElement() {
            return {
                href: '',
                download: '',
                click() { downloads.push(this.download); },
                remove() {},
            };
        },
    };
    URL.createObjectURL = () => 'blob:mock';
    URL.revokeObjectURL = () => {};

    try {
        const makeDraft = voice => ({
            id: 'w1',
            title: '雾港旧案',
            writing: {
                version: 1,
                kind: 'original',
                brief: '',
                activeSceneId: 's1',
                scenes: [{ id: 's1', title: '开篇', text: '正文' }],
                ...(voice ? { voice } : {}),
            },
        });

        const view = {
            busy: false,
            dirty: false,
            conflict: false,
            draft: makeDraft({ anchor: { text: '冷峻短句样段', public: false }, quirks: [], allow: [] }),
        };
        const transfer = createTransfer({
            ctx: {
                writing: {
                    async exportWork() {
                        exportCalls++;
                        return { format: 'modern-writing', version: 1, writing: view.draft.writing };
                    },
                },
                showToast(title, msg) { throw new Error(`Unexpected toast: ${title} ${msg}`); },
            },
            view,
            find: () => null,
            showWork: () => {},
            workflow: { active: false },
        });

        const target = { dataset: { transfer: 'export' }, disabled: false, isConnected: true };

        // Cancel aborts export completely
        confirmReturn = false;
        await transfer.handle(target, async () => {});
        assert.equal(confirmCalls.length, 1);
        assert.match(confirmCalls[0], /私有文风样段/);
        assert.equal(exportCalls, 0);
        assert.equal(downloads.length, 0);

        // Confirm proceeds with export
        confirmReturn = true;
        await transfer.handle(target, async () => {});
        assert.equal(confirmCalls.length, 2);
        assert.equal(exportCalls, 1);
        assert.equal(downloads.length, 1);

        // Public anchor exports without warning
        view.draft = makeDraft({ anchor: { text: '公开文风样段', public: true }, quirks: [], allow: [] });
        await transfer.handle(target, async () => {});
        assert.equal(confirmCalls.length, 2);
        assert.equal(exportCalls, 2);
        assert.equal(downloads.length, 2);
    } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
        URL.createObjectURL = prevCreateObjectURL;
        URL.revokeObjectURL = prevRevokeObjectURL;
    }
});

test('editing fact text preserves opaque threads until the author edits the thread', () => {
    for (const thread of [{ note: '旧' }, { state: 'open', note: '旧' }, { state: 'resolved', note: '旧' }, null]) {
        const fact = makeFact('f', '原文', { thread });
        const draft = { characters: [], writing: { scenes: [{ id: 's', title: '', text: '' }], activeSceneId: 's',
            research: { strict: true, aliases: [], facts: [fact], publicBrief: '' } } };
        const elements = new Map();
        const find = selector => {
            if (!elements.has(selector)) elements.set(selector, {
                value: '', textContent: '', dataset: {}, children: [], validity: {}, classList: { toggle() {} },
                addEventListener() {}, replaceChildren() {}, focus() {}, select() {}, close() {},
                querySelectorAll: () => [], closest() { return this; },
            });
            return elements.get(selector);
        };
        const panel = createResearch({ find, view: { draft, connections: [] }, pendingChanged() {}, changed() {}, api: { characters: async () => [] } });
        panel.open();
        const update = (name, value) => {
            panel.handleAction('edit', { dataset: { researchId: 'f' } });
            const target = find(`[data-research-field="${name}"]`);
            target.value = value;
            target.dataset.researchField = name;
            panel.handleInput(target);
            panel.handleAction('apply', { dataset: {} });
        };
        update('text', '新文');
        assert.equal(fact.text, '新文');
        assert.deepEqual(fact.thread, thread);
        update('threadState', 'abandoned');
        assert.deepEqual(fact.thread, { state: 'abandoned', resolvedSceneId: '' });
        update('threadState', '');
        assert.ok(!Object.hasOwn(fact, 'thread'));
    }
});
