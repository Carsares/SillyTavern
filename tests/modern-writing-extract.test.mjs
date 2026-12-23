/* global globalThis */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import multer from 'multer';
import { cardFile, worldbookFile } from '../public/shared/conversation/writing-extract.js';
import { checkBookName, createExtractActions, readSourceFile } from '../public/modern/actions/writing-extract.js';
import { renderExtract, renderExtractItems, renderExtractRaw } from '../public/modern/components/writing-extract.js';
import { createExtract } from '../public/modern/routes/writing-extract.js';
import { newWork } from '../public/modern/actions/writing.js';

// 全部为合成素材。模型是脚本，酒馆库是内存或临时目录，HTTP 只监听回环地址。
const source = '林舟守在雾港。沈遥提灯走来。雾港终年有雾。';
const person = (name, scenario, quote) => ({ name, description: '', personality: '', scenario, quote });
const lin = person('林舟', '守在雾港', '林舟守在雾港。');
const shen = person('沈遥', '提灯走来', '沈遥提灯走来。');
const fog = { title: '雾港', keys: ['雾港'], content: '雾港终年有雾。', quote: '雾港终年有雾。' };
const reply = JSON.stringify({ characters: [lin, shen], entries: [fog] });
const lost = () => new TypeError('fetch failed');

function memoryLibrary() {
    const cards = new Map();
    const books = new Map();
    const calls = [];
    const faults = {};
    const apiFetch = async (url, { body } = {}) => {
        calls.push(url);
        const fault = faults[url]?.shift();
        if (fault?.before) throw fault.before;
        let result;
        if (url.endsWith('/characters/all')) result = [...cards].map(([avatar, { data }]) => ({ avatar, name: data.name }));
        else if (url.endsWith('/worldinfo/list')) result = [...books.keys()].map(file_id => ({ file_id, name: file_id }));
        else if (url.endsWith('/characters/get')) result = cards.get(body.avatar_url);
        else if (url.endsWith('/worldinfo/get')) result = books.get(body.name);
        else if (url.endsWith('/characters/import')) {
            const card = JSON.parse(await body.get('avatar').text());
            assert.equal(body.get('file_type'), 'json');
            let file = card.data.name;
            for (let i = 1; cards.has(file + '.png'); i++) file = card.data.name + i;
            cards.set(file + '.png', card);
            result = { file_name: file };
        } else assert.fail('意外请求 ' + url);
        if (fault?.after) throw fault.after;
        return structuredClone(result);
    };
    const importFile = async file => {
        const name = file.name.replace(/\.json$/, '');
        if (books.has(name)) throw Object.assign(new Error('409'), { status: 409 });
        books.set(name, JSON.parse(await file.text()));
    };
    return { cards, books, calls, faults, apiFetch, importFile, actions: createExtractActions({ apiFetch }), count: url => calls.filter(item => item === url).length };
}

const importUrl = '/api/characters/import';

// 面板只通过 find 读写节点，用按选择器缓存的占位节点即可覆盖全部状态。
function panel(t, { answers = [reply], confirm = () => true, ...options } = {}) {
    const nodes = new Map();
    const find = selector => {
        if (!nodes.has(selector)) nodes.set(selector, { innerHTML: '', textContent: '', value: '', disabled: false, hidden: false, clicks: 0, click() { this.clicks++; } });
        return nodes.get(selector);
    };
    const library = memoryLibrary();
    const work = { ...newWork(), id: 'work', title: '雾港：旧事', connectionId: 'model', contentRevision: 3 };
    const view = { draft: work, connections: [], busy: '', dirty: false, conflict: false };
    const state = { me: { handle: 'writer' }, characters: [], worldbooks: [] };
    const tasks = [];
    const prompts = [];
    let renders = 0;
    const ctx = {
        state, render: () => { renders++; }, importWorldbookFile: library.importFile,
        writing: {
            ...library.actions,
            createTask(draft, spec) {
                const task = { draft, spec, runs: 0, stops: 0, async run() { this.runs++; const answer = answers.shift(); if (answer instanceof Error) throw answer; return answer; }, stop() { this.stops++; } };
                tasks.push(task);
                return task;
            },
        },
    };
    globalThis.window = { confirm(text) { prompts.push(text); return confirm(text); } };
    t.after(() => { delete globalThis.window; });
    const extract = createExtract({ ctx, view, find, locked: () => '', pendingChanged() {}, ...options });
    extract.render();
    const target = (key, value, index) => ({ dataset: { extractField: key }, value, checked: value, closest: () => index === undefined ? null : { dataset: { extractItem: String(index) } } });
    return {
        extract, library, work, view, state, tasks, prompts, answers, ctx,
        get renders() { return renders; },
        part: name => find(`[data-extract="${name}"]`), button: name => find(`[data-extract-action="${name}"]`),
        note: index => find(`[data-extract-note="${index}"]`).textContent,
        item: index => find(`[data-extract-item="${index}"]`).innerHTML,
        type: (key, value, index) => extract.handleInput(target(key, value, index)),
        pick: (index, value = true) => extract.handleChange(target('selected', value, index)),
        load: file => extract.handleChange({ dataset: { extractField: 'file' }, files: [file], value: 'x' }),
        act: (action, index) => extract.handleAction(action, target('', '', index)),
        async extracted() { this.type('source', source); await this.act('start'); },
    };
}

test('提取只在点击后发送原作，不改草稿，候选默认不勾选', async t => {
    const ui = panel(t);
    const before = structuredClone(ui.work);
    assert.equal(ui.button('start').disabled, true);
    ui.type('source', source);
    ui.type('instructions', '只看雾港');
    assert.equal(ui.tasks.length, 0);
    await ui.act('start');
    const { spec, draft } = ui.tasks[0];
    assert.equal(draft, ui.work);
    assert.deepEqual([spec.kind, spec.sceneId, spec.connectionId], ['extract', ui.work.writing.activeSceneId, '']);
    assert.ok(spec.content.includes(source) && spec.content.includes('只看雾港'));
    assert.ok(!spec.content.includes(ui.work.title));
    assert.deepEqual(ui.work, before);
    assert.equal(ui.extract.active, false);
    assert.equal(ui.extract.pending, true);
    assert.equal(ui.button('import').disabled, true);
    assert.match(ui.part('items').innerHTML, /林舟守在雾港。[\s\S]*雾港终年有雾。/);
    assert.doesNotMatch(ui.part('items').innerHTML, / checked/);
});

test('未保存、冲突、其他任务、无模型或超长原作时不发起提取', async t => {
    let lock = '';
    const ui = panel(t, { locked: () => lock });
    const blocked = async reason => {
        ui.extract.refresh();
        assert.equal(ui.button('start').disabled, true);
        await ui.act('start');
        assert.match(ui.part('status').textContent, reason);
    };
    await blocked(/原作/);
    ui.type('source', '雾'.repeat(120001));
    await blocked(/120000/);
    ui.type('source', source);
    ui.view.dirty = true;
    await blocked(/保存/);
    ui.view.dirty = false;
    ui.view.conflict = true;
    await blocked(/冲突/);
    ui.view.conflict = false;
    ui.work.connectionId = '';
    await blocked(/模型/);
    ui.work.connectionId = 'model';
    lock = '导演还在推进';
    await blocked(/导演/);
    assert.equal(ui.tasks.length, 0);
});

test('断线后检查同一次提取，停止不采用结果，关闭作品会送达停止', async t => {
    const unresolved = () => Object.assign(lost(), { unresolved: true });
    const ui = panel(t, { answers: [unresolved(), reply, unresolved(), Object.assign(new Error('已停止生成。'), { stopped: true }), unresolved(), lost()] });
    await ui.extracted();
    assert.equal(ui.extract.active, true);
    assert.equal(ui.button('retry').hidden, false);
    await ui.act('start');
    assert.equal(ui.tasks.length, 1);
    await ui.act('retry');
    assert.equal(ui.tasks[0].runs, 2);
    assert.match(ui.part('status').textContent, /2 位角色/);

    await ui.act('start');
    assert.equal(ui.extract.active, true);
    await ui.act('stop');
    assert.equal(ui.tasks[1].stops, 1);
    assert.equal(ui.extract.active, false);
    assert.equal(ui.extract.pending, false);
    assert.match(ui.part('status').textContent, /已停止/);

    await ui.act('start');
    ui.extract.reset();
    assert.deepEqual([ui.tasks[2].stops, ui.tasks[2].runs], [1, 2]);
    assert.equal(ui.extract.active, false);
});

test('切换作品后迟到的结果不会写入新作品', async t => {
    const gate = Promise.withResolvers();
    const ui = panel(t, { answers: [gate.promise] });
    ui.type('source', source);
    const running = ui.act('start');
    ui.extract.reset();
    ui.extract.render();
    gate.resolve(reply);
    await running;
    assert.equal(ui.extract.pending, false);
    assert.equal(ui.part('items').innerHTML, '');
});

test('没有依据的返回不成为候选，原始文本转义后可查看', async t => {
    const ui = panel(t, { answers: ['<img src=x onerror=alert(1)>'] });
    await ui.extracted();
    assert.match(ui.part('status').textContent, /JSON/);
    assert.equal(ui.extract.pending, false);
    assert.match(ui.part('raw').innerHTML, /&lt;img/);
    assert.doesNotMatch(ui.part('raw').innerHTML, /<img/);
});

test('原作修改后候选过时，恢复提取时的原作即可继续', async t => {
    const ui = panel(t);
    await ui.extracted();
    ui.pick(0);
    ui.type('source', source + '雨停了。');
    assert.equal(ui.part('stale').hidden, false);
    assert.equal(ui.button('import').disabled, true);
    await ui.act('import');
    assert.equal(ui.library.calls.length, 0);
    await ui.act('restore');
    assert.equal(ui.part('stale').hidden, true);
    assert.equal(ui.button('import').disabled, false);
});

test('确认后导入改写内容，刷新列表，再次导入不重复', async t => {
    let accept = false;
    const ui = panel(t, { confirm: () => accept });
    await ui.extracted();
    ui.type('description', '守港人', 0);
    ui.type('keys', '雾港\n\n 旧港 ', 2);
    await ui.act('all');
    await ui.act('import');
    assert.match(ui.prompts[0], /林舟[\s\S]*沈遥[\s\S]*雾港旧事-设定/);
    assert.equal(ui.library.calls.length, 0);
    accept = true;
    await ui.act('import');
    assert.deepEqual([...ui.library.cards.keys()], ['林舟.png', '沈遥.png']);
    assert.equal(ui.library.cards.get('林舟.png').data.description, '守港人');
    assert.deepEqual(ui.library.books.get('雾港旧事-设定').entries[0].key, ['雾港', '旧港']);
    assert.deepEqual(ui.state.characters.map(item => item.avatar), ['林舟.png', '沈遥.png']);
    assert.deepEqual(ui.state.worldbooks.map(item => item.file_id), ['雾港旧事-设定']);
    assert.equal(ui.renders, 1);
    assert.equal(ui.extract.pending, false);
    assert.equal(ui.view.dirty, false);
    await ui.act('all');
    await ui.act('import');
    assert.equal(ui.library.count(importUrl), 2);
});

test('同名逐项拒绝且保留其他成功项，改名后只补未完成项', async t => {
    const ui = panel(t);
    ui.library.cards.set('林舟.png', cardFile({ ...lin, description: '原有的卡' }));
    await ui.extracted();
    await ui.act('all');
    await ui.act('import');
    assert.match(ui.item(0), /同名/);
    assert.match(ui.item(1), /已在酒馆库/);
    assert.equal(ui.library.cards.get('林舟.png').data.description, '原有的卡');
    assert.equal(ui.library.count(importUrl), 1);
    ui.type('name', '林舟（旧港）', 0);
    await ui.act('import');
    assert.deepEqual([...ui.library.cards.keys()], ['林舟.png', '沈遥.png', '林舟（旧港）.png']);
    assert.equal(ui.library.books.size, 1);
    assert.equal(ui.extract.pending, false);
});

test('写入后断线按内容认领，核对也失败时暂停，恢复后不重复创建', async t => {
    const ui = panel(t);
    await ui.extracted();
    await ui.act('all');
    ui.library.faults[importUrl] = [{ after: lost() }];
    // 依次为：导入前读取成功、断线后核对失败、收尾刷新失败。
    ui.library.faults['/api/characters/all'] = [undefined, { before: lost() }, { before: lost() }];
    await ui.act('import');
    assert.match(ui.item(0), /未确认/);
    assert.match(ui.part('status').textContent, /尚未开始[\s\S]*刷新失败/);
    assert.equal(ui.library.books.size, 0);
    await ui.act('import');
    assert.deepEqual([...ui.library.cards.keys()], ['林舟.png', '沈遥.png']);
    assert.equal(ui.library.count(importUrl), 2);
    assert.equal(ui.library.books.size, 1);

    ui.answers.push(JSON.stringify({ characters: [person('雾', '', '雾')], entries: [] }));
    await ui.act('start');
    ui.pick(0);
    ui.library.faults[importUrl] = [{ after: lost() }];
    await ui.act('import');
    assert.match(ui.item(0), /已在酒馆库/);
});

test('同名卡或世界书带有额外设定时拒绝认领，无害默认字段仍可认领', async () => {
    const { cards, books, actions, importFile, count } = memoryLibrary();
    const card = cardFile(lin);
    const claim = data => {
        cards.set('林舟.png', { ...card, data: { ...card.data, ...data } });
        return actions.extractLibrary().then(library => actions.importCard(library, card));
    };
    const depth = { prompt: '', depth: 4, role: 'system' };
    for (const data of [
        { extensions: { fav: false } },
        { extensions: { fav: true, talkativeness: 0.5, world: '', depth_prompt: depth, regex_scripts: [] } },
        { extensions: undefined, alternate_greetings: undefined, creator_notes: undefined, character_book: null },
    ]) assert.equal(await claim(data), '林舟.png', JSON.stringify(data));
    for (const data of [
        { character_book: { name: '旧设定', entries: [] } },
        { extensions: { world: '旧设定' } },
        { extensions: { regex_scripts: [{ scriptName: '旧脚本', disabled: false }] } },
        { extensions: { depth_prompt: { ...depth, prompt: '旧提示' } } },
        { extensions: { talkativeness: 1 } },
        { extensions: { plugin: { enabled: true } } },
        { alternate_greetings: ['旧开场'] },
        { tags: ['旧标签'] },
        { group_only_greetings: ['旧群聊开场'] },
    ]) await assert.rejects(claim(data), /同名[\s\S]*改名/, JSON.stringify(data));
    // 旧存档的 data 缺字段时，酒馆会沿用顶层旧字段。
    cards.set('林舟.png', JSON.parse(JSON.stringify({ ...card, first_mes: '旧开场', data: { ...card.data, first_mes: undefined } })));
    await assert.rejects(actions.importCard(await actions.extractLibrary(), card), /同名/);
    assert.equal(count(importUrl), 0);

    const book = worldbookFile([fog]);
    const claimBook = async extra => {
        books.set('设定', { ...book, ...extra });
        return actions.importBook(await actions.extractLibrary(), '设定', book, importFile);
    };
    for (const extra of [{}, { name: '设定', description: '备注', extensions: {}, scan_depth: null }]) assert.equal(await claimBook(extra), '设定');
    for (const extra of [{ scan_depth: 0 }, { recursive_scanning: false }, { originalData: { name: '旧设定', entries: [] } }]) {
        await assert.rejects(claimBook(extra), /同名[\s\S]*改名/, JSON.stringify(extra));
    }
});

test('停止导入只完成当前项，切换账号后不再写入', async t => {
    const ui = panel(t);
    await ui.extracted();
    await ui.act('all');
    const { importCard } = ui.library.actions;
    ui.ctx.writing.importCard = async (...args) => { const id = await importCard(...args); await ui.act('stop'); return id; };
    await ui.act('import');
    assert.deepEqual([...ui.library.cards.keys()], ['林舟.png']);
    assert.match(ui.part('status').textContent, /2 项尚未开始/);
    ui.ctx.writing.importCard = async (...args) => { const id = await importCard(...args); ui.state.me = { handle: 'other' }; ui.state.characters = []; return id; };
    await ui.act('import');
    assert.equal(ui.library.books.size, 0);
    assert.deepEqual(ui.state.characters, []);
});

test('不安全改写、重名和危险书名在写入前整体拒绝，还原可恢复', async t => {
    const ui = panel(t);
    await ui.extracted();
    await ui.act('all');
    ui.type('description', '{{char}} <script>', 0);
    assert.match(ui.note(0), /不安全/);
    await ui.act('import');
    assert.match(ui.part('status').textContent, /不安全/);
    await ui.act('revert', 0);
    ui.type('name', '沈遥', 0);
    await ui.act('import');
    assert.match(ui.part('status').textContent, /重名/);
    await ui.act('revert', 0);
    ui.type('book', '../设定');
    await ui.act('import');
    assert.match(ui.part('status').textContent, /世界书名称/);
    assert.equal(ui.library.calls.length, 0);
    for (const name of ['', 'con', 'a/b', '<b>', '雾'.repeat(65)]) assert.throws(() => checkBookName(name));
    assert.equal(checkBookName('雾港-设定'), '雾港-设定');
});

test('渲染转义全部候选文本，面板写明发送范围', () => {
    const attack = '"><img src=x onerror=alert(1)></textarea>';
    const base = { selected: false, saved: '', error: attack };
    const html = renderExtractItems([
        { ...base, kind: 'character', value: { name: attack, description: attack, personality: attack, scenario: attack, quote: attack } },
        { ...base, kind: 'entry', saved: attack, value: { title: attack, keys: [attack], content: attack, quote: attack } },
    ]) + renderExtractRaw(attack);
    assert.doesNotMatch(html, /<img/);
    assert.equal(html.split('</textarea>').length, html.split('<textarea ').length);
    assert.ok(html.includes('value="&quot;&gt;&lt;img'));
    assert.match(renderExtract(), /发送到所选模型[\s\S]*不会发送/);
});

test('加载纯文本支持 UTF-8、UTF-16 与 GBK，拒绝二进制、超限与其他类型', async t => {
    assert.equal(await readSourceFile(new File(['\uFEFF雾港\r\n有雾'], 'a.txt')), '雾港\n有雾');
    assert.equal(await readSourceFile(new File([Uint8Array.of(0xce, 0xed, 0xb8, 0xdb)], 'a.TXT')), '雾港');
    assert.equal(await readSourceFile(new File([Uint8Array.of(0xff, 0xfe, 0xfe, 0x96)], 'a.md')), '雾');
    for (const file of [new File(['a'], 'a.html'), new File([Uint8Array.of(65, 0, 1)], 'a.txt'), new File([' \n'], 'a.txt'),
        new File(['a'.repeat(120001)], 'a.txt'), new File(['a'.repeat(512 * 1024 + 1)], 'a.txt')]) {
        await assert.rejects(readSourceFile(file), /[\u4e00-\u9fff]/);
    }
    const ui = panel(t, { confirm: () => false });
    await ui.load(new File(['雾港'], 'a.txt'));
    assert.equal(ui.prompts.length, 0);
    assert.equal(ui.tasks.length, 0);
    assert.match(ui.part('status').textContent, /尚未发送/);
    await ui.load(new File(['旧港'], 'b.txt'));
    assert.equal(ui.prompts.length, 1);
    assert.match(ui.part('length').textContent, /^2 /);
});

test('真实酒馆导入接口接受导出格式，回读可认领，且从不覆盖', { timeout: 60000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'st-writing-extract-'));
    const originalFetch = globalThis.fetch;
    const dataRoot = Object.getOwnPropertyDescriptor(globalThis, 'DATA_ROOT');
    let server;
    let cache;
    t.after(async () => {
        try {
            server?.closeAllConnections();
            if (server?.listening) await new Promise(resolve => server.close(resolve));
            cache?.dispose();
        } finally {
            globalThis.fetch = originalFetch;
            if (dataRoot) Object.defineProperty(globalThis, 'DATA_ROOT', dataRoot);
            else delete globalThis.DATA_ROOT;
            await rm(root, { recursive: true, force: true });
        }
    });
    const directories = Object.fromEntries(['characters', 'worlds', 'chats', 'uploads', 'thumbnailsAvatar'].map(name => [name, join(root, name)]));
    for (const path of Object.values(directories)) await mkdir(path);
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(new URL('../default/config.yaml', import.meta.url).pathname);
    globalThis.DATA_ROOT = root;
    await import('../src/fetch-patch.js');
    const characters = await import('../src/endpoints/characters.js');
    cache = characters.diskCache;
    const worlds = await import('../src/endpoints/worldinfo.js');
    const { default: decodeName } = await import('../src/middleware/multerMonkeyPatch.js');
    const app = express();
    app.use(express.json(), multer({ dest: directories.uploads }).single('avatar'), decodeName, (request, _response, next) => {
        request.user = { directories, profile: { handle: 'test' } };
        next();
    });
    app.use('/api/characters', characters.router);
    app.use('/api/worldinfo', worlds.router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const apiFetch = async (url, { body, omitContentType, signal }) => {
        const response = await fetch(base + url, {
            method: 'POST', signal, body: omitContentType ? body : JSON.stringify(body ?? {}),
            headers: omitContentType ? {} : { 'Content-Type': 'application/json' },
        });
        if (!response.ok) throw Object.assign(new Error('failed'), { status: response.status });
        return response.json();
    };
    const actions = createExtractActions({ apiFetch });
    const importFile = file => {
        const body = new FormData();
        body.append('avatar', file);
        return apiFetch('/api/worldinfo/import', { body, omitContentType: true });
    };
    const card = cardFile({ ...lin, description: '守港人' });
    const book = worldbookFile([fog]);
    for (let round = 0; round < 2; round++) {
        const library = await actions.extractLibrary();
        assert.equal(await actions.importCard(library, card), '林舟.png');
        assert.equal(await actions.importBook(library, '雾港-设定', book, importFile), '雾港-设定');
    }
    assert.deepEqual(await readdir(directories.characters), ['林舟.png']);
    // 只比较 PNG 像素压缩流，避免把原图兜底时写入的卡片元数据误当成重新编码。
    const { default: chunks } = await import('png-chunks-extract');
    const { DEFAULT_AVATAR_PATH } = await import('../src/constants.js');
    const pixels = async path => Buffer.concat(chunks(await readFile(path)).filter(chunk => chunk.name === 'IDAT').map(chunk => chunk.data));
    const encoded = await pixels(join(directories.characters, '林舟.png'));
    assert.ok(encoded.length > 0);
    assert.ok(!encoded.equals(await pixels(DEFAULT_AVATAR_PATH)), '导入应通过本地 WASM 重新编码头像');
    assert.deepEqual(await readdir(directories.worlds), ['雾港-设定.json']);
    const library = await actions.extractLibrary();
    await assert.rejects(actions.importCard(library, cardFile(lin)), /同名/);
    await assert.rejects(actions.importBook(library, '雾港-设定', worldbookFile([{ ...fog, content: '改写' }]), importFile), /同名/);
    // 读取列表之后才出现的同名文件由服务器拒绝，仍不会覆盖。
    await assert.rejects(actions.importBook({ characters: [], worldbooks: [] }, '雾港-设定', worldbookFile([{ ...fog, content: '改写' }]), importFile), /同名/);
    assert.deepEqual(JSON.parse(await readFile(join(directories.worlds, '雾港-设定.json'), 'utf8')), book);

    // 响应丢失后按真实回读内容认领，不重复创建。
    const other = cardFile(shen);
    let drop = true;
    const flaky = createExtractActions({ apiFetch: async (url, options) => {
        const result = await apiFetch(url, options);
        if (url === importUrl && drop) { drop = false; throw lost(); }
        return result;
    } });
    assert.equal(await flaky.importCard(await flaky.extractLibrary(), other), '沈遥.png');
    // 在酒馆里收藏并原样保存只会补默认字段，仍是同一张卡。
    const merge = async extensions => assert.ok((await fetch(base + '/api/characters/merge-attributes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ avatar: '沈遥.png', fav: extensions.fav, data: { extensions } }),
    })).ok);
    await merge({ fav: true, talkativeness: 0.5, world: '', depth_prompt: { prompt: '', depth: 4, role: 'system' } });
    const { read } = await import('../src/character-card-parser.js');
    const favorite = JSON.parse(read(await readFile(join(directories.characters, '沈遥.png'))));
    assert.equal(favorite.fav, true);
    assert.equal(favorite.data.extensions.fav, true);
    assert.equal(await actions.importCard(await actions.extractLibrary(), other), '沈遥.png');
    await merge({ world: '雾港-设定' });
    await assert.rejects(actions.importCard(await actions.extractLibrary(), other), /同名/);

    // 描述相同但内嵌世界书的旧卡，经真实导入后也不能认领。
    const third = cardFile(person('旧灯', '', '旧灯'));
    const old = structuredClone(third);
    old.data.character_book = { name: '旧设定', entries: [] };
    const body = new FormData();
    body.set('avatar', new File([JSON.stringify(old)], '旧灯.json'));
    body.set('file_type', 'json');
    await apiFetch(importUrl, { body, omitContentType: true });
    const saved = await readFile(join(directories.characters, '旧灯.png'));
    await assert.rejects(actions.importCard(await actions.extractLibrary(), third), /同名/);
    assert.deepEqual(await readFile(join(directories.characters, '旧灯.png')), saved);
    assert.deepEqual((await readdir(directories.characters)).sort(), ['林舟.png', '沈遥.png', '旧灯.png'].sort());
    assert.deepEqual(await readdir(directories.uploads), []);
});
