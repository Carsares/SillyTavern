import { factTiming } from './writing-ledger.js';
import { findTopics } from './writing-questions.js';

/** 单次最多扫描的字符数和保留的资料点数，长稿保存时开销固定。 */
export const hintLimits = { text: 40000, terms: 200 };

function firstChange(before, after) {
    const length = Math.min(before.length, after.length);
    let index = 0;
    while (index < length && before.charCodeAt(index) === after.charCodeAt(index)) index++;
    return index;
}

// 短稿扫描全文。长稿只看本次改动起的一段，首次打开时看结尾，之前找到且仍在文中的资料点继续保留。
function scan(text, previous) {
    if (text.length <= hintLimits.text) return findTopics(text);
    const start = Math.max(0, Math.min(previous ? firstChange(previous.text, text) - 50 : text.length, text.length - hintLimits.text));
    const added = findTopics(text.slice(start, start + hintLimits.text))
        // 截断处的年份可能不完整。
        .filter(({ index }) => !start || index)
        .map(item => ({ ...item, index: item.index + start }));
    const kept = (previous?.found || []).map(item => ({ ...item, index: text.indexOf(item.term) })).filter(({ index }) => index >= 0);
    return [...kept, ...added];
}

/**
 * 找出当前场景里尚未记录的资料点，纯本地。previous 为同一场景上次的 { text, found }。
 * 只参考当前故事线已生效的条目。已记为待确认的疑点不再重复提示。
 */
export function findHints(writing, previous = null) {
    const { text } = writing.scenes.find(scene => scene.id === writing.activeSceneId);
    const terms = new Map();
    for (const item of scan(text, previous).sort((a, b) => a.index - b.index)) {
        if (terms.size >= hintLimits.terms) break;
        if (!terms.has(item.term)) terms.set(item.term, item);
    }
    if (!terms.size) return [];
    const known = (writing.research?.facts || []).filter(factTiming(writing).applies)
        .map(item => item.kind === 'pending' ? item.text : `${item.text}\n${item.quote}`).join('\n');
    return [...terms.values()].filter(({ term }) => !known.includes(term));
}
