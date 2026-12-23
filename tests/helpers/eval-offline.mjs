import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startIsolatedServer } from './isolated-server.mjs';
import { startOpenAiStubServer } from './openai-stub-server.mjs';
import { S2, S3, S4 } from './wave-scenarios.mjs';
import { hard, semantic } from '../fixtures/wave1/fixture.mjs';
import { REVIEW_MISKNOWLEDGE_TARGET } from '../fixtures/rain-letter/fixture.mjs';

// Exercise fixture projection, clock, revision and scoring paths independently of live acceptance.
for (const scenario of [S2, S3, S4]) {
    test('offline harness ' + scenario.name, async t => {
        const stub = await startOpenAiStubServer({ defaultReply: '“雨声已经盖过了钟声。”他在门边轻声说道。' });
        t.after(() => stub.close());
        const server = await startIsolatedServer();
        t.after(() => server.close());
        Object.defineProperty(server, 'wire', { get: () => stub.requests.map(r => r.body) });
        if (scenario === S2) for (const n of [2, 1, 3, 2]) stub.enqueueMany([
            JSON.stringify({ next: '人物' + n, action: 'speak' }), '<正文>“我先说。”</正文><公开可见>有人开口了。</公开可见>',
        ]);
        if (scenario === S4) stub.enqueueMany(['旧底片在雨中静静等候。', JSON.stringify({ status: 'fail',
            issues: [{ quote: REVIEW_MISKNOWLEDGE_TARGET, evidence: '未知姓名', suggestion: '改为沈小姐' }] }), '{"status":"pass","issues":[]}']);
        const ids = [];
        await scenario(server, { baseUrl: stub.baseUrl, model: 'stub-gpt', apiKey: 'local-test' }, (id, passed, counts) => {
            assert.ok(passed, id + ' ' + JSON.stringify(counts));
            ids.push(id);
        });
        assert.deepEqual(ids.sort(), [...hard[scenario.name], ...semantic[scenario.name]].sort());
    });
}

test('live transport blocks a foreign local port and abort cleans the isolated root', async t => {
    const { createStack } = await import('./wave-stack.mjs');
    const fs = await import('node:fs/promises');
    const controller = new AbortController();
    const stub = await startOpenAiStubServer();
    t.after(() => stub.close());
    const server = await startIsolatedServer({ signal: controller.signal, observe() {}, env: { WAVE_MODELS: '["grok-4.7"]' } });
    t.after(() => server.close());
    const stack = await createStack(server, { baseUrl: stub.baseUrl, model: 'grok-4.7', apiKey: 'local-test' });
    const { turnId } = await stack.start('direct', '拒绝非批准端口');
    const failed = await stack.poll(turnId);
    assert.equal(failed.status, 'failed');
    assert.equal(stub.requests.length, 0);
    controller.abort();
    await server.close();
    await assert.rejects(fs.stat(server.tmpDir), { code: 'ENOENT' });
    assert.throws(() => process.kill(server.pid, 0), { code: 'ESRCH' });
});
