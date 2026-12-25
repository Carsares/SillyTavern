import test from 'node:test';
import assert from 'node:assert/strict';
import { createWritingActions } from '../public/modern/actions/writing.js';
import {
    STARTER_PREVIEW_MAX_CHARS,
    STARTER_STRICT_BEAT_WARNING,
    applyBeatsToDirective,
    applyHookToSceneText,
    buildStarterPreview,
    isStarterCardEligible,
    isStarterCardVisible,
    planQuirkMerge,
} from '../public/modern/actions/writing-starter.js';
import { createWritingTask } from '../public/modern/actions/writing-task.js';
import { renderStarterCardBody, renderStarterCardSlot } from '../public/modern/components/writing-starter.js';
import { createStarterCard } from '../public/modern/routes/writing-starter.js';

function makeWork({
    id = 'work-1',
    kind = 'original',
    contentRevision = 0,
    scene1Text = '',
    extraScenes = [],
    activeSceneId = 's1',
    characterIds = ['linzhou.png'],
    characters = [{ id: 'char-a', name: '林舟' }],
    connectionId = 'conn-primary',
    tiers = undefined,
    strict = false,
    voice = undefined,
    brief = '雨夜照相馆内的试探。',
} = {}) {
    return {
        id,
        title: '雨夜照相馆',
        connectionId,
        contentRevision,
        characters,
        writing: {
            version: 1,
            kind,
            brief,
            sources: { characterIds, worldbookIds: [] },
            scenes: [{ id: 's1', title: '第一场', text: scene1Text }, ...extraScenes],
            activeSceneId,
            ...(tiers ? { tiers } : {}),
            ...(strict ? { research: { strict: true, publicBrief: '', aliases: [], facts: [] } } : {}),
            ...(voice !== undefined ? { voice } : {}),
        },
    };
}

function makeStarterFixture({ work, connections, snapshotChars, taskFactory, locked = () => '', directorBusy = () => false, voiceInvalid = () => false } = {}) {
    const panel = { hidden: true };
    const body = { innerHTML: '' };
    const openBtn = { disabled: false };
    const directive = { value: '' };
    const view = {
        draft: work,
        connections: connections || [
            { id: 'conn-primary', name: '主力连接', revision: 1 },
            { id: 'conn-assist', name: '辅助连接', revision: 1 },
        ],
        dirty: false,
        busy: '',
        conflict: false,
    };
    const replaced = [];
    let changedCalls = 0;
    let voiceUpdatedCalls = 0;
    const taskCalls = [];

    const api = {
        starterSnapshot: async () => ({
            work,
            characters: snapshotChars || [
                {
                    id: 'char-a',
                    name: '林舟',
                    description: '霞飞路老照相馆掌柜。',
                    personality: '话少警惕，遇到可疑来客总先问存根日期。',
                    scenario: '雨夜十点的柜台。',
                },
            ],
        }),
        createTask: (draft, spec, frozen) => {
            taskCalls.push({ draft, spec, frozen });
            return taskFactory(draft, spec, frozen);
        },
    };

    const controller = createStarterCard({
        find: sel => {
            if (sel === '[data-starter-card="panel"]') return panel;
            if (sel === '[data-starter-card="body"]') return body;
            if (sel === '[data-starter-card-action="open"]') return openBtn;
            if (sel === '[data-director-field="directive"]') return directive;
            return null;
        },
        api,
        view,
        replaceText: (nextText, label) => {
            replaced.push({ nextText, label });
            const active = work.writing.scenes.find(s => s.id === work.writing.activeSceneId);
            active.text = nextText;
            work.contentRevision += 1;
        },
        changed: () => { changedCalls++; },
        locked,
        directorBusy,
        voiceHasInvalidInput: voiceInvalid,
        onVoiceUpdated: () => { voiceUpdatedCalls++; },
        stateChanged: () => {},
    });
    controller.setWork(work);

    return {
        controller,
        panel,
        body,
        directive,
        view,
        replaced,
        taskCalls,
        get changedCalls() { return changedCalls; },
        get voiceUpdatedCalls() { return voiceUpdatedCalls; },
    };
}

test('可见性完整真值表：空首场、导入开场白、rev0单场带角色非续写、Scene2隐藏、phase!==idle持续可见', () => {
    // 1. Empty Scene 1 -> eligible even with rev > 0 and multiple scenes
    assert.equal(isStarterCardEligible(makeWork({ contentRevision: 5, scene1Text: '   ', extraScenes: [{ id: 's2', title: '第二场', text: 'x' }] })), true);

    // 2. Imported greeting exact match -> eligible even with rev > 0 and kind=continuation
    const greeting = '林舟抬眼看了看你。';
    assert.equal(isStarterCardEligible(makeWork({ contentRevision: 3, kind: 'continuation', scene1Text: greeting }), { sessionImportedGreeting: greeting }), true);
    assert.equal(isStarterCardEligible(makeWork({ contentRevision: 3, kind: 'continuation', scene1Text: greeting + '改动' }), { sessionImportedGreeting: greeting }), false);

    // 3. contentRevision===0 && scenes.length===1 && has characters && kind!=='continuation' -> eligible even with non-empty text
    assert.equal(isStarterCardEligible(makeWork({ contentRevision: 0, kind: 'original', scene1Text: '已有手写段落', characterIds: ['a.png'] })), true);
    assert.equal(isStarterCardEligible(makeWork({ contentRevision: 0, kind: 'continuation', scene1Text: '已有续写段落', characterIds: ['a.png'] })), false);
    assert.equal(isStarterCardEligible(makeWork({ contentRevision: 0, kind: 'original', scene1Text: '已有手写段落', characterIds: [] })), false);
    assert.equal(isStarterCardEligible(makeWork({ contentRevision: 1, kind: 'original', scene1Text: '已有手写段落', characterIds: ['a.png'] })), false);

    // 4. Scene 2 active -> NEVER eligible
    assert.equal(isStarterCardEligible(makeWork({
        contentRevision: 0,
        scene1Text: '',
        extraScenes: [{ id: 's2', title: '第二场', text: '' }],
        activeSceneId: 's2',
    })), false);

    // 5. phase !== 'idle' keeps panel visible even after hook adoption makes Scene 1 non-empty and rev > 0
    const afterAdoptWork = makeWork({ contentRevision: 2, scene1Text: '采纳后的正文' });
    assert.equal(isStarterCardVisible(afterAdoptWork, { phase: 'idle' }), false);
    assert.equal(isStarterCardVisible(afterAdoptWork, { phase: 'ready' }), true);
    assert.equal(isStarterCardVisible(afterAdoptWork, { phase: 'preview' }), true);
});

test('预览冻结精确发送串、零自动调用、4000码点截断、以及脏状态/冲突/缺连接/占用时禁用确认发送', async () => {
    const longBrief = '简'.repeat(STARTER_PREVIEW_MAX_CHARS + 50);
    const work = makeWork({
        brief: longBrief,
        scene1Text: '',
        tiers: { assistantConnectionId: 'conn-assist', overrides: {} },
    });
    const preview = buildStarterPreview(work, {
        characters: [{ id: 'char-a', name: '林舟', description: '描述一二', personality: '性格', scenario: '背景' }],
        connections: [
            { id: 'conn-primary', name: '主力连接', revision: 1 },
            { id: 'conn-assist', name: '辅助连接', revision: 1 },
        ],
    });
    assert.equal(preview.briefPreview.truncated, true);
    assert.equal(Array.from(preview.briefPreview.text).length, STARTER_PREVIEW_MAX_CHARS);
    assert.equal(preview.connection.connectionId, 'conn-assist');
    assert.equal(preview.connection.tierLabel, '辅助档');
    assert.ok(preview.excluded.includes('mes_example'));
    assert.ok(preview.excluded.includes('口味标尺'));

    let lockedReason = '';
    const fix = makeStarterFixture({
        work,
        locked: () => lockedReason,
        taskFactory: () => ({
            turn: {
                starterResult: {
                    version: 1,
                    hooks: [{ angle: '切入1', opening: '开头正文一。', question: '为何敲门？' }],
                    beats: ['节拍一'],
                    quirks: [],
                    rejected: { hooks: 0, beats: 0, quirks: 0 },
                },
            },
            run: async () => '{"ok":true}',
            stop: () => {},
        }),
    });

    await fix.controller.handleAction('open');
    assert.equal(fix.controller.phase, 'preview');
    assert.equal(fix.taskCalls.length, 0); // 0 model calls on preview!
    assert.ok(fix.body.innerHTML.includes('辅助连接'));
    assert.ok(fix.body.innerHTML.includes('不发送的内容'));

    // Blocked on dirty
    fix.view.dirty = true;
    fix.controller.refresh();
    await fix.controller.handleAction('confirm');
    assert.equal(fix.taskCalls.length, 0);
    assert.ok(fix.body.innerHTML.includes('请先保存作品'));

    // Blocked on conflict
    fix.view.dirty = false;
    fix.view.conflict = true;
    fix.controller.refresh();
    await fix.controller.handleAction('confirm');
    assert.equal(fix.taskCalls.length, 0);
    assert.ok(fix.body.innerHTML.includes('版本冲突'));

    // Blocked on locked (another task running or invalid voice/taste)
    fix.view.conflict = false;
    lockedReason = '审稿还在进行';
    fix.controller.refresh();
    await fix.controller.handleAction('confirm');
    assert.equal(fix.taskCalls.length, 0);
    assert.ok(fix.body.innerHTML.includes('审稿还在进行'));

    // Blocked on missing/invalid connection (never silently switches provider)
    lockedReason = '';
    fix.view.connections = [{ id: 'conn-other', name: '其他连接', revision: 1 }];
    fix.controller.refresh();
    await fix.controller.handleAction('confirm');
    assert.equal(fix.taskCalls.length, 0);
    assert.ok(fix.body.innerHTML.includes('模型连接'));

    // Restore valid connection -> confirm sends exact frozen string
    fix.view.connections = [
        { id: 'conn-primary', name: '主力连接', revision: 1 },
        { id: 'conn-assist', name: '辅助连接', revision: 1 },
    ];
    fix.controller.refresh();
    const frozenBeforeSend = buildStarterPreview(work, {
        characters: [{
            id: 'char-a',
            name: '林舟',
            description: '霞飞路老照相馆掌柜。',
            personality: '话少警惕，遇到可疑来客总先问存根日期。',
            scenario: '雨夜十点的柜台。',
        }],
        connections: fix.view.connections,
    }).content;
    await fix.controller.handleAction('confirm');
    assert.equal(fix.taskCalls.length, 1);
    assert.equal(fix.taskCalls[0].spec.kind, 'starter');
    assert.equal(fix.taskCalls[0].spec.content, frozenBeforeSend);
    assert.equal(fix.controller.phase, 'ready');
});

test('断线/超时恢复：进入 unknown 并通过「检查状态」复用同一 task，绝不重发新请求', async () => {
    const work = makeWork();
    let runCount = 0;
    const verifiedResult = {
        version: 1,
        hooks: [{ angle: '切入', opening: '雨夜敲门。', question: '来者何人？' }],
        beats: ['节拍A'],
        quirks: [],
        rejected: { hooks: 0, beats: 0, quirks: 0 },
    };
    const fix = makeStarterFixture({
        work,
        taskFactory: () => {
            const instance = {
                turn: null,
                stop: () => {},
                run: async () => {
                    runCount++;
                    if (runCount === 1) {
                        throw Object.assign(new Error('网络中断'), { unresolved: true });
                    }
                    instance.turn = { starterResult: verifiedResult };
                    return JSON.stringify(verifiedResult);
                },
            };
            return instance;
        },
    });

    await fix.controller.handleAction('open');
    await fix.controller.handleAction('confirm');
    assert.equal(fix.controller.phase, 'unknown');
    assert.equal(fix.taskCalls.length, 1);
    assert.ok(fix.body.innerHTML.includes('检查状态'));

    await fix.controller.handleAction('resume');
    assert.equal(fix.taskCalls.length, 1); // Same task reused, never created a 2nd task!
    assert.equal(runCount, 2);
    assert.equal(fix.controller.phase, 'ready');
});

test('开头采纳：空首场直填、非空首场显式替换/追加、单步撤销及手动编辑后撤销失效', async () => {
    const work = makeWork({ scene1Text: '' });
    const fix = makeStarterFixture({
        work,
        taskFactory: () => ({
            turn: {
                starterResult: {
                    version: 1,
                    hooks: [
                        { angle: '雨夜悬念', opening: '开头一：窗外雨声急促。', question: '谁在门外？' },
                        { angle: '暗房对峙', opening: '开头二：红灯映出人影。', question: '底片里是什么？' },
                    ],
                    beats: ['节拍一'],
                    quirks: [],
                    rejected: { hooks: 0, beats: 0, quirks: 0 },
                },
            },
            run: async () => '{}',
            stop: () => {},
        }),
    });

    await fix.controller.handleAction('open');
    await fix.controller.handleAction('confirm');

    // Empty Scene 1 -> fills directly via replaceText
    await fix.controller.handleAction('adopt-hook', { dataset: { starterCardHook: '0' } });
    assert.equal(work.writing.scenes[0].text, '开头一：窗外雨声急促。');
    assert.equal(fix.panel.hidden, false); // Stays visible after hook adoption!
    assert.ok(fix.body.innerHTML.includes('撤销采纳'));

    // Non-empty Scene 1 -> shows explicit replace vs append choice (never silently overwrites)
    await fix.controller.handleAction('adopt-hook', { dataset: { starterCardHook: '1' } });
    assert.equal(work.writing.scenes[0].text, '开头一：窗外雨声急促。');
    assert.ok(fix.body.innerHTML.includes('替换首场'));
    assert.ok(fix.body.innerHTML.includes('追加到首场'));

    // Append
    await fix.controller.handleAction('hook-append', { dataset: { starterCardHook: '1' } });
    assert.equal(work.writing.scenes[0].text, applyHookToSceneText('开头一：窗外雨声急促。', '开头二：红灯映出人影。', 'append'));

    // 1-step undo works while text matches adoptedAfterText
    await fix.controller.handleAction('undo-hook');
    assert.equal(work.writing.scenes[0].text, '开头一：窗外雨声急促。');

    // Adopt replace, then manually edit -> undo disabled/removed
    await fix.controller.handleAction('adopt-hook', { dataset: { starterCardHook: '1' } });
    await fix.controller.handleAction('hook-replace', { dataset: { starterCardHook: '1' } });
    assert.equal(work.writing.scenes[0].text, '开头二：红灯映出人影。');
    assert.ok(fix.body.innerHTML.includes('撤销采纳'));

    work.writing.scenes[0].text += '手改一字';
    fix.controller.refresh();
    assert.equal(fix.body.innerHTML.includes('撤销采纳'), false);
    await fix.controller.handleAction('undo-hook');
    assert.equal(work.writing.scenes[0].text, '开头二：红灯映出人影。手改一字');
});

test('节拍采纳：空指令直填、非空追加/替换、导演运行时阻断、严格视角强提示确认', async () => {
    let dirBusy = false;
    const work = makeWork({ strict: false });
    const fix = makeStarterFixture({
        work,
        directorBusy: () => dirBusy,
        taskFactory: () => ({
            turn: {
                starterResult: {
                    version: 1,
                    hooks: [{ angle: 'A', opening: '开头。', question: 'Q' }],
                    beats: ['节拍一：先递上存根', '节拍二：试探对方口风'],
                    quirks: [],
                    rejected: { hooks: 0, beats: 0, quirks: 0 },
                },
            },
            run: async () => '{}',
            stop: () => {},
        }),
    });

    await fix.controller.handleAction('open');
    await fix.controller.handleAction('confirm');

    // Select beat 0 & 1
    fix.controller.handleChange({ dataset: { starterCardBeat: '0' }, checked: true });
    fix.controller.handleChange({ dataset: { starterCardBeat: '1' }, checked: true });

    // Empty directive + non-strict -> direct fill
    await fix.controller.handleAction('adopt-beats');
    assert.equal(fix.directive.value, applyBeatsToDirective('', ['节拍一：先递上存根', '节拍二：试探对方口风'], 'replace'));

    // Non-empty directive -> shows append vs replace choice
    await fix.controller.handleAction('adopt-beats');
    assert.ok(fix.body.innerHTML.includes('beat-confirm-append'));
    assert.ok(fix.body.innerHTML.includes('beat-confirm-replace'));
    await fix.controller.handleAction('beat-confirm-append');
    assert.ok(fix.directive.value.includes('节拍一：先递上存根\n节拍二：试探对方口风\n节拍一：先递上存根'));

    // Blocked while director is running
    dirBusy = true;
    fix.controller.refresh();
    assert.ok(fix.body.innerHTML.includes('导演正在运行'));
    const beforeBusy = fix.directive.value;
    await fix.controller.handleAction('adopt-beats');
    assert.equal(fix.directive.value, beforeBusy);

    // Strict POV requires confirmation with exact warning text
    dirBusy = false;
    fix.directive.value = '';
    work.writing.research = { strict: true, publicBrief: '', aliases: [], facts: [] };
    fix.controller.refresh();
    await fix.controller.handleAction('adopt-beats');
    assert.equal(fix.directive.value, ''); // Did not write before explicit confirm!
    assert.ok(fix.body.innerHTML.includes(STARTER_STRICT_BEAT_WARNING));
    await fix.controller.handleAction('beat-confirm-replace');
    assert.equal(fix.directive.value, '节拍一：先递上存根\n节拍二：试探对方口风');
});

test('口癖采纳：G10超400码点拒绝不截断、G11旧版文风与无效输入阻断、手改重预览、采纳开头不令节拍与口癖失效', async () => {
    // Pure G10 check
    const existing395 = '甲'.repeat(395);
    const merged = planQuirkMerge(existing395, ['超过五字的新规则']);
    assert.equal(merged.ok, false);
    assert.equal(merged.added.length, 0);
    assert.equal(merged.rejected.length, 1);
    assert.equal(merged.nextText, existing395); // NEVER truncated!
    assert.ok(merged.rejected[0].reason.includes('未截断'));

    let voiceInvalid = false;
    const work = makeWork({
        scene1Text: '',
        voice: { anchor: { text: '', public: false }, quirks: [{ actorId: 'char-a', text: '原有口癖。' }], allow: [] },
    });
    const fix = makeStarterFixture({
        work,
        voiceInvalid: () => voiceInvalid,
        taskFactory: () => ({
            turn: {
                starterResult: {
                    version: 1,
                    hooks: [{ angle: 'A', opening: '采纳后的新开头。', question: 'Q' }],
                    beats: ['节拍一'],
                    quirks: [
                        { actorId: 'char-a', rule: '先问存根日期再开口', quote: '遇到可疑来客总先问存根日期', field: 'personality' },
                    ],
                    rejected: { hooks: 0, beats: 0, quirks: 1 },
                },
            },
            run: async () => '{}',
            stop: () => {},
        }),
    });

    await fix.controller.handleAction('open');
    await fix.controller.handleAction('confirm');
    assert.ok(fix.body.innerHTML.includes('引文已核对原卡，规则为模型归纳'));
    assert.ok(fix.body.innerHTML.includes('已自动过滤 1 条'));

    // Adopt Block 1 (increments contentRevision & changes Scene 1 text) -> Blocks 2 & 3 MUST remain valid!
    await fix.controller.handleAction('adopt-hook', { dataset: { starterCardHook: '0' } });
    assert.equal(work.contentRevision, 1);
    assert.equal(fix.body.innerHTML.includes('此起稿卡已不可采纳'), false);

    // G11: voiceHasInvalidInput blocks quirk adoption
    voiceInvalid = true;
    fix.controller.refresh();
    assert.ok(fix.body.innerHTML.includes('文风卡存在超长或非法输入'));
    voiceInvalid = false;
    fix.controller.refresh();

    // Select quirk -> preview -> simulate manual live edit -> confirm re-previews instead of overwriting!
    fix.controller.handleChange({ dataset: { starterCardQuirk: '0' }, checked: true });
    await fix.controller.handleAction('adopt-quirks');
    assert.ok(fix.body.innerHTML.includes('quirk-preview'));

    // Simulate user editing voice quirk manually before clicking confirm
    work.writing.voice.quirks[0].text = '手动改过的口癖。';
    await fix.controller.handleAction('quirk-confirm');
    assert.equal(work.writing.voice.quirks[0].text, '手动改过的口癖。'); // NOT overwritten!
    assert.ok(fix.body.innerHTML.includes('重新预览'));

    // Second confirm writes merged text
    await fix.controller.handleAction('quirk-confirm');
    assert.equal(work.writing.voice.quirks[0].text, '手动改过的口癖。\n先问存根日期再开口');
    assert.equal(fix.voiceUpdatedCalls, 1);

    // G11: Legacy opaque voice blocks quirk adoption
    work.writing.voice = { legacyOpaque: true };
    fix.controller.refresh();
    assert.ok(fix.body.innerHTML.includes('旧版文风扩展'));

    // XSS escaping check in rendered starter card body
    const xssHtml = renderStarterCardBody({
        phase: 'ready',
        result: {
            version: 1,
            hooks: [{ angle: '<img src=x onerror=1>', opening: '<b>正文</b>', question: '<script>1</script>' }],
            beats: ['<img src=x onerror=2>'],
            quirks: [{ actorId: 'char-a', rule: '<img src=x onerror=3>', quote: '引文<b>x</b>', field: 'personality' }],
            rejected: { hooks: 0, beats: 0, quirks: 0 },
        },
        characters: [{ id: 'char-a', name: '林舟' }],
    });
    assert.equal(xssHtml.includes('<img'), false);
    assert.equal(xssHtml.includes('<script>'), false);
    assert.ok(xssHtml.includes('&lt;img src=x onerror=1&gt;'));
});

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

test('R1-1: stop() 期间遇到 unresolved 错误保留 task 与 stopping，进入 unknown 且「检查状态」复用同一 task（running 与 unknown 起点）', async () => {
    // Case A: starting from 'running'
    {
        const work = makeWork();
        const runDef1 = deferred();
        let stopCalls = 0;
        let runCalls = 0;
        const fix = makeStarterFixture({
            work,
            taskFactory: () => ({
                turn: { id: 'turn-1', status: 'running' },
                stop: () => { stopCalls++; },
                run: () => {
                    runCalls++;
                    if (runCalls === 1) return runDef1.promise;
                    return Promise.reject(Object.assign(new Error('已停止生成。'), { stopped: true }));
                },
            }),
        });

        await fix.controller.handleAction('open');
        const confirmPromise = fix.controller.handleAction('confirm');
        assert.equal(fix.controller.phase, 'running');
        assert.equal(fix.taskCalls.length, 1);

        // User clicks stop while running, then /stop network call fails with unresolved: true
        await fix.controller.handleAction('stop');
        assert.equal(stopCalls, 1);
        runDef1.reject(Object.assign(new Error('停止请求网络中断'), { unresolved: true }));
        await confirmPromise;

        assert.equal(fix.controller.phase, 'unknown');
        assert.equal(fix.taskCalls.length, 1);
        assert.ok(fix.body.innerHTML.includes('检查状态'));
        assert.ok(fix.body.innerHTML.includes('停止请求尚未确认'));

        // Resume reuses the exact same task and confirms stopped -> returns to preview with notice
        await fix.controller.handleAction('resume');
        assert.equal(fix.taskCalls.length, 1);
        assert.equal(runCalls, 2);
        assert.equal(fix.controller.phase, 'preview');
        assert.ok(fix.body.innerHTML.includes('已停止生成起稿卡'));
    }

    // Case B: starting from 'unknown'
    {
        const work = makeWork();
        let stopCalls = 0;
        let runCalls = 0;
        const runDef2 = deferred();
        const fix = makeStarterFixture({
            work,
            taskFactory: () => ({
                turn: { id: 'turn-2', status: 'running' },
                stop: () => { stopCalls++; },
                run: () => {
                    runCalls++;
                    if (runCalls === 1) return Promise.reject(Object.assign(new Error('网络中断'), { unresolved: true }));
                    if (runCalls === 2) return runDef2.promise;
                    return Promise.reject(Object.assign(new Error('已停止生成。'), { stopped: true }));
                },
            }),
        });

        await fix.controller.handleAction('open');
        await fix.controller.handleAction('confirm');
        assert.equal(fix.controller.phase, 'unknown');
        assert.equal(fix.taskCalls.length, 1);

        // Stop from unknown -> triggers run() to send /stop, which rejects with unresolved: true
        await fix.controller.handleAction('stop');
        assert.equal(stopCalls, 1);
        assert.equal(runCalls, 2);
        runDef2.reject(Object.assign(new Error('停止确认超时'), { unresolved: true }));
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.equal(fix.controller.phase, 'unknown');
        assert.equal(fix.taskCalls.length, 1);
        assert.ok(fix.body.innerHTML.includes('检查状态'));

        // Resume reuses the exact same task (zero 2nd createTask call)
        await fix.controller.handleAction('resume');
        assert.equal(fix.taskCalls.length, 1);
        assert.equal(runCalls, 3);
        assert.equal(fix.controller.phase, 'preview');
        assert.ok(fix.body.innerHTML.includes('已停止生成起稿卡'));
    }
});

test('R1-2: starterSnapshot 失败在 idle 展示错误、在 ready 保留已付费结果并展示错误；preview 阶段展示 notice', async () => {
    const work = makeWork();
    let failSnapshot = true;
    const verifiedResult = {
        version: 1,
        hooks: [{ angle: '切入', opening: '珍贵的已生成开头。', question: '悬念？' }],
        beats: ['珍贵节拍'],
        quirks: [{ actorId: 'char-a', rule: '先问日期', quote: '遇到可疑来客总先问存根日期', field: 'personality' }],
        rejected: { hooks: 0, beats: 0, quirks: 0 },
    };

    const panel = { hidden: true };
    const body = { innerHTML: '' };
    const openBtn = { disabled: false };
    const directive = { value: '' };
    const view = {
        draft: work,
        connections: [{ id: 'conn-primary', name: '主力连接', revision: 1 }],
        dirty: false,
        busy: '',
        conflict: false,
    };

    const controller = createStarterCard({
        find: sel => {
            if (sel === '[data-starter-card="panel"]') return panel;
            if (sel === '[data-starter-card="body"]') return body;
            if (sel === '[data-starter-card-action="open"]') return openBtn;
            if (sel === '[data-director-field="directive"]') return directive;
            return null;
        },
        api: {
            starterSnapshot: async () => {
                if (failSnapshot) throw new Error('快照读取失败');
                return {
                    work,
                    characters: [{ id: 'char-a', name: '林舟', description: '描述', personality: '遇到可疑来客总先问存根日期', scenario: '' }],
                };
            },
            createTask: () => ({
                turn: { starterResult: verifiedResult },
                run: async () => JSON.stringify(verifiedResult),
                stop: () => {},
            }),
        },
        view,
        replaceText: () => {},
        changed: () => {},
    });
    controller.setWork(work);

    // 1. Fail from idle -> error MUST be rendered visibly in DOM
    await controller.handleAction('open');
    assert.equal(controller.phase, 'idle');
    assert.ok(body.innerHTML.includes('data-starter-card="error"'));
    assert.ok(body.innerHTML.includes('快照读取失败'));

    // 2. Succeed -> generate -> enter ready
    failSnapshot = false;
    await controller.handleAction('open');
    await controller.handleAction('confirm');
    assert.equal(controller.phase, 'ready');
    assert.ok(body.innerHTML.includes('珍贵的已生成开头。'));

    // 3. Fail during 「重新预览」 from ready -> restores phase='ready', preserves result AND renders error
    failSnapshot = true;
    await controller.handleAction('open');
    assert.equal(controller.phase, 'ready');
    assert.ok(body.innerHTML.includes('快照读取失败'));
    assert.ok(body.innerHTML.includes('珍贵的已生成开头。'));
    assert.ok(body.innerHTML.includes('珍贵节拍'));
    assert.ok(body.innerHTML.includes('先问日期'));

    // 4. Preview phase renders notice cleanly
    const previewHtml = renderStarterCardBody({
        phase: 'preview',
        preview: buildStarterPreview(work, { characters: [], connections: view.connections }),
        notice: '已停止生成起稿卡，正文没有改动。',
    });
    assert.ok(previewHtml.includes('已停止生成起稿卡，正文没有改动。'));
    assert.ok(previewHtml.includes('data-starter-card="status"'));
});

test('R1-4: 竞态与陈旧响应保护（starterSnapshot/task.run 期间 setWork 与 dispose），以及采纳上下文失效与预览后变动阻断发送', async () => {
    const work1 = makeWork({ id: 'work-1', title: '作品一' });
    const work2 = makeWork({ id: 'work-2', title: '作品二' });

    // 1. setWork() & dispose() while api.starterSnapshot() is pending
    for (const action of ['setWork-resolve', 'setWork-reject', 'dispose-resolve', 'dispose-reject']) {
        const snapDef = deferred();
        const body = { innerHTML: '' };
        const panel = { hidden: true };
        const controller = createStarterCard({
            find: sel => (sel === '[data-starter-card="panel"]' ? panel : sel === '[data-starter-card="body"]' ? body : null),
            api: { starterSnapshot: () => snapDef.promise, createTask: () => assert.fail('unexpected') },
            view: { draft: work1, connections: [{ id: 'conn-primary', name: '主', revision: 1 }], dirty: false, busy: '', conflict: false },
            replaceText: () => {},
            changed: () => {},
        });
        controller.setWork(work1);
        const openP = controller.handleAction('open');
        assert.equal(controller.phase, 'loading-preview');
        if (action.startsWith('setWork')) controller.setWork(work2);
        else controller.dispose();
        assert.equal(controller.phase, 'idle');
        if (action.endsWith('resolve')) snapDef.resolve({ work: work1, characters: [] });
        else snapDef.reject(new Error('迟到错误'));
        await openP;
        assert.equal(controller.phase, 'idle', action);
        assert.equal(body.innerHTML, '', action);
    }

    // 2. setWork() & dispose() while task.run() is pending
    for (const action of ['setWork-resolve', 'setWork-reject', 'dispose-resolve', 'dispose-reject']) {
        const runDef = deferred();
        let stopped = 0;
        const fix = makeStarterFixture({
            work: work1,
            taskFactory: () => ({
                turn: { starterResult: { version: 1, hooks: [{ angle: 'A', opening: '迟到开头', question: 'Q' }], beats: [], quirks: [], rejected: { hooks: 0, beats: 0, quirks: 0 } } },
                stop: () => { stopped++; },
                run: () => runDef.promise,
            }),
        });
        await fix.controller.handleAction('open');
        const confirmP = fix.controller.handleAction('confirm');
        assert.equal(fix.controller.phase, 'running');
        if (action.startsWith('setWork')) fix.controller.setWork(work2);
        else fix.controller.dispose();
        assert.equal(stopped, 1, action);
        assert.equal(fix.controller.phase, 'idle', action);
        if (action.endsWith('resolve')) runDef.resolve('{}');
        else runDef.reject(new Error('迟到任务错'));
        await confirmP;
        assert.equal(fix.controller.phase, 'idle', action);
        assert.equal(fix.body.innerHTML, '', action);
    }

    // 3. Preview drift blocks confirmSend when title/brief/text/scene/revision changes after opening preview
    const driftWork = makeWork({ scene1Text: '', brief: '原始简述', contentRevision: 0 });
    const driftFix = makeStarterFixture({
        work: driftWork,
        taskFactory: () => ({
            turn: { starterResult: { version: 1, hooks: [{ angle: 'A', opening: '开头', question: 'Q' }], beats: ['节拍'], quirks: [{ actorId: 'char-a', rule: '规则', quote: '遇到可疑来客总先问存根日期', field: 'personality' }], rejected: { hooks: 0, beats: 0, quirks: 0 } } },
            run: async () => '{}',
            stop: () => {},
        }),
    });
    await driftFix.controller.handleAction('open');
    driftWork.title = '改动后的标题';
    driftFix.controller.refresh();
    await driftFix.controller.handleAction('confirm');
    assert.equal(driftFix.taskCalls.length, 0);
    assert.ok(driftFix.body.innerHTML.includes('作品内容已在预览后变动'));
    driftWork.title = '雨夜照相馆';
    driftWork.writing.brief = '改动后的简述';
    driftFix.controller.refresh();
    await driftFix.controller.handleAction('confirm');
    assert.equal(driftFix.taskCalls.length, 0);

    // 4. Adoption rejected cleanly when scene ID, branch ID, or character bindings change
    driftWork.writing.brief = '原始简述';
    driftFix.controller.refresh();
    await driftFix.controller.handleAction('confirm');
    assert.equal(driftFix.controller.phase, 'ready');
    driftFix.controller.handleChange({ dataset: { starterCardBeat: '0' }, checked: true });
    driftFix.controller.handleChange({ dataset: { starterCardQuirk: '0' }, checked: true });

    // Scene ID changed
    driftWork.writing.scenes.push({ id: 's2', title: '第二场', text: '' });
    driftWork.writing.activeSceneId = 's2';
    driftFix.controller.refresh();
    assert.ok(driftFix.body.innerHTML.includes('此起稿卡已不可采纳'));
    await driftFix.controller.handleAction('adopt-hook', { dataset: { starterCardHook: '0' } });
    await driftFix.controller.handleAction('adopt-beats');
    await driftFix.controller.handleAction('adopt-quirks');
    assert.equal(driftFix.replaced.length, 0);
    assert.equal(driftFix.directive.value, '');

    // Branch ID changed
    driftWork.writing.activeSceneId = 's1';
    driftWork.writing.timeline = { id: 'branch-alt', name: '支线', branches: [], checkpoints: [] };
    driftFix.controller.refresh();
    assert.ok(driftFix.body.innerHTML.includes('此起稿卡已不可采纳'));
    await driftFix.controller.handleAction('adopt-hook', { dataset: { starterCardHook: '0' } });
    assert.equal(driftFix.replaced.length, 0);

    // Character bindings changed
    delete driftWork.writing.timeline;
    driftWork.writing.sources.characterIds = ['other.png'];
    driftFix.controller.refresh();
    assert.ok(driftFix.body.innerHTML.includes('此起稿卡已不可采纳'));
    await driftFix.controller.handleAction('adopt-hook', { dataset: { starterCardHook: '0' } });
    assert.equal(driftFix.replaced.length, 0);
});

test('R1-5: 严格视角下空指令打开确认框后用户新输入指令，点击确认不静默覆盖并转为显式追加/替换选择', async () => {
    const work = makeWork({ strict: true });
    const fix = makeStarterFixture({
        work,
        taskFactory: () => ({
            turn: {
                starterResult: {
                    version: 1,
                    hooks: [{ angle: 'A', opening: '开头。', question: 'Q' }],
                    beats: ['节拍一：递上旧存根'],
                    quirks: [],
                    rejected: { hooks: 0, beats: 0, quirks: 0 },
                },
            },
            run: async () => '{}',
            stop: () => {},
        }),
    });

    await fix.controller.handleAction('open');
    await fix.controller.handleAction('confirm');
    fix.controller.handleChange({ dataset: { starterCardBeat: '0' }, checked: true });

    // Open confirmation dialog while directive is empty
    assert.equal(fix.directive.value, '');
    await fix.controller.handleAction('adopt-beats');
    assert.ok(fix.body.innerHTML.includes('beat-confirm-replace'));
    assert.equal(fix.body.innerHTML.includes('beat-confirm-append'), false);
    // R1-15: static strict-beat warning is hidden while confirmation dialog is open (no duplicate back-to-back warning)
    assert.equal(fix.body.innerHTML.includes('data-starter-card="strict-beat"'), false);
    assert.ok(fix.body.innerHTML.includes('data-starter-card="strict-beat-confirm"'));

    // User types new directive text before clicking confirm
    fix.directive.value = '用户刚手打的导演指令';
    await fix.controller.handleAction('beat-confirm-replace');

    // Must NOT overwrite! Switches UI to explicit append vs replace preserving user text
    assert.equal(fix.directive.value, '用户刚手打的导演指令');
    assert.ok(fix.body.innerHTML.includes('beat-confirm-append'));
    assert.ok(fix.body.innerHTML.includes('beat-confirm-replace'));
    assert.ok(fix.body.innerHTML.includes('未自动覆盖'));

    // User explicitly chooses append -> preserves typed text + appends beat
    await fix.controller.handleAction('beat-confirm-append');
    assert.equal(fix.directive.value, '用户刚手打的导演指令\n节拍一：递上旧存根');
});

test('R1-6: 空连接列表晚加载与 connectionRevision 变化均阻断发送，使用真实 createTask 与 freezeWritingRun 验证', async () => {
    const work = makeWork({ connectionId: 'conn-primary' });
    const sentUrls = [];
    const realActions = createWritingActions({
        apiFetch: async (url, opts) => {
            sentUrls.push({ url, method: opts?.method || 'GET', body: opts?.body });
            if (url.endsWith('/turns')) return { turnId: 'turn-real', status: 'queued' };
            if (url.includes('/turns/turn-real')) {
                return {
                    id: 'turn-real',
                    status: 'completed',
                    content: '{}',
                    starterResult: {
                        version: 1,
                        hooks: [{ angle: 'A', opening: '开头。', question: 'Q' }],
                        beats: [],
                        quirks: [],
                        rejected: { hooks: 0, beats: 0, quirks: 0 },
                    },
                };
            }
            return {
                conversation: { id: work.id, title: work.title, contentRevision: work.contentRevision, settings: { writing: work.writing, connectionId: work.connectionId } },
                resources: [],
            };
        },
    });
    work.baseline = JSON.stringify({ title: work.title, settings: { writing: work.writing } });

    const body = { innerHTML: '' };
    const panel = { hidden: true };
    const view = { draft: work, connections: [], dirty: false, busy: '', conflict: false };
    const controller = createStarterCard({
        find: sel => (sel === '[data-starter-card="panel"]' ? panel : sel === '[data-starter-card="body"]' ? body : null),
        api: {
            starterSnapshot: async () => ({ work, characters: [] }),
            createTask: (draft, spec, frozen) => realActions.createTask(draft, spec, frozen),
        },
        view,
        replaceText: () => {},
        changed: () => {},
    });
    controller.setWork(work);

    // 1. Connections initially empty when preview opens, then load late -> confirm MUST stay blocked until re-opened
    await controller.handleAction('open');
    assert.equal(controller.phase, 'preview');
    view.connections = [{ id: 'conn-primary', name: '主力连接', revision: 1 }];
    controller.refresh();
    await controller.handleAction('confirm');
    assert.equal(sentUrls.length, 0);
    assert.ok(body.innerHTML.includes('请重新预览后再发送'));

    // 2. Re-open preview with connections loaded, then bump connection revision 1 -> 2 -> confirm MUST block!
    await controller.handleAction('open');
    view.connections = [{ id: 'conn-primary', name: '主力连接', revision: 2 }];
    controller.refresh();
    await controller.handleAction('confirm');
    assert.equal(sentUrls.length, 0);
    assert.ok(body.innerHTML.includes('请重新预览后再发送'));
});

test('R1-7: replaceText 抛错（如超 15 MiB）时捕获并展示错误，正文不变且不出现撤销按钮', async () => {
    const work = makeWork({ scene1Text: '' });
    let shouldThrow = true;
    const panel = { hidden: true };
    const body = { innerHTML: '' };
    const view = {
        draft: work,
        connections: [{ id: 'conn-primary', name: '主力连接', revision: 1 }],
        dirty: false,
        busy: '',
        conflict: false,
    };
    const controller = createStarterCard({
        find: sel => (sel === '[data-starter-card="panel"]' ? panel : sel === '[data-starter-card="body"]' ? body : null),
        api: {
            starterSnapshot: async () => ({ work, characters: [] }),
            createTask: () => ({
                turn: {
                    starterResult: {
                        version: 1,
                        hooks: [{ angle: 'A', opening: '超长开头测试。', question: 'Q' }],
                        beats: [],
                        quirks: [],
                        rejected: { hooks: 0, beats: 0, quirks: 0 },
                    },
                },
                run: async () => '{}',
                stop: () => {},
            }),
        },
        view,
        replaceText: () => {
            if (shouldThrow) throw new Error('作品正文超出 15 MiB 大小限制。');
        },
        changed: () => {},
    });
    controller.setWork(work);

    await controller.handleAction('open');
    await controller.handleAction('confirm');
    await controller.handleAction('adopt-hook', { dataset: { starterCardHook: '0' } });

    assert.equal(work.writing.scenes[0].text, '');
    assert.ok(body.innerHTML.includes('超出 15 MiB'));
    assert.equal(body.innerHTML.includes('undo-hook'), false);
    assert.equal(body.innerHTML.includes('撤销采纳'), false);
});

test('R1-8: 在 unknown 阶段离开/关闭时向服务器补发一次 /stop，且绝不发起新的 turns POST', async () => {
    const work = makeWork();
    const requests = [];
    let pollCalls = 0;

    const fix = makeStarterFixture({
        work,
        taskFactory: (draft, spec) => createWritingTask({
            readSnapshot: async () => ({ conversation: { contentRevision: 0, activeTurnId: null }, settings: {} }),
            isCurrent: () => true,
            request: async (url, body) => {
                requests.push({ url, method: body ? 'POST' : 'GET' });
                if (url.endsWith('/turns')) return { turnId: 'turn-unk-1', status: 'queued' };
                if (url.endsWith('/turns/turn-unk-1/stop')) return { id: 'turn-unk-1', status: 'stopped', content: '' };
                pollCalls++;
                if (pollCalls === 1) throw new Error('临时网络中断');
                return { id: 'turn-unk-1', status: 'running', content: '' };
            },
        }, draft.id, spec, { pollMs: 1 }),
    });

    await fix.controller.handleAction('open');
    await fix.controller.handleAction('confirm');
    assert.equal(fix.controller.phase, 'unknown');
    assert.equal(requests.filter(r => r.url.endsWith('/turns')).length, 1);

    // Leave / close while in unknown phase -> triggers /stop once and ZERO new /turns POST
    await fix.controller.handleAction('close');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(requests.filter(r => r.url.endsWith('/stop')).length, 1);
    assert.equal(requests.filter(r => r.url.endsWith('/turns')).length, 1);
});

test('R1-13 & R1-14: 触发图标为 fa-wand-magic-sparkles；勾选节拍/口癖保留焦点，刷新保留已展开的 details 状态', async () => {
    assert.ok(renderStarterCardSlot().includes('fa-wand-magic-sparkles'));
    assert.equal(renderStarterCardSlot().includes('fa-sparkles'), false);

    const work = makeWork();
    const focused = [];
    const fakeDoc = { activeElement: null };
    const beatCheckbox0 = { dataset: { starterCardBeat: '0' }, focus: () => { focused.push('beat-0'); fakeDoc.activeElement = beatCheckbox0; } };
    const quirkCheckbox0 = { dataset: { starterCardQuirk: '0' }, focus: () => { focused.push('quirk-0'); fakeDoc.activeElement = quirkCheckbox0; } };
    const frozenDetails = { dataset: { starterCard: 'frozen-details' }, open: false };

    const host = {
        innerHTML: '',
        ownerDocument: fakeDoc,
        contains: el => el === beatCheckbox0 || el === quirkCheckbox0,
        querySelector: sel => {
            if (sel === '[data-starter-card-beat="0"]') return beatCheckbox0;
            if (sel === '[data-starter-card-quirk="0"]') return quirkCheckbox0;
            return null;
        },
        querySelectorAll: sel => (sel === 'details' ? [frozenDetails] : []),
    };

    const panel = { hidden: true };
    const view = {
        draft: work,
        connections: [{ id: 'conn-primary', name: '主力连接', revision: 1 }],
        dirty: false,
        busy: '',
        conflict: false,
    };
    const controller = createStarterCard({
        find: sel => (sel === '[data-starter-card="panel"]' ? panel : sel === '[data-starter-card="body"]' ? host : null),
        api: {
            starterSnapshot: async () => ({ work, characters: [{ id: 'char-a', name: '林舟', description: 'd', personality: '遇到可疑来客总先问存根日期', scenario: '' }] }),
            createTask: () => ({
                turn: {
                    starterResult: {
                        version: 1,
                        hooks: [{ angle: 'A', opening: '开头。', question: 'Q' }],
                        beats: ['节拍一'],
                        quirks: [{ actorId: 'char-a', rule: '规则一', quote: '遇到可疑来客总先问存根日期', field: 'personality' }],
                        rejected: { hooks: 0, beats: 0, quirks: 0 },
                    },
                },
                run: async () => '{}',
                stop: () => {},
            }),
        },
        view,
        replaceText: () => {},
        changed: () => {},
    });
    controller.setWork(work);

    // Preview phase: expand frozen-details -> refresh -> stays open!
    await controller.handleAction('open');
    frozenDetails.open = true;
    controller.refresh();
    assert.equal(frozenDetails.open, true);

    // Ready phase: focus beat checkbox -> toggle -> focus restored onto beat checkbox
    await controller.handleAction('confirm');
    fakeDoc.activeElement = beatCheckbox0;
    controller.handleChange({ dataset: { starterCardBeat: '0' }, checked: true });
    assert.equal(focused.at(-1), 'beat-0');

    // Focus quirk checkbox -> toggle -> focus restored onto quirk checkbox
    fakeDoc.activeElement = quirkCheckbox0;
    controller.handleChange({ dataset: { starterCardQuirk: '0' }, checked: true });
    assert.equal(focused.at(-1), 'quirk-0');
});

test('P1-01: starterSnapshot 保留角色/群组版本、预览冻结透传 resourceRevisions、409 漂移提示重预览且不改稿不重试', async () => {
    const work = makeWork({
        id: 'work-p101',
        scene1Text: '',
        contentRevision: 1,
        connectionId: 'conn-primary',
        characterIds: ['linzhou.png', 'shenyao.png'],
        characters: [{ id: 'char-a', name: '林舟' }, { id: 'char-b', name: '沈遥' }],
    });

    let charARevision = 2;
    let groupRevision = 3;
    let returnConflict409 = true;
    const sentTurns = [];

    const realActions = createWritingActions({
        apiFetch: async (url, opts) => {
            if (url.endsWith('/turns')) {
                sentTurns.push(opts.body);
                if (returnConflict409) {
                    const err = new Error('HTTP 409');
                    err.status = 409;
                    err.body = JSON.stringify({
                        error: {
                            code: 'conflict',
                            message: '角色或群组设定在预览后已更新，请重新预览后再发送',
                        },
                    });
                    throw err;
                }
                return { turnId: 'turn-p101-ok', status: 'queued' };
            }
            if (url.includes('/turns/turn-p101-ok')) {
                return {
                    id: 'turn-p101-ok',
                    status: 'completed',
                    content: '{}',
                    starterResult: {
                        version: 1,
                        hooks: [{ angle: '新版本开头', opening: '更新后的开头。', question: 'Q' }],
                        beats: [],
                        quirks: [],
                        rejected: { hooks: 0, beats: 0, quirks: 0 },
                    },
                };
            }
            // GET /conversations/:id snapshot
            return {
                conversation: {
                    id: work.id,
                    title: work.title,
                    contentRevision: work.contentRevision,
                    activeTurnId: null,
                    settings: {
                        writing: work.writing,
                        connectionId: work.connectionId,
                        characterId: 'char-a',
                        groupId: 'group-1',
                        worldbookIds: [],
                        worldInfo: { turnIndex: 0, state: {} },
                    },
                },
                resources: [
                    { id: 'group-1', kind: 'group', name: '群组', revision: groupRevision, data: { members: ['char-a', 'char-b'] } },
                    { id: 'char-a', kind: 'character', name: '林舟', revision: charARevision, data: { description: '林舟描述', personality: '性格', scenario: '背景' } },
                    { id: 'char-b', kind: 'character', name: '沈遥', revision: 4, data: { description: '沈遥描述', personality: '', scenario: '' } },
                ],
            };
        },
    });

    // 1. Verify starterSnapshot preserves exact character + group resourceRevisions
    const snap = await realActions.starterSnapshot(work.id);
    assert.deepEqual(snap.resourceRevisions, { 'group-1': 3, 'char-a': 2, 'char-b': 4 });
    assert.equal(snap.characters.length, 2);
    assert.equal(snap.characters[0].revision, 2);
    assert.equal(snap.characters[1].revision, 4);

    // Sync work baseline from real open()
    const opened = await realActions.open(work.id);
    work.baseline = opened.baseline;

    const panel = { hidden: true };
    const body = { innerHTML: '' };
    const view = {
        draft: work,
        connections: [{ id: 'conn-primary', name: '主力连接', revision: 1 }],
        dirty: false,
        busy: '',
        conflict: false,
    };
    const controller = createStarterCard({
        find: sel => (sel === '[data-starter-card="panel"]' ? panel : sel === '[data-starter-card="body"]' ? body : null),
        api: realActions,
        view,
        replaceText: () => assert.fail('409 drift must never overwrite scene text'),
        changed: () => {},
    });
    controller.setWork(work);

    // 2. Open preview -> send -> server returns 409 conflict
    await controller.handleAction('open');
    assert.equal(controller.phase, 'preview');
    await controller.handleAction('confirm');

    assert.equal(sentTurns.length, 1);
    assert.deepEqual(sentTurns[0].writingTask.resourceRevisions, { 'group-1': 3, 'char-a': 2, 'char-b': 4 });
    assert.equal(controller.phase, 'preview');
    assert.equal(work.writing.scenes[0].text, '');
    assert.ok(body.innerHTML.includes('角色或群组设定在预览后已更新，请重新预览后再发送'));

    // 3. Clicking confirm again without re-previewing is blocked (0 extra requests!)
    await controller.handleAction('confirm');
    assert.equal(sentTurns.length, 1);

    // 4. Re-preview picks up updated revisions and succeeds cleanly
    charARevision = 5;
    groupRevision = 6;
    returnConflict409 = false;
    await controller.handleAction('open');
    await controller.handleAction('confirm');

    assert.equal(sentTurns.length, 2);
    assert.deepEqual(sentTurns[1].writingTask.resourceRevisions, { 'group-1': 6, 'char-a': 5, 'char-b': 4 });
    assert.equal(controller.phase, 'ready');
});

test('P1-01 (R3): 删除绑定角色/群组返回 409 conflict 时设置 previewResourceDrift、禁用确认发送、零重试、不改正文，重新预览可恢复', async () => {
    const initialText = '首场原有草稿，绝不能被 409 冲突覆盖。';
    const work = makeWork({
        id: 'work-p101-deleted',
        scene1Text: initialText,
        contentRevision: 0,
        connectionId: 'conn-primary',
        characterIds: ['linzhou.png'],
        characters: [{ id: 'char-a', name: '林舟' }],
    });

    let deletedOnServer = true;
    let confirmPosts = 0;
    const realActions = createWritingActions({
        apiFetch: async (url, opts) => {
            if (url.endsWith('/turns')) {
                confirmPosts++;
                if (deletedOnServer) {
                    const err = new Error('HTTP 409');
                    err.status = 409;
                    err.body = JSON.stringify({
                        error: {
                            code: 'conflict',
                            message: '角色或群组设定在预览后已更新，请重新预览后再发送',
                        },
                    });
                    throw err;
                }
                return { turnId: 'turn-recovered', status: 'queued' };
            }
            if (url.includes('/turns/turn-recovered')) {
                return {
                    id: 'turn-recovered',
                    status: 'completed',
                    content: '{}',
                    starterResult: {
                        version: 1,
                        hooks: [{ angle: '重预览恢复', opening: '恢复后的新开头。', question: 'Q' }],
                        beats: [],
                        quirks: [],
                        rejected: { hooks: 0, beats: 0, quirks: 0 },
                    },
                };
            }
            // Snapshot: before deletion has char-a rev 1; after re-bind/re-preview has char-b rev 1
            const liveChar = deletedOnServer
                ? { id: 'char-a', kind: 'character', name: '林舟', revision: 1, data: { description: '旧描述', personality: '', scenario: '' } }
                : { id: 'char-b', kind: 'character', name: '沈遥', revision: 1, data: { description: '新描述', personality: '', scenario: '' } };
            return {
                conversation: {
                    id: work.id,
                    title: work.title,
                    contentRevision: work.contentRevision,
                    activeTurnId: null,
                    settings: {
                        writing: work.writing,
                        connectionId: work.connectionId,
                        characterId: liveChar.id,
                        worldbookIds: [],
                        worldInfo: { turnIndex: 0, state: {} },
                    },
                },
                resources: [liveChar],
            };
        },
    });

    const opened = await realActions.open(work.id);
    work.baseline = opened.baseline;

    const panel = { hidden: true };
    const body = { innerHTML: '' };
    const view = {
        draft: work,
        connections: [{ id: 'conn-primary', name: '主力连接', revision: 1 }],
        dirty: false,
        busy: '',
        conflict: false,
    };
    const controller = createStarterCard({
        find: sel => (sel === '[data-starter-card="panel"]' ? panel : sel === '[data-starter-card="body"]' ? body : null),
        api: realActions,
        view,
        replaceText: () => assert.fail('409 on deleted resource must never overwrite scene text'),
        changed: () => {},
    });
    controller.setWork(work);

    // 1. Open preview while char-a exists, then char-a is deleted -> confirm gets 409 conflict
    await controller.handleAction('open');
    assert.equal(controller.phase, 'preview');
    await controller.handleAction('confirm');

    assert.equal(confirmPosts, 1);
    assert.equal(controller.phase, 'preview');
    assert.equal(work.writing.scenes[0].text, initialText);
    assert.ok(body.innerHTML.includes('角色或群组设定在预览后已更新，请重新预览后再发送'));
    assert.match(body.innerHTML, /data-starter-card-action="confirm"[^>]*disabled/);

    // 2. Repeated confirm on stale preview triggers 0 retries and keeps text untouched
    await controller.handleAction('confirm');
    assert.equal(confirmPosts, 1);
    assert.equal(work.writing.scenes[0].text, initialText);

    // 3. After rebinding / refreshing work, re-preview recovers cleanly
    deletedOnServer = false;
    work.baseline = (await realActions.open(work.id)).baseline;
    await controller.handleAction('open');
    assert.equal(controller.phase, 'preview');
    await controller.handleAction('confirm');
    assert.equal(confirmPosts, 2);
    assert.equal(controller.phase, 'ready');
    assert.equal(work.writing.scenes[0].text, initialText);
});

test('P2-3 (R4): 绑定角色或群组被删除后点击重新预览直接阻断发送并提示去「资料」重绑（零 409 循环），纯 0 角色作品不受影响', async () => {
    // 1. Deleted bound character -> re-preview flags hasMissingResources, disables confirm, zero /turns calls
    {
        const work = makeWork({
            id: 'work-p23-deleted-char',
            scene1Text: '',
            contentRevision: 0,
            connectionId: 'conn-primary',
            characterIds: ['linzhou.png'],
            characters: [{ id: 'char-a', name: '林舟' }],
        });
        let turnPosts = 0;
        const realActions = createWritingActions({
            apiFetch: async (url) => {
                if (url.endsWith('/turns')) {
                    turnPosts++;
                    assert.fail('Missing bound resource must be blocked before calling /turns');
                }
                return {
                    conversation: {
                        id: work.id,
                        title: work.title,
                        contentRevision: work.contentRevision,
                        activeTurnId: null,
                        settings: {
                            writing: work.writing,
                            connectionId: work.connectionId,
                            characterId: 'char-a',
                            worldbookIds: [],
                            worldInfo: { turnIndex: 0, state: {} },
                        },
                    },
                    resources: [
                        { id: 'char-a', kind: 'character', name: '林舟', revision: 1, missing: true, data: {} },
                    ],
                };
            },
        });

        const snap = await realActions.starterSnapshot(work.id);
        assert.equal(snap.hasMissingResources, true);
        assert.deepEqual(snap.characters, []);

        const panel = { hidden: true };
        const body = { innerHTML: '' };
        const view = {
            draft: work,
            connections: [{ id: 'conn-primary', name: '主力连接', revision: 1 }],
            dirty: false,
            busy: '',
            conflict: false,
        };
        const controller = createStarterCard({
            find: sel => (sel === '[data-starter-card="panel"]' ? panel : sel === '[data-starter-card="body"]' ? body : null),
            api: realActions,
            view,
            replaceText: () => {},
            changed: () => {},
        });
        controller.setWork(work);

        await controller.handleAction('open');
        assert.equal(controller.phase, 'preview');
        assert.equal(body.innerHTML.includes('当前未绑定角色'), false);
        assert.ok(body.innerHTML.includes('已绑定的角色或群组已被删除'));
        assert.ok(body.innerHTML.includes('「资料」'));
        assert.match(body.innerHTML, /data-starter-card-action="confirm"[^>]*disabled/);

        await controller.handleAction('confirm');
        assert.equal(turnPosts, 0);
        assert.equal(controller.phase, 'preview');
    }

    // 2. Deleted bound group member -> also flags hasMissingResources & blocks confirm cleanly
    {
        const work = makeWork({
            id: 'work-p23-deleted-member',
            scene1Text: '',
            contentRevision: 0,
            connectionId: 'conn-primary',
            characterIds: ['linzhou.png', 'shenyao.png'],
            characters: [{ id: 'char-a', name: '林舟' }, { id: 'char-b', name: '沈遥' }],
        });
        let turnPosts = 0;
        const realActions = createWritingActions({
            apiFetch: async (url) => {
                if (url.endsWith('/turns')) {
                    turnPosts++;
                    assert.fail('Missing group member must be blocked before calling /turns');
                }
                return {
                    conversation: {
                        id: work.id,
                        title: work.title,
                        contentRevision: work.contentRevision,
                        activeTurnId: null,
                        settings: {
                            writing: work.writing,
                            connectionId: work.connectionId,
                            characterId: 'char-a',
                            groupId: 'group-1',
                            worldbookIds: [],
                            worldInfo: { turnIndex: 0, state: {} },
                        },
                    },
                    resources: [
                        { id: 'group-1', kind: 'group', name: '群组', revision: 2, data: { members: ['char-a', 'char-b'] } },
                        { id: 'char-a', kind: 'character', name: '林舟', revision: 1, data: { description: '描述', personality: '', scenario: '' } },
                        { id: 'char-b', kind: 'character', name: '沈遥', revision: 1, missing: true, data: {} },
                    ],
                };
            },
        });

        const snap = await realActions.starterSnapshot(work.id);
        assert.equal(snap.hasMissingResources, true);
        assert.equal(snap.characters.length, 1);

        const panel = { hidden: true };
        const body = { innerHTML: '' };
        const view = {
            draft: work,
            connections: [{ id: 'conn-primary', name: '主力连接', revision: 1 }],
            dirty: false,
            busy: '',
            conflict: false,
        };
        const controller = createStarterCard({
            find: sel => (sel === '[data-starter-card="panel"]' ? panel : sel === '[data-starter-card="body"]' ? body : null),
            api: realActions,
            view,
            replaceText: () => {},
            changed: () => {},
        });
        controller.setWork(work);

        await controller.handleAction('open');
        assert.equal(controller.phase, 'preview');
        assert.ok(body.innerHTML.includes('部分已绑定的角色或群组已被删除'));
        assert.ok(body.innerHTML.includes('「资料」'));
        assert.match(body.innerHTML, /data-starter-card-action="confirm"[^>]*disabled/);

        await controller.handleAction('confirm');
        assert.equal(turnPosts, 0);
    }

    // 3. Genuine 0-character work -> hasMissingResources is false, preview & send work cleanly!
    {
        const work = makeWork({
            id: 'work-p23-zero-char',
            scene1Text: '',
            contentRevision: 0,
            connectionId: 'conn-primary',
            characterIds: [],
            characters: [],
        });
        const sentTurns = [];
        const realActions = createWritingActions({
            apiFetch: async (url, opts) => {
                if (url.endsWith('/turns')) {
                    sentTurns.push(opts.body);
                    return { turnId: 'turn-zero-ok', status: 'queued' };
                }
                if (url.includes('/turns/turn-zero-ok')) {
                    return {
                        id: 'turn-zero-ok',
                        status: 'completed',
                        content: '{}',
                        starterResult: {
                            version: 1,
                            hooks: [{ angle: '无角色开场', opening: '空旷的站台亮起最后一盏灯。', question: '末班车为何停运？' }],
                            beats: ['检票口传来广播'],
                            quirks: [],
                            rejected: { hooks: 0, beats: 0, quirks: 0 },
                        },
                    };
                }
                return {
                    conversation: {
                        id: work.id,
                        title: work.title,
                        contentRevision: work.contentRevision,
                        activeTurnId: null,
                        settings: {
                            writing: work.writing,
                            connectionId: work.connectionId,
                            worldbookIds: [],
                            worldInfo: { turnIndex: 0, state: {} },
                        },
                    },
                    resources: [],
                };
            },
        });

        const snap = await realActions.starterSnapshot(work.id);
        assert.equal(snap.hasMissingResources, false);
        assert.deepEqual(snap.characters, []);
        assert.deepEqual(snap.resourceRevisions, {});

        const opened = await realActions.open(work.id);
        work.baseline = opened.baseline;

        const panel = { hidden: true };
        const body = { innerHTML: '' };
        const view = {
            draft: work,
            connections: [{ id: 'conn-primary', name: '主力连接', revision: 1 }],
            dirty: false,
            busy: '',
            conflict: false,
        };
        const controller = createStarterCard({
            find: sel => (sel === '[data-starter-card="panel"]' ? panel : sel === '[data-starter-card="body"]' ? body : null),
            api: realActions,
            view,
            replaceText: () => {},
            changed: () => {},
        });
        controller.setWork(work);

        await controller.handleAction('open');
        assert.equal(controller.phase, 'preview');
        assert.ok(body.innerHTML.includes('当前未绑定角色'));
        assert.equal(/data-starter-card-action="confirm"[^>]*disabled/.test(body.innerHTML), false);

        await controller.handleAction('confirm');
        assert.equal(sentTurns.length, 1);
        assert.deepEqual(sentTurns[0].writingTask.resourceRevisions, {});
        assert.equal(controller.phase, 'ready');
        assert.ok(body.innerHTML.includes('空旷的站台亮起最后一盏灯。'));
        assert.ok(body.innerHTML.includes('检票口传来广播'));
    }
});
