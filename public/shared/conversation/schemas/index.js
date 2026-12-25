/** New conversation protocol. This module is shared with the browser. */
export const SCHEMA_VERSION = 1;
export const BACKUP_MAX_BYTES = 256 * 1024 * 1024;
export const API_BASE = '/api/conversation/v1';
export const TURN_TYPES = Object.freeze(['send', 'regenerate', 'continue', 'impersonate', 'auxiliary', 'group']);
export const WRITING_TASK_KINDS = Object.freeze(['direct', 'compose', 'review', 'revise', 'polish', 'summarize', 'extract', 'rewrite', 'plan', 'research', 'starter']);
export const TERMINAL_STATES = Object.freeze(['completed', 'stopped', 'failed', 'interrupted']);
export const RESOURCE_KINDS = Object.freeze(['character', 'persona', 'preset', 'worldbook', 'group', 'connection']);
export const TOOL_LIMITS = Object.freeze({ rounds: 5, callsPerRound: 8, resultBytes: 32768, timeoutMs: 30000, turnTimeoutMs: 180000 });
export const MAX_TOKENS_FIELDS = Object.freeze(['max_tokens', 'max_completion_tokens']);
export const PRIMARY_COMPAT_BOOLEAN_KEYS = Object.freeze([
    'supportsFinishReason',
    'supportsUsageInStreaming',
    'supportsStore',
    'supportsDeveloperRole',
    'supportsReasoningEffort',
]);
export const PRIMARY_COMPAT_KEYS = Object.freeze(['maxTokensField', ...PRIMARY_COMPAT_BOOLEAN_KEYS]);
export const CONNECTION_TIMEOUT_MS_MAX = 600000;
export const CONNECTION_MAX_RETRIES_MAX = 2;

export class ProtocolError extends Error {
    constructor(code, message, status = 400, details = {}) {
        super(message);
        this.name = 'ProtocolError';
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

export function invariant(condition, code, message, status = 400, details = {}) {
    if (!condition) throw new ProtocolError(code, message, status, details);
}

export function canonicalJson(value) {
    if (value === undefined) return 'null';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function requireObject(value, name = 'body') {
    invariant(value && typeof value === 'object' && !Array.isArray(value), 'invalid-request', `${name} must be an object`);
    return value;
}

export function requireString(value, name, max = 1000000) {
    invariant(typeof value === 'string' && value.trim().length > 0 && value.length <= max, 'invalid-request', `${name} must be a non-empty string (max ${max})`);
    return value;
}

export function requireRevision(value, name = 'expectedContentRevision') {
    invariant(Number.isSafeInteger(value) && value >= 0, 'invalid-request', `${name} must be a nonnegative integer`);
    return value;
}

export function validateTurnRequest(body) {
    requireObject(body);
    invariant(body.schemaVersion === SCHEMA_VERSION, 'schema-version', 'Unsupported conversation protocol version', 409);
    requireString(body.clientRequestId, 'clientRequestId', 128);
    requireRevision(body.expectedContentRevision);
    invariant(TURN_TYPES.includes(body.type), 'invalid-request', 'Unknown generation type');
    if (body.type === 'send' || body.type === 'group') requireString(body.content, 'content');
    if (body.type === 'regenerate' || body.type === 'continue') requireString(body.targetMessageId, 'targetMessageId', 128);
    if (body.writingTask !== undefined) validateWritingTask(body);
    return body;
}

export function validateWritingTask(body) {
    const task = requireObject(body.writingTask, 'writingTask');
    invariant(body.type === 'auxiliary' && body.writingContext === undefined && WRITING_TASK_KINDS.includes(task.kind)
        && Object.keys(task).every(key => ['kind', 'sceneId', 'actorId', 'connectionId', 'connectionRevision', 'previousTurnId', 'taste'].includes(key)), 'invalid-request', '无效的写作任务');
    invariant(body.targetMessageId === undefined && (body.media === undefined || Array.isArray(body.media) && !body.media.length),
        'invalid-request', '写作任务仅接受文本指令');
    requireString(body.content, 'content');
    requireString(task.sceneId, 'writingTask.sceneId', 256);
    if (task.actorId !== undefined) {
        invariant(!['extract', 'plan', 'starter'].includes(task.kind), 'invalid-request', '提取、调度与起稿卡不能指定演员视角');
        requireString(task.actorId, 'writingTask.actorId', 256);
    }
    if (task.connectionId !== undefined) requireString(task.connectionId, 'writingTask.connectionId', 256);
    if (task.connectionRevision !== undefined) requireRevision(task.connectionRevision, 'writingTask.connectionRevision');
    if (task.previousTurnId !== undefined) {
        invariant(['direct', 'compose'].includes(task.kind), 'invalid-request', '仅连续创作可承接上一步计时');
        requireString(task.previousTurnId, 'writingTask.previousTurnId', 256);
    }
    if (task.taste !== undefined) {
        invariant(task.taste === true && task.kind === 'review' && task.actorId === undefined,
            'invalid-request', '仅无演员视角的审稿任务可启用个人口味标尺');
    }
    return task;
}

export function validateSourceRef(ref) {
    requireObject(ref, 'sourceRef');
    requireString(ref.messageId, 'sourceRef.messageId', 128);
    requireRevision(ref.revision, 'sourceRef.revision');
    if (ref.candidateId != null) {
        requireString(ref.candidateId, 'sourceRef.candidateId', 128);
        requireRevision(ref.candidateRevision, 'sourceRef.candidateRevision');
    }
    return ref;
}

export function sourceRef(message) {
    return { messageId: message.id, revision: message.revision, candidateId: message.candidateId ?? null, candidateRevision: message.candidateRevision ?? null };
}

export function validateConnectionOptions(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
    if (data.maxTokensField !== undefined) {
        invariant(MAX_TOKENS_FIELDS.includes(data.maxTokensField), 'invalid-connection', 'maxTokensField must be max_tokens or max_completion_tokens');
    }
    if (data.compat !== undefined) {
        invariant(data.compat && typeof data.compat === 'object' && !Array.isArray(data.compat), 'invalid-connection', 'compat must be an object');
        for (const [key, value] of Object.entries(data.compat)) {
            invariant(PRIMARY_COMPAT_KEYS.includes(key), 'invalid-connection', `Unsupported compat field: ${key}`);
            if (value === undefined) continue;
            if (key === 'maxTokensField') {
                invariant(MAX_TOKENS_FIELDS.includes(value), 'invalid-connection', 'compat.maxTokensField must be max_tokens or max_completion_tokens');
            } else {
                invariant(typeof value === 'boolean', 'invalid-connection', `compat.${key} must be a boolean`);
            }
        }
    }
    if (data.maxRetries !== undefined) {
        invariant(Number.isSafeInteger(data.maxRetries) && data.maxRetries >= 0 && data.maxRetries <= CONNECTION_MAX_RETRIES_MAX,
            'invalid-connection', `maxRetries must be an integer 0..${CONNECTION_MAX_RETRIES_MAX}`);
    }
    if (data.timeoutMs !== undefined) {
        invariant(Number.isSafeInteger(data.timeoutMs) && data.timeoutMs >= 1 && data.timeoutMs <= CONNECTION_TIMEOUT_MS_MAX,
            'invalid-connection', `timeoutMs must be 1..${CONNECTION_TIMEOUT_MS_MAX}`);
    }
    return data;
}

export function serializeError(error) {
    return { code: error?.code || 'internal-error', message: error instanceof ProtocolError ? error.message : 'The operation could not be completed', details: error instanceof ProtocolError ? error.details : {} };
}
