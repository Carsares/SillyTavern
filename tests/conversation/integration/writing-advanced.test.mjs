import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import encodePng from '../../../src/png/encode.js';
import { write as writeCard } from '../../../src/character-card-parser.js';
import { createConversationServices } from '../../../src/conversation/composition/index.js';
import { projectWriting } from '../../../src/conversation/workspace/projection.js';
import { prepareWriting } from '../../../src/conversation/workspace/writing.js';
import { exportWriting, importWriting } from '../../../src/conversation/workspace/bundle.js';
import { selectWorldInfo } from '../../../public/shared/conversation/world-info/index.js';

const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
const png = Buffer.from(encodePng([
    { name: 'IHDR', data: header },
    { name: 'IDAT', data: deflateSync(Buffer.from([0, 0, 0, 0, 255])) },
    { name: 'IEND', data: Buffer.alloc(0) },
]));
const body = { title: '雾', characterIds: ['甲.舟.png', '乙.png'], worldbookIds: ['航志'], useWritingWorldInfo: true, useWritingTiming: true,
    writing: { kind: 'short', brief: '', activeSceneId: 's', scenes: [{ id: 's', title: '', text: '' }] } };
const constant = { constant: true, content: '暗号' };
const onlyA = { names: ['甲.舟'], tags: [], isExclude: false };
const field = name => error => error.status === 422 && error.details.fields.includes(name);

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'writing-advanced-'));
    const directories = { root, characters: join(root, 'characters'), worlds: join(root, 'worlds') };
    let services, messages;
    t.after(async () => {
        try { await services?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    });
    await Promise.all([mkdir(directories.characters), mkdir(directories.worlds)]);
    const card = (file, data) => writeFile(join(directories.characters, file), writeCard(png, JSON.stringify({
        spec: 'chara_card_v2', data: { name: '同名', ...data },
    })));
    await card(body.characterIds[0], { description: '{{char}}拄杖', personality: '爱笑', scenario: '渡口' });
    await card(body.characterIds[1], { description: '骑马' });
    services = createConversationServices({
        directory: join(root, 'conversation-v1'), fetch: () => assert.fail('禁止联网'),
        executor: { async runTurn({ requestPlan, beforeRequest }) {
            messages = requestPlan.messages.map(message => message.content);
            await beforeRequest({ messages: requestPlan.messages });
            return { content: '完成', finishReason: 'stop' };
        } },
    });
    const { store, runtime } = services;
    const connection = store.createResource({ kind: 'connection', name: '离线', data: {
        type: 'chat', provider: 'openai-compatible', executor: 'pi', baseUrl: 'http://127.0.0.1:1', model: 'fixture',
        contextWindow: 16384, workingBudget: 12000, maxOutputTokens: 512,
    } });
    const project = async (entries, patch = {}) => {
        await writeFile(join(directories.worlds, '航志.json'), JSON.stringify({ entries, recursive_scanning: true }));
        return projectWriting(directories, { ...body, ...patch });
    };
    const create = async entries => store.createConversationWithResources(prepareWriting(services, await project(entries)).build).id;
    const cast = id => store.getResource(store.getConversation(id).settings.groupId).data.members;
    const run = async (id, kind, actorId) => {
        const { turnId } = runtime.start(id, { schemaVersion: 1, type: 'auxiliary', clientRequestId: randomUUID(),
            expectedContentRevision: store.getConversation(id).conversation.contentRevision, content: '起航',
            writingTask: { kind, sceneId: 's', connectionId: connection.id, ...(actorId ? { actorId } : {}) } });
        const turn = await runtime.wait(turnId);
        assert.equal(turn.status, 'completed', turn.error?.message);
        return { messages, world: turn.writingContext.messages.filter(m => m.source === 'world').map(m => m.content).sort(),
            clock: turn.writingWorldInfo };
    };
    return { store, directories, card, project, create, cast, run };
}

test('冻结关联及仅内嵌的旧书直接复用，来源不符或请求夹带资源在读盘前拒绝', async t => {
    const { directories, card } = await fixture(t);
    const book = { name: '航志', kind: 'worldbook', data: { entries: [] } };
    const retainedBooks = new Map([[book.name, book]]);
    for (const extensions of [{ world: '航志' }, {}]) {
        await card('乙.png', { extensions, character_book: { name: '航志', entries: [{ keys: ['/(a+)+$/'] }] } });
        const result = await projectWriting(directories, { ...body, characterIds: ['乙.png'], worldbookIds: [] }, { retainedBooks });
        assert.equal(result.worldbooks.length, 1);
        assert.equal(result.worldbooks[0], book);
        assert.equal(result.embeddedWorldbookNames, undefined);
    }
    await assert.rejects(projectWriting({}, { ...body, retainedBooks: { 航志: book } }), field('request.fields'));
    await assert.rejects(projectWriting({}, body, { retainedBooks }), field('writing.sources'));
    for (const bad of [{}, new Map([['../坏', book]]), new Map([['另一书', book]]), new Map([['航志', { ...book, kind: 'character' }]])]) {
        await assert.rejects(projectWriting({}, body, { retainedBooks: bad }), field('writing.sources'));
    }
});

test('过滤使用文件名，拒绝同名、无视点、改序和持续越界；严格视角和提取不加载书', async t => {
    const { create, cast, run, store } = await fixture(t);
    const id = await create({
        a: { ...constant, characterFilter: onlyA, sticky: 3, triggers: ['normal'] },
        b: { ...constant, content: '乙知情', extensions: { character_filter: { is_exclude: true, names: ['甲.舟'] } } },
        recurse: { key: ['暗号'], content: '密道' },
        wrong: { ...constant, content: '同名误命中', characterFilterNames: ['同名'] },
    });
    const [a, b] = cast(id);
    const first = await run(id, 'direct', a);
    assert.deepEqual(first.world, ['暗号', '密道'].sort());
    assert.equal(Object.keys(first.clock.state).length, 1);
    const { settings } = store.getConversation(id);
    const save = (revision, extra) => store.command(id, { type: 'conversation.configure', expectedContentRevision: revision,
        settings: { writing: { ...settings.writing, worldInfo: first.clock, ...extra } } });
    save(0);
    assert.deepEqual((await run(id, 'compose', a)).world, []);
    assert.deepEqual((await run(id, 'direct', b)).world, ['乙知情']);
    assert.deepEqual((await run(id, 'direct')).world, []);
    assert.doesNotMatch((await run(id, 'extract')).messages.join(''), /拄杖|同名|暗号|密道|乙知情/);
    save(1, { research: { strict: true, publicBrief: '', aliases: [], facts: [] } });
    assert.deepEqual((await run(id, 'direct', a)).world, []);
    save(2);
    store.updateResource(settings.groupId, { expectedRevision: 1, data: { members: [b, a] } });
    for (const actor of [a, b]) assert.deepEqual((await run(id, 'direct', actor)).world, []);
    assert.throws(() => exportWriting(store, { conversationId: id, expectedContentRevision: 3 }), field('writing.sources'));
});

test('仅勾选的当前角色字段参与关键词、正则、次关键词和多重分组评分，递归不能抢占已胜出的组', async t => {
    const { create, cast, run } = await fixture(t);
    const id = await create({
        both: { key: ['同名拄杖'], keysecondary: ['/爱./u', '渡口'], selectiveLogic: 3, group: '潮, 舟', useGroupScoring: true,
            matchCharacterDescription: true, extensions: { match_character_personality: true, match_scenario: true }, content: '双赢' },
        tide: { key: ['起航'], group: '潮', useGroupScoring: true, groupOverride: true, order: 10, content: '潮' },
        boat: { key: ['起航'], group: '舟', useGroupScoring: true, order: 20, content: '舟' },
        late: { key: ['双赢'], group: '舟,帆', groupOverride: true, content: '抢占' },
        more: { key: ['双赢'], group: '帆', content: '扬帆' },
        miss: { key: ['渡口'], matchCharacterDescription: true, content: '串场' },
        zero: { key: ['爱笑'], matchCharacterPersonality: true, scanDepth: 0, content: '零深度' },
        other: { key: ['骑马'], match_character_description: true, content: '马' },
    });
    const [a, b] = cast(id);
    assert.deepEqual((await run(id, 'direct', a)).world, ['双赢', '扬帆'].sort());
    assert.deepEqual((await run(id, 'direct', b)).world, ['潮', '舟', '马'].sort());
    assert.deepEqual((await run(id, 'direct')).world, ['潮', '舟'].sort());
    const entries = [{ id: 'ab', group: 'a,b', ...constant }, { id: 'b', group: 'b', groupOverride: true, ...constant }];
    const hit = selectWorldInfo([{ id: 'book', data: { tavern: true, entries } }]);
    assert.deepEqual(hit.effects.map(e => e.entryId), ['b']);
    assert.equal(selectWorldInfo([{ id: 'old', data: { entries } }]).entries.length, 2);
});

test('任务映射和角色过滤随作品包迁移，篡改条件在预览和写入前拒绝', async t => {
    const { create, cast, run, store } = await fixture(t);
    const id = await create(['normal', 'continue', 'regenerate', 'quiet'].map((trigger, index) => ({
        id: index, keys: ['起航'], content: trigger, extensions: { triggers: [trigger], match_scenario: true,
            group: 'a,b', ...(index === 0 ? { character_filter: onlyA } : {}) },
    })));
    const pack = exportWriting(store, { conversationId: id, expectedContentRevision: 0 });
    const imported = importWriting(store, { bundle: structuredClone(pack) }).conversationId;
    const [a, b] = cast(imported);
    assert.notEqual(a, cast(id)[0]);
    assert.deepEqual((await run(imported, 'direct', a)).world, ['normal']);
    assert.deepEqual((await run(imported, 'direct', b)).world, []);
    for (const [kind, trigger] of Object.entries({ compose: 'continue', revise: 'regenerate', polish: 'regenerate', rewrite: 'regenerate',
        review: 'quiet', summarize: 'quiet', plan: 'quiet', research: 'quiet' })) {
        assert.deepEqual((await run(imported, kind)).world, [trigger], kind);
    }
    for (const corrupt of [
        (e, bundle) => bundle.writing.sources.characterIds.pop(), e => e.characterFilter.names = ['../甲'],
        e => e.characterFilter.tags = ['tag'], e => e.characterFilter.isExclude = 1, e => e.matchScenario = 'false',
        e => e.triggers = ['unknown'], e => e.group = 'a, a', e => e.scan = { filename: '甲.舟' },
    ]) {
        const bundle = structuredClone(pack);
        corrupt(bundle.worldbooks[0].data.entries[0], bundle);
        for (const preview of [true, false]) assert.throws(() => importWriting(store, { bundle, preview }), { status: 422 });
    }
    assert.equal(store.listConversations().length, 2);
});

test('不支持或不明确的条件带字段拒绝，受限正则在过滤前也要校验', async t => {
    const { project } = await fixture(t);
    for (const [patch, key] of [
        [{ characterFilter: { ...onlyA, tags: ['私密'] } }, 'characterFilter.tags'],
        [{ characterFilter: { names: ['甲.舟.png'], isExclude: true } }, 'entry.characterFilter'],
        [{ characterFilter: onlyA, extensions: { character_filter: { names: ['乙'] } } }, 'characterFilter'],
        [{ character_filter: { names: '甲' } }, 'characterFilter'], [{ match_character_description: 'yes' }, 'entry.matchCharacterDescription'],
        [{ triggers: ['swipe'] }, 'entry.triggers'], [{ triggers: ['impersonate'] }, 'entry.triggers'],
        [{ triggers: 'quiet' }, 'entry.triggers'], [{ triggers: ['quiet', 'quiet'] }, 'entry.triggers'],
        [{ characterFilter: onlyA, key: ['/(a+)+$/'] }, 'keys.regex'], [{ matchCreatorNotes: true }, 'entry.matchCreatorNotes'],
        [{ group: 'x,'.repeat(32) + 'y' }, 'entry.group'],
    ]) {
        await assert.rejects(project({ bad: { ...constant, ...patch } }), field('worldbook.' + key));
    }
    await assert.rejects(project({ bad: { ...constant, characterFilter: onlyA } }, { useWritingWorldInfo: false }), field('worldbook.characterFilter'));
    await assert.rejects(project({ bad: { ...constant, character_filter: onlyA } }, { useWritingWorldInfo: false }), field('worldbook.characterFilter'));
});
