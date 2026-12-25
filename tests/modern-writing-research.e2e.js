import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { gotoModern } from './modern-test-utils.js';
import { button, connection, createWork, downloadWriting, expectSubmission, field, saveWork, startWork, test, uploadWriting } from './modern-writing-fixture.js';

const cast = [
    { avatar: 'lin.png', name: '林舟', description: '守塔人随身带一枚铜哨。' },
    { avatar: 'shen.png', name: '沈遥', description: '来客藏着一把银钥匙。' },
].map(({ avatar, name, description }) => ({ avatar, name, description, data: { name, description } }));

test.describe.configure({ mode: 'default', timeout: 30000 });
test.use({
    serviceWorkers: 'block',
    writingCharacters: [cast, { scope: 'test' }],
});

const title = '雨夜来信';
const brief = '密令来自失踪的船长。';
const sceneTitle = '暗号揭晓';
const opening = '灯塔下，雨水打湿了信封。';
const publicBrief = '雨中有位来客送信。';
const directive = '留意门外的动静。';
const alias = '沈女士';
const surname = '林舟只知道来客姓沈。';
const receipt = '收据是伪造的。';
const card = '林舟曾看过沈遥名片，知道真名。';
const rumor = '有人说渡轮已经沉没。';
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const panel = page => page.getByRole('tabpanel', { name: '考据' });
const prompt = writing => JSON.stringify(writing.model.calls.at(-1).messages);

async function openResearch(page, writing, text = opening, tool = '考据') {
    const agent = writing.addAgentConnection();
    await startWork(page, title);
    await connection(page).selectOption(`agent:${agent.id}`);
    await field(page, '创作简述').fill(brief);
    for (const { name } of cast) await page.getByRole('checkbox', { name: new RegExp(name) }).check();
    await page.getByRole('checkbox', { name: '港口志' }).check();
    await page.getByText('开篇场景（可选）', { exact: true }).click();
    await field(page, '场景标题').fill(sceneTitle);
    await field(page, '场景正文').fill(text);
    const work = await createWork(page, writing);
    const [lin, shen] = writing.store.getResource(work.settings.groupId).data.members;
    await tab(page, tool).click();
    return { id: work.id, lin, shen, saved: () => writing.store.getConversation(work.id).conversation.settings.writing };
}

async function reopen(page, id) {
    await gotoModern(page, 'writing', '创作工作台');
    await page.locator(`[data-writing-open="${id}"]`).click();
    await tab(page, '考据').click();
}

async function setPublicDetails(page) {
    const research = panel(page);
    await research.getByText('角色视角与公开称呼', { exact: true }).click();
    await expect(research).toContainText(/卡片.*正文.*导演指令.*公开简述.*传给模型/);
    await research.getByLabel('严格角色视角').check();
    await field(research, '公开简述').fill(publicBrief);
    await field(research, '沈遥 的公开称呼').fill(alias);
}

async function addFact(page, { kind = 'canon', text, source, quote, url, visibleTo = null, fromSceneId, overrides }) {
    const research = panel(page);
    const editor = research.locator('[data-research="editor"]');
    if (await editor.getAttribute('open') === null) await editor.locator('summary').click();
    await editor.getByLabel('条目类型').selectOption(kind);
    if (overrides) await editor.getByLabel('关联原作').selectOption(overrides);
    await field(editor, '事实或疑点').fill(text);
    if (source) await field(editor, '书名、章节或来源标题').fill(source);
    if (quote) await field(editor, '原文摘录').fill(quote);
    if (url) await editor.getByLabel('来源链接').fill(url);
    if (fromSceneId) await editor.getByLabel('从何时开始').selectOption(fromSceneId);
    await editor.getByLabel('知情范围').selectOption(visibleTo === null ? 'public' : visibleTo.length ? 'selected' : 'author');
    for (const name of visibleTo || []) await editor.getByRole('checkbox', { name, exact: true }).check();
    await button(editor, '加入条目').click();
    await expect(research.locator('[data-research="facts"]')).toContainText(text);
}

async function direct(page, writing, actorId, kind = 'direct') {
    const reply = '屋檐落下一串水珠。';
    writing.model.reply(reply);
    await page.getByRole('combobox', { name: '由谁推进' }).selectOption(actorId);
    await field(page, '导演指令').fill(directive);
    await button(page, kind === 'compose' ? '生成短篇' : '推进一步').click();
    await expect(page.getByRole('group', { name: '预览正文' })).toContainText(reply);
    await button(page, '放弃').click();
    const request = writing.requests.turns.at(-1);
    expect(request.writingTask.kind).toBe(kind);
    expect(request.writingTask.actorId).toBe(actorId || undefined);
    return prompt(writing);
}

test('limits each actor to public and personal knowledge while the narrator and composer retain the work constraints', async ({ page, writing }) => {
    const { id, lin, shen, saved } = await openResearch(page, writing);
    const common = '门口挂着一盏红灯。';
    const privateNote = '信封里夹着航海图。';
    await button(page, '新增场景').click();
    await field(page, '场景标题').fill('次日清晨');
    await field(page, '场景正文').fill('天亮了。');
    await page.getByRole('button', { name: new RegExp(sceneTitle) }).click();
    await saveWork(page);
    const [, next] = saved().scenes;
    await setPublicDetails(page);
    await addFact(page, { text: common });
    await addFact(page, { text: surname, visibleTo: ['林舟'] });
    await addFact(page, { text: receipt, visibleTo: ['沈遥'] });
    await addFact(page, { text: privateNote, visibleTo: [] });
    await addFact(page, { text: rumor, kind: 'pending' });
    await addFact(page, { text: card, kind: 'adaptation', visibleTo: ['林舟'], fromSceneId: next.id, overrides: { label: surname } });
    await saveWork(page);
    expect(saved().research).toMatchObject({
        strict: true, publicBrief, aliases: [{ actorId: shen, label: alias }],
        facts: [
            { text: common, visibleTo: null }, { text: surname, visibleTo: [lin] },
            { text: receipt, visibleTo: [shen] }, { text: privateNote, visibleTo: [] }, { text: rumor, kind: 'pending' },
            { text: card, kind: 'adaptation', visibleTo: [lin], fromSceneId: next.id },
        ],
    });

    await reopen(page, id);
    await expect(panel(page).getByRole('listitem').filter({ hasText: card })).toContainText('本场未生效');
    await panel(page).getByText('角色视角与公开称呼', { exact: true }).click();
    await expect(field(page, '沈遥 的公开称呼')).toHaveValue(alias);
    await expect(field(page, '公开简述')).toHaveValue(publicBrief);
    await tab(page, '导演').click();
    const first = await direct(page, writing, lin);
    const [{ content }] = writing.requests.turns;
    for (const text of [publicBrief, opening, directive]) expect(content).toContain(text);
    for (const text of [title, sceneTitle, brief, common, surname, receipt, alias]) expect(content).not.toContain(text);
    for (const text of [publicBrief, opening, directive, cast[0].description, common, surname, alias]) expect(first).toContain(text);
    for (const text of ['沈遥', cast[1].description, receipt]) expect(first).not.toContain(text);
    const second = await direct(page, writing, shen);
    for (const text of [cast[1].description, receipt, common]) expect(second).toContain(text);
    for (const text of [cast[0].description, surname]) expect(second).not.toContain(text);
    for (const message of [first, second]) {
        for (const text of [title, sceneTitle, brief, privateNote, rumor, card, '港口志的灯塔']) expect(message).not.toContain(text);
    }
    for (const kind of ['direct', 'compose']) {
        const message = await direct(page, writing, '', kind);
        for (const text of [brief, common, surname, receipt, privateNote, '港口志的灯塔']) expect(message).toContain(text);
        expect(message).not.toContain(rumor);
        expect(message).not.toContain(card);
    }
    await page.getByRole('button', { name: /次日清晨/ }).click();
    await saveWork(page);
    const later = await direct(page, writing, lin);
    expect(later).toContain(card);
    expect(later).not.toContain(surname);
    expect(later).not.toContain(receipt);
    expect(writing.requests.turns.at(-1).writingTask.sceneId).toBe(next.id);
    expect(saved().scenes[0].text).toBe(opening);
});

test('reviews a premature use of the real name and preserves canon when a business card explains the knowledge', async ({ page, writing }) => {
    const quote = '沈遥，你来晚了。';
    const original = `${opening}林舟说：“${quote}”`;
    const { lin, saved } = await openResearch(page, writing, original);
    const source = '雨夜来信 · 第二章';
    const excerpt = '她只留了一个沈字。';
    const url = 'https://example.org/book/2';
    await addFact(page, { text: surname, source, quote: excerpt, url, visibleTo: ['林舟'] });
    await addFact(page, { text: rumor, kind: 'pending' });
    await saveWork(page);
    const [canon] = saved().research.facts;
    expect(canon).toEqual({
        id: expect.any(String), kind: 'canon', text: surname, source, quote: excerpt, url, at: expect.any(String),
        fromSceneId: '', visibleTo: [lin], overrides: '',
    });
    expect(new Date(canon.at).toISOString()).toBe(canon.at);

    const issue = { quote, evidence: '林舟只知道姓氏，不能叫出全名。', suggestion: '改称沈女士。' };
    writing.model.reply(JSON.stringify({ status: 'fail', issues: [issue] }), JSON.stringify({ status: 'pass', issues: [] }));
    const report = page.getByRole('region', { name: '审稿结果' });
    await tab(page, '审稿').click();
    await button(page, '只审稿').click();
    await expect(report).toContainText(issue.evidence);
    for (const text of [surname, rumor, excerpt, url]) expect(writing.requests.turns[0].content).not.toContain(text);
    const before = prompt(writing);
    for (const text of [original, surname, rumor]) expect(before).toContain(text);
    expect(before).toContain('待确认');
    expect(before).not.toContain(card);

    await tab(page, '考据').click();
    await addFact(page, { kind: 'adaptation', text: card, visibleTo: ['林舟'], overrides: canon.id });
    await saveWork(page);
    const { facts } = saved().research;
    expect(facts).toHaveLength(3);
    expect(facts[0]).toEqual(canon);
    expect(facts[2]).toMatchObject({ kind: 'adaptation', text: card, overrides: canon.id, visibleTo: [lin] });
    await tab(page, '审稿').click();
    await expect(report).toContainText('已过时');
    await button(page, '只审稿').click();
    await expect(report).toContainText('通过');
    expect(writing.requests.turns.map(turn => turn.writingTask.kind)).toEqual(['review', 'review']);
    const after = prompt(writing);
    for (const text of [surname, source, excerpt, url, card, '作者改编']) expect(after).toContain(text);
    await expect(field(page, '场景正文')).toHaveValue(original);
    expect(saved().scenes[0].text).toBe(original);
});

test('protects local evidence when another editor changes only the research', async ({ page, writing }) => {
    const { id, saved } = await openResearch(page, writing);
    await addFact(page, { text: receipt, visibleTo: ['沈遥'] });
    const remote = { strict: true, publicBrief: '另一位作者的背景资料。', aliases: [], facts: [] };
    const { contentRevision } = writing.store.getConversation(id).conversation;
    writing.store.command(id, {
        schemaVersion: 1, type: 'conversation.configure', expectedContentRevision: contentRevision,
        settings: { writing: { ...saved(), research: remote } },
    });
    await expectSubmission(page, '保存作品', '/commands', 409);
    await expect(page.locator('[data-writing-feedback]')).toContainText('版本冲突');
    await expect(button(page, '保存作品')).toBeDisabled();
    await expect(panel(page)).toContainText(receipt);
    expect(saved().research).toEqual(remote);
    expect(writing.requests.commands).toHaveLength(1);
    await button(page, '查看最新版本').click();
    await expect(page.locator('[data-writing-feedback]')).toContainText(remote.publicBrief);
    await button(page, '保留本地稿继续编辑').click();
    await saveWork(page);
    expect(saved().research.facts).toMatchObject([{ text: receipt }]);
});

test('sends only a public question and promotes a checked search result on a narrow screen', async ({ page, writing, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const query = '旧式灯塔如何报时？';
    const source = '沿海灯塔手册';
    const quote = '整点敲钟一次。';
    const url = 'https://example.org/chapter/' + 'a'.repeat(100);
    const unsafe = { title: '<img src=x alt=伪造标题>', url: 'javascript:alert(1)', content: '未经核实的摘录' };
    const searches = [];
    await page.route(/\/api\/search\//, route => {
        const request = route.request();
        searches.push({ url: request.url(), method: request.method(), body: request.postDataJSON() });
        if (searches.length === 1) return route.fulfill({ status: 400, body: 'Bad Request' });
        if (request.url().endsWith('/serpapi')) {
            return route.fulfill({ json: { organic_results: [{ title: source, link: url, snippet: quote }] } });
        }
        return route.fulfill({ json: { results: [unsafe, { title: source, url, content: quote }] } });
    });
    const { id, saved } = await openResearch(page, writing);
    const research = panel(page);
    await setPublicDetails(page);
    await addFact(page, { text: receipt, visibleTo: ['沈遥'] });
    await research.getByText('搜索公开资料', { exact: true }).click();
    await research.getByLabel('搜索来源').selectOption('tavily');
    await research.getByLabel('公开问题').fill(query);
    expect(searches).toEqual([]);
    await button(research, '搜索').click();
    await expect(research.locator('[data-research="search-status"]')).toContainText(/密钥|搜索失败/);
    await expect(research.getByLabel('公开问题')).toHaveValue(query);
    await expect(button(research, '记为待确认')).toHaveCount(0);
    await button(research, '搜索').click();
    await expect(research).toContainText(quote);
    await expect(research).toContainText(unsafe.title);
    await expect(research.locator('img, a[href^="javascript:" i]')).toHaveCount(0);
    await expect(research.locator('a').filter({ hasText: source })).toHaveAttribute('href', url);
    await expectNarrow(page);

    await research.getByLabel('搜索来源').selectOption('serpapi');
    await research.getByLabel('公开问题').fill(query);
    await button(research, '搜索').click();
    await expect(research).not.toContainText(unsafe.title);
    await expect(research).toContainText(quote);
    await button(research, '记为待确认').click();
    await expect(research.locator('[data-research="facts"]')).toContainText('仅审稿疑点');
    await saveWork(page);
    const { facts } = saved().research;
    expect(facts).toHaveLength(2);
    const [, pending] = facts;
    expect(pending).toMatchObject({
        kind: 'pending', text: quote, source, quote, url, visibleTo: [], fromSceneId: '', overrides: '',
    });
    expect(new Date(pending.at).toISOString()).toBe(pending.at);

    await reopen(page, id);
    await button(research, '确认为原作').click();
    await saveWork(page);
    expect(saved().research.facts).toEqual([facts[0], { ...pending, kind: 'canon' }]);
    await expectNarrow(page);
    expect(writing.model.calls).toEqual([]);
    expect(searches).toEqual(['tavily', 'tavily', 'serpapi'].map(provider => ({
        url: new URL(`/api/search/${provider}`, baseURL).href, method: 'POST', body: { query },
    })));
});

test('keeps provider keys out of research, searches and generation', async ({ page, writing }) => {
    const writes = [];
    const searches = [];
    const leaks = [];
    const marker = /invalid-(cancelled|fixture-)/;
    page.on('request', request => {
        if (marker.test(request.url()) || marker.test(JSON.stringify(request.headers()))
            || (!request.url().endsWith('/api/secrets/write') && marker.test(request.postData() || ''))) {
            leaks.push(new URL(request.url()).pathname);
        }
    });
    await page.route('**/api/secrets/write', route => {
        writes.push(route.request().postDataJSON());
        return route.fulfill({ json: { id: 'mock-key' } });
    });
    await page.route('**/api/search/*', route => {
        searches.push(route.request().postDataJSON());
        return route.fulfill({ json: { results: [], organic_results: [] } });
    });
    const { lin, saved } = await openResearch(page, writing);
    const research = panel(page);
    const dialog = page.locator('.writing-key-dialog');
    const password = dialog.locator('input[type="password"]');
    const status = research.locator('[data-research="search-status"]');
    const query = '灯塔如何报时？';
    await research.getByText('搜索公开资料', { exact: true }).click();
    await button(research, '配置搜索密钥').click();
    await password.fill('invalid-cancelled');
    await button(dialog, '取消').click();
    await expect(dialog).toBeHidden();
    await expect(password).toHaveValue('');
    expect(writes).toEqual([]);

    for (const provider of ['tavily', 'serpapi']) {
        await research.getByLabel('搜索来源').selectOption(provider);
        await button(research, '配置搜索密钥').click();
        await password.fill(`invalid-fixture-${provider}`);
        await button(dialog, '保存并激活').click();
        await expect(dialog).toBeHidden();
        await expect(password).toHaveValue('');
        await expect(status).toContainText('已激活');
        await research.getByLabel('公开问题').fill(query);
        await button(research, '搜索').click();
        await expect(status).toContainText('未找到可核实的结果');
    }
    expect(writes).toEqual(['tavily', 'serpapi'].map(provider => ({
        key: `api_key_${provider}`, value: `invalid-fixture-${provider}`, activate: true,
    })));
    expect(searches).toEqual([{ query }, { query }]);
    await addFact(page, { text: surname });
    await saveWork(page);
    expect(saved().research.facts.map(fact => fact.text)).toEqual([surname]);
    await tab(page, '导演').click();
    await direct(page, writing, lin);
    expect(leaks).toEqual([]);
    expect(JSON.stringify([saved(), writing.requests, writing.model.calls])).not.toMatch(marker);
});

async function expectNarrow(page, tool = panel(page)) {
    for (const area of [page.locator('html'), page.locator('#content'), tool]) {
        const overflow = await area.evaluate(element => element.scrollWidth - element.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
    }
}

const timeline = page => page.getByRole('tabpanel', { name: '分支' });
const memory = page => field(timeline(page), '记忆内容');
const note = '银哨藏在门槛下。';
const secret = '信封上的火漆是沈遥亲手伪造的。';

async function switchBranch(page, id) {
    await timeline(page).getByLabel('其他分支').selectOption(id);
    await button(page, '切换分支').click();
}

test('keeps the 雨夜来信 manuscript, private memories and checkpoints separate across forks and reloads', async ({ page, writing }) => {
    test.setTimeout(45000);
    const { id, lin, shen, saved } = await openResearch(page, writing);
    const details = panel(page).getByText('角色视角与公开称呼', { exact: true });
    await details.click();
    await expect(field(panel(page), '沈遥 的公开称呼')).toBeVisible();
    await details.click();
    await tab(page, '分支').click();
    await field(page, '地点与时间').fill('午夜的灯塔');
    await memory(page).fill(secret);
    await timeline(page).getByLabel('记忆可见范围').selectOption('selected');
    await timeline(page).getByRole('checkbox', { name: '沈遥' }).check();
    await saveWork(page);
    expect(saved().scenes[0].memory).toBeUndefined();
    await button(page, '确认记忆').click();
    await button(page, '新增场景').click();
    const ending = '黎明时渡轮离港。';
    await field(page, '场景正文').fill(ending);
    await saveWork(page);
    const [first, second] = saved().scenes;
    expect(first.memory).toEqual({ text: secret, sourceText: opening, visibleTo: [shen] });
    await tab(page, '考据').click();
    await setPublicDetails(page);
    await addFact(page, { text: surname, visibleTo: ['林舟'] });
    await addFact(page, { text: receipt, fromSceneId: second.id, visibleTo: ['沈遥'] });
    await page.locator(`[data-writing-scene="${first.id}"]`).click();
    await tab(page, '分支').click();
    await button(page, '保存检查点').click();
    await saveWork(page);
    const main = saved();
    const [point] = main.timeline.checkpoints;
    expect(point.branchId).toBe(main.timeline.id);
    expect(point.data.scenes).toEqual(main.scenes);

    await field(page, '新分支或检查点名称（可选）').fill('名片支线');
    await button(page, '新建分支').click();
    await expect(page.locator('[data-writing-scene]')).toHaveCount(1);
    await expect(button(page, '从检查点新建分支')).toHaveCount(0);
    const branchText = '林舟接过了名片。';
    await field(page, '场景正文').fill(branchText);
    await field(page, '地点与时间').fill('清晨的码头');
    await memory(page).fill(card);
    await timeline(page).getByLabel('记忆可见范围').selectOption('selected');
    await timeline(page).getByRole('checkbox', { name: '沈遥' }).uncheck();
    await timeline(page).getByRole('checkbox', { name: '林舟' }).check();
    await button(page, '确认记忆').click();
    await saveWork(page);
    const fork = saved();
    expect(fork.timeline.name).toBe('名片支线');
    expect(fork.scenes).toMatchObject([{
        text: branchText, progress: { location: '清晨的码头' }, memory: { text: card, visibleTo: [lin], sourceText: branchText },
    }]);
    expect(fork.research.facts.map(item => item.text)).toEqual([surname]);
    expect(fork.timeline.branches[0].data).toEqual(point.data);
    await page.setViewportSize({ width: 360, height: 740 });
    await expectNarrow(page, timeline(page));

    await switchBranch(page, main.timeline.id);
    await expect(field(page, '场景正文')).toHaveValue(opening);
    await expect(field(page, '地点与时间')).toHaveValue('午夜的灯塔');
    await expect(memory(page)).toHaveValue(secret);
    const later = '主线后来添上的一行。';
    await field(page, '场景正文').fill(later);
    await button(page, '从检查点新建分支').click();
    await expect(field(page, '场景正文')).toHaveValue(opening);
    await saveWork(page);
    const restored = saved();
    expect(restored.timeline.id).not.toBe(main.timeline.id);
    expect(restored.scenes).toEqual(main.scenes);
    expect(restored.research).toEqual(main.research);
    expect(restored.timeline.checkpoints).toEqual([point]);
    expect(restored.timeline.branches).toHaveLength(2);
    for (const snapshot of restored.timeline.branches) {
        expect(snapshot.data).not.toHaveProperty('timeline');
        expect(snapshot.data).not.toHaveProperty('sources');
    }
    expect(writing.model.calls).toEqual([]);

    await reopen(page, id);
    await tab(page, '分支').click();
    await switchBranch(page, fork.timeline.id);
    await expect(field(page, '场景正文')).toHaveValue(branchText);
    await expect(memory(page)).toHaveValue(card);
    await switchBranch(page, main.timeline.id);
    await expect(field(page, '场景正文')).toHaveValue(later);
    await switchBranch(page, restored.timeline.id);
    await page.locator(`[data-writing-scene="${second.id}"]`).click();
    await expect(field(page, '场景正文')).toHaveValue(ending);
    await saveWork(page);
    await tab(page, '导演').click();
    const input = await direct(page, writing, lin);
    expect(input).toContain(surname);
    for (const text of [card, secret, receipt, later, branchText, '清晨的码头']) expect(input).not.toContain(text);
    const privateInput = await direct(page, writing, shen);
    expect(privateInput).toContain(secret);
    expect(privateInput).not.toContain(card);
});

test('keeps summaries editable until confirmation and excludes stale scene memory from model input', async ({ page, writing }) => {
    const { lin, shen, saved } = await openResearch(page, writing, opening, '分支');
    await field(page, '物件与备注').fill(note);
    await saveWork(page);
    const proposal = '火漆可能有假。';
    writing.model.reply(proposal);
    await button(page, '生成摘要').click();
    await expect(memory(page)).toHaveValue(proposal);
    expect(writing.requests.turns[0].writingTask.kind).toBe('summarize');
    expect(prompt(writing)).toContain(opening);
    expect(saved().scenes[0].memory).toBeUndefined();
    await memory(page).fill(secret);
    await timeline(page).getByLabel('记忆可见范围').selectOption('selected');
    await timeline(page).getByRole('checkbox', { name: '沈遥' }).check();
    await button(page, '确认记忆').click();
    await button(page, '新增场景').click();
    await field(page, '场景正文').fill('灯灭了。');
    await tab(page, '考据').click();
    await setPublicDetails(page);
    await saveWork(page);
    const [first, second] = saved().scenes;
    expect(first.memory).toEqual({ text: secret, sourceText: opening, visibleTo: [shen] });
    await tab(page, '导演').click();
    const other = await direct(page, writing, lin);
    for (const text of [secret, note, proposal]) expect(other).not.toContain(text);
    const owner = await direct(page, writing, shen);
    expect(owner).toContain(secret);
    expect(owner).not.toContain(note);
    const narrator = await direct(page, writing, '');
    for (const text of [secret, note]) expect(narrator).toContain(text);

    await page.locator(`[data-writing-scene="${first.id}"]`).click();
    await field(page, '场景正文').fill('没有人送信。');
    await tab(page, '分支').click();
    await expect(timeline(page)).toContainText(/过期|失效/);
    await page.locator(`[data-writing-scene="${second.id}"]`).click();
    await saveWork(page);
    await tab(page, '导演').click();
    expect(await direct(page, writing, shen)).not.toContain(secret);
    expect(await direct(page, writing, '')).not.toContain(secret);
});

test('previews a portable work on mobile and reopens a new copy with remapped private knowledge on every branch', async ({ page, writing }) => {
    test.setTimeout(45000);
    const reviewer = writing.addAgentConnection('异机审校', 'foreign-reviewer');
    const { id, lin, shen } = await openResearch(page, writing);
    await setPublicDetails(page);
    await addFact(page, { text: surname, source: '雨夜第一章', visibleTo: ['林舟'] });
    await tab(page, '审稿').click();
    await page.locator('summary').filter({ hasText: '返修、润色与模型' }).click();
    await page.getByRole('combobox', { name: '审稿与复检模型' }).selectOption(reviewer.id);
    await button(page, '保留版本').click();
    await tab(page, '流程').click();
    await button(page, '添加技能').click();
    await field(page, '技能名称').fill('港口氛围');
    await field(page, '技能正文').fill([
        '保留潮声和雨声。来客叩门时，先写林舟听见的声音，再写他从玻璃上看见的倒影。',
        '信封边角已经湿透，邮戳还能辨认。让林舟把信放在灯下，暂时不要拆开。',
        '沈遥只说自己姓沈。林舟没有看过名片之前，只能称她为沈小姐。',
        '窗外的灯塔每隔几秒扫过照相馆。等雨声停下，才让来客从衣袋里取出名片。',
        '信封上的地址不要写全。',
        '最后写名片。',
    ].join('\n'));
    await tab(page, '分支').click();
    await field(page, '地点与时间').fill('午夜的灯塔');
    await memory(page).fill(secret);
    await timeline(page).getByLabel('记忆可见范围').selectOption('selected');
    await timeline(page).getByRole('checkbox', { name: '沈遥' }).check();
    await button(page, '确认记忆').click();
    await button(page, '保存检查点').click();
    await field(page, '新分支或检查点名称（可选）').fill('名片支线');
    await button(page, '新建分支').click();
    await saveWork(page);

    const original = writing.store.getConversation(id).conversation;
    const resources = writing.store.listResources();
    await tab(page, '资料').click();
    await page.getByText('导出作品与正文', { exact: true }).click();
    const txt = await downloadWriting(page, /TXT/i, '.txt');
    const md = await downloadWriting(page, /Markdown/i, '.md');
    for (const text of [txt, md]) {
        expect(text).toContain(opening);
        expect(text).not.toContain(secret);
    }
    expect(md).toContain('# ' + title);
    const json = await downloadWriting(page, /导出作品/, '.json');
    const bundle = JSON.parse(json);
    expect(bundle).toMatchObject({ format: 'modern-writing', version: 1, title });
    expect(bundle.characters.map(item => item.name)).toEqual(['林舟', '沈遥']);
    expect(bundle.worldbooks.map(item => item.name)).toEqual(['港口志']);
    expect(json).not.toMatch(/fake-agent|foreign-reviewer|127\.0\.0\.1|apiKey|baseUrl|合成写作连接/i);
    for (const item of resources.filter(item => item.kind === 'connection')) expect(json).not.toContain(item.id);
    expect(original.settings.writing.review.models.review).toBe(reviewer.id);
    expect(bundle.writing.review.models).toBeUndefined();
    expect(bundle.writing.tiers).toBeUndefined();
    const forbiddenKeys = new Set(['connectionId', 'tiers', 'models']);
    const visitKeys = value => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) {
            value.forEach(visitKeys);
            return;
        }
        for (const [key, nested] of Object.entries(value)) {
            expect(forbiddenKeys.has(key), `unexpected key ${key} in exported bundle`).toBe(false);
            visitKeys(nested);
        }
    };
    visitKeys(bundle);
    expect(writing.requests.exports).toEqual([{ schemaVersion: 1, conversationId: id, expectedContentRevision: original.contentRevision }]);

    await page.setViewportSize({ width: 360, height: 800 });
    await button(page, '作品列表').click();
    const filename = '雨夜副本.json';
    await uploadWriting(page, '导入作品', '无效.json', { format: 'unknown', version: 1 });
    await expect(page.getByText('不是受支持的作品包。')).toBeVisible();
    expect(writing.requests.imports).toEqual([]);
    await uploadWriting(page, '导入作品', filename, bundle);
    const confirm = button(page, '确认导入为新作品');
    await expect(confirm).toBeVisible();
    await expect(page.getByText(/雨夜来信.*1 场景.*2 张角色卡.*1 本世界书/)).toBeVisible();
    await expect(page.getByText(/启用.*港口氛围.*保留潮声和雨声/s)).toBeVisible();
    await expect(page.getByText(filename, { exact: false })).toBeVisible();
    await expectNarrow(page, page.locator('body'));
    const preview = page.getByRole('region', { name: '导入预览' });
    await expect(preview).toBeFocused();
    await expect(page.getByText(/滚动阅读全部指令/)).toBeVisible();
    await preview.press('End');
    await expect.poll(() => preview.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1);
    const bounds = await preview.evaluate(el => ({
        overflow: el.scrollWidth - el.clientWidth,
        bottom: el.getBoundingClientRect().bottom - el.lastElementChild.getBoundingClientRect().bottom,
    }));
    assert.equal(bounds.overflow, 0);
    assert.ok(bounds.bottom >= 8, '指令末尾应完整可见并留有空白');
    await expect(preview).toContainText('最后写名片。');
    await page.keyboard.press('Tab');
    await expect(confirm).toBeFocused();
    await button(page, '取消').click();
    await expect(confirm).toBeHidden();
    expect(writing.requests.imports).toEqual([{ schemaVersion: 1, bundle, preview: true }]);
    expect(writing.store.listConversations()).toHaveLength(1);
    expect(writing.store.listResources()).toEqual(resources);

    await uploadWriting(page, '导入作品', filename, bundle);
    await confirm.click();
    await expect(field(page, '场景正文')).toHaveValue(opening);
    expect(writing.requests.imports.map(item => !!item.preview)).toEqual([true, true, false]);
    const works = writing.store.listConversations();
    expect(works).toHaveLength(2);
    expect(writing.store.getConversation(id).conversation).toEqual(original);
    const copy = works.find(item => item.id !== id);
    const [newLin, newShen] = writing.store.getResource(copy.settings.groupId).data.members;
    expect(newLin).not.toBe(lin);
    expect(newShen).not.toBe(shen);
    const work = copy.settings.writing;
    expect(work.workflow).toEqual(original.settings.writing.workflow);
    expect(copy.settings.worldbookIds[0]).not.toBe(original.settings.worldbookIds[0]);
    expect(work.timeline.name).toBe('名片支线');
    for (const snapshot of [work, work.timeline.branches[0].data, work.timeline.checkpoints[0].data]) {
        expect(snapshot.review.models).toEqual({ review: '', revise: '', polish: '' });
        expect(snapshot.research.aliases).toEqual([{ actorId: newShen, label: alias }]);
        expect(snapshot.research.facts).toMatchObject([{ text: surname, visibleTo: [newLin] }]);
        expect(JSON.stringify(snapshot.research.facts)).toContain('雨夜第一章');
        expect(snapshot.scenes[0]).toMatchObject({
            text: opening, progress: { location: '午夜的灯塔' },
            memory: { sourceText: opening, text: secret, visibleTo: [newShen] },
        });
        if (snapshot === work) {
            expect(snapshot.scenes[0].versions).toBeUndefined();
        } else {
            expect(snapshot.scenes[0].versions).toMatchObject([{ text: opening }]);
        }
    }
    await reopen(page, copy.id);
    await expect(panel(page)).toContainText(surname);
    await tab(page, '分支').click();
    await switchBranch(page, work.timeline.branches[0].id);
    await expect(memory(page)).toHaveValue(secret);
    await expect(field(page, '场景正文')).toHaveValue(opening);
    expect(writing.model.calls).toEqual([]);
});

test('exports only matching library sources on explicit clicks', async ({ page, writing }) => {
    const requests = [];
    await page.route('**/api/characters/export', route => {
        requests.push(route.request().postDataJSON());
        return route.fulfill({ body: 'synthetic' });
    });
    await page.route('**/api/worldinfo/get', route => {
        requests.push(route.request().postDataJSON());
        return route.fulfill({ json: { entries: {} } });
    });
    await openResearch(page, writing, opening, '资料');
    const cardButton = button(page, '导出角色卡 PNG · 林舟');
    await expect(cardButton).toBeVisible();
    expect(requests).toEqual([]);
    expect(await downloadWriting(page, '导出角色卡 PNG · 林舟', '.png')).toBe('synthetic');
    expect(JSON.parse(await downloadWriting(page, '导出世界书 JSON · 港口志', '.json'))).toEqual({ entries: {} });
    await cardButton.evaluate(el => el.dataset.sourceId = 'missing.png');
    await cardButton.click();
    await expect(page.getByText('当前库中找不到对应文件。')).toBeVisible();
    expect(requests).toEqual([{ avatar_url: 'lin.png', format: 'png' }, { name: '港口志' }]);
});
