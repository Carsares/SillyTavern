import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test as base } from '@playwright/test';
import express from 'express';
import { write as writeCard } from '../src/character-card-parser.js';
import { createRouter } from '../src/conversation/api/index.js';
import { getCapabilities } from '../src/conversation/capabilities/core/index.js';
import { createResourceService } from '../src/conversation/resources/index.js';
import { createStore } from '../src/conversation/store/index.js';
import { createWorkspaceRouter } from '../src/conversation/workspace-resources.js';
import { createModernResourceFixture, mockModernWorkspace } from './modern-test-utils.js';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==', 'base64');
const api = '/api/conversation/v1';
const books = ['港口志', '航线图', 'ModernLore', '正则词条'];
const modelUrl = 'http://127.0.0.1:9/v1';

function addAgentConnection(resources) {
    return resources.createResource({
        kind: 'connection',
        name: '合成写作连接',
        data: {
            provider: 'openai-compatible', executor: 'pi', type: 'chat', model: 'fake-agent', baseUrl: modelUrl,
            contextWindow: 8192, maxOutputTokens: 512, workingBudget: 7000,
        },
    });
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
    for (const { avatar, data } of fixture.characters) {
        const card = writeCard(pixel, JSON.stringify({ spec: 'chara_card_v2', data }));
        await writeFile(join(directories.characters, avatar), card);
    }
    for (const name of books) {
        const entry = { key: ['灯塔'], content: `${name}的灯塔`, position: 1, use_regex: name === '正则词条' };
        await writeFile(join(directories.worlds, `${name}.json`), JSON.stringify({ entries: { 0: entry } }));
    }
    await writeFile(join(root, 'settings.json'), JSON.stringify(fixture.settings));
    return directories;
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

// Only the conversation API hits the throwaway account. Nothing in this fixture installs
// a runtime, issues a model request, or reads the application's configured data root.
export const test = base.extend({
    writingOrigin: [async ({}, use, { project }) => {
        if (project.use.baseURL) return use(project.use.baseURL);
        const { serveModernAssets } = await import('./modern-writing-dev-fixture.js');
        await serveModernAssets(use);
    }, { scope: 'worker' }],
    baseURL: async ({ writingOrigin }, use) => use(writingOrigin),
    writing: async ({ page, baseURL }, use) => {
        const root = await mkdtemp(join(tmpdir(), 'modern-writing-'));
        let store, server;
        try {
            const fixture = createModernResourceFixture({
                worldbooks: books.map(name => ({ file_id: name, name: name === '航线图' ? '北海航线' : name })),
                settingsBundle: { world_names: books },
            });
            const directories = await prepareSources(root, fixture);
            store = createStore({ directory: join(root, 'conversation-v1') });
            const resources = createResourceService({ store });
            server = createWritingServer(directories, { store, resources, capabilities: getCapabilities });
            await once(server, 'listening');
            const origin = `http://127.0.0.1:${server.address().port}`;
            const appOrigin = new URL(baseURL).origin;
            const errors = [];
            const requests = { previews: [], creates: [], commands: [], opens: [] };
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
                const { pathname, search } = new URL(request.url());
                const path = pathname.slice(api.length);
                if (request.method() === 'GET' && /^\/conversations\/[^/]+$/.test(path)) requests.opens.push(path.split('/').pop());
                else if (request.method() === 'POST' && path === '/workspace/writing/preview') requests.previews.push(request.postDataJSON());
                else if (request.method() === 'POST' && path === '/workspace/writing/create') requests.creates.push(request.postDataJSON());
                else if (request.method() === 'POST' && /^\/conversations\/[^/]+\/commands$/.test(path)) requests.commands.push(request.postDataJSON());
                else if (request.method() !== 'GET' || !['/conversations', '/resources'].includes(path)) return route.fallback();
                const response = await route.fetch({ url: origin + pathname + search, maxRedirects: 0, timeout: 5000 });
                if (loseCreateResponse && path === '/workspace/writing/create' && response.ok()) {
                    loseCreateResponse = false;
                    return route.abort();
                }
                await route.fulfill({ response });
            });
            await use({
                store, requests,
                addAgentConnection: () => addAgentConnection(resources),
                configureWorkspaceModel: () => configureWorkspaceModel(root, fixture.settings),
                loseNextCreateResponse: () => { loseCreateResponse = true; },
            });
            expect(errors).toEqual([]);
            expect(Object.values(fixture.requests).flat()).toEqual([]);
        } finally {
            // Keep interception in place until the page stops issuing background reads.
            try {
                await page.close();
            } finally {
                if (server?.listening) await new Promise(resolve => server.close(resolve));
                store?.close();
                await rm(root, { recursive: true, force: true });
            }
        }
    },
});
