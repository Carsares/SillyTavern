import { Agent } from '@earendil-works/pi-agent-core';
import { AssistantMessageEventStream, Type } from '@earendil-works/pi-ai';
import { ProtocolError, TOOL_LIMITS, validateConnectionOptions } from '../../../../public/shared/conversation/schemas/index.js';
import { getCapabilities, validateCapabilities, reasoningEffort } from '../../capabilities/core/index.js';
import { createCapturedFetch, createRedactor, estimateContext, estimatePiContext, fail } from '../../providers/core/index.js';
import { createPrimaryModel, createPrimaryStream, samplingParameters } from '../../providers/primary/index.js';
import { toPiMessages, toPiContent } from './messages.js';

import { normalizePiUsage, updatePiUsage, usageSemantics } from './usage.js';

export { getCapabilities };
export { createPiStreamBridge } from './bridge.js';

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const TIMEOUT_ERROR_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const STREAM_OUTPUT_EVENTS = new Set([
    'text_start', 'text_delta', 'text_end',
    'thinking_start', 'thinking_delta', 'thinking_end',
    'toolcall_start', 'toolcall_delta', 'toolcall_end',
]);

function extractHttpStatus(message, transportState) {
    for (const candidate of [message?.upstreamStatus, message?.status, message?.statusCode, transportState?.lastHttpStatus]) {
        if (Number.isSafeInteger(candidate) && candidate >= 400 && candidate <= 599) return candidate;
    }
    if (typeof message?.errorMessage === 'string') {
        const match = message.errorMessage.match(/^\s*(?:HTTP\s+|status(?:\s+code)?\s*[:=]?\s*)?([45]\d{2})(?:\b|\s|:)/i)
            ?? message.errorMessage.match(/\bHTTP\s+([45]\d{2})\b/i)
            ?? message.errorMessage.match(/\b([45]\d{2})\s+status\s+code\b/i);
        if (match) {
            const parsed = Number(match[1]);
            if (Number.isSafeInteger(parsed) && parsed >= 400 && parsed <= 599) return parsed;
        }
    }
    return undefined;
}

function isTimeoutFailure(message, transportState) {
    if (transportState?.timedOut || message?.errorCode === 'provider-timeout') return true;
    return typeof message?.errorMessage === 'string' && /\b(?:timed?\s*out|timeout)\b/i.test(message.errorMessage);
}

function isTransientNetworkFailure(message, transportState) {
    if (transportState?.transientNetworkError || message?.errorCode === 'provider-network-error') return true;
    return typeof message?.errorMessage === 'string'
        && /\b(?:connection error|fetch failed|econnreset|econnrefused|epipe|socket hang up|network error|und_err_socket)\b/i.test(message.errorMessage);
}

function retryAfter(value) {
    if (!value) return undefined;
    const ms = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    return Number.isFinite(ms) && ms >= 0 ? Math.min(10000, Math.ceil(ms)) : undefined;
}

const authSignal = /\b(?:auth(?:entication|orization)?(?:[_-](?:error|failed))?|invalid[ _-]?api[ _-]?key|unauthorized|forbidden|401|403)\b|鉴权失败/i;

// Some adapters discard the upstream body. Inspect a bounded prefix before
// handing it off and retain only the boolean classification.
async function wrappedAuth(response, signal) {
    if (!response.body || !response.clone) return false;
    const reader = response.clone().body.getReader();
    const cancel = () => { reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        const decoder = new TextDecoder();
        let text = '';
        let remaining = 8192;
        while (remaining > 0 && !signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value.subarray(0, remaining), { stream: true });
            remaining -= value.byteLength;
            if (authSignal.test(text)) return true;
        }
        return false;
    } catch { return false; } finally {
        signal.removeEventListener('abort', cancel);
        cancel();
    }
}

function authenticationFailure(message, state) {
    const status = extractHttpStatus(message, state);
    return status === 401 || status === 403 || status === 502 && (state.authError
        || authSignal.test([message.errorCode, message.errorMessage].join(' ')));
}

function isRetryableFailure(message, transportState) {
    const status = extractHttpStatus(message, transportState);
    if (authenticationFailure(message, transportState)) return false;
    if (status !== undefined) return RETRYABLE_HTTP_STATUSES.has(status);
    return isTransientNetworkFailure(message, transportState);
}

function providerTimeoutError() {
    return new ProtocolError('provider-timeout', '模型请求超时，可调大连接超时或更换响应更快的模型', 504, { retryable: true, category: 'timeout' });
}

/** Map upstream failures to structured, sanitized ProtocolErrors without leaking provider text or credentials. */
function providerFailure(message, transportState) {
    const status = extractHttpStatus(message, transportState);
    if (status === 502 && authenticationFailure(message, transportState)) {
        return new ProtocolError('provider-auth-error', '上游模型服务鉴权失败，请检查 API 密钥与权限', 502, { status, retryable: false, category: 'auth' });
    }
    if (status === 429) {
        return new ProtocolError('provider-rate-limited', '上游模型服务限流（HTTP 429），请稍后重试', 502, { status: 429, retryable: true, category: 'rate-limit' });
    }
    if (status === 502 || status === 503 || status === 504) {
        return new ProtocolError('provider-gateway-error', `上游模型网关异常（HTTP ${status}），请检查本地代理或稍后重试`, 502, { status, retryable: true, category: 'gateway' });
    }
    if (status === 401 || status === 403) {
        return new ProtocolError('provider-auth-error', `上游模型服务鉴权失败（HTTP ${status}），请检查 API 密钥`, 502, { status, retryable: false, category: 'auth' });
    }
    if (status !== undefined) {
        return new ProtocolError('provider-http-error', `上游模型服务返回错误（HTTP ${status}）`, 502, { status, retryable: false, category: 'http' });
    }
    if (isTimeoutFailure(message, transportState)) return providerTimeoutError();
    if (isTransientNetworkFailure(message, transportState)) {
        return new ProtocolError('provider-network-error', '上游模型连接失败，请检查网络或本地代理后重试', 502, { retryable: true, category: 'network' });
    }
    return fail(typeof message?.errorCode === 'string' ? message.errorCode : 'provider-error', 'Model request failed');
}

function resolveRetryDelay(retryDelayMs, attempt) {
    if (typeof retryDelayMs === 'number' && Number.isFinite(retryDelayMs)) return Math.max(0, retryDelayMs);
    if (typeof retryDelayMs === 'function') {
        const computed = Number(retryDelayMs(attempt));
        return Number.isFinite(computed) ? Math.max(0, computed) : 0;
    }
    return Math.min(4000, 250 * (2 ** attempt));
}

function sleepAbortable(ms, signal) {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
        const onAbort = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/** Uses pi 1.0.2's Agent loop; stream/model injection changes transport, never scheduling. */
export function createPiExecutor({ onRequest, streamFn, model: injectedModel, fetch: fetchImpl, capabilityResolver = getCapabilities, modelFactory = createPrimaryModel, retryDelayMs } = {}) {
    return {
        async runTurn({ requestPlan, connection, measureWritingText, tools = [], limits = {}, signal, beforeRequest, onEvent }) {
            const c = connection?.data ?? connection;
            validateConnectionOptions(c);
            const capabilities = validateCapabilities(c, capabilityResolver(c));
            if (!capabilities.supported) throw fail('unsupported-capability', capabilities.reason);
            const providerReasoning = Array.isArray(capabilities.reasoning);
            if (providerReasoning && !streamFn && reasoningEffort(c) !== 'off') throw fail('unsupported-reasoning', 'Provider-native reasoning requires an injected protocol stream');
            const type = requestPlan?.type ?? 'send';
            if (!capabilities.types.includes(type)) throw fail('unsupported-type', 'Unsupported generation type');
            const connectionTimeoutMs = c.timeoutMs;
            const hasExplicitLimitTimeout = Object.hasOwn(limits, 'turnTimeoutMs') && limits.turnTimeoutMs !== undefined;
            const effectiveTurnTimeoutMs = hasExplicitLimitTimeout
                ? (connectionTimeoutMs !== undefined && limits.turnTimeoutMs === TOOL_LIMITS.turnTimeoutMs ? connectionTimeoutMs : limits.turnTimeoutMs)
                : (connectionTimeoutMs ?? TOOL_LIMITS.turnTimeoutMs);
            const bounds = { ...TOOL_LIMITS, ...limits, turnTimeoutMs: effectiveTurnTimeoutMs };
            for (const key of ['rounds', 'callsPerRound', 'resultBytes', 'timeoutMs', 'turnTimeoutMs']) {
                if (!Number.isSafeInteger(bounds[key]) || bounds[key] <= 0) throw fail('invalid-limits', `Invalid ${key} limit`);
            }
            const maxRetries = c.maxRetries ?? 2;
            const measure = measureWritingText ?? (text => Buffer.byteLength(text, 'utf8'));
            const outputLimit = bounds.maxOutputTokens ?? c.maxOutputTokens;
            if (!Number.isSafeInteger(outputLimit) || outputLimit <= 0 || outputLimit > c.maxOutputTokens || outputLimit > capabilities.outputLimit) throw fail('invalid-limits', 'Invalid output token limit');
            const inputBudget = Math.min(capabilities.inputLimit, c.contextWindow - outputLimit, c.workingBudget, requestPlan?.budget?.workingBudget ?? Infinity);
            if (!Number.isSafeInteger(inputBudget) || inputBudget <= 0) throw fail('budget-blocked', 'Compiled input budget must be a positive integer');
            if (c.parameters?.negative_prompt !== undefined && (typeof c.parameters.negative_prompt !== 'string' || estimateContext(c.parameters.negative_prompt) > inputBudget)) throw fail('budget-blocked', 'Negative context exceeds the input budget with output reserve');
            const model = injectedModel ?? modelFactory(c, capabilities);
            if (!model || typeof model.api !== 'string' || !model.api || model.id !== c.model) throw fail('unsupported-model', 'Injected model must match the selected connection');
            if (!streamFn && model.api !== 'openai-completions') throw fail('unsupported-model', 'A custom model API requires an injected streamFn');
            if (!streamFn && capabilities.media.some(type => !['text', 'image'].includes(type))) throw fail('unsupported-media', 'Extended media requires a protocol stream');
            if (tools.length && !capabilities.tools) throw fail('unsupported-tools', 'This provider does not support tools');
            if (model.providerMedia && capabilities.media.some(type => !model.providerMedia.includes(type))) throw fail('unsupported-media', 'Provider model media does not match capabilities');
            const messages = toPiMessages(requestPlan?.messages, model, capabilities);
            const mediaReserve = messages.reduce((sum, message) => sum + (message.providerParts ?? message.content ?? []).reduce((cost, part) => cost + (['image', 'audio', 'video', 'document'].includes(part.type) ? capabilities.mediaTokenCost[part.type] : 0), 0), 0);
            function checkTextContext(value) {
                if (value !== undefined && (typeof value !== 'string' || measure(JSON.stringify(value)) + 64 + mediaReserve > inputBudget)) throw fail('budget-blocked', 'Text context and media exceed the input budget with output reserve');
            }
            checkTextContext(c.parameters?.negative_prompt);
            if (c.type === 'text') checkTextContext(requestPlan.prompt);
            if (!capabilities.tools && messages.some(m => m.role === 'toolResult' || Array.isArray(m.content) && m.content.some(p => p.type === 'toolCall'))) throw fail('unsupported-tools', 'Tool history is unsupported');
            const parameters = streamFn ? undefined : samplingParameters(c.parameters, c.provider);
            const redact = createRedactor(c);
            const controller = new AbortController();
            const effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
            let outputMedia = [];
            let agent, fatal, requests = 0, calls = 0, content = '', reasoning = '', finishReason = 'stop';
            let hasEmittedOutput = false;
            const transportState = { lastHttpStatus: undefined, transientNetworkError: false, timedOut: false };
            const usage = { ...usageSemantics, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0, totalTokens: 0, complete: false, cost: null, costUsd: null, costSource: null, costEstimated: null, requests: [] };
            function check() { if (fatal) throw fatal; effectiveSignal.throwIfAborted(); }
            function stop(error) { fatal ??= error; controller.abort(); agent?.abort(); }
            let timer;
            async function emit(event) {
                check();
                if (['text.delta', 'reasoning.delta', 'tool.call', 'tool.result'].includes(event.type)) hasEmittedOutput = true;
                try { await onEvent?.(redact(event)); } catch { const error = fail('event-persistence-failed', 'Could not persist the executor event'); stop(error); throw error; }
                check();
            }
            let currentAttempt = 1;
            let lastStage;
            async function stage(name, extra) {
                if (lastStage === name && !extra) return;
                lastStage = name;
                await emit({ type: 'turn.stage', stage: name, attempt: currentAttempt, maxAttempts: maxRetries + 1, ...extra });
            }
            async function backoff(attempt, failure) {
                const delay = transportState.retryAfter ?? resolveRetryDelay(retryDelayMs, attempt);
                const status = extractHttpStatus(failure, transportState);
                if (effectiveSignal.aborted) return;
                await stage('waiting_retry', { retryDelayMs: delay, ...(status ? { status } : {}) });
                await sleepAbortable(delay, effectiveSignal);
            }
            const sdkTools = tools.map(tool => {
                if (!tool?.name || typeof tool.execute !== 'function' || !tool.parameters || tool.parameters.type !== 'object') throw fail('invalid-tool', 'Tools require a name, object schema and execute wrapper');
                return {
                    name: tool.name, label: tool.name, description: tool.description ?? '',
                    parameters: Type.Unsafe(structuredClone(tool.parameters)), executionMode: 'sequential', replay: 'never',
                    async execute(callId, args, sdkSignal) {
                        check();
                        const timeout = new AbortController();
                        const toolSignal = AbortSignal.any([effectiveSignal, sdkSignal ?? effectiveSignal, timeout.signal]);
                        let abortListener;
                        const taskTimer = setTimeout(() => timeout.abort(), bounds.timeoutMs);
                        try {
                            const aborted = new Promise((_, reject) => {
                                abortListener = () => reject(toolSignal.reason);
                                toolSignal.addEventListener('abort', abortListener, { once: true });
                                if (toolSignal.aborted) abortListener();
                            });
                            const result = await Promise.race([Promise.resolve().then(() => { toolSignal.throwIfAborted(); return tool.execute(callId, args, toolSignal); }), aborted]);
                            check();
                            if (Buffer.byteLength(JSON.stringify(result) ?? '', 'utf8') > bounds.resultBytes) {
                                const error = fail('tool-result-limit', 'Tool result exceeds the configured byte limit'); stop(error); throw error;
                            }
                            if (result && Array.isArray(result.content)) {
                                const resultContent = toPiContent(result.providerParts ?? result.content, capabilities);
                                if (resultContent.some(p => !['text', 'image', 'audio', 'video', 'document'].includes(p.type))) throw fail('unsupported-content', 'Invalid tool result blocks');
                                return { ...result, ...(result.providerParts || resultContent.some(part => ['audio', 'video', 'document'].includes(part.type)) ? { providerParts: resultContent } : {}), content: resultContent, details: result.details ?? null };
                            }
                            return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) ?? 'null' }], details: result ?? null };
                        } catch (error) {
                            if (['tool-result-unknown', 'tool-persistence-failed'].includes(error?.code)) {
                                stop(fail(error.code, 'Tool outcome is unknown; automatic continuation is blocked'));
                                throw fatal;
                            }
                            if (toolSignal.aborted) { stop(fail(timeout.signal.aborted ? 'tool-timeout' : 'aborted', 'Tool execution stopped; external effects may be unknown')); throw fatal; }
                            // Do not let SDK embed raw exception text (which may contain credentials) in history.
                            throw fail('tool-failed', 'Tool execution failed');
                        } finally {
                            clearTimeout(taskTimer);
                            if (abortListener) toolSignal.removeEventListener('abort', abortListener);
                        }
                    },
                };
            });
            if (new Set(sdkTools.map(t => t.name)).size !== sdkTools.length) throw fail('invalid-tool', 'Duplicate tool names');
            function checkWireSize(tokens) {
                // Media uses verified token reserves, not base64 byte length. Text-only
                // requests can additionally be checked at the final transport boundary.
                if (mediaReserve === 0 && tokens + 64 > inputBudget) {
                    stop(fail('budget-blocked', 'Serialized provider payload exceeds the input budget'));
                    throw fatal;
                }
            }
            const baseCapturedFetch = createCapturedFetch({ fetchImpl, redact, check, beforeDispatch: text => checkWireSize(measure(text)), onRequest: async trace => {
                try { await onRequest?.({ ...trace, requestIndex: requests }); } catch { stop(fail('request-capture-failed', 'Could not persist the request capture')); throw fatal; }
            } });
            const capturedFetch = async (input, init) => {
                transportState.lastHttpStatus = undefined;
                transportState.transientNetworkError = false;
                transportState.timedOut = false;
                try {
                    const res = await baseCapturedFetch(input, init);
                    if (res && !res.ok && Number.isSafeInteger(res.status)) {
                        transportState.lastHttpStatus = res.status;
                        transportState.authError = res.status === 502 && await wrappedAuth(res, effectiveSignal);
                        transportState.retryAfter = retryAfter(res.headers?.get('retry-after'));
                    }
                    return res;
                } catch (error) {
                    if (!fatal && !effectiveSignal.aborted && error?.name !== 'ProtocolError') {
                        const code = error?.code ?? error?.cause?.code;
                        if (error?.name === 'TimeoutError' || TIMEOUT_ERROR_CODES.has(code)) transportState.timedOut = true;
                        else transportState.transientNetworkError = true;
                    }
                    throw error;
                }
            };
            const stream = streamFn ?? createPrimaryStream(c, model);
            const abortAgent = () => agent?.abort();
            try {
                timer = setTimeout(() => stop(providerTimeoutError()), bounds.turnTimeoutMs);
                timer.unref?.();
                check();
                let rawUsage;
                agent = new Agent({
                    initialState: { model, messages: [], tools: sdkTools, thinkingLevel: providerReasoning ? 'off' : reasoningEffort(c) },
                    toolExecution: 'sequential',
                    async prepareRequest({ context }) {
                        try {
                            check();
                            if (++requests > bounds.rounds + 1) throw fail('request-limit', 'Model request limit exceeded');
                            calls = 0;
                            // The callback sees a copy of SDK history, including tool results/declarations.
                            const actual = { ...requestPlan, messages: structuredClone(context.messages), estimatedTokens: estimatePiContext(context.messages, capabilities, measureWritingText), estimationMethod: measureWritingText ? requestPlan.tokenCount.method : 'utf8-byte-upper-bound-with-verified-media', mediaTokenCost: capabilities.mediaTokenCost, mediaTokenCostVerified: capabilities.verified === true, budget: { hardInputBudget: Math.min(capabilities.inputLimit, c.contextWindow - outputLimit), workingBudget: inputBudget }, requestIndex: requests, signal: effectiveSignal };
                            await beforeRequest?.(actual);
                            check();
                            if (actual.estimatedTokens > inputBudget) throw fail('budget-blocked', 'Actual SDK context exceeds the input budget');
                        } catch (error) {
                            stop(effectiveSignal.aborted ? fail('aborted', 'Turn aborted') : error?.name === 'ProtocolError' ? fail(error.code, redact(error.message)) : fail('before-request-failed', 'Before-request validation failed'));
                            throw fatal;
                        }
                    },
                    streamFn: (activeModel, context, options) => {
                        check();
                        const outer = new AssistantMessageEventStream();
                        void (async () => {
                            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                                rawUsage = undefined;
                                transportState.lastHttpStatus = undefined;
                                transportState.transientNetworkError = false;
                                transportState.timedOut = false;
                                transportState.retryAfter = undefined;
                                transportState.authError = false;
                                currentAttempt = attempt + 1;
                                let pendingStart = null;
                                let attemptStreamed = false;
                                try {
                                    await stage('connecting');
                                    check();
                                    const inner = await stream(activeModel, context, {
                                        ...options,
                                        maxTokens: outputLimit,
                                        maxRetries: 0,
                                        timeoutMs: bounds.turnTimeoutMs,
                                        transport: 'sse',
                                        samplingParams: parameters,
                                        fetch: capturedFetch,
                                        onToolStreamStart() { hasEmittedOutput = true; },
                                        async onPayload(payload) {
                                            check();
                                            try { checkTextContext(payload.negative_prompt); if (c.type === 'text') checkTextContext(payload.prompt ?? payload.input); } catch (error) { stop(error); throw fatal; }
                                            checkWireSize(measure(JSON.stringify(payload)));
                                        },
                                        async onProviderStreamEvent(raw) {
                                            check();
                                            if (raw?.usage) {
                                                rawUsage = structuredClone(raw.usage);
                                            }
                                        },
                                    });
                                    let retryAttempt;
                                    let finished = false;
                                    for await (const event of inner) {
                                        if (event.type === 'start') {
                                            pendingStart = event;
                                            continue;
                                        }
                                        if (STREAM_OUTPUT_EVENTS.has(event.type)) {
                                            attemptStreamed = true;
                                            if (['text_delta', 'thinking_delta', 'toolcall_start', 'toolcall_delta', 'toolcall_end'].includes(event.type)) hasEmittedOutput = true;
                                            if (pendingStart) { outer.push(pendingStart); pendingStart = null; }
                                            outer.push(event);
                                            continue;
                                        }
                                        if (event.type === 'error') {
                                            const canRetry = !hasEmittedOutput && !attemptStreamed && !fatal && !effectiveSignal.aborted
                                                && attempt < maxRetries && isRetryableFailure(event.error, transportState);
                                            if (canRetry) {
                                                retryAttempt = event.error;
                                                break;
                                            }
                                            if (pendingStart) { outer.push(pendingStart); pendingStart = null; }
                                            outer.push(event);
                                            outer.end();
                                            finished = true;
                                            break;
                                        }
                                        if (pendingStart) { outer.push(pendingStart); pendingStart = null; }
                                        outer.push(event);
                                        if (event.type === 'done') {
                                            outer.end();
                                            finished = true;
                                            break;
                                        }
                                    }
                                    if (finished) return;
                                    if (retryAttempt) {
                                        await backoff(attempt, retryAttempt);
                                        if (fatal || effectiveSignal.aborted) {
                                            const aborted = { role: 'assistant', api: activeModel.api, provider: activeModel.provider, model: activeModel.id, content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'aborted', timestamp: Date.now() };
                                            outer.push({ type: 'error', reason: 'aborted', error: aborted });
                                            outer.end();
                                            return;
                                        }
                                        continue;
                                    }
                                    throw new Error('Network error: stream closed without a terminal event');
                                } catch (error) {
                                    const errorMsg = {
                                        role: 'assistant', api: activeModel.api, provider: activeModel.provider, model: activeModel.id, content: [],
                                        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                                        stopReason: effectiveSignal.aborted ? 'aborted' : 'error',
                                        errorMessage: typeof error?.message === 'string' ? error.message : 'Model request failed',
                                        ...(typeof error?.code === 'string' ? { errorCode: error.code } : {}),
                                        ...(Number.isSafeInteger(error?.status) ? { status: error.status } : {}),
                                        timestamp: Date.now(),
                                    };
                                    const canRetry = !hasEmittedOutput && !attemptStreamed && !fatal && !effectiveSignal.aborted
                                        && error?.name !== 'ProtocolError' && attempt < maxRetries && isRetryableFailure(errorMsg, transportState);
                                    if (canRetry) {
                                        await backoff(attempt, errorMsg);
                                        if (!fatal && !effectiveSignal.aborted) continue;
                                        errorMsg.stopReason = 'aborted';
                                    }
                                    if (pendingStart) { outer.push(pendingStart); pendingStart = null; }
                                    outer.push({ type: 'error', reason: errorMsg.stopReason, error: errorMsg });
                                    outer.end();
                                    return;
                                }
                            }
                        })().catch(error => { stop(error); outer.end(); });
                        return outer;
                    },
                    async beforeToolCall({ assistantMessage }) {
                        check();
                        if (++calls > bounds.callsPerRound || assistantMessage.content.filter(p => p.type === 'toolCall').length > bounds.callsPerRound || requests > bounds.rounds) {
                            stop(fail('tool-limit', 'Tool call or round limit exceeded'));
                            return { block: true, reason: 'Tool limit exceeded', terminate: true };
                        }
                    },
                    finishTurn() { if (fatal || effectiveSignal.aborted) return { action: 'end' }; },
                });
                agent.subscribe(async event => {
                    if (fatal || effectiveSignal.aborted) return;
                    if (event.type === 'turn_start') rawUsage = undefined;
                    if (event.type === 'message_update') {
                        const delta = event.assistantMessageEvent;
                        if (delta.type === 'text_delta') { await stage('writing'); content += delta.delta; await emit({ type: 'text.delta', text: delta.delta }); }
                        if (delta.type === 'thinking_delta') { await stage('reasoning'); reasoning += delta.delta; await emit({ type: 'reasoning.delta', text: delta.delta }); }
                    } else if (event.type === 'tool_execution_start') {
                        await stage('tool_running');
                        await emit({ type: 'tool.call', toolCallId: event.toolCallId, name: event.toolName, args: event.args });
                    } else if (event.type === 'tool_execution_end') {
                        await emit({ type: 'tool.result', toolCallId: event.toolCallId, name: event.toolName, result: event.result, isError: event.isError });
                    } else if (event.type === 'message_end' && event.message.role === 'assistant' && requests > 0) {
                        const message = event.message;
                        finishReason = message.stopReason;
                        if (finishReason === 'error') stop(providerFailure(message, transportState));
                        else if (finishReason === 'aborted') stop(fail('aborted', 'Model request aborted'));
                        else if (!['stop', 'length', 'toolUse'].includes(finishReason)) stop(fail('unsupported-finish', 'Unsupported provider completion state'));
                        if (fatal) return;
                        rawUsage = message.providerUsage ?? rawUsage;
                        if (message.media) { if (!Array.isArray(message.media)) throw fail('unsupported-media', 'Provider output media must be an array'); outputMedia = structuredClone(message.media); }
                        const normalized = normalizePiUsage(message, rawUsage, { provider: c.provider, sdkEstimated: model.costSource === 'sdk-estimated' });
                        const entry = { ...normalized, requestIndex: requests, model: message.model, responseModel: message.responseModel,
                            normalized: { input: normalized.inputTokens, output: normalized.outputTokens, cacheRead: normalized.cacheReadTokens,
                                cacheWrite: normalized.cacheWriteTokens, totalTokens: normalized.totalTokens, reasoning: normalized.reasoningTokens,
                                cacheWrite1h: normalized.cacheWrite1hTokens, ...usageSemantics } };
                        updatePiUsage(usage, entry);
                        await emit({ type: 'usage.updated', usage: structuredClone(usage) });
                    }
                });
                effectiveSignal.addEventListener('abort', abortAgent, { once: true });
                check();
                await agent.prompt(messages);
                check();
                if (!usage.requests.length) throw fail('provider-error', 'Model returned no completed message');
                await stage('finalizing');
                return { ...redact({ content, reasoning, usage, finishReason }), ...(outputMedia.length ? { media: outputMedia } : {}) };
            } catch (error) {
                if (fatal) throw fatal;
                if (effectiveSignal.aborted) throw fail('aborted', 'Turn aborted');
                // Preserve local validation codes, never provider exceptions or connection secrets.
                if (error?.name === 'ProtocolError') throw new ProtocolError(error.code, redact(error.message), error.status, redact(error.details ?? {}));
                throw fail('executor-error', 'PI execution failed');
            } finally {
                clearTimeout(timer);
                effectiveSignal.removeEventListener('abort', abortAgent);
                agent?.abort();
                await agent?.waitForIdle();
            }
        },
    };
}
