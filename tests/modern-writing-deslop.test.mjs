import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DESLOP_CATEGORIES,
    DESLOP_RULES_VERSION,
    MAX_STYLE_HINTS,
    STYLE_REWRITE_QUESTIONS,
    deslopCacheKey,
    findStyleHints,
    maskAllowedLiterals,
    maskQuotedDialogue,
    verifyRewriteTarget,
} from '../public/modern/actions/writing-deslop.js';
import { applyRewrite } from '../public/modern/actions/writing-rewrite.js';
import {
    renderDeslopItems,
    renderDeslopPanel,
    renderDeslopPreview,
} from '../public/modern/components/writing-deslop.js';
import { createDeslopController } from '../public/modern/routes/writing-deslop.js';

function makeWriting(scenes, allow = [], timelineId = 'main') {
    return {
        version: 1,
        timeline: { id: timelineId },
        activeSceneId: scenes[0]?.id || 's1',
        voice: { anchor: { text: '', public: false }, quirks: [], allow },
        scenes,
    };
}

function makeFakeDom({ panelOpen = false, reviewHidden = false } = {}) {
    let domWrites = 0;
    const listeners = new Map();

    function makeNode(extra = {}) {
        let _innerHTML = '';
        let _textContent = '';
        let _hidden = Boolean(extra.hidden);
        const node = {
            dataset: {},
            ...extra,
            get innerHTML() { return _innerHTML; },
            set innerHTML(val) {
                domWrites++;
                _innerHTML = val;
            },
            get textContent() { return _textContent; },
            set textContent(val) {
                domWrites++;
                _textContent = val;
            },
            get hidden() { return _hidden; },
            set hidden(val) {
                if (_hidden !== Boolean(val)) domWrites++;
                _hidden = Boolean(val);
            },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type).add(fn);
            },
            removeEventListener(type, fn) {
                listeners.get(type)?.delete(fn);
            },
            dispatch(type) {
                for (const fn of listeners.get(type) || []) fn({ target: node });
            },
            closest(selector) {
                if (selector === '[hidden]') {
                    return (node.hidden || reviewPanel.hidden) ? reviewPanel : null;
                }
                if (selector === '#writing-panel-review') return reviewPanel;
                return null;
            },
        };
        return node;
    }

    const reviewPanel = makeNode({ hidden: reviewHidden });
    const panel = makeNode({ open: panelOpen });
    const nodes = new Map([
        ['#writing-panel-review', reviewPanel],
        ['[data-deslop="panel"]', panel],
        ['[data-deslop="summary"]', makeNode()],
        ['[data-deslop="status"]', makeNode()],
        ['[data-deslop="error"]', makeNode()],
        ['[data-deslop="list"]', makeNode()],
        ['[data-deslop="preview"]', makeNode({ hidden: true })],
    ]);

    return {
        find: selector => nodes.get(selector) || null,
        panel,
        reviewPanel,
        nodes,
        get domWrites() { return domWrites; },
        resetWrites() { domWrites = 0; },
    };
}

test('全部 5 类规则：达标触发、低于计数或密度阈值保持静默', () => {
    assert.equal(DESLOP_RULES_VERSION, 1);
    assert.deepEqual(Object.keys(DESLOP_CATEGORIES).sort(), [
        'abstract_ending',
        'cliche_dialectic',
        'negation_flip',
        'stock_reaction',
        'voice_calm_simile',
    ]);
    for (const key of Object.keys(DESLOP_CATEGORIES)) {
        assert.ok(typeof STYLE_REWRITE_QUESTIONS[key] === 'string' && STYLE_REWRITE_QUESTIONS[key].length > 10);
    }

    // 1. negation_flip: <3 不报，>=3 且密度达标才报，被长文稀释后不报
    const nfLow = makeWriting([{ id: 's1', title: '一', text: '这不是雨水，而是铁锈。这并非巧合，而是陷阱。' }]);
    assert.equal(findStyleHints(nfLow).filter(h => h.category === 'negation_flip').length, 0);

    const nfHigh = makeWriting([{
        id: 's1',
        title: '一',
        text: '这不是雨水，而是铁锈。这并非巧合，而是陷阱。那不是退让，而是蓄力。',
    }]);
    assert.equal(findStyleHints(nfHigh).filter(h => h.category === 'negation_flip').length, 3);

    const fillerProse = '港口清晨的木板桥上堆着刚卸下的盐袋与麻绳。'.repeat(180); // ~3780 字
    const nfDiluted = makeWriting([{
        id: 's1',
        title: '一',
        text: `${fillerProse}这不是雨水，而是铁锈。这并非巧合，而是陷阱。那不是退让，而是蓄力。`,
    }]);
    assert.equal(findStyleHints(nfDiluted).filter(h => h.category === 'negation_flip').length, 0);

    // 2. voice_calm_simile: 1 次不报，>=2 次报
    const vcsLow = makeWriting([{ id: 's1', title: '一', text: '他的声音不大，却让满屋子瞬间安静。' }]);
    assert.equal(findStyleHints(vcsLow).filter(h => h.category === 'voice_calm_simile').length, 0);

    const vcsHigh = makeWriting([{
        id: 's1',
        title: '一',
        text: '他的声音不大，却让满屋子瞬间安静。\n她的语气平静得像在宣判死刑。',
    }]);
    assert.equal(findStyleHints(vcsHigh).filter(h => h.category === 'voice_calm_simile').length, 2);

    // 3. stock_reaction: <4 不报，>=4 且密度 >=2.0/千字报，稀释后不报
    const srLow = makeWriting([{ id: 's1', title: '一', text: '他指节泛白，眸光一闪，喉结滚动。' }]);
    assert.equal(findStyleHints(srLow).filter(h => h.category === 'stock_reaction').length, 0);

    const srHigh = makeWriting([{
        id: 's1',
        title: '一',
        text: '他指节泛白，眸光一闪，喉结滚动，微微抿唇，下意识攥紧了衣角。',
    }]);
    assert.ok(findStyleHints(srHigh).filter(h => h.category === 'stock_reaction').length >= 4);

    const srDiluted = makeWriting([{
        id: 's1',
        title: '一',
        text: `${fillerProse}他指节泛白，眸光一闪，喉结滚动，微微抿唇。`,
    }]);
    assert.equal(findStyleHints(srDiluted).filter(h => h.category === 'stock_reaction').length, 0);

    // 4. abstract_ending: 长场景中段单次不报；场景末尾窗口单次即报；跨处 >=2 即报
    const longTail = '码头工人推着独轮车沿着石阶来回搬运木箱。'.repeat(20);
    const aeMidSingle = makeWriting([{ id: 's1', title: '一', text: `命运的齿轮开始转动。\n${longTail}` }]);
    assert.equal(findStyleHints(aeMidSingle).filter(h => h.category === 'abstract_ending').length, 0);

    const aeEndSingle = makeWriting([{ id: 's1', title: '一', text: `${longTail}\n命运的齿轮开始转动。` }]);
    assert.equal(findStyleHints(aeEndSingle).filter(h => h.category === 'abstract_ending').length, 1);

    const aeMulti = makeWriting([{
        id: 's1',
        title: '一',
        text: `命运的齿轮开始转动。\n${longTail}\n这一夜注定无人入眠。\n${longTail}`,
    }]);
    assert.equal(findStyleHints(aeMulti).filter(h => h.category === 'abstract_ending').length, 2);

    // 5. cliche_dialectic: 辩证过渡 >=2 报；高频套词 >=6 且密度 >=8.0/千字报
    const cdDialLow = makeWriting([{ id: 's1', title: '一', text: '换言之，门锁坏了。' }]);
    assert.equal(findStyleHints(cdDialLow).filter(h => h.category === 'cliche_dialectic').length, 0);

    const cdDialHigh = makeWriting([{ id: 's1', title: '一', text: '换言之，门锁坏了。某种程度上，这也是必然。' }]);
    assert.equal(findStyleHints(cdDialHigh).filter(h => h.category === 'cliche_dialectic').length, 2);

    const cdFillerLow = makeWriting([{ id: 's1', title: '一', text: '他仿佛微微一愣，缓缓抬头，不禁皱眉，露出一丝疲惫。' }]);
    assert.equal(findStyleHints(cdFillerLow).filter(h => h.category === 'cliche_dialectic').length, 0); // 只有 5 处

    const cdFillerHigh = makeWriting([{
        id: 's1',
        title: '一',
        text: '他仿佛微微一愣，缓缓抬头，不禁皱眉，露出一丝疲惫，不由得退后半步。',
    }]);
    assert.equal(findStyleHints(cdFillerHigh).filter(h => h.category === 'cliche_dialectic').length, 6);

    const cdFillerDiluted = makeWriting([{
        id: 's1',
        title: '一',
        text: `${fillerProse}他仿佛微微一愣，缓缓抬头，不禁皱眉，露出一丝疲惫，不由得退后半步。`,
    }]);
    assert.equal(findStyleHints(cdFillerDiluted).filter(h => h.category === 'cliche_dialectic').length, 0);
});

test('跨场聚合可捕获分散在 3 个短场景中的重复套路，且绝不跨场景拼接匹配', () => {
    const writing = makeWriting([
        { id: 's1', title: '第一场', text: '这并不是意外，而是预谋。' },
        { id: 's2', title: '第二场', text: '那并非妥协，而是试探。' },
        { id: 's3', title: '第三场', text: '他不是逃避，而是等待。' },
    ]);
    const snapshot = JSON.stringify(writing);
    const hints = findStyleHints(writing);
    assert.equal(JSON.stringify(writing), snapshot, 'findStyleHints 不得修改原 writing 对象');
    assert.equal(hints.length, 3);
    assert.deepEqual(hints.map(h => h.sceneId), ['s1', 's2', 's3']);
    for (const hint of hints) {
        const scene = writing.scenes[hint.sceneIndex];
        assert.equal(scene.text.slice(hint.start, hint.end), hint.quote);
        assert.equal(scene.text.slice(hint.paragraphStart, hint.paragraphEnd), hint.paragraph);
    }

    // 边界测试：把模式拆成场景 A 结尾 + 场景 B 开头，绝不能拼成命中
    const splitWriting = makeWriting([
        { id: 'a', title: '甲', text: '他的声音不大，' },
        { id: 'b', title: '乙', text: '却让整条走廊彻底安静。' },
        { id: 'c', title: '丙', text: '她的语气平静得' },
        { id: 'd', title: '丁', text: '像在宣判一个无关紧要的结局。' },
    ]);
    assert.equal(findStyleHints(splitWriting).length, 0);
});

test('引号内的人物对白反例不会被误报为叙述腔 AI 味', () => {
    const writing = makeWriting([{
        id: 's1',
        title: '审讯室',
        text: [
            '“这不是我干的，而是他。”',
            '“这并非误会，而是栽赃。”',
            '“那不是借口，而是实话。”',
            '“我指节泛白不是因为怕你，我喉结滚动、眼底闪过一丝火气、微微抿唇也是气的！”',
            '「他的声音不大，却吓唬不了我。」',
            '『她的语气平静得像在念判决书。』',
            '"换言之，某种程度上，这一切才刚刚开始。"',
        ].join('\n'),
    }]);
    assert.equal(findStyleHints(writing).length, 0);

    // 验证 maskQuotedDialogue 严格保持 UTF-16 长度不变并保留换行
    const raw = '前“不是我”\r\n中「指节泛白」\n后『😀』';
    const masked = maskQuotedDialogue(raw);
    assert.equal(masked.length, raw.length);
    assert.equal(masked.indexOf('\r\n'), raw.indexOf('\r\n'));
    assert.equal(masked.lastIndexOf('\n'), raw.lastIndexOf('\n'));
    assert.equal(masked.slice(0, 1), '前');
    assert.equal(masked.slice(raw.indexOf('中'), raw.indexOf('中') + 1), '中');
});

test('重叠字面量白名单并集精确遮罩，UTF-16 坐标在 emoji 代理对与 CRLF 下零偏移', () => {
    const text = '甲😀微微一笑而过微笑\r\n乙👩‍👩‍👧他指节泛白，眸光一闪，喉结滚动，微微抿唇。';
    const masked = maskAllowedLiterals(text, ['微微一笑', '一笑而过', '微笑', '', null, 123]);
    assert.equal(masked.length, text.length);

    // 确认 '微微一笑而过微笑' 整个重叠并集（含 '微微一笑' ∪ '一笑而过' 与紧邻 '微笑'）全被遮成 '？'
    const unionStart = text.indexOf('微微一笑');
    const unionEnd = text.indexOf('\r\n');
    assert.equal(masked.slice(0, unionStart), '甲😀');
    assert.equal(masked.slice(unionStart, unionEnd), '？'.repeat(unionEnd - unionStart));
    assert.equal(masked.slice(unionEnd, unionEnd + 2), '\r\n');
    assert.equal(masked.slice(unionEnd + 2), text.slice(unionEnd + 2));

    // 白名单放行指定套词后，后续提示的偏移依然 1:1 精确映射回原文
    const writing = makeWriting([{ id: 's1', title: '测试', text }], ['微微一笑', '一笑而过', '微笑', '指节泛白']);
    const hints = findStyleHints(writing);
    // 移除了 '指节泛白' 后只剩 3 处 stock_reaction（<4），因此不报；再补一处确认坐标对齐
    assert.equal(hints.length, 0);

    const text2 = `${text}下意识攥紧了门把。`;
    const writing2 = makeWriting([{ id: 's1', title: '测试', text: text2 }], ['微微一笑', '一笑而过', '微笑', '指节泛白']);
    const hints2 = findStyleHints(writing2);
    assert.equal(hints2.length, 4);
    for (const hint of hints2) {
        assert.notEqual(hint.quote, '指节泛白');
        assert.equal(text2.slice(hint.start, hint.end), hint.quote);
        assert.equal(text2.slice(hint.paragraphStart, hint.paragraphEnd), hint.paragraph);
    }
});

test('命中条数上限为 MAX_STYLE_HINTS 且排序与 ID 稳定', () => {
    const repeated = '他指节泛白，眸光一闪，喉结滚动，微微抿唇。'.repeat(30);
    const writing = makeWriting([{ id: 's1', title: '长场', text: repeated }]);
    const first = findStyleHints(writing);
    const second = findStyleHints(writing);
    assert.equal(first.length, MAX_STYLE_HINTS);
    assert.deepEqual(first, second);
});

test('deslopCacheKey 在正文编辑、分支切换、版本号变更、保留词变更、规则版本变更时全部失效', () => {
    const base = {
        id: 'work-1',
        contentRevision: 5,
        writing: makeWriting([
            { id: 's1', title: '一', text: '旧正文内容。' },
            { id: 's2', title: '二', text: '第二场。' },
        ], ['固定词'], 'main'),
    };
    const keyBase = deslopCacheKey(base);
    assert.equal(keyBase, deslopCacheKey(structuredClone(base)));

    // 正文编辑（同长度与不同长度）
    const editedSameLen = structuredClone(base);
    editedSameLen.writing.scenes[0].text = '新正文内容。';
    assert.notEqual(deslopCacheKey(editedSameLen), keyBase);

    const editedDiffLen = structuredClone(base);
    editedDiffLen.writing.scenes[0].text = '旧正文内容补充。';
    assert.notEqual(deslopCacheKey(editedDiffLen), keyBase);

    // 分支切换
    const switchedBranch = structuredClone(base);
    switchedBranch.writing.timeline.id = 'alt-branch';
    assert.notEqual(deslopCacheKey(switchedBranch), keyBase);

    // contentRevision 变更
    const bumpedRev = structuredClone(base);
    bumpedRev.contentRevision = 6;
    assert.notEqual(deslopCacheKey(bumpedRev), keyBase);

    // allow 保留词变更
    const updatedAllow = structuredClone(base);
    updatedAllow.writing.voice.allow.push('新增词');
    assert.notEqual(deslopCacheKey(updatedAllow), keyBase);

    // rulesVersion 变更
    assert.notEqual(deslopCacheKey(base, { rulesVersion: DESLOP_RULES_VERSION + 1 }), keyBase);
});

test('UI 渲染器：软提示文案、HTML 转义、严格 3 个动作与只读高亮预览', () => {
    const panelHtml = renderDeslopPanel();
    assert.match(panelHtml, /data-deslop="panel"/);
    assert.match(panelHtml, /不调用模型、不打分、不自动洗稿/);
    assert.match(panelHtml, /data-deslop="preview"[^>]*hidden/);

    const xssText = '<img src=x onerror=alert(1)>他的声音不大，却让全场安静。\n<b>她的语气平静得像在宣判。</b>';
    const hints = findStyleHints(makeWriting([{ id: 's1', title: '<script>x</script>', text: xssText }]));
    assert.equal(hints.length, 2);

    const itemsHtml = renderDeslopItems(hints);
    assert.doesNotMatch(itemsHtml, /<script>|<img /);
    assert.equal((itemsHtml.match(/data-deslop-action="locate"/g) || []).length, 2);
    assert.equal((itemsHtml.match(/data-deslop-action="allow"/g) || []).length, 2);
    assert.equal((itemsHtml.match(/data-deslop-action="rewrite"/g) || []).length, 2);

    const previewHtml = renderDeslopPreview({ id: 's1', title: '<script>x</script>', text: xssText }, hints[0]);
    assert.doesNotMatch(previewHtml, /<script>|<img /);
    assert.match(previewHtml, /<mark>声音不大，却让全场安静<\/mark>/);
    assert.match(previewHtml, /data-deslop-action="close-preview"/);
});

test('控制器：折叠面板零扫描零 DOM 写入，未保存不扫描并清空旧结果', () => {
    const dom = makeFakeDom({ panelOpen: false });
    let scanCount = 0;
    const view = {
        dirty: false,
        conflict: false,
        draft: {
            id: 'w1',
            contentRevision: 1,
            writing: makeWriting([{
                id: 's1',
                title: '一',
                text: '他的声音不大，却压住了全场。她的语气平静得像在宣判结局。',
            }]),
        },
    };
    const ctrl = createDeslopController({
        find: dom.find,
        view,
        scanHints: w => {
            scanCount++;
            return findStyleHints(w);
        },
    });

    assert.equal(ctrl.pending, false);
    ctrl.open();
    // 面板折叠时：0 扫描，0 DOM 写入
    assert.equal(scanCount, 0);
    assert.equal(dom.domWrites, 0);

    // 折叠状态下多次编辑与 refresh：仍为 0 扫描、0 DOM 写入
    view.dirty = true;
    ctrl.refresh();
    view.dirty = false;
    view.draft.contentRevision = 2;
    ctrl.refresh();
    assert.equal(scanCount, 0);
    assert.equal(dom.domWrites, 0);

    // 展开面板触发 toggle：首次扫描并渲染
    dom.panel.open = true;
    dom.panel.dispatch('toggle');
    assert.equal(scanCount, 1);
    assert.ok(dom.domWrites > 0);
    assert.match(dom.find('[data-deslop="list"]').innerHTML, /声音不大/);

    // 变为未保存（dirty: true）：丢弃旧结果，绝不扫描脏稿，展示待保存提示
    view.dirty = true;
    ctrl.refresh();
    assert.equal(scanCount, 1);
    assert.equal(dom.find('[data-deslop="list"]').innerHTML, '');
    assert.match(dom.find('[data-deslop="status"]').textContent, /保存作品后自动更新/);

    // 保存后恢复（dirty: false）：触发新一轮扫描
    view.dirty = false;
    view.draft.contentRevision = 3;
    ctrl.refresh();
    assert.equal(scanCount, 2);
    assert.match(dom.find('[data-deslop="list"]').innerHTML, /声音不大/);

    ctrl.dispose();
});

test('控制器：只读定位绝不切场不改稿；跨场带去重写须二次确认；绝不自动发模型请求', async () => {
    const dom = makeFakeDom({ panelOpen: true });
    const switchCalls = [];
    const prepareCalls = [];
    const allowCalls = [];
    let confirmAnswer = false;
    const confirmPrompts = [];

    const view = {
        dirty: false,
        conflict: false,
        draft: {
            id: 'w1',
            contentRevision: 7,
            writing: makeWriting([
                { id: 's1', title: '当前场', text: '他的声音不大，却让所有人闭了嘴。' },
                { id: 's2', title: '另一场', text: '<b>她的语气平静得像在宣判死刑。</b>' },
            ]),
        },
    };

    const ctrl = createDeslopController({
        find: dom.find,
        view,
        addAllowLiteral: quote => {
            allowCalls.push(quote);
            view.draft.writing.voice.allow.push(quote);
        },
        switchSceneForRewrite: sceneId => {
            switchCalls.push(sceneId);
            view.draft.writing.activeSceneId = sceneId;
            return { ok: true, revision: 8 };
        },
        prepareRewrite: payload => {
            prepareCalls.push(payload);
        },
        confirmFn: msg => {
            confirmPrompts.push(msg);
            return confirmAnswer;
        },
    });

    ctrl.open();

    // 1. 对跨场条目（index 1）执行「定位」：严格只读
    await ctrl.handleAction('locate', { dataset: { deslopIndex: '1' } });
    assert.equal(switchCalls.length, 0);
    assert.equal(prepareCalls.length, 0);
    assert.equal(view.draft.writing.activeSceneId, 's1');
    assert.equal(view.dirty, false);
    const previewEl = dom.find('[data-deslop="preview"]');
    assert.equal(previewEl.hidden, false);
    assert.doesNotMatch(previewEl.innerHTML, /<b>/);
    assert.match(previewEl.innerHTML, /<mark>语气平静得像在宣判死刑<\/mark>/);

    await ctrl.handleAction('close-preview');
    assert.equal(previewEl.hidden, true);

    // 2. 跨场「带去重写」：用户取消确认时零状态变动
    confirmAnswer = false;
    await ctrl.handleAction('rewrite', { dataset: { deslopIndex: '1' } });
    assert.equal(confirmPrompts.length, 1);
    assert.match(confirmPrompts[0], /不会自动发送模型请求/);
    assert.equal(switchCalls.length, 0);
    assert.equal(prepareCalls.length, 0);
    assert.equal(view.draft.writing.activeSceneId, 's1');

    // 3. 跨场「带去重写」：用户确认后切换场景并预填选区与语义指令
    confirmAnswer = true;
    await ctrl.handleAction('rewrite', { dataset: { deslopIndex: '1' } });
    assert.deepEqual(switchCalls, ['s2']);
    assert.equal(prepareCalls.length, 1);
    assert.equal(prepareCalls[0].sceneId, 's2');
    assert.equal(prepareCalls[0].expectedRevision, 8);
    assert.equal(prepareCalls[0].expectedSlice, '<b>她的语气平静得像在宣判死刑。</b>');
    assert.equal(prepareCalls[0].instruction, STYLE_REWRITE_QUESTIONS.voice_calm_simile);

    // 4. 同场「带去重写」：无需二次确认，直接预填
    await ctrl.handleAction('rewrite', { dataset: { deslopIndex: '1' } });
    assert.equal(confirmPrompts.length, 2); // 没再弹出新的 confirm
    assert.equal(prepareCalls.length, 2);

    // 5. 「本作保留」：写入 allow 并纯本地重新评估，移除提示
    await ctrl.handleAction('allow', { dataset: { deslopIndex: '0' } });
    assert.equal(allowCalls.length, 1);
    assert.match(dom.find('[data-deslop="status"]').textContent, /未发现高频模板腔/);

    ctrl.dispose();
});

test('verifyRewriteTarget + applyRewrite：重复句、CRLF 与 emoji 精确命中，保证 0 非选区 diff，拒绝过期或漂移', () => {
    const family = '👩‍👩‍👧';
    const text = [
        `前段${family}，他的声音不大，却压住了全场。`,
        '他的声音不大，却压住了全场。',
        '他的声音不大，却压住了全场。',
        '尾声😀一切安静下来。',
    ].join('\r\n');

    const writing = makeWriting([{ id: 's1', title: '重复句', text }]);
    const hints = findStyleHints(writing);
    assert.equal(hints.length, 3);

    // 选中第 2 处重复句所在段落（索引 1）
    const target = hints[1];
    const scene = writing.scenes[0];
    const range = { start: target.paragraphStart, end: target.paragraphEnd };

    const okCheck = verifyRewriteTarget({
        scene,
        expectedSceneId: 's1',
        expectedRevision: 10,
        actualRevision: 10,
        expectedParagraph: target.paragraph,
        range,
        expectedSlice: target.paragraph,
    });
    assert.deepEqual(okCheck, { ok: true });

    // 应用替换：前后缀必须逐字节完全一致（0 非选区 diff）
    const replacement = '他只说了两个字，满堂顿时鸦雀无声。';
    const prefixBefore = scene.text.slice(0, range.start);
    const suffixBefore = scene.text.slice(range.end);
    const rewritten = applyRewrite(scene.text, range, replacement);
    assert.equal(rewritten.slice(0, prefixBefore.length), prefixBefore);
    assert.equal(rewritten.slice(prefixBefore.length + replacement.length), suffixBefore);
    assert.equal(rewritten, `${prefixBefore}${replacement}${suffixBefore}`);
    // 确认第 1 处和第 3 处重复句以及 CRLF、emoji 完好无损
    assert.ok(rewritten.includes(`前段${family}，他的声音不大，却压住了全场。\r\n`));
    assert.ok(rewritten.includes('\r\n他的声音不大，却压住了全场。\r\n尾声😀一切安静下来。'));

    // 拒绝：版本过期
    assert.equal(verifyRewriteTarget({
        scene,
        expectedSceneId: 's1',
        expectedRevision: 10,
        actualRevision: 11,
        expectedParagraph: target.paragraph,
        range,
        expectedSlice: target.paragraph,
    }).ok, false);

    // 拒绝：场景不匹配
    assert.equal(verifyRewriteTarget({
        scene,
        expectedSceneId: 's2',
        expectedRevision: 10,
        actualRevision: 10,
        expectedParagraph: target.paragraph,
        range,
        expectedSlice: target.paragraph,
    }).ok, false);

    // 拒绝：切片内容漂移
    assert.equal(verifyRewriteTarget({
        scene,
        expectedSceneId: 's1',
        expectedRevision: 10,
        actualRevision: 10,
        expectedParagraph: target.paragraph,
        range: { start: range.start + 1, end: range.end },
        expectedSlice: target.paragraph,
    }).ok, false);

    // 拒绝：所在段落变化
    assert.equal(verifyRewriteTarget({
        scene: { ...scene, text: `${scene.text.slice(0, range.end)}追加尾巴${scene.text.slice(range.end)}` },
        expectedSceneId: 's1',
        expectedRevision: 10,
        actualRevision: 10,
        expectedParagraph: target.paragraph,
        range,
        expectedSlice: target.paragraph,
    }).ok, false);

    // 拒绝：偏移落在 CRLF 或 emoji 代理对中间
    const crlfIndex = text.indexOf('\r\n');
    assert.equal(verifyRewriteTarget({
        scene,
        expectedSceneId: 's1',
        expectedRevision: 10,
        actualRevision: 10,
        range: { start: crlfIndex + 1, end: crlfIndex + 4 },
        expectedSlice: text.slice(crlfIndex + 1, crlfIndex + 4),
    }).ok, false);

    const emojiIndex = text.indexOf('😀');
    assert.equal(verifyRewriteTarget({
        scene,
        expectedSceneId: 's1',
        expectedRevision: 10,
        actualRevision: 10,
        range: { start: emojiIndex + 1, end: emojiIndex + 3 },
        expectedSlice: text.slice(emojiIndex + 1, emojiIndex + 3),
    }).ok, false);
});

test('16k 未闭合引号线性扫描，换行重置，长段命中不截断表情', () => {
    const raw = '“'.repeat(16000);
    const start = performance.now();
    const masked = maskQuotedDialogue(raw);
    const elapsed = performance.now() - start;
    assert.equal(masked, raw);
    assert.ok(elapsed < 5, String(elapsed));
    assert.equal(maskQuotedDialogue('“未闭合\n「你好」'), '“未闭合\n？？？？');
    const paragraph = ('声音不大却' + '甲'.repeat(23) + '😀。').repeat(500);
    const text = '前段\r\n  ' + paragraph + '  \n后段';
    const hints = findStyleHints(makeWriting([{ id: 's', text }]));
    assert.equal(hints.length, MAX_STYLE_HINTS);
    for (const hint of hints) {
        assert.ok(hint.quote.endsWith('😀'));
        assert.equal(text.slice(hint.start, hint.end), hint.quote);
        assert.equal(hint.paragraph, paragraph);
    }
});

test('已有缓存时折叠面板也不读取正文，切场保存失败不带入选区', async () => {
    const dom = makeFakeDom({ panelOpen: true });
    const draft = { id: 'w', writing: makeWriting([{ id: 's1', text: '' }, { id: 's2', text: '声音不大却清晰。声音不大却清晰。' }]) };
    let attempted = false;
    const ctrl = createDeslopController({
        find: dom.find, view: { draft }, confirmFn: () => true,
        switchSceneForRewrite: async () => { attempted = true; return { ok: false }; },
        prepareRewrite: () => assert.fail('切场失败不得预填'),
    });
    ctrl.open();
    await ctrl.handleAction('rewrite', { dataset: { deslopIndex: '0' } });
    assert.ok(attempted);
    dom.panel.open = false;
    Object.defineProperty(draft.writing.scenes[0], 'text', { get: () => assert.fail('折叠时读取了正文') });
    ctrl.refresh();
});

test('快照请求期间选区漂移，在发送 turns 前复验并中止', async () => {
    const { createWritingActions, newWork } = await import('../public/modern/actions/writing.js');
    const writing = newWork().writing;
    writing.scenes[0].text = '原文';
    const conversation = { id: 'w', title: '标题', contentRevision: 1, settings: { writing } };
    let gets = 0;
    let checked = false;
    const api = createWritingActions({ apiFetch: async url => {
        assert.doesNotMatch(url, /turns/);
        gets++;
        return structuredClone({ conversation });
    } });
    const draft = await api.open('w');
    const scene = draft.writing.scenes[0];
    const task = api.createTask(draft, {
        kind: 'rewrite', content: '重写', sceneId: scene.id,
        validateBeforeSend: () => {
            checked = true;
            return verifyRewriteTarget({ scene, expectedSceneId: scene.id, range: { start: 0, end: 2 }, expectedSlice: '原文' }).ok;
        },
    });
    const running = task.run();
    scene.text = '手改';
    await assert.rejects(running, /更新/);
    assert.equal(gets, 2);
    assert.ok(checked);
});

test('导演已有可采纳候选时拒绝新目标，保留原选区及其前后文', async () => {
    const { createDirector } = await import('../public/modern/routes/writing-director.js');
    const controls = new Map();
    const find = selector => {
        if (!controls.has(selector)) controls.set(selector, {
            value: '', classList: { toggle() {} },
            setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
        });
        return controls.get(selector);
    };
    const scene = { id: 's', title: '场景', text: '前文\n原段\n后文' };
    const work = {
        id: 'w', title: '标题', connectionId: 'c', contentRevision: 2, characters: [],
        writing: { ...makeWriting([scene]), kind: 'original', brief: '' },
    };
    let adopted;
    let verify;
    const director = createDirector({
        find, view: { connections: [] }, locked: () => '', pendingChanged() {},
        replaceText: text => { adopted = text; },
        api: { createTask(_draft, spec) {
            verify = spec.validateBeforeSend;
            return { run: async () => '新段' };
        } },
    });
    director.setWork(work);
    director.open();
    const target = { sceneId: 's', expectedRevision: 2, start: 3, end: 5, expectedSlice: '原段', instruction: '改写' };
    assert.ok(director.prepareTargetedRewrite(target));
    await director.handleAction('rewrite');
    assert.equal(director.pending, true);
    assert.equal(director.active, false);
    assert.ok(verify());
    scene.text += '变动';
    assert.equal(verify(), false);
    scene.text = '前文\n原段\n后文';
    assert.equal(director.prepareTargetedRewrite({ ...target, start: 0, end: 2, expectedSlice: '前文' }), false);
    assert.match(find('[data-director="error"]').innerHTML, /未处理的候选结果/);
    await director.handleAction('adopt');
    assert.equal(adopted, '前文\n新段\n后文');
});

test('工作台切场确认、失败回滚、保存新版本后重写，非法文风拦截保存和生成', async t => {
    const { createWritingRoute } = await import('../public/modern/routes/writing.js');
    const previous = globalThis.window;
    const prompts = [];
    globalThis.window = Object.assign(new EventTarget(), {
        confirm(message) { prompts.push(message); return prompts.length !== 2; },
    });
    t.after(() => {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    });
    const controls = new Map();
    const find = selector => {
        if (!controls.has(selector)) controls.set(selector, {
            value: '', dataset: {}, scrollTop: 0, open: selector === '[data-deslop="panel"]',
            classList: { toggle() {} }, setAttribute() {}, focus() {}, scrollIntoView() {}, querySelectorAll: () => [],
            setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
        });
        return controls.get(selector);
    };
    const work = {
        id: 'w', title: '标题', connectionId: 'c', contentRevision: 3, characters: [],
        writing: {
            version: 1, activeSceneId: 'a',
            scenes: [{ id: 'a', title: '甲', text: '原场' }, { id: 'b', title: '乙', text: '前文\n声音不大却清晰。声音不大却清晰。\n后文' }],
            kind: 'original', brief: '', sources: { characterIds: [], worldbookIds: [] },
        },
    };
    const saves = [];
    const tasks = [];
    const route = createWritingRoute({
        state: { loaded: true, route: 'writing', characters: [], worldbooks: [] }, pageHead: () => '', showToast() {},
        writing: {
            works: async () => [], connections: async () => [{ id: 'c', name: '模型' }], open: async () => work,
            async save(draft) {
                saves.push(draft);
                if (saves.length === 1) throw new Error('失败');
                return { ...draft, contentRevision: 4, baseline: '已保存' };
            },
            createTask(draft, spec) {
                tasks.push({ draft, spec });
                return { run: async () => '新段', turn: { id: 't' }, stop() {} };
            },
        },
    });
    const root = { querySelector: find, contains: () => true };
    route.render({ ownerDocument: { createElement: () => root }, replaceChildren() {} }, '');
    const click = dataset => route.handleClick({ target: { closest: () => ({ dataset, hasAttribute: () => false }) } });
    const rewrite = () => click({ deslopAction: 'rewrite', deslopIndex: '0' });
    await click({ writingOpen: 'w' });
    await click({ writingTab: 'review' });
    route.handleInput({ target: { dataset: { timelineField: 'memory' }, value: '待确认' } });
    await rewrite();
    assert.match(prompts[1], /尚未确认的记忆/);
    assert.equal(saves.length, 0);
    await rewrite();
    assert.equal(work.writing.activeSceneId, 'a');
    assert.equal(find('[data-writing-field="text"]').value, '原场');
    assert.equal(saves[0].writing.activeSceneId, 'b');
    await rewrite();
    assert.equal(saves.length, 2);
    assert.deepEqual([work.writing.activeSceneId, work.contentRevision, work.baseline, work.savedConnectionId], ['b', 4, '已保存', 'c']);
    assert.equal(tasks.length, 0);
    await click({ directorAction: 'rewrite' });
    assert.equal(tasks[0].draft.contentRevision, 4);
    await click({ directorAction: 'adopt' });
    assert.equal(work.writing.scenes[1].text, '前文\n新段\n后文');
    route.handleInput({ target: { dataset: { voiceQuirk: 'actor' }, value: '非法\x01' } });
    await click({ writingAction: 'save' });
    await click({ directorAction: 'rewrite' });
    assert.equal(tasks.length, 1);
    assert.equal(saves.length, 2);
    assert.match(find('[data-writing-feedback]').innerHTML, /请先修正/);
});
