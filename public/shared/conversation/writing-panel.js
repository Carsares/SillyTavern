import { fields, nonempty } from './writing-workflow.js';

export const FACT_CATEGORIES = Object.freeze(['character', 'relationship', 'event', 'item', 'secret', 'location']);
export const REVIEWER_WHENS = Object.freeze(['always', 'if-pass', 'if-issue', 'if-uncertain']);
const checks = new Set(['knowledge', 'canon', 'continuity', 'style']);
const running = new WeakSet();

export function validReviewChecks(value) {
    return Array.isArray(value) && value.length > 0 && value.length <= checks.size
        && new Set(value).size === value.length && Array.from(value).every(key => checks.has(key));
}

function connection(id) {
    return id === '' || nonempty(id) && id.length <= 256 && !['__proto__', 'constructor', 'prototype'].includes(id);
}

export function reviewersError(reviewers) {
    if (reviewers === undefined) return '';
    if (!Array.isArray(reviewers) || reviewers.length > 4) return '最多可添加 4 位审稿人。';
    const names = new Set(['首审']);
    for (const item of reviewers) {
        if (!fields(item, ['name', 'instructions', 'checks', 'connectionId', 'when'])) return '审稿人字段缺失或多余。';
        if (!nonempty(item.name) || item.name.length > 64 || names.has(item.name.trim())) {
            return '审稿人名称须为 1～64 字，不能重名或使用“首审”。';
        }
        names.add(item.name.trim());
        if (typeof item.instructions !== 'string' || item.instructions.length > 16000
            || !validReviewChecks(item.checks) || !connection(item.connectionId) || !REVIEWER_WHENS.includes(item.when)) {
            return '请检查审稿要求（最多 16000 字）、检查项、模型和启用条件。';
        }
    }
    return '';
}

function isInsufficientEvidence(evidence) {
    if (!nonempty(evidence)) return true;
    const trimmed = evidence.trim();
    if (/^(?:无|暂无|未提供|具体依据|null|n\/?a|[-—]+)[。.]?$/iu.test(trimmed)) return true;
    if (/无法确认|无法核实|无法判断|无法判定|难以确认|尚无法确定/iu.test(trimmed)) return true;
    // 正文/前文/原文/剧情“缺乏某事实的证据/依据”属于合法反证，不是审稿人自身依据不足。
    if (/(?:正文|前文|原文|文中|上文|剧情|情节|场景|文本)[^。！？\n]{0,24}(?:无|没有|缺少|缺乏|未提供|未给出|不足)/iu.test(trimmed)) return false;
    if (/(?:无|没有|缺少|缺乏|未提供)(?:充分|足够|具体)?(?:证据|依据)(?:说明|证明|表明|支撑|支持|显示)/iu.test(trimmed)) return false;
    return /(?:^|[，,；;。])(?:目前|当前|现有)?(?:资料|信息|设定|上下文)?(?:仍|尚)?(?:证据|依据|资料|信息)不足(?:[，,；;。.]|$)|^(?:目前|当前|现有)?(?:无|没有|缺少|缺乏|未提供)(?:充分|足够|具体)?(?:证据|依据|资料|信息)[。.]?$|资料不足以|信息不足以|证据不足以/iu.test(trimmed);
}

const OPPOSITE_PAIRS = [
    ['姓氏', '全名'],
    ['真名', '化名'],
    ['真名', '称呼'],
    ['删除', '保留'],
    ['删去', '保留'],
    ['增加', '删除'],
    ['增加', '删去'],
    ['保留', '删掉'],
    ['敲门', '开锁'],
    ['推门', '敲门'],
];

function normalizeSuggestion(text) {
    return text.trim()
        .replace(/^(?:建议|请|可以|可|应|应该|尝试|将此句|把此处|此处|把该句|将该句)+/u, '')
        .replace(/(?:即可|处理|修改|调整)+$/u, '')
        .replace(/[\s\p{P}\p{S}]+/gu, '')
        .toLowerCase();
}

function suggestionsCompatible(first, second) {
    if (first.trim() === second.trim()) return true;
    const a = normalizeSuggestion(first);
    const b = normalizeSuggestion(second);
    if (!a || !b) return false;
    if (a === b) return true;
    for (const [left, right] of OPPOSITE_PAIRS) {
        if ((a.includes(left) && b.includes(right) && !a.includes(right) && !b.includes(left))
            || (a.includes(right) && b.includes(left) && !a.includes(left) && !b.includes(right))) {
            return false;
        }
    }
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length <= b.length ? b : a;
    if (shorter.length >= 3 && longer.includes(shorter)) return true;
    // Character overlap similarity for minor wording rewrites of the same fix direction.
    const setLong = new Set(Array.from(longer));
    const charsShort = Array.from(shorter);
    const shared = charsShort.filter(ch => setLong.has(ch)).length;
    return charsShort.length >= 4 && shared / charsShort.length >= 0.7;
}

export function combine(reports, text, repaired = []) {
    const reasons = new Set();
    const issues = new Map();
    const ranges = [];
    if (reports.some(item => item.status === 'uncertain')) reasons.add('审稿人有待确认项。');
    if (reports.some(item => item.status === 'pass') && reports.some(item => item.status === 'fail')) {
        reasons.add('审稿人对是否通过有分歧。');
    }
    for (const report of reports) {
        for (const issue of report.issues) {
            const { quote, evidence, suggestion } = issue;
            if (!nonempty(quote) || !nonempty(suggestion)) throw new Error('审稿引用或建议无效。');
            if (isInsufficientEvidence(evidence)) {
                reasons.add('审稿依据不足。');
            }
            const prior = issues.get(quote);
            if (prior) {
                if (!suggestionsCompatible(prior.suggestion, suggestion)) {
                    reasons.add('同一原句存在多条不同改法，请由作者择一或采用首审建议。');
                }
                continue;
            }
            issues.set(quote, issue);
            if (text === undefined) continue;
            const start = text.indexOf(quote);
            const end = start + quote.length;
            if (start < 0 || start !== text.lastIndexOf(quote)) reasons.add('引用无法唯一定位。');
            else if (repaired.some(range => range.start < end && start < range.end)) reasons.add('该处已返修过。');
            ranges.push({ start, end });
        }
    }
    if (text === undefined && issues.size > 1) reasons.add('未提供正文，无法排除引用重叠。');
    ranges.sort((a, b) => a.start - b.start);
    if (ranges.some((range, i) => i && range.start < ranges[i - 1].end)) reasons.add('修改范围重叠。');
    const status = reasons.size ? 'uncertain' : issues.size ? 'fail' : 'pass';
    return { report: { status, issues: [...issues.values()] }, reports, reasons: [...reasons] };
}

/** review 闭包负责以同一份正文串行调用原生成通道、解析和校验单份报告。repaired 按当前正文计，右端不含。 */
export async function runReviewPanel({ settings, text, review, repaired = [] }) {
    const error = reviewersError(settings?.reviewers);
    if (error) throw new Error(error);
    if (!validReviewChecks(settings?.checks) || typeof settings.instructions !== 'string' || settings.instructions.length > 16000
        || ![0, 1, 2].includes(settings.maxRounds) || typeof settings.polish !== 'boolean'
        || !fields(settings.models, ['review', 'revise', 'polish']) || !Object.values(settings.models).every(connection)
        || typeof review !== 'function' || text !== undefined && !nonempty(text)
        || !Array.isArray(repaired) || !Array.from(repaired).every(range => text !== undefined && Number.isSafeInteger(range?.start)
            && Number.isSafeInteger(range.end) && range.start >= 0 && range.start < range.end && range.end <= text.length)) {
        throw new Error('审稿设置或返修范围无效。');
    }
    if (running.has(settings)) throw new Error('正在审稿，请勿重复启动。');
    running.add(settings);
    try {
        const { reviewers = [], checks, instructions, maxRounds, polish, models } = structuredClone(settings);
        const reports = [];
        async function collect(name, single) {
            const { status, issues } = await review(single);
            if (!['pass', 'fail', 'uncertain'].includes(status) || !Array.isArray(issues) || (status === 'pass') !== !issues.length) {
                throw new Error('审稿报告格式无效。');
            }
            reports.push({ name, status, issues: structuredClone(issues) });
        }
        await collect('首审', { checks: [...checks], instructions, maxRounds, polish, models: { ...models } });
        const when = reports[0].status === 'fail' ? 'if-issue' : 'if-' + reports[0].status;
        for (const item of reviewers) {
            if (item.when !== 'always' && item.when !== when) continue;
            await collect(item.name.trim(), {
                checks: [...item.checks], instructions: [instructions, item.instructions].filter(Boolean).join('\n\n'),
                maxRounds, polish, models: { ...models, review: item.connectionId },
            });
        }
        return combine(reports, text, repaired);
    } finally {
        running.delete(settings);
    }
}
