import { expect } from '@playwright/test';
import { button, connection, createWork, field, saveWork, startWork, test } from './modern-writing-fixture.js';

/* global document, window */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });

test.beforeEach(async ({ page, writing }) => {
    await page.route('/api/characters/chats', route => route.fulfill({ json: [] }));
});

// 截图只作为测试附件保存，不参与断言。
async function capture(page, testInfo, name) {
    if (process.env.MODERN_WRITING_SCREENSHOTS !== '1') return;
    await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

// 中心和四边都要命中控件本身，部分被遮住也算失败。检查前不滚动页面。
const hit = target => target.evaluate(element => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    return [[x, y], [x, top + 2], [x, bottom - 2], [left + 2, y], [right - 2, y]]
        .every(([x, y]) => element.contains(document.elementFromPoint(x, y)));
});

test('创作页聊天未选时手机顶栏显示完整，读取和失败仍显示数据状态', async ({ page, writing }, testInfo) => {
    await startWork(page, '灯语');
    await createWork(page, writing);
    const status = page.locator('#connectionStatus');
    await expect(status).toHaveText('聊天未选');
    await expect(status).toHaveAttribute('title', /未选择 API/);
    await expect(page.locator('[data-writing-default]')).toHaveText('作品默认 · 仅手写');
    for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const text = status.locator('span:last-child');
        await expect(text).toBeVisible();
        await expect.poll(() => text.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await capture(page, testInfo, `empty-${width}`);
    }

    const pending = Promise.withResolvers();
    await page.route('**/api/stats/get', route => pending.resolve(route));
    await page.locator('#refreshButton').click();
    const request = await pending.promise;
    await expect(status).toHaveText('读取中');
    await expect(status).toHaveAttribute('title', '正在读取 SillyTavern 数据');
    await request.fulfill({ status: 500, json: { error: 'fixture' } });
    await expect(status).toHaveText('部分失败');
    await expect(status).toHaveAttribute('title', /^部分数据读取失败：stats/);
});

test('顶栏只在创作页标明聊天连接，手机操作不受挤压', async ({ page, writing }, testInfo) => {
    await writing.configureWorkspaceModel();
    await startWork(page, '灯语');
    await createWork(page, writing);
    const status = page.locator('#connectionStatus');
    await expect(status).toHaveText('聊天 · Custom OpenAI-compatible · fake-workspace');
    await expect(status).toHaveAttribute('title', /^酒馆聊天使用的连接。[^\n]*\n主 API（main_api）：openai/);
    await expect(page.locator('[data-writing-default]')).toHaveText('作品默认 · 仅手写');
    for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        for (const id of ['#mobileMenuButton', '#globalSearch', '#refreshButton', '#themeButton', '[data-toggle-inspector]']) {
            await expect.poll(() => hit(page.locator(`.topbar ${id}`)), { message: `${width}px ${id}` }).toBe(true);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    }
    await capture(page, testInfo, 'topbar-390');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('.sidebar [data-route="dashboard"]').click();
    await expect(status).toHaveText('Custom OpenAI-compatible · fake-workspace');
    await expect(status).toHaveAttribute('title', /^主 API/);
    await page.locator('.sidebar [data-route="writing"]').click();
    await expect(status).toContainText('聊天 · ');
});

for (const width of [320, 390]) {
    test(`${width}px 素材确认旁可取消，编辑和出错后仍只有一个取消按钮`, async ({ page, writing }, testInfo) => {
        await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
        await startWork(page, '换岗');
        await page.getByRole('checkbox', { name: /Bruno Fixture/ }).check();
        const { id } = await createWork(page, writing);
        const saved = () => writing.store.getConversation(id).conversation;
        const before = saved();
        const open = button(page, '调整素材');
        const cancel = button(page, '取消调整');
        const confirm = button(page, '确认调整素材');
        const compare = async () => {
            await button(page, '预览差异').tap();
            await expect(confirm).toBeEnabled();
        };
        // 没有预览时可以取消，焦点回到入口。
        await open.tap();
        await cancel.tap();
        await expect(open).toBeFocused();

        await open.tap();
        await page.getByRole('checkbox', { name: /Alice Fixture/ }).check();
        await compare();
        await expect(confirm).toHaveAccessibleDescription(/整部作品.*全部分支和检查点.*不能撤销.*导出作品 JSON/);
        await expect(cancel).toHaveCount(1);
        await confirm.scrollIntoViewIfNeeded();
        await expect.poll(async () => await hit(confirm) && await hit(cancel)).toBe(true);
        const [yes, no] = [await confirm.boundingBox(), await cancel.boundingBox()];
        expect(Math.max(no.x - yes.x - yes.width, no.y - yes.y - yes.height)).toBeLessThanOrEqual(12);
        await capture(page, testInfo, `rebind-${width}`);

        // 改选作废预览，取消按钮回到预览按钮旁。
        await button(page, '上移Alice Fixture').tap();
        await expect(confirm).toHaveCount(0);
        await expect(cancel).toHaveCount(1);
        await expect(cancel).toBeEnabled();

        // 提交中两个按钮都不可用，失败后仍可取消。
        await compare();
        const gate = Promise.withResolvers();
        const reached = Promise.withResolvers();
        await page.route('**/writing/rebind', async route => {
            reached.resolve();
            await gate.promise;
            await route.fulfill({ status: 409, json: { error: { code: 'revision-conflict' } } });
        });
        await confirm.tap();
        await reached.promise;
        for (const control of [confirm, cancel]) {
            await expect(control).toHaveCount(1);
            await expect(control).toBeDisabled();
        }
        gate.resolve();
        await expect(page.locator('[data-writing-rebind] [role="alert"]')).toContainText('请重新预览');
        await expect(cancel).toHaveCount(1);
        await page.unroute('**/writing/rebind');

        // 从确认旁取消与从预览旁取消结果一致，作品没有改动。
        await compare();
        await cancel.tap();
        await expect(open).toBeFocused();
        await expect(page.locator('[data-rebind="panel"]')).toHaveCount(0);
        expect(writing.requests.rebinds.every(body => body.preview)).toBe(true);
        expect(saved()).toEqual(before);
    });
}

for (const [width, height] of [[320, 568], [390, 844]]) {
    test(`${width}px 首屏可直达当前创作工具，并能返回正文`, async ({ page, writing }, testInfo) => {
        await page.setViewportSize({ width, height });
        await startWork(page, '渡口');
        const { id } = await createWork(page, writing);
        const body = field(page, '场景正文');
        const tools = button(page, '创作工具');
        const review = page.getByRole('tab', { name: '审稿' });
        await body.fill('船还没有来。');
        await review.tap();
        await page.evaluate(() => window.scrollTo(0, 0));
        for (const control of [tools, button(page, '保存作品'), page.getByRole('link', { name: 'Agent 会话' })]) {
            await expect.poll(() => hit(control), { message: String(control) }).toBe(true);
        }
        await capture(page, testInfo, `first-screen-${width}`);
        await tools.tap();
        await expect(review).toBeFocused();
        await expect(review).toHaveAttribute('aria-selected', 'true');
        for (const name of ['资料', '导演', '审稿', '流程', '考据', '分支']) {
            await expect.poll(() => hit(page.getByRole('tab', { name })), { message: name }).toBe(true);
        }
        await capture(page, testInfo, `tools-${width}`);
        // 键盘可接着切换页签，正文和未保存状态不变。
        await page.keyboard.press('ArrowRight');
        await expect(page.getByRole('tab', { name: '流程' })).toBeFocused();
        await expect(body).toHaveValue('船还没有来。');
        await expect(page.locator('[data-writing-status]')).toContainText('未保存');
        expect(writing.store.getConversation(id).conversation.settings.writing.scenes[0].text).toBe('');
        await page.keyboard.press('Shift+Tab');
        await expect(body).toBeFocused();
        await expect(body).toBeInViewport({ ratio: .3 });
    });
}

test('桌面不显示创作工具快捷入口', async ({ page, writing }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await startWork(page, '渡口');
    await createWork(page, writing);
    await expect(button(page, '创作工具')).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '资料' })).toBeInViewport();
});

// 正文控件在当前屏幕上能实际点到的高度，不滚动页面。
const visibleHeight = target => target.evaluate(element => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    let count = 0;
    for (let y = Math.max(0, Math.ceil(top)); y < Math.min(window.innerHeight, bottom); y++) {
        if (document.elementFromPoint((left + right) / 2, y) === element) count++;
    }
    return count;
});

for (const [width, height] of [[390, 410], [844, 390]]) {
    test(`${width}×${height} 矮屏写作时正文、保存和搜索都够得着`, async ({ page, writing }, testInfo) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : height });
        await startWork(page, '涨潮');
        await createWork(page, writing);
        const body = field(page, '场景正文');
        const text = '潮水漫过石阶。\n'.repeat(60);
        await body.fill(text);
        await body.tap();
        await body.press('ControlOrMeta+End');
        // 软键盘弹出后可视高度变小，焦点仍在正文。
        await page.setViewportSize({ width, height });
        await expect(body).toBeFocused();
        await expect.poll(() => visibleHeight(body)).toBeGreaterThanOrEqual(150);
        await expect.poll(() => hit(button(page, '保存作品'))).toBe(true);
        // 不依赖下一次输入触发浏览器滚动到末行。
        await expect.poll(() => body.evaluate(element => {
            const style = window.getComputedStyle(element);
            const hidden = element.scrollHeight - element.clientHeight - element.scrollTop;
            return element.selectionStart === element.value.length
                && hidden <= parseFloat(style.paddingBottom) + (parseFloat(style.lineHeight) - parseFloat(style.fontSize)) / 2;
        })).toBe(true);
        await capture(page, testInfo, `short-${width}x${height}`);
        // 继续输入时光标所在的末行可见，页面不来回跳动。
        await page.keyboard.type('灯');
        const settled = await page.evaluate(() => window.scrollY);
        await page.keyboard.type('亮了。');
        expect(await page.evaluate(() => window.scrollY)).toBe(settled);
        await expect(body).toHaveValue(text + '灯亮了。');
        expect(await body.evaluate(element => {
            const { left, right, bottom } = element.getBoundingClientRect();
            // 浏览器只滚到末行文字可见，不一定露出半行行距和底部留白。
            const style = window.getComputedStyle(element);
            const [padding, line, size] = [style.paddingBottom, style.lineHeight, style.fontSize].map(parseFloat);
            const hidden = element.scrollHeight - element.clientHeight - element.scrollTop;
            return hidden <= padding + (line - size) / 2
                && document.elementFromPoint((left + right) / 2, bottom - Math.max(0, padding - hidden) - 5) === element;
        })).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        // 搜索在页首仍可使用。
        await page.evaluate(() => window.scrollTo(0, 0));
        await expect.poll(() => hit(page.locator('#globalSearch'))).toBe(true);
        await page.locator('#globalSearch').tap();
        await expect(page.locator('#globalSearch')).toBeFocused();
        await expect(body).toHaveValue(text + '灯亮了。');
    });
}

test('矮屏暂停后状态与继续按钮可见，快捷入口仍能到达页签', async ({ page, writing }) => {
    const agent = writing.addAgentConnection();
    await startWork(page, '涨潮');
    await connection(page).selectOption(`agent:${agent.id}`);
    await createWork(page, writing);
    await page.setViewportSize({ width: 390, height: 410 });
    await page.getByRole('tab', { name: '导演' }).tap();
    await page.getByRole('checkbox', { name: '连续演绎时每步后暂停' }).check();
    writing.model.reply('船来了。');
    await button(page, '连续演绎').tap();
    const status = page.locator('[data-director="status"]');
    await expect(status).toContainText('还有 2 步');
    for (const target of [status, button(page, '继续下一步')]) {
        await expect.poll(() => hit(target), { message: String(target) }).toBe(true);
    }
    // 暂停时已完成的步骤同样还没有入稿。
    await expect(page.locator('[data-writing-candidate]')).toHaveText('候选未入稿 · 导演');
    await button(page, '创作工具').tap();
    const director = page.getByRole('tab', { name: '导演' });
    await expect(director).toBeFocused();
    await expect.poll(() => hit(director)).toBe(true);
    await field(page, '导演指令').focus();
    await expect.poll(() => hit(field(page, '导演指令'))).toBe(true);
});

test('保存状态旁只在有未入稿候选时提示，采纳或放弃后消失', async ({ page, writing }, testInfo) => {
    const original = '林舟说：“沈遥，你来晚了。”';
    const agent = writing.addAgentConnection();
    await startWork(page, '雨夜');
    await connection(page).selectOption(`agent:${agent.id}`);
    await page.getByText('开篇场景（可选）', { exact: true }).tap();
    await field(page, '场景正文').fill(original);
    const { id } = await createWork(page, writing);
    const saved = () => writing.store.getConversation(id).conversation.settings.writing.scenes[0].text;
    const status = page.locator('[data-writing-status]');
    const badge = page.locator('[data-writing-candidate]');
    const body = field(page, '场景正文');
    const tab = name => page.getByRole('tab', { name, exact: true }).tap();
    await expect(badge).toBeHidden();

    // 生成途中不提示，生成完才算候选。
    await tab('导演');
    const release = writing.model.hold();
    const head = page.locator('.writing-editor-head');
    const { height } = await head.boundingBox();
    await button(page, '推进一步').tap();
    await expect(page.locator('[data-director="status"]')).toContainText('正在生成');
    await expect(badge).toBeHidden();
    release('船来了。');
    await expect(badge).toHaveText('候选未入稿 · 导演');
    await expect(status).toContainText('已保存');
    await expect.poll(() => hit(badge)).toBe(true);
    // 提示出现时作品栏不变高，正文不会被推动。
    expect((await head.boundingBox()).height).toBe(height);
    await capture(page, testInfo, 'candidate-390');
    await button(page, '放弃').tap();
    await expect(badge).toBeHidden();
    await expect(status).toContainText('已保存');

    // 只有审稿报告时没有候选，返修后才有。
    const issue = { quote: '沈遥，你来晚了。', evidence: '林舟只知姓沈。', suggestion: '改用姓氏。' };
    const fail = JSON.stringify({ status: 'fail', issues: [issue] });
    await tab('审稿');
    writing.model.reply(fail);
    await button(page, '只审稿').tap();
    await expect(page.getByRole('region', { name: '审稿结果' })).toContainText('林舟只知姓沈');
    await expect(badge).toBeHidden();
    writing.model.reply(fail, JSON.stringify({ replacement: '沈小姐，你来晚了。' }), JSON.stringify({ status: 'pass', issues: [] }));
    await button(page, '审稿并返修').tap();
    await expect(badge).toHaveText('候选未入稿 · 审稿');
    await expect(status).toContainText('已保存');
    await expect(body).toHaveValue(original);
    await button(page, '采纳修订').tap();
    // 采纳后转为普通的未保存修改，仍由作者手动保存。
    await expect(badge).toBeHidden();
    await expect(status).toContainText('未保存');
    expect(saved()).toBe(original);
    await saveWork(page);
    const revised = original.replace('沈遥', '沈小姐');
    expect(saved()).toBe(revised);

    // 选区重写也算导演候选。
    await tab('导演');
    await body.selectText();
    await page.locator('summary').filter({ hasText: '选区重写' }).tap();
    await field(page, '重写指令').fill('改得更冷。');
    writing.model.reply('“沈小姐，晚了。”');
    await button(page, '重写选区').tap();
    await expect(badge).toHaveText('候选未入稿 · 导演');
    await button(page, '放弃').tap();
    await expect(badge).toBeHidden();

    await tab('流程');
    page.once('dialog', dialog => dialog.accept());
    await button(page, '添加步骤').tap();
    await saveWork(page);
    writing.model.reply('灯灭了。');
    await button(page, '运行流程').tap();
    await expect(button(page, '采纳候选')).toBeVisible();
    await expect(badge).toHaveText('候选未入稿 · 流程');
    await button(page, '停止流程').tap();
    await expect(badge).toBeHidden();
    await expect(body).toHaveValue(revised);
    await expect(status).toContainText('已保存');
});
