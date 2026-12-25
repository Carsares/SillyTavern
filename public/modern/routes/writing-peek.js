import { filterCmdKScenes, renderCmdKDialog, renderGhostPeek, renderPeekPane } from '../components/writing-peek.js';

export function createPeekController({ find, view, jumpToScene }) {
    let peekSceneId = '';
    let peekOpener = null;
    let cmdkOpen = false;
    let cmdkQuery = '';
    let cmdkIndex = 0;
    let cmdkOpener = null;

    const ghostSlot = () => find('[data-writing-ghost-peek-slot]');
    const peekHost = () => find('[data-writing-peek-host]');
    const cmdkHost = () => find('[data-wave5b-cmdk-host]');

    function renderGhost() {
        const slot = ghostSlot();
        if (!slot) return;
        const work = view.draft;
        if (!work?.id) {
            slot.innerHTML = '';
            slot.hidden = true;
            return;
        }
        const wasOpen = Boolean(slot.querySelector?.('[data-writing-ghost-peek]')?.open);
        const html = renderGhostPeek(work.writing);
        if (!html) {
            slot.innerHTML = '';
            slot.hidden = true;
            return;
        }
        slot.hidden = false;
        slot.innerHTML = html;
        if (wasOpen) {
            const details = slot.querySelector?.('[data-writing-ghost-peek]');
            if (details) details.open = true;
        }
    }

    function renderPeek() {
        const host = peekHost();
        const editor = find('.writing-editor');
        const work = view.draft;
        if (!host) return;
        const valid = Boolean(
            work?.id
            && peekSceneId
            && work.writing.scenes.some(scene => scene.id === peekSceneId),
        );
        if (!valid) {
            peekSceneId = '';
            host.innerHTML = '';
            host.hidden = true;
            editor?.classList?.remove?.('has-peek-pane');
            return;
        }
        host.hidden = false;
        host.innerHTML = renderPeekPane(work.writing, peekSceneId);
        editor?.classList?.add?.('has-peek-pane');
    }

    function renderCmdK({ focusInput = false } = {}) {
        const host = cmdkHost();
        if (!host) return;
        const work = view.draft;
        if (!cmdkOpen || !work?.id) {
            host.innerHTML = '';
            host.hidden = true;
            return;
        }
        host.hidden = false;
        host.innerHTML = renderCmdKDialog(work.writing, { query: cmdkQuery, selectedIndex: cmdkIndex });
        if (focusInput) {
            const input = host.querySelector('[data-cmdk-input]');
            if (input) {
                input.focus({ preventScroll: true });
                input.setSelectionRange(input.value.length, input.value.length);
            }
        }
    }

    function updateCmdKListOnly() {
        const host = cmdkHost();
        const work = view.draft;
        if (!host || !cmdkOpen || !work?.id) return;
        const matches = filterCmdKScenes(work.writing.scenes, cmdkQuery);
        cmdkIndex = matches.length ? Math.max(0, Math.min(cmdkIndex, matches.length - 1)) : 0;
        const list = host.querySelector('.writing-cmdk-list');
        if (!list) return renderCmdK({ focusInput: true });
        const temp = host.ownerDocument.createElement('div');
        temp.innerHTML = renderCmdKDialog(work.writing, { query: cmdkQuery, selectedIndex: cmdkIndex });
        const nextList = temp.querySelector('.writing-cmdk-list');
        if (nextList) list.replaceWith(nextList);
    }

    // Purely read-only: NEVER touches activeSceneId, dirty, edits, textarea value/selection, or planFingerprint!
    function openPeek(sceneId, triggerEl = null) {
        const work = view.draft;
        if (!work?.id || !work.writing.scenes.some(scene => scene.id === sceneId)) return false;
        if (peekSceneId !== sceneId) {
            peekOpener = triggerEl || peekOpener;
        }
        peekSceneId = sceneId;
        renderPeek();
        return true;
    }

    function closePeek({ restoreFocus = false } = {}) {
        if (!peekSceneId) return false;
        const returnTo = peekOpener;
        const focusInsidePeek = Boolean(peekHost()?.contains(document.activeElement));
        peekSceneId = '';
        peekOpener = null;
        renderPeek();
        if (restoreFocus && focusInsidePeek && returnTo?.isConnected && returnTo.tagName !== 'TEXTAREA') {
            returnTo.focus({ preventScroll: true });
        }
        return true;
    }

    function openCmdK(triggerEl = null) {
        if (!view.draft?.id) return false;
        cmdkOpener = triggerEl || document.activeElement;
        cmdkOpen = true;
        cmdkQuery = '';
        cmdkIndex = 0;
        renderCmdK({ focusInput: true });
        return true;
    }

    function closeCmdK({ restoreFocus = true } = {}) {
        if (!cmdkOpen) return false;
        const returnTo = cmdkOpener;
        cmdkOpen = false;
        cmdkQuery = '';
        cmdkIndex = 0;
        cmdkOpener = null;
        renderCmdK();
        if (restoreFocus && returnTo?.isConnected) {
            returnTo.focus({ preventScroll: true });
        }
        return true;
    }

    function reset() {
        peekSceneId = '';
        peekOpener = null;
        cmdkOpen = false;
        cmdkQuery = '';
        cmdkIndex = 0;
        cmdkOpener = null;
        renderGhost();
        renderPeek();
        renderCmdK();
    }

    function handleClick(event) {
        const target = event.target;
        if (target?.dataset?.wave5bBackdrop === 'cmdk') {
            closeCmdK({ restoreFocus: true });
            return true;
        }
        if (target?.dataset?.wave5bBackdrop === 'peek') {
            closePeek({ restoreFocus: true });
            return true;
        }
        const btn = target?.closest?.('button');
        if (!btn) return false;
        if (btn.hasAttribute('data-writing-cmdk-open')) {
            openCmdK(btn);
            return true;
        }
        if (btn.hasAttribute('data-cmdk-close')) {
            closeCmdK({ restoreFocus: true });
            return true;
        }
        if (btn.dataset.cmdkScene) {
            const targetSceneId = btn.dataset.cmdkScene;
            closeCmdK({ restoreFocus: false });
            jumpToScene?.(targetSceneId);
            return true;
        }
        if (btn.dataset.peekOpen) {
            openPeek(btn.dataset.peekOpen, btn);
            return true;
        }
        if (btn.hasAttribute('data-peek-close')) {
            closePeek({ restoreFocus: true });
            return true;
        }
        return false;
    }

    function handleChange(target) {
        if (target?.hasAttribute?.('data-peek-select')) {
            openPeek(target.value);
            return true;
        }
        return false;
    }

    function handleInput(target) {
        if (target?.hasAttribute?.('data-cmdk-input')) {
            cmdkQuery = target.value;
            cmdkIndex = 0;
            updateCmdKListOnly();
            return true;
        }
        return false;
    }

    function handleCmdKKeydown(event) {
        if (cmdkOpen) {
            if (event.isComposing || event.keyCode === 229) return false;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeCmdK({ restoreFocus: true });
                return true;
            }
            const matches = filterCmdKScenes(view.draft?.writing?.scenes, cmdkQuery);
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                if (matches.length) {
                    cmdkIndex = (cmdkIndex + 1) % matches.length;
                    updateCmdKListOnly();
                }
                return true;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                if (matches.length) {
                    cmdkIndex = (cmdkIndex - 1 + matches.length) % matches.length;
                    updateCmdKListOnly();
                }
                return true;
            }
            if (event.key === 'Enter') {
                event.preventDefault();
                const chosen = matches[cmdkIndex] || matches[0];
                if (chosen) {
                    closeCmdK({ restoreFocus: false });
                    jumpToScene?.(chosen.scene.id);
                }
                return true;
            }
            return false;
        }

        if (view.draft?.id && !event.isComposing && event.keyCode !== 229 && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault();
            event.stopPropagation();
            openCmdK();
            return true;
        }

        return false;
    }

    function handlePeekKeydown(event) {
        if (event.isComposing || event.keyCode === 229) return false;
        if (peekSceneId && event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closePeek({ restoreFocus: true });
            return true;
        }
        return false;
    }

    function handleKeydown(event) {
        return handleCmdKKeydown(event) || handlePeekKeydown(event);
    }

    return {
        renderGhost,
        renderPeek,
        openPeek,
        closePeek,
        openCmdK,
        closeCmdK,
        reset,
        handleClick,
        handleChange,
        handleInput,
        handleCmdKKeydown,
        handlePeekKeydown,
        handleKeydown,
        get peekSceneId() { return peekSceneId; },
        get cmdkOpen() { return cmdkOpen; },
    };
}
