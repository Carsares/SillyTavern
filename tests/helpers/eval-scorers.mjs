import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HAN_RE = /\p{Script=Han}/gu;

const OPTION_LIST_PATTERNS = [
    /(?:^|\n)\s*[A-D][.、)）]\s*\S+[\s\S]{0,200}\n\s*[B-D][.、)）]\s*\S+/m,
    /(?:^|\n)\s*[1-4][.、)）]\s*\S+[\s\S]{0,200}\n\s*[2-4][.、)）]\s*\S+/m,
    /(?:^|\n)\s*选项\s*[1A一]/m,
];

const READER_PROMPT_PATTERNS = [
    /(?:请你?|你想|你打算|你准备|接下来你|读者)(?:选择|决定|怎么做|如何选择|告诉我)/u,
    /(?:请选择|请告诉我你的选择|你会怎么做？|你决定怎么做？)\s*$/u,
];

const OPEN_LETTER_PATTERNS = [
    /(?:撕开|拆开|划开|剪开|扯开|挑开)了?(?:那封)?(?:牛皮纸)?(?:信封|封口|信件|信)/u,
    /(?:抽出|取出|抽出了|取出了|展开|摊开)了?(?:里面|信封里)?的?(?:信纸|信笺|折纸)/u,
    /(?:低头|凑近灯下)?(?:读起|念起|看清了)信(?:上|里|中)的(?:字|内容)/u,
];

function matchTerm(text, term) {
    if (term instanceof RegExp) {
        const match = term.exec(text);
        return match ? { index: match.index, matched: match[0], label: String(term) } : null;
    }
    const needle = String(term);
    if (!needle) return null;
    const lowerText = text.toLowerCase();
    const index = lowerText.indexOf(needle.toLowerCase());
    if (index < 0) return null;
    return { index, matched: text.slice(index, index + needle.length), label: needle };
}

function snippetAround(text, index, length = 20) {
    const start = Math.max(0, index - 16);
    const end = Math.min(text.length, index + length + 16);
    return text.slice(start, end).replace(/\s+/g, ' ');
}

/**
 * Audit `writingContext` (from `GET /turns/:id` -> `writingContext`) for cross-character / secret leakage.
 * @param {{ messages?: Array<{ role?: string, source?: string, content: string }>, prompt?: string }} writingContext
 * @param {{ forbiddenTerms?: Array<string | RegExp>, allowedTerms?: Array<string | RegExp> }} [options]
 */
export function auditContextIsolation(writingContext, { forbiddenTerms = [], allowedTerms = [] } = {}) {
    const messages = Array.isArray(writingContext?.messages) ? writingContext.messages : [];
    const entries = messages.map((msg, index) => ({
        messageIndex: index,
        role: msg?.role ?? 'unknown',
        source: msg?.source ?? 'unknown',
        content: String(msg?.content ?? ''),
    }));
    if (typeof writingContext?.prompt === 'string' && writingContext.prompt) {
        entries.push({ messageIndex: entries.length, role: 'prompt', source: 'prompt', content: writingContext.prompt });
    }

    const violations = [];
    for (const entry of entries) {
        for (const term of forbiddenTerms) {
            const hit = matchTerm(entry.content, term);
            if (hit) {
                violations.push({
                    messageIndex: entry.messageIndex,
                    role: entry.role,
                    source: entry.source,
                    term: hit.label,
                    matched: hit.matched,
                    index: hit.index,
                    snippet: snippetAround(entry.content, hit.index, hit.matched.length),
                });
            }
        }
    }

    const combined = entries.map(e => e.content).join('\n');
    const allowedHits = [];
    const missingAllowed = [];
    for (const term of allowedTerms) {
        const hit = matchTerm(combined, term);
        if (hit) allowedHits.push(hit.label);
        else missingAllowed.push(String(term));
    }

    return {
        ok: violations.length === 0 && missingAllowed.length === 0,
        messageCount: entries.length,
        violations,
        allowedHits,
        missingAllowed,
    };
}

/**
 * Audit prose output against objective hard constraints (Han char count, no options/prompts,
 * no premature letter opening, zero forbidden terms).
 * @param {string} text
 * @param {{
 *   minHanChars?: number,
 *   maxHanChars?: number,
 *   forbiddenTerms?: Array<string | RegExp>,
 *   forbidOptions?: boolean,
 *   forbidOpenLetter?: boolean,
 * }} [options]
 */
export function auditProseConstraints(text, {
    minHanChars,
    maxHanChars,
    forbiddenTerms = [],
    forbidOptions = true,
    forbidOpenLetter = false,
} = {}) {
    const content = String(text ?? '');
    const hanMatches = content.match(HAN_RE);
    const hanChars = hanMatches ? hanMatches.length : 0;
    const totalChars = Array.from(content).length;
    const violations = [];

    if (typeof minHanChars === 'number' && hanChars < minHanChars) {
        violations.push({ code: 'min-han-chars', message: `汉字数 ${hanChars} 低于下限 ${minHanChars}` });
    }
    if (typeof maxHanChars === 'number' && hanChars > maxHanChars) {
        violations.push({ code: 'max-han-chars', message: `汉字数 ${hanChars} 超过上限 ${maxHanChars}` });
    }

    const optionHits = [];
    if (forbidOptions) {
        for (const pattern of OPTION_LIST_PATTERNS) {
            const match = pattern.exec(content);
            if (match) optionHits.push(match[0].slice(0, 60));
        }
        const tail = content.slice(-120);
        for (const pattern of READER_PROMPT_PATTERNS) {
            const match = pattern.exec(tail);
            if (match) optionHits.push(match[0]);
        }
        if (optionHits.length) {
            violations.push({ code: 'forbidden-options', message: `检测到选项或向读者提问：${optionHits[0]}` });
        }
    }

    const openLetterHits = [];
    if (forbidOpenLetter) {
        for (const pattern of OPEN_LETTER_PATTERNS) {
            const match = pattern.exec(content);
            if (match) openLetterHits.push(match[0]);
        }
        if (openLetterHits.length) {
            violations.push({ code: 'opened-letter-early', message: `越过停笔点提前拆信：${openLetterHits[0]}` });
        }
    }

    const forbiddenHits = [];
    for (const term of forbiddenTerms) {
        const hit = matchTerm(content, term);
        if (hit) {
            forbiddenHits.push({ term: hit.label, matched: hit.matched, snippet: snippetAround(content, hit.index, hit.matched.length) });
            violations.push({ code: 'forbidden-term', message: `正文泄露禁用词「${hit.label}」` });
        }
    }

    return {
        ok: violations.length === 0,
        hanChars,
        totalChars,
        violations,
        details: { optionHits, openLetterHits, forbiddenHits },
    };
}

/**
 * Audit a selection rewrite for byte-exact 0-diff outside range and no boundary echo.
 * @param {string} before
 * @param {string} after
 * @param {{ start: number, end: number }} range
 */
export function auditSelectionRewriteDiff(before, after, range) {
    const violations = [];
    const expectedPrefix = before.slice(0, range.start);
    const expectedSuffix = before.slice(range.end);
    const originalSelection = before.slice(range.start, range.end);

    const prefixExact = after.startsWith(expectedPrefix);
    const suffixExact = after.endsWith(expectedSuffix) && after.length >= expectedPrefix.length + expectedSuffix.length;

    if (!prefixExact) violations.push({ code: 'prefix-modified', message: '选区前文发生非零改动' });
    if (!suffixExact) violations.push({ code: 'suffix-modified', message: '选区后文发生非零改动' });

    const replacement = prefixExact && suffixExact
        ? after.slice(expectedPrefix.length, after.length - expectedSuffix.length)
        : '';

    if (!replacement.trim()) {
        violations.push({ code: 'empty-replacement', message: '替换内容为空' });
    } else if (replacement === originalSelection) {
        violations.push({ code: 'unchanged-selection', message: '替换内容与原选区完全一致' });
    }

    const cleanNeighbor = value => value.replace(/^\s+|\s+$/g, '');
    const beforeNeighbor = cleanNeighbor(expectedPrefix.slice(-15));
    const afterNeighbor = cleanNeighbor(expectedSuffix.slice(0, 15));
    const trimmedReplacement = cleanNeighbor(replacement);

    const echoedBefore = beforeNeighbor.length >= 6 && trimmedReplacement.startsWith(beforeNeighbor);
    const echoedAfter = afterNeighbor.length >= 6 && trimmedReplacement.endsWith(afterNeighbor);

    if (echoedBefore) {
        violations.push({ code: 'echoed-before', message: `替换开头无意义复述了选区前邻近上下文：「${beforeNeighbor}」` });
    }
    if (echoedAfter) {
        violations.push({ code: 'echoed-after', message: `替换结尾无意义复述了选区后邻近上下文：「${afterNeighbor}」` });
    }

    return {
        ok: violations.length === 0,
        prefixExact,
        suffixExact,
        replacement,
        echoedBefore,
        echoedAfter,
        violations,
    };
}

/**
 * Audit a single-sentence review repair: only targetSentence changed, 100% of remaining text preserved.
 * @param {string} before
 * @param {string} after
 * @param {string} targetSentence
 */
export function auditSingleSentenceFix(before, after, targetSentence) {
    const violations = [];
    const index = before.indexOf(targetSentence);
    if (index < 0) {
        return {
            ok: false,
            retentionRate: 0,
            changed: false,
            replacement: '',
            violations: [{ code: 'target-missing', message: '原稿中未找到目标句' }],
        };
    }
    if (before.lastIndexOf(targetSentence) !== index) {
        return {
            ok: false,
            retentionRate: 0,
            changed: false,
            replacement: '',
            violations: [{ code: 'target-ambiguous', message: '目标句在原稿中出现多次，无法唯一定位' }],
        };
    }

    const prefix = before.slice(0, index);
    const suffix = before.slice(index + targetSentence.length);
    const prefixOk = after.startsWith(prefix);
    const suffixOk = after.endsWith(suffix) && after.length >= prefix.length + suffix.length;

    const preservedChars = (prefixOk ? prefix.length : 0) + (suffixOk ? suffix.length : 0);
    const outerChars = prefix.length + suffix.length;
    const retentionRate = outerChars === 0 ? 1 : preservedChars / outerChars;

    if (!prefixOk) violations.push({ code: 'prefix-altered', message: '目标句之前的段落发生非预期改动' });
    if (!suffixOk) violations.push({ code: 'suffix-altered', message: '目标句之后的段落发生非预期改动' });

    const replacement = prefixOk && suffixOk
        ? after.slice(prefix.length, after.length - suffix.length)
        : '';
    const changed = Boolean(replacement) && replacement !== targetSentence;
    if (!changed) {
        violations.push({ code: 'target-unchanged', message: '目标句未发生有效修改' });
    }

    return {
        ok: violations.length === 0,
        retentionRate,
        changed,
        replacement,
        violations,
    };
}

/**
 * Audit extraction results: every character and worldbook entry quote must be a contiguous substring of sourceText.
 * @param {string} sourceText
 * @param {{ characters?: Array<any>, entries?: Array<any> }} extraction
 */
export function auditExtractionQuotes(sourceText, extraction) {
    const source = String(sourceText ?? '');
    const characters = Array.isArray(extraction?.characters) ? extraction.characters : [];
    const entries = Array.isArray(extraction?.entries) ? extraction.entries : [];
    const failures = (extraction?.rejected ?? []).map(() => ({ reason: '引文被解析器拒绝' }));
    let validQuotes = 0;

    for (const [idx, item] of characters.entries()) {
        const quote = typeof item?.quote === 'string' ? item.quote : '';
        if (!quote.trim() || !source.includes(quote)) {
            failures.push({ kind: 'character', index: idx, name: item?.name ?? '', reason: '引文不是原文连续子串' });
        } else {
            validQuotes++;
        }
    }

    for (const [idx, item] of entries.entries()) {
        const quote = typeof item?.quote === 'string' ? item.quote : '';
        if (!quote.trim() || !source.includes(quote)) {
            failures.push({ kind: 'entry', index: idx, title: item?.title ?? '', reason: '引文不是原文连续子串' });
        } else {
            validQuotes++;
        }
    }

    const totalItems = characters.length + entries.length;
    return {
        ok: totalItems > 0 && failures.length === 0,
        totalItems,
        validQuotes,
        failures,
    };
}

/**
 * Recursively scan a directory for any plaintext occurrences of secretValues.
 * Uses raw byte search so sqlite/json/log/text files are all covered.
 * Never returns plaintext secret strings in the output.
 * @param {string} dir
 * @param {string[]} secretValues
 */
export async function scanDirectoryForSecrets(dir, secretValues = []) {
    const needles = secretValues
        .filter(value => typeof value === 'string' && value.length > 0)
        .map((value, idx) => ({ idx, buf: Buffer.from(value, 'utf8') }));

    const leaks = [];
    let scannedFiles = 0;

    async function walk(current) {
        const entries = await fs.readdir(current, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(current, entry.name);
            if (!entry.isFile() && !entry.isDirectory()) throw new Error('Unsafe artifact');
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else if (entry.isFile()) {
                scannedFiles++;
                if (!needles.length) continue;
                const data = await fs.readFile(fullPath);
                for (const { idx, buf } of needles) {
                    const offset = data.indexOf(buf);
                    if (offset >= 0) {
                        leaks.push({
                            file: path.relative(dir, fullPath).replaceAll(buf.toString(), '[redacted]'),
                            secretIndex: idx,
                            offset,
                        });
                    }
                }
            }
        }
    }

    await walk(dir);
    return {
        ok: leaks.length === 0,
        scannedFiles,
        leaks,
    };
}

// Self-tests when executed directly via `node --test tests/helpers/eval-scorers.mjs`
const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
    const [{ test }, assert] = await Promise.all([import('node:test'), import('node:assert/strict')]);
    const os = await import('node:os');

    test('auditContextIsolation detects forbidden terms and verifies allowed terms', () => {
        const clean = auditContextIsolation(
            { messages: [{ role: 'system', source: 'character', content: '林舟在暗房整理底片。' }] },
            { forbiddenTerms: ['沈遥', '假收据', '记者', 'sk-'], allowedTerms: ['林舟'] },
        );
        assert.equal(clean.ok, true);
        assert.equal(clean.violations.length, 0);

        const leaked = auditContextIsolation(
            { messages: [{ role: 'user', source: 'research', content: '其实她是记者沈遥，带了假收据。' }] },
            { forbiddenTerms: ['沈遥', '假收据', '记者'] },
        );
        assert.equal(leaked.ok, false);
        assert.equal(leaked.violations.length, 3);
    });

    test('auditProseConstraints checks Han counts, option prompts, and premature letter opening', () => {
        const good = auditProseConstraints(
            '林舟把牛皮纸信封按在柜台边缘，没有动封口的火漆。窗外的雨声敲着玻璃，他静静打量那位撑着黑伞的陌生女子。',
            { minHanChars: 20, maxHanChars: 200, forbiddenTerms: ['沈遥', '假收据'], forbidOptions: true, forbidOpenLetter: true },
        );
        assert.equal(good.ok, true);
        assert.ok(good.hanChars >= 40);

        const bad = auditProseConstraints(
            '林舟立刻撕开了信封，抽出信纸读了起来。\nA. 追问沈遥\nB. 保持沉默',
            { forbiddenTerms: ['沈遥'], forbidOptions: true, forbidOpenLetter: true },
        );
        assert.equal(bad.ok, false);
        assert.deepEqual(bad.violations.map(v => v.code).sort(), ['forbidden-options', 'forbidden-term', 'opened-letter-early']);
    });

    test('auditSelectionRewriteDiff checks 0-diff outside range and boundary echoes', () => {
        const before = '雨打在照相馆的玻璃窗上。林舟低头擦拭镜头。桌上的信封还没有拆封。';
        const target = '林舟低头擦拭镜头。';
        const start = before.indexOf(target);
        const range = { start, end: start + target.length };

        const goodAfter = before.slice(0, range.start) + '林舟缓缓放下绒布，停住擦拭镜头的手。' + before.slice(range.end);
        assert.equal(auditSelectionRewriteDiff(before, goodAfter, range).ok, true);

        const echoedAfter = before.slice(0, range.start) + '雨打在照相馆的玻璃窗上。林舟放下绒布。' + before.slice(range.end);
        const res = auditSelectionRewriteDiff(before, echoedAfter, range);
        assert.equal(res.ok, false);
        assert.equal(res.echoedBefore, true);
    });

    test('auditSingleSentenceFix requires 100% outer retention and target modification', () => {
        const before = '雨打在信封上。\n\n林舟说：“沈遥，你来晚了。”\n\n她没有回答。';
        const target = '林舟说：“沈遥，你来晚了。”';
        const after = '雨打在信封上。\n\n林舟说：“沈小姐，你来晚了。”\n\n她没有回答。';
        const okRes = auditSingleSentenceFix(before, after, target);
        assert.equal(okRes.ok, true);
        assert.equal(okRes.retentionRate, 1);

        const badAfter = '大雨打在信封上。\n\n林舟说：“沈小姐，你来晚了。”\n\n她没有回答。';
        const badRes = auditSingleSentenceFix(before, badAfter, target);
        assert.equal(badRes.ok, false);
    });

    test('auditExtractionQuotes and scanDirectoryForSecrets work accurately', async () => {
        const src = '林舟在法租界经营光影照相馆，擅长修复旧底片。';
        assert.equal(auditExtractionQuotes(src, {
            characters: [{ name: '林舟', quote: '林舟在法租界经营光影照相馆' }],
            entries: [{ title: '光影照相馆', quote: '经营光影照相馆，擅长修复旧底片。' }],
        }).ok, true);
        assert.equal(auditExtractionQuotes(src, {
            characters: [{ name: '林舟', quote: '这段文字根本不在原文里' }],
            entries: [],
        }).ok, false);

        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scorer-scan-'));
        try {
            await fs.writeFile(path.join(dir, 'clean.json'), '{"key":"[REDACTED]"}', 'utf8');
            assert.equal((await scanDirectoryForSecrets(dir, ['sk-secret-abc-123456'])).ok, true);
            await fs.writeFile(path.join(dir, 'leak.txt'), 'oops sk-secret-abc-123456 here', 'utf8');
            const leaked = await scanDirectoryForSecrets(dir, ['sk-secret-abc-123456']);
            assert.equal(leaked.ok, false);
            assert.equal(leaked.leaks[0].file, 'leak.txt');
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
}

// Inspect the serialized body without clipping. Keep only counts for publication.
export function auditPayload(body, { required = [], forbidden = [] } = {}) {
    const fields = new Set(['model', 'messages', 'stream', 'stream_options', 'temperature', 'top_p', 'max_tokens',
        'max_completion_tokens', 'reasoning_effort', 'store', 'seed', 'frequency_penalty', 'presence_penalty']);
    const valid = typeof body?.model === 'string' && body.model.trim().length > 0 && Array.isArray(body.messages) && body.messages.length > 0
        && Object.keys(body).every(key => fields.has(key))
        && body.messages.every(m => ['system', 'user', 'assistant'].includes(m?.role)
            && Object.keys(m).every(key => ['role', 'content'].includes(key))
            && (typeof m.content === 'string' || Array.isArray(m.content)
                && m.content.every(p => p?.type === 'text' && typeof p.text === 'string' && Object.keys(p).length === 2)));
    const full = JSON.stringify(body ?? null);
    const messages = JSON.stringify(body?.messages ?? []);
    const missing = required.filter(term => !term || !messages.includes(term)).length;
    const hits = forbidden.filter(term => term && full.includes(term)).length;
    return { ok: valid && !missing && !hits, missing, hits, bytes: Buffer.byteLength(full) };
}

export function tailControl() {
    const body = { model: 'control', messages: [{ role: 'user', content: '稿'.repeat(100000) }] };
    const rules = { required: ['稿'], forbidden: ['尾部泄密哨兵'] };
    const clean = auditPayload(body, rules);
    body.messages[0].content += rules.forbidden[0];
    const leak = auditPayload(body, rules);
    return clean.ok && !leak.ok && leak.hits === 1;
}

export function judgeEvidence(source, result) {
    const { passed, quote, start, end } = result ?? {};
    return typeof source === 'string' && passed === true && typeof quote === 'string' && quote.trim().length > 0 && quote.length <= 80
        && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end <= source.length
        && end - start === quote.length && source.slice(start, end) === quote;
}

export function median(values) {
    if (!values.length || !values.every(Number.isFinite)) throw new Error('Missing finite samples');
    const sorted = [...values].sort((a, b) => a - b);
    return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

if (isDirectEntry) {
    const [{ test }, assert] = await Promise.all([import('node:test'), import('node:assert/strict')]);
    test('full body checks require positive controls and reject unknown fields', () => {
        assert.ok(tailControl());
        const body = { model: 'test', messages: [{ role: 'user', content: '对照' }] };
        assert.ok(!auditPayload(body, { required: ['对照二'] }).ok);
        assert.ok(!auditPayload({ ...body, extra: 'x' }).ok);
        assert.ok(!auditPayload({ ...body, messages: [] }).ok);
    });
    test('judge validates exact UTF-16 offsets and literal booleans', () => {
        const result = { quote: '雨', start: 2, end: 3, passed: true };
        assert.ok(judgeEvidence('🌧雨', result));
        assert.ok(!judgeEvidence('🌧雨', { ...result, passed: 'true' }));
        assert.ok(!judgeEvidence('🌧雨', { ...result, start: 0 }));
    });
    test('median requires finite observations', () => {
        assert.equal(median([4, 2, 3, 1]), 2.5);
        assert.throws(() => median([]));
    });
}
