import { ProtocolError } from '../schemas/index.js';
import { keywordCompiler } from './keywords.js';

export const WORLD_INFO_DEFAULTS = Object.freeze({ scanDepth: 20, maxRecursion: 4, entries: Object.freeze([]) });
export const WORLD_ENTRY_DEFAULTS = Object.freeze({ enabled: true, keys: Object.freeze([]), secondaryKeys: Object.freeze([]),
    secondaryMode: 'any', constant: false, recursive: true, caseSensitive: false, matchWholeWords: false, probability: 100,
    group: '', priority: 0, required: false, role: 'system', placement: Object.freeze({ type: 'prefix' }), cooldown: 0, duration: 0, content: '' });

/** Stable per-entry draw: omitting a sibling entry does not change this entry's probability. */
export function seededValue(seed, key) {
    let hash = 2166136261;
    for (const char of `${seed}:${key}`) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
    return (hash >>> 0) / 4294967296;
}

const order = (a, b) => b.priority - a.priority || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

// Task-local scan inputs cannot be supplied by a JSON book or persisted in a bundle.
const writingScan = Symbol('writingScan');
export function withWritingScan(book, scan) {
    return book.data.tavern === true ? { ...book, [writingScan]: scan } : book;
}

export const CARD_MATCH_FIELDS = Object.freeze({
    matchCharacterDescription: 'description', matchCharacterPersonality: 'personality', matchScenario: 'scenario',
});
const triggers = ['normal', 'continue', 'regenerate', 'quiet'];

function checkTavern(entry, maxRecursion, compile) {
    const check = (valid, field) => {
        if (!valid) throw new ProtocolError('invalid-worldbook', '请检查世界书条目设置，关闭冲突的递归条件或简化关键词。', 422, { fields: ['worldbook.entry.' + field] });
    };
    for (const field of ['groupOverride', 'useGroupScoring', 'preventRecursion', 'excludeRecursion', ...Object.keys(CARD_MATCH_FIELDS)]) {
        check(entry[field] === undefined || typeof entry[field] === 'boolean', field);
    }
    const filter = entry.characterFilter;
    if (filter !== undefined) {
        check(filter && Object.keys(filter).every(key => ['names', 'isExclude'].includes(key))
            && typeof filter.isExclude === 'boolean' && Array.isArray(filter.names) && filter.names.length > 0 && filter.names.length <= 256
            && filter.names.every(name => typeof name === 'string' && name.trim() && name.length <= 256
                && !/[\\/\x00-\x1f]/u.test(name) && !/\.png$/i.test(name) && !['.', '..'].includes(name)), 'characterFilter');
    }
    if (entry.triggers !== undefined) {
        check(Array.isArray(entry.triggers) && entry.triggers.length <= triggers.length
            && entry.triggers.every(value => triggers.includes(value)) && new Set(entry.triggers).size === entry.triggers.length, 'triggers');
    }
    for (const field of ['delay', 'scanDepth', 'delayUntilRecursion']) {
        check(entry[field] === undefined || Number.isSafeInteger(entry[field]) && entry[field] >= 0, field);
    }
    check(!entry.delayUntilRecursion || (entry.recursive && maxRecursion && !entry.excludeRecursion), 'delayUntilRecursion');
    check(typeof entry.group === 'string' && entry.group.length <= 256, 'group');
    const groups = entry.group ? entry.group.split(',').map(name => name.trim()) : [];
    check(groups.length <= 32 && groups.every(Boolean) && new Set(groups).size === groups.length, 'group');
    check(entry.groupWeight === undefined || Number.isInteger(entry.groupWeight) && entry.groupWeight >= 1 && entry.groupWeight <= 10000, 'groupWeight');
    check(entry.keys.length + entry.secondaryKeys.length <= 256, 'keys');
    for (const key of [...entry.keys, ...entry.secondaryKeys]) {
        check(key.length <= 1024 && key.trim() === key && !key.includes('{{'), 'keys');
        compile(key);
    }
    return groups;
}

function matchEntry(entry, text, compiler, score) {
    if (!score && (entry.constant || entry.active)) return 0;
    const normalize = value => entry.caseSensitive ? value : value.toLocaleLowerCase('en-US');
    let haystack;
    const match = key => {
        const regex = compiler?.(key, text.length);
        if (regex) return regex(text);
        haystack ??= normalize(text);
        const needle = normalize(key);
        if (!entry.matchWholeWords || /\s/.test(needle)) return haystack.includes(needle);
        const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|\\W)${escaped}(?:$|\\W)`).test(haystack);
    };
    const { keys, secondaryKeys, secondaryMode } = entry;
    const primary = score ? keys.filter(match).length : Number(keys.some(match));
    if (!primary && !entry.constant && !entry.active) return -1;
    const all = secondaryMode === 'all' || secondaryMode === 'notAll';
    if (!secondaryKeys.length) return primary;
    const secondary = score ? secondaryKeys.filter(match).length : 0;
    const positive = score ? (all ? secondary === secondaryKeys.length : secondary > 0)
        : (all ? secondaryKeys.every(match) : secondaryKeys.some(match));
    const negative = secondaryMode === 'none' || secondaryMode === 'notAll';
    if (!entry.constant && !entry.active && positive === negative) return -1;
    return primary + (keys.length && !negative && positive ? secondary : 0);
}

// Tavern resolves sticky entries, scoring, order overrides and then weight, before probability.
function groupWinner(name, group, scores, seed) {
    const sticky = group.find(entry => entry.active);
    if (sticky) return sticky;
    const best = group.reduce((max, entry) => Math.max(max, scores.get(entry)), 0);
    const eligible = group.filter(entry => !entry.useGroupScoring || scores.get(entry) === best);
    const override = eligible.find(entry => entry.groupOverride);
    if (override) return override;
    let roll = seededValue(seed, name) * eligible.reduce((sum, entry) => sum + (entry.groupWeight ?? 100), 0);
    return eligible.find(entry => (roll -= entry.groupWeight ?? 100) < 0);
}

export function selectWorldInfo(worldbooks, { history = [], seed = 0, turnIndex = 0, state = {} } = {}) {
    if (!Number.isSafeInteger(turnIndex) || turnIndex < 0) throw new ProtocolError('invalid-worldbook', 'turnIndex must be nonnegative');
    const candidates = [];
    const ids = new Set();
    const tavern = new Map();
    const scored = new Set();
    const levels = new Set();
    const compile = keywordCompiler();
    const scans = new Map();
    for (const book of worldbooks) {
        const data = { ...WORLD_INFO_DEFAULTS, ...book.data };
        const scan = book[writingScan];
        if (!Number.isSafeInteger(data.scanDepth) || data.scanDepth < 0 || !Number.isSafeInteger(data.maxRecursion) || data.maxRecursion < 0 || data.maxRecursion > 32) {
            throw new ProtocolError('invalid-worldbook', 'Invalid scanDepth or maxRecursion (0..32)');
        }
        for (const raw of data.entries) {
            const entry = { ...WORLD_ENTRY_DEFAULTS, ...raw, key: `${book.id}:${raw.id}`, bookId: book.id, bookRevision: book.revision };
            if (!raw.id || ids.has(entry.key)) throw new ProtocolError('invalid-worldbook', 'Entries require unique IDs within each worldbook');
            ids.add(entry.key);
            if (!entry.enabled) continue;
            if (!Array.isArray(entry.keys) || !Array.isArray(entry.secondaryKeys) || [...entry.keys, ...entry.secondaryKeys].some(key => typeof key !== 'string' || !key.length)
                || !(['any', 'all', 'none'].includes(entry.secondaryMode) || data.tavern === true && entry.secondaryMode === 'notAll')
                || typeof entry.content !== 'string' || typeof entry.matchWholeWords !== 'boolean'
                || !Number.isFinite(entry.priority) || !Number.isFinite(entry.probability) || entry.probability < 0 || entry.probability > 100
                || ![entry.cooldown, entry.duration].every(value => Number.isSafeInteger(value) && value >= 0)) {
                throw new ProtocolError('invalid-worldbook', 'Invalid worldbook entry ' + entry.key);
            }
            let depth = data.scanDepth;
            if (data.tavern === true) {
                const names = checkTavern(entry, data.maxRecursion, compile);
                // Gate even constant and sticky entries before scoring or recursion.
                if (entry.triggers?.length && !entry.triggers.includes(scan?.trigger)) continue;
                const filter = entry.characterFilter;
                if (filter && (!scan?.filename || filter.names.includes(scan.filename) === filter.isExclude)) continue;
                if (turnIndex < (entry.delay ?? 0)) continue;
                if (entry.delayUntilRecursion) levels.add(entry.delayUntilRecursion);
                if (entry.useGroupScoring) for (const name of names) scored.add(name);
                depth = entry.scanDepth ?? depth;
                entry.scanDepth = depth;
                tavern.set(entry.key, names);
            }
            const previous = state[entry.key];
            // Resource edits invalidate old timing effects, just like other frozen dependencies.
            const timing = previous?.bookRevision === book.revision ? previous : undefined;
            const active = timing && turnIndex < timing.activeUntil;
            if (!active && timing && turnIndex < timing.nextEligibleTurn) continue;
            depth = Math.min(depth, history.length);
            if (!scans.has(depth)) scans.set(depth, depth === 0 ? '' : history.slice(-depth).join('\n'));
            let text = scans.get(depth);
            if (data.tavern === true && entry.scanDepth && scan?.card) {
                for (const [flag, field] of Object.entries(CARD_MATCH_FIELDS)) {
                    if (entry[flag] && scan.card[field]) text += '\n' + scan.card[field];
                }
            }
            candidates.push({ ...entry, active: Boolean(active), timing, previous, text, maxRecursion: data.maxRecursion });
        }
    }
    const selected = [];
    const groups = new Set();
    const picked = new Set();
    const maxRecursion = candidates.reduce((max, entry) => Math.max(max, entry.maxRecursion), 0);
    const delays = [...levels].sort((a, b) => a - b);
    let level = delays.shift() ?? 0;
    const buffer = [];
    candidates.sort(order);
    for (let round = 0; round <= maxRecursion; round++) {
        const grouped = new Map();
        const scores = new Map();
        const recursiveText = round ? '\n' + buffer.join('\n') : '';
        for (const entry of candidates) {
            if (picked.has(entry.key) || round > entry.maxRecursion || (round && !entry.recursive)) continue;
            const advanced = tavern.get(entry.key);
            if (advanced ? advanced.some(name => groups.has(name)) : groups.has(entry.group)) continue;
            if (advanced && !entry.active && (round && entry.excludeRecursion || entry.delayUntilRecursion && (!round || level < entry.delayUntilRecursion))) continue;
            const text = advanced && entry.scanDepth === 0 ? '' : entry.text + recursiveText;
            const score = matchEntry(entry, text, advanced ? compile : null, advanced?.some(name => scored.has(name)));
            if (score < 0) continue;
            scores.set(entry, score);
            for (const name of advanced ?? []) {
                if (!grouped.has(name)) grouped.set(name, []);
                grouped.get(name).push(entry);
            }
        }
        // Resolve overlapping groups independently. An entry must win in every group it belongs to.
        const winners = new Map();
        for (const [name, group] of grouped) winners.set(name, groupWinner(name, group, scores, seed + ':' + turnIndex + ':' + round));
        const previousLength = buffer.length;
        for (const entry of scores.keys()) {
            const advanced = tavern.get(entry.key);
            if (advanced ? advanced.some(name => groups.has(name) || winners.get(name) !== entry) : groups.has(entry.group)) continue;
            picked.add(entry.key);
            if (!entry.active && seededValue(`${seed}:${turnIndex}`, entry.key) * 100 >= entry.probability) continue;
            if (advanced && !entry.active && !Number.isSafeInteger(turnIndex + Math.max(1, entry.duration) + entry.cooldown)) {
                throw new ProtocolError('invalid-worldbook', '世界书计时超出范围，请缩短持续或冷却步数。', 422, { fields: ['worldbook.entry.cooldown'] });
            }
            if (advanced) for (const name of advanced) groups.add(name);
            else if (entry.group) groups.add(entry.group);
            selected.push({ ...entry, activationRound: round });
            if (!advanced || !entry.preventRecursion) buffer.push(entry.content);
        }
        // Delay levels are ordered phases, not absolute round numbers. Advance
        // to the next level only when a normal recursive scan has exhausted.
        if (buffer.length === previousLength) {
            if (!delays.length) break;
            level = delays.shift();
        }
    }
    return { entries: selected, effects: selected.filter(entry => !entry.active).map(entry => ({
        type: 'worldbook.activate', key: entry.key, entryId: entry.id, bookId: entry.bookId, bookRevision: entry.bookRevision,
        previous: entry.previous ? { ...entry.previous } : null,
        value: { bookRevision: entry.bookRevision, activatedTurn: turnIndex, activeUntil: turnIndex + Math.max(1, entry.duration),
            nextEligibleTurn: turnIndex + Math.max(1, entry.duration) + entry.cooldown },
    })) };
}
