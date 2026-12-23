/* global globalThis */
import test from 'node:test';
import assert from 'node:assert/strict';
import { FACT_CATEGORIES } from '../public/shared/conversation/writing-panel.js';
import { disclosureWarning, factCategories, groupFacts, progressEntries } from '../public/modern/actions/writing-ledger.js';
import { renderFacts, renderProgress, renderResearch } from '../public/modern/components/writing-research.js';
import { createResearch } from '../public/modern/routes/writing-research.js';

const actors = [{ id: 'lin', name: '林舟' }, { id: 'shen', name: '沈遥' }];
const at = '2026-01-01T00:00:00.000Z';
const fact = (id, text, extra = {}) => ({
    id, kind: 'canon', text, source: '', quote: '', url: '', at, fromSceneId: '', visibleTo: [], overrides: '', ...extra,
});

function work() {
    return {
        id: 'work-1', title: '雨夜来信', contentRevision: 3, connectionId: 'model-a', characters: actors,
        writing: {
            kind: 'original', brief: '', activeSceneId: 'pier',
            sources: { characterIds: [], worldbookIds: [] },
            scenes: [
                { id: 'pier', title: '码头', text: '有船靠岸。', progress: { rotation: 0, location: '雾港码头', relationships: '', notes: '<铜哨>' } },
                { id: 'tower', title: '灯塔', text: '灯亮了。', memory: { text: '林舟认出了来客。', visibleTo: ['lin'], sourceText: '灯亮了。' } },
            ],
            research: {
                strict: true, publicBrief: '', aliases: [],
                facts: [
                    fact('old', '灯塔整点敲钟', { visibleTo: null }),
                    fact('later', '收据是伪造的', { category: 'secret', fromSceneId: 'tower', visibleTo: ['shen'] }),
                    fact('doubt', '渡轮已经沉没', { kind: 'pending', category: 'event', source: '港口志' }),
                    fact('bond', '两人是旧识', { kind: 'adaptation', category: 'relationship', fromSceneId: 'pier', visibleTo: ['lin'] }),
                ],
            },
            timeline: { id: 'main', name: '主线', checkpoints: [], branches: [{ id: 'b', name: '支线', at, data: { research: { facts: [fact('x', '支线专属设定')] } } }] },
        },
    };
}

const ids = groups => groups.flatMap(group => group.facts.map(item => item.id));

test('filters one line by text, category, state and audience without touching legacy facts', () => {
    const { writing } = work();
    const before = structuredClone(writing);
    const find = filter => ids(groupFacts(writing, filter, actors));
    assert.deepEqual([...factCategories.keys()], [...FACT_CATEGORIES]);
    assert.deepEqual(find(), ['old', 'later', 'doubt', 'bond']);
    assert.deepEqual(find({ query: ' 港口志  渡轮 ' }), ['doubt']);
    assert.deepEqual(find({ query: '沈遥' }), ['later']);
    assert.deepEqual(find({ query: '支线专属' }), []);
    assert.deepEqual(find({ category: 'none' }), ['old']);
    assert.deepEqual(find({ category: 'secret' }), ['later']);
    assert.deepEqual(find({ state: 'later' }), ['later']);
    assert.deepEqual(find({ state: 'pending' }), ['doubt']);
    assert.deepEqual(find({ access: 'author' }), ['doubt']);
    assert.deepEqual(find({ access: 'public' }), ['old']);
    assert.deepEqual(find({ access: 'actor:lin' }), ['old', 'bond']);
    assert.deepEqual(writing, before);
});

test('groups by scene order and category, keeping missing scenes visible', () => {
    const { writing } = work();
    writing.research.facts.push(fact('lost', '来自已删场景', { fromSceneId: 'gone' }));
    assert.deepEqual(groupFacts(writing, { group: 'timeline' }).map(({ label, facts }) => [label, facts.map(item => item.id)]), [
        ['全程', ['old', 'doubt']], ['自 1 · 码头 起', ['bond']], ['自 2 · 灯塔 起', ['later']], ['场景缺失', ['lost']],
    ]);
    assert.deepEqual(groupFacts(writing, { group: 'category' }).map(item => item.label), ['关系', '事件', '秘密', '未分类']);
});

test('summarizes progress and memory with their audience and escapes author text', () => {
    const { writing } = work();
    const entries = progressEntries(writing);
    assert.deepEqual(entries.map(item => [item.key, item.category, item.visibleTo]), [
        ['0:location', 'location', []], ['0:notes', 'item', []], ['1:memory', 'event', ['lin']],
    ]);
    writing.scenes[1].text += '风停了。';
    assert.equal(progressEntries(writing, { category: 'event' })[0].stale, true);
    assert.deepEqual(progressEntries(writing, { query: '灯塔' }).map(item => item.key), ['1:memory']);
    const html = renderProgress(entries, actors);
    assert.match(html, /&lt;铜哨&gt;/);
    assert.doesNotMatch(html, /<铜哨>/);
    writing.research.facts[1].text = '<img src=x>';
    assert.doesNotMatch(renderFacts(writing, actors, false, { group: 'timeline' }), /<img/);
    assert.doesNotMatch(renderFacts(writing, actors, true), /<button/);
});

test('warns only when a secret or restricted fact becomes public', () => {
    const restricted = { kind: 'canon', category: '', visibleTo: ['lin'] };
    const open = { ...restricted, visibleTo: null };
    const secret = { ...open, category: 'secret' };
    assert.equal(disclosureWarning(restricted, open), '');
    assert.equal(disclosureWarning(open), '');
    assert.equal(disclosureWarning(open, open), '');
    assert.equal(disclosureWarning(secret, secret), '');
    assert.match(disclosureWarning(open, restricted), /公开/);
    assert.match(disclosureWarning(secret), /秘密/);
    assert.match(disclosureWarning(secret, open), /秘密/);
    assert.match(disclosureWarning(secret, { ...secret, kind: 'pending' }), /秘密/);
});

function openPanel(t, draft = work(), extra = {}) {
    const controls = new Map();
    const element = () => ({
        value: '', textContent: '', innerHTML: '', dataset: {}, children: [], validity: {},
        classList: { toggle() {} }, addEventListener() {}, replaceChildren() { this.innerHTML = ''; }, focus() {}, select() {}, close() {},
        querySelectorAll: () => [], closest: () => element(),
    });
    const find = selector => {
        if (!controls.has(selector)) controls.set(selector, element());
        return controls.get(selector);
    };
    const confirms = [];
    const searches = [];
    const f = {
        view: { draft, connections: [], busy: '', dirty: false, conflict: false }, answer: true, confirms, searches, find,
        field: name => find(`[data-research-field="${name}"]`), part: name => find(`[data-research="${name}"]`),
        input(name, value) {
            f.field(name).value = value;
            f.panel.handleInput({ value, dataset: { researchField: name } });
        },
        click: (action, id = '') => f.panel.handleAction(action, { dataset: { researchId: id } }),
        facts: () => draft.writing.research?.facts,
    };
    const previous = globalThis.window;
    globalThis.window = { confirm: message => { confirms.push(message); return f.answer; } };
    t.after(() => {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    });
    f.panel = createResearch({
        find, view: f.view, pendingChanged() {}, changed() { f.view.dirty = true; },
        api: { characters: async () => actors, searchResearch: async (provider, query) => { searches.push([provider, query]); return []; } },
        ...extra,
    });
    f.panel.open();
    return f;
}

test('a new secret stays private until the author confirms, and undo restores the previous research', async t => {
    const draft = work();
    delete draft.writing.research;
    const f = openPanel(t, draft);
    f.input('kind', 'canon');
    f.input('text', '收据是伪造的');
    f.input('visibility', 'public');
    f.input('category', 'secret');
    assert.equal(f.field('visibility').value, 'author');
    f.input('visibility', 'public');
    f.answer = false;
    await f.click('apply');
    assert.match(f.confirms[0], /秘密/);
    assert.equal(f.facts(), undefined);
    f.input('visibility', 'author');
    await f.click('apply');
    assert.equal(f.confirms.length, 1);
    assert.equal(f.facts()[0].category, 'secret');
    assert.deepEqual(f.facts()[0].visibleTo, []);
    await f.click('undo');
    assert.equal(draft.writing.research, undefined);
});

test('editing keeps unknown fields, clears a category cleanly and undo survives a cancelled deletion', async t => {
    const f = openPanel(t);
    f.facts()[1].extra = 1;
    await f.click('edit', 'later');
    assert.equal(f.field('category').value, 'secret');
    f.input('category', '');
    f.input('visibility', 'author');
    await f.click('apply');
    assert.equal(Object.hasOwn(f.facts()[1], 'category'), false);
    assert.equal(f.facts()[1].extra, 1);
    f.answer = false;
    await f.click('delete', 'old');
    assert.equal(f.facts().length, 4);
    f.answer = true;
    await f.click('undo');
    assert.equal(f.facts()[1].category, 'secret');

    f.facts()[3].overrides = 'old';
    await f.click('delete', 'old');
    assert.deepEqual(f.facts().map(item => item.overrides), ['', '', '']);
    await f.click('undo');
    assert.equal(f.facts()[3].overrides, 'old');
    // 之后条目另有变化时不再撤销。
    await f.click('delete', 'doubt');
    f.facts()[0].text += '。';
    await f.click('undo');
    assert.equal(f.facts().length, 3);
});

test('collects progress as a private doubt and reuses the scene list to locate it', async t => {
    const f = openPanel(t);
    await f.click('collect', '0:location');
    assert.equal(f.panel.pending, true);
    await f.click('apply');
    const added = f.facts().at(-1);
    assert.deepEqual([added.kind, added.category, added.fromSceneId, added.visibleTo, added.text], ['pending', 'location', 'pier', [], '雾港码头']);
    let clicked = 0;
    f.find('[data-writing-scenes]').children = [{ dataset: { writingScene: 'tower' }, click() { clicked++; } }];
    await f.click('locate', 'tower');
    assert.equal(clicked, 1);
});

test('filters stay out of the work and a brought-in question is searched only after confirmation', async t => {
    const f = openPanel(t);
    f.input('filter-query', '沉没');
    assert.equal(f.part('count').textContent, '考据条目 · 1 / 4');
    assert.equal(f.view.dirty, false);
    assert.equal(f.panel.pending, false);
    f.field('provider').value = 'tavily';
    assert.equal(f.panel.ask('林舟的收据怎么写？'), true);
    assert.deepEqual(f.searches, []);
    f.answer = false;
    await f.click('search');
    assert.match(f.confirms.at(-1), /人物名称/);
    assert.deepEqual(f.searches, []);
    f.panel.ask('旧式灯塔如何报时？');
    await f.click('search');
    assert.equal(f.confirms.length, 1);
    assert.deepEqual(f.searches, [['tavily', '旧式灯塔如何报时？']]);
});

test('every rendered control used by the panel exists once', () => {
    const html = renderResearch();
    const found = [...html.matchAll(/data-research(?:-field|-action)?="[^"]+"/g)].map(match => match[0]);
    assert.equal(new Set(found).size, found.length);
    for (const name of ['query', 'provider', 'category', 'filter-query', 'filter-access', 'ask-connection']) assert.ok(found.includes(`data-research-field="${name}"`));
    for (const name of ['undo', 'filter-reset', 'ask-model', 'ask-local', 'ask-stop', 'ask-resume', 'ask-clear', 'ask-undo']) assert.ok(found.includes(`data-research-action="${name}"`));
    for (const name of ['ask-status', 'ask-stale', 'ask-items', 'progress', 'progress-count', 'facts', 'count']) assert.ok(found.includes(`data-research="${name}"`));
});
