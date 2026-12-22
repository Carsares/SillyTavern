import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { resolve, dirname, relative, sep } from 'node:path';
import { read as readCard } from '../../character-card-parser.js';
import { ProtocolError } from '../../../public/shared/conversation/schemas/index.js';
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
    return async (directoryKey, name, { optional = false, png = false, limit = MAX_FILE, field = 'resourceId' } = {}) => {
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
const UNSUPPORTED_ENTRY_FIELDS = ['vectorized', 'group', 'delay', 'delayUntilRecursion', 'excludeRecursion',
    'preventRecursion', 'useGroupScoring', 'matchPersonaDescription', 'matchCharacterDescription', 'matchCharacterPersonality',
    'matchCharacterDepthPrompt', 'matchScenario', 'matchCreatorNotes', 'outletName', 'triggers', 'automationId', 'ignoreBudget'];

function entryOptions(entry, useWritingTiming) {
    const extensions = entry.extensions ?? {};
    check(object(extensions), 'worldbook.entry');
    // Imported books can keep snake_case card extensions alongside native fields.
    const options = Object.fromEntries(Object.entries(extensions).map(([key, value]) => [key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), value]));
    const timing = {};
    for (const source of [entry, options]) {
        for (const field of ['sticky', 'duration', 'cooldown']) {
            const value = source[field];
            if (inactive(value)) continue;
            const key = field === 'sticky' ? 'duration' : field;
            check(useWritingTiming && Number.isSafeInteger(value) && value > 0
                && (timing[key] === undefined || timing[key] === value), `worldbook.entry.${field}`);
            timing[key] = value;
        }
        rejectActive(source, UNSUPPORTED_ENTRY_FIELDS, 'worldbook.entry');
        check(!source.characterFilter?.names?.length && !source.characterFilter?.tags?.length && !source.characterFilterNames?.length && !source.characterFilterTags?.length, 'worldbook.characterFilter');
        check(inactive(source.use_regex) && inactive(source.useRegex), 'worldbook.entry.use_regex');
    }
    check(Number.isSafeInteger((timing.duration ?? 1) + (timing.cooldown ?? 0)), 'worldbook.entry.cooldown');
    return { ...entry, ...options, timing };
}

function worldbook(raw, settings, useWritingTiming) {
    const global = settings.world_info_settings ?? {};
    check(object(global), 'world_info_settings');
    rejectActive(global, ['world_info_min_activations', 'world_info_use_group_scoring'], 'world_info_settings');
    const scanDepth = global.world_info_depth ?? 2;
    check(Number.isSafeInteger(scanDepth) && scanDepth >= 0, 'world_info_settings.world_info_depth');
    const recursive = global.world_info_recursive ?? false;
    check(typeof recursive === 'boolean', 'world_info_settings.world_info_recursive');
    // Tavern counts the initial scan as step one. Agent numbers that scan zero.
    const steps = recursive ? global.world_info_max_recursion_steps ?? 0 : 0;
    check(Number.isSafeInteger(steps) && steps >= 0 && steps <= 33, 'world_info_settings.world_info_max_recursion_steps');
    const entries = raw.entries;
    check(object(entries) || Array.isArray(entries), 'worldbook.entries');
    check(Object.keys(entries).length <= 2000, 'worldbook.entries.limit');
    const converted = Object.entries(entries).map(([id, entry]) => {
        check(id && object(entry), 'worldbook.entry');
        check([entry.disable, entry.enabled].every(value => value == null || typeof value === 'boolean'), 'worldbook.entry.enabled');
        if (entry.disable === true || entry.enabled === false) return { id, enabled: false, content: text(entry.content, 'worldbook.content') };
        const x = entryOptions(entry, useWritingTiming);
        if (Object.keys(x.timing).length) check(!['__proto__', 'prototype', 'constructor'].includes(id), 'worldbook.entry.id');
        check([entry.constant, entry.selective, x.useProbability].every(value => value == null || typeof value === 'boolean'), 'worldbook.entry');
        check(x.scanDepth == null || x.scanDepth === scanDepth, 'worldbook.entry.scanDepth');
        const keys = entry.key ?? entry.keys ?? [], secondaryKeys = entry.keysecondary ?? entry.secondary_keys ?? [];
        check(Array.isArray(keys) && Array.isArray(secondaryKeys) && [...keys, ...secondaryKeys].every(k => typeof k === 'string' && k && !/^\/.*\/[a-z]*$/i.test(k)), 'worldbook.keys');
        const position = x.position ?? 0;
        check([0, 1, 4, 'before_char', 'after_char'].includes(position), 'worldbook.position');
        const logic = x.selectiveLogic ?? 0;
        check([0, 2, 3].includes(logic), 'worldbook.secondaryLogic');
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
        return { id, enabled: true, content: text(entry.content, 'worldbook.content'), keys, secondaryKeys: entry.selective === false ? [] : secondaryKeys,
            secondaryMode: { 0: 'any', 2: 'none', 3: 'all' }[logic], constant: entry.constant === true,
            matchWholeWords, recursive, caseSensitive, probability, priority, ...x.timing,
            role: ['system', 'user', 'assistant'][role], placement: position === 4 ? { type: 'depth', depth } : { type: 'prefix' } };
    });
    return { entries: converted, scanDepth, maxRecursion: recursive ? (steps ? steps - 1 : 4) : 0 };
}

async function readCharacter(read, characterId, field) {
    const card = await read('characters', characterId, { png: true, field });
    const character = card.data ?? card;
    check(object(character) && typeof character.name === 'string' && character.name.trim() && character.name.length <= 256, 'character');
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

async function readWorldbooks(read, names, settings, useWritingTiming = false) {
    const books = [];
    for (const name of names) {
        identifier(name, 'worldbookId');
        const raw = await read('worlds', `${name}.json`, { field: 'worldbookIds' });
        books.push({ kind: 'worldbook', name, data: worldbook(raw, settings, useWritingTiming) });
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

const WRITING_FIELDS = new Set(['schemaVersion', 'title', 'characterIds', 'worldbookIds', 'connectionId', 'useWorkspaceConnection', 'useWritingTiming', 'writing']);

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

function writingSettings(body) {
    check(object(body), 'request');
    check(Object.keys(body).every(key => WRITING_FIELDS.has(key)), 'request.fields');
    checkWritingTitle(body.title);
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

/** Resolve only the explicitly selected writing sources and the books linked to those cards. */
export async function projectWriting(directories, body) {
    const writing = writingSettings(body);
    const { characterIds, worldbookIds } = writing.sources;
    const read = reader(directories);
    const settings = characterIds.length || worldbookIds.length || body.useWorkspaceConnection
        ? await read('root', 'settings.json', { optional: !body.useWorkspaceConnection, field: 'settings' }) : {};
    const characters = [];
    const names = new Set(worldbookIds);
    for (const id of characterIds) {
        const character = await readCharacter(read, id, 'characterIds');
        check(!character.extensions?.depth_prompt?.prompt, 'character.depth_prompt');
        characters.push(characterResource(character));
        const primary = character.extensions?.world;
        if (primary != null && primary !== '') names.add(primary);
        for (const name of extraWorldbooks(settings, id)) names.add(name);
        check(names.size <= 32, 'worldbookIds.limit');
    }
    const worldbooks = await readWorldbooks(read, sourceIds([...names], 'worldbookIds'), settings, body.useWritingTiming);
    const workspaceConnection = body.useWorkspaceConnection ? await readConnection(read, settings) : undefined;
    const notices = [];
    if (body.useWritingTiming) notices.push('世界书持续与冷却按采纳步数计时，与原聊天消息数不等价。');
    if (!body.connectionId && !workspaceConnection) notices.push('未选择模型，可手动编辑和保存作品。');
    if (characters.length) notices.push('角色卡仅使用描述、性格和场景，不导入旧聊天、开场白、人设或聊天预设。');
    if (characters.length > 1) notices.push('角色按选择顺序组成群组，默认使用第一张角色卡。');
    if (names.size > worldbookIds.length) notices.push(`另包含角色关联的 ${names.size - worldbookIds.length} 本世界书。`);
    if (worldbooks.length) {
        const { maxRecursion } = worldbooks[0].data;
        notices.push('世界书按 Agent 的关键词匹配和上下文预算生效。' + (maxRecursion ? `最多递归匹配 ${maxRecursion} 层。` : ''));
    }
    return { title: body.title, writing, characters, worldbooks, connectionId: body.connectionId, workspaceConnection, notices };
}
