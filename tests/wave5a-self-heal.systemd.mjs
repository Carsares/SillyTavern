import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE_PATH = path.join(REPO_ROOT, 'deploy/systemd/novel-modern.service.template');
const SYSTEMD_USER_DIR = path.join(homedir(), '.config/systemd/user');

function systemctl(...args) {
    return execFileSync('systemctl', ['--user', ...args], { encoding: 'utf8' }).trim();
}

function getMainPid(unitName) {
    const raw = systemctl('show', '-p', 'MainPID', '--value', unitName);
    return Number.parseInt(raw, 10) || 0;
}

async function findFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close(err => (err ? reject(err) : resolve(port)));
        });
    });
}

function buildTempConfigYaml(dataRoot, port) {
    return [
        `dataRoot: ${JSON.stringify(dataRoot)}`,
        'listen: false',
        'listenAddress:',
        '  ipv4: 127.0.0.1',
        "  ipv6: '[::1]'",
        'protocol:',
        '  ipv4: true',
        '  ipv6: false',
        'dnsPreferIPv6: false',
        'browserLaunch:',
        '  enabled: false',
        `port: ${port}`,
        'heartbeatInterval: 0',
        'enableKeepAlive: false',
        'ssl:',
        '  enabled: false',
        'whitelistMode: true',
        'enableForwardedWhitelist: false',
        'whitelist:',
        '  - 127.0.0.1',
        '  - ::1',
        'whitelistDockerHosts: false',
        'basicAuthMode: false',
        'enableCorsProxy: false',
        'enableUserAccounts: false',
        'enableDiscreetLogin: false',
        'perUserBasicAuth: false',
        'hostWhitelist:',
        '  enabled: false',
        'privateAddressWhitelist:',
        '  enabled: true',
        '  allowUnresolvedHosts: false',
        '  allowedRanges:',
        '    - "127.0.0.0/8"',
        '    - "::1/128"',
        'sessionTimeout: -1',
        'disableCsrfProtection: false',
        'extensions:',
        '  enabled: false',
        '  autoUpdate: false',
        'enableServerPlugins: false',
        'performance:',
        '  lazyLoadCharacters: true',
        '  memoryCacheCapacity: "32mb"',
        'logging:',
        '  enableAccessLog: false',
        '  minLogLevel: 3',
        'backups:',
        '  chat:',
        '    enabled: false',
        '  common:',
        '    numberOfBackups: 0',
        '',
    ].join('\n');
}

function renderTemplate(template, vars) {
    let out = template;
    for (const [key, value] of Object.entries(vars)) {
        out = out.replaceAll(`{{${key}}}`, String(value));
    }
    assert.ok(!out.includes('{{'), `Unresolved template placeholder remains:\n${out}`);
    return out;
}

async function fetchJson(url, options = {}) {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000), ...options });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    return { status: res.status, headers: res.headers, text, json };
}

async function waitForHealth(baseUrl, timeoutMs = 15000, expectedNotPid = null, unitName = null) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
        try {
            const currentPid = unitName ? getMainPid(unitName) : null;
            if (expectedNotPid !== null && (!currentPid || currentPid === expectedNotPid)) {
                await new Promise(r => setTimeout(r, 80));
                continue;
            }
            const res = await fetchJson(`${baseUrl}/health`);
            if (res.status === 200 && res.json?.status === 'ok') {
                return { health: res.json, pid: currentPid };
            }
            lastError = new Error(`Unexpected /health status ${res.status}: ${res.text}`);
        } catch (error) {
            lastError = error;
        }
        await new Promise(r => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for /health on ${baseUrl}: ${lastError?.message ?? 'unknown'}`);
}

async function startHangingModelStub() {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
            });
            const chunk = {
                id: 'chatcmpl-wave5a-self-heal',
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: 'stub-model',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'partial before crash' }, finish_reason: null }],
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            // Keep stream open until the server process is SIGKILL'd.
            return;
        }
        res.writeHead(404).end();
    });
    server.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    return {
        port: typeof addr === 'object' && addr ? addr.port : 0,
        async close() {
            for (const socket of sockets) socket.destroy();
            await new Promise(resolve => server.close(() => resolve()));
        },
    };
}

async function run() {
    const liveUnit = 'novel-modern.service';
    const livePidBefore = getMainPid(liveUnit);
    const liveStateBefore = systemctl('show', '-p', 'ActiveState', '--value', liveUnit);

    const rand = randomBytes(4).toString('hex');
    const unitName = `novel-modern-wave5a-test-${rand}.service`;
    const unitPath = path.join(SYSTEMD_USER_DIR, unitName);
    const tempDir = mkdtempSync(path.join(tmpdir(), 'wave5a-self-heal-'));
    let stub = null;

    try {
        const stateHome = path.join(tempDir, 'home');
        const dataRoot = path.join(tempDir, 'data');
        const configPath = path.join(tempDir, 'config.yaml');
        mkdirSync(stateHome, { recursive: true, mode: 0o700 });
        mkdirSync(dataRoot, { recursive: true, mode: 0o700 });

        const port = await findFreePort();
        assert.notEqual(port, 18001, 'Test must never bind live port 18001');
        const baseUrl = `http://127.0.0.1:${port}`;
        stub = await startHangingModelStub();
        writeFileSync(configPath, buildTempConfigYaml(dataRoot, port), 'utf8');
        const template = readFileSync(TEMPLATE_PATH, 'utf8');
        const rendered = renderTemplate(template, {
            APP_DIR: REPO_ROOT,
            STATE_HOME: stateHome,
            NODE_BIN_DIR: path.dirname(process.execPath),
            NODE_BIN: process.execPath,
            CONFIG_PATH: configPath,
            DATA_ROOT: dataRoot,
            PORT: port,
        });
        mkdirSync(SYSTEMD_USER_DIR, { recursive: true });
        writeFileSync(unitPath, rendered, 'utf8');

        systemctl('daemon-reload');
        systemctl('start', unitName);

        const initial = await waitForHealth(baseUrl, 20000, null, unitName);
        const oldPid = initial.pid;
        assert.ok(oldPid > 0, `Expected valid MainPID, got ${oldPid}`);
        assert.equal(initial.health.status, 'ok');
        assert.equal(initial.health.schemaVersion, 1);
        assert.equal(typeof initial.health.rssMb, 'number');
        assert.ok(initial.health.rssMb > 0, 'Expected rssMb > 0');
        assert.equal(typeof initial.health.heapUsedMb, 'number');
        assert.ok(initial.health.heapUsedMb > 0, 'Expected heapUsedMb > 0');
        assert.equal(typeof initial.health.sqliteWalMb, 'number');
        assert.ok(initial.health.sqliteWalMb >= 0, 'Expected sqliteWalMb >= 0');
        assert.ok(!JSON.stringify(initial.health).includes(dataRoot), '/health must not expose filesystem paths');

        // Obtain CSRF token and session cookie to seed an active turn before SIGKILL.
        const csrfRes = await fetchJson(`${baseUrl}/csrf-token`);
        assert.equal(csrfRes.status, 200, `Expected /csrf-token 200, got ${csrfRes.status}`);
        const csrfToken = csrfRes.json?.token;
        assert.ok(csrfToken, 'Expected CSRF token');
        const setCookie = csrfRes.headers.getSetCookie?.() ?? [];
        const cookieHeader = setCookie.map(item => item.split(';', 1)[0]).join('; ');
        const authHeaders = {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfToken,
            ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        };

        // 1. Create a stub OpenAI-compatible connection resource.
        const connRes = await fetchJson(`${baseUrl}/api/conversation/v1/resources`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
                schemaVersion: 1,
                kind: 'connection',
                name: 'Self-Heal Stub',
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model: 'stub-model',
                    baseUrl: `http://127.0.0.1:${stub.port}/v1`,
                    apiKey: 'sk-self-heal-test',
                    contextWindow: 32768,
                    maxOutputTokens: 1024,
                    workingBudget: 16384,
                },
            }),
        });
        assert.equal(connRes.status, 201, `Create connection failed: ${connRes.status} ${connRes.text}`);
        const connectionId = connRes.json.id;

        // 2. Create conversation and start an active turn that streams a partial delta then hangs.
        const convRes = await fetchJson(`${baseUrl}/api/conversation/v1/conversations`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
                schemaVersion: 1,
                title: 'Wave 5A Self-Heal Test',
                settings: { connectionId, tools: [], retrieval: false },
            }),
        });
        assert.equal(convRes.status, 201, `Create conversation failed: ${convRes.status} ${convRes.text}`);
        const cid = convRes.json.id;

        const turnRes = await fetchJson(`${baseUrl}/api/conversation/v1/conversations/${cid}/turns`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
                schemaVersion: 1,
                clientRequestId: `self-heal-${rand}`,
                expectedContentRevision: convRes.json.contentRevision,
                type: 'send',
                content: 'Seed turn before SIGKILL',
            }),
        });
        assert.equal(turnRes.status, 202, `Start turn failed: ${turnRes.status} ${turnRes.text}`);
        const turnId = turnRes.json.turnId;

        // Wait until the 150ms coalescer flushes the partial delta into SQLite.
        let activeTurn = null;
        const deltaDeadline = Date.now() + 5000;
        while (Date.now() < deltaDeadline) {
            const checkTurn = await fetchJson(`${baseUrl}/api/conversation/v1/turns/${turnId}`);
            if (checkTurn.status === 200 && checkTurn.json?.content?.includes('partial before crash')) {
                activeTurn = checkTurn.json;
                break;
            }
            await new Promise(r => setTimeout(r, 80));
        }
        assert.ok(activeTurn, 'Expected active turn to flush partial delta before SIGKILL');
        assert.equal(activeTurn.status, 'generating');

        // 3. Send SIGKILL (kill -9) to MainPID and measure self-healing restart time.
        const killAt = performance.now();
        process.kill(oldPid, 'SIGKILL');

        const recovered = await waitForHealth(baseUrl, 10000, oldPid, unitName);
        const recoveryMs = Number((performance.now() - killAt).toFixed(1));
        const newPid = recovered.pid;
        assert.ok(newPid > 0 && newPid !== oldPid, `Expected new MainPID !== ${oldPid}, got ${newPid}`);
        assert.ok(recoveryMs < 5000, `Expected self-heal recovery < 5000 ms, got ${recoveryMs} ms`);

        // 4. Verify recoverInterrupted transitioned the active turn to 'interrupted' without corrupting data.
        const afterTurnRes = await fetchJson(`${baseUrl}/api/conversation/v1/turns/${turnId}`);
        assert.equal(afterTurnRes.status, 200, `GET turn after recovery failed: ${afterTurnRes.status} ${afterTurnRes.text}`);
        assert.equal(afterTurnRes.json.status, 'interrupted');
        assert.ok(afterTurnRes.json.content.includes('partial before crash'), 'Committed partial delta must survive SIGKILL');

        const afterConvRes = await fetchJson(`${baseUrl}/api/conversation/v1/conversations/${cid}`);
        assert.equal(afterConvRes.status, 200);
        assert.equal(afterConvRes.json.conversation.activeTurnId, null);
        assert.ok(afterConvRes.json.messages.some(m => m.role === 'user' && m.content === 'Seed turn before SIGKILL'));
        assert.ok(afterConvRes.json.messages.some(m => m.role === 'assistant' && m.content.includes('partial before crash') && m.status === 'partial'));

        console.log(JSON.stringify({
            ok: true,
            unitName,
            port,
            oldPid,
            newPid,
            recoveryMs,
            initialHealth: initial.health,
            recoveredHealth: recovered.health,
            turnStatusAfterRecovery: afterTurnRes.json.status,
            preservedPartialContent: afterTurnRes.json.content,
            liveServiceUntouched: { unit: liveUnit, mainPid: livePidBefore, activeState: liveStateBefore },
        }, null, 2));
    } finally {
        await stub?.close();
        try { systemctl('stop', unitName); } catch { /* ignore */ }
        try { systemctl('reset-failed', unitName); } catch { /* ignore */ }
        try { unlinkSync(unitPath); } catch { /* ignore */ }
        try { systemctl('daemon-reload'); } catch { /* ignore */ }
        rmSync(tempDir, { recursive: true, force: true });

        // Final invariant check: live novel-modern.service was never touched.
        const livePidAfter = getMainPid(liveUnit);
        const liveStateAfter = systemctl('show', '-p', 'ActiveState', '--value', liveUnit);
        assert.equal(livePidAfter, livePidBefore, `Live ${liveUnit} MainPID changed! ${livePidBefore} -> ${livePidAfter}`);
        assert.equal(liveStateAfter, liveStateBefore, `Live ${liveUnit} ActiveState changed!`);
    }
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
