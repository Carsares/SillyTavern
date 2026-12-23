import test from 'node:test';
import assert from 'node:assert/strict';
import { createWritingActions } from '../public/modern/actions/writing.js';
import { renderContext, renderContextItems } from '../public/modern/components/writing-context.js';
import { createContextHistory } from '../public/modern/routes/writing-context.js';

const evil = '<script>alert(1)</script>';
const context = (changes = {}) => ({
    version: 1, kind: 'direct', mode: 'chat',
    messages: [{ role: 'system', source: 'world', content: evil }, { role: 'user', source: 'memory', content: '旧事', clipped: true }],
    skills: [evil], estimatedTokens: 1560, budget: { workingBudget: 4096, hardInputBudget: 6912, safetyTokens: 256 },
    omitted: [{ source: 'memory', reason: 'budget' }, { source: 'memory', reason: 'budget' }], truncated: false, ...changes,
});
const writing = { scenes: [{ id: 's', title: evil }], timeline: { branches: [{ data: { scenes: [{ id: 'old', title: '旧线' }] } }] } };

test('详情转义全部内容，并说明预算、省略、裁剪和截断', () => {
    const html = renderContext(context());
    assert.doesNotMatch(html, /<script>/);
    for (const text of ['1,560', '4,096', '6,912', '场景记忆（超出上下文预算） 2 段', '发送前已裁剪', '命中 1 段']) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /只显示一部分|完整提示词/);
    const text = renderContext(context({ mode: 'text', prompt: evil, truncated: true }));
    assert.match(text, /文本补全/);
    assert.match(text, /合并后的完整提示词/);
    assert.match(text, /只显示一部分/);
    assert.doesNotMatch(text, /<script>/);
    const list = renderContextItems([{ turnId: '"><b>', kind: evil, sceneId: 's' }, { turnId: '2', kind: 'plan', sceneId: 'old' }, { turnId: '3', kind: 'direct', sceneId: 'gone' }], writing);
    assert.doesNotMatch(list, /<script>|<b>/);
    assert.match(list, /调度 · 旧线/);
    assert.match(list, /已移除的场景/);
});

test('按游标翻页，拒绝其他作品或缺少快照的记录', async () => {
    const urls = [];
    let turn = { id: 't/2', conversationId: 'work/1', writingContext: context() };
    const actions = createWritingActions({ apiFetch: async url => {
        urls.push(url.replace(/^.*\/v1/, ''));
        return url.includes('/turns/') ? turn : { items: [{ turnId: 't' }, null], nextBefore: 9 };
    } });
    assert.deepEqual(await actions.contexts('work/1'), { items: [{ turnId: 't' }], nextBefore: 9 });
    await actions.contexts('work/1', 9);
    assert.equal((await actions.context('work/1', 't/2')).kind, 'direct');
    assert.deepEqual(urls, ['/conversations/work%2F1/writing-contexts?limit=30', '/conversations/work%2F1/writing-contexts?limit=30&before=9', '/turns/t%2F2']);
    await assert.rejects(actions.context('work/1', 't'), /不属于当前作品/);
    turn = { ...turn, id: 't', conversationId: 'other' };
    await assert.rejects(actions.context('work/1', 't'), /不属于当前作品/);
    turn = { conversationId: 'work/1' };
    await assert.rejects(actions.context('work/1', 't'), /不完整/);
});

function history() {
    const controls = new Map();
    const calls = [];
    const find = selector => {
        if (!controls.has(selector)) {
            controls.set(selector, {
                innerHTML: '', textContent: '', focus() {}, querySelectorAll: () => [],
                insertAdjacentHTML(position, html) { this.innerHTML += html; },
            });
        }
        return controls.get(selector);
    };
    const queue = (...args) => {
        const gate = Promise.withResolvers();
        calls.push({ args, ...gate });
        return gate.promise;
    };
    const view = { draft: { id: 'one', writing } };
    return { calls, view, part: name => find(`[data-context="${name}"]`), more: find('[data-context-action="more"]'), panel: createContextHistory({ find, view, api: { contexts: queue, context: queue } }) };
}

test('打开前不请求，加载更早时追加记录', async () => {
    const { calls, part, more, panel } = history();
    assert.equal(calls.length, 0);
    const first = panel.handle({ dataset: { contextAction: 'load' } });
    calls[0].resolve({ items: [{ turnId: 'a', kind: 'direct', sceneId: 's' }], nextBefore: 5 });
    await first;
    assert.equal(more.hidden, false);
    const second = panel.handle({ dataset: { contextAction: 'more' } });
    assert.deepEqual(calls[1].args, ['one', 5]);
    calls[1].resolve({ items: [{ turnId: 'b', kind: 'direct', sceneId: 's' }], nextBefore: null });
    await second;
    assert.match(part('list').innerHTML, /"a"[\s\S]*"b"/);
    assert.equal(more.hidden, true);
});

test('切换作品或改选记录后，迟到的响应不显示', async () => {
    const { calls, view, part, panel } = history();
    const list = panel.handle({ dataset: { contextAction: 'load' } });
    panel.reset();
    view.draft = { id: 'two', writing };
    calls[0].resolve({ items: [{ turnId: 'a', kind: 'direct', sceneId: 's' }], nextBefore: null });
    await list;
    assert.equal(part('list').innerHTML, '');
    const slow = panel.handle({ dataset: { contextTurn: 'slow' } });
    const fast = panel.handle({ dataset: { contextTurn: 'fast' } });
    calls[2].resolve(context({ kind: 'review' }));
    await fast;
    calls[1].resolve(context({ kind: 'plan' }));
    await slow;
    assert.match(part('detail').innerHTML, /审稿/);
    assert.doesNotMatch(part('detail').innerHTML, /调度/);
    const failed = panel.handle({ dataset: { contextTurn: 'x' } });
    calls[3].reject(new Error('读取中断'));
    await failed;
    assert.match(part('status').textContent, /读取失败/);
    assert.equal(part('detail').innerHTML, '');
});
