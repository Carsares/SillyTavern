import { expect } from '@playwright/test';
import { gotoModern } from './modern-test-utils.js';
import { button, connection, createWork, field, saveWork, startWork, test } from './modern-writing-fixture.js';

/* global document, window */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });

test.beforeEach(async ({ page, writing }) => {
    await page.route('/api/characters/chats', route => route.fulfill({ json: [] }));
});

// Locator actions would scroll the target into view before checking for a hit.
async function visibleCenter(target) {
    await expect(target).toBeVisible();
    let point;
    await expect.poll(async () => {
        point = await target.evaluate(element => {
            const rect = element.getBoundingClientRect();
            const x = rect.left + rect.width / 2;
            const y = rect.top + rect.height / 2;
            return element.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
        });
        return point;
    }, { message: String(target) }).toBeTruthy();
    return point;
}

async function tapCenter(page, target) {
    const { x, y } = await visibleCenter(target);
    await page.touchscreen.tap(x, y);
}

async function tabTo(page, key, target) {
    for (let i = 0; i < 16; i++) {
        await page.keyboard.press(key);
        if (await target.evaluate(el => el === document.activeElement)) break;
    }
}

async function openDirector(page, writing, original) {
    const agent = writing.addAgentConnection();
    await startWork(page, '夜船');
    await connection(page).selectOption('agent:' + agent.id);
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景正文').fill(original);
    const work = await createWork(page, writing);
    await page.getByRole('tab', { name: '导演' }).tap();
    return work;
}

for (const deep of [true, false]) {
    test(`手机审稿${deep ? '深滚' : '浅滚'}后可直接处理保存冲突`, async ({ page, writing }) => {
        await startWork(page, '潮声');
        const { id } = await createWork(page, writing);
        const read = () => writing.store.getConversation(id).conversation;
        const local = '船靠岸了。灯还亮着。';
        const body = field(page, '场景正文');
        await body.fill(local);
        await page.getByRole('tab', { name: '审稿' }).tap();

        const { contentRevision, settings: { writing: remote } } = read();
        writing.store.command(id, {
            schemaVersion: 1, type: 'conversation.configure', expectedContentRevision: contentRevision,
            settings: { writing: { ...remote, scenes: [{ ...remote.scenes[0], text: '远端已改稿。' }] } },
        });
        await page.evaluate(deep => window.scrollTo(0, deep ? document.body.scrollHeight : 35), deep);
        const { offset, limit } = await page.evaluate(() => ({ offset: window.scrollY, limit: document.documentElement.scrollHeight - window.innerHeight }));
        expect(limit).toBeGreaterThan(35);
        expect(offset).toBe(deep ? limit : 35);
        const [response] = await Promise.all([
            page.waitForResponse(r => r.url().endsWith('/commands')),
            tapCenter(page, button(page, '保存作品')),
        ]);
        expect(response.status()).toBe(409);
        await expect(body).toHaveValue(local);
        await tapCenter(page, button(page, '查看最新版本'));
        await expect(page.getByText('远端已改稿。').first()).toBeVisible();
        await button(page, '保留本地稿继续编辑').tap();
        await expect(body).toHaveValue(local);
        await saveWork(page);
        expect(read().settings.writing.scenes[0].text).toBe(local);
    });
}

test('手机采纳两步演绎后聚焦正文末尾，手动保存才写入作品', async ({ page, writing }) => {
    const original = '夜深了。\n'.repeat(30) + '岸上无人。';
    const { id } = await openDirector(page, writing, original);
    const saved = () => writing.store.getConversation(id).conversation.settings.writing.scenes[0].text;
    writing.model.reply('船来了。', '灯灭了。');
    await page.getByRole('spinbutton', { name: '连续步数' }).fill('2');
    await page.getByRole('checkbox', { name: '连续演绎时每步后暂停' }).check();
    await field(page, '导演指令').fill('写夜船。');
    await button(page, '连续演绎').tap();
    await button(page, '继续下一步').tap();
    await expect(page.getByText('灯灭了。', { exact: true }).first()).toBeVisible();
    await button(page, '采纳').tap();

    const body = field(page, '场景正文');
    const accepted = original + '\n\n船来了。\n\n灯灭了。';
    await expect(body).toHaveValue(accepted);
    await expect(body).toBeFocused();
    await expect.poll(() => body.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const y = rect.bottom - parseFloat(window.getComputedStyle(el).paddingBottom) - 5;
        return el.selectionStart === el.value.length && el.scrollHeight - el.clientHeight - el.scrollTop <= 1
            && document.elementFromPoint(rect.left + rect.width / 2, y) === el;
    })).toBe(true);
    await expect(page.locator('[data-writing-status]')).toContainText('未保存');
    expect(saved()).toBe(original);
    await saveWork(page);
    expect(saved()).toBe(accepted);
});

for (const width of [390, 768]) {
    test(`${width}px 收起导航跳过隐藏项，Esc 回焦，桌面恢复导航`, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1024 });
        await gotoModern(page, 'writing', '创作工作台');
        const menu = page.locator('#mobileMenuButton');
        const sidebar = page.locator('.sidebar');
        await page.keyboard.press('Tab');
        await expect(menu).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(page.locator('.sidebar:focus-within')).toHaveCount(0);
        await menu.focus();
        await page.keyboard.press('Enter');
        await visibleCenter(sidebar.locator('[data-route="writing"]'));
        await page.keyboard.press('Tab');
        await visibleCenter(sidebar.locator(':focus'));
        await page.keyboard.press('Escape');
        await expect(menu).toBeFocused();
        await expect(sidebar).not.toBeInViewport();
        await page.setViewportSize({ width: 1024, height: 768 });
        await expect(menu).toBeHidden();
        await expect(sidebar).toHaveJSProperty('inert', false);
        await page.locator('#globalSearch').focus();
        await page.keyboard.press('Shift+Tab');
        await visibleCenter(sidebar.locator(':focus'));
    });
}

test('窄屏导演表单正反向 Tab 均可看见焦点', async ({ page, writing }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await openDirector(page, writing, '夜深了。');
    const actor = page.getByRole('combobox', { name: '由谁推进' });
    const model = page.getByRole('combobox', { name: '本次使用' });
    const compose = button(page, '生成短篇');
    const instruction = field(page, '导演指令');
    for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
        await instruction.focus();
        for (const [key, targets] of [['Tab', [actor, model, compose]], ['Shift+Tab', [model, actor, instruction]]]) {
            for (const target of targets) {
                await tabTo(page, key, target);
                await expect(target).toBeFocused();
                await visibleCenter(target);
            }
        }
    }
});
