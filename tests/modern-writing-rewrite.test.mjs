/* global globalThis */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRewrite, readRewrite, readSelection, rewriteContent, surrounding, toControl } from '../public/modern/actions/writing-rewrite.js';
import { renderRewritePreview } from '../public/modern/components/writing-rewrite.js';
import { createWritingRoute } from '../public/modern/routes/writing.js';

const control = (text, start, end) => ({ value: text.replace(/\r\n?/g, '\n'), selectionStart: start, selectionEnd: end });
const picked = (text, start, end) => {
    const range = readSelection(text, control(text, start, end));
    return text.slice(range.start, range.end);
};

test('选区按偏移定位重复句，首尾空白留在原处', () => {
    const text = '　　他走了。\n\n　　他走了。\n';
    const second = text.lastIndexOf('　　他走了');
    const range = readSelection(text, control(text, second, text.length));
    assert.equal(range.start, text.lastIndexOf('他'));
    assert.equal(applyRewrite(text, range, '他没有回头。\n　　门关上了。'), '　　他走了。\n\n　　他没有回头。\n　　门关上了。\n');
    assert.throws(() => readSelection(text, control(text, 6, 8)), /划选/);
    assert.throws(() => readSelection(text, control(text, 3, 3)), /划选/);
    assert.throws(() => readSelection(text, { ...control(text, 0, 5), value: '别的稿件' }), /不一致/);
});

test('表情、组合字符和 CRLF 不会被切开', () => {
    const family = '👩‍👩‍👧';
    assert.equal(picked(`甲${family}乙`, 2, 4), family);
    assert.equal(picked('甲😀乙', 2, 3), '😀');
    const text = '一\r\n二\r\n二\r\n三';
    const range = readSelection(text, control(text, 4, 5));
    assert.deepEqual(range, { start: 6, end: 7 });
    assert.equal(toControl(text, range.start), 4);
    assert.equal(applyRewrite(text, range, '贰'), '一\r\n二\r\n贰\r\n三');
    assert.equal(picked(text, 0, 7), text);
});

test('请求单独标出选区，长文只节选附近内容', () => {
    const text = '远'.repeat(7000) + '目标句。' + '后'.repeat(4000);
    const range = { start: 7000, end: 7004 };
    const work = { title: '雾港', kind: 'original', brief: '' };
    const content = rewriteContent({ work, scene: { title: '', text }, range, instructions: '更克制' });
    assert.match(content, /<选区>\n目标句。\n<\/选区>/);
    assert.match(content, /<重写指令>\n更克制\n<\/重写指令>/);
    assert.match(content, /仅节选/);
    assert.ok(content.length < 10000);
    const near = surrounding('😀😀中', { start: 4, end: 5 }, 1, 1);
    assert.deepEqual(near, { before: '', after: '' });
});

test('清理外层标记，拒绝空结果与未改动结果', () => {
    assert.equal(readRewrite('<think>想\n想</think>\n```text\n新句。\n```', '旧句。'), '新句。');
    assert.equal(readRewrite('<选区>\n新句。\n</选区>', '旧句。'), '新句。');
    assert.throws(() => readRewrite('旧\n句', '旧\r\n句'), /相同/);
    assert.throws(() => readRewrite('<think>无</think>', '旧句。'), /没有返回/);
});

test('预览转义正文和模型输出', () => {
    const html = renderRewritePreview('<b>甲乙', { start: 3, end: 4 }, '<img src=x>');
    assert.doesNotMatch(html, /<b>|<img/);
});

const TEXT = '他走了。\n雨还在下🌧️。\n他走了。\n';
const last = TEXT.lastIndexOf('他');

// 使用真实的工作台入口，只替换页面控件和模型接口。
async function editor(t, replies, source = TEXT) {
    const previous = globalThis.window;
    globalThis.window = Object.assign(new EventTarget(), { confirm: () => true });
    t.after(() => {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    });
    const controls = new Map();
    const find = selector => {
        if (!controls.has(selector)) {
            controls.set(selector, {
                value: '', textContent: '', innerHTML: '', dataset: {}, scrollTop: 0,
                classList: { toggle() {} }, setAttribute() {}, focus() {}, scrollIntoView() {}, querySelectorAll: () => [],
                setSelectionRange(start, end) { Object.assign(this, { selectionStart: start, selectionEnd: end }); },
            });
        }
        return controls.get(selector);
    };
    const work = {
        id: 'work', title: '雾港', connectionId: 'model', contentRevision: 3, characters: [],
        writing: {
            version: 1, kind: 'original', brief: '', sources: { characterIds: [], worldbookIds: [] }, activeSceneId: 'a',
            scenes: [{ id: 'a', title: '甲', text: source }, { id: 'b', title: '乙', text: TEXT }],
        },
    };
    const specs = [];
    let runs = 0;
    const route = createWritingRoute({
        state: { loaded: true, route: 'writing', characters: [], worldbooks: [] }, pageHead: () => '', showToast() {},
        writing: {
            works: async () => [], connections: async () => [{ id: 'model', name: '合成' }], open: async () => work,
            createTask(draft, spec) {
                specs.push(spec);
                return {
                    turn: { id: 'turn' }, stop() {},
                    async run() {
                        runs++;
                        const reply = await replies.shift();
                        if (reply instanceof Error) throw reply;
                        return reply;
                    },
                };
            },
        },
    });
    const root = { querySelector: find, contains: () => true };
    route.render({ ownerDocument: { createElement: () => root }, replaceChildren() {} }, '');
    const click = dataset => route.handleClick({ target: { closest: () => ({ dataset, hasAttribute: () => false, setAttribute() {} }) } });
    await click({ writingOpen: 'work' });
    const text = find('[data-writing-field="text"]');
    const part = name => find(`[data-director="${name}"]`);
    const instruct = value => { find('[data-director-field="rewrite"]').value = value; };
    instruct('换个说法');
    return {
        instruct,
        text, part, specs, work, scene: work.writing.scenes[0],
        get runs() { return runs; },
        act: directorAction => click({ directorAction }),
        choose: writingScene => click({ writingScene }),
        button: action => find(`[data-director-action="${action}"]`),
        error: () => part('error').innerHTML,
        type(value) {
            text.value = value;
            route.handleInput({ target: { dataset: { writingField: 'text' }, value } });
        },
    };
}

test('只替换划选的那一句，采纳留版，可撤销', async t => {
    const e = await editor(t, ['他没有回头。', '脚步声远了。']);
    e.text.setSelectionRange(last, last + 4);
    e.text.scrollTop = 80;
    await e.act('rewrite');
    assert.equal(e.specs[0].kind, 'rewrite');
    assert.equal(e.specs[0].actorId, undefined);
    assert.equal(e.specs[0].previousTurnId, undefined);
    assert.equal(e.scene.text, TEXT);
    assert.match(e.part('steps').innerHTML, /他没有回头。/);
    assert.equal(e.part('diff').hidden, false);
    assert.equal(e.button('step').disabled, true);

    e.text.setSelectionRange(0, 2);
    await e.act('rewrite');
    assert.match(e.specs[1].content, /<选区>\n他走了。\n<\/选区>/);
    await e.act('adopt');
    const after = TEXT.slice(0, last) + '脚步声远了。\n';
    assert.equal(e.scene.text, after);
    assert.equal(e.text.value, after);
    assert.deepEqual([e.text.selectionStart, e.text.selectionEnd, e.text.scrollTop], [last, last + 6, 80]);
    assert.equal(e.scene.versions.at(-1).text, TEXT);
    assert.equal(e.scene.progress, undefined);
    assert.equal(e.button('undo').hidden, false);

    await e.act('undo');
    assert.equal(e.scene.text, TEXT);
    assert.equal(e.scene.versions.at(-1).text, after);
    assert.deepEqual([e.text.selectionStart, e.text.selectionEnd], [last, last + 4]);
    assert.equal(e.button('undo').hidden, true);
});

test('CRLF 旧稿只替换划选的片段，其余换行与撤销结果逐字不变', async t => {
    const source = '他走了。\r\n\r\n雨还在下🌧️。\r\n他走了。\r\n尾声。';
    const shown = source.replaceAll('\r\n', '\n');
    const e = await editor(t, ['他没有\n回头。'], source);
    e.text.value = shown;
    const at = shown.lastIndexOf('他');
    e.text.setSelectionRange(at - 1, at + 5);
    await e.act('rewrite');
    assert.match(e.specs[0].content, /<选区>\n他走了。\n<\/选区>/);
    await e.act('adopt');
    const start = source.lastIndexOf('他');
    assert.equal(e.scene.text, source.slice(0, start) + '他没有\n回头。' + source.slice(start + 4));
    assert.deepEqual([e.text.selectionStart, e.text.selectionEnd], [at, at + 7]);
    await e.act('undo');
    assert.equal(e.scene.text, source);
    assert.deepEqual([e.text.selectionStart, e.text.selectionEnd], [at, at + 4]);
});

test('采纳后继续编辑则不再提供撤销', async t => {
    const e = await editor(t, ['他没有回头。']);
    e.text.setSelectionRange(0, 4);
    await e.act('rewrite');
    await e.act('adopt');
    e.type(e.scene.text + '新写的句子。');
    assert.equal(e.button('undo').hidden, true);
    const { text } = e.scene;
    await e.act('undo');
    assert.equal(e.scene.text, text);
});

test('正文修改或切换场景后候选只读，不能采纳', async t => {
    const e = await editor(t, ['他没有回头。']);
    e.text.setSelectionRange(last, last + 4);
    await e.act('rewrite');
    await e.choose('b');
    assert.match(e.part('stale').textContent, /场景已切换/);
    await e.act('adopt');
    assert.equal(e.work.writing.scenes[1].text, TEXT);
    await e.choose('a');
    e.type(TEXT + '补一句。');
    assert.match(e.part('stale').textContent, /正文已在生成后修改/);
    assert.equal(e.button('adopt').disabled, true);
    await e.act('adopt');
    assert.equal(e.scene.text, TEXT + '补一句。');
    await e.act('discard');
    assert.equal(e.part('diff').hidden, true);
});

test('失联后查询原任务，换一版失败时保留上一版', async t => {
    const e = await editor(t, [Object.assign(new TypeError('断网'), { unresolved: true }), '他没有回头。', '他走了。']);
    e.text.setSelectionRange(0, 4);
    await e.act('rewrite');
    assert.match(e.error(), /不会重复生成/);
    assert.equal(e.button('rewrite').disabled, true);
    await e.act('resume');
    assert.equal(e.specs.length, 1);
    assert.equal(e.runs, 2);
    await e.act('rewrite');
    assert.match(e.error(), /相同/);
    assert.match(e.part('steps').innerHTML, /他没有回头。/);
    assert.equal(e.button('adopt').disabled, false);
});

test('没有选区或指令时不发起请求', async t => {
    const e = await editor(t, []);
    e.text.setSelectionRange(2, 2);
    await e.act('rewrite');
    assert.match(e.error(), /划选/);
    e.text.setSelectionRange(0, 4);
    e.instruct('  ');
    await e.act('rewrite');
    assert.match(e.error(), /填写重写指令/);
    assert.equal(e.specs.length, 0);
});

for (const actor of [null, { id: 'a', name: '甲' }]) {
    test(`严格重写在选区和上下文边界隔离私有片段 · ${actor?.name ?? '公开'}`, () => {
        const render = (text, start, end) => rewriteContent({
            work: { kind: 'short', research: { strict: true } }, actor, instructions: '改写',
            scene: { text, publicProjections: [
                { actorId: 'b', text: 'SEC', publicText: '短替换' },
                { actorId: 'b', text: 'SECRET', publicText: '公开' },
                { actorId: 'a', text: 'OWN', publicText: '本人' },
            ] }, range: { start, end },
        });
        for (const [start, end] of [[0, 4], [4, 8], [2, 3], [1, 7]]) {
            assert.throws(() => render('xSECRETy', start, end), /所选文字包含当前视角不可见/);
        }
        const text = 'SECRET' + '前'.repeat(5997) + '选' + '后'.repeat(2997) + 'SECRET';
        const output = render(text, 6003, 6004);
        assert.doesNotMatch(output, /SEC|RET|短替换/);
        assert.equal(output.match(/公开(?=前|\n)/g)?.length, 2);
        const clipped = render('SECRET' + '前'.repeat(5999) + '选' + '后'.repeat(2999) + 'SECRET', 6005, 6006);
        assert.ok(clipped.includes('<前文>\n开前') && clipped.includes('后公\n</后文>'));
        const adjacent = render('OWNSECRET选SECRETSECRET', 9, 10);
        assert.doesNotMatch(adjacent, /SEC|RET/);
        assert.ok(adjacent.includes(actor ? 'OWN公开' : '本人公开'));
        assert.ok(adjacent.includes('公开公开'));
    });
}
