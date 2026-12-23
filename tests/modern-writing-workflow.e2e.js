import { expect } from '@playwright/test';
import { button, connection, createWork, downloadWriting, expectSubmission, field, saveWork, startWork, test, uploadWriting } from './modern-writing-fixture.js';

test.describe.configure({ mode: 'default', timeout: 40000 });
test.use({ serviceWorkers: 'block' });

const original = '灯塔下，雨水打湿了信封。';
const quote = '沈遥，你来晚了。';
const replacement = '沈小姐，你来晚了。';
const issue = { quote, evidence: '林舟只知来客姓沈。', suggestion: '只用姓氏称呼。' };
const fail = JSON.stringify({ status: 'fail', issues: [issue] });
const pass = JSON.stringify({ status: 'pass', issues: [] });
const panel = page => page.getByRole('tabpanel', { name: '流程' });
const manuscript = page => field(page, '场景正文');
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const kinds = writing => writing.requests.turns.map(item => item.writingTask.kind);
const first = '先写雨声。';
const second = '保留旧灯塔。';

function preset(...kinds) {
    const skill = { id: 'rain', name: '雨夜', text: first, enabled: true, kinds: ['direct', 'compose'], when: 'fanfic' };
    return {
        format: 'modern-writing-workflow', version: 1,
        workflow: {
            skills: [
                skill, { ...skill, id: 'tower', name: '灯塔', text: second, when: '' },
                { ...skill, id: 'off', enabled: false, text: '关闭的技能' },
                { ...skill, id: 'other', when: 'original', text: '其他类型技能' },
            ],
            steps: kinds.map(kind => ({ id: kind, enabled: true, kind, instructions: '保留线索。', connectionId: '' })),
        },
    };
}

async function openFlow(page, writing, { timing = false } = {}) {
    const agent = writing.addAgentConnection();
    await startWork(page, '雨夜来信');
    await connection(page).selectOption('agent:' + agent.id);
    await page.getByRole('combobox', { name: '类型' }).selectOption('fanfic');
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景标题').fill('灯塔来客');
    await manuscript(page).fill(original);
    if (timing) {
        await page.getByRole('checkbox', { name: '潮汐表' }).check();
        await expectSubmission(page, '预检素材', '/writing/preview', 422);
        await page.getByRole('checkbox', { name: /按采纳步数计时/ }).check();
    }
    const work = await createWork(page, writing);
    await tab(page, '流程').click();
    return () => writing.store.getConversation(work.id).conversation.settings.writing;
}

async function importFlow(page, data) {
    await page.getByText('预设导入与导出', { exact: true }).click();
    await uploadWriting(page, '导入预设', '雨夜流程.json', data);
    await expect(panel(page)).toContainText('雨夜流程.json');
    await expect(panel(page)).toContainText(first);
    await button(page, '确认替换预设').click();
    await expect(panel(page).getByLabel('技能名称').first()).toHaveValue('雨夜');
}

test('imports a preset, chains direct and compose, repairs and rechecks before explicit adoption and save', async ({ page, writing }) => {
    const alternate = writing.addAgentConnection('成篇专用', 'fake-compose');
    const saved = await openFlow(page, writing, { timing: true });
    const data = preset('direct', 'compose', 'repair', 'polish');
    await importFlow(page, data);
    await panel(page).getByLabel('本步模型').nth(1).selectOption(alternate.id);
    await expect(button(page, '运行流程')).toBeDisabled();
    expect(saved().workflow).toBeUndefined();
    await saveWork(page);
    expect(saved().workflow.steps[1].connectionId).toBe(alternate.id);
    const portableWorkflow = {
        ...data.workflow,
        steps: data.workflow.steps.map(({ connectionId: _, ...step }) => step),
    };
    const exported = await downloadWriting(page, '导出预设', '.json');
    expect(JSON.parse(exported)).toEqual({ ...data, workflow: portableWorkflow });
    expect(exported).not.toContain('connectionId');
    await tab(page, '资料').click();
    await page.getByText('导出作品与正文', { exact: true }).click();
    const bundle = await downloadWriting(page, /导出作品/, '.json');
    expect(JSON.parse(bundle).writing.workflow).toEqual(portableWorkflow);
    expect(bundle).not.toContain(alternate.id);
    expect(writing.model.calls).toEqual([]);

    await tab(page, '导演').click();
    writing.model.reply('不采纳这段预览。');
    await field(page, '导演指令').fill('来客叩门。');
    await button(page, '推进一步').click();
    await expect(page.getByRole('group', { name: '预览正文' })).toContainText('不采纳这段预览。');
    await button(page, '放弃').click();
    await tab(page, '流程').click();
    const addition = '门外响起敲门声。';
    const ending = '林舟说：“' + quote + '”';
    const candidate = [original, addition, ending].join('\n\n');
    const repaired = candidate.replace(quote, replacement);
    writing.model.reply(addition, ending, fail, JSON.stringify({ replacement }), pass);
    await button(page, '运行流程').click();
    const next = button(page, '下一步');
    await expect(next).toBeEnabled();
    expect(kinds(writing)).toEqual(['direct', 'direct']);
    await field(page, '本步临时补充').fill('来客站在门外。');
    await next.click();
    await expect(next).toBeEnabled();
    expect(kinds(writing)).toEqual(['direct', 'direct', 'compose']);
    await expect(manuscript(page)).toHaveValue(original);
    await next.click();
    await expect(panel(page)).toContainText('第 4/4 步', { timeout: 12000 });
    await button(page, '跳过').click();
    await expect(button(page, '采纳候选')).toBeEnabled({ timeout: 12000 });
    expect(kinds(writing)).toEqual(['direct', 'direct', 'compose', 'review', 'revise', 'review']);
    const { turns, completed } = writing.requests;
    expect(turns.map(item => item.writingTask.previousTurnId)).toEqual([undefined, undefined, completed[1].id, undefined, undefined, undefined]);
    expect(writing.model.calls[2].model).toBe('fake-compose');
    expect(completed.slice(0, 3).map(turn => turn.writingWorldInfo.turnIndex)).toEqual([1, 1, 2]);
    expect(turns[2].content).toContain('来客站在门外。');
    for (const { content } of turns.slice(0, 3)) {
        expect(content.split(first)).toHaveLength(2);
        expect(content.indexOf(second)).toBeGreaterThan(content.indexOf(first));
        expect(content).not.toMatch(/关闭的技能|其他类型技能/);
    }
    expect(turns[2].content).toContain(addition);
    expect(turns[2].content).not.toContain('不采纳这段预览。');
    expect(turns[3].content).toContain(JSON.stringify(candidate));
    expect(turns[3].content).not.toContain(first);
    expect(turns[5].content).toContain(JSON.stringify(repaired));
    await expect(panel(page).locator('ins').first()).toBeVisible();
    for (const tag of ['ins', 'del']) {
        await expect(panel(page).locator(tag).first()).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    await expect(page.locator('[data-writing-default]')).toHaveText('作品默认 · 合成写作连接');
    await expect(manuscript(page)).toHaveValue(original);
    await button(page, '采纳候选').click();
    await expect(manuscript(page)).toHaveValue(repaired);
    expect(saved().scenes[0].text).toBe(original);
    await saveWork(page);
    expect(saved().scenes[0]).toMatchObject({ text: repaired, versions: [{ text: original }], worldInfo: completed[2].writingWorldInfo });
});

test('stops on a failed polish recheck and requires the author to restart on mobile', async ({ page, writing }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const saved = await openFlow(page, writing);
    await importFlow(page, preset('polish', 'direct'));
    await saveWork(page);
    writing.model.reply(original + quote, fail);
    await button(page, '运行流程').click();
    await expect(panel(page)).toContainText(issue.evidence, { timeout: 10000 });
    expect(kinds(writing)).toEqual(['polish', 'review']);
    await expect(panel(page).getByRole('button', { name: /采纳候选|下一步|跳过/, disabled: false })).toHaveCount(0);
    await expect(manuscript(page)).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
    expect(await page.locator('html').evaluate(el => el.scrollWidth)).toBeLessThanOrEqual(361);
    await button(page, '停止流程').click();
    writing.model.hold();
    await button(page, '运行流程').click();
    await expect.poll(() => writing.model.calls.length).toBe(3);
    await button(page, '停止流程').click();
    await expect.poll(() => writing.model.calls[2].signal.aborted).toBe(true);
    expect(writing.requests.stops).toHaveLength(1);
    await expect(manuscript(page)).toHaveValue(original);
});

test('fills the short fanfic example locally and keeps it after rejected or cancelled imports', async ({ page, writing }) => {
    const saved = await openFlow(page, writing);
    await button(page, '使用短篇同人预设').click();
    const steps = panel(page).getByLabel('步骤类型');
    await expect(steps.first()).toBeVisible();
    const configured = await steps.evaluateAll(items => items.map(item => item.value));
    await expect(button(page, '运行流程')).toBeDisabled();
    await page.getByText('预设导入与导出', { exact: true }).click();
    const invalid = preset('direct');
    invalid.workflow.steps[0].connectionId = 'foreign-model';
    await uploadWriting(page, '导入预设', '含连接.json', invalid);
    await expect(panel(page)).toContainText('不能包含模型连接');
    await expect(button(page, '确认替换预设')).toBeHidden();
    await uploadWriting(page, '导入预设', '其他流程.json', preset('polish'));
    await expect(button(page, '确认替换预设')).toBeVisible();
    await button(page, '取消').click();
    expect(await steps.evaluateAll(items => items.map(item => item.value))).toEqual(configured);
    expect(saved().workflow).toBeUndefined();
    expect(writing.requests.commands).toEqual([]);
    expect(writing.model.calls).toEqual([]);
});
