import { reviewChecks } from '../actions/writing-review.js';
import { diffText, versionLimit } from '../actions/writing-versions.js';
import { escapeHtml, formatDate, formatNumber } from '../core/utils.js';
import { renderBudgetFuelBar } from './writing-budget.js';
import { renderDirectorConnections } from './writing-director.js';
import { renderDeslopPanel } from './writing-deslop.js';
import { renderTastePanel } from './writing-taste.js';

export const reviewModels = [['review', '审稿与复检'], ['revise', '局部返修'], ['polish', '润色']];
const statuses = { pass: '通过', fail: '需修改', uncertain: '待作者确认' };
const stepStates = { running: '进行中', done: '完成', failed: '失败', stopped: '已停止' };

export function renderReview() {
    return `
        <div class="writing-details">
            <div class="writing-review-summary-strip" data-review-summary-strip role="region" aria-label="未处理审稿事项摘要" hidden></div>
            <fieldset class="writing-cast writing-audit-checks">
                <legend>审稿维度</legend>
                ${[...reviewChecks].map(([value, label]) => `
                    <label class="writing-check">
                        <input type="checkbox" data-review-field="check" value="${escapeHtml(value)}">
                        <span>${escapeHtml(label)}</span>
                    </label>`).join('')}
            </fieldset>
            <label class="field-label">
                <span>审稿要求</span>
                <textarea class="text-input" rows="3" data-review-field="instructions" aria-label="审稿要求" placeholder="补充约定，例如：林舟看过名片，知道沈遥的全名。"></textarea>
            </label>
            <details class="writing-audit-more" data-review="panel">
                <summary>多位审稿人 <span class="writing-muted" data-review="panel-summary"></span></summary>
                <div class="writing-details" data-review="panel-box">
                    <p class="writing-muted">首审使用上方的维度和要求，其他人依次独立审稿，每人多一次调用。意见有分歧时不自动修改，由作者处理。</p>
                    <div class="writing-details" data-review="reviewers"></div>
                    <button type="button" class="secondary-button" data-review-action="add-reviewer">添加审稿人</button>
                    <p class="writing-muted">流程步骤指定的模型不会覆盖审稿人自己选择的模型。</p>
                </div>
            </details>
            ${renderTastePanel()}
            <details class="writing-audit-more">
                <summary>返修、润色与模型 <span class="writing-muted" data-review="summary"></span></summary>
                <div class="writing-details">
                    <label class="field-label">
                        <span>最多返修轮数</span>
                        <select class="select-input" data-review-field="maxRounds">
                            <option value="0">0 轮（只审不修）</option>
                            <option value="1">1 轮</option>
                            <option value="2">2 轮</option>
                        </select>
                    </label>
                    <label class="writing-check">
                        <input type="checkbox" data-review-field="polish">
                        <span>返修通过后润色，并再次复检</span>
                    </label>
                    ${reviewModels.map(([key, label]) => `
                        <label class="field-label">
                            <span>${label}模型</span>
                            <select class="select-input" data-review-field="model" data-review-model="${key}"></select>
                        </label>`).join('')}
                </div>
            </details>
            <p class="writing-director-hint" data-review="hint"></p>
            ${renderBudgetFuelBar('review')}
            <div class="writing-director-actions">
                <button type="button" class="primary-button" data-review-action="repair">
                    <i class="fa-solid fa-list-check" aria-hidden="true"></i> 审稿并返修
                </button>
                <button type="button" class="secondary-button" data-review-action="review">
                    <i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i> 只审稿
                </button>
                <button type="button" class="secondary-button" data-review-action="polish">
                    <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> 单独润色
                </button>
                <button type="button" class="secondary-button" data-review-action="stop" disabled>
                    <i class="fa-solid fa-stop" aria-hidden="true"></i> 停止
                </button>
            </div>
            <p class="writing-muted" data-review="status" role="status"></p>
            <div data-review="error"></div>
            <button type="button" class="secondary-button" data-review-action="resume" hidden>检查状态</button>
            <div data-review="steps"></div>
            <div data-hunk-undo-slot="review" hidden></div>
            <section class="writing-result" data-review="result" aria-label="审稿结果" hidden>
                <div data-review="report"></div>
                <div data-review="candidate"></div>
                <div data-hunk-slot="review" hidden></div>
                <p class="writing-director-hint is-warning" data-review="stale" role="status" hidden></p>
                <div class="row-actions">
                    <button type="button" class="primary-button" data-review-action="adopt">
                        <i class="fa-solid fa-check" aria-hidden="true"></i> 采纳修订
                    </button>
                    <button type="button" class="secondary-button" data-review-action="recheck" hidden>重审当前稿</button>
                    <button type="button" class="secondary-button" data-review-action="configure" hidden>调整审稿人</button>
                    <button type="button" class="secondary-button" data-review-action="decide" hidden>由我裁定采纳</button>
                    <button type="button" class="secondary-button" data-review-action="discard"></button>
                </div>
            </section>
            ${renderDeslopPanel()}
            <details class="writing-audit-more" open>
                <summary>历史版本 <span class="writing-muted" data-review="count"></span></summary>
                <div class="writing-details">
                    <p class="panel-subtitle">每个场景保留最近 ${versionLimit} 个版本，超出后移除最早的。采纳和还原前会自动留版，保存作品后生效。</p>
                    <select class="select-input" data-review-field="version" aria-label="选择历史版本" hidden></select>
                    <div class="writing-director-actions">
                        <button type="button" class="secondary-button" data-review-action="keep">
                            <i class="fa-solid fa-bookmark" aria-hidden="true"></i> 保留版本
                        </button>
                        <button type="button" class="secondary-button" data-review-action="restore">
                            <i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i> 还原版本
                        </button>
                    </div>
                    <button type="button" class="writing-link" data-review-action="compare" aria-expanded="false" aria-controls="writing-version-diff">对比当前正文与所选版本</button>
                    <div id="writing-version-diff" data-review="version-diff" hidden></div>
                </div>
            </details>
        </div>`;
}

// 已保存的连接可能已删除，仍要显示出来，不能看似已改回默认。
export function renderReviewConnections(connections, savedId, selected) {
    const missing = selected && selected !== savedId && !connections.some(item => item.id === selected);
    return renderDirectorConnections(missing ? [...connections, { id: selected, name: '连接不可用' }] : connections, savedId, selected);
}

export function renderReviewSteps(steps) {
    if (!steps.length) return '';
    let reviewed = false;
    let label;
    return `<ol class="writing-audit-steps" aria-label="调用步骤">${steps.map(({ kind, state, report, turn, name }) => {
        // 润色或返修之后的审稿都是复检。同一轮的其他审稿人沿用首审的叫法。
        if (!turn) label = kind === 'review' ? reviewed ? '复检' : '审稿' : kind === 'revise' ? '局部返修' : '润色';
        const reviewer = name || (turn ? `第 ${turn + 1} 位` : '');
        reviewed = true;
        const result = state === 'done' && report ? statuses[report.status] : stepStates[state];
        return `<li><span>${label}${reviewer ? ` · ${escapeHtml(reviewer)}` : ''}</span><span class="writing-muted">${escapeHtml(result)}</span></li>`;
    }).join('')}</ol>`;
}

export function renderReportTitle(title, status, tag = 'h3') {
    return `<${tag} class="writing-audit-title">${escapeHtml(title)} <span class="writing-audit-status is-${escapeHtml(status)}">${escapeHtml(statuses[status])}</span></${tag}>`;
}

export function renderIssues(issues, renderAction) {
    return issues.length ? `<ol class="writing-audit-issues">${issues.map((issue, index) => `
            <li>
                <blockquote>${escapeHtml(issue.quote)}</blockquote>
                <p><strong>依据</strong>　${escapeHtml(issue.evidence)}</p>
                <p><strong>建议</strong>　${escapeHtml(issue.suggestion)}</p>
                ${renderAction(index)}
            </li>`).join('')}</ol>` : '<p class="writing-muted">没有列出问题。</p>';
}

export function renderReport({ status, issues }, fixable = []) {
    return `
        ${renderReportTitle('审稿报告', status)}
        ${renderIssues(issues, index => status === 'fail' && fixable[index] ? `<button type="button" class="secondary-button compact-button" data-review-action="fix" data-review-issue="${index}" aria-label="返修第 ${index + 1} 条">返修此条</button>` : '')}`;
}

/** 独立只读块展示主观口味参考，绝不提供自动返修按钮。 */
export function renderTasteReport({ items = [], dropped = 0, omitted = false } = {}) {
    if (!items.length && !dropped && !omitted) return '';
    return `
        <section class="writing-details writing-taste-report" data-review="taste-report" aria-label="口味参考（不影响审稿结论）">
            <h3 class="writing-audit-title">口味参考（不影响审稿结论）</h3>
            ${omitted ? '<p class="writing-director-hint is-warning" data-review="taste-omitted" role="status">口味标尺因上下文预算未发送</p>' : ''}
            ${dropped > 0 ? `<p class="writing-muted" data-review="taste-dropped">已忽略 ${formatNumber(dropped)} 条无法唯一定位或格式不符的口味建议。</p>` : ''}
            ${items.length ? `<ol class="writing-audit-issues writing-taste-items">${items.map(item => `
                <li>
                    <blockquote>${escapeHtml(item.quote)}</blockquote>
                    <p><strong>原则</strong>　${escapeHtml(item.principle)}</p>
                    <p><strong>建议</strong>　${escapeHtml(item.suggestion)}</p>
                </li>`).join('')}</ol>` : ''}
        </section>`;
}

const contextLength = 60;

// 未变的长段只留修改处附近的文字，便于在侧栏里查看。
function foldText(text, first, last) {
    const chars = Array.from(text);
    if (chars.length <= contextLength * 2 + 20) return escapeHtml(text);
    const head = first ? [] : chars.slice(0, contextLength);
    const tail = last ? [] : chars.slice(-contextLength);
    const skipped = chars.length - head.length - tail.length;
    return `${escapeHtml(head.join(''))}<span class="writing-audit-fold">…省略 ${formatNumber(skipped)} 字未变…</span>${escapeHtml(tail.join(''))}`;
}

export const MAX_DIFF_DOM_PARTS = 400;

/** 片段过多时只显示前面的部分。omitted 为未显示的修改处数，相邻的删除和新增算一处。 */
export function capDiffParts(parts, limit = MAX_DIFF_DOM_PARTS) {
    if (parts.length <= limit) return { shown: parts, omitted: 0 };
    // 不把同一处的删除和新增拆开。
    const cut = limit > 1 && parts[limit - 1][0] < 0 && parts[limit][0] > 0 ? limit - 1 : limit;
    const tail = parts.slice(cut);
    const omitted = tail.filter(([type], index) => type && !tail[index - 1]?.[0]).length;
    // 末尾只剩未变文字时没有可省略的修改。
    return { shown: parts.slice(0, cut), omitted };
}

export function renderDiff(before, after, label) {
    const parts = diffText(before, after);
    const { shown, omitted } = capDiffParts(parts);
    const notice = omitted ? `<p class="writing-audit-fold">其余 ${formatNumber(omitted)} 处差异已省略，避免页面卡顿</p>` : '';
    const body = shown.map(([type, text], index) => type < 0 ? `<del>${escapeHtml(text)}</del>`
        : type > 0 ? `<ins>${escapeHtml(text)}</ins>`
            : foldText(text, index === 0, index === parts.length - 1)).join('');
    return `<div class="writing-result-text writing-audit-diff" tabindex="0" role="group" aria-label="${escapeHtml(label)}">${before === after ? '内容相同。' : body + notice}</div>`;
}

export function renderCandidate(original, text) {
    return `
        <h3 class="writing-audit-title">修订对比 <span class="writing-muted">${formatNumber(original.length)} → ${formatNumber(text.length)} 字符</span></h3>
        <p class="writing-muted"><del>删除</del>　<ins>新增</ins></p>
        ${renderDiff(original, text, '修订前后对比')}
        <details>
            <summary>预览修订全文</summary>
            <div class="writing-result-text" tabindex="0" role="group" aria-label="修订全文"><p>${escapeHtml(text)}</p></div>
        </details>`;
}

export function renderReviewSummaryStrip(items, { sceneTitle = '', stale = false, sameScene = true } = {}) {
    if (!Array.isArray(items) || !items.length) return '';
    const note = !sameScene
        ? `所属场景：${sceneTitle || '未命名场景'}（已切换场景，定位不可用）`
        : stale
            ? `所属场景：${sceneTitle || '未命名场景'}（正文或资料已变动，定位不可用）`
            : '仅定位当前正文，不自动改动';
    return `
        <div class="writing-review-summary-head">
            <strong>未处理审稿项（${formatNumber(items.length)}）</strong>
            <span class="writing-muted">${escapeHtml(note)}</span>
        </div>
        <ul class="writing-review-summary-list">
            ${items.map((item, idx) => {
                const canLocate = item.locatable !== undefined ? item.locatable : Boolean(item.quote && sameScene && !stale);
                return `
                <li>
                    <span class="writing-review-summary-tag">${escapeHtml(item.tag)}</span>
                    <span class="writing-review-summary-quote">${escapeHtml(item.preview)}</span>
                    ${canLocate ? `<button type="button" class="secondary-button compact-button" data-review-action="locate-quote" data-quote-index="${idx}">定位</button>` : ''}
                </li>`;
            }).join('')}
        </ul>`;
}

/** 新版本排在前面。值为版本在列表中的位置。 */
export function renderVersions(versions, selected) {
    return versions.map((version, index) => `
        <option value="${index}" ${version === selected ? 'selected' : ''}>${escapeHtml(formatDate(version.at))} · ${escapeHtml(version.label || '未命名版本')} · ${formatNumber(version.text.length)} 字符</option>`).reverse().join('');
}
