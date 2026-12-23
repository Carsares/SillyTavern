import { escapeHtml, formatNumber } from '../core/utils.js';

const characterFields = [['name', '姓名', 0], ['description', '描述', 3], ['personality', '性格', 2], ['scenario', '场景', 2]];
const entryFields = [['title', '标题', 0], ['keys', '关键词（每行一个）', 2], ['content', '正文', 3]];

function button(action, label, kind = 'secondary') {
    return `<button type="button" class="${kind}-button" data-extract-action="${action}">${label}</button>`;
}

export function renderExtract() {
    return `
        <details data-extract="panel">
            <summary>素材工坊 · 从原作提取</summary>
            <div class="writing-details writing-flow">
                <p class="writing-muted">点击「开始提取」后，下方原作全文、提取要求和固定格式说明会发送到所选模型。作品正文、简述、角色卡、世界书、考据和记忆不会发送。粘贴或加载文件不会自动发送。</p>
                <label>原作文本
                    <textarea class="text-input" rows="6" data-extract-field="source" spellcheck="false" placeholder="粘贴原作片段，长篇请分段提取…"></textarea>
                </label>
                <div class="row-actions">
                    ${button('file', '加载 TXT / MD')}
                    <span class="writing-muted" data-extract="length"></span>
                </div>
                <input type="file" hidden data-extract-field="file" accept=".txt,.md,text/plain,text/markdown" aria-label="原作纯文本">
                <label>提取要求（可选，会发送）
                    <textarea class="text-input" rows="2" maxlength="4000" data-extract-field="instructions" placeholder="例如：只提取雾港相关人物与地点"></textarea>
                </label>
                <label>提取模型
                    <select class="select-input" data-extract-field="connection"></select>
                </label>
                <div class="row-actions">
                    ${button('start', '开始提取', 'primary')}
                    ${button('retry', '检查状态')}
                    ${button('stop', '停止')}
                </div>
                <div class="writing-muted" data-extract="hint"></div>
                <div role="status" data-extract="status"></div>
                <div data-extract="raw"></div>
                <fieldset data-extract="result" class="writing-details" aria-label="提取结果" hidden>
                    <p class="writing-muted">候选不会自动保存。请对照引文核对，可先修改，再勾选要使用的项目。</p>
                    <div class="row-actions">
                        ${button('all', '全选')}${button('none', '全不选')}${button('discard', '清除结果')}
                    </div>
                    <div data-extract="stale" class="writing-error" role="alert" hidden>
                        <span>原作文本已修改，以下结果已过时，不能导入或导出。</span>
                        ${button('restore', '恢复提取时的原作')}
                    </div>
                    <div data-extract="items"></div>
                    <label data-extract="book">世界书名称
                        <input type="text" class="text-input" data-extract-field="book" maxlength="64">
                    </label>
                    <div class="row-actions">
                        ${button('import', '导入所选到酒馆库', 'primary')}
                        ${button('export-book', '导出所选世界书')}
                        ${button('bind', '带入「调整素材」')}
                    </div>
                    <p class="writing-muted">导入只在本地酒馆库新建文件，不覆盖同名素材，也不改动当前作品。导入后可带入「调整素材」，预览并确认后才会用于作品。</p>
                </fieldset>
            </div>
        </details>`;
}

// 引文和模型文本一律转义。item 由路由持有，编辑时不重绘，避免打断输入法。
export function renderExtractItem({ kind, value, selected, saved, error }, index) {
    const character = kind === 'character';
    const disabled = saved ? 'disabled' : '';
    const fields = (character ? characterFields : entryFields).map(([key, label, rows]) => {
        const text = escapeHtml(key === 'keys' ? value.keys.join('\n') : value[key]);
        const attributes = `class="text-input" data-extract-field="${key}" ${disabled}`;
        return `<label>${label}${rows ? `<textarea ${attributes} rows="${rows}">${text}</textarea>` : `<input type="text" ${attributes} maxlength="64" value="${text}">`}</label>`;
    }).join('');
    return `
        <div class="writing-details writing-compare">
            <label class="writing-check">
                <input type="checkbox" data-extract-field="selected" ${selected ? 'checked' : ''} ${disabled}>
                <span>${character ? '角色' : '词条'} · <strong data-extract-name="${index}">${escapeHtml(character ? value.name : value.title)}</strong></span>
            </label>
            <blockquote class="writing-review" aria-label="原作引文">${escapeHtml(value.quote)}</blockquote>
            <details>
                <summary>核对与编辑</summary>
                <div class="writing-details">${fields}</div>
            </details>
            <div class="row-actions">
                ${saved ? '' : button('revert', '还原提取内容')}
                ${character ? button('export-card', '导出角色卡 JSON') : ''}
            </div>
            <div role="status" data-extract-note="${index}">${escapeHtml(saved ? `已在酒馆库 · ${saved}` : error)}</div>
        </div>`;
}

export function renderExtractItems(items) {
    const list = kind => items.map((item, index) => item.kind === kind
        ? `<li data-extract-item="${index}">${renderExtractItem(item, index)}</li>` : '').join('');
    return [['character', '角色'], ['entry', '世界书词条']].map(([kind, label]) => {
        const count = items.filter(item => item.kind === kind).length;
        return count ? `<h3 class="writing-audit-title">${label} · ${formatNumber(count)}</h3><ul class="writing-audit-issues">${list(kind)}</ul>` : '';
    }).join('');
}

export function renderExtractRaw(text) {
    return text ? `<details><summary>查看模型原始返回</summary><div class="writing-result-text"><p>${escapeHtml(text)}</p></div></details>` : '';
}
