import { AGENT_API } from '../core/chat-agent-state.js';

export const BRIDGE_BASE = `${AGENT_API}/workspace/writing/bridge`;
export const MAX_BRIDGE_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB exact
export const MAX_BRIDGE_OPTIONS_BYTES = 4096;

const NON_RETRYABLE_403_CODES = new Set([
    'bridge-disabled-without-csrf',
    'bridge-loopback-only',
    'bridge-invalid-host',
    'bridge-cross-origin',
    'bridge-token-forbidden',
    'bridge-session-mismatch',
]);

let cachedCsrfToken = '';
let pendingCsrfRequest = null;

function bytesToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const slice = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
}

function makeClientRequestId() {
    if (globalThis.crypto?.randomUUID) {
        return `br_${globalThis.crypto.randomUUID()}`;
    }
    const rand = Math.random().toString(36).slice(2, 10);
    return `br_${Date.now().toString(36)}_${rand}`;
}

export function createBridgeClientRequestId() {
    return makeClientRequestId();
}

function sanitizeDecisionItem(item) {
    if (!item || typeof item !== 'object') return null;
    const action = item.action;
    if (action === 'skip' || action === 'create') {
        return { action };
    }
    if (action === 'rename') {
        const targetName = typeof item.targetName === 'string' ? item.targetName.trim() : '';
        if (!targetName) {
            throw createBridgeClientError('重命名决策必须填写有效的新名称。', {
                status: 400,
                code: 'invalid-rename-target',
            });
        }
        return { action: 'rename', targetName };
    }
    // UI-only 'cancel' or empty selection is omitted so the server keeps the conflict unresolved.
    return null;
}

export function sanitizeBridgeDecisions(decisions) {
    const clean = { books: {} };
    if (!decisions || typeof decisions !== 'object') return clean;
    const charDecision = sanitizeDecisionItem(decisions.character);
    if (charDecision) clean.character = charDecision;
    if (decisions.books && typeof decisions.books === 'object') {
        for (const [key, value] of Object.entries(decisions.books)) {
            const item = sanitizeDecisionItem(value);
            if (item) clean.books[key] = item;
        }
    }
    return clean;
}

export function sanitizeBridgeOptions(options) {
    return {
        stripCharacterExtras: options?.stripCharacterExtras === true,
        basicCharactersOnly: options?.basicCharactersOnly === true,
        skipUnsupportedEntries: options?.skipUnsupportedEntries === true,
        skipIncompatibleRegex: options?.skipIncompatibleRegex === true,
    };
}

/**
 * Encode `{ decisions, options }` as strict ASCII Base64 UTF-8 JSON for `X-Bridge-Options` (<= 4 KiB).
 */
export function encodeBridgeOptionsHeader({ decisions, options } = {}) {
    const cleanDecisions = sanitizeBridgeDecisions(decisions);
    const cleanOptions = sanitizeBridgeOptions(options);
    const payload = {
        decisions: cleanDecisions,
        options: cleanOptions,
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
    if (jsonBytes.byteLength > MAX_BRIDGE_OPTIONS_BYTES) {
        throw createBridgeClientError('导入选项请求头超过 4 KiB 上限，请缩短重命名长度。', {
            status: 400,
            code: 'bridge-options-too-large',
        });
    }
    const encoded = bytesToBase64(jsonBytes);
    if (encoded.length > MAX_BRIDGE_OPTIONS_BYTES) {
        throw createBridgeClientError('导入选项编码后超过 4 KiB 上限，请缩短重命名长度。', {
            status: 400,
            code: 'bridge-options-too-large',
        });
    }
    return encoded;
}

function createBridgeClientError(message, extra = {}) {
    const err = new Error(message);
    Object.assign(err, extra);
    return err;
}

async function fetchCsrfToken(signal) {
    if (cachedCsrfToken) return cachedCsrfToken;
    if (pendingCsrfRequest) return pendingCsrfRequest;
    pendingCsrfRequest = (async () => {
        try {
            const response = await fetch('/csrf-token', {
                method: 'GET',
                credentials: 'same-origin',
                signal,
            });
            if (!response.ok) {
                throw createBridgeClientError(`获取 CSRF 令牌失败（HTTP ${response.status}）。`, {
                    status: response.status,
                    code: 'csrf-fetch-failed',
                });
            }
            const data = await response.json();
            cachedCsrfToken = typeof data?.token === 'string' ? data.token : '';
            return cachedCsrfToken;
        } finally {
            pendingCsrfRequest = null;
        }
    })();
    return pendingCsrfRequest;
}

function parseErrorBody(text) {
    if (!text) return null;
    try {
        const parsed = JSON.parse(text);
        return parsed?.error && typeof parsed.error === 'object' ? parsed.error : null;
    } catch {
        return null;
    }
}

async function bridgeRequest(url, { method = 'POST', headers = {}, body = undefined, needsCsrf = true, signal = undefined } = {}, retry = true) {
    const reqHeaders = { ...headers };
    if (needsCsrf) {
        reqHeaders['X-CSRF-Token'] = await fetchCsrfToken(signal);
    }

    let response;
    try {
        response = await fetch(url, {
            method,
            headers: reqHeaders,
            body,
            credentials: 'same-origin',
            signal,
        });
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        throw createBridgeClientError(
            error?.name === 'TimeoutError'
                ? '等待服务器响应超时，无法确认是否已入库，请点击「检查导入结果」核对，不要重复提交。'
                : '网络连接中断，无法确认是否已入库，请点击「检查导入结果」核对，不要重复提交。',
            {
                cause: error,
                networkError: true,
                uncertainCommit: true,
                code: error?.name === 'TimeoutError' ? 'timeout' : 'network-error',
            },
        );
    }

    let text;
    try {
        text = await response.text();
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
            if (error?.name === 'AbortError') throw error;
            const abortErr = new Error('The operation was aborted.');
            abortErr.name = 'AbortError';
            abortErr.cause = error;
            throw abortErr;
        }
        throw createBridgeClientError('读取服务器响应时连接中断，无法确认是否已入库，请点击「检查导入结果」核对，不要重复提交。', {
            cause: error,
            networkError: true,
            uncertainCommit: true,
            status: response.status,
            code: 'response-read-error',
        });
    }

    const problem = parseErrorBody(text);

    if (response.status === 403 && needsCsrf && retry && (!problem?.code || !NON_RETRYABLE_403_CODES.has(problem.code))) {
        cachedCsrfToken = '';
        return bridgeRequest(url, { method, headers, body, needsCsrf, signal }, false);
    }

    if (!response.ok) {
        const isTimeout = response.status === 408;
        const isUncertain = isTimeout || response.status >= 500;
        const defaultMsg = isTimeout
            ? '等待服务器响应超时（HTTP 408），无法确认是否已入库，请点击「检查导入结果」核对，不要重复提交。'
            : `桥接请求失败（HTTP ${response.status}）。`;
        throw createBridgeClientError(
            problem?.message || defaultMsg,
            {
                status: response.status,
                code: problem?.code || (isTimeout ? 'request-timeout' : ''),
                details: problem?.details,
                body: text.slice(0, 2000),
                ...(isUncertain ? { uncertainCommit: true } : {}),
            },
        );
    }

    let parsed;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch (error) {
        throw createBridgeClientError('服务器返回了无法解析的响应内容，无法确认是否已入库，请点击「检查导入结果」核对，不要重复提交。', {
            cause: error,
            uncertainCommit: true,
            status: response.status,
            code: 'invalid-response-body',
            body: text.slice(0, 500),
        });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw createBridgeClientError('服务器返回了不完整的响应内容，无法确认是否已入库，请点击「检查导入结果」核对，不要重复提交。', {
            uncertainCommit: true,
            status: response.status,
            code: 'invalid-response-body',
            body: text.slice(0, 500),
        });
    }
    return parsed;
}

function resolveRawPayloadSize(file) {
    if (file == null) return -1;
    if (typeof file.size === 'number') return file.size;
    if (typeof file.byteLength === 'number') return file.byteLength;
    return -1;
}

/**
 * Preview a raw `.hp-tavern.json` bundle file without writing to disk.
 * Sends raw bytes with `Content-Type: application/json` and optional `X-Bridge-Options` header.
 *
 * @param {File | Blob | Uint8Array | ArrayBuffer} file
 * @param {{ decisions?: object, options?: object, signal?: AbortSignal }} [params]
 */
export async function previewBridge(file, { decisions, options, signal } = {}) {
    const size = resolveRawPayloadSize(file);
    if (size < 0) {
        throw createBridgeClientError('请选择有效的 .hp-tavern.json 封包文件。', {
            status: 400,
            code: 'invalid-file',
        });
    }
    if (size === 0) {
        throw createBridgeClientError('所选文件为空，请选择有效的 .hp-tavern.json 封包。', {
            status: 400,
            code: 'empty-payload',
        });
    }
    if (size > MAX_BRIDGE_FILE_BYTES) {
        throw createBridgeClientError('封包体积超过 16 MiB 上限，无法预检导入。', {
            status: 413,
            code: 'payload-too-large',
        });
    }

    const headers = {
        'Content-Type': 'application/json',
    };
    if (decisions !== undefined || options !== undefined) {
        headers['X-Bridge-Options'] = encodeBridgeOptionsHeader({ decisions, options });
    }

    return bridgeRequest(`${BRIDGE_BASE}/preview`, {
        method: 'POST',
        headers,
        body: file,
        needsCsrf: true,
        signal,
    });
}

const RECEIPT_ID_PATTERN = /^rcpt_[0-9a-f]{24}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F-\u009F]/u;
const MAX_RECEIPT_ID_LENGTH = 255;
const MAX_RECEIPT_BOOKS = 32;
const MAX_RECEIPT_SKIPPED_IDS = MAX_RECEIPT_BOOKS + 1;
const MAX_RECEIPT_NOTICES = 64;
const MAX_RECEIPT_NOTICE_LENGTH = 512;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_RECEIPT_RESPONSE_KEYS = new Set([
    'schemaVersion',
    'receiptId',
    'clientRequestId',
    'importedCharacterId',
    'importedWorldbookIds',
    'reusedIds',
    'createdIds',
    'skippedIds',
    'recommendedWorkOptions',
    'notices',
]);
const ALLOWED_RECEIPT_ID_GROUP_KEYS = new Set(['character', 'worldbooks']);
const ALLOWED_RECOMMENDED_OPTIONS_KEYS = new Set(['useWritingTiming', 'useWritingWorldInfo', 'basicCharactersOnly']);
const RECOMMENDED_WORK_OPTION_FLAGS = ['useWritingTiming', 'useWritingWorldInfo', 'basicCharactersOnly'];

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasOnlyAllowedKeys(obj, allowedSet) {
    if (!isPlainObject(obj)) return false;
    for (const key of Object.keys(obj)) {
        if (FORBIDDEN_KEYS.has(key) || !allowedSet.has(key)) return false;
    }
    return true;
}

function isSafeReceiptIdValue(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RECEIPT_ID_LENGTH) {
        return false;
    }
    if (value !== value.trim()) return false;
    if (CONTROL_CHAR_PATTERN.test(value)) return false;
    if (value.includes('/') || value.includes('\\') || value.includes('..')) return false;
    return true;
}

function isSafeReceiptIdArray(value, maxLength) {
    return Array.isArray(value)
        && value.length <= maxLength
        && value.every(isSafeReceiptIdValue);
}

function isReceiptIdSummary(value) {
    return hasOnlyAllowedKeys(value, ALLOWED_RECEIPT_ID_GROUP_KEYS)
        && Object.hasOwn(value, 'character')
        && Object.hasOwn(value, 'worldbooks')
        && (value.character === null || isSafeReceiptIdValue(value.character))
        && isSafeReceiptIdArray(value.worldbooks, MAX_RECEIPT_BOOKS);
}

function isValidRecommendedWorkOptions(value) {
    if (!hasOnlyAllowedKeys(value, ALLOWED_RECOMMENDED_OPTIONS_KEYS)) return false;
    for (const key of RECOMMENDED_WORK_OPTION_FLAGS) {
        if (!Object.hasOwn(value, key) || typeof value[key] !== 'boolean') {
            return false;
        }
    }
    return true;
}

function isValidReceiptNotice(value) {
    return typeof value === 'string'
        && value.length > 0
        && value.length <= MAX_RECEIPT_NOTICE_LENGTH
        && !CONTROL_CHAR_PATTERN.test(value);
}

function isValidReceiptNotices(value) {
    return Array.isArray(value)
        && value.length <= MAX_RECEIPT_NOTICES
        && value.every(isValidReceiptNotice);
}

/**
 * Strictly validate a bridge commit/receipt payload before treating an import as confirmed.
 *
 * @param {unknown} payload
 * @param {string} expectedClientRequestId
 */
export function validateBridgeReceiptResponse(payload, expectedClientRequestId) {
    const valid = hasOnlyAllowedKeys(payload, ALLOWED_RECEIPT_RESPONSE_KEYS)
        && payload.schemaVersion === 1
        && typeof payload.receiptId === 'string'
        && RECEIPT_ID_PATTERN.test(payload.receiptId)
        && typeof expectedClientRequestId === 'string'
        && expectedClientRequestId.length > 0
        && typeof payload.clientRequestId === 'string'
        && payload.clientRequestId === expectedClientRequestId
        && (payload.importedCharacterId === null || isSafeReceiptIdValue(payload.importedCharacterId))
        && isSafeReceiptIdArray(payload.importedWorldbookIds, MAX_RECEIPT_BOOKS)
        && isReceiptIdSummary(payload.reusedIds)
        && isReceiptIdSummary(payload.createdIds)
        && isSafeReceiptIdArray(payload.skippedIds, MAX_RECEIPT_SKIPPED_IDS)
        && isValidRecommendedWorkOptions(payload.recommendedWorkOptions)
        && isValidReceiptNotices(payload.notices);

    if (!valid) {
        throw createBridgeClientError(
            '服务器返回的导入回执结构异常，无法确认写入结果，请稍后点击「检查导入结果」或核对酒馆库。',
            {
                status: 200,
                code: 'invalid-receipt-response',
                uncertainCommit: true,
            },
        );
    }

    return payload;
}

/**
 * Commit a previously previewed bridge import using its single-use token and idempotent clientRequestId.
 *
 * @param {{ token: string, clientRequestId: string, decisions?: object, options?: object, signal?: AbortSignal }} params
 */
export async function commitBridge({ token, clientRequestId, decisions, options, signal } = {}) {
    if (typeof token !== 'string' || !token) {
        throw createBridgeClientError('缺少有效的预检令牌，请重新预检。', {
            status: 400,
            code: 'invalid-token-format',
        });
    }
    if (typeof clientRequestId !== 'string' || !clientRequestId) {
        throw createBridgeClientError('缺少有效的请求编号，请重试。', {
            status: 400,
            code: 'invalid-client-request-id',
        });
    }

    const payload = {
        schemaVersion: 1,
        token,
        clientRequestId,
        decisions: sanitizeBridgeDecisions(decisions),
        options: sanitizeBridgeOptions(options),
    };

    const data = await bridgeRequest(`${BRIDGE_BASE}/commit`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        needsCsrf: true,
        signal,
    });
    return validateBridgeReceiptResponse(data, clientRequestId);
}

/**
 * Query a previously committed receipt by clientRequestId (read-only recovery; never writes twice).
 *
 * @param {string} clientRequestId
 * @param {{ signal?: AbortSignal }} [params]
 */
export async function readBridgeReceipt(clientRequestId, { signal } = {}) {
    if (typeof clientRequestId !== 'string' || !clientRequestId) {
        throw createBridgeClientError('缺少可查询的请求编号。', {
            status: 400,
            code: 'invalid-client-request-id',
        });
    }
    const data = await bridgeRequest(`${BRIDGE_BASE}/receipt/${encodeURIComponent(clientRequestId)}`, {
        method: 'GET',
        needsCsrf: false,
        signal,
    });
    return validateBridgeReceiptResponse(data, clientRequestId);
}

/**
 * Build a pre-selected New Work draft payload from a committed bridge receipt.
 * Uses ONLY newly imported or identical-reused IDs, NEVER including `skippedIds`.
 *
 * @param {object} receipt
 * @param {{ basicCharactersOnly?: boolean }} [overrides]
 */
export function buildBridgeWorkDraft(receipt, { basicCharactersOnly } = {}) {
    const skipped = new Set(
        Array.isArray(receipt?.skippedIds)
            ? receipt.skippedIds
                .map(item => (typeof item === 'string' ? item.trim() : ''))
                .filter(Boolean)
            : [],
    );

    const isSkipped = (kind, id) => {
        if (!id) return true;
        if (skipped.has(id) || skipped.has(`${kind}:${id}`)) return true;
        if (kind === 'character') {
            if (id.toLowerCase().endsWith('.png')) {
                const stem = id.slice(0, -4);
                if (skipped.has(stem) || skipped.has(`character:${stem}`)) return true;
            } else if (skipped.has(`${id}.png`) || skipped.has(`character:${id}.png`)) {
                return true;
            }
        }
        return false;
    };

    const rawCharId = typeof receipt?.importedCharacterId === 'string' ? receipt.importedCharacterId.trim() : '';
    const characterIds = rawCharId && !isSkipped('character', rawCharId) ? [rawCharId] : [];

    const worldbookIds = [];
    const seenBooks = new Set();
    if (Array.isArray(receipt?.importedWorldbookIds)) {
        for (const item of receipt.importedWorldbookIds) {
            const id = typeof item === 'string' ? item.trim() : '';
            if (!id || seenBooks.has(id) || isSkipped('worldbook', id)) continue;
            seenBooks.add(id);
            worldbookIds.push(id);
        }
    }

    const recommended = receipt?.recommendedWorkOptions || {};
    const resolvedBasic = basicCharactersOnly !== undefined
        ? Boolean(basicCharactersOnly)
        : Boolean(recommended.basicCharactersOnly);

    return {
        title: '',
        characterIds,
        worldbookIds,
        useWritingTiming: Boolean(recommended.useWritingTiming),
        useWritingWorldInfo: Boolean(recommended.useWritingWorldInfo),
        basicCharactersOnly: resolvedBasic,
    };
}

/**
 * Format bridge errors into clear, safe Chinese messages for UI display.
 */
export function describeBridgeError(error) {
    if (!error) return '桥接导入失败。';
    if (error.name === 'AbortError') return '已取消当前操作。';
    if (typeof error.message === 'string' && /[\u4e00-\u9fff]/.test(error.message)) {
        return error.message;
    }
    if (error.status === 401) return '请先登录后再使用跨站素材包导入。';
    if (error.status === 403) return '当前会话或来源无权访问桥接导入接口。';
    if (error.status === 404) return '尚未确认该次导入回执（未找到已落盘回执），请先核对酒馆库或稍后重试「检查导入结果」，不要直接新建重复提交。';
    if (error.status === 408) return '等待服务器响应超时（HTTP 408），无法确认是否已入库，请点击「检查导入结果」核对，不要重复提交。';
    if (error.status === 409) return '预检结果已过时或目标目录已变化，请重新预检后再提交。';
    if (error.status === 413) return '文件超过 16 MiB 上限，无法导入。';
    if (error.status === 415) return '仅支持未压缩的 JSON 素材包文件。';
    if (error.status === 422) return '素材包校验未通过，请检查封包格式或未解决的冲突与受阻条目。';
    if (error.status === 429) return '桥接导入请求过于频繁，请稍后再试。';
    if (error.uncertainCommit || error.networkError || error instanceof TypeError) {
        return '响应状态未确认，无法确定是否已入库，请点击「检查导入结果」核对，不要重复提交。';
    }
    if (error.status) return `桥接导入失败（HTTP ${error.status}）。`;
    return String(error.message || '桥接导入失败。');
}
