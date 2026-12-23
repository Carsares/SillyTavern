import { getEffectiveConnection } from '../core/connection-labels.js';
import { escapeHtml } from '../core/utils.js';

export function createTopbar({ state, elements, getProviderInfo }) {
    // Overlays anchored below the topbar (context drawer, top-placed toasts) read its live height,
    // which changes when the narrow layout wraps the search box onto a second row
    function observeTopbarHeight() {
        const topbar = elements.topbar;
        if (!topbar) {
            return;
        }

        const applyHeight = () => {
            document.documentElement.style.setProperty('--modern-topbar-height', `${Math.ceil(topbar.getBoundingClientRect().height)}px`);
        };
        applyHeight();
        if (typeof ResizeObserver === 'function') {
            new ResizeObserver(applyHeight).observe(topbar);
        } else {
            window.addEventListener('resize', applyHeight);
        }
    }

    function getStatusTitle(connectionTitle) {
        if (state.loading) {
            return '正在读取 SillyTavern 数据';
        }
        if (state.errors.length) {
            const keys = [...new Set(state.errors.map(error => error.key))].join('、');
            return `部分数据读取失败：${keys}\n${connectionTitle}`;
        }
        return connectionTitle;
    }

    function renderStatus() {
        // main_api alone ("openai") hides which provider and model generation actually uses
        const connection = getEffectiveConnection(state.settings || {}, getProviderInfo());
        const isError = state.errors.length > 0;
        // 作品有自己的模型连接。创作页在这里标明显示的是聊天连接，避免与作品默认混淆。
        const chatOnly = state.route === 'writing' && !state.loading && !isError;
        const chatLabel = connection.mainApi ? `聊天 · ${connection.label}` : '聊天未选';
        const label = chatOnly ? chatLabel : state.loading ? '读取中' : isError ? '部分失败' : connection.label;
        const dotClass = state.loading ? 'muted' : (isError ? 'warning' : (connection.mainApi ? '' : 'muted'));
        elements.connectionStatus.title = chatOnly
            ? `酒馆聊天使用的连接。作品使用「资料」中的模型连接，导演可在「本次使用」另选。${connection.mainApi ? '' : connection.label}\n${connection.title}`
            : getStatusTitle(connection.title);
        elements.connectionStatus.innerHTML = `
            <span class="dot ${dotClass}"></span>
            <span>${escapeHtml(label)}</span>
        `;
    }

    observeTopbarHeight();

    return { renderStatus };
}
