import { expect } from '@playwright/test';
import { button, connection, createWork, expectSubmission, field, saveWork, startWork, test } from './modern-writing-fixture.js';

test.describe.configure({ mode: 'default', timeout: 45000 });
test.use({ serviceWorkers: 'block', viewport: { width: 360, height: 740 } });

const passage = '灯塔亮了🌊。\n\n船靠岸。';
const prefix = '🌧️' + passage + '\n第二夜， ';
const suffix = ' 只剩雨声。';
const original = prefix + passage + suffix;
const brief = '幕后秘密是船长伪造了信。';
const manuscript = page => field(page, '场景正文');

async function openStage(page, writing, cast = false) {
    // The research tab also loads the synthetic characters’ chat lists.
    if (cast) await page.route('/api/characters/chats', route => route.fulfill({ json: [] }));
    const agent = writing.addAgentConnection();
    await startWork(page, '两夜');
    await connection(page).selectOption('agent:' + agent.id);
    await field(page, '创作简述').fill(brief);
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景标题').fill('灯塔');
    await manuscript(page).fill(original);
    if (cast) {
        for (const name of [/Alice Fixture/, /Bruno Fixture/, '潮汐表']) await page.getByRole('checkbox', { name }).check();
        await expectSubmission(page, '预检素材', '/writing/preview', 422);
        await page.getByRole('checkbox', { name: /按采纳步数计时/ }).check();
    }
    const work = await createWork(page, writing);
    if (cast) {
        await page.getByRole('tab', { name: '考据' }).click();
        await page.getByText('角色视角与公开称呼', { exact: true }).click();
        await page.getByLabel('严格角色视角').check();
        await field(page, '公开简述').fill('海港正在封航。');
        await saveWork(page);
    }
    await page.getByRole('tab', { name: '导演' }).click();
    return { work, saved: () => writing.store.getConversation(work.id).conversation.settings.writing };
}

test('rewrites only the second multi-paragraph selection and keeps versions across undo', async ({ page, writing }) => {
    const { work, saved } = await openStage(page, writing);
    const replacement = '海面一暗。\n\n船停了。';
    writing.model.reply('雨停了。', replacement);
    await manuscript(page).focus();
    await manuscript(page).evaluate((input, [start, end]) => input.setSelectionRange(start, end),
        [prefix.length - 1, prefix.length + passage.length + 1]);
    await page.locator('summary').filter({ hasText: '选区重写' }).click();
    await field(page, '重写指令').fill('保留分段，改成夜景。');
    await button(page, '重写选区').click();
    const diff = page.getByRole('group', { name: '选区重写前后对比' });
    await expect(diff).toContainText('雨停了');
    await button(page, '换一版').click();
    await expect(diff).toContainText('海面一暗');
    await expect(manuscript(page)).toHaveValue(original);
    for (const selector of ['html', '#content', '#writing-panel-director']) {
        expect(await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth), selector).toBeLessThanOrEqual(1);
    }
    expect(writing.requests.turns.map(turn => turn.writingTask)).toEqual(
        Array(2).fill({ kind: 'rewrite', sceneId: saved().activeSceneId, connectionId: work.settings.connectionId, connectionRevision: 1 }),
    );
    await button(page, '采纳').click();
    const after = prefix + replacement + suffix;
    await expect(manuscript(page)).toHaveValue(after);
    expect(saved().scenes[0].text).toBe(original);
    await button(page, '撤销重写').click();
    await expect(manuscript(page)).toHaveValue(original);
    await saveWork(page);
    expect(saved().scenes[0].text).toBe(original);
    expect(saved().scenes[0].versions.map(version => version.text)).toEqual([original, after]);
});

test('rejects a stale rewrite after an edit outside the selection', async ({ page, writing }) => {
    await openStage(page, writing);
    writing.model.reply('夜幕');
    await manuscript(page).press('Control+Home');
    await manuscript(page).press('Shift+ArrowRight');
    await page.locator('summary').filter({ hasText: '选区重写' }).click();
    await field(page, '重写指令').fill('用文字描写。');
    await button(page, '重写选区').click();
    await expect(button(page, '采纳')).toBeEnabled();
    await manuscript(page).fill(original + '尾声。');
    await expect(button(page, '采纳')).toBeDisabled();
    await expect(button(page, '换一版')).toBeDisabled();
    await button(page, '放弃').click();
    await expect(manuscript(page)).toHaveValue(original + '尾声。');
});

async function pauseDuringPlan(page, writing, buttonName, ...replies) {
    const release = writing.model.hold();
    writing.model.reply(...replies);
    try {
        await button(page, buttonName).click();
        await expect.poll(() => writing.model.calls.length).toBe(1);
        await button(page, '暂停').click();
    } finally {
        release('{"next":"人物2","action":"observe"}');
    }
    await expect(button(page, '继续下一步')).toBeVisible();
    expect(writing.model.calls).toHaveLength(1);
}

test('pauses planning, resumes with isolated actors and only counts enacted turns before early stop', async ({ page, writing }) => {
    const { work, saved } = await openStage(page, writing, true);
    const [alice, bruno] = writing.store.getResource(work.settings.groupId).data.members;
    await page.getByRole('combobox', { name: '由谁推进' }).selectOption('auto');
    for (const name of ['Alice Fixture', 'Bruno Fixture']) await page.getByRole('checkbox', { name }).check();
    const schedule = '优先考虑收信人。';
    const ending = '信件交付就结束。';
    await page.getByRole('textbox', { name: /^调度要求/ }).fill(schedule);
    await field(page, '停笔要求').fill(ending);
    await page.getByRole('spinbutton', { name: '连续步数' }).fill('4');
    const lines = ['他望向海岸。', '她说：“给你。”'];
    await pauseDuringPlan(page, writing, '连续演绎', lines[0], '{"next":"人物1","action":"speak"}', lines[1], '{"next":"停笔","reason":"信已送达"}');
    await button(page, '继续下一步').click();
    await expect(page.getByRole('tabpanel', { name: '导演' })).toContainText('信已送达', { timeout: 15000 });
    const { turns, completed } = writing.requests;
    const sceneId = saved().activeSceneId;
    const conn = { connectionId: work.settings.connectionId, connectionRevision: 1 };
    const plan = { kind: 'plan', sceneId, ...conn };
    expect(turns.map(item => item.writingTask)).toEqual([
        plan, { kind: 'direct', sceneId, actorId: bruno, ...conn },
        plan, { kind: 'direct', sceneId, actorId: alice, previousTurnId: completed[1].id, ...conn }, plan,
    ]);
    for (const value of ['海港正在封航。', schedule, ending]) expect(turns[0].content).toContain(value);
    expect(turns[0].content).not.toContain(brief);
    for (const [index, actor, other, action] of [[1, 'Bruno', 'Alice', '观察或沉默'], [3, 'Alice', 'Bruno', '开口说话']]) {
        const prompt = JSON.stringify(writing.model.calls[index].messages);
        for (const value of [actor + ' visible description.', '海港正在封航。', action]) expect(prompt).toContain(value);
        for (const value of [other + ' visible description.', brief, schedule, ending, '潮汐表的灯塔']) expect(prompt).not.toContain(value);
    }
    expect(turns[3].content).toContain(lines[0]);
    expect([completed[1], completed[3]].map(turn => turn.writingWorldInfo.turnIndex)).toEqual([1, 2]);
    expect(saved().scenes[0].text).toBe(original);
    await button(page, '采纳').click();
    await saveWork(page);
    expect(saved()).toMatchObject({ worldInfo: completed[3].writingWorldInfo, scenes: [{ text: [original, ...lines].join('\n\n') }] });
});

test('replans after the author changes eligible actors during a pause', async ({ page, writing }) => {
    const { work } = await openStage(page, writing, true);
    const [alice] = writing.store.getResource(work.settings.groupId).data.members;
    await page.getByRole('combobox', { name: '由谁推进' }).selectOption('auto');
    const bruno = page.getByRole('checkbox', { name: 'Bruno Fixture' });
    await bruno.check();
    await page.getByRole('checkbox', { name: 'Alice Fixture' }).check();
    await pauseDuringPlan(page, writing, '推进一步', '{"next":"人物1","action":"move"}', '她走向窗边。');
    await bruno.uncheck();
    await button(page, '继续下一步').click();
    await expect(button(page, '采纳')).toBeEnabled({ timeout: 10000 });
    expect(writing.requests.turns.map(({ writingTask }) => writingTask.kind)).toEqual(['plan', 'plan', 'direct']);
    expect(writing.requests.turns[2].writingTask.actorId).toBe(alice);
    expect(writing.requests.turns[2].content).toContain('移动或进出场景');
    await button(page, '放弃').click();
    await expect(manuscript(page)).toHaveValue(original);
});
