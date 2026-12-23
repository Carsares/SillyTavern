import test from 'node:test';
import assert from 'node:assert/strict';
import { createPiExecutor, createPiStreamBridge } from '../../../../src/conversation/executors/pi/index.js';

const connection = { provider: 'openai-compatible', executor: 'pi', type: 'chat', model: 'fake', baseUrl: 'http://unit.invalid/v1',
    contextWindow: 8192, workingBudget: 6000, maxOutputTokens: 512, maxRetries: 2 };
const requestPlan = { type: 'auxiliary', messages: [{ role: 'user', content: '正文' }] };
const run = (options, onEvent, signal) => createPiExecutor(options).runTurn({ connection, requestPlan, onEvent, signal });
const gateway = (status, message, code, retry = '0') => Response.json({ error: { message, code } }, { status, headers: { 'Retry-After': retry } });

test('429/502 仅首包前重试，真实阶段、重试头与次数一致', async () => {
    const stages = [];
    let calls = 0;
    const result = await run({
        fetch: async () => {
            calls++;
            if (calls <= 2) return gateway(calls === 1 ? 429 : 502, 'gateway', 'busy');
            const chunk = { id: 'x', model: 'fake', choices: [{ index: 0, delta: { content: '成稿' }, finish_reason: 'stop' }] };
            return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
        },
    }, event => { if (event.type === 'turn.stage') stages.push(event); });
    assert.equal(calls, 3);
    assert.equal(result.content, '成稿');
    assert.deepEqual(stages.map(item => item.stage), ['connecting', 'waiting_retry', 'connecting', 'waiting_retry', 'connecting', 'writing', 'finalizing']);
    assert.deepEqual(stages.map(item => item.attempt), [1, 1, 2, 2, 3, 3, 3]);
    assert.deepEqual(stages.filter(item => item.stage === 'waiting_retry').map(item => [item.status, item.retryDelayMs]), [[429, 0], [502, 0]]);
    assert.ok(stages.every(item => item.maxAttempts === 3));
});

test('网关 502 中的鉴权错误不重试', async () => {
    for (const [message, code] of [['Unauthorized'], ['gateway', 'invalid_api_key'], ['auth failed']]) {
        let calls = 0;
        await assert.rejects(run({ fetch: async () => { calls++; return gateway(502, message, code); } }), { code: 'provider-auth-error' });
        assert.equal(calls, 1);
    }
});

test('收到推理后即使网关断流也不重试', async () => {
    let calls = 0;
    const stages = [];
    const streamFn = createPiStreamBridge({ async generate({ onEvent, fetch }) {
        calls++;
        await onEvent({ type: 'reasoning.delta', text: '内文' });
        await fetch(connection.baseUrl);
        throw new Error('gateway');
    } });
    await assert.rejects(run({ streamFn, fetch: async () => gateway(502, 'gateway') }, event => {
        if (event.type === 'turn.stage') stages.push(event.stage);
    }), { code: 'provider-gateway-error' });
    assert.deepEqual(stages, ['connecting', 'reasoning']);
    assert.equal(calls, 1);
});

test('退避取消截断 Retry-After，首包前取消中止网络', { timeout: 3000 }, async () => {
    for (const wait of [true, false]) {
        const controller = new AbortController();
        let calls = 0;
        let delay;
        let aborted = false;
        const result = run({ fetch: request => {
            calls++;
            if (wait) return gateway(429, 'busy', 'limit', '9999');
            return new Promise((resolve, reject) => {
                request.signal.addEventListener('abort', () => { aborted = true; reject(request.signal.reason); }, { once: true });
                setImmediate(() => controller.abort());
            });
        } }, event => {
            if (event.stage === 'waiting_retry') {
                delay = event.retryDelayMs;
                setImmediate(() => controller.abort());
            }
        }, controller.signal);
        await assert.rejects(result, { code: 'aborted' });
        assert.equal(calls, 1);
        if (wait) assert.equal(delay, 10000);
        else assert.equal(aborted, true);
    }
});
