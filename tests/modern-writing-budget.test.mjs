import test from 'node:test';
import assert from 'node:assert/strict';
import { compileContext } from '../public/shared/conversation/assembly/index.js';
import { countWritingTokens, isCalibratedWritingModel, measureWritingText, writingCalibration, WRITING_METHOD } from '../public/shared/conversation/tokens/writing-calibration.js';
import { memoryBlocks, prepareWritingTask } from '../src/conversation/runtime/writing.js';
import { writingContext } from '../src/conversation/runtime/writing-context.js';
import { planContent } from '../public/modern/actions/writing-plan.js';
import { directorContent } from '../public/modern/actions/writing-director.js';

test('中文、英文、罕字、标点、组合符、转义及媒体按实际序列化形态计入', () => {
    for (const model of ['grok-4', 'grok-4.1', 'grok-chat-plus', 'grok-composer']) assert.ok(isCalibratedWritingModel(model));
    assert.ok(!isCalibratedWritingModel('unknown'));
    assert.equal(measureWritingText('正文'), 3);
    assert.equal(measureWritingText('abc!'), 3);
    assert.equal(measureWritingText('，。'), 3);
    assert.equal(measureWritingText('𠮷😀'), 8);
    assert.equal(measureWritingText('㐀'), 3);
    assert.ok(measureWritingText('e\u0301') > measureWritingText('e'));
    const count = (content, tools = []) => countWritingTokens({ messages: [{ role: 'user', content }], tools }, { image: 333 }).tokens;
    assert.ok(count('\n"\\') > count('abc'));
    assert.ok(count('标题', [{ name: 'tool' }]) > count('标题'));
    assert.ok(count([{ type: 'image' }]) >= 333);
    assert.ok(countWritingTokens({ mode: 'text', messages: [], prompt: '模板'.repeat(100) }).tokens > 300);
    assert.equal(writingCalibration(WRITING_METHOD, {}).calibrated, false);
    assert.equal(writingCalibration('utf8-conservative-estimate', { inputTokens: 10 }).calibrated, false);
    assert.equal(writingCalibration(WRITING_METHOD, { inputTokens: 10 }).usageCalibrated, true);
});

test('编译预算 ±1、输出预留、安全余量及必需块超窗零出站', () => {
    const input = { type: 'auxiliary', draft: '雾港'.repeat(600), countTokens: countWritingTokens, capabilities: { contextWindow: 8192, maxOutputTokens: 512 } };
    const compile = workingBudget => compileContext({ messages: [], resources: [] }, { ...input, workingBudget });
    const plan = compile(8192);
    assert.equal(plan.budget.hardInputBudget, 8192 - 512 - 256);
    assert.ok(plan.estimatedTokens < 3000);
    let dispatched = 0;
    assert.throws(() => { compile(plan.estimatedTokens - 1); dispatched++; }, { code: 'budget-blocked' });
    assert.equal(dispatched, 0);
    for (const offset of [0, 1]) assert.equal(compile(plan.estimatedTokens + offset).estimatedTokens, plan.estimatedTokens);
});

test('审计明细只展示 256 项，完整去重和非预算归因不受影响', () => {
    const omitted = Array.from({ length: 300 }, (_, index) => ({ id: 'world:' + index, reason: 'budget' }));
    omitted.push(omitted[0], { id: 'writing:memory:2', reason: 'budget' }, { id: 'old', reason: 'stale-source' },
        { id: 'world:1', reason: 'duplicate-source' }, { id: 'filtered', reason: 'permission' }, { id: 'other', reason: 'budget' });
    const result = writingContext({ omitted, messages: [], blocks: [], budget: {} }, 'plan', [], {});
    assert.equal(result.omitted.length, 256);
    assert.deepEqual(result.omittedSummary, { budget: { world: 299, memory: 1, other: 1, total: 301 },
        nonBudget: { duplicateSource: 1, staleSource: 1, other: 1 }, totalUnique: 304 });
});

test('8 块、6000 总字符、2000 单块、过期与权限独立统计', () => {
    const make = (size, visibleTo = null) => ({ text: '旧稿', memory: { text: '记'.repeat(size), visibleTo, sourceText: '旧稿' } });
    const run = scenes => memoryBlocks(scenes, scenes.length, [], null, {}, { publicOnly: true });
    const scenes = [{ ...make(1), text: '更新' }, make(1, []), ...Array.from({ length: 10 }, () => make(1))];
    assert.deepEqual(run(scenes).stats, { included: 8, capDropped: 2, clipped: 0, stale: 1, permissionFiltered: 1 });
    const large = run([make(1), make(1900), make(2500), make(2500), make(1000)]);
    assert.equal(large.blocks.reduce((n, item) => n + item.content.length, 0), 6000);
    assert.equal(Math.max(...large.blocks.map(item => item.content.length)), 2000);
    assert.deepEqual(large.stats, { included: 4, capDropped: 1, clipped: 3, stale: 0, permissionFiltered: 0 });
});

test('严格调度和演员使用同一公开投影，过滤私有设定、状态、卡片和世界书', () => {
    const characters = [{ id: 'a', name: '私密哨兵真名', kind: 'character', data: { description: '私密哨兵卡片' } }];
    const scene = { id: 's', title: '私密哨兵标题', text: '私密哨兵稿件', publicProjections: [{ actorId: 'a', text: '私密哨兵稿件', publicText: '客人进门' }] };
    const previous = { ...scene, id: 'old', progress: { notes: '私密哨兵状态', location: '', relationships: '', rotation: 0 },
        memory: { sourceText: scene.text, visibleTo: [], text: '私密哨兵记忆' } };
    const fact = { id: 'f', kind: 'canon', text: '公开事实', source: '私密哨兵出处', quote: '', url: '', at: '2026-01-01T00:00:00Z',
        fromSceneId: '', visibleTo: null, overrides: '' };
    const research = { strict: true, aliases: [{ actorId: 'a', label: '来客' }], publicBrief: '公开简介',
        facts: [fact, { ...fact, id: 'b', text: '私密哨兵事实', visibleTo: [] }, { ...fact, id: 'p', text: '私密哨兵待查', kind: 'pending' }] };
    const work = { title: '私密哨兵标题', brief: '私密哨兵简述', research, kind: 'original' };
    const shared = { work, scene, previous, characters, steps: [{ actorId: 'a', label: '私密哨兵称呼', text: '私密哨兵新稿', publicText: '放下伞' }] };
    const content = planContent({ ...shared, cast: ['a'], remaining: 2 });
    const writing = { version: 1, brief: work.brief, kind: work.kind, research, scenes: [previous, scene], activeSceneId: 's' };
    const snapshot = prepareWritingTask({}, { conversation: { id: 'w' }, settings: { writing, characterId: 'a', connectionId: 'm', worldbookIds: ['book'] },
        resources: [...characters, { id: 'book', kind: 'worldbook', data: { entries: [{ content: '私密哨兵书' }] } }, { kind: 'connection', id: 'm', data: {} }] },
    { type: 'auxiliary', content, writingTask: { kind: 'plan', sceneId: 's' } });
    assert.deepEqual(snapshot.settings.worldbookIds, []);
    assert.equal(snapshot.memoryStats.permissionFiltered, 1);
    const outbound = JSON.stringify([content, snapshot.resources]);
    assert.doesNotMatch(outbound, /私密哨兵/);
    for (const value of ['来客', '公开事实', '公开简介', '客人进门', '放下伞']) assert.ok(outbound.includes(value));
    const direct = directorContent({ ...shared, actor: { id: 'b', name: '主人' }, mode: 'direct', words: 300, action: '回应', step: 1, total: 1 });
    assert.doesNotMatch(direct, /私密哨兵/);
});
