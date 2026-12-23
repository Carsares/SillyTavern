import { join } from 'node:path';
import { expect } from '@playwright/test';
import { button, connection, createWork, expectSubmission, field, saveWork, startWork, test } from './modern-writing-fixture.js';

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });

async function capture(page, target, name) {
    const proof = process.env.JOURNEY_PROOF;
    if (proof) await expect(page.locator('.toast:visible')).toHaveCount(0, { timeout: 10000 });
    await target.evaluate(element => element.scrollIntoView({ block: 'center' }));
    await expect(target).toBeInViewport();
    if (page.viewportSize().width === 360) {
        expect(await page.locator('html').evaluate(root => root.scrollWidth)).toBeLessThanOrEqual(360);
    } else {
        const manuscript = field(page, '场景正文');
        await expect(manuscript).toBeInViewport({ ratio: 0.5 });
        const toolRight = await target.evaluate(element => element.getBoundingClientRect().right);
        expect(await manuscript.evaluate(element => element.getBoundingClientRect().left)).toBeGreaterThanOrEqual(toolRight);
    }
    if (proof) await page.screenshot({ path: join(proof, name + '.png'), animations: 'disabled' });
}

test('部分导入与换绑保留待核对词条，新角色自主行动遵守视角，发送记录可追溯且候选不跨作品', async ({ page, writing }) => {
    test.setTimeout(45000);
    await writing.allowMaterialImports();
    const agent = writing.addAgentConnection();
    const opening = '渡口的钟响了两声。\n\n水面浮起一盏纸灯。';
    const secret = '纸灯里藏着失踪者的家书。';
    const characters = [
        { name: '沈砚', description: '随身带着一枚铜哨', quote: '守夜人沈砚随身带着一枚铜哨。' },
        { name: '云笙', description: '擅长辨认水纹的摆渡人', quote: '云笙是擅长辨认水纹的摆渡人。' },
    ];
    const quote = '青石渡入夜后不再行船。';
    const source = [...characters.map(card => card.quote), quote].join('');
    const tab = name => page.getByRole('tab', { name, exact: true }).click();
    await startWork(page, '青石渡夜话');
    await connection(page).selectOption('agent:' + agent.id);
    await field(page, '创作简述').fill(secret);
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景标题').fill('河灯');
    await field(page, '场景正文').fill(opening);
    const work = await createWork(page, writing);
    const saved = () => writing.store.getConversation(work.id).conversation.settings;
    const before = saved();

    await tab('资料');
    const panel = page.locator('[data-extract="panel"]');
    const original = panel.locator('[data-extract-field="source"]');
    const pending = panel.locator('[data-extract-item="2"]');
    const note = pending.locator('[data-extract-field="content"]');
    const edited = '青石渡夜间停航，待核对末班船时刻。';
    await panel.locator(':scope > summary').click();
    await original.fill(source);
    writing.model.reply(JSON.stringify({
        characters: characters.map(card => ({ ...card, personality: '', scenario: '' })),
        entries: [{ title: '青石渡', keys: ['青石渡'], content: quote, quote }],
    }));
    await button(panel, '开始提取').click();
    await expect(panel.locator('blockquote')).toHaveText([...characters.map(card => card.quote), quote]);
    for (const { name } of characters) await panel.getByRole('checkbox', { name }).check();
    await capture(page, panel.locator('[data-extract="items"]'), 'journey-workshop');
    await pending.locator('summary').click();
    await note.fill(edited);
    const imports = [];
    page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (/^\/api\/(characters|worldinfo)\/import$/.test(path)) imports.push(path);
    });
    page.once('dialog', dialog => dialog.accept());
    await button(panel, '导入所选（2 角色 / 0 词条）').click();
    await expect(panel.locator('[data-extract="status"]')).toContainText('已完成 2 项');
    expect(imports).toEqual(['/api/characters/import', '/api/characters/import']);
    await button(panel, '带入「调整素材」').click();
    const bindings = page.locator('[data-rebind="panel"]');
    await expect(bindings).toBeFocused();
    for (const { name } of characters) await expect(button(bindings, '移除' + name)).toBeVisible();
    expect(writing.requests.rebinds).toHaveLength(0);
    expect(writing.requests.commands).toHaveLength(0);
    expect(saved()).toEqual(before);
    await button(bindings, '预览差异').click();
    const preview = page.getByRole('region', { name: '换绑预览' });
    await expect(preview).toContainText(/沈砚\s*新增/);
    await expect(preview).toContainText(/云笙\s*新增/);
    await expect(preview).not.toContainText(edited);
    await capture(page, preview, 'journey-rebind');
    expect(saved()).toEqual(before);
    await expectSubmission(page, '确认调整素材', '/writing/rebind', 200);
    await expect(button(page, '调整素材')).toBeVisible();
    expect(saved().writing.sources).toEqual({ characterIds: ['沈砚.png', '云笙.png'], worldbookIds: [] });
    expect(saved().writing.scenes).toEqual(before.writing.scenes);
    await expect(field(page, '场景正文')).toHaveValue(opening);
    await expect(original).toHaveValue(source);
    await expect(note).toHaveValue(edited);
    await expect(pending.getByRole('checkbox')).toBeEnabled();
    await expect(panel.locator('[data-extract-note]')).toHaveText(['已在酒馆库 · 沈砚.png', '已在酒馆库 · 云笙.png', '']);

    await tab('考据');
    await page.getByText('角色视角与公开称呼', { exact: true }).click();
    await page.getByLabel('严格角色视角').check();
    const visible = '渡口已经停航。';
    await field(page, '公开简述').fill(visible);
    await saveWork(page);
    await tab('导演');
    await page.getByRole('combobox', { name: '由谁推进' }).selectOption('auto');
    for (const { name } of characters) await page.getByRole('checkbox', { name }).check();
    const line = '云笙俯下身，沿着灯影细看水纹。';
    writing.model.reply('{"next":"人物2","action":"observe"}');
    writing.model.reply(line);
    await button(page, '推进一步').click();
    await expect(page.getByRole('group', { name: '预览正文' })).toContainText(line);
    const [, actorId] = writing.store.getResource(saved().groupId).data.members;
    expect(writing.requests.turns.slice(-2).map(turn => turn.writingTask.kind)).toEqual(['plan', 'direct']);
    expect(writing.requests.turns.at(-1).writingTask.actorId).toBe(actorId);
    const messages = writing.model.calls.at(-1).messages.map(message => message.content);
    const prompt = messages.join('\n');
    for (const text of [characters[1].description, visible, '观察或沉默']) expect(prompt).toContain(text);
    for (const text of [characters[0].description, secret, edited]) expect(prompt).not.toContain(text);
    await capture(page, page.locator('[data-director="result"]'), 'journey-director');
    await button(page, '采纳').click();
    await saveWork(page);
    expect(saved().writing.scenes[0].text).toBe(opening + '\n\n' + line);

    await tab('资料');
    await page.getByText('模型实际收到的内容', { exact: true }).click();
    await button(page, '读取发送记录').click();
    const latest = page.locator('[data-context-turn]').first();
    await expect(latest).toHaveAttribute('data-context-turn', writing.requests.completed.at(-1).id);
    await latest.click();
    const detail = page.getByRole('region', { name: '发送内容' });
    await expect(detail).toContainText(characters[1].description);
    expect(await detail.locator('pre').allTextContents()).toEqual(messages);
    await expect(note).toHaveValue(edited);
    await page.setViewportSize({ width: 360, height: 800 });
    await capture(page, panel.locator('[data-extract-item="0"]'), 'journey-mobile');
    let warning;
    page.once('dialog', dialog => {
        warning = dialog.message();
        return dialog.accept();
    });
    await button(page, '作品列表').click();
    expect(warning).toContain('未处理的提取素材');
    await button(page, '新建作品').click();
    await field(page, '作品标题').fill('山中来客');
    await connection(page).selectOption('agent:' + agent.id);
    await button(page, '创建作品').click();
    await expect(button(page, '保存作品')).toBeVisible();
    await tab('资料');
    await panel.locator(':scope > summary').click();
    await expect(original).toBeVisible();
    await expect(original).toHaveValue('');
    await expect(panel.locator('[data-extract-item]')).toHaveCount(0);
    await expect(button(panel, '带入「调整素材」')).toBeHidden();
});
