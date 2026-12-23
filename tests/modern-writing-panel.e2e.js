import { expect } from '@playwright/test';
import { gotoModern } from './modern-test-utils.js';
import { button, connection, createWork, field, saveWork, startWork, test } from './modern-writing-fixture.js';

test.describe.configure({ mode: 'default', timeout: 40000 });
test.use({ serviceWorkers: 'block', viewport: { width: 360, height: 740 } });

const quote = '他打开了电灯。';
const original = '一八〇〇年。\n\n' + quote;
const issue = { quote, evidence: '当时电灯尚未普及。', suggestion: '改为油灯。' };
const fail = JSON.stringify({ status: 'fail', issues: [issue] });
const pass = JSON.stringify({ status: 'pass', issues: [] });
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const reviewer = (page, key) => page.locator(`[data-reviewer="0"] [data-reviewer-field="${key}"]`);
const kinds = writing => writing.requests.turns.map(turn => turn.writingTask.kind);
const instructions = '只核对灯具年代。';

async function configure(page, writing) {
    const agent = writing.addAgentConnection();
    const second = writing.addAgentConnection('器物考证', 'fake-history');
    await startWork(page, '灯下');
    await connection(page).selectOption('agent:' + agent.id);
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景标题').fill('夜读');
    await field(page, '场景正文').fill(original);
    const work = await createWork(page, writing);
    const saved = () => writing.store.getConversation(work.id).conversation.settings.writing;
    await tab(page, '审稿').click();
    await page.locator('[data-review="panel"] summary').click();
    await button(page, '添加审稿人').click();
    await reviewer(page, 'name').fill('史实');
    await reviewer(page, 'when').selectOption('if-issue');
    await reviewer(page, 'instructions').fill(instructions);
    await reviewer(page, 'connectionId').selectOption(second.id);
    await reviewer(page, 'checks').first().uncheck();
    await saveWork(page);
    expect(saved().review.reviewers).toMatchObject([{ name: '史实', when: 'if-issue', instructions, connectionId: second.id }]);
    return { saved, work, second };
}

test('persists conditional reviewers, carries a dispute privately and skips the second reviewer on a passing recheck', async ({ page, writing }) => {
    const { saved, work, second } = await configure(page, writing);
    await gotoModern(page, 'writing', '创作工作台');
    await page.locator(`[data-writing-open="${work.id}"]`).click();
    await tab(page, '审稿').click();
    await page.locator('[data-review="panel"] summary').click();
    for (const [key, value] of Object.entries({ name: '史实', when: 'if-issue', instructions, connectionId: second.id })) {
        await expect(reviewer(page, key)).toHaveValue(value);
    }
    await expect(reviewer(page, 'checks').first()).not.toBeChecked();
    writing.model.reply(fail, pass);
    await button(page, '审稿并返修').click();
    const panel = page.getByRole('tabpanel', { name: '审稿' });
    await expect(panel).toContainText('审稿人对是否通过有分歧');
    await expect(panel.getByRole('group', { name: '各审稿人意见' })).toContainText('史实');
    await expect(page.locator('[data-panel-issue="0:0"]')).toBeEnabled();
    await expect(button(page, '采纳修订')).toBeHidden();
    expect(kinds(writing)).toEqual(['review', 'review']);
    expect(writing.model.calls.map(call => call.model)).toEqual(['fake-agent', 'fake-history']);
    expect(writing.requests.turns[1].content).toContain(instructions);
    expect(writing.requests.turns[1].content).not.toContain(issue.evidence);
    for (const selector of ['html', '#content', '#writing-panel-review']) {
        expect(await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth), selector).toBeLessThanOrEqual(1);
    }
    const question = field(page, '待核实问题 1');
    await expect(question).toHaveValue('需核实：' + issue.evidence);
    const edited = '电灯何时普及？';
    await question.fill(edited);
    const searches = [];
    page.on('request', request => {
        if (new URL(request.url()).pathname.startsWith('/api/search/')) searches.push(request.method());
    });
    await button(page, '带去考据：问题 1').click();
    const query = page.locator('[data-research-field="query"]');
    await expect(query).toHaveValue(edited);
    await expect(query).toBeFocused();
    await tab(page, '审稿').click();
    writing.model.reply(pass);
    await button(page, '重审当前稿').click();
    await expect(page.getByRole('region', { name: '审稿结果' })).toContainText('通过');
    await expect(button(page, '重审当前稿')).toBeHidden();
    expect(kinds(writing)).toEqual(['review', 'review', 'review']);
    expect(writing.model.calls.at(-1).model).toBe('fake-agent');
    expect(searches).toEqual([]);
    await expect(field(page, '场景正文')).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

test('stops a repair workflow on disagreement without overriding the reviewer model', async ({ page, writing }) => {
    const step = writing.addAgentConnection('流程专用', 'fake-step');
    const { saved } = await configure(page, writing);
    await tab(page, '流程').click();
    await button(page, '添加步骤').click();
    await page.getByLabel('步骤类型').selectOption('repair');
    await page.getByLabel('本步模型').selectOption(step.id);
    await saveWork(page);
    writing.model.reply(fail, pass);
    await button(page, '运行流程').click();
    const flow = page.getByRole('tabpanel', { name: '流程' });
    await expect(flow).toContainText('流程已中止');
    await expect(flow).toContainText('审稿人对是否通过有分歧');
    await expect(flow.locator('[data-flow="research"]')).toBeVisible();
    await expect(button(page, '采纳候选')).toBeHidden();
    expect(writing.model.calls.map(call => call.model)).toEqual(['fake-agent', 'fake-history']);
    expect(kinds(writing)).toEqual(['review', 'review']);
    await button(page, '放弃候选并调整审稿人').click();
    await expect(reviewer(page, 'name')).toBeVisible();
    await tab(page, '流程').click();
    await page.getByLabel('步骤类型').selectOption('review');
    await page.getByLabel('本步模型').selectOption(step.id);
    await saveWork(page);
    writing.model.reply(fail, pass);
    await button(page, '运行流程').click();
    await expect(flow).toContainText('审稿人对是否通过有分歧');
    expect(writing.model.calls.slice(2).map(call => call.model)).toEqual(['fake-step', 'fake-history']);
    expect(kinds(writing)).toEqual(['review', 'review', 'review', 'review']);
    await expect(field(page, '场景正文')).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

test('applies only the chosen second opinion and has both reviewers recheck before adoption', async ({ page, writing }) => {
    const { saved } = await configure(page, writing);
    await reviewer(page, 'when').selectOption('always');
    await saveWork(page);
    writing.model.reply(pass, fail);
    await button(page, '审稿并返修').click();
    const use = page.locator('[data-panel-issue="1:0"]');
    await expect(use).toBeEnabled();
    expect(kinds(writing)).toEqual(['review', 'review']);
    const replacement = '他点燃了油灯。';
    const repaired = original.replace(quote, replacement);
    writing.model.reply(JSON.stringify({ replacement }), pass, pass);
    await use.click();
    await expect(button(page, '采纳修订')).toBeEnabled({ timeout: 10000 });
    expect(kinds(writing)).toEqual(['review', 'review', 'revise', 'review', 'review']);
    expect(writing.requests.turns[2].content).toContain(issue.evidence);
    for (const turn of writing.requests.turns.slice(3)) expect(turn.content).toContain(JSON.stringify(repaired));
    expect(writing.model.calls.slice(3).map(call => call.model)).toEqual(['fake-agent', 'fake-history']);
    await expect(field(page, '场景正文')).toHaveValue(original);
    await button(page, '采纳修订').click();
    await expect(field(page, '场景正文')).toHaveValue(repaired);
    expect(saved().scenes[0].text).toBe(original);
    await saveWork(page);
    expect(saved().scenes[0].text).toBe(repaired);
});
