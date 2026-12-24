import { deslopCacheKey, findStyleHints, verifyRewriteTarget } from '../actions/writing-deslop.js';
import { renderDeslopItems, renderDeslopPreview } from '../components/writing-deslop.js';
import { escapeHtml } from '../core/utils.js';

function setText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
}

/**
 * 纯本地文风自查控制器（挂载于审稿页签内）。
 * 严格遵循：仅保存后扫描、折叠面板懒渲染、只读定位不切场不改稿、带去重写仅预填绝不自动发请求。
 */
export function createDeslopController({
    find,
    view,
    locked = () => '',
    addAllowLiteral = () => {},
    prepareRewrite = () => {},
    switchSceneForRewrite = () => {},
    confirmFn = msg => (typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm(msg) : false),
    scanHints = findStyleHints,
}) {
    const part = name => find(`[data-deslop="${name}"]`);

    let cachedKey = '';
    let hints = [];
    let preview = null;
    let errorMessage = '';
    let dirtyRender = false;
    let boundPanel = null;
    let panelToggleHandler = null;
    let boundReviewPanel = null;
    let reviewObserver = null;

    function isPanelVisible() {
        const panel = part('panel');
        if (!panel || !panel.open || panel.hidden) return false;
        if (typeof panel.closest === 'function' && panel.closest('[hidden]')) return false;
        const reviewPanel = find('#writing-panel-review');
        if (reviewPanel && reviewPanel.hidden) return false;
        return true;
    }

    function unbindPanel() {
        if (boundPanel && panelToggleHandler && typeof boundPanel.removeEventListener === 'function') {
            boundPanel.removeEventListener('toggle', panelToggleHandler);
        }
        boundPanel = null;
        panelToggleHandler = null;
        if (reviewObserver) {
            reviewObserver.disconnect();
            reviewObserver = null;
        }
        boundReviewPanel = null;
    }

    function flushIfVisible() {
        if (!isPanelVisible()) return;
        if (!dirtyRender) return;
        dirtyRender = false;
        renderNow();
    }

    function bindPanel() {
        unbindPanel();
        const panel = part('panel');
        boundPanel = panel || null;
        if (boundPanel && typeof boundPanel.addEventListener === 'function') {
            panelToggleHandler = () => {
                flushIfVisible();
            };
            boundPanel.addEventListener('toggle', panelToggleHandler);
        }
        const reviewPanel = (typeof panel?.closest === 'function' ? panel.closest('#writing-panel-review') : null)
            || find('#writing-panel-review');
        boundReviewPanel = reviewPanel || null;
        if (boundReviewPanel && typeof MutationObserver === 'function' && typeof boundReviewPanel.nodeType === 'number') {
            reviewObserver = new MutationObserver(() => {
                flushIfVisible();
            });
            reviewObserver.observe(boundReviewPanel, { attributes: true, attributeFilter: ['hidden'] });
        }
    }

    function showError(message) {
        errorMessage = message || '';
        if (!isPanelVisible()) {
            dirtyRender = true;
            return;
        }
        const el = part('error');
        if (el) {
            el.innerHTML = errorMessage
                ? `<div class="writing-error" role="alert">${escapeHtml(errorMessage)}</div>`
                : '';
        }
    }

    function renderPreview() {
        if (!isPanelVisible()) {
            dirtyRender = true;
            return;
        }
        const el = part('preview');
        if (!el) return;
        el.hidden = !preview;
        el.innerHTML = preview ? renderDeslopPreview(preview.scene, preview.hint) : '';
    }

    function clearCache() {
        cachedKey = '';
        hints = [];
        preview = null;
    }

    function renderNow() {
        const draft = view.draft?.id ? view.draft : null;
        const summaryEl = part('summary');
        const statusEl = part('status');
        const listEl = part('list');

        if (!draft) {
            clearCache();
            setText(summaryEl, '');
            setText(statusEl, '当前没有打开的作品。');
            if (listEl) listEl.innerHTML = '';
            showError('');
            renderPreview();
            return;
        }

        if (view.conflict) {
            clearCache();
            setText(summaryEl, '');
            setText(statusEl, '请先处理版本冲突。');
            if (listEl) listEl.innerHTML = '';
            showError(errorMessage);
            renderPreview();
            return;
        }

        if (view.dirty) {
            clearCache();
            setText(summaryEl, '待保存');
            setText(statusEl, '保存作品后自动更新本地文风自查。');
            if (listEl) listEl.innerHTML = '';
            showError(errorMessage);
            renderPreview();
            return;
        }

        const key = deslopCacheKey(draft);
        if (key !== cachedKey) {
            hints = scanHints(draft.writing);
            cachedKey = key;
            preview = null;
        }

        setText(summaryEl, hints.length ? `${hints.length} 处提示` : '无提示');
        setText(statusEl, hints.length ? `共发现 ${hints.length} 处高频模板腔提示（仅供参考）。` : '未发现高频模板腔。');
        if (listEl) listEl.innerHTML = renderDeslopItems(hints);
        showError(errorMessage);
        renderPreview();
    }

    function refresh() {
        const draft = view.draft?.id ? view.draft : null;
        if (!draft || view.dirty || view.conflict) {
            clearCache();
        } else if (cachedKey && deslopCacheKey(draft) !== cachedKey) {
            clearCache();
        }

        if (!isPanelVisible()) {
            dirtyRender = true;
            return;
        }
        dirtyRender = false;
        renderNow();
    }

    function open() {
        unbindPanel();
        bindPanel();
        refresh();
    }

    function reset() {
        unbindPanel();
        clearCache();
        errorMessage = '';
        dirtyRender = false;
        if (isPanelVisible()) {
            setText(part('summary'), '');
            setText(part('status'), '');
            const listEl = part('list');
            if (listEl) listEl.innerHTML = '';
            showError('');
            renderPreview();
        }
    }

    function dispose() {
        reset();
    }

    function resolveHint(target) {
        const index = Number(target?.dataset?.deslopIndex);
        if (!Number.isInteger(index) || index < 0 || index >= hints.length) return null;
        return hints[index];
    }

    function locate(target) {
        const draft = view.draft?.id ? view.draft : null;
        if (!draft || view.dirty || view.conflict) return;
        const hint = resolveHint(target);
        if (!hint) return;
        const scene = draft.writing?.scenes?.find(item => item.id === hint.sceneId);
        if (!scene) return;
        preview = { scene, hint };
        showError('');
        renderPreview();
    }

    async function allow(target) {
        const draft = view.draft?.id ? view.draft : null;
        if (!draft || view.conflict) return;
        const hint = resolveHint(target);
        if (!hint) return;
        try {
            const result = await addAllowLiteral(hint.quote);
            if (typeof result === 'string' && result) {
                showError(result);
                return;
            }
            if (result && result.ok === false) {
                showError(result.error || result.reason || '无法加入本作保留词。');
                return;
            }
            errorMessage = '';
            cachedKey = '';
            preview = null;
            refresh();
        } catch (err) {
            showError(err?.message || '无法加入本作保留词。');
        }
    }

    async function rewrite(target) {
        const draft = view.draft?.id ? view.draft : null;
        if (!draft) return;
        const lockReason = locked();
        if (lockReason) {
            showError(lockReason);
            return;
        }
        if (view.conflict) {
            showError('请先处理版本冲突。');
            return;
        }
        if (view.dirty) {
            showError('有未保存的修改，请先保存作品后再带去重写。');
            return;
        }
        const hint = resolveHint(target);
        if (!hint) return;
        const scene = draft.writing?.scenes?.find(item => item.id === hint.sceneId);
        const verification = verifyRewriteTarget({
            scene,
            expectedSceneId: hint.sceneId,
            expectedRevision: draft.contentRevision,
            actualRevision: draft.contentRevision,
            expectedParagraph: hint.paragraph,
            range: { start: hint.paragraphStart, end: hint.paragraphEnd },
            expectedSlice: hint.paragraph,
        });
        if (!verification.ok) {
            showError(verification.reason);
            return;
        }

        if (hint.sceneId !== draft.writing.activeSceneId) {
            const sceneName = scene.title || '未命名场景';
            const confirmed = confirmFn(`该条提示位于其他场景「${sceneName}」，是否切换到该场景并预填选区重写？（不会自动发送模型请求）`);
            if (!confirmed) return;
            await switchSceneForRewrite(hint.sceneId);
        }

        showError('');
        await prepareRewrite({
            sceneId: hint.sceneId,
            start: hint.paragraphStart,
            end: hint.paragraphEnd,
            expectedSlice: hint.paragraph,
            expectedRevision: draft.contentRevision,
            instruction: hint.question,
        });
    }

    async function handleAction(action, target) {
        if (action === 'locate') {
            locate(target);
        } else if (action === 'close-preview') {
            preview = null;
            renderPreview();
        } else if (action === 'allow') {
            await allow(target);
        } else if (action === 'rewrite') {
            await rewrite(target);
        }
    }

    return {
        open,
        refresh,
        handleAction,
        reset,
        dispose,
        get pending() { return false; },
    };
}
