import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createWritingActions, newWork } from '../public/modern/actions/writing.js';
import { editTimeline, keepLegacyExtensions } from '../public/modern/actions/writing-timeline.js';
import * as contract from '../public/shared/conversation/writing-voice.js';
import { write as writeCard } from '../src/character-card-parser.js';
import { createConversationServices } from '../src/conversation/composition/index.js';
import { exportWriting, importWriting } from '../src/conversation/workspace/bundle.js';
import { rebindWriting } from '../src/conversation/workspace/rebind.js';
import { checkWriting } from '../src/conversation/workspace/validation.js';
import encodePng from '../src/png/encode.js';

const { countVoiceChars, isEmptyVoice, isLegacyChapterTitle, isLegacyThread, isLegacyVoice, portableVoice,
    validChapterTitle, validThread, validVoice, voiceError } = contract;
const at = '2026-01-01T00:00:00Z';
const LIMIT = 16 * 1024 * 1024;
const members = new Set(['a', 'b']);
const cast = [...members].map(id => ({ id }));
const voiceOf = (patch = {}) => ({ anchor: { text: '雾先到，人后到。', public: false }, quirks: [{ actorId: 'a', text: '句尾爱带「罢」。' }], allow: ['罢了'], ...patch });
const anchorOf = text => voiceOf({ anchor: { text, public: true } });
const quirkOf = text => voiceOf({ quirks: [{ actorId: 'a', text }] });
const factOf = (patch = {}) => ({ id: 'f', kind: 'canon', text: '密信', source: '', quote: '', url: '', at, fromSceneId: '', visibleTo: null, overrides: '', ...patch });
const researchOf = (...facts) => ({ strict: false, publicBrief: '', aliases: [], facts });
const lineOf = (patch = {}) => ({
    kind: 'short', brief: '', activeSceneId: 's3',
    scenes: ['s1', 's2', 's3'].map(id => ({ id, title: id, text: '正文' })), ...patch,
});
const writingOf = (patch = {}) => ({ version: 1, sources: { characterIds: [], worldbookIds: [] }, ...lineOf(patch) });
const open = { state: 'open', resolvedSceneId: '' };
const resolved = resolvedSceneId => ({ state: 'resolved', resolvedSceneId });
const rejects = (field, writing, options = {}) => assert.throws(() => checkWriting(writing, { characters: cast, ...options }),
    error => error.status === 422 && error.details.fields.includes(field), field);
const accepts = (writing, options = {}) => assert.doesNotThrow(() => checkWriting(writing, { characters: cast, ...options }));
const dangerous = ['__proto__', 'prototype', 'constructor'];
const poison = (value, key) => Object.defineProperty({ ...value }, key, { value: {}, enumerable: true, configurable: true, writable: true });

test('契约常量固定，码点计数拒绝残缺代理对和非字符串', () => {
    const { VOICE_ANCHOR_MAX_CHARS, VOICE_QUIRK_MAX_CHARS, VOICE_QUIRKS_MAX_INJECT_CHARS, VOICE_ALLOW_MAX_ITEMS, VOICE_ALLOW_ITEM_MAX_CHARS, CHAPTER_TITLE_MAX_CHARS, THREAD_STATES } = contract;
    assert.deepEqual([VOICE_ANCHOR_MAX_CHARS, VOICE_QUIRK_MAX_CHARS, VOICE_QUIRKS_MAX_INJECT_CHARS, VOICE_ALLOW_MAX_ITEMS, VOICE_ALLOW_ITEM_MAX_CHARS, CHAPTER_TITLE_MAX_CHARS],
        [1200, 400, 2400, 64, 128, 128]);
    assert.deepEqual(THREAD_STATES, ['open', 'resolved', 'abandoned']);
    assert.ok(Object.isFrozen(THREAD_STATES));
    assert.equal(countVoiceChars('雾🌫𠮷a'), 4);
    assert.equal(countVoiceChars(''), 0);
    for (const value of [undefined, null, 3, ['a'], '\ud83c', '\udf2b\ud83c']) assert.equal(countVoiceChars(value), Infinity);
});

test('voice 接受封闭结构及各项上限，超一即拒绝', () => {
    for (const char of ['a', '雾', '🌫']) {
        for (const [limit, build] of [[1200, anchorOf], [400, quirkOf], [128, text => voiceOf({ allow: [text] })]]) {
            assert.equal(voiceError(build(char.repeat(limit)), members), '');
            assert.match(voiceError(build(char.repeat(limit + 1)), members), /[\u4e00-\u9fff]/);
            accepts(writingOf({ voice: build(char.repeat(limit)) }));
            rejects('writing.voice', writingOf({ voice: build(char.repeat(limit + 1)) }));
        }
    }
    const words = count => voiceOf({ allow: Array.from({ length: count }, (_, i) => '词' + i) });
    assert.ok(validVoice(words(64), members));
    assert.ok(!validVoice(words(65), members));
    assert.ok(validVoice(anchorOf('一\r\n二\t三'), members));
    const many = count => voiceOf({ quirks: Array.from({ length: count }, (_, i) => ({ actorId: 'x' + i, text: '哼' })) });
    assert.ok(validVoice(many(32)));
    assert.ok(!validVoice(many(33)));
});

test('voice 拒绝重复、未知角色、控制字符、多余键和危险键', () => {
    const quirk = { actorId: 'a', text: '哼' };
    const bad = [
        null, [], 'voice', {}, voiceOf({ extra: 1 }), { anchor: voiceOf().anchor, quirks: [] },
        voiceOf({ anchor: { text: '' } }), voiceOf({ anchor: { text: '', public: 1 } }), voiceOf({ anchor: { text: '', public: true, by: 'x' } }),
        anchorOf(1), anchorOf('\0'), anchorOf('\x0b'), anchorOf('\x7f'), anchorOf('\ud83c'),
        voiceOf({ quirks: {} }), voiceOf({ quirks: [quirk, { ...quirk, text: '另一条' }] }), voiceOf({ quirks: [{ ...quirk, connectionId: 'x' }] }),
        voiceOf({ quirks: [{ ...quirk, actorId: 'stranger' }] }), voiceOf({ quirks: [{ ...quirk, actorId: '' }] }),
        quirkOf(''), quirkOf(' \n'), quirkOf('\x1f'), voiceOf({ allow: ['罢了', '罢了'] }),
        ...['', '  ', 1, 'a\nb', 'a\rb', 'a\u2028b', 'a\u2029b', 'a\tb', '\x7f'].map(item => voiceOf({ allow: [item] })),
        voiceOf({ allow: Array(1) }), Object.assign(Object.create({ inherited: true }), voiceOf()),
    ];
    for (const voice of bad) {
        assert.ok(!validVoice(voice, members), JSON.stringify(voice));
        rejects('writing.voice', writingOf({ voice }));
    }
    for (const id of dangerous) assert.ok(!validVoice(voiceOf({ quirks: [{ actorId: id, text: '哼' }] })));
    for (const key of dangerous) {
        for (const voice of [poison(voiceOf(), key), voiceOf({ anchor: poison(voiceOf().anchor, key) }), voiceOf({ quirks: [poison(quirk, key)] })]) {
            assert.ok(!validVoice(voice, members));
            assert.throws(() => checkWriting(writingOf({ voice }), { characters: cast }), { status: 422 });
        }
    }
});

test('voice 只属于整部作品，新建接口、分支和检查点都不接受', () => {
    const create = lineOf();
    accepts(create, { creating: true });
    rejects('writing', { ...create, voice: voiceOf() }, { creating: true });
    rejects('writing.scenes', { ...create, scenes: [{ ...create.scenes[0], chapterTitle: '一' }], activeSceneId: 's1' }, { creating: true });
    const timeline = patch => ({ id: 'main', name: '主线', branches: [], checkpoints: [], ...patch });
    const data = { ...lineOf(), voice: voiceOf() };
    rejects('writing.timeline.data', writingOf({ timeline: timeline({ branches: [{ id: 'b', name: '支线', at, data }] }) }));
    rejects('writing.timeline.data', writingOf({ timeline: timeline({ checkpoints: [{ id: 'c', name: '存档', at, branchId: 'main', data }] }) }));
});

test('空文风与可移植投影', () => {
    const empty = { anchor: { text: ' \n', public: true }, quirks: [], allow: [] };
    assert.ok(isEmptyVoice(empty));
    for (const patch of [{ anchor: { text: '雾', public: false } }, { quirks: voiceOf().quirks }, { allow: ['罢'] }]) assert.ok(!isEmptyVoice({ ...empty, ...patch }));
    const source = voiceOf();
    const dirty = { ...source, tiers: 1, anchor: { ...source.anchor, connectionId: 'x' }, quirks: source.quirks.map(item => ({ ...item, connectionId: 'x' })) };
    const copy = portableVoice(dirty);
    assert.deepEqual(copy, source);
    copy.quirks[0].text = copy.allow[0] = '改';
    assert.deepEqual(portableVoice(dirty), source);
});

test('thread 的回收场景必须在同一条线上且不早于起效场景', () => {
    const sceneOrder = new Map([['s1', 0], ['s2', 1], ['s3', 2]]);
    const cases = [
        [open, 's2', true], [{ ...open, state: 'abandoned' }, 's2', true],
        [resolved('s2'), 's2', true], [resolved('s3'), 's2', true], [resolved('s1'), '', true],
        [resolved('s1'), 's2', false], [resolved('gone'), '', false], [resolved(''), '', false], [resolved(1), '', false],
        [{ ...open, resolvedSceneId: 's2' }, '', false], [{ state: 'abandoned', resolvedSceneId: 's2' }, '', false],
        [{ ...open, note: '' }, '', false], [{ state: 'open' }, '', false], [{ state: 'done', resolvedSceneId: '' }, '', false], [null, '', false],
        ...dangerous.map(key => [poison(open, key), '', false]),
    ];
    for (const [thread, fromSceneId, ok] of cases) {
        assert.equal(validThread(thread, { sceneOrder, fromSceneId }), ok, JSON.stringify(thread));
        const writing = writingOf({ research: researchOf(factOf({ fromSceneId, thread })) });
        if (ok) accepts(writing);
        else assert.throws(() => checkWriting(writing), { status: 422 });
    }
    // 支线里的场景不能用来回收当前线的伏笔，支线自身按自己的顺序核对。
    const data = lineOf({ scenes: [{ id: 'side', title: '', text: '' }], activeSceneId: 'side' });
    const branched = (main, side) => writingOf({ research: researchOf(factOf({ thread: main })), timeline: { id: 'main', name: '主线', checkpoints: [],
        branches: [{ id: 'b', name: '支线', at, data: { ...data, research: researchOf(factOf({ thread: side })) } }] } });
    accepts(branched(resolved('s1'), resolved('side')));
    rejects('writing.research.facts.thread', branched(resolved('side'), open));
    rejects('writing.research.facts.thread', branched(open, resolved('s1')));
});

test('chapterTitle 为不超过 128 字的单行文字', () => {
    const withTitle = chapterTitle => writingOf({ scenes: [{ id: 's', title: '', text: '', chapterTitle }], activeSceneId: 's' });
    for (const value of ['', '第一章 雾', '雾'.repeat(128), '🌫'.repeat(128)]) {
        assert.ok(validChapterTitle(value));
        accepts(withTitle(value));
    }
    for (const value of [null, 1, 'a\nb', 'a\rb', 'a\u2028b', 'a\u2029b', '\0', '\x1f', '\x7f', '\ud83c', '雾'.repeat(129), '🌫'.repeat(129)]) {
        assert.ok(!validChapterTitle(value));
        rejects('writing.scenes.chapterTitle', withTitle(value));
    }
});

test('旧扩展仅在原样保存时放行，改动、新增和可移植路径一律严格校验', () => {
    assert.deepEqual([isLegacyVoice, isLegacyThread, isLegacyChapterTitle].map(check => check(undefined)), [false, false, false]);
    assert.deepEqual([isLegacyVoice(voiceOf()), isLegacyThread(open), isLegacyChapterTitle('第一章')], [false, false, false]);
    const cases = [
        ['writing.voice', value => writingOf({ voice: value })],
        ['writing.research.facts.thread', value => writingOf({ research: researchOf(factOf({ thread: value })) })],
        ['writing.scenes.chapterTitle', value => writingOf({ scenes: [{ id: 's', title: '', text: '', chapterTitle: value }], activeSceneId: 's' })],
    ];
    for (const [field, build] of cases) {
        for (const opaque of [null, { tone: ['冷'] }, ['旧']]) {
            const previous = build(opaque);
            assert.ok([isLegacyVoice, isLegacyThread, isLegacyChapterTitle].every(check => check(opaque)));
            accepts({ ...build(structuredClone(opaque)), brief: '改了梗概' }, { previous });
            rejects(field, build({ tone: ['热'] }), { previous });
            rejects(field, build(opaque), { previous: writingOf() });
            rejects(field, build(opaque));
            rejects(field, build(opaque), { previous, portable: true });
        }
    }
    // 已有分线的作品，以及建检查点、开支线和切换后，旧扩展仍算原样。
    let writing = writingOf({ research: researchOf(factOf({ thread: { note: '旧', state: 'resolved' } })) });
    writing.scenes[0].chapterTitle = { vol: 1 };
    for (const edit of [{ action: 'checkpoint', id: 'c', name: '存档', at }, { action: 'fork', id: 'b', name: '支线', at }, { action: 'switch', selected: 'main', at }]) {
        const next = editTimeline(writing, edit);
        accepts(next, { previous: writing });
        writing = next;
    }
    accepts({ ...writing, brief: '再改' }, { previous: writing });
    const changed = structuredClone(writing);
    changed.timeline.branches[0].data.scenes[0].chapterTitle.vol = 2;
    rejects('writing.scenes.chapterTitle', changed, { previous: writing });
});

test('keepLegacyExtensions 不复活已删除的 voice，普通旧扩展照旧补齐', () => {
    const local = writingOf();
    keepLegacyExtensions(local, { ...writingOf(), voice: voiceOf(), glossary: ['海雾'] });
    assert.equal(Object.hasOwn(local, 'voice'), false);
    assert.deepEqual(local.glossary, ['海雾']);
});

test('分支截断回收场景时只重开新线上的伏笔', () => {
    const facts = [factOf({ id: 'cut', visibleTo: ['a'], thread: resolved('s3') }), factOf({ id: 'kept', thread: resolved('s2') }),
        factOf({ id: 'gone', fromSceneId: 's3', thread: resolved('s3') }), factOf({ id: 'dropped', thread: { ...open, state: 'abandoned' } }),
        factOf({ id: 'legacy' }), factOf({ id: 'opaque', thread: { state: 'resolved', resolvedSceneId: 's3', note: '旧' } })];
    const writing = writingOf({ activeSceneId: 's2', voice: voiceOf(), research: researchOf(...facts) });
    writing.scenes[0].chapterTitle = '第一章';
    const before = structuredClone(writing);
    const fork = editTimeline(writing, { action: 'fork', id: 'b', name: '支线', at });
    assert.deepEqual(writing, before);
    assert.deepEqual(fork.timeline.branches[0].data.research, before.research);
    assert.equal(Object.hasOwn(fork.timeline.branches[0].data, 'voice'), false);
    assert.deepEqual(fork.voice, before.voice);
    assert.equal(fork.scenes[0].chapterTitle, '第一章');
    const forked = Object.fromEntries(fork.research.facts.map(item => [item.id, item]));
    assert.deepEqual(Object.keys(forked), ['cut', 'kept', 'dropped', 'legacy', 'opaque']);
    assert.deepEqual(forked.cut, { ...facts[0], thread: open });
    assert.deepEqual(forked.kept, facts[1]);
    assert.deepEqual(forked.dropped, facts[3]);
    assert.equal(Object.hasOwn(forked.legacy, 'thread'), false);
    assert.deepEqual(forked.opaque, facts[5]);
    accepts(fork, { previous: before });
});

test('轻快照只在副本中去掉版本，新旧检查点都能恢复', () => {
    const versions = [{ id: 'v', at, label: '初稿', text: '旧文' }];
    const writing = writingOf();
    writing.scenes[0].versions = versions;
    const before = structuredClone(writing);
    let next = editTimeline(writing, { action: 'checkpoint', id: 'full', name: '完整', at });
    next = editTimeline(next, { action: 'checkpoint', id: 'light', name: '轻', at, light: true });
    assert.deepEqual(writing, before);
    assert.deepEqual(next.scenes, before.scenes);
    const [full, light] = next.timeline.checkpoints.map(item => item.data);
    assert.deepEqual(full.scenes, before.scenes);
    assert.ok(light.scenes.every(scene => !Object.hasOwn(scene, 'versions')));
    assert.deepEqual(light.scenes.map(scene => scene.text), before.scenes.map(scene => scene.text));
    for (const [selected, data] of [['full', full], ['light', light]]) {
        const restored = editTimeline(next, { action: 'restore', selected, id: 'copy', name: '恢复', at });
        assert.deepEqual(restored.scenes, data.scenes);
        assert.deepEqual(restored.timeline.branches[0].data.scenes, before.scenes);
        accepts(restored);
    }
});

test('12 条线和 24 个检查点封顶，16 MiB 按 UTF-8 精确到字节，失败不动原稿', () => {
    let full = writingOf();
    for (let i = 0; i < 24; i++) full = editTimeline(full, { action: 'checkpoint', id: 'p' + i, name: '存档', at, light: i % 2 === 0 });
    for (let i = 0; i < 11; i++) full = editTimeline(full, { action: 'fork', id: 'b' + i, name: '支线', at });
    accepts(full);
    const intact = structuredClone(full);
    assert.throws(() => editTimeline(full, { action: 'checkpoint', id: 'x', name: 'x', at, light: true }), /24/);
    assert.throws(() => editTimeline(full, { action: 'fork', id: 'x', name: 'x', at }), /12/);
    assert.deepEqual(full, intact);

    const bytes = value => Buffer.byteLength(JSON.stringify(value));
    const writing = writingOf({ pad: '' });
    writing.scenes[0].text = '雾'.repeat(2000000);
    writing.scenes[0].versions = [{ id: 'v', at, label: '初稿', text: '雾'.repeat(900000) }];
    const checkpoint = { action: 'checkpoint', id: 'c', name: '存档', at, light: true };
    const restore = { action: 'restore', selected: 'c', id: 'r', name: '恢复', at };
    const small = structuredClone(writing);
    small.scenes[0].text = '雾'.repeat(1000000);
    for (const [base, edit] of [[writing, checkpoint], [editTimeline(small, checkpoint), restore]]) {
        const spare = LIMIT - bytes(editTimeline(base, edit));
        base.pad = 'x'.repeat(spare);
        assert.equal(bytes(editTimeline(base, edit)), LIMIT);
        base.pad += 'x';
        const before = structuredClone(base);
        assert.throws(() => editTimeline(base, edit), /16 MiB/);
        assert.deepEqual(base, before);
    }
    assert.throws(() => editTimeline(writing, { ...checkpoint, light: false }), /16 MiB/);
});

const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
const png = Buffer.from(encodePng([
    { name: 'IHDR', data: header },
    { name: 'IDAT', data: deflateSync(Buffer.from([0, 0, 0, 0, 255])) },
    { name: 'IEND', data: Buffer.alloc(0) },
]));

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'writing-wave4-'));
    let services;
    t.after(async () => {
        try { await services?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    });
    const directories = { root, characters: join(root, 'characters'), worlds: join(root, 'worlds') };
    await Promise.all([mkdir(directories.characters), mkdir(directories.worlds)]);
    services = createConversationServices({ directory: join(root, 'conversation-v1'), fetch: () => assert.fail('Unexpected provider call') });
    const { store } = services;
    const card = (id, description) => writeFile(join(directories.characters, id),
        writeCard(png, JSON.stringify({ spec: 'chara_card_v2', data: { name: '同名', description } })));
    // 两名角色同名，只能按资源标识区分。
    const create = (patch = () => ({})) => {
        const actors = ['甲', '乙'].map(description => store.createResource({ kind: 'character', name: '同名', data: { description, personality: '', scenario: '' } }).id);
        const group = store.createResource({ kind: 'group', name: '组', data: { members: actors } }).id;
        const writing = writingOf({ sources: { characterIds: ['a.png', 'b.png'], worldbookIds: [] }, ...patch(actors) });
        const { id } = store.createConversation({ title: '雾港', settings: { writing, characterId: actors[0], groupId: group, worldbookIds: [], tools: [] } });
        return { id, actors, group };
    };
    const save = (id, expectedContentRevision, writing) => store.command(id, { schemaVersion: 1, type: 'conversation.configure', expectedContentRevision, settings: { writing } });
    const read = id => store.getConversation(id).settings.writing;
    const rebind = (body, extra) => rebindWriting(services, directories, { schemaVersion: 1, worldbookIds: [], ...body, ...extra });
    return { store, directories, card, create, save, read, rebind };
}

function keysOf(value, seen = new Set()) {
    if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
            if (!Array.isArray(value)) seen.add(key);
            keysOf(item, seen);
        }
    }
    return seen;
}

test('作品包完整往返三个新字段并换绑角色，不带出任何连接信息', async t => {
    const { store, create, read } = await fixture(t);
    const sentinel = 'credential-sentinel';
    const connection = store.createResource({ kind: 'connection', name: '本地', data: { provider: 'openai', executor: 'pi', type: 'chat', model: 'fixture',
        baseUrl: 'http://127.0.0.1:9/v1', apiKey: sentinel, contextWindow: 8192, inputLimit: 8192, outputLimit: 512, maxOutputTokens: 512, workingBudget: 4096 } }).id;
    const { id, actors } = create(([a, b]) => {
        const data = lineOf({ research: researchOf(factOf({ thread: resolved('s2'), visibleTo: [b] }), factOf({ id: 'plain' })) });
        data.scenes[0].chapterTitle = '第一章';
        data.scenes[1].versions = [{ id: 'v', at, label: '初稿', text: '旧' }];
        data.review = { checks: ['canon'], instructions: '', maxRounds: 1, polish: false, models: { review: connection, revise: '', polish: '' },
            reviewers: [{ name: '审稿', when: 'always', checks: ['style'], instructions: '', connectionId: connection }] };
        return { ...structuredClone(data), voice: voiceOf({ quirks: [{ actorId: b, text: '乙癖' }, { actorId: a, text: '甲癖' }] }),
            tiers: { assistantConnectionId: connection, overrides: {} },
            workflow: { skills: [], steps: [{ id: 'step', kind: 'review', enabled: true, instructions: '', connectionId: connection }] },
            timeline: { id: 'main', name: '主线', branches: [{ id: 'b', name: '支线', at, data }], checkpoints: [{ id: 'c', branchId: 'b', name: '存档', at, data }] } };
    });
    const source = read(id);
    const bundle = JSON.parse(JSON.stringify(exportWriting(store, { conversationId: id, expectedContentRevision: 0 })));
    const keys = keysOf(bundle);
    for (const key of ['connectionId', 'tiers', 'models', 'apiKey', 'assistantConnectionId']) assert.equal(keys.has(key), false, key);
    assert.ok(![sentinel, connection].some(value => JSON.stringify(bundle).includes(value)));
    assert.deepEqual(bundle.writing.voice, source.voice);

    const before = store.exportData();
    const preview = importWriting(store, { bundle, preview: true });
    assert.ok(preview.notices.includes('含作品文风样段或角色语癖指令，请阅读并确认可信后再导入。'));
    assert.deepEqual(store.exportData(), before);
    const { conversation } = importWriting(store, { bundle });
    const saved = store.getConversation(conversation.id).settings;
    const [a, b] = store.getResource(saved.groupId).data.members;
    assert.ok(!actors.includes(a) && !actors.includes(b));
    assert.deepEqual(saved.writing.voice, { ...source.voice, quirks: [{ actorId: b, text: '乙癖' }, { actorId: a, text: '甲癖' }] });
    for (const line of [saved.writing, saved.writing.timeline.branches[0].data, saved.writing.timeline.checkpoints[0].data]) {
        assert.deepEqual(line.research.facts, [factOf({ thread: resolved('s2'), visibleTo: [b] }), factOf({ id: 'plain' })]);
        assert.deepEqual(line.scenes, source.scenes);
        assert.equal(Object.hasOwn(line.scenes[1], 'chapterTitle'), false);
    }

    const tamper = change => {
        const copy = structuredClone(bundle);
        change(copy.writing);
        assert.throws(() => importWriting(store, { bundle: copy, preview: true }), { status: 422 });
        assert.throws(() => importWriting(store, { bundle: copy }), { status: 422 });
    };
    const stored = store.exportData();
    for (const change of [
        writing => { writing.voice.quirks[0].actorId = 'missing'; },
        writing => { writing.voice.quirks[0].connectionId = 'x'; },
        writing => { writing.voice.anchor.extra = 'x'; },
        writing => { writing.voice = { tone: '旧' }; },
        writing => { writing.timeline.branches[0].data.voice = writing.voice; },
        writing => { writing.timeline.checkpoints[0].data.voice = writing.voice; },
        writing => { writing.research.facts[0].thread.extra = 'x'; },
        writing => { writing.research.facts[0].thread = null; },
        writing => { writing.timeline.branches[0].data.research.facts[0].thread.resolvedSceneId = 'missing'; },
        writing => { writing.scenes[0].chapterTitle = 'a\nb'; },
    ]) tamper(change);
    assert.deepEqual(store.exportData(), stored);
});

test('旧作品导出导入不生成新字段，也不提示文风指令', async t => {
    const { store, create, read } = await fixture(t);
    const { id } = create(() => ({ research: researchOf(factOf()) }));
    const bundle = exportWriting(store, { conversationId: id, expectedContentRevision: 0 });
    const { conversation, notices } = importWriting(store, { bundle });
    for (const value of [bundle, read(conversation.id)]) {
        const keys = keysOf(value);
        for (const key of ['voice', 'thread', 'chapterTitle']) assert.equal(keys.has(key), false, key);
    }
    assert.doesNotMatch(notices.join(''), /文风/);
});

test('换绑按资源标识迁移语癖，移除角色先提示再只删对应一条', async t => {
    const { create, card, read, rebind, store } = await fixture(t);
    await Promise.all([card('a.png', '新甲'), card('b.png', '新乙')]);
    const { id, actors: [a, b] } = create(([a, b]) => ({ voice: voiceOf({ quirks: [{ actorId: b, text: '乙癖' }, { actorId: a, text: '甲癖' }] }) }));
    const request = { conversationId: id, contentRevision: 0, characterIds: ['b.png', 'a.png'] };
    const preview = await rebind(request, { preview: true });
    assert.doesNotMatch(preview.notices.join(''), /语癖/);
    assert.deepEqual(read(id).voice.quirks.map(item => item.actorId), [b, a]);
    await rebind(request, { preview: false, token: preview.token });
    const [nextB, nextA] = store.getResource(store.getConversation(id).settings.groupId).data.members;
    assert.ok(![a, b].includes(nextA) && ![a, b].includes(nextB));
    assert.deepEqual(read(id).voice, voiceOf({ quirks: [{ actorId: nextB, text: '乙癖' }, { actorId: nextA, text: '甲癖' }] }));

    const removal = { ...request, contentRevision: 1, characterIds: ['b.png'] };
    const notice = '移除角色会删除作品文风设置中的 1 条对应角色语癖。';
    const removing = await rebind(removal, { preview: true });
    assert.ok(removing.notices.includes(notice));
    assert.equal(read(id).voice.quirks.length, 2);
    const done = await rebind(removal, { preview: false, token: removing.token });
    assert.ok(done.notices.includes(notice));
    assert.deepEqual(read(id).voice, voiceOf({ quirks: [{ actorId: nextB, text: '乙癖' }] }));
});

test('角色顺序不可靠时不按名称或位置猜测语癖归属', async t => {
    const { store, create, card, read, rebind } = await fixture(t);
    await Promise.all([card('a.png', '甲'), card('b.png', '乙')]);
    const { id, actors: [a, b], group } = create(([a]) => ({ voice: voiceOf({ quirks: [{ actorId: a, text: '甲癖' }] }) }));
    store.updateResource(group, { expectedRevision: 1, data: { members: [b, a] } });
    const request = { conversationId: id, contentRevision: store.getConversation(id).conversation.contentRevision, characterIds: ['a.png', 'b.png'] };
    const preview = await rebind(request, { preview: true });
    assert.match(preview.notices.join(''), /无法核实.*1 条对应角色语癖/s);
    await rebind(request, { preview: false, token: preview.token });
    assert.deepEqual(read(id).voice.quirks, []);
});

test('换绑原样保留旧 voice 扩展', async t => {
    const { store, create, card, directories } = await fixture(t);
    await Promise.all([card('a.png', '新甲'), card('b.png', '新乙')]);
    const { id, actors: [a] } = create();
    // 新接口不会写入这种值，只能模拟历史数据。
    const opaque = { quirks: [{ actorId: a }], tone: '冷' };
    const writing = { ...store.getConversation(id).settings.writing, voice: opaque };
    const services = { store: { ...store,
        getWritingBinding: (...args) => ({ ...store.getWritingBinding(...args), writing: structuredClone(writing) }) }, capabilities: () => assert.fail() };
    const preview = await rebindWriting(services, directories, { schemaVersion: 1, conversationId: id, contentRevision: 0, characterIds: ['b.png'], worldbookIds: [], preview: true });
    assert.doesNotMatch(preview.notices.join(''), /语癖/);
    let bound;
    services.store.rebindWriting = (cid, revision, refs, build) => {
        let index = 0;
        bound = build(() => ({ id: 'new-' + index++ })).writing;
        return { id: cid };
    };
    await rebindWriting(services, directories, { schemaVersion: 1, conversationId: id, contentRevision: 0, characterIds: ['b.png'], worldbookIds: [], preview: false, token: preview.token });
    assert.deepEqual(bound.voice, opaque);
    accepts(bound, { previous: writing });
});

const mutations = {
    voice: (writing, value, [a]) => { writing.voice = voiceOf({ quirks: [{ actorId: a, text: value }] }); },
    thread: (writing, value) => { writing.research = researchOf(factOf({ thread: value === '甲' ? open : resolved('s2') })); },
    chapterTitle: (writing, value) => { writing.scenes[0].chapterTitle = value; },
};

for (const [name, mutate] of Object.entries(mutations)) {
    test(`${name} 并发保存返回 409，另一页的修改不被覆盖`, async t => {
        const { store, create, save, read } = await fixture(t);
        const { id, actors } = create();
        const edited = value => {
            const writing = structuredClone(read(id));
            mutate(writing, value, actors);
            return writing;
        };
        const posts = [];
        const actions = createWritingActions({ apiFetch: async (url, { method, body }) => {
            if (method === 'GET') return store.getConversation(id);
            posts.push(body.expectedContentRevision);
            try { return store.command(id, structuredClone(body)); } catch (error) {
                throw Object.assign(new Error(error.message), { status: error.status, body: JSON.stringify({ error: { code: error.code } }) });
            }
        } });
        const draft = await actions.open(id);
        const baselines = new Set([draft.baseline]);
        const mine = edited('乙');
        save(id, 0, edited('甲'));
        const winner = read(id);
        baselines.add((await actions.open(id)).baseline);
        assert.throws(() => save(id, 0, mine), { status: 409, code: 'revision-conflict' });
        // 前端只在作品基线未变时自动重试，这里必须交还作者处理。
        await assert.rejects(actions.save({ ...draft, writing: mine }), { status: 409 });
        assert.deepEqual(posts, [0]);
        assert.deepEqual(read(id), winner);
        save(id, 1, mine);
        baselines.add((await actions.open(id)).baseline);
        assert.equal(baselines.size, 3);
        const invalid = structuredClone(mine);
        mutate(invalid, '\0', actors);
        if (name === 'thread') invalid.research.facts[0].thread = resolved('missing');
        assert.throws(() => save(id, 2, invalid), { status: 422 });
        assert.deepEqual(read(id), mine);
    });
}

test('旧作品普通保存不生成新字段', async t => {
    const { create, save, read } = await fixture(t);
    const { id } = create(() => ({ research: researchOf(factOf()) }));
    const writing = { ...newWork().writing, ...read(id), brief: '只改梗概' };
    save(id, 0, writing);
    assert.deepEqual(read(id), writing);
    const keys = keysOf(read(id));
    for (const key of ['voice', 'thread', 'chapterTitle']) assert.equal(keys.has(key), false, key);
});

test('preview and import reject unknown projection actors on every timeline line', async t => {
    const { store, create } = await fixture(t);
    const { id } = create(() => ({
        timeline: { id: 'main', name: '主线', branches: [{ id: 'b', name: '支线', at, data: lineOf() }],
            checkpoints: [{ id: 'c', branchId: 'main', name: '存档', at, data: lineOf() }] },
    }));
    for (const slot of ['active', 'branches', 'checkpoints']) {
        const bundle = exportWriting(store, { conversationId: id, expectedContentRevision: 0 });
        const line = slot === 'active' ? bundle.writing : bundle.writing.timeline[slot][0].data;
        line.scenes[0].publicProjections = [{ actorId: 'gone', text: 'secret', publicText: 'safe' }];
        for (const preview of [true, false]) {
            assert.throws(() => importWriting(store, { bundle, preview }),
                error => error.status === 422 && error.details.fields.includes('writing.scenes.publicProjections.actorId'));
        }
    }
});

test('reordered group export cannot transfer B permissions or quirks to A after import and rebind', async t => {
    const { store, create, card, read, rebind } = await fixture(t);
    await Promise.all([card('a.png', '甲'), card('b.png', '乙')]);
    const { id, group, actors: [a, b] } = create(([, actorId]) => ({
        voice: voiceOf({ quirks: [{ actorId, text: '乙癖' }] }),
        research: researchOf(factOf({ visibleTo: [actorId] })),
    }));
    const bundleOf = () => exportWriting(store, { conversationId: id, expectedContentRevision: store.getConversation(id).conversation.contentRevision });
    assert.deepEqual(bundleOf().writing.sources.characterIds, ['a.png', 'b.png']);
    store.updateResource(group, { expectedRevision: 1, data: { members: [b, a] } });
    const bundle = bundleOf();
    assert.deepEqual(bundle.characters.map(item => item.id), [b, a]);
    assert.deepEqual(bundle.writing.sources.characterIds, []);
    assert.deepEqual(read(id).sources.characterIds, ['a.png', 'b.png']);
    const { conversationId } = importWriting(store, { bundle });
    const request = { conversationId, contentRevision: 0, characterIds: ['a.png', 'b.png'] };
    const preview = await rebind(request, { preview: true });
    assert.match(preview.notices.join(''), /无法核实/);
    await rebind(request, { preview: false, token: preview.token });
    assert.deepEqual(read(conversationId).voice.quirks, []);
    assert.deepEqual(read(conversationId).research.facts[0].visibleTo, []);
});

test('opaque extensions follow line identity on switch, fork and checkpoint restore', () => {
    const previous = writingOf({ research: researchOf(factOf()) });
    const branch = lineOf({ research: researchOf(factOf({ thread: { note: '旧' } })) });
    branch.scenes[0].chapterTitle = { vol: 2 };
    previous.timeline = { id: 'main', name: '主线', branches: [{ id: 'b', name: '支线', at, data: branch }], checkpoints: [] };
    const changed = structuredClone(previous);
    changed.scenes[0].chapterTitle = branch.scenes[0].chapterTitle;
    rejects('writing.scenes.chapterTitle', changed, { previous });
    delete changed.scenes[0].chapterTitle;
    changed.research.facts[0].thread = branch.research.facts[0].thread;
    rejects('writing.research.facts.thread', changed, { previous });
    const switched = editTimeline(previous, { action: 'switch', selected: 'b', at });
    accepts(switched, { previous });
    accepts(editTimeline(switched, { action: 'fork', id: 'f', name: '新线', at }), { previous: switched });
    const saved = editTimeline(switched, { action: 'checkpoint', id: 'c', name: '存档', at });
    accepts(saved, { previous: switched });
    delete saved.scenes[0].chapterTitle;
    delete saved.research.facts[0].thread;
    accepts(editTimeline(saved, { action: 'restore', selected: 'c', id: 'r', name: '恢复', at }), { previous: saved });
});
