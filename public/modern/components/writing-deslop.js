import { snapBoundary } from '../actions/writing-deslop.js';
import { escapeHtml } from '../core/utils.js';

export function renderDeslopPanel() {
    return `
        <details class="writing-audit-more" data-deslop="panel">
            <summary>文风自查（纯本地） <span class="writing-muted" data-deslop="summary"></span></summary>
            <div class="writing-details writing-deslop-panel">
                <p class="panel-subtitle" data-deslop="notice">纯本地扫描，不调用模型、不打分、不自动洗稿。命中仅作参考提示，可逐条定位、加入本作保留词或带入选区定点重写。</p>
                <p class="writing-muted" data-deslop="status" role="status"></p>
                <div data-deslop="error"></div>
                <div data-deslop="list"></div>
                <section class="writing-result writing-deslop-preview" data-deslop="preview" aria-label="只读定位预览" hidden></section>
            </div>
        </details>`;
}

export function renderDeslopItems(hints = []) {
    if (!Array.isArray(hints) || !hints.length) return '';
    return `<ul class="writing-audit-issues">${hints.map((hint, index) => {
        const sceneLabel = `第 ${Number(hint.sceneIndex || 0) + 1} 场 · ${hint.sceneTitle || '未命名场景'}`;
        return `
            <li data-deslop-category="${escapeHtml(hint.category)}">
                <div>
                    <strong>[${escapeHtml(hint.label || hint.category)}]</strong>
                    <span class="writing-muted">${escapeHtml(sceneLabel)}</span>
                </div>
                <blockquote>${escapeHtml(hint.quote)}</blockquote>
                <p class="writing-muted">${escapeHtml(hint.question)}</p>
                <div class="row-actions">
                    <button type="button" class="secondary-button compact-button" data-deslop-action="locate" data-deslop-index="${index}">定位</button>
                    <button type="button" class="secondary-button compact-button" data-deslop-action="allow" data-deslop-index="${index}">本作保留</button>
                    <button type="button" class="secondary-button compact-button" data-deslop-action="rewrite" data-deslop-index="${index}">带去重写</button>
                </div>
            </li>`;
    }).join('')}</ul>`;
}

export function renderDeslopPreview(scene, hint) {
    if (!scene || !hint) return '';
    const text = typeof scene.text === 'string' ? scene.text : '';
    const hasRange = Number.isInteger(hint.start) && Number.isInteger(hint.end)
        && hint.start >= 0 && hint.end > hint.start && hint.end <= text.length;

    let excerptHtml;
    if (hasRange) {
        const radius = 120;
        const winStart = snapBoundary(text, Math.max(0, hint.start - radius), false);
        const winEnd = snapBoundary(text, Math.min(text.length, hint.end + radius), true);
        const prefix = winStart > 0 ? '…' : '';
        const suffix = winEnd < text.length ? '…' : '';
        const before = text.slice(winStart, hint.start);
        const target = text.slice(hint.start, hint.end);
        const after = text.slice(hint.end, winEnd);
        excerptHtml = `${prefix}${escapeHtml(before)}<mark>${escapeHtml(target)}</mark>${escapeHtml(after)}${suffix}`;
    } else {
        excerptHtml = escapeHtml(hint.quote || '');
    }

    const sceneLabel = `第 ${Number(hint.sceneIndex || 0) + 1} 场 · ${scene.title || hint.sceneTitle || '未命名场景'}`;
    return `
        <div class="writing-deslop-preview-card">
            <p class="writing-muted">只读定位预览（不切换当前场景，不改动正文）：<strong>${escapeHtml(sceneLabel)}</strong></p>
            <div class="writing-result-text">${excerptHtml}</div>
            <div class="row-actions">
                <button type="button" class="secondary-button compact-button" data-deslop-action="close-preview">关闭预览</button>
            </div>
        </div>`;
}
