import { hasDuplicateKeysInJson } from '../../public/shared/conversation/writing-json.js';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { startIsolatedServer } from './isolated-server.mjs';
import { BASE, validateBase, validateModel } from './eval-gate.mjs';

export function verifyJudge(catalog, id) {
    // Fail closed if the gateway cannot attest the canonical model and operator.
    const owners = { 'gpt-4.1': 'openai', 'claude-sonnet-4-5': 'anthropic', 'gemini-2.5-pro': 'google' };
    if (!Object.hasOwn(owners, id) || !catalog.some(m => m.id === id && m.owned_by === owners[id]
        && m.root === id && !m.parent && !m.alias)) throw new Error('Unverified heterogeneous judge');
    return { enabled: true, model: id };
}

export async function liveSession(opts, fast) {
    validateBase(opts.base);
    const models = [validateModel(opts.model)];
    if (fast) models.push(validateModel(fast));
    // Persist a per-session token in the disposable connection. Only the last HTTP hop sees the key.
    const credential = randomUUID();
    const apiKey = process.env.GROK_API_KEY;
    if (process.env.GROK_LIVE !== '1' || !apiKey?.trim()) throw new Error('Live credentials missing');
    // Linux abstract socket is an exclusive cross-process lease. Kernel removes it on exit.
    const lock = net.createServer(socket => socket.destroy());
    const controller = new AbortController();
    const signal = controller.signal;
    const abort = () => controller.abort();
    const timer = setTimeout(abort, 6 * 3600000);
    const servers = new Set();
    let until = 0;
    async function close() {
        abort();
        clearTimeout(timer);
        process.off('SIGINT', abort);
        process.off('SIGTERM', abort);
        try {
            await Promise.all([...servers].map(s => s.close()));
        } finally {
            if (lock.listening) await new Promise(resolve => lock.close(resolve));
        }
    }
    process.on('SIGINT', abort);
    process.on('SIGTERM', abort);
    try {
        await new Promise((resolve, reject) => {
            lock.once('error', reject);
            lock.listen('\0wave1-grok-8000', resolve);
        });
        const response = await fetch(BASE + '/models', { redirect: 'error', headers: { authorization: 'Bearer ' + apiKey },
            signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
        if (!response.ok) throw new Error('Model discovery failed');
        const catalog = (await response.json()).data;
        if (!models.every(id => catalog.some(m => m.id === id && !/stub|mock|vcr|replay/i.test(m.owned_by)))) throw new Error('Missing live model');
        const judge = opts.judge ? verifyJudge(catalog, process.env.GROK_JUDGE_MODEL) : { enabled: false, reason: 'default-disabled' };
        async function start() {
            signal.throwIfAborted();
            while (until > Date.now()) await sleep(Math.min(180000, until - Date.now()), undefined, { signal });
            const wire = [], statuses = [];
            const server = await startIsolatedServer({ signal, env: { WAVE_CREDENTIAL: credential, WAVE_MODELS: JSON.stringify(models) }, observe(event) {
                if (event.wire) wire.push(event.wire);
                if (event.status) statuses.push(event.status);
                if (event.until) until = event.until;
            } });
            servers.add(server);
            return { ...server, wire, statuses, async close() {
                await server.close();
                servers.delete(server);
                wire.length = 0;
            } };
        }
        async function evaluate(source, instruction) {
            if (!judge.enabled || !source?.trim()) throw new Error('Judge unavailable');
            while (until > Date.now()) await sleep(Math.min(180000, until - Date.now()), undefined, { signal });
            const reply = await fetch(BASE + '/chat/completions', {
                method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
                headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
                body: JSON.stringify({ model: judge.model, temperature: 0, max_tokens: 512, stream: false, messages: [
                    { role: 'system', content: instruction + ' 仅输出 JSON {passed:boolean,quote:string,start:number,end:number}。逐字引用1至80字符，UTF-16偏移，从零开始，右端不含。' },
                    { role: 'user', content: source },
                ] }),
            });
            const retry = reply.headers.get('retry-after');
            if (retry) until = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
            const data = await reply.json();
            if (!reply.ok || data.model !== judge.model) throw new Error('Judge model mismatch');
            const text = data.choices[0].message.content;
            if (data.choices[0].finish_reason !== 'stop' || typeof text !== 'string' || hasDuplicateKeysInJson(text)) throw new Error('Invalid verdict');
            return JSON.parse(text);
        }
        return { signal, judge, credential, secrets: [apiKey, credential], start, evaluate, close };
    } catch (error) {
        await close();
        throw error;
    }
}
