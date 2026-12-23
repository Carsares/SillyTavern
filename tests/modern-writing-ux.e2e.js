import { expect } from '@playwright/test';
import { gotoModern } from './modern-test-utils.js';
import { button, connection, createWork, field, saveWork, startWork, test } from './modern-writing-fixture.js';

/* global document, requestAnimationFrame, window */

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

// Every edge must be hit as well as the center, so a partly covered control does not pass.
async function visibleBox(target) {
    await expect(target).toBeVisible();
    let box;
    await expect.poll(async () => {
        box = await target.evaluate(element => {
            const { left, top, right, bottom } = element.getBoundingClientRect();
            const x = (left + right) / 2;
            const y = (top + bottom) / 2;
            const hit = [[x, y], [x, top + 2], [x, bottom - 2], [left + 2, y], [right - 2, y]]
                .every(([x, y]) => element.contains(document.elementFromPoint(x, y)));
            return hit ? { x, y, top: top + 2, bottom: bottom - 2 } : null;
        });
        return box;
    }, { message: `${target} 应完整可见` }).toBeTruthy();
    return box;
}

async function visibleField(target) {
    await visibleBox(target.locator('xpath=ancestor::label/span'));
    await visibleBox(target);
}

const scrollTop = page => page.evaluate(() => window.scrollY);

async function tabTo(page, key, target) {
    for (let i = 0; i < 16; i++) {
        await page.keyboard.press(key);
        if (await target.evaluate(el => el === document.activeElement)) break;
    }
}

async function openDirector(page, writing, original, connectionName) {
    const agent = writing.addAgentConnection(connectionName);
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
    await openDirector(page, writing, '夜深了。', '雨夜临港写作测试用合成连接'.repeat(3));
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
                await (target === compose ? visibleBox : visibleField)(target);
            }
        }
        // 已完整可见的控件取得焦点时页面不动。
        await actor.focus();
        await visibleField(instruction);
        const before = await scrollTop(page);
        await tabTo(page, 'Shift+Tab', instruction);
        await visibleField(instruction);
        expect(await scrollTop(page)).toBe(before);
    }
    // 矮屏下长连接换行，反向切换时连标签文字的上沿也要避开作品栏。
    await page.setViewportSize({ width: 320, height: 410 });
    await compose.focus();
    for (const target of [model, actor]) {
        await tabTo(page, 'Shift+Tab', target);
        await expect(target).toBeFocused();
        await visibleField(target);
        await expect.poll(() => target.evaluate(control => {
            const label = control.closest('label').querySelector('span');
            const range = document.createRange();
            range.selectNodeContents(label);
            const header = document.querySelector('.writing-editor-head').getBoundingClientRect();
            return [range, control].every(item => {
                const { left, right, top } = item.getBoundingClientRect();
                const hit = document.elementFromPoint((left + right) / 2, top + 1);
                return top >= header.bottom && (item === range ? label : control).contains(hit);
            });
        })).toBe(true);
    }
    const head = page.locator('.writing-editor-head');
    const back = head.locator('[data-writing-action="back"]');
    const title = head.locator('h1');
    const meta = head.locator('.writing-work-meta');
    for (const item of [back, title, meta]) {
        expect(await item.evaluate(el => el.getBoundingClientRect().bottom), String(item)).toBeLessThanOrEqual(0);
    }
    for (const selector of ['[data-writing-status]', '.writing-tools-link', 'a', '[data-writing-action="save"]']) {
        await visibleBox(head.locator(selector));
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    for (const item of [page.locator('#globalSearch'), back, title, meta]) await visibleBox(item);
    await head.locator('.writing-tools-link').focus();
    await page.keyboard.press('Shift+Tab');
    await expect(back).toBeFocused();
    await visibleBox(back);
    // 输入框被拉高后仍连同标签一起露出。
    await page.setViewportSize({ width: 320, height: 568 });
    await instruction.evaluate(el => { el.style.height = '220px'; });
    await instruction.fill('让她先别说破。\n'.repeat(20));
    await model.focus();
    await tabTo(page, 'Shift+Tab', instruction);
    await visibleField(instruction);

    await instruction.evaluate(el => { el.style.height = '900px'; });
    await model.focus();
    await tabTo(page, 'Shift+Tab', instruction);
    await expect(instruction).toBeFocused();
    await visibleBox(instruction.locator('xpath=ancestor::label/span'));
    expect(await instruction.evaluate(el => {
        const { left, top, width } = el.getBoundingClientRect();
        return document.elementFromPoint(left + width / 2, top + 12) === el;
    })).toBe(true);
});

async function preparePause(page, writing, steps) {
    await openDirector(page, writing, '夜深了。');
    await page.getByRole('spinbutton', { name: '连续步数' }).fill(String(steps));
    return {
        status: page.locator('[data-director="status"]'),
        resume: button(page, '继续下一步'),
        // 起始按钮贴着视口底边，状态和继续按钮都在屏幕外。
        async start() {
            await button(page, '连续演绎').evaluate(el => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
            const { x, y } = await visibleBox(button(page, '连续演绎'));
            await page.touchscreen.tap(x, y);
        },
    };
}

for (const [width, height] of [[320, 568], [390, 844], [1024, 768]]) {
    test(`${width}px 每步暂停和手动暂停后可按坐标直接继续`, async ({ page, writing }) => {
        await page.setViewportSize({ width, height });
        const { status, resume, start } = await preparePause(page, writing, 4);
        const pause = page.getByRole('checkbox', { name: '连续演绎时每步后暂停' });
        await pause.check();
        writing.model.reply('船来了。', '灯灭了。');
        const release = writing.model.hold();
        await start();
        async function resumeAt(left, edge, beforeTap) {
            await expect(status).toContainText(`还有 ${left} 步`);
            await visibleBox(status);
            const box = await visibleBox(resume);
            await expect(resume).not.toBeFocused();
            expect(writing.model.calls).toHaveLength(4 - left);
            await beforeTap?.();
            await page.touchscreen.tap(box.x, box[edge]);
        }
        await resumeAt(3, 'top');
        await resumeAt(2, 'bottom', () => pause.evaluate(el => el.click()));
        await expect(status).toContainText('正在生成');
        await tapCenter(page, button(page, '暂停'));
        await expect(status).toContainText('完成后暂停');
        release('潮退了。');
        await expect(status).toContainText('还有 1 步');
        await visibleBox(status);
        const { x, y } = await visibleBox(resume);
        writing.model.reply('天亮了。');
        await page.touchscreen.tap(x, y);
        await expect(status).toContainText('生成完成');
        expect(writing.model.calls).toHaveLength(4);
    });
}

test('暂停时不打断正在改表单、看正文或已切走的作者', async ({ page, writing }) => {
    const { status, resume, start } = await preparePause(page, writing, 4);
    await page.getByRole('checkbox', { name: '连续演绎时每步后暂停' }).check();
    const ending = field(page, '停笔要求');
    const body = field(page, '场景正文');
    const leave = [
        async () => {
            await ending.focus();
            await button(page, '连续演绎').evaluate(el => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
            await visibleBox(button(page, '连续演绎'));
        },
        async () => {
            await page.evaluate(() => window.scrollTo(0, 0));
            await visibleCenter(body);
        },
        () => page.getByRole('tab', { name: '审稿' }).tap(),
    ];
    let release = writing.model.hold();
    await start();
    async function checkPause(index) {
        await expect(status).toContainText('正在生成');
        await leave[index]();
        const before = await scrollTop(page);
        const focused = await page.evaluateHandle(() => document.activeElement);
        release(`第${index + 1}步。`);
        await expect(status).toContainText(`还有 ${3 - index} 步`);
        // 等两帧，确认没有迟到的滚动。
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        expect(await scrollTop(page)).toBe(before);
        expect(await focused.evaluate(el => el === document.activeElement)).toBe(true);
    }
    for (const index of [0, 1]) {
        await checkPause(index);
        // 暂停期间改表单只刷新状态，不把页面拉回继续按钮。
        await ending.fill(`停在第${index + 1}声潮响。`);
        const editing = await scrollTop(page);
        await ending.press('End');
        await ending.pressSequentially('好');
        expect(await scrollTop(page)).toBe(editing);
        await expect(ending).toBeFocused();
        release = writing.model.hold();
        await resume.tap();
    }
    await checkPause(2);
    expect(writing.model.calls).toHaveLength(3);
});
