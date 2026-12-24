import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import express from 'express';
import { decode } from 'html-entities';
import ipaddr from 'ipaddr.js';

export const WIKI_MAX_BODY_BYTES = 4096;
export const WIKI_MAX_RESPONSE_BYTES = 524288; // 512 KiB decompressed hard cap
export const WIKI_TIMEOUT_MS = 8000;
export const WIKI_MAX_QUERY_CODEPOINTS = 200;
export const WIKI_MAX_RESULTS = 5;
export const WIKI_MAX_TITLE_CODEPOINTS = 512;
export const WIKI_MAX_SNIPPET_CODEPOINTS = 2000;
export const WIKI_USER_AGENT = 'SillyTavern-ModernWriting/1.0 (local-research-adapter)';

const ALLOWED_LANGS = new Set(['zh', 'en']);
const ALLOWED_BODY_KEYS = new Set(['query', 'lang']);
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const STUB_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/;
const RATE_WINDOW_MS = 60_000;

export class WikiError extends Error {
    /**
     * @param {number} status
     * @param {string} code
     * @param {string} message
     */
    constructor(status, code, message) {
        super(message);
        this.name = 'WikiError';
        this.status = status;
        this.code = code;
    }
}

/**
 * Validate plain JSON request body `{ query, lang? }`.
 * Throws WikiError(400) on invalid input. Never echoes raw query.
 * @param {unknown} body
 * @returns {{ query: string, lang: 'zh' | 'en' }}
 */
export function validateWikiBody(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) {
        throw new WikiError(400, 'invalid-wiki-body', '请求体必须是包含 query 的普通 JSON 对象。');
    }

    const keys = Reflect.ownKeys(body);
    for (const key of keys) {
        if (typeof key !== 'string' || !ALLOWED_BODY_KEYS.has(key)) {
            throw new WikiError(400, 'invalid-wiki-body', '请求体包含不允许的字段。');
        }
    }

    if (typeof body.query !== 'string') {
        throw new WikiError(400, 'invalid-wiki-query', 'query 必须为字符串。');
    }

    if (CONTROL_CHAR_RE.test(body.query)) {
        throw new WikiError(400, 'invalid-wiki-query', 'query 不能包含控制字符。');
    }

    const trimmed = body.query.trim();
    const length = Array.from(trimmed).length;
    if (length < 1 || length > WIKI_MAX_QUERY_CODEPOINTS) {
        throw new WikiError(400, 'invalid-wiki-query', `query 长度必须在 1 到 ${WIKI_MAX_QUERY_CODEPOINTS} 个字符之间。`);
    }

    let lang = 'zh';
    if (body.lang !== undefined) {
        if (typeof body.lang !== 'string' || !ALLOWED_LANGS.has(body.lang)) {
            throw new WikiError(400, 'invalid-wiki-lang', 'lang 仅支持 zh 或 en。');
        }
        lang = body.lang;
    }

    return { query: trimmed, lang: /** @type {'zh' | 'en'} */ (lang) };
}

/**
 * Resolve upstream MediaWiki endpoint with strict triple-lock test stub override.
 * Fails closed (500) on any invalid or production stub configuration — NEVER falls back to public internet.
 * @param {'zh' | 'en'} lang
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveWikiTarget(lang, env = process.env) {
    if (typeof lang !== 'string' || !ALLOWED_LANGS.has(lang)) {
        throw new WikiError(400, 'invalid-wiki-lang', 'lang 仅支持 zh 或 en。');
    }

    const sourceEnv = env || {};
    const isTestMode = sourceEnv.NODE_ENV === 'test' || sourceEnv.ST_TEST_MODE === '1';
    const rawStubFlag = sourceEnv.ST_WIKI_ISOLATED_STUB;
    const rawStubOrigin = sourceEnv.ST_WIKI_STUB_ORIGIN;
    const hasOverride = Boolean(rawStubFlag || rawStubOrigin);

    if (!isTestMode && hasOverride) {
        throw new WikiError(500, 'wiki-stub-forbidden', '生产环境禁止启用公开百科测试桩配置。');
    }

    if (isTestMode && hasOverride) {
        if (rawStubFlag !== '1') {
            throw new WikiError(500, 'wiki-stub-misconfigured', '百科测试桩隔离开关未正确开启，已拒绝外发请求。');
        }
        if (typeof rawStubOrigin !== 'string' || !rawStubOrigin) {
            throw new WikiError(500, 'wiki-stub-misconfigured', '百科测试桩地址缺失，已拒绝外发请求。');
        }
        const match = STUB_ORIGIN_RE.exec(rawStubOrigin);
        if (!match) {
            throw new WikiError(500, 'wiki-stub-misconfigured', '百科测试桩地址格式非法，仅允许字面回环 HTTP 源。');
        }
        const port = Number(match[1]);
        if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
            throw new WikiError(500, 'wiki-stub-misconfigured', '百科测试桩端口非法，已拒绝外发请求。');
        }
        const isIpv6 = rawStubOrigin.startsWith('http://[::1]:');
        const hostname = isIpv6 ? '::1' : '127.0.0.1';
        const hostHeader = isIpv6 ? `[::1]:${port}` : `127.0.0.1:${port}`;
        return {
            mode: /** @type {'stub'} */ ('stub'),
            protocol: 'http:',
            hostname,
            hostHeader,
            port,
            origin: rawStubOrigin,
            url: `${rawStubOrigin}/w/api.php`,
            lang,
        };
    }

    const hostname = lang === 'en' ? 'en.wikipedia.org' : 'zh.wikipedia.org';
    return {
        mode: /** @type {'production'} */ ('production'),
        protocol: 'https:',
        hostname,
        hostHeader: hostname,
        port: 443,
        origin: `https://${hostname}`,
        url: `https://${hostname}/w/api.php`,
        lang,
    };
}

/**
 * Check whether an IPv4 octet tuple is a public unicast address.
 * @param {number[]} octets
 * @returns {boolean}
 */
function isPublicUnicastIpv4Octets(octets) {
    if (!Array.isArray(octets) || octets.length !== 4) return false;
    const [a, b, c] = octets;
    if (a === 0) return false; // 0.0.0.0/8
    if (a === 10) return false; // 10.0.0.0/8 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
    if (a === 127) return false; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF protocol
    if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
    if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 6to4 relay
    if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC1918
    if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
    if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
    if (a >= 224) return false; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
    return true;
}

/**
 * Strictly verify whether an IP string is a public unicast IPv4 or IPv6 address.
 * @param {string} address
 * @returns {boolean}
 */
export function isPublicUnicastIp(address) {
    if (typeof address !== 'string') return false;
    const trimmed = address.trim();
    if (!trimmed || trimmed.includes('%')) return false;
    if (!net.isIP(trimmed)) return false;

    let parsed;
    try {
        parsed = ipaddr.parse(trimmed);
    } catch {
        return false;
    }

    if (parsed.kind() === 'ipv4') {
        return parsed.range() === 'unicast' && isPublicUnicastIpv4Octets(parsed.octets);
    }

    if (parsed.kind() === 'ipv6') {
        if (parsed.isIPv4MappedAddress()) {
            const v4 = parsed.toIPv4Address();
            return v4.range() === 'unicast' && isPublicUnicastIpv4Octets(v4.octets);
        }
        const parts = parsed.parts;
        // Reject unspecified, loopback, ULA (fc00::/7), link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8)
        if ((parts[0] & 0xfe00) === 0xfc00) return false;
        if ((parts[0] & 0xffc0) === 0xfe80) return false;
        if ((parts[0] & 0xffc0) === 0xfec0) return false;
        if ((parts[0] & 0xff00) === 0xff00) return false;
        // Reject documentation (2001:db8::/32), Teredo (2001::/32), benchmarking (2001:2::/48), ORCHID (2001:10::/28, 2001:20::/28), 6to4 (2002::/16)
        if (parts[0] === 0x2001 && parts[1] === 0x0db8) return false;
        if (parts[0] === 0x2001 && parts[1] === 0x0000) return false;
        if (parts[0] === 0x2001 && parts[1] === 0x0002) return false;
        if (parts[0] === 0x2001 && (parts[1] & 0xfff0) === 0x0010) return false;
        if (parts[0] === 0x2001 && (parts[1] & 0xfff0) === 0x0020) return false;
        if (parts[0] === 0x2002) return false;
        // Restrict non-mapped IPv6 to global unicast 2000::/3 and ipaddr unicast range
        if ((parts[0] & 0xe000) !== 0x2000) return false;
        return parsed.range() === 'unicast';
    }

    return false;
}

/**
 * Strip HTML tags & script/style blocks, decode HTML entities, remove control chars, and clamp codepoint length.
 * @param {unknown} raw
 * @param {number} [maxCodepoints]
 * @returns {string}
 */
export function stripWikiSnippet(raw, maxCodepoints = WIKI_MAX_SNIPPET_CODEPOINTS) {
    if (typeof raw !== 'string') return '';
    let text = raw;

    const removeTagBlocks = input => {
        let prev;
        let next = input;
        do {
            prev = next;
            next = next
                .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
                .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ');
        } while (next !== prev);
        return next;
    };

    const removeTags = (input, loose) => {
        let prev;
        let next = input;
        const pattern = loose ? /<[^>]*>/g : /<\/?[a-zA-Z!?][^>]*>/g;
        do {
            prev = next;
            next = next.replace(pattern, '');
        } while (next !== prev);
        return next;
    };

    // Pass 1: strip raw HTML tags & script/style blocks before entity decoding
    text = removeTags(removeTagBlocks(text), true);
    // Pass 2: decode HTML entities cleanly
    text = decode(text);
    // Pass 3: strip any entity-encoded HTML tags/scripts while preserving plain math comparisons like "a < b"
    text = removeTags(removeTagBlocks(text), false);
    // Pass 4: remove control chars and normalize whitespace
    text = text.replace(CONTROL_CHAR_GLOBAL_RE, ' ').replace(/\s+/g, ' ').trim();

    const chars = Array.from(text);
    if (chars.length > maxCodepoints) {
        return `${chars.slice(0, Math.max(0, maxCodepoints - 1)).join('')}…`;
    }
    return text;
}

/**
 * Validate and project MediaWiki search payload into `{ results: [{ title, snippet, url }] }`.
 * Completely discards any upstream URL field and builds canonical `https://<lang>.wikipedia.org/?curid=<pageid>`.
 * @param {unknown} data
 * @param {'zh' | 'en'} lang
 * @returns {{ results: Array<{ title: string, snippet: string, url: string }> }}
 */
export function parseWikiPayload(data, lang) {
    if (typeof lang !== 'string' || !ALLOWED_LANGS.has(lang)) {
        throw new WikiError(400, 'invalid-wiki-lang', 'lang 仅支持 zh 或 en。');
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new WikiError(502, 'wiki-upstream-invalid', '百科服务返回格式无效。');
    }

    const record = /** @type {Record<string, unknown>} */ (data);
    if (record.error !== undefined && record.error !== null) {
        throw new WikiError(502, 'wiki-upstream-error', '百科服务返回错误，请稍后重试。');
    }

    const queryObj = record.query;
    if (queryObj !== undefined && (typeof queryObj !== 'object' || queryObj === null || Array.isArray(queryObj))) {
        throw new WikiError(502, 'wiki-upstream-invalid', '百科服务返回结构无效。');
    }

    const rawSearch = queryObj ? /** @type {Record<string, unknown>} */ (queryObj).search : [];
    if (rawSearch !== undefined && !Array.isArray(rawSearch)) {
        throw new WikiError(502, 'wiki-upstream-invalid', '百科服务返回结果列表无效。');
    }

    const list = Array.isArray(rawSearch) ? rawSearch : [];
    const results = [];
    for (const item of list) {
        if (results.length >= WIKI_MAX_RESULTS) break;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = /** @type {Record<string, unknown>} */ (item);
        const pageid = entry.pageid;
        if (!Number.isSafeInteger(pageid) || /** @type {number} */ (pageid) <= 0) continue;
        const title = stripWikiSnippet(entry.title, WIKI_MAX_TITLE_CODEPOINTS);
        if (!title) continue;
        const snippet = stripWikiSnippet(entry.snippet, WIKI_MAX_SNIPPET_CODEPOINTS);
        results.push({
            title,
            snippet,
            url: `https://${lang}.wikipedia.org/?curid=${pageid}`,
        });
    }

    return { results };
}

/**
 * Validate strict `application/json` (with optional `charset=utf-8` only) Content-Type header.
 * @param {string | string[] | undefined} headerValue
 * @returns {boolean}
 */
function isStrictJsonContentType(headerValue) {
    if (typeof headerValue !== 'string') return false;
    const parts = headerValue.split(';').map(part => part.trim());
    if (!parts.length || parts[0].toLowerCase() !== 'application/json') return false;
    if (parts.length === 1) return true;
    if (parts.length > 2 || !parts[1]) return false;
    const match = /^charset\s*=\s*"?([a-z0-9._-]+)"?$/i.exec(parts[1]);
    return Boolean(match && match[1].toLowerCase() === 'utf-8');
}

/**
 * Check strict same-origin constraints on Sec-Fetch-Site and Origin headers.
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function isSameOriginRequest(req) {
    const secFetchSite = req.headers['sec-fetch-site'];
    if (secFetchSite !== undefined) {
        if (typeof secFetchSite !== 'string') return false;
        const normalized = secFetchSite.trim().toLowerCase();
        if (normalized !== 'same-origin' && normalized !== 'none') return false;
    }

    const originHeader = req.headers['origin'];
    if (originHeader !== undefined) {
        if (typeof originHeader !== 'string') return false;
        const rawOrigin = originHeader.trim();
        if (!rawOrigin || rawOrigin.toLowerCase() === 'null') return false;

        const hostHeader = req.headers['host'];
        if (typeof hostHeader !== 'string' || !hostHeader.trim() || /[\s/@?#\\]/.test(hostHeader)) return false;

        const protocol = req.protocol === 'https' || Boolean(req.socket && 'encrypted' in req.socket && req.socket.encrypted)
            ? 'https'
            : 'http';

        let parsedOrigin;
        let expectedUrl;
        try {
            parsedOrigin = new URL(rawOrigin);
            expectedUrl = new URL(`${protocol}://${hostHeader.trim()}`);
        } catch {
            return false;
        }

        if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return false;
        if (rawOrigin !== parsedOrigin.origin) return false;
        if (expectedUrl.pathname !== '/' || expectedUrl.search !== '' || expectedUrl.hash !== '' || expectedUrl.username !== '' || expectedUrl.password !== '') {
            return false;
        }
        if (parsedOrigin.origin !== expectedUrl.origin) return false;
    }

    return true;
}

/**
 * Race a promise against an AbortSignal so DNS resolution also honors the single timeout & disconnect budget.
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
function raceWithAbort(promise, signal) {
    if (signal.aborted) {
        return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            err => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}

/**
 * Read & optionally decompress an upstream stream with a hard streaming decompressed byte cap.
 * Destroys upstream & decompression streams immediately the instant decoded bytes exceed maxBytes.
 * @param {import('node:stream').Readable} rawStream
 * @param {string} encoding
 * @param {number} maxBytes
 * @param {AbortSignal} signal
 * @param {() => void} [onLimitAbort]
 * @returns {Promise<Buffer>}
 */
function readDecompressedLimited(rawStream, encoding, maxBytes, signal, onLimitAbort) {
    const normalizedEncoding = encoding.trim().toLowerCase();
    let decoder = null;
    if (normalizedEncoding === 'gzip' || normalizedEncoding === 'x-gzip') {
        decoder = zlib.createGunzip();
    } else if (normalizedEncoding === 'deflate') {
        decoder = zlib.createInflate();
    } else if (normalizedEncoding !== '' && normalizedEncoding !== 'identity') {
        rawStream.destroy();
        return Promise.reject(new WikiError(502, 'wiki-upstream-encoding', '百科服务返回了不支持的压缩格式。'));
    }

    const readStream = decoder ? rawStream.pipe(decoder) : rawStream;

    return new Promise((resolve, reject) => {
        let settled = false;
        let totalBytes = 0;
        /** @type {Buffer[]} */
        const chunks = [];

        const cleanup = () => {
            signal.removeEventListener('abort', onAbort);
        };

        const destroyStreams = () => {
            if (decoder && !decoder.destroyed) decoder.destroy();
            if (!rawStream.destroyed) rawStream.destroy();
        };

        const fail = err => {
            if (settled) return;
            settled = true;
            cleanup();
            destroyStreams();
            reject(err);
        };

        const onAbort = () => {
            fail(signal.reason || new DOMException('Aborted', 'AbortError'));
        };

        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener('abort', onAbort, { once: true });

        rawStream.on('error', err => fail(err));
        if (decoder) decoder.on('error', err => fail(err));

        readStream.on('data', chunk => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > maxBytes) {
                onLimitAbort?.();
                fail(new WikiError(502, 'wiki-upstream-too-large', '百科服务响应超过大小上限。'));
                return;
            }
            chunks.push(buf);
        });

        readStream.on('end', () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(Buffer.concat(chunks, totalBytes));
        });

        readStream.on('close', () => {
            if (!settled) {
                fail(new WikiError(502, 'wiki-upstream-closed', '百科服务连接提前中断。'));
            }
        });
    });
}

/**
 * Convert various response body shapes (Node Readable, Web ReadableStream, Buffer, string) into a Node Readable.
 * @param {unknown} body
 * @returns {import('node:stream').Readable}
 */
function toNodeReadable(body) {
    if (!body) return Readable.from([]);
    if (body instanceof Readable) return body;
    if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) {
        return Readable.from([Buffer.from(body)]);
    }
    if (typeof (/** @type {any} */ (body)).getReader === 'function') {
        return Readable.fromWeb(/** @type {any} */ (body));
    }
    throw new WikiError(502, 'wiki-upstream-invalid', '百科服务响应流格式不受支持。');
}

/**
 * Normalize header lookup across Headers instances and plain objects.
 * @param {Headers | Record<string, string | string[] | undefined> | undefined} headers
 * @param {string} name
 * @returns {string}
 */
function getHeader(headers, name) {
    if (!headers) return '';
    if (typeof (/** @type {any} */ (headers)).get === 'function') {
        return String((/** @type {Headers} */ (headers)).get(name) || '');
    }
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === lower) {
            return Array.isArray(v) ? v.join(', ') : String(v || '');
        }
    }
    return '';
}

/**
 * Issue a pinned HTTP/HTTPS GET request directly to the validated IP (zero second DNS resolution).
 * @param {{
 *   target: ReturnType<typeof resolveWikiTarget>,
 *   requestUrl: string,
 *   pinned: { address: string, family: number },
 *   headers: Record<string, string>,
 *   signal: AbortSignal,
 * }} params
 * @returns {Promise<{ status: number, headers: import('node:http').IncomingHttpHeaders, body: import('node:http').IncomingMessage, abort: () => void }>}
 */
function pinnedHttpGet({ target, requestUrl, pinned, headers, signal }) {
    const parsedUrl = new URL(requestUrl);
    const transport = target.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason || new DOMException('Aborted', 'AbortError'));
            return;
        }

        let settled = false;
        const requestOptions = {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: `${parsedUrl.pathname}${parsedUrl.search}`,
            method: 'GET',
            agent: false,
            signal,
            headers: {
                ...headers,
                Host: target.hostHeader,
            },
            lookup: (_host, opts, cb) => {
                const callback = typeof opts === 'function' ? opts : cb;
                if (opts && typeof opts === 'object' && opts.all) {
                    callback(null, [{ address: pinned.address, family: pinned.family }]);
                } else {
                    callback(null, pinned.address, pinned.family);
                }
            },
            ...(target.protocol === 'https:' ? { servername: target.hostname } : {}),
        };

        const req = transport.request(requestOptions, res => {
            if (settled) {
                res.destroy();
                return;
            }
            settled = true;
            resolve({
                status: res.statusCode || 0,
                headers: res.headers,
                body: res,
                abort: () => {
                    res.on('error', () => {});
                    req.destroy();
                    res.destroy();
                },
            });
        });

        req.on('error', err => {
            if (settled) return;
            settled = true;
            reject(err);
        });

        req.end();
    });
}

/**
 * Create the isolated `/api/search/wiki` Express router.
 * Intended to be mounted once in `src/server-main.js` after `requireLoginMiddleware`
 * and before the global 500mb body parser.
 *
 * @param {{
 *   csrfEnabled?: boolean,
 *   fetchImpl?: (url: string, init: Record<string, unknown>) => Promise<any>,
 *   lookupImpl?: (hostname: string, options: { all: true, verbatim: true }) => Promise<Array<{ address: string, family?: number }>>,
 *   env?: Record<string, string | undefined>,
 *   now?: () => number,
 *   rateLimit?: { userPerMin?: number, globalPerMin?: number, maxConcurrent?: number },
 * }} [options]
 */
export function createWikiRouter(options = {}) {
    const {
        csrfEnabled = true,
        fetchImpl,
        lookupImpl,
        env = process.env,
        now = () => Date.now(),
        rateLimit = {},
    } = options;

    const limits = {
        userPerMin: rateLimit?.userPerMin ?? 20,
        globalPerMin: rateLimit?.globalPerMin ?? 60,
        maxConcurrent: rateLimit?.maxConcurrent ?? 4,
    };

    /** @type {number[]} */
    const globalTimestamps = [];
    /** @type {Map<string, number[]>} */
    const userTimestamps = new Map();
    let activeRequests = 0;

    function pruneWindow(timestamps, cutoff) {
        let idx = 0;
        while (idx < timestamps.length && timestamps[idx] <= cutoff) idx++;
        if (idx > 0) timestamps.splice(0, idx);
    }

    /**
     * Enforce sliding-window per-user, global, and concurrency limits.
     * @param {string} userKey
     */
    function acquireRateSlot(userKey) {
        const current = now();
        const cutoff = current - RATE_WINDOW_MS;
        pruneWindow(globalTimestamps, cutoff);

        for (const [key, bucket] of userTimestamps.entries()) {
            pruneWindow(bucket, cutoff);
            if (bucket.length === 0) userTimestamps.delete(key);
        }

        if (activeRequests >= limits.maxConcurrent) {
            throw new WikiError(429, 'wiki-concurrency-limit', '公开百科搜索并发已达上限，请稍后再试。');
        }
        if (globalTimestamps.length >= limits.globalPerMin) {
            throw new WikiError(429, 'wiki-rate-limited', '公开百科搜索请求过于频繁，请稍后再试。');
        }
        const userBucket = userTimestamps.get(userKey) || [];
        if (userBucket.length >= limits.userPerMin) {
            throw new WikiError(429, 'wiki-rate-limited', '当前账号公开百科搜索过于频繁，请稍后再试。');
        }

        globalTimestamps.push(current);
        userBucket.push(current);
        userTimestamps.set(userKey, userBucket);
        activeRequests += 1;
    }

    const router = express.Router();

    // 1) Fail closed before body parsing if CSRF protection is disabled
    router.use((_req, res, next) => {
        if (!csrfEnabled) {
            return res.status(403).json({
                error: {
                    code: 'wiki-disabled-without-csrf',
                    message: '未开启 CSRF 保护时禁用公开百科搜索。',
                },
            });
        }
        return next();
    });

    // 2) Only allow POST on `/`
    router.all('/', (req, res, next) => {
        if (req.method !== 'POST') {
            res.set('Allow', 'POST');
            return res.status(405).json({
                error: {
                    code: 'method-not-allowed',
                    message: '公开百科搜索仅支持 POST 请求。',
                },
            });
        }
        return next();
    });

    // 3) Strict same-origin check (Origin & Sec-Fetch-Site)
    router.post('/', (req, res, next) => {
        if (!isSameOriginRequest(req)) {
            return res.status(403).json({
                error: {
                    code: 'cross-origin-forbidden',
                    message: '禁止跨源访问公开百科搜索。',
                },
            });
        }
        return next();
    });

    // 4) Reject compressed request bodies
    router.post('/', (req, res, next) => {
        const encoding = req.headers['content-encoding'];
        if (encoding !== undefined) {
            if (typeof encoding !== 'string' || encoding.trim().toLowerCase() !== 'identity') {
                return res.status(415).json({
                    error: {
                        code: 'unsupported-content-encoding',
                        message: '不支持压缩请求体。',
                    },
                });
            }
        }
        return next();
    });

    // 5) Strict Content-Type guard (`application/json` with optional `; charset=utf-8` only)
    router.post('/', (req, res, next) => {
        if (!isStrictJsonContentType(req.headers['content-type'])) {
            return res.status(415).json({
                error: {
                    code: 'unsupported-media-type',
                    message: '仅接受 application/json 请求体。',
                },
            });
        }
        return next();
    });

    // 6) Dedicated 4 KiB JSON parser without inflation
    router.post('/', express.json({
        limit: WIKI_MAX_BODY_BYTES,
        strict: true,
        inflate: false,
    }));

    // Handle parser errors cleanly (never log or echo raw query)
    router.use((err, _req, res, next) => {
        if (!err) return next();
        if (err.type === 'entity.too.large' || err.status === 413) {
            return res.status(413).json({
                error: {
                    code: 'payload-too-large',
                    message: '请求体超过 4 KiB 限制。',
                },
            });
        }
        if (err.type === 'encoding.unsupported' || err.status === 415) {
            return res.status(415).json({
                error: {
                    code: 'unsupported-content-encoding',
                    message: '不支持压缩请求体。',
                },
            });
        }
        if (err.type === 'entity.parse.failed' || err instanceof SyntaxError || err.status === 400) {
            return res.status(400).json({
                error: {
                    code: 'invalid-json',
                    message: '请求 JSON 格式无效。',
                },
            });
        }
        return res.status(500).json({
            error: {
                code: 'wiki-internal-error',
                message: '公开百科搜索处理请求时出错。',
            },
        });
    });

    // 7) Validate body, enforce rate limits, perform SSRF-safe pinned fetch, stream-limit & project results
    router.post('/', async (req, res) => {
        let slotAcquired = false;
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort(new WikiError(502, 'wiki-upstream-timeout', '百科服务请求超时。'));
        }, WIKI_TIMEOUT_MS);
        timer.unref?.();

        const onClientDisconnect = () => {
            if (!res.writableEnded) {
                controller.abort(new DOMException('Client disconnected', 'AbortError'));
            }
        };
        res.on('close', onClientDisconnect);
        req.on('aborted', onClientDisconnect);

        try {
            const { query, lang } = validateWikiBody(req.body);
            const target = resolveWikiTarget(lang, env);

            const userKey = req.user?.handle || 'default';
            acquireRateSlot(userKey);
            slotAcquired = true;

            /** @type {{ address: string, family: number }} */
            let pinned;
            if (target.mode === 'production') {
                const lookup = lookupImpl ?? ((host, opts) => dns.promises.lookup(host, opts));
                const records = await raceWithAbort(
                    Promise.resolve(lookup(target.hostname, { all: true, verbatim: true })),
                    controller.signal,
                );
                if (!Array.isArray(records) || records.length === 0) {
                    throw new WikiError(502, 'wiki-dns-failed', '无法解析公开百科服务地址。');
                }
                for (const rec of records) {
                    if (!rec || typeof rec.address !== 'string' || !isPublicUnicastIp(rec.address)) {
                        throw new WikiError(502, 'wiki-upstream-blocked', '百科服务地址校验未通过。');
                    }
                }
                const first = records[0];
                pinned = {
                    address: first.address,
                    family: first.family || (net.isIPv6(first.address) ? 6 : 4),
                };
            } else {
                pinned = {
                    address: target.hostname,
                    family: target.hostname === '::1' ? 6 : 4,
                };
            }

            const params = new URLSearchParams({
                action: 'query',
                list: 'search',
                srlimit: String(WIKI_MAX_RESULTS),
                format: 'json',
                utf8: '1',
                srsearch: query,
            });
            const requestUrl = `${target.url}?${params.toString()}`;
            const outboundHeaders = {
                'Accept': 'application/json',
                'Accept-Encoding': 'gzip, deflate, identity',
                'User-Agent': WIKI_USER_AGENT,
            };

            let upstream;
            if (fetchImpl) {
                const fetched = await fetchImpl(requestUrl, {
                    method: 'GET',
                    headers: outboundHeaders,
                    redirect: 'manual',
                    signal: controller.signal,
                    pinned,
                    target,
                });
                upstream = {
                    status: fetched?.status ?? fetched?.statusCode ?? 0,
                    headers: fetched?.headers,
                    body: fetched?.body,
                    abort: () => {
                        controller.abort();
                        const body = fetched?.body;
                        if (body && typeof body.destroy === 'function') {
                            body.on?.('error', () => {});
                            body.destroy();
                        } else if (body && typeof body.cancel === 'function') {
                            Promise.resolve(body.cancel()).catch(() => {});
                        }
                    },
                };
            } else {
                upstream = await pinnedHttpGet({
                    target,
                    requestUrl,
                    pinned,
                    headers: outboundHeaders,
                    signal: controller.signal,
                });
            }

            if (upstream.status >= 300 && upstream.status < 400) {
                upstream.abort?.();
                throw new WikiError(502, 'wiki-upstream-redirect', '百科服务返回了不允许的重定向。');
            }
            if (upstream.status === 429) {
                upstream.abort?.();
                throw new WikiError(429, 'wiki-upstream-rate-limited', '百科服务暂时限流，请稍后再试。');
            }
            if (upstream.status !== 200) {
                upstream.abort?.();
                throw new WikiError(502, 'wiki-upstream-status', '百科服务返回异常状态。');
            }

            const upstreamContentType = getHeader(upstream.headers, 'content-type');
            const mime = upstreamContentType.split(';')[0].trim().toLowerCase();
            if (mime !== 'application/json') {
                upstream.abort?.();
                throw new WikiError(502, 'wiki-upstream-content-type', '百科服务返回了非 JSON 内容。');
            }

            const upstreamEncoding = getHeader(upstream.headers, 'content-encoding');
            const rawStream = toNodeReadable(upstream.body);
            const decodedBuffer = await readDecompressedLimited(
                rawStream,
                upstreamEncoding,
                WIKI_MAX_RESPONSE_BYTES,
                controller.signal,
                () => upstream.abort?.(),
            );

            let parsedJson;
            try {
                parsedJson = JSON.parse(decodedBuffer.toString('utf8'));
            } catch {
                throw new WikiError(502, 'wiki-upstream-invalid-json', '百科服务返回了无法解析的 JSON。');
            }

            const payload = parseWikiPayload(parsedJson, lang);
            if (!res.headersSent && !res.writableEnded) {
                return res.status(200).json(payload);
            }
        } catch (err) {
            if (res.headersSent || res.writableEnded) return;
            if (err instanceof WikiError) {
                return res.status(err.status).json({
                    error: { code: err.code, message: err.message },
                });
            }
            if (controller.signal.aborted && controller.signal.reason instanceof WikiError) {
                const reason = controller.signal.reason;
                return res.status(reason.status).json({
                    error: { code: reason.code, message: reason.message },
                });
            }
            return res.status(502).json({
                error: {
                    code: 'wiki-upstream-failed',
                    message: '无法连接公开百科服务，请稍后重试。',
                },
            });
        } finally {
            clearTimeout(timer);
            res.off('close', onClientDisconnect);
            req.off('aborted', onClientDisconnect);
            if (slotAcquired) activeRequests = Math.max(0, activeRequests - 1);
        }
    });

    // 8) Terminal 404 fallback for illegal subpaths under `/api/search/wiki/*` without reading body or calling next()
    router.use((_req, res) => {
        return res.status(404).json({
            error: {
                code: 'not-found',
                message: '未找到对应的公开百科搜索接口路径。',
            },
        });
    });

    return router;
}
