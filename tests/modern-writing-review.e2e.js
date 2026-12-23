import { expect } from '@playwright/test';
import { gotoModern } from './modern-test-utils.js';
import { button, connection, createWork, field, saveWork, startWork, test } from './modern-writing-fixture.js';

test.describe.configure({ mode: 'default', timeout: 30000 });
test.use({ serviceWorkers: 'block' });

const brief = '林舟只知道来客姓沈，从未听过她的名字。';
const quote = '沈遥，你来晚了。';
const original = `雨打在信封上。\n\n林舟说：“${quote}”\n\n她没有回答。`;
const replacement = '沈小姐，你来晚了。';
const repaired = original.replace(quote, replacement);
const issue = { quote, evidence: '林舟只知姓沈，不能直呼沈遥。', suggestion: '改用姓氏称呼。' };
const fail = JSON.stringify({ status: 'fail', issues: [issue] });
const patch = JSON.stringify({ replacement });
const pass = JSON.stringify({ status: 'pass', issues: [] });
const manuscript = page => field(page, '场景正文');
const reviewTab = page => page.getByRole('tab', { name: '审稿' });
const panel = page => page.getByRole('tabpanel', { name: '审稿' });
const options = page => panel(page).locator('summary').filter({ hasText: '返修、润色与模型' });
const reviewer = page => page.getByRole('combobox', { name: '审稿与复检模型' });
const report = page => page.getByRole('region', { name: '审稿结果' });
const kinds = writing => writing.requests.turns.map(turn => turn.writingTask.kind);

async function openReview(page, writing) {
    const agent = writing.addAgentConnection();
    await startWork(page, '雨夜来信');
    await connection(page).selectOption(`agent:${agent.id}`);
    await field(page, '创作简述').fill(brief);
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景标题').fill('雨夜相遇');
    await manuscript(page).fill(original);
    const work = await createWork(page, writing);
    await reviewTab(page).click();
    return () => writing.store.getConversation(work.id).conversation.settings.writing;
}

test('repairs a single knowledge error, rechecks with the selected reviewer and restores the saved original', async ({ page, writing }) => {
    const alternate = writing.addAgentConnection('知情审校', 'fake-review');
    const saved = await openReview(page, writing);
    await options(page).click();
    await reviewer(page).selectOption(alternate.id);
    await page.getByRole('checkbox', { name: '文风与口吻' }).uncheck();
    await expect(button(page, '审稿并返修')).toBeDisabled();
    await saveWork(page);
    const { activeSceneId: sceneId, review } = saved();
    expect(review.models.review).toBe(alternate.id);
    expect(review.checks).toContain('knowledge');
    expect(review.checks).not.toContain('style');

    writing.model.reply(fail, patch, pass);
    await button(page, '审稿并返修').click();
    await expect(button(page, '采纳修订')).toBeEnabled({ timeout: 10000 });
    const defaultConnectionId = writing.store.listConversations()[0].settings.connectionId;
    expect(writing.requests.turns.map(turn => turn.writingTask)).toEqual([
        { kind: 'review', sceneId, connectionId: alternate.id, connectionRevision: 1 },
        { kind: 'revise', sceneId, connectionId: defaultConnectionId, connectionRevision: 1 },
        { kind: 'review', sceneId, connectionId: alternate.id, connectionRevision: 1 },
    ]);
    expect(writing.model.calls.map(call => call.model)).toEqual(['fake-review', 'fake-agent', 'fake-review']);
    const [first, revise, recheck] = writing.requests.turns;
    expect(first.content).toContain(brief);
    expect(first.content).toContain(JSON.stringify(original));
    expect(first.content).toContain('人物知情');
    expect(first.content).not.toContain('文风与口吻');
    expect(revise.content).toContain(issue.evidence);
    expect(recheck.content).toContain(JSON.stringify(repaired));
    const diff = page.getByRole('group', { name: '修订前后对比' });
    await expect(diff.locator('del')).toContainText('遥');
    await expect(diff.locator('ins')).toContainText('小姐');
    await page.getByText('预览修订全文').click();
    await expect(page.getByRole('group', { name: '修订全文' })).toHaveText(repaired);
    await expect(manuscript(page)).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);

    await button(page, '采纳修订').click();
    await expect(manuscript(page)).toHaveValue(repaired);
    expect(saved().scenes[0].text).toBe(original);
    await saveWork(page);
    const [scene] = saved().scenes;
    expect(scene.text).toBe(repaired);
    expect(scene.versions).toEqual([{ id: expect.any(String), at: expect.any(String), label: expect.any(String), text: original }]);
    expect(new Date(scene.versions[0].at).toISOString()).toBe(scene.versions[0].at);

    await gotoModern(page, 'writing', '创作工作台');
    await page.locator('[data-writing-open]').click();
    await expect(manuscript(page)).toHaveValue(repaired);
    await reviewTab(page).click();
    await options(page).click();
    await expect(reviewer(page)).toHaveValue(alternate.id);
    await expect(page.getByRole('checkbox', { name: '文风与口吻' })).not.toBeChecked();
    await expect(panel(page)).toContainText('每个场景保留最近 20 个版本');
    await button(page, '对比当前正文与所选版本').click();
    await expect(page.getByRole('group', { name: '当前正文与所选版本的差异' }).locator('ins')).toContainText('遥');
    await button(page, '还原版本').click();
    await expect(manuscript(page)).toHaveValue(original);
    await saveWork(page);
    const [restored] = saved().scenes;
    expect(restored.text).toBe(original);
    expect(restored.versions.map(version => version.text)).toEqual([original, repaired]);
});

test('respects the author’s business card exception in review only mode', async ({ page, writing }) => {
    const saved = await openReview(page, writing);
    const exception = '作者指定林舟看过名片，知道沈遥的全名，保留真名。';
    await field(page, '审稿要求').fill(exception);
    await saveWork(page);
    expect(saved().review.instructions).toBe(exception);
    writing.model.reply(pass);
    await button(page, '只审稿').click();
    await expect(report(page)).toContainText('通过');
    expect(kinds(writing)).toEqual(['review']);
    const [{ content }] = writing.requests.turns;
    for (const text of [brief, exception, JSON.stringify(original)]) expect(content).toContain(text);
    await expect(manuscript(page)).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

test('marks a passing revision stale after saving only a change to the review instructions', async ({ page, writing }) => {
    const saved = await openReview(page, writing);
    writing.model.reply(fail, patch, pass);
    await button(page, '审稿并返修').click();
    await expect(button(page, '采纳修订')).toBeEnabled({ timeout: 10000 });
    await expect(report(page)).toContainText('通过');
    await expect(page.getByRole('group', { name: '修订前后对比' })).toBeVisible();

    const exception = '作者确认林舟看过名片，知道沈遥的全名，保留真名。';
    await field(page, '审稿要求').fill(exception);
    await saveWork(page);
    expect(saved().review.instructions).toBe(exception);
    await expect(report(page).getByRole('status')).toContainText('已过时，不能采纳');
    await expect(button(page, '采纳修订')).toBeDisabled();
    expect(kinds(writing)).toEqual(['review', 'revise', 'review']);
    await expect(manuscript(page)).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

test('targets only the chosen issue and blocks adoption when the recheck still fails', async ({ page, writing }) => {
    const saved = await openReview(page, writing);
    const other = { quote: '她没有回答。', evidence: '上一段交代她已经开口。', suggestion: '请核对是否有回应。' };
    writing.model.reply(JSON.stringify({ status: 'fail', issues: [other, issue] }), patch,
        JSON.stringify({ status: 'fail', issues: [other] }));
    await button(page, '只审稿').click();
    await expect(report(page)).toContainText(issue.evidence);
    await button(page, '返修第 2 条').click();
    await expect(page.getByRole('group', { name: '修订前后对比' })).toBeVisible();
    await expect(report(page)).toContainText(other.evidence);
    await expect(button(page, '采纳修订')).toBeDisabled();
    expect(kinds(writing)).toEqual(['review', 'revise', 'review']);
    expect(writing.requests.turns[1].content).toContain(issue.evidence);
    expect(writing.requests.turns[1].content).not.toContain(other.evidence);
    expect(writing.requests.turns[2].content).toContain(JSON.stringify(repaired));
    await button(page, '放弃修订').click();
    await expect(manuscript(page)).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

test('stops a pending revision on the server without changing the scene', async ({ page, writing }) => {
    const saved = await openReview(page, writing);
    writing.model.reply(fail);
    writing.model.hold();
    await button(page, '审稿并返修').click();
    await expect.poll(() => writing.model.calls.length).toBe(2);
    await expect(button(page, '单独润色')).toBeDisabled();
    await button(page, '停止').click();
    await expect(button(page, '审稿并返修')).toBeEnabled();
    await expect(panel(page)).toContainText('已停止');
    expect(writing.requests.stops).toHaveLength(1);
    expect(writing.store.getTurn(writing.requests.stops[0]).status).toBe('stopped');
    expect(writing.model.calls[1].signal.aborted).toBe(true);
    expect(kinds(writing)).toEqual(['review', 'revise']);
    await expect(manuscript(page)).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

test('keeps an edit made during the mandatory recheck of a standalone polish', async ({ page, writing }) => {
    const saved = await openReview(page, writing);
    const edited = original + '她把信收进口袋。';
    writing.model.reply(repaired);
    const release = writing.model.hold();
    await button(page, '单独润色').click();
    await expect.poll(() => writing.model.calls.length).toBe(2);
    expect(kinds(writing)).toEqual(['polish', 'review']);
    expect(writing.requests.turns[1].content).toContain(JSON.stringify(repaired));
    await manuscript(page).fill(edited);
    release(pass);
    await expect(button(page, '放弃修订')).toBeEnabled();
    await expect(report(page)).toContainText('已过时，不能采纳');
    await expect(button(page, '采纳修订')).toBeDisabled();
    await button(page, '放弃修订').click();
    await expect(manuscript(page)).toHaveValue(edited);
    expect(saved().scenes[0].text).toBe(original);
});

test('never revises an uncertain report even when automatic polishing is enabled', async ({ page, writing }) => {
    const saved = await openReview(page, writing);
    await options(page).click();
    await page.getByRole('checkbox', { name: /润色/ }).check();
    await saveWork(page);
    const evidence = '两份设定冲突，无法确认林舟是否看过名片。';
    writing.model.reply(JSON.stringify({ status: 'uncertain', issues: [{ ...issue, evidence }] }));
    await button(page, '审稿并返修').click();
    await expect(report(page)).toContainText(evidence);
    await expect(report(page)).toContainText('待作者确认');
    await expect(button(page, '采纳修订')).toBeHidden();
    expect(kinds(writing)).toEqual(['review']);
    await expect(manuscript(page)).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

test('blocks manual repair of an uncertain issue even when its quote is unique', async ({ page, writing }) => {
    const saved = await openReview(page, writing);
    const evidence = '无法确认林舟是否看过沈遥的名片。';
    writing.model.reply(JSON.stringify({ status: 'uncertain', issues: [{ ...issue, evidence }] }));
    await button(page, '只审稿').click();
    await expect(report(page)).toContainText('待作者确认');
    await expect(report(page)).toContainText(evidence);
    await expect(report(page).getByRole('button', { name: /返修/, disabled: false })).toHaveCount(0);
    await button(page, '清除报告').click();
    expect(kinds(writing)).toEqual(['review']);
    await expect(manuscript(page)).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

test('polishes only after the repair passes and verifies the polished candidate again', async ({ page, writing }) => {
    const polisher = writing.addAgentConnection('润色专用', 'fake-polish');
    const saved = await openReview(page, writing);
    await options(page).click();
    await page.getByRole('checkbox', { name: /润色/ }).check();
    await page.getByRole('combobox', { name: '润色模型' }).selectOption(polisher.id);
    await saveWork(page);
    const polished = repaired.replace('雨打在信封上。', '雨点敲着信封。');
    writing.model.reply(fail, patch, pass, polished, pass);
    await button(page, '审稿并返修').click();
    await expect(button(page, '采纳修订')).toBeEnabled({ timeout: 15000 });
    expect(kinds(writing)).toEqual(['review', 'revise', 'review', 'polish', 'review']);
    expect(writing.model.calls[3].model).toBe('fake-polish');
    expect(writing.requests.turns[3].content).toContain(JSON.stringify(repaired));
    expect(writing.requests.turns[4].content).toContain(JSON.stringify(polished));
    await expect(manuscript(page)).toHaveValue(original);
    await button(page, '放弃修订').click();
    await expect(manuscript(page)).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

for (const { scenario, replies, message, expected } of [
    {
        scenario: 'missing evidence', replies: [JSON.stringify({ status: 'fail', issues: [{ ...issue, evidence: '' }] })],
        message: /证据/, expected: ['review'],
    },
    {
        scenario: 'failed recheck', replies: [fail, patch, new Error('synthetic failure')],
        message: /模型调用失败/, expected: ['review', 'revise', 'review'],
    },
]) {
    test(`protects the original after a report with ${scenario}`, async ({ page, writing }) => {
        const saved = await openReview(page, writing);
        writing.model.reply(...replies);
        await button(page, '审稿并返修').click();
        await expect(page.getByRole('alert')).toContainText(message, { timeout: 10000 });
        await expect(report(page).getByRole('button', { name: '采纳修订', disabled: false })).toHaveCount(0);
        expect(kinds(writing)).toEqual(expected);
        await expect(manuscript(page)).toHaveValue(original);
        expect(saved().scenes[0].text).toBe(original);
        expect(writing.requests.commands).toEqual([]);
    });
}

test('keeps the latest 20 manual versions per scene', async ({ page, writing }) => {
    const saved = await openReview(page, writing);
    await button(page, '保留版本').click();
    await button(page, '新增场景').click();
    const drafts = Array.from({ length: 21 }, (_, index) => `林舟在清晨拆开了第 ${index + 1} 封信。`);
    for (const text of drafts) {
        await manuscript(page).fill(text);
        await button(page, '保留版本').click();
    }
    await expect(panel(page)).toContainText('20 / 20');
    await saveWork(page);
    expect(saved().scenes.map(scene => scene.versions.map(version => version.text))).toEqual([[original], drafts.slice(1)]);
    expect(writing.model.calls).toEqual([]);
});
