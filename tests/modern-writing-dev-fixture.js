// Standalone dev run: playwright test -c modern-writing-dev-fixture.js
// The regular Modern suite supplies its own baseURL and never starts this static server.
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { defineConfig } from '@playwright/test';
import express from 'express';
import webpack from 'webpack';

export default defineConfig({
    testMatch: /modern-writing(?:-review|-research)?\.e2e\.js$/,
    workers: 1,
    retries: 0,
    globalTimeout: 180000,
    outputDir: join(tmpdir(), `modern-writing-results-${process.pid}`),
    use: {
        headless: true,
        launchOptions: { executablePath: '/usr/bin/google-chrome-stable' },
        actionTimeout: 5000,
        navigationTimeout: 10000,
    },
});

// Only public UI assets are served. Build the same browser entry as the host in a throwaway
// directory, without starting server.js, accessing account data or using its Webpack cache.
export async function serveModernAssets(use) {
    const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
    const output = await mkdtemp(join(tmpdir(), 'modern-writing-assets-'));
    let server;
    try {
        const compiler = webpack({
            mode: 'production', entry: join(publicDir, 'lib.js'), cache: false, devtool: false,
            experiments: { outputModule: true }, optimization: { minimize: false }, parallelism: 3,
            output: { path: output, filename: 'lib.js', libraryTarget: 'module' },
        });
        try {
            const stats = await promisify(compiler.run.bind(compiler))();
            if (stats.hasErrors()) throw new Error(stats.toString({ all: false, errors: true }));
        } finally {
            await promisify(compiler.close.bind(compiler))();
        }
        const app = express();
        app.get('/lib.js', (req, res) => res.sendFile(join(output, 'lib.js')));
        for (const folder of ['modern', 'shared', 'css', 'webfonts']) {
            app.use(`/${folder}`, express.static(join(publicDir, folder)));
        }
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        await use(`http://127.0.0.1:${server.address().port}`);
    } finally {
        if (server?.listening) await new Promise(resolve => server.close(resolve));
        await rm(output, { recursive: true, force: true });
    }
}
