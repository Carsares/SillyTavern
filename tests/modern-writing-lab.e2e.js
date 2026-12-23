import { expect } from '@playwright/test';
import { gotoModern } from './modern-test-utils.js';
import { button, connection, createWork, expectSubmission, field, saveWork, startWork, test } from './modern-writing-fixture.js';

test.describe.configure({ mode: 'default', timeout: 30000 });
test.use({ serviceWorkers: 'block' });

const tab = (page, name) => page.getByRole('tab', { name, exact: true }).click();
const check = (page, name) => page.getByRole('checkbox', { name }).check();
const opening = '光绪三年，灯塔收到一封电报。';
const title = '孤岛密令';

async function openWork(page, writing) {
    const agent = writing.addAgentConnection();
    await startWork(page, title);
    await connection(page).selectOption(`agent:${agent.id}`);
    await check(page, /Bruno Fixture/);
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景标题').fill('夜班');
    await field(page, '场景正文').fill(opening);
    const work = await createWork(page, writing);
    return { work, saved: () => writing.store.getConversation(work.id).conversation.settings };
}

async function confirmAction(page, action, pattern, accept = false) {
    let message;
    page.once('dialog', dialog => {
        message = dialog.message();
        return accept ? dialog.accept() : dialog.dismiss();
    });
    await button(page, action).click();
    expect(message).toMatch(pattern);
}

test('长期设定按人物、分类和生效场景筛选，重开编辑秘密并切换故事分支', async ({ page, writing }) => {
    const { work, saved } = await openWork(page, writing);
    const actor = work.settings.characterId;
    const secret = '电报署名是伪造的';
    const revised = '电报署名来自船长';
    await button(page, '新增场景').click();
    await field(page, '场景标题').fill('交班');
    await field(page, '场景正文').fill('天亮了。');
    await saveWork(page);
    const [first, next] = saved().writing.scenes;
    await tab(page, '考据');
    const editor = page.locator('[data-research="editor"]');
    const facts = page.locator('[data-research="facts"]');
    await editor.locator('summary').click();
    await editor.getByLabel('条目类型').selectOption('canon');
    await editor.getByLabel('资料分类').selectOption('secret');
    await field(editor, '事实或疑点').fill(secret);
    await editor.getByLabel('从何时开始').selectOption(next.id);
    await editor.getByLabel('知情范围').selectOption('selected');
    await check(editor, /Bruno Fixture/);
    await button(editor, '加入条目').click();
    await saveWork(page);
    await gotoModern(page, 'writing', '创作工作台');
    await page.locator(`[data-writing-open="${work.id}"]`).click();
    await tab(page, '考据');
    await page.getByLabel('按分类筛选').selectOption('none');
    await expect(facts).not.toContainText(secret);
    await page.getByLabel('按分类筛选').selectOption('secret');
    await page.getByLabel('按知情人筛选').selectOption('public');
    await expect(facts).not.toContainText(secret);
    await page.getByLabel('按知情人筛选').selectOption(`actor:${actor}`);
    await page.getByLabel('按状态筛选').selectOption('active');
    await expect(facts).toContainText(secret);
    await page.locator(`[data-writing-scene="${first.id}"]`).click();
    await expect(facts).not.toContainText(secret);
    await page.getByLabel('按状态筛选').selectOption('later');
    await expect(facts).toContainText(secret);
    await page.locator(`[data-writing-scene="${next.id}"]`).click();
    await button(page, '清除筛选').click();
    await tab(page, '分支');
    await button(page, '保存检查点').click();
    await saveWork(page);
    const main = saved().writing.timeline.id;
    await field(page, '新分支或检查点名称（可选）').fill('船长支线');
    await button(page, '新建分支').click();
    await tab(page, '考据');
    await button(facts, '编辑').click();
    await expect(editor.getByLabel('知情范围')).toHaveValue('selected');
    await field(editor, '事实或疑点').fill(revised);
    await button(editor, '更新条目').click();
    await saveWork(page);
    expect(saved().writing.research.facts).toMatchObject([{ category: 'secret', text: revised, visibleTo: [actor], fromSceneId: next.id }]);
    await tab(page, '分支');
    await page.getByLabel('其他分支').selectOption(main);
    await button(page, '切换分支').click();
    await tab(page, '考据');
    await expect(facts).toContainText(secret);
    await expect(facts).not.toContainText(revised);
});

async function blockSearches(page) {
    const searches = [];
    await page.route('**/api/search/**', route => {
        searches.push(route.request().url());
        return route.abort();
    });
    return searches;
}

test('保存后只提示未忽略的新疑点，查看不搜索、不调模型，也保留手改问题', async ({ page, writing }) => {
    const searches = await blockSearches(page);
    await openWork(page, writing);
    await tab(page, '资料');
    const hint = page.locator('[data-research="hint"]');
    const draft = field(page, '场景正文');
    const text = '桌上有一封电报。';
    await expect(hint).toBeVisible();
    await draft.fill(text);
    await expect(hint).toBeHidden();
    await saveWork(page);
    await expect(hint).toContainText('1 个资料点');
    await button(hint, '暂时忽略').click();
    await expect(hint).toBeHidden();
    await draft.fill(text + '旁边放着怀表。');
    await saveWork(page);
    await button(hint, '查看疑点').click();
    const question = field(page.locator('[data-research="ask-items"]'), '检索问题');
    await expect(question).toBeVisible();
    await expect(question).toHaveValue(/怀表/);
    await expect(page.getByLabel('公开问题')).toHaveValue('');
    await expect(button(page, '保存作品')).toBeDisabled();

    const edited = '当时如何给怀表上弦？';
    await question.fill(edited);
    await draft.fill(text + '旁边放着怀表和收音机。');
    await saveWork(page);
    await button(hint, '查看疑点').click();
    await expect(page.getByText(/已有 1 条建议待处理，没有替换/)).toBeVisible();
    await expect(question).toHaveValue(edited);
    expect(searches).toEqual([]);
    expect(writing.requests.turns).toHaveLength(0);
    expect(writing.model.calls).toHaveLength(0);
});

test('本地找缺口不调模型，模型建议可改，公开搜索预警可取消', async ({ page, writing }) => {
    const searches = await blockSearches(page);
    await openWork(page, writing);
    await tab(page, '考据');
    await page.getByText('创作考据建议', { exact: true }).click();
    const items = page.locator('[data-research="ask-items"]');
    await button(page, '本地分析').click();
    await expect(items).toContainText('电报');
    expect(writing.model.calls).toHaveLength(0);
    expect(writing.requests.turns).toHaveLength(0);
    const question = '晚清沿海如何收发电报？';
    writing.model.reply(JSON.stringify({ questions: [{ gap: '电报普及时间', question, category: 'item', quote: '一封电报' }] }));
    await confirmAction(page, '用模型分析', /替换/, true);
    await expect(items.locator('li')).toHaveCount(1);
    await expect(field(items, '检索问题')).toHaveValue(question);
    expect(writing.requests.turns.map(item => item.writingTask.kind)).toEqual(['research']);
    const edited = title + '中如何收发电报？';
    await field(items, '检索问题').fill(edited);
    await button(items, '填入搜索框').click();
    await expect(page.getByLabel('公开问题')).toHaveValue(edited);
    await confirmAction(page, '搜索', /确定公开搜索/);
    await expect(page.locator('[data-research="search-status"]')).toContainText('尚未搜索');
    await expect(page.getByLabel('公开问题')).toHaveValue(edited);
    expect(searches).toEqual([]);
});

const source = '林舟守在雾港。雾港终年有雾。';
const extraction = JSON.stringify({
    characters: [{ name: '林舟', description: '', personality: '', scenario: '守在雾港', quote: '林舟守在雾港。' }],
    entries: [{ title: '雾港', keys: ['雾港'], content: '雾港终年有雾。', quote: '雾港终年有雾。' }],
});

async function openWorkshop(page, writing) {
    const { saved } = await openWork(page, writing);
    await tab(page, '资料');
    const panel = page.locator('[data-extract="panel"]');
    await panel.locator(':scope > summary').click();
    await panel.locator('[data-extract-field="source"]').fill(source);
    return { panel, saved };
}

test('工坊保护脏稿，提取断线期间互锁，恢复只查询原任务', async ({ page, writing }) => {
    const { panel, saved } = await openWorkshop(page, writing);
    const draft = opening + '电报没有落款。';
    await field(page, '场景正文').fill(draft);
    await expect(button(panel, '开始提取')).toBeDisabled();
    await expect(panel.locator('[data-extract="hint"]')).toContainText('保存');
    await saveWork(page);
    await page.route('**/turns/*', route => route.abort(), { times: 1 });
    const release = writing.model.hold();
    try {
        await button(panel, '开始提取').click();
        await expect(button(panel, '检查状态')).toBeVisible();
        await tab(page, '考据');
        await page.getByText('创作考据建议', { exact: true }).click();
        await button(page, '用模型分析').click();
        await expect(page.locator('[data-research="ask-status"]')).toContainText(/提取|工坊/);
        await tab(page, '资料');
    } finally {
        release(extraction);
    }
    await button(panel, '检查状态').click();
    await expect(panel.locator('blockquote')).toHaveCount(2);
    expect(writing.requests.turns.map(item => item.writingTask.kind)).toEqual(['extract']);
    expect(writing.model.calls).toHaveLength(1);
    expect(saved().writing.scenes[0].text).toBe(draft);
});

test('工坊独立提取并核对引文，取消保留编辑，确认导入后预览换绑并以新角色生成', async ({ page, writing }) => {
    await writing.allowMaterialImports();
    const uploads = [];
    page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (['/api/characters/import', '/api/worldinfo/import'].includes(path)) uploads.push(path);
    });
    const { panel, saved } = await openWorkshop(page, writing);
    const before = saved();
    writing.model.reply(extraction);
    await button(panel, '开始提取').click();
    await expect(panel.locator('blockquote')).toHaveText(['林舟守在雾港。', '雾港终年有雾。']);
    const prompt = JSON.stringify(writing.model.calls[0].messages);
    expect(prompt).toContain(source);
    for (const privateText of [title, opening, 'Bruno Fixture', 'Bruno visible description.']) expect(prompt).not.toContain(privateText);
    const card = panel.locator('[data-extract-item="0"]');
    await card.locator('summary').click();
    const description = card.locator('[data-extract-field="description"]');
    const edited = '带着银色罗盘的领航员';
    await description.fill(edited);
    await panel.getByLabel('世界书名称').fill('雾港志');
    const submit = '导入所选（1 角色 / 1 词条）';
    await expect(panel.locator('[data-extract-action="import"]')).toBeDisabled();
    await button(panel, '全选').click();
    await confirmAction(page, submit, /林舟[\s\S]*雾港志/);
    await confirmAction(page, '作品列表', /提取|工坊|素材/);
    await expect(description).toHaveValue(edited);
    expect(uploads).toEqual([]);
    const original = panel.locator('[data-extract-field="source"]');
    await original.fill(source + '次日放晴。');
    await expect(button(panel, submit)).toBeDisabled();
    await button(panel, '恢复提取时的原作').click();
    await expect(original).toHaveValue(source);
    await expect(description).toHaveValue(edited);
    await confirmAction(page, submit, /确认导入/, true);
    await expect(panel.locator('[data-extract="status"]')).toContainText('已完成 2 项');
    expect(uploads).toEqual(['/api/characters/import', '/api/worldinfo/import']);
    expect(saved()).toEqual(before);
    await button(panel, '带入「调整素材」').click();
    await button(page, '移除Bruno Fixture').click();
    await button(page, '预览差异').click();
    const preview = page.getByRole('region', { name: '换绑预览' });
    await expect(preview).toContainText(/林舟\s*新增/);
    await expect(preview).toContainText(/雾港志\s*新增/);
    expect(saved()).toEqual(before);
    await expectSubmission(page, '确认调整素材', '/writing/rebind', 200);
    await expect(button(page, '调整素材')).toBeVisible();
    const { characterId, worldbookIds, writing: manuscript } = saved();
    expect(manuscript.sources).toEqual({ characterIds: ['林舟.png'], worldbookIds: ['雾港志'] });
    expect(writing.store.getResource(characterId).data.description).toBe(edited);
    expect(writing.store.getResource(worldbookIds[0]).data.entries[0].content).toBe('雾港终年有雾。');
    await tab(page, '导演');
    await page.getByRole('combobox', { name: '由谁推进' }).selectOption(characterId);
    writing.model.reply('林舟低头看了看罗盘。');
    await field(page, '导演指令').fill('回到雾港');
    await button(page, '推进一步').click();
    await expect(page.getByRole('group', { name: '预览正文' })).toContainText('低头看了看罗盘');
    expect(writing.requests.turns.at(-1).writingTask.actorId).toBe(characterId);
    const generation = JSON.stringify(writing.model.calls.at(-1).messages);
    expect(generation).toContain(edited);
    expect(generation).not.toContain('Bruno visible description.');
    await button(page, '放弃').click();
});
