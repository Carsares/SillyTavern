import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const SENSITIVE_HEADERS = new Set([
    'authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'api-key',
    'apikey',
    'x-goog-api-key',
    'proxy-authorization',
]);

function hashSecret(value) {
    return createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

/**
 * Sanitize HTTP headers so no API key or cookie is ever persisted or logged.
 * @param {Record<string, string | string[] | undefined>} rawHeaders
 */
export function sanitizeHeaders(rawHeaders = {}) {
    const clean = {};
    let hasAuth = false;
    let authHash = '';
    for (const [key, value] of Object.entries(rawHeaders)) {
        const lower = key.toLowerCase();
        const text = Array.isArray(value) ? value.join(', ') : String(value ?? '');
        if (lower === 'authorization' && text) {
            hasAuth = true;
            authHash = hashSecret(text);
            clean[lower] = text.startsWith('Bearer ') ? 'Bearer [REDACTED]' : '[REDACTED]';
        } else if (SENSITIVE_HEADERS.has(lower)) {
            clean[lower] = '[REDACTED]';
        } else if (lower === 'host') {
            clean[lower] = '[REDACTED_HOST]';
        } else {
            clean[lower] = text;
        }
    }
    return { headers: clean, hasAuth, authHash };
}

function scrubHostAndSecrets(text, secretPatterns = []) {
    let result = String(text ?? '');
    for (const secret of secretPatterns) {
        if (secret && typeof secret === 'string') {
            result = result.split(secret).join('[REDACTED]');
        }
    }
    result = result
        .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
        .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|[\w.-]+):\d+/gi, 'http://[REDACTED_HOST]');
    return result;
}

function chunkString(text, size = 12) {
    if (!text) return [];
    const chars = Array.from(text);
    const out = [];
    for (let i = 0; i < chars.length; i += size) {
        out.push(chars.slice(i, i + size).join(''));
    }
    return out;
}

function readRequestBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function sseFrame(obj) {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function makeChunk({ id, model, delta, finishReason = null, usage = undefined }) {
    const payload = {
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
    if (usage !== undefined) payload.usage = usage;
    return payload;
}

async function sleepAbortable(ms, req) {
    if (!ms || ms <= 0) return;
    await new Promise(resolve => {
        const timer = setTimeout(() => {
            req.off('close', done);
            resolve();
        }, ms);
        const done = () => {
            clearTimeout(timer);
            resolve();
        };
        req.once('close', done);
    });
}

/**
 * Start a programmable OpenAI-compatible HTTP/SSE stub server on 127.0.0.1:0.
 * Supports scenario queues, dynamic handlers, request inspection, and sanitized VCR record/replay.
 * @param {{
 *   models?: string[],
 *   defaultReply?: string,
 *   mode?: 'stub' | 'record' | 'replay',
 *   vcrPath?: string,
 *   upstreamBaseUrl?: string,
 *   upstreamApiKey?: string,
 *   handler?: (ctx: { body: any, headers: Record<string, string>, index: number, req: http.IncomingMessage }) => any,
 * }} [options]
 */
export async function startOpenAiStubServer(options = {}) {
    const models = options.models ?? ['stub-gpt', 'grok-4.7'];
    const mode = options.mode ?? 'stub';
    const vcrPath = options.vcrPath ?? '';
    const upstreamBaseUrl = (options.upstreamBaseUrl ?? '').replace(/\/$/, '');
    const upstreamApiKey = options.upstreamApiKey ?? '';

    const queue = [];
    const requests = [];
    let dynamicHandler = options.handler ?? null;
    let defaultScenario = { mode: 'normal-sse', content: options.defaultReply ?? '夜雨顺着窗棂滑落。' };

    let cassette = { version: 1, entries: [] };
    let replayCursor = 0;

    if (mode === 'replay') {
        if (!vcrPath) throw new Error('VCR replay mode requires vcrPath');
        const raw = await fs.readFile(vcrPath, 'utf8');
        cassette = JSON.parse(raw);
    }

    async function handleVcrRecord(req, res, bodyObj, rawBody, cleanReqHeaders) {
        if (!upstreamBaseUrl) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'VCR record mode requires upstreamBaseUrl' } }));
            return;
        }
        const upstreamUrl = `${upstreamBaseUrl}${req.url.startsWith('/v1/') ? req.url.slice(3) : req.url}`;
        const forwardHeaders = { 'content-type': 'application/json' };
        if (upstreamApiKey) forwardHeaders.authorization = `Bearer ${upstreamApiKey}`;
        else if (req.headers.authorization) forwardHeaders.authorization = req.headers.authorization;

        const upstreamRes = await fetch(upstreamUrl, {
            method: req.method,
            headers: forwardHeaders,
            body: req.method === 'GET' ? undefined : rawBody,
        });
        const resBuffer = Buffer.from(await upstreamRes.arrayBuffer());
        const resText = resBuffer.toString('utf8');
        const contentType = upstreamRes.headers.get('content-type') || 'application/json';

        const secrets = [upstreamApiKey, req.headers.authorization?.replace(/^Bearer\s+/i, '')].filter(Boolean);
        cassette.entries.push({
            method: req.method,
            path: req.url,
            request: {
                headers: cleanReqHeaders,
                body: JSON.parse(scrubHostAndSecrets(JSON.stringify(bodyObj ?? null), secrets)),
            },
            response: {
                status: upstreamRes.status,
                contentType,
                body: scrubHostAndSecrets(resText, secrets),
            },
        });

        res.writeHead(upstreamRes.status, { 'content-type': contentType });
        res.end(resBuffer);
    }

    async function handleVcrReplay(req, res) {
        const entry = cassette.entries[replayCursor++];
        if (!entry) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `VCR cassette exhausted at entry ${replayCursor - 1}` } }));
            return;
        }
        res.writeHead(entry.response.status, { 'content-type': entry.response.contentType || 'application/json' });
        res.end(entry.response.body);
    }

    async function writeCompletionScenario(req, res, body, scenario) {
        const sc = typeof scenario === 'string'
            ? { mode: 'normal-sse', content: scenario }
            : { ...defaultScenario, ...scenario };

        if (sc.mode === 'delay') {
            await sleepAbortable(sc.delayMs ?? 1500, res);
            if (res.destroyed || res.writableEnded) return;
            const nextMode = sc.nextMode ?? 'normal-sse';
            return writeCompletionScenario(req, res, body, { ...sc, mode: nextMode });
        }

        if (sc.mode === 'reject-max-completion-tokens') {
            if (Object.hasOwn(body ?? {}, 'max_completion_tokens') || sc.alwaysReject) {
                res.writeHead(sc.status ?? 400, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    error: {
                        message: sc.message ?? 'Unsupported parameter: max_completion_tokens. Use max_tokens instead.',
                        type: 'invalid_request_error',
                        param: 'max_completion_tokens',
                        code: 'unsupported_parameter',
                    },
                }));
                return;
            }
            return writeCompletionScenario(req, res, body, { ...sc, mode: 'normal-sse' });
        }

        if (sc.mode === 'http-error') {
            const headers = { 'content-type': 'application/json' };
            if (sc.retryAfter !== undefined) headers['retry-after'] = String(sc.retryAfter);
            res.writeHead(sc.status ?? 429, headers);
            res.end(JSON.stringify({
                error: {
                    message: sc.message ?? `Injected upstream HTTP ${sc.status ?? 429}`,
                    type: sc.errorType ?? 'rate_limit_error',
                    code: sc.errorCode ?? 'rate_limit_exceeded',
                },
            }));
            return;
        }

        const model = sc.model ?? body?.model ?? models[0];
        const id = `chatcmpl-${randomUUID().slice(0, 12)}`;
        const content = sc.content ?? '雨声落在檐下。';
        const reasoning = sc.reasoning ?? '';
        const isStream = body?.stream !== false;
        const usage = sc.usage ?? {
            prompt_tokens: sc.promptTokens ?? 120,
            completion_tokens: sc.completionTokens ?? Math.max(16, Math.ceil((content.length + reasoning.length) / 2)),
            total_tokens: (sc.promptTokens ?? 120) + (sc.completionTokens ?? Math.max(16, Math.ceil((content.length + reasoning.length) / 2))),
            ...(reasoning ? { completion_tokens_details: { reasoning_tokens: Math.max(8, Math.ceil(reasoning.length / 2)) } } : {}),
        };

        if (!isStream) {
            const finishReason = sc.mode === 'length-truncated' ? 'length' : (sc.finishReason ?? 'stop');
            const message = {
                role: 'assistant',
                content: sc.mode === 'think-tag-in-content'
                    ? `<think>${reasoning || '先核对人物知情边界'}</think>\n${content}`
                    : content,
                ...(sc.mode === 'reasoning-then-text' && reasoning ? { reasoning_content: reasoning } : {}),
            };
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                id,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, message, finish_reason: finishReason }],
                usage,
            }));
            return;
        }

        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
        });

        // Initial role chunk
        res.write(sseFrame(makeChunk({ id, model, delta: { role: 'assistant' } })));

        if (sc.mode === 'reasoning-drop') {
            res.write(sseFrame(makeChunk({ id, model, delta: { reasoning_content: '已收到推理片段' } })));
            await sleepAbortable(200, res);
            res.destroy();
            return;
        }

        if (sc.mode === 'mid-stream-delay') {
            const firstPart = sc.partialContent ?? content;
            res.write(sseFrame(makeChunk({ id, model, delta: { content: firstPart } })));
            sc.onPartialSent?.();
            await sleepAbortable(sc.delayMs ?? 5000, res);
            if (res.destroyed || res.writableEnded) return;
            if (sc.tailContent) {
                res.write(sseFrame(makeChunk({ id, model, delta: { content: sc.tailContent } })));
            }
            res.write(sseFrame(makeChunk({ id, model, delta: {}, finishReason: sc.finishReason ?? 'stop' })));
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }

        if (sc.mode === 'reasoning-then-text') {
            const thinkText = reasoning || '先检查当前视点与已知线索。';
            for (const part of chunkString(thinkText, sc.chunkSize ?? 10)) {
                res.write(sseFrame(makeChunk({ id, model, delta: { reasoning_content: part } })));
            }
            for (const part of chunkString(content, sc.chunkSize ?? 12)) {
                res.write(sseFrame(makeChunk({ id, model, delta: { content: part } })));
            }
            res.write(sseFrame(makeChunk({ id, model, delta: {}, finishReason: sc.finishReason ?? 'stop' })));
            if (body?.stream_options?.include_usage !== false) {
                res.write(sseFrame({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage }));
            }
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }

        if (sc.mode === 'think-tag-in-content') {
            const full = `<think>${reasoning || '内省校验'}</think>\n${content}`;
            for (const part of chunkString(full, sc.chunkSize ?? 14)) {
                res.write(sseFrame(makeChunk({ id, model, delta: { content: part } })));
            }
            res.write(sseFrame(makeChunk({ id, model, delta: {}, finishReason: 'stop' })));
            res.write(sseFrame({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage }));
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }

        if (sc.mode === 'length-truncated') {
            for (const part of chunkString(content, sc.chunkSize ?? 12)) {
                res.write(sseFrame(makeChunk({ id, model, delta: { content: part } })));
            }
            res.write(sseFrame(makeChunk({ id, model, delta: {}, finishReason: 'length' })));
            res.write(sseFrame({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage }));
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }

        if (sc.mode === 'missing-finish-reason') {
            for (const part of chunkString(content, sc.chunkSize ?? 12)) {
                res.write(sseFrame(makeChunk({ id, model, delta: { content: part } })));
            }
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }

        // normal-sse
        for (const part of chunkString(content, sc.chunkSize ?? 12)) {
            res.write(sseFrame(makeChunk({ id, model, delta: { content: part } })));
        }
        res.write(sseFrame(makeChunk({ id, model, delta: {}, finishReason: sc.finishReason ?? 'stop' })));
        if (body?.stream_options?.include_usage !== false) {
            res.write(sseFrame({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage }));
        }
        res.write('data: [DONE]\n\n');
        res.end();
        sc.onFinish?.();
    }

    const server = http.createServer(async (req, res) => {
        try {
            const url = new URL(req.url, 'http://127.0.0.1');
            const pathname = url.pathname;
            const rawBody = ['GET', 'HEAD'].includes(req.method) ? '' : await readRequestBody(req);
            let body = null;
            if (rawBody) {
                try {
                    body = JSON.parse(rawBody);
                } catch {
                    body = rawBody;
                }
            }
            const { headers: cleanHeaders, hasAuth, authHash } = sanitizeHeaders(req.headers);
            const record = {
                index: requests.length,
                at: new Date().toISOString(),
                method: req.method,
                path: pathname,
                headers: cleanHeaders,
                hasAuth,
                authHash,
                body: body && typeof body === 'object' ? structuredClone(body) : body,
            };
            record.port = req.socket.localPort;
            res.once('close', () => { record.closed = true; record.aborted = !res.writableFinished; });
            requests.push(record);

            if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
                if (mode === 'replay') return handleVcrReplay(req, res);
                if (mode === 'record') return handleVcrRecord(req, res, null, '', cleanHeaders);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    object: 'list',
                    data: models.map(id => ({ id, object: 'model', created: 1700000000, owned_by: 'stub' })),
                }));
                return;
            }

            if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
                if (mode === 'replay') return handleVcrReplay(req, res);
                if (mode === 'record') return handleVcrRecord(req, res, body, rawBody, cleanHeaders);

                let scenario;
                if (queue.length > 0) {
                    scenario = queue.shift();
                } else if (dynamicHandler) {
                    scenario = await dynamicHandler({ body, headers: cleanHeaders, index: record.index, req, hasAuth, authHash });
                } else {
                    scenario = defaultScenario;
                }
                await writeCompletionScenario(req, res, body, scenario);
                return;
            }

            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `Stub route not found: ${req.method} ${pathname}` } }));
        } catch (error) {
            if (!res.headersSent) {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { message: error?.message || 'Stub internal error' } }));
            } else {
                res.end();
            }
        }
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });

    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    async function saveVcr(targetPath = vcrPath) {
        if (!targetPath) return;
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.writeFile(targetPath, JSON.stringify(cassette, null, 2), 'utf8');
    }

    async function close() {
        if (mode === 'record' && vcrPath) {
            await saveVcr(vcrPath);
        }
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(() => resolve()));
    }

    return {
        port,
        baseUrl,
        requests,
        authHashFor: apiKey => hashSecret(`Bearer ${apiKey}`),
        enqueue: scenario => { queue.push(scenario); },
        enqueueMany: items => { queue.push(...items); },
        clearQueue: () => { queue.length = 0; },
        clearRequests: () => { requests.length = 0; },
        setDefaultScenario: sc => { defaultScenario = sc; },
        setHandler: fn => { dynamicHandler = fn; },
        getCassette: () => structuredClone(cassette),
        saveVcr,
        close,
    };
}
