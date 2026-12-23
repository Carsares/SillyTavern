import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { resolve, dirname, relative, sep } from 'node:path';
import { read as readCard } from '../../character-card-parser.js';
import { ProtocolError } from '../../../public/shared/conversation/schemas/index.js';
import { CARD_MATCH_FIELDS, selectWorldInfo } from '../../../public/shared/conversation/world-info/index.js';
import { CHAT_PROVIDERS } from '../capabilities/chat/index.js';
import { check, checkWriting, checkWritingTitle, object, unsupported } from './validation.js';

export { unsupported };

const MAX_FILE = 16 * 1024 * 1024;
// Samplers the original request sends per source (public/scripts/openai.js createGenerationParameters); DeepSeek never receives seed.
const SAMPLERS = ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty'];
const SOURCE_SAMPLERS = { custom: [...SAMPLERS, 'seed'], openai: [...SAMPLERS, 'seed'], deepseek: SAMPLERS };
const REQUEST_FIELDS = new Set(['schemaVersion', 'title', 'characterId', 'personaId', 'presetId', 'worldbookIds', 'chatWorldbookId', 'executor']);

function identifier(value, field) {
    check(typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\\/\x00-\x1f]/u.test(value) && !['.', '..', '__proto__', 'constructor', 'prototype'].includes(value), field);
    return value;
}
export function text(value, field) {
    check(value === undefined || typeof value === 'string', field);
    const result = (value ?? '').replace(/\{\{charIfNotGroup\}\}/gi, '{{char}}');
    check(result.length <= 100000 && !/\{\{(?!\s*(?:char|user|scenario|type)\s*\}\})/u.test(result), `${field}.macros`);
    return result;
}
function inactive(value) { return value == null || value === false || value === '' || value === 0 || Array.isArray(value) && value.length === 0; }
function rejectActive(source, fields, prefix) { for (const field of fields) if (!inactive(source?.[field])) unsupported(`${prefix}.${field}`); }

/** Reads only server-owned user directories. Never opens a client-supplied path. */
function reader(directories) {
    let remaining = 64 * 1024 * 1024;
    let root;
    return async (directoryKey, name, { optional = false, png = false, limit = MAX_FILE, field = 'resourceId', fallback } = {}) => {
        check(typeof directories[directoryKey] === 'string', `directories.${directoryKey}`);
        identifier(name, field);
        let handle;
        try {
            root ??= await realpath(directories.root);
            const directory = directoryKey === 'root' ? root : await realpath(directories[directoryKey]);
            const subpath = relative(directories.root, directories[directoryKey]);
            check(directoryKey === 'root' || directory.startsWith(root + sep) && directory === resolve(root, subpath), field);
            const filename = resolve(directory, name);
            check(dirname(filename) === directory, field);
            handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const stat = await handle.stat();
            check(stat.isFile() && stat.size <= limit && stat.size <= remaining, 'resource.size');
            // Read one extra byte to reject concurrent growth without reserving 16 MiB per small file.
            const bytes = Buffer.alloc(stat.size + 1);
            let count = 0;
            while (count < bytes.length) {
                const part = await handle.read(bytes, count, bytes.length - count, null);
                if (!part.bytesRead) break;
                count += part.bytesRead;
            }
            check(count === stat.size, 'resource.size');
            const raw = png ? readCard(bytes.subarray(0, count)) : bytes.subarray(0, count).toString('utf8');
            const size = Math.max(count, Buffer.byteLength(raw, 'utf8'));
            check(size <= limit && size <= remaining, 'resource.size');
            remaining -= size;
            const value = JSON.parse(raw);
            check(object(value), 'resource.format');
            return value;
        } catch (error) {
            if (fallback && error.code === 'ENOENT') return fallback;
            if (optional && error.code === 'ENOENT') return {};
            if (error instanceof ProtocolError) throw error;
            throw new ProtocolError('workspace-resource-unavailable', 'Selected workspace resource is missing, unreadable or invalid', 422, { fields: [field] });
        } finally { await handle?.close(); }
    };
}

function connection(settings, secrets, executor = 'pi') {
    check(['pi', 'claude', 'codex'].includes(executor), 'executor');
    check(settings.main_api === 'openai', 'main_api');
    const o = settings.oai_settings;
    check(object(o), 'oai_settings');
    const providers = {
        custom: ['openai-compatible', 'custom_model', 'custom_url', 'api_key_custom'],
        openai: ['openai', 'openai_model', 'https://api.openai.com/v1', 'api_key_openai'],
        deepseek: ['deepseek', 'deepseek_model', 'https://api.deepseek.com', 'api_key_deepseek'],
    };
    const mapping = typeof o.chat_completion_source === 'string' && Object.hasOwn(providers, o.chat_completion_source) ? providers[o.chat_completion_source] : undefined;
    check(mapping, 'oai_settings.chat_completion_source');
    rejectActive(o, ['reverse_proxy', 'custom_include_body', 'custom_exclude_body', 'custom_include_headers', 'assistant_prefill', 'assistant_impersonation', 'squash_system_messages', 'top_a_openai'], 'oai_settings');
    check(inactive(o.reasoning_effort) || ['auto', 'off'].includes(o.reasoning_effort), 'oai_settings.reasoning_effort');
    const [provider, modelKey, address, secretKey] = mapping;
    const model = o[modelKey];
    check(typeof model === 'string' && model.trim(), `oai_settings.${modelKey}`);
    const baseUrl = provider === 'openai-compatible' ? o[address] : address;
    check(typeof baseUrl === 'string', 'oai_settings.baseUrl');
    let url;
    try { url = new URL(baseUrl); } catch { unsupported('oai_settings.baseUrl'); }
    check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash, 'oai_settings.baseUrl');
    const contextWindow = o.openai_max_context, maxOutputTokens = o.openai_max_tokens;
    check([contextWindow, maxOutputTokens].every(n => Number.isSafeInteger(n) && n > 0) && contextWindow > maxOutputTokens + 256, 'oai_settings.budgets');
    const active = secrets[secretKey];
    check(active === undefined || Array.isArray(active) && active.every(object), 'secrets.format');
    const keys = active?.filter(item => item.active === true) ?? [];
    check(keys.length <= 1 && keys.every(item => typeof item.value === 'string'), 'secrets.active');
    const parameters = {};
    // PI sends samplers as-is, so keep only those the source sent originally and the target provider profile accepts.
    const samplers = executor === 'pi' ? SOURCE_SAMPLERS[o.chat_completion_source].filter(key => CHAT_PROVIDERS[provider]?.parameters.includes(key)) : undefined;
    for (const [old, key] of Object.entries({ temp_openai: 'temperature', top_p_openai: 'top_p', freq_pen_openai: 'frequency_penalty', pres_pen_openai: 'presence_penalty', top_k_openai: 'top_k', min_p_openai: 'min_p', repetition_penalty_openai: 'repetition_penalty', seed: 'seed' })) {
        if (o[old] === undefined || key === 'seed' && o[old] === -1 || samplers && !samplers.includes(key)) continue;
        check(Number.isFinite(o[old]), `oai_settings.${old}`); parameters[key] = o[old];
    }
    let targetProvider = provider;
    if (executor !== 'pi') {
        const deepseek = url.hostname === 'api.deepseek.com';
        check(deepseek || executor === 'codex' && provider === 'openai', 'executor.provider-protocol');
        for (const [key, value] of Object.entries(parameters)) {
            const neutral = { temperature: 1, top_p: 1, frequency_penalty: 0, presence_penalty: 0, top_k: 0, min_p: 0, repetition_penalty: 1 };
            check(Object.hasOwn(neutral, key) && value === neutral[key], `executor.parameters.${key}`);
            delete parameters[key];
        }
        if (deepseek) {
            check(['', '/', '/v1', '/v1/'].includes(url.pathname), 'executor.provider-path');
            url.pathname = executor === 'claude' ? '/anthropic' : '/';
        }
        targetProvider = executor === 'claude' ? 'anthropic' : 'openai-compatible';
    }
    return { provider: targetProvider, executor, type: 'chat', historyMode: 'native-transcript', model, baseUrl: url.href.replace(/\/$/, ''), apiKey: keys[0]?.value ?? '',
        contextWindow, inputLimit: contextWindow, outputLimit: maxOutputTokens, maxOutputTokens,
        workingBudget: Math.min(65536, contextWindow - maxOutputTokens - Math.max(256, Math.ceil(contextWindow * 0.02))), parameters,
        ...(o.reasoning_effort === 'off' ? { reasoningEnabled: false, reasoning: 'off' } : {}) };
}

function persona(settings, selected, characterId) {
    const power = settings.power_user ?? {}, descriptions = power.persona_descriptions ?? {};
    const generic = () => ({ name: settings.username || 'User', data: { description: text(power.persona_description, 'persona.description') } });
    if (selected === null) return null;
    let id = selected;
    let bound = selected !== undefined;
    if (id === undefined) {
        const connected = Object.entries(descriptions).filter(([, value]) => value.connections?.some(c => c.type === 'character' && c.id === characterId)).map(([key]) => key);
        check(connected.length < 2, 'personaId.multiple-character-connections');
        bound = Boolean(connected[0] || power.default_persona);
        id = connected[0] || power.default_persona || settings.user_avatar;
    }
    if (!id) return generic();
    identifier(id, 'personaId');
    const descriptor = descriptions[id];
    if (!bound && !Object.hasOwn(descriptions, id) && !Object.hasOwn(power.personas ?? {}, id)) return generic();
    check(object(descriptor), 'personaId');
    check([undefined, 0, 1, 4, 9].includes(descriptor.position), 'persona.position');
    const description = text(descriptor.description, 'persona.description');
    const role = ['system', 'user', 'assistant'][descriptor.role ?? 0];
    check(role, 'persona.role');
    return { id, name: power.personas?.[id] || settings.username || 'User', data: { description: descriptor.position === 9 || descriptor.position === 4 ? '' : description },
        ...(descriptor.position === 4 && description ? { block: { id: 'workspace-persona', content: description, role, layer: 'L5', placement: { type: 'depth', depth: descriptor.depth ?? 2 }, required: true } } : {}), lorebook: descriptor.lorebook };
}

function preset(source, character, person, power) {
    const blocks = [];
    for (const [key, standard] of [['wi_format', '{0}'], ['scenario_format', '{{scenario}}'], ['personality_format', '{{personality}}']]) check(source[key] === undefined || source[key] === standard, `preset.${key}`);
    const markers = new Set(['charDescription', 'charPersonality', 'scenario', 'personaDescription', 'dialogueExamples', 'chatHistory', 'worldInfoBefore', 'worldInfoAfter']);
    check(Array.isArray(source.prompts ?? []), 'preset.prompts');
    const orders = source.prompt_order ?? [];
    check(Array.isArray(orders), 'preset.prompt_order');
    const activeOrder = orders.some(item => String(item.character_id) === '100001')
        ? orders.filter(item => String(item.character_id) === '100001')
        : orders.filter(item => String(item.character_id) === '100000');
    check(activeOrder.length <= 1 && (orders.length === 0 || activeOrder.length === 1), 'preset.prompt_order');
    const defaultOrder = ['main', 'worldInfoBefore', 'personaDescription', 'charDescription', 'charPersonality', 'scenario', 'nsfw', 'worldInfoAfter', 'dialogueExamples', 'chatHistory', 'jailbreak'];
    const order = activeOrder[0]?.order ?? defaultOrder.map(identifier => ({ identifier, enabled: true }));
    check(Array.isArray(order), 'preset.prompt_order');
    const enabled = new Set(order.filter(item => item.enabled).map(item => item.identifier));
    for (const [id, content] of [['charDescription', character.description], ['charPersonality', character.personality], ['scenario', character.scenario], ['personaDescription', person?.data.description]]) {
        check(!content || enabled.has(id), `preset.disabled.${id}`);
    }
    for (const prompt of source.prompts ?? []) if (prompt.marker) check(markers.has(prompt.identifier), 'preset.marker');
    for (const [index, item] of order.entries()) {
        if (!item.enabled || markers.has(item.identifier)) continue;
        const prompt = (source.prompts ?? []).find(p => p.identifier === item.identifier);
        if (!prompt) continue;
        const override = !prompt.forbid_overrides && (item.identifier === 'main' && power.prefer_character_prompt !== false ? character.system_prompt
            : item.identifier === 'jailbreak' && power.prefer_character_jailbreak !== false ? character.post_history_instructions : '');
        const content = text(override || prompt.content, 'preset.prompt.content');
        if (!content) continue;
        check(['system', 'user', 'assistant'].includes(prompt.role ?? 'system'), 'preset.prompt.role');
        check([undefined, 0, 1].includes(prompt.injection_position), 'preset.prompt.position');
        rejectActive(prompt, ['injection_trigger'], 'preset.prompt');
        blocks.push({ id: `workspace-prompt-${index}`, layer: 'L1', role: prompt.role ?? 'system', content,
            placement: prompt.injection_position === 1 ? { type: 'depth', depth: prompt.injection_depth ?? 0 }
                : item.identifier === 'jailbreak' ? { type: 'tail' } : { type: 'prefix' }, priority: 1000 - index, required: true });
    }
    if (person?.block) blocks.push(person.block);
    if (character.extensions?.depth_prompt?.prompt) {
        const depth = character.extensions.depth_prompt;
        check(['system', 'user', 'assistant'].includes(depth.role ?? 'system'), 'character.depth_prompt.role');
        blocks.push({ id: 'workspace-character-depth', layer: 'L5', role: depth.role ?? 'system', content: text(depth.prompt, 'character.depth_prompt'), placement: { type: 'depth', depth: depth.depth ?? 4 }, required: true });
    }
    if (character.mes_example?.trim() && enabled.has('dialogueExamples')) blocks.push({ id: 'workspace-examples', layer: 'L1', role: 'system', content: text(character.mes_example, 'character.mes_example'), placement: { type: 'prefix' }, priority: -100, required: true });
    return { mode: 'chat', blocks, system: '' };
}

// Tavern times sticky/cooldown against chat.length. Agent duration and cooldown
// advance by committed turns, so there is no lossless conversion between them.
const ADVANCED_FIELDS = ['group', 'delay', 'delayUntilRecursion', 'excludeRecursion', 'preventRecursion', 'useGroupScoring',
    ...Object.keys(CARD_MATCH_FIELDS), 'triggers'];
const UNSUPPORTED_ENTRY_FIELDS = ['vectorized', 'matchPersonaDescription', 'matchCharacterDepthPrompt', 'matchCreatorNotes',
    'outletName', 'automationId', 'ignoreBudget'];

function characterFilter(source) {
    const field = 'worldbook.characterFilter';
    const filter = source.characterFilter ?? {};
    check(object(filter) && Object.keys(filter).every(key => ['names', 'tags', 'isExclude', 'is_exclude'].includes(key)), field);
    for (const tags of [filter.tags, source.characterFilterTags]) {
        check(tags === undefined || Array.isArray(tags) && !tags.length, field + '.tags');
    }
    const modes = [filter.isExclude, filter.is_exclude, source.characterFilterExclude].filter(value => value !== undefined);
    check(modes.every(value => typeof value === 'boolean' && value === modes[0]), field);
    const lists = [filter.names, source.characterFilterNames].filter(value => value !== undefined);
    check(lists.every(names => Array.isArray(names) && names.length <= 256 && names.length === lists[0].length
        && names.every((name, i) => typeof name === 'string' && name === lists[0][i])), field);
    if (lists[0]?.length) return { names: lists[0], isExclude: modes[0] ?? false };
}

function entryOptions(entry, useWritingTiming, tavern) {
    const extensions = entry.extensions ?? {};
    check(object(extensions), 'worldbook.entry');
    // Imported books can keep snake_case card extensions alongside native fields.
    const normalize = source => {
        const result = Object.fromEntries(Object.entries(source).map(([key, value]) => [key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), value]));
        check(Object.keys(source).length === Object.keys(result).length, 'worldbook.entry.extensions');
        return result;
    };
    const options = normalize(extensions);
    const native = normalize(entry);
    const timing = {};
    let filter, triggers;
    for (const source of [native, options]) {
        for (const field of tavern ? ['sticky', 'duration', 'cooldown', 'delay'] : ['sticky', 'duration', 'cooldown']) {
            const value = source[field];
            if (tavern ? value == null || value === 0 : inactive(value)) continue;
            const key = field === 'sticky' ? 'duration' : field;
            check(useWritingTiming && Number.isSafeInteger(value) && value > 0
                && (timing[key] === undefined || timing[key] === value), `worldbook.entry.${field}`);
            timing[key] = value;
        }
        rejectActive(source, UNSUPPORTED_ENTRY_FIELDS, 'worldbook.entry');
        if (!tavern) rejectActive(source, ADVANCED_FIELDS, 'worldbook.entry');
        // Never silently lose an access restriction to a second, stale copy.
        const current = characterFilter(source);
        if (current) {
            check(tavern && (!filter || JSON.stringify(filter) === JSON.stringify(current)), 'worldbook.characterFilter');
            filter = current;
        }
        if (tavern && source.triggers != null) {
            check(Array.isArray(source.triggers) && source.triggers.length <= 6 && source.triggers.every(value => typeof value === 'string')
                && (!triggers || JSON.stringify(triggers) === JSON.stringify(source.triggers)), 'worldbook.entry.triggers');
            triggers = source.triggers;
        }
        check(tavern ? source.useRegex == null || typeof source.useRegex === 'boolean' : inactive(source.use_regex) && inactive(source.useRegex), 'worldbook.entry.use_regex');
    }
    check(Number.isSafeInteger((timing.duration ?? 1) + (timing.cooldown ?? 0)), 'worldbook.entry.cooldown');
    // Linked Tavern worlds may retain the original, now stale, card extensions.
    if (!tavern) return { ...entry, ...options, timing };
    const result = entry.key !== undefined ? { ...options, ...native } : { ...native, ...options };
    return { ...result, timing, characterFilter: filter, triggers };
}

function advancedOptions(x, global) {
    const delay = x.delayUntilRecursion;
    const group = x.group ?? '';
    check(typeof group === 'string', 'worldbook.entry.group');
    return {
        ...Object.fromEntries(Object.keys(CARD_MATCH_FIELDS).filter(key => x[key] != null).map(key => [key, x[key]])),
        ...(x.characterFilter ? { characterFilter: x.characterFilter } : {}),
        ...(x.triggers?.length ? { triggers: x.triggers } : {}),
        group: group.trim(), groupWeight: x.groupWeight ?? 100, groupOverride: x.groupOverride ?? false,
        useGroupScoring: x.useGroupScoring ?? global.world_info_use_group_scoring ?? false,
        excludeRecursion: x.excludeRecursion ?? false, preventRecursion: x.preventRecursion ?? false,
        delayUntilRecursion: delay === true ? 1 : delay === false || delay == null ? 0 : delay,
        ...(x.scanDepth != null ? { scanDepth: x.scanDepth } : {}),
    };
}

function worldbook(raw, settings, { useWritingTiming, useWritingWorldInfo: tavern } = {}) {
    const global = settings.world_info_settings ?? {};
    check(object(global), 'world_info_settings');
    rejectActive(global, tavern ? ['world_info_min_activations'] : ['world_info_min_activations', 'world_info_use_group_scoring'], 'world_info_settings');
    const scanDepth = (tavern ? raw.scan_depth : undefined) ?? global.world_info_depth ?? 2;
    check(Number.isSafeInteger(scanDepth) && scanDepth >= 0, 'world_info_settings.world_info_depth');
    const recursive = (tavern ? raw.recursive_scanning : undefined) ?? global.world_info_recursive ?? false;
    check(typeof recursive === 'boolean', 'world_info_settings.world_info_recursive');
    // Tavern counts the initial scan as step one. Agent numbers that scan zero.
    const steps = recursive ? global.world_info_max_recursion_steps ?? 0 : 0;
    check(Number.isSafeInteger(steps) && steps >= 0 && steps <= 33, 'world_info_settings.world_info_max_recursion_steps');
    const entries = raw.entries;
    check(object(entries) || Array.isArray(entries), 'worldbook.entries');
    check(Object.keys(entries).length <= 2000, 'worldbook.entries.limit');
    const converted = Object.entries(entries).map(([id, entry]) => {
        check(id && object(entry), 'worldbook.entry');
        if (tavern) {
            if (Array.isArray(entries) && entry.id !== undefined) {
                check(typeof entry.id === 'string' || Number.isSafeInteger(entry.id) && entry.id >= 0, 'worldbook.entry.id');
                id = String(entry.id);
            }
            check(id.trim() && id.length <= 256 && !['__proto__', 'prototype', 'constructor'].includes(id), 'worldbook.entry.id');
        }
        check([entry.disable, entry.enabled].every(value => value == null || typeof value === 'boolean'), 'worldbook.entry.enabled');
        let content = text(entry.content, 'worldbook.content');
        if (entry.disable === true || entry.enabled === false) return { id, enabled: false, content };
        let activate = false;
        if (tavern && content.startsWith('@@')) {
            const directive = /^@@(activate|dont_activate)\r?\n/.exec(content);
            check(directive && !content.slice(directive[0].length).startsWith('@@'), 'worldbook.entry.decorators');
            content = content.slice(directive[0].length);
            if (directive[1] === 'dont_activate') return { id, enabled: false, content };
            activate = true;
        }
        const x = entryOptions(entry, useWritingTiming, tavern);
        if (Object.keys(x.timing).length) check(!['__proto__', 'prototype', 'constructor'].includes(id), 'worldbook.entry.id');
        check([entry.constant, entry.selective, x.useProbability].every(value => value == null || typeof value === 'boolean'), 'worldbook.entry');
        check(tavern || x.scanDepth == null || x.scanDepth === scanDepth, 'worldbook.entry.scanDepth');
        const keywords = values => {
            check(Array.isArray(values) && values.every(k => typeof k === 'string' && (tavern ? k.trim() : k && !/^\/.*\/[a-z]*$/i.test(k))), 'worldbook.keys');
            return tavern ? values.map(k => k.trim()) : values;
        };
        const keys = keywords(entry.key ?? entry.keys ?? []), secondaryKeys = keywords(entry.keysecondary ?? entry.secondary_keys ?? []);
        const position = x.position ?? 0;
        check([0, 1, 4, 'before_char', 'after_char'].includes(position), 'worldbook.position');
        const logic = x.selectiveLogic ?? 0;
        check([0, 2, 3].includes(logic) || tavern && logic === 1, 'worldbook.secondaryLogic');
        const role = x.role ?? 0, depth = x.depth ?? 4;
        check([0, 1, 2].includes(role), 'worldbook.entry.role');
        check(position !== 4 || Number.isSafeInteger(depth) && depth >= 0, 'worldbook.entry.depth');
        const probability = x.useProbability === false ? 100 : x.probability ?? 100;
        const priority = entry.order ?? entry.insertion_order ?? 0;
        const matchWholeWords = x.matchWholeWords ?? global.world_info_match_whole_words ?? false;
        const caseSensitive = x.caseSensitive ?? global.world_info_case_sensitive ?? false;
        check(Number.isFinite(probability) && probability >= 0 && probability <= 100, 'worldbook.entry.probability');
        check(Number.isFinite(priority), 'worldbook.entry.order');
        check(typeof matchWholeWords === 'boolean' && typeof caseSensitive === 'boolean', 'worldbook.entry.match');
        return { id, enabled: true, content, keys, secondaryKeys: entry.selective === false ? [] : secondaryKeys,
            secondaryMode: { 0: 'any', 1: 'notAll', 2: 'none', 3: 'all' }[logic], constant: activate || entry.constant === true,
            ...(tavern ? advancedOptions(x, global) : {}),
            matchWholeWords, recursive, caseSensitive, probability, priority, ...x.timing,
            role: ['system', 'user', 'assistant'][role], placement: position === 4 ? { type: 'depth', depth } : { type: 'prefix' } };
    });
    return { entries: converted, scanDepth, maxRecursion: recursive ? (steps ? steps - 1 : 4) : 0, ...(tavern ? { tavern: true } : {}) };
}

async function readCharacter(read, characterId, field, basicCharactersOnly = false) {
    const card = await read('characters', characterId, { png: true, field });
    const character = card.data ?? card;
    check(object(character) && typeof character.name === 'string' && character.name.trim() && character.name.length <= 256, 'character');
    if (basicCharactersOnly) {
        const { name, description, personality, scenario } = character;
        return { name, description, personality, scenario };
    }
    check(character.extensions == null || object(character.extensions), 'character.extensions');
    const scripts = character.extensions?.regex_scripts ?? [];
    check(Array.isArray(scripts) && scripts.every(rule => rule?.disabled === true), 'character.extensions.regex_scripts');
    return character;
}

function characterResource(character) {
    const data = Object.fromEntries(['description', 'personality', 'scenario'].map(key => [key, text(character[key], `character.${key}`)]));
    return { kind: 'character', name: character.name, data };
}

function extraWorldbooks(settings, characterId) {
    const links = settings.world_info_settings?.world_info?.charLore ?? [];
    check(Array.isArray(links), 'world_info.charLore');
    const names = [];
    for (const link of links) {
        if (link?.name !== characterId.replace(/\.png$/i, '')) continue;
        check(Array.isArray(link.extraBooks ?? []), 'world_info.charLore');
        for (const name of link.extraBooks ?? []) names.push(name);
    }
    return names;
}

async function readWorldbooks(read, names, settings, { options, embedded = new Map(), notices, embeddedWorldbookNames, retainedBooks } = {}) {
    const books = [];
    for (const name of names) {
        identifier(name, 'worldbookId');
        if (retainedBooks?.has(name)) {
            books.push(retainedBooks.get(name));
            embedded.delete(name);
            continue;
        }
        const fallback = options?.worldbookIds.includes(name) ? undefined : embedded.get(name);
        const raw = await read('worlds', `${name}.json`, { field: 'worldbookIds', fallback });
        if (embedded.delete(name)) {
            if (raw === fallback) embeddedWorldbookNames.push(name);
            notices.push(raw === fallback ? `未找到关联书《${name}》，已使用卡内嵌副本。` : `《${name}》已关联外部世界书，跳过同名卡内嵌副本。`);
        }
        // Imported Tavern worlds can retain the original card book under a new filename.
        const original = raw.originalData?.name;
        if (!names.has(original) && !retainedBooks?.has(original) && embedded.delete(original)) {
            notices.push(`《${name}》源自《${original}》，跳过同源卡内嵌副本。`);
        }
        books.push({ kind: 'worldbook', name, data: worldbook(raw, settings, options) });
    }
    for (const [name, raw] of embedded) {
        if (retainedBooks?.has(name)) {
            books.push(retainedBooks.get(name));
            continue;
        }
        embeddedWorldbookNames.push(name);
        books.push({ kind: 'worldbook', name, data: worldbook(raw, settings, options) });
        notices.push(`已包含卡内嵌世界书《${name}》。`);
    }
    return books;
}

async function readConnection(read, settings, executor) {
    const secrets = await read('root', 'secrets.json', { optional: true, limit: 1024 * 1024, field: 'secrets.format' });
    return { kind: 'connection', name: 'Workspace connection', data: connection(settings, secrets, executor) };
}

export async function projectWorkspace(directories, body) {
    check(object(body), 'request');
    check(Object.keys(body).every(key => REQUEST_FIELDS.has(key)), 'request.fields');
    const read = reader(directories);
    const settings = await read('root', 'settings.json');
    const characterId = identifier(body.characterId ?? settings.active_character, 'characterId');
    check(characterId.endsWith('.png'), 'characterId');
    const character = await readCharacter(read, characterId, 'characterId');
    check(!(settings.extension_settings?.regex ?? []).some(rule => rule.disabled !== true), 'extension_settings.regex');
    const person = persona(settings, body.personaId, characterId);
    const o = settings.oai_settings ?? {};
    const selectedPreset = body.presetId === undefined ? o : await read('openAI_Settings', `${identifier(body.presetId, 'presetId')}.json`);
    const presetData = preset(selectedPreset, character, person, settings.power_user ?? {});
    const globals = settings.world_info_settings?.world_info?.globalSelect ?? [];
    check(Array.isArray(globals), 'world_info.globalSelect');
    const names = [...globals];
    check(Array.isArray(body.worldbookIds ?? []), 'worldbookIds');
    names.push(...(body.worldbookIds ?? []));
    for (const name of [character.extensions?.world, person?.lorebook, body.chatWorldbookId]) if (name) names.push(name);
    for (const name of extraWorldbooks(settings, characterId)) names.push(name);
    check(names.length <= 32, 'worldbookIds.limit');
    const books = await readWorldbooks(read, new Set(names), settings);
    // Like the original engine, an embedded character_book is inactive until imported as a linked world.
    // Saving a card with a linked world rewrites character_book from that world with use_regex: true.
    const resources = [
        await readConnection(read, settings, body.executor), characterResource(character),
        { kind: 'preset', name: body.presetId ?? o.preset_settings_openai ?? 'Current workspace preset', data: presetData },
        ...(person ? [{ kind: 'persona', name: person.name, data: person.data }] : []), ...books,
    ];
    check(body.title === undefined || typeof body.title === 'string' && body.title.length > 0 && body.title.length <= 256, 'title');
    // Shown as-is by the Modern chat page.
    return { resources, title: body.title ?? `Agent · ${character.name}`, notices: [
        '已新建一个历史为空的 Agent 会话，没有修改或导入任何原聊天、开场白和设置。',
        '所选资源的文本和示例按 Agent 的上下文块、令牌预算和普通关键词世界书匹配使用，不执行原提示词排版和插件。',
        ...(body.executor && body.executor !== 'pi' ? ['所选执行器使用自身的原生协议和默认采样参数，失败时不会自动换用其他执行器。'] : []),
    ] };
}

const WRITING_FIELDS = new Set(['schemaVersion', 'title', 'characterIds', 'worldbookIds', 'connectionId', 'useWorkspaceConnection', 'useWritingTiming', 'useWritingWorldInfo', 'basicCharactersOnly', 'writing']);

export function sourceIds(values, field) {
    check(Array.isArray(values), field);
    const ids = new Set();
    for (const value of values) {
        identifier(value, field);
        check(field === 'characterIds' ? /^.+\.png$/i.test(value) : value.trim() && !/\.json$/i.test(value), field);
        ids.add(value);
        check(ids.size <= 32, `${field}.limit`);
    }
    return [...ids];
}

// The binding stores filenames in cast order. A group edited independently of
// rebind may have changed that order without changing the number of members.
export function writingFilenames(store, { settings, resources }, characters) {
    const ids = settings.writing.sources?.characterIds;
    if (!Array.isArray(ids) || ids.length !== characters.length) return;
    try {
        sourceIds(ids, 'characterIds');
    } catch (error) {
        if (error instanceof ProtocolError) return;
        throw error;
    }
    const names = ids.map(id => id.slice(0, -4));
    if (new Set(names).size !== names.length) return;
    if (settings.groupId) {
        const group = resources.find(item => item.id === settings.groupId);
        if (!Number.isSafeInteger(group?.revision)) return;
        if (group.revision !== 1) {
            const original = store.getResource(group.id, 1).data.members;
            if (original.length !== characters.length || characters.some((card, i) => card.id !== original[i])) return;
        }
    }
    return names;
}

function writingSettings(body) {
    check(object(body), 'request');
    check(Object.keys(body).every(key => WRITING_FIELDS.has(key)), 'request.fields');
    checkWritingTitle(body.title);
    check(body.basicCharactersOnly === undefined || typeof body.basicCharactersOnly === 'boolean', 'basicCharactersOnly');
    check(body.useWritingWorldInfo === undefined || typeof body.useWritingWorldInfo === 'boolean', 'useWritingWorldInfo');
    check(body.useWritingTiming === undefined || typeof body.useWritingTiming === 'boolean', 'useWritingTiming');
    check(body.useWorkspaceConnection === undefined || typeof body.useWorkspaceConnection === 'boolean', 'useWorkspaceConnection');
    if (body.connectionId !== undefined) {
        check(identifier(body.connectionId, 'connectionId').trim(), 'connectionId');
        if (body.useWorkspaceConnection) unsupported('connectionId', 'useWorkspaceConnection');
    }
    const sources = { characterIds: sourceIds(body.characterIds, 'characterIds'), worldbookIds: sourceIds(body.worldbookIds, 'worldbookIds') };
    const writing = body.writing;
    checkWriting(writing, { creating: true });
    const { kind, brief, scenes, activeSceneId } = writing;
    // Manuscript text is literal user content. It is never expanded as a template.
    return { version: 1, kind, brief, sources, scenes, activeSceneId, ...(body.useWritingTiming ? { worldInfo: { turnIndex: 0, state: {} } } : {}) };
}

function writingBookError(error) {
    if (!(error instanceof ProtocolError) || !['invalid-worldbook', 'workspace-unsupported'].includes(error.code)) throw error;
    const fields = error.details.fields ?? ['worldbook.entry'];
    const field = fields[0];
    if (!/^(worldbook\.|world_info_settings|character\.(character_book|depth_prompt|extensions\.regex_scripts))/.test(field)) throw error;
    let hint = '请检查高级世界书开关，或在素材副本中关闭该选项、改用普通关键词。';
    if (error.code === 'invalid-worldbook' && field.startsWith('worldbook.keys')) hint = error.message;
    if (/\.(sticky|duration|cooldown|delay)$/.test(field)) hint = '请启用按采纳步数计时，检查数值为非负整数，或关闭该计时。';
    if (field.endsWith('.group')) hint = '请启用高级世界书，用英文逗号分隔最多 32 个不同的非空组名，总长不超过 256 个字符。';
    if (field.endsWith('.characterFilter')) hint = '请启用高级世界书，以不带扩展名的角色卡文件名设置包含或排除，移除路径和相互冲突的过滤条件。';
    if (field.endsWith('.characterFilter.tags')) hint = '作品没有酒馆账号标签映射，请在素材副本中将标签换成对应的角色卡文件名。';
    if (field.endsWith('.triggers')) hint = '请启用高级世界书，使用不重复的 normal、continue、regenerate 或 quiet。创作没有 swipe 换回复和 impersonate 代用户发言，请改用原聊天。';
    if (/\.(matchPersonaDescription|matchCreatorNotes|matchCharacterDepthPrompt)$/.test(field)) hint = '作品没有用户人设、创作者备注或深度提示扫描。请移除相应条件并改用角色描述、性格或场景。';
    if (/\.(automationId|vectorized|outletName|ignoreBudget)$/.test(field)) hint = '作品不执行自动化、向量激活、自定义出口或免预算插入。请在副本中关闭对应选项，或使用原聊天。';
    if (field.endsWith('.extensions')) hint = '存在重复命名的设置，请在副本中只保留一套字段。';
    if (field === 'character.extensions.regex_scripts') hint = '创作不执行角色卡正则脚本，请在卡片副本中停用脚本后重试。';
    if (field === 'character.depth_prompt') hint = '创作不插入角色深度提示，请在卡片副本中移除或转写为描述。';
    if (field === 'worldbook.position') hint = '创作支持角色前、角色后或指定深度。请在副本中调整插入位置，或在原聊天使用其他位置。';
    if (field === 'world_info_settings.world_info_min_activations') hint = '创作不为凑足激活数而扩展扫描深度。请关闭最少激活数，或在原聊天使用。';
    if (field === 'worldbook.content.macros') hint = '创作仅支持 char、user、scenario 和 type 文本变量，请将其他宏改成普通文本。';
    if (field.endsWith('.decorators')) hint = '请只保留单行 @@activate 或 @@dont_activate，或改用常驻、停用开关。';
    if (field.endsWith('.delayUntilRecursion')) hint = '请开启递归扫描并关闭排除递归，或取消递归延迟。';
    const source = field.startsWith('character.') ? '角色卡' : '世界书';
    throw new ProtocolError('workspace-unsupported', `无法转换${source}（${field}）。${hint}`, 422, { fields });
}

export function checkTavernBooks(books, notices) {
    const advanced = books.filter(book => book.data.tavern);
    if (!advanced.length) return;
    try {
        selectWorldInfo(advanced.map(({ data }, id) => ({ id, revision: 1, data })));
    } catch (error) { writingBookError(error); }
    notices.push('高级世界书仅将 /表达式/标志 格式识别为受限正则，其他关键词按字面匹配。分组依次考虑持续、命中评分、优先顺序和带种子的权重抽取。');
    const has = predicate => advanced.some(book => book.data.entries.some(predicate));
    if (has(entry => entry.group?.includes(','))) notices.push('高级世界书多组条目须在所列各组同时胜出，落选不补抽。');
    if (has(entry => entry.characterFilter || Object.keys(CARD_MATCH_FIELDS).some(key => entry[key]))) {
        notices.push('高级世界书仅扫描当前视点角色勾选的描述、性格和场景。过滤按卡文件名（去掉 .png）精确匹配。无视点或来源不明时跳过过滤条目，严格角色视角不使用世界书。');
    }
    if (has(entry => entry.triggers?.length)) {
        notices.push('高级世界书生成条件：演绎 normal，续写合稿 continue，修订、润色、选区重写 regenerate，审稿、摘要、调度、考据 quiet。提取不使用世界书。');
    }
    notices.push('按创作输入扫描，使用作品上下文预算。角色前后插入统一前置，保留深度插入。需要独立令牌预算或精确位置时，请沿用原聊天。');
    const depth = Math.max(...advanced.map(book => book.data.maxRecursion));
    if (depth) notices.push(`按各书设置最多递归 ${depth} 层，初次匹配不计入层数。未指定步数时上限为 4 层。`);
    if (advanced.some(book => book.data.entries.some(entry => entry.delay || entry.duration || entry.cooldown))) {
        notices.push('延迟、持续和冷却均按采纳步数计时，延迟从第 0 步起算。');
    }
}

/** Resolve only the explicitly selected writing sources and the books linked to those cards. */
export async function projectWriting(directories, body, { retainedBooks = new Map() } = {}) {
    // Only rebind can supply snapshots, separately from the allowlisted HTTP body.
    check(retainedBooks instanceof Map && retainedBooks.size <= 32, 'writing.sources');
    for (const [name, book] of retainedBooks) {
        identifier(name, 'writing.sources');
        check(book?.kind === 'worldbook' && book.name === name && object(book.data)
            && Array.isArray(book.data.entries), 'writing.sources');
    }
    const result = await projectWritingSources(directories, body, retainedBooks).catch(writingBookError);
    checkTavernBooks(result.worldbooks, result.notices);
    return result;
}

async function projectWritingSources(directories, body, retainedBooks) {
    const writing = writingSettings(body);
    const { characterIds, worldbookIds } = writing.sources;
    check(!worldbookIds.some(name => retainedBooks.has(name)), 'writing.sources');
    const read = reader(directories);
    const settings = (!body.basicCharactersOnly && characterIds.length) || worldbookIds.length || body.useWorkspaceConnection
        ? await read('root', 'settings.json', { optional: !body.useWorkspaceConnection, field: 'settings' }) : {};
    const characters = [];
    const names = new Set(worldbookIds);
    const notices = [];
    const embedded = new Map();
    for (const id of characterIds) {
        const character = await readCharacter(read, id, 'characterIds', body.basicCharactersOnly);
        check(!character.extensions?.depth_prompt?.prompt, 'character.depth_prompt');
        characters.push(characterResource(character));
        if (body.basicCharactersOnly) continue;
        const primary = character.extensions?.world;
        if (primary != null && primary !== '') names.add(primary);
        for (const name of extraWorldbooks(settings, id)) names.add(name);
        check(names.size <= 32, 'worldbookIds.limit');
        const book = character.character_book;
        if (book == null) continue;
        if (!body.useWritingWorldInfo) {
            notices.push('检测到卡内嵌世界书，默认仅使用外部关联书。要使用内嵌内容，请开启高级世界书后重新预检。');
            continue;
        }
        check(object(book) && (book.name == null || typeof book.name === 'string'), 'character.character_book');
        const name = book.name?.trim() || primary || id.replace(/\.png$/i, '') + '（内嵌）';
        identifier(name, 'character.character_book.name');
        if (embedded.has(name)) notices.push(`多个角色内嵌《${name}》，仅保留首张卡的副本。如需分别使用，请先改名。`);
        else embedded.set(name, book);
    }
    check(new Set([...names, ...embedded.keys()]).size <= 32, 'worldbookIds.limit');
    const embeddedWorldbookNames = [];
    const worldbooks = await readWorldbooks(read, new Set(sourceIds([...names], 'worldbookIds')), settings, { options: body, embedded, notices, embeddedWorldbookNames, retainedBooks });
    const workspaceConnection = body.useWorkspaceConnection ? await readConnection(read, settings) : undefined;
    if (body.useWritingTiming) notices.push('世界书持续与冷却按采纳步数计时，与原聊天消息数不等价。');
    if (!body.connectionId && !workspaceConnection) notices.push('未选择模型，可手动编辑和保存作品。');
    if (body.basicCharactersOnly) notices.push('只取角色基础资料：本次新增或更新的角色只读取名字、描述、性格和场景，跳过正则脚本等扩展、深度提示、内嵌及自动关联的世界书。手选世界书仍按原规则校验。');
    else if (characters.length) notices.push('角色卡仅使用描述、性格和场景，不导入旧聊天、开场白、人设或聊天预设。');
    if (characters.length > 1) notices.push('角色按选择顺序组成群组，默认使用第一张角色卡。');
    if (names.size > worldbookIds.length) notices.push(`另包含角色关联的 ${names.size - worldbookIds.length} 本世界书。`);
    if (worldbooks.length && !body.useWritingWorldInfo) {
        const { maxRecursion } = worldbooks[0].data;
        notices.push('世界书按 Agent 的关键词匹配和上下文预算生效。' + (maxRecursion ? `最多递归匹配 ${maxRecursion} 层。` : ''));
    }
    return { title: body.title, writing, characters, worldbooks, connectionId: body.connectionId, workspaceConnection, notices,
        ...(embeddedWorldbookNames.length ? { embeddedWorldbookNames } : {}) };
}
