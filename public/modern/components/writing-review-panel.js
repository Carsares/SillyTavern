import { reviewChecks } from '../actions/writing-review.js';
import { reviewerWhens } from '../actions/writing-review-panel.js';
import { escapeHtml } from '../core/utils.js';
import { renderIssues, renderReport, renderReportTitle, renderReviewConnections } from './writing-review.js';

const options = (items, value) => [...items].map(([id, label]) =>
    `<option value="${escapeHtml(id)}" ${id === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');

export function renderReviewers(reviewers, connections, savedId) {
    return reviewers.map(({ name, instructions, checks, connectionId, when }, index) => `
        <fieldset class="writing-cast" data-reviewer="${index}">
            <legend>第 ${index + 2} 位审稿人</legend>
            <label class="field-label">
                <span>名称</span>
                <input class="text-input" data-reviewer-field="name" maxlength="64" value="${escapeHtml(name)}" placeholder="例如：史实">
            </label>
            <label class="field-label">
                <span>何时启用</span>
                <select class="select-input" data-reviewer-field="when">${options(reviewerWhens, when)}</select>
            </label>
            <div class="writing-cast writing-audit-checks" role="group" aria-label="审稿项">
                ${[...reviewChecks].map(([value, label]) => `
                    <label class="writing-check">
                        <input type="checkbox" data-reviewer-field="checks" value="${escapeHtml(value)}" ${checks.includes(value) ? 'checked' : ''}>
                        <span>${escapeHtml(label)}</span>
                    </label>`).join('')}
            </div>
            <label class="field-label">
                <span>专属要求（附加在审稿要求之后）</span>
                <textarea class="text-input" rows="2" maxlength="16000" data-reviewer-field="instructions" placeholder="例如：只核对年代与器物">${escapeHtml(instructions)}</textarea>
            </label>
            <label class="field-label">
                <span>使用模型</span>
                <select class="select-input" data-reviewer-field="connectionId">${renderReviewConnections(connections, savedId, connectionId)}</select>
            </label>
            <div class="row-actions">
                <button type="button" class="secondary-button compact-button" data-review-action="remove-reviewer" data-reviewer-index="${index}" aria-label="删除第 ${index + 2} 位审稿人">删除</button>
            </div>
        </fieldset>`).join('');
}

/** usable 按“审稿人序号:意见序号”列出作者可以采用的意见。流程页只读，不传。 */
export function renderPanel(report, { reports, reasons }, fixable = [], usable = new Set()) {
    const disputed = report.status === 'uncertain';
    const summary = disputed ? `
        ${renderReportTitle('审稿汇总', report.status)}
        <p class="writing-director-hint is-warning">意见需要作者处理，已停止自动修改，原稿没有改动。</p>
        <p><strong>原因</strong>　${escapeHtml(reasons.join(' '))}</p>`
        : renderReport(report, fixable);
    return `${summary}
        <div class="writing-details" role="group" aria-label="各审稿人意见">
            ${reports.map(({ name, status, issues }, index) => `
                <details ${disputed ? 'open' : ''}>
                    <summary>${renderReportTitle(name, status, 'span')}</summary>
                    ${renderIssues(issues, item => usable.has(`${index}:${item}`) ? `<button type="button" class="secondary-button compact-button" data-review-action="use" data-panel-issue="${index}:${item}" aria-label="采用${escapeHtml(name)}第 ${item + 1} 条意见修改">采用此意见修改</button>` : '')}
                </details>`).join('')}
        </div>`;
}

/** action 为按钮所属的分派属性：审稿页 data-review-action，流程页 data-flow。 */
export function renderQuestions(questions, action) {
    if (!questions.length) return '';
    return `
        <section class="writing-details" aria-label="待核实问题">
            <h3 class="writing-audit-title">待核实问题</h3>
            <p class="writing-muted">根据审稿意见整理，可先编辑。带去考据只填写问题，不会自动搜索。搜索前请删去不宜公开的情节。</p>
            <ol class="writing-audit-issues">${questions.map(({ text, quote }, index) => `
                <li>
                    <blockquote>${escapeHtml(quote)}</blockquote>
                    <textarea class="text-input" rows="2" maxlength="1000" data-review-question="${index}" aria-label="待核实问题 ${index + 1}">${escapeHtml(text)}</textarea>
                    <button type="button" class="secondary-button compact-button" ${action}="research" data-question-index="${index}" aria-label="带去考据：问题 ${index + 1}">带去考据</button>
                </li>`).join('')}</ol>
        </section>`;
}
