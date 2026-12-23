import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import PNGtext from 'png-chunk-text';
import encodePng from '../../../src/png/encode.js';
import { createStore } from '../../../src/conversation/store/index.js';
import { projectWriting } from '../../../src/conversation/workspace/projection.js';
import { prepareWriting } from '../../../src/conversation/workspace/writing.js';
import { exportWriting, importWriting } from '../../../src/conversation/workspace/bundle.js';
import { writingCandidate } from '../../../src/conversation/runtime/writing.js';
import { compileContext } from '../../../public/shared/conversation/assembly/index.js';
import { selectWorldInfo } from '../../../public/shared/conversation/world-info/index.js';

const body = { title: '夜航', characterIds: ['舟.png'], worldbookIds: [], useWritingWorldInfo: true, useWritingTiming: true,
    writing: { kind: 'short', brief: '', activeSceneId: 's', scenes: [{ id: 's', title: '', text: '' }] } };
const beacon = { id: 7, keys: ['/fog\\s*\\d{1,3}/gi'], secondary_keys: ['/(?:东|西)港/u', '未泊'],
    selective: true, use_regex: true, enabled: true, insertion_order: 40, content: '灯塔亮起',
    extensions: { selectiveLogic: 3, delay: 1, sticky: 2, cooldown: 1, position: 4, depth: 1, role: 1 } };
const embedded = { name: '航海志', recursive_scanning: true, entries: [
    beacon, { id: 9, keys: ['灯塔'], content: '船舱有信', enabled: true, extensions: { delay_until_recursion: true } },
    { id: 12, keys: ['信'], content: '不该出现', enabled: false },
] };

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'writing-compat-'));
    const directories = { root, characters: join(root, 'characters'), worlds: join(root, 'worlds') };
    const stores = [];
    t.after(async () => {
        try { for (const store of stores) store.close(); } finally { await rm(root, { recursive: true, force: true }); }
    });
    await Promise.all([mkdir(directories.characters), mkdir(directories.worlds)]);
    const store = () => {
        stores.push(createStore({ directory: join(root, String(stores.length)) }));
        return stores.at(-1);
    };
    async function card(version, book = embedded, extensions = {}) {
        const header = Buffer.alloc(13);
        header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
        const data = { name: '舟', character_book: book, extensions };
        const json = JSON.stringify({ spec: 'chara_card_v' + version, spec_version: version + '.0', data });
        await writeFile(join(directories.characters, '舟.png'), encodePng([
            { name: 'IHDR', data: header },
            PNGtext.encode(version === 2 ? 'chara' : 'ccv3', Buffer.from(json).toString('base64')),
            { name: 'IDAT', data: deflateSync(Buffer.from([0, 0, 0, 0, 255])) },
            { name: 'IEND', data: Buffer.alloc(0) },
        ]));
    }
    const project = patch => projectWriting(directories, { ...body, ...patch });
    const external = (entries, originalData) => writeFile(join(directories.worlds, '航海志.json'), JSON.stringify({ entries, originalData }));
    const settings = global => writeFile(join(root, 'settings.json'), JSON.stringify({ world_info_settings: global }));
    return { card, project, external, store, settings };
}

const books = projection => projection.worldbooks.map((book, index) => ({ ...book, id: String(index), revision: 1 }));
const ids = (books, history, clock) => selectWorldInfo(books, { history, ...clock }).entries.map(entry => entry.id);
const intent = 'FOG 24 东港 未泊';
const field = name => error => error.status === 422 && error.details.fields.includes(name);

test('V2 and V3 embedded books require consent, explicit and linked books win once, implicit missing links can use the card', async t => {
    const f = await fixture(t);
    for (const version of [2, 3]) {
        await f.card(version);
        const original = await f.project({ useWritingWorldInfo: undefined });
        assert.deepEqual(original.worldbooks, []);
        assert.match(original.notices.join(''), /内嵌/);
        const p = await f.project();
        assert.deepEqual(p.embeddedWorldbookNames, ['航海志']);
        assert.deepEqual(p.writing.sources.worldbookIds, []);
        assert.deepEqual(ids(books(p), [intent], { turnIndex: 1 }), ['7', '9']);
    }
    await f.card(3, embedded, { world: '航海志' });
    assert.match((await f.project()).notices.join(''), /未找到关联书/);
    await assert.rejects(f.project({ worldbookIds: ['航海志'] }), { code: 'workspace-resource-unavailable' });
    await f.external({ fresh: { key: ['港'], content: '新版本' } });
    const p = await f.project({ worldbookIds: ['航海志', '航海志'] });
    assert.equal(p.worldbooks.length, 1);
    assert.equal(p.embeddedWorldbookNames, undefined);
    assert.deepEqual(ids(books(p), [intent], { turnIndex: 1 }), ['fresh']);
    assert.match(p.notices.join(''), /跳过同名/);
    await f.card(2, { ...embedded, name: '旧书名' });
    await f.external({ fresh: { key: ['港'], content: '新版' } }, { name: '旧书名' });
    const alias = await f.project({ worldbookIds: ['航海志'] });
    assert.deepEqual(alias.worldbooks.map(book => book.name), ['航海志']);
    assert.match(alias.notices.join(''), /同源/);
});

test('project → compile → adopt → export → preview → import → re-export preserves multi-group activation and remaps clocks', async t => {
    const f = await fixture(t);
    const grouped = { ...beacon, extensions: { ...beacon.extensions, group: 'a,b' } };
    await f.card(3, { ...embedded, entries: [grouped, ...embedded.entries.slice(1)] });
    const source = f.store(), target = f.store();
    const { preview, build } = prepareWriting({ store: source }, await f.project());
    assert.deepEqual(preview.worldbooks, [{ name: '航海志', entryCount: 3 }]);
    const work = source.createConversationWithResources(build);
    const snapshot = source.getConversation(work.id);
    const { writing } = snapshot.settings;
    const run = (clock, draft) => compileContext({ ...snapshot, settings: { ...snapshot.settings, worldInfo: clock } }, { draft, capabilities: { contextWindow: 8192, maxOutputTokens: 512 } });
    const first = run(writing.worldInfo, intent);
    assert.equal(first.effects.length, 0);
    const ready = writingCandidate(writing, first.effects);
    for (const miss of ['FOG 西港 未泊', 'FOG24 东港', 'FOG24 未泊']) assert.equal(run(ready, miss).effects.length, 0);
    const hit = run(ready, intent);
    assert.ok(hit.messages.some(m => m.content === '灯塔亮起' && m.role === 'user'));
    assert.ok(hit.messages.some(m => m.content === '船舱有信'));
    assert.deepEqual(hit.effects.map(e => e.entryId).sort(), ['7', '9']);
    const clock = writingCandidate({ worldInfo: ready }, hit.effects);
    writing.worldInfo = clock;
    writing.scenes[0].worldInfo = structuredClone(clock);
    const { id: connectionId } = source.createResource({ kind: 'connection', name: '测试', data: { type: 'chat' } });
    writing.review = { checks: ['style'], instructions: '', maxRounds: 1, polish: false, models: { review: '', revise: '', polish: '' },
        reviewers: [{ name: '核对', instructions: '', checks: ['canon'], when: 'always', connectionId }] };
    writing.research = { strict: false, publicBrief: '', aliases: [], facts: [{ id: 'fact', kind: 'canon', category: 'location',
        text: '船舱', source: '', quote: '', url: '', at: '2026-12-01T00:00:00Z', fromSceneId: '', visibleTo: null, overrides: '' }] };
    const updated = source.command(work.id, { type: 'conversation.configure', expectedContentRevision: work.contentRevision, settings: { writing } });
    const pack = exportWriting(source, { conversationId: work.id, expectedContentRevision: updated.conversation.contentRevision });
    assert.ok(pack.worldbooks[0].data.tavern);
    assert.ok(!Object.hasOwn(pack.writing.review.reviewers[0], 'connectionId'));
    const unsafe = structuredClone(pack);
    unsafe.writing.review.reviewers[0].connectionId = connectionId;
    assert.throws(() => importWriting(target, { bundle: unsafe, preview: true }), field('writing.models'));
    const transfer = preview => importWriting(target, { bundle: structuredClone(pack), preview });
    assert.match(transfer(true).notices.join(''), /受限正则.*采纳/);
    assert.equal(target.listConversations().length, 0);
    const { conversation } = transfer(false);
    const copy = exportWriting(target, { conversationId: conversation.id, expectedContentRevision: conversation.contentRevision });
    const [book] = copy.worldbooks;
    assert.equal(book.data.entries[0].group, 'a,b');
    assert.equal(copy.writing.research.facts[0].category, 'location');
    assert.notEqual(book.id, pack.worldbooks[0].id);
    assert.deepEqual(book.data, pack.worldbooks[0].data);
    const saved = copy.writing.worldInfo;
    assert.deepEqual(saved, copy.writing.scenes[0].worldInfo);
    assert.deepEqual(Object.keys(saved.state), [book.id + ':7']);
    const imported = [{ ...book, revision: 1 }];
    assert.deepEqual(ids(imported, [], saved), ['7', '9']);
    assert.deepEqual(ids(imported, [intent], { ...saved, turnIndex: 3 }), []);
    assert.deepEqual(ids(imported, [intent], { ...saved, turnIndex: 4 }), ['7', '9']);
    for (const mutate of [
        data => delete data.tavern, data => data.tavern = 'true', data => data.entries[0].keys = ['/(a+)+$/'],
        data => data.entries[0].secondaryKeys = ['/(?=.)/'], data => data.entries[0].delay = -1, data => data.entries[0].delay = 2,
        data => data.entries[0].group = 'a,,b', data => data.entries[0].group = 'a, a',
        data => data.entries[0].groupWeight = 0, data => data.entries[0].groupOverride = 1,
        data => data.entries[0].extensions = {}, data => data.entries[1].excludeRecursion = true,
        data => data.entries[1].content = '{{setvar::x::1}}', data => data.entries[0].regex = true,
    ]) {
        const bundle = structuredClone(pack);
        mutate(bundle.worldbooks[0].data);
        for (const preview of [true, false]) assert.throws(() => importWriting(target, { bundle, preview }), { status: 422 });
    }
    assert.equal(target.listConversations().length, 1);
});

test('Tavern scoring, overrides, sticky winners, NOT_ALL, recursion phases and exclusion use native and card fields', async t => {
    const f = await fixture(t);
    await f.external({
        high: { group: '甲', order: 100, constant: true, content: '落选' },
        low: { group: '甲', order: 2, groupOverride: true, constant: true, content: '落选' },
        winner: { group: '甲', order: 3, groupOverride: true, key: ['汽笛'], content: '雾起', sticky: 2 },
        second: { group: '乙', useGroupScoring: true, order: 10, groupOverride: true, key: ['汽笛'], content: '落选' },
        best: { group: '乙', useGroupScoring: true, key: ['汽笛'], keysecondary: ['/port/i'], content: '靠岸' },
        no: { key: ['雾起'], excludeRecursion: true, content: '落选' },
        blocked: { key: ['靠岸'], preventRecursion: true, content: '晴天' },
        hidden: { key: ['晴天'], content: '落选' },
        first: { key: ['/雾./'], delayUntilRecursion: true, content: '小船' },
        last: { key: ['小船'], keysecondary: ['夜', '风'], selectiveLogic: 1, delayUntilRecursion: 5, content: '归航' },
        previous: { key: ['旧事'], scanDepth: 1, content: '落选' },
        zeroDepth: { key: ['雾起'], scanDepth: 0, content: '落选' },
    });
    const project = () => f.project({ characterIds: [], worldbookIds: ['航海志'] });
    await assert.rejects(project(), field('worldbook.entry.delayUntilRecursion'));
    await f.settings({ world_info_recursive: true, world_info_max_recursion_steps: 5 });
    const all = books(await project());
    assert.equal(all[0].data.maxRecursion, 4);
    const history = ['旧事', '汽笛 PORT 夜'];
    const hit = selectWorldInfo(all, { history });
    assert.deepEqual(hit.entries.map(e => [e.id, e.activationRound]), [
        ['winner', 0], ['best', 0], ['blocked', 1], ['first', 1], ['last', 3],
    ]);
    const state = { '0:winner': hit.effects.find(e => e.entryId === 'winner').value };
    assert.ok(ids(all, [], { turnIndex: 1, state }).includes('winner'));
    assert.ok(!ids(all, [...history, '风']).includes('last'));
    await f.settings({ world_info_recursive: true, world_info_max_recursion_steps: 3 });
    assert.ok(!ids(books(await project()), history).includes('last'));
});

test('regex delimiters override case and word settings, other keys stay literal, work is bounded', () => {
    const select = (key, text, tavern = true) => ids([{ id: 'x', revision: 1, data: { tavern,
        entries: [{ id: 'k', keys: [key], caseSensitive: true, matchWholeWords: true }] } }], [text]);
    for (const [key, yes, no] of [
        ['/^(?:港|雾)口?\\s+[a-z]+$/im', '海\n港口 AbC', '港口 A4'],
        ['/\\bA\\/B\\b/i', 'a/b!', 'a/bc'], ['/星.{2}夜/u', '星✨🌟夜', '星🌟夜'],
        ['/a.*b/s', 'a\nb', 'b\na'], ['/a/y', 'ab', 'ba'], ['/\\d{2,4}$/', '港33', '港3'],
        ['a.b', 'a.b', 'aXb'], ['/a/i', 'CAT', '狗'],
    ]) {
        assert.deepEqual(select(key, yes), ['k'], key);
        assert.deepEqual(select(key, no), [], key);
    }
    assert.deepEqual(select('/a/i', 'A', false), []);
    assert.throws(() => select('/a*a*a*a*a*a*a*a*a*a*b/', 'a'.repeat(500000)), field('worldbook.keys.regex'));
});

test('weighted draws replay with a fixed seed, override precedes probability and decorators stay out of prompts', async t => {
    const f = await fixture(t);
    const entry = { key: [], content: '@@activate\n常驻', group: '抽取' };
    const project = async entries => {
        await f.external(entries);
        return books(await f.project({ characterIds: [], worldbookIds: ['航海志'] }));
    };
    const all = await project({
        rare: { ...entry, groupWeight: 1 }, often: { ...entry, groupWeight: 9 },
        disabled: { constant: true, content: '@@dont_activate\n不要注入' },
    });
    const wins = new Set();
    for (let seed = 0; seed < 64; seed++) {
        const draw = selectWorldInfo(all, { seed });
        assert.deepEqual(draw, selectWorldInfo(all, { seed }));
        assert.deepEqual(draw.entries.map(e => e.content), ['常驻']);
        wins.add(draw.entries[0].id);
    }
    assert.deepEqual(wins, new Set(['rare', 'often']));
    const none = await project({ chosen: { ...entry, groupOverride: true, probability: 0 }, fallback: entry });
    assert.deepEqual(ids(none, []), []);
    await assert.rejects(project({ bad: { content: '@@unknown\n正文' } }), field('worldbook.entry.decorators'));
});

test('unsafe syntax, scripts, duplicate IDs, invalid flags and missing timing consent fail before create', async t => {
    const f = await fixture(t);
    await f.card(3);
    await assert.rejects(f.project({ useWritingWorldInfo: 'true' }), field('useWritingWorldInfo'));
    await assert.rejects(f.project({ useWritingTiming: false }), field('worldbook.entry.sticky'));
    for (const key of ['/(a+)+$/', '/(a|aa)+/', '/(a)\\1/', '/(?<=x)y/', '/[x/', '/a/ii', '/a/q', '/a{9999}/', '/' + 'a'.repeat(255) + '/']) {
        await f.card(2, { ...embedded, entries: [{ ...beacon, secondary_keys: [key] }] });
        await assert.rejects(f.project(), field('worldbook.keys.regex'), key);
    }
    await f.card(2, { ...embedded, entries: [beacon, beacon] });
    await assert.rejects(f.project(), field('worldbook.entry'));
    await f.card(2, embedded, { regex_scripts: [{ disabled: false }] });
    await assert.rejects(f.project(), field('character.extensions.regex_scripts'));
    for (const [extensions, expected] of [
        [{ delay: 1.5 }, 'delay'], [{ vectorized: true }, 'vectorized'], [{ automation_id: 'test' }, 'automationId'],
        [{ group: 'a,,b' }, 'group'], [{ group: 'a, a' }, 'group'],
        [{ scan_depth: -1 }, 'scanDepth'], [{ group_weight: 10001 }, 'groupWeight'],
    ]) {
        await f.card(3, { ...embedded, entries: [{ ...beacon, extensions }] });
        await assert.rejects(f.project(), field('worldbook.entry.' + expected));
    }
});
