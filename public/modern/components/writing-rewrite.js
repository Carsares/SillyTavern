import { surrounding } from '../actions/writing-rewrite.js';
import { escapeHtml, formatNumber } from '../core/utils.js';
import { renderDiff } from './writing-review.js';

export function renderRewrite() {
    return `
        <details>
            <summary>选区重写 <span class="writing-muted" data-director="selection"></span></summary>
            <div class="writing-details">
                <label class="field-label">
                    <span>重写指令</span>
                    <textarea class="text-input" rows="3" data-director-field="rewrite" maxlength="4000" aria-label="重写指令" aria-describedby="writing-rewrite-tip" placeholder="例如：改得更克制，用动作代替心理描写。"></textarea>
                </label>
                <p class="panel-subtitle" id="writing-rewrite-tip">先在「场景正文」中划选文字。只替换选中的这一处，首尾空白保留。</p>
                <button type="button" class="secondary-button" data-director-action="rewrite"></button>
            </div>
        </details>`;
}

/** 预览带少量前后文，便于在重复句子中确认位置。 */
export function renderRewritePreview(text, range, replacement) {
    const { before, after } = surrounding(text, range, 60, 60);
    return `
        <article>
            <h3>选区重写 <span class="writing-muted">${formatNumber(range.end - range.start)} → ${formatNumber(replacement.length)} 字符</span></h3>
            <p><span class="writing-muted">${range.start > before.length ? '…' : ''}${escapeHtml(before)}</span>${escapeHtml(replacement)}<span class="writing-muted">${escapeHtml(after)}${range.end + after.length < text.length ? '…' : ''}</span></p>
        </article>`;
}

export function renderRewriteDiff(original, replacement) {
    return `
        <details open>
            <summary>与原选区对比</summary>
            <p class="writing-muted"><del>删除</del>　<ins>新增</ins></p>
            ${renderDiff(original, replacement, '选区重写前后对比')}
        </details>`;
}
