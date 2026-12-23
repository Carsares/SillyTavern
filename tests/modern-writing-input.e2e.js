import { expect } from '@playwright/test';
import { gotoModern } from './modern-test-utils.js';
import { button, createWork, field, saveWork, startWork, test } from './modern-writing-fixture.js';

/* global navigator */

test.use({ serviceWorkers: 'block' });

const manuscript = '雨落在窗上。林舟说：“沈小姐，请进。”\n\n沈遥把信封藏进袖中。\n'.repeat(1000);

async function expectText(box, text, start, end = start) {
    await expect(box).toBeFocused();
    await expect(box).toHaveValue(text);
    expect(await box.evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([start, end]);
}

async function paste(page, text, baseURL) {
    await page.context().grantPermissions(['clipboard-write'], { origin: baseURL });
    await page.evaluate(value => navigator.clipboard.writeText(value), text);
    await page.keyboard.press('ControlOrMeta+v');
}

for (const [method, suffix, insert] of [
    ['paste', '\n尾声', paste],
    ['insertText', '', (page, text) => page.keyboard.insertText(text)],
]) {
    test(`keeps a multiline ${method} as one undoable scene edit and reopens the exact draft`, async ({ page, writing, baseURL }) => {
        await startWork(page, '雨夜');
        const work = await createWork(page, writing);
        const box = field(page, '场景正文');
        const prefix = '开头🌧️\n';
        const selected = '待替换';
        const original = prefix + selected + suffix;
        const draft = '\n  <雨> &amp; <br>\t“船” 🛶\n' + manuscript;
        const expected = prefix + draft + suffix;
        const caret = prefix.length + draft.length;
        await box.fill(original);
        await saveWork(page);
        await box.focus();
        await box.evaluate((el, [start, end]) => {
            el.setSelectionRange(start, end, 'backward');
            el.dataset.edits = '0';
            el.addEventListener('input', () => el.dataset.edits = String(Number(el.dataset.edits) + 1));
        }, [prefix.length, prefix.length + selected.length]);

        const windowsText = draft.replaceAll('\n', '\r\n');
        await insert(page, windowsText, baseURL);
        await expectText(box, expected, caret);
        expect(await box.evaluate(el => el.scrollHeight - el.scrollTop < 2 * el.clientHeight)).toBe(true);
        await expect(box).toHaveAttribute('data-edits', '1');
        await expect(page.locator('[data-writing-status]')).toContainText('有未保存的修改');
        await expect(page.locator('[data-writing-length]')).toHaveText(`${expected.length.toLocaleString('zh-CN')} 字符`);
        await expect(button(page, '保存作品')).toBeEnabled();
        await page.keyboard.press('ControlOrMeta+z');
        await expectText(box, original, prefix.length, prefix.length + selected.length);
        expect(await box.evaluate(el => el.selectionDirection)).toBe('backward');
        await page.keyboard.press('ControlOrMeta+Shift+z');
        await expectText(box, expected, caret);
        await page.keyboard.insertText('续');
        const edited = prefix + draft + '续' + suffix;
        await expectText(box, edited, caret + 1);
        await saveWork(page);
        expect(writing.store.getConversation(work.id).conversation.settings.writing.scenes[0].text).toBe(edited);
        await gotoModern(page, 'writing', '创作工作台');
        await page.locator('[data-writing-open]').click();
        await expect(box).toHaveValue(edited);
        expect(writing.model.calls).toHaveLength(0);
    });
}

test('keeps the insertion point in view before a long suffix with soft wrapping', async ({ page, writing }) => {
    await startWork(page, '行间');
    await createWork(page, writing);
    const box = field(page, '场景正文');
    const suffix = '尾声继续。'.repeat(500);
    const lines = ('一行很长的原文。'.repeat(12) + '\n').repeat(100);
    await box.fill('前言' + suffix);
    await box.evaluate(el => {
        el.setSelectionRange(2, 2);
        el.scrollTop = 0;
    });
    await page.keyboard.insertText(lines);
    await expectText(box, '前言' + lines + suffix, 2 + lines.length);
    const { top, bottom } = await box.evaluate(el => ({ top: el.scrollTop, bottom: el.scrollHeight - el.clientHeight - el.scrollTop }));
    expect(top).toBeGreaterThan(0);
    expect(bottom).toBeGreaterThan(0);
    await page.keyboard.press('Enter');
    await expectText(box, '前言' + lines + '\n' + suffix, 3 + lines.length);
    expect(writing.model.calls).toHaveLength(0);
});
