/* global globalThis */
import test from 'node:test';
import assert from 'node:assert/strict';
import { moveSource, rebindBody } from '../public/modern/actions/writing-rebind.js';
import { createWritingActions, newWork, writingProblem } from '../public/modern/actions/writing.js';
import { renderBindings, renderRebindPreview } from '../public/modern/components/writing-rebind.js';
import { createApiClient } from '../public/modern/core/api-client.js';
import { createWritingRoute } from '../public/modern/routes/writing.js';
import { API_BASE } from '../public/shared/conversation/schemas/index.js';

const path = `${API_BASE}/conversations/work-1`;
const rebindPath = `${API_BASE}/workspace/writing/rebind`;
const choose = (changes = {}) => ({
    sources: { characterIds: ['甲.png', '乙.png'], worldbookIds: ['设定'] },
    synced: { characterIds: new Set(), worldbookIds: new Set() },
    mode: 'frozen', timing: false, advanced: false, ...changes,
});

function fixture(t) {
    const { writing } = newWork();
    writing.sources = { characterIds: ['甲.png', '乙.png'], worldbookIds: ['设定'] };
    writing.scenes[0].text = '雾还没散。';
    const conversation = {
        id: 'work-1', title: '雾港', contentRevision: 0,
        settings: { writing, groupId: 'group-1', worldbookIds: ['book-1'], worldInfo: { turnIndex: 0 } },
    };
    const f = {
        conversation, rebinds: [], actions: createWritingActions(createApiClient()),
        resources: [{ id: 'group-1', kind: 'group', data: { members: ['a', 'b'] } }, { id: 'a', kind: 'character', name: '甲' },
            { id: 'b', kind: 'character', name: '乙' }, { id: 'book-1', kind: 'worldbook', data: { tavern: true } }],
        commit(body) {
            conversation.contentRevision++;
            conversation.settings.groupId = f.resources[0].id = 'group-2';
            conversation.settings.writing.sources = { characterIds: body.characterIds, worldbookIds: body.worldbookIds };
        },
    };
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === '/csrf-token') return Response.json({ token: 'csrf' });
        const body = init.body && JSON.parse(init.body);
        if (url === rebindPath) f.rebinds.push(body);
        const reply = await f.intercept?.(url, body);
        if (reply) return reply;
        if (url === path) return Response.json({ conversation, resources: f.resources });
        if (url === `${API_BASE}/resources?kind=connection`) return Response.json([]);
        assert.equal(url, rebindPath);
        if (body.contentRevision !== conversation.contentRevision) return Response.json({ error: { code: 'revision-conflict' } }, { status: 409 });
        if (body.preview) return Response.json({ token: 'a'.repeat(64), characters: [], worldbooks: [], notices: [], changes: [] });
        f.commit(body);
        return Response.json({ conversationId: conversation.id, conversation, notices: ['已调整'] });
    });
    return f;
}

test('冻结、单项更新和全部更新使用不同的同步参数，保持顺序', () => {
    const base = { schemaVersion: 1, conversationId: 'work-1', contentRevision: 3, characterIds: ['甲.png', '乙.png'], worldbookIds: ['设定'], useWritingTiming: false };
    assert.deepEqual(rebindBody({ id: 'work-1' }, 3, choose()), { ...base, syncCharacterIds: [], syncWorldbookIds: [] });
    // 取消选择的素材即使勾过更新也不能进入同步清单。
    const synced = { characterIds: new Set(['乙.png', '已移除.png']), worldbookIds: new Set() };
    assert.deepEqual(rebindBody({ id: 'work-1' }, 3, choose({ mode: 'selected', synced })), { ...base, syncCharacterIds: ['乙.png'], syncWorldbookIds: [] });
    assert.deepEqual(rebindBody({ id: 'work-1' }, 3, choose({ mode: 'all', synced, timing: true, advanced: true })),
        { ...base, useWritingTiming: true, useWritingWorldInfo: true });
    assert.deepEqual(rebindBody({ id: 'work-1' }, 3, choose({ mode: 'all', basic: true })), { ...base, basicCharactersOnly: true });
    const ids = ['甲', '乙', '丙'];
    assert.equal(moveSource(ids, '丙', -1), true);
    assert.deepEqual(ids, ['甲', '丙', '乙']);
    assert.equal(moveSource(ids, '甲', -1), false);
    assert.equal(moveSource(ids, '不存在', 1), false);
    assert.deepEqual(ids, ['甲', '丙', '乙']);
});

test('聊天推进版本后可重新预览，确认原样重发选择并读取新的角色组', async t => {
    const f = fixture(t);
    const work = await f.actions.open('work-1');
    assert.equal(work.useWritingWorldInfo, true);
    f.conversation.contentRevision = 2;
    f.conversation.settings.worldInfo.turnIndex++;
    const preview = await f.actions.previewRebind(work, choose({ sources: { characterIds: ['乙.png'], worldbookIds: [] } }));
    assert.deepEqual(f.rebinds.map(item => item.contentRevision), [0, 2]);
    const { work: next, notices } = await f.actions.confirmRebind(preview);
    assert.deepEqual(f.rebinds[2], { ...f.rebinds[1], preview: false, token: preview.token });
    assert.deepEqual(notices, ['已调整']);
    assert.equal(next.contentRevision, 3);
    assert.deepEqual(next.characters.map(item => item.id), ['a', 'b']);
    assert.notEqual(next.binding, work.binding);
});

test('作品内容已被他处修改时不自动沿用新版本', async t => {
    const f = fixture(t);
    const work = await f.actions.open('work-1');
    f.conversation.contentRevision++;
    f.conversation.settings.writing.brief = '另一台设备的修改';
    await assert.rejects(f.actions.previewRebind(work, choose()), { status: 409 });
    assert.equal(f.rebinds.length, 1);
});

test('确认失败或断线都只提交一次', async t => {
    for (const reply of [() => { throw new TypeError('断线'); }, () => Response.json({ error: { code: 'revision-conflict' } }, { status: 409 })]) {
        const f = fixture(t);
        const preview = await f.actions.previewRebind(await f.actions.open('work-1'), choose());
        f.intercept = (url, body) => url === rebindPath && !body.preview ? reply() : undefined;
        await assert.rejects(f.actions.confirmRebind(preview));
        assert.equal(f.rebinds.filter(body => !body.preview).length, 1);
        t.mock.restoreAll();
    }
});

test('换绑已生效但补读失败时仍返回新作品', async t => {
    const f = fixture(t);
    const preview = await f.actions.previewRebind(await f.actions.open('work-1'), choose({ advanced: true }));
    f.intercept = url => url === path ? new Response(null, { status: 500 }) : undefined;
    const { work } = await f.actions.confirmRebind(preview);
    assert.equal(work.contentRevision, 1);
    assert.equal(work.characters, undefined);
    assert.equal(work.useWritingWorldInfo, true);
});

test('素材名称和差异按纯文本显示', () => {
    const evil = '<img src=x onerror=alert(1)>"';
    const html = renderRebindPreview({
        token: evil, characters: [{ name: evil }], worldbooks: [{ name: evil, entryCount: 1 }], notices: [evil],
        changes: [{ kind: 'character', name: evil, sourceId: evil + '.png', status: 'changed', details: [evil] },
            { kind: 'worldbook', name: evil, status: 'unchanged', details: [evil] }],
    }) + renderBindings('characterIds', new Map(), [evil], { bound: [evil], synced: new Set(), mode: 'selected' });
    assert.doesNotMatch(html, /<img/);
    assert.doesNotMatch(html, /onerror=alert\(1\)>"/);
    assert.match(html, /1 项不变/);
});

test('高级世界书与计时独立提交，默认沿用旧请求', async t => {
    const bodies = [];
    const actions = createWritingActions({ apiFetch: async (url, { body }) => {
        bodies.push(body);
        return { characters: [], worldbooks: [], notices: [] };
    } });
    const draft = newWork();
    await actions.preview(draft);
    await actions.preview({ ...draft, useWritingWorldInfo: true });
    await actions.preview({ ...draft, useWritingTiming: true });
    assert.deepEqual(bodies.map(body => [body.useWritingWorldInfo, body.useWritingTiming]), [[undefined, undefined], [true, undefined], [undefined, true]]);
});

test('只取角色基础资料默认不提交，勾选后预检与创建一致且不留在作品上', async () => {
    const bodies = [];
    const { writing } = newWork();
    const actions = createWritingActions({ apiFetch: async (url, { body }) => {
        bodies.push(body);
        return url.endsWith('/create') ? { conversationId: 'work-1', conversation: { id: 'work-1', title: '雾港', contentRevision: 0, settings: { writing } } }
            : { characters: [], worldbooks: [], notices: [] };
    } });
    const draft = { ...newWork(), title: '雾港' };
    await actions.preview(draft);
    assert.equal('basicCharactersOnly' in bodies[0], false);
    const basic = { ...draft, basicCharactersOnly: true };
    await actions.preview(basic);
    const { work } = await actions.create(basic);
    assert.deepEqual(bodies[1], { ...bodies[0], basicCharactersOnly: true });
    assert.deepEqual(bodies[2], bodies[1]);
    assert.equal('basicCharactersOnly' in work, false);
});

const unsupported = (...fields) => ({
    status: 422, body: JSON.stringify({ error: { code: 'workspace-unsupported', message: '未审查的服务端报错', details: { fields } } }),
});
const advancedSwitch = /先勾选「启用酒馆高级世界书」/;

for (const [field, expected, excluded = /$^/] of [
    ['worldbook.entry.delay', /按采纳步数计时.*高级世界书/], ['worldbook.entry.sticky', /按采纳步数计时/, /高级世界书/],
    ['worldbook.entry.cooldown', /非负整数.*过大/],
    ['worldbook.entry.use_regex', /高级世界书/], ['worldbook.keys', /高级世界书.*空关键词/], ['worldbook.entry.keys', /256 个关键词.*1024/],
    ['worldbook.keys.regex', /简化正则.*普通关键词/, advancedSwitch],
    ['worldbook.entry.group', /高级世界书.*可属于多个分组.*英文逗号.*空组名和重复组名.*32 个.*256 个字符/, /只保留一个/],
    ['worldbook.entry.groupWeight', /1 到 10000/, advancedSwitch],
    ['worldbook.characterFilter', /高级世界书.*文件名.*\.png/], ['worldbook.entry.characterFilter', /文件名/],
    ['worldbook.characterFilter.tags', /标签.*文件名.*原聊天/, advancedSwitch],
    ['worldbook.entry.triggers', /高级世界书.*normal、continue、regenerate 或 quiet.*swipe.*impersonate.*原聊天/],
    ['worldbook.entry.matchScenario', /高级世界书/], ['worldbook.entry.matchCreatorNotes', /角色描述.*原聊天/, advancedSwitch],
    ['worldbook.entry.automationId', /脚本.*原聊天/, advancedSwitch], ['worldbook.entry.vectorized', /关键词.*原聊天/, advancedSwitch],
    ['worldbook.entry.scanDepth', /高级世界书.*非负整数/], ['worldbook.entry.depth', /插入深度.*非负整数/, advancedSwitch],
    ['worldbook.entry.delayUntilRecursion', /高级世界书.*递归扫描.*排除递归/],
    ['worldbook.position', /角色前、角色后或指定深度.*原聊天/, advancedSwitch], ['worldbook.secondaryLogic', /高级世界书/],
    ['worldbook.content.macros', /普通文本/], ['worldbook.entry', /条目格式/, advancedSwitch], ['worldbook.entry.constructor', /条目设置无效/],
    ['world_info_settings.world_info_min_activations', /改为 0.*原聊天/, advancedSwitch],
    ['world_info_settings.world_info_use_group_scoring', /勾选「启用酒馆高级世界书」/],
    ['character.extensions.regex_scripts', /只取角色基础资料.*停用全部脚本.*原聊天/], ['character.depth_prompt', /深度提示.*只取角色基础资料.*原聊天/],
    ['character.character_book', /只取角色基础资料/], ['character.character_book.name', /内嵌世界书.*只取角色基础资料/],
    ['character.extensions', /扩展设置.*只取角色基础资料/],
]) {
    test(`${field} 给出可操作的中文提示`, () => {
        const { message } = writingProblem(unsupported(field));
        assert.match(message, expected);
        assert.doesNotMatch(message, excluded);
        assert.ok(message.includes(field));
        assert.doesNotMatch(message, /未审查|undefined|暂不支持/);
    });
}

test('多个设置逐项提示，其他错误沿用原有说明', () => {
    assert.match(writingProblem(unsupported('worldbook.entry.group', 'character.depth_prompt')).message, /英文逗号.*；.*深度提示/);
    assert.match(writingProblem(unsupported('connection.budget')).message, /上下文预算不足/);
    const missing = field => writingProblem({ status: 422, body: JSON.stringify({ error: { code: 'workspace-resource-unavailable', details: { fields: [field] } } }) }).message;
    assert.match(missing('worldbookIds'), /文件缺失.*只取角色基础资料.*手选的书仍需可用/);
    assert.doesNotMatch(missing('characterIds'), /只取角色基础资料/);
    assert.match(writingProblem(unsupported('worldbook.entries.limit')).message, /2000 个条目/);
    assert.doesNotMatch(writingProblem(unsupported('character.constructor')).message, /native code|未审查/);
});

// 真实事件处理和请求，只替换页面控件。
async function openEditor(t, f) {
    const previous = globalThis.window;
    globalThis.window = Object.assign(new EventTarget(), { confirm: () => true });
    t.after(() => { globalThis.window = previous; });
    const controls = new Map();
    const find = selector => {
        if (!controls.has(selector)) controls.set(selector, { value: '', innerHTML: '', textContent: '', dataset: {}, classList: { toggle() {} }, focus() {}, setAttribute() {}, setSelectionRange() {}, querySelectorAll: () => [] });
        return controls.get(selector);
    };
    const root = { querySelector: find, contains: () => true };
    const toasts = [];
    const route = createWritingRoute({
        state: { loaded: true, route: 'writing', characters: [], worldbooks: [] },
        writing: f.actions, pageHead: () => '', showToast: title => toasts.push(title),
    });
    route.render({ ownerDocument: { createElement: () => root }, replaceChildren() {} }, '');
    const click = dataset => route.handleClick({ target: { closest: () => ({ dataset, hasAttribute: () => false, setAttribute() {} }) } });
    await click({ writingOpen: 'work-1' });
    const text = find('[data-writing-field="text"]');
    return {
        click, find, toasts, text,
        result: () => find('[data-rebind="result"]').innerHTML,
        change: target => route.handleChange({ target }),
        type(value) {
            text.value = value;
            route.handleInput({ target: { dataset: { writingField: 'text' }, value } });
        },
    };
}

test('预览、改选、确认：改选后旧预览失效，成功后换成新版本且不弄脏作品', async t => {
    const f = fixture(t);
    const page = await openEditor(t, f);
    await page.click({ rebindAction: 'open' });
    await page.click({ rebindAction: 'confirm' });
    await page.click({ rebindAction: 'preview' });
    assert.match(page.result(), /data-rebind-action="confirm"/);
    await page.click({ rebindMove: '-1', rebindKey: 'characterIds', rebindId: '乙.png' });
    assert.equal(page.result(), '');
    await page.click({ rebindAction: 'confirm' });
    assert.equal(f.rebinds.length, 1);
    page.change({ dataset: { writingSource: 'worldbookIds' }, value: '设定', checked: false });
    page.change({ dataset: { rebindField: 'useWritingWorldInfo' }, checked: true });
    await page.click({ rebindAction: 'preview' });
    await page.click({ rebindAction: 'confirm' });
    assert.deepEqual(f.conversation.settings.writing.sources, { characterIds: ['乙.png', '甲.png'], worldbookIds: [] });
    assert.equal(f.rebinds.at(-1).useWritingWorldInfo, true);
    assert.deepEqual(page.toasts, ['素材已调整']);
    assert.equal(page.text.value, '雾还没散。');
    assert.match(page.find('[data-writing-status]').textContent, /已保存 · v1/);
    assert.equal(page.find('.writing-editor').inert, false);
});

test('只取角色基础资料改变后旧预览失效，确认沿用预览选项，重新打开默认关闭', async t => {
    const f = fixture(t);
    const page = await openEditor(t, f);
    const toggle = checked => page.change({ dataset: { rebindField: 'basicCharactersOnly' }, checked });
    await page.click({ rebindAction: 'open' });
    assert.match(page.find('[data-writing-rebind]').innerHTML, /data-rebind-field="basicCharactersOnly">只取角色基础资料/);
    await page.click({ rebindAction: 'preview' });
    toggle(true);
    assert.equal(page.result(), '');
    await page.click({ rebindAction: 'confirm' });
    assert.equal(f.rebinds.length, 1);
    await page.click({ rebindAction: 'preview' });
    await page.click({ rebindAction: 'confirm' });
    assert.deepEqual(f.rebinds.map(body => body.basicCharactersOnly), [undefined, true, true]);
    await page.click({ rebindAction: 'open' });
    await page.click({ rebindAction: 'preview' });
    assert.equal('basicCharactersOnly' in f.rebinds.at(-1), false);
});

test('有未保存正文时不预览也不提交，保存前后都不覆盖正文', async t => {
    const f = fixture(t);
    const page = await openEditor(t, f);
    await page.click({ rebindAction: 'open' });
    await page.click({ rebindAction: 'preview' });
    page.type('未保存的正文');
    assert.equal(page.find('[data-rebind-action="confirm"]').disabled, true);
    assert.match(page.find('[data-rebind="hint"]').textContent, /先保存/);
    await page.click({ rebindAction: 'confirm' });
    await page.click({ rebindAction: 'preview' });
    assert.equal(f.rebinds.length, 1);
    assert.equal(page.text.value, '未保存的正文');
});

test('提交期间出现的修改保留在本页，并拒绝用旧角色引用覆盖新绑定', async t => {
    const f = fixture(t);
    const page = await openEditor(t, f);
    await page.click({ rebindAction: 'open' });
    await page.click({ rebindAction: 'preview' });
    f.intercept = (url, body) => {
        if (url !== rebindPath || body.preview) return;
        assert.equal(page.find('.writing-editor').inert, true);
        page.type('最后一刻的修改');
    };
    await page.click({ rebindAction: 'confirm' });
    assert.equal(page.text.value, '最后一刻的修改');
    await page.click({ writingAction: 'compare' });
    const feedback = page.find('[data-writing-feedback]').innerHTML;
    assert.match(feedback, /导出正文 TXT/);
    assert.doesNotMatch(feedback, /keep-local/);
    await page.click({ writingAction: 'keep-local' });
    assert.equal(page.find('[data-writing-action="save"]').disabled, true);
});

test('确认结果不明时提示重新载入，重载后显示服务器结果', async t => {
    const f = fixture(t);
    const page = await openEditor(t, f);
    await page.click({ rebindAction: 'open' });
    await page.click({ rebindAction: 'preview' });
    f.intercept = (url, body) => {
        if (url !== rebindPath || body.preview) return;
        f.commit(body);
        throw new TypeError('断线');
    };
    await page.click({ rebindAction: 'confirm' });
    assert.match(page.result(), /调整结果未确认.*data-rebind-action="reload"/s);
    assert.doesNotMatch(page.result(), /data-rebind-action="confirm"/);
    await page.click({ rebindAction: 'reload' });
    assert.match(page.find('[data-writing-status]').textContent, /已保存 · v1/);
});
