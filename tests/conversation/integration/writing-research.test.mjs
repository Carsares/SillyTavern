import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prepareWriting } from '../../../src/conversation/workspace/writing.js';
import { startFixture } from './fixture.mjs';

const cards = [
    { kind: 'character', name: '林舟', data: { description: '听见汽笛就数秒。' } },
    { kind: 'character', name: '沈遥', data: { description: '左手腕有旧伤。' } },
];
const book = { kind: 'worldbook', name: '站志', data: { entries: [
    { id: 'vault', constant: true, content: '站长室藏有密库。' },
] } };
// Scene order deliberately differs from lexical ID order.
const station = { id: 'station', title: '候车', text: '两人在站台相遇。' };
const office = { id: 'office', title: '问询', text: '门外响起脚步声。' };

function fact(id, text, fields = {}) {
    return { id, kind: 'canon', text, source: '', quote: '', url: '', at: '2026-12-01T00:00:00.000Z',
        fromSceneId: '', visibleTo: null, overrides: '', ...fields };
}

const original = fact('surname', '林舟只知道来客姓沈。', {
    source: '《夜车》第三章', quote: '她只报了一个姓。', url: 'https://example.invalid/train/3',
});

async function fixture(t) {
    const app = await startFixture();
    t.after(() => app.close());
    const { services } = app.application;
    const { build } = prepareWriting(services, {
        title: '私稿：失窃的账本', characters: cards, worldbooks: [book], connectionId: app.connection.id,
        writing: { version: 1, kind: 'fanfic', brief: '幕后主使是站长。', activeSceneId: station.id, scenes: [station, office],
            sources: { characterIds: cards.map(card => card.name + '.png'), worldbookIds: [book.name] } },
    });
    const { id } = services.store.createConversationWithResources(build);
    const path = `/conversations/${id}`;
    let saved = await app.snapshot(id);
    const [lin, shen] = saved.resources.find(resource => resource.kind === 'group').data.members;
    const research = {
        strict: true, publicBrief: '末班车即将开出。', aliases: [{ actorId: shen, label: '沈女士' }],
        facts: [
            original,
            fact('receipt', '收据是伪造的。', { visibleTo: [shen], source: '柜台密档', quote: '印章缺角。' }),
            fact('key', '钥匙藏在花盆下。', { visibleTo: [], fromSceneId: station.id }),
            fact('card', '林舟曾看过沈遥名片，知道真名。', {
                kind: 'adaptation', visibleTo: [lin], fromSceneId: office.id, overrides: original.id,
            }),
            fact('clock', '怀表可能慢了五分钟。', { kind: 'pending', source: '未核实的口供' }),
        ],
    };
    async function api(route, body, status = 200) {
        const response = await app.api(route, body);
        assert.equal(response.status, status, `${route}: ${JSON.stringify(response.value.error)}`);
        return response.value;
    }
    async function unchanged() {
        const after = await api(path);
        assert.deepEqual(after, { ...saved, id: after.id });
    }
    async function save(patch, invalidField) {
        const writing = { ...saved.settings.writing, ...patch };
        const expectedContentRevision = saved.conversation.contentRevision;
        const result = await api(path + '/commands', {
            type: 'conversation.configure', expectedContentRevision, settings: { writing },
        }, invalidField ? 422 : 200);
        if (invalidField) {
            assert.deepEqual(result.error.details.fields, [`writing.research.${invalidField}`]);
        } else {
            assert.equal(result.conversation.contentRevision, expectedContentRevision + 1);
            assert.deepEqual(result.settings.writing, writing);
            saved = result;
        }
        await unchanged();
    }
    async function run(kind, actorId) {
        const writing = saved.settings.writing;
        const scene = writing.scenes.find(item => item.id === writing.activeSceneId);
        const brief = actorId && writing.research?.strict ? writing.research.publicBrief : writing.brief;
        const content = `作品简述：${brief}\n正文：${scene.text}\n导演指令：留意车票。`;
        const previous = app.captured.length;
        const { turnId } = await api(path + '/turns', {
            type: 'auxiliary', clientRequestId: randomUUID(), expectedContentRevision: saved.conversation.contentRevision,
            content, writingTask: { kind, actorId, sceneId: scene.id },
        }, 202);
        await app.wait(turnId);
        const turn = await api(`/turns/${turnId}`);
        assert.equal(turn.status, 'completed', JSON.stringify(turn.error));
        assert.equal(turn.content, 'Local answer');
        assert.equal(app.captured.length, previous + 1);
        const { messages } = app.captured[previous].body;
        const text = message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('');
        assert.deepEqual(messages.filter(message => message.role === 'user').map(text), [content]);
        return messages.map(text).join('\n');
    }
    return { lin, shen, research, save, run, unchanged, api };
}

test('strict viewpoints isolate aliases, card details and evidence until the named actor learns the adaptation', async t => {
    const { lin, shen, research, save, run, unchanged } = await fixture(t);
    await save({ research });
    const first = await run('direct', lin);
    assert.match(first, /沈女士/);
    assert.match(first, /林舟只知道来客姓沈/);
    assert.match(first, /听见汽笛就数秒/);
    assert.doesNotMatch(first, /沈遥|名片|左手腕|收据|柜台密档|印章缺角|钥匙|怀表|未核实的口供|密库|幕后主使|失窃的账本/);

    const owner = await run('direct', shen);
    assert.match(owner, /沈遥/);
    assert.match(owner, /左手腕有旧伤/);
    assert.match(owner, /收据是伪造的/);
    assert.doesNotMatch(owner, /数秒|名片|钥匙|怀表|密库|幕后主使/);

    await save({ activeSceneId: office.id });
    const later = await run('direct', lin);
    assert.match(later, /林舟曾看过沈遥名片，知道真名/);
    assert.doesNotMatch(later, /林舟只知道来客姓沈|左手腕|收据|柜台密档|印章缺角|钥匙|怀表|密库/);
    const other = await run('direct', shen);
    assert.match(other, /林舟只知道来客姓沈/);
    assert.doesNotMatch(other, /名片/);
    await unchanged();
});

test('narration and composition respect scene order while review retains original evidence and pending questions', async t => {
    const { research, save, run, unchanged } = await fixture(t);
    await save({ research });
    for (const kind of ['direct', 'compose']) {
        const prompt = await run(kind);
        assert.match(prompt, /林舟只知道来客姓沈/);
        assert.match(prompt, /收据是伪造的/);
        assert.match(prompt, /钥匙藏在花盆下/);
        assert.match(prompt, /站长室藏有密库/);
        assert.doesNotMatch(prompt, /名片|怀表|未核实的口供/);
    }
    assert.doesNotMatch(await run('review'), /名片/);
    await save({ activeSceneId: office.id });
    const composed = await run('compose');
    assert.match(composed, /林舟曾看过沈遥名片/);
    assert.match(composed, /钥匙藏在花盆下/);
    assert.doesNotMatch(composed, /怀表|未核实的口供/);
    const review = await run('review');
    assert.match(review, /待确认[^\n]*疑点[^\n]*怀表可能慢了五分钟/);
    assert.match(review, /作者改编[^\n]*覆盖原作[^\n]*林舟曾看过沈遥名片/);
    for (const evidence of [original.text, original.source, original.quote, original.url, '柜台密档', '印章缺角', '未核实的口供']) {
        assert.ok(review.includes(evidence), evidence);
    }
    await unchanged();
});

test('legacy works keep real names and worldbooks, strict mode alone disables actor worldbooks', async t => {
    const { lin, research, save, run, unchanged } = await fixture(t);
    const legacy = await run('direct', lin);
    assert.match(legacy, /沈遥/);
    assert.match(legacy, /站长室藏有密库/);
    assert.doesNotMatch(legacy, /左手腕|沈女士/);
    await save({ research: { ...research, strict: false } });
    const relaxed = await run('direct', lin);
    assert.match(relaxed, /站长室藏有密库/);
    assert.match(relaxed, /沈女士/);
    assert.doesNotMatch(relaxed, /沈遥|收据|钥匙|名片|怀表/);
    await save({ research });
    assert.doesNotMatch(await run('direct', lin), /密库/);
    await unchanged();
});

test('unsafe links and out-of-work research references reject the entire manuscript edit', async t => {
    const { research, save, api } = await fixture(t);
    const outsider = await api('/resources', { kind: 'character', name: '别作旅客', data: { description: '未登车。' } }, 201);
    await save({ research });
    for (const [id, field, value] of [
        ['surname', 'url', 'javascript:alert(1)'], ['surname', 'url', 'data:text/html,unsafe'],
        ['receipt', 'visibleTo', [outsider.id]], ['card', 'fromSceneId', 'missing'],
        ['surname', 'overrides', 'receipt'], ['card', 'overrides', 'clock'],
    ]) {
        const invalid = structuredClone(research);
        invalid.facts.find(item => item.id === id)[field] = value;
        await save({ brief: '不应写入', research: invalid }, `facts.${field}`);
    }
    await save({ brief: '不应写入', research: { ...research, aliases: [{ actorId: outsider.id, label: '旅客' }] } }, 'aliases');
});

test('scene memories follow author confirmation, audience and scene order across branch switches', async t => {
    const { lin, shen, research, save, run, unchanged } = await fixture(t);
    const memory = { text: '红伞夹层有一张底片。', sourceText: station.text, visibleTo: [shen] };
    const progress = { rotation: 1, location: '北站三楼', relationships: '师生失和', notes: '银匙已丢失' };
    const first = { ...station, memory, progress };
    const future = { id: 'exit', title: '出站', text: '未来正文', progress: { ...progress, location: '南站地下室' },
        memory: { text: '终点暗号', sourceText: '未来正文', visibleTo: null } };
    const current = { ...office, memory: { text: '本场暗号', sourceText: office.text, visibleTo: null } };
    const main = { kind: 'fanfic', brief: '追查失物', scenes: [first, current, future], activeSceneId: office.id,
        research: { ...research, facts: [original] } };
    const side = { ...structuredClone(main), brief: '名片支线私稿', research };
    side.scenes[0].memory.text = '名片背面写着邮编。';
    side.scenes[0].progress.notes = '已取得皮箱';
    const at = '2026-12-01T00:00:00.000Z';
    const checkpoint = { id: 'backup', branchId: 'side', name: '存档', at, data: { ...side, brief: '存档密语' } };
    const timeline = { id: 'main', name: '主线', branches: [{ id: 'side', name: '支线', at, data: side }], checkpoints: [checkpoint] };
    await save({ ...main, timeline });
    const actor = await run('direct', lin);
    assert.match(actor, /林舟只知道来客姓沈/);
    assert.doesNotMatch(actor, /沈遥|名片|底片|北站三楼|师生失和|银匙|暗号|未来正文|南站地下室|存档密语/);
    const owner = await run('direct', shen);
    assert.match(owner, /底片/);
    assert.doesNotMatch(owner, /名片|北站三楼|师生失和|银匙|暗号|未来正文|南站地下室|存档密语/);
    for (const kind of ['compose', 'review']) {
        const prompt = await run(kind);
        for (const detail of ['底片', progress.location, progress.relationships, progress.notes]) assert.ok(prompt.includes(detail), detail);
        assert.match(prompt, /记忆知情范围[^\n]*沈遥/);
        assert.doesNotMatch(prompt, /名片|皮箱|暗号|未来正文|南站地下室|存档密语/);
    }

    await save({ ...side, timeline: { id: 'side', name: '支线', branches: [{ id: 'main', name: '主线', at, data: main }], checkpoints: [checkpoint] } });
    assert.match(await run('direct', lin), /林舟曾看过沈遥名片/);
    const alternate = await run('review');
    assert.match(alternate, /邮编/);
    assert.doesNotMatch(alternate, /底片|银匙|存档密语/);
    await save({ ...main, timeline });
    assert.doesNotMatch(await run('direct', lin), /名片|邮编|皮箱/);

    const edited = { ...first, text: '两人在雨中相遇。' };
    await save({ scenes: [edited, current, future] });
    assert.doesNotMatch(await run('direct', shen), /底片/);
    assert.doesNotMatch(await run('review'), /底片/);
    for (const visibleTo of [[], null]) {
        await save({ scenes: [{ ...edited, memory: { ...memory, sourceText: edited.text, visibleTo } }, current, future] });
        assert.equal((await run('direct', lin)).includes('底片'), visibleTo === null);
        assert.match(await run('direct'), /底片/);
    }
    await unchanged();
});
