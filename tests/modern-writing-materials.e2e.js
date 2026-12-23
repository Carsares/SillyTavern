import { expect } from '@playwright/test';
import { cardFile, worldbookFile } from '../public/shared/conversation/writing-extract.js';
import { gotoModern } from './modern-test-utils.js';
import { button, connection, createWork, expectSubmission, field, saveWork, startWork, test } from './modern-writing-fixture.js';

test.describe.configure({ mode: 'default', timeout: 25000 });
test.use({ serviceWorkers: 'block' });

const check = (page, name) => page.getByRole('checkbox', { name }).check();
const mode = page => page.getByRole('combobox', { name: '已绑定素材的版本' });
const preview = page => page.getByRole('region', { name: '换绑预览' });
const book = content => ({ 0: { key: ['灯塔'], content, position: 1 } });

async function reopen(page) {
    await gotoModern(page, 'writing', '创作工作台');
    await page.locator('[data-writing-open]').click();
    await expect(button(page, '保存作品')).toBeVisible();
}

async function confirmBinding(page) {
    await expectSubmission(page, '确认调整素材', '/writing/rebind', 200);
    await expect(button(page, '调整素材')).toBeVisible();
}

test('换绑时保护脏稿，选择变化作废预览，确认后重开保留新顺序与正文', async ({ page, writing }) => {
    await startWork(page, '换班');
    await check(page, /Bruno Fixture/);
    await check(page, '港口志');
    const work = await createWork(page, writing);
    const saved = () => writing.store.getConversation(work.id).conversation;
    await field(page, '场景正文').fill('尚未交班。');
    await button(page, '调整素材').click();
    await expect(button(page, '预览差异')).toBeDisabled();
    await expect(page.locator('[data-rebind="hint"]')).toContainText('请先保存');
    await button(page, '取消调整').click();
    await saveWork(page);
    const before = saved();

    await button(page, '调整素材').click();
    await check(page, /Alice Fixture/);
    await button(page, '移除港口志').click();
    await check(page, /北海航线/);
    await button(page, '预览差异').click();
    await expect(preview(page)).toContainText(/港口志\s*移除/);
    await expect(preview(page)).toContainText(/Alice Fixture\s*新增/);
    await button(page, '上移Alice Fixture').click();
    await expect(preview(page)).toHaveCount(0);
    await button(page, '预览差异').click();
    await expect(preview(page)).toContainText('ModernLore');
    expect(saved()).toEqual(before);
    const sources = { characterIds: ['alice.png', 'bruno.png'], worldbookIds: ['航线图'] };
    const request = writing.requests.rebinds.at(-1);
    expect(request).toMatchObject({ ...sources, preview: true, syncCharacterIds: [], syncWorldbookIds: [] });
    await confirmBinding(page);
    expect(writing.requests.rebinds.at(-1)).toEqual({ ...request, preview: false, token: expect.any(String) });
    expect(saved().settings.writing.sources).toEqual(sources);
    expect(writing.store.getResource(saved().settings.characterId).name).toBe('Alice Fixture');
    await reopen(page);
    await expect(field(page, '场景正文')).toHaveValue('尚未交班。');
    await button(page, '调整素材').click();
    await expect(page.locator('[data-writing-chips="characterIds"] li')).toHaveText([/1. Alice Fixture/, /2. Bruno Fixture/]);
    await expect(page.locator('[data-writing-chips="worldbookIds"]')).toContainText('北海航线');
});

test('单项同步冻结其他快照，全量同步拒绝过期文件并允许重新预览', async ({ page, writing }) => {
    await startWork(page, '轮值表');
    await check(page, /Bruno Fixture/);
    await check(page, '港口志');
    const work = await createWork(page, writing);
    const saved = () => writing.store.getConversation(work.id).conversation;
    await writing.updateCharacter('bruno.png', { description: '新版守塔人' });
    await writing.updateWorldbook('港口志', book('新版灯塔'));
    await button(page, '调整素材').click();
    await mode(page).selectOption('selected');
    await check(page, '更新Bruno Fixture');
    await button(page, '预览差异').click();
    await expect(preview(page)).toContainText('新版守塔人');
    await expect(preview(page)).not.toContainText('新版灯塔');
    expect(writing.requests.rebinds.at(-1)).toMatchObject({ syncCharacterIds: ['bruno.png'], syncWorldbookIds: [] });
    await confirmBinding(page);
    const partial = saved();
    expect(writing.store.getResource(partial.settings.characterId).data.description).toBe('新版守塔人');
    expect(partial.settings.worldbookIds).toEqual(work.settings.worldbookIds);

    await writing.updateCharacter('bruno.png', { description: '第三任守塔人' });
    await button(page, '调整素材').click();
    await mode(page).selectOption('all');
    await button(page, '预览差异').click();
    await expect(preview(page)).toContainText('新版灯塔');
    await expect(preview(page)).toContainText('第三任守塔人');
    expect(writing.requests.rebinds.at(-1)).not.toHaveProperty('syncCharacterIds');
    expect(writing.requests.rebinds.at(-1)).not.toHaveProperty('syncWorldbookIds');
    await writing.updateWorldbook('港口志', book('最终版灯塔'));
    await expectSubmission(page, '确认调整素材', '/writing/rebind', 409);
    await expect(page.locator('[data-writing-rebind] [role="alert"]')).toContainText('重新预览');
    await expect(button(page, '确认调整素材')).toHaveCount(0);
    expect(saved()).toEqual(partial);
    await button(page, '预览差异').click();
    await expect(preview(page)).toContainText('最终版灯塔');
    await confirmBinding(page);
    const { settings, contentRevision } = saved();
    expect(contentRevision).toBe(partial.contentRevision + 1);
    expect(writing.store.getResource(settings.characterId).data.description).toBe('第三任守塔人');
    expect(writing.store.getResource(settings.worldbookIds[0]).data.entries[0].content).toBe('最终版灯塔');
});

test('高级世界书和计时需分别开启，重开后换绑沿用两项设置', async ({ page, writing }) => {
    await startWork(page, '潮汐');
    await check(page, '正则词条');
    await expectSubmission(page, '预检素材', '/writing/preview', 422);
    await check(page, '启用酒馆高级世界书');
    await expectSubmission(page, '预检素材', '/writing/preview', 200);
    await check(page, '潮汐表');
    await expectSubmission(page, '预检素材', '/writing/preview', 422);
    await check(page, '按采纳步数计时');
    await expectSubmission(page, '预检素材', '/writing/preview', 200);
    const work = await createWork(page, writing);
    const options = { useWritingTiming: true, useWritingWorldInfo: true };
    expect(writing.requests.creates[0]).toMatchObject(options);
    for (const id of work.settings.worldbookIds) expect(writing.store.getResource(id).data.tavern).toBe(true);
    await reopen(page);
    await button(page, '调整素材').click();
    await page.getByText('世界书设置', { exact: true }).click();
    for (const name of ['启用酒馆高级世界书', '按采纳步数计时']) {
        await expect(page.getByRole('checkbox', { name })).toBeChecked();
    }
    await mode(page).selectOption('all');
    await expectSubmission(page, '预览差异', '/writing/rebind', 200);
    expect(writing.requests.rebinds.at(-1)).toMatchObject(options);
});

const basicOption = page => page.getByRole('checkbox', { name: '只取角色基础资料' });
const blockedCard = {
    regex_scripts: [{ scriptName: '合成脚本', findRegex: '/雾/g', replaceString: '', disabled: false }],
    depth_prompt: { prompt: '合成深度提示', depth: 4, role: 'system' }, world: '不存在的关联书',
};

test('受阻的卡默认拒绝，勾选只取基础资料后可创建和更新，手选书仍按原规则检查', async ({ page, writing }) => {
    await writing.updateCharacter('bruno.png', { extensions: blockedCard });
    await startWork(page, '夜航');
    await check(page, /Bruno Fixture/);
    await expect(basicOption(page)).not.toBeChecked();
    await expectSubmission(page, '预检素材', '/writing/preview', 422);
    await expect(page.locator('[data-writing-feedback]')).toContainText('勾选「只取角色基础资料」');
    expect(writing.requests.previews[0]).not.toHaveProperty('basicCharactersOnly');
    await basicOption(page).check();
    await check(page, '正则词条');
    await expectSubmission(page, '预检素材', '/writing/preview', 422);
    await button(page, '移除正则词条').click();
    await check(page, '港口志');
    await expectSubmission(page, '预检素材', '/writing/preview', 200);
    await expect(page.locator('.writing-summary')).toBeVisible();
    await basicOption(page).uncheck();
    await expect(page.locator('.writing-summary')).toHaveCount(0);
    await basicOption(page).check();
    const work = await createWork(page, writing);
    expect(writing.requests.creates[0]).toEqual(writing.requests.previews.at(-1));
    expect(writing.requests.creates[0].basicCharactersOnly).toBe(true);
    expect(writing.store.getResource(work.settings.characterId).data).toEqual({
        description: 'Bruno visible description.', personality: 'Direct', scenario: 'Second fixture scenario',
    });
    expect(work.settings.worldbookIds.map(id => writing.store.getResource(id).name)).toEqual(['港口志']);

    await writing.updateCharacter('bruno.png', { description: '新版守塔人' });
    await button(page, '调整素材').click();
    await expect(basicOption(page)).not.toBeChecked();
    await mode(page).selectOption('all');
    // 原卡没有被改动，不勾选时仍会被拒绝。
    await expectSubmission(page, '预览差异', '/writing/rebind', 422);
    await expect(page.locator('[data-writing-rebind] [role="alert"]')).toContainText('勾选「只取角色基础资料」');
    await basicOption(page).check();
    await button(page, '预览差异').click();
    await expect(preview(page)).toContainText('新版守塔人');
    const request = writing.requests.rebinds.at(-1);
    expect(request.basicCharactersOnly).toBe(true);
    await confirmBinding(page);
    expect(writing.requests.rebinds.at(-1)).toEqual({ ...request, preview: false, token: expect.any(String) });
    const { settings } = writing.store.getConversation(work.id).conversation;
    expect(writing.store.getResource(settings.characterId).data.description).toBe('新版守塔人');
    expect(settings.worldbookIds).toEqual(work.settings.worldbookIds);
    await button(page, '调整素材').click();
    await expect(basicOption(page)).not.toBeChecked();
});

test('只取基础资料时部分更新保留旧关联书，全部更新先提示移除', async ({ page, writing }) => {
    await startWork(page, '旧航线');
    await check(page, /Alice Fixture/);
    await check(page, '港口志');
    const work = await createWork(page, writing);
    const bookNames = () => writing.store.getConversation(work.id).conversation.settings.worldbookIds.map(id => writing.store.getResource(id).name);
    expect(bookNames()).toEqual(['港口志', 'ModernLore']);
    await writing.updateCharacter('alice.png', { description: '新版领航员', extensions: blockedCard });
    await button(page, '调整素材').click();
    await mode(page).selectOption('selected');
    await check(page, '更新Alice Fixture');
    await basicOption(page).check();
    await button(page, '预览差异').click();
    await expect(preview(page)).toContainText('新版领航员');
    await expect(preview(page)).not.toContainText(/ModernLore\s*移除/);
    await confirmBinding(page);
    expect(bookNames()).toEqual(['港口志', 'ModernLore']);

    await button(page, '调整素材').click();
    await mode(page).selectOption('all');
    await basicOption(page).check();
    await button(page, '预览差异').click();
    await expect(preview(page)).toContainText(/ModernLore\s*移除/);
    expect(bookNames()).toEqual(['港口志', 'ModernLore']);
    await confirmBinding(page);
    expect(bookNames()).toEqual(['港口志']);
});

test('放弃生成并重开后按时间倒序查看实际发送内容，详情与模型输入一致', async ({ page, writing }) => {
    const agent = writing.addAgentConnection();
    await startWork(page, '发送记录');
    await connection(page).selectOption(`agent:${agent.id}`);
    await check(page, /Bruno Fixture/);
    await check(page, '港口志');
    const work = await createWork(page, writing);
    await page.getByRole('tab', { name: '导演' }).click();
    await page.getByRole('combobox', { name: '由谁推进' }).selectOption(work.settings.characterId);
    for (const instruction of ['走向灯塔 <b>旧港</b>', '离开灯塔']) {
        writing.model.reply('雾散了。');
        await field(page, '导演指令').fill(instruction);
        await button(page, '推进一步').click();
        await button(page, '放弃').click();
    }
    const ids = writing.requests.completed.map(turn => turn.id).reverse();
    expect(ids).toHaveLength(2);
    await reopen(page);
    await page.getByText('模型实际收到的内容', { exact: true }).click();
    await button(page, '读取发送记录').click();
    const rows = page.locator('[data-context-turn]');
    await expect(rows).toHaveCount(2);
    expect(writing.requests.contexts).toEqual([`/conversations/${work.id}/writing-contexts?limit=30`]);
    const detail = page.getByRole('region', { name: '发送内容' });
    for (const [index, id] of ids.entries()) {
        await expect(rows.nth(index)).toHaveAttribute('data-context-turn', id);
        await rows.nth(index).click();
        await expect(detail).toContainText('工作预算');
        await expect(detail).toContainText('港口志的灯塔');
        await expect(detail).toContainText('Bruno visible description.');
        await detail.locator('summary').filter({ hasText: '正文与本次指令' }).click();
        await expect(detail.locator('pre:visible')).toContainText(index ? '走向灯塔 <b>旧港</b>' : '离开灯塔');
        expect(await detail.locator('pre').allTextContents()).toEqual(writing.model.calls[1 - index].messages.map(item => item.content));
        expect(writing.requests.reads.at(-1)).toBe(id);
    }
    await expect(detail.locator('pre b')).toHaveCount(0);
    expect(writing.model.calls).toHaveLength(2);
});

test('合成工坊文件只进入临时素材库，确认换绑后才写入作品', async ({ page, writing }) => {
    await writing.allowMaterialImports();
    await startWork(page, '渡口');
    const work = await createWork(page, writing);
    const quote = '沈舟是船长，白港有两座灯塔。';
    // Seed the library through the multipart boundary independently of the extraction UI.
    const results = await page.evaluate(async files => {
        const responses = [];
        for (const { kind, name, value } of files) {
            const body = new FormData();
            body.set('avatar', new File([JSON.stringify(value)], name + '.json', { type: 'application/json' }));
            if (kind === 'characters') body.set('file_type', 'json');
            const response = await fetch('/api/' + kind + '/import', { method: 'POST', body });
            responses.push(await response.json());
        }
        return responses;
    }, [
        { kind: 'characters', name: '沈舟', value: cardFile({ name: '沈舟', description: '船长', personality: '', scenario: '', quote }) },
        { kind: 'worldinfo', name: '白港志', value: worldbookFile([{ title: '白港', keys: ['白港'], content: '白港有两座灯塔。', quote }]) },
    ]);
    expect(results).toEqual([{ file_name: '沈舟' }, { name: '白港志' }]);
    await reopen(page);
    await button(page, '调整素材').click();
    await check(page, /沈舟/);
    await check(page, '白港志');
    await button(page, '预览差异').click();
    await expect(preview(page)).toContainText('白港志');
    expect(writing.store.getConversation(work.id).settings).toEqual(work.settings);
    await confirmBinding(page);
    const { settings } = writing.store.getConversation(work.id);
    expect(settings.writing.sources).toEqual({ characterIds: ['沈舟.png'], worldbookIds: ['白港志'] });
    expect(writing.store.getResource(settings.characterId).data.description).toBe('船长');
    expect(writing.store.getResource(settings.worldbookIds[0]).data.entries[0].content).toBe('白港有两座灯塔。');
});
