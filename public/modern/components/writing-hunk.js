import { applyHunkDecisions, buildHunks, sha256Hex } from '../actions/writing-hunk.js';
import { escapeHtml, formatNumber } from '../core/utils.js';

function renderLines(lines, emptyLabel) {
    if (!lines || !lines.length) {
        return `<div class="writing-hunk-empty">${escapeHtml(emptyLabel)}</div>`;
    }
    return `<pre class="writing-hunk-code">${escapeHtml(lines.join(''))}</pre>`;
}

export function renderHunkPanel({
    scope,
    plan,
    decisions,
    error = '',
    disabled = false,
    drawerOpen = false,
}) {
    if (!plan || plan.identical || !plan.hunks.length) return '';
    const total = plan.hunks.length;
    let accepted = 0;
    for (const hunk of plan.hunks) {
        if ((decisions[hunk.id] ?? hunk.decision ?? 'accept') === 'accept') accepted++;
    }
    const content = `
        <div class="writing-hunk-head">
            <div class="writing-hunk-summary" data-hunk-summary="${escapeHtml(scope)}">
                <strong>逐块裁决</strong>
                <span>共 ${formatNumber(total)} 处改动 · 已采纳 ${formatNumber(accepted)} 处</span>
                ${plan.boundedFallback ? '<span class="writing-muted">（改动较大，已合并为整块对比）</span>' : ''}
            </div>
            <div class="writing-hunk-bulk row-actions">
                <button type="button" class="secondary-button compact-button" data-hunk-scope="${escapeHtml(scope)}" data-hunk-action="accept-all" ${disabled ? 'disabled' : ''}>全部采纳</button>
                <button type="button" class="secondary-button compact-button" data-hunk-scope="${escapeHtml(scope)}" data-hunk-action="keep-all" ${disabled ? 'disabled' : ''}>全部保留</button>
                <button type="button" class="secondary-button compact-button" data-hunk-scope="${escapeHtml(scope)}" data-hunk-action="${drawerOpen ? 'close-drawer' : 'open-drawer'}">${drawerOpen ? '收起抽屉' : '抽屉视图'}</button>
            </div>
        </div>
        ${error ? `<div class="writing-error" data-hunk-error="${escapeHtml(scope)}" role="alert">${escapeHtml(error)}</div>` : ''}
        <ol class="writing-hunk-list" data-hunk-list="${escapeHtml(scope)}">
            ${plan.hunks.map((hunk, idx) => {
                const choice = decisions[hunk.id] ?? hunk.decision ?? 'accept';
                const isAccept = choice === 'accept';
                return `
                    <li class="writing-hunk-card ${isAccept ? 'is-accept' : 'is-keep'}" data-hunk-id="${escapeHtml(hunk.id)}">
                        <div class="writing-hunk-card-head">
                            <span class="writing-hunk-index">第 ${idx + 1} 块</span>
                            <div class="writing-hunk-decisions" role="group" aria-label="第 ${idx + 1} 块裁决">
                                <button type="button" class="secondary-button compact-button ${isAccept ? 'is-selected' : ''}" data-hunk-scope="${escapeHtml(scope)}" data-hunk-id="${escapeHtml(hunk.id)}" data-hunk-decision="accept" aria-pressed="${isAccept ? 'true' : 'false'}" ${disabled ? 'disabled' : ''}>采纳此块</button>
                                <button type="button" class="secondary-button compact-button ${!isAccept ? 'is-selected' : ''}" data-hunk-scope="${escapeHtml(scope)}" data-hunk-id="${escapeHtml(hunk.id)}" data-hunk-decision="keep" aria-pressed="${!isAccept ? 'true' : 'false'}" ${disabled ? 'disabled' : ''}>保留原句</button>
                            </div>
                        </div>
                        ${hunk.beforeContext?.length ? `<div class="writing-hunk-context">${escapeHtml(hunk.beforeContext.join(''))}</div>` : ''}
                        <div class="writing-hunk-grid">
                            <div class="writing-hunk-col is-orig">
                                <div class="writing-hunk-col-label">原文</div>
                                ${renderLines(hunk.originalLines, '（此处为新增）')}
                            </div>
                            <div class="writing-hunk-col is-prop">
                                <div class="writing-hunk-col-label">候选稿</div>
                                ${renderLines(hunk.proposedLines, '（此处为删除）')}
                            </div>
                        </div>
                        ${hunk.afterContext?.length ? `<div class="writing-hunk-context">${escapeHtml(hunk.afterContext.join(''))}</div>` : ''}
                    </li>`;
            }).join('')}
        </ol>
        <div class="writing-hunk-foot row-actions">
            <button type="button" class="primary-button compact-button" data-hunk-scope="${escapeHtml(scope)}" data-hunk-action="apply" ${disabled ? 'disabled' : ''}>应用逐块结果</button>
        </div>`;

    if (drawerOpen) {
        return `
            <div class="writing-wave5b-backdrop" data-wave5b-backdrop="hunk-${escapeHtml(scope)}"></div>
            <section class="writing-hunk-panel is-drawer" data-hunk-panel="${escapeHtml(scope)}" data-hunk-drawer="true" role="dialog" aria-modal="true" aria-label="逐块裁决抽屉" tabindex="-1">
                <div class="writing-drawer-handle" aria-hidden="true"></div>
                ${content}
            </section>`;
    }
    return `<section class="writing-hunk-panel" data-hunk-panel="${escapeHtml(scope)}" aria-label="逐块裁决">${content}</section>`;
}

function escapeAttrValue(value) {
    const str = String(value ?? '');
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
    return str.replace(/["\\]/g, '\\$&');
}

function captureHunkFocusSelector(host) {
    if (typeof document === 'undefined' || !host?.contains) return '';
    const active = document.activeElement;
    if (!active || !host.contains(active)) return '';
    const ds = active.dataset;
    if (ds?.hunkId && ds?.hunkDecision) {
        return `[data-hunk-id="${escapeAttrValue(ds.hunkId)}"][data-hunk-decision="${escapeAttrValue(ds.hunkDecision)}"]`;
    }
    if (ds?.hunkAction) {
        return `[data-hunk-action="${escapeAttrValue(ds.hunkAction)}"]`;
    }
    if (ds?.hunkPanel) {
        return `[data-hunk-panel="${escapeAttrValue(ds.hunkPanel)}"]`;
    }
    return '';
}

export function renderHunkUndoBar(scope, undo, { disabled = false, error = '' } = {}) {
    if (!undo) return '';
    return `
        <div class="writing-hunk-undo-bar" data-hunk-undo-bar="${escapeHtml(scope)}">
            <span class="writing-muted">已应用逐块采纳（${formatNumber(undo.acceptedCount)} / ${formatNumber(undo.totalCount)} 块）</span>
            <button type="button" class="secondary-button compact-button" data-hunk-scope="${escapeHtml(scope)}" data-hunk-undo="${escapeHtml(scope)}" ${disabled ? 'disabled' : ''}>
                <i class="fa-solid fa-rotate-left" aria-hidden="true"></i> 撤销本次逐块采纳
            </button>
            ${error ? `<div class="writing-error" data-hunk-undo-error="${escapeHtml(scope)}" role="alert">${escapeHtml(error)}</div>` : ''}
        </div>`;
}

/** Stateful controller for independent hunk adjudication & 1-step atomic undo per scope (review | director). */
export function createHunkController({ scope, find, getCurrentScene, canApply, canUndo = () => true, onApply, onUndo }) {
    let plan = null;
    let decisions = {};
    let baselineHash = '';
    let baselinePromise = null;
    let candidateSceneId = '';
    let error = '';
    let undoError = '';
    let undo = null;
    let drawerOpen = false;
    let drawerOpener = null;
    let lastDisabled = null;
    let seq = 0;

    const slot = () => find(`[data-hunk-slot="${scope}"]`);
    const undoSlot = () => find(`[data-hunk-undo-slot="${scope}"]`);

    function syncUndoVisibility() {
        const host = undoSlot();
        if (!host) return;
        const scene = getCurrentScene?.();
        const valid = Boolean(undo && scene && scene.id === undo.sceneId && scene.text === undo.after);
        if (!valid) {
            if (!host.hidden || host.innerHTML) {
                host.innerHTML = '';
                host.hidden = true;
            }
            return;
        }
        const nextHtml = renderHunkUndoBar(scope, undo, { disabled: !canUndo(), error: undoError });
        host.hidden = false;
        if (host.innerHTML !== nextHtml) {
            host.innerHTML = nextHtml;
        }
    }

    function render({ preserveFocus = true } = {}) {
        const host = slot();
        if (host) {
            if (!plan || plan.identical || !plan.hunks.length) {
                lastDisabled = null;
                host.innerHTML = '';
                host.hidden = true;
            } else {
                const prevPanelScroll = host.querySelector?.('.writing-hunk-panel')?.scrollTop ?? 0;
                const prevDrawerBodyScroll = host.querySelector?.('.writing-hunk-drawer-body')?.scrollTop ?? 0;
                const prevListScroll = host.querySelector?.('.writing-hunk-list')?.scrollTop ?? 0;
                const focusSelector = preserveFocus ? captureHunkFocusSelector(host) : '';
                const disabled = !canApply();
                lastDisabled = disabled;
                host.hidden = false;
                host.innerHTML = renderHunkPanel({
                    scope,
                    plan,
                    decisions,
                    error,
                    disabled,
                    drawerOpen,
                });
                const nextPanel = host.querySelector?.('.writing-hunk-panel');
                if (nextPanel && prevPanelScroll > 0) nextPanel.scrollTop = prevPanelScroll;
                const nextDrawerBody = host.querySelector?.('.writing-hunk-drawer-body');
                if (nextDrawerBody && prevDrawerBodyScroll > 0) nextDrawerBody.scrollTop = prevDrawerBodyScroll;
                const nextList = host.querySelector?.('.writing-hunk-list');
                if (nextList && prevListScroll > 0) nextList.scrollTop = prevListScroll;
                if (focusSelector) {
                    const target = host.querySelector?.(focusSelector);
                    if (target && !target.disabled) target.focus?.({ preventScroll: true });
                }
            }
        }
        syncUndoVisibility();
    }

    function syncState() {
        if (plan && !plan.identical && plan.hunks.length) {
            const nextDisabled = !canApply();
            if (nextDisabled !== lastDisabled) {
                render();
                return;
            }
        }
        syncUndoVisibility();
    }

    function setCandidate({ sceneId, originalText, proposedText } = {}) {
        seq++;
        const currentSeq = seq;
        error = '';
        drawerOpen = false;
        drawerOpener = null;
        if (typeof originalText !== 'string' || typeof proposedText !== 'string' || originalText === proposedText) {
            plan = null;
            decisions = {};
            baselineHash = '';
            baselinePromise = null;
            candidateSceneId = '';
            render({ preserveFocus: false });
            return;
        }
        plan = buildHunks(originalText, proposedText);
        decisions = Object.fromEntries(plan.hunks.map(h => [h.id, 'accept']));
        candidateSceneId = sceneId || '';
        baselineHash = '';
        baselinePromise = sha256Hex(originalText).then(hash => {
            if (currentSeq === seq) baselineHash = hash;
            return hash;
        });
        render({ preserveFocus: false });
    }

    function clearCandidate() {
        setCandidate({});
    }

    function resetAll() {
        undo = null;
        undoError = '';
        clearCandidate();
    }

    function closeDrawer({ restoreFocus = true } = {}) {
        if (!drawerOpen) return false;
        const returnTo = drawerOpener;
        drawerOpen = false;
        drawerOpener = null;
        render({ preserveFocus: false });
        if (restoreFocus) {
            const target = returnTo?.isConnected
                ? returnTo
                : slot()?.querySelector?.('[data-hunk-action="open-drawer"]');
            target?.focus?.({ preventScroll: true });
        }
        return true;
    }

    async function apply() {
        if (!plan || !canApply()) return false;
        const scene = getCurrentScene?.();
        if (!scene) return false;
        if (candidateSceneId && scene.id !== candidateSceneId) {
            error = '场景已切换，无法应用逐块采纳。';
            render();
            return false;
        }
        const hash = baselineHash || (baselinePromise ? await baselinePromise : '');
        try {
            const result = await applyHunkDecisions({
                currentText: scene.text,
                baselineHash: hash,
                plan,
                decisions,
            });
            const beforeText = scene.text;
            if (!result.changed) {
                error = '当前全部块均选择保留原句，正文未作改动。';
                render();
                return false;
            }
            const applied = await onApply(result.text, result);
            if (applied === false) return false;
            drawerOpen = false;
            drawerOpener = null;
            undoError = '';
            undo = {
                sceneId: scene.id,
                before: beforeText,
                after: result.text,
                acceptedCount: result.acceptedCount,
                totalCount: result.totalCount,
            };
            if (plan) clearCandidate();
            else syncUndoVisibility();
            return true;
        } catch (err) {
            error = err?.message || '应用逐块结果失败。';
            render();
            return false;
        }
    }

    async function performUndo() {
        if (!canUndo()) return false;
        const scene = getCurrentScene?.();
        if (!undo || !scene || scene.id !== undo.sceneId || scene.text !== undo.after) {
            undo = null;
            undoError = '';
            syncUndoVisibility();
            return false;
        }
        const savedUndo = undo;
        try {
            await onUndo(savedUndo.before, savedUndo);
        } catch (err) {
            undoError = err?.message || '撤销逐块采纳失败。';
            render();
            return false;
        }
        undo = null;
        undoError = '';
        error = '';
        syncUndoVisibility();
        return true;
    }

    async function handleClick(event) {
        const target = event.target;
        if (drawerOpen && target?.dataset?.wave5bBackdrop === `hunk-${scope}`) {
            closeDrawer({ restoreFocus: true });
            return true;
        }
        const btn = target?.closest?.('button');
        if (!btn) return false;
        if (btn.dataset.hunkUndo === scope) {
            await performUndo();
            return true;
        }
        if (btn.dataset.hunkScope !== scope) return false;
        const decision = btn.dataset.hunkDecision;
        if (decision && btn.dataset.hunkId && plan) {
            if (decision === 'accept' || decision === 'keep') {
                decisions[btn.dataset.hunkId] = decision;
                error = '';
                render();
            }
            return true;
        }
        const action = btn.dataset.hunkAction;
        if (action === 'accept-all' && plan) {
            for (const h of plan.hunks) decisions[h.id] = 'accept';
            error = '';
            render();
            return true;
        }
        if (action === 'keep-all' && plan) {
            for (const h of plan.hunks) decisions[h.id] = 'keep';
            error = '';
            render();
            return true;
        }
        if (action === 'open-drawer' && plan) {
            drawerOpener = btn;
            drawerOpen = true;
            render({ preserveFocus: false });
            find(`[data-hunk-panel="${scope}"]`)?.focus?.({ preventScroll: true });
            return true;
        }
        if (action === 'close-drawer') {
            closeDrawer({ restoreFocus: true });
            return true;
        }
        if (action === 'apply') {
            await apply();
            return true;
        }
        return false;
    }

    function handleKeydown(event) {
        if (!drawerOpen) return false;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeDrawer({ restoreFocus: true });
            return true;
        }
        return false;
    }

    return {
        setCandidate,
        clearCandidate,
        resetAll,
        render,
        syncState,
        syncUndoVisibility,
        closeDrawer,
        handleClick,
        handleKeydown,
        get isDrawerOpen() { return drawerOpen; },
        get hasUndo() { return Boolean(undo); },
    };
}
