import { expect } from '@playwright/test';
import { gotoModern } from './modern-test-utils.js';
import { test } from './modern-writing-fixture.js';

test.describe.configure({ mode: 'default', timeout: 20000 });
test.use({ serviceWorkers: 'block' });

const button = (page, name) => page.getByRole('button', { name, exact: true });
const field = (page, name) => page.getByRole('textbox', { name, exact: true });
const connection = page => page.getByRole('combobox', { name: '模型连接' });

async function startWork(page, title) {
    await gotoModern(page, 'writing', '创作工作台');
    await button(page, '新建作品').click();
    await field(page, '作品标题').fill(title);
}

async function createWork(page, writing, expectedAttempts = 1) {
    await button(page, '创建作品').click();
    await expect(button(page, '保存作品')).toBeVisible();
    expect(writing.requests.creates).toHaveLength(expectedAttempts);
    const works = writing.store.listConversations().filter(item => item.settings.writing);
    expect(works).toHaveLength(1);
    return works[0];
}

async function expectSubmission(page, action, endpoint, status) {
    const [response] = await Promise.all([
        page.waitForResponse(result => result.url().endsWith(endpoint)),
        button(page, action).click(),
    ]);
    expect(response.status()).toBe(status);
}

async function saveWork(page) {
    await expectSubmission(page, '保存作品', '/commands', 200);
    await expect(page.locator('[data-writing-status]')).toContainText('已保存');
}

test('creates a handwritten work, saves both scenes and reopens the active one from the account', async ({ page, writing }) => {
    writing.store.createConversation({ title: '普通 Agent 会话' });
    await startWork(page, '灯塔');
    await expect(connection(page)).toHaveValue('');
    await expect(page.getByRole('combobox', { name: '类型' }).locator('option')).toHaveText(['原创', '同人', '短篇', '互动故事', '续写']);
    const work = await createWork(page, writing);
    expect(writing.requests.creates[0]).toEqual({
        schemaVersion: 1, title: '灯塔', characterIds: [], worldbookIds: [],
        writing: { kind: 'original', brief: '', scenes: [{ id: expect.any(String), title: '场景 1', text: '' }], activeSceneId: expect.any(String) },
    });
    expect(work.settings.connectionId).toBeUndefined();
    await expect(page.getByRole('link', { name: 'Agent 会话' })).toHaveAttribute('href', `/modern/?view=agent&cid=${work.id}`);

    const first = '守塔人听见了两声汽笛。';
    const second = '  “{{user}}，你听见了吗？”\n\n<灯塔> & 海面  ';
    await field(page, '作品标题').fill('雾中灯塔');
    await field(page, '创作简述').fill('两次靠岸，一次告别。');
    await page.getByRole('combobox', { name: '类型' }).selectOption('short');
    await field(page, '场景标题').fill('夜航');
    await field(page, '场景正文').fill(first);
    await button(page, '新增场景').click();
    await field(page, '场景标题').fill('靠岸');
    await field(page, '场景正文').fill(second);
    await page.getByRole('button', { name: /夜航/ }).click();
    await expect(field(page, '场景正文')).toHaveValue(first);
    await page.getByRole('button', { name: /靠岸/ }).click();
    await expect(field(page, '场景正文')).toHaveValue(second);
    await saveWork(page);

    const { scenes, activeSceneId } = writing.store.getConversation(work.id).conversation.settings.writing;
    expect(scenes).toEqual([
        { id: work.settings.writing.activeSceneId, title: '夜航', text: first },
        { id: expect.any(String), title: '靠岸', text: second },
    ]);
    expect(activeSceneId).toBe(scenes[1].id);
    expect(activeSceneId).not.toBe(scenes[0].id);
    expect(writing.requests.commands).toEqual([{
        schemaVersion: 1, type: 'conversation.configure', expectedContentRevision: work.contentRevision, title: '雾中灯塔',
        settings: { writing: { version: 1, kind: 'short', brief: '两次靠岸，一次告别。', sources: { characterIds: [], worldbookIds: [] }, scenes, activeSceneId } },
    }]);

    // Start a new document so the in-memory editor cannot answer the reopen.
    await gotoModern(page, 'writing', '创作工作台');
    const works = page.locator('[data-writing-open]');
    await expect(works).toHaveCount(1);
    await expect(works).toContainText('雾中灯塔');
    await expect(works).toContainText('靠岸');
    await works.click();
    await expect(field(page, '场景正文')).toHaveValue(second);
    await expect(field(page, '创作简述')).toHaveValue('两次靠岸，一次告别。');
    await expect(page.locator('[data-writing-scene][aria-current="true"]')).toContainText('靠岸');
    expect(writing.requests.opens).toContain(work.id);
    await page.getByRole('button', { name: /夜航/ }).click();
    await expect(field(page, '场景正文')).toHaveValue(first);
});

test('previews ordered multi-selection and keeps linked books separate from explicit sources', async ({ page, writing }) => {
    const agent = writing.addAgentConnection();
    await startWork(page, '北海航路');
    await page.getByRole('combobox', { name: '类型' }).selectOption('fanfic');
    await connection(page).selectOption(`agent:${agent.id}`);
    await page.getByLabel('搜索角色卡').fill('bruno.png');
    await page.getByRole('checkbox', { name: /Bruno Fixture/ }).check();
    await page.getByLabel('搜索角色卡').fill('Alice');
    await page.getByRole('checkbox', { name: /Alice Fixture/ }).check();
    await expect(page.locator('[data-writing-chips="characterIds"] button')).toHaveText(['1. Bruno Fixture', '2. Alice Fixture']);
    await page.getByRole('checkbox', { name: '港口志' }).check();
    await page.getByRole('checkbox', { name: /北海航线/ }).check();
    await button(page, '预检素材').click();

    const feedback = page.locator('[data-writing-feedback]');
    await expect(feedback).toContainText('预检通过');
    await expect(feedback).toContainText('Bruno Fixture、Alice Fixture');
    await expect(feedback).toContainText('ModernLore（1 条）');
    expect(writing.store.listConversations()).toHaveLength(0);
    expect(writing.store.listResources()).toEqual([agent]);
    const sources = { characterIds: ['bruno.png', 'alice.png'], worldbookIds: ['港口志', '航线图'] };
    expect(writing.requests.previews).toEqual([expect.objectContaining({
        ...sources, schemaVersion: 1, connectionId: agent.id, writing: expect.objectContaining({ kind: 'fanfic' }),
    })]);
    const work = await createWork(page, writing);
    expect(writing.requests.creates).toEqual(writing.requests.previews);
    expect(work.settings.writing.sources).toEqual(sources);
    expect(work.settings.connectionId).toBe(agent.id);
    const { members } = writing.store.getResource(work.settings.groupId).data;
    expect(members.map(id => writing.store.getResource(id).name)).toEqual(['Bruno Fixture', 'Alice Fixture']);
    expect(work.settings.characterId).toBe(members[0]);
    expect(work.settings.worldbookIds.map(id => writing.store.getResource(id).name).sort()).toEqual(['ModernLore', '港口志', '航线图'].sort());
    await expect(page.locator('[data-writing-source-link]')).toHaveCount(4);
    await field(page, '场景正文').fill('海面升起白雾。');
    await saveWork(page);
    expect(writing.store.getConversation(work.id).conversation.settings).toMatchObject({
        connectionId: agent.id, groupId: work.settings.groupId, characterId: members[0],
        worldbookIds: work.settings.worldbookIds, writing: { sources },
    });
});

test('uses the configured workspace model only on explicit selection', async ({ page, writing }) => {
    await writing.configureWorkspaceModel();
    await startWork(page, '沿海纪事');
    await expect(connection(page)).toHaveValue('');
    await connection(page).selectOption('workspace');
    const work = await createWork(page, writing);
    expect(writing.requests.creates[0].useWorkspaceConnection).toBe(true);
    expect(writing.requests.creates[0]).not.toHaveProperty('connectionId');
    expect(writing.store.getResource(work.settings.connectionId).data.model).toBe('fake-workspace');
    await connection(page).selectOption('');
    await saveWork(page);
    expect(writing.requests.commands[0].settings.connectionId).toBeNull();
    expect(writing.store.getConversation(work.id).conversation.settings.connectionId).toBeNull();
});

test('explains a 422, keeps the opening scene and lets the writer remove only the unsupported book', async ({ page, writing }) => {
    await startWork(page, '渡口');
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景正文').fill('船到岸边，天已亮了。');
    await page.getByRole('checkbox', { name: '港口志' }).check();
    await page.getByRole('checkbox', { name: '正则词条' }).check();
    for (const [action, endpoint] of [['预检素材', 'preview'], ['创建作品', 'create']]) {
        await expectSubmission(page, action, `/writing/${endpoint}`, 422);
        await expect(page.getByRole('alert')).toContainText(/世界书.*正则/);
    }
    await expect(field(page, '场景正文')).toHaveValue('船到岸边，天已亮了。');
    await expect(page.getByRole('checkbox', { name: '正则词条' })).toBeChecked();
    expect(writing.store.listConversations()).toEqual([]);
    expect(writing.store.listResources()).toEqual([]);
    await button(page, '移除正则词条').click();
    await button(page, '预检素材').click();
    await expect(page.locator('[data-writing-feedback]')).toContainText('预检通过');
    const work = await createWork(page, writing, 2);
    expect(work.settings.writing.sources.worldbookIds).toEqual(['港口志']);
    await expect(field(page, '场景正文')).toHaveValue('船到岸边，天已亮了。');
});

test('does not submit a duplicate when the creation response is lost after commit', async ({ page, writing }) => {
    await startWork(page, '回声');
    await field(page, '创作简述').fill('雾中传来回声。');
    writing.loseNextCreateResponse();
    await button(page, '创建作品').click();
    await expect(page.getByRole('alert')).toContainText(/写入结果未确认.*避免重复提交/);
    await expect(field(page, '创作简述')).toHaveValue('雾中传来回声。');
    page.once('dialog', dialog => dialog.accept());
    await button(page, '作品列表').click();
    const works = page.locator('[data-writing-open]');
    await expect(works).toHaveCount(1);
    await works.click();
    await expect(field(page, '创作简述')).toHaveValue('雾中传来回声。');
    expect(writing.requests.creates).toHaveLength(1);
});

test('keeps later edits dirty while a shortcut save is in flight', async ({ page, writing }) => {
    await startWork(page, '风向');
    const work = await createWork(page, writing);
    const text = field(page, '场景正文');
    await text.fill('北风。');
    const gate = Promise.withResolvers();
    await page.route('**/conversations/*/commands', async route => {
        await gate.promise;
        await route.fallback();
    }, { times: 1 });
    try {
        await Promise.all([
            page.waitForRequest(request => request.url().endsWith('/commands')),
            text.press('Control+s'),
        ]);
        await expect(button(page, '保存作品')).toBeDisabled();
        await text.fill('北风。阵雨。');
        await text.press('Control+s');
    } finally {
        gate.resolve();
    }
    await expect(button(page, '保存作品')).toBeEnabled();
    await expect(page.locator('[data-writing-status]')).toContainText('未保存');
    await expect(text).toHaveValue('北风。阵雨。');
    const committed = writing.store.getConversation(work.id).conversation;
    expect(committed.settings.writing.scenes[0].text).toBe('北风。');
    page.once('dialog', dialog => dialog.dismiss());
    await button(page, '作品列表').click();
    await expect(text).toHaveValue('北风。阵雨。');
    await saveWork(page);
    expect(writing.requests.commands.map(item => item.expectedContentRevision)).toEqual([work.contentRevision, committed.contentRevision]);
    expect(writing.store.getConversation(work.id).conversation.settings.writing.scenes[0].text).toBe('北风。阵雨。');
});

test('preserves the draft after a conflict and requires an explicit save against the reviewed version', async ({ page, writing }) => {
    await startWork(page, '两封信');
    const work = await createWork(page, writing);
    await field(page, '场景正文').fill('本地未寄出的信。');
    const original = work.settings.writing;
    const remote = writing.store.command(work.id, {
        schemaVersion: 1, type: 'conversation.configure', expectedContentRevision: work.contentRevision,
        settings: { writing: { ...original, scenes: [{ ...original.scenes[0], text: '另一台设备的来信。' }] } },
    }).conversation;
    await expectSubmission(page, '保存作品', '/commands', 409);
    await expect(page.locator('[data-writing-feedback]')).toContainText('版本冲突');
    await expect(button(page, '保存作品')).toBeDisabled();
    await expect(field(page, '场景正文')).toHaveValue('本地未寄出的信。');
    await button(page, '查看最新版本').click();
    await expect(page.locator('[data-writing-feedback]')).toContainText('另一台设备的来信。');
    page.once('dialog', dialog => dialog.dismiss());
    await button(page, '载入服务器版本').click();
    await expect(field(page, '场景正文')).toHaveValue('本地未寄出的信。');
    await button(page, '保留本地稿继续编辑').click();
    await expect(field(page, '场景正文')).toHaveValue('本地未寄出的信。');
    expect(writing.requests.commands).toHaveLength(1);
    expect(writing.store.getConversation(work.id).conversation).toEqual(remote);
    await saveWork(page);
    expect(writing.requests.commands.map(item => item.expectedContentRevision)).toEqual([work.contentRevision, remote.contentRevision]);
    expect(writing.store.getConversation(work.id).conversation.settings.writing.scenes[0].text).toBe('本地未寄出的信。');
});

async function expectNarrowLayout(page) {
    for (const selector of ['html', '#content']) {
        const overflow = await page.locator(selector).evaluate(element => element.scrollWidth - element.clientWidth);
        expect(overflow, `${selector} should fit the viewport`).toBeLessThanOrEqual(1);
    }
}

test('keeps the new-work form, manuscript and library usable on a narrow screen', async ({ page, writing }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await gotoModern(page, 'dashboard', '工作台');
    await page.locator('#mobileMenuButton').click();
    const entry = page.locator('.sidebar.open [data-route="writing"]');
    await expect(entry).toHaveText('创作');
    await entry.click();
    await expect(page).toHaveURL(/\/modern\/\?view=writing(&|$)/);
    await expect(page.locator('.page-title')).toHaveText('创作工作台');
    await button(page, '新建作品').click();
    await field(page, '作品标题').fill('海上长夜'.repeat(12));
    await page.getByRole('checkbox', { name: /Alice Fixture/ }).check();
    await expectNarrowLayout(page);
    const work = await createWork(page, writing);
    await field(page, '场景标题').fill('未送达的信'.repeat(10));
    await field(page, '场景正文').fill('她提着灯，沿岸走去。');
    await expectNarrowLayout(page);
    await saveWork(page);
    await button(page, '作品列表').click();
    const item = page.locator(`[data-writing-open="${work.id}"]`);
    await expect(item).toBeVisible();
    await expectNarrowLayout(page);
    await item.click();
    await expect(field(page, '场景正文')).toHaveValue('她提着灯，沿岸走去。');
});
