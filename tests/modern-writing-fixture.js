import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test as base } from '@playwright/test';
import express from 'express';
import { write as writeCard } from '../src/character-card-parser.js';
import { createRouter } from '../src/conversation/api/index.js';
import { createConversationServices } from '../src/conversation/composition/index.js';
import { createWorkspaceRouter } from '../src/conversation/workspace-resources.js';
import { createModernResourceFixture, gotoModern, mockBridgeFrame, mockModernWorkspace } from './modern-test-utils.js';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==', 'base64');
const api = '/api/conversation/v1';
const books = ['港口志', '航线图', 'ModernLore', '正则词条', '潮汐表'];
const modelUrl = 'http://127.0.0.1:9/v1';

function addAgentConnection(resources, name = '合成写作连接', model = 'fake-agent') {
    return resources.createResource({
        kind: 'connection',
        name,
        data: {
            provider: 'openai-compatible', executor: 'pi', type: 'chat', model, baseUrl: modelUrl,
            contextWindow: 8192, maxOutputTokens: 512, workingBudget: 7000,
        },
    });
}

// Queue responses in turn order. A held reply lets the browser edit or stop a real
// in-flight turn without relying on network latency or sleeping in the test.
function createWritingModel(errors) {
    const calls = [];
    const replies = [];
    return {
        calls,
        reply(...values) { replies.push(...values); },
        hold() {
            const gate = Promise.withResolvers();
            replies.push(gate);
            return gate.resolve;
        },
        async runTurn({ connection, requestPlan, beforeRequest, onEvent, signal }) {
            const { messages } = requestPlan;
            await beforeRequest({ messages });
            calls.push({ model: connection.model, messages, signal });
            if (!replies.length) {
                errors.push('Unexpected model call');
                throw new Error('Unexpected model call');
            }
            const reply = replies.shift();
            if (reply instanceof Error) throw reply;
            let content = reply;
            if (typeof reply !== 'string') {
                signal.throwIfAborted();
                signal.addEventListener('abort', reply.resolve, { once: true });
                try {
                    content = await reply.promise;
                } finally {
                    signal.removeEventListener('abort', reply.resolve);
                }
            }
            signal.throwIfAborted();
            if (content) await onEvent({ type: 'text.delta', text: content });
            return { content, usage: { input: 1, output: 1 }, finishReason: 'stop' };
        },
    };
}

async function configureWorkspaceModel(root, settings) {
    settings.main_api = 'openai';
    settings.oai_settings = {
        chat_completion_source: 'custom', custom_model: 'fake-workspace', custom_url: modelUrl,
        openai_max_context: 8192, openai_max_tokens: 512,
    };
    await writeFile(join(root, 'settings.json'), JSON.stringify(settings));
}

// Modern lists these same synthetic cards and books. Alice links to ModernLore independently
// of the books that the writer explicitly selects. The last book exercises a real 422.
async function prepareSources(root, fixture) {
    const directories = { root, characters: join(root, 'characters'), worlds: join(root, 'worlds') };
    await mkdir(directories.characters);
    await mkdir(directories.worlds);
    async function updateCharacter(avatar, patch) {
        const character = fixture.characters.find(item => item.avatar === avatar);
        assert.ok(character && !/[\\/]/.test(avatar), 'Expected a fixture avatar');
        const data = { ...character.data, ...patch };
        const card = writeCard(pixel, JSON.stringify({ spec: 'chara_card_v2', data }));
        await writeFile(join(directories.characters, avatar), card);
        Object.assign(character, { name: data.name, description: data.description, data });
        fixture.characterDetails[avatar] = character;
    }
    async function updateWorldbook(name, entries) {
        assert.ok(books.includes(name), 'Expected a fixture worldbook');
        await writeFile(join(directories.worlds, `${name}.json`), JSON.stringify({ entries }));
    }
    for (const { avatar } of fixture.characters) await updateCharacter(avatar, {});
    for (const name of books) {
        const entry = { key: ['灯塔'], content: `${name}的灯塔`, position: 1, use_regex: name === '正则词条' };
        if (name === '潮汐表') Object.assign(entry, { sticky: 2, cooldown: 3 });
        await updateWorldbook(name, { 0: entry });
    }
    await writeFile(join(root, 'settings.json'), JSON.stringify(fixture.settings));
    return { directories, updateCharacter, updateWorldbook };
}

// Opt in only for workshop tests. Accept simple synthetic JSON filenames and never
// overwrite a source. The real workspace projection reads the resulting PNG/JSON.
async function allowMaterialImports(page, origin, fixture, directories) {
    // Worldbook import reloads the account and syncs the legacy engine bridge.
    // Keep the same synthetic identity across responses and stub the hidden bridge iframe.
    fixture.me.handle = 'writing-lab';
    await mockBridgeFrame(page);
    const filename = /^([\p{L}\p{N}_-]{1,64})\.json$/u;
    const post = (path, handler) => page.route(origin + '/api/' + path, route =>
        route.request().method() === 'POST' ? handler(route, route.request()) : route.fallback());
    await post('characters/chats', route => route.fulfill({ json: [] }));
    await post('files/sanitize-filename', (route, request) => {
        const { fileName } = request.postDataJSON();
        return route.fulfill({ json: { fileName: filename.test(fileName) ? fileName : '' } });
    });
    await post('worldinfo/get', async (route, request) => {
        const { name } = request.postDataJSON();
        if (!fixture.worldbooks.some(item => item.file_id === name)) return route.fulfill({ status: 404 });
        return route.fulfill({ json: JSON.parse(await readFile(join(directories.worlds, name + '.json'), 'utf8')) });
    });
    for (const kind of ['characters', 'worldinfo']) {
        await post(kind + '/import', async (route, request) => {
            const form = await new Response(request.postDataBuffer(), { headers: request.headers() }).formData();
            const file = form.get('avatar');
            const name = filename.exec(file?.name)?.[1];
            if (!name || file.size > 1024 * 1024) return route.fulfill({ status: 400 });
            const raw = await file.text();
            const { data, entries } = JSON.parse(raw);
            if (kind === 'characters') {
                if (data?.name !== name) return route.fulfill({ status: 400 });
                const avatar = name + '.png';
                if (fixture.characters.some(item => item.avatar === avatar)) return route.fulfill({ status: 409 });
                await writeFile(join(directories.characters, avatar), writeCard(pixel, raw), { flag: 'wx' });
                fixture.characters.push({ avatar, name, description: data.description, data });
                return route.fulfill({ json: { file_name: name } });
            }
            if (!entries) return route.fulfill({ status: 400 });
            if (fixture.worldbooks.some(item => item.file_id === name)) return route.fulfill({ status: 409 });
            await writeFile(join(directories.worlds, file.name), raw, { flag: 'wx' });
            fixture.worldbooks.push({ file_id: name, name });
            return route.fulfill({ json: { name } });
        });
    }
}

function createWritingServer(directories, services) {
    const app = express();
    app.use((req, res, next) => {
        req.user = { directories };
        next();
    });
    app.use(`${api}/workspace`, createWorkspaceRouter(services));
    app.use(api, createRouter(services));
    return app.listen(0, '127.0.0.1');
}

// Only the conversation API hits the throwaway account. Run its normal services
// with an in-process model and block all provider traffic.
export const test = base.extend({
    // eslint-disable-next-line no-empty-pattern -- Playwright requires object destructuring even for a worker fixture without dependencies.
    writingOrigin: [async ({}, use, { project }) => {
        if (project.use.baseURL) return use(project.use.baseURL);
        const { serveModernAssets } = await import('./modern-writing-dev-fixture.js');
        await serveModernAssets(use);
    }, { scope: 'worker' }],
    baseURL: async ({ writingOrigin }, use) => use(writingOrigin),
    writingCharacters: [undefined, { option: true }],
    writing: async ({ page, baseURL, writingCharacters }, use) => {
        const root = await mkdtemp(join(tmpdir(), 'modern-writing-'));
        let services, server;
        try {
            const fixture = createModernResourceFixture({
                characters: writingCharacters,
                worldbooks: books.map(name => ({ file_id: name, name: name === '航线图' ? '北海航线' : name })),
                settingsBundle: { world_names: books },
            });
            const { directories, updateCharacter, updateWorldbook } = await prepareSources(root, fixture);
            const errors = [];
            const model = createWritingModel(errors);
            services = createConversationServices({
                directory: join(root, 'conversation-v1'), executor: model,
                fetch: () => {
                    errors.push('Unexpected provider request');
                    throw new Error('Unexpected provider request');
                },
            });
            server = createWritingServer(directories, services);
            await once(server, 'listening');
            const origin = `http://127.0.0.1:${server.address().port}`;
            const appOrigin = new URL(baseURL).origin;
            const requests = { previews: [], rebinds: [], contexts: [], creates: [], imports: [], exports: [], commands: [], opens: [], turns: [], reads: [], completed: [], stops: [] };
            let loseCreateResponse = false;
            page.on('pageerror', error => errors.push(error.message));
            page.on('response', response => {
                if (!response.ok() && ['script', 'stylesheet'].includes(response.request().resourceType())) {
                    errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
                }
            });
            await page.route('**/*', route => {
                const url = new URL(route.request().url());
                if (url.origin !== appOrigin || url.pathname.startsWith('/api/')) {
                    errors.push(`Unexpected request: ${url.pathname}`);
                    return route.abort();
                }
                if (url.pathname === '/thumbnail') return route.fulfill({ contentType: 'image/png', body: pixel });
                return route.continue();
            });
            await mockModernWorkspace(page, fixture);
            await page.route(`**${api}/**`, async route => {
                const request = route.request();
                const url = new URL(request.url());
                if (url.origin !== appOrigin) return route.fallback();
                const { pathname, search } = url;
                const path = pathname.slice(api.length);
                const readTurn = request.method() === 'GET' && /^\/turns\/[^/]+$/.test(path);
                if (request.method() === 'GET' && /^\/conversations\/[^/]+$/.test(path)) requests.opens.push(path.split('/').pop());
                else if (request.method() === 'GET' && /^\/conversations\/[^/]+\/writing-contexts$/.test(path)) requests.contexts.push(path + search);
                else if (request.method() === 'POST' && path === '/workspace/writing/rebind') requests.rebinds.push(request.postDataJSON());
                else if (request.method() === 'POST' && path === '/workspace/writing/preview') requests.previews.push(request.postDataJSON());
                else if (request.method() === 'POST' && path === '/workspace/writing/create') requests.creates.push(request.postDataJSON());
                else if (request.method() === 'POST' && path === '/workspace/writing/import') requests.imports.push(request.postDataJSON());
                else if (request.method() === 'POST' && path === '/workspace/writing/export') requests.exports.push(request.postDataJSON());
                else if (request.method() === 'POST' && /^\/conversations\/[^/]+\/commands$/.test(path)) requests.commands.push(request.postDataJSON());
                else if (request.method() === 'POST' && /^\/conversations\/[^/]+\/turns$/.test(path)) requests.turns.push(request.postDataJSON());
                else if (readTurn) requests.reads.push(path.split('/')[2]);
                else if (request.method() === 'POST' && /^\/turns\/[^/]+\/stop$/.test(path)) requests.stops.push(path.split('/')[2]);
                else if (request.method() !== 'GET' || !['/conversations', '/resources'].includes(path)) return route.fallback();
                const response = await route.fetch({ url: origin + pathname + search, maxRedirects: 0, timeout: 5000 });
                if (readTurn && response.ok()) {
                    const turn = await response.json();
                    if (turn.status === 'completed') requests.completed.push(turn);
                }
                if (loseCreateResponse && path === '/workspace/writing/create' && response.ok()) {
                    loseCreateResponse = false;
                    return route.abort();
                }
                await route.fulfill({ response });
            });
            await use({
                store: services.store, requests, model, updateCharacter, updateWorldbook,
                allowMaterialImports: () => allowMaterialImports(page, appOrigin, fixture, directories),
                addAgentConnection: (name, modelId) => addAgentConnection(services.resources, name, modelId),
                configureWorkspaceModel: () => configureWorkspaceModel(root, fixture.settings),
                loseNextCreateResponse: () => { loseCreateResponse = true; },
            });
            assert.deepStrictEqual(errors, []);
            assert.deepStrictEqual(Object.values(fixture.requests).flat(), []);
        } finally {
            // Keep interception in place until the page stops issuing background reads.
            try {
                await page.close();
            } finally {
                if (server?.listening) await new Promise(resolve => server.close(resolve));
                try {
                    await services?.close();
                } finally {
                    await rm(root, { recursive: true, force: true });
                }
            }
        }
    },
});

export const button = (page, name) => page.getByRole('button', { name, exact: true });
export const field = (page, name) => page.getByRole('textbox', { name, exact: true });
export const connection = page => page.getByRole('combobox', { name: '模型连接' });

export async function downloadWriting(page, name, extension) {
    const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 5000 }),
        page.getByRole('button', { name }).click(),
    ]);
    expect(download.suggestedFilename().endsWith(extension)).toBe(true);
    return (await readFile(await download.path(), 'utf8')).replace(/^\uFEFF/, '');
}

export async function uploadWriting(page, action, name, data) {
    const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 5000 }),
        button(page, action).click(),
    ]);
    await chooser.setFiles({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)) });
}

export async function startWork(page, title) {
    await gotoModern(page, 'writing', '创作工作台');
    await button(page, '新建作品').click();
    await field(page, '作品标题').fill(title);
}

export async function createWork(page, writing, expectedAttempts = 1) {
    await button(page, '创建作品').click();
    await expect(button(page, '保存作品')).toBeVisible();
    expect(writing.requests.creates).toHaveLength(expectedAttempts);
    const works = writing.store.listConversations().filter(item => item.settings.writing);
    expect(works).toHaveLength(1);
    return works[0];
}

export async function expectSubmission(page, action, endpoint, status) {
    const [response] = await Promise.all([
        page.waitForResponse(result => result.url().endsWith(endpoint)),
        button(page, action).click(),
    ]);
    expect(response.status()).toBe(status);
}

export async function saveWork(page) {
    await expectSubmission(page, '保存作品', '/commands', 200);
    await expect(page.locator('[data-writing-status]')).toContainText('已保存');
}
