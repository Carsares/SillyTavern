import { escapeHtml } from '../core/utils.js';
import { renderPickers, renderPreview } from './writing-sources.js';

const statuses = new Map([['added', '新增'], ['removed', '移除'], ['changed', '更新'], ['unchanged', '不变']]);

export function renderRebind({ timing, advanced }) {
    return `
        <div class="writing-details writing-rebind" role="group" aria-label="调整素材" tabindex="-1" data-rebind="panel">
            <p class="writing-muted">增删、换绑和排序会作用于整部作品，包括全部分支和检查点。先预览差异，确认后才会更改。</p>
            ${renderPickers()}
            <label class="field-label">
                <span>已绑定素材的版本</span>
                <select class="select-input" data-rebind-field="mode">
                    <option value="frozen">全部冻结，沿用作品内版本</option>
                    <option value="selected">只更新勾选的素材</option>
                    <option value="all">全部更新，含角色关联的世界书</option>
                </select>
            </label>
            ${renderBasicOption('data-rebind-field')}
            <p class="writing-muted">只影响本次新增或更新的角色卡。冻结或部分更新会保留旧关联书，全部更新会移除未手选的旧关联书。</p>
            <details>
                <summary>世界书设置</summary>
                ${renderWorldInfoOptions('data-rebind-field', timing, advanced)}
                <p class="writing-muted">只影响本次新增或更新的世界书。冻结的书保持原设置，已有的计时不会因取消勾选而停止。</p>
            </details>
            <div class="row-actions">
                <button type="button" class="secondary-button" data-rebind-action="preview">预览差异</button>
                <button type="button" class="secondary-button" data-rebind-action="close">取消调整</button>
            </div>
            <p class="writing-director-hint" data-rebind="hint" role="status"></p>
            <div data-rebind="result"></div>
        </div>`;
}

// 每次打开默认不勾选，仅对本次读取的角色卡生效；由桥接建稿带入时按推荐回显。
export function renderBasicOption(attribute, checked = false) {
    return `
        <label class="writing-check"><input type="checkbox" ${attribute}="basicCharactersOnly"${checked ? ' checked' : ''}>只取角色基础资料</label>
        <p class="panel-subtitle">只带入名称、描述、性格和场景，跳过脚本、深度提示、内嵌书和自动关联的世界书。手选的世界书照常使用，原卡不变。</p>`;
}

export function renderWorldInfoOptions(attribute, timing = false, advanced = false) {
    return `
        <label class="writing-check"><input type="checkbox" ${attribute}="useWritingWorldInfo" ${advanced ? 'checked' : ''}>启用酒馆高级世界书</label>
        <p class="panel-subtitle">支持卡内嵌书、受限正则、分组与递归。不勾选时仅按普通关键词匹配。</p>
        <label class="writing-check"><input type="checkbox" ${attribute}="useWritingTiming" ${timing ? 'checked' : ''}>按采纳步数计时</label>
        <p class="panel-subtitle">含持续、冷却或延迟的条目需要勾选，按采纳的演绎步数计算，与聊天消息数不等价。延迟还需启用高级世界书。</p>`;
}

export function renderBindings(key, choices, ids, { bound, synced, mode }) {
    const card = key === 'characterIds';
    return ids.length ? `<ol class="writing-bindings">${ids.map((id, index) => {
        const item = choices.get(id);
        const label = escapeHtml(item?.label || id);
        const attributes = `data-rebind-key="${key}" data-rebind-id="${escapeHtml(id)}"`;
        const move = (step, name, icon, disabled) => `
            <button type="button" class="writing-binding-button" data-rebind-move="${step}" ${attributes} aria-label="${name}${label}" title="${name}" ${disabled ? 'disabled' : ''}>
                <i class="fa-solid ${icon}" aria-hidden="true"></i>
            </button>`;
        const current = bound.includes(id);
        return `
            <li>
                <span class="writing-binding-name" title="${escapeHtml(id)}">
                    ${card ? `${index + 1}. ` : ''}${label}
                    <small>${current ? item ? '已绑定' : '已绑定 · 当前库中没有原文件' : '待新增'}</small>
                </span>
                ${move(-1, '上移', 'fa-arrow-up', !index)}
                ${move(1, '下移', 'fa-arrow-down', index === ids.length - 1)}
                <button type="button" class="writing-binding-button" data-writing-remove="${key}" data-writing-source-id="${escapeHtml(id)}" aria-label="移除${label}" title="移除">
                    <i class="fa-solid fa-xmark" aria-hidden="true"></i>
                </button>
                ${mode === 'selected' && current ? `
                    <label class="writing-check"><input type="checkbox" data-rebind-sync="${key}" value="${escapeHtml(id)}" aria-label="更新${label}" ${synced.has(id) ? 'checked' : ''}>更新到最新版本</label>` : ''}
            </li>`;
    }).join('')}</ol>` : '';
}

function renderChange({ kind, name, sourceId, status, details }) {
    return `
        <li>
            <strong>${kind === 'character' ? '角色卡' : '世界书'} · ${escapeHtml(name)} <span class="writing-kind">${statuses.get(status) || '变更'}</span></strong>
            ${sourceId && sourceId !== name ? `<small>${escapeHtml(sourceId)}</small>` : ''}
            ${Array.isArray(details) ? details.map(text => `<p>${escapeHtml(text)}</p>`).join('') : ''}
        </li>`;
}

export function renderRebindPreview(preview) {
    const changed = preview.changes.filter(item => item.status !== 'unchanged');
    const same = preview.changes.filter(item => item.status === 'unchanged');
    const list = items => `<ul class="writing-audit-issues">${items.map(renderChange).join('')}</ul>`;
    return `
        <div class="writing-details" role="region" aria-label="换绑预览" tabindex="-1" data-rebind="preview">
            ${renderPreview(preview, '调整后的素材')}
            ${changed.length ? list(changed) : '<p class="writing-muted">素材内容没有变化，确认后只应用顺序和世界书设置。</p>'}
            ${same.length ? `<details><summary>${same.length} 项不变</summary>${list(same)}</details>` : ''}
            <p class="writing-director-hint is-warning" id="writing-rebind-warning">确认后会更改整部作品，包括全部分支和检查点，不能撤销。需要保留原绑定时，请先在「导出作品与正文」中点「导出作品 JSON」。</p>
            <div class="row-actions">
                <button type="button" class="primary-button" data-rebind-action="confirm" aria-describedby="writing-rebind-warning">确认调整素材</button>
                <button type="button" class="secondary-button" data-rebind-action="close" data-rebind="cancel">取消调整</button>
            </div>
        </div>`;
}

export function renderRebindError(message, reload) {
    return `
        <div class="writing-error" role="alert">${escapeHtml(message)}
            ${reload ? '<button type="button" class="secondary-button" data-rebind-action="reload">重新载入作品</button>' : ''}
        </div>`;
}
