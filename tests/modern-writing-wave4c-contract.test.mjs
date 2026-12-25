import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createWritingActions, newWork } from '../public/modern/actions/writing.js';
import { newReviewSettings, readJson, runReview } from '../public/modern/actions/writing-review.js';
import { createWritingTask } from '../public/modern/actions/writing-task.js';
import { editTimeline, keepLegacyExtensions } from '../public/modern/actions/writing-timeline.js';
import { SCHEMA_VERSION, validateTurnRequest, validateWritingTask, WRITING_TASK_KINDS } from '../public/shared/conversation/schemas/index.js';
import {
    DEFAULT_TASTE_PROFILE,
    isLegacyTaste,
    portableTaste,
    TASTE_MAX_CHARS,
    tasteError,
    validTaste,
} from '../public/shared/conversation/writing-taste.js';
import { WRITING_TASK_TIERS, WRITING_TIER_LABELS } from '../public/shared/conversation/writing-tiers.js';
import { write as writeCard } from '../src/character-card-parser.js';
import { createConversationServices } from '../src/conversation/composition/index.js';
import { prepareWritingTask } from '../src/conversation/runtime/writing.js';
import { writingContext } from '../src/conversation/runtime/writing-context.js';
import { verifyStarter } from '../src/conversation/runtime/writing-starter.js';
import { extractSingleJsonObject } from '../public/shared/conversation/writing-json.js';
import { exportWriting, importWriting } from '../src/conversation/workspace/bundle.js';
import { rebindWriting } from '../src/conversation/workspace/rebind.js';
import { checkWriting } from '../src/conversation/workspace/validation.js';
import encodePng from '../src/png/encode.js';

const at = '2026-01-01T00:00:00Z';
const EXPECTED_TASTE_SHA256 = 'fa40707bd839670ae31929b559878c171e5ea8f4e0ed69ca64fdae314578116b';
const EXPECTED_TASTE_BYTES = 2242;
const members = new Set(['a', 'b']);
const cast = [...members].map(id => ({ id }));
const dangerous = ['__proto__', 'prototype', 'constructor'];
const poison = (value, key) => Object.defineProperty({ ...value }, key, { value: {}, enumerable: true, configurable: true, writable: true });

const lineOf = (patch = {}) => ({
    kind: 'short',
    brief: '',
    activeSceneId: 's1',
    scenes: ['s1', 's2'].map(id => ({ id, title: id, text: '正文' })),
    ...patch,
});
const writingOf = (patch = {}) => ({
    version: 1,
    sources: { characterIds: [], worldbookIds: [] },
    ...lineOf(patch),
});
const tasteOf = (patch = {}) => ({
    enabled: true,
    text: '注重活人感与真实逻辑，拒绝按头系统。',
    ...patch,
});
const rejects = (field, writing, options = {}) => assert.throws(
    () => checkWriting(writing, { characters: cast, ...options }),
    error => error.status === 422 && error.details.fields.includes(field),
    field,
);
const accepts = (writing, options = {}) => assert.doesNotThrow(() => checkWriting(writing, { characters: cast, ...options }));

const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
const png = Buffer.from(encodePng([
    { name: 'IHDR', data: header },
    { name: 'IDAT', data: deflateSync(Buffer.from([0, 0, 0, 0, 255])) },
    { name: 'IEND', data: Buffer.alloc(0) },
]));

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'writing-wave4c-'));
    let services;
    t.after(async () => {
        try { await services?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    });
    const directories = { root, characters: join(root, 'characters'), worlds: join(root, 'worlds') };
    await Promise.all([mkdir(directories.characters), mkdir(directories.worlds)]);
    services = createConversationServices({ directory: join(root, 'conversation-v1'), fetch: () => assert.fail('Unexpected provider call') });
    const { store } = services;
    const card = (id, description) => writeFile(
        join(directories.characters, id),
        writeCard(png, JSON.stringify({ spec: 'chara_card_v2', data: { name: '角色', description } })),
    );
    const create = (patch = () => ({})) => {
        const actors = ['甲', '乙'].map(description =>
            store.createResource({ kind: 'character', name: '角色', data: { description, personality: '', scenario: '' } }).id);
        const group = store.createResource({ kind: 'group', name: '组', data: { members: actors } }).id;
        const writing = writingOf({ sources: { characterIds: ['a.png', 'b.png'], worldbookIds: [] }, ...patch(actors) });
        const { id } = store.createConversation({ title: '雾港', settings: { writing, characterId: actors[0], groupId: group, worldbookIds: [], tools: [] } });
        return { id, actors, group };
    };
    const save = (id, expectedContentRevision, writing) =>
        store.command(id, { schemaVersion: 1, type: 'conversation.configure', expectedContentRevision, settings: { writing } });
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

test('DEFAULT_TASTE_PROFILE 字节数、无 CR、SHA-256 与契约校验严格一致', () => {
    assert.equal(TASTE_MAX_CHARS, 4000);
    assert.equal(typeof DEFAULT_TASTE_PROFILE, 'string');
    assert.equal(Buffer.byteLength(DEFAULT_TASTE_PROFILE, 'utf8'), EXPECTED_TASTE_BYTES);
    assert.equal(DEFAULT_TASTE_PROFILE.includes('\r'), false);
    const sha256 = createHash('sha256').update(DEFAULT_TASTE_PROFILE, 'utf8').digest('hex');
    assert.equal(sha256, EXPECTED_TASTE_SHA256);
    assert.equal(tasteError({ enabled: true, text: DEFAULT_TASTE_PROFILE }), '');
    assert.equal(validTaste({ enabled: false, text: DEFAULT_TASTE_PROFILE }), true);
});

test('taste 接受封闭 2 键对象与 4000 码点上限，拒绝超限、空正文、控制字符、代理对、多余键和危险键', () => {
    for (const ch of ['a', '雾', '🌫']) {
        const ok = tasteOf({ text: ch.repeat(4000) });
        const over = tasteOf({ text: ch.repeat(4001) });
        assert.equal(tasteError(ok), '');
        assert.equal(validTaste(ok), true);
        accepts(writingOf({ taste: ok }));
        assert.match(tasteError(over), /[\u4e00-\u9fff]/);
        assert.equal(validTaste(over), false);
        rejects('writing.taste', writingOf({ taste: over }));
    }
    assert.equal(validTaste({ enabled: false, text: '一\n二\t三' }), true);
    accepts(writingOf({ taste: { enabled: false, text: '已停用但保留正文的标尺' } }));

    const invalid = [
        null, [], 'taste', {},
        { enabled: true }, { text: '仅有正文' },
        { enabled: 1, text: 'ok' }, { enabled: 'true', text: 'ok' }, { enabled: true, text: 123 },
        { enabled: true, text: '' }, { enabled: true, text: '   \n\t  ' }, { enabled: true, text: '\u200b' },
        { enabled: false, text: '' }, { enabled: false, text: '  \n' },
        tasteOf({ extra: 1 }),
        tasteOf({ text: '含\x00空字节' }),
        tasteOf({ text: '含\x08退格' }),
        tasteOf({ text: '含\x0b纵表' }),
        tasteOf({ text: '含\x0c换页' }),
        tasteOf({ text: '含\x1f控制' }),
        tasteOf({ text: '含\x7f删除' }),
        tasteOf({ text: '含\x80C1控制' }),
        tasteOf({ text: '含\x9fC1控制' }),
        tasteOf({ text: '残缺高代理\ud83c' }),
        tasteOf({ text: '倒置代理\udf2b\ud83c' }),
        Object.assign(Object.create({ inherited: true }), tasteOf()),
    ];
    for (const value of invalid) {
        assert.equal(validTaste(value), false, JSON.stringify(value));
        rejects('writing.taste', writingOf({ taste: value }));
    }
    for (const key of dangerous) {
        const poisoned = poison(tasteOf(), key);
        assert.equal(validTaste(poisoned), false);
        assert.throws(() => checkWriting(writingOf({ taste: poisoned }), { characters: cast }), { status: 422 });
    }

    const projected = portableTaste({ enabled: true, text: '口味', extra: 'drop', connectionId: 'x' });
    assert.deepEqual(projected, { enabled: true, text: '口味' });
});

test('taste 只属于作品顶层：新建接口、分支和检查点均拒绝', () => {
    const create = lineOf();
    accepts(create, { creating: true });
    rejects('writing', { ...create, taste: tasteOf() }, { creating: true });
    const timeline = patch => ({ id: 'main', name: '主线', branches: [], checkpoints: [], ...patch });
    const data = { ...lineOf(), taste: tasteOf() };
    rejects('writing.timeline.data', writingOf({ timeline: timeline({ branches: [{ id: 'b', name: '支线', at, data }] }) }));
    rejects('writing.timeline.data', writingOf({ timeline: timeline({ checkpoints: [{ id: 'c', name: '存档', at, branchId: 'main', data }] }) }));
});

test('旧版不透明 taste：原样保存放行，改动、新增或可移植导出返回 422', async t => {
    assert.equal(isLegacyTaste(undefined), false);
    assert.equal(isLegacyTaste(tasteOf()), false);
    for (const opaque of [null, { tone: ['冷'] }, ['旧'], { enabled: false, text: '' }]) {
        assert.equal(isLegacyTaste(opaque), true);
        const previous = writingOf({ taste: opaque });
        accepts({ ...writingOf({ taste: structuredClone(opaque) }), brief: '只改梗概' }, { previous });
        rejects('writing.taste', writingOf({ taste: { tone: ['热'] } }), { previous });
        rejects('writing.taste', writingOf({ taste: opaque }), { previous: writingOf() });
        rejects('writing.taste', writingOf({ taste: opaque }));
        rejects('writing.taste', writingOf({ taste: opaque }), { previous, portable: true });
    }

    // Legacy opaque taste fails portable export with HTTP 422
    const { store, create } = await fixture(t);
    const { id } = create();
    const orig = store.getConversation(id);
    const fakeStore = {
        getConversation: () => ({
            ...orig,
            settings: {
                ...orig.settings,
                writing: { ...orig.settings.writing, taste: { legacy: true } },
            },
        }),
    };
    assert.throws(
        () => exportWriting(fakeStore, { schemaVersion: 1, conversationId: id, expectedContentRevision: 0 }),
        error => error.status === 422 && error.details?.fields?.includes('writing.taste'),
    );
});

test('旧作品打开、保存、导出、导入绝不凭空生成 taste 字段', async t => {
    const { store, create, save, read } = await fixture(t);
    const { id } = create();
    const writing = { ...newWork().writing, ...read(id), brief: '仅更新简介' };
    save(id, 0, writing);
    assert.equal(Object.hasOwn(read(id), 'taste'), false);

    const bundle = exportWriting(store, { schemaVersion: 1, conversationId: id, expectedContentRevision: 1 });
    assert.equal(Object.hasOwn(bundle.writing, 'taste'), false);
    const preview = importWriting(store, { schemaVersion: 1, bundle, preview: true });
    assert.doesNotMatch(preview.notices.join(''), /口味标尺/);
    const { conversation, notices } = importWriting(store, { schemaVersion: 1, bundle });
    assert.doesNotMatch(notices.join(''), /口味标尺/);
    assert.equal(Object.hasOwn(read(conversation.id), 'taste'), false);
});

test('作品包导出导入往返保留 taste.text 并强制停用且附带提示，零敏感字段，换绑不改动 taste', async t => {
    const { store, create, card, read, rebind } = await fixture(t);
    await Promise.all([card('a.png', '新甲'), card('b.png', '新乙')]);
    const sentinel = 'credential-sentinel-wave4c';
    const connection = store.createResource({
        kind: 'connection',
        name: '本地',
        data: {
            provider: 'openai', executor: 'pi', type: 'chat', model: 'fixture',
            baseUrl: 'http://127.0.0.1:9/v1', apiKey: sentinel,
            contextWindow: 8192, inputLimit: 8192, outputLimit: 512, maxOutputTokens: 512, workingBudget: 4096,
        },
    }).id;

    const { id } = create(() => ({
        taste: { enabled: true, text: DEFAULT_TASTE_PROFILE },
        tiers: { assistantConnectionId: connection, overrides: { starter: connection } },
    }));

    const bundle = JSON.parse(JSON.stringify(exportWriting(store, {
        schemaVersion: 1, conversationId: id, expectedContentRevision: 0,
    })));
    const keys = keysOf(bundle);
    for (const key of ['connectionId', 'tiers', 'models', 'apiKey', 'assistantConnectionId']) {
        assert.equal(keys.has(key), false, key);
    }
    assert.equal(JSON.stringify(bundle).includes(sentinel), false);
    assert.equal(JSON.stringify(bundle).includes(connection), false);
    assert.deepEqual(bundle.writing.taste, { enabled: true, text: DEFAULT_TASTE_PROFILE });

    // Preview reports notice without mutating store
    const before = store.exportData();
    const preview = importWriting(store, { schemaVersion: 1, bundle, preview: true });
    assert.ok(preview.notices.some(n => n.includes('已导入个人口味标尺') && n.includes('默认停用')));
    assert.deepEqual(store.exportData(), before);

    // Import forces enabled: false while preserving exact text
    const imported = importWriting(store, { schemaVersion: 1, bundle });
    assert.ok(imported.notices.some(n => n.includes('已导入个人口味标尺') && n.includes('默认停用')));
    assert.deepEqual(read(imported.conversationId).taste, { enabled: false, text: DEFAULT_TASTE_PROFILE });

    // Tampered taste in bundle is rejected on both preview & import
    for (const mutate of [
        w => { w.taste = { enabled: false, text: '' }; },
        w => { w.taste = { enabled: true, text: 'ok', extra: 1 }; },
        w => { w.taste = { legacy: true }; },
        w => { w.timeline = { id: 'main', name: '主线', branches: [{ id: 'b', name: '支线', at, data: { ...lineOf(), taste: tasteOf() } }], checkpoints: [] }; },
        w => { w.timeline = { id: 'main', name: '主线', branches: [], checkpoints: [{ id: 'c', branchId: 'main', name: '存档', at, data: { ...lineOf(), taste: tasteOf() } }] }; },
    ]) {
        const bad = structuredClone(bundle);
        mutate(bad.writing);
        assert.throws(() => importWriting(store, { schemaVersion: 1, bundle: bad, preview: true }), { status: 422 });
        assert.throws(() => importWriting(store, { schemaVersion: 1, bundle: bad }), { status: 422 });
    }

    // Rebind leaves taste completely untouched
    const req = { conversationId: id, contentRevision: 0, characterIds: ['b.png', 'a.png'] };
    const rebindPreview = await rebind(req, { preview: true });
    await rebind(req, { preview: false, token: rebindPreview.token });
    assert.deepEqual(read(id).taste, { enabled: true, text: DEFAULT_TASTE_PROFILE });
});

test('keepLegacyExtensions 不复活已删除的远端 taste，timeline 分支/检查点不复制 taste', () => {
    const local = writingOf();
    keepLegacyExtensions(local, { ...writingOf(), taste: tasteOf(), glossary: ['海雾'] });
    assert.equal(Object.hasOwn(local, 'taste'), false);
    assert.deepEqual(local.glossary, ['海雾']);

    const withTaste = writingOf({ taste: tasteOf() });
    const forked = editTimeline(withTaste, { action: 'fork', id: 'b1', name: '支线', at });
    const checked = editTimeline(forked, { action: 'checkpoint', id: 'c1', name: '存档', at });
    assert.deepEqual(checked.taste, withTaste.taste);
    assert.equal(Object.hasOwn(checked.timeline.branches[0].data, 'taste'), false);
    assert.equal(Object.hasOwn(checked.timeline.checkpoints[0].data, 'taste'), false);
    accepts(checked, { previous: withTaste });
});

test('WRITING_TASK_TIERS/KINDS、createWritingTask 透传 taste、validateWritingTask 严格门禁', async () => {
    assert.equal(WRITING_TASK_TIERS.starter, 'assistant');
    assert.equal(WRITING_TIER_LABELS.starter, '起稿卡');
    assert.equal(WRITING_TASK_KINDS.includes('starter'), true);
    assert.equal(WRITING_TASK_KINDS.length, 11);

    // createWritingTask passes taste: true ONLY when spec.taste === true
    const sentPayloads = [];
    const makeTask = spec => createWritingTask({
        readSnapshot: () => ({ conversation: { contentRevision: 1 }, settings: {} }),
        isCurrent: () => true,
        request(url, body) {
            if (url.endsWith('/turns')) {
                sentPayloads.push(body);
                return { turnId: 't1', status: 'queued' };
            }
            return { id: 't1', status: 'completed', content: '审稿结果' };
        },
    }, 'w1', spec);

    await makeTask({ kind: 'review', sceneId: 's1', content: '审稿', taste: true }).run();
    assert.equal(sentPayloads.at(-1).writingTask.taste, true);

    for (const val of [undefined, false, 'true', 1, null]) {
        await makeTask({ kind: 'review', sceneId: 's1', content: '审稿', ...(val !== undefined ? { taste: val } : {}) }).run();
        assert.equal(Object.hasOwn(sentPayloads.at(-1).writingTask, 'taste'), false, `taste=${String(val)}`);
    }

    // validateWritingTask rules for taste & starter
    const reqOf = writingTask => ({
        schemaVersion: SCHEMA_VERSION,
        clientRequestId: 'req-1',
        expectedContentRevision: 0,
        type: 'auxiliary',
        content: '执行任务',
        writingTask,
    });

    assert.doesNotThrow(() => validateTurnRequest(reqOf({ kind: 'review', sceneId: 's1', taste: true })));
    assert.doesNotThrow(() => validateTurnRequest(reqOf({ kind: 'starter', sceneId: 's1', resourceRevisions: {} })));
    assert.doesNotThrow(() => validateTurnRequest(reqOf({ kind: 'starter', sceneId: 's1', resourceRevisions: { 'char-1': 1, 'group-1': 0 } })));
    assert.doesNotThrow(() => validateTurnRequest(reqOf({
        kind: 'starter',
        sceneId: 's1',
        resourceRevisions: Object.assign(Object.create(null), { 'char-1': 2 }),
    })));

    const tooManyRevs = Object.fromEntries(Array.from({ length: 34 }, (_, i) => [`char-${i}`, 1]));
    const protoPoison = JSON.parse('{"__proto__":1}');
    const ctorPoison = { constructor: 1 };
    const prototypePoison = { prototype: 1 };
    const inheritedRev = Object.assign(Object.create({ inherited: 1 }), { 'char-1': 1 });

    for (const badTask of [
        { kind: 'review', sceneId: 's1', taste: false },
        { kind: 'review', sceneId: 's1', taste: 'true' },
        { kind: 'review', sceneId: 's1', taste: 1 },
        { kind: 'review', sceneId: 's1', taste: null },
        { kind: 'review', sceneId: 's1', actorId: 'a', taste: true },
        { kind: 'starter', sceneId: 's1' },
        { kind: 'starter', sceneId: 's1', resourceRevisions: null },
        { kind: 'starter', sceneId: 's1', resourceRevisions: [] },
        { kind: 'starter', sceneId: 's1', resourceRevisions: '{}' },
        { kind: 'starter', sceneId: 's1', resourceRevisions: 123 },
        { kind: 'starter', sceneId: 's1', resourceRevisions: { 'char-1': -1 } },
        { kind: 'starter', sceneId: 's1', resourceRevisions: { 'char-1': 1.5 } },
        { kind: 'starter', sceneId: 's1', resourceRevisions: { 'char-1': '1' } },
        { kind: 'starter', sceneId: 's1', resourceRevisions: { 'char-1': Number.NaN } },
        { kind: 'starter', sceneId: 's1', resourceRevisions: { 'char-1': Number.POSITIVE_INFINITY } },
        { kind: 'starter', sceneId: 's1', resourceRevisions: { '': 1 } },
        { kind: 'starter', sceneId: 's1', resourceRevisions: { '   ': 1 } },
        { kind: 'starter', sceneId: 's1', resourceRevisions: protoPoison },
        { kind: 'starter', sceneId: 's1', resourceRevisions: ctorPoison },
        { kind: 'starter', sceneId: 's1', resourceRevisions: prototypePoison },
        { kind: 'starter', sceneId: 's1', resourceRevisions: inheritedRev },
        { kind: 'starter', sceneId: 's1', resourceRevisions: tooManyRevs },
        { kind: 'starter', sceneId: 's1', actorId: 'a', resourceRevisions: {} },
        { kind: 'starter', sceneId: 's1', previousTurnId: 't0', resourceRevisions: {} },
        { kind: 'starter', sceneId: 's1', taste: true, resourceRevisions: {} },
        ...WRITING_TASK_KINDS.filter(k => k !== 'review').map(kind => ({ kind, sceneId: 's1', taste: true, ...(kind === 'starter' ? { resourceRevisions: {} } : {}) })),
        ...WRITING_TASK_KINDS.filter(k => k !== 'starter').map(kind => ({ kind, sceneId: 's1', resourceRevisions: {} })),
    ]) {
        assert.throws(
            () => validateWritingTask(reqOf(badTask)),
            error => error.status === 400 && error.code === 'invalid-request',
            JSON.stringify(badTask),
        );
    }
});

test('prepareWritingTask: taste 409/注入/隔离与 starter 首场校验、无 {{ 宏与 G7 单次展开', () => {
    const conn = { id: 'conn1', kind: 'connection', revision: 1, data: { type: 'chat' } };
    const chars = [
        {
            id: 'actor-uuid-1',
            name: '林舟',
            kind: 'character',
            revision: 1,
            data: {
                description: '{{char}}站在码头，袖口沾着显影液。',
                personality: '话少且警惕，常问「日期对得上吗？」。',
                scenario: '雨夜霞飞路照相馆。',
                mes_example: '{{char}}: MES_EXAMPLE_SECRET_NEVER_SENT',
                first_mes: 'FIRST_MES_SECRET_NEVER_SENT',
            },
        },
    ];
    const snapOf = (writingPatch = {}, castList = chars) => ({
        id: 'snap-1',
        conversation: { id: 'w1', contentRevision: 1 },
        settings: {
            connectionId: 'conn1',
            characterId: castList[0]?.id,
            worldbookIds: [],
            writing: writingOf({
                sources: { characterIds: castList.map((_, i) => `c${i}.png`), worldbookIds: [] },
                ...writingPatch,
            }),
        },
        resources: [...castList, conn],
    });

    // taste: true when missing, disabled, or legacy-invalid -> 409 (R1-17)
    for (const patch of [{}, { taste: { enabled: false, text: '已停用' } }, { taste: { legacy: true } }, { taste: { tone: ['冷'] } }]) {
        assert.throws(
            () => prepareWritingTask({}, snapOf(patch), {
                type: 'auxiliary', content: '审稿', writingTask: { kind: 'review', sceneId: 's1', taste: true },
            }),
            error => error.status === 409,
        );
    }

    // taste: true when enabled -> injects writing:taste at priority -100, required: false, template: false
    const withTaste = prepareWritingTask({}, snapOf({ taste: { enabled: true, text: '重活人感，反注水。' } }), {
        type: 'auxiliary', content: '审稿', writingTask: { kind: 'review', sceneId: 's1', taste: true },
    });
    const tasteBlock = withTaste.resources.find(r => r.kind === 'preset').data.blocks.find(b => b.id === 'writing:taste');
    assert.ok(tasteBlock);
    assert.equal(tasteBlock.layer, 'L1');
    assert.deepEqual(tasteBlock.placement, { type: 'prefix' });
    assert.equal(tasteBlock.priority, -100);
    assert.equal(tasteBlock.required, false);
    assert.equal(tasteBlock.template, false);
    assert.ok(tasteBlock.content.includes('个人口味标尺'));
    assert.ok(tasteBlock.content.includes('重活人感，反注水。'));

    // taste omitted even when enabled -> never injected
    const withoutTaste = prepareWritingTask({}, snapOf({ taste: { enabled: true, text: '不应注入' } }), {
        type: 'auxiliary', content: '审稿', writingTask: { kind: 'review', sceneId: 's1' },
    });
    assert.equal(withoutTaste.resources.find(r => r.kind === 'preset').data.blocks.some(b => b.id === 'writing:taste'), false);

    // starter on scene 2 -> 422
    assert.throws(
        () => prepareWritingTask({}, snapOf({ activeSceneId: 's2' }), {
            type: 'auxiliary', content: '生成起稿卡', writingTask: { kind: 'starter', sceneId: 's2', resourceRevisions: { 'actor-uuid-1': 1 } },
        }),
        error => error.status === 422,
    );

    // P1-01: starter with stale/missing/extra resourceRevisions or missing/deleted bound character/group -> 409 conflict
    for (const staleRevs of [{}, { 'actor-uuid-1': 2 }, { 'actor-uuid-1': 1, 'extra-id': 1 }]) {
        assert.throws(
            () => prepareWritingTask({}, snapOf(), {
                type: 'auxiliary', content: '生成起稿卡', writingTask: { kind: 'starter', sceneId: 's1', resourceRevisions: staleRevs },
            }),
            error => error.status === 409 && error.code === 'conflict' && error.message.includes('重新预览后再发送'),
            JSON.stringify(staleRevs),
        );
    }
    const deletedCharSnap = {
        ...snapOf(),
        resources: [{ ...chars[0], missing: true, deletedAt: at }, conn],
    };
    assert.throws(
        () => prepareWritingTask({}, deletedCharSnap, {
            type: 'auxiliary', content: '生成起稿卡', writingTask: { kind: 'starter', sceneId: 's1', resourceRevisions: { 'actor-uuid-1': 1 } },
        }),
        error => error.status === 409 && error.code === 'conflict' && error.message.includes('重新预览后再发送'),
    );
    const deletedGroupSnap = {
        ...snapOf(),
        settings: { ...snapOf().settings, groupId: 'group-del' },
        resources: [{ id: 'group-del', kind: 'group', name: '已删群组', revision: 1, data: {}, missing: true, deletedAt: at }, ...chars, conn],
    };
    assert.throws(
        () => prepareWritingTask({}, deletedGroupSnap, {
            type: 'auxiliary', content: '生成起稿卡', writingTask: { kind: 'starter', sceneId: 's1', resourceRevisions: {} },
        }),
        error => error.status === 409 && error.code === 'conflict' && error.message.includes('重新预览后再发送'),
    );

    // starter on scene 1: no {{ in instruction (G8), macro-expanded once (G7), no mes_example / UUID
    const starterPrep = prepareWritingTask({}, snapOf(), {
        type: 'auxiliary', content: '生成起稿卡', writingTask: { kind: 'starter', sceneId: 's1', resourceRevisions: { 'actor-uuid-1': 1 } },
    });
    const starterPreset = starterPrep.resources.find(r => r.kind === 'preset');
    const instr = starterPreset.data.generationInstructions.auxiliary;
    assert.equal(instr.includes('{{'), false, 'G8: INSTRUCTIONS.starter must not contain {{');
    const castBlock = starterPreset.data.blocks.find(b => b.id === 'writing:cast');
    assert.ok(castBlock);
    assert.equal(castBlock.template, false);
    assert.equal(castBlock.content.includes('A1'), true);
    assert.equal(castBlock.content.includes('actor-uuid-1'), false);
    assert.equal(castBlock.content.includes('MES_EXAMPLE_SECRET_NEVER_SENT'), false);
    assert.equal(castBlock.content.includes('FIRST_MES_SECRET_NEVER_SENT'), false);
    assert.equal(castBlock.content.includes('林舟站在码头，袖口沾着显影液。'), true);
    assert.deepEqual(starterPrep.starterCards, [{
        ref: 'A1',
        actorId: 'actor-uuid-1',
        fields: {
            description: '林舟站在码头，袖口沾着显影液。',
            personality: '话少且警惕，常问「日期对得上吗？」。',
            scenario: '雨夜霞飞路照相馆。',
        },
    }]);

    // starter with 0 bound characters -> valid, starterCards = [], no writing:cast block
    const emptyCast = prepareWritingTask({}, snapOf({}, []), {
        type: 'auxiliary', content: '生成起稿卡', writingTask: { kind: 'starter', sceneId: 's1', resourceRevisions: {} },
    });
    assert.deepEqual(emptyCast.starterCards, []);
    assert.equal(emptyCast.resources.find(r => r.kind === 'preset').data.blocks.some(b => b.id === 'writing:cast'), false);
});

test('verifyStarter: 精准拦截编造/跨字段/错角色/低信号/改标点/大小写/重复键/截断，并保留原卡切片与字段名', () => {
    const cards = [
        {
            ref: 'A1',
            actorId: 'uuid-actor-1',
            fields: {
                description: '林舟常年守着暗房，\r\n   指节总沾着显影液与焦茶味。结尾词',
                personality: '开头词，说话极简，遇事总先问「存根日期可还记得？」Hello World，caf\u00e9。',
                scenario: '雨夜十点，霞飞路旧照相馆尚未打烊。',
            },
        },
        {
            ref: 'A2',
            actorId: 'uuid-actor-2',
            fields: {
                description: '沈遥撑着黑油纸伞，袖口折得笔挺。',
                personality: '善于以温和笑意试探对方底线。',
                scenario: '手持一枚编号模糊的旧底片收据。',
            },
        },
    ];

    const validHook = {
        angle: '悬疑切入',
        opening: '雨点砸在玻璃橱窗上，\n\t柜台后的暗房红灯还未熄灭。',
        question: '来客袖中的收据究竟是真是假？',
    };

    // 1. Mixed valid + invalid quirks + <think> stripping + whitespace normalization returning exact card slice
    const mixedInput = [
        '<think>先比对角色卡原文，确保逐字引用。</think>',
        '```json',
        JSON.stringify({
            hooks: [
                validHook,
                { angle: '', opening: '无效角', question: 'q' },
                { angle: '角2', opening: '含\x00控制字符', question: 'q' },
                { angle: '角3', opening: '有效开场2', question: '有效问题2' },
                { angle: '角4', opening: '有效开场3', question: '有效问题3' },
                { angle: '角5超限', opening: '第4个有效会被截断计数', question: 'q' },
            ],
            beats: [
                '收据递上柜台',
                '  ',
                '含\n换行不通过',
                '暗房查档',
                'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9超限',
            ],
            quirks: [
                // Valid with collapsed whitespace -> must return original \r\n   slice and field='description'
                { actorId: 'A1', rule: '暗房从业痕迹', quote: '林舟常年守着暗房， 指节总沾着显影液' },
                // Duplicate of the above -> rejected
                { actorId: 'A1', rule: '暗房从业痕迹', quote: '林舟常年守着暗房， 指节总沾着显影液' },
                // Valid from personality
                { actorId: 'A1', rule: '习惯核对日期', quote: '「存根日期可还记得？」' },
                // Valid from scenario
                { actorId: 'A1', rule: '深夜仍未打烊', quote: '霞飞路旧照相馆尚未打烊。' },
                // 4th valid for A1 -> exceeds per-actor cap 3 -> rejected
                { actorId: 'A1', rule: '第四条超限', quote: '说话极简，遇事总先问' },
                // Fabricated quote -> rejected
                { actorId: 'A1', rule: '编造', quote: '他随身带着一把左轮手枪。' },
                // Wrong actor (A1 quote attributed to A2) -> rejected
                { actorId: 'A2', rule: '错归属', quote: '霞飞路旧照相馆尚未打烊。' },
                // Cross-field concatenation (description tail + personality head) -> rejected
                { actorId: 'A1', rule: '跨字段拼接', quote: '结尾词 开头词，说话极简' },
                // Short quote (< 4 code points) -> rejected
                { actorId: 'A2', rule: '太短', quote: '油纸伞' },
                // Punctuation-heavy low-signal quote (< 4 non-ws non-punct code points) -> rejected
                { actorId: 'A1', rule: '低信号', quote: '「？」' },
                // Punctuation change (「 -> “) -> rejected
                { actorId: 'A1', rule: '改标点', quote: '“存根日期可还记得？”' },
                // Case change (Hello -> hello) -> rejected
                { actorId: 'A1', rule: '改大小写', quote: 'hello World' },
                // NFC/NFD difference (é vs e + combining acute) -> rejected
                { actorId: 'A1', rule: '改规范化', quote: 'World，cafe\u0301。' },
                // Unknown ref / character name / real UUID / lowercase ref -> rejected
                { actorId: 'A99', rule: '未知代号', quote: '沈遥撑着黑油纸伞' },
                { actorId: '沈遥', rule: '用角色名', quote: '沈遥撑着黑油纸伞' },
                { actorId: 'uuid-actor-2', rule: '用真实UUID', quote: '沈遥撑着黑油纸伞' },
                { actorId: 'a2', rule: '小写代号', quote: '沈遥撑着黑油纸伞' },
                // Valid A2 quirk
                { actorId: 'A2', rule: '外貌细节', quote: '沈遥撑着黑油纸伞，袖口折得笔挺。' },
            ],
            extraTopLevel: 'should-not-appear',
        }),
        '```',
    ].join('\n');

    const result = verifyStarter(mixedInput, cards);
    assert.equal(result.version, 1);
    assert.equal(Object.hasOwn(result, 'extraTopLevel'), false);
    assert.equal(result.hooks.length, 3);
    assert.equal(result.rejected.hooks, 3); // 2 invalid + 1 overflow
    assert.equal(result.beats.length, 8);
    assert.equal(result.rejected.beats, 3); // 2 invalid + 1 overflow
    assert.equal(result.quirks.length, 4); // 3 for A1 + 1 for A2
    assert.equal(result.rejected.quirks, 14);

    assert.deepEqual(result.quirks[0], {
        actorId: 'uuid-actor-1',
        rule: '暗房从业痕迹',
        quote: '林舟常年守着暗房，\r\n   指节总沾着显影液',
        field: 'description',
    });
    assert.deepEqual(result.quirks[1], {
        actorId: 'uuid-actor-1',
        rule: '习惯核对日期',
        quote: '「存根日期可还记得？」',
        field: 'personality',
    });
    assert.deepEqual(result.quirks[2], {
        actorId: 'uuid-actor-1',
        rule: '深夜仍未打烊',
        quote: '霞飞路旧照相馆尚未打烊。',
        field: 'scenario',
    });
    assert.deepEqual(result.quirks[3], {
        actorId: 'uuid-actor-2',
        rule: '外貌细节',
        quote: '沈遥撑着黑油纸伞，袖口折得笔挺。',
        field: 'description',
    });

    // 2. Empty-cast work with quirks: [] passes cleanly; fabricated quirk rejected
    const emptyCastRes = verifyStarter(JSON.stringify({ hooks: [validHook], beats: [], quirks: [] }), []);
    assert.deepEqual(emptyCastRes.quirks, []);
    assert.deepEqual(emptyCastRes.rejected, { hooks: 0, beats: 0, quirks: 0 });

    // 3. Failure cases -> starter-invalid (status 502)
    const fatalInputs = [
        '',
        '非 JSON 文本',
        '<think>未闭合的思考{"hooks":[{"angle":"a","opening":"b","question":"c"}]}',
        '{"hooks":[{"angle":"a","opening":"b","question":"c"}],"hooks":[{"angle":"x","opening":"y","question":"z"}]}',
        '{"hooks":[{"angle":"a","angle":"b","opening":"x","question":"y"}]}',
        JSON.stringify({ hooks: [], beats: ['ok'], quirks: [] }),
        JSON.stringify({ hooks: [{ angle: '超长'.repeat(41), opening: 'ok', question: 'ok' }] }),
        JSON.stringify({ hooks: [{ angle: 'ok', opening: '孤代理\ud83c', question: 'ok' }] }),
        'x'.repeat(64001),
    ];
    for (const raw of fatalInputs) {
        assert.throws(
            () => verifyStarter(raw, cards),
            error => error.status === 502 && error.code === 'starter-invalid',
            `Expected starter-invalid for input len=${raw.length}`,
        );
    }
});

test('verifyStarter: 总 quirks 上限 12 条（每角色最多 3 条）', () => {
    const cards = Array.from({ length: 5 }, (_, i) => ({
        ref: `A${i + 1}`,
        actorId: `actor-${i + 1}`,
        fields: {
            description: `角色${i + 1}第一段原话；角色${i + 1}第二段原话；角色${i + 1}第三段原话。`,
            personality: '',
            scenario: '',
        },
    }));
    const quirks = [];
    for (let i = 0; i < 5; i++) {
        for (const seg of ['第一段原话', '第二段原话', '第三段原话']) {
            quirks.push({ actorId: `A${i + 1}`, rule: `规则${i}-${seg}`, quote: `角色${i + 1}${seg}` });
        }
    }
    const res = verifyStarter(JSON.stringify({
        hooks: [{ angle: '角', opening: '开场', question: '问题' }],
        beats: [],
        quirks,
    }), cards);
    assert.equal(res.quirks.length, 12);
    assert.equal(res.rejected.quirks, 3);
});

test('R1-9: 64000 个未闭合 { 线性时间失败 (<200ms) 且合法嵌套/前导噪声 JSON 仍正常提取', () => {
    const adversarial1 = '{'.repeat(64000);
    const t0 = performance.now();
    assert.throws(
        () => verifyStarter(adversarial1, []),
        error => error.status === 502 && error.code === 'starter-invalid',
    );
    const elapsed1 = performance.now() - t0;
    assert.ok(elapsed1 < 200, `Expected <200ms for 64k unclosed '{', got ${elapsed1.toFixed(1)}ms`);

    const adversarial2 = '{"a":'.repeat(12000);
    const t1 = performance.now();
    assert.throws(
        () => verifyStarter(adversarial2, []),
        error => error.status === 502 && error.code === 'starter-invalid',
    );
    const elapsed2 = performance.now() - t1;
    assert.ok(elapsed2 < 200, `Expected <200ms for 12k unclosed '{"a":', got ${elapsed2.toFixed(1)}ms`);

    // Unclosed outer JSON objects wrapping an inner object MUST fail closed in O(n) without promoting the inner object
    const t2 = performance.now();
    assert.throws(
        () => extractSingleJsonObject(`${'{"a":'.repeat(10000)}{"ok":true}`),
        error => error.code === 'invalid-json',
    );
    const elapsed3 = performance.now() - t2;
    assert.ok(elapsed3 < 50, `Expected <50ms for unclosed nested JSON prefix, got ${elapsed3.toFixed(1)}ms`);

    // Trailing valid JSON after non-JSON prose prefix still extracts in O(n)
    const t3 = performance.now();
    const extracted = extractSingleJsonObject(`${'{noise '.repeat(10000)}{"ok":true}`);
    const elapsed4 = performance.now() - t3;
    assert.deepEqual(extracted, { ok: true });
    assert.ok(elapsed4 < 50, `Expected <50ms for noisy prose prefix + valid JSON, got ${elapsed4.toFixed(1)}ms`);
});

test('R1-11: writingContext 在 omitted 超过 256 条时仍保留 writing:taste 裁剪项且总数 <= 256', () => {
    const omitted300 = Array.from({ length: 300 }, (_, idx) => ({ id: `world:entry-${idx}`, reason: 'budget' }));
    omitted300.push({ id: 'writing:taste', reason: 'budget' });

    const ctx = writingContext(
        {
            mode: 'chat',
            messages: [{ role: 'user', content: '审稿' }],
            blocks: [{ id: 'draft' }],
            estimatedTokens: 1200,
            budget: { workingBudget: 2400, hardInputBudget: 4096, safetyTokens: 256 },
            omitted: omitted300,
        },
        'review',
        [],
        {},
        { included: 0, omitted: 0 },
    );
    assert.ok(ctx.omitted.length <= 256);
    assert.equal(ctx.truncated, true);
    assert.equal(ctx.omitted.some(item => item.source === 'taste' && item.reason === 'budget'), true);
    assert.equal(ctx.omittedSummary.budget.world, 300);
    assert.equal(ctx.omittedSummary.budget.other, 1);
    assert.equal(ctx.omittedSummary.budget.total, 301);
});

test('R1-17: verifyStarter 偏移映射正确处理 UTF-16 代理对（Emoji/CJK Ext-B）与字段内重复子串', () => {
    const cards = [
        {
            ref: 'A1',
            actorId: 'actor-unicode',
            fields: {
                description: '🌫\n   雾中𠀀\t行客手持旧底片；先问日期\n  再查存根；后来又问：先问日期   再查存根。',
                personality: '',
                scenario: '',
            },
        },
    ];
    const res = verifyStarter(JSON.stringify({
        hooks: [{ angle: '雨雾切入', opening: '🌫 雾气漫过门槛。', question: '来客是谁？' }],
        beats: ['核对存根'],
        quirks: [
            // Quote starting & ending with UTF-16 surrogate pairs + collapsed whitespace
            { actorId: 'A1', rule: '雾中行客意象', quote: '🌫 雾中𠀀' },
            // First occurrence of repeated substring (preserves \n  )
            { actorId: 'A1', rule: '先问日期首次', quote: '先问日期 再查存根' },
            // Disambiguated second occurrence of repeated substring (preserves 3 spaces + 。)
            { actorId: 'A1', rule: '先问日期再次', quote: '先问日期 再查存根。' },
        ],
    }), cards);

    assert.equal(res.quirks.length, 3);
    assert.deepEqual(res.quirks[0], {
        actorId: 'actor-unicode',
        rule: '雾中行客意象',
        quote: '🌫\n   雾中𠀀',
        field: 'description',
    });
    assert.deepEqual(res.quirks[1], {
        actorId: 'actor-unicode',
        rule: '先问日期首次',
        quote: '先问日期\n  再查存根',
        field: 'description',
    });
    assert.deepEqual(res.quirks[2], {
        actorId: 'actor-unicode',
        rule: '先问日期再次',
        quote: '先问日期   再查存根。',
        field: 'description',
    });
});

test('P1-02: writing-json 跨候选零 inString 污染、末尾截断失败闭环、线性 DoS 防护与边界用例', async () => {
    // 1. Exact R2 differential repro: unclosed quote in broken middle object must NOT swallow later fail object
    const r2Repro = '{"status":"pass","issues":[]} {"broken":"oops ... {"status":"fail","issues":[{"quote":"雨夜","evidence":"上文晴天","suggestion":"改晴天"}]}';
    const extracted = extractSingleJsonObject(r2Repro, { preferLast: true });
    assert.equal(extracted.status, 'fail');
    assert.equal(extracted.issues.length, 1);
    assert.deepEqual(extracted.issues[0], { quote: '雨夜', evidence: '上文晴天', suggestion: '改晴天' });

    const reviewRes = await runReview({
        mode: 'review',
        text: '雨夜街角，行人匆匆。',
        context: '约束：前文交代今天是晴天。',
        settings: newReviewSettings(),
        generate: async () => r2Repro,
    });
    assert.equal(reviewRes.report.status, 'fail');
    assert.equal(reviewRes.report.issues.length, 1);
    assert.equal(reviewRes.report.issues[0].quote, '雨夜');

    // 2. Valid earlier pass followed by unclosed/corrupted trailing object (including lone `{` or `{   \n\t`) -> MUST fail closed
    for (const trailingBroken of [
        '{"status":"pass","issues":[]} {"broken":"oops',
        '{"status":"pass","issues":[]} {',
        '{"status":"pass","issues":[]} {   \n\t',
    ]) {
        assert.throws(
            () => extractSingleJsonObject(trailingBroken, { preferLast: true }),
            err => err.code === 'invalid-json',
            `Expected invalid-json for: ${JSON.stringify(trailingBroken)}`,
        );
        assert.throws(() => readJson(trailingBroken), /JSON 格式错误/);
        await assert.rejects(
            () => runReview({
                mode: 'review',
                text: '雨夜街角，行人匆匆。',
                context: '',
                settings: newReviewSettings(),
                generate: async () => trailingBroken,
            }),
            /JSON 格式错误/,
        );
    }

    // 2b. R3 P1-02: Truncated outer object containing complete inner `pass` object -> MUST fail closed (NEVER promote inner `pass`!)
    for (const nestedTruncated of [
        '{"status":"fail","issues":[{"nested":{"status":"pass","issues":[]}}',
        '{"status":"fail","issues":[{"status":"pass","issues":[]}',
        '{"wrapper":{"status":"pass","issues":[]},"broken":',
        '{"status":"pass","issues":[]} {"status":"fail","issues":[{"nested":{"status":"pass","issues":[]}}',
        '{"status":"fail","issues":[{"nested":{"status":"pass","issues":[]}}],"tail":"unclosed',
    ]) {
        assert.throws(
            () => extractSingleJsonObject(nestedTruncated, { preferLast: true }),
            err => err.code === 'invalid-json',
            `Must never promote nested object in: ${nestedTruncated}`,
        );
        assert.throws(() => readJson(nestedTruncated), /JSON 格式错误/);
        await assert.rejects(
            () => runReview({
                mode: 'review',
                text: '雨夜街角，行人匆匆。',
                context: '',
                settings: newReviewSettings(),
                generate: async () => nestedTruncated,
            }),
            /JSON 格式错误/,
        );
    }

    // 3. Adversarial DoS inputs all reject cleanly and complete in <50ms
    const dosCases = [
        { name: '64k open braces', input: '{'.repeat(64000) },
        { name: '32k open braces + 32k close braces', input: '{'.repeat(32000) + '}'.repeat(32000) },
        { name: '10k nested {"a":', input: '{"a":'.repeat(10000) },
        { name: '10k nested {"a": + {}', input: '{"a":'.repeat(10000) + '{}' },
        { name: '32k open braces + {}', input: '{'.repeat(32000) + '{}' },
        { name: '32k open braces + unclosed quote + }', input: '{'.repeat(32000) + '"unclosed' + '}' },
        { name: 'unclosed string + 60k open braces', input: '{"a":"' + '{'.repeat(60000) },
        { name: '5k nested {"a": + 5k }', input: '{"a":'.repeat(5000) + '}'.repeat(5000) },
        { name: 'pass + 5k nested malformed', input: '{"status":"pass","issues":[]} ' + '{"a":'.repeat(5000) + '}'.repeat(5000) },
    ];
    for (const tc of dosCases) {
        const start = performance.now();
        assert.throws(
            () => extractSingleJsonObject(tc.input, { preferLast: true }),
            err => err.code === 'invalid-json',
            tc.name,
        );
        const elapsed = performance.now() - start;
        assert.ok(elapsed < 50, `Expected <50ms for "${tc.name}", got ${elapsed.toFixed(1)}ms`);
    }

    // 4. Valid edge cases: braces in strings, \" and \\ escapes, <think> blocks, preferLast true vs false, duplicate keys
    assert.deepEqual(extractSingleJsonObject('{"a":"}{","b":"x\\"}\\\\"}'), { a: '}{', b: 'x"}\\' });
    assert.deepEqual(extractSingleJsonObject('{"a":"}{","b":"x\\"}\\\\\\"}"}'), { a: '}{', b: 'x"}\\"}' });
    assert.deepEqual(
        extractSingleJsonObject('<think>先思考 {"status":"pass"}</think>\n{"a":1} {"a":2}', { preferLast: true }),
        { a: 2 },
    );
    assert.deepEqual(
        extractSingleJsonObject('<think>先思考 {"status":"pass"}</think>\n{"a":1} {"a":2}', { preferLast: false }),
        { a: 1 },
    );
    assert.throws(
        () => extractSingleJsonObject('{"status":"pass","issues":[]} {"broken":"oops {"a":1,"a":2}', { preferLast: true }),
        err => err.code === 'duplicate-key',
    );
});

test('R4 P1 / P2-1 / P2-2: 围栏早退、字符串裸换行嵌套抑制、match 选中项尾随残缺校验与性能回归', async () => {
    const failObj = {
        status: 'fail',
        issues: [{ quote: '雨夜', evidence: '上文晴天', suggestion: '改晴天' }],
    };

    // P1 (a): Two fenced JSON blocks under preferLast: true -> MUST pick later `fail`, never early-return `pass`
    const twoFences = [
        '```json {"status":"pass","issues":[]} ```',
        `\`\`\`json ${JSON.stringify(failObj)} \`\`\``,
    ].join('\n');
    assert.deepEqual(extractSingleJsonObject(twoFences, { preferLast: true }), failObj);
    assert.deepEqual(readJson(twoFences), failObj);
    const twoFencesReview = await runReview({
        mode: 'review',
        text: '雨夜街角，行人匆匆。',
        context: '约束：前文交代今天是晴天。',
        settings: newReviewSettings(),
        generate: async () => twoFences,
    });
    assert.equal(twoFencesReview.report.status, 'fail');
    assert.equal(twoFencesReview.report.issues.length, 1);
    assert.equal(twoFencesReview.report.issues[0].quote, '雨夜');

    // Preserve preferLast: false behavior on two fenced blocks
    assert.deepEqual(extractSingleJsonObject(twoFences, { preferLast: false }), { status: 'pass', issues: [] });

    // P1 (b) & (c): Fenced `pass` followed by unclosed fence OR lone `{` / `{   ` -> MUST fail closed (`invalid-json`)
    for (const trailingAfterFence of [
        '```json {"status":"pass","issues":[]} ```\n```json {"status":"fail","issues":[',
        '```json {"status":"pass","issues":[]} ```\n{',
        '```json {"status":"pass","issues":[]} ```\n{   ',
        '```json {"status":"pass","issues":[]} ```\n```json\n{"status":"fail","issues":[\n```',
    ]) {
        assert.throws(
            () => extractSingleJsonObject(trailingAfterFence, { preferLast: true }),
            err => err.code === 'invalid-json',
            `Expected invalid-json for: ${JSON.stringify(trailingAfterFence)}`,
        );
        await assert.rejects(
            () => runReview({
                mode: 'review',
                text: '雨夜街角，行人匆匆。',
                context: '',
                settings: newReviewSettings(),
                generate: async () => trailingAfterFence,
            }),
            /JSON 格式错误/,
        );
    }

    // P1 (d): Fenced `pass` followed by plain prose / non-JSON `{note}` / `{{char}}` / plain non-JSON fence -> STILL returns `pass`
    for (const cleanAfterFence of [
        '```json {"status":"pass","issues":[]} ```\n备注：无问题',
        '```json {"status":"pass","issues":[]} ```\n备注：无硬伤，参考 {note} 与 {{char}}。',
        '```json {"status":"pass","issues":[]} ```\n```text\n备注：无问题\n```',
    ]) {
        assert.deepEqual(
            extractSingleJsonObject(cleanAfterFence, { preferLast: true }),
            { status: 'pass', issues: [] },
            cleanAfterFence,
        );
    }

    // P2-1: Raw newline/CR inside string MUST NOT abort nested suppression (inner `pass` never promoted!)
    for (const rawNewlineNested of [
        '{"status":"fail","note":"a\nb","issues":[{"status":"pass","issues":[]}]}',
        '{"status":"fail","note":"a\rb","issues":[{"status":"pass","issues":[]}]}',
        '{"status":"fail","note":"a\nb","issues":[{"status":"pass","issues":[]}',
    ]) {
        assert.throws(
            () => extractSingleJsonObject(rawNewlineNested, { preferLast: true }),
            err => err.code === 'invalid-json',
            `Must suppress nested pass after raw newline in: ${JSON.stringify(rawNewlineNested)}`,
        );
        await assert.rejects(
            () => runReview({
                mode: 'review',
                text: '雨夜街角，行人匆匆。',
                context: '',
                settings: newReviewSettings(),
                generate: async () => rawNewlineNested,
            }),
            /JSON 格式错误/,
        );
    }

    // P2-1 preservation: R2 broken-string recovery WITH and WITHOUT newline STILL recovers later `fail`
    for (const brokenStringRecovery of [
        `{"status":"pass","issues":[]} {"broken":"oops ... ${JSON.stringify(failObj)}`,
        `{"status":"pass","issues":[]} {"broken":"oops\n${JSON.stringify(failObj)}`,
    ]) {
        assert.deepEqual(
            extractSingleJsonObject(brokenStringRecovery, { preferLast: true }),
            failObj,
            brokenStringRecovery,
        );
    }

    // P2-2: Trailing malformed position MUST compare against the `match`-selected object, not just `found.at(-1)`
    const matchNext = obj => typeof obj.next === 'string';
    assert.throws(
        () => extractSingleJsonObject('{"next":"人物1"} {"next":"停笔","reason":"坏"引号"} {"x":1}', {
            preferLast: true,
            match: matchNext,
        }),
        err => err.code === 'invalid-json',
    );
    assert.throws(
        () => extractSingleJsonObject('```json\n{"next":"人物1"}\n```\n{"next":"停笔","reason":"坏"引号"} {"x":1}', {
            preferLast: true,
            match: matchNext,
        }),
        err => err.code === 'invalid-json',
    );
    assert.deepEqual(
        extractSingleJsonObject('{"next":"人物1"} {"x":1}', { preferLast: true, match: matchNext }),
        { next: '人物1' },
    );
    assert.deepEqual(
        extractSingleJsonObject('```json\n{"next":"人物1"}\n```\n{"x":1}', { preferLast: true, match: matchNext }),
        { next: '人物1' },
    );

    // Performance check on fenced tail with 64k `{` (no `}` in tail)
    const startTailDos = performance.now();
    assert.throws(
        () => extractSingleJsonObject('```json {"status":"pass","issues":[]} ```\n' + '{'.repeat(64000), { preferLast: true }),
        err => err.code === 'invalid-json',
    );
    const tailDosMs = performance.now() - startTailDos;
    assert.ok(tailDosMs < 50, `Expected <50ms for fenced tail 64k '{', got ${tailDosMs.toFixed(1)}ms`);
});
