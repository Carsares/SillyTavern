import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';
import zlib from 'node:zlib';
import { startIsolatedServer } from './helpers/isolated-server.mjs';

/**
 * Send a raw HTTP request via node:http without mutating or auto-injecting headers.
 */
function rawHttpRequest({ port, method = 'POST', path = '/api/search/wiki', headers = {}, body = null, timeoutMs = 15_000 }) {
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
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try {
                    json = JSON.parse(raw);
                } catch {
                    json = null;
                }
                resolve({
                    status: res.statusCode || 0,
                    headers: res.headers,
                    text: raw,
                    json,
                });
            });
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`rawHttpRequest timed out after ${timeoutMs}ms`));
        });
        req.on('error', reject);

        if (body !== null && body !== undefined) {
            req.write(body);
        }
        req.end();
    });
}

async function fetchCsrfSession(port) {
    const res = await rawHttpRequest({ port, method: 'GET', path: '/csrf-token' });
    assert.equal(res.status, 200, `GET /csrf-token failed: ${res.status}`);
    const setCookies = Array.isArray(res.headers['set-cookie'])
        ? res.headers['set-cookie']
        : res.headers['set-cookie']
            ? [res.headers['set-cookie']]
            : [];
    const cookie = setCookies.map(item => item.split(';', 1)[0]).join('; ');
    const token = String(res.json?.token || '');
    assert.ok(token, 'Expected CSRF token');
    return { token, cookie };
}

function buildSizedWikiJson(targetBytes) {
    const prefix = '{"query":{"search":[{"pageid":777,"title":"ExactSize","snippet":"';
    const suffix = '"}]}}';
    const overhead = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(suffix, 'utf8');
    const padLen = targetBytes - overhead;
    assert.ok(padLen > 0, 'targetBytes too small');
    const payload = prefix + 'x'.repeat(padLen) + suffix;
    assert.equal(Buffer.byteLength(payload, 'utf8'), targetBytes);
    return payload;
}

function createMediaWikiStub() {
    const hits = [];
    let handler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
            query: {
                search: [
                    {
                        pageid: 12345,
                        title: '上海有轨电车',
                        snippet: '<span class="searchmatch">上海</span>第一条有轨电车于 1908 年通车。',
                        url: 'https://evil.example/hijacked',
                    },
                ],
            },
        }));
    };

    const server = http.createServer((req, res) => {
        hits.push({
            method: req.method,
            url: req.url,
            headers: { ...req.headers },
        });
        handler(req, res);
    });

    return {
        hits,
        setHandler(fn) {
            handler = fn;
        },
        resetHits() {
            hits.length = 0;
        },
        async start() {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(0, '127.0.0.1', resolve);
            });
            const addr = server.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            return { port, origin: `http://127.0.0.1:${port}` };
        },
        async close() {
            if (!server.listening) return;
            await new Promise(resolve => server.close(resolve));
        },
    };
}

describe('L1 /api/search/wiki real isolated stack + loopback MediaWiki stub', { timeout: 120_000 }, () => {
    let stub;
    let stubInfo;
    let mainServer;

    before(async () => {
        stub = createMediaWikiStub();
        stubInfo = await stub.start();
        mainServer = await startIsolatedServer({
            extraEnv: {
                ST_TEST_MODE: '1',
                ST_WIKI_ISOLATED_STUB: '1',
                ST_WIKI_STUB_ORIGIN: stubInfo.origin,
            },
        });
    });

    after(async () => {
        await mainServer?.close();
        await stub?.close();
    });

    test('a) enableUserAccounts: true rejects unauthenticated request even with valid CSRF token (403, 0 stub hits)', async () => {
        stub.resetHits();
        const authServer = await startIsolatedServer({
            enableUserAccounts: true,
            extraEnv: {
                ST_TEST_MODE: '1',
                ST_WIKI_ISOLATED_STUB: '1',
                ST_WIKI_STUB_ORIGIN: stubInfo.origin,
            },
        });
        try {
            const { token, cookie } = await fetchCsrfSession(authServer.port);
            const payload = JSON.stringify({ query: '上海电车', lang: 'zh' });
            const res = await rawHttpRequest({
                port: authServer.port,
                headers: {
                    'Host': `127.0.0.1:${authServer.port}`,
                    'Origin': `http://127.0.0.1:${authServer.port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Cookie': cookie,
                    'X-CSRF-Token': token,
                    'Content-Type': 'application/json',
                    'Content-Length': String(Buffer.byteLength(payload)),
                },
                body: payload,
            });
            assert.equal(res.status, 403);
            assert.equal(stub.hits.length, 0);
        } finally {
            await authServer.close();
        }
    });

    test('b) authenticated session rejects missing and wrong CSRF token (403, 0 stub hits)', async () => {
        stub.resetHits();
        const { cookie } = await fetchCsrfSession(mainServer.port);
        const payload = JSON.stringify({ query: '上海电车', lang: 'zh' });
        const baseHeaders = {
            'Host': `127.0.0.1:${mainServer.port}`,
            'Origin': `http://127.0.0.1:${mainServer.port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Cookie': cookie,
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(payload)),
        };

        const missingCsrf = await rawHttpRequest({
            port: mainServer.port,
            headers: baseHeaders,
            body: payload,
        });
        assert.equal(missingCsrf.status, 403);

        const wrongCsrf = await rawHttpRequest({
            port: mainServer.port,
            headers: { ...baseHeaders, 'X-CSRF-Token': 'wrong-token-value' },
            body: payload,
        });
        assert.equal(wrongCsrf.status, 403);
        assert.equal(stub.hits.length, 0);
    });

    test('c) rejects cross-origin Origin and Sec-Fetch-Site: cross-site (403, 0 stub hits)', async () => {
        stub.resetHits();
        const { token, cookie } = await fetchCsrfSession(mainServer.port);
        const payload = JSON.stringify({ query: '上海电车', lang: 'zh' });
        const baseHeaders = {
            'Host': `127.0.0.1:${mainServer.port}`,
            'Cookie': cookie,
            'X-CSRF-Token': token,
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(payload)),
        };

        const badOrigin = await rawHttpRequest({
            port: mainServer.port,
            headers: { ...baseHeaders, 'Origin': 'https://evil.example', 'Sec-Fetch-Site': 'same-origin' },
            body: payload,
        });
        assert.equal(badOrigin.status, 403);
        assert.equal(badOrigin.json?.error?.code, 'cross-origin-forbidden');

        const badFetchSite = await rawHttpRequest({
            port: mainServer.port,
            headers: { ...baseHeaders, 'Origin': `http://127.0.0.1:${mainServer.port}`, 'Sec-Fetch-Site': 'cross-site' },
            body: payload,
        });
        assert.equal(badFetchSite.status, 403);
        assert.equal(badFetchSite.json?.error?.code, 'cross-origin-forbidden');
        assert.equal(stub.hits.length, 0);
    });

    test('d) disableCsrfProtection: true fails closed with 403 and 0 stub hits', async () => {
        stub.resetHits();
        const noCsrfServer = await startIsolatedServer({
            disableCsrfProtection: true,
            extraEnv: {
                ST_TEST_MODE: '1',
                ST_WIKI_ISOLATED_STUB: '1',
                ST_WIKI_STUB_ORIGIN: stubInfo.origin,
            },
        });
        try {
            const payload = JSON.stringify({ query: '上海电车', lang: 'zh' });
            const res = await rawHttpRequest({
                port: noCsrfServer.port,
                headers: {
                    'Host': `127.0.0.1:${noCsrfServer.port}`,
                    'Origin': `http://127.0.0.1:${noCsrfServer.port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Content-Type': 'application/json',
                    'Content-Length': String(Buffer.byteLength(payload)),
                },
                body: payload,
            });
            assert.equal(res.status, 403);
            assert.equal(res.json?.error?.code, 'wiki-disabled-without-csrf');
            assert.equal(stub.hits.length, 0);
        } finally {
            await noCsrfServer.close();
        }
    });

    test('e) rejects gzip request body (415), form/multipart Content-Type (415), and >4 KiB body (413) with 0 stub hits', async () => {
        stub.resetHits();
        const { token, cookie } = await fetchCsrfSession(mainServer.port);
        const common = {
            'Host': `127.0.0.1:${mainServer.port}`,
            'Origin': `http://127.0.0.1:${mainServer.port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Cookie': cookie,
            'X-CSRF-Token': token,
        };

        const gzippedBody = zlib.gzipSync(Buffer.from(JSON.stringify({ query: '上海电车', lang: 'zh' })));
        const gzipRes = await rawHttpRequest({
            port: mainServer.port,
            headers: {
                ...common,
                'Content-Encoding': 'gzip',
                'Content-Type': 'application/json',
                'Content-Length': String(gzippedBody.length),
            },
            body: gzippedBody,
        });
        assert.equal(gzipRes.status, 415);

        const formBody = 'query=test';
        const formRes = await rawHttpRequest({
            port: mainServer.port,
            headers: {
                ...common,
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': String(Buffer.byteLength(formBody)),
            },
            body: formBody,
        });
        assert.equal(formRes.status, 415);

        const multiBody = '------bound\r\nContent-Disposition: form-data; name="query"\r\n\r\ntest\r\n------bound--\r\n';
        const multiRes = await rawHttpRequest({
            port: mainServer.port,
            headers: {
                ...common,
                'Content-Type': 'multipart/form-data; boundary=----bound',
                'Content-Length': String(Buffer.byteLength(multiBody)),
            },
            body: multiBody,
        });
        assert.equal(multiRes.status, 415);

        const hugeBody = JSON.stringify({ query: 'a'.repeat(5000) });
        assert.ok(Buffer.byteLength(hugeBody) > 4096);
        const tooLargeRes = await rawHttpRequest({
            port: mainServer.port,
            headers: {
                ...common,
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(hugeBody)),
            },
            body: hugeBody,
        });
        assert.equal(tooLargeRes.status, 413);
        assert.equal(stub.hits.length, 0);
    });

    test('f) valid same-origin JSON request hits stub with exact GET query, zero Cookie/Authorization, and canonical curid URLs', async () => {
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
                query: {
                    search: [
                        {
                            pageid: 24680,
                            title: '上海有轨电车',
                            snippet: '<span class="searchmatch">上海</span>第一条有轨电车于 1908 年通车。',
                            url: 'https://evil.example/should-be-discarded',
                        },
                    ],
                },
            }));
        });

        const { token, cookie } = await fetchCsrfSession(mainServer.port);
        const payload = JSON.stringify({ query: '上海有轨电车', lang: 'zh' });
        const res = await rawHttpRequest({
            port: mainServer.port,
            headers: {
                'Host': `127.0.0.1:${mainServer.port}`,
                'Origin': `http://127.0.0.1:${mainServer.port}`,
                'Sec-Fetch-Site': 'same-origin',
                'Cookie': cookie,
                'X-CSRF-Token': token,
                'Authorization': 'Bearer should-never-forward',
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': String(Buffer.byteLength(payload)),
            },
            body: payload,
        });

        assert.equal(res.status, 200);
        assert.equal(stub.hits.length, 1);
        const hit = stub.hits[0];
        assert.equal(hit.method, 'GET');
        const parsedUrl = new URL(hit.url, stubInfo.origin);
        assert.equal(parsedUrl.pathname, '/w/api.php');
        assert.equal(parsedUrl.searchParams.get('action'), 'query');
        assert.equal(parsedUrl.searchParams.get('list'), 'search');
        assert.equal(parsedUrl.searchParams.get('srlimit'), '5');
        assert.equal(parsedUrl.searchParams.get('format'), 'json');
        assert.equal(parsedUrl.searchParams.get('utf8'), '1');
        assert.equal(parsedUrl.searchParams.get('srsearch'), '上海有轨电车');
        assert.equal([...parsedUrl.searchParams.keys()].length, 6);
        assert.equal(hit.headers.cookie, undefined);
        assert.equal(hit.headers.authorization, undefined);

        assert.deepEqual(res.json, {
            results: [
                {
                    title: '上海有轨电车',
                    snippet: '上海第一条有轨电车于 1908 年通车。',
                    url: 'https://zh.wikipedia.org/?curid=24680',
                },
            ],
        });
    });

    test('g) upstream failure modes over real loopback stub', async () => {
        const { token, cookie } = await fetchCsrfSession(mainServer.port);
        const postWiki = async (query, lang = 'zh') => {
            const payload = JSON.stringify({ query, lang });
            return rawHttpRequest({
                port: mainServer.port,
                headers: {
                    'Host': `127.0.0.1:${mainServer.port}`,
                    'Origin': `http://127.0.0.1:${mainServer.port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Cookie': cookie,
                    'X-CSRF-Token': token,
                    'Content-Type': 'application/json',
                    'Content-Length': String(Buffer.byteLength(payload)),
                },
                body: payload,
            });
        };

        // 1. 302 redirect -> 502
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(302, { Location: `${stubInfo.origin}/other` });
            res.end();
        });
        const redirectRes = await postWiki('redirect test');
        assert.equal(redirectRes.status, 502);
        assert.equal(stub.hits.length, 1);

        // 2. upstream 429 -> 429 with hit count === 1 (no auto-retry)
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'too many requests' }));
        });
        const rateRes = await postWiki('rate limit test');
        assert.equal(rateRes.status, 429);
        assert.equal(stub.hits.length, 1);

        // 3. HTTP 200 with { error: { code: "badquery" } } -> 502
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'badquery', info: 'Invalid query' } }));
        });
        const apiErrRes = await postWiki('api error test');
        assert.equal(apiErrRes.status, 502);

        // 4. wrong MIME text/html -> 502
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body>not json</body></html>');
        });
        const htmlRes = await postWiki('wrong mime test');
        assert.equal(htmlRes.status, 502);

        // 5. abrupt mid-stream drop -> 502
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.write('{"query":{"search":[{"pageid":1,"title":"part"');
            setTimeout(() => res.socket?.destroy(), 20);
        });
        const dropRes = await postWiki('abrupt drop test');
        assert.equal(dropRes.status, 502);

        // 6. exact 512 KiB (524288 B) -> 200
        const exact512 = buildSizedWikiJson(524288);
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(exact512);
        });
        const exactRes = await postWiki('exact 512k test');
        assert.equal(exactRes.status, 200);
        assert.equal(exactRes.json?.results?.length, 1);
        assert.equal(exactRes.json.results[0].url, 'https://zh.wikipedia.org/?curid=777');

        // 7. 524289 B chunked plain -> 502 with zero partial results
        const over512 = buildSizedWikiJson(524289);
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Transfer-Encoding': 'chunked',
            });
            const half = Math.floor(over512.length / 2);
            res.write(over512.slice(0, half));
            setTimeout(() => {
                if (!res.destroyed) res.end(over512.slice(half));
            }, 15);
        });
        const chunkedOverRes = await postWiki('over 512k chunked test');
        assert.equal(chunkedOverRes.status, 502);
        assert.equal(chunkedOverRes.json?.results, undefined);
        assert.equal(chunkedOverRes.json?.error?.code, 'wiki-upstream-too-large');

        // 8. 524289 B gzipped -> 502 with zero partial results
        const gzippedOver512 = zlib.gzipSync(Buffer.from(over512, 'utf8'));
        assert.ok(gzippedOver512.length < 10_000, 'Expected compressed size to be far smaller than 512 KiB');
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Encoding': 'gzip',
            });
            res.end(gzippedOver512);
        });
        const gzipOverRes = await postWiki('over 512k gzip test');
        assert.equal(gzipOverRes.status, 502);
        assert.equal(gzipOverRes.json?.results, undefined);
        assert.equal(gzipOverRes.json?.error?.code, 'wiki-upstream-too-large');

        // 9. slow-stream client disconnect aborts upstream fetch
        stub.resetHits();
        let upstreamReceivedResolve;
        let upstreamAbortedResolve;
        const upstreamReceived = new Promise(resolve => { upstreamReceivedResolve = resolve; });
        const upstreamAborted = new Promise(resolve => { upstreamAbortedResolve = resolve; });
        stub.setHandler((req, res) => {
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Transfer-Encoding': 'chunked',
            });
            res.write('{"query":{"search":[');
            upstreamReceivedResolve();
            const markClosed = () => upstreamAbortedResolve(true);
            req.once('close', markClosed);
            res.once('close', markClosed);
        });

        const abortPayload = JSON.stringify({ query: 'client abort test', lang: 'zh' });
        const clientReq = http.request({
            hostname: '127.0.0.1',
            port: mainServer.port,
            method: 'POST',
            path: '/api/search/wiki',
            headers: {
                'Host': `127.0.0.1:${mainServer.port}`,
                'Origin': `http://127.0.0.1:${mainServer.port}`,
                'Sec-Fetch-Site': 'same-origin',
                'Cookie': cookie,
                'X-CSRF-Token': token,
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(abortPayload)),
            },
        });
        clientReq.on('error', () => {});
        clientReq.write(abortPayload);
        clientReq.end();

        await upstreamReceived;
        clientReq.destroy();
        const closedOnDisconnect = await Promise.race([
            upstreamAborted,
            new Promise(resolve => setTimeout(() => resolve(false), 3000)),
        ]);
        assert.equal(closedOnDisconnect, true, 'Upstream stream should abort when client disconnects');

        // 10. slow upstream hits 8s timeout and aborts -> 502
        stub.resetHits();
        let timeoutUpstreamClosedResolve;
        const timeoutUpstreamClosed = new Promise(resolve => { timeoutUpstreamClosedResolve = resolve; });
        stub.setHandler((req, res) => {
            const keepAliveTimer = setTimeout(() => {
                if (!res.writableEnded && !res.destroyed) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end('{"query":{"search":[]}}');
                }
            }, 15_000);
            keepAliveTimer.unref?.();
            const onClose = () => {
                clearTimeout(keepAliveTimer);
                timeoutUpstreamClosedResolve(true);
            };
            req.once('close', onClose);
            res.once('close', onClose);
        });

        const timeoutRes = await postWiki('slow timeout test');
        assert.equal(timeoutRes.status, 502);
        assert.equal(timeoutRes.json?.error?.code, 'wiki-upstream-timeout');
        const closedOnTimeout = await Promise.race([
            timeoutUpstreamClosed,
            new Promise(resolve => setTimeout(() => resolve(false), 3000)),
        ]);
        assert.equal(closedOnTimeout, true, 'Upstream request should abort on timeout');
    });

    test('h) misconfigured stub env (ST_TEST_MODE=1, ST_WIKI_ISOLATED_STUB=1, missing ST_WIKI_STUB_ORIGIN) fails closed with 500 and 0 public calls', async () => {
        const badEnvServer = await startIsolatedServer({
            extraEnv: {
                ST_TEST_MODE: '1',
                ST_WIKI_ISOLATED_STUB: '1',
                ST_WIKI_STUB_ORIGIN: '',
            },
        });
        try {
            const { token, cookie } = await fetchCsrfSession(badEnvServer.port);
            const payload = JSON.stringify({ query: 'misconfigured stub test', lang: 'zh' });
            const res = await rawHttpRequest({
                port: badEnvServer.port,
                headers: {
                    'Host': `127.0.0.1:${badEnvServer.port}`,
                    'Origin': `http://127.0.0.1:${badEnvServer.port}`,
                    'Sec-Fetch-Site': 'same-origin',
                    'Cookie': cookie,
                    'X-CSRF-Token': token,
                    'Content-Type': 'application/json',
                    'Content-Length': String(Buffer.byteLength(payload)),
                },
                body: payload,
            });
            assert.equal(res.status, 500);
            assert.equal(res.json?.error?.code, 'wiki-stub-misconfigured');
        } finally {
            await badEnvServer.close();
        }
    });

    test('i) M3: /api/search/wiki/* returns terminal 404 without body parse/stub hits, while root 4096/4097/405/415/403 and sibling /api/search/* stay intact', async () => {
        stub.resetHits();
        stub.setHandler((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
                query: {
                    search: [{ pageid: 555, title: '灯塔', snippet: '测试摘录' }],
                },
            }));
        });

        const { token, cookie } = await fetchCsrfSession(mainServer.port);
        const common = {
            'Host': `127.0.0.1:${mainServer.port}`,
            'Origin': `http://127.0.0.1:${mainServer.port}`,
            'Sec-Fetch-Site': 'same-origin',
            'Cookie': cookie,
            'X-CSRF-Token': token,
        };

        // 1) Nested path GET & POST -> 404, 0 stub hits
        const getNested = await rawHttpRequest({
            port: mainServer.port,
            method: 'GET',
            path: '/api/search/wiki/extra/nested',
            headers: common,
        });
        assert.equal(getNested.status, 404);
        assert.equal(getNested.json?.error?.code, 'not-found');

        const postNested = await rawHttpRequest({
            port: mainServer.port,
            method: 'POST',
            path: '/api/search/wiki/extra/nested',
            headers: { ...common, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: '灯塔', lang: 'zh' }),
        });
        assert.equal(postNested.status, 404);
        assert.equal(postNested.json?.error?.code, 'not-found');

        // 2) Malformed JSON sent to nested path -> 404 (not 400 from parser), 0 stub hits
        const malformedNested = await rawHttpRequest({
            port: mainServer.port,
            method: 'POST',
            path: '/api/search/wiki/extra/nested',
            headers: { ...common, 'Content-Type': 'application/json' },
            body: '{"malformed-json',
        });
        assert.equal(malformedNested.status, 404);
        assert.equal(malformedNested.json?.error?.code, 'not-found');

        // 3) Huge chunked requests (>4 KiB and >100 KiB) sent to nested path -> 404, 0 stub hits
        for (const totalBytes of [8 * 1024, 128 * 1024]) {
            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: mainServer.port,
                    method: 'POST',
                    path: '/api/search/wiki/extra/nested',
                    headers: {
                        ...common,
                        'Content-Type': 'application/json',
                        'Transfer-Encoding': 'chunked',
                    },
                }, res => {
                    const chunks = [];
                    res.on('data', c => chunks.push(c));
                    res.on('end', () => {
                        const raw = Buffer.concat(chunks).toString('utf8');
                        let json = null;
                        try { json = JSON.parse(raw); } catch { /* ignore */ }
                        resolve({ status: res.statusCode || 0, text: raw, json });
                    });
                });
                req.on('error', err => {
                    if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') reject(err);
                });
                const chunk = 'x'.repeat(4096);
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
        assert.equal(stub.hits.length, 0);

        // 4) Root path exact 4096 bytes valid JSON enters validation (200) & 4097 bytes returns 413
        const baseJson = '{"query":"灯塔","lang":"zh"}';
        const exact4096 = `${' '.repeat(4096 - Buffer.byteLength(baseJson, 'utf8'))}${baseJson}`;
        assert.equal(Buffer.byteLength(exact4096, 'utf8'), 4096);
        const res4096 = await rawHttpRequest({
            port: mainServer.port,
            path: '/api/search/wiki',
            headers: { ...common, 'Content-Type': 'application/json', 'Content-Length': '4096' },
            body: exact4096,
        });
        assert.equal(res4096.status, 200);
        assert.equal(stub.hits.length, 1);

        const over4097 = ` ${exact4096}`;
        assert.equal(Buffer.byteLength(over4097, 'utf8'), 4097);
        const res4097 = await rawHttpRequest({
            port: mainServer.port,
            path: '/api/search/wiki',
            headers: { ...common, 'Content-Type': 'application/json', 'Content-Length': '4097' },
            body: over4097,
        });
        assert.equal(res4097.status, 413);
        assert.equal(stub.hits.length, 1);

        // 5) Root 405, 415, 403 and sibling /api/search/tavily remain unchanged
        assert.equal((await rawHttpRequest({ port: mainServer.port, method: 'GET', path: '/api/search/wiki', headers: common })).status, 405);
        assert.equal((await rawHttpRequest({ port: mainServer.port, path: '/api/search/wiki', headers: { ...common, 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
        assert.equal((await rawHttpRequest({ port: mainServer.port, path: '/api/search/wiki', headers: { ...common, 'Origin': 'https://evil.example', 'Content-Type': 'application/json' }, body: baseJson })).status, 403);

        const siblingRes = await rawHttpRequest({
            port: mainServer.port,
            path: '/api/search/tavily',
            headers: { ...common, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: '' }),
        });
        // Sibling /api/search/tavily reaches searchRouter (not shadowed by /api/search/wiki 404)
        assert.notEqual(siblingRes.status, 404);
    });
});
