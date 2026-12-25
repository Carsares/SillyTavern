import test from 'node:test';
import assert from 'node:assert/strict';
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
import { renderStarterCardBody } from '../public/modern/components/writing-starter.js';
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
