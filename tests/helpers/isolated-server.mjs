import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ACTIVE_SERVERS = new Set();

process.once('exit', () => {
    for (const child of ACTIVE_SERVERS) {
        try {
            child.kill('SIGKILL');
        } catch {
            // Ignore already-exited processes.
        }
    }
});

/**
 * Find an available TCP port on 127.0.0.1.
 * @returns {Promise<number>}
 */
export async function findFreePort() {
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

function yamlString(value) {
    return JSON.stringify(String(value));
}

function buildIsolatedConfigYaml(dataRoot, port, overrides = {}) {
    const allowFullDataBackup = overrides.allowFullDataBackup !== false;
    const enableUserAccounts = overrides.enableUserAccounts === true;
    const disableCsrfProtection = overrides.disableCsrfProtection === true;
    const enableExtensions = overrides.enableExtensions === true;
    return [
        `dataRoot: ${yamlString(dataRoot)}`,
        'listen: false',
        'listenAddress:',
        '  ipv4: 127.0.0.1',
        '  ipv6: \'[::1]\'',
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
        'cors:',
        '  enabled: true',
        '  origin:',
        '    - "null"',
        '  methods:',
        '    - "OPTIONS"',
        '  allowedHeaders: []',
        '  exposedHeaders: []',
        '  credentials: false',
        'requestProxy:',
        '  enabled: false',
        '  url: ""',
        '  bypass:',
        '    - localhost',
        '    - 127.0.0.1',
        `enableUserAccounts: ${enableUserAccounts ? 'true' : 'false'}`,
        'enableDiscreetLogin: false',
        'perUserBasicAuth: false',
        'hostWhitelist:',
        '  enabled: false',
        'privateAddressWhitelist:',
        '  enabled: false',
        '  allowUnresolvedHosts: false',
        '  allowedRanges:',
        '    - "127.0.0.0/8"',
        '    - "::1/128"',
        'sessionTimeout: -1',
        `disableCsrfProtection: ${disableCsrfProtection ? 'true' : 'false'}`,
        'securityOverride: false',
        'logging:',
        '  enableAccessLog: false',
        '  accessLogRoot: ""',
        '  minLogLevel: 2',
        'backups:',
        `  allowFullDataBackup: ${allowFullDataBackup ? 'true' : 'false'}`,
        '  common:',
        '    numberOfBackups: 10',
        '  chat:',
        '    enabled: true',
        '    checkIntegrity: true',
        '    maxTotalBackups: 10',
        '    throttleInterval: 1000',
        'thumbnails:',
        '  enabled: true',
        '  format: "jpg"',
        '  quality: 90',
        '  dimensions:',
        '    bg: [160, 90]',
        '    avatar: [96, 144]',
        '    persona: [96, 144]',
        'performance:',
        '  lazyLoadCharacters: false',
        '  memoryCacheCapacity: "64mb"',
        '  useDiskCache: true',
        '  requestCompression:',
        '    enabled: false',
        'cacheBuster:',
        '  enabled: false',
        'allowKeysExposure: false',
        'skipContentCheck: false',
        'extensions:',
        `  enabled: ${enableExtensions ? 'true' : 'false'}`,
        '  autoUpdate: false',
        '  models:',
        '    autoDownload: false',
        'enableDownloadableTokenizers: false',
        'enableServerPlugins: false',
        'enableServerPluginsAutoUpdate: false',
        '',
    ].join('\n');
}

function parseSetCookies(headers) {
    if (typeof headers.getSetCookie === 'function') {
        return headers.getSetCookie();
    }
    const raw = headers.get('set-cookie');
    return raw ? [raw] : [];
}

/**
 * Stateful HTTP client with automatic Cookie jar and X-CSRF-Token refresh on 403.
 * @param {string} baseUrl
 */
export function createHttpClient(baseUrl, { signal: lifetime } = {}) {
    const cookies = new Map();
    let csrfToken = '';

    function cookieHeader() {
        return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
    }

    function storeCookies(headers) {
        for (const entry of parseSetCookies(headers)) {
            const pair = entry.split(';', 1)[0];
            const eq = pair.indexOf('=');
            if (eq > 0) {
                const name = pair.slice(0, eq).trim();
                const value = pair.slice(eq + 1).trim();
                if (value === '') cookies.delete(name);
                else cookies.set(name, value);
            }
        }
    }

    async function refreshCsrfToken(signal) {
        signal = AbortSignal.any([lifetime, signal, AbortSignal.timeout(15000)].filter(Boolean));
        const headers = {};
        const cookie = cookieHeader();
        if (cookie) headers.cookie = cookie;
        const response = await fetch(new URL('/csrf-token', baseUrl), {
            method: 'GET',
            headers,
            signal,
        });
        storeCookies(response.headers);
        if (!response.ok) {
            throw new Error(`Failed to fetch /csrf-token: HTTP ${response.status}`);
        }
        const payload = await response.json();
        csrfToken = String(payload?.token ?? '');
        return csrfToken;
    }

    async function execute(method, urlPath, options = {}, retriedCsrf = false) {
        const upper = method.toUpperCase();
        const needsCsrf = !['GET', 'HEAD', 'OPTIONS'].includes(upper);
        if (needsCsrf && !csrfToken) {
            await refreshCsrfToken(options.signal);
        }

        const headers = new Headers(options.headers ?? {});
        const cookie = cookieHeader();
        if (cookie) headers.set('cookie', cookie);
        if (needsCsrf && csrfToken && !headers.has('X-CSRF-Token')) {
            headers.set('X-CSRF-Token', csrfToken);
        }

        let body = options.body;
        const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
        const isBinary = body instanceof Uint8Array || Buffer.isBuffer(body);
        if (body !== undefined && body !== null && !isFormData && !isBinary && typeof body !== 'string') {
            if (!options.omitContentType && !headers.has('content-type')) {
                headers.set('content-type', 'application/json');
            }
            body = JSON.stringify(body);
        } else if (isFormData) {
            headers.delete('content-type');
        }

        const response = await fetch(new URL(urlPath, baseUrl), {
            method: upper,
            headers,
            body: ['GET', 'HEAD'].includes(upper) ? undefined : body,
            signal: AbortSignal.any([lifetime, options.signal, AbortSignal.timeout(30000)].filter(Boolean)),
            redirect: options.redirect ?? 'error',
        });
        storeCookies(response.headers);

        if (response.status === 403 && needsCsrf && !retriedCsrf) {
            await response.body?.cancel?.().catch(() => {});
            await refreshCsrfToken(options.signal);
            return execute(method, urlPath, options, true);
        }

        const buffer = Buffer.from(await response.arrayBuffer());
        const contentType = response.headers.get('content-type') || '';
        const text = buffer.toString('utf8');
        let data = null;
        if (contentType.includes('application/json') || contentType.includes('+json')) {
            try {
                data = JSON.parse(text);
            } catch {
                data = null;
            }
        } else if (text.startsWith('{') || text.startsWith('[')) {
            try {
                data = JSON.parse(text);
            } catch {
                data = null;
            }
        }

        return {
            status: response.status,
            ok: response.ok,
            headers: response.headers,
            buffer,
            text,
            data,
        };
    }

    /**
     * Compatible with `createWritingActions({ apiFetch })` from `public/modern/actions/writing.js`.
     */
    async function apiFetch(urlPath, { method, body, headers, signal, omitContentType } = {}) {
        const resolvedMethod = method ?? (body !== undefined ? 'POST' : 'GET');
        const res = await execute(resolvedMethod, urlPath, { body, headers, signal, omitContentType });
        if (!res.ok) {
            const err = new Error(`HTTP ${res.status} on ${resolvedMethod} ${urlPath}: ${res.text.slice(0, 300)}`);
            err.status = res.status;
            err.body = res.text;
            err.data = res.data;
            throw err;
        }
        return res.data !== null ? res.data : res.text;
    }

    async function eventsUntil(urlPath, predicate, timeout = 20000) {
        const response = await fetch(new URL(urlPath, baseUrl), {
            headers: { cookie: cookieHeader() }, redirect: 'error',
            signal: AbortSignal.any([lifetime, AbortSignal.timeout(timeout)].filter(Boolean)),
        });
        if (!response.ok) throw new Error('Event stream unavailable');
        let pending = '';
        const events = [];
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
            const frames = (pending + chunk).split('\n\n');
            pending = frames.pop();
            for (const frame of frames) {
                const data = frame.split('\n').find(line => line.startsWith('data: '));
                if (!data) continue;
                const event = JSON.parse(data.slice(6));
                events.push(event);
                if (predicate(event)) return events;
            }
        }
        throw new Error('Event stream ended early');
    }

    return {
        baseUrl, eventsUntil,
        refreshCsrfToken,
        getCsrfToken: () => csrfToken,
        request: execute,
        get: (urlPath, opts) => execute('GET', urlPath, opts),
        post: (urlPath, body, opts) => execute('POST', urlPath, { ...opts, body }),
        put: (urlPath, body, opts) => execute('PUT', urlPath, { ...opts, body }),
        patch: (urlPath, body, opts) => execute('PATCH', urlPath, { ...opts, body }),
        del: (urlPath, body, opts) => execute('DELETE', urlPath, { ...opts, body }),
        postMultipart: (urlPath, formData, opts) => execute('POST', urlPath, { ...opts, body: formData, omitContentType: true }),
        apiFetch,
    };
}

/**
 * Boot a completely isolated SillyTavern server.js instance in os.tmpdir().
 * Never touches 127.0.0.1:18001, ./data, or ~/.local/share/novel-continuation.
 * @param {{ startupTimeoutMs?: number, configOverrides?: object, enableUserAccounts?: boolean, disableCsrfProtection?: boolean, signal?: AbortSignal, observe?: Function, env?: Record<string, string>, extraEnv?: Record<string, string> }} [options]
 */
export async function startIsolatedServer(options = {}) {
    const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'st-real-stack-'));
    let cleanup;
    try {
        options.signal?.throwIfAborted();
        const dataRoot = path.join(tmpDir, 'data');
        const configPath = path.join(tmpDir, 'config.yaml');
        await fs.mkdir(dataRoot, { recursive: true });

        const port = await findFreePort();
        const configOverrides = {
            ...(options.configOverrides ?? {}),
            ...(options.enableUserAccounts !== undefined ? { enableUserAccounts: options.enableUserAccounts } : {}),
            ...(options.disableCsrfProtection !== undefined ? { disableCsrfProtection: options.disableCsrfProtection } : {}),
        };
        const configYaml = buildIsolatedConfigYaml(dataRoot, port, configOverrides);
        await fs.writeFile(configPath, configYaml, 'utf8');

        const baseUrl = `http://127.0.0.1:${port}`;
        const args = [
            path.join(REPO_ROOT, 'server.js'),
            '--configPath', configPath,
            '--dataRoot', dataRoot,
            '--port', String(port),
            '--listen=false',
            '--enableIPv4=true',
            '--enableIPv6=false',
            '--browserLaunchEnabled=false',
        ];

        if (options.observe) args.unshift('--import', new URL('./live-preload.mjs', import.meta.url).href);
        const stdoutLines = [];
        const stderrLines = [];
        const pushLog = (list, chunk) => {
            list.push(chunk.toString('utf8'));
            if (list.length > 200) list.shift();
        };

        const child = spawn(process.execPath, args, {
            cwd: REPO_ROOT,
            stdio: ['ignore', 'pipe', 'pipe', ...(options.observe ? ['ipc'] : [])],
            env: {
                ...process.env,
                GROK_API_KEY: options.observe ? process.env.GROK_API_KEY : undefined,
                NO_COLOR: '1',
                ...(options.env ?? {}),
                ...(options.extraEnv ?? {}),
            },
        });
        ACTIVE_SERVERS.add(child);
        if (options.observe) child.on('message', options.observe);

        child.stdout.on('data', chunk => pushLog(stdoutLines, chunk));
        child.stderr.on('data', chunk => pushLog(stderrLines, chunk));

        let exited = false;
        let exitCode = null;
        let exitSignal = null;
        const exitPromise = new Promise(resolve => {
            child.once('error', () => { exited = true; resolve(); });
            child.once('exit', (code, signal) => {
                exited = true;
                exitCode = code;
                exitSignal = signal;
                ACTIVE_SERVERS.delete(child);
                resolve({ code, signal });
            });
        });

        let closingPromise = null;
        async function close() {
            if (closingPromise) return closingPromise;
            closingPromise = (async () => {
                try {
                    if (!exited && child.pid) {
                        child.kill('SIGTERM');
                        const killer = setTimeout(() => {
                            if (!exited) {
                                try {
                                    child.kill('SIGKILL');
                                } catch {
                                // Ignore.
                                }
                            }
                        }, 5000);
                        killer.unref?.();
                        await exitPromise;
                        clearTimeout(killer);
                    }
                } finally {
                    options.signal?.removeEventListener('abort', abort);
                    ACTIVE_SERVERS.delete(child);
                    await fs.rm(tmpDir, { recursive: true, force: true });
                }
            })();
            return closingPromise;
        }

        const abort = () => { void close().catch(() => {}); };
        cleanup = close;
        options.signal?.addEventListener('abort', abort, { once: true });
        const deadline = Date.now() + startupTimeoutMs;
        let healthy = false;
        let lastError = '';
        const healthUrl = configOverrides.enableUserAccounts === true
            ? `${baseUrl}/csrf-token`
            : `${baseUrl}/health`;
        while (Date.now() < deadline) {
            options.signal?.throwIfAborted();
            if (exited) {
                const diag = `stdout:\n${stdoutLines.join('')}\nstderr:\n${stderrLines.join('')}`;
                await close();
                throw new Error(`Isolated server exited prematurely (code=${exitCode}, signal=${exitSignal})\n${diag}`);
            }
            try {
                const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
                if (res.ok) {
                    healthy = true;
                    break;
                }
                lastError = `HTTP ${res.status}`;
            } catch (err) {
                lastError = err?.message || String(err);
            }
            await new Promise(resolve => setTimeout(resolve, 150));
        }

        if (!healthy) {
            const diag = `lastError=${lastError}\nstdout:\n${stdoutLines.join('')}\nstderr:\n${stderrLines.join('')}`;
            await close();
            throw new Error(`Isolated server failed to become healthy within ${startupTimeoutMs}ms\n${diag}`);
        }

        const client = createHttpClient(baseUrl, options);
        await client.refreshCsrfToken();

        return {
            port,
            baseUrl,
            tmpDir,
            dataRoot,
            userDataRoot: path.join(dataRoot, 'default-user'),
            configPath,
            pid: child.pid,
            client,
            getLogs: () => ({ stdout: stdoutLines.join(''), stderr: stderrLines.join('') }),
            close,
        };
    } catch (error) {
        if (cleanup) await cleanup();
        else await fs.rm(tmpDir, { recursive: true, force: true });
        throw error;
    }
}
