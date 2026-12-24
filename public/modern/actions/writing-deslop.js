export const DESLOP_RULES_VERSION = 1;
export const MAX_STYLE_HINTS = 80;

const FILLER_CHAR = '？';
const ENDING_WINDOW_MIN_CHARS = 120;
const ENDING_WINDOW_MAX_CHARS = 220;
const ENDING_WINDOW_RATIO = 0.25;

export const DESLOP_CATEGORIES = Object.freeze({
    negation_flip: Object.freeze({
        id: 'negation_flip',
        label: '否定翻转聚集',
        minCount: 3,
        minDensityPer1k: 1.0,
    }),
    voice_calm_simile: Object.freeze({
        id: 'voice_calm_simile',
        label: '音量反差与平静比喻腔',
        minCount: 2,
        minDensityPer1k: 0,
    }),
    stock_reaction: Object.freeze({
        id: 'stock_reaction',
        label: '套式微反应成片聚集',
        minCount: 4,
        minDensityPer1k: 2.0,
    }),
    abstract_ending: Object.freeze({
        id: 'abstract_ending',
        label: '抽象总结与预告式收尾',
        minCount: 2,
        minDensityPer1k: 0,
        allowSingleAtEnding: true,
    }),
    cliche_dialectic: Object.freeze({
        id: 'cliche_dialectic',
        label: '高频套词与辩证过渡聚集',
        dialecticMinCount: 2,
        fillerMinCount: 6,
        fillerMinDensityPer1k: 8.0,
    }),
});

export const STYLE_REWRITE_QUESTIONS = Object.freeze({
    negation_flip: '这一处不用“不是……而是……”的否定翻转句式，直接写出眼前具体发生了什么或人物真实的动作与判断。',
    voice_calm_simile: '去掉“声音不大却……/平静得像……”的腔调比喻，改用具体措辞、停顿或对手反应来体现压迫感与克制。',
    stock_reaction: '把“指节泛白/眸光一闪/喉结滚动”这类泛用微反应，换成贴合该角色当下处境与习惯的独特动作或感官细节。',
    abstract_ending: '删去抽象总结或预告式旁白收尾，改落在一个具体的画面、未尽的动作或留白上结束本段。',
    cliche_dialectic: '压缩“仿佛/一丝/缓缓/换言之”这类虚饰与论文腔过渡词，保留核心动词和直白叙述，让句子更干脆。',
});

const quotePairs = { '“': '”', '「': '」', '『': '』', '"': '"' };

const NEGATION_FLIP_PATTERNS = [
    /(?:并不是|不是|并非|绝非|不再是)[^。！？!?\r\n]{1,28}?(?:而是|反而是|却成了|却是)[^。！？!?\r\n]{1,24}/g,
    /(?:^|[，,；;。！？!?\s])(是[^。！？!?\r\n，,；;]{1,18}[，,；;]?(?:而不是|不是)[^。！？!?\r\n]{1,18})/g,
];

const VOICE_CALM_SIMILE_PATTERNS = [
    /(?:声音|嗓音|话音|语声|语气|语调)(?:不大|很轻|不高|极轻|低得几乎听不见|平得没有起伏|轻得像[^，,。！？!?\r\n]{1,10})[，,、；;]?(?:却|但)[^。！？!?\r\n]{1,24}/g,
    /(?:语气|语调|声音|嗓音)(?:平静|冷静|淡然|平淡|轻描淡写)得(?:像|仿佛|宛如|好似|如同)(?:在)?(?:念|读|宣判|宣布|陈述|报出|说一件|谈论|讨论)[^。！？!?\r\n]{0,20}/g,
];

const STOCK_REACTION_PATTERNS = [
    /(?:指节(?:微微)?泛白|眸光一闪|眸色(?:一沉|微沉)|眸底闪过一丝|眼底(?:闪过|掠过)一丝|眼中闪过一丝|喉结(?:微微|上下)?滚动|喉结滚了滚|心口(?:像|仿佛|骤然)?被(?:什么)?(?:重重)?撞了一下|心脏猛地一缩|心头一震|下意识(?:地)?(?:攥紧|握紧|收紧|抿紧|后退了半步|屏住呼吸)|(?:微微|轻轻)抿(?:了抿)?唇|唇角(?:微微|轻轻)勾起(?:一抹)?|空气(?:仿佛|瞬间)凝固|呼吸(?:微微)?一滞|指尖(?:微微)?(?:发凉|颤抖))/g,
];

const ABSTRACT_ENDING_PATTERNS = [
    /(?:这一刻[，,]?(?:他|她|它|我|他们|她们|众人)?(?:终于)?明白[^。！？!?\r\n]{0,20}|命运的齿轮(?:悄然|开始|已经|缓缓)?(?:转动|咬合|启动)|(?:这一切|一切|真正的(?:考验|游戏|风暴|较量|战斗|危机|序幕)|故事)(?:都)?(?:才刚刚开始|刚刚拉开序幕|已经结束|都结束了|再也回不去了)|这一夜[，,]?注定[^。！？!?\r\n]{1,20}|(?:他|她|他们|没有人)(?:还)?不知道[，,]?(?:这|那)(?:只是|不过是)[^。！？!?\r\n]{1,20})/g,
];

const CLICHE_DIALECTIC_PATTERNS = [
    /(?:换言之|在?某种程度上|不可否认的是|毋庸置疑的是|值得注意的是|归根结底|与其说[^。！？!?\r\n]{1,20}不如说[^。！？!?\r\n]{1,20}|一方面[^。！？!?\r\n]{1,20}另一方面[^。！？!?\r\n]{1,20})/g,
];

const CLICHE_FILLER_PATTERNS = [
    /(?:空气凝固|不由得|仿佛|一丝|缓缓|微微|不禁)/g,
];

/** 移到完整字符边界，不切开表情、组合字符或 CRLF。 */
export function snapBoundary(text, offset, forward = false) {
    if (offset <= 0 || offset >= text.length) return Math.min(Math.max(offset, 0), text.length);
    if (text[offset - 1] === '\r' && text[offset] === '\n') {
        return forward ? offset + 1 : offset - 1;
    }
    if (typeof Intl.Segmenter === 'function') {
        const segment = new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(text).containing(offset);
        if (segment) {
            return forward && segment.index < offset ? segment.index + segment.segment.length : segment.index;
        }
    }
    const split = /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset]);
    return split ? offset + (forward ? 1 : -1) : offset;
}

function isSplitBoundary(text, offset) {
    if (offset <= 0 || offset >= text.length) return false;
    if (text[offset - 1] === '\r' && text[offset] === '\n') return true;
    if (/[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset])) return true;
    if (typeof Intl.Segmenter === 'function') {
        const segment = new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(text).containing(offset);
        if (segment && segment.index < offset) return true;
    }
    return false;
}

function maskIntervals(text, intervals) {
    if (!intervals.length) return text;
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [intervals[0].slice()];
    for (let i = 1; i < intervals.length; i++) {
        const [start, end] = intervals[i];
        const last = merged[merged.length - 1];
        if (start <= last[1]) {
            if (end > last[1]) last[1] = end;
        } else {
            merged.push([start, end]);
        }
    }

    let out = '';
    let cursor = 0;
    for (const [start, end] of merged) {
        if (start > cursor) out += text.slice(cursor, start);
        for (let i = start; i < end; i++) {
            const ch = text[i];
            out += (ch === '\r' || ch === '\n') ? ch : FILLER_CHAR;
        }
        cursor = end;
    }
    if (cursor < text.length) out += text.slice(cursor);
    return out;
}

/**
 * 在 UTF-16 坐标下把所有保留词（含重叠区间）并集替换为等长占位符 '？'，保留 \r 与 \n。
 * 保证 masked.length === text.length，所有偏移 1:1 映射回原文。
 */
export function maskAllowedLiterals(text, allowList) {
    if (typeof text !== 'string' || !text) return '';
    if (!Array.isArray(allowList) || !allowList.length) return text;

    const literals = [];
    const seen = new Set();
    for (const item of allowList) {
        if (typeof item !== 'string' || !item || seen.has(item)) continue;
        seen.add(item);
        literals.push(item);
    }
    if (!literals.length) return text;

    const intervals = [];
    for (const literal of literals) {
        let from = 0;
        while (from < text.length) {
            const idx = text.indexOf(literal, from);
            if (idx === -1) break;
            intervals.push([idx, idx + literal.length]);
            from = idx + 1;
        }
    }
    return maskIntervals(text, intervals);
}

/**
 * 将对话引号内的文本替换为等长占位符 '？'（保留 \r/\n），供仅扫叙述层的规则使用。
 */
export function maskQuotedDialogue(text) {
    if (typeof text !== 'string' || !text) return '';
    let close = '';
    let start = 0;
    let cursor = 0;
    let masked = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\n' || ch === '\r') {
            close = '';
        } else if (!close) {
            close = quotePairs[ch] || '';
            start = i;
        } else if (ch === close) {
            masked += text.slice(cursor, start) + FILLER_CHAR.repeat(i + 1 - start);
            cursor = i + 1;
            close = '';
        }
    }
    return masked + text.slice(cursor);
}

function paragraphIntervals(text) {
    const intervals = [];
    let start = -1;
    let end = 0;
    for (let i = 0; i <= text.length; i++) {
        if (i === text.length || text[i] === '\n' || text[i] === '\r') {
            if (start >= 0) intervals.push([start, end]);
            start = -1;
        } else if (!/\s/.test(text[i])) {
            if (start < 0) start = i;
            end = i + 1;
        }
    }
    return intervals;
}

/**
 * 找到包含 [start, end) 的非空段落边界，严格对齐字符/CRLF 边界。
 */
export function findParagraphBounds(text, start, end, intervals = paragraphIntervals(text)) {
    let low = 0;
    let high = intervals.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (intervals[mid][1] <= start) low = mid + 1;
        else high = mid;
    }
    const bounds = intervals[low];
    const overlaps = bounds && bounds[0] < end;
    const paragraphStart = snapBoundary(text, overlaps ? Math.min(start, bounds[0]) : start, false);
    const paragraphEnd = snapBoundary(text, overlaps ? Math.max(end, bounds[1]) : end, true);
    return { paragraphStart, paragraphEnd, paragraph: text.slice(paragraphStart, paragraphEnd) };
}

function collectPatternMatches(scannedText, patterns) {
    const raw = [];
    for (const pattern of patterns) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(scannedText)) !== null) {
            const full = match[0];
            if (!full) {
                pattern.lastIndex++;
                continue;
            }
            let start = match.index;
            let end = start + full.length;
            if (match[1] !== undefined) {
                const offset = full.indexOf(match[1]);
                if (offset >= 0) {
                    start += offset;
                    end = start + match[1].length;
                }
            }
            raw.push([start, end]);
        }
    }
    raw.sort((a, b) => a[0] - b[0] || (b[1] - b[0]) - (a[1] - a[0]));
    const deduped = [];
    let lastEnd = -1;
    for (const [start, end] of raw) {
        if (start < lastEnd) continue;
        deduped.push([start, end]);
        lastEnd = end;
    }
    return deduped;
}

function countNonWhitespace(text) {
    if (typeof text !== 'string' || !text) return 0;
    let count = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code !== 32 && code !== 9 && code !== 10 && code !== 13 && code !== 12288) {
            count++;
        }
    }
    return count;
}

function computeEndingWindowStart(text) {
    const trimmed = text.trimEnd();
    if (!trimmed.length) return 0;
    const trimmedEnd = trimmed.length;
    const byChars = Math.max(0, trimmedEnd - Math.min(
        ENDING_WINDOW_MAX_CHARS,
        Math.max(ENDING_WINDOW_MIN_CHARS, Math.floor(trimmedEnd * ENDING_WINDOW_RATIO)),
    ));
    let lastParaStart = trimmedEnd;
    while (lastParaStart > 0 && trimmed[lastParaStart - 1] !== '\n' && trimmed[lastParaStart - 1] !== '\r') {
        lastParaStart--;
    }
    return Math.min(byChars, lastParaStart);
}

function materializeHint(scene, intervals, { sceneIndex, category, start, end }) {
    start = snapBoundary(scene.text, start, false);
    end = snapBoundary(scene.text, end, true);
    const { paragraphStart, paragraphEnd, paragraph } = findParagraphBounds(scene.text, start, end, intervals);
    const meta = DESLOP_CATEGORIES[category];
    return {
        id: `${category}:${scene.id}:${start}:${end}`,
        sceneId: scene.id,
        sceneIndex,
        sceneTitle: scene.title || '',
        category,
        label: meta.label,
        start,
        end,
        quote: scene.text.slice(start, end),
        paragraphStart,
        paragraphEnd,
        paragraph,
        question: STYLE_REWRITE_QUESTIONS[category],
    };
}

/**
 * 纯本地确定性中文 AI 模板腔扫描。
 * 绝不跨场景拼接文本，绝不修改传入的 writing 对象。
 */
export function findStyleHints(writing, { rulesVersion = DESLOP_RULES_VERSION } = {}) {
    if (rulesVersion !== DESLOP_RULES_VERSION || !writing || !Array.isArray(writing.scenes)) {
        return [];
    }

    const scenes = writing.scenes;
    const allow = Array.isArray(writing.voice?.allow) ? writing.voice.allow : [];

    let totalChars = 0;
    const buckets = {
        negation_flip: [],
        voice_calm_simile: [],
        stock_reaction: [],
        abstract_ending: [],
        cliche_dialectic_a: [],
        cliche_dialectic_b: [],
    };

    for (let sceneIndex = 0; sceneIndex < scenes.length; sceneIndex++) {
        const scene = scenes[sceneIndex];
        const text = typeof scene?.text === 'string' ? scene.text : '';
        if (!text.trim()) continue;

        totalChars += countNonWhitespace(text);

        const allowMasked = maskAllowedLiterals(text, allow);
        const narrationMasked = maskQuotedDialogue(allowMasked);
        const endingStart = computeEndingWindowStart(text);

        for (const [start, end] of collectPatternMatches(narrationMasked, NEGATION_FLIP_PATTERNS)) {
            buckets.negation_flip.push({ sceneIndex, category: 'negation_flip', start, end });
        }
        for (const [start, end] of collectPatternMatches(narrationMasked, VOICE_CALM_SIMILE_PATTERNS)) {
            buckets.voice_calm_simile.push({ sceneIndex, category: 'voice_calm_simile', start, end });
        }
        for (const [start, end] of collectPatternMatches(narrationMasked, STOCK_REACTION_PATTERNS)) {
            buckets.stock_reaction.push({ sceneIndex, category: 'stock_reaction', start, end });
        }
        for (const [start, end] of collectPatternMatches(narrationMasked, ABSTRACT_ENDING_PATTERNS)) {
            buckets.abstract_ending.push({ sceneIndex, category: 'abstract_ending', start, end, inEndingWindow: end >= endingStart });
        }
        for (const [start, end] of collectPatternMatches(narrationMasked, CLICHE_DIALECTIC_PATTERNS)) {
            buckets.cliche_dialectic_a.push({ sceneIndex, category: 'cliche_dialectic', start, end });
        }
        for (const [start, end] of collectPatternMatches(narrationMasked, CLICHE_FILLER_PATTERNS)) {
            buckets.cliche_dialectic_b.push({ sceneIndex, category: 'cliche_dialectic', start, end });
        }
    }

    if (!totalChars) return [];
    const densityOf = count => (count * 1000) / totalChars;

    const accepted = [];

    if (buckets.negation_flip.length >= DESLOP_CATEGORIES.negation_flip.minCount
        && densityOf(buckets.negation_flip.length) >= DESLOP_CATEGORIES.negation_flip.minDensityPer1k) {
        accepted.push(...buckets.negation_flip);
    }

    if (buckets.voice_calm_simile.length >= DESLOP_CATEGORIES.voice_calm_simile.minCount) {
        accepted.push(...buckets.voice_calm_simile);
    }

    if (buckets.stock_reaction.length >= DESLOP_CATEGORIES.stock_reaction.minCount
        && densityOf(buckets.stock_reaction.length) >= DESLOP_CATEGORIES.stock_reaction.minDensityPer1k) {
        accepted.push(...buckets.stock_reaction);
    }

    if (buckets.abstract_ending.length >= DESLOP_CATEGORIES.abstract_ending.minCount || buckets.abstract_ending[0]?.inEndingWindow) {
        accepted.push(...buckets.abstract_ending);
    }

    const dialecticAccepted = [];
    if (buckets.cliche_dialectic_a.length >= DESLOP_CATEGORIES.cliche_dialectic.dialecticMinCount) {
        dialecticAccepted.push(...buckets.cliche_dialectic_a);
    }
    if (buckets.cliche_dialectic_b.length >= DESLOP_CATEGORIES.cliche_dialectic.fillerMinCount
        && densityOf(buckets.cliche_dialectic_b.length) >= DESLOP_CATEGORIES.cliche_dialectic.fillerMinDensityPer1k) {
        dialecticAccepted.push(...buckets.cliche_dialectic_b);
    }
    if (dialecticAccepted.length) {
        dialecticAccepted.sort((a, b) => a.sceneIndex - b.sceneIndex || a.start - b.start || (b.end - b.start) - (a.end - a.start));
        let prevScene = -1;
        let prevEnd = -1;
        for (const item of dialecticAccepted) {
            if (item.sceneIndex === prevScene && item.start < prevEnd) continue;
            accepted.push(item);
            prevScene = item.sceneIndex;
            prevEnd = item.end;
        }
    }

    accepted.sort((a, b) => a.sceneIndex - b.sceneIndex || a.start - b.start || a.end - b.end || a.category.localeCompare(b.category));
    const paragraphs = new Map();
    return accepted.slice(0, MAX_STYLE_HINTS).map(item => {
        const scene = scenes[item.sceneIndex];
        if (!paragraphs.has(scene)) paragraphs.set(scene, paragraphIntervals(scene.text));
        return materializeHint(scene, paragraphs.get(scene), item);
    });
}

function fastHash(text) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        h1 ^= code;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= code;
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return `${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
}

/**
 * 确定性缓存键：任何正文编辑、分支切换、修订号变更、保留词更新或规则版本变更均立即失效。
 */
export function deslopCacheKey(draft, { rulesVersion = DESLOP_RULES_VERSION } = {}) {
    const scenes = Array.isArray(draft?.writing?.scenes) ? draft.writing.scenes : [];
    const allow = Array.isArray(draft?.writing?.voice?.allow)
        ? draft.writing.voice.allow.filter(item => typeof item === 'string')
        : [];
    const sceneFingerprints = scenes.map(scene => {
        const text = typeof scene?.text === 'string' ? scene.text : '';
        return [scene?.id || '', text.length, fastHash(text)];
    });
    return JSON.stringify([
        draft?.id || '',
        draft?.writing?.timeline?.id || 'main',
        draft?.contentRevision ?? null,
        rulesVersion,
        allow,
        sceneFingerprints,
    ]);
}

/**
 * 在发起定点重写前与采纳结果前校验目标选区：确保版本、场景、偏移、切片与所在段落均无漂移。
 */
export function verifyRewriteTarget({
    scene,
    expectedSceneId,
    expectedRevision,
    actualRevision,
    expectedParagraph,
    range,
    expectedSlice,
}) {
    if (!scene || typeof scene.text !== 'string' || scene.id !== expectedSceneId) {
        return { ok: false, reason: '目标场景已切换或不存在，请重新定位后再试。' };
    }
    if (actualRevision !== expectedRevision) {
        return { ok: false, reason: '作品版本已更新，原选区定位已失效，请保存后重新定位。' };
    }
    if (!range || !Number.isInteger(range.start) || !Number.isInteger(range.end)
        || range.start < 0 || range.end <= range.start || range.end > scene.text.length) {
        return { ok: false, reason: '目标选区范围无效或已越界，请重新定位。' };
    }
    if (isSplitBoundary(scene.text, range.start) || isSplitBoundary(scene.text, range.end)) {
        return { ok: false, reason: '目标选区偏移落在组合字符或换行符内部，已中止重写。' };
    }
    if (scene.text.slice(range.start, range.end) !== expectedSlice) {
        return { ok: false, reason: '选区原文已发生变化，已中止重写以避免误改其他位置。' };
    }
    if (expectedParagraph !== undefined && expectedParagraph !== null) {
        const { paragraph } = findParagraphBounds(scene.text, range.start, range.end);
        if (paragraph !== expectedParagraph) {
            return { ok: false, reason: '目标所在段落已发生变化，已中止重写。' };
        }
    }
    return { ok: true };
}
