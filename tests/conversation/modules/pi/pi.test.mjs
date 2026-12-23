import test from 'node:test';
import assert from 'node:assert/strict';
import { createPiExecutor, getCapabilities } from '../../../../src/conversation/executors/pi/index.js';
import { toPiMessages } from '../../../../src/conversation/executors/pi/messages.js';
import { createPrimaryModel } from '../../../../src/conversation/providers/primary/index.js';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';

const connection = { provider: 'openai-compatible', executor: 'pi', baseUrl: 'http://unit.invalid/v1', model: 'test-model', contextWindow: 32000, inputLimit: 24000, outputLimit: 2000, maxOutputTokens: 1000, workingBudget: 20000, apiKey: 'test-secret-key', headers: { 'x-custom-token': 'test-secret-header' } };
const plan = { messages: [{ role: 'system', content: 'Initial instruction' }, { role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' }, { role: 'system', content: 'Updated instruction' }, { role: 'user', content: 'Current question' }] };
const run = (executor, options = {}) => executor.runTurn({ connection, requestPlan: plan, ...options });
function response(delta, finish = 'stop', usage = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 }) {
    const data = [{ id: 'resp-test', model: 'test-model', choices: [{ index: 0, delta, finish_reason: null }] }, { id: 'resp-test', model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }];
    return new Response(data.map(d => `data: ${JSON.stringify(d)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}
const toolCall = { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"hello"}' } }] };
const tool = { name: 'lookup', description: 'Lookup text', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false }, execute: async () => 'tool result' };

test('capabilities reject unknown combinations and invalid budgets synchronously', () => {
    assert.equal(getCapabilities(connection).supported, true);
    for (const change of [{ provider: 'unknown' }, { executor: 'codex' }, { workingBudget: Infinity }, { maxOutputTokens: 40000 }, { reasoning: 'high' }, { baseUrl: 'https://user:password@example.com' }, { type: 'text' }]) assert.equal(getCapabilities({ ...connection, ...change }).supported, false);
});

test('real SDK + fake fetch preserve roles, await events and capture only redacted requests', async () => {
    const requests = [], traces = [], order = [];
    let persisting = false;
    const executor = createPiExecutor({
        onRequest: async trace => { traces.push(trace); await new Promise(r => setImmediate(r)); order.push('capture'); },
        fetch: async request => { assert.equal(order.at(-1), 'capture'); requests.push(await request.json()); return response({ content: 'Hello' }); },
    });
    const result = await run(executor, {
        beforeRequest: async context => { assert.equal(context.requestIndex, 1); assert.ok(context.messages.some(m => m.role === 'system')); await new Promise(r => setImmediate(r)); order.push('budget'); },
        onEvent: async event => { assert.equal(persisting, false); persisting = true; await new Promise(r => setImmediate(r)); order.push(event.type); persisting = false; },
    });
    assert.equal(result.content, 'Hello');
    assert.equal(result.usage.inputTokens, 11);
    assert.equal(result.usage.complete, true);
    assert.equal(result.usage.cost, null);
    assert.deepEqual(requests[0].messages.map(m => m.role), ['system', 'user', 'assistant', 'system', 'user']);
    assert.equal(requests[0].max_tokens ?? requests[0].max_completion_tokens, 1000);
    assert.ok(order.indexOf('budget') < order.indexOf('capture'));
    assert.ok(!JSON.stringify(traces).includes('test-secret'));
    assert.deepEqual(order.slice(-3), ['text.delta', 'usage.updated', 'turn.stage']);
});

test('real SDK executes tools then rechecks budget with tool results before the next request', async () => {
    const contexts = [], events = [], bodies = [];
    let executions = 0;
    const executor = createPiExecutor({ fetch: async request => { bodies.push(await request.json()); return bodies.length === 1 ? response(toolCall, 'tool_calls') : response({ content: 'Done' }); } });
    const result = await run(executor, { tools: [{ ...tool, execute: async (id, args, signal) => { executions++; assert.equal(id, 'call-1'); assert.deepEqual(args, { query: 'hello' }); assert.equal(signal.aborted, false); return 'tool result'; } }], beforeRequest: async c => contexts.push(c), onEvent: async e => { await new Promise(r => setImmediate(r)); events.push(e); } });
    assert.equal(executions, 1); assert.equal(contexts.length, 2);
    assert.ok(contexts[1].messages.some(m => m.role === 'toolResult'));
    assert.ok(bodies[1].messages.some(m => m.role === 'tool'));
    assert.equal(result.content, 'Done'); assert.equal(result.usage.inputTokens, 22);
    assert.equal(events.filter(e => e.type === 'tool.call').length, 1);
    assert.deepEqual(events.filter(e => e.type === 'turn.stage').map(e => e.stage),
        ['connecting', 'tool_running', 'connecting', 'writing', 'finalizing']);
    assert.ok(events.findIndex(e => e.type === 'tool.result') < events.findIndex(e => e.type === 'text.delta'));
});

test('beforeRequest failure after a tool blocks the second model call', async () => {
    let network = 0, budget = 0;
    const executor = createPiExecutor({ fetch: async () => { network++; return response(toolCall, 'tool_calls'); } });
    await assert.rejects(run(executor, { tools: [tool], beforeRequest: () => { if (++budget === 2) throw new Error('deny'); } }), { code: 'before-request-failed' });
    assert.equal(network, 1);
});

test('budget and aborted input block all provider I/O', async () => {
    let network = 0;
    const executor = createPiExecutor({ fetch: async () => { network++; return response({ content: 'unexpected' }); } });
    await assert.rejects(run(executor, { connection: { ...connection, workingBudget: 20 } }), { code: 'budget-blocked' });
    await assert.rejects(run(executor, { signal: AbortSignal.abort() }), { code: 'aborted' });
    assert.equal(network, 0);
});

test('failed asynchronous persistence stops tool execution and further model calls', async () => {
    let network = 0, executions = 0;
    const executor = createPiExecutor({ fetch: async () => { network++; return response(toolCall, 'tool_calls'); } });
    await assert.rejects(run(executor, { tools: [{ ...tool, execute: async () => { executions++; } }], onEvent: async e => { if (e.type === 'tool.call') throw new Error('disk failed'); } }), { code: 'event-persistence-failed' });
    assert.equal(network, 1); assert.equal(executions, 0);
});

test('tool round and result limits stop SDK continuation', async () => {
    let network = 0;
    const executor = createPiExecutor({ fetch: async () => { network++; return response(toolCall, 'tool_calls'); } });
    await assert.rejects(run(executor, { tools: [tool], limits: { rounds: 1 } }), { code: 'tool-limit' });
    assert.equal(network, 2);
    network = 0;
    await assert.rejects(run(executor, { tools: [tool], limits: { resultBytes: 2 } }), { code: 'tool-result-limit' });
    assert.equal(network, 1);
});

test('tool history maps IDs and rejects unsupported media/roles without flattening', () => {
    const model = createPrimaryModel(connection);
    const messages = toPiMessages([{ role: 'assistant', content: [{ type: 'toolCall', id: 'x', name: 'lookup', arguments: {} }] }, { role: 'tool', toolCallId: 'x', content: 'old result' }], model);
    assert.equal(messages[1].role, 'toolResult'); assert.equal(messages[1].toolName, 'lookup');
    for (const message of [{ role: 'developer', content: 'bad' }, { role: 'user', content: [{ type: 'image', data: 'x' }] }, { role: 'tool', content: 'orphan' }]) assert.throws(() => toPiMessages([message], model));
});

test('stream/model injection still uses SDK scheduling; absent raw usage stays unknown', async () => {
    const model = createPrimaryModel(connection);
    const executor = createPiExecutor({ model, streamFn: () => {
        const stream = new AssistantMessageEventStream();
        const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{ type: 'text', text: 'Injected' }], usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 0 };
        stream.push({ type: 'start', partial: message }); stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Injected', partial: message }); stream.push({ type: 'done', reason: 'stop', message }); return stream;
    } });
    const result = await run(executor);
    assert.equal(result.content, 'Injected'); assert.equal(result.usage.complete, false);
});

test('abort after persisted delta terminates without further events', async () => {
    const controller = new AbortController();
    const events = [];
    const executor = createPiExecutor({ fetch: async () => response({ content: 'Partial' }) });
    await assert.rejects(run(executor, { signal: controller.signal, onEvent: async event => { events.push(event.type); if (event.type === 'text.delta') controller.abort(); } }), { code: 'aborted' });
    assert.deepEqual(events, ['turn.stage', 'turn.stage', 'text.delta']);
});

test('abort during a tool reaches the execute wrapper and prevents continuation', async () => {
    const controller = new AbortController();
    let network = 0, aborted = false;
    const executor = createPiExecutor({ fetch: async () => { network++; return response(toolCall, 'tool_calls'); } });
    const execute = async (_id, _args, signal) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
        controller.abort();
    });
    await assert.rejects(run(executor, { signal: controller.signal, tools: [{ ...tool, execute }] }), { code: 'aborted' });
    assert.equal(aborted, true); assert.equal(network, 1);
});

test('tool timeout is bounded and does not repeat an uncertain side effect', async () => {
    let network = 0, executions = 0;
    const executor = createPiExecutor({ fetch: async () => { network++; return response(toolCall, 'tool_calls'); } });
    await assert.rejects(run(executor, { tools: [{ ...tool, execute: () => { executions++; return new Promise(() => {}); } }], limits: { timeoutMs: 10 } }), { code: 'tool-timeout' });
    assert.equal(executions, 1); assert.equal(network, 1);
});

test('request capture failure prevents sending and does not leak thrown credentials', async () => {
    let network = 0;
    const executor = createPiExecutor({ onRequest: async () => { throw new Error(connection.apiKey); }, fetch: async () => { network++; return response({ content: 'bad' }); } });
    await assert.rejects(run(executor), { code: 'request-capture-failed' });
    assert.equal(network, 0);
});

test('malformed tool arguments never execute, provider errors are sanitized, retries stay off', async () => {
    let executions = 0, network = 0;
    const executor = createPiExecutor({ fetch: async () => {
        network++;
        if (network === 1) return response({ tool_calls: [{ index: 0, id: 'bad', type: 'function', function: { name: 'lookup', arguments: '{"unexpected":123}' } }] }, 'tool_calls');
        return new Response(JSON.stringify({ error: { message: connection.apiKey } }), { status: 500, headers: { 'content-type': 'application/json' } });
    } });
    await assert.rejects(run(executor, { tools: [{ ...tool, execute: async () => { executions++; } }] }), error => {
        assert.equal(error.code, 'provider-http-error');
        assert.deepEqual(error.details, { status: 500, retryable: false, category: 'http' });
        assert.ok(!error.message.includes(connection.apiKey));
        return true;
    });
    assert.equal(executions, 0); assert.equal(network, 2);
});

test('sampling cannot replace messages, token bounds or credentials', async () => {
    for (const key of ['messages', 'tools', 'max_tokens', 'apiKey', 'stream']) {
        await assert.rejects(run(createPiExecutor(), { connection: { ...connection, parameters: { [key]: 1 } } }), { code: 'unsupported-parameters' });
    }
});


test('native alias preserves capability identity and uses the same SDK executor', async () => {
    const nativeConnection = { ...connection, executor: 'native' };
    const caps = getCapabilities(nativeConnection);
    assert.equal(caps.supported, true);
    assert.equal(caps.executor, 'native');
    let actual;
    const result = await run(createPiExecutor({ fetch: async () => response({ content: 'Native' }) }), {
        connection: nativeConnection,
        beforeRequest: context => { actual = context.messages; },
    });
    assert.equal(result.content, 'Native');
    assert.deepEqual(actual.map(message => message.role), plan.messages.map(message => message.role));
    assert.deepEqual(actual.map(message => message.content.map(part => part.text).join('')), plan.messages.map(message => message.content));
});

test('verified image costs enable inline image conversion and model vision', async () => {
    const c = { ...connection, capabilities: { verified: true, media: ['text', 'image'], mediaTokenCost: { image: 100 } } };
    assert.equal(getCapabilities(c).supported, true);
    for (const profile of [{ media: ['text', 'image'], mediaTokenCost: { image: 100 } }, { verified: true, media: ['text', 'image'] }, { verified: true, media: ['text', 'image'], mediaTokenCost: { image: Infinity } }]) assert.equal(getCapabilities({ ...connection, capabilities: profile }).supported, false);
    let body, actual;
    const result = await run(createPiExecutor({ fetch: async request => { body = await request.json(); return response({ content: 'Picture' }); } }), {
        connection: c, requestPlan: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] }] },
        beforeRequest: context => { actual = context; },
    });
    assert.equal(result.content, 'Picture');
    assert.equal(body.messages[0].content[1].image_url.url, 'data:image/png;base64,aGVsbG8=');
    assert.equal(actual.messages[0].content[1].data, 'aGVsbG8=');
    assert.equal(actual.mediaTokenCost.image, 100);
    assert.equal(actual.mediaTokenCostVerified, true);
});

test('reasoning is forwarded only for verified explicitly supported effort levels', async () => {
    const c = { ...connection, reasoningEnabled: true, effort: 'low', capabilities: { verified: true, reasoningEnabled: true, reasoningEfforts: ['low', 'high'] } };
    assert.equal(getCapabilities(c).supported, true);
    assert.equal(getCapabilities({ ...c, effort: 'max' }).supported, false);
    assert.equal(getCapabilities({ ...c, capabilities: { ...c.capabilities, verified: false } }).supported, false);
    let body;
    await run(createPiExecutor({ fetch: async request => { body = await request.json(); return response({ content: 'Reasoned' }); } }), { connection: c });
    assert.equal(body.reasoning_effort, 'low');
});

test('provider-owned capability and model factories accept custom native/text APIs', async () => {
    const { createPiStreamBridge } = await import('../../../../src/conversation/executors/pi/index.js');
    const c = { ...connection, provider: 'custom-text', executor: 'native', type: 'text' };
    const capabilityResolver = value => ({ ...getCapabilities(connection), provider: value.provider, executor: value.executor, types: ['send'], tools: false });
    let input;
    const executor = createPiExecutor({ capabilityResolver, modelFactory: value => ({ ...createPrimaryModel(value), api: 'native-text' }), streamFn: createPiStreamBridge({ generate: async request => { input = request; return { content: 'Native text', usage: { inputTokens: 8, outputTokens: 2 }, finishReason: 'stop' }; } }) });
    const result = await run(executor, { connection: c });
    assert.equal(result.content, 'Native text');
    assert.equal(result.usage.complete, true);
    assert.equal(input.model.api, 'native-text');
    assert.deepEqual(input.messages.map(m => m.role), plan.messages.map(m => m.role));
    await assert.rejects(run(executor, { connection: c, tools: [tool] }), { code: 'unsupported-tools' });
});

test('generate bridge preserves signed provider replay and SDK tools without duplicate deltas', async () => {
    const { createPiStreamBridge } = await import('../../../../src/conversation/executors/pi/index.js');
    let calls = 0, executions = 0;
    const streamFn = createPiStreamBridge({ generate: async input => {
        if (++calls === 1) return { content: '', reasoning: 'thought', toolCalls: [{ id: 'bridge-call', name: 'lookup', args: { query: 'hello' }, thoughtSignature: 'signed' }], providerContent: [{ type: 'thinking', signature: 'signed', thinking: 'thought' }], usage: { inputTokens: 3, outputTokens: 1 }, finishReason: 'toolUse' };
        const assistant = input.messages.find(m => m.toolCalls?.length);
        assert.equal(assistant.toolCalls[0].thoughtSignature, 'signed');
        assert.equal(assistant.providerContent[0].signature, 'signed');
        assert.equal(input.messages.at(-1).role, 'tool');
        await input.onEvent({ type: 'text.delta', text: 'Final' });
        return { content: 'Final', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' };
    } });
    const events = [];
    const result = await run(createPiExecutor({ streamFn }), { tools: [{ ...tool, execute: async () => { executions++; return 'ok'; } }], onEvent: async event => { await new Promise(r => setImmediate(r)); events.push(event); } });
    assert.equal(calls, 2); assert.equal(executions, 1);
    assert.equal(result.content, 'Final'); assert.equal(result.reasoning, 'thought');
    assert.equal(events.filter(e => e.type === 'text.delta').length, 1);
    assert.equal(result.usage.inputTokens, 8);
});

test('generate bridge abort closes SDK stream even if provider ignores signal', async () => {
    const { createPiStreamBridge } = await import('../../../../src/conversation/executors/pi/index.js');
    const controller = new AbortController();
    const streamFn = createPiStreamBridge({ generate: async () => { controller.abort(); return new Promise(() => {}); } });
    await assert.rejects(run(createPiExecutor({ streamFn }), { signal: controller.signal }), { code: 'aborted' });
});

test('bridge rejects duplicate tool calls before any side effect', async () => {
    const { createPiStreamBridge } = await import('../../../../src/conversation/executors/pi/index.js');
    let executed = 0;
    const call = { id: 'duplicate', name: 'lookup', args: { query: 'hello' } };
    const streamFn = createPiStreamBridge({ generate: async () => ({ content: '', toolCalls: [call, call], finishReason: 'toolUse' }) });
    await assert.rejects(run(createPiExecutor({ streamFn }), { tools: [{ ...tool, execute: async () => { executed++; } }] }), { code: 'provider-error' });
    assert.equal(executed, 0);
});

test('parent five-option injection accepts resolver endpoint and provider unknown usage', async () => {
    const c = { ...connection, provider: 'provider-owned', executor: 'native', baseUrl: undefined };
    const model = { ...createPrimaryModel(connection), api: 'provider-owned-api' };
    const executor = createPiExecutor({
        onRequest: () => {}, fetch: () => { throw new Error('No network'); }, model,
        capabilityResolver: () => ({ ...getCapabilities(connection), baseUrl: connection.baseUrl, provider: c.provider }),
        streamFn: () => {
            const stream = new AssistantMessageEventStream();
            const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{ type: 'text', text: 'unknown usage' }], usage: { input: NaN, output: NaN, cacheRead: 0, cacheWrite: 0, totalTokens: NaN, cost: { total: NaN } }, stopReason: 'stop', timestamp: 0 };
            stream.push({ type: 'start', partial: message });
            stream.push({ type: 'text_delta', contentIndex: 0, delta: 'unknown usage', partial: message });
            stream.push({ type: 'done', reason: 'stop', message });
            return stream;
        },
    });
    const result = await run(executor, { connection: c });
    assert.equal(result.content, 'unknown usage');
    assert.equal(result.usage.inputTokens, null);
    assert.equal(result.usage.totalTokens, null);
    assert.equal(result.usage.requests[0].normalized.input, null);
    assert.equal(result.usage.complete, false);
});

test('verified extended media survives real SDK context and uses per-type costs', async () => {
    const { createPiStreamBridge } = await import('../../../../src/conversation/executors/pi/index.js');
    const { validateCapabilities } = await import('../../../../src/conversation/capabilities/core/index.js');
    const { estimatePiContext } = await import('../../../../src/conversation/providers/core/index.js');
    const media = [{ type: 'audio', mimeType: 'audio/wav', data: 'YQ==' }, { type: 'video', mimeType: 'video/mp4', data: 'Yg==' }, { type: 'document', mimeType: 'application/pdf', data: 'Yw==', name: 'source.pdf' }];
    const capabilities = { ...getCapabilities(connection), media: ['text', 'audio', 'video', 'document'], verified: true, mediaTokenCost: { audio: 100, video: 200, document: 300 } };
    assert.equal(validateCapabilities(connection, capabilities).supported, true);
    assert.equal(validateCapabilities(connection, { ...capabilities, mediaTokenCost: { audio: 100, video: 200 } }).supported, false);
    let actual;
    const executor = createPiExecutor({ capabilityResolver: () => capabilities, streamFn: createPiStreamBridge({ generate: async input => {
        assert.deepEqual(input.messages[0].content, media);
        return { content: 'Read media', finishReason: 'stop' };
    } }) });
    const result = await run(executor, { requestPlan: { messages: [{ role: 'user', content: media }] }, beforeRequest: context => { actual = context; } });
    assert.equal(result.content, 'Read media');
    assert.equal(actual.estimatedTokens, estimatePiContext(actual.messages, capabilities));
    assert.ok(actual.estimatedTokens >= 600 && actual.estimatedTokens < 1200);
    await assert.rejects(run(createPiExecutor({ capabilityResolver: () => capabilities }), { requestPlan: { messages: [{ role: 'user', content: media }] } }), { code: 'unsupported-media' });
    const invalid = structuredClone(media); invalid[0].mimeType = 'application/pdf';
    await assert.rejects(run(executor, { requestPlan: { messages: [{ role: 'user', content: invalid }] } }), { code: 'unsupported-media' });
});

test('native reasoning controls survive real SDK loop without entering SDK thinking levels', async () => {
    const { getChatCapabilities } = await import('../../../../src/conversation/capabilities/chat/index.js');
    const { validateCapabilities } = await import('../../../../src/conversation/capabilities/core/index.js');
    const { createProviderStream, createProviderModel } = await import('../../../../src/conversation/providers/chat/bridge.js');
    const cases = [
        { provider: 'anthropic', reasoning: 'budget', expected: { type: 'enabled', budget_tokens: 2048 } },
        { provider: 'anthropic', reasoning: 'adaptive', expected: { type: 'adaptive' } },
        { provider: 'google', reasoning: 'budget', expected: { thinkingBudget: 2048, includeThoughts: true } },
        { provider: 'cohere', reasoning: 'on', expected: { type: 'enabled' } },
        { provider: 'cohere', reasoning: 'budget', expected: { type: 'enabled', token_budget: 2048 } },
    ];
    for (const entry of cases) {
        const c = { ...connection, executor: 'native', provider: entry.provider, reasoning: entry.reasoning, reasoningBudget: 2048,
            maxOutputTokens: 4096, outputLimit: 4096, stream: false, capabilities: { verified: true, reasoningEnabled: true, reasoningEfforts: [entry.reasoning] } };
        assert.equal(validateCapabilities(c, getChatCapabilities(c)).supported, true);
        let body, sdkReasoning = 'not-called';
        const native = createProviderStream(c);
        const result = await run(createPiExecutor({ capabilityResolver: getChatCapabilities, model: createProviderModel(c),
            streamFn: (model, context, options) => { sdkReasoning = options.reasoning; return native(model, context, options); },
            fetch: async request => {
                body = await request.json();
                if (entry.provider === 'anthropic') return Response.json({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 1 } });
                if (entry.provider === 'google') return Response.json({ candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 } });
                return Response.json({ message: { content: [{ type: 'text', text: 'done' }] }, finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 4, output_tokens: 1 } } });
            },
        }), { connection: c, requestPlan: { messages: [{ role: 'user', content: 'hello' }] } });
        assert.equal(result.content, 'done');
        assert.equal(sdkReasoning, undefined);
        assert.deepEqual(entry.provider === 'google' ? body.generationConfig.thinkingConfig : body.thinking, entry.expected);
        assert.equal(body.reasoning_effort, undefined);
        assert.equal(c.reasoning, entry.reasoning);
    }
});

test('native reasoning retains verified model and protocol boundaries', async () => {
    const { getChatCapabilities } = await import('../../../../src/conversation/capabilities/chat/index.js');
    const { validateCapabilities } = await import('../../../../src/conversation/capabilities/core/index.js');
    const c = { ...connection, provider: 'anthropic', reasoning: 'adaptive', capabilities: { verified: true, reasoningEnabled: true } };
    assert.equal(validateCapabilities(c, getChatCapabilities(c)).supported, true);
    for (const changed of [
        { ...c, capabilities: { verified: false, reasoningEnabled: true } },
        { ...c, capabilities: { verified: true, reasoningEnabled: false } },
        { ...c, capabilities: { verified: true, reasoningEnabled: true, reasoningEfforts: ['budget'] } },
        { ...c, reasoning: 'unknown' },
    ]) assert.equal(validateCapabilities(changed, getChatCapabilities(changed)).supported, false);
    await assert.rejects(run(createPiExecutor({ capabilityResolver: getChatCapabilities }), { connection: c }), { code: 'unsupported-reasoning' });
    assert.equal(getCapabilities({ ...connection, reasoning: 'budget', capabilities: { verified: true, reasoningEnabled: true, reasoningEfforts: ['budget'] } }).supported, false);
});

test('providerParts is authoritative and budgeted once in declared order', async () => {
    const { estimatePiContext } = await import('../../../../src/conversation/providers/core/index.js');
    const parts = [{ type: 'text', text: 'before' }, { type: 'audio', mimeType: 'audio/wav', data: 'YQ==' }, { type: 'text', text: 'after' }];
    const caps = { ...getCapabilities(connection), media: ['text', 'audio'], verified: true, mediaTokenCost: { audio: 200 } };
    const converted = toPiMessages([{ role: 'user', content: 'stale', providerParts: parts, media: [{ type: 'image', data: 'ignored' }] }], createPrimaryModel(connection), caps);
    assert.deepEqual(converted[0].providerParts, parts);
    assert.deepEqual(converted[0].content, [parts[0], parts[2]]);
    assert.equal(estimatePiContext(converted, caps), estimatePiContext([{ ...converted[0], content: parts, providerParts: undefined }], caps));
});

test('final providerUsage is retained when the stream has no usage event', async () => {
    const reported = { inputTokens: 8, outputTokens: 2, totalTokens: 10, cacheReadIncludedInInput: true, reasoningIncludedInOutput: true, raw: { vendor_count: 10 } };
    const streamFn = (model) => {
        const stream = new AssistantMessageEventStream();
        stream.push({ type: 'done', reason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, provider: model.provider, model: model.id, timestamp: 0, stopReason: 'stop',
            usage: { input: 8, output: 2, totalTokens: 10 }, providerUsage: reported } });
        return stream;
    };
    const result = await run(createPiExecutor({ streamFn }));
    assert.deepEqual(result.usage.requests[0].raw, reported);
    assert.equal(result.usage.totalTokens, 10);
});

test('KoboldCpp and Ollama media pass frozen template and actual native codecs', async () => {
    const { getTextCapabilities } = await import('../../../../src/conversation/capabilities/text/index.js');
    const { createProviderStream, createProviderModel } = await import('../../../../src/conversation/providers/chat/bridge.js');
    const { frozenTextPrompt } = await import('../../../../src/conversation/composition/helpers.js');
    for (const provider of ['koboldcpp', 'ollama']) {
        const c = { ...connection, provider, executor: 'native', type: 'text', stream: false,
            capabilities: { verified: true, mediaTokenCost: { image: 100, audio: 200 } } };
        const media = [{ type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }, ...(provider === 'koboldcpp' ? [{ type: 'audio', mimeType: 'audio/wav', data: 'YQ==' }] : [])];
        const requestPlan = { mode: 'text', prompt: '<user>describe</user>', messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, ...media] }] };
        const renderPrompt = frozenTextPrompt(requestPlan);
        const tampered = structuredClone(requestPlan.messages); tampered[0].content[1].data = 'YmFk';
        assert.throws(() => renderPrompt({ messages: tampered, tools: [] }), { code: 'text-context-changed' });
        let body;
        const result = await run(createPiExecutor({ capabilityResolver: getTextCapabilities, model: createProviderModel(c), streamFn: createProviderStream(c, { renderPrompt }), fetch: async request => {
            body = await request.json();
            return Response.json(provider === 'ollama' ? { response: 'done', done: true } : { results: [{ text: 'done' }] });
        } }), { connection: c, requestPlan });
        assert.equal(result.content, 'done'); assert.equal(body.prompt, requestPlan.prompt);
        assert.deepEqual(body.images, ['aGVsbG8=']);
        if (provider === 'koboldcpp') assert.deepEqual(body.audio, ['YQ==']);
    }
});

test('negative guidance context blocks before network even with beforeRequest injected', async () => {
    let sent = 0;
    await assert.rejects(run(createPiExecutor({ streamFn: () => { sent++; throw new Error('must not stream'); } }), {
        connection: { ...connection, workingBudget: 200, parameters: { negative_prompt: 'n'.repeat(300) } }, beforeRequest() {},
    }), { code: 'budget-blocked' });
    assert.equal(sent, 0);
});

test('final negative payload and compiled text overhead respect the frozen budget', async () => {
    const { createPiStreamBridge } = await import('../../../../src/conversation/executors/pi/index.js');
    let sent = 0;
    const streamFn = createPiStreamBridge({ generate: async input => {
        await input.onPayload({ negative_prompt: 'n'.repeat(800) });
        sent++;
        return { content: 'must not send' };
    } });
    await assert.rejects(run(createPiExecutor({ streamFn }), { requestPlan: { ...plan, budget: { workingBudget: 700 } }, beforeRequest() {} }), { code: 'budget-blocked' });
    assert.equal(sent, 0);
});

test('real SDK cached usage is normalized to inclusive input before persistence', async () => {
    const raw = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 8 } };
    let event;
    const result = await run(createPiExecutor({ fetch: async () => response({ content: 'done' }, 'stop', raw) }), { onEvent: value => { if (value.type === 'usage.updated') event = value; } });
    assert.equal(result.usage.inputTokens, 100); assert.equal(result.usage.outputTokens, 20); assert.equal(result.usage.totalTokens, 120);
    assert.equal(result.usage.inputTokensIncludesCache, true); assert.equal(result.usage.outputTokensIncludesReasoning, true);
    assert.equal(result.usage.requests[0].complete, true); assert.equal(result.usage.requests[0].usageComplete, true);
    assert.deepEqual(result.usage.requests[0].raw, raw);
    assert.deepEqual(event.usage, result.usage);
});

test('unknown tool outcomes and failed outcome persistence stop the real PI loop', async () => {
    for (const code of ['tool-result-unknown', 'tool-persistence-failed']) {
        let network = 0, executions = 0;
        const events = [];
        const executor = createPiExecutor({ fetch: async () => { network++; return response(toolCall, 'tool_calls'); } });
        await assert.rejects(run(executor, {
            tools: [{ ...tool, execute: async () => { executions++; throw Object.assign(new Error('secret upstream detail'), { code }); } }],
            onEvent: event => events.push(event),
        }), error => error.code === code && !error.message.includes('secret'));
        assert.equal(network, 1); assert.equal(executions, 1);
        assert.equal(events.filter(event => event.type === 'tool.result').length, 0);
    }
});

test('real PI loop emits provider costUsd from captured usage without estimating unknown prices', async () => {
    const raw = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14, costUsd: 0.015 };
    const result = await run(createPiExecutor({ fetch: async () => response({ content: 'done' }, 'stop', raw) }));
    assert.equal(result.usage.costUsd, 0.015); assert.equal(result.usage.costEstimated, false);
    const unknown = await run(createPiExecutor({ fetch: async () => response({ content: 'done' }) }));
    assert.equal(unknown.usage.costUsd, null);
});

test('explicit SDK estimated pricing reaches final usage without claiming an actual charge', async () => {
    const model = { ...createPrimaryModel(connection), costSource: 'sdk-estimated', cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 } };
    const result = await run(createPiExecutor({ model, fetch: async () => response({ content: 'done' }) }));
    assert.ok(Math.abs(result.usage.costUsd - 0.000017) < 1e-12);
    assert.equal(result.usage.costSource, 'sdk-estimated'); assert.equal(result.usage.costEstimated, true);
});

test('primary sampling follows the provider chat profile and unsupported keys never reach the wire', async () => {
    const { samplingParameters } = await import('../../../../src/conversation/providers/primary/index.js');
    let body;
    const openai = { ...connection, provider: 'openai', parameters: { temperature: 0.5, top_p: 0.9, seed: 7, stop: ['END'] } };
    await run(createPiExecutor({ fetch: async request => { body = await request.json(); return response({ content: 'ok' }); } }), { connection: openai });
    assert.deepEqual([body.temperature, body.top_p, body.seed, body.stop], [0.5, 0.9, 7, ['END']]);
    for (const [key, value] of [['top_k', 0], ['min_p', 0], ['repetition_penalty', 1]]) {
        let sent = 0;
        await assert.rejects(run(createPiExecutor({ fetch: async () => { sent++; return response({ content: 'x' }); } }), { connection: { ...openai, parameters: { [key]: value } } }), { code: 'unsupported-parameters' });
        assert.equal(sent, 0);
    }
    assert.deepEqual(samplingParameters({ top_k: 40 }, 'anthropic'), { top_k: 40 });
    assert.throws(() => samplingParameters({ temperature: 1 }, 'unknown'), { code: 'unsupported-parameters' });
});

test('compiled regenerate/continue/impersonate/auxiliary plans reach native Anthropic through Pi', async () => {
    const { compileContext } = await import('../../../../public/shared/conversation/assembly/index.js');
    const { getChatCapabilities } = await import('../../../../src/conversation/capabilities/chat/index.js');
    const { validateCapabilities } = await import('../../../../src/conversation/capabilities/core/index.js');
    const { createProviderStream, createProviderModel } = await import('../../../../src/conversation/providers/chat/bridge.js');
    const c = { ...connection, executor: 'native', provider: 'anthropic', stream: false };
    const capability = validateCapabilities(c, getChatCapabilities(c));
    const message = (id, role, turnId) => ({ id, role, content: id, turnId, revision: 1, status: 'completed' });
    const snapshot = { conversation: { settings: {} }, settings: { presetId: 'p' }, summaries: [], memories: [], folds: [],
        resources: [{ id: 'p', kind: 'preset', revision: 1, data: { system: 'Rules', blocks: [{ id: 'note', placement: { type: 'depth', depth: 1 }, content: 'Depth note' }] } }],
        messages: [message('u1', 'user', 't1'), message('a1', 'assistant', 't1'), message('u2', 'user', 't2'), message('a2', 'assistant', 't2')] };
    for (const type of ['regenerate', 'continue', 'impersonate', 'auxiliary']) {
        const plan = compileContext(snapshot, { type, targetMessageId: 'a2', capabilities: capability });
        let body;
        const result = await run(createPiExecutor({ capabilityResolver: getChatCapabilities, model: createProviderModel(c), streamFn: createProviderStream(c),
            fetch: async request => { body = await request.json(); return Response.json({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 1 } }); } }),
        { connection: c, requestPlan: { ...plan, type } });
        assert.equal(result.content, 'done');
        assert.deepEqual(body.system, [{ type: 'text', text: 'Rules' }]);
        assert.deepEqual(body.messages.map(item => item.content[0].text), [...['u1', 'a1', 'Depth note', 'u2', 'a2'].slice(0, type === 'regenerate' ? 4 : 5), plan.messages.at(-1).content]);
        assert.equal(body.messages.at(-1).role, 'user');
    }
});

test('native adapter failures keep local codes and numeric upstream HTTP status without provider text', async () => {
    const { getChatCapabilities } = await import('../../../../src/conversation/capabilities/chat/index.js');
    const { createProviderStream, createProviderModel } = await import('../../../../src/conversation/providers/chat/bridge.js');
    const native = (c, fetch) => createPiExecutor({ capabilityResolver: getChatCapabilities, model: createProviderModel(c), streamFn: createProviderStream(c), fetch });
    const anthropic = { ...connection, executor: 'native', provider: 'anthropic', stream: false };
    await assert.rejects(run(native(anthropic, async () => new Response(JSON.stringify({ error: { message: `invalid key ${connection.apiKey}` } }), { status: 401, headers: { 'content-type': 'application/json' } })), { connection: anthropic, requestPlan: { messages: [{ role: 'user', content: 'hello' }] } }), error => {
        assert.equal(error.code, 'provider-auth-error'); assert.equal(error.status, 502);
        assert.equal(error.message, '上游模型服务鉴权失败（HTTP 401），请检查 API 密钥');
        assert.deepEqual(error.details, { status: 401, retryable: false, category: 'auth' });
        assert.ok(!JSON.stringify([error.message, error.details]).includes(connection.apiKey));
        return true;
    });
    let sent = 0;
    const deepseek = { ...connection, executor: 'native', provider: 'deepseek', stream: false, parameters: { top_p: 0.9 } };
    await assert.rejects(run(native(deepseek, async () => { sent++; return Response.json({}); }), { connection: deepseek }), error => error.code === 'unsupported-parameters' && error.details?.status === undefined);
    // The shared plan has a mid-history system message, which the native Anthropic codec rejects locally.
    await assert.rejects(run(native(anthropic, async () => { sent++; return Response.json({}); }), { connection: anthropic }), { code: 'unsupported-system-placement' });
    assert.equal(sent, 0);
});

test('primary model forwards maxTokensField and whitelisted compat options to pi-ai wire payload', async () => {
    const model = createPrimaryModel({
        ...connection,
        maxTokensField: 'max_tokens',
        compat: {
            supportsFinishReason: false,
            supportsUsageInStreaming: false,
            supportsStore: true,
            supportsDeveloperRole: true,
            supportsReasoningEffort: false,
        },
    });
    assert.equal(model.compat.maxTokensField, 'max_tokens');
    assert.equal(model.compat.supportsFinishReason, false);
    assert.equal(model.compat.supportsUsageInStreaming, false);
    assert.equal(model.compat.supportsStore, true);
    assert.equal(model.compat.supportsDeveloperRole, true);
    assert.equal(model.compat.supportsReasoningEffort, false);
    assert.equal(model.compat.supportsMidConvoSystemMessages, true);
    assert.equal(model.compat.supportsMidConvoToolAdditions, true);

    let wireBody;
    const executor = createPiExecutor({
        fetch: async request => {
            wireBody = await request.json();
            return response({ content: 'Compat ok' });
        },
    });
    const result = await run(executor, {
        connection: {
            ...connection,
            maxTokensField: 'max_tokens',
            compat: { supportsUsageInStreaming: false, supportsStore: true },
        },
    });
    assert.equal(result.content, 'Compat ok');
    assert.equal(wireBody.max_tokens, 1000);
    assert.equal(wireBody.max_completion_tokens, undefined);
    assert.equal(wireBody.stream_options, undefined);
    assert.equal(wireBody.store, false);

    assert.throws(() => createPrimaryModel({ ...connection, maxTokensField: 'bad_field' }), { code: 'invalid-connection' });
    assert.throws(() => createPrimaryModel({ ...connection, compat: { unknownFlag: true } }), { code: 'invalid-connection' });
});

test('bounded pre-first-byte retries recover from 429, 502 and transient network failures', async () => {
    for (const scenario of ['429', '502', 'network']) {
        let attempts = 0;
        const executor = createPiExecutor({
            retryDelayMs: 0,
            fetch: async () => {
                attempts++;
                if (attempts === 1) {
                    if (scenario === 'network') throw new TypeError('fetch failed');
                    return new Response(JSON.stringify({ error: { message: `secret ${connection.apiKey}` } }), { status: Number(scenario), headers: { 'content-type': 'application/json' } });
                }
                return response({ content: `Recovered ${scenario}` });
            },
        });
        const result = await run(executor);
        assert.equal(attempts, 2);
        assert.equal(result.content, `Recovered ${scenario}`);
        assert.equal(result.finishReason, 'stop');
    }
});

test('exhausted retries classify 429, 502/503/504, 401/403 and other HTTP errors without leaking credentials', async () => {
    const cases = [
        { status: 429, maxRetries: 2, expectedAttempts: 3, code: 'provider-rate-limited', category: 'rate-limit', retryable: true, message: '上游模型服务限流（HTTP 429），请稍后重试' },
        { status: 502, maxRetries: 2, expectedAttempts: 3, code: 'provider-gateway-error', category: 'gateway', retryable: true, message: '上游模型网关异常（HTTP 502），请检查本地代理或稍后重试' },
        { status: 503, maxRetries: 1, expectedAttempts: 2, code: 'provider-gateway-error', category: 'gateway', retryable: true, message: '上游模型网关异常（HTTP 503），请检查本地代理或稍后重试' },
        { status: 504, maxRetries: 0, expectedAttempts: 1, code: 'provider-gateway-error', category: 'gateway', retryable: true, message: '上游模型网关异常（HTTP 504），请检查本地代理或稍后重试' },
        { status: 401, maxRetries: 2, expectedAttempts: 1, code: 'provider-auth-error', category: 'auth', retryable: false, message: '上游模型服务鉴权失败（HTTP 401），请检查 API 密钥' },
        { status: 403, maxRetries: 2, expectedAttempts: 1, code: 'provider-auth-error', category: 'auth', retryable: false, message: '上游模型服务鉴权失败（HTTP 403），请检查 API 密钥' },
        { status: 400, maxRetries: 2, expectedAttempts: 1, code: 'provider-http-error', category: 'http', retryable: false, message: '上游模型服务返回错误（HTTP 400）' },
    ];
    for (const item of cases) {
        let attempts = 0;
        const executor = createPiExecutor({
            retryDelayMs: 0,
            fetch: async () => {
                attempts++;
                return new Response(JSON.stringify({ error: { message: `leaked ${connection.apiKey}` } }), { status: item.status, headers: { 'content-type': 'application/json' } });
            },
        });
        await assert.rejects(run(executor, { connection: { ...connection, maxRetries: item.maxRetries } }), error => {
            assert.equal(error.code, item.code);
            assert.equal(error.message, item.message);
            assert.deepEqual(error.details, { status: item.status, retryable: item.retryable, category: item.category });
            assert.ok(!JSON.stringify([error.message, error.details]).includes(connection.apiKey));
            return true;
        });
        assert.equal(attempts, item.expectedAttempts);
    }
});

test('retries never run after text delta emission or abort', async () => {
    let attempts = 0;
    const events = [];
    const model = createPrimaryModel(connection);
    const executor = createPiExecutor({
        model,
        retryDelayMs: 0,
        streamFn: () => {
            attempts++;
            const stream = new AssistantMessageEventStream();
            const partial = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{ type: 'text', text: 'Partial' }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: 0 };
            stream.push({ type: 'start', partial });
            stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Partial', partial });
            stream.push({ type: 'error', reason: 'error', error: { ...partial, stopReason: 'error', upstreamStatus: 502, errorMessage: '502 Bad Gateway' } });
            stream.end();
            return stream;
        },
    });
    await assert.rejects(run(executor, { onEvent: event => events.push(event) }), error => {
        assert.equal(error.code, 'provider-gateway-error');
        assert.deepEqual(error.details, { status: 502, retryable: true, category: 'gateway' });
        return true;
    });
    assert.equal(attempts, 1);
    assert.deepEqual(events.map(event => event.type), ['turn.stage', 'turn.stage', 'text.delta']);

    const controller = new AbortController();
    let abortedAttempts = 0;
    const abortExecutor = createPiExecutor({
        retryDelayMs: () => {
            controller.abort();
            return 50;
        },
        fetch: async () => {
            abortedAttempts++;
            return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers: { 'content-type': 'application/json' } });
        },
    });
    await assert.rejects(run(abortExecutor, { signal: controller.signal }), { code: 'aborted' });
    assert.equal(abortedAttempts, 1);
});

test('connection.timeoutMs constrains model call timeout and maps to provider-timeout', async () => {
    const executor = createPiExecutor({
        retryDelayMs: 0,
        fetch: (_request) => new Promise((_resolve, reject) => {
            _request.signal.addEventListener('abort', () => reject(_request.signal.reason), { once: true });
        }),
    });
    const started = Date.now();
    await assert.rejects(run(executor, { connection: { ...connection, timeoutMs: 40, maxRetries: 0 } }), error => {
        assert.equal(error.code, 'provider-timeout');
        assert.equal(error.message, '模型请求超时，可调大连接超时或更换响应更快的模型');
        assert.deepEqual(error.details, { retryable: true, category: 'timeout' });
        return true;
    });
    assert.ok(Date.now() - started < 2000);
});

test('length finishReason is preserved on executor output', async () => {
    const executor = createPiExecutor({
        fetch: async () => response({ content: 'Truncated output' }, 'length'),
    });
    const result = await run(executor);
    assert.equal(result.content, 'Truncated output');
    assert.equal(result.finishReason, 'length');
});
