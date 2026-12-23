/* global globalThis */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWritingActions, newWork } from '../public/modern/actions/writing.js';
import { renderEditor } from '../public/modern/components/writing.js';
import { createApiClient } from '../public/modern/core/api-client.js';
import { createWritingRoute } from '../public/modern/routes/writing.js';
import { createWorkflow } from '../public/modern/routes/writing-workflow.js';
import { API_BASE } from '../public/shared/conversation/schemas/index.js';

// 核对各工具在同一个工作台内的衔接。素材为合成内容，网络和模型都是脚本。
const source = '林舟守在雾港。沈遥提灯走来。雾港终年有雾。';
const person = (name, scenario, quote) => ({ name, description: '', personality: '', scenario, quote });
const reply = JSON.stringify({
    characters: [person('林舟', '守在雾港', '林舟守在雾港。'), person('沈遥', '提灯走来', '沈遥提灯走来。')],
    entries: [{ title: '雾港', keys: ['雾港'], content: '雾港终年有雾。', quote: '雾港终年有雾。' }],
});

const flow = () => ({ skills: [], steps: [{ id: 'compose', enabled: true, kind: 'compose', instructions: '', connectionId: '' }] });

async function workbench(t, workflow) {
    const { writing } = newWork();
    if (workflow) writing.workflow = workflow;
    writing.sources = { characterIds: ['甲.png'], worldbookIds: [] };
    writing.scenes[0].text = '雾还没散。';
    writing.scenes.push({ id: 'next', title: '交班', text: '天亮了。' });
    const conversation = { id: 'work-1', title: '雾港', contentRevision: 0, settings: { writing, connectionId: 'model' } };
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === '/csrf-token') return Response.json({ token: 'csrf' });
        const body = init.body && JSON.parse(init.body);
        if (body) requests.push({ url, body });
        if (url === `${API_BASE}/conversations/work-1`) return Response.json({ conversation, resources: [] });
        if (url.startsWith(`${API_BASE}/resources`) || url.startsWith(`${API_BASE}/conversations`)) return Response.json([]);
        assert.equal(url, `${API_BASE}/workspace/writing/rebind`);
        if (body.preview) return Response.json({ token: 'a'.repeat(64), characters: [], worldbooks: [], notices: [], changes: [] });
        conversation.contentRevision++;
        conversation.settings.writing.sources = { characterIds: body.characterIds, worldbookIds: body.worldbookIds };
        return Response.json({ conversationId: 'work-1', conversation, notices: [] });
    });

    const previous = globalThis.window;
    const prompts = [];
    let accept = true;
    globalThis.window = Object.assign(new EventTarget(), { confirm(text) { prompts.push(text); return accept; } });
    t.after(() => { globalThis.window = previous; });

    const nodes = new Map();
    const find = selector => {
        if (!nodes.has(selector)) {
            const node = {
                value: '', innerHTML: '', textContent: '', dataset: {}, classList: { toggle() {} }, children: [], focused: 0,
                focus() { this.focused++; }, setAttribute() {}, setSelectionRange() {}, select() {}, addEventListener() {}, querySelectorAll: () => [],
                closest: () => find(`${selector}:details`),
            };
            nodes.set(selector, node);
        }
        return nodes.get(selector);
    };

    const gates = [];
    const tasks = [];
    const library = { characters: [{ avatar: '甲.png', name: '甲' }], worldbooks: [] };
    const saved = [];
    const actions = {
        ...createWritingActions(createApiClient()),
        createTask(_draft, spec) {
            const gate = Promise.withResolvers();
            const task = { spec, stops: 0, run: () => gate.promise, stop() { this.stops++; } };
            gates.push(gate);
            tasks.push(task);
            return task;
        },
        extractLibrary: async () => structuredClone(library),
        async importCard(_library, card) {
            const avatar = `${card.data.name}.png`;
            saved.push(avatar);
            await f.duringImport?.();
            library.characters.push({ avatar, name: card.data.name });
            return avatar;
        },
        async importBook(_library, name) {
            saved.push(name);
            library.worldbooks.push({ file_id: name, name });
            return name;
        },
    };
    const toasts = [];
    const state = { loaded: true, route: 'writing', me: { handle: 'writer' }, characters: [...library.characters], worldbooks: [] };
    const root = { querySelector: find, contains: () => true };
    const content = { ownerDocument: { createElement: () => root }, replaceChildren() {} };
    const route = createWritingRoute({
        state, writing: actions, pageHead: () => '', importWorldbookFile() {},
        showToast: (title, text) => toasts.push(`${title} ${text}`), render: () => route.render(content, ''),
    });
    route.render(content, '');
    const click = (dataset, index) => route.handleClick({ target: { closest: () => ({
        dataset, hasAttribute: () => false, setAttribute() {}, closest: () => index === undefined ? null : { dataset: { extractItem: String(index) } },
    }) } });
    const f = {
        render: () => route.render(content, ''),
        find, click, tasks, gates, toasts, prompts, saved, state, requests, conversation, duringImport: null,
        accept(value) { accept = value; },
        extract: name => find(`[data-extract="${name}"]`),
        rebinds: () => requests.filter(item => item.url.endsWith('/rebind')).map(item => item.body),
        dirty: () => /未保存/.test(find('[data-writing-status]').textContent),
        unloadBlocked() {
            const event = new Event('beforeunload', { cancelable: true });
            globalThis.window.dispatchEvent(event);
            return event.defaultPrevented;
        },
        source(value) { route.handleInput({ target: { dataset: { extractField: 'source' }, value, closest: () => null } }); },
        pick(index) { route.handleChange({ target: { dataset: { extractField: 'selected' }, checked: true, closest: () => ({ dataset: { extractItem: String(index) } }) } }); },
        type(value) {
            find('[data-writing-field="text"]').value = value;
            route.handleInput({ target: { dataset: { writingField: 'text' }, value } });
        },
        async extracted() {
            this.source(source);
            const running = click({ extractAction: 'start' });
            gates.at(-1).resolve(reply);
            await running;
        },
    };
    // 占位节点没有真实子树，首次渲染后标记页面非空，之后的渲染才走刷新分支。
    find('[data-writing-page]').firstChild = {};
    await click({ writingOpen: 'work-1' });
    return f;
}

test('资料页包含素材工坊，两个面板的节点齐全', () => {
    const html = renderEditor({ ...newWork(), id: 'work-1' }, []);
    const panel = html.slice(html.indexOf('id="writing-panel-sources"'), html.indexOf('id="writing-panel-director"'));
    for (const name of ['panel', 'status', 'items', 'result']) assert.ok(panel.includes(`data-extract="${name}"`));
    for (const action of ['start', 'stop', 'import', 'bind']) assert.ok(panel.includes(`data-extract-action="${action}"`));
});

test('提取、勾选、导入、带入换绑：作品只在确认后改变，剩余候选换绑后仍在', async t => {
    const f = await workbench(t);
    await f.extracted();
    assert.equal(f.unloadBlocked(), true);
    assert.equal(f.find('[data-extract-action="bind"]').hidden, true);
    f.pick(0);
    f.pick(2);
    await f.click({ extractAction: 'import' });
    assert.deepEqual(f.saved, ['林舟.png', '雾港-设定']);
    assert.deepEqual(f.state.characters.map(item => item.avatar), ['甲.png', '林舟.png']);
    assert.equal(f.find('[data-extract-action="bind"]').hidden, false);
    assert.equal(f.rebinds().length, 0);

    await f.click({ extractAction: 'bind' });
    const chips = f.find('[data-writing-chips="characterIds"]');
    assert.match(chips.innerHTML, /甲[\s\S]*林舟[\s\S]*待新增/);
    assert.equal(f.find('[data-rebind="panel"]').focused, 1);
    assert.equal(f.find('[data-rebind="panel"]:details').open, true);
    assert.equal(f.rebinds().length, 0);
    assert.equal(f.dirty(), false);
    assert.deepEqual(f.conversation.settings.writing.sources, { characterIds: ['甲.png'], worldbookIds: [] });
    await f.click({ extractAction: 'bind' });
    assert.match(f.toasts.at(-1), /已在清单中/);

    await f.click({ rebindAction: 'preview' });
    await f.click({ rebindAction: 'confirm' });
    assert.deepEqual(f.rebinds().map(({ preview, characterIds, worldbookIds, syncCharacterIds }) => ({ preview, characterIds, worldbookIds, syncCharacterIds })), [true, false]
        .map(preview => ({ preview, characterIds: ['甲.png', '林舟.png'], worldbookIds: ['雾港-设定'], syncCharacterIds: [] })));
    assert.match(f.find('[data-writing-status]').textContent, /已保存 · v1/);
    assert.match(f.extract('items').innerHTML, /已在酒馆库 · 林舟\.png[\s\S]*沈遥/);
    assert.match(f.extract('status').textContent, /已完成 2 项/);
    assert.equal(f.extract('panel').open, true);
    assert.equal(f.unloadBlocked(), true);
});

test('提取期间不保存、不切换、不离开、不换绑，其他模型任务也不能开始', async t => {
    const f = await workbench(t);
    f.source(source);
    const running = f.click({ extractAction: 'start' });
    f.type('提取时写下的正文');
    for (const dataset of [{ writingAction: 'save' }, { writingAction: 'back' }, { writingScene: 'next' }, { timelineAction: 'fork' }]) {
        const count = f.toasts.length;
        await f.click(dataset);
        assert.equal(f.toasts.length, count + 1);
        assert.match(f.toasts.at(-1), /素材提取还未结束.*素材工坊/);
    }
    assert.equal(f.find('[data-writing-field="text"]').value, '提取时写下的正文');
    await f.click({ rebindAction: 'open' });
    assert.match(f.find('[data-rebind="hint"]').textContent, /素材提取/);
    await f.click({ rebindAction: 'preview' });
    assert.match(f.find('[data-director="hint"]').textContent, /素材提取/);
    assert.match(f.find('[data-review="hint"]').textContent, /素材提取/);
    assert.equal(f.rebinds().length, 0);
    assert.equal(f.tasks.length, 1);
    f.gates[0].resolve(reply);
    await running;
    assert.match(f.extract('items').innerHTML, /林舟/);
    assert.equal(f.dirty(), true);
});

test('考据建议生成期间占用名额，结束后提取自动解锁', async t => {
    const f = await workbench(t);
    f.source(source);
    await f.click({ writingTab: 'research' });
    const running = f.click({ researchAction: 'ask-model' });
    assert.equal(f.tasks[0].spec.kind, 'research');
    assert.match(f.extract('hint').textContent, /考据建议/);
    await f.click({ extractAction: 'start' });
    assert.equal(f.tasks.length, 1);
    await f.click({ writingScene: 'next' });
    assert.match(f.toasts.at(-1), /考据建议还在生成/);
    await f.click({ rebindAction: 'open' });
    assert.match(f.find('[data-rebind="hint"]').textContent, /考据建议/);
    f.gates[0].reject(new Error('模型失败'));
    await running;
    assert.equal(f.extract('hint').textContent, '');
    assert.equal(f.find('[data-extract-action="start"]').disabled, false);
    assert.equal(f.find('[data-rebind="hint"]').textContent, '');
});

test('素材提取和考据占用时，流程指明占用者并阻止运行，结束后解除', async t => {
    const f = await workbench(t, flow());
    const hint = () => f.find('[data-flow-hint]').textContent;
    const start = f.find('[data-flow="start"]');
    assert.equal(hint(), '');
    assert.equal(start.disabled, false);

    f.source(source);
    await f.click({ writingTab: 'research' });
    for (const [dataset, reason] of [
        [{ extractAction: 'start' }, /素材提取还未结束.*「资料 → 素材工坊」/],
        [{ researchAction: 'ask-model' }, /考据建议还在生成/],
    ]) {
        const count = f.tasks.length;
        const running = f.click(dataset);
        assert.equal(f.tasks.length, count + 1);
        assert.match(hint(), reason);
        assert.doesNotMatch(hint(), /导演|审稿|摘要/);
        assert.equal(start.disabled, true);
        await f.click({ flow: 'start' });
        assert.equal(f.tasks.length, count + 1);
        assert.match(hint(), reason);
        f.gates.at(-1).reject(new Error('模型失败'));
        await running;
        assert.equal(hint(), '');
        assert.equal(start.disabled, false);
    }

    const running = f.click({ flow: 'start' });
    assert.equal(f.tasks.length, 3);
    assert.match(f.extract('hint').textContent, /当前流程/);
    await f.click({ extractAction: 'start' });
    await f.click({ researchAction: 'ask-model' });
    assert.equal(f.tasks.length, 3);
    await f.click({ flow: 'stop' });
    f.gates.at(-1).reject(new Error('已停止'));
    await running;
    assert.equal(f.extract('hint').textContent, '');
    assert.equal(start.disabled, false);
});

test('占用期间改了正文仍先提示占用者，解除后才提示保存', async t => {
    const f = await workbench(t, flow());
    f.source(source);
    const running = f.click({ extractAction: 'start' });
    f.type('提取时写下的正文');
    assert.match(f.find('[data-flow-hint]').textContent, /素材提取还未结束/);
    f.gates[0].resolve(reply);
    await running;
    assert.equal(f.find('[data-flow-hint]').textContent, '请先保存作品。');
    assert.equal(f.find('[data-flow="start"]').disabled, true);
});

test('流程兼容布尔占用回调，每次提示或运行只查询一次', async () => {
    const nodes = new Map();
    const find = selector => {
        if (!nodes.has(selector)) nodes.set(selector, { textContent: '', disabled: false });
        return nodes.get(selector);
    };
    const draft = { ...newWork(), id: 'work-1' };
    draft.writing.workflow = flow();
    let held;
    let calls = 0;
    const workflow = createWorkflow({
        api: { createTask() { assert.fail('占用时不应生成'); } }, view: { draft, connections: [], busy: '', dirty: false, conflict: false },
        find, changed() {}, refresh() {}, adopt() {}, locked() { calls++; return held; },
    });
    for (const [value, expected] of [
        [true, '请先处理导演、审稿或摘要结果。'], ['考据占用', '考据占用'], [false, ''], ['', ''], [undefined, ''],
    ]) {
        held = value;
        calls = 0;
        workflow.status();
        assert.equal(calls, 1);
        assert.equal(find('[data-flow-hint]').textContent, expected);
        assert.equal(find('[data-flow="start"]').disabled, Boolean(expected));
        if (!expected) continue;
        find('[data-flow-hint]').textContent = '';
        await workflow.handle({ dataset: { flow: 'start' } });
        assert.equal(calls, 2);
        assert.equal(find('[data-flow-hint]').textContent, expected);
        assert.equal(workflow.active, false);
    }
});

test('切换场景和新建分支保留候选，返回列表须确认才丢弃', async t => {
    const f = await workbench(t);
    await f.extracted();
    await f.click({ writingScene: 'next' });
    await f.click({ timelineAction: 'fork' });
    assert.match(f.extract('items').innerHTML, /沈遥/);
    assert.equal(f.unloadBlocked(), true);
    f.accept(false);
    await f.click({ writingAction: 'back' });
    assert.match(f.prompts.at(-1), /未保存的内容、未处理的提取素材/);
    assert.match(f.extract('items').innerHTML, /沈遥/);
    f.accept(true);
    await f.click({ writingAction: 'back' });
    assert.equal(f.unloadBlocked(), false);
    await f.click({ writingOpen: 'work-1' });
    assert.equal(f.extract('items').innerHTML, '');
});

test('导入期间不能换绑，中途离开只写完当前项并刷新素材库', async t => {
    const f = await workbench(t);
    await f.extracted();
    await f.click({ rebindAction: 'open' });
    for (const index of [0, 1, 2]) f.pick(index);
    f.duringImport = async () => {
        assert.match(f.find('[data-rebind="hint"]').textContent, /正在导入/);
        await f.click({ rebindAction: 'preview' });
        await f.click({ writingAction: 'back' });
    };
    await f.click({ extractAction: 'import' });
    assert.match(f.prompts.at(-1), /未处理的提取素材/);
    assert.deepEqual(f.saved, ['林舟.png']);
    assert.deepEqual(f.state.characters.map(item => item.avatar), ['甲.png', '林舟.png']);
    assert.equal(f.rebinds().length, 0);
    assert.equal(f.unloadBlocked(), false);
});

test('账号信息刷新后才取到时保留草稿和候选，换账号时丢弃', async t => {
    const f = await workbench(t);
    f.state.me = null;
    await f.extracted();
    f.type('还没保存的正文');
    for (const me of [{ name: '无标识' }, { handle: 'writer' }, { handle: 'writer' }]) {
        f.state.me = me;
        f.render();
        assert.equal(f.unloadBlocked(), true);
        assert.match(f.extract('items').innerHTML, /沈遥/);
    }
    f.state.me = { handle: 'other' };
    f.render();
    assert.equal(f.unloadBlocked(), false);
});
