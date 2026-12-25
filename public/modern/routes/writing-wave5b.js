import { createBudgetController } from './writing-budget.js';
import { createPeekController } from './writing-peek.js';

const MOBILE_DRAWER_MEDIA = '(max-width: 767px)';
const OVERLAY_HOST_SELECTOR = [
    '[data-wave5b-budget-host]',
    '[data-wave5b-cmdk-host]',
    '[data-writing-peek-host]',
    '[data-hunk-drawer]',
    '[data-wave5b-overlay]',
].join(', ');

export function createWave5b({ find, api, view, getDirector, getReview, chooseScene }) {
    let mobileToolsOpen = false;
    let mobileToolsOpener = null;

    const budget = createBudgetController({
        find,
        api,
        view,
        getSpec(scope) {
            if (scope === 'director') return getDirector()?.previewSpec?.() || null;
            if (scope === 'review') return getReview()?.previewSpec?.() || null;
            return null;
        },
    });

    const peek = createPeekController({
        find,
        view,
        jumpToScene(sceneId) {
            const btn = find(`[data-writing-scene="${CSS.escape(sceneId)}"]`);
            if (btn) chooseScene(btn);
        },
    });

    function syncMobileToolsDrawer() {
        const panel = find('.writing-settings');
        const backdrop = find('[data-wave5b-backdrop="tools"]');
        const head = find('[data-wave5b-tools-drawer-head]');
        const toggleBtn = find('[data-writing-action="tools"]');
        const isNarrow = typeof window !== 'undefined' && window.matchMedia?.(MOBILE_DRAWER_MEDIA).matches;
        const active = Boolean(mobileToolsOpen && isNarrow && view.draft?.id);
        if (panel) panel.classList?.toggle?.('is-mobile-drawer-open', active);
        if (backdrop) backdrop.hidden = !active;
        if (head) head.hidden = !active;
        if (toggleBtn) toggleBtn.setAttribute?.('aria-expanded', String(active));
        if (!isNarrow && mobileToolsOpen) {
            mobileToolsOpen = false;
            mobileToolsOpener = null;
        }
    }

    function openMobileTools(triggerEl = null) {
        if (!view.draft?.id) return false;
        const isNarrow = typeof window !== 'undefined' && window.matchMedia?.(MOBILE_DRAWER_MEDIA).matches;
        if (!isNarrow) return false;
        mobileToolsOpener = triggerEl || find('[data-writing-action="tools"]');
        mobileToolsOpen = true;
        syncMobileToolsDrawer();
        const closeBtn = find('[data-wave5b-action="close-tools"]');
        const activeTab = find('[data-writing-tab][aria-selected="true"]');
        (activeTab || closeBtn)?.focus?.({ preventScroll: true });
        return true;
    }

    function closeMobileTools({ restoreFocus = true } = {}) {
        if (!mobileToolsOpen) return false;
        const returnTo = mobileToolsOpener;
        mobileToolsOpen = false;
        mobileToolsOpener = null;
        syncMobileToolsDrawer();
        if (restoreFocus && returnTo?.isConnected) {
            returnTo.focus({ preventScroll: true });
        }
        return true;
    }

    const onResize = () => {
        if (mobileToolsOpen && !window.matchMedia?.(MOBILE_DRAWER_MEDIA).matches) {
            closeMobileTools({ restoreFocus: false });
        }
    };
    const onFocusIn = event => {
        if (!mobileToolsOpen) return;
        const panel = find('.writing-settings');
        const target = event.target;
        if (!panel || !(target instanceof Element) || panel.contains(target)) return;
        if (target.closest(OVERLAY_HOST_SELECTOR)) return;
        if (!target.matches('textarea, input, select, button, a[href], [tabindex="0"]')) return;
        closeMobileTools({ restoreFocus: false });
        target.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    };
    if (typeof window !== 'undefined') window.addEventListener('resize', onResize);
    if (typeof document !== 'undefined') document.addEventListener('focusin', onFocusIn);

    function setWork(work) {
        mobileToolsOpen = false;
        mobileToolsOpener = null;
        budget.setWork(work);
        peek.reset();
        syncMobileToolsDrawer();
    }

    function reset() {
        mobileToolsOpen = false;
        mobileToolsOpener = null;
        budget.reset();
        peek.reset();
        syncMobileToolsDrawer();
    }

    function onSceneShown() {
        peek.renderGhost();
        peek.renderPeek();
        budget.invalidateFingerprint();
    }

    function onDraftChanged() {
        budget.invalidateFingerprint();
        peek.renderGhost();
    }

    function handleClick(event) {
        const target = event.target;
        if (target?.dataset?.wave5bBackdrop === 'tools') {
            closeMobileTools({ restoreFocus: true });
            return true;
        }
        const btn = target?.closest?.('button');
        if (btn?.dataset?.wave5bAction === 'close-tools') {
            closeMobileTools({ restoreFocus: true });
            return true;
        }
        if (btn?.dataset?.writingAction === 'tools') {
            if (window.matchMedia?.(MOBILE_DRAWER_MEDIA).matches) {
                if (mobileToolsOpen) closeMobileTools({ restoreFocus: true });
                else openMobileTools(btn);
                return true;
            }
            return false;
        }
        if (budget.handleClick(event)) return true;
        if (peek.handleClick(event)) return true;
        const isHunkEvent = Boolean(
            target?.dataset?.wave5bBackdrop?.startsWith('hunk-')
            || btn?.dataset?.hunkScope
            || btn?.dataset?.hunkUndo,
        );
        if (isHunkEvent) {
            return (async () => {
                if (await getReview()?.handleHunkClick?.(event)) return true;
                if (await getDirector()?.handleHunkClick?.(event)) return true;
                return false;
            })();
        }
        return false;
    }

    function handleChange(target) {
        if (budget.handleChange(target)) return true;
        if (peek.handleChange(target)) return true;
        return false;
    }

    function handleInput(target) {
        if (peek.handleInput(target)) return true;
        return false;
    }

    function handleKeydown(event) {
        if (event.isComposing || event.keyCode === 229) return false;
        if (peek.handleCmdKKeydown(event)) return true;
        if (getReview()?.handleHunkKeydown?.(event)) return true;
        if (getDirector()?.handleHunkKeydown?.(event)) return true;
        if (budget.handleKeydown(event)) return true;
        if (peek.handlePeekKeydown(event)) return true;
        if (mobileToolsOpen && event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeMobileTools({ restoreFocus: true });
            return true;
        }
        return false;
    }

    function dispose() {
        if (typeof window !== 'undefined') window.removeEventListener('resize', onResize);
        if (typeof document !== 'undefined') document.removeEventListener('focusin', onFocusIn);
        reset();
    }

    return {
        budget,
        peek,
        setWork,
        reset,
        onSceneShown,
        onDraftChanged,
        openMobileTools,
        closeMobileTools,
        handleClick,
        handleChange,
        handleInput,
        handleKeydown,
        dispose,
    };
}
