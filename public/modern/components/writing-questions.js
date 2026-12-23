import { questionLimits } from '../actions/writing-questions.js';
import { factCategories } from '../actions/writing-ledger.js';
import { escapeHtml } from '../core/utils.js';

const button = (action, label, id = '') => `<button type="button" class="secondary-button compact-button" data-research-action="ask-${action}" data-research-id="${id}">${label}</button>`;

export function renderQuestions() {
    return `
        <details>
            <summary>创作考据建议</summary>
            <div class="writing-details">
                <small>从已保存的当前场景找资料缺口。模型分析会把正文和相关设定发给所选模型，本地分析不联网。两者都不会自动搜索。</small>
                <label class="field-label"><span>分析模型</span>
                    <select class="select-input" data-research-field="ask-connection"></select>
                </label>
                <div class="row-actions">
                    ${button('model', '用模型分析')}${button('local', '本地分析')}${button('stop', '停止分析')}${button('resume', '检查分析结果')}
                </div>
                <p class="writing-director-hint" data-research="ask-status" role="status"></p>
                <p class="writing-director-hint is-warning" data-research="ask-stale"></p>
                <ul class="writing-audit-issues" data-research="ask-items"></ul>
                <div class="row-actions">${button('undo', '恢复上一条')}${button('clear', '清空建议')}</div>
            </div>
        </details>`;
}

/** 自动提示只报数量，具体内容到考据页查看。 */
export function renderHint() {
    const action = (name, label) => `<button type="button" class="secondary-button compact-button" data-research-action="hint-${name}">${label}</button>`;
    return `
        <div class="writing-hint" data-research="hint" role="group" aria-label="考据提示" style="margin-bottom: 14px" hidden>
            <p class="writing-director-hint" data-research="hint-text" aria-live="polite"></p>
            <div class="row-actions">${action('view', '查看疑点')}${action('ignore', '暂时忽略')}</div>
        </div>`;
}

export function renderQuestionItems(items) {
    return items.map(({ gap, question, quote, category }, index) => `
        <li>
            <label class="field-label"><span>资料缺口</span>
                <textarea class="text-input" rows="2" maxlength="${questionLimits.gap}" data-research-field="ask-gap" data-research-id="${index}">${escapeHtml(gap)}</textarea>
            </label>
            <label class="field-label"><span>检索问题</span>
                <textarea class="text-input" rows="2" maxlength="${questionLimits.question}" data-research-field="ask-question" data-research-id="${index}" placeholder="改写成不含剧情和人名的通用问题">${escapeHtml(question)}</textarea>
            </label>
            <label class="field-label"><span>归入分类</span>
                <select class="select-input" data-research-field="ask-category" data-research-id="${index}">
                    ${[['', '未分类'], ...factCategories].map(([key, label]) => `<option value="${key}" ${key === category ? 'selected' : ''}>${label}</option>`).join('')}
                </select>
            </label>
            ${quote ? `<blockquote>${escapeHtml(quote)}</blockquote>` : ''}
            <div class="row-actions">${button('use', '填入搜索框', index)}${button('record', '记入考据', index)}${button('drop', '忽略', index)}</div>
        </li>`).join('');
}
