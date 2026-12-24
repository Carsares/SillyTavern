/* global globalThis */
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import express from 'express';

import {
    WIKI_MAX_RESPONSE_BYTES,
    WIKI_USER_AGENT,
    createWikiRouter,
    isPublicUnicastIp,
    parseWikiPayload,
    resolveWikiTarget,
    stripWikiSnippet,
    validateWikiBody,
} from '../src/endpoints/writing-wiki.js';
import { privateHints } from '../public/modern/actions/writing-questions.js';
import {
    createWritingActions,
    keyedSearchProviders,
    searchProviders,
} from '../public/modern/actions/writing.js';
import { renderResearch, renderResults } from '../public/modern/components/writing-research.js';
import { createResearch } from '../public/modern/routes/writing-research.js';

/**
 * Start an ephemeral loopback HTTP server hosting an Express app or handler.
 * @param {import('node:http').RequestListener} handler
 */
async function startServer(handler, t) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return { server, port, origin: `http://127.0.0.1:${port}` };
}

/**
 * Issue a raw HTTP request via node:http so we can test arbitrary headers/methods/encodings.
 * @param {{
 *   port: number,
 *   method?: string,
 *   path?: string,
 *   headers?: Record<string, string>,
 *   body?: Buffer | string,
 * }} opts
 */
function rawRequest({ port, method = 'POST', path = '/api/search/wiki', headers = {}, body = undefined }) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            method,
            path,
            headers,
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* non-JSON */ }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        if (body !== undefined) req.write(body);
        req.end();
    });
}

/**
 * Build a valid MediaWiki search JSON Buffer of an exact target byte size (>= 80 bytes).
 * @param {number} exactBytes
 */
function buildExactSizeWikiJson(exactBytes) {
    const prefix = '{"query":{"search":[{"pageid":42,"title":"T","snippet":"';
    const suffix = '"}]}}';
    const padLen = exactBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    assert.ok(padLen >= 0, 'exactBytes too small');
    const buf = Buffer.from(prefix + 'a'.repeat(padLen) + suffix, 'utf8');
    assert.equal(buf.length, exactBytes);
    return buf;
}

// ============================================================================
// 1. validateWikiBody
// ============================================================================

test('validateWikiBody validates codepoints (0/1/200/201 incl. emoji), control chars, extra/proto keys, and lang', () => {
    assert.deepEqual(validateWikiBody({ query: '灯' }), { query: '灯', lang: 'zh' });
    assert.deepEqual(validateWikiBody({ query: '  🏮  ', lang: 'en' }), { query: '🏮', lang: 'en' });
    assert.deepEqual(validateWikiBody({ query: '🏮'.repeat(200), lang: 'zh' }), { query: '🏮'.repeat(200), lang: 'zh' });

    // Boundary 0 and 201 codepoints
    assert.throws(() => validateWikiBody({ query: '' }), { status: 400 });
    assert.throws(() => validateWikiBody({ query: '   ' }), { status: 400 });
    assert.throws(() => validateWikiBody({ query: 'a'.repeat(201) }), { status: 400 });
    assert.throws(() => validateWikiBody({ query: '🏮'.repeat(201) }), { status: 400 });

    // Control chars
    for (const ch of ['\u0000', '\u0007', '\t', '\n', '\r', '\u001F', '\u007F', '\u0080', '\u009F']) {
        assert.throws(() => validateWikiBody({ query: `灯塔${ch}报时` }), { status: 400 });
    }

    // Extra keys & prototype pollution & non-plain objects
    assert.throws(() => validateWikiBody({ query: '灯塔', extra: 'x' }), { status: 400 });
    assert.throws(() => validateWikiBody(JSON.parse('{"query":"灯塔","__proto__":{"polluted":true}}')), { status: 400 });
    assert.throws(() => validateWikiBody(JSON.parse('{"query":"灯塔","constructor":{}}')), { status: 400 });
    assert.throws(() => validateWikiBody(Object.assign(Object.create(null), { query: '灯塔' })), { status: 400 });
    assert.throws(() => validateWikiBody(['灯塔']), { status: 400 });
    assert.throws(() => validateWikiBody(null), { status: 400 });
    assert.throws(() => validateWikiBody({ query: 123 }), { status: 400 });

    // Invalid lang
    for (const badLang of ['fr', 'ja', '', null, 123, 'ZH']) {
        assert.throws(() => validateWikiBody({ query: '灯塔', lang: badLang }), { status: 400 });
    }
});

// ============================================================================
// 2. resolveWikiTarget (triple-lock & fail closed)
// ============================================================================

test('resolveWikiTarget resolves production defaults and enforces triple-lock stub fail-closed policy', () => {
    const zh = resolveWikiTarget('zh', { NODE_ENV: 'production' });
    assert.equal(zh.mode, 'production');
    assert.equal(zh.url, 'https://zh.wikipedia.org/w/api.php');
    assert.equal(zh.port, 443);

    const en = resolveWikiTarget('en', { NODE_ENV: 'production' });
    assert.equal(en.mode, 'production');
    assert.equal(en.url, 'https://en.wikipedia.org/w/api.php');

    // Production MUST fail closed if ANY stub env var is present (never fall back to public internet!)
    assert.throws(() => resolveWikiTarget('zh', { NODE_ENV: 'production', ST_WIKI_ISOLATED_STUB: '1' }), { status: 500 });
    assert.throws(() => resolveWikiTarget('zh', { NODE_ENV: 'production', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:9000' }), { status: 500 });
    assert.throws(() => resolveWikiTarget('zh', {
        NODE_ENV: 'production',
        ST_WIKI_ISOLATED_STUB: '1',
        ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:9000',
    }), { status: 500 });

    // Test mode with no override resolves production target
    assert.equal(resolveWikiTarget('zh', { NODE_ENV: 'test' }).url, 'https://zh.wikipedia.org/w/api.php');
    assert.equal(resolveWikiTarget('en', { ST_TEST_MODE: '1' }).url, 'https://en.wikipedia.org/w/api.php');

    // Test mode with valid triple-lock
    const stub4 = resolveWikiTarget('zh', {
        NODE_ENV: 'test',
        ST_WIKI_ISOLATED_STUB: '1',
        ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:8765',
    });
    assert.equal(stub4.mode, 'stub');
    assert.equal(stub4.url, 'http://127.0.0.1:8765/w/api.php');
    assert.equal(stub4.hostname, '127.0.0.1');
    assert.equal(stub4.port, 8765);

    const stub6 = resolveWikiTarget('en', {
        ST_TEST_MODE: '1',
        ST_WIKI_ISOLATED_STUB: '1',
        ST_WIKI_STUB_ORIGIN: 'http://[::1]:65535',
    });
    assert.equal(stub6.mode, 'stub');
    assert.equal(stub6.url, 'http://[::1]:65535/w/api.php');
    assert.equal(stub6.hostname, '::1');
    assert.equal(stub6.port, 65535);

    // Test mode with missing/invalid locks MUST fail closed (never fall back to public internet!)
    const badEnvCases = [
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1' },
        { NODE_ENV: 'test', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:8080' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: 'true', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:8080' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:8080/' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:8080/w' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:8080?x=1' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:8080#frag' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://user:pass@127.0.0.1:8080' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://localhost:8080' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://192.168.1.5:8080' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'https://127.0.0.1:8080' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:0' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:65536' },
        { NODE_ENV: 'test', ST_WIKI_ISOLATED_STUB: '1', ST_WIKI_STUB_ORIGIN: 'http://127.0.0.1:08080' },
    ];
    for (const badEnv of badEnvCases) {
        assert.throws(() => resolveWikiTarget('zh', badEnv), { status: 500 });
    }
});

// ============================================================================
// 3. isPublicUnicastIp
// ============================================================================

test('isPublicUnicastIp allows public unicast IPs and rejects all private/loopback/reserved/mapped-private ranges', () => {
    for (const good of ['198.35.26.96', '1.1.1.1', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2620:0:861:ed1a::1', '::ffff:198.35.26.96']) {
        assert.equal(isPublicUnicastIp(good), true, `expected public: ${good}`);
    }

    const blocked = [
        '0.0.0.0', '0.1.2.3',
        '10.0.0.1', '10.255.255.254',
        '100.64.0.1', '100.127.255.254',
        '127.0.0.1', '127.0.0.2',
        '169.254.169.254',
        '172.16.0.1', '172.31.255.254',
        '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.0.1',
        '198.18.0.1', '198.51.100.1', '203.0.113.1',
        '224.0.0.1', '240.0.0.1', '255.255.255.255',
        '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'ff02::1',
        '2001:db8::1', '2002:c0a8:0101::1',
        '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:192.168.1.1',
        'not-an-ip', '',
    ];
    for (const bad of blocked) {
        assert.equal(isPublicUnicastIp(bad), false, `expected blocked: ${bad}`);
    }
});

// ============================================================================
// 4. parseWikiPayload & stripWikiSnippet
// ============================================================================

test('parseWikiPayload caps at 5, drops invalid pageids, discards upstream urls, and strips HTML/XSS', () => {
    const cleaned = stripWikiSnippet(
        '<span class="searchmatch">灯塔</span>&quot;菲涅耳&quot; &amp; <script>alert(1)</script><img src=x onerror=alert(1)>&lt;img src=y onerror=2&gt;\u0007安全',
    );
    assert.equal(cleaned, '灯塔"菲涅耳" & 安全');
    assert.doesNotMatch(cleaned, /<script|<img|onerror/i);

    const payload = {
        query: {
            search: [
                { pageid: 0, title: 'Zero', snippet: 'bad', url: 'https://evil.example/0' },
                { pageid: -12, title: 'Neg', snippet: 'bad' },
                { pageid: 1.5, title: 'Float', snippet: 'bad' },
                { pageid: '99', title: 'StringId', snippet: 'bad' },
                { pageid: 101, title: '<b>灯塔</b>', snippet: '<span class="searchmatch">旧式</span>灯塔<script>x()</script>', url: 'javascript:alert(1)' },
                { pageid: 102, title: '钟表', snippet: '整点&amp;报时', link: 'https://evil.example/phish' },
                { pageid: 103, title: '透镜', snippet: '菲涅耳' },
                { pageid: 104, title: '雾笛', snippet: '大雾信号' },
                { pageid: 105, title: '港务', snippet: '航标' },
                { pageid: 106, title: '第六条应被截断', snippet: '超出上限' },
            ],
        },
    };
    const projected = parseWikiPayload(payload, 'zh');
    assert.equal(projected.results.length, 5);
    assert.deepEqual(projected.results[0], {
        title: '灯塔',
        snippet: '旧式灯塔',
        url: 'https://zh.wikipedia.org/?curid=101',
    });
    assert.equal(projected.results[1].url, 'https://zh.wikipedia.org/?curid=102');
    assert.equal(projected.results[1].snippet, '整点&报时');

    const enProjected = parseWikiPayload({ query: { search: [{ pageid: 777, title: 'Lighthouse', snippet: 'Optical' }] } }, 'en');
    assert.equal(enProjected.results[0].url, 'https://en.wikipedia.org/?curid=777');

    // Empty search vs upstream error
    assert.deepEqual(parseWikiPayload({ query: { search: [] } }, 'zh'), { results: [] });
    assert.throws(() => parseWikiPayload({ error: { code: 'badquery', info: 'Invalid' } }, 'zh'), { status: 502 });
});

// ============================================================================
// 5. createWikiRouter HTTP guards, SSRF/DNS batching, streaming cap, rate limits
// ============================================================================

test('createWikiRouter enforces CSRF disable, method, same-origin, Content-Encoding, Content-Type, and 4 KiB limit', async t => {
    let fetchCalls = 0;
    const makeApp = (opts = {}) => {
        const app = express();
        app.use((req, _res, next) => {
            req.user = { handle: req.headers['x-test-user'] || 'alice' };
            next();
        });
        app.use('/api/search/wiki', createWikiRouter({
            csrfEnabled: true,
            env: { NODE_ENV: 'production' },
            lookupImpl: async () => [{ address: '198.35.26.96', family: 4 }],
            fetchImpl: async () => {
                fetchCalls++;
                return new Response(JSON.stringify({ query: { search: [{ pageid: 1, title: '灯塔', snippet: '摘录' }] } }), {
                    status: 200,
                    headers: { 'content-type': 'application/json; charset=utf-8' },
                });
            },
            ...opts,
        }));
        return app;
    };

    // CSRF disabled -> 403 before body parsing
    const disabled = await startServer(makeApp({ csrfEnabled: false }), t);
    const resDisabled = await rawRequest({
        port: disabled.port,
        headers: { 'Content-Type': 'text/plain' },
        body: 'not-even-json',
    });
    assert.equal(resDisabled.status, 403);
    assert.equal(resDisabled.json?.error?.code, 'wiki-disabled-without-csrf');
    assert.equal(fetchCalls, 0);

    // Enabled router
    const enabled = await startServer(makeApp(), t);

    // Non-POST -> 405
    for (const method of ['GET', 'PUT', 'DELETE']) {
        const res = await rawRequest({ port: enabled.port, method });
        assert.equal(res.status, 405);
        assert.equal(res.headers.allow, 'POST');
    }

    // Cross-origin & Sec-Fetch-Site guards
    for (const headers of [
        { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
        { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-site' },
        { 'Content-Type': 'application/json', 'Origin': 'https://evil.example' },
        { 'Content-Type': 'application/json', 'Origin': 'null' },
        { 'Content-Type': 'application/json', 'Origin': `https://127.0.0.1:${enabled.port}` },
        { 'Content-Type': 'application/json', 'Origin': `http://127.0.0.1:${enabled.port}/extra` },
    ]) {
        const res = await rawRequest({ port: enabled.port, headers, body: JSON.stringify({ query: '灯塔' }) });
        assert.equal(res.status, 403, `expected 403 for ${JSON.stringify(headers)}`);
    }

    // Compressed request body -> 415
    const gzReq = zlib.gzipSync(Buffer.from(JSON.stringify({ query: '灯塔' })));
    const resCompressed = await rawRequest({
        port: enabled.port,
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
        body: gzReq,
    });
    assert.equal(resCompressed.status, 415);

    // Non-JSON Content-Type -> 415
    for (const ct of [undefined, 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain', 'application/json; charset=latin1']) {
        const headers = ct ? { 'Content-Type': ct } : {};
        const res = await rawRequest({ port: enabled.port, headers, body: JSON.stringify({ query: '灯塔' }) });
        assert.equal(res.status, 415, `expected 415 for Content-Type=${ct}`);
    }

    // > 4 KiB payload -> 413
    const hugeBody = JSON.stringify({ query: 'a'.repeat(5000) });
    const resHuge = await rawRequest({
        port: enabled.port,
        headers: { 'Content-Type': 'application/json' },
        body: hugeBody,
    });
    assert.equal(resHuge.status, 413);

    // Invalid JSON -> 400 (and never echoes raw query)
    const secretQuery = 'SUPER_PRIVATE_UNPARSED_TOKEN_991';
    const resBadJson = await rawRequest({
        port: enabled.port,
        headers: { 'Content-Type': 'application/json' },
        body: `{"query":"${secretQuery}`,
    });
    assert.equal(resBadJson.status, 400);
    assert.ok(!resBadJson.text.includes(secretQuery));

    // Valid same-origin POST with charset=utf-8 -> 200
    const resOk = await rawRequest({
        port: enabled.port,
        headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            'Origin': enabled.origin,
            'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ query: '灯塔', lang: 'zh' }),
    });
    assert.equal(resOk.status, 200);
    assert.deepEqual(resOk.json, {
        results: [{ title: '灯塔', snippet: '摘录', url: 'https://zh.wikipedia.org/?curid=1' }],
    });
    assert.equal(fetchCalls, 1);
});

test('createWikiRouter rejects mixed public+private DNS results, redirects, upstream error/MIME, and leaks zero sensitive headers', async t => {
    let fetchCalls = 0;
    const mixedApp = express();
    mixedApp.use('/api/search/wiki', createWikiRouter({
        env: { NODE_ENV: 'production' },
        lookupImpl: async () => [
            { address: '198.35.26.96', family: 4 },
            { address: '127.0.0.1', family: 4 },
        ],
        fetchImpl: async () => {
            fetchCalls++;
            return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        },
    }));
    const mixedSrv = await startServer(mixedApp, t);
    const mixedRes = await rawRequest({
        port: mixedSrv.port,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '灯塔' }),
    });
    assert.equal(mixedRes.status, 502);
    assert.equal(fetchCalls, 0);

    // Test redirect, upstream error JSON, wrong MIME, 429, and outbound headers hygiene
    let nextResponse;
    let lastOutbound = null;
    const app = express();
    app.use('/api/search/wiki', createWikiRouter({
        env: { NODE_ENV: 'production' },
        lookupImpl: async () => [{ address: '198.35.26.96', family: 4 }],
        fetchImpl: async (url, init) => {
            lastOutbound = { url, init };
            return nextResponse();
        },
    }));
    const srv = await startServer(app, t);

    // 302 redirect -> 502
    nextResponse = () => new Response('', { status: 302, headers: { location: 'https://evil.example/' } });
    let res = await rawRequest({
        port: srv.port,
        headers: {
            'Content-Type': 'application/json',
            'Cookie': 'session=secret-cookie',
            'Authorization': 'Bearer secret-token',
            'X-API-Key': 'secret-key',
        },
        body: JSON.stringify({ query: '灯塔', lang: 'zh' }),
    });
    assert.equal(res.status, 502);
    assert.equal(lastOutbound.init.method, 'GET');
    assert.equal(lastOutbound.init.redirect, 'manual');
    const outKeys = Object.keys(lastOutbound.init.headers).map(k => k.toLowerCase());
    assert.deepEqual(outKeys.sort(), ['accept', 'accept-encoding', 'user-agent']);
    assert.equal(lastOutbound.init.headers['User-Agent'], WIKI_USER_AGENT);
    assert.ok(!JSON.stringify(lastOutbound.init.headers).includes('secret-'));

    // Upstream 200 with { error: ... } -> 502
    nextResponse = () => new Response(JSON.stringify({ error: { code: 'internal_api_error' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
    res = await rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: '灯塔' }) });
    assert.equal(res.status, 502);

    // Upstream wrong MIME -> 502
    nextResponse = () => new Response('<html>blocked</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    res = await rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: '灯塔' }) });
    assert.equal(res.status, 502);

    // Upstream 429 -> 429
    nextResponse = () => new Response('{}', { status: 429, headers: { 'content-type': 'application/json' } });
    res = await rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: '灯塔' }) });
    assert.equal(res.status, 429);
});

test('createWikiRouter enforces exact 512 KiB decompressed streaming cap (524288 PASS vs 524289 ABORT 502, plain & gzip) over real loopback stub', async t => {
    const exactOkBuf = buildExactSizeWikiJson(WIKI_MAX_RESPONSE_BYTES);
    const overByOneBuf = buildExactSizeWikiJson(WIKI_MAX_RESPONSE_BYTES + 1);
    const exactOkGz = zlib.gzipSync(exactOkBuf);
    const overByOneGz = zlib.gzipSync(overByOneBuf);

    let stubMode = 'plain-ok';
    const seenStubRequests = [];

    // Real ephemeral loopback stub HTTP server — exercises pinnedHttpGet with NO fetchImpl!
    const stub = await startServer((req, res) => {
        seenStubRequests.push({ url: req.url, method: req.method, headers: req.headers });
        if (stubMode === 'plain-ok') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(exactOkBuf);
        } else if (stubMode === 'plain-over') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            // Stream in small chunks so abort happens mid-stream
            res.write(overByOneBuf.subarray(0, 262144));
            res.end(overByOneBuf.subarray(262144));
        } else if (stubMode === 'gzip-ok') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
            res.end(exactOkGz);
        } else if (stubMode === 'gzip-over') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
            res.end(overByOneGz);
        }
    }, t);

    const app = express();
    app.use('/api/search/wiki', createWikiRouter({
        env: {
            NODE_ENV: 'test',
            ST_WIKI_ISOLATED_STUB: '1',
            ST_WIKI_STUB_ORIGIN: stub.origin,
        },
    }));
    const apiSrv = await startServer(app, t);

    // 1) Plain 524,288 bytes -> 200 PASS
    stubMode = 'plain-ok';
    let res = await rawRequest({
        port: apiSrv.port,
        headers: { 'Content-Type': 'application/json', 'Cookie': 'sid=must-not-forward' },
        body: JSON.stringify({ query: '灯塔', lang: 'zh' }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.results.length, 1);
    assert.equal(res.json.results[0].url, 'https://zh.wikipedia.org/?curid=42');

    // Verify exact MediaWiki query string & zero leaked cookies on real loopback stub
    const stubReq = seenStubRequests[0];
    assert.equal(stubReq.method, 'GET');
    const parsedStubUrl = new URL(stubReq.url, stub.origin);
    assert.equal(parsedStubUrl.pathname, '/w/api.php');
    assert.deepEqual(Object.fromEntries(parsedStubUrl.searchParams.entries()), {
        action: 'query',
        list: 'search',
        srlimit: '5',
        format: 'json',
        utf8: '1',
        srsearch: '灯塔',
    });
    assert.equal(stubReq.headers.cookie, undefined);
    assert.equal(stubReq.headers.authorization, undefined);
    assert.equal(stubReq.headers['user-agent'], WIKI_USER_AGENT);

    // 2) Plain 524,289 bytes -> 502 ABORTED with zero partial results
    stubMode = 'plain-over';
    res = await rawRequest({
        port: apiSrv.port,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '灯塔' }),
    });
    assert.equal(res.status, 502);
    assert.equal(res.json?.error?.code, 'wiki-upstream-too-large');
    assert.equal(res.json?.results, undefined);

    // 3) Gzipped 524,288 decompressed bytes -> 200 PASS
    stubMode = 'gzip-ok';
    res = await rawRequest({
        port: apiSrv.port,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '灯塔', lang: 'en' }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.results[0].url, 'https://en.wikipedia.org/?curid=42');

    // 4) Gzipped 524,289 decompressed bytes -> 502 ABORTED with zero partial results
    stubMode = 'gzip-over';
    res = await rawRequest({
        port: apiSrv.port,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '灯塔' }),
    });
    assert.equal(res.status, 502);
    assert.equal(res.json?.error?.code, 'wiki-upstream-too-large');
    assert.equal(res.json?.results, undefined);
});

test('createWikiRouter enforces per-user, global, and concurrent rate limits with zero automatic retry', async t => {
    let clock = 1_000_000;
    let fetchCalls = 0;
    let releaseFirst;
    const firstHold = new Promise(resolve => { releaseFirst = resolve; });

    const app = express();
    app.use((req, _res, next) => {
        req.user = { handle: req.headers['x-test-user'] || 'alice' };
        next();
    });
    app.use('/api/search/wiki', createWikiRouter({
        env: { NODE_ENV: 'production' },
        now: () => clock,
        rateLimit: { userPerMin: 2, globalPerMin: 3, maxConcurrent: 1 },
        lookupImpl: async () => [{ address: '198.35.26.96', family: 4 }],
        fetchImpl: async () => {
            fetchCalls++;
            if (fetchCalls === 1) await firstHold;
            return {
                status: 200,
                headers: { 'content-type': 'application/json' },
                body: Readable.from([Buffer.from(JSON.stringify({ query: { search: [] } }))]),
            };
        },
    }));
    const srv = await startServer(app, t);

    // Concurrency limit (maxConcurrent = 1): second concurrent request immediately gets 429
    const p1 = rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' }, body: JSON.stringify({ query: 'q1' }) });
    // Wait a tick so p1 enters fetchImpl
    await new Promise(resolve => setTimeout(resolve, 20));
    const concurrentRes = await rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json', 'x-test-user': 'bob' }, body: JSON.stringify({ query: 'q2' }) });
    assert.equal(concurrentRes.status, 429);
    assert.equal(concurrentRes.json?.error?.code, 'wiki-concurrency-limit');
    releaseFirst();
    assert.equal((await p1).status, 200);

    // Per-user limit (alice: 2nd passes, 3rd -> 429)
    assert.equal((await rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' }, body: JSON.stringify({ query: 'q2' }) })).status, 200);
    const userLimitRes = await rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' }, body: JSON.stringify({ query: 'q3' }) });
    assert.equal(userLimitRes.status, 429);

    // Global limit (globalPerMin = 3: bob gets 3rd slot, carol gets 429)
    assert.equal((await rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json', 'x-test-user': 'bob' }, body: JSON.stringify({ query: 'q3' }) })).status, 200);
    const globalLimitRes = await rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json', 'x-test-user': 'carol' }, body: JSON.stringify({ query: 'q4' }) });
    assert.equal(globalLimitRes.status, 429);

    // Advancing sliding window > 60s restores quota
    clock += 60_001;
    assert.equal((await rawRequest({ port: srv.port, headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' }, body: JSON.stringify({ query: 'q5' }) })).status, 200);
    assert.equal(fetchCalls, 4);
});

test('M3: createWikiRouter returns terminal 404 for /api/search/wiki/* without reading body or falling through to 500mb parser, preserving root & sibling routes', async t => {
    let fetchCalls = 0;
    let genericParserHits = 0;

    const app = express();
    app.use((req, _res, next) => {
        req.user = { handle: 'alice' };
        next();
    });
    app.use('/api/search/wiki', createWikiRouter({
        csrfEnabled: true,
        env: { NODE_ENV: 'production' },
        lookupImpl: async () => [{ address: '198.35.26.96', family: 4 }],
        fetchImpl: async () => {
            fetchCalls++;
            return new Response(JSON.stringify({ query: { search: [{ pageid: 9, title: '灯塔', snippet: '光学' }] } }), {
                status: 200,
                headers: { 'content-type': 'application/json; charset=utf-8' },
            });
        },
    }));

    // Sentinel 500mb generic parser mounted AFTER /api/search/wiki (mirrors server-main.js)
    const genericJson = express.json({ limit: '500mb' });
    app.use((req, res, next) => {
        genericParserHits++;
        return genericJson(req, res, next);
    });
    app.post('/api/search/sibling', (req, res) => {
        res.status(200).json({ ok: true, echo: req.body?.ping || '' });
    });

    const srv = await startServer(app, t);

    // 1) Nested path GET & POST -> 404, 0 generic parser hits, 0 upstream hits
    const getNested = await rawRequest({ port: srv.port, method: 'GET', path: '/api/search/wiki/extra/nested' });
    assert.equal(getNested.status, 404);
    assert.equal(getNested.json?.error?.code, 'not-found');

    const postNested = await rawRequest({
        port: srv.port,
        method: 'POST',
        path: '/api/search/wiki/extra/nested',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '灯塔' }),
    });
    assert.equal(postNested.status, 404);
    assert.equal(postNested.json?.error?.code, 'not-found');

    // 2) Malformed JSON sent to nested path -> 404 (body NOT parsed!), 0 generic parser hits
    const malformedNested = await rawRequest({
        port: srv.port,
        method: 'POST',
        path: '/api/search/wiki/extra/nested',
        headers: { 'Content-Type': 'application/json' },
        body: '{"broken-json',
    });
    assert.equal(malformedNested.status, 404);
    assert.equal(malformedNested.json?.error?.code, 'not-found');

    // 3) Huge chunked requests (>4 KiB and >100 KiB) sent to nested path -> 404, 0 generic parser hits, 0 upstream hits
    for (const totalBytes of [8 * 1024, 128 * 1024]) {
        const res = await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port: srv.port,
                method: 'POST',
                path: '/api/search/wiki/extra/nested',
                headers: {
                    'Content-Type': 'application/json',
                    'Transfer-Encoding': 'chunked',
                },
            }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try { json = JSON.parse(text); } catch { /* ignore */ }
                    resolve({ status: res.statusCode, text, json });
                });
            });
            req.on('error', err => {
                // Server may close socket early once 404 is sent without reading huge body
                if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') reject(err);
            });
            const chunk = 'a'.repeat(4096);
            let sent = 0;
            while (sent < totalBytes && !req.destroyed) {
                req.write(chunk);
                sent += chunk.length;
            }
            req.end();
        });
        assert.equal(res.status, 404);
        assert.equal(res.json?.error?.code, 'not-found');
    }

    assert.equal(genericParserHits, 0);
    assert.equal(fetchCalls, 0);

    // 4) Root path exact 4096 bytes valid JSON enters validation (200), 4097 bytes returns 413
    const baseJson = '{"query":"灯塔","lang":"zh"}';
    const exact4096 = `${' '.repeat(4096 - Buffer.byteLength(baseJson))}${baseJson}`;
    assert.equal(Buffer.byteLength(exact4096), 4096);
    const res4096 = await rawRequest({
        port: srv.port,
        path: '/api/search/wiki',
        headers: { 'Content-Type': 'application/json', 'Origin': srv.origin, 'Sec-Fetch-Site': 'same-origin' },
        body: exact4096,
    });
    assert.equal(res4096.status, 200);
    assert.equal(fetchCalls, 1);

    const over4097 = ` ${exact4096}`;
    assert.equal(Buffer.byteLength(over4097), 4097);
    const res4097 = await rawRequest({
        port: srv.port,
        path: '/api/search/wiki',
        headers: { 'Content-Type': 'application/json', 'Origin': srv.origin, 'Sec-Fetch-Site': 'same-origin' },
        body: over4097,
    });
    assert.equal(res4097.status, 413);
    assert.equal(genericParserHits, 0);

    // 5) Root 405 / 415 / 403 and sibling /api/search/* route remain intact
    assert.equal((await rawRequest({ port: srv.port, method: 'GET', path: '/api/search/wiki' })).status, 405);
    assert.equal((await rawRequest({ port: srv.port, path: '/api/search/wiki', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await rawRequest({ port: srv.port, path: '/api/search/wiki', headers: { 'Content-Type': 'application/json', 'Origin': 'https://evil.example' }, body: baseJson })).status, 403);

    const siblingRes = await rawRequest({
        port: srv.port,
        path: '/api/search/sibling',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ping: 'pong' }),
    });
    assert.equal(siblingRes.status, 200);
    assert.deepEqual(siblingRes.json, { ok: true, echo: 'pong' });
    assert.equal(genericParserHits, 1);
});

// ============================================================================
// 6. Frontend actions, privateHints, and research panel regression tests
// ============================================================================

test('privateHints supports includeLinkedFacts: true while preserving default false behavior', () => {
    const draft = {
        title: '雾港旧事',
        characters: [{ id: 'lin', name: '林舟' }],
        writing: {
            brief: '',
            scenes: [{ id: 's1', title: '开篇', text: '潮声渐起。' }],
            research: {
                facts: [
                    {
                        id: 'f1',
                        kind: 'canon',
                        text: '黑曜石印章藏在暗格里',
                        quote: '灯塔底层的暗格刻着双鱼纹',
                        url: 'https://zh.wikipedia.org/?curid=999',
                    },
                ],
            },
        },
    };

    // Default behavior skips linked facts (with url)
    assert.deepEqual(privateHints('黑曜石印章藏在暗格里是什么含义？', draft), []);
    // Strict mode (wiki) checks ALL facts including ones with url
    assert.deepEqual(privateHints('黑曜石印章藏在暗格里是什么含义？', draft, { includeLinkedFacts: true }), ['与稿件或设定重合的文字']);
    assert.deepEqual(privateHints('灯塔底层的暗格刻着双鱼纹是真的吗？', draft, { includeLinkedFacts: true }), ['与稿件或设定重合的文字']);
    assert.deepEqual(privateHints('菲涅耳透镜的发明年代？', draft, { includeLinkedFacts: true }), []);
});

test('writing actions support wiki search, block writeSearchKey("wiki"), and preserve tavily/serpapi compatibility', async () => {
    // Keep tavily first for backward compatibility with existing E2E tests
    assert.deepEqual([...searchProviders.keys()], ['tavily', 'serpapi', 'wiki']);
    assert.equal(keyedSearchProviders.has('tavily'), true);
    assert.equal(keyedSearchProviders.has('serpapi'), true);
    assert.equal(keyedSearchProviders.has('wiki'), false);

    const calls = [];
    const actions = createWritingActions({
        apiFetch: async (path, options) => {
            calls.push({ path, options });
            if (path === '/api/search/wiki') {
                return {
                    results: [
                        { title: '菲涅耳透镜', snippet: '用于灯塔的光学透镜。', url: 'https://zh.wikipedia.org/?curid=1234' },
                        { title: 'BadUrl', snippet: 'Keep text drop bad url', url: 'javascript:alert(1)' },
                    ],
                };
            }
            if (path === '/api/search/tavily') {
                return { results: [{ title: 'TavilyTitle', content: 'TavilyBody', url: 'https://example.org/t' }] };
            }
            if (path === '/api/search/serpapi') {
                return { organic_results: [{ title: 'SerpTitle', snippet: 'SerpBody', link: 'https://example.org/s' }] };
            }
            if (path === '/api/secrets/write') {
                return { id: 'secret-1' };
            }
            return null;
        },
    });

    const controller = new AbortController();
    const wikiItems = await actions.searchResearch('wiki', '  菲涅耳透镜  ', { lang: 'en', signal: controller.signal });
    assert.equal(calls[0].path, '/api/search/wiki');
    assert.deepEqual(calls[0].options.body, { query: '菲涅耳透镜', lang: 'en' });
    assert.equal(wikiItems.length, 2);
    assert.equal(wikiItems[0].source, '菲涅耳透镜');
    assert.equal(wikiItems[0].quote, '用于灯塔的光学透镜。');
    assert.equal(wikiItems[0].url, 'https://zh.wikipedia.org/?curid=1234');
    assert.equal(wikiItems[1].url, '');

    const tavilyItems = await actions.searchResearch('tavily', 'lighthouse');
    assert.deepEqual(calls[1].options.body, { query: 'lighthouse' });
    assert.equal(tavilyItems[0].source, 'TavilyTitle');
    assert.equal(tavilyItems[0].quote, 'TavilyBody');
    assert.equal(tavilyItems[0].url, 'https://example.org/t');

    const serpItems = await actions.searchResearch('serpapi', 'lighthouse');
    assert.deepEqual(calls[2].options.body, { query: 'lighthouse' });
    assert.equal(serpItems[0].source, 'SerpTitle');
    assert.equal(serpItems[0].quote, 'SerpBody');
    assert.equal(serpItems[0].url, 'https://example.org/s');

    // writeSearchKey rejects wiki without network call
    const beforeCalls = calls.length;
    await assert.rejects(() => actions.writeSearchKey('wiki', 'some-secret'), /无需配置密钥/);
    assert.equal(calls.length, beforeCalls);

    // writeSearchKey still works for tavily & serpapi
    await actions.writeSearchKey('tavily', 'tv-key');
    assert.deepEqual(calls.at(-1).options.body, { key: 'api_key_tavily', value: 'tv-key', activate: true });
});

test('research panel enforces wiki privacy hard-block, unloaded character block, abort/clear on state changes, safe errors, and single-record with undo', async t => {
    const html = renderResearch();
    assert.ok(html.includes('data-research-field="wiki-lang"'));
    assert.ok(html.includes('data-research="wiki-lang-wrap" hidden'));

    // XSS escaping check in renderResults
    const safeHtml = renderResults([{
        source: '<img src=x onerror=alert(1)>',
        quote: '<script>evil()</script>',
        url: 'https://zh.wikipedia.org/?curid=1',
        at: '2026-01-01T00:00:00.000Z',
    }]);
    assert.doesNotMatch(safeHtml, /<img|<script/);
    assert.match(safeHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(safeHtml, /&lt;script&gt;evil\(\)&lt;\/script&gt;/);

    const makePanel = (draft, searchImpl) => {
        const controls = new Map();
        const element = () => ({
            value: '', textContent: '', innerHTML: '', dataset: {}, children: [], validity: {},
            hidden: false, disabled: false,
            classList: { toggle() {} }, addEventListener() {}, replaceChildren() { this.innerHTML = ''; },
            focus() {}, select() {}, close() {}, querySelectorAll: () => [], closest: () => element(),
        });
        const find = selector => {
            if (!controls.has(selector)) controls.set(selector, element());
            return controls.get(selector);
        };
        const confirms = [];
        const prevWin = globalThis.window;
        globalThis.window = { confirm: msg => { confirms.push(msg); return true; } };
        t.after(() => {
            if (prevWin === undefined) delete globalThis.window;
            else globalThis.window = prevWin;
        });

        const view = { draft, connections: [], busy: '', dirty: false, conflict: false };
        const panel = createResearch({
            find,
            view,
            pendingChanged() {},
            changed() { view.dirty = true; },
            api: {
                characters: async () => { throw new Error('load failed'); },
                searchResearch: searchImpl,
                writeSearchKey: async () => { throw new Error('should not be called'); },
            },
        });
        panel.open();
        return {
            panel,
            view,
            confirms,
            field: name => find(`[data-research-field="${name}"]`),
            part: name => find(`[data-research="${name}"]`),
            button: action => find(`[data-research-action="${action}"]`),
            input(name, value) {
                find(`[data-research-field="${name}"]`).value = value;
                panel.handleInput({ value, dataset: { researchField: name } });
            },
            click: (action, id = '', targetExtra = {}) => {
                targetExtra.dataset = { researchId: id };
                return panel.handleAction(action, targetExtra);
            },
        };
    };

    // 1) Unloaded characters hard-block for wiki
    let searchCalls = 0;
    const unloadedWork = {
        id: 'w-unloaded',
        title: '雾港',
        contentRevision: 1,
        writing: {
            kind: 'original',
            brief: '',
            activeSceneId: 's1',
            sources: { characterIds: ['char-1'], worldbookIds: [] },
            scenes: [{ id: 's1', title: '一', text: '正文' }],
            timeline: { id: 'main', name: '主线', checkpoints: [], branches: [] },
        },
    };
    const f1 = makePanel(unloadedWork, async () => { searchCalls++; return []; });
    f1.input('provider', 'wiki');
    assert.equal(f1.button('key').hidden, true);
    assert.equal(f1.part('wiki-lang-wrap').hidden, false);
    f1.field('query').value = '菲涅耳透镜';
    await f1.click('search');
    assert.equal(searchCalls, 0);
    assert.equal(f1.confirms.length, 0);
    assert.match(f1.part('search-status').textContent, /角色名称尚未加载/);

    // 2) Linked fact privacy hard-block for wiki (NO window.confirm bypass!)
    const loadedWork = {
        ...structuredClone(unloadedWork),
        characters: [{ id: 'char-1', name: '林舟' }],
    };
    loadedWork.writing.research = {
        strict: true,
        publicBrief: '',
        aliases: [],
        facts: [{
            id: 'f1',
            kind: 'canon',
            text: '黑曜石密匣机关',
            quote: '',
            url: 'https://zh.wikipedia.org/?curid=888',
            at: '2026-01-01T00:00:00.000Z',
            fromSceneId: '',
            visibleTo: [],
            overrides: '',
        }],
    };
    const signals = [];
    let pendingResolve;
    const f2 = makePanel(loadedWork, async (_provider, _query, opts) => {
        searchCalls++;
        signals.push(opts?.signal);
        return new Promise(resolve => { pendingResolve = resolve; });
    });
    f2.input('provider', 'wiki');
    f2.field('query').value = '黑曜石密匣机关怎么打开';
    await f2.click('search');
    assert.equal(searchCalls, 0);
    assert.equal(f2.confirms.length, 0);
    assert.match(f2.part('search-status').textContent, /已阻断公开百科搜索/);

    // 3) Abort in-flight request & clear results on query edit, wiki-lang change, provider change, branch switch, work switch
    f2.field('query').value = '旧式灯塔光学原理';
    const inflight1 = f2.click('search');
    assert.equal(searchCalls, 1);
    assert.equal(signals[0].aborted, false);
    f2.input('wiki-lang', 'en');
    assert.equal(signals[0].aborted, true);
    pendingResolve([{ source: '陈旧结果', quote: '不应显示', url: 'https://zh.wikipedia.org/?curid=1', at: '2026-01-01T00:00:00.000Z' }]);
    await inflight1;
    assert.equal(f2.part('results').innerHTML, '');

    // Branch switch via refresh() aborts in-flight search & clears results
    f2.field('query').value = '旧式灯塔历史';
    const inflight2 = f2.click('search');
    assert.equal(signals[1].aborted, false);
    loadedWork.writing.timeline.id = 'branch-2';
    f2.panel.refresh();
    assert.equal(signals[1].aborted, true);
    pendingResolve([{ source: '旧分支结果', quote: '不应显示', url: 'https://zh.wikipedia.org/?curid=2', at: '2026-01-01T00:00:00.000Z' }]);
    await inflight2;
    assert.equal(f2.part('results').innerHTML, '');

    // Query edit aborts in-flight search
    f2.field('query').value = '旧式灯塔钟表';
    const inflight3 = f2.click('search');
    assert.equal(signals[2].aborted, false);
    f2.input('query', '旧式灯塔透镜');
    assert.equal(signals[2].aborted, true);
    pendingResolve([]);
    await inflight3;

    // Provider switch aborts in-flight search
    const inflight4 = f2.click('search');
    assert.equal(signals[3].aborted, false);
    f2.input('provider', 'tavily');
    assert.equal(signals[3].aborted, true);
    assert.equal(f2.button('key').hidden, false);
    assert.equal(f2.part('wiki-lang-wrap').hidden, true);
    pendingResolve([]);
    await inflight4;

    // Work switch via reset() aborts in-flight search
    f2.input('provider', 'wiki');
    f2.field('query').value = '旧式灯塔雾笛';
    const inflight5 = f2.click('search');
    assert.equal(signals[4].aborted, false);
    f2.panel.reset();
    assert.equal(signals[4].aborted, true);
    pendingResolve([]);
    await inflight5;

    // 4) Wiki errors NEVER say "密钥"
    for (const status of [400, 403, 413, 415, 429, 502]) {
        const errPanel = makePanel(structuredClone(loadedWork), async () => {
            const err = new Error(`HTTP ${status}`);
            err.status = status;
            throw err;
        });
        errPanel.input('provider', 'wiki');
        errPanel.field('query').value = '旧式灯塔';
        await errPanel.click('search');
        assert.ok(errPanel.part('search-status').textContent.length > 0);
        assert.doesNotMatch(errPanel.part('search-status').textContent, /密钥/);
    }

    // 5) Record once as pending with visibleTo: [] and undo
    const recWork = structuredClone(loadedWork);
    const recPanel = makePanel(recWork, async () => ([{
        source: '菲涅耳透镜',
        quote: '一种阶梯状光学透镜。',
        url: 'https://zh.wikipedia.org/?curid=100',
        at: '2026-01-01T00:00:00.000Z',
    }]));
    recPanel.input('provider', 'wiki');
    recPanel.field('query').value = '菲涅耳透镜';
    await recPanel.click('search');
    const recBtn = { disabled: false, textContent: '记为待确认' };
    await recPanel.click('record', '0', recBtn);
    assert.equal(recBtn.disabled, true);
    assert.equal(recWork.writing.research.facts.length, 2);
    const added = recWork.writing.research.facts[1];
    assert.equal(added.kind, 'pending');
    assert.deepEqual(added.visibleTo, []);
    assert.equal(added.url, 'https://zh.wikipedia.org/?curid=100');
    // Second click on disabled button is ignored
    await recPanel.click('record', '0', recBtn);
    assert.equal(recWork.writing.research.facts.length, 2);
    // Undo restores cleanly
    await recPanel.click('undo');
    assert.equal(recWork.writing.research.facts.length, 1);
});
