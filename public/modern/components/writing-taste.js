import { TASTE_MAX_CHARS, countTasteChars, tasteError } from '../actions/writing-taste.js';
import { escapeHtml } from '../core/utils.js';

function displayCount(text) {
    const value = typeof text === 'string' ? text : '';
    const count = countTasteChars(value);
    return Number.isFinite(count) ? count : Array.from(value).length;
}

/**
 * Collapsed `<details data-taste="panel">` placed inside the Review tab right after
 * the multi-reviewer section. Body stays completely empty until expanded.
 */
export function renderTastePanel() {
    return `
        <details class="writing-audit-more" data-taste="panel">
            <summary>个人口味标尺 <span class="writing-muted" data-taste="summary"></span></summary>
            <div class="writing-details" data-taste="body"></div>
        </details>`;
}

export function renderTastePanelBody({ tasteState, error = '', notice = '' } = {}) {
    if (!tasteState) {
        return '<p class="writing-muted">打开作品后可配置个人口味标尺。</p>';
    }
    if (tasteState.legacy) {
        const statusText = error || notice;
        return `
            <p class="writing-director-hint is-warning" role="status">
                当前作品包含旧版口味标尺扩展数据，已按只读原样保留，未自动覆盖。你可以清空移除，或载入默认标尺模板替换。
            </p>
            <div class="row-actions">
                <button type="button" class="secondary-button" data-taste-action="load-default">载入默认标尺模板</button>
                <button type="button" class="secondary-button" data-taste-action="clear-legacy">清空并移除</button>
            </div>
            <p class="writing-director-hint${error ? ' is-warning' : ''}" data-taste="status" role="status">${escapeHtml(statusText)}</p>`;
    }

    const { enabled, text } = tasteState.taste;
    const count = displayCount(text);
    const hasText = Boolean(text.trim());
    const canEnable = hasText && !tasteError({ enabled: false, text });
    const stateDesc = !tasteState.configured
        ? '当前未配置个人口味标尺。可载入默认标尺模板，或直接输入自定义标尺。'
        : enabled && canEnable
            ? '已启用 · 仅用于「只审稿」和「重审当前稿」的首审，不影响审稿结论。'
            : '已填写（当前关闭） · 勾选下方开关并保存作品后，才会在首审时参考。';
    const statusText = error || notice;

    return `
        <p class="writing-muted" data-taste="state">${escapeHtml(stateDesc)}</p>
        <div class="row-actions">
            <button type="button" class="secondary-button" data-taste-action="load-default">载入默认标尺模板</button>
            <button type="button" class="secondary-button" data-taste-action="clear" ${text ? '' : 'disabled'}>清空标尺</button>
        </div>
        <label class="writing-check">
            <input type="checkbox" data-taste-field="enabled" ${enabled && canEnable ? 'checked' : ''} ${canEnable ? '' : 'disabled'}>
            <span>在「只审稿 / 重审当前稿」首审时启用个人口味标尺</span>
        </label>
        <label class="field-label">
            <span>口味标尺正文 <small data-taste="count">${count}/${TASTE_MAX_CHARS}</small></span>
            <textarea class="text-input" rows="8" data-taste-field="text" aria-label="个人口味标尺正文" placeholder="输入你的主观叙事审美偏好，或点击上方「载入默认标尺模板」…">${escapeHtml(text)}</textarea>
        </label>
        <p class="writing-muted">个人口味标尺仅作为主观审美参考展示，不写入审稿要求，不影响通过或需修改结论，也不提供自动返修。</p>
        <p class="writing-director-hint${error ? ' is-warning' : ''}" data-taste="status" role="status">${escapeHtml(statusText)}</p>`;
}
