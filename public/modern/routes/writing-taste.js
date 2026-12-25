import { nonempty } from '../../shared/conversation/writing-workflow.js';
import {
    DEFAULT_TASTE_PROFILE,
    TASTE_MAX_CHARS,
    countTasteChars,
    readTasteState,
    tasteError,
    writeTasteToWriting,
} from '../actions/writing-taste.js';
import { renderTastePanelBody } from '../components/writing-taste.js';

/**
 * Manages the collapsible Taste panel (`<details data-taste="panel">`) in the Review tab.
 * Lazy-renders body ONLY when expanded (`toggle` event); keeps body completely empty when closed.
 */
export function createTasteController({
    find,
    view,
    changed,
    refresh: onRefresh,
    confirmFn = message => window.confirm(message),
} = {}) {
    let invalidInput = false;
    let error = '';
    let notice = '';
    let boundPanel = null;
    let panelToggleHandler = null;

    const panel = () => find('[data-taste="panel"]');
    const body = () => find('[data-taste="body"]');
    const summaryEl = () => find('[data-taste="summary"]');

    function unbindPanel() {
        if (boundPanel && panelToggleHandler && typeof boundPanel.removeEventListener === 'function') {
            boundPanel.removeEventListener('toggle', panelToggleHandler);
        }
        boundPanel = null;
        panelToggleHandler = null;
    }

    function updateSummary() {
        const el = summaryEl();
        if (!el) return;
        const work = view.draft;
        if (!work?.writing) {
            el.textContent = '';
            return;
        }
        const state = readTasteState(work.writing);
        if (state.legacy) el.textContent = '旧版只读';
        else if (!state.configured) el.textContent = '未配置';
        else if (invalidInput) el.textContent = '待修正';
        else el.textContent = state.taste.enabled ? '已启用' : '未启用';
    }

    function renderBody() {
        if (invalidInput) return;
        const host = body();
        const work = view.draft;
        if (!host) return;
        if (!work?.writing) {
            host.innerHTML = renderTastePanelBody({});
            return;
        }
        const tasteState = readTasteState(work.writing);
        host.innerHTML = renderTastePanelBody({ tasteState, error, notice });
    }

    function clearBody() {
        const host = body();
        if (host) host.innerHTML = '';
    }

    function bindPanel() {
        unbindPanel();
        const el = panel();
        boundPanel = el || null;
        if (boundPanel && typeof boundPanel.addEventListener === 'function') {
            panelToggleHandler = () => {
                if (boundPanel?.open) {
                    renderBody();
                } else if (!invalidInput) {
                    clearBody();
                }
            };
            boundPanel.addEventListener('toggle', panelToggleHandler);
        }
    }

    function open() {
        bindPanel();
        updateSummary();
        if (panel()?.open) renderBody();
        else clearBody();
    }

    function refresh() {
        updateSummary();
        if (panel()?.open) {
            if (!invalidInput) renderBody();
        } else if (!invalidInput) {
            clearBody();
        }
    }

    function reset() {
        unbindPanel();
        invalidInput = false;
        error = '';
        notice = '';
        clearBody();
        const el = summaryEl();
        if (el) el.textContent = '';
    }

    function updateStatus(nextError, nextNotice = '') {
        error = nextError || (invalidInput ? `个人口味标尺无效，最多 ${TASTE_MAX_CHARS} 字，且不能含控制字符或残缺代理对。` : '');
        notice = nextNotice;
        const statusEl = find('[data-taste="status"]');
        if (statusEl) {
            statusEl.textContent = error || notice;
            statusEl.classList?.toggle('is-warning', Boolean(error));
        }
    }

    function updateStateDesc() {
        const stateEl = find('[data-taste="state"]');
        const work = view.draft;
        if (!stateEl || !work?.writing) return;
        const state = readTasteState(work.writing);
        if (state.legacy) return;
        stateEl.textContent = !state.configured
            ? '当前未配置个人口味标尺。可载入默认标尺模板，或直接输入自定义标尺。'
            : state.taste.enabled
                ? '已启用 · 仅用于「只审稿」和「重审当前稿」的首审，不影响审稿结论。'
                : '已填写（当前关闭） · 勾选下方开关并保存作品后，才会在首审时参考。';
    }

    function handleInput(target) {
        if (!target || !view.draft?.writing) return false;
        const field = target.dataset?.tasteField;
        if (!field) return false;

        const state = readTasteState(view.draft.writing);
        if (state.legacy) return true;

        if (field === 'text') {
            const text = String(target.value ?? '');
            const count = countTasteChars(text);
            const shown = Number.isFinite(count) ? count : Array.from(text).length;
            const counter = find('[data-taste="count"]');
            if (counter) counter.textContent = `${shown}/${TASTE_MAX_CHARS}`;

            const enabledToggle = find('[data-taste-field="enabled"]');
            const clearBtn = find('[data-taste-action="clear"]');
            if (clearBtn) clearBtn.disabled = !text;

            if (!nonempty(text)) {
                invalidInput = false;
                writeTasteToWriting(view.draft.writing, null);
                if (enabledToggle) {
                    enabledToggle.checked = false;
                    enabledToggle.disabled = true;
                }
                updateSummary();
                updateStateDesc();
                updateStatus('', text === '' ? '已清空个人口味标尺，保存作品后生效。' : '');
                changed?.();
                onRefresh?.();
                return true;
            }

            const err = tasteError({ enabled: false, text });
            if (err) {
                invalidInput = true;
                if (enabledToggle) enabledToggle.disabled = true;
                updateSummary();
                updateStatus(err);
                changed?.();
                onRefresh?.();
                return true;
            }

            invalidInput = false;
            const prevEnabled = state.configured ? Boolean(state.taste.enabled) : false;
            writeTasteToWriting(view.draft.writing, { enabled: prevEnabled, text });
            if (enabledToggle) {
                enabledToggle.disabled = false;
                enabledToggle.checked = prevEnabled;
            }
            updateSummary();
            updateStateDesc();
            updateStatus('');
            changed?.();
            onRefresh?.();
            return true;
        }

        if (field === 'enabled') {
            if (invalidInput) {
                target.checked = false;
                target.disabled = true;
                updateStatus(`请先修正个人口味标尺中的超长内容或非法字符（最多 ${TASTE_MAX_CHARS} 字）。`);
                return true;
            }
            if (!state.configured || !nonempty(state.taste.text)) {
                target.checked = false;
                target.disabled = true;
                return true;
            }
            const nextEnabled = Boolean(target.checked);
            writeTasteToWriting(view.draft.writing, { enabled: nextEnabled, text: state.taste.text });
            updateSummary();
            updateStateDesc();
            updateStatus('', nextEnabled ? '已开启个人口味标尺，保存作品后将在首审生效。' : '已关闭个人口味标尺，保存作品后生效。');
            changed?.();
            onRefresh?.();
            return true;
        }

        return false;
    }

    function handleClick(target) {
        if (!target || !view.draft?.writing) return false;
        const action = target.dataset?.tasteAction;
        if (!action) return false;

        const state = readTasteState(view.draft.writing);

        if (action === 'load-default') {
            if (state.legacy) {
                if (!confirmFn('当前作品包含旧版个人口味标尺数据，载入默认标尺模板将覆盖原有内容，确定继续吗？')) return true;
            } else {
                const textEl = find('[data-taste-field="text"]');
                const currentText = textEl ? String(textEl.value ?? '') : state.taste.text;
                if (currentText.trim() && currentText !== DEFAULT_TASTE_PROFILE) {
                    if (!confirmFn('当前已有自定义的个人口味标尺内容，确定用默认标尺模板覆盖吗？')) return true;
                }
            }
            invalidInput = false;
            writeTasteToWriting(view.draft.writing, { enabled: false, text: DEFAULT_TASTE_PROFILE });
            error = '';
            notice = '已载入默认标尺模板（默认关闭，开启并保存后在首审生效）。';
            updateSummary();
            if (panel()?.open) renderBody();
            changed?.();
            onRefresh?.();
            return true;
        }

        if (action === 'clear' || action === 'clear-legacy') {
            if (action === 'clear-legacy' && !confirmFn('确定清空并移除旧版个人口味标尺扩展数据吗？')) return true;
            invalidInput = false;
            writeTasteToWriting(view.draft.writing, null);
            error = '';
            notice = '已清空个人口味标尺，保存作品后生效。';
            updateSummary();
            if (panel()?.open) renderBody();
            changed?.();
            onRefresh?.();
            return true;
        }

        return false;
    }

    return {
        open,
        refresh,
        reset,
        hasInvalidInput: () => Boolean(invalidInput),
        handleInput,
        handleClick,
    };
}
