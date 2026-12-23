import fetch from 'node-fetch';
import { setTimeout as sleep } from 'node:timers/promises';

let until = 0;
let active = false;
export default async function observedFetch(url, init) {
    if (url !== 'http://127.0.0.1:8000/v1/chat/completions' || init.method !== 'POST' || init.redirect !== 'error' || active) {
        throw new Error('Disallowed live dispatch');
    }
    active = true;
    try {
        while (until > Date.now()) await sleep(Math.min(180000, until - Date.now()), undefined, { signal: init.signal });
        const chunks = [];
        for await (const chunk of init.body) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const body = JSON.parse(bytes);
        if (!JSON.parse(process.env.WAVE_MODELS).includes(body.model)) throw new Error('Invalid outbound model');
        const { WAVE_CREDENTIAL, GROK_API_KEY } = process.env;
        if (!WAVE_CREDENTIAL || !GROK_API_KEY || init.headers.authorization !== 'Bearer ' + WAVE_CREDENTIAL
            || bytes.includes(Buffer.from(GROK_API_KEY)) || bytes.includes(Buffer.from(WAVE_CREDENTIAL))) throw new Error('Invalid credential boundary');
        const headers = { ...init.headers, authorization: 'Bearer ' + GROK_API_KEY };
        process.send({ wire: body });
        const response = await fetch(url, { ...init, headers, body: bytes });
        const retry = response.headers.get('retry-after');
        if (retry) until = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        process.send({ status: response.status, until: Number.isFinite(until) ? until : 0 });
        if (response.body) {
            const release = () => { active = false; };
            response.body.once('close', release);
            return response;
        }
        active = false;
        return response;
    } catch (error) {
        active = false;
        throw error;
    }
}
