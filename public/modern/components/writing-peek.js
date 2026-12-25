import { escapeHtml, formatNumber, normalizeText } from '../core/utils.js';

export const GHOST_PEEK_MAX_CHARS = 400;

export function sliceGhostPeekText(text, limit = GHOST_PEEK_MAX_CHARS) {
    if (typeof text !== 'string' || !text.trim()) return { text: '', truncated: false };
    const chars = Array.from(text);
    if (chars.length <= limit) return { text, truncated: false };
    return { text: chars.slice(-limit).join(''), truncated: true };
}

export function renderGhostPeek(writing) {
    const scenes = writing?.scenes;
    if (!Array.isArray(scenes) || scenes.length < 2) return '';
    const activeIndex = scenes.findIndex(scene => scene.id === writing.activeSceneId);
    if (activeIndex <= 0) return '';
    const prev = scenes[activeIndex - 1];
    const { text, truncated } = sliceGhostPeekText(prev?.text || '');
    if (!text) return '';
    return `
        <details class="writing-ghost-peek" data-writing-ghost-peek>
            <summary>前场衔接 · 第 ${activeIndex} 场末尾（最多 ${GHOST_PEEK_MAX_CHARS} 字）</summary>
            <div class="writing-ghost-peek-body" data-ghost-peek-text>${truncated ? '…' : ''}${escapeHtml(text)}</div>
        </details>`;
}

export function renderPeekPane(writing, peekSceneId) {
    const scenes = writing?.scenes;
    if (!peekSceneId || !Array.isArray(scenes)) return '';
    const index = scenes.findIndex(scene => scene.id === peekSceneId);
    if (index < 0) return '';
    const scene = scenes[index];
    const isActive = scene.id === writing.activeSceneId;
    return `
        <div class="writing-wave5b-backdrop is-peek-mobile" data-wave5b-backdrop="peek"></div>
        <aside class="writing-peek-pane" data-writing-peek-pane="${escapeHtml(scene.id)}" role="complementary" aria-label="只读场景对照">
            <div class="writing-drawer-handle" aria-hidden="true"></div>
            <header class="writing-peek-head">
                <div class="writing-peek-title-wrap">
                    <strong>只读对照 · 第 ${index + 1} 场</strong>
                    ${isActive ? '<span class="writing-kind">当前场</span>' : ''}
                </div>
                <div class="writing-peek-controls">
                    <select class="select-input writing-peek-select" data-peek-select aria-label="切换对照场景">
                        ${scenes.map((item, idx) => `
                            <option value="${escapeHtml(item.id)}" ${item.id === scene.id ? 'selected' : ''}>
                                ${idx + 1} · ${escapeHtml(item.title || '未命名场景')}${item.chapterTitle ? `（${escapeHtml(item.chapterTitle)}）` : ''}
                            </option>`).join('')}
                    </select>
                    <button type="button" class="secondary-button compact-button" data-peek-close aria-label="关闭只读对照">关闭</button>
                </div>
            </header>
            <div class="writing-peek-meta">
                <span>${escapeHtml(scene.title || '未命名场景')}</span>
                ${scene.chapterTitle ? `<span class="writing-muted">章：${escapeHtml(scene.chapterTitle)}</span>` : ''}
                <span class="writing-muted">${formatNumber((scene.text || '').length)} 字符 · 只读</span>
            </div>
            <div class="writing-peek-body" data-peek-body tabindex="0">${escapeHtml(scene.text || '（该场景暂无正文）')}</div>
        </aside>`;
}

export function filterCmdKScenes(scenes, query = '') {
    if (!Array.isArray(scenes)) return [];
    const q = normalizeText(String(query || '').trim());
    return scenes
        .map((scene, index) => ({ scene, index }))
        .filter(({ scene, index }) => {
            if (!q) return true;
            const haystack = normalizeText([
                String(index + 1),
                `第${index + 1}场`,
                scene.title || '未命名场景',
                scene.chapterTitle || '',
            ].join(' '));
            return haystack.includes(q);
        });
}

export function renderCmdKDialog(writing, { query = '', selectedIndex = 0 } = {}) {
    const matches = filterCmdKScenes(writing?.scenes, query);
    const clampedIndex = matches.length ? Math.max(0, Math.min(selectedIndex, matches.length - 1)) : -1;
    return `
        <div class="writing-wave5b-backdrop" data-wave5b-backdrop="cmdk"></div>
        <section class="writing-cmdk-dialog" data-writing-cmdk role="dialog" aria-modal="true" aria-labelledby="writing-cmdk-title">
            <header class="writing-cmdk-head">
                <h2 id="writing-cmdk-title">快速跳转场景 / 章节</h2>
                <button type="button" class="secondary-button compact-button" data-cmdk-close aria-label="关闭快速跳转">关闭</button>
            </header>
            <input type="search" class="text-input writing-cmdk-input" data-cmdk-input value="${escapeHtml(query)}" placeholder="输入场景标题、章标题或编号（如 2）…" aria-label="搜索场景或章节" autocomplete="off">
            <ul class="writing-cmdk-list" role="listbox" aria-label="匹配的场景">
                ${matches.length ? matches.map(({ scene, index }, idx) => {
                    const selected = idx === clampedIndex;
                    const current = scene.id === writing?.activeSceneId;
                    return `
                        <li>
                            <button type="button" class="writing-cmdk-item ${selected ? 'is-selected' : ''}" data-cmdk-scene="${escapeHtml(scene.id)}" role="option" aria-selected="${selected ? 'true' : 'false'}">
                                <span class="writing-cmdk-num">${index + 1}</span>
                                <span class="writing-cmdk-main">
                                    <strong>${escapeHtml(scene.title || '未命名场景')}</strong>
                                    ${scene.chapterTitle ? `<small class="writing-muted">${escapeHtml(scene.chapterTitle)}</small>` : ''}
                                </span>
                                ${current ? '<span class="writing-kind">当前</span>' : ''}
                            </button>
                        </li>`;
                }).join('') : '<li class="writing-cmdk-empty writing-muted">没有匹配的场景或章节。</li>'}
            </ul>
            <footer class="writing-cmdk-foot writing-muted">↑↓ 选择 · Enter 跳转 · Esc 关闭</footer>
        </section>`;
}
