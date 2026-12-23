import { reviewChecks } from './writing-review.js';

export const maxReviewers = 4;
export const reviewerWhens = new Map([
    ['always', '每次都审'],
    ['if-pass', '首审通过时'],
    ['if-issue', '首审发现问题时'],
    ['if-uncertain', '首审待确认时'],
]);

export function newReviewer(reviewers = []) {
    const names = new Set(reviewers.map(item => item.name.trim()));
    let index = 2;
    while (names.has(`审稿人 ${index}`)) index++;
    return { name: `审稿人 ${index}`, instructions: '', checks: [...reviewChecks.keys()], connectionId: '', when: 'always' };
}

const maxQuestions = 8;
const vague = /^.{0,12}(?:不足|无法确认|未提供|没有依据|缺少依据)[。.]?$/u;

/** 只有待确认的报告才列问题。原句留在审稿页供对照，不带进可能公开的搜索问题。 */
export function reviewQuestions(report, reports = []) {
    if (report?.status !== 'uncertain') return [];
    const questions = new Map();
    for (const { issues } of reports.length ? reports : [report]) {
        for (const { quote, evidence, suggestion } of issues) {
            const basis = vague.test(evidence.trim()) ? suggestion : evidence;
            const text = `需核实：${Array.from(basis.replace(/\s+/gu, ' ').trim()).slice(0, 300).join('')}`;
            if (!questions.has(text)) questions.set(text, { text, quote });
        }
    }
    return [...questions.values()].slice(0, maxQuestions);
}
