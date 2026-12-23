import { ProtocolError } from '../schemas/index.js';

function invalid(message = '请改用普通关键词或简化 /表达式/。仅支持字符、字符类、锚点、分支和单字符重复，禁止环视、反向引用和重复分组。') {
    throw new ProtocolError('invalid-worldbook', message, 422, { fields: ['worldbook.keys.regex'] });
}

// A small Thompson automaton. Only individual characters/classes and zero-width
// assertions reach JS RegExp. Never run a user expression in a backtracking engine.
// A shared budget also bounds work across books, scoring and recursive scans.
export function keywordCompiler() {
    let remaining = 8_000_000;
    let scanBudget = 256 * 1024 * 1024;
    const cache = new Map();
    return (key, length = 0) => {
        scanBudget -= length;
        if (scanBudget < 0) throw new ProtocolError('invalid-worldbook', '关键词扫描量超限，请减少关键词、扫描深度或递归层数。', 422, { fields: ['worldbook.keys'] });
        if (!key.startsWith('/') || key.lastIndexOf('/') === 0) return null;
        if (cache.has(key)) return cache.get(key);
        if (key.length > 256 || cache.size >= 256) invalid('每次最多使用 256 个不同的正则关键词，每个最长 256 个字符，请删减后重试。');
        const end = key.lastIndexOf('/');
        const flags = key.slice(end + 1);
        if (!/^[gimsuy]*$/.test(flags) || new Set(flags).size !== flags.length || end < 2) invalid();
        const source = key.slice(1, end);
        const unicode = flags.includes('u');
        const sticky = flags.includes('y');
        const atomFlags = flags.replace(/[gy]/g, '') + 'y';
        let offset = 0;
        let size = 0;
        const node = options => {
            if (++size > 256) invalid();
            return options;
        };
        const take = token => {
            if (!source.startsWith(token, offset)) return false;
            offset += token.length;
            return true;
        };
        function expression(depth) {
            if (depth > 12) invalid();
            const branches = [];
            do {
                const parts = [];
                while (offset < source.length && !')|'.includes(source[offset])) {
                    if (take('(')) {
                        take('?:');
                        const group = expression(depth + 1);
                        if (!take(')')) invalid();
                        const optional = take('?');
                        parts.push(next => optional ? node({ split: [group(next), next] }) : group(next));
                        continue;
                    }
                    const rest = source.slice(offset);
                    // Disjoint token starts. A class cannot consume an unescaped closing bracket.
                    const token = /^(?:\[(?:\\.|[^\]\\])*\]|\\(?:[bBdDsSwWfnrtv./\\^$*+?()[\]{}|-]|x[\da-fA-F]{2}|u[\da-fA-F]{4}))/.exec(rest)?.[0]
                        ?? (unicode ? String.fromCodePoint(rest.codePointAt(0)) : rest[0]);
                    if (['[', '\\', '/', '*', '+', '?', '{', '}', ']'].includes(token)) invalid();
                    offset += token.length;
                    let test;
                    try { test = new RegExp(token, atomFlags); } catch { invalid(); }
                    const assertion = ['^', '$', '\\b', '\\B'].includes(token);
                    const repeat = /^([+*?]|\{(\d{1,2})(,(\d{0,2}))?\})/.exec(source.slice(offset));
                    if (repeat && assertion) invalid();
                    offset += repeat?.[0].length ?? 0;
                    const min = !repeat || repeat[1] === '+' ? 1 : Number(repeat[2] ?? 0);
                    const max = !repeat ? 1 : repeat[1] === '?' ? 1 : repeat[2] && !repeat[3] ? min : Number(repeat[4] || Infinity);
                    if (max < min || min > 64 || (max !== Infinity && max > 64)) invalid();
                    parts.push(next => {
                        if (max === Infinity) {
                            const loop = node({ split: [next] });
                            loop.split.push(node({ test, next: loop }));
                            next = loop;
                        } else {
                            for (let i = min; i < max; i++) next = node({ split: [next, node({ test, next })] });
                        }
                        for (let i = 0; i < min; i++) next = node({ test, assertion, next });
                        return next;
                    });
                }
                if (!parts.length) invalid();
                branches.push(next => parts.reduceRight((tail, part) => part(tail), next));
            } while (take('|'));
            return branches.length === 1 ? branches[0] : next => node({ split: branches.map(branch => branch(next)) });
        }
        const done = {};
        const start = expression(0)(done);
        if (offset !== source.length) invalid();
        const match = text => {
            let current = new Set(), next = new Set();
            for (let i = 0; i <= text.length; i += unicode && text.codePointAt(i) > 65535 ? 2 : 1) {
                if (!sticky || !i) current.add(start);
                if (!current.size) return false;
                for (const state of current) {
                    if (--remaining < 0) invalid('正则匹配计算量超限，请简化表达式或缩短扫描文本。');
                    if (state === done) return true;
                    if (state.split) {
                        for (const branch of state.split) current.add(branch);
                    } else {
                        state.test.lastIndex = i;
                        if (state.test.test(text)) (state.assertion ? current : next).add(state.next);
                    }
                }
                current.clear();
                [current, next] = [next, current];
            }
            return false;
        };
        cache.set(key, match);
        return match;
    };
}
