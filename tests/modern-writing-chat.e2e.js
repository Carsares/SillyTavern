import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { button, connection, field, test } from './modern-writing-fixture.js';
import { gotoModern, mockBridgeFrame } from './modern-test-utils.js';

const preview = page => field(page, '开篇正文');
const transfer = page => page.locator('article.message').last().getByRole('button', { name: '转为作品' });
const source = '潮水退去，灯塔亮了。';

async function openChat(page) {
    const calls = await mockBridgeFrame(page);
    const chat = { file_id: 'port', file_name: 'port.jsonl', chat_items: 3, last_mes: Date.now() };
    await page.route('**/api/characters/chats', route => route.fulfill({ json: [chat] }));
    await page.route('**/api/chats/search', route => route.fulfill({ json: [] }));
    await page.route('**/api/backups/chat/get', route => route.fulfill({ json: [] }));
    await page.route('**/api/chats/get', route => route.fulfill({ json: [
        { chat_metadata: { integrity: 'port' } },
        { name: 'Alice', mes: '开场'.repeat(150), is_user: false },
        { name: '作者', mes: '别的消息', is_user: true },
        { name: 'Alice', mes: '潮水退去，[灯塔](https://example.invalid/private)亮了。', is_user: false,
            extra: { reasoning: '私有推理', memory: '隐藏摘要', files: [{ name: '附件内容' }] } },
    ] }));
    await gotoModern(page, 'chat', '聊天工作区');
    await expect(transfer(page)).toBeVisible();
    return calls;
}

function checkIdle(writing, calls) {
    assert.equal(writing.store.listConversations().length, 0);
    assert.deepEqual(writing.requests.creates, []);
    assert.deepEqual(writing.model.calls, []);
    assert.deepEqual(writing.requests.turns, []);
    assert.deepEqual(calls, []);
}

test('聊天正文只带可见文字，取消不跳转，确认后可继续编辑且不保存', async ({ page, writing }) => {
    const calls = await openChat(page);
    const expected = new URL(page.url());
    expected.searchParams.set('view', 'writing');
    await page.locator('.message-body').last().evaluate(body => {
        const hidden = body.ownerDocument.createElement('span');
        hidden.hidden = true;
        hidden.textContent = '不可见块';
        body.append(hidden);
    });
    await page.locator('[data-chat-input]').fill('保留聊天草稿');
    await transfer(page).click();
    await expect(preview(page)).toHaveValue(source);
    await preview(page).fill('取消这次编辑');
    await page.getByRole('dialog').getByText('取消').click();
    await expect(page.locator('[data-chat-input]')).toHaveValue('保留聊天草稿');
    await transfer(page).click();
    await expect(preview(page)).toHaveValue(source);
    const edited = '<em>海风</em>吹过';
    await preview(page).fill(edited);
    await button(page, '确认转为作品').click();
    await expect(field(page, '场景正文')).toHaveValue(edited);
    await expect(page.locator('[data-writing-field="kind"]')).toHaveValue('continuation');
    await expect(connection(page)).toHaveValue('');
    assert.equal(page.url(), expected.href);
    assert.equal(await page.locator('html').evaluate((root, text) => {
        const { localStorage, sessionStorage } = root.ownerDocument.defaultView;
        return JSON.stringify([localStorage, sessionStorage]).includes(text);
    }, edited), false);
    await page.locator('.sidebar [data-route="chat"]').click();
    await expect(page.locator('[data-chat-input]')).toHaveValue('保留聊天草稿');
    await expect(page.locator('.message-body').last()).toHaveText(source, { useInnerText: true });
    checkIdle(writing, calls);
});

test('仅交接作者选择的正文，再次交接不会覆盖工作台草稿', async ({ page, writing }) => {
    const calls = await openChat(page);
    await page.locator('.message-body a').selectText();
    await transfer(page).click();
    await expect(preview(page)).toHaveValue('灯塔');
    await button(page, '确认转为作品').click();
    await expect(field(page, '场景正文')).toHaveValue('灯塔');
    await field(page, '作品标题').fill('旧稿');
    await page.locator('.sidebar [data-route="chat"]').click();
    await transfer(page).click();
    await button(page, '确认转为作品').click();
    await expect(page.getByText('创作工作台正在使用中')).toBeVisible();
    await page.locator('.sidebar [data-route="writing"]').click();
    await expect(field(page, '作品标题')).toHaveValue('旧稿');
    await expect(field(page, '场景正文')).toHaveValue('灯塔');
    checkIdle(writing, calls);
});

test('折叠开场和推理选区不能转为作品', async ({ page, writing }) => {
    const calls = await openChat(page);
    await button(page, '转为作品').first().click();
    await expect(page.getByText('请先展开开场消息。')).toBeVisible();
    await page.locator('.message-reasoning summary').click();
    await page.getByText('私有推理', { exact: true }).last().selectText();
    await transfer(page).click();
    await expect(page.getByText('请只选中同一条消息的可见正文，或取消选择后重试。')).toBeVisible();
    await expect(preview(page)).toHaveCount(0);
    checkIdle(writing, calls);
});
