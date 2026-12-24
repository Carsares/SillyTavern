import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Buffer } from 'node:buffer';

import express from 'express';
import { crc32 } from 'crc';
import extractPngChunks from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';
import sanitize from 'sanitize-filename';

import encodePng from '../../png/encode.js';
import { read as readCard } from '../../character-card-parser.js';
import { keywordCompiler } from '../../../public/shared/conversation/world-info/keywords.js';

export const BRIDGE_SCHEMA = 'hentai-park.tavern.handoff';
export const BRIDGE_SCHEMA_VERSION = 1;
export const BRIDGE_JOURNAL_SCHEMA_VERSION = 2;
export const MAX_BRIDGE_BYTES = 16_777_216; // 16 MiB exact
export const MAX_JSON_DEPTH = 32;
export const MAX_JSON_NODES = 200_000;
export const MAX_STRING_BYTES = 1_048_576; // 1 MiB for non-avatar strings
export const MAX_AVATAR_DATA_BYTES = 12_582_912; // 12 MiB for avatar.data base64 string
export const MAX_AVATAR_PNG_BYTES = 8_388_608; // 8 MiB decoded PNG bytes
export const MAX_AVATAR_DIM = 4096;
export const MAX_AVATAR_PIXELS_BYTES = 67_108_864; // 64 MiB uncompressed RGBA ceiling
export const MAX_BOOKS_TOTAL = 32;
export const MAX_ENTRIES_PER_BOOK = 1_000;
export const MAX_ENTRIES_TOTAL = 4_000;
export const MAX_REGEX_KEYS_PER_BOOK = 24;
export const MAX_NAME_LEN = 128;
export const MAX_GROUP_LEN = 128;
export const MAX_TIMING_VALUE = 10_000;
export const MAX_OPTIONS_HEADER_BYTES = 4096;
export const MAX_COMMIT_BODY_BYTES = 65_536; // 64 KiB
export const TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes

const RATE_WINDOW_MS = 60_000;
const DEFAULT_USER_PER_MIN = 20;
const DEFAULT_GLOBAL_PER_MIN = 60;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_TOP_LEVEL_KEYS = new Set([
    'schema',
    'schemaVersion',
    'exportedAt',
    'producer',
    'bundleKind',
    'provenance',
    'character',
    'avatar',
    'linkedLorebooks',
    'compatReport',
]);
const ALLOWED_BUNDLE_KINDS = new Set(['character', 'character-with-books', 'lorebook']);
const ALLOWED_AVATAR_KEYS = new Set(['mimeType', 'encoding', 'width', 'height', 'byteLength', 'data']);
const FORBIDDEN_PNG_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'ccv3', 'chara']);
const CLEAN_PNG_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RECEIPT_ID_RE = /^rcpt_[0-9a-f]{24}$/;
const TX_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DECIMAL_UINT_RE = /^\d+$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/u;
const LOOPBACK_REMOTE_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const ALLOWED_OPTIONS_KEYS = new Set(['stripCharacterExtras', 'basicCharactersOnly', 'skipUnsupportedEntries', 'skipIncompatibleRegex']);
const ALLOWED_DECISION_ACTIONS = new Set(['create', 'rename', 'skip']);
const ALLOWED_COMMIT_KEYS = new Set(['schemaVersion', 'token', 'clientRequestId', 'decisions', 'options']);
const ALLOWED_OPTIONS_PAYLOAD_KEYS = new Set(['decisions', 'options']);
const ALLOWED_JOURNAL_STATES = new Set(['staging', 'committing', 'committed']);
const ALLOWED_JOURNAL_KEYS = new Set(['schemaVersion', 'txId', 'clientRequestId', 'createdAt', 'state', 'files', 'receipt']);
const ALLOWED_JOURNAL_FILE_KEYS = new Set(['kind', 'id', 'stagedRelPath', 'finalRelPath', 'sha256', 'bytesLength', 'stagedDev', 'stagedIno']);
const ALLOWED_RECEIPT_RECORD_KEYS = new Set([
    'schemaVersion',
    'receiptId',
    'clientRequestId',
    'committedAt',
    'sessionBinding',
    'planDigest',
    'tokenHash',
    'submittedFingerprint',
    'response',
]);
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
const ALLOWED_STATIC_NOTICES = new Set([
    '世界书位置 0/1（角色前/角色后）将映射为前置（prefix），与原酒馆角色前后顺序存在差异。',
    '世界书延迟、持续与冷却（delay/sticky→duration/cooldown）按采纳步数计时，与原酒馆聊天消息步数不等价。',
    '已开启“入库剥离角色扩展与内嵌书”：写入角色库时将移除 extensions 与内嵌 character_book。',
    '已标记建稿建议“只取角色基础资料（basicCharactersOnly）”：不会剥离角色库内原卡，仅在新建作品时跳过扩展与自动关联书。',
]);
const SKIPPED_BOOK_NOTICE_RE = /^已跳过世界书《([^《》/\\\r\n\u0000-\u001F\u007F-\u009F]{1,128})》，不会绑定本地同名世界书。$/u;

const POSITION_ALIASES = new Map([
    ['before_char', 0],
    ['after_char', 1],
    ['before_an', 2],
    ['after_an', 3],
    ['at_depth', 4],
]);
const ROLE_ALIASES = new Map([
    ['system', 0],
    ['user', 1],
    ['assistant', 2],
]);

/** Canonical fields checked for top-level vs `extensions` conflicts. */
const MERGE_CONFLICT_FIELDS = [
    { canonical: 'position', aliases: ['position'], normalize: normalizePositionValue },
    { canonical: 'depth', aliases: ['depth'] },
    { canonical: 'role', aliases: ['role'], normalize: normalizeRoleValue },
    { canonical: 'delay', aliases: ['delay'] },
    { canonical: 'sticky', aliases: ['sticky'] },
    { canonical: 'cooldown', aliases: ['cooldown'] },
    { canonical: 'group', aliases: ['group'] },
    { canonical: 'use_regex', aliases: ['use_regex', 'useRegex'] },
    { canonical: 'case_sensitive', aliases: ['case_sensitive', 'caseSensitive'] },
    { canonical: 'match_whole_words', aliases: ['match_whole_words', 'matchWholeWords'] },
    { canonical: 'exclude_recursion', aliases: ['exclude_recursion', 'excludeRecursion'] },
    { canonical: 'prevent_recursion', aliases: ['prevent_recursion', 'preventRecursion'] },
    { canonical: 'delay_until_recursion', aliases: ['delay_until_recursion', 'delayUntilRecursion'] },
    { canonical: 'selective_logic', aliases: ['selective_logic', 'selectiveLogic'] },
    { canonical: 'probability', aliases: ['probability'] },
    { canonical: 'use_probability', aliases: ['use_probability', 'useProbability'] },
];

let cachedPlaceholderPng = null;

export class BridgeError extends Error {
    /**
     * @param {number} status
     * @param {string} code
     * @param {string} message
     * @param {Record<string, unknown>} [details]
     */
    constructor(status, code, message, details = undefined) {
        super(message);
        this.name = 'BridgeError';
        this.status = status;
        this.code = code;
        if (details !== undefined) this.details = details;
    }
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/**
 * Deterministic JSON serialization with sorted object keys.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalStringify(value) {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return '[' + value.map(item => (item === undefined ? 'null' : canonicalStringify(item))).join(',') + ']';
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
        const val = value[key];
        if (val === undefined) continue;
        parts.push(JSON.stringify(key) + ':' + canonicalStringify(val));
    }
    return '{' + parts.join(',') + '}';
}

function sha256Hex(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

function decodeStrictUtf8(input) {
    if (typeof input === 'string') return input;
    if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(input);
        } catch {
            throw new BridgeError(400, 'invalid-utf8', '文件不是有效的 UTF-8 编码。');
        }
    }
    throw new BridgeError(400, 'invalid-payload', '请求内容必须为 UTF-8 字符串或字节流。');
}

/**
 * Zero-dependency recursive-descent strict JSON parser over UTF-8 text.
 * Rejects duplicate keys in the same object, forbids `__proto__`/`constructor`/`prototype`,
 * and enforces depth, node count, and string byte length limits.
 *
 * @param {string | Buffer | Uint8Array} input
 * @param {{
 *   maxDepth?: number,
 *   maxNodes?: number,
 *   maxStringBytes?: number,
 *   maxAvatarDataBytes?: number,
 * }} [limits]
 */
export function parseStrictJson(input, limits = {}) {
    const text = decodeStrictUtf8(input);
    const maxDepth = limits.maxDepth ?? MAX_JSON_DEPTH;
    const maxNodes = limits.maxNodes ?? MAX_JSON_NODES;
    const maxStringBytes = limits.maxStringBytes ?? MAX_STRING_BYTES;
    const maxAvatarDataBytes = limits.maxAvatarDataBytes ?? MAX_AVATAR_DATA_BYTES;

    const len = text.length;
    let pos = 0;
    let nodes = 0;

    function countNode() {
        nodes += 1;
        if (nodes > maxNodes) {
            throw new BridgeError(422, 'json-too-many-nodes', `JSON 节点数超过上限（${maxNodes}）。`);
        }
    }

    function skipWhitespace() {
        while (pos < len) {
            const code = text.charCodeAt(pos);
            if (code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0D) {
                pos += 1;
            } else {
                break;
            }
        }
    }

    function parseHex4() {
        if (pos + 4 > len) {
            throw new BridgeError(400, 'invalid-json', 'JSON Unicode 转义不完整。');
        }
        let value = 0;
        for (let i = 0; i < 4; i++) {
            const c = text.charCodeAt(pos + i);
            let digit;
            if (c >= 0x30 && c <= 0x39) digit = c - 0x30;
            else if (c >= 0x41 && c <= 0x46) digit = c - 0x41 + 10;
            else if (c >= 0x61 && c <= 0x66) digit = c - 0x61 + 10;
            else throw new BridgeError(400, 'invalid-json', 'JSON Unicode 转义包含非法十六进制字符。');
            value = (value << 4) | digit;
        }
        pos += 4;
        return value;
    }

    function parseString(byteLimit) {
        if (text.charCodeAt(pos) !== 0x22) {
            throw new BridgeError(400, 'invalid-json', '期望字符串起始引号。');
        }
        pos += 1;
        let segmentStart = pos;
        /** @type {string[] | null} */
        let parts = null;
        let approxBytes = 0;

        while (pos < len) {
            const c = text.charCodeAt(pos);
            if (c === 0x22) {
                const tail = text.slice(segmentStart, pos);
                pos += 1;
                const result = parts ? (parts.push(tail), parts.join('')) : tail;
                const actualBytes = result.length * 3 > byteLimit ? Buffer.byteLength(result, 'utf8') : result.length;
                if (actualBytes > byteLimit) {
                    throw new BridgeError(422, 'json-string-too-long', `字符串长度超过上限（${byteLimit} 字节）。`);
                }
                return result;
            }
            if (c < 0x20) {
                throw new BridgeError(400, 'invalid-json', 'JSON 字符串包含未转义控制字符。');
            }
            if (c === 0x5C) {
                if (!parts) parts = [];
                if (pos > segmentStart) {
                    const seg = text.slice(segmentStart, pos);
                    parts.push(seg);
                    approxBytes += seg.length;
                }
                pos += 1;
                if (pos >= len) throw new BridgeError(400, 'invalid-json', 'JSON 字符串转义未结束。');
                const esc = text.charCodeAt(pos);
                pos += 1;
                switch (esc) {
                    case 0x22: parts.push('"'); approxBytes += 1; break;
                    case 0x5C: parts.push('\\'); approxBytes += 1; break;
                    case 0x2F: parts.push('/'); approxBytes += 1; break;
                    case 0x62: parts.push('\b'); approxBytes += 1; break;
                    case 0x66: parts.push('\f'); approxBytes += 1; break;
                    case 0x6E: parts.push('\n'); approxBytes += 1; break;
                    case 0x72: parts.push('\r'); approxBytes += 1; break;
                    case 0x74: parts.push('\t'); approxBytes += 1; break;
                    case 0x75: {
                        const codeUnit = parseHex4();
                        parts.push(String.fromCharCode(codeUnit));
                        approxBytes += codeUnit <= 0x7F ? 1 : codeUnit <= 0x7FF ? 2 : 3;
                        break;
                    }
                    default:
                        throw new BridgeError(400, 'invalid-json', 'JSON 字符串包含非法转义序列。');
                }
                if (approxBytes > byteLimit) {
                    throw new BridgeError(422, 'json-string-too-long', `字符串长度超过上限（${byteLimit} 字节）。`);
                }
                segmentStart = pos;
                continue;
            }
            pos += 1;
            // Fast upper-bound check: even pure ASCII cannot exceed byteLimit
            if ((pos - segmentStart) + approxBytes > byteLimit) {
                throw new BridgeError(422, 'json-string-too-long', `字符串长度超过上限（${byteLimit} 字节）。`);
            }
        }
        throw new BridgeError(400, 'invalid-json', 'JSON 字符串未闭合。');
    }

    function parseNumber() {
        const start = pos;
        if (text.charCodeAt(pos) === 0x2D) pos += 1; // '-'
        if (pos >= len) throw new BridgeError(400, 'invalid-json', '无效的数字字面量。');
        const first = text.charCodeAt(pos);
        if (first === 0x30) {
            pos += 1;
        } else if (first >= 0x31 && first <= 0x39) {
            pos += 1;
            while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos += 1;
        } else {
            throw new BridgeError(400, 'invalid-json', '无效的数字字面量。');
        }
        if (pos < len && text.charCodeAt(pos) === 0x2E) {
            pos += 1;
            if (pos >= len || text.charCodeAt(pos) < 0x30 || text.charCodeAt(pos) > 0x39) {
                throw new BridgeError(400, 'invalid-json', '无效的小数字面量。');
            }
            while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos += 1;
        }
        if (pos < len && (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45)) {
            pos += 1;
            if (pos < len && (text.charCodeAt(pos) === 0x2B || text.charCodeAt(pos) === 0x2D)) pos += 1;
            if (pos >= len || text.charCodeAt(pos) < 0x30 || text.charCodeAt(pos) > 0x39) {
                throw new BridgeError(400, 'invalid-json', '无效的科学计数法字面量。');
            }
            while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos += 1;
        }
        const raw = text.slice(start, pos);
        const value = Number(raw);
        if (!Number.isFinite(value)) {
            throw new BridgeError(422, 'invalid-number', '数字超出有限数值范围。');
        }
        return value;
    }

    function parseObject(depth, inAvatarObject) {
        if (depth > maxDepth) {
            throw new BridgeError(422, 'json-max-depth', `JSON 嵌套深度超过上限（${maxDepth}）。`);
        }
        pos += 1; // '{'
        skipWhitespace();
        const obj = {};
        const seen = new Set();
        if (pos < len && text.charCodeAt(pos) === 0x7D) {
            pos += 1;
            return obj;
        }
        while (true) {
            skipWhitespace();
            if (pos >= len || text.charCodeAt(pos) !== 0x22) {
                throw new BridgeError(400, 'invalid-json', 'JSON 对象键必须为字符串。');
            }
            const key = parseString(maxStringBytes);
            if (FORBIDDEN_KEYS.has(key)) {
                throw new BridgeError(422, 'forbidden-key', `JSON 包含禁止使用的键名：${key}`, { key });
            }
            if (seen.has(key)) {
                throw new BridgeError(422, 'duplicate-key', `JSON 同对象内存在重复键：${key}`, { key });
            }
            seen.add(key);
            skipWhitespace();
            if (pos >= len || text.charCodeAt(pos) !== 0x3A) {
                throw new BridgeError(400, 'invalid-json', 'JSON 对象缺少冒号分隔符。');
            }
            pos += 1; // ':'
            const isAvatarObjChild = depth === 1 && key === 'avatar';
            const isAvatarDataField = inAvatarObject && key === 'data';
            const value = parseValue(depth + 1, isAvatarObjChild, isAvatarDataField);
            Object.defineProperty(obj, key, {
                value,
                writable: true,
                enumerable: true,
                configurable: true,
            });
            skipWhitespace();
            if (pos >= len) throw new BridgeError(400, 'invalid-json', 'JSON 对象未闭合。');
            const ch = text.charCodeAt(pos);
            if (ch === 0x7D) {
                pos += 1;
                return obj;
            }
            if (ch !== 0x2C) {
                throw new BridgeError(400, 'invalid-json', 'JSON 对象缺少逗号或右大括号。');
            }
            pos += 1; // ','
        }
    }

    function parseArray(depth) {
        if (depth > maxDepth) {
            throw new BridgeError(422, 'json-max-depth', `JSON 嵌套深度超过上限（${maxDepth}）。`);
        }
        pos += 1; // '['
        skipWhitespace();
        const arr = [];
        if (pos < len && text.charCodeAt(pos) === 0x5D) {
            pos += 1;
            return arr;
        }
        while (true) {
            arr.push(parseValue(depth + 1, false, false));
            skipWhitespace();
            if (pos >= len) throw new BridgeError(400, 'invalid-json', 'JSON 数组未闭合。');
            const ch = text.charCodeAt(pos);
            if (ch === 0x5D) {
                pos += 1;
                return arr;
            }
            if (ch !== 0x2C) {
                throw new BridgeError(400, 'invalid-json', 'JSON 数组缺少逗号或右中括号。');
            }
            pos += 1; // ','
        }
    }

    function parseValue(depth, isAvatarObj, isAvatarData) {
        skipWhitespace();
        if (pos >= len) throw new BridgeError(400, 'invalid-json', 'JSON 意外提前结束。');
        countNode();
        const ch = text.charCodeAt(pos);
        if (ch === 0x7B) return parseObject(depth, isAvatarObj);
        if (ch === 0x5B) return parseArray(depth);
        if (ch === 0x22) return parseString(isAvatarData ? maxAvatarDataBytes : maxStringBytes);
        if (ch === 0x74) {
            if (text.startsWith('true', pos)) { pos += 4; return true; }
            throw new BridgeError(400, 'invalid-json', '无效的 JSON 关键字。');
        }
        if (ch === 0x66) {
            if (text.startsWith('false', pos)) { pos += 5; return false; }
            throw new BridgeError(400, 'invalid-json', '无效的 JSON 关键字。');
        }
        if (ch === 0x6E) {
            if (text.startsWith('null', pos)) { pos += 4; return null; }
            throw new BridgeError(400, 'invalid-json', '无效的 JSON 关键字。');
        }
        if (ch === 0x2D || (ch >= 0x30 && ch <= 0x39)) {
            return parseNumber();
        }
        throw new BridgeError(400, 'invalid-json', '无效的 JSON 值。');
    }

    const result = parseValue(1, false, false);
    skipWhitespace();
    if (pos !== len) {
        throw new BridgeError(400, 'invalid-json', 'JSON 末尾包含多余内容。');
    }
    return result;
}

/**
 * Validate and sanitize a character or worldbook display/file name.
 * Rejects control characters, path separators, traversal segments, and overly long names.
 * @param {unknown} rawName
 * @param {string} [field]
 * @returns {string}
 */
export function sanitizeBridgeName(rawName, field = 'name') {
    if (typeof rawName !== 'string') {
        throw new BridgeError(422, 'invalid-name', `名称必须为字符串（${field}）。`, { field });
    }
    if (CONTROL_CHAR_RE.test(rawName)) {
        throw new BridgeError(422, 'invalid-name', `名称包含非法控制字符（${field}）。`, { field });
    }
    if (/[\\/]/.test(rawName)) {
        throw new BridgeError(422, 'invalid-name', `名称包含非法路径分隔符（${field}）。`, { field });
    }
    const trimmed = rawName.trim().normalize('NFC');
    if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
        throw new BridgeError(422, 'invalid-name', `名称非法或为空（${field}）。`, { field });
    }
    if (Array.from(trimmed).length > MAX_NAME_LEN || trimmed.length > MAX_NAME_LEN) {
        throw new BridgeError(422, 'invalid-name', `名称超过 ${MAX_NAME_LEN} 字符限制（${field}）。`, { field });
    }
    if (FORBIDDEN_KEYS.has(trimmed)) {
        throw new BridgeError(422, 'forbidden-key', `禁止使用的名称（${field}）。`, { field });
    }
    const sanitized = sanitize(trimmed).trim();
    if (!sanitized || sanitized === '.' || sanitized === '..' || sanitized.includes('..')) {
        throw new BridgeError(422, 'invalid-name', `净化后的文件名为空或非法（${field}）。`, { field });
    }
    if (FORBIDDEN_KEYS.has(sanitized) || FORBIDDEN_KEYS.has(sanitized.toLowerCase())) {
        throw new BridgeError(422, 'invalid-bridge-name', `净化后的名称属于禁止键名（${field}）。`, { field });
    }
    if (Buffer.byteLength(sanitized, 'utf8') > 200) {
        throw new BridgeError(422, 'invalid-name', `文件名超过字节长度限制（${field}）。`, { field });
    }
    return sanitized;
}

/**
 * Canonical normalized key for detecting case-insensitive, Unicode NFC/NFKC, and post-sanitize filename collisions.
 * @param {string} name
 * @returns {string}
 */
export function normalizeCollisionKey(name) {
    return sanitize(String(name).trim().normalize('NFKC').normalize('NFC'))
        .trim()
        .toLocaleLowerCase('en-US');
}

function normalizePositionValue(value) {
    if (typeof value === 'string' && POSITION_ALIASES.has(value)) {
        return POSITION_ALIASES.get(value);
    }
    return value;
}

function normalizeRoleValue(value) {
    if (typeof value === 'string' && ROLE_ALIASES.has(value)) {
        return ROLE_ALIASES.get(value);
    }
    return value;
}

/**
 * Generate a clean deterministic 48x48 RGB placeholder PNG buffer.
 * @returns {Buffer}
 */
export function buildPlaceholderAvatarPng() {
    if (cachedPlaceholderPng) return Buffer.from(cachedPlaceholderPng);
    const width = 48;
    const height = 48;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace

    const stride = 1 + width * 3;
    const raw = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) {
        const rowStart = y * stride;
        raw[rowStart] = 0; // filter: None
        for (let x = 0; x < width; x++) {
            const px = rowStart + 1 + x * 3;
            raw[px] = 56;
            raw[px + 1] = 74;
            raw[px + 2] = 104;
        }
    }
    const idat = zlib.deflateSync(raw);
    const encoded = Buffer.from(encodePng([
        { name: 'IHDR', data: new Uint8Array(ihdr) },
        { name: 'IDAT', data: new Uint8Array(idat) },
        { name: 'IEND', data: new Uint8Array(0) },
    ]));
    cachedPlaceholderPng = encoded;
    return Buffer.from(encoded);
}

/**
 * Strictly validate an avatar PNG payload and re-encode a clean PNG from critical chunks only.
 * Rejects malformed base64, size mismatches, corrupt CRCs, dimension mismatches,
 * unreadable IDAT streams, and any text/metadata chunks (`tEXt`, `zTXt`, `iTXt`, `eXIf`, `ccv3`, `chara`).
 *
 * @param {unknown} avatar
 * @returns {{ cleanPngBuffer: Buffer, width: number, height: number, visualSha256: string }}
 */
export function validateAndCleanAvatar(avatar) {
    if (!isPlainObject(avatar)) {
        throw new BridgeError(422, 'invalid-avatar', 'avatar 字段必须为对象。');
    }
    for (const key of Object.keys(avatar)) {
        if (!ALLOWED_AVATAR_KEYS.has(key)) {
            throw new BridgeError(422, 'invalid-avatar', `avatar 包含不允许的字段：${key}`, { key });
        }
    }
    if (avatar.mimeType !== 'image/png') {
        throw new BridgeError(422, 'invalid-avatar', 'avatar.mimeType 仅允许 image/png。');
    }
    if (avatar.encoding !== 'base64') {
        throw new BridgeError(422, 'invalid-avatar', 'avatar.encoding 仅允许 base64。');
    }
    const { width, height, byteLength, data } = avatar;
    if (!Number.isSafeInteger(width) || width < 1 || width > MAX_AVATAR_DIM
        || !Number.isSafeInteger(height) || height < 1 || height > MAX_AVATAR_DIM) {
        throw new BridgeError(422, 'invalid-avatar-dimensions', `avatar 宽高必须为 1..${MAX_AVATAR_DIM} 的整数。`);
    }
    if (width * height * 4 > MAX_AVATAR_PIXELS_BYTES) {
        throw new BridgeError(422, 'avatar-pixels-too-large', 'avatar 解码像素内存超过 64 MiB 上限。');
    }
    if (!Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > MAX_AVATAR_PNG_BYTES) {
        throw new BridgeError(422, 'avatar-size-invalid', `avatar.byteLength 必须为 1..${MAX_AVATAR_PNG_BYTES} 的整数。`);
    }
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_AVATAR_DATA_BYTES) {
        throw new BridgeError(422, 'invalid-avatar-data', 'avatar.data 必须为非空且不超过 12 MiB 的 Base64 字符串。');
    }
    if (!BASE64_STRICT_RE.test(data)) {
        throw new BridgeError(422, 'invalid-avatar-base64', 'avatar.data 不是规范的 Base64 字符串。');
    }
    const decoded = Buffer.from(data, 'base64');
    if (decoded.toString('base64') !== data) {
        throw new BridgeError(422, 'invalid-avatar-base64', 'avatar.data 包含非规范 Base64 填充位。');
    }
    if (decoded.length !== byteLength || decoded.length > MAX_AVATAR_PNG_BYTES) {
        throw new BridgeError(422, 'avatar-byte-length-mismatch', 'avatar.byteLength 与解码后的 PNG 实际字节数不一致。');
    }
    if (decoded.length < 8 || !decoded.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new BridgeError(422, 'invalid-avatar-png', 'avatar 不是有效的 PNG 文件头。');
    }

    // Strict chunk walk + CRC32 verification + EOF check
    let offset = 8;
    const verifiedChunks = [];
    while (offset < decoded.length) {
        if (offset + 12 > decoded.length) {
            throw new BridgeError(422, 'invalid-avatar-png', 'PNG 块结构截断。');
        }
        const chunkLen = decoded.readUInt32BE(offset);
        const typeBuf = decoded.subarray(offset + 4, offset + 8);
        const name = typeBuf.toString('ascii');
        if (!/^[A-Za-z]{4}$/.test(name)) {
            throw new BridgeError(422, 'invalid-avatar-png', 'PNG 块类型名非法。');
        }
        const dataStart = offset + 8;
        const dataEnd = dataStart + chunkLen;
        if (dataEnd + 4 > decoded.length) {
            throw new BridgeError(422, 'invalid-avatar-png', 'PNG 块长度越界。');
        }
        const chunkData = decoded.subarray(dataStart, dataEnd);
        const storedCrc = decoded.readUInt32BE(dataEnd);
        const computedCrc = crc32(chunkData, crc32(typeBuf)) >>> 0;
        if (storedCrc !== computedCrc) {
            throw new BridgeError(422, 'invalid-avatar-png-crc', `PNG 块 ${name} 的 CRC32 校验失败。`, { chunk: name });
        }
        verifiedChunks.push({ name, data: new Uint8Array(chunkData) });
        offset = dataEnd + 4;
        if (name === 'IEND') {
            if (chunkLen !== 0 || offset !== decoded.length) {
                throw new BridgeError(422, 'invalid-avatar-png', 'PNG IEND 块后存在多余数据。');
            }
            break;
        }
    }

    // Cross-check with png-chunks-extract
    let extracted;
    try {
        extracted = extractPngChunks(new Uint8Array(decoded));
    } catch {
        throw new BridgeError(422, 'invalid-avatar-png', 'PNG 块解析失败。');
    }
    if (!extracted.length || extracted.length !== verifiedChunks.length) {
        throw new BridgeError(422, 'invalid-avatar-png', 'PNG 块列表异常。');
    }
    if (verifiedChunks[0].name !== 'IHDR' || verifiedChunks[verifiedChunks.length - 1].name !== 'IEND') {
        throw new BridgeError(422, 'invalid-avatar-png', 'PNG 必须以 IHDR 开头并以 IEND 结束。');
    }

    const ihdr = Buffer.from(verifiedChunks[0].data);
    if (ihdr.length !== 13) {
        throw new BridgeError(422, 'invalid-avatar-png', 'PNG IHDR 块长度必须为 13 字节。');
    }
    const ihdrWidth = ihdr.readUInt32BE(0);
    const ihdrHeight = ihdr.readUInt32BE(4);
    const bitDepth = ihdr[8];
    const colorType = ihdr[9];
    const compressionMethod = ihdr[10];
    const filterMethod = ihdr[11];
    const interlaceMethod = ihdr[12];
    if (ihdrWidth !== width || ihdrHeight !== height) {
        throw new BridgeError(422, 'avatar-dimensions-mismatch', 'PNG IHDR 宽高与声明的 avatar.width/height 不一致。');
    }
    if (compressionMethod !== 0 || filterMethod !== 0 || (interlaceMethod !== 0 && interlaceMethod !== 1)) {
        throw new BridgeError(422, 'invalid-avatar-png', 'PNG IHDR 压缩/滤波/交错参数不受支持。');
    }
    const validDepthsByColor = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
    };
    if (!Object.hasOwn(validDepthsByColor, colorType) || !validDepthsByColor[colorType].includes(bitDepth)) {
        throw new BridgeError(422, 'invalid-avatar-png', 'PNG IHDR 颜色类型或位深不受支持。');
    }

    const idatBuffers = [];
    let seenIdat = false;
    let idatEnded = false;
    let seenIhdrCount = 0;
    const cleanChunks = [];

    for (const chunk of verifiedChunks) {
        if (FORBIDDEN_PNG_CHUNKS.has(chunk.name)) {
            throw new BridgeError(422, 'avatar-forbidden-png-chunk', `头像 PNG 包含禁止的文本或元数据块：${chunk.name}`, { chunk: chunk.name });
        }
        if (chunk.name === 'IHDR') {
            seenIhdrCount += 1;
            if (seenIhdrCount > 1) throw new BridgeError(422, 'invalid-avatar-png', 'PNG 包含重复的 IHDR 块。');
        }
        if (chunk.name === 'IDAT') {
            if (idatEnded) throw new BridgeError(422, 'invalid-avatar-png', 'PNG IDAT 块必须连续。');
            seenIdat = true;
            idatBuffers.push(Buffer.from(chunk.data));
        } else if (seenIdat) {
            idatEnded = true;
        }
        if (CLEAN_PNG_CHUNKS.has(chunk.name)) {
            cleanChunks.push({ name: chunk.name, data: Uint8Array.from(chunk.data) });
        }
    }

    if (!idatBuffers.length) {
        throw new BridgeError(422, 'invalid-avatar-png', 'PNG 缺少 IDAT 图像数据块。');
    }
    const maxInflateOut = Math.min(MAX_AVATAR_PIXELS_BYTES * 2 + height * 16 + 4096, 136_000_000);
    let inflated;
    try {
        inflated = zlib.inflateSync(Buffer.concat(idatBuffers), { maxOutputLength: maxInflateOut });
    } catch {
        throw new BridgeError(422, 'invalid-avatar-png-idat', 'PNG IDAT 图像流解压失败或超过安全上限。');
    }
    if (interlaceMethod === 0) {
        const channelsByColor = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
        const bitsPerPixel = channelsByColor[colorType] * bitDepth;
        const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
        const expectedLen = (rowBytes + 1) * height;
        if (inflated.length !== expectedLen) {
            throw new BridgeError(422, 'invalid-avatar-png-idat', 'PNG IDAT 解压字节数与 IHDR 尺寸不匹配。');
        }
    }

    const cleanPngBuffer = Buffer.from(encodePng(cleanChunks));
    const visualSha256 = sha256Hex(cleanPngBuffer);
    return { cleanPngBuffer, width, height, visualSha256 };
}

/**
 * Extract clean visual chunks hash from an existing PNG on disk (ignoring text chunks like chara/ccv3).
 * @param {Buffer} pngBuffer
 * @returns {string | null}
 */
function hashCleanPngVisual(pngBuffer) {
    try {
        const chunks = extractPngChunks(new Uint8Array(pngBuffer))
            .filter(chunk => CLEAN_PNG_CHUNKS.has(chunk.name))
            .map(chunk => ({ name: chunk.name, data: Uint8Array.from(chunk.data) }));
        if (!chunks.length) return null;
        return sha256Hex(Buffer.from(encodePng(chunks)));
    } catch {
        return null;
    }
}

/**
 * Embed SillyTavern canonical `chara` and `ccv3` chunks into a clean re-encoded PNG buffer.
 * @param {Buffer} cleanPngBuffer
 * @param {object} cardPayload
 * @returns {Buffer}
 */
export function embedCharacterCardPng(cleanPngBuffer, cardPayload) {
    const chunks = extractPngChunks(new Uint8Array(cleanPngBuffer))
        .filter(chunk => CLEAN_PNG_CHUNKS.has(chunk.name))
        .map(chunk => ({ name: chunk.name, data: Uint8Array.from(chunk.data) }));

    const v2Json = JSON.stringify(cardPayload);
    const v2Base64 = Buffer.from(v2Json, 'utf8').toString('base64');
    chunks.splice(-1, 0, PNGtext.encode('chara', v2Base64));

    const v3Card = {
        ...cardPayload,
        spec: 'chara_card_v3',
        spec_version: '3.0',
    };
    const v3Base64 = Buffer.from(JSON.stringify(v3Card), 'utf8').toString('base64');
    chunks.splice(-1, 0, PNGtext.encode('ccv3', v3Base64));

    return Buffer.from(encodePng(chunks));
}

function validateAndNormalizeBook(rawBook, { bookKey, source, fallbackName, sourceBookId = null, options }) {
    if (!isPlainObject(rawBook)) {
        throw new BridgeError(422, 'invalid-worldbook', `世界书对象无效（${bookKey}）。`, { bookKey });
    }

    let originalName;
    if (rawBook.name === undefined || rawBook.name === null || (typeof rawBook.name === 'string' && rawBook.name.trim() === '')) {
        if (source === 'embedded' && fallbackName) {
            originalName = fallbackName;
        } else {
            throw new BridgeError(422, 'invalid-name', `世界书缺少有效名称（${bookKey}）。`, { bookKey });
        }
    } else {
        originalName = rawBook.name;
    }
    const sanitizedName = sanitizeBridgeName(originalName, `book.${bookKey}.name`);

    const scanDepth = rawBook.scan_depth ?? rawBook.scanDepth ?? 4;
    if (!Number.isSafeInteger(scanDepth) || scanDepth < 0 || scanDepth > 1000) {
        throw new BridgeError(422, 'invalid-worldbook', `世界书 scan_depth 无效（${bookKey}）。`, { bookKey });
    }
    const recursiveScanning = rawBook.recursive_scanning ?? rawBook.recursiveScanning ?? false;
    if (typeof recursiveScanning !== 'boolean') {
        throw new BridgeError(422, 'invalid-worldbook', `世界书 recursive_scanning 必须为布尔值（${bookKey}）。`, { bookKey });
    }
    const tokenBudget = rawBook.token_budget ?? rawBook.tokenBudget;
    if (tokenBudget !== undefined && (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0)) {
        throw new BridgeError(422, 'invalid-worldbook', `世界书 token_budget 无效（${bookKey}）。`, { bookKey });
    }

    const rawEntries = rawBook.entries;
    let entryList;
    if (Array.isArray(rawEntries)) {
        entryList = rawEntries;
    } else if (isPlainObject(rawEntries)) {
        entryList = Object.values(rawEntries);
    } else {
        throw new BridgeError(422, 'invalid-worldbook', `世界书 entries 必须为数组或对象（${bookKey}）。`, { bookKey });
    }

    if (entryList.length > MAX_ENTRIES_PER_BOOK) {
        throw new BridgeError(422, 'too-many-entries-per-book', `单本世界书条目数超过 ${MAX_ENTRIES_PER_BOOK} 上限。`, { bookKey });
    }

    const compiler = keywordCompiler();
    let regexKeyCount = 0;
    const blockedEntries = [];
    const normalizedEntries = [];
    const v3Features = new Set();
    let usesPrefixPosition = false;
    let usesTiming = false;
    let usesAdvancedWorldInfo = recursiveScanning;

    for (let entryIndex = 0; entryIndex < entryList.length; entryIndex++) {
        const entry = entryList[entryIndex];
        if (!isPlainObject(entry)) {
            throw new BridgeError(422, 'invalid-worldbook-entry', `世界书条目无效（${bookKey}#${entryIndex}）。`, { bookKey, entryIndex });
        }
        const ext = entry.extensions === undefined || entry.extensions === null ? {} : entry.extensions;
        if (!isPlainObject(ext)) {
            throw new BridgeError(422, 'invalid-worldbook-entry', `世界书条目 extensions 必须为对象（${bookKey}#${entryIndex}）。`, { bookKey, entryIndex });
        }

        // Merge top-level vs extensions; equal values merge, conflicting values REJECT 422!
        const merged = {};
        for (const spec of MERGE_CONFLICT_FIELDS) {
            const values = [];
            for (const alias of spec.aliases) {
                if (Object.hasOwn(entry, alias) && entry[alias] !== undefined && entry[alias] !== null) {
                    values.push(spec.normalize ? spec.normalize(entry[alias]) : entry[alias]);
                }
                if (Object.hasOwn(ext, alias) && ext[alias] !== undefined && ext[alias] !== null) {
                    values.push(spec.normalize ? spec.normalize(ext[alias]) : ext[alias]);
                }
            }
            if (values.length > 1) {
                const first = values[0];
                for (let i = 1; i < values.length; i++) {
                    if (!Object.is(first, values[i])) {
                        throw new BridgeError(
                            422,
                            'worldbook-field-conflict',
                            `世界书条目顶层字段与 extensions.${spec.canonical} 冲突（${bookKey}#${entryIndex}）。`,
                            { bookKey, entryIndex, field: spec.canonical },
                        );
                    }
                }
            }
            if (values.length > 0) {
                merged[spec.canonical] = values[0];
            }
        }

        // enabled vs disable
        if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
            throw new BridgeError(422, 'invalid-worldbook-entry', '条目 enabled 必须为布尔值。', { bookKey, entryIndex });
        }
        if (entry.disable !== undefined && typeof entry.disable !== 'boolean') {
            throw new BridgeError(422, 'invalid-worldbook-entry', '条目 disable 必须为布尔值。', { bookKey, entryIndex });
        }
        if (entry.enabled !== undefined && entry.disable !== undefined && entry.enabled === entry.disable) {
            throw new BridgeError(422, 'worldbook-field-conflict', '条目 enabled 与 disable 冲突。', { bookKey, entryIndex, field: 'enabled' });
        }
        const enabled = entry.disable !== undefined ? !entry.disable : (entry.enabled ?? true);

        const comment = entry.comment === undefined || entry.comment === null ? '' : entry.comment;
        const content = entry.content === undefined || entry.content === null ? '' : entry.content;
        if (typeof comment !== 'string' || typeof content !== 'string') {
            throw new BridgeError(422, 'invalid-worldbook-entry', '条目 comment/content 必须为字符串。', { bookKey, entryIndex });
        }

        const constant = entry.constant ?? false;
        const selective = entry.selective ?? false;
        if (typeof constant !== 'boolean' || typeof selective !== 'boolean') {
            throw new BridgeError(422, 'invalid-worldbook-entry', '条目 constant/selective 必须为布尔值。', { bookKey, entryIndex });
        }

        const selectiveLogic = merged.selective_logic ?? 0;
        if (!Number.isSafeInteger(selectiveLogic) || selectiveLogic < 0 || selectiveLogic > 3) {
            throw new BridgeError(422, 'invalid-worldbook-entry', '条目 selective_logic 必须为 0..3 的整数。', { bookKey, entryIndex });
        }
        if (selectiveLogic === 1) usesAdvancedWorldInfo = true;

        const order = entry.order ?? entry.insertion_order ?? 100;
        if (typeof order !== 'number' || !Number.isFinite(order)) {
            throw new BridgeError(422, 'invalid-worldbook-entry', '条目 order/insertion_order 必须为有限数字。', { bookKey, entryIndex });
        }

        const probability = merged.probability ?? 100;
        const useProbability = merged.use_probability ?? false;
        if (typeof probability !== 'number' || !Number.isFinite(probability) || probability < 0 || probability > 100) {
            throw new BridgeError(422, 'invalid-worldbook-entry', '条目 probability 必须为 0..100 的数字。', { bookKey, entryIndex });
        }
        if (typeof useProbability !== 'boolean') {
            throw new BridgeError(422, 'invalid-worldbook-entry', '条目 use_probability 必须为布尔值。', { bookKey, entryIndex });
        }

        const caseSensitive = merged.case_sensitive ?? false;
        const matchWholeWords = merged.match_whole_words ?? false;
        const useRegex = merged.use_regex ?? false;
        const excludeRecursion = merged.exclude_recursion ?? false;
        const preventRecursion = merged.prevent_recursion ?? false;
        for (const [fName, fVal] of [
            ['case_sensitive', caseSensitive],
            ['match_whole_words', matchWholeWords],
            ['use_regex', useRegex],
            ['exclude_recursion', excludeRecursion],
            ['prevent_recursion', preventRecursion],
        ]) {
            if (typeof fVal !== 'boolean') {
                throw new BridgeError(422, 'invalid-worldbook-entry', `条目 ${fName} 必须为布尔值。`, { bookKey, entryIndex, field: fName });
            }
        }
        if (excludeRecursion) { v3Features.add('exclude_recursion'); usesAdvancedWorldInfo = true; }
        if (preventRecursion) { v3Features.add('prevent_recursion'); usesAdvancedWorldInfo = true; }

        // Position check: 0/1 prefix, 4 at_depth (depth >= 0, role in 0..2), 2/3 blocked (NEVER silently downgraded!)
        const position = merged.position ?? 0;
        const entryUnsupportedCodes = [];
        let depth = 4;
        let role = 0;

        if (position === 0 || position === 1) {
            usesPrefixPosition = true;
        } else if (position === 2) {
            entryUnsupportedCodes.push('position_before_an');
            v3Features.add('position_before_an');
        } else if (position === 3) {
            entryUnsupportedCodes.push('position_after_an');
            v3Features.add('position_after_an');
        } else if (position === 4) {
            const rawDepth = merged.depth ?? 4;
            const rawRole = merged.role ?? 0;
            if (!Number.isSafeInteger(rawDepth) || rawDepth < 0) {
                throw new BridgeError(422, 'invalid-worldbook-depth', '位置为 4（指定深度）时 depth 必须为非负整数。', { bookKey, entryIndex });
            }
            if (!Number.isSafeInteger(rawRole) || rawRole < 0 || rawRole > 2) {
                throw new BridgeError(422, 'invalid-worldbook-role', '位置为 4（指定深度）时 role 必须为 0、1 或 2。', { bookKey, entryIndex });
            }
            depth = rawDepth;
            role = rawRole;
            v3Features.add('position_at_depth');
        } else {
            throw new BridgeError(422, 'invalid-worldbook-position', `不支持的世界书条目位置值：${String(position)}`, { bookKey, entryIndex, position });
        }

        // delayUntilRecursion: truthy values are explicitly flagged as blocked!
        const rawDur = merged.delay_until_recursion;
        if (rawDur !== undefined) {
            if (typeof rawDur === 'boolean') {
                if (rawDur) {
                    entryUnsupportedCodes.push('delay_until_recursion');
                    v3Features.add('delay_until_recursion');
                }
            } else if (Number.isSafeInteger(rawDur) && rawDur >= 0) {
                if (rawDur > 0) {
                    entryUnsupportedCodes.push('delay_until_recursion');
                    v3Features.add('delay_until_recursion');
                }
            } else {
                throw new BridgeError(422, 'invalid-worldbook-delay-until-recursion', 'delayUntilRecursion 必须为布尔值或非负整数。', { bookKey, entryIndex });
            }
        }

        // Timing: delay, sticky, cooldown strictly 0 or 1..10000 integer
        const timing = {};
        for (const tField of ['delay', 'sticky', 'cooldown']) {
            const val = merged[tField] ?? 0;
            if (!Number.isSafeInteger(val) || val < 0 || val > MAX_TIMING_VALUE) {
                throw new BridgeError(
                    422,
                    'invalid-worldbook-timing',
                    `世界书计时字段 ${tField} 必须为 0 或 1..${MAX_TIMING_VALUE} 的整数。`,
                    { bookKey, entryIndex, field: tField, value: val },
                );
            }
            timing[tField] = val;
        }

        // Group length <= 128
        const group = merged.group ?? '';
        if (typeof group !== 'string' || Array.from(group).length > MAX_GROUP_LEN || group.length > MAX_GROUP_LEN) {
            throw new BridgeError(422, 'invalid-worldbook-group', `世界书分组名必须为不超过 ${MAX_GROUP_LEN} 字符的字符串。`, { bookKey, entryIndex });
        }

        // Keys & regex validation
        const rawPrimary = entry.keys ?? entry.key ?? [];
        const rawSecondary = entry.secondary_keys ?? entry.keysecondary ?? [];
        if (!Array.isArray(rawPrimary) || !Array.isArray(rawSecondary)) {
            throw new BridgeError(422, 'invalid-worldbook-keys', '世界书关键词列表必须为数组。', { bookKey, entryIndex });
        }

        const incompatibleRegexKeys = [];
        const cleanPrimary = [];
        const cleanSecondary = [];

        const processKeys = (rawKeys, targetArr) => {
            for (const rawKey of rawKeys) {
                if (typeof rawKey !== 'string') {
                    throw new BridgeError(422, 'invalid-worldbook-keys', '世界书关键词必须为字符串。', { bookKey, entryIndex });
                }
                const trimmedKey = rawKey.trim();
                if (!trimmedKey) continue;
                const isRegexKey = trimmedKey.startsWith('/') && trimmedKey.lastIndexOf('/') > 0;
                if (isRegexKey) {
                    regexKeyCount += 1;
                    if (regexKeyCount > MAX_REGEX_KEYS_PER_BOOK) {
                        throw new BridgeError(
                            422,
                            'too-many-regex-keys',
                            `单本世界书正则关键词总数超过上限（${MAX_REGEX_KEYS_PER_BOOK}）。`,
                            { bookKey, limit: MAX_REGEX_KEYS_PER_BOOK },
                        );
                    }
                    try {
                        compiler(trimmedKey);
                        v3Features.add('use_regex');
                        usesAdvancedWorldInfo = true;
                        targetArr.push(trimmedKey);
                    } catch {
                        incompatibleRegexKeys.push(trimmedKey);
                        if (!options.skipIncompatibleRegex) {
                            targetArr.push(trimmedKey);
                        }
                    }
                } else {
                    targetArr.push(trimmedKey);
                }
            }
        };

        processKeys(rawPrimary, cleanPrimary);
        processKeys(rawSecondary, cleanSecondary);

        const hasUnsupported = entryUnsupportedCodes.length > 0;
        const hasIncompatibleRegex = incompatibleRegexKeys.length > 0;

        if (hasUnsupported || hasIncompatibleRegex) {
            const codes = [...entryUnsupportedCodes, ...(hasIncompatibleRegex ? ['incompatible_regex_key'] : [])];
            const skippedByUnsupported = hasUnsupported && options.skipUnsupportedEntries;
            const resolvedByRegex = !hasIncompatibleRegex || options.skipIncompatibleRegex;
            const droppedEntireEntry = skippedByUnsupported
                || (hasIncompatibleRegex && options.skipIncompatibleRegex && rawPrimary.length > 0 && cleanPrimary.length === 0 && !constant);

            blockedEntries.push({
                bookKey,
                bookName: sanitizedName,
                entryIndex,
                comment,
                codes,
                ...(hasIncompatibleRegex ? { incompatibleRegexKeys } : {}),
                resolved: (!hasUnsupported || options.skipUnsupportedEntries) && resolvedByRegex,
                dropped: droppedEntireEntry,
            });

            if (droppedEntireEntry) {
                continue;
            }
        }

        if (timing.delay > 0) { v3Features.add('delay'); usesTiming = true; usesAdvancedWorldInfo = true; }
        if (timing.sticky > 0) { v3Features.add('sticky'); usesTiming = true; usesAdvancedWorldInfo = true; }
        if (timing.cooldown > 0) { v3Features.add('cooldown'); usesTiming = true; usesAdvancedWorldInfo = true; }
        if (group.trim()) { v3Features.add('group'); usesAdvancedWorldInfo = true; }

        normalizedEntries.push({
            uid: normalizedEntries.length,
            key: cleanPrimary,
            keysecondary: cleanSecondary,
            comment,
            content,
            constant,
            selective,
            selectiveLogic,
            order,
            position,
            disable: !enabled,
            depth,
            role,
            caseSensitive,
            matchWholeWords,
            delay: timing.delay,
            sticky: timing.sticky,
            cooldown: timing.cooldown,
            group: group.trim(),
            excludeRecursion,
            preventRecursion,
            probability,
            useProbability,
        });
    }

    if (recursiveScanning) v3Features.add('recursive_scanning');

    const semanticObj = buildSemanticWorldbookObject({
        scan_depth: scanDepth,
        recursive_scanning: recursiveScanning,
        entries: normalizedEntries,
    });
    const semanticSha256 = sha256Hex(canonicalStringify(semanticObj));

    return {
        bookKey,
        source,
        sourceBookId,
        originalName: String(originalName).trim(),
        sanitizedName,
        scanDepth,
        recursiveScanning,
        tokenBudget: tokenBudget ?? 2048,
        totalEntries: entryList.length,
        entries: normalizedEntries,
        blockedEntries,
        regexKeyCount,
        v3Features: [...v3Features].sort(),
        usesPrefixPosition,
        usesTiming,
        usesAdvancedWorldInfo,
        semanticSha256,
    };
}

function buildSemanticWorldbookObject(raw) {
    const rawEntries = Array.isArray(raw?.entries)
        ? raw.entries
        : isPlainObject(raw?.entries)
            ? Object.values(raw.entries)
            : [];
    const normalized = rawEntries
        .filter(isPlainObject)
        .map(entry => {
            const keys = Array.isArray(entry.key ?? entry.keys) ? (entry.key ?? entry.keys).map(String) : [];
            const secondary = Array.isArray(entry.keysecondary ?? entry.secondary_keys) ? (entry.keysecondary ?? entry.secondary_keys).map(String) : [];
            return {
                key: keys,
                keysecondary: secondary,
                comment: String(entry.comment ?? ''),
                content: String(entry.content ?? ''),
                constant: Boolean(entry.constant),
                selective: Boolean(entry.selective),
                selectiveLogic: Number(entry.selectiveLogic ?? entry.selective_logic ?? 0),
                order: Number(entry.order ?? entry.insertion_order ?? 100),
                position: normalizePositionValue(entry.position ?? 0),
                disable: entry.disable !== undefined ? Boolean(entry.disable) : (entry.enabled !== undefined ? !entry.enabled : false),
                depth: Number(entry.depth ?? 4),
                role: normalizeRoleValue(entry.role ?? 0),
                caseSensitive: Boolean(entry.caseSensitive ?? entry.case_sensitive ?? false),
                matchWholeWords: Boolean(entry.matchWholeWords ?? entry.match_whole_words ?? false),
                delay: Number(entry.delay ?? 0),
                sticky: Number(entry.sticky ?? 0),
                cooldown: Number(entry.cooldown ?? 0),
                group: String(entry.group ?? '').trim(),
                excludeRecursion: Boolean(entry.excludeRecursion ?? entry.exclude_recursion ?? false),
                preventRecursion: Boolean(entry.preventRecursion ?? entry.prevent_recursion ?? false),
                probability: Number(entry.probability ?? 100),
                useProbability: Boolean(entry.useProbability ?? entry.use_probability ?? false),
            };
        });
    return {
        scan_depth: Number(raw?.scan_depth ?? raw?.scanDepth ?? 4),
        recursive_scanning: Boolean(raw?.recursive_scanning ?? raw?.recursiveScanning ?? false),
        entries: normalized,
    };
}

function buildStWorldbookFileObject(book, finalName) {
    const entriesObj = {};
    for (let i = 0; i < book.entries.length; i++) {
        const entry = book.entries[i];
        entriesObj[String(i)] = {
            uid: i,
            key: entry.key,
            keysecondary: entry.keysecondary,
            comment: entry.comment,
            content: entry.content,
            constant: entry.constant,
            selective: entry.selective,
            selectiveLogic: entry.selectiveLogic,
            order: entry.order,
            position: entry.position,
            disable: entry.disable,
            depth: entry.depth,
            role: entry.role,
            caseSensitive: entry.caseSensitive,
            matchWholeWords: entry.matchWholeWords,
            delay: entry.delay,
            sticky: entry.sticky,
            cooldown: entry.cooldown,
            group: entry.group,
            excludeRecursion: entry.excludeRecursion,
            preventRecursion: entry.preventRecursion,
            probability: entry.probability,
            useProbability: entry.useProbability,
        };
    }
    return {
        name: finalName,
        scan_depth: book.scanDepth,
        token_budget: book.tokenBudget,
        recursive_scanning: book.recursiveScanning,
        entries: entriesObj,
        extensions: {},
    };
}

function buildEmbeddedCharacterBookObject(book, finalName) {
    return {
        name: finalName,
        scan_depth: book.scanDepth,
        token_budget: book.tokenBudget,
        recursive_scanning: book.recursiveScanning,
        entries: book.entries.map((entry, idx) => ({
            id: idx,
            keys: entry.key,
            secondary_keys: entry.keysecondary,
            comment: entry.comment,
            content: entry.content,
            constant: entry.constant,
            selective: entry.selective,
            selective_logic: entry.selectiveLogic,
            insertion_order: entry.order,
            position: entry.position,
            enabled: !entry.disable,
            depth: entry.depth,
            role: entry.role,
            case_sensitive: entry.caseSensitive,
            match_whole_words: entry.matchWholeWords,
            delay: entry.delay,
            sticky: entry.sticky,
            cooldown: entry.cooldown,
            group: entry.group,
            exclude_recursion: entry.excludeRecursion,
            prevent_recursion: entry.preventRecursion,
            probability: entry.probability,
            use_probability: entry.useProbability,
        })),
    };
}

function buildSemanticCharacterObject(cardData) {
    const d = cardData?.data ?? cardData ?? {};
    return {
        name: String(d.name ?? ''),
        description: String(d.description ?? ''),
        personality: String(d.personality ?? ''),
        scenario: String(d.scenario ?? ''),
        first_mes: String(d.first_mes ?? ''),
        mes_example: String(d.mes_example ?? ''),
        creator_notes: String(d.creator_notes ?? ''),
        system_prompt: String(d.system_prompt ?? ''),
        post_history_instructions: String(d.post_history_instructions ?? ''),
        creator: String(d.creator ?? ''),
        character_version: String(d.character_version ?? ''),
        alternate_greetings: Array.isArray(d.alternate_greetings) ? d.alternate_greetings.map(String) : [],
        tags: Array.isArray(d.tags) ? d.tags.map(String) : [],
        extensions: isPlainObject(d.extensions) ? d.extensions : {},
        character_book: d.character_book ? buildSemanticWorldbookObject(d.character_book) : null,
    };
}

function normalizeBridgeOptions(raw) {
    if (raw === undefined || raw === null) {
        return {
            stripCharacterExtras: false,
            basicCharactersOnly: false,
            skipUnsupportedEntries: false,
            skipIncompatibleRegex: false,
        };
    }
    if (!isPlainObject(raw)) {
        throw new BridgeError(400, 'invalid-bridge-options', 'options 必须为对象。');
    }
    for (const key of Object.keys(raw)) {
        if (!ALLOWED_OPTIONS_KEYS.has(key)) {
            throw new BridgeError(400, 'invalid-bridge-options', `不允许的桥接选项：${key}`, { key });
        }
        if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
            throw new BridgeError(400, 'invalid-bridge-options', `桥接选项 ${key} 必须为布尔值。`, { key });
        }
    }
    return {
        stripCharacterExtras: raw.stripCharacterExtras === true,
        basicCharactersOnly: raw.basicCharactersOnly === true,
        skipUnsupportedEntries: raw.skipUnsupportedEntries === true,
        skipIncompatibleRegex: raw.skipIncompatibleRegex === true,
    };
}

function normalizeDecisionEntry(raw, field) {
    if (!isPlainObject(raw)) {
        throw new BridgeError(400, 'invalid-bridge-decision', `决策项必须为对象（${field}）。`, { field });
    }
    for (const key of Object.keys(raw)) {
        if (key !== 'action' && key !== 'targetName') {
            throw new BridgeError(400, 'invalid-bridge-decision', `决策项包含不允许的字段：${key}`, { field, key });
        }
    }
    if (typeof raw.action !== 'string' || !ALLOWED_DECISION_ACTIONS.has(raw.action)) {
        throw new BridgeError(400, 'invalid-bridge-decision', `决策 action 仅允许 create/rename/skip（${field}）。`, { field });
    }
    if (raw.action === 'rename') {
        const sanitizedTarget = sanitizeBridgeName(raw.targetName, `${field}.targetName`);
        return { action: 'rename', targetName: sanitizedTarget };
    }
    if (raw.targetName !== undefined) {
        throw new BridgeError(400, 'invalid-bridge-decision', `仅 rename 决策可提供 targetName（${field}）。`, { field });
    }
    return { action: raw.action };
}

function normalizeBridgeDecisions(raw) {
    if (raw === undefined || raw === null) {
        return { books: {} };
    }
    if (!isPlainObject(raw)) {
        throw new BridgeError(400, 'invalid-bridge-decision', 'decisions 必须为对象。');
    }
    for (const key of Object.keys(raw)) {
        if (key !== 'character' && key !== 'books') {
            throw new BridgeError(400, 'invalid-bridge-decision', `decisions 包含不允许的字段：${key}`, { key });
        }
    }
    const result = { books: {} };
    if (raw.character !== undefined && raw.character !== null) {
        result.character = normalizeDecisionEntry(raw.character, 'decisions.character');
    }
    if (raw.books !== undefined && raw.books !== null) {
        if (!isPlainObject(raw.books)) {
            throw new BridgeError(400, 'invalid-bridge-decision', 'decisions.books 必须为对象。');
        }
        const entries = Object.entries(raw.books);
        if (entries.length > MAX_BOOKS_TOTAL) {
            throw new BridgeError(400, 'invalid-bridge-decision', 'decisions.books 数量超过上限。');
        }
        for (const [key, value] of entries) {
            if (!key || key.length > 256 || FORBIDDEN_KEYS.has(key)) {
                throw new BridgeError(400, 'invalid-bridge-decision', 'decisions.books 键名无效。');
            }
            result.books[key] = normalizeDecisionEntry(value, `decisions.books.${key}`);
        }
    }
    return result;
}

/**
 * Parse the ASCII Base64 `X-Bridge-Options` header (<= 4 KiB).
 * @param {string | string[] | undefined} headerValue
 */
export function parseBridgeOptionsHeader(headerValue) {
    if (headerValue === undefined || headerValue === '') {
        return {
            decisions: normalizeBridgeDecisions(undefined),
            options: normalizeBridgeOptions(undefined),
        };
    }
    if (typeof headerValue !== 'string') {
        throw new BridgeError(400, 'invalid-bridge-options', 'X-Bridge-Options 请求头无效。');
    }
    const trimmed = headerValue.trim();
    if (!trimmed) {
        return {
            decisions: normalizeBridgeDecisions(undefined),
            options: normalizeBridgeOptions(undefined),
        };
    }
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_OPTIONS_HEADER_BYTES) {
        throw new BridgeError(400, 'bridge-options-too-large', 'X-Bridge-Options 请求头超过 4 KiB 限制。');
    }
    if (!BASE64_STRICT_RE.test(trimmed)) {
        throw new BridgeError(400, 'invalid-bridge-options', 'X-Bridge-Options 必须为规范 Base64 编码。');
    }
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length > MAX_OPTIONS_HEADER_BYTES) {
        throw new BridgeError(400, 'bridge-options-too-large', 'X-Bridge-Options 解码后超过 4 KiB 限制。');
    }
    const parsed = parseStrictJson(decoded, { maxDepth: 8, maxNodes: 500, maxStringBytes: 4096 });
    if (!isPlainObject(parsed)) {
        throw new BridgeError(400, 'invalid-bridge-options', 'X-Bridge-Options JSON 必须为对象。');
    }
    for (const key of Object.keys(parsed)) {
        if (!ALLOWED_OPTIONS_PAYLOAD_KEYS.has(key)) {
            throw new BridgeError(400, 'invalid-bridge-options', `X-Bridge-Options 包含不允许的字段：${key}`, { key });
        }
    }
    return {
        decisions: normalizeBridgeDecisions(parsed.decisions),
        options: normalizeBridgeOptions(parsed.options),
    };
}

/**
 * Independently validate and normalize a raw `.hp-tavern.json` handoff bundle.
 * Places ZERO trust in `provenance` or `compatReport`.
 *
 * @param {Buffer | Uint8Array | string} rawBytes
 * @param {{ options?: object }} [params]
 */
export function validateBridgeBundle(rawBytes, params = {}) {
    const options = normalizeBridgeOptions(params.options);

    let buf;
    if (typeof rawBytes === 'string') {
        buf = Buffer.from(rawBytes, 'utf8');
    } else if (Buffer.isBuffer(rawBytes) || rawBytes instanceof Uint8Array) {
        buf = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    } else {
        throw new BridgeError(400, 'invalid-payload', '无效的封包输入。');
    }

    if (buf.length === 0) {
        throw new BridgeError(400, 'empty-payload', '封包内容为空。');
    }
    if (buf.length > MAX_BRIDGE_BYTES) {
        throw new BridgeError(413, 'payload-too-large', `封包体积超过 ${MAX_BRIDGE_BYTES} 字节（16 MiB）上限。`);
    }

    const rawSha256 = sha256Hex(buf);
    const root = parseStrictJson(buf);
    if (!isPlainObject(root)) {
        throw new BridgeError(422, 'invalid-bundle', '封包根节点必须为 JSON 对象。');
    }

    for (const key of Object.keys(root)) {
        if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
            throw new BridgeError(422, 'unknown-top-level-key', `封包包含不允许的顶层字段：${key}`, { key });
        }
    }

    if (root.schema !== BRIDGE_SCHEMA) {
        throw new BridgeError(422, 'invalid-schema', `不支持的封包 schema：${String(root.schema)}`);
    }
    if (root.schemaVersion !== BRIDGE_SCHEMA_VERSION) {
        throw new BridgeError(422, 'unsupported-schema-version', `不支持的封包版本：${String(root.schemaVersion)}`);
    }
    if (typeof root.bundleKind !== 'string' || !ALLOWED_BUNDLE_KINDS.has(root.bundleKind)) {
        throw new BridgeError(422, 'invalid-bundle-kind', `不支持的 bundleKind：${String(root.bundleKind)}`);
    }
    if (root.exportedAt !== undefined && typeof root.exportedAt !== 'string') {
        throw new BridgeError(422, 'invalid-bundle', 'exportedAt 必须为字符串。');
    }
    if (root.producer !== undefined && !isPlainObject(root.producer)) {
        throw new BridgeError(422, 'invalid-bundle', 'producer 必须为对象。');
    }
    if (root.provenance !== undefined && !isPlainObject(root.provenance)) {
        throw new BridgeError(422, 'invalid-bundle', 'provenance 必须为对象。');
    }
    if (root.compatReport !== undefined && !isPlainObject(root.compatReport)) {
        throw new BridgeError(422, 'invalid-bundle', 'compatReport 必须为对象。');
    }

    const bundleKind = root.bundleKind;
    const hasCharacterField = root.character !== undefined;
    const hasAvatarField = root.avatar !== undefined;
    const hasLinkedField = root.linkedLorebooks !== undefined;

    if (hasLinkedField && !Array.isArray(root.linkedLorebooks)) {
        throw new BridgeError(422, 'invalid-bundle', 'linkedLorebooks 必须为数组。');
    }
    const rawLinkedBooks = Array.isArray(root.linkedLorebooks) ? root.linkedLorebooks : [];

    // Strict bundleKind combination invariants
    if (bundleKind === 'lorebook') {
        if (hasCharacterField || hasAvatarField) {
            throw new BridgeError(422, 'invalid-bundle-combination', 'bundleKind=lorebook 禁止包含 character 或 avatar 字段。');
        }
        if (rawLinkedBooks.length === 0) {
            throw new BridgeError(422, 'invalid-bundle-combination', 'bundleKind=lorebook 必须包含至少一本 linkedLorebooks。');
        }
    } else if (bundleKind === 'character') {
        if (!isPlainObject(root.character)) {
            throw new BridgeError(422, 'invalid-bundle-combination', 'bundleKind=character 必须包含有效的 character 对象。');
        }
        if (rawLinkedBooks.length > 0) {
            throw new BridgeError(422, 'invalid-bundle-combination', 'bundleKind=character 要求 linkedLorebooks 缺省或为空数组。');
        }
    } else if (bundleKind === 'character-with-books') {
        if (!isPlainObject(root.character)) {
            throw new BridgeError(422, 'invalid-bundle-combination', 'bundleKind=character-with-books 必须包含有效的 character 对象。');
        }
    }

    // Character card validation (CCv2 / CCv3)
    let normalizedCharacter = null;
    let rawEmbeddedBook = null;
    let avatarResult = null;

    if (hasCharacterField) {
        const charObj = root.character;
        if (!isPlainObject(charObj)) {
            throw new BridgeError(422, 'invalid-character', 'character 必须为对象。');
        }
        const isV2 = charObj.spec === 'chara_card_v2' && charObj.spec_version === '2.0';
        const isV3 = charObj.spec === 'chara_card_v3' && charObj.spec_version === '3.0';
        if (!isV2 && !isV3) {
            throw new BridgeError(422, 'invalid-character-spec', '仅支持 CCv2 (chara_card_v2 2.0) 与 CCv3 (chara_card_v3 3.0) 角色卡。');
        }
        if (!isPlainObject(charObj.data)) {
            throw new BridgeError(422, 'invalid-character', 'character.data 必须为对象。');
        }
        const d = charObj.data;
        if (d.assets !== undefined) {
            throw new BridgeError(422, 'unsupported-character-assets', '桥接封包不支持外链或内嵌 assets 附件。');
        }

        const sanitizedCharName = sanitizeBridgeName(d.name, 'character.data.name');

        const optionalStrings = [
            'description', 'personality', 'scenario', 'first_mes', 'mes_example',
            'creator_notes', 'system_prompt', 'post_history_instructions', 'creator', 'character_version',
        ];
        const cleanData = { name: String(d.name).trim() };
        for (const field of optionalStrings) {
            const val = d[field];
            if (val !== undefined && val !== null && typeof val !== 'string') {
                throw new BridgeError(422, 'invalid-character', `character.data.${field} 必须为字符串。`, { field });
            }
            cleanData[field] = val ?? '';
        }

        for (const arrField of ['alternate_greetings', 'tags']) {
            const val = d[arrField];
            if (val !== undefined && val !== null) {
                if (!Array.isArray(val) || !val.every(item => typeof item === 'string')) {
                    throw new BridgeError(422, 'invalid-character', `character.data.${arrField} 必须为字符串数组。`, { field: arrField });
                }
                cleanData[arrField] = [...val];
            } else {
                cleanData[arrField] = [];
            }
        }

        if (d.extensions !== undefined && d.extensions !== null && !isPlainObject(d.extensions)) {
            throw new BridgeError(422, 'invalid-character', 'character.data.extensions 必须为对象。');
        }
        const rawExtensions = isPlainObject(d.extensions) ? { ...d.extensions } : {};

        if (d.character_book !== undefined && d.character_book !== null) {
            if (!isPlainObject(d.character_book)) {
                throw new BridgeError(422, 'invalid-worldbook', 'character.data.character_book 必须为对象。');
            }
            rawEmbeddedBook = d.character_book;
        }

        if (hasAvatarField) {
            avatarResult = validateAndCleanAvatar(root.avatar);
        }

        normalizedCharacter = {
            spec: charObj.spec,
            specVersion: charObj.spec_version,
            originalName: cleanData.name,
            sanitizedName: sanitizedCharName,
            data: cleanData,
            rawExtensions,
            hasAvatar: Boolean(avatarResult),
            avatar: avatarResult,
        };
    }

    if (bundleKind === 'character-with-books' && !rawEmbeddedBook && rawLinkedBooks.length === 0) {
        throw new BridgeError(422, 'invalid-bundle-combination', 'bundleKind=character-with-books 必须至少包含一本内嵌或关联世界书。');
    }

    // Validate all books independently (ZERO trust in compatReport!)
    const totalBookCount = (rawEmbeddedBook ? 1 : 0) + rawLinkedBooks.length;
    if (totalBookCount > MAX_BOOKS_TOTAL) {
        throw new BridgeError(422, 'too-many-books', `世界书总数超过上限（${MAX_BOOKS_TOTAL}）。`);
    }

    const books = [];
    let totalEntryCount = 0;

    if (rawEmbeddedBook) {
        const book = validateAndNormalizeBook(rawEmbeddedBook, {
            bookKey: 'embedded:0',
            source: 'embedded',
            fallbackName: `${normalizedCharacter.sanitizedName} Lorebook`,
            options,
        });
        totalEntryCount += book.totalEntries;
        books.push(book);
    }

    for (let i = 0; i < rawLinkedBooks.length; i++) {
        const rawBook = rawLinkedBooks[i];
        const sourceBookId = isPlainObject(rawBook) && typeof rawBook.id === 'string' ? rawBook.id : null;
        const book = validateAndNormalizeBook(rawBook, {
            bookKey: `linked:${i}`,
            source: 'linked',
            sourceBookId,
            options,
        });
        totalEntryCount += book.totalEntries;
        books.push(book);
    }

    if (totalEntryCount > MAX_ENTRIES_TOTAL) {
        throw new BridgeError(422, 'too-many-entries-total', `世界书总条目数超过上限（${MAX_ENTRIES_TOTAL}）。`);
    }

    const blockedEntries = books.flatMap(book => book.blockedEntries);
    const unresolvedBlocked = blockedEntries.filter(item => !item.resolved);

    const notices = [];
    if (books.some(b => b.usesPrefixPosition)) {
        notices.push('世界书位置 0/1（角色前/角色后）将映射为前置（prefix），与原酒馆角色前后顺序存在差异。');
    }
    const usesTiming = books.some(b => !(b.source === 'embedded' && options.stripCharacterExtras) && b.usesTiming);
    const usesAdvancedWorldInfo = books.some(b => !(b.source === 'embedded' && options.stripCharacterExtras) && b.usesAdvancedWorldInfo);
    if (usesTiming) {
        notices.push('世界书延迟、持续与冷却（delay/sticky→duration/cooldown）按采纳步数计时，与原酒馆聊天消息步数不等价。');
    }
    if (options.stripCharacterExtras && normalizedCharacter) {
        notices.push('已开启“入库剥离角色扩展与内嵌书”：写入角色库时将移除 extensions 与内嵌 character_book。');
    }
    if (options.basicCharactersOnly) {
        notices.push('已标记建稿建议“只取角色基础资料（basicCharactersOnly）”：不会剥离角色库内原卡，仅在新建作品时跳过扩展与自动关联书。');
    }

    return {
        valid: true,
        rawSha256,
        bundleKind,
        character: normalizedCharacter,
        books,
        blockedEntries,
        hasUnresolvedBlocked: unresolvedBlocked.length > 0,
        recommendedWorkOptions: {
            useWritingTiming: usesTiming,
            useWritingWorldInfo: usesAdvancedWorldInfo,
            basicCharactersOnly: options.basicCharactersOnly,
        },
        notices,
        options,
    };
}

/**
 * Scan user's `characters` and `worlds` directories for collision detection & snapshot verification.
 * Read-only, never writes anything.
 */
function scanUserLibrary(directories) {
    const charactersDir = directories.characters;
    const worldsDir = directories.worlds;
    if (typeof directories.root === 'string' && path.isAbsolute(directories.root)) {
        if (charactersDir) assertRealControlledDir(directories.root, charactersDir, { allowMissing: true });
        if (worldsDir) assertRealControlledDir(directories.root, worldsDir, { allowMissing: true });
    }

    const existingCharacters = new Map();
    const characterEntries = [];
    if (charactersDir && fs.existsSync(charactersDir)) {
        const entries = fs.readdirSync(charactersDir, { withFileTypes: true })
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.png')) continue;
            const fullPath = path.join(charactersDir, entry.name);
            let stat;
            try { stat = fs.statSync(fullPath); } catch { continue; }
            characterEntries.push([entry.name, stat.size, Math.trunc(stat.mtimeMs)]);
            const baseName = entry.name.slice(0, -4);
            const ck = normalizeCollisionKey(baseName);
            let digest = null;
            try {
                const rawPng = fs.readFileSync(fullPath);
                const cardJsonStr = readCard(rawPng);
                const cardObj = JSON.parse(cardJsonStr);
                const visualHash = hashCleanPngVisual(rawPng);
                digest = sha256Hex(canonicalStringify({
                    card: buildSemanticCharacterObject(cardObj),
                    visualHash,
                }));
            } catch {
                digest = null;
            }
            if (!existingCharacters.has(ck)) {
                existingCharacters.set(ck, { filename: entry.name, baseName, fullPath, digest });
            }
        }
    }
    characterEntries.sort((a, b) => a[0].localeCompare(b[0]));

    const existingWorlds = new Map();
    const worldEntries = [];
    if (worldsDir && fs.existsSync(worldsDir)) {
        const entries = fs.readdirSync(worldsDir, { withFileTypes: true })
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
            const fullPath = path.join(worldsDir, entry.name);
            let stat;
            try { stat = fs.statSync(fullPath); } catch { continue; }
            worldEntries.push([entry.name, stat.size, Math.trunc(stat.mtimeMs)]);
            const baseName = entry.name.slice(0, -5);
            const ck = normalizeCollisionKey(baseName);
            let digest = null;
            try {
                const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
                digest = sha256Hex(canonicalStringify(buildSemanticWorldbookObject(parsed)));
            } catch {
                digest = null;
            }
            if (!existingWorlds.has(ck)) {
                existingWorlds.set(ck, { filename: entry.name, baseName, fullPath, digest });
            }
        }
    }
    worldEntries.sort((a, b) => a[0].localeCompare(b[0]));

    return {
        existingCharacters,
        existingWorlds,
        snapshotHash: sha256Hex(canonicalStringify({ characters: characterEntries, worlds: worldEntries })),
    };
}

/**
 * Compute lightweight snapshot hash for fast pre-commit re-verification.
 */
function computeDirectorySnapshotHash(directories) {
    if (typeof directories.root === 'string' && path.isAbsolute(directories.root)) {
        if (directories.characters) assertRealControlledDir(directories.root, directories.characters, { allowMissing: true });
        if (directories.worlds) assertRealControlledDir(directories.root, directories.worlds, { allowMissing: true });
    }
    const readDirSummary = (dir, ext) => {
        if (!dir || !fs.existsSync(dir)) return [];
        const result = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith(ext)) continue;
            try {
                const stat = fs.statSync(path.join(dir, entry.name));
                result.push([entry.name, stat.size, Math.trunc(stat.mtimeMs)]);
            } catch {
                // ignore concurrently removed
            }
        }
        result.sort((a, b) => a[0].localeCompare(b[0]));
        return result;
    };
    return sha256Hex(canonicalStringify({
        characters: readDirSummary(directories.characters, '.png'),
        worlds: readDirSummary(directories.worlds, '.json'),
    }));
}

/**
 * Build full preview + commit plan against user's existing library directories (ZERO writes).
 */
export function planBridgeImport(rawBytes, directories, { decisions: rawDecisions, options: rawOptions } = {}) {
    const options = normalizeBridgeOptions(rawOptions);
    const decisions = normalizeBridgeDecisions(rawDecisions);
    const validated = validateBridgeBundle(rawBytes, { options });
    const library = scanUserLibrary(directories);

    const conflicts = [];
    const notices = [...validated.notices];
    const filesToWrite = [];
    const skippedIds = [];

    // 1. Resolve books FIRST so we know whether the embedded book was created, reused, renamed, stripped, or skipped!
    const claimedBookKeys = new Map();
    const plannedBooks = [];
    let embeddedPlanned = null;

    const resolveBookDecision = book => {
        if (Object.hasOwn(decisions.books, book.bookKey)) return decisions.books[book.bookKey];
        if (book.sourceBookId && Object.hasOwn(decisions.books, book.sourceBookId)) return decisions.books[book.sourceBookId];
        if (Object.hasOwn(decisions.books, book.originalName)) return decisions.books[book.originalName];
        return undefined;
    };

    const canonicalBookDecisions = {};
    const bookAliasMap = {};

    for (const book of validated.books) {
        bookAliasMap[book.bookKey] = book.bookKey;
        if (book.sourceBookId && !Object.hasOwn(bookAliasMap, book.sourceBookId)) {
            bookAliasMap[book.sourceBookId] = book.bookKey;
        }
        if (!Object.hasOwn(bookAliasMap, book.originalName)) {
            bookAliasMap[book.originalName] = book.bookKey;
        }
        const decision = resolveBookDecision(book);
        if (decision) {
            canonicalBookDecisions[book.bookKey] = decision;
        }

        if (book.source === 'embedded' && options.stripCharacterExtras) {
            const planItem = {
                bookKey: book.bookKey,
                source: book.source,
                sourceBookId: book.sourceBookId,
                originalName: book.originalName,
                sanitizedName: book.sanitizedName,
                finalName: null,
                status: 'stripped',
                conflictType: null,
                existingName: null,
                semanticSha256: book.semanticSha256,
                totalEntries: book.totalEntries,
                keptEntries: 0,
                skippedEntries: book.totalEntries,
                regexKeyCount: book.regexKeyCount,
                v3Features: book.v3Features,
                entriesPreview: [],
                _book: book,
            };
            plannedBooks.push(planItem);
            embeddedPlanned = planItem;
            skippedIds.push(`worldbook:${book.bookKey}`);
            continue;
        }

        const entriesPreview = book.entries.map(e => ({
            uid: e.uid,
            comment: e.comment,
            keys: e.key,
            secondaryKeys: e.keysecondary,
            position: e.position,
            depth: e.depth,
            role: e.role,
            delay: e.delay,
            duration: e.sticky,
            cooldown: e.cooldown,
            group: e.group,
            enabled: !e.disable,
        }));

        if (decision?.action === 'skip') {
            const planItem = {
                bookKey: book.bookKey,
                source: book.source,
                sourceBookId: book.sourceBookId,
                originalName: book.originalName,
                sanitizedName: book.sanitizedName,
                finalName: null,
                status: 'skipped',
                conflictType: null,
                existingName: library.existingWorlds.get(normalizeCollisionKey(book.sanitizedName))?.baseName ?? null,
                semanticSha256: book.semanticSha256,
                totalEntries: book.totalEntries,
                keptEntries: book.entries.length,
                skippedEntries: book.totalEntries - book.entries.length,
                regexKeyCount: book.regexKeyCount,
                v3Features: book.v3Features,
                entriesPreview,
                _book: book,
            };
            plannedBooks.push(planItem);
            if (book.source === 'embedded') embeddedPlanned = planItem;
            skippedIds.push(`worldbook:${book.bookKey}`);
            notices.push(`已跳过世界书《${book.sanitizedName}》，不会绑定本地同名世界书。`);
            continue;
        }

        const candidateBase = decision?.action === 'rename' ? decision.targetName : book.sanitizedName;
        const ck = normalizeCollisionKey(candidateBase);
        const claimed = claimedBookKeys.get(ck);
        const existingLocal = library.existingWorlds.get(ck);

        let status;
        let finalName = candidateBase;
        let conflictType = null;
        let existingName = null;

        if (claimed) {
            if (claimed.semanticSha256 === book.semanticSha256 && decision?.action !== 'rename') {
                status = 'identical';
                finalName = claimed.finalName;
                existingName = claimed.finalName;
            } else {
                status = 'conflict';
                conflictType = decision?.action === 'rename' ? 'rename-target-exists' : 'intra-bundle';
                existingName = claimed.finalName;
                conflicts.push({
                    kind: 'worldbook',
                    key: book.bookKey,
                    originalName: book.originalName,
                    targetName: candidateBase,
                    conflictType,
                    existingName,
                });
            }
        } else if (existingLocal) {
            existingName = existingLocal.baseName;
            if (decision?.action === 'rename') {
                status = 'conflict';
                conflictType = 'rename-target-exists';
                conflicts.push({
                    kind: 'worldbook',
                    key: book.bookKey,
                    originalName: book.originalName,
                    targetName: candidateBase,
                    conflictType,
                    existingName,
                });
            } else if (existingLocal.digest && existingLocal.digest === book.semanticSha256 && isSafeReceiptId(existingLocal.baseName)) {
                status = 'identical';
                finalName = existingLocal.baseName;
                claimedBookKeys.set(ck, { bookKey: book.bookKey, semanticSha256: book.semanticSha256, finalName });
            } else {
                status = 'conflict';
                conflictType = 'local-exists';
                conflicts.push({
                    kind: 'worldbook',
                    key: book.bookKey,
                    originalName: book.originalName,
                    targetName: candidateBase,
                    conflictType,
                    existingName,
                });
            }
        } else {
            status = 'create';
            finalName = candidateBase;
            claimedBookKeys.set(ck, { bookKey: book.bookKey, semanticSha256: book.semanticSha256, finalName });
            const stWorldJson = JSON.stringify(buildStWorldbookFileObject(book, finalName), null, 2);
            const bytes = Buffer.from(stWorldJson, 'utf8');
            filesToWrite.push({
                kind: 'worldbook',
                id: finalName,
                bookKey: book.bookKey,
                filename: `${finalName}.json`,
                targetDir: directories.worlds,
                finalPath: path.join(directories.worlds, `${finalName}.json`),
                bytes,
                sha256: sha256Hex(bytes),
            });
        }

        const planItem = {
            bookKey: book.bookKey,
            source: book.source,
            sourceBookId: book.sourceBookId,
            originalName: book.originalName,
            sanitizedName: book.sanitizedName,
            finalName,
            status,
            conflictType,
            existingName,
            semanticSha256: book.semanticSha256,
            totalEntries: book.totalEntries,
            keptEntries: book.entries.length,
            skippedEntries: book.totalEntries - book.entries.length,
            regexKeyCount: book.regexKeyCount,
            v3Features: book.v3Features,
            entriesPreview,
            _book: book,
        };
        plannedBooks.push(planItem);
        if (book.source === 'embedded') embeddedPlanned = planItem;
    }

    // 2. Resolve character card (incorporating embedded book decision & stripCharacterExtras)
    const activeLinkedBookNameByKey = new Map();
    const activeAllBookNameByKey = new Map();
    for (const b of plannedBooks) {
        if (b.status !== 'create' && b.status !== 'identical') continue;
        const sanitizedKey = normalizeCollisionKey(b.sanitizedName);
        if (sanitizedKey && !activeAllBookNameByKey.has(sanitizedKey)) {
            activeAllBookNameByKey.set(sanitizedKey, b.finalName);
        }
        const originalKey = typeof b.originalName === 'string' && b.originalName.trim()
            ? normalizeCollisionKey(b.originalName)
            : '';
        if (originalKey && !activeAllBookNameByKey.has(originalKey)) {
            activeAllBookNameByKey.set(originalKey, b.finalName);
        }
        if (b.source === 'linked') {
            if (sanitizedKey && !activeLinkedBookNameByKey.has(sanitizedKey)) {
                activeLinkedBookNameByKey.set(sanitizedKey, b.finalName);
            }
            if (originalKey && !activeLinkedBookNameByKey.has(originalKey)) {
                activeLinkedBookNameByKey.set(originalKey, b.finalName);
            }
        }
    }

    let plannedCharacter = null;
    if (validated.character) {
        const ch = validated.character;
        const cleanPng = ch.avatar ? ch.avatar.cleanPngBuffer : buildPlaceholderAvatarPng();
        const visualHash = ch.avatar ? ch.avatar.visualSha256 : sha256Hex(cleanPng);

        // Build final card payload to write
        const finalExtensions = options.stripCharacterExtras ? {} : { ...ch.rawExtensions };
        if (!options.stripCharacterExtras) {
            if (embeddedPlanned && (embeddedPlanned.status === 'create' || embeddedPlanned.status === 'identical')) {
                finalExtensions.world = embeddedPlanned.finalName;
            } else if (typeof finalExtensions.world === 'string' && finalExtensions.world.trim()) {
                const wk = normalizeCollisionKey(finalExtensions.world);
                const matchedFinalName = activeLinkedBookNameByKey.get(wk);
                if (matchedFinalName) {
                    finalExtensions.world = matchedFinalName;
                } else {
                    delete finalExtensions.world;
                }
            } else if ('world' in finalExtensions) {
                delete finalExtensions.world;
            }

            if ('extra_worlds' in finalExtensions) {
                if (Array.isArray(finalExtensions.extra_worlds)) {
                    const remapped = [];
                    const seen = new Set();
                    for (const entry of finalExtensions.extra_worlds) {
                        if (typeof entry !== 'string' || !entry.trim()) continue;
                        const matched = activeAllBookNameByKey.get(normalizeCollisionKey(entry));
                        if (matched && !seen.has(matched)) {
                            seen.add(matched);
                            remapped.push(matched);
                        }
                    }
                    if (remapped.length > 0) {
                        finalExtensions.extra_worlds = remapped;
                    } else {
                        delete finalExtensions.extra_worlds;
                    }
                } else {
                    delete finalExtensions.extra_worlds;
                }
            }
        }

        const finalCardData = {
            ...ch.data,
            extensions: finalExtensions,
        };
        if (!options.stripCharacterExtras && embeddedPlanned && (embeddedPlanned.status === 'create' || embeddedPlanned.status === 'identical')) {
            finalCardData.character_book = buildEmbeddedCharacterBookObject(embeddedPlanned._book, embeddedPlanned.finalName);
        }

        const cardPayload = {
            name: finalCardData.name,
            description: finalCardData.description,
            personality: finalCardData.personality,
            scenario: finalCardData.scenario,
            first_mes: finalCardData.first_mes,
            mes_example: finalCardData.mes_example,
            creatorcomment: finalCardData.creator_notes,
            tags: finalCardData.tags,
            spec: ch.spec,
            spec_version: ch.specVersion,
            data: finalCardData,
        };

        const charSemanticSha256 = sha256Hex(canonicalStringify({
            card: buildSemanticCharacterObject(cardPayload),
            visualHash,
        }));

        const charDecision = decisions.character;
        if (charDecision?.action === 'skip') {
            plannedCharacter = {
                spec: ch.spec,
                specVersion: ch.specVersion,
                originalName: ch.originalName,
                sanitizedName: ch.sanitizedName,
                finalFilename: null,
                status: 'skipped',
                conflictType: null,
                existingFilename: library.existingCharacters.get(normalizeCollisionKey(ch.sanitizedName))?.filename ?? null,
                hasAvatar: ch.hasAvatar,
                avatarReencoded: ch.hasAvatar,
                avatarDimensions: ch.avatar ? { width: ch.avatar.width, height: ch.avatar.height } : null,
                strippedExtras: options.stripCharacterExtras,
                semanticSha256: charSemanticSha256,
            };
            skippedIds.push(`character:${ch.sanitizedName}`);
        } else {
            const candidateBase = charDecision?.action === 'rename' ? charDecision.targetName : ch.sanitizedName;
            const ck = normalizeCollisionKey(candidateBase);
            const existingChar = library.existingCharacters.get(ck);

            let status;
            let finalFilename = `${candidateBase}.png`;
            let conflictType = null;
            let existingFilename = existingChar?.filename ?? null;

            if (existingChar) {
                if (charDecision?.action === 'rename') {
                    status = 'conflict';
                    conflictType = 'rename-target-exists';
                    conflicts.push({
                        kind: 'character',
                        key: 'character',
                        originalName: ch.originalName,
                        targetName: candidateBase,
                        conflictType,
                        existingName: existingChar.baseName,
                    });
                } else if (existingChar.digest && existingChar.digest === charSemanticSha256 && isSafeReceiptId(existingChar.filename)) {
                    status = 'identical';
                    finalFilename = existingChar.filename;
                } else {
                    status = 'conflict';
                    conflictType = 'local-exists';
                    conflicts.push({
                        kind: 'character',
                        key: 'character',
                        originalName: ch.originalName,
                        targetName: candidateBase,
                        conflictType,
                        existingName: existingChar.baseName,
                    });
                }
            } else {
                status = 'create';
                finalFilename = `${candidateBase}.png`;
                const finalPngBytes = embedCharacterCardPng(cleanPng, cardPayload);
                filesToWrite.push({
                    kind: 'character',
                    id: finalFilename,
                    filename: finalFilename,
                    targetDir: directories.characters,
                    finalPath: path.join(directories.characters, finalFilename),
                    bytes: finalPngBytes,
                    sha256: sha256Hex(finalPngBytes),
                });
            }

            plannedCharacter = {
                spec: ch.spec,
                specVersion: ch.specVersion,
                originalName: ch.originalName,
                sanitizedName: ch.sanitizedName,
                finalFilename,
                status,
                conflictType,
                existingFilename,
                hasAvatar: ch.hasAvatar,
                avatarReencoded: ch.hasAvatar,
                avatarDimensions: ch.avatar ? { width: ch.avatar.width, height: ch.avatar.height } : null,
                strippedExtras: options.stripCharacterExtras,
                semanticSha256: charSemanticSha256,
            };
        }
    }

    // Recompute unresolved blocked entries (exclude stripped/skipped books!)
    const activeBookKeys = new Set(
        plannedBooks.filter(b => b.status !== 'skipped' && b.status !== 'stripped').map(b => b.bookKey),
    );
    const activeBlocked = validated.blockedEntries.filter(item => activeBookKeys.has(item.bookKey));
    const unresolvedBlocked = activeBlocked.filter(item => !item.resolved);

    let blockReason = null;
    if (conflicts.length > 0) {
        blockReason = 'unresolved-conflicts';
    } else if (unresolvedBlocked.some(b => b.codes.some(c => c !== 'incompatible_regex_key'))) {
        blockReason = 'unsupported-entries-blocked';
    } else if (unresolvedBlocked.some(b => b.codes.includes('incompatible_regex_key'))) {
        blockReason = 'incompatible-regex-blocked';
    }

    const canCommit = blockReason === null;

    // Recompute recommendedWorkOptions based on non-skipped/non-stripped books
    const activePlannedBooks = plannedBooks.filter(b => b.status === 'create' || b.status === 'identical');
    const recommendedWorkOptions = {
        useWritingTiming: activePlannedBooks.some(b => b._book.usesTiming),
        useWritingWorldInfo: activePlannedBooks.some(b => b._book.usesAdvancedWorldInfo),
        basicCharactersOnly: options.basicCharactersOnly,
    };

    const importedCharacterId = plannedCharacter && (plannedCharacter.status === 'create' || plannedCharacter.status === 'identical')
        ? plannedCharacter.finalFilename
        : null;
    const importedWorldbookIds = [];
    const seenImportedBooks = new Set();
    for (const b of activePlannedBooks) {
        if (!seenImportedBooks.has(b.finalName)) {
            seenImportedBooks.add(b.finalName);
            importedWorldbookIds.push(b.finalName);
        }
    }

    const normalizedDecisions = {
        ...(decisions.character ? { character: decisions.character } : {}),
        books: canonicalBookDecisions,
    };

    const publicBooks = plannedBooks.map(({ _book, ...rest }) => rest);

    return {
        rawSha256: validated.rawSha256,
        bundleKind: validated.bundleKind,
        character: plannedCharacter,
        books: publicBooks,
        conflicts,
        blockedEntries: validated.blockedEntries,
        notices,
        canCommit,
        blockReason,
        recommendedWorkOptions,
        decisions: normalizedDecisions,
        bookAliasMap,
        options,
        targetSnapshot: library.snapshotHash,
        plan: {
            filesToWrite,
            importedCharacterId,
            importedWorldbookIds,
            reusedIds: {
                character: plannedCharacter?.status === 'identical' ? plannedCharacter.finalFilename : null,
                worldbooks: [...new Set(activePlannedBooks.filter(b => b.status === 'identical').map(b => b.finalName))],
            },
            createdIds: {
                character: plannedCharacter?.status === 'create' ? plannedCharacter.finalFilename : null,
                worldbooks: [...new Set(activePlannedBooks.filter(b => b.status === 'create').map(b => b.finalName))],
            },
            skippedIds,
            recommendedWorkOptions,
            notices,
        },
    };
}

function writeFileFsyncSync(filePath, content) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const fd = fs.openSync(filePath, 'w', 0o600);
    try {
        let offset = 0;
        while (offset < buf.length) {
            const written = fs.writeSync(fd, buf, offset, buf.length - offset, offset);
            if (written <= 0) {
                throw new Error('Short write returned 0 bytes');
            }
            offset += written;
        }
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

function fsyncDirBestEffort(dirPath) {
    try {
        const fd = fs.openSync(dirPath, 'r');
        try {
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        // Not all filesystems support fsync on directories.
    }
}

function writeJsonAtomicFsyncSync(filePath, obj) {
    const dir = path.dirname(filePath);
    const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        writeFileFsyncSync(tmpPath, JSON.stringify(obj, null, 2));
        fs.renameSync(tmpPath, filePath);
        fsyncDirBestEffort(dir);
    } catch (err) {
        try {
            fs.rmSync(tmpPath, { force: true });
        } catch {
            // Best-effort temp cleanup.
        }
        throw err;
    }
}

function isSafePathInside(parentDir, targetPath) {
    const resolvedParent = path.resolve(parentDir);
    const resolvedTarget = path.resolve(targetPath);
    return resolvedTarget === resolvedParent || resolvedTarget.startsWith(resolvedParent + path.sep);
}

/**
 * Enforce that `rootDir` is a real non-symlink directory and that every path segment
 * from `rootDir` down to `targetDir` is a real non-symlink directory contained within `realpath(rootDir)`.
 *
 * @param {string} rootDir
 * @param {string} targetDir
 * @param {{ createIfMissing?: boolean, allowMissing?: boolean }} [options]
 * @returns {{ exists: boolean, resolvedPath: string, realRoot: string, realPath: string | null }}
 */
export function assertRealControlledDir(rootDir, targetDir, { createIfMissing = false, allowMissing = false } = {}) {
    if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) {
        throw new BridgeError(500, 'invalid-controlled-dir', '用户数据根目录必须为绝对路径。');
    }
    if (typeof targetDir !== 'string' || !targetDir) {
        throw new BridgeError(500, 'invalid-controlled-dir', '受控目标目录无效。');
    }

    const resolvedRoot = path.resolve(rootDir);
    const resolvedTarget = path.resolve(targetDir);

    let rootStat;
    try {
        rootStat = fs.lstatSync(resolvedRoot);
    } catch (err) {
        if (err && err.code === 'ENOENT') {
            throw new BridgeError(500, 'bridge-root-missing', '用户数据根目录不存在。');
        }
        throw new BridgeError(500, 'bridge-dir-check-failed', '无法校验用户数据根目录。');
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new BridgeError(409, 'bridge-symlink-rejected', '用户数据根目录必须为真实目录，禁止符号链接。');
    }

    let realRoot;
    try {
        realRoot = fs.realpathSync(resolvedRoot);
    } catch {
        throw new BridgeError(500, 'bridge-dir-check-failed', '无法解析用户数据根目录真实路径。');
    }

    if (!isSafePathInside(resolvedRoot, resolvedTarget)) {
        throw new BridgeError(409, 'bridge-symlink-rejected', '目标目录不在受控用户根目录内。');
    }

    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (rel !== '') {
        const segments = rel.split(path.sep);
        let cur = resolvedRoot;
        for (const seg of segments) {
            if (!seg || seg === '.' || seg === '..') {
                throw new BridgeError(409, 'bridge-symlink-rejected', '受控目录包含非法路径段。');
            }
            cur = path.join(cur, seg);
            let st;
            try {
                st = fs.lstatSync(cur);
            } catch (err) {
                if (err && err.code === 'ENOENT') {
                    if (createIfMissing) {
                        try {
                            fs.mkdirSync(cur, { mode: 0o700 });
                            fsyncDirBestEffort(path.dirname(cur));
                        } catch (mkdirErr) {
                            if (!mkdirErr || mkdirErr.code !== 'EEXIST') {
                                throw new BridgeError(500, 'bridge-dir-create-failed', '创建受控目录失败。');
                            }
                        }
                        try {
                            st = fs.lstatSync(cur);
                        } catch {
                            throw new BridgeError(500, 'bridge-dir-check-failed', '创建受控目录后校验失败。');
                        }
                        if (st.isSymbolicLink() || !st.isDirectory()) {
                            throw new BridgeError(409, 'bridge-symlink-rejected', '受控目录路径包含符号链接或非目录项。');
                        }
                        continue;
                    }
                    if (allowMissing) {
                        return { exists: false, resolvedPath: resolvedTarget, realRoot, realPath: null };
                    }
                    throw new BridgeError(500, 'bridge-dir-missing', '受控目录不存在。');
                }
                throw new BridgeError(500, 'bridge-dir-check-failed', '校验受控目录失败。');
            }
            if (st.isSymbolicLink() || !st.isDirectory()) {
                throw new BridgeError(409, 'bridge-symlink-rejected', '受控目录路径包含符号链接或非目录项。');
            }
        }
    }

    let realTarget;
    try {
        realTarget = fs.realpathSync(resolvedTarget);
    } catch {
        throw new BridgeError(500, 'bridge-dir-check-failed', '无法解析受控目录真实路径。');
    }
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
        throw new BridgeError(409, 'bridge-symlink-rejected', '受控目录真实路径超出用户根目录范围。');
    }

    return { exists: true, resolvedPath: resolvedTarget, realRoot, realPath: realTarget };
}

function resolveControlledUserDirectories(rawDirs) {
    const userRoot = path.resolve(rawDirs.root);
    const characters = path.resolve(rawDirs.characters ?? path.join(userRoot, 'characters'));
    const worlds = path.resolve(rawDirs.worlds ?? path.join(userRoot, 'worlds'));
    assertRealControlledDir(userRoot, characters, { allowMissing: true });
    assertRealControlledDir(userRoot, worlds, { allowMissing: true });
    return { root: userRoot, characters, worlds };
}

function readFileUtf8NoFollowSync(filePath) {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(filePath, flags);
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
            throw Object.assign(new Error('Not a regular file'), { code: 'EINVAL' });
        }
        return fs.readFileSync(fd, 'utf8');
    } finally {
        fs.closeSync(fd);
    }
}

function isSafeSingleSegment(name) {
    if (typeof name !== 'string' || !name || name.length > 256) return false;
    if (name === '.' || name === '..' || FORBIDDEN_KEYS.has(name)) return false;
    if (CONTROL_CHAR_RE.test(name)) return false;
    if (name.includes('/') || name.includes('\\')) return false;
    return true;
}

function isSafeRelativePosixPath(relPath) {
    if (typeof relPath !== 'string' || !relPath || relPath.length > 512) return false;
    if (CONTROL_CHAR_RE.test(relPath) || relPath.includes('\\')) return false;
    if (relPath.startsWith('/') || relPath.endsWith('/')) return false;
    const segments = relPath.split('/');
    if (segments.length === 0) return false;
    for (const seg of segments) {
        if (!isSafeSingleSegment(seg)) return false;
    }
    return true;
}

function resolveSafeStagedPath(txDir, stagedRelPath) {
    if (!isSafeRelativePosixPath(stagedRelPath)) return null;
    const segments = stagedRelPath.split('/');
    if (segments.length !== 1) return null;
    const filename = segments[0];
    if (filename === 'journal.json' || filename.endsWith('.tmp')) return null;
    const resolvedTx = path.resolve(txDir);
    const resolved = path.resolve(resolvedTx, filename);
    if (!isSafePathInside(resolvedTx, resolved) || resolved === resolvedTx || path.dirname(resolved) !== resolvedTx) {
        return null;
    }
    return resolved;
}

function resolveSafeFinalPath(rootDir, finalRelPath, kind = null) {
    if (!isSafeRelativePosixPath(finalRelPath)) return null;
    const segments = finalRelPath.split('/');
    if (segments.length !== 2) return null;
    const [subdir, filename] = segments;
    if (subdir !== 'characters' && subdir !== 'worlds') return null;
    if (kind === 'character' && subdir !== 'characters') return null;
    if (kind === 'worldbook' && subdir !== 'worlds') return null;
    const resolvedRoot = path.resolve(rootDir);
    const expectedParent = path.resolve(resolvedRoot, subdir);
    const resolved = path.resolve(expectedParent, filename);
    if (!isSafePathInside(expectedParent, resolved) || resolved === expectedParent || path.dirname(resolved) !== expectedParent) {
        return null;
    }
    return { resolvedPath: resolved, expectedParent, subdir };
}

function hasOnlyAllowedKeys(obj, allowedSet) {
    if (!isPlainObject(obj)) return false;
    for (const key of Object.keys(obj)) {
        if (FORBIDDEN_KEYS.has(key) || !allowedSet.has(key)) return false;
    }
    return true;
}

export const MAX_RECEIPT_ID_LEN = 255;

export function isSafeReceiptId(value) {
    if (typeof value !== 'string' || value.length < 1 || value.length > MAX_RECEIPT_ID_LEN) return false;
    if (value.trim() !== value) return false;
    if (CONTROL_CHAR_RE.test(value)) return false;
    if (value.includes('/') || value.includes('\\') || value.includes('..')) return false;
    return true;
}

const isSafeReceiptIdValue = isSafeReceiptId;

function isAllowedReceiptNotice(value) {
    if (typeof value !== 'string' || !value || value.length > 512) return false;
    if (CONTROL_CHAR_RE.test(value)) return false;
    if (ALLOWED_STATIC_NOTICES.has(value)) return true;
    if (SKIPPED_BOOK_NOTICE_RE.test(value) && !value.includes('..')) return true;
    return false;
}

function sanitizeReceiptNotices(notices) {
    if (!Array.isArray(notices)) return [];
    const out = [];
    for (const item of notices) {
        if (out.length >= 64) break;
        if (isAllowedReceiptNotice(item)) {
            out.push(item);
        }
    }
    return out;
}

/**
 * Compute irreversible session binding hash from `(userRoot, sessionKey)`.
 * Ensures raw `userRoot`, cookies, CSRF tokens, or session keys never appear on disk.
 *
 * @param {string} userRoot
 * @param {string} sessionKey
 * @returns {string}
 */
export function computeSessionBinding(userRoot, sessionKey) {
    return crypto
        .createHmac('sha256', 'st-bridge-session-binding-v1')
        .update(path.resolve(userRoot))
        .update('\0')
        .update(String(sessionKey))
        .digest('hex');
}

function computePlanDigest(tokenRecord) {
    return sha256Hex(canonicalStringify({
        rawSha256: tokenRecord.rawSha256,
        decisions: tokenRecord.normalizedDecisions,
        options: tokenRecord.normalizedOptions,
        importedCharacterId: tokenRecord.plan.importedCharacterId,
        importedWorldbookIds: tokenRecord.plan.importedWorldbookIds,
        reusedIds: tokenRecord.plan.reusedIds,
        createdIds: tokenRecord.plan.createdIds,
        skippedIds: tokenRecord.plan.skippedIds,
        recommendedWorkOptions: tokenRecord.plan.recommendedWorkOptions,
    }));
}

export function validateSanitizedReceiptRecord(raw) {
    if (!hasOnlyAllowedKeys(raw, ALLOWED_RECEIPT_RECORD_KEYS)) return null;
    if (raw.schemaVersion !== BRIDGE_SCHEMA_VERSION) return null;
    if (typeof raw.receiptId !== 'string' || !RECEIPT_ID_RE.test(raw.receiptId)) return null;
    if (typeof raw.clientRequestId !== 'string' || !CLIENT_REQUEST_ID_RE.test(raw.clientRequestId)) return null;
    if (typeof raw.committedAt !== 'string' || !ISO_TIMESTAMP_RE.test(raw.committedAt)) return null;
    if (typeof raw.sessionBinding !== 'string' || !SHA256_HEX_RE.test(raw.sessionBinding)) return null;
    if (typeof raw.planDigest !== 'string' || !SHA256_HEX_RE.test(raw.planDigest)) return null;
    if (raw.tokenHash !== undefined && (typeof raw.tokenHash !== 'string' || !SHA256_HEX_RE.test(raw.tokenHash))) {
        return null;
    }
    if (raw.submittedFingerprint !== undefined
        && (typeof raw.submittedFingerprint !== 'string' || !SHA256_HEX_RE.test(raw.submittedFingerprint))) {
        return null;
    }

    const resp = raw.response;
    if (!hasOnlyAllowedKeys(resp, ALLOWED_RECEIPT_RESPONSE_KEYS)) return null;
    if (resp.schemaVersion !== BRIDGE_SCHEMA_VERSION) return null;
    if (resp.receiptId !== raw.receiptId) return null;
    if (resp.clientRequestId !== raw.clientRequestId) return null;
    if (resp.importedCharacterId !== null && !isSafeReceiptIdValue(resp.importedCharacterId)) return null;
    if (!Array.isArray(resp.importedWorldbookIds) || resp.importedWorldbookIds.length > MAX_BOOKS_TOTAL) return null;
    if (!resp.importedWorldbookIds.every(isSafeReceiptIdValue)) return null;

    for (const groupKey of ['reusedIds', 'createdIds']) {
        const group = resp[groupKey];
        if (!hasOnlyAllowedKeys(group, ALLOWED_RECEIPT_ID_GROUP_KEYS)) return null;
        if (group.character !== null && !isSafeReceiptIdValue(group.character)) return null;
        if (!Array.isArray(group.worldbooks) || group.worldbooks.length > MAX_BOOKS_TOTAL) return null;
        if (!group.worldbooks.every(isSafeReceiptIdValue)) return null;
    }

    if (!Array.isArray(resp.skippedIds) || resp.skippedIds.length > MAX_BOOKS_TOTAL + 1) return null;
    if (!resp.skippedIds.every(isSafeReceiptIdValue)) return null;

    const recOpts = resp.recommendedWorkOptions;
    if (!hasOnlyAllowedKeys(recOpts, ALLOWED_RECOMMENDED_OPTIONS_KEYS)) return null;
    if (typeof recOpts.useWritingTiming !== 'boolean'
        || typeof recOpts.useWritingWorldInfo !== 'boolean'
        || typeof recOpts.basicCharactersOnly !== 'boolean') {
        return null;
    }

    if (!Array.isArray(resp.notices) || resp.notices.length > 64) return null;
    if (!resp.notices.every(isAllowedReceiptNotice)) return null;

    const sanitized = {
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        receiptId: raw.receiptId,
        clientRequestId: raw.clientRequestId,
        committedAt: raw.committedAt,
        sessionBinding: raw.sessionBinding,
        planDigest: raw.planDigest,
        ...(raw.tokenHash !== undefined ? { tokenHash: raw.tokenHash } : {}),
        ...(raw.submittedFingerprint !== undefined ? { submittedFingerprint: raw.submittedFingerprint } : {}),
        response: {
            schemaVersion: BRIDGE_SCHEMA_VERSION,
            receiptId: resp.receiptId,
            clientRequestId: resp.clientRequestId,
            importedCharacterId: resp.importedCharacterId,
            importedWorldbookIds: [...resp.importedWorldbookIds],
            reusedIds: {
                character: resp.reusedIds.character,
                worldbooks: [...resp.reusedIds.worldbooks],
            },
            createdIds: {
                character: resp.createdIds.character,
                worldbooks: [...resp.createdIds.worldbooks],
            },
            skippedIds: [...resp.skippedIds],
            recommendedWorkOptions: {
                useWritingTiming: recOpts.useWritingTiming,
                useWritingWorldInfo: recOpts.useWritingWorldInfo,
                basicCharactersOnly: recOpts.basicCharactersOnly,
            },
            notices: [...resp.notices],
        },
    };
    return sanitized;
}

function buildSanitizedReceiptRecord({
    receiptId,
    clientRequestId,
    committedAt,
    sessionBinding,
    planDigest,
    tokenHash,
    submittedFingerprint,
    plan,
}) {
    if (typeof tokenHash !== 'string' || !SHA256_HEX_RE.test(tokenHash)
        || typeof submittedFingerprint !== 'string' || !SHA256_HEX_RE.test(submittedFingerprint)) {
        throw new BridgeError(500, 'receipt-allowlist-violation', '生成的回执缺少有效的不可逆指纹。');
    }
    const notices = sanitizeReceiptNotices(plan.notices);
    const candidate = {
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        receiptId,
        clientRequestId,
        committedAt,
        sessionBinding,
        planDigest,
        tokenHash,
        submittedFingerprint,
        response: {
            schemaVersion: BRIDGE_SCHEMA_VERSION,
            receiptId,
            clientRequestId,
            importedCharacterId: plan.importedCharacterId ?? null,
            importedWorldbookIds: Array.isArray(plan.importedWorldbookIds) ? [...plan.importedWorldbookIds] : [],
            reusedIds: {
                character: plan.reusedIds?.character ?? null,
                worldbooks: Array.isArray(plan.reusedIds?.worldbooks) ? [...plan.reusedIds.worldbooks] : [],
            },
            createdIds: {
                character: plan.createdIds?.character ?? null,
                worldbooks: Array.isArray(plan.createdIds?.worldbooks) ? [...plan.createdIds.worldbooks] : [],
            },
            skippedIds: Array.isArray(plan.skippedIds) ? [...plan.skippedIds] : [],
            recommendedWorkOptions: {
                useWritingTiming: Boolean(plan.recommendedWorkOptions?.useWritingTiming),
                useWritingWorldInfo: Boolean(plan.recommendedWorkOptions?.useWritingWorldInfo),
                basicCharactersOnly: Boolean(plan.recommendedWorkOptions?.basicCharactersOnly),
            },
            notices,
        },
    };
    const validated = validateSanitizedReceiptRecord(candidate);
    if (!validated) {
        throw new BridgeError(500, 'receipt-allowlist-violation', '生成的回执不符合白名单格式。');
    }
    return validated;
}

function buildSanitizedJournal({ txId, clientRequestId, createdAt, state, files, receipt = undefined }) {
    if (typeof txId !== 'string' || !TX_ID_RE.test(txId)) {
        throw new BridgeError(500, 'invalid-journal-tx-id', '事务标识格式非法。');
    }
    const sanitizedFiles = files.map(file => {
        const entry = {
            kind: file.kind,
            id: file.id,
            stagedRelPath: file.stagedRelPath,
            finalRelPath: file.finalRelPath,
            sha256: file.sha256,
            bytesLength: file.bytesLength,
        };
        if (file.stagedDev !== undefined) entry.stagedDev = String(file.stagedDev);
        if (file.stagedIno !== undefined) entry.stagedIno = String(file.stagedIno);
        return entry;
    });
    const journal = {
        schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
        txId,
        clientRequestId,
        createdAt,
        state,
        files: sanitizedFiles,
    };
    if (receipt !== undefined) {
        const validReceipt = validateSanitizedReceiptRecord(receipt);
        if (!validReceipt) {
            throw new BridgeError(500, 'receipt-allowlist-violation', '日志内嵌回执不符合白名单格式。');
        }
        journal.receipt = validReceipt;
    }
    return journal;
}

function receiptsMatchExactly(a, b) {
    if (!a || !b) return false;
    return a.schemaVersion === b.schemaVersion
        && a.receiptId === b.receiptId
        && a.clientRequestId === b.clientRequestId
        && a.committedAt === b.committedAt
        && a.sessionBinding === b.sessionBinding
        && a.planDigest === b.planDigest
        && a.tokenHash === b.tokenHash
        && a.submittedFingerprint === b.submittedFingerprint
        && canonicalStringify(a.response) === canonicalStringify(b.response);
}

/**
 * Strictly validate a complete v2 staging journal envelope BEFORE branching on committed vs uncommitted recovery.
 *
 * @param {unknown} journal
 * @param {string} expectedTxDirName
 * @param {string} resolvedRoot
 * @returns {{ ok: true, journal: any, validReceipt: any | null } | { ok: false, reason: string, warning: string, legacyUncommitted?: boolean }}
 */
function validateV2JournalEnvelope(journal, expectedTxDirName, resolvedRoot) {
    if (!isPlainObject(journal)) {
        return {
            ok: false,
            reason: 'invalid-journal',
            warning: `Retained ${expectedTxDirName}: journal.json must be a plain object.`,
        };
    }

    if (journal.schemaVersion !== BRIDGE_JOURNAL_SCHEMA_VERSION) {
        if (journal.state === 'committed') {
            if (journal.receipt === undefined || journal.receipt === null) {
                return {
                    ok: false,
                    reason: 'legacy-committed-missing-receipt',
                    warning: `Retained ${expectedTxDirName}: legacy committed journal is missing embedded receipt; please inspect manually.`,
                };
            }
            return {
                ok: false,
                reason: 'legacy-journal-schema-version',
                warning: `Retained ${expectedTxDirName}: committed journal does not use schemaVersion ${BRIDGE_JOURNAL_SCHEMA_VERSION}; refusing to persist receipt.`,
            };
        }
        if (journal.state === 'staging' || journal.state === 'committing') {
            return {
                ok: false,
                reason: 'legacy-uncommitted-journal',
                legacyUncommitted: true,
                warning: `Retained ${expectedTxDirName}: legacy uncommitted journal lacks v2 hardlink ownership proof; files preserved.`,
            };
        }
        return {
            ok: false,
            reason: 'invalid-journal',
            warning: `Retained ${expectedTxDirName}: journal.json has unsupported schemaVersion or state.`,
        };
    }

    if (!hasOnlyAllowedKeys(journal, ALLOWED_JOURNAL_KEYS)) {
        return {
            ok: false,
            reason: 'invalid-journal-keys',
            warning: `Retained ${expectedTxDirName}: v2 journal contains disallowed top-level fields.`,
        };
    }

    if (typeof journal.txId !== 'string' || !TX_ID_RE.test(journal.txId) || expectedTxDirName !== `tx-${journal.txId}`) {
        return {
            ok: false,
            reason: 'journal-txid-mismatch',
            warning: `Retained ${expectedTxDirName}: journal txId does not match directory name.`,
        };
    }

    if (typeof journal.clientRequestId !== 'string' || !CLIENT_REQUEST_ID_RE.test(journal.clientRequestId)) {
        return {
            ok: false,
            reason: 'invalid-journal-metadata',
            warning: `Retained ${expectedTxDirName}: journal clientRequestId is invalid.`,
        };
    }

    if (typeof journal.createdAt !== 'string' || !ISO_TIMESTAMP_RE.test(journal.createdAt)) {
        return {
            ok: false,
            reason: 'invalid-journal-metadata',
            warning: `Retained ${expectedTxDirName}: journal createdAt timestamp is invalid.`,
        };
    }

    if (typeof journal.state !== 'string' || !ALLOWED_JOURNAL_STATES.has(journal.state)) {
        return {
            ok: false,
            reason: 'invalid-journal-state',
            warning: `Retained ${expectedTxDirName}: journal state is invalid.`,
        };
    }

    if (!Array.isArray(journal.files) || journal.files.length > MAX_BOOKS_TOTAL + 1) {
        return {
            ok: false,
            reason: 'invalid-journal-files',
            warning: `Retained ${expectedTxDirName}: journal.files is not a valid bounded array.`,
        };
    }

    const txDir = path.join(resolvedRoot, '.bridge-staging', expectedTxDirName);
    for (const file of journal.files) {
        if (!hasOnlyAllowedKeys(file, ALLOWED_JOURNAL_FILE_KEYS)) {
            return {
                ok: false,
                reason: 'invalid-journal-file-entry',
                warning: `Retained ${expectedTxDirName}: journal file entry contains disallowed fields.`,
            };
        }
        if (file.kind !== 'character' && file.kind !== 'worldbook') {
            return {
                ok: false,
                reason: 'invalid-journal-file-entry',
                warning: `Retained ${expectedTxDirName}: journal file entry has invalid kind.`,
            };
        }
        if (!isSafeReceiptIdValue(file.id)) {
            return {
                ok: false,
                reason: 'invalid-journal-file-entry',
                warning: `Retained ${expectedTxDirName}: journal file entry has invalid id.`,
            };
        }
        if (typeof file.stagedRelPath !== 'string' || !resolveSafeStagedPath(txDir, file.stagedRelPath)) {
            return {
                ok: false,
                reason: 'invalid-journal-file-entry',
                warning: `Retained ${expectedTxDirName}: journal file entry has invalid stagedRelPath.`,
            };
        }
        if (typeof file.finalRelPath !== 'string' || !resolveSafeFinalPath(resolvedRoot, file.finalRelPath, file.kind)) {
            return {
                ok: false,
                reason: 'invalid-journal-file-entry',
                warning: `Retained ${expectedTxDirName}: journal file entry has invalid finalRelPath.`,
            };
        }
        if (typeof file.sha256 !== 'string' || !SHA256_HEX_RE.test(file.sha256)) {
            return {
                ok: false,
                reason: 'invalid-journal-file-entry',
                warning: `Retained ${expectedTxDirName}: journal file entry has invalid sha256.`,
            };
        }
        if (!Number.isSafeInteger(file.bytesLength) || file.bytesLength < 0) {
            return {
                ok: false,
                reason: 'invalid-journal-file-entry',
                warning: `Retained ${expectedTxDirName}: journal file entry has invalid bytesLength.`,
            };
        }
        const hasDev = file.stagedDev !== undefined;
        const hasIno = file.stagedIno !== undefined;
        if (journal.state === 'committing') {
            if (typeof file.stagedDev !== 'string' || !DECIMAL_UINT_RE.test(file.stagedDev)
                || typeof file.stagedIno !== 'string' || !DECIMAL_UINT_RE.test(file.stagedIno)) {
                return {
                    ok: false,
                    reason: 'invalid-journal-file-entry',
                    warning: `Retained ${expectedTxDirName}: committing journal entry missing valid stagedDev/stagedIno.`,
                };
            }
        } else if (hasDev || hasIno) {
            if (typeof file.stagedDev !== 'string' || !DECIMAL_UINT_RE.test(file.stagedDev)
                || typeof file.stagedIno !== 'string' || !DECIMAL_UINT_RE.test(file.stagedIno)) {
                return {
                    ok: false,
                    reason: 'invalid-journal-file-entry',
                    warning: `Retained ${expectedTxDirName}: journal entry has malformed stagedDev/stagedIno.`,
                };
            }
        }
    }

    let validReceipt = null;
    if (journal.state === 'committed') {
        if (journal.receipt === undefined || journal.receipt === null) {
            return {
                ok: false,
                reason: 'invalid-committed-receipt',
                warning: `Retained ${expectedTxDirName}: committed v2 journal is missing embedded receipt.`,
            };
        }
        validReceipt = validateSanitizedReceiptRecord(journal.receipt);
        if (!validReceipt) {
            return {
                ok: false,
                reason: 'invalid-committed-receipt',
                warning: `Retained ${expectedTxDirName}: committed journal receipt failed allowlist validation.`,
            };
        }
        if (validReceipt.clientRequestId !== journal.clientRequestId
            || validReceipt.response.clientRequestId !== journal.clientRequestId
            || validReceipt.receiptId !== validReceipt.response.receiptId) {
            return {
                ok: false,
                reason: 'journal-receipt-mismatch',
                warning: `Retained ${expectedTxDirName}: committed journal receipt identifiers do not match journal envelope.`,
            };
        }
    } else if (journal.receipt !== undefined || Object.hasOwn(journal, 'receipt')) {
        return {
            ok: false,
            reason: 'uncommitted-journal-has-receipt',
            warning: `Retained ${expectedTxDirName}: uncommitted journal (${journal.state}) must not carry an embedded receipt.`,
        };
    }

    return { ok: true, journal, validReceipt };
}

/**
 * Remove a target file ONLY if strict dev/ino hardlink ownership + SHA-256 + controlled parent dir checks ALL pass.
 * Keeps `targetFd` open across fstat, streaming SHA-256 hash verification, and final pre-unlink lstat check.
 * Never unlinks external files even when they have an identical SHA-256!
 *
 * @param {string} rootDir
 * @param {string} txDir
 * @param {Record<string, any>} entry
 * @returns {{ removed: boolean, finalPath?: string, reason?: string, preserved?: boolean, needsRetain?: boolean }}
 */
function removeOwnedCommittedFile(rootDir, txDir, entry) {
    if (!isPlainObject(entry)) {
        return { removed: false, reason: 'invalid-entry', preserved: true, needsRetain: true };
    }
    if (entry.kind !== 'character' && entry.kind !== 'worldbook') {
        return { removed: false, reason: 'invalid-kind', preserved: true, needsRetain: true };
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
        return { removed: false, reason: 'invalid-sha256', preserved: true, needsRetain: true };
    }
    if (typeof entry.stagedRelPath !== 'string' || typeof entry.finalRelPath !== 'string') {
        return { removed: false, reason: 'missing-staged-evidence', preserved: true, needsRetain: true };
    }

    const resolvedRoot = path.resolve(rootDir);
    const stagingBase = path.resolve(resolvedRoot, '.bridge-staging');
    const resolvedTxDir = path.resolve(txDir);
    if (!isSafePathInside(stagingBase, resolvedTxDir) || resolvedTxDir === stagingBase) {
        return { removed: false, reason: 'invalid-tx-dir', preserved: true, needsRetain: true };
    }

    // Validate rootDir, stagingBase, and txDir as real non-symlink controlled directories
    try {
        assertRealControlledDir(resolvedRoot, resolvedTxDir);
    } catch {
        return { removed: false, reason: 'invalid-tx-dir', preserved: true, needsRetain: true };
    }

    const stagedPath = resolveSafeStagedPath(resolvedTxDir, entry.stagedRelPath);
    const finalResolved = resolveSafeFinalPath(resolvedRoot, entry.finalRelPath, entry.kind);
    if (!stagedPath || !finalResolved) {
        return { removed: false, reason: 'invalid-path', preserved: true, needsRetain: true };
    }
    const { resolvedPath: finalPath, expectedParent } = finalResolved;

    // Controlled parent dir (characters/ or worlds/) must be a real non-symlink dir inside rootDir
    try {
        const parentCheck = assertRealControlledDir(resolvedRoot, expectedParent, { allowMissing: true });
        if (!parentCheck.exists) {
            return { removed: false, reason: 'final-missing', preserved: false };
        }
    } catch {
        return { removed: false, reason: 'parent-not-real-dir', preserved: true, needsRetain: true };
    }

    // Check finalPath first: if it doesn't exist, nothing was linked at this index
    let finalStat;
    try {
        finalStat = fs.lstatSync(finalPath, { bigint: true });
    } catch (err) {
        if (err && err.code === 'ENOENT') {
            return { removed: false, reason: 'final-missing', preserved: false };
        }
        return { removed: false, reason: 'final-stat-failed', preserved: true, needsRetain: true };
    }
    if (finalStat.isSymbolicLink() || !finalStat.isFile()) {
        return { removed: false, reason: 'symlink-preserved', preserved: true };
    }

    // Check stagedPath evidence: MUST exist as a regular non-symlink file inside txDir
    let stagedStat;
    try {
        stagedStat = fs.lstatSync(stagedPath, { bigint: true });
    } catch {
        return { removed: false, reason: 'missing-staged-evidence', preserved: true, needsRetain: true };
    }
    if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
        return { removed: false, reason: 'missing-staged-evidence', preserved: true, needsRetain: true };
    }

    // Strict journal stagedDev / stagedIno check when recorded
    if (entry.stagedDev !== undefined || entry.stagedIno !== undefined) {
        if (typeof entry.stagedDev !== 'string' || !DECIMAL_UINT_RE.test(entry.stagedDev)
            || typeof entry.stagedIno !== 'string' || !DECIMAL_UINT_RE.test(entry.stagedIno)) {
            return { removed: false, reason: 'journal-stat-mismatch', preserved: true, needsRetain: true };
        }
        if (String(stagedStat.dev) !== entry.stagedDev || String(stagedStat.ino) !== entry.stagedIno) {
            return { removed: false, reason: 'journal-stat-mismatch', preserved: true, needsRetain: true };
        }
    }

    // Strict hardlink identity check: finalPath MUST share exact (dev, ino) with THIS tx's stagedPath!
    if (finalStat.dev !== stagedStat.dev || finalStat.ino !== stagedStat.ino) {
        return { removed: false, reason: 'inode-mismatch', preserved: true };
    }

    // Keep targetFd OPEN across fstat check, chunked SHA-256 verification, and final pre-unlink lstat check
    let targetFd = null;
    try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
        try {
            targetFd = fs.openSync(finalPath, flags);
        } catch (openErr) {
            if (openErr && openErr.code === 'ENOENT') {
                return { removed: false, reason: 'final-missing', preserved: false };
            }
            if (openErr && openErr.code === 'ELOOP') {
                return { removed: false, reason: 'symlink-preserved', preserved: true };
            }
            return { removed: false, reason: 'read-failed', preserved: true, needsRetain: true };
        }

        const fdStat = fs.fstatSync(targetFd, { bigint: true });
        if (!fdStat.isFile() || fdStat.dev !== stagedStat.dev || fdStat.ino !== stagedStat.ino) {
            return { removed: false, reason: 'inode-mismatch', preserved: true };
        }
        if (entry.stagedDev !== undefined && entry.stagedIno !== undefined) {
            if (String(fdStat.dev) !== entry.stagedDev || String(fdStat.ino) !== entry.stagedIno) {
                return { removed: false, reason: 'journal-stat-mismatch', preserved: true, needsRetain: true };
            }
        }

        // Compute SHA-256 directly by reading chunks from the still-open targetFd
        const hasher = crypto.createHash('sha256');
        const chunkBuf = Buffer.allocUnsafe(64 * 1024);
        for (;;) {
            const bytesRead = fs.readSync(targetFd, chunkBuf, 0, chunkBuf.length, null);
            if (bytesRead === 0) break;
            hasher.update(chunkBuf.subarray(0, bytesRead));
        }
        if (hasher.digest('hex') !== entry.sha256) {
            return { removed: false, reason: 'hash-mismatch', preserved: true };
        }

        // Immediately before unlink (while targetFd is STILL open), re-verify controlled dir and (dev, ino)
        try {
            assertRealControlledDir(resolvedRoot, expectedParent);
        } catch {
            return { removed: false, reason: 'parent-not-real-dir', preserved: true, needsRetain: true };
        }

        let preUnlinkStat;
        try {
            preUnlinkStat = fs.lstatSync(finalPath, { bigint: true });
        } catch (err) {
            if (err && err.code === 'ENOENT') {
                return { removed: false, reason: 'final-missing', preserved: false };
            }
            return { removed: false, reason: 'final-stat-failed', preserved: true, needsRetain: true };
        }
        if (preUnlinkStat.isSymbolicLink()
            || !preUnlinkStat.isFile()
            || preUnlinkStat.dev !== stagedStat.dev
            || preUnlinkStat.ino !== stagedStat.ino) {
            return { removed: false, reason: 'inode-mismatch', preserved: true };
        }

        try {
            fs.unlinkSync(finalPath);
            fsyncDirBestEffort(expectedParent);
            return { removed: true, finalPath };
        } catch {
            return { removed: false, reason: 'unlink-failed', preserved: true, needsRetain: true };
        }
    } catch {
        return { removed: false, reason: 'read-failed', preserved: true, needsRetain: true };
    } finally {
        if (targetFd !== null) {
            try { fs.closeSync(targetFd); } catch { /* ignore */ }
        }
    }
}

function receiptDiskPath(rootDir, clientRequestId) {
    return path.join(path.resolve(rootDir), '.bridge-staging', 'receipts', `${sha256Hex(clientRequestId)}.json`);
}

function readPersistedReceiptStatus(rootDir, clientRequestId) {
    const resolvedRoot = path.resolve(rootDir);
    const receiptsDir = path.join(resolvedRoot, '.bridge-staging', 'receipts');
    const dirCheck = assertRealControlledDir(resolvedRoot, receiptsDir, { allowMissing: true });
    if (!dirCheck.exists) {
        return { status: 'missing', record: null };
    }

    const filePath = receiptDiskPath(resolvedRoot, clientRequestId);
    let stat;
    try {
        stat = fs.lstatSync(filePath);
    } catch (err) {
        if (err && err.code === 'ENOENT') {
            return { status: 'missing', record: null };
        }
        return { status: 'corrupt', record: null };
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
        return { status: 'corrupt', record: null };
    }
    try {
        const rawText = readFileUtf8NoFollowSync(filePath);
        const parsed = JSON.parse(rawText);
        const validated = validateSanitizedReceiptRecord(parsed);
        if (!validated || validated.clientRequestId !== clientRequestId) {
            return { status: 'corrupt', record: null };
        }
        return { status: 'valid', record: validated };
    } catch {
        return { status: 'corrupt', record: null };
    }
}

function persistReceipt(rootDir, record) {
    const validated = validateSanitizedReceiptRecord(record);
    if (!validated) {
        throw new Error('Refusing to persist receipt that violates allowlist schema');
    }
    const resolvedRoot = path.resolve(rootDir);
    const receiptsDir = path.join(resolvedRoot, '.bridge-staging', 'receipts');
    assertRealControlledDir(resolvedRoot, receiptsDir, { createIfMissing: true });
    writeJsonAtomicFsyncSync(receiptDiskPath(resolvedRoot, validated.clientRequestId), validated);
}

function persistReceiptAndVerify(rootDir, record) {
    persistReceipt(rootDir, record);
    const verified = readPersistedReceiptStatus(rootDir, record.clientRequestId);
    if (verified.status !== 'valid' || !receiptsMatchExactly(verified.record, record)) {
        throw new Error('Persisted receipt verification failed');
    }
    return verified.record;
}

/**
 * Recover any unfinished `.bridge-staging/tx-*` transactions under `rootDir`.
 * - Enforces non-symlink real controlled directories and fails closed (`failed > 0`) on any validation/readdir error.
 * - Validates the complete v2 journal envelope BEFORE branching on `committed` vs `staging`/`committing`.
 * - For `committed` v2 journals: reconstructs missing receipt or verifies/reuses identical receipt
 *   before removing `txDir`. Conflicts, legacy journals, mismatched receipts, and corrupt journals
 *   are RETAINED without persisting receipts or deleting target files.
 * - For `staging`/`committing` v2 journals: unlinks ONLY target files proven by `(dev, ino)`
 *   hardlink identity to `txDir`'s staged file AND matching SHA-256 inside controlled subdirs.
 *
 * @param {string} rootDir
 * @param {{ onBeforePersistReceipt?: (ctx: { txName: string, receiptRecord: any }) => void }} [options]
 * @returns {{
 *   recovered: number,
 *   removedFiles: string[],
 *   restoredReceipts: string[],
 *   reusedReceipts: string[],
 *   skippedRollback: Array<{ txName: string, finalRelPath: string | null, reason: string }>,
 *   retainedTxDirs: Array<{ txName: string, reason: string }>,
 *   conflicts: Array<{ txName: string, clientRequestId: string | null, reason: string }>,
 *   warnings: string[],
 *   failed: number,
 * }}
 */
export function recoverBridgeStaging(rootDir, options = {}) {
    const result = {
        recovered: 0,
        removedFiles: [],
        restoredReceipts: [],
        reusedReceipts: [],
        skippedRollback: [],
        retainedTxDirs: [],
        conflicts: [],
        warnings: [],
        failed: 0,
    };

    if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) {
        result.failed += 1;
        result.warnings.push('Staging recovery failed: rootDir must be an absolute path.');
        return result;
    }
    const resolvedRoot = path.resolve(rootDir);
    const stagingBase = path.join(resolvedRoot, '.bridge-staging');

    let stagingCheck;
    try {
        stagingCheck = assertRealControlledDir(resolvedRoot, stagingBase, { allowMissing: true });
    } catch (err) {
        result.failed += 1;
        result.warnings.push(`Staging recovery failed: invalid staging directory (${err?.code || 'dir-check-failed'}).`);
        return result;
    }
    if (!stagingCheck.exists) {
        return result;
    }

    // Validate receipts subdir (if present) is a real non-symlink controlled dir before touching anything
    try {
        assertRealControlledDir(resolvedRoot, path.join(stagingBase, 'receipts'), { allowMissing: true });
    } catch (err) {
        result.failed += 1;
        result.warnings.push(`Staging recovery failed: invalid receipts directory (${err?.code || 'dir-check-failed'}).`);
        return result;
    }

    let entries;
    try {
        entries = fs.readdirSync(stagingBase, { withFileTypes: true })
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (err) {
        result.failed += 1;
        result.warnings.push(`Staging recovery failed: unable to read staging directory (${err?.code || 'readdir-failed'}).`);
        return result;
    }

    const retainTx = (txName, reason, warningMsg) => {
        result.retainedTxDirs.push({ txName, reason });
        if (warningMsg) result.warnings.push(warningMsg);
    };

    for (const entry of entries) {
        if (!entry.name.startsWith('tx-')) continue;
        const txName = entry.name;
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
            result.failed += 1;
            retainTx(txName, 'invalid-tx-dir', `Retained ${txName}: staging transaction entry is not a real directory.`);
            continue;
        }
        const txDir = path.join(stagingBase, txName);
        try {
            assertRealControlledDir(resolvedRoot, txDir);
        } catch (err) {
            result.failed += 1;
            retainTx(txName, 'invalid-tx-dir', `Retained ${txName}: staging transaction directory failed controlled-dir check (${err?.code || 'invalid'}).`);
            continue;
        }

        const journalPath = path.join(txDir, 'journal.json');
        let rawJournalText = null;
        try {
            const jStat = fs.lstatSync(journalPath);
            if (!jStat.isFile() || jStat.isSymbolicLink()) {
                retainTx(txName, 'corrupt-journal', `Retained ${txName}: journal.json is not a regular file.`);
                continue;
            }
            rawJournalText = readFileUtf8NoFollowSync(journalPath);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                retainTx(txName, 'corrupt-journal', `Retained ${txName}: journal.json is missing.`);
                continue;
            }
            result.failed += 1;
            retainTx(
                txName,
                'journal-read-failed',
                `Retained ${txName}: failed to read journal.json (${err?.code || 'io-error'}).`,
            );
            continue;
        }

        let journal = null;
        try {
            journal = JSON.parse(rawJournalText);
        } catch {
            retainTx(txName, 'corrupt-journal', `Retained ${txName}: journal.json is unparseable.`);
            continue;
        }

        // Strict complete v2 journal envelope validation BEFORE either recovery branch!
        const envelope = validateV2JournalEnvelope(journal, txName, resolvedRoot);
        if (!envelope.ok) {
            if (envelope.legacyUncommitted && Array.isArray(journal.files)) {
                for (const file of journal.files) {
                    const refPath = typeof file?.finalRelPath === 'string'
                        ? file.finalRelPath
                        : typeof file?.finalPath === 'string'
                            ? path.basename(file.finalPath)
                            : null;
                    result.skippedRollback.push({
                        txName,
                        finalRelPath: refPath,
                        reason: 'legacy-journal-no-hardlink-proof',
                    });
                }
            }
            retainTx(txName, envelope.reason, envelope.warning);
            continue;
        }

        // Case 1: Journal already committed -> NEVER roll back target files!
        if (journal.state === 'committed') {
            const validReceipt = envelope.validReceipt;

            let existingStatus;
            try {
                existingStatus = readPersistedReceiptStatus(resolvedRoot, validReceipt.clientRequestId);
            } catch (err) {
                result.failed += 1;
                retainTx(
                    txName,
                    'receipt-dir-invalid',
                    `Retained ${txName}: failed to validate persisted receipt directory (${err?.code || 'dir-check-failed'}).`,
                );
                continue;
            }

            if (existingStatus.status === 'missing') {
                try {
                    if (typeof options.onBeforePersistReceipt === 'function') {
                        options.onBeforePersistReceipt({ txName, receiptRecord: validReceipt });
                    }
                    persistReceiptAndVerify(resolvedRoot, validReceipt);
                } catch {
                    result.failed += 1;
                    retainTx(
                        txName,
                        'receipt-persist-failed',
                        `Retained ${txName}: failed to persist receipt ${validReceipt.receiptId}; retry later.`,
                    );
                    continue;
                }
                result.restoredReceipts.push(validReceipt.receiptId);
                fs.rmSync(txDir, { recursive: true, force: true });
                fsyncDirBestEffort(stagingBase);
                result.recovered += 1;
                continue;
            }

            if (existingStatus.status === 'valid') {
                if (receiptsMatchExactly(existingStatus.record, validReceipt)) {
                    result.reusedReceipts.push(validReceipt.receiptId);
                    fs.rmSync(txDir, { recursive: true, force: true });
                    fsyncDirBestEffort(stagingBase);
                    result.recovered += 1;
                    continue;
                }
                result.conflicts.push({
                    txName,
                    clientRequestId: validReceipt.clientRequestId,
                    reason: 'receipt-conflict',
                });
                retainTx(
                    txName,
                    'receipt-conflict',
                    `Retained ${txName}: persisted receipt conflicts with committed journal receipt ${validReceipt.receiptId}.`,
                );
                continue;
            }

            // existingStatus.status === 'corrupt'
            result.conflicts.push({
                txName,
                clientRequestId: validReceipt.clientRequestId,
                reason: 'receipt-corrupt',
            });
            retainTx(
                txName,
                'receipt-corrupt',
                `Retained ${txName}: existing persisted receipt file is corrupted; refusing to overwrite.`,
            );
            continue;
        }

        // Case 2: Validated v2 uncommitted journal ('staging' or 'committing')
        let shouldRetain = false;
        for (const file of journal.files) {
            const outcome = removeOwnedCommittedFile(resolvedRoot, txDir, file);
            if (outcome.removed) {
                result.removedFiles.push(outcome.finalPath);
            } else if (outcome.reason !== 'final-missing') {
                result.skippedRollback.push({
                    txName,
                    finalRelPath: typeof file.finalRelPath === 'string' ? file.finalRelPath : null,
                    reason: outcome.reason || 'preserved',
                });
                result.warnings.push(`Preserved target in ${txName} (${file.finalRelPath}): ${outcome.reason}.`);
                if (outcome.needsRetain) {
                    shouldRetain = true;
                }
            }
        }

        if (shouldRetain) {
            retainTx(
                txName,
                'missing-rollback-evidence',
                `Retained ${txName}: missing or inconsistent staging evidence; target files preserved.`,
            );
            continue;
        }

        fs.rmSync(txDir, { recursive: true, force: true });
        fsyncDirBestEffort(stagingBase);
        result.recovered += 1;
    }

    return result;
}

/**
 * Run crash recovery for `userRoot` and mark `state.recoveredRoots` ONLY if recovery succeeds
 * with zero unrecovered failures or retained transactions.
 *
 * @param {string} userRoot
 * @param {ReturnType<typeof createBridgeState>} [state]
 * @param {{ onBeforePersistReceipt?: (ctx: { txName: string, receiptRecord: any }) => void }} [options]
 */
export function ensureBridgeRecovered(userRoot, state = null, options = {}) {
    const resolvedRoot = path.resolve(userRoot);
    const result = recoverBridgeStaging(resolvedRoot, options);
    if (state?.recoveredRoots) {
        if (result.failed === 0 && result.retainedTxDirs.length === 0) {
            state.recoveredRoots.add(resolvedRoot);
        } else {
            state.recoveredRoots.delete(resolvedRoot);
        }
    }
    return result;
}

/**
 * Create shared in-memory state for bridge tokens, locks, receipts, per-root lifecycle, and sliding-window rate limits.
 * Shared across users inside `createConversationHost`, or standalone per router in unit tests.
 */
export function createBridgeState() {
    return {
        /** @type {boolean} */
        closed: false,
        /** @type {Map<string, any>} */
        tokens: new Map(),
        /** @type {Map<string, any>} */
        receipts: new Map(),
        /** @type {Map<string, Promise<unknown>>} */
        userLocks: new Map(),
        /** @type {number[]} */
        globalTimestamps: [],
        /** @type {Map<string, number[]>} */
        userTimestamps: new Map(),
        /** @type {Set<string>} */
        recoveredRoots: new Set(),
        /** @type {Map<string, number>} */
        rootGenerations: new Map(),
        /** @type {Set<string>} */
        blockedRoots: new Set(),
        /** @type {Map<string, { count: number, waiters: Array<() => void> }>} */
        activeRequests: new Map(),
    };
}

function getRootGeneration(state, resolvedRoot) {
    return state?.rootGenerations?.get(resolvedRoot) ?? 0;
}

function bumpRootGeneration(state, resolvedRoot) {
    if (!state?.rootGenerations) return 0;
    const next = (state.rootGenerations.get(resolvedRoot) ?? 0) + 1;
    state.rootGenerations.set(resolvedRoot, next);
    return next;
}

function acquireActiveRequest(state, resolvedRoot) {
    if (!state?.activeRequests) return;
    let entry = state.activeRequests.get(resolvedRoot);
    if (!entry) {
        entry = { count: 0, waiters: [] };
        state.activeRequests.set(resolvedRoot, entry);
    }
    entry.count += 1;
}

function releaseActiveRequest(state, resolvedRoot) {
    const entry = state?.activeRequests?.get(resolvedRoot);
    if (!entry) return;
    entry.count = Math.max(0, entry.count - 1);
    if (entry.count === 0) {
        state.activeRequests.delete(resolvedRoot);
        const waiters = entry.waiters.splice(0, entry.waiters.length);
        for (const resolve of waiters) {
            resolve();
        }
    }
}

function enterBridgeRequest(state, resolvedRoot) {
    const entryGen = getRootGeneration(state, resolvedRoot);
    acquireActiveRequest(state, resolvedRoot);
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        releaseActiveRequest(state, resolvedRoot);
    };
    return { resolvedRoot, entryGen, release };
}

function isBridgeLifecycleValid(state, lifecycle) {
    if (!lifecycle) return false;
    return !state?.closed
        && !state?.blockedRoots?.has(lifecycle.resolvedRoot)
        && getRootGeneration(state, lifecycle.resolvedRoot) === lifecycle.entryGen;
}

function buildLifecycleInvalidError(state) {
    if (state?.closed) {
        return new BridgeError(503, 'shutting-down', '服务正在关闭，请稍后重试。');
    }
    return new BridgeError(503, 'workspace-changing', '账号数据正在变更，请稍后重试。');
}

function waitForActiveRequests(state, resolvedRoot) {
    const entry = state?.activeRequests?.get(resolvedRoot);
    if (!entry || entry.count === 0) return Promise.resolve();
    return new Promise(resolve => {
        entry.waiters.push(resolve);
    });
}

function purgeBridgeRootState(state, resolvedRoot) {
    if (!state) return;
    if (state.tokens) {
        for (const [tokenKey, rec] of state.tokens.entries()) {
            if (rec?.userRoot === resolvedRoot) {
                state.tokens.delete(tokenKey);
            }
        }
    }
    if (state.receipts) {
        const prefix = `${resolvedRoot}\0`;
        for (const key of state.receipts.keys()) {
            if (key.startsWith(prefix)) {
                state.receipts.delete(key);
            }
        }
    }
    state.recoveredRoots?.delete(resolvedRoot);
    state.userTimestamps?.delete(resolvedRoot);
    state.rateWindows?.delete?.(resolvedRoot);
}

function assertRootNotInvalidated(state, resolvedRoot, entryGen) {
    if (state?.closed || state?.blockedRoots?.has(resolvedRoot) || getRootGeneration(state, resolvedRoot) !== entryGen) {
        throw buildLifecycleInvalidError(state);
    }
}

function assertBridgeLifecycleValid(state, lifecycle) {
    if (!isBridgeLifecycleValid(state, lifecycle)) {
        throw buildLifecycleInvalidError(state);
    }
}

/**
 * Drain and invalidate all bridge in-memory state for `root` while running `change()`,
 * blocking new requests for `root` with `503 workspace-changing` without disturbing any other user.
 *
 * @template T
 * @param {ReturnType<typeof createBridgeState>} state
 * @param {string} root
 * @param {() => T | Promise<T>} change
 * @returns {Promise<T>}
 */
export async function withBridgeUserDataChange(state, root, change) {
    if (!state || typeof root !== 'string' || !path.isAbsolute(root)) {
        return await change();
    }
    const resolvedRoot = path.resolve(root);
    state.blockedRoots.add(resolvedRoot);
    bumpRootGeneration(state, resolvedRoot);

    try {
        // Drain all active in-flight bridge requests AND any active userLocks chain for resolvedRoot ONLY
        for (;;) {
            const active = state.activeRequests.get(resolvedRoot);
            const lock = state.userLocks.get(resolvedRoot);
            if ((!active || active.count === 0) && !lock) break;
            const waits = [];
            if (active && active.count > 0) {
                waits.push(waitForActiveRequests(state, resolvedRoot));
            }
            if (lock) {
                waits.push(lock.catch(() => {}));
            }
            await Promise.all(waits);
        }

        purgeBridgeRootState(state, resolvedRoot);
        return await change();
    } finally {
        if (!state.closed) {
            bumpRootGeneration(state, resolvedRoot);
        }
        purgeBridgeRootState(state, resolvedRoot);
        state.blockedRoots.delete(resolvedRoot);
    }
}

/**
 * Drain all active roots and clear shared bridge state on server shutdown.
 *
 * @param {ReturnType<typeof createBridgeState>} state
 */
export async function closeBridgeState(state) {
    if (!state) return;
    state.closed = true;
    const rootsToDrain = new Set([
        ...state.activeRequests.keys(),
        ...state.userLocks.keys(),
        ...state.recoveredRoots.keys(),
        ...state.rootGenerations.keys(),
    ]);
    for (const root of rootsToDrain) {
        state.blockedRoots.add(root);
        bumpRootGeneration(state, root);
    }

    for (;;) {
        const waits = [];
        for (const root of state.activeRequests.keys()) {
            waits.push(waitForActiveRequests(state, root));
        }
        for (const lock of state.userLocks.values()) {
            waits.push(lock.catch(() => {}));
        }
        if (waits.length === 0) break;
        await Promise.all(waits);
    }

    state.tokens.clear();
    state.receipts.clear();
    state.userLocks.clear();
    state.globalTimestamps.length = 0;
    state.userTimestamps.clear();
    state.rateWindows?.clear?.();
    state.recoveredRoots.clear();
    state.blockedRoots.clear();
    state.activeRequests.clear();
    state.rootGenerations.clear();
}

function deriveSessionKey(req) {
    const handle = typeof req.user?.profile?.handle === 'string'
        ? req.user.profile.handle
        : typeof req.user?.handle === 'string'
            ? req.user.handle
            : '';
    const root = typeof req.user?.directories?.root === 'string' ? path.resolve(req.user.directories.root) : '';
    const sessionHandle = typeof req.session?.handle === 'string' ? req.session.handle : '';
    const sessionVersion = req.session?.version != null ? String(req.session.version) : '';
    const csrf = typeof req.session?.csrfToken === 'string' ? req.session.csrfToken : '';
    return sha256Hex(JSON.stringify([root, handle, sessionHandle, sessionVersion, csrf]));
}

function isStrictJsonContentType(headerValue) {
    if (typeof headerValue !== 'string') return false;
    const parts = headerValue.split(';').map(part => part.trim());
    if (!parts.length || parts[0].toLowerCase() !== 'application/json') return false;
    if (parts.length === 1) return true;
    if (parts.length > 2 || !parts[1]) return false;
    const match = /^charset\s*=\s*"?([a-z0-9._-]+)"?$/i.exec(parts[1]);
    return Boolean(match && match[1].toLowerCase() === 'utf-8');
}

function checkLoopbackPeer(req) {
    const remote = req.socket?.remoteAddress;
    return typeof remote === 'string' && LOOPBACK_REMOTE_ADDRESSES.has(remote);
}

function checkHostAndOrigin(req) {
    const hostHeader = req.headers['host'];
    if (typeof hostHeader !== 'string') return { ok: false, code: 'bridge-invalid-host', message: '缺少有效的 Host 请求头。' };
    const trimmedHost = hostHeader.trim();
    if (!trimmedHost || /[\s/@?#\\]/.test(trimmedHost)) {
        return { ok: false, code: 'bridge-invalid-host', message: 'Host 请求头格式非法。' };
    }

    const protocol = req.protocol === 'https' || Boolean(req.socket && 'encrypted' in req.socket && req.socket.encrypted)
        ? 'https'
        : 'http';

    let expectedUrl;
    try {
        expectedUrl = new URL(`${protocol}://${trimmedHost}`);
    } catch {
        return { ok: false, code: 'bridge-invalid-host', message: 'Host 请求头无法解析。' };
    }
    if (expectedUrl.pathname !== '/' || expectedUrl.search !== '' || expectedUrl.hash !== ''
        || expectedUrl.username !== '' || expectedUrl.password !== '') {
        return { ok: false, code: 'bridge-invalid-host', message: 'Host 请求头包含非法组成部分。' };
    }

    const hostname = expectedUrl.hostname.toLowerCase();
    if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]' && hostname !== '::1') {
        return { ok: false, code: 'bridge-invalid-host', message: '桥接接口仅允许本机回环 Host。' };
    }

    const localPort = req.socket?.localPort;
    if (Number.isSafeInteger(localPort) && localPort > 0) {
        const effectivePort = expectedUrl.port ? Number(expectedUrl.port) : (protocol === 'https' ? 443 : 80);
        if (effectivePort !== localPort) {
            return { ok: false, code: 'bridge-invalid-host', message: 'Host 端口与服务端监听端口不匹配。' };
        }
    }

    const secFetchSite = req.headers['sec-fetch-site'];
    if (secFetchSite !== undefined) {
        if (typeof secFetchSite !== 'string') {
            return { ok: false, code: 'bridge-cross-origin', message: 'Sec-Fetch-Site 请求头非法。' };
        }
        const normalizedSite = secFetchSite.trim().toLowerCase();
        if (normalizedSite !== 'same-origin' && normalizedSite !== 'none') {
            return { ok: false, code: 'bridge-cross-origin', message: '禁止跨源访问桥接接口。' };
        }
    }

    const originHeader = req.headers['origin'];
    if (originHeader !== undefined) {
        if (typeof originHeader !== 'string') {
            return { ok: false, code: 'bridge-cross-origin', message: 'Origin 请求头非法。' };
        }
        const rawOrigin = originHeader.trim();
        if (!rawOrigin || rawOrigin.toLowerCase() === 'null') {
            return { ok: false, code: 'bridge-cross-origin', message: '禁止 null 或空 Origin 访问桥接接口。' };
        }
        let parsedOrigin;
        try {
            parsedOrigin = new URL(rawOrigin);
        } catch {
            return { ok: false, code: 'bridge-cross-origin', message: 'Origin 格式非法。' };
        }
        if ((parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:')
            || rawOrigin !== parsedOrigin.origin
            || parsedOrigin.origin !== expectedUrl.origin
            || parsedOrigin.port !== expectedUrl.port) {
            return { ok: false, code: 'bridge-cross-origin', message: 'Origin 与本机源或端口不匹配。' };
        }
    }

    return { ok: true };
}

/**
 * Read raw request body stream chunk-by-chunk up to `maxBytes` (works with or without Content-Length).
 * Aborts immediately on overflow or client disconnect without leaving any temp files.
 */
function readRawStreamLimited(req, maxBytes) {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
        const declared = Number(contentLengthHeader);
        if (!Number.isFinite(declared) || declared < 0 || !Number.isInteger(declared)) {
            return Promise.reject(new BridgeError(400, 'invalid-content-length', 'Content-Length 无效。'));
        }
        if (declared > maxBytes) {
            return Promise.reject(new BridgeError(413, 'payload-too-large', `请求体超过 ${maxBytes} 字节（16 MiB）上限。`));
        }
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        let total = 0;
        const chunks = [];

        const finish = (err, value) => {
            if (settled) return;
            settled = true;
            req.off('data', onData);
            req.off('end', onEnd);
            req.off('error', onError);
            req.off('aborted', onAborted);
            req.off('close', onClose);
            if (err) {
                chunks.length = 0;
                reject(err);
            } else {
                resolve(value);
            }
        };

        const onData = chunk => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
                req.pause();
                finish(new BridgeError(413, 'payload-too-large', `请求体超过 ${maxBytes} 字节（16 MiB）上限。`));
                return;
            }
            chunks.push(buf);
        };

        const onEnd = () => {
            if (settled) return;
            finish(null, Buffer.concat(chunks, total));
        };

        const onError = err => {
            finish(err instanceof BridgeError ? err : new BridgeError(400, 'stream-read-error', '读取请求流失败。'));
        };

        const onAborted = () => {
            finish(new BridgeError(499, 'client-aborted', '客户端已取消上传。'));
        };

        const onClose = () => {
            if (!settled && !req.complete) {
                finish(new BridgeError(499, 'client-aborted', '客户端连接提前关闭。'));
            }
        };

        req.on('data', onData);
        req.on('end', onEnd);
        req.on('error', onError);
        req.on('aborted', onAborted);
        req.on('close', onClose);
    });
}

function sendBridgeError(res, err) {
    if (res.headersSent) return;
    if (err instanceof BridgeError) {
        if (err.status === 413) {
            res.setHeader('Connection', 'close');
        }
        res.status(err.status).json({
            error: {
                code: err.code,
                message: err.message,
                ...(err.details !== undefined ? { details: err.details } : {}),
            },
        });
        return;
    }
    res.status(500).json({
        error: {
            code: 'bridge-internal-error',
            message: '桥接导入处理失败。',
        },
    });
}

/**
 * Create the Express router for `/api/conversation/v1/workspace/writing/bridge`.
 * MUST be mounted strictly BEFORE any `express.json()` body parser.
 *
 * @param {object} _services
 * @param {{
 *   csrfEnabled?: boolean,
 *   bridgeState?: ReturnType<typeof createBridgeState>,
 *   now?: () => number,
 *   rateLimit?: { userPerMin?: number, globalPerMin?: number, windowMs?: number },
 *   onBeforeCommitFile?: (ctx: { index: number, file: any, txId: string, txDir: string }) => void | Promise<void>,
 *   onAfterCommittedJournal?: (ctx: { txId: string, txDir: string, receiptId: string, clientRequestId: string, receiptRecord: any }) => void | Promise<void>,
 *   onBeforePersistReceipt?: (ctx: { txId: string, txDir: string, receiptId: string, clientRequestId: string, receiptRecord: any }) => void | Promise<void>,
 *   onAfterPersistReceipt?: (ctx: { txId: string, txDir: string, receiptId: string, clientRequestId: string, receiptRecord: any }) => void | Promise<void>,
 * }} [options]
 */
export function createBridgeRouter(_services, options = {}) {
    const csrfEnabled = options.csrfEnabled !== false;
    const state = options.bridgeState ?? options.state ?? createBridgeState();
    const now = options.now ?? (() => Date.now());
    const limits = {
        userPerMin: options.rateLimit?.userPerMin ?? DEFAULT_USER_PER_MIN,
        globalPerMin: options.rateLimit?.globalPerMin ?? DEFAULT_GLOBAL_PER_MIN,
        windowMs: options.rateLimit?.windowMs ?? RATE_WINDOW_MS,
    };
    const onBeforeCommitFile = options.onBeforeCommitFile;
    const onAfterCommittedJournal = options.onAfterCommittedJournal;
    const onBeforePersistReceipt = options.onBeforePersistReceipt;
    const onAfterPersistReceipt = options.onAfterPersistReceipt;

    function pruneWindow(timestamps, cutoff) {
        let idx = 0;
        while (idx < timestamps.length && timestamps[idx] <= cutoff) idx += 1;
        if (idx > 0) timestamps.splice(0, idx);
    }

    function checkRateLimit(userKey) {
        const current = now();
        const cutoff = current - limits.windowMs;
        pruneWindow(state.globalTimestamps, cutoff);
        for (const [k, bucket] of state.userTimestamps.entries()) {
            pruneWindow(bucket, cutoff);
            if (bucket.length === 0) state.userTimestamps.delete(k);
        }
        if (state.globalTimestamps.length >= limits.globalPerMin) {
            throw new BridgeError(429, 'bridge-rate-limited', '桥接导入全局请求过于频繁，请稍后再试。');
        }
        const userBucket = state.userTimestamps.get(userKey) ?? [];
        if (userBucket.length >= limits.userPerMin) {
            throw new BridgeError(429, 'bridge-rate-limited', '当前账号桥接导入过于频繁，请稍后再试。');
        }
        state.globalTimestamps.push(current);
        userBucket.push(current);
        state.userTimestamps.set(userKey, userBucket);
    }

    function pruneExpiredTokens() {
        const current = now();
        for (const [tokenKey, rec] of state.tokens.entries()) {
            if (current > rec.expiresAt + 60_000) {
                state.tokens.delete(tokenKey);
            }
        }
    }

    async function withUserLock(userRoot, fn) {
        const prev = state.userLocks.get(userRoot) ?? Promise.resolve();
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const next = prev.then(() => gate);
        state.userLocks.set(userRoot, next);
        await prev;
        try {
            return await fn();
        } finally {
            release();
            if (state.userLocks.get(userRoot) === next) {
                state.userLocks.delete(userRoot);
            }
        }
    }

    const router = express.Router();

    // Pre-body security guards for ALL bridge routes (strictly ZERO disk writes!)
    router.use((req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');

        // 1) Loopback peer ONLY
        if (!checkLoopbackPeer(req)) {
            return sendBridgeError(res, new BridgeError(403, 'bridge-loopback-only', '桥接导入仅允许本机回环连接访问。'));
        }

        // 2) CSRF enabled guard
        if (!csrfEnabled) {
            return sendBridgeError(res, new BridgeError(403, 'bridge-disabled-without-csrf', '未开启 CSRF 保护时禁用桥接导入。'));
        }

        // 3) Authenticated user with absolute root directory
        const root = req.user?.directories?.root;
        if (typeof root !== 'string' || !path.isAbsolute(root)) {
            return sendBridgeError(res, new BridgeError(401, 'authentication-required', '请先登录后再使用桥接导入。'));
        }
        const resolvedRoot = path.resolve(root);

        // 3b) Reject immediately while shutting down or while this user root is undergoing account data reset/change
        if (state.closed) {
            return sendBridgeError(res, buildLifecycleInvalidError(state));
        }
        if (state.blockedRoots?.has(resolvedRoot)) {
            return sendBridgeError(res, new BridgeError(503, 'workspace-changing', '账号数据正在变更，请稍后重试。'));
        }

        // 4) Exact Host loopback + Sec-Fetch-Site + Origin (with port!)
        const originCheck = checkHostAndOrigin(req);
        if (!originCheck.ok) {
            return sendBridgeError(res, new BridgeError(403, originCheck.code, originCheck.message));
        }

        // 5) Rate limit (per-user & global sliding window)
        try {
            checkRateLimit(resolvedRoot);
        } catch (err) {
            return sendBridgeError(res, err);
        }

        return next();
    });

    // Register active-request lifecycle & capture entry generation STRICTLY BEFORE any body parser or route handler
    router.use((req, res, next) => {
        const resolvedRoot = path.resolve(req.user.directories.root);
        if (state.closed) {
            return sendBridgeError(res, buildLifecycleInvalidError(state));
        }
        if (state.blockedRoots?.has(resolvedRoot)) {
            return sendBridgeError(res, new BridgeError(503, 'workspace-changing', '账号数据正在变更，请稍后重试。'));
        }
        const lifecycle = enterBridgeRequest(state, resolvedRoot);
        res.locals.bridgeLifecycle = lifecycle;
        res.once('finish', lifecycle.release);
        res.once('close', lifecycle.release);
        req.once('aborted', lifecycle.release);
        return next();
    });

    function requireValidBridgeLifecycle(_req, res, next) {
        const lifecycle = res.locals.bridgeLifecycle;
        if (!isBridgeLifecycleValid(state, lifecycle)) {
            return sendBridgeError(res, buildLifecycleInvalidError(state));
        }
        return next();
    }

    // Reject compressed requests & non-JSON Content-Type on POST endpoints
    function requireRawJsonPost(req, res, next) {
        const encoding = req.headers['content-encoding'];
        if (encoding !== undefined) {
            if (typeof encoding !== 'string' || encoding.trim().toLowerCase() !== 'identity') {
                return sendBridgeError(res, new BridgeError(415, 'unsupported-content-encoding', '桥接接口不支持压缩请求体。'));
            }
        }
        if (!isStrictJsonContentType(req.headers['content-type'])) {
            return sendBridgeError(res, new BridgeError(415, 'unsupported-media-type', '仅接受 application/json（可选 charset=utf-8）请求体。'));
        }
        return next();
    }

    // 1. POST /preview — raw streaming file upload (<= 16 MiB), ZERO disk writes
    router.post('/preview', requireRawJsonPost, requireValidBridgeLifecycle, async (req, res) => {
        const lifecycle = res.locals.bridgeLifecycle;
        const { resolvedRoot, entryGen } = lifecycle;
        try {
            assertBridgeLifecycleValid(state, lifecycle);
            const { decisions, options: parsedOptions } = parseBridgeOptionsHeader(req.headers['x-bridge-options']);
            const rawBytes = await readRawStreamLimited(req, MAX_BRIDGE_BYTES);

            assertRootNotInvalidated(state, resolvedRoot, entryGen);

            const directories = resolveControlledUserDirectories(req.user.directories);

            const planned = planBridgeImport(rawBytes, directories, { decisions, options: parsedOptions });
            pruneExpiredTokens();

            assertRootNotInvalidated(state, resolvedRoot, entryGen);

            const token = crypto.randomBytes(32).toString('hex');
            const createdAt = now();
            const expiresAt = createdAt + TOKEN_TTL_MS;
            const userRoot = directories.root;
            const sessionKey = deriveSessionKey(req);

            state.tokens.set(token, {
                token,
                userRoot,
                sessionKey,
                createdAt,
                expiresAt,
                consumed: false,
                rawSha256: planned.rawSha256,
                bundleKind: planned.bundleKind,
                canCommit: planned.canCommit,
                blockReason: planned.blockReason,
                normalizedDecisions: planned.decisions,
                bookAliasMap: planned.bookAliasMap,
                normalizedOptions: planned.options,
                targetSnapshot: planned.targetSnapshot,
                plan: planned.plan,
            });

            return res.status(200).json({
                schemaVersion: BRIDGE_SCHEMA_VERSION,
                token,
                expiresAt: new Date(expiresAt).toISOString(),
                rawSha256: planned.rawSha256,
                bundleKind: planned.bundleKind,
                character: planned.character,
                books: planned.books,
                conflicts: planned.conflicts,
                blockedEntries: planned.blockedEntries,
                notices: planned.notices,
                canCommit: planned.canCommit,
                recommendedWorkOptions: planned.recommendedWorkOptions,
                decisions: planned.decisions,
                options: planned.options,
            });
        } catch (err) {
            if (err instanceof BridgeError && err.status === 499) {
                return; // Client already disconnected
            }
            if (err instanceof BridgeError && err.status === 413) {
                res.once('finish', () => req.destroy());
            }
            return sendBridgeError(res, err);
        }
    });

    // 2. POST /commit — dedicated 64 KiB JSON parser, per-user lock, same-disk recoverable staging
    router.post(
        '/commit',
        requireRawJsonPost,
        express.json({ limit: MAX_COMMIT_BODY_BYTES, strict: true, inflate: false }),
        requireValidBridgeLifecycle,
        async (req, res) => {
            const lifecycle = res.locals.bridgeLifecycle;
            const { entryGen } = lifecycle;
            try {
                assertBridgeLifecycleValid(state, lifecycle);
                const body = req.body;
                if (!isPlainObject(body)) {
                    throw new BridgeError(400, 'invalid-commit-body', '提交请求体必须为 JSON 对象。');
                }
                for (const key of Object.keys(body)) {
                    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_COMMIT_KEYS.has(key)) {
                        throw new BridgeError(400, 'invalid-commit-body', `提交请求体包含不允许的字段：${key}`, { key });
                    }
                }
                if (body.schemaVersion !== BRIDGE_SCHEMA_VERSION) {
                    throw new BridgeError(409, 'schema-version', '不支持的协议版本。');
                }
                if (typeof body.token !== 'string' || !TOKEN_HEX_RE.test(body.token)) {
                    throw new BridgeError(400, 'invalid-token-format', '预检令牌格式无效。');
                }
                if (typeof body.clientRequestId !== 'string' || !CLIENT_REQUEST_ID_RE.test(body.clientRequestId)) {
                    throw new BridgeError(400, 'invalid-client-request-id', 'clientRequestId 格式无效。');
                }

                const submittedDecisions = normalizeBridgeDecisions(body.decisions);
                const submittedOptions = normalizeBridgeOptions(body.options);

                const directories = resolveControlledUserDirectories(req.user.directories);
                const userRoot = directories.root;
                const sessionKey = deriveSessionKey(req);
                const sessionBinding = computeSessionBinding(userRoot, sessionKey);
                const receiptKey = `${userRoot}\0${body.clientRequestId}`;
                const submittedTokenHash = sha256Hex(body.token);
                const submittedFingerprint = sha256Hex(canonicalStringify({
                    decisions: submittedDecisions,
                    options: submittedOptions,
                }));

                const responsePayload = await withUserLock(userRoot, async () => {
                    assertRootNotInvalidated(state, userRoot, entryGen);

                    // 0a) Enforce real non-symlink controlled directories before recovery or writes
                    resolveControlledUserDirectories(req.user.directories);
                    const stagingBase = path.join(userRoot, '.bridge-staging');
                    assertRealControlledDir(userRoot, stagingBase, { allowMissing: true });
                    assertRealControlledDir(userRoot, path.join(stagingBase, 'receipts'), { allowMissing: true });

                    // 0b) Recover any prior crashed staging transactions under per-user lock FIRST
                    //     and FAIL CLOSED if recovery fails or any unresolved transaction remains!
                    const recovery = ensureBridgeRecovered(userRoot, state);
                    if (recovery.failed > 0) {
                        throw new BridgeError(
                            500,
                            'bridge-recovery-failed',
                            '暂存事务恢复失败，已拒绝继续写入；请人工核查暂存目录后重试。',
                            {
                                failed: recovery.failed,
                                retainedTxDirs: recovery.retainedTxDirs,
                                warnings: recovery.warnings,
                            },
                        );
                    }
                    if (recovery.retainedTxDirs.length > 0) {
                        throw new BridgeError(
                            409,
                            'bridge-recovery-pending',
                            '存在尚未解决的暂存事务目录，请人工核查后再提交。',
                            {
                                retainedTxDirs: recovery.retainedTxDirs,
                                warnings: recovery.warnings,
                            },
                        );
                    }

                    const tokenRecord = state.tokens.get(body.token);

                    const matchesTokenPlan = rec => {
                        const canonicalSubmittedBooks = {};
                        for (const [key, val] of Object.entries(submittedDecisions.books)) {
                            const mappedKey = Object.hasOwn(rec.bookAliasMap, key)
                                ? rec.bookAliasMap[key]
                                : key;
                            canonicalSubmittedBooks[mappedKey] = val;
                        }
                        const canonicalSubmittedDecisions = {
                            ...(submittedDecisions.character ? { character: submittedDecisions.character } : {}),
                            books: canonicalSubmittedBooks,
                        };
                        const expectedPlanSig = canonicalStringify({
                            decisions: rec.normalizedDecisions,
                            options: rec.normalizedOptions,
                        });
                        const submittedPlanSig = canonicalStringify({
                            decisions: canonicalSubmittedDecisions,
                            options: submittedOptions,
                        });
                        return expectedPlanSig === submittedPlanSig;
                    };

                    // 1) Idempotent receipt check FIRST (never write twice, never return wrong plan even across restarts!)
                    let existingReceipt = state.receipts.get(receiptKey) ?? null;
                    if (!existingReceipt) {
                        const diskStatus = readPersistedReceiptStatus(userRoot, body.clientRequestId);
                        if (diskStatus.status === 'corrupt') {
                            throw new BridgeError(500, 'receipt-corrupt', '既有提交回执文件已损坏，请人工核查后重试。');
                        }
                        existingReceipt = diskStatus.record;
                    }
                    if (existingReceipt) {
                        if (existingReceipt.sessionBinding !== sessionBinding) {
                            throw new BridgeError(403, 'bridge-session-mismatch', '回执属于其他用户或会话。');
                        }
                        if (tokenRecord) {
                            if (tokenRecord.userRoot !== userRoot || tokenRecord.sessionKey !== sessionKey) {
                                throw new BridgeError(403, 'bridge-token-forbidden', '预检令牌属于其他用户或会话。');
                            }
                            if (!matchesTokenPlan(tokenRecord)) {
                                throw new BridgeError(409, 'receipt-plan-conflict', '同一 clientRequestId 对应的提交选项或决策与既有回执不一致。');
                            }
                            const currentPlanDigest = computePlanDigest(tokenRecord);
                            if (currentPlanDigest !== existingReceipt.planDigest) {
                                throw new BridgeError(409, 'receipt-plan-conflict', '同一 clientRequestId 对应的导入计划与既有回执不一致。');
                            }
                        } else {
                            // Token is not in memory (evicted or server restarted):
                            // require BOTH exact tokenHash AND exact submittedFingerprint match!
                            const hasFingerprints = typeof existingReceipt.tokenHash === 'string'
                                && SHA256_HEX_RE.test(existingReceipt.tokenHash)
                                && typeof existingReceipt.submittedFingerprint === 'string'
                                && SHA256_HEX_RE.test(existingReceipt.submittedFingerprint);
                            if (!hasFingerprints
                                || existingReceipt.tokenHash !== submittedTokenHash
                                || existingReceipt.submittedFingerprint !== submittedFingerprint) {
                                throw new BridgeError(
                                    409,
                                    'receipt-plan-conflict',
                                    '无法验证该重试请求与既有回执的导入计划是否一致，请使用 GET /receipt/:clientRequestId 查询既有回执或更换新的 clientRequestId。',
                                );
                            }
                        }
                        assertRootNotInvalidated(state, userRoot, entryGen);
                        state.receipts.set(receiptKey, existingReceipt);
                        return existingReceipt.response;
                    }

                    // 2) Validate token ownership, consumption, expiry
                    if (!tokenRecord) {
                        throw new BridgeError(409, 'bridge-token-invalid', '预检令牌不存在或已失效，请重新预检。');
                    }
                    if (tokenRecord.userRoot !== userRoot || tokenRecord.sessionKey !== sessionKey) {
                        throw new BridgeError(403, 'bridge-token-forbidden', '预检令牌属于其他用户或会话。');
                    }
                    if (tokenRecord.consumed) {
                        throw new BridgeError(409, 'bridge-token-already-used', '预检令牌已被使用，请重新预检。');
                    }
                    if (now() > tokenRecord.expiresAt) {
                        state.tokens.delete(body.token);
                        throw new BridgeError(409, 'bridge-token-expired', '预检令牌已过期，请重新预检。');
                    }

                    // 3) Verify exact match of normalized decisions & options (any change -> 409!)
                    if (!matchesTokenPlan(tokenRecord)) {
                        throw new BridgeError(409, 'bridge-plan-mismatch', '提交的选项或冲突决策与预检令牌不一致，请重新预检。');
                    }

                    // 4) Reject if preview was not committable (unresolved conflicts / blocked entries)
                    if (!tokenRecord.canCommit) {
                        throw new BridgeError(
                            422,
                            tokenRecord.blockReason || 'bridge-cannot-commit',
                            '存在未解决的冲突或受阻条目，无法提交。',
                        );
                    }

                    // 5) Re-verify target directory snapshot & ensure no target file appeared concurrently
                    const currentSnapshot = computeDirectorySnapshotHash(directories);
                    if (currentSnapshot !== tokenRecord.targetSnapshot) {
                        throw new BridgeError(409, 'target-snapshot-changed', '目标素材目录自预检后已发生变化，请重新预检。');
                    }
                    for (const file of tokenRecord.plan.filesToWrite) {
                        if (fs.existsSync(file.finalPath)) {
                            throw new BridgeError(409, 'target-already-exists', `目标文件已存在：${file.filename}`);
                        }
                    }

                    // 6) Pre-compute sanitized atomic receipt BEFORE touching any files (including 0-file commits!)
                    const receiptId = `rcpt_${crypto.randomBytes(12).toString('hex')}`;
                    const committedAt = new Date(now()).toISOString();
                    const planDigest = computePlanDigest(tokenRecord);
                    const receiptRecord = buildSanitizedReceiptRecord({
                        receiptId,
                        clientRequestId: body.clientRequestId,
                        committedAt,
                        sessionBinding,
                        planDigest,
                        tokenHash: submittedTokenHash,
                        submittedFingerprint,
                        plan: tokenRecord.plan,
                    });

                    // 7) Atomically consume token BEFORE writing
                    tokenRecord.consumed = true;

                    // 8) Same-disk recoverable staging commit (with relative allowlist paths & dev/ino proof)
                    const txId = crypto.randomBytes(12).toString('hex');
                    const txDir = path.join(userRoot, '.bridge-staging', `tx-${txId}`);
                    const journalPath = path.join(txDir, 'journal.json');

                    const stagedFiles = tokenRecord.plan.filesToWrite.map((file, idx) => {
                        const stagedRelPath = `staged-${idx}${path.extname(file.filename)}`;
                        const finalRelPath = `${file.kind === 'character' ? 'characters' : 'worlds'}/${file.filename}`;
                        const resolvedFinal = resolveSafeFinalPath(userRoot, finalRelPath, file.kind);
                        if (!resolvedFinal || resolvedFinal.resolvedPath !== path.resolve(file.finalPath)) {
                            throw new BridgeError(500, 'invalid-target-path', '目标文件路径不在受控目录内。');
                        }
                        return {
                            kind: file.kind,
                            id: file.id,
                            filename: file.filename,
                            targetDir: file.targetDir,
                            finalPath: file.finalPath,
                            finalRelPath,
                            stagedRelPath,
                            stagedPath: path.join(txDir, stagedRelPath),
                            bytes: file.bytes,
                            sha256: file.sha256,
                        };
                    });

                    const journalFiles = stagedFiles.map(f => ({
                        kind: f.kind,
                        id: f.id,
                        stagedRelPath: f.stagedRelPath,
                        finalRelPath: f.finalRelPath,
                        sha256: f.sha256,
                        bytesLength: f.bytes.length,
                    }));

                    const txCreatedAt = new Date(now()).toISOString();
                    assertRealControlledDir(userRoot, txDir, { createIfMissing: true });
                    fsyncDirBestEffort(path.dirname(txDir));

                    let committedDurable = false;

                    if (stagedFiles.length > 0) {
                        assertRealControlledDir(userRoot, directories.characters, { createIfMissing: true });
                        assertRealControlledDir(userRoot, directories.worlds, { createIfMissing: true });

                        writeJsonAtomicFsyncSync(journalPath, buildSanitizedJournal({
                            txId,
                            clientRequestId: body.clientRequestId,
                            createdAt: txCreatedAt,
                            state: 'staging',
                            files: journalFiles,
                        }));

                        const placedEntries = [];
                        try {
                            for (let i = 0; i < stagedFiles.length; i++) {
                                const file = stagedFiles[i];
                                writeFileFsyncSync(file.stagedPath, file.bytes);
                                const st = fs.lstatSync(file.stagedPath, { bigint: true });
                                journalFiles[i].stagedDev = String(st.dev);
                                journalFiles[i].stagedIno = String(st.ino);
                            }
                            fsyncDirBestEffort(txDir);

                            writeJsonAtomicFsyncSync(journalPath, buildSanitizedJournal({
                                txId,
                                clientRequestId: body.clientRequestId,
                                createdAt: txCreatedAt,
                                state: 'committing',
                                files: journalFiles,
                            }));

                            for (let i = 0; i < stagedFiles.length; i++) {
                                const file = stagedFiles[i];
                                if (typeof onBeforeCommitFile === 'function') {
                                    await onBeforeCommitFile({ index: i, file, txId, txDir });
                                }
                                assertRootNotInvalidated(state, userRoot, entryGen);
                                assertRealControlledDir(userRoot, file.targetDir);
                                fs.linkSync(file.stagedPath, file.finalPath);
                                placedEntries.push(journalFiles[i]);
                                fsyncDirBestEffort(file.targetDir);
                            }

                            assertRootNotInvalidated(state, userRoot, entryGen);
                            // Single atomic journal transition to 'committed' with embedded sanitized receipt!
                            writeJsonAtomicFsyncSync(journalPath, buildSanitizedJournal({
                                txId,
                                clientRequestId: body.clientRequestId,
                                createdAt: txCreatedAt,
                                state: 'committed',
                                files: journalFiles,
                                receipt: receiptRecord,
                            }));
                            committedDurable = true;
                        } catch (commitErr) {
                            if (!committedDurable) {
                                // Roll back ONLY files proven by dev/ino hardlink ownership placed by THIS tx
                                let allRolledBack = true;
                                for (let i = placedEntries.length - 1; i >= 0; i--) {
                                    const outcome = removeOwnedCommittedFile(userRoot, txDir, placedEntries[i]);
                                    if (!outcome.removed && outcome.reason !== 'final-missing') {
                                        allRolledBack = false;
                                    }
                                }
                                if (allRolledBack) {
                                    try {
                                        fs.rmSync(txDir, { recursive: true, force: true });
                                        fsyncDirBestEffort(path.dirname(txDir));
                                    } catch {
                                        state.recoveredRoots.delete(userRoot);
                                    }
                                } else {
                                    state.recoveredRoots.delete(userRoot);
                                }
                                if (!allRolledBack) {
                                    if (commitErr instanceof BridgeError) {
                                        throw new BridgeError(
                                            commitErr.status,
                                            commitErr.code,
                                            `${commitErr.message}（部分回滚未完全完成，暂存事务证据已保留以供核查。）`,
                                            { ...(commitErr.details ?? {}), rollbackIncomplete: true, txId },
                                        );
                                    }
                                    if (commitErr && commitErr.code === 'EEXIST') {
                                        throw new BridgeError(
                                            409,
                                            'target-already-exists',
                                            '提交落盘时目标文件已存在，且部分回滚未完全完成；暂存事务证据已保留以供人工核查与恢复。',
                                            { rollbackIncomplete: true, txId },
                                        );
                                    }
                                    throw new BridgeError(
                                        500,
                                        'bridge-commit-failed',
                                        '提交落盘失败且部分回滚未完全完成；暂存事务证据已保留以供人工核查与恢复。',
                                        { rollbackIncomplete: true, txId },
                                    );
                                }
                                if (commitErr instanceof BridgeError) throw commitErr;
                                if (commitErr && commitErr.code === 'EEXIST') {
                                    throw new BridgeError(409, 'target-already-exists', '提交落盘时目标文件已存在，已安全回滚。');
                                }
                                throw new BridgeError(500, 'bridge-commit-failed', '提交落盘失败，已回滚本次写入。');
                            }
                            throw commitErr;
                        }
                    } else {
                        // 0-file-to-write (all reused/skipped): still write committed journal atomically!
                        writeJsonAtomicFsyncSync(journalPath, buildSanitizedJournal({
                            txId,
                            clientRequestId: body.clientRequestId,
                            createdAt: txCreatedAt,
                            state: 'committed',
                            files: [],
                            receipt: receiptRecord,
                        }));
                        committedDurable = true;
                    }

                    // 9) Post-commit durable receipt persistence:
                    //    CRITICAL: Never roll back target files and NEVER remove txDir if receipt persistence fails!
                    try {
                        if (typeof onAfterCommittedJournal === 'function') {
                            await onAfterCommittedJournal({
                                txId,
                                txDir,
                                receiptId,
                                clientRequestId: body.clientRequestId,
                                receiptRecord,
                            });
                        }
                        if (typeof onBeforePersistReceipt === 'function') {
                            await onBeforePersistReceipt({
                                txId,
                                txDir,
                                receiptId,
                                clientRequestId: body.clientRequestId,
                                receiptRecord,
                            });
                        }
                        assertRootNotInvalidated(state, userRoot, entryGen);
                        persistReceiptAndVerify(userRoot, receiptRecord);
                    } catch (persistErr) {
                        state.recoveredRoots.delete(userRoot);
                        if (persistErr instanceof BridgeError) throw persistErr;
                        throw new BridgeError(
                            500,
                            'receipt-persist-failed',
                            '入库提交已完成，但独立回执落盘失败；事务日志已保留，可稍后恢复或重查回执。',
                            { committed: true, receiptId, clientRequestId: body.clientRequestId },
                        );
                    }

                    assertRootNotInvalidated(state, userRoot, entryGen);
                    state.receipts.set(receiptKey, receiptRecord);

                    if (typeof onAfterPersistReceipt === 'function') {
                        try {
                            await onAfterPersistReceipt({
                                txId,
                                txDir,
                                receiptId,
                                clientRequestId: body.clientRequestId,
                                receiptRecord,
                            });
                        } catch (afterErr) {
                            state.recoveredRoots.delete(userRoot);
                            if (afterErr instanceof BridgeError) throw afterErr;
                            throw new BridgeError(
                                500,
                                'post-commit-cleanup-failed',
                                '入库与回执均已落盘，但临时事务目录清理中断；下次恢复将自动清理。',
                                { committed: true, receiptId, clientRequestId: body.clientRequestId },
                            );
                        }
                    }

                    // 10) Remove txDir ONLY AFTER persisted receipt has been verified on disk
                    try {
                        fs.rmSync(txDir, { recursive: true, force: true });
                        fsyncDirBestEffort(path.dirname(txDir));
                    } catch {
                        state.recoveredRoots.delete(userRoot);
                    }

                    return receiptRecord.response;
                });

                return res.status(200).json(responsePayload);
            } catch (err) {
                return sendBridgeError(res, err);
            }
        },
    );

    // 3. GET /receipt/:clientRequestId — strictly read-only recovery of committed receipt (ZERO disk writes!)
    router.get('/receipt/:clientRequestId', requireValidBridgeLifecycle, (req, res) => {
        const lifecycle = res.locals.bridgeLifecycle;
        const userRoot = lifecycle.resolvedRoot;
        const entryGen = lifecycle.entryGen;
        try {
            assertBridgeLifecycleValid(state, lifecycle);
            const clientRequestId = req.params.clientRequestId;
            if (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID_RE.test(clientRequestId)) {
                throw new BridgeError(400, 'invalid-client-request-id', 'clientRequestId 格式无效。');
            }
            assertRootNotInvalidated(state, userRoot, entryGen);
            assertRealControlledDir(userRoot, path.join(userRoot, '.bridge-staging', 'receipts'), { allowMissing: true });
            const sessionKey = deriveSessionKey(req);
            const sessionBinding = computeSessionBinding(userRoot, sessionKey);
            const receiptKey = `${userRoot}\0${clientRequestId}`;

            let record = state.receipts.get(receiptKey) ?? null;
            if (!record) {
                const diskStatus = readPersistedReceiptStatus(userRoot, clientRequestId);
                if (diskStatus.status === 'corrupt') {
                    throw new BridgeError(500, 'receipt-corrupt', '提交回执文件已损坏。');
                }
                record = diskStatus.record;
            }
            if (!record) {
                throw new BridgeError(404, 'receipt-not-found', '找不到对应的提交回执。');
            }
            if (record.sessionBinding !== sessionBinding) {
                throw new BridgeError(403, 'bridge-session-mismatch', '回执属于其他用户或会话。');
            }
            assertRootNotInvalidated(state, userRoot, entryGen);
            state.receipts.set(receiptKey, record);
            return res.status(200).json(record.response);
        } catch (err) {
            return sendBridgeError(res, err);
        }
    });

    // Method not allowed on known endpoints
    router.all('/preview', (_req, res) => {
        res.set('Allow', 'POST');
        return sendBridgeError(res, new BridgeError(405, 'method-not-allowed', '预检接口仅支持 POST。'));
    });
    router.all('/commit', (_req, res) => {
        res.set('Allow', 'POST');
        return sendBridgeError(res, new BridgeError(405, 'method-not-allowed', '提交接口仅支持 POST。'));
    });
    router.all('/receipt/:clientRequestId', (_req, res) => {
        res.set('Allow', 'GET');
        return sendBridgeError(res, new BridgeError(405, 'method-not-allowed', '回执查询接口仅支持 GET。'));
    });

    // Never fall through to parent router's 20mb JSON parser
    router.use((_req, res) => {
        return sendBridgeError(res, new BridgeError(404, 'not-found', '桥接接口路径不存在。'));
    });

    // Dedicated error handler for express.json on /commit
    router.use((err, _req, res, _next) => {
        const lifecycle = res.locals.bridgeLifecycle;
        try {
            if (lifecycle && !isBridgeLifecycleValid(state, lifecycle)) {
                return sendBridgeError(res, buildLifecycleInvalidError(state));
            }
            if (err instanceof BridgeError) return sendBridgeError(res, err);
            if (err?.type === 'entity.too.large' || err?.status === 413) {
                return sendBridgeError(res, new BridgeError(413, 'payload-too-large', '提交请求体超过 64 KiB 限制。'));
            }
            if (err?.type === 'encoding.unsupported' || err?.status === 415) {
                return sendBridgeError(res, new BridgeError(415, 'unsupported-content-encoding', '不支持压缩请求体。'));
            }
            if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError || err?.status === 400) {
                return sendBridgeError(res, new BridgeError(400, 'invalid-json', '提交请求体 JSON 格式无效。'));
            }
            return sendBridgeError(res, new BridgeError(500, 'bridge-internal-error', '桥接导入处理失败。'));
        } finally {
            lifecycle?.release?.();
        }
    });

    return router;
}
