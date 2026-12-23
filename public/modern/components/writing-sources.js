import { formatCharacterCreator } from '../actions/character-data.js';
import { escapeHtml, formatNumber, normalizeText } from '../core/utils.js';

const types = {
    characterIds: { label: '角色卡', icon: 'fa-address-card', search: '名称、文件名、作者或标签', route: 'characters', select: 'character' },
    worldbookIds: { label: '世界书', icon: 'fa-book-open', search: '名称或文件 ID', route: 'worldbooks', select: 'worldbook' },
};

export const sourcePageSize = 40;

// 沿用 Modern 的文件标识。世界书内的显示名称可能与文件名不同。
export function writingSources(state, selected = null) {
    const books = state.worldbooks.length ? state.worldbooks : (state.settingsBundle?.world_names || []).map(file_id => ({ file_id }));
    const characterIds = new Map();
    const worldbookIds = new Map();
    const cards = selected && new Set(selected.characterIds);
    const worlds = selected && new Set(selected.worldbookIds);
    for (const { avatar, name, data } of state.characters) {
        if (cards && characterIds.size === cards.size) break;
        if (!avatar || (cards && !cards.has(avatar))) continue;
        const label = name || data?.name || avatar;
        const author = formatCharacterCreator(data?.creator);
        characterIds.set(avatar, {
            label, detail: [avatar, author].filter(Boolean).join(' · '),
            search: selected ? '' : normalizeText([label, avatar, author, data?.tags].join(' ')),
        });
    }
    for (const { file_id, name } of books) {
        if (worlds && worldbookIds.size === worlds.size) break;
        if (!file_id || (worlds && !worlds.has(file_id))) continue;
        const label = name || file_id;
        worldbookIds.set(file_id, { label, detail: label === file_id ? '' : file_id, search: normalizeText(`${file_id} ${label}`) });
    }
    return { characterIds, worldbookIds };
}

export function renderPickers() {
    return Object.entries(types).map(([key, type]) => `
        <div class="writing-picker">
            <label class="field-label">
                <span><i class="fa-solid ${type.icon}" aria-hidden="true"></i> ${type.label} <span data-writing-count="${key}"></span></span>
                <input type="search" class="text-input" data-writing-search="${key}" aria-label="搜索${type.label}" placeholder="搜索${type.search}" autocomplete="off">
            </label>
            <div class="writing-chips" data-writing-chips="${key}"></div>
            <div class="writing-options" role="group" aria-label="可选${type.label}" data-writing-options="${key}"></div>
        </div>`).join('');
}

export function renderSourcePickers() {
    return `
        <section class="panel writing-pickers">
            <div>
                <h2 class="panel-title">选择素材 <span class="writing-muted">可选</span></h2>
                <p class="panel-subtitle">多张角色卡按勾选顺序组队，第一张为主角。预检会列出关联的世界书。</p>
            </div>
            ${renderPickers()}
        </section>`;
}

export function renderSourceOptions(key, choices, selected, query, limit) {
    const filter = normalizeText(query.trim());
    const rows = [];
    for (const [id, item] of choices) {
        if (filter && !item.search.includes(filter)) continue;
        if (rows.length === limit) {
            rows.push(`<button class="secondary-button compact-button" type="button" data-writing-more="${key}">显示更多${types[key].label}</button>`);
            break;
        }
        const card = key === 'characterIds';
        const supported = card ? /\.png$/i.test(id) : !/\.json$/i.test(id);
        rows.push(`
            <label class="writing-option">
                <input type="checkbox" data-writing-source="${key}" value="${escapeHtml(id)}" ${selected.includes(id) ? 'checked' : ''} ${supported ? '' : 'disabled'}>
                ${card && supported ? `<img src="/thumbnail?type=avatar&amp;file=${encodeURIComponent(id)}" width="32" height="36" alt="" loading="lazy">` : ''}
                <span>
                    <strong>${escapeHtml(item.label)}</strong>
                    ${item.detail ? `<small>${escapeHtml(item.detail)}</small>` : ''}
                    ${supported ? '' : '<small>文件格式不支持</small>'}
                </span>
            </label>`);
    }
    const empty = filter ? '没有匹配的素材' : `暂无${types[key].label}，可以直接写作`;
    return rows.join('') || `<p class="writing-muted">${empty}</p>`;
}

export function renderSourceChips(key, choices, ids) {
    return ids.map((id, index) => `
        <button type="button" class="writing-chip" data-writing-remove="${key}" data-writing-source-id="${escapeHtml(id)}" aria-label="移除${escapeHtml(id)}" title="${escapeHtml(id)}">
            ${key === 'characterIds' ? `${index + 1}. ` : ''}${escapeHtml(choices.get(id)?.label || id)}
            <i class="fa-solid fa-xmark" aria-hidden="true"></i>
        </button>`).join('');
}

export function renderSourceLinks(choices, sources) {
    const links = Object.entries(types).map(([key, type]) => sources[key].map(id => {
        const item = choices[key].get(id);
        if (!item) return `<span class="writing-muted">${escapeHtml(id)}（找不到原文件）</span>`;
        return `
            <button type="button" class="writing-link" data-writing-source-link data-command-route="${type.route}" data-command-select="${type.select}" data-command-id="${escapeHtml(id)}">
                <i class="fa-solid ${type.icon}" aria-hidden="true"></i>
                <span>${escapeHtml(item.label)}${item.detail ? `<small>${escapeHtml(item.detail)}</small>` : ''}</span>
                <i class="fa-solid fa-angle-right" aria-hidden="true"></i>
            </button>
            <button type="button" class="writing-link" data-transfer="source" data-source-key="${key}" data-source-id="${escapeHtml(id)}">导出${type.label} ${key === 'characterIds' ? 'PNG' : 'JSON'} · ${escapeHtml(item.label)}</button>`;
    }).join('')).join('');
    return links || '<p class="panel-subtitle">没有手动选择素材。</p>';
}

export function renderPreview({ characters, worldbooks, notices }, title = '预检通过') {
    const names = characters.map(item => escapeHtml(item.name)).join('、');
    const books = worldbooks.map(item => `${escapeHtml(item.name)}（${formatNumber(item.entryCount)} 条）`).join('、');
    return `
        <div class="writing-summary">
            <strong><i class="fa-solid fa-circle-check" aria-hidden="true"></i> ${title}</strong>
            <div>角色卡　${names || '未选择'}</div>
            <div>世界书　${books || '未选择'}</div>
            ${renderNotices(notices)}
        </div>`;
}

export function renderNotices(notices) {
    return notices?.length ? `<ul class="writing-notices">${notices.map(text => `<li>${escapeHtml(text)}</li>`).join('')}</ul>` : '';
}
