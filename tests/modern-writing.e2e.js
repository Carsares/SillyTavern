import { expect } from '@playwright/test';
import { gotoModern } from './modern-test-utils.js';
import { button, connection, createWork, expectSubmission, field, saveWork, startWork, test } from './modern-writing-fixture.js';

test.describe.configure({ mode: 'default', timeout: 20000 });
test.use({ serviceWorkers: 'block' });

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

async function expectNarrowLayout(page, ...panels) {
    for (const selector of ['html', '#content', ...panels]) {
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

const opening = '风停了，灯塔刚刚亮起。';
const brief = '全篇不出现日期。';
const direction = '从远处的船笛声写起。';
const stopAt = '听到第三声船笛就停笔。';
const actor = page => page.getByRole('combobox', { name: '由谁推进' });
const preview = page => page.getByRole('group', { name: '预览正文' });

async function openDirector(page, writing, { cast = false, connected = true, timing = false } = {}) {
    const agent = connected && writing.addAgentConnection();
    await startWork(page, '海雾来信');
    if (agent) await connection(page).selectOption(`agent:${agent.id}`);
    await field(page, '创作简述').fill(brief);
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景标题').fill('雾港夜航');
    await field(page, '场景正文').fill(opening);
    if (cast) {
        await page.getByRole('checkbox', { name: /Alice Fixture/ }).check();
        await page.getByRole('checkbox', { name: /Bruno Fixture/ }).check();
        await page.getByRole('checkbox', { name: '港口志' }).check();
    }
    if (timing) {
        await page.getByRole('checkbox', { name: '潮汐表' }).check();
        await expectSubmission(page, '预检素材', '/writing/preview', 422);
        await page.getByRole('checkbox', { name: /按采纳步数计时/ }).check();
        await expectSubmission(page, '预检素材', '/writing/preview', 200);
        expect(writing.requests.previews.at(-1).useWritingTiming).toBe(true);
    }
    const work = await createWork(page, writing);
    await page.getByRole('tab', { name: '导演' }).click();
    await expect(page.locator('textarea[aria-label="导演指令"]')).toBeVisible();
    return work;
}

function expectSavedWorkUnchanged(writing, work) {
    const snapshot = writing.store.getConversation(work.id);
    expect(snapshot.messages).toEqual([]);
    expect(snapshot.conversation.settings.writing).toEqual(work.settings.writing);
    expect(writing.requests.commands).toEqual([]);
}

test('directs a selected actor immediately after creation and discards the preview without editing the scene', async ({ page, writing }) => {
    const work = await openDirector(page, writing, { cast: true });
    const [, bruno] = writing.store.getResource(work.settings.groupId).data.members;
    const reply = '第一声船笛掠过水面。';
    writing.model.reply(reply);
    await actor(page).selectOption(bruno);
    await field(page, '导演指令').fill(direction);
    await field(page, '停笔要求').fill(stopAt);
    await button(page, '推进一步').click();
    await expect(preview(page)).toContainText(reply);
    await expect(button(page, '采纳')).toBeEnabled();
    await expect(field(page, '场景正文')).toHaveValue(opening);

    expect(writing.requests.turns).toHaveLength(1);
    const [request] = writing.requests.turns;
    expect(request).toMatchObject({
        schemaVersion: 1, type: 'auxiliary', expectedContentRevision: work.contentRevision,
        writingTask: { kind: 'direct', sceneId: work.settings.writing.activeSceneId, actorId: bruno },
    });
    for (const text of [brief, '雾港夜航', opening, direction, stopAt]) expect(request.content).toContain(text);
    expect(request.content).not.toContain('visible description.');
    expect(writing.model.calls).toHaveLength(1);
    const prompt = JSON.stringify(writing.model.calls[0].messages);
    expect(prompt).toContain('Bruno visible description.');
    expect(prompt).not.toContain('Alice visible description.');
    expect(prompt).toContain('港口志的灯塔');
    expect(writing.store.getTurn(writing.requests.reads.at(-1))).toMatchObject({ status: 'completed', content: reply });
    await button(page, '放弃').click();
    await expect(preview(page)).toBeHidden();
    await expect(field(page, '场景正文')).toHaveValue(opening);
    expectSavedWorkUnchanged(writing, work);
});

test('composes as narrator on a narrow screen and appends only the accepted preview to the draft', async ({ page, writing }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const alternate = writing.addAgentConnection('短篇专用', 'fake-story');
    const work = await openDirector(page, writing, { cast: true });
    const story = '第二声船笛响起。\n\n码头上只剩下那封信。';
    writing.model.reply(story);
    await actor(page).selectOption({ label: '自由叙述（全体角色）' });
    await page.getByRole('combobox', { name: '本次使用' }).selectOption(alternate.id);
    await field(page, '导演指令').fill('写一个有结局的海港故事。');
    await page.getByRole('spinbutton', { name: '目标字数' }).fill('650');
    await field(page, '停笔要求').fill(stopAt);
    await expectNarrowLayout(page, '#writing-panel-director');
    await button(page, '生成短篇').click();
    await expect(preview(page)).toContainText(story);
    await expectNarrowLayout(page, '#writing-panel-director');
    await expect(field(page, '场景正文')).toHaveValue(opening);
    expect(writing.requests.turns).toHaveLength(1);
    const [request] = writing.requests.turns;
    expect(request.type).toBe('auxiliary');
    expect(request.writingTask).toEqual({
        kind: 'compose', sceneId: work.settings.writing.activeSceneId, connectionId: alternate.id, connectionRevision: 1,
    });
    for (const text of [opening, '650', stopAt]) expect(request.content).toContain(text);
    expect(writing.model.calls[0].model).toBe('fake-story');
    const prompt = JSON.stringify(writing.model.calls[0].messages);
    expect(prompt).toContain('Alice visible description.');
    expect(prompt).toContain('Bruno visible description.');
    await button(page, '采纳').click();
    await expect(field(page, '场景正文')).toHaveValue(`${opening}\n\n${story}`);
    await expect(page.locator('[data-writing-status]')).toContainText('未保存');
    expectSavedWorkUnchanged(writing, work);
    await saveWork(page);
    const snapshot = writing.store.getConversation(work.id);
    expect(snapshot.conversation.settings.connectionId).toBe(work.settings.connectionId);
    expect(snapshot.conversation.settings.writing.scenes[0].text).toBe(`${opening}\n\n${story}`);
    expect(snapshot.conversation.settings.writing.scenes[0].versions).toEqual([expect.objectContaining({ text: opening })]);
    expect(snapshot.messages).toEqual([]);
});

async function selectRotation(page) {
    await actor(page).selectOption({ label: '多人轮换' });
    await page.getByRole('checkbox', { name: 'Alice Fixture' }).check();
    await page.getByRole('checkbox', { name: 'Bruno Fixture' }).check();
    await page.getByRole('checkbox', { name: '叙述者' }).uncheck();
}

test('invalidates a pending preview on brief edit and restarts rotation in the same scene after discard', async ({ page, writing }) => {
    const work = await openDirector(page, writing, { cast: true });
    const [alice] = writing.store.getResource(work.settings.groupId).data.members;
    const sceneId = work.settings.writing.activeSceneId;
    const revisedBrief = '全篇只写守塔人的所见所闻。';
    const discarded = '他已登上远处的客船。';
    writing.model.reply(discarded, '她看见灯光闪了两下。');
    await selectRotation(page);
    await button(page, '推进一步').click();
    await expect(preview(page)).toContainText(discarded);
    await expect(button(page, '采纳')).toBeEnabled();
    await page.getByRole('tab', { name: '资料' }).click();
    await field(page, '创作简述').fill(revisedBrief);
    await page.getByRole('tab', { name: '导演' }).click();
    await expect(page.getByText(/已过时，不能采纳/)).toBeVisible();
    await expect(button(page, '采纳')).toBeDisabled();
    await button(page, '放弃').click();
    await saveWork(page);
    await expect(actor(page)).toHaveValue('rotate');
    await button(page, '推进一步').click();
    await expect(preview(page)).toContainText('她看见灯光闪了两下。');
    const firstStep = { kind: 'direct', actorId: alice, sceneId, connectionId: work.settings.connectionId, connectionRevision: 1 };
    expect(writing.requests.turns.map(turn => turn.writingTask)).toEqual([firstStep, firstStep]);
    expect(writing.requests.turns[1].content).toContain(revisedBrief);
    expect(writing.requests.turns[1].content).not.toContain(discarded);
    await expect(field(page, '场景正文')).toHaveValue(opening);
});

test('rotates actors across steps and uses the intervening direction and earlier preview', async ({ page, writing }) => {
    const work = await openDirector(page, writing, { cast: true });
    const members = writing.store.getResource(work.settings.groupId).data.members;
    const lines = ['她把信压在航海图下。', '他伸手移开了航海图。'];
    const change = '让他发现信角露了出来。';
    writing.model.reply(...lines);
    await selectRotation(page);
    const steps = page.getByRole('spinbutton', { name: '连续步数' });
    await expect(steps).toHaveAttribute('min', '1');
    await expect(steps).toHaveAttribute('max', '6');
    await steps.fill('7');
    await button(page, '连续演绎').click();
    await expect(page.getByRole('alert')).toContainText(/连续步数.*1 到 6/);
    expect(writing.requests.turns).toEqual([]);
    await steps.fill('2');
    await page.getByRole('checkbox', { name: '连续演绎时每步后暂停' }).check();
    await field(page, '导演指令').fill(direction);
    await button(page, '连续演绎').click();
    await expect(preview(page)).toContainText(lines[0]);
    await expect(button(page, '继续下一步')).toBeVisible();
    expect(writing.requests.turns).toHaveLength(1);
    await field(page, '导演指令').fill(change);
    await button(page, '继续下一步').click();
    await expect(preview(page).locator('article p')).toHaveText(lines);
    expect(writing.requests.turns.map(item => item.writingTask.actorId)).toEqual(members);
    const [first, second] = writing.requests.turns;
    expect(first.content).toContain(direction);
    expect(second.content).toContain(change);
    expect(second.content).toContain(lines[0]);
    expect(second.content).toContain(opening);
    await expect(field(page, '场景正文')).toHaveValue(opening);
    await button(page, '采纳').click();
    await expect(field(page, '场景正文')).toHaveValue([opening, ...lines].join('\n\n'));
    expectSavedWorkUnchanged(writing, work);
});

test('uses the newly saved scene and keeps previous-scene context out of an actor viewpoint', async ({ page, writing }) => {
    const work = await openDirector(page, writing, { cast: true });
    const current = '远在内陆的车站，一只提箱被遗忘在长椅上。';
    await button(page, '新增场景').click();
    await field(page, '场景正文').fill(current);
    await expect(button(page, '推进一步')).toBeDisabled();
    await saveWork(page);
    const { activeSceneId } = writing.store.getConversation(work.id).conversation.settings.writing;
    expect(activeSceneId).not.toBe(work.settings.writing.activeSceneId);
    const [alice] = writing.store.getResource(work.settings.groupId).data.members;
    writing.model.reply('她走近提箱。', '提箱上印着港口的名字。');
    await actor(page).selectOption(alice);
    await button(page, '推进一步').click();
    await expect(preview(page)).toContainText('她走近提箱。');
    await button(page, '放弃').click();
    await actor(page).selectOption('');
    await button(page, '推进一步').click();
    await expect(preview(page)).toContainText('提箱上印着港口的名字。');
    const [character, narrator] = writing.requests.turns;
    const conn = { connectionId: work.settings.connectionId, connectionRevision: 1 };
    expect(character.writingTask).toEqual({ kind: 'direct', sceneId: activeSceneId, actorId: alice, ...conn });
    expect(narrator.writingTask).toEqual({ kind: 'direct', sceneId: activeSceneId, ...conn });
    expect(character.content).toContain(current);
    expect(character.content).not.toContain(opening);
    expect(narrator.content).toContain(current);
    expect(narrator.content).toContain(opening);
    expect(narrator.content).not.toContain('她走近提箱。');
    await expect(field(page, '场景正文')).toHaveValue(current);
});

test('stops a running turn on the server and prevents concurrent generation on the same work', async ({ page, writing }) => {
    const work = await openDirector(page, writing);
    const first = '雾里走来两个人。';
    writing.model.reply(first);
    writing.model.hold();
    await field(page, '导演指令').fill(direction);
    await page.getByRole('spinbutton', { name: '连续步数' }).fill('3');
    await button(page, '连续演绎').click();
    await expect.poll(() => writing.model.calls.length).toBe(2);
    const turnId = writing.store.getConversation(work.id).conversation.activeTurnId;
    expect(turnId).toBeTruthy();
    await expect(button(page, '推进一步')).toBeDisabled();
    await expect(button(page, '生成短篇')).toBeDisabled();
    await button(page, '停止').click();
    await expect.poll(() => writing.store.getTurn(turnId).status).toBe('stopped');
    expect(writing.requests.stops).toEqual([turnId]);
    expect(writing.model.calls[1].signal.aborted).toBe(true);
    await expect(button(page, '推进一步')).toBeEnabled();
    await expect(preview(page).locator('article p')).toHaveText([first]);
    await expect(field(page, '场景正文')).toHaveValue(opening);
    expect(writing.requests.turns).toHaveLength(2);
    expectSavedWorkUnchanged(writing, work);
});

test('rejects failed and empty results without offering to insert them', async ({ page, writing }) => {
    const work = await openDirector(page, writing);
    writing.model.reply(new Error('synthetic failure'), '  \n ');
    await field(page, '导演指令').fill(direction);
    for (const message of [/模型调用失败/, /模型未返回有效文本|模型返回了空内容/]) {
        await button(page, '推进一步').click();
        await expect(page.getByRole('alert')).toContainText(message);
        await expect(field(page, '场景正文')).toHaveValue(opening);
        await expect(button(page, '采纳')).toBeHidden();
    }
    expect(writing.requests.turns).toHaveLength(2);
    expectSavedWorkUnchanged(writing, work);
});

test('checks the existing turn after a lost status response without generating twice', async ({ page, writing }) => {
    const work = await openDirector(page, writing);
    writing.model.reply('第三声船笛落入雾里。');
    await page.route('**/turns/*', route => route.abort(), { times: 1 });
    await button(page, '推进一步').click();
    await expect(page.getByRole('alert')).toContainText('尚未确认');
    await expect(button(page, '生成短篇')).toBeDisabled();
    await button(page, '检查状态').click();
    await expect(preview(page)).toContainText('第三声船笛落入雾里。');
    expect(writing.requests.turns).toHaveLength(1);
    expect(writing.model.calls).toHaveLength(1);
    await expect(field(page, '场景正文')).toHaveValue(opening);
    expectSavedWorkUnchanged(writing, work);
});

test('keeps local edits made during generation and requires saving before the next request', async ({ page, writing }) => {
    const work = await openDirector(page, writing);
    const manuscript = field(page, '场景正文');
    const edited = opening + '她拆开了那封信。';
    const release = writing.model.hold();
    await button(page, '推进一步').click();
    await expect.poll(() => writing.model.calls.length).toBe(1);
    await manuscript.fill(edited);
    release('信封依然完好。');
    await expect(preview(page)).toContainText('信封依然完好。');
    await expect(page.getByText(/已过时，不能采纳/)).toBeVisible();
    await expect(manuscript).toHaveValue(edited);
    await expect(button(page, '推进一步')).toBeDisabled();
    await expect(button(page, '采纳')).toBeDisabled();
    await button(page, '放弃').click();
    await expect(page.getByRole('tabpanel', { name: '导演' }).getByText(/请先保存作品/)).toBeVisible();
    await expect(button(page, '推进一步')).toBeDisabled();
    await expect(page.locator('[data-writing-status]')).toContainText('未保存');
    expectSavedWorkUnchanged(writing, work);
    await saveWork(page);
    writing.model.reply('纸上是熟悉的笔迹。');
    await button(page, '推进一步').click();
    await expect(preview(page)).toContainText('纸上是熟悉的笔迹。');
    expect(writing.requests.turns).toHaveLength(2);
    expect(writing.requests.turns[1].content).toContain(edited);
    expect(writing.requests.turns[1].content).not.toContain('信封依然完好。');
    await expect(manuscript).toHaveValue(edited);
});

test('explains the missing model and leaves a handwritten work editable', async ({ page, writing }) => {
    const work = await openDirector(page, writing, { connected: false });
    await expect(page.locator('[data-director="hint"]')).toContainText('选择模型连接');
    for (const action of ['推进一步', '连续演绎', '生成短篇']) {
        await expect(button(page, action)).toBeDisabled();
    }
    await field(page, '场景正文').fill('我自己写完了这个故事。');
    await saveWork(page);
    expect(writing.store.getConversation(work.id).conversation.settings.writing.scenes[0].text).toBe('我自己写完了这个故事。');
    expect(writing.requests.turns).toEqual([]);
    expect(writing.model.calls).toEqual([]);
});

test('advances writing time and rotation only on adoption and resumes both after reopening', async ({ page, writing }) => {
    test.setTimeout(45000);
    const work = await openDirector(page, writing, { cast: true, timing: true });
    const [alice, bruno] = writing.store.getResource(work.settings.groupId).data.members;
    const settings = () => writing.store.getConversation(work.id).conversation.settings;
    const { creates, turns, completed } = writing.requests;
    expect(creates[0].useWritingTiming).toBe(true);
    const lines = ['她拆开了信封。', '他问起落款。', '她摇了摇头。'];
    writing.model.reply('废稿。', ...lines, '他推开窗。');
    await selectRotation(page);
    await field(page, '导演指令').fill(direction);
    await button(page, '推进一步').click();
    await expect(preview(page)).toContainText('废稿。');
    expect(JSON.stringify(writing.model.calls[0].messages)).toContain('潮汐表的灯塔');
    expect(completed[0].writingWorldInfo.turnIndex).toBe(1);
    expect(Object.keys(completed[0].writingWorldInfo.state)).toHaveLength(1);
    await button(page, '放弃').click();

    await page.getByRole('spinbutton', { name: '连续步数' }).fill('3');
    await button(page, '连续演绎').click();
    await expect(preview(page).locator('article p')).toHaveText(lines);
    expect(turns.map(item => item.writingTask.actorId)).toEqual([alice, alice, bruno, alice]);
    expect(turns.map(item => item.writingTask.previousTurnId)).toEqual([undefined, undefined, completed[1].id, completed[2].id]);
    expect(completed.map(turn => turn.writingWorldInfo.turnIndex)).toEqual([1, 1, 2, 3]);
    expect(settings().writing).toEqual(work.settings.writing);
    await button(page, '采纳').click();
    const adopted = [opening, ...lines].join('\n\n');
    await expect(field(page, '场景正文')).toHaveValue(adopted);
    expect(settings().writing).toEqual(work.settings.writing);
    await saveWork(page);
    const worldInfo = completed[3].writingWorldInfo;
    expect(settings().writing).toMatchObject({ worldInfo, scenes: [{ text: adopted, progress: { rotation: 3 }, worldInfo }] });
    expect(settings().worldInfo).toEqual(work.settings.worldInfo);

    await gotoModern(page, 'writing', '创作工作台');
    await page.locator(`[data-writing-open="${work.id}"]`).click();
    await expect(field(page, '场景正文')).toHaveValue(adopted);
    await page.getByRole('tab', { name: '导演' }).click();
    await selectRotation(page);
    await field(page, '导演指令').fill(direction);
    await button(page, '推进一步').click();
    await expect(preview(page)).toContainText('他推开窗。');
    expect(turns.at(-1).writingTask.actorId).toBe(bruno);
    expect(turns.at(-1).writingTask.previousTurnId).toBeUndefined();
    expect(completed.at(-1).writingWorldInfo.turnIndex).toBe(4);
    await button(page, '放弃').click();
    expect(settings().writing.worldInfo).toEqual(worldInfo);
    expect(settings().worldInfo).toEqual(work.settings.worldInfo);
});

test('keeps balanced tool rows and a work-specific default across scene changes', async ({ page, writing }) => {
    const agent = writing.addAgentConnection();
    await startWork(page, '雨夜来信');
    const work = await createWork(page, writing);
    const label = page.locator('[data-writing-default]');
    await expect(label).toHaveText('作品默认 · 仅手写');
    await connection(page).selectOption('agent:' + agent.id);
    await expect(label).toHaveText('作品默认 · 合成写作连接');
    await button(page, '新增场景').click();
    await saveWork(page);
    await expect(label).toHaveText('作品默认 · 合成写作连接');
    const tabs = page.getByRole('tablist', { name: '创作工具' }).getByRole('tab');
    for (const width of [1280, 1500, 1920, 360]) {
        await page.setViewportSize({ width, height: 800 });
        const rows = await tabs.evaluateAll(items => items.map(el => el.getBoundingClientRect().top));
        expect(await page.locator('html').evaluate(root => root.scrollWidth)).toBeLessThanOrEqual(width);
        expect(rows).toHaveLength(6);
        expect(rows.filter(y => y === rows[0])).toHaveLength(width === 1920 ? 6 : 3);
        expect(rows.slice(3).every(y => y === rows[3])).toBe(true);
    }
    await tabs.first().press('ArrowLeft');
    await expect(tabs.last()).toBeFocused();
    await expect(tabs.last()).toHaveCSS('outline-style', 'solid');
    await tabs.last().press('ArrowRight');
    await expect(tabs.first()).toBeFocused();
    await page.route('**/resources?kind=connection', route => route.fulfill({ json: { resources: [] } }));
    await gotoModern(page, 'writing', '创作工作台');
    await page.locator(`[data-writing-open="${work.id}"]`).click();
    await expect(label).toHaveText('作品默认 · 连接不可用');
    await connection(page).selectOption('');
    await saveWork(page);
    await expect(label).toHaveText('作品默认 · 仅手写');
});
