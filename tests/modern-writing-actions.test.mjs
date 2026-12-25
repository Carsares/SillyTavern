/* global globalThis */
import test from 'node:test';
import assert from 'node:assert/strict';
import { newReviewSettings } from '../public/modern/actions/writing-review.js';
import { createWritingActions, newWork, writingProblem } from '../public/modern/actions/writing.js';
import { createApiClient } from '../public/modern/core/api-client.js';
import { createWritingRoute } from '../public/modern/routes/writing.js';
import { API_BASE, SCHEMA_VERSION } from '../public/shared/conversation/schemas/index.js';

const path = `${API_BASE}/conversations/work-1`;
const createPath = `${API_BASE}/workspace/writing/create`;

// Keep the action, CSRF client and JSON round trips real. Only the HTTP peer is synthetic.
function fixture(t) {
    const draft = newWork();
    draft.title = '雾港';
    draft.connectionId = 'model-a';
    draft.writing.sources = { characterIds: ['post.png'], worldbookIds: ['港志'] };
    draft.writing.scenes = [
        { id: 'pier', title: '码头', text: '有船靠岸。' },
        { id: 'tower', title: '灯塔', text: '灯亮了。' },
    ];
    draft.writing.activeSceneId = 'pier';
    const conversation = {
        id: 'work-1', title: draft.title, contentRevision: 0,
        settings: {
            writing: structuredClone(draft.writing), connectionId: draft.connectionId,
            characterId: 'character-1', worldbookIds: ['book-1'], worldInfo: { turnIndex: 0 },
        },
    };
    const messages = [], requests = [], commands = [];
    const client = createApiClient();
    const f = {
        draft, conversation, requests, commands, client, actions: createWritingActions(client),
        chat() {
            messages.push({ role: 'user', content: '接下来呢？' }, { role: 'assistant', content: '雾散了。' });
            conversation.contentRevision += 2;
            conversation.settings.worldInfo.turnIndex++;
        },
    };
    let tokens = 0;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === '/csrf-token') return Response.json({ token: `csrf-${++tokens}` });
        const token = new Headers(init.headers).get('X-CSRF-Token');
        const body = init.body && JSON.parse(init.body);
        const request = { url, method: init.method, token, body };
        requests.push(request);
        if (url === path + '/commands') commands.push(body);
        const reply = await f.intercept?.(request);
        if (reply) return reply;
        if (url === path) return Response.json({ conversation, settings: conversation.settings, messages });
        if (url === createPath) return Response.json({ conversationId: conversation.id, conversation, notices: [] }, { status: 201 });
        if (url === API_BASE + '/conversations' || url === API_BASE + '/conversations?view=summary') return Response.json([conversation]);
        if (url === API_BASE + '/resources?kind=connection') return Response.json([]);
        assert.equal(url, path + '/commands');
        assert.equal(init.method, 'POST');
        assert.equal(body.type, 'conversation.configure');
        assert.equal(body.schemaVersion, SCHEMA_VERSION);
        if (body.expectedContentRevision !== conversation.contentRevision) {
            return Response.json({ error: { code: 'revision-conflict', details: { currentRevision: conversation.contentRevision } } }, { status: 409 });
        }
        Object.assign(conversation.settings, structuredClone(body.settings));
        conversation.title = body.title;
        conversation.contentRevision++;
        return Response.json({ conversation });
    });
    return f;
}

function isConflict(error) {
    assert.equal(error.status, 409);
    assert.equal(writingProblem(error).conflict, true);
    return true;
}

test('opening and saving retain independent baselines across Agent messages, key reordering and local edits', async t => {
    const f = fixture(t);
    const { settings } = f.conversation;
    settings.writing.outline = { chapter: 1, tags: ['夜', '雾'] };
    const draft = await f.actions.open(f.conversation.id);
    draft.title = '雾港来信';
    draft.writing.scenes[0].text = '  船上无人。\n';
    draft.connectionId = 'model-b';
    f.chat();
    settings.variables = { tide: 'low' };
    settings.worldInfo.state = { pier: { lastActivated: 0 } };
    settings.writing.outline = { tags: ['夜', '雾'], chapter: 1 };
    settings.writing = Object.fromEntries(Object.entries(settings.writing).reverse());
    const saved = await f.actions.save(structuredClone(draft));
    assert.equal(saved.contentRevision, 3);
    assert.equal(saved.title, draft.title);
    assert.equal(saved.connectionId, draft.connectionId);
    assert.deepEqual(saved.writing, draft.writing);
    assert.deepEqual(settings.variables, { tide: 'low' });
    assert.deepEqual(settings.worldInfo.state, { pier: { lastActivated: 0 } });
    assert.deepEqual(f.commands[0].settings, { writing: draft.writing, connectionId: 'model-b' });
    assert.deepEqual(f.commands[1], { ...f.commands[0], expectedContentRevision: 2 });

    saved.writing.brief = '退潮之前。';
    f.chat();
    const next = await f.actions.save(saved);
    assert.equal(next.contentRevision, 6);
    assert.equal(next.writing.brief, '退潮之前。');
    assert.deepEqual(f.commands.map(command => command.expectedContentRevision), [0, 2, 3, 5]);
    assert.deepEqual(f.commands[3].settings, { writing: saved.writing });
});

test('a newly created work can retry a save after chat and explicitly clear its connection', async t => {
    const f = fixture(t);
    const { work } = await f.actions.create(f.draft);
    work.writing.activeSceneId = 'tower';
    work.connectionId = '';
    f.chat();
    const saved = await f.actions.save(work);
    assert.equal(saved.contentRevision, 3);
    assert.equal(saved.connectionId, '');
    assert.equal(saved.writing.activeSceneId, 'tower');
    assert.deepEqual(f.commands.map(command => command.expectedContentRevision), [0, 2]);
    assert.deepEqual(f.commands[1].settings, { writing: work.writing, connectionId: null });
    assert.equal(f.requests.filter(request => request.url === createPath).length, 1);
});

for (const [field, change] of [
    ['title', work => { work.title = '另一封信'; }],
    ['brief', work => { work.settings.writing.brief = '另一份简述'; }],
    ['inactive scene', work => { work.settings.writing.scenes[1].text += '有人敲门。'; }],
    ['scene order', work => { work.settings.writing.scenes.reverse(); }],
    ['active scene', work => { work.settings.writing.activeSceneId = 'tower'; }],
    ['sources', work => { work.settings.writing.sources.worldbookIds = ['灯塔史']; }],
    ['extension field', work => { work.settings.writing.outline = { chapter: 2 }; }],
    ['connection', work => { work.settings.connectionId = 'model-b'; }],
    ['auxiliary connection', work => { work.settings.auxiliaryConnectionId = 'model-b'; }],
    ['character binding', work => { work.settings.characterId = 'character-2'; }],
    ['group binding', work => { work.settings.groupId = 'group-1'; }],
    ['worldbook binding', work => { work.settings.worldbookIds = ['book-2']; }],
]) {
    test(`a remote change to ${field} keeps the conflict and the local draft`, async t => {
        const f = fixture(t);
        const draft = await f.actions.open(f.conversation.id);
        draft.writing.scenes[0].text = '未保存的本地稿。';
        change(f.conversation);
        f.conversation.contentRevision++;
        const remote = structuredClone(f.conversation);
        await assert.rejects(f.actions.save(draft), isConflict);
        assert.equal(f.commands.length, 1);
        assert.equal(draft.writing.scenes[0].text, '未保存的本地稿。');
        assert.deepEqual(f.conversation, remote);
    });
}

test('another chat racing the retry leaves a conflict after exactly two writes', async t => {
    const f = fixture(t);
    const draft = await f.actions.open(f.conversation.id);
    draft.title = '未保存的标题';
    f.chat();
    f.intercept = ({ url }) => {
        if (url === path + '/commands' && f.commands.length === 2) f.chat();
    };
    await assert.rejects(f.actions.save(draft), isConflict);
    assert.deepEqual(f.commands.map(command => command.expectedContentRevision), [0, 2]);
    assert.equal(f.conversation.title, '雾港');
});

test('an unreadable latest snapshot cannot authorize a second write', async t => {
    const f = fixture(t);
    const draft = await f.actions.open(f.conversation.id);
    draft.title = '未保存的标题';
    f.chat();
    const interrupted = new TypeError('读取中断');
    f.intercept = ({ url }) => {
        if (url === path) throw interrupted;
    };
    await assert.rejects(f.actions.save(draft), error => error === interrupted || error.status === 409);
    assert.deepEqual(f.requests.map(request => request.url), [path, path + '/commands', path]);
    assert.equal(f.conversation.title, '雾港');
});

test('a 413 preserves the local draft and revision without retrying the save', async t => {
    const f = fixture(t);
    const draft = await f.actions.open(f.conversation.id);
    draft.writing.scenes[0].text = '未保存的本地稿。';
    const before = structuredClone(draft);
    f.intercept = () => new Response('Payload Too Large', { status: 413 });
    await assert.rejects(f.actions.save(draft), error => {
        assert.equal(error.status, 413);
        assert.match(writingProblem(error).message, /请求内容过大.*先在本地保留.*精简.*重试/);
        return true;
    });
    assert.deepEqual(f.requests.map(request => request.url), [path, path + '/commands']);
    assert.deepEqual(draft, before);
    assert.equal(f.conversation.contentRevision, before.contentRevision);
});

for (const code of ['conversation-busy', 'schema-version']) {
    test(`a 409 for ${code} does not trigger conflict review or a retry`, async t => {
        const f = fixture(t);
        const draft = await f.actions.open(f.conversation.id);
        f.intercept = () => Response.json({ error: { code } }, { status: 409 });
        await assert.rejects(f.actions.save(draft), error => {
            assert.equal(error.status, 409);
            assert.ok(!writingProblem(error).conflict);
            return true;
        });
        assert.deepEqual(f.requests.map(request => request.url), [path, path + '/commands']);
    });
}

// Exercise the actual editor event handlers with just the controls they read and write.
async function openEditor(t, f) {
    const previous = globalThis.window;
    globalThis.window = new EventTarget();
    t.after(() => {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    });
    const controls = new Map();
    function find(selector) {
        if (!controls.has(selector)) controls.set(selector, { value: '', classList: { toggle() {} } });
        return controls.get(selector);
    }
    const root = { querySelector: find, contains: () => true };
    const route = createWritingRoute({
        state: { loaded: true, route: 'writing', characters: [], worldbooks: [] },
        writing: f.actions, pageHead: () => '',
    });
    route.render({ ownerDocument: { createElement: () => root }, replaceChildren() {} }, '');
    const click = dataset => route.handleClick({ target: { closest: () => ({ dataset, hasAttribute: () => false }) } });
    await click({ writingOpen: f.conversation.id });
    const text = find('[data-writing-field="text"]');
    assert.equal(text.value, f.conversation.settings.writing.scenes[0].text);
    return {
        click: writingAction => click({ writingAction }),
        selectConnection: id => route.handleChange({ target: { dataset: { writingField: 'connection' }, value: `agent:${id}` } }),
        type(value) {
            text.value = value;
            route.handleInput({ target: { dataset: { writingField: 'text' }, value } });
        },
        text, save: find('[data-writing-action="save"]'), feedback: find('[data-writing-feedback]'),
    };
}

for (const retry of [false, true]) {
    test(`typing during a ${retry ? 'retried' : 'normal'} save remains dirty against the committed manuscript`, async t => {
        const f = fixture(t);
        const editor = await openEditor(t, f);
        editor.type('北风。');
        if (retry) f.chat();
        f.intercept = ({ url }) => {
            if (url === path + '/commands' && f.commands.length === 1) editor.type('北风。阵雨。');
        };
        await editor.click('save');
        assert.equal(f.conversation.settings.writing.scenes[0].text, '北风。');
        assert.equal(editor.text.value, '北风。阵雨。');
        assert.equal(editor.save.disabled, false);
        f.chat();
        await editor.click('save');
        assert.deepEqual(f.commands.map(command => command.expectedContentRevision), retry ? [0, 2, 3, 5] : [0, 1, 3]);
        assert.equal(f.conversation.settings.writing.scenes[0].text, '北风。阵雨。');
        assert.equal(editor.save.disabled, true);
    });
}

test('keep-local waits for explicit save, adopts the reviewed connection and tolerates later chat', async t => {
    const f = fixture(t);
    f.conversation.settings.writing.bookmarks = [];
    const editor = await openEditor(t, f);
    editor.type('本地未寄出的信。');
    f.conversation.contentRevision++;
    f.conversation.settings.writing.scenes[0].text = '另一台设备的来信。';
    Object.assign(f.conversation.settings.writing, {
        outline: { chapter: 2 }, glossary: ['海雾'], bookmarks: ['tower'],
        review: newReviewSettings(), research: { strict: false, publicBrief: '', aliases: [], facts: [] }, worldInfo: { turnIndex: 9, state: {} },
        id: 'other', characterId: 'other', model: 'remote', connectionId: 'remote', workflow: { auto: true },
    });
    f.conversation.settings.connectionId = 'model-b';
    await editor.click('save');
    assert.match(editor.feedback.innerHTML, /data-writing-action="compare"/);
    assert.equal(editor.save.disabled, true);
    await editor.click('compare');
    assert.match(editor.feedback.innerHTML, /另一台设备的来信/);
    await editor.click('keep-local');
    assert.equal(f.commands.length, 1);
    assert.equal(editor.save.disabled, false);
    assert.equal(editor.text.value, '本地未寄出的信。');
    f.chat();
    await editor.click('save');
    assert.deepEqual(f.commands.map(command => command.expectedContentRevision), [0, 1, 3]);
    assert.equal(f.conversation.settings.connectionId, 'model-b');
    assert.equal(f.conversation.settings.writing.scenes[0].text, '本地未寄出的信。');
    assert.deepEqual(f.conversation.settings.writing.outline, { chapter: 2 });
    assert.deepEqual(f.conversation.settings.writing.glossary, ['海雾']);
    assert.deepEqual(f.conversation.settings.writing.bookmarks, []);
    for (const key of ['review', 'research', 'worldInfo', 'id', 'characterId', 'model', 'connectionId', 'workflow']) {
        assert.equal(Object.hasOwn(f.conversation.settings.writing, key), false, key);
    }
    assert.equal(editor.save.disabled, true);
});

test('keeping a local connection only authorizes the version that was reviewed', async t => {
    const f = fixture(t);
    const editor = await openEditor(t, f);
    editor.selectConnection('model-c');
    f.conversation.settings.connectionId = 'model-b';
    f.conversation.contentRevision++;
    await editor.click('save');
    await editor.click('compare');
    await editor.click('keep-local');
    f.conversation.title = '复核后再次改动的标题';
    f.conversation.contentRevision++;
    await editor.click('save');
    assert.equal(f.conversation.title, '复核后再次改动的标题');
    assert.equal(f.conversation.settings.connectionId, 'model-b');
    assert.match(editor.feedback.innerHTML, /data-writing-action="compare"/);
    assert.deepEqual(f.commands.map(command => command.expectedContentRevision), [0, 1]);
    assert.equal(f.commands[1].settings.connectionId, 'model-c');
});

test('a 403 on creation refreshes CSRF once and resends the same work with the new token', async t => {
    const f = fixture(t);
    f.intercept = () => f.requests.length === 1 ? new Response(null, { status: 403 }) : undefined;
    const { work } = await f.actions.create(f.draft);
    assert.equal(work.id, f.conversation.id);
    const [first, second] = f.requests;
    assert.equal(f.requests.length, 2);
    assert.equal(first.url, createPath);
    assert.equal(first.method, 'POST');
    assert.equal(first.token, 'csrf-1');
    assert.deepEqual(second, { ...first, token: 'csrf-2' });
    assert.equal(f.client.getCsrfToken(), 'csrf-2');
});

test('the shared API client itself preserves the status of the second forbidden response', async t => {
    const f = fixture(t);
    f.intercept = () => new Response(null, { status: 403 });
    await assert.rejects(f.client.apiFetch(path, { method: 'GET' }), { status: 403 });
    assert.deepEqual(f.requests.map(request => request.token), ['csrf-1', 'csrf-2']);
});

test('a second 403 on save reports HTTP status and stops after the single token refresh', async t => {
    const f = fixture(t);
    const draft = await f.actions.open(f.conversation.id);
    f.intercept = () => new Response(null, { status: 403 });
    await assert.rejects(f.actions.save(draft), error => {
        assert.equal(error.status, 403);
        assert.match(writingProblem(error).message, /登录|权限/);
        return true;
    });
    assert.deepEqual(f.requests.slice(1).map(request => request.token), ['csrf-1', 'csrf-2']);
    assert.equal(f.commands.length, 2);
    assert.deepEqual(f.commands[1], f.commands[0]);
});

for (const action of ['create', 'save']) {
    test(`a network failure during ${action} never replays an uncertain write`, async t => {
        const f = fixture(t);
        const draft = action === 'create' ? f.draft : await f.actions.open(f.conversation.id);
        f.intercept = () => { throw new TypeError('连接中断'); };
        await assert.rejects(f.actions[action](draft), TypeError);
        assert.deepEqual(f.requests.filter(request => request.method === 'POST').map(request => request.url),
            [action === 'create' ? createPath : path + '/commands']);
    });
}

test('keep-local rejects extensions and optional context from a remote branch', async t => {
    const f = fixture(t);
    const local = f.conversation.settings.writing;
    local.workflow = { auto: false };
    const expected = structuredClone(local);
    const editor = await openEditor(t, f);
    editor.type('本地稿');
    expected.scenes[0].text = '本地稿';
    Object.assign(local, {
        timeline: { id: 'other', name: '支线', branches: [], checkpoints: [] },
        glossary: ['支线'], workflow: { auto: true }, worldInfo: { turnIndex: 10, state: {} },
    });
    f.conversation.contentRevision++;
    await editor.click('save');
    await editor.click('compare');
    await editor.click('keep-local');
    await editor.click('save');
    assert.deepEqual(f.conversation.settings.writing, expected);
});
