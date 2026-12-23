import test from 'node:test';
import assert from 'node:assert/strict';
import { extractSingleJsonObject, hasDuplicateKeysInJson, stripThinking } from '../public/shared/conversation/writing-json.js';
import { parseExtraction } from '../public/shared/conversation/writing-extract.js';
import { combine } from '../public/shared/conversation/writing-panel.js';
import { appendDraft, directorContent, parseActorStepOutput, projectSceneTextForActor } from '../public/modern/actions/writing-director.js';
import { planContent, readPlan } from '../public/modern/actions/writing-plan.js';
import { localQuestions, parseQuestions, privateHints } from '../public/modern/actions/writing-questions.js';
import { locate, newReviewSettings, plainText, readJson, runReview } from '../public/modern/actions/writing-review.js';
import { rewriteContent } from '../public/modern/actions/writing-rewrite.js';
import {
    createWritingTask, describeTurnError, PROSE_TRUNCATION_WARNING, STRUCTURED_TRUNCATION_MESSAGE,
} from '../public/modern/actions/writing-task.js';
import { writingProblem } from '../public/modern/actions/writing.js';
import { createDirector } from '../public/modern/routes/writing-director.js';
import { createQuestions } from '../public/modern/routes/writing-questions.js';
import { createExtract } from '../public/modern/routes/writing-extract.js';
import { createReview } from '../public/modern/routes/writing-review.js';

// ============================================================================
// 1. Shared JSON & <think> helper
// ============================================================================
test('stripThinking 与 extractSingleJsonObject 处理思考块、代码块、嵌套对象与重键', () => {
    assert.equal(stripThinking('<think>思考1</think>\n<THINK>思考2</THINK>\n正文内容'), '正文内容');
    assert.equal(stripThinking('正文里提到<think>标签</think>保留不变'), '正文里提到<think>标签</think>保留不变');
    assert.equal(stripThinking('  保留无思考块的前导空格'), '  保留无思考块的前导空格');

    assert.deepEqual(
        extractSingleJsonObject('<think>草稿 {"a":1}</think>\n说明如下：\n```json\n{"a":2,"b":"含}括号和\\"引号"}\n```'),
        { a: 2, b: '含}括号和"引号' },
    );
    assert.equal(hasDuplicateKeysInJson('{"a":1,"b":{"x":1,"y":2}}'), false);
    assert.equal(hasDuplicateKeysInJson('{"a":1,"a":2}'), true);
    assert.equal(hasDuplicateKeysInJson('{"\\u0061":1,"a":2}'), true);
    assert.equal(hasDuplicateKeysInJson('{"issues":[{"quote":"x","quote":"y"}]}'), true);
    assert.throws(() => extractSingleJsonObject('{"status":"pass","status":"fail","issues":[]}'), err => err.code === 'duplicate-key');
});

// ============================================================================
// 2. writing-plan: readPlan & planContent dirty outputs
// ============================================================================
test('readPlan 兼容多种人物编号格式、思考块与带示例双大括号文本，并准确拒绝非法编号', () => {
    const characters = [
        { id: 'shen', name: '沈遥' },
        { id: 'lin', name: '林舟' },
        { id: 'gu', name: '顾伯' },
    ];
    const cast = ['shen', 'lin'];

    assert.deepEqual(readPlan('{"next":"1","action":"speak"}', characters, cast), { actor: characters[0], action: 'speak' });
    assert.deepEqual(readPlan('{"next":"人物 1","action":"observe"}', characters, cast), { actor: characters[0], action: 'observe' });
    assert.deepEqual(readPlan('{"next":"人物2：林舟","action":"react"}', characters, cast), { actor: characters[1], action: 'react' });
    assert.deepEqual(readPlan('{"next":"人物2: 林舟","action":"move"}', characters, cast), { actor: characters[1], action: 'move' });
    assert.deepEqual(
        readPlan('<think>不能选顾伯，考虑 {"next":"人物3"}</think>\n好的，选择如下：{"next":"人物 2","action":"speak","note":"合理"}', characters, cast),
        { actor: characters[1], action: 'speak' },
    );
    assert.deepEqual(
        readPlan('模板 {{char}} 示例格式为 {"next":"人物编号","action":"行动类型"}，本次实际决定：{"next":"人物1：沈遥","action":"act"}', characters, cast),
        { actor: characters[0], action: 'act' },
    );

    assert.throws(() => readPlan('{"next":"人物3","action":"act"}', characters, cast), /不在可行动的范围内/);
    assert.throws(() => readPlan('{"next":"人物9","action":"act"}', characters, cast), /不在可行动的范围内/);
    assert.throws(() => readPlan('{"next":"人物0","action":"act"}', characters, cast), /不在可行动的范围内/);
    assert.throws(() => readPlan('纯文本没有JSON', characters, cast), /有效的人物选择/);
    assert.throws(() => readPlan('{"next":"人物1","next":"人物2"}', characters, cast), /有效的人物选择/);

    const prompt = planContent({
        work: { title: '暗房', brief: '' },
        scene: { title: '夜谈', text: '雨声不断。' },
        steps: [],
        characters,
        cast,
        directive: '',
        schedule: '',
        ending: '',
        remaining: 3,
    });
    assert.match(prompt, /"人物1"、"人物2"/);
});

// ============================================================================
// 3. writing-review: readJson, locate, plainText & prompt
// ============================================================================
test('readJson、locate 与 plainText 容忍思考块、无害扩展与引号漂移，同时坚守重键与非唯一底线', async () => {
    const text = '暗房里挂着厚帘。林舟抬头说：“沈遥，你来晚了。”\n他顿了顿，又道：“请坐。”';

    // <think> + 寒暄 + 额外无害字段
    const dirtyReview = '<think>核对一下称呼</think>\n审查完成，结果如下：\n```json\n' + JSON.stringify({
        status: 'fail',
        summary: '发现称呼越界',
        issues: [{
            quote: '  "沈遥，你来晚了。" ',
            evidence: '正文缺乏林舟得知真名的证据。',
            suggestion: '改用姓氏称呼。',
            severity: 'high',
        }],
    }) + '\n```';

    const parsed = readJson(dirtyReview);
    assert.equal(parsed.status, 'fail');

    // 重键拒收
    assert.throws(() => readJson('{"status":"pass","status":"fail","issues":[]}'), /重复/);

    // 引号漂移回退唯一匹配并映射回原稿真实起止偏移
    const range1 = locate(text, { quote: '"沈遥，你来晚了。"', evidence: '越界', suggestion: '改姓氏' });
    assert.equal(text.slice(range1.start, range1.end), '“沈遥，你来晚了。”');
    const range2 = locate(text, { quote: '  「沈遥，你来晚了。」  ', evidence: '越界', suggestion: '改姓氏' });
    assert.equal(text.slice(range2.start, range2.end), '“沈遥，你来晚了。”');

    // 重复短句（精确或归一后非唯一）必须拒收
    const repeated = '他说：“来了。”她也说：“来了。”';
    assert.throws(() => locate(repeated, { quote: '“来了。”', evidence: '重复', suggestion: '改写' }), /无法唯一定位/);
    assert.throws(() => locate(repeated, { quote: '"来了。"', evidence: '重复', suggestion: '改写' }), /无法唯一定位/);

    // plainText 剥离 <think> 与无害前置「正文：」，仍拒绝代码围栏和 JSON
    assert.equal(plainText('<think>润色一下</think>\n正文：暗房里垂着厚帘。'), '暗房里垂着厚帘。');
    assert.equal(plainText('<think>想</think>润色后的正文：\n夜雨未停。'), '夜雨未停。');
    assert.throws(() => plainText('<think>想</think>```text\n夜雨未停。\n```'), /不能附加其他标记/);
    assert.throws(() => plainText('{"replacement":"夜雨未停。"}'), /不能附加其他标记/);

    // runReview 端到端通过引号漂移返修 + 审稿提示词包含硬性矛盾约束
    const calls = [];
    const replies = [
        dirtyReview,
        '<think>替换</think>{"replacement":"“沈女士，你来晚了。”","note":"ok"}',
        '<think>复检</think>{"status":"pass","issues":[],"confidence":0.99}',
    ];
    const result = await runReview({
        mode: 'repair',
        text,
        context: '约束：林舟不知沈遥真名。',
        settings: { ...newReviewSettings(), maxRounds: 1 },
        async generate(req) {
            calls.push(req);
            return replies.shift();
        },
    });
    assert.equal(result.report.status, 'pass');
    assert.equal(result.text, text.replace('“沈遥，你来晚了。”', '“沈女士，你来晚了。”'));
    assert.match(calls[0].content, /仅报告逻辑上不可共存的硬性矛盾/);
});

// ============================================================================
// 4. writing-panel: combine 证据反证不被误杀、同句建议区分
// ============================================================================
test('combine 不误杀合法反证，放行同向微调建议，保留 pass/fail 与冲突改法停机', () => {
    const text = '雨夜中，林舟说：“沈遥，你来晚了。”';

    // 正向反证：“正文缺乏林舟得知真名的证据” 不应被误杀为 审稿依据不足
    const validCounter = combine([
        {
            name: '首审',
            status: 'fail',
            issues: [{ quote: '沈遥', evidence: '正文缺乏林舟得知真名的证据。', suggestion: '改用姓氏称呼。' }],
        },
        {
            name: '复审',
            status: 'fail',
            issues: [{ quote: '沈遥', evidence: '前文缺乏证据说明林舟认识沈遥。', suggestion: '建议改用姓氏称呼（如沈女士）' }],
        },
    ], text);
    assert.equal(validCounter.report.status, 'fail');
    assert.deepEqual(validCounter.reasons, []);

    // 真正空泛推脱的证据仍判 uncertain
    const vague = combine([
        {
            name: '首审',
            status: 'fail',
            issues: [{ quote: '沈遥', evidence: '资料不足。', suggestion: '改用姓氏称呼。' }],
        },
    ], text);
    assert.equal(vague.report.status, 'uncertain');
    assert.ok(vague.reasons.some(r => r.includes('审稿依据不足')));

    // 同句不同方向改法 -> 停机且区分于 pass vs fail 结论冲突
    const altFixes = combine([
        { name: '首审', status: 'fail', issues: [{ quote: '沈遥', evidence: '林舟只知姓氏。', suggestion: '改用姓氏。' }] },
        { name: '复审', status: 'fail', issues: [{ quote: '沈遥', evidence: '林舟已看过名片。', suggestion: '改为全名。' }] },
    ], text);
    assert.equal(altFixes.report.status, 'uncertain');
    assert.ok(altFixes.reasons.some(r => /多条不同改法/.test(r)));
    assert.ok(!altFixes.reasons.some(r => /是否通过有分歧/.test(r)));

    // pass vs fail 分歧仍停机
    const split = combine([
        { name: '首审', status: 'fail', issues: [{ quote: '沈遥', evidence: '林舟只知姓氏。', suggestion: '改用姓氏。' }] },
        { name: '复审', status: 'pass', issues: [] },
    ], text);
    assert.equal(split.report.status, 'uncertain');
    assert.ok(split.reasons.some(r => /是否通过有分歧/.test(r)));
});

// ============================================================================
// 5. writing-extract: parseExtraction 严格模式(default) & 前端部分容错模式(partial: true)
// ============================================================================
test('parseExtraction 严格模式全量拒错，partial: true 剥离思考块并仅对引文错配逐条降级', () => {
    const source = [
        '林舟守在雾港码头。',
        '沈遥提着一盏汽灯走来。',
        '雾港终年多雾。',
        '码头停着旧式渡轮。',
        '暗房里放着玻璃干版。',
    ].join('\n');

    const lin = { name: '林舟', description: '守在雾港码头', personality: '', scenario: '', quote: '林舟守在雾港码头。' };
    const shenBadQuote = { name: '沈遥', description: '提着一盏汽灯', personality: '冷静克制', scenario: '', quote: '沈遥提着一盏汽灯走来。' };
    const fogEntry = { title: '雾港', keys: ['雾港'], content: '雾港终年多雾。', quote: '雾港终年多雾。' };
    const ferryEntry = { title: '渡轮', keys: ['渡轮'], content: '码头停着旧式渡轮。', quote: '码头停着旧式渡轮。' };
    const darkroomEntry = { title: '暗房', keys: ['玻璃干版'], content: '暗房里放着玻璃干版。', quote: '暗房里放着玻璃干版。' };

    const mixedRaw = '<think>整理原作角色和世界书</think>\n```json\n' + JSON.stringify({
        characters: [lin, shenBadQuote],
        entries: [fogEntry, ferryEntry, darkroomEntry],
    }) + '\n```';

    // 默认 partial: false 严格模式：单条引文未逐字命中即整批抛错
    assert.throws(() => parseExtraction(mixedRaw, source), /逐字摘自/);
    assert.throws(() => parseExtraction(mixedRaw, source, { partial: false }), /逐字摘自/);

    // 前端 partial: true 模式：保留合法项并汇报 rejected
    const partial = parseExtraction(mixedRaw, source, { partial: true });
    assert.equal(partial.characters.length, 1);
    assert.equal(partial.characters[0].name, '林舟');
    assert.equal(partial.entries.length, 3);
    assert.equal(partial.rejected.length, 1);
    assert.equal(partial.rejected[0].label, '沈遥');
    assert.match(partial.rejected[0].reason, /逐字/);

    // 即使在 partial: true 下，重复项、未知字段、不安全字符、类型错误依然严格抛错
    assert.throws(() => parseExtraction(JSON.stringify({ characters: [lin, lin], entries: [fogEntry] }), source, { partial: true }), /重复/);
    assert.throws(() => parseExtraction(JSON.stringify({ characters: [shenBadQuote, { ...shenBadQuote, personality: '' }], entries: [fogEntry] }), source, { partial: true }), /重复/);
    assert.throws(() => parseExtraction(JSON.stringify({ characters: [{ ...lin, extensions: {} }], entries: [fogEntry] }), source, { partial: true }), /未知字段/);
    assert.throws(() => parseExtraction(JSON.stringify({ characters: [{ ...lin, description: '<script>x</script>' }], entries: [fogEntry] }), source, { partial: true }), /不安全/);
    assert.throws(() => parseExtraction(JSON.stringify({ characters: [lin], entries: [{ ...fogEntry, content: 123 }] }), source, { partial: true }), /文本/);

    // 全部合法时两种模式均保持既有返回结构（无 rejected 键）
    const cleanRaw = '<think>整理</think>\n' + JSON.stringify({
        characters: [{ name: '林舟', description: '', personality: '', scenario: '', quote: '林舟守在雾港码头。' }],
        entries: [],
    });
    const expectedClean = {
        characters: [{ name: '林舟', description: '', personality: '', scenario: '', quote: '林舟守在雾港码头。' }],
        entries: [],
    };
    assert.deepEqual(parseExtraction(cleanRaw, source), expectedClean);
    assert.deepEqual(parseExtraction(cleanRaw, source, { partial: true }), expectedClean);

    // 全部未通过引文校验时仍报错
    const allBad = JSON.stringify({
        characters: [{ name: '沈遥', description: '编造描述', personality: '', scenario: '', quote: '原作不存在的话' }],
        entries: [{ title: '假词条', keys: ['假'], content: '假内容', quote: '也不存在' }],
    });
    assert.throws(() => parseExtraction(allBad, source), /连续原文/);
    assert.throws(() => parseExtraction(allBad, source, { partial: true }), /逐字引文校验/);
});

// ============================================================================
// 6. writing-questions: 本地器物词表、分类别名归一、隐私过滤
// ============================================================================
test('parseQuestions 兼容思考块与分类别名，本地词表识别有轨电车等近现代高频词', () => {
    const manuscript = '民国十二年冬夜，有轨电车叮当驶过街口。暗房里点着汽灯，桌上摊着几张玻璃干版底片与火漆印，墙角自鸣钟敲响十二下，窗外照相馆招牌在雾里发白，一辆黄包车停在门口。';
    const writing = {
        brief: '',
        activeSceneId: 's1',
        scenes: [{ id: 's1', title: '冬夜', text: manuscript }],
        research: { strict: true, publicBrief: '', aliases: [{ actorId: 'shen', label: '沈女士' }], facts: [] },
    };

    const local = localQuestions(writing);
    const terms = local.map(item => item.term);
    for (const term of ['民国十二年', '有轨电车', '汽灯', '玻璃干版', '底片', '火漆', '自鸣钟', '照相馆', '黄包车']) {
        assert.ok(terms.includes(term), `本地词表应命中：${term}`);
    }

    const dirtyModel = '<think>分析可考据点</think>\n整理如下：\n```json\n' + JSON.stringify({
        note: '共三条',
        questions: [
            { gap: '电车开通年代', question: '上海或天津有轨电车何时通车？', quote: '有轨电车叮当驶过街口', category: '交通', priority: 1 },
            { gap: '民国十二年背景', question: '民国十二年对应公元哪一年？', quote: '民国十二年冬夜', category: '年代' },
            { gap: '照相馆布局', question: '民国照相馆暗房常见布局是什么？', quote: '照相馆招牌', category: 'place' },
            { gap: '历史制度', question: '民国时期邮电如何计费？', quote: '不存在的引文', category: 'history' },
        ],
    }) + '\n```';

    const parsed = parseQuestions(dirtyModel, manuscript);
    assert.deepEqual(parsed.map(item => item.category), ['item', 'event', 'location', 'event']);
    assert.equal(parsed[0].quote, '有轨电车叮当驶过街口');
    assert.equal(parsed[3].quote, '');

    // 隐私过滤仍然拦截人名、称呼与作品标题
    assert.deepEqual(privateHints('沈女士乘坐有轨电车了吗？', { title: '暗房旧事', writing, characters: [{ name: '沈遥' }] }), ['人物名称或称呼']);
    assert.deepEqual(privateHints('民国时期有轨电车票价是多少？', { title: '暗房旧事', writing, characters: [{ name: '沈遥' }] }), []);
});

// ============================================================================
// 7. P0 严格视角多角色双通道投影 & 跨角色上下文零泄密
// ============================================================================
test('parseActorStepOutput 与 directorContent 彻底隔离沈遥私人独白与未公开身份（双通道 & 兜底净化 & 采纳后投影）', () => {
    const characters = [
        { id: 'shen', name: '沈遥' },
        { id: 'lin', name: '林舟' },
    ];
    const aliases = [{ actorId: 'shen', label: '沈女士' }, { actorId: 'lin', label: '林先生' }];
    const privateFacts = [
        { id: 'f1', kind: 'canon', text: '只有沈遥知道假收据夹在信纸里', quote: '', visibleTo: ['shen'] },
        { id: 'f2', kind: 'canon', text: '收据是假的', quote: '', visibleTo: ['shen'] },
    ];

    // (A) 双通道标签输出
    const dualRaw = [
        '<think>沈遥不能让林舟知道假收据的事</think>',
        '<正文>沈遥指尖压住信封，心里暗想那张假收据夹在信纸里，绝不能被发现。她抬眼笑道：“夜深了，请用茶。”</正文>',
        '<公开可见>沈女士指尖压住信封，抬眼笑道：“夜深了，请用茶。”</公开可见>',
    ].join('\n');
    const dual = parseActorStepOutput(dualRaw, {
        strictMulti: true, actorId: 'shen', actorName: '沈遥', aliases, characters, privateFacts,
    });
    assert.ok(dual.text.includes('沈遥') && dual.text.includes('假收据夹在信纸里'), '完整正文应无损保留');
    assert.ok(!dual.publicText.includes('沈遥'), '公开投影不得出现未公开真名');
    assert.ok(!dual.publicText.includes('假收据'), '公开投影不得出现私有秘密');
    assert.ok(dual.publicText.includes('沈女士') && dual.publicText.includes('请用茶'));

    // (B) 无双标签兜底净化（模拟模型漏写标签或直接输出第三人称内心独白）
    const plainLeakRaw = '<think>继续描写</think>\n沈遥把茶杯推过去，指尖微微一顿。她心里暗想，假收据夹在信纸里，千万不能让林舟看见。片刻后，沈遥轻声说道：“雨一时半会儿停不了。”';
    const fallback = parseActorStepOutput(plainLeakRaw, {
        strictMulti: true, actorId: 'shen', actorName: '沈遥', aliases, characters, privateFacts,
    });
    assert.ok(fallback.text.includes('沈遥') && fallback.text.includes('假收据夹在信纸里'), '原稿展示与采纳文字必须无损');
    assert.ok(!fallback.publicText.includes('沈遥'), '兜底净化后公开文本不得含真名 沈遥');
    assert.ok(!fallback.publicText.includes('假收据'), '兜底净化后公开文本不得含 假收据');
    assert.ok(fallback.publicText.includes('沈女士'), '兜底净化应替换为公开称呼');
    assert.ok(fallback.publicText.includes('雨一时半会儿停不了'), '说出口的对话应保留');

    // (C) 带引号内心独白（心想：“...”）同样净化
    const quotedThought = '沈遥心想：“假收据夹在信纸里，绝不能掉出来。”她微笑道：“请坐。”';
    const fallbackQuoted = parseActorStepOutput(quotedThought, {
        strictMulti: true, actorId: 'shen', actorName: '沈遥', aliases, characters, privateFacts,
    });
    assert.ok(!fallbackQuoted.publicText.includes('沈遥'));
    assert.ok(!fallbackQuoted.publicText.includes('假收据'));
    assert.ok(fallbackQuoted.publicText.includes('请坐'));

    // (D) 步间 <接在正文后的新稿> 隔离：第 2 步发给林舟时 0 出现「沈遥」「假收据」
    const work = {
        title: '机密标题',
        kind: 'original',
        brief: '幕后秘密简述',
        research: { strict: true, publicBrief: '雨夜茶室。', aliases, facts: privateFacts },
    };
    const scene = { id: 's1', title: '茶室', text: '茶室里灯火微暗。' };
    const step1 = { label: '第 1 步 · 沈遥', actorId: 'shen', text: fallback.text, publicText: fallback.publicText };

    const promptForLin = directorContent({
        mode: 'direct', work, scene, previous: null, steps: [step1],
        actor: characters[1], action: '回应刚发生的事', directive: '自然应对。',
        words: 300, ending: '', step: 1, total: 1, characters, strictMulti: true,
    });
    assert.ok(!promptForLin.includes('沈遥'), '发给林舟的上下文不得出现 沈遥');
    assert.ok(!promptForLin.includes('假收据'), '发给林舟的上下文不得出现 假收据');
    assert.ok(promptForLin.includes('【沈女士】'), '步骤标题应使用公开称呼而非真实角色名');
    assert.ok(promptForLin.includes('<正文>') && promptForLin.includes('<公开可见>'), '严格多角色模式应包含双通道标签要求');

    // 同角色连续推进时，沈遥自己仍可见自己的完整 step1.text
    const promptForShen = directorContent({
        mode: 'direct', work, scene, previous: null, steps: [step1],
        actor: characters[0], action: '观察或沉默', directive: '',
        words: 300, ending: '', step: 1, total: 1, characters, strictMulti: true,
    });
    assert.ok(promptForShen.includes('假收据夹在信纸里'), '同角色连续推进应保留完整内心');

    // (E) 采纳保存后，跨轮 <当前场景正文> 临时投影，同时 scene.text 原文一字不改
    const adoptedText = appendDraft(scene.text, [step1]);
    const adoptedScene = {
        ...scene,
        text: adoptedText,
        publicProjections: [{ actorId: 'shen', text: step1.text, publicText: step1.publicText }],
    };
    const projectedForLin = projectSceneTextForActor(adoptedScene, characters[1], true);
    assert.ok(!projectedForLin.includes('沈遥'), '采纳后发给林舟的正文投影不得出现 沈遥');
    assert.ok(!projectedForLin.includes('假收据'), '采纳后发给林舟的正文投影不得出现 假收据');
    assert.ok(adoptedScene.text.includes('假收据夹在信纸里') && adoptedScene.text.includes('沈遥'), '作者编辑框中的 scene.text 必须完整无损');

    const round2ForLin = directorContent({
        mode: 'direct', work, scene: adoptedScene, previous: null, steps: [],
        actor: characters[1], action: '开口说话', directive: '',
        words: 300, ending: '', step: 1, total: 1, characters, strictMulti: true,
    });
    assert.ok(!round2ForLin.includes('沈遥'));
    assert.ok(!round2ForLin.includes('假收据'));
});

test('createDirector 严格视角人物自主推进端到端：零泄密并写入 publicProjections', async () => {
    const characters = [{ id: 'shen', name: '沈遥' }, { id: 'lin', name: '林舟' }];
    const scene = { id: 's1', title: '茶室', text: '雨声打在窗棂上。' };
    const work = {
        id: 'w1', title: '机密作品', connectionId: 'c1', contentRevision: 1, characters,
        writing: {
            version: 1, kind: 'original', brief: '幕后简述', activeSceneId: 's1', scenes: [scene],
            research: {
                strict: true,
                publicBrief: '雨夜茶室。',
                aliases: [{ actorId: 'shen', label: '沈女士' }, { actorId: 'lin', label: '林先生' }],
                facts: [{ id: 'f1', kind: 'canon', text: '假收据夹在信纸里', source: '', quote: '', url: '', at: '2026-01-01T00:00:00.000Z', fromSceneId: '', visibleTo: ['shen'], overrides: '' }],
            },
        },
    };
    const replies = [
        '{"next":"人物1","action":"act"}',
        '沈遥端起茶盏，暗想假收据夹在信纸里千万不能掉出来。她微笑道：“请喝茶。”',
        '{"next":"人物2","action":"react"}',
        '<正文>林舟接过茶盏，微微颔首：“多谢。”</正文>\n<公开可见>林先生接过茶盏，微微颔首：“多谢。”</公开可见>',
    ];
    const specs = [];
    const controls = new Map();
    const find = selector => {
        if (!controls.has(selector)) controls.set(selector, { value: '', textContent: '', innerHTML: '', hidden: false, classList: { toggle() {} }, focus() {}, addEventListener() {} });
        return controls.get(selector);
    };
    const adopted = [];
    const director = createDirector({
        find,
        view: { connections: [], busy: '', dirty: false, conflict: false },
        locked: () => '',
        pendingChanged() {},
        adopt: (text, updates) => adopted.push({ text, updates }),
        api: {
            characters: async () => characters,
            createTask(_draft, spec) {
                specs.push(spec);
                const reply = replies.shift();
                return {
                    turn: { id: `t-${specs.length}`, finishReason: 'stop' },
                    finishReason: 'stop',
                    truncated: false,
                    stop() {},
                    async run() { return reply; },
                };
            },
        },
    });
    director.setWork(work);
    director.open();
    await director.handleAction('characters');
    find('[data-director-field="actor"]').value = 'auto';
    Object.assign(find('[data-director-field="words"]'), { value: '200', min: '50', max: '10000' });
    Object.assign(find('[data-director-field="steps"]'), { value: '2', min: '1', max: '6' });
    await director.handleAction('continuous');

    // 第 2 步林舟的请求（specs[3]）中绝对不能出现「沈遥」或「假收据」
    assert.equal(specs[3].actorId, 'lin');
    assert.ok(!specs[3].content.includes('沈遥'), '林舟上下文 0 出现 沈遥');
    assert.ok(!specs[3].content.includes('假收据'), '林舟上下文 0 出现 假收据');
    assert.ok(specs[3].content.includes('沈女士'), '林舟上下文使用公开称呼 沈女士');
    assert.ok(specs[3].content.includes('请喝茶'), '林舟上下文保留说出口的对话');

    await director.handleAction('adopt');
    assert.equal(adopted.length, 1);
    assert.ok(adopted[0].text.includes('假收据夹在信纸里'), '采纳正文保持沈遥完整原稿无损');
    assert.ok(adopted[0].text.includes('林舟接过茶盏'), '采纳正文包含林舟完整原稿无损');
    assert.equal(adopted[0].updates.publicProjections.length, 2);
    assert.equal(adopted[0].updates.publicProjections[0].actorId, 'shen');
    assert.ok(!adopted[0].updates.publicProjections[0].publicText.includes('假收据'));
});

// ============================================================================
// 8. P1 finishReason === 'length' 截断告警 & 清晰上游错误映射 & P2 提示词/选区重写
// ============================================================================
test('writing-task 读取 finishReason 截断状态并清晰映射上游错误码', async () => {
    const makeTask = turnResponse => createWritingTask({
        readSnapshot: async () => ({ conversation: { activeTurnId: null, contentRevision: 1 }, settings: {} }),
        isCurrent: () => true,
        async request(url) {
            if (url.endsWith('/turns')) return { turnId: 'turn-1', status: 'running' };
            return turnResponse;
        },
    }, 'work-1', { kind: 'direct', sceneId: 's1', content: 'hi' }, { pollMs: 1 });

    const truncatedTask = makeTask({ id: 'turn-1', status: 'completed', content: '写到一半突然截断', finishReason: 'length' });
    const out = await truncatedTask.run();
    assert.equal(out, '写到一半突然截断');
    assert.equal(truncatedTask.finishReason, 'length');
    assert.equal(truncatedTask.truncated, true);

    assert.match(describeTurnError({ code: 'provider-rate-limited', details: { status: 429 } }), /限流.*429/);
    assert.match(describeTurnError({ code: 'provider-gateway-error', details: { status: 502 } }), /网关异常.*502/);
    assert.match(describeTurnError({ code: 'provider-auth-error', details: { status: 401 } }), /鉴权失败.*401/);
    assert.match(describeTurnError({ code: 'provider-timeout' }), /请求超时/);
    assert.match(describeTurnError({ code: 'provider-http-error', details: { status: 503 } }), /网关异常.*503/);

    const rateLimitedTask = makeTask({ id: 'turn-1', status: 'failed', error: { code: 'provider-rate-limited', message: 'Model request failed', details: { status: 429 } } });
    await assert.rejects(rateLimitedTask.run(), /限流.*429/);

    const err429 = Object.assign(new Error('Model request failed'), {
        status: 502,
        body: JSON.stringify({ error: { code: 'provider-gateway-error', message: 'Model request failed', details: { status: 502 } } }),
    });
    assert.match(writingProblem(err429).message, /网关异常.*502/);
});

test('结构化任务截断给出调大最大输出 token 提示，正文任务截断保留内容并警示', async () => {
    // 考据分析截断
    const qControls = new Map();
    const qFind = selector => {
        if (!qControls.has(selector)) qControls.set(selector, { value: '', textContent: '', innerHTML: '', hidden: false });
        return qControls.get(selector);
    };
    const qView = {
        draft: { id: 'w1', title: '雾港', connectionId: 'c1', writing: { brief: '', activeSceneId: 's1', scenes: [{ id: 's1', title: '甲', text: '光绪三年有电报。' }] } },
        connections: [], busy: '', dirty: false, conflict: false,
    };
    const questions = createQuestions({
        find: qFind, view: qView, locked: () => '', pendingChanged() {}, fillQuery: () => true, record: () => '',
        api: {
            createTask: () => ({
                turn: { id: 't1', finishReason: 'length' }, finishReason: 'length', truncated: true, stop() {},
                run: async () => '{"questions":[{"gap":"截断',
            }),
        },
    });
    questions.setWork(qView.draft);
    await questions.handleAction('model');
    assert.equal(qFind('[data-research="ask-status"]').textContent, STRUCTURED_TRUNCATION_MESSAGE);

    // 提取任务截断
    const eControls = new Map();
    const eFind = selector => {
        if (!eControls.has(selector)) eControls.set(selector, { value: '', textContent: '', innerHTML: '', hidden: false, disabled: false });
        return eControls.get(selector);
    };
    const extract = createExtract({
        ctx: {
            state: { me: { handle: 'u' }, characters: [], worldbooks: [] },
            render() {},
            importWorldbookFile() {},
            writing: {
                createTask: () => ({
                    turn: { id: 't2', finishReason: 'length' }, finishReason: 'length', truncated: true, stop() {},
                    run: async () => '{"characters":[{"name":"林舟"',
                }),
            },
        },
        view: qView, find: eFind, locked: () => '', pendingChanged() {}, addSources() {},
    });
    extract.render();
    extract.handleInput({ dataset: { extractField: 'source' }, value: '林舟守在雾港。', closest: () => null });
    await extract.handleAction('start');
    assert.equal(eFind('[data-extract="status"]').textContent, STRUCTURED_TRUNCATION_MESSAGE);

    // 审稿任务截断
    const rControls = new Map();
    const rFind = selector => {
        if (!rControls.has(selector)) rControls.set(selector, { value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, dataset: {}, classList: { toggle() {} } });
        return rControls.get(selector);
    };
    const review = createReview({
        find: rFind, view: qView, locked: () => '', changed() {}, replaceText() {}, stateChanged() {},
        api: {
            createTask: () => ({
                turn: { id: 't3', finishReason: 'length' }, finishReason: 'length', truncated: true, stop() {},
                run: async () => '{"status":"fail","issues":[{"quote":"光绪',
            }),
        },
    });
    review.setWork(qView.draft);
    await review.handleAction('review');
    assert.match(rFind('[data-review="error"]').innerHTML, new RegExp(STRUCTURED_TRUNCATION_MESSAGE));

    // 正文生成截断：保留内容并在状态栏警示
    const dControls = new Map();
    const dFind = selector => {
        if (!dControls.has(selector)) dControls.set(selector, { value: '', textContent: '', innerHTML: '', hidden: false, classList: { toggle() {} }, focus() {}, addEventListener() {} });
        return dControls.get(selector);
    };
    const director = createDirector({
        find: dFind, view: qView, locked: () => '', pendingChanged() {}, adopt() {},
        api: {
            characters: async () => [],
            createTask: () => ({
                turn: { id: 't4', finishReason: 'length' }, finishReason: 'length', truncated: true, stop() {},
                run: async () => '她推开暗房的门，灯光未亮，远处传来',
            }),
        },
    });
    director.setWork({ ...qView.draft, characters: [] });
    director.open();
    Object.assign(dFind('[data-director-field="words"]'), { value: '500', min: '50', max: '10000' });
    await director.handleAction('compose');
    assert.match(dFind('[data-director="steps"]').innerHTML, /她推开暗房的门/);
    assert.match(dFind('[data-director="status"]').textContent, new RegExp(PROSE_TRUNCATION_WARNING));
});

test('P2 短篇成篇提示汉字口径 & 严格视角选区重写隔离秘密并透传角色', () => {
    const composePrompt = directorContent({
        mode: 'compose',
        work: { title: '短篇', kind: 'short', brief: '' },
        scene: { title: '开篇', text: '' },
        previous: null, steps: [], actor: null, directive: '', words: 1200, ending: '', step: 1, total: 1,
    });
    assert.match(composePrompt, /目标字数按正文汉字\/有效文字计/);

    const strictRewrite = rewriteContent({
        work: {
            title: '秘密标题',
            kind: 'original',
            brief: '绝密大纲',
            research: { strict: true, publicBrief: '雨夜茶室。', aliases: [], facts: [] },
        },
        scene: {
            title: '机密场名',
            text: '沈遥暗想假收据夹在信纸里。林舟微微点头。窗外雨声渐密。',
            publicProjections: [{ actorId: 'shen', text: '沈遥暗想假收据夹在信纸里。', publicText: '沈女士垂眸未语。' }],
        },
        range: { start: 13, end: 20 },
        instructions: '写得更克制',
        actor: { id: 'lin', name: '林舟' },
    });
    assert.ok(!strictRewrite.includes('秘密标题'));
    assert.ok(!strictRewrite.includes('绝密大纲'));
    assert.ok(!strictRewrite.includes('假收据'));
    assert.ok(strictRewrite.includes('沈女士垂眸未语。'));
    assert.match(strictRewrite, /严格角色视角（林舟）/);
});
