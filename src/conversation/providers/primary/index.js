import { createModels, createProvider } from '@earendil-works/pi-ai';
import * as completions from '@earendil-works/pi-ai/api/openai-completions';
import { MAX_TOKENS_FIELDS, PRIMARY_COMPAT_BOOLEAN_KEYS, validateConnectionOptions } from '../../../../public/shared/conversation/schemas/index.js';
import { fail } from '../core/index.js';
import { CHAT_PROVIDERS } from '../../capabilities/chat/index.js';

function resolvePrimaryCompat(connection) {
    validateConnectionOptions(connection);
    // Preserve system messages, including those interleaved with user/assistant history.
    const compat = {
        supportsDeveloperRole: false,
        supportsMidConvoSystemMessages: true,
        supportsMidConvoToolAdditions: true,
        supportsUsageInStreaming: true,
        supportsStore: false,
    };
    const maxTokensField = connection?.compat?.maxTokensField ?? connection?.maxTokensField;
    if (MAX_TOKENS_FIELDS.includes(maxTokensField)) compat.maxTokensField = maxTokensField;
    if (connection?.compat && typeof connection.compat === 'object' && !Array.isArray(connection.compat)) {
        for (const key of PRIMARY_COMPAT_BOOLEAN_KEYS) {
            if (typeof connection.compat[key] === 'boolean') compat[key] = connection.compat[key];
        }
    }
    return compat;
}

export function createPrimaryModel(connection, capabilities = {}) {
    return {
        id: connection.model, name: connection.model, api: 'openai-completions', provider: 'conversation-primary',
        baseUrl: connection.baseUrl, reasoning: capabilities.reasoningEnabled === true, input: capabilities.media ?? ['text'],
        thinkingLevelMap: capabilities.reasoningEnabled ? Object.fromEntries(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(level => [level, capabilities.reasoningEfforts.includes(level) ? level : null])) : undefined,
        contextWindow: connection.contextWindow, maxTokens: connection.maxOutputTokens,
        cost: { input: NaN, output: NaN, cacheRead: NaN, cacheWrite: NaN },
        compat: resolvePrimaryCompat(connection),
    };
}

export function createPrimaryStream(connection, model) {
    const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
    models.setProvider(createProvider({
        id: model.provider, models: [model], api: completions,
        auth: { apiKey: { name: 'Connection API key', resolve: async () => ({ auth: { apiKey: connection.apiKey || 'local-no-key', headers: connection.headers } }) } },
    }));
    return (model, context, options) => models.streamSimple(model, context, options);
}

/** Sampling values cannot overwrite compiled history, tools, auth or budget; keys follow the provider's chat profile. */
export function samplingParameters(parameters = {}, provider) {
    const allowed = new Set(Object.hasOwn(CHAT_PROVIDERS, String(provider)) ? CHAT_PROVIDERS[provider].parameters : []);
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) throw fail('unsupported-parameters', 'Parameters must be an object');
    for (const [key, value] of Object.entries(parameters)) {
        if (!allowed.has(key)) throw fail('unsupported-parameters', `Unsupported sampling parameter: ${key}`);
        if (key === 'stop') {
            if (!(typeof value === 'string' || (Array.isArray(value) && value.every(x => typeof x === 'string')))) throw fail('invalid-parameters', 'Invalid stop parameter');
        } else if (typeof value !== 'number' || !Number.isFinite(value)) throw fail('invalid-parameters', 'Sampling values must be finite numbers');
    }
    return { ...parameters };
}
