import { isMemoryStale } from '../../shared/conversation/writing-memory.js';
import {
    MAX_PIN_MEMORY_SCENES,
    MUTEABLE_CATEGORIES,
    SLIM_MODES,
} from '../../shared/conversation/writing-overrides.js';
import { applyWritingSkills } from '../actions/writing-workflow.js';
import { writingProblem } from '../actions/writing.js';
import { formatFuelBarSummary, renderBudgetDrawer } from '../components/writing-budget.js';

const SCOPES = ['director', 'review'];
const MUTEABLE_SET = new Set(MUTEABLE_CATEGORIES);
const SLIM_SET = new Set(SLIM_MODES);
const ZERO_MEMORY_KINDS = new Set(['extract', 'starter', 'summarize']);

function filterEligiblePins(writing, spec, pinIds) {
    if (!Array.isArray(pinIds) || !pinIds.length) return [];
    if (!writing || !Array.isArray(writing.scenes) || !spec?.sceneId) return [];
    if (ZERO_MEMORY_KINDS.has(spec.kind)) return [];
    const currentIndex = writing.scenes.findIndex(scene => scene.id === spec.sceneId);
    if (currentIndex <= 0) return [];
    const actorId = spec.actorId || '';
    const publicOnly = !actorId && Boolean(writing.research?.strict) && ['rewrite', 'plan'].includes(spec.kind);
    const eligible = new Set();
    for (let index = 0; index < currentIndex; index++) {
        const scene = writing.scenes[index];
        const memory = scene?.memory;
        if (!memory || typeof memory.text !== 'string' || !memory.text.trim()) continue;
        if (isMemoryStale(memory, scene.text)) continue;
        const visible = memory.visibleTo === null
            || (!publicOnly && (!actorId || (Array.isArray(memory.visibleTo) && memory.visibleTo.includes(actorId))));
        if (visible) eligible.add(scene.id);
    }
    return pinIds.filter(id => eligible.has(id));
}

function emptyOverrides() {
    return { slimMode: 'none', muteCategories: [], pinMemorySceneIds: [] };
}

function emptyScopeState() {
    return {
        overrides: emptyOverrides(),
        preview: null,
        previewMatch: null,
        fingerprintValid: false,
        loading: false,
        error: '',
        driftNotice: '',
        seq: 0,
    };
}

function hasActiveOverrides(overrides) {
    if (!overrides) return false;
    return overrides.slimMode !== 'none'
        || (overrides.muteCategories?.length || 0) > 0
        || (overrides.pinMemorySceneIds?.length || 0) > 0;
}

function buildOverridesPayload(overrides) {
    if (!hasActiveOverrides(overrides)) return undefined;
    const payload = {};
    if (overrides.slimMode !== 'none') payload.slimMode = overrides.slimMode;
    if (overrides.muteCategories.length) payload.muteCategories = [...overrides.muteCategories].sort();
    if (overrides.pinMemorySceneIds.length) payload.pinMemorySceneIds = [...overrides.pinMemorySceneIds];
    return payload;
}

function escapeAttrValue(value) {
    const str = String(value ?? '');
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
    return str.replace(/["\\]/g, '\\$&');
}

function captureBudgetFocusSelector(slot) {
    if (typeof document === 'undefined' || !slot?.contains) return '';
    const active = document.activeElement;
    if (!active || !slot.contains(active)) return '';
    const ds = active.dataset;
    if (ds?.budgetSlim) return `[data-budget-slim="${escapeAttrValue(ds.budgetSlim)}"]`;
    if (ds?.budgetMute) return `[data-budget-mute="${escapeAttrValue(ds.budgetMute)}"]`;
    if (ds?.budgetPin) return `[data-budget-pin="${escapeAttrValue(ds.budgetPin)}"]`;
    if (ds?.budgetAction) return `[data-budget-action="${escapeAttrValue(ds.budgetAction)}"]`;
    if (ds?.budgetDrawer) return `[data-budget-drawer="${escapeAttrValue(ds.budgetDrawer)}"]`;
    return '';
}

export function createBudgetController({ find, api, view, getSpec }) {
    const states = {
        director: emptyScopeState(),
        review: emptyScopeState(),
    };
    let openScope = null;
    let opener = null;
    let workId = '';
    let pendingFocusSelector = '';

    const host = () => find('[data-wave5b-budget-host]');

    function syncFuelBar(scope) {
        const bar = find(`[data-writing-budget-bar="${scope}"]`);
        const driftEl = find(`[data-budget-drift="${scope}"]`);
        const st = states[scope];
        if (bar) {
            const activeOv = hasActiveOverrides(st.overrides);
            const summary = formatFuelBarSummary({
                preview: st.preview,
                loading: st.loading,
                error: st.error,
                hasOverrides: activeOv,
            });
            const labelEl = bar.querySelector?.('[data-budget-label]');
            const fillEl = bar.querySelector?.('[data-budget-fill]');
            if (labelEl) labelEl.textContent = summary.text;
            if (fillEl?.style) fillEl.style.width = `${summary.pct}%`;
            bar.classList?.toggle?.('is-warning', summary.warning);
            bar.setAttribute?.('aria-expanded', String(openScope === scope));
            if (bar.dataset) bar.dataset.planFingerprint = st.fingerprintValid && st.preview?.planFingerprint ? st.preview.planFingerprint : '';
        }
        if (driftEl) {
            driftEl.textContent = st.driftNotice || '';
            driftEl.hidden = !st.driftNotice;
        }
    }

    function renderDrawer() {
        const slot = host();
        if (!slot) return;
        if (!openScope || !view.draft?.id) {
            pendingFocusSelector = '';
            slot.innerHTML = '';
            slot.hidden = true;
            return;
        }
        const st = states[openScope];
        const prevScrollTop = slot.querySelector?.('.writing-budget-drawer-body')?.scrollTop ?? 0;
        const activeSelector = captureBudgetFocusSelector(slot);
        if (activeSelector) {
            pendingFocusSelector = activeSelector;
        } else if (typeof document !== 'undefined') {
            const active = document.activeElement;
            if (active && active !== document.body && active !== document.documentElement && !slot.contains?.(active)) {
                pendingFocusSelector = '';
            }
        }
        slot.hidden = false;
        slot.innerHTML = renderBudgetDrawer({
            scope: openScope,
            preview: st.preview,
            overrides: st.overrides,
            loading: st.loading,
            error: st.error,
            driftNotice: st.driftNotice,
            dirty: Boolean(view.dirty),
            hasOverrides: hasActiveOverrides(st.overrides),
        });
        const body = slot.querySelector?.('.writing-budget-drawer-body');
        if (body && prevScrollTop > 0) body.scrollTop = prevScrollTop;
        const restoreSelector = activeSelector || pendingFocusSelector;
        if (restoreSelector) {
            const target = slot.querySelector?.(restoreSelector);
            if (target && !target.disabled) {
                target.focus?.({ preventScroll: true });
                pendingFocusSelector = '';
            } else if (!st.loading) {
                pendingFocusSelector = '';
                slot.querySelector?.('[data-budget-drawer]')?.focus?.({ preventScroll: true });
            }
        }
    }

    function syncAll() {
        for (const scope of SCOPES) syncFuelBar(scope);
        renderDrawer();
    }

    function reset() {
        openScope = null;
        opener = null;
        pendingFocusSelector = '';
        workId = view.draft?.id || '';
        for (const scope of SCOPES) states[scope] = emptyScopeState();
        syncAll();
    }

    function setWork(work) {
        const nextId = work?.id || '';
        if (nextId !== workId || !nextId) {
            reset();
            workId = nextId;
        } else {
            invalidateFingerprint();
        }
    }

    function invalidateFingerprint(scope = null) {
        const targets = scope ? [scope] : SCOPES;
        for (const item of targets) {
            const st = states[item];
            st.fingerprintValid = false;
            st.previewMatch = null;
        }
        syncAll();
    }

    async function fetchPreview(scope, { keepDriftNotice = false } = {}) {
        const work = view.draft;
        const st = states[scope];
        if (!work?.id || !st) return null;
        const spec = getSpec?.(scope);
        if (!spec || !spec.sceneId) {
            st.fingerprintValid = false;
            st.previewMatch = null;
            st.error = '当前场景不可用，请先保存作品或选择模型连接。';
            syncAll();
            return null;
        }
        const seq = ++st.seq;
        st.fingerprintValid = false;
        st.previewMatch = null;
        st.loading = true;
        st.error = '';
        if (!keepDriftNotice) st.driftNotice = '';
        syncAll();
        try {
            const withSkills = applyWritingSkills(work, spec);
            const filteredPins = filterEligiblePins(work.writing, withSkills, st.overrides.pinMemorySceneIds);
            if (filteredPins.length !== st.overrides.pinMemorySceneIds.length
                || filteredPins.some((id, idx) => id !== st.overrides.pinMemorySceneIds[idx])) {
                st.overrides.pinMemorySceneIds = filteredPins;
            }
            const overridesPayload = buildOverridesPayload(st.overrides);
            const writingTask = {
                kind: withSkills.kind,
                sceneId: withSkills.sceneId,
                ...(withSkills.actorId ? { actorId: withSkills.actorId } : {}),
                ...(withSkills.connectionId ? { connectionId: withSkills.connectionId } : {}),
                ...(withSkills.taste === true ? { taste: true } : {}),
                ...(withSkills.previousTurnId ? { previousTurnId: withSkills.previousTurnId } : {}),
                ...(overridesPayload ? { contextOverrides: overridesPayload } : {}),
            };
            const response = await api.previewContext(work.id, {
                content: withSkills.content ?? '',
                writingTask,
            });
            if (seq !== st.seq || view.draft?.id !== work.id) return null;
            st.preview = response;
            st.fingerprintValid = true;
            st.previewMatch = {
                kind: withSkills.kind,
                sceneId: withSkills.sceneId,
                actorId: withSkills.actorId || null,
                connectionId: withSkills.connectionId || null,
                taste: Boolean(withSkills.taste),
                previousTurnId: withSkills.previousTurnId ?? null,
                content: withSkills.content ?? '',
            };
            // Prune any pinned sceneId no longer returned in availableMemoryPins
            const eligibleIds = new Set((response.availableMemoryPins || []).map(item => item.sceneId));
            st.overrides.pinMemorySceneIds = st.overrides.pinMemorySceneIds.filter(id => eligibleIds.has(id));
            return response;
        } catch (err) {
            if (seq !== st.seq || view.draft?.id !== work.id) return null;
            st.fingerprintValid = false;
            st.previewMatch = null;
            st.error = writingProblem(err).message;
            return null;
        } finally {
            if (seq === st.seq && view.draft?.id === work.id) {
                st.loading = false;
                syncAll();
            }
        }
    }

    function open(scope, triggerEl = null) {
        if (!SCOPES.includes(scope) || !view.draft?.id) return;
        opener = triggerEl || find(`[data-writing-budget-bar="${scope}"]`);
        pendingFocusSelector = '';
        openScope = scope;
        syncAll();
        const drawer = find('[data-budget-drawer]');
        drawer?.focus?.({ preventScroll: true });
        void fetchPreview(scope, { keepDriftNotice: true });
    }

    function close({ restoreFocus = true } = {}) {
        if (!openScope) return false;
        const returnTo = opener;
        openScope = null;
        opener = null;
        pendingFocusSelector = '';
        syncAll();
        if (restoreFocus && returnTo?.isConnected) {
            returnTo.focus({ preventScroll: true });
        }
        return true;
    }

    function getTurnAttachment(scope, spec) {
        const work = view.draft;
        const st = states[scope];
        if (!work?.id || !st || !spec) return {};
        const withSkills = applyWritingSkills(work, spec);
        const rawPins = st.overrides.pinMemorySceneIds || [];
        const filteredPins = filterEligiblePins(work.writing, withSkills, rawPins);
        const pinsChanged = filteredPins.length !== rawPins.length
            || filteredPins.some((id, idx) => id !== rawPins[idx]);
        const effectiveOverrides = pinsChanged
            ? { ...st.overrides, pinMemorySceneIds: filteredPins }
            : st.overrides;
        const overridesPayload = buildOverridesPayload(effectiveOverrides);
        const match = st.previewMatch;
        const fpMatches = Boolean(
            !pinsChanged
            && st.fingerprintValid
            && st.preview?.planFingerprint
            && match
            && match.kind === withSkills.kind
            && match.sceneId === withSkills.sceneId
            && match.actorId === (withSkills.actorId || null)
            && match.connectionId === (withSkills.connectionId || null)
            && match.taste === Boolean(withSkills.taste)
            && match.previousTurnId === (withSkills.previousTurnId ?? null)
            && match.content === (withSkills.content ?? ''),
        );
        if (!overridesPayload && !fpMatches) return {};
        return {
            ...(overridesPayload ? { contextOverrides: overridesPayload } : {}),
            ...(fpMatches ? { expectedPlanFingerprint: st.preview.planFingerprint } : {}),
        };
    }

    async function handleDriftMismatch(scope) {
        const st = states[scope];
        if (!st) return;
        st.fingerprintValid = false;
        st.previewMatch = null;
        st.driftNotice = '发送前上下文已变化，已刷新预检，请确认后再发送。';
        syncAll();
        await fetchPreview(scope, { keepDriftNotice: true });
    }

    function handleClick(event) {
        const target = event.target;
        if (target?.dataset?.wave5bBackdrop === 'budget') {
            close({ restoreFocus: true });
            return true;
        }
        const btn = target?.closest?.('button');
        if (!btn) return false;
        const barScope = btn.dataset.writingBudgetBar;
        if (barScope && SCOPES.includes(barScope)) {
            if (openScope === barScope) close({ restoreFocus: true });
            else open(barScope, btn);
            return true;
        }
        if (!openScope) return false;
        const action = btn.dataset.budgetAction;
        if (action === 'close') {
            close({ restoreFocus: true });
            return true;
        }
        if (action === 'refresh') {
            void fetchPreview(openScope);
            return true;
        }
        if (action === 'reset') {
            states[openScope].overrides = emptyOverrides();
            states[openScope].driftNotice = '';
            void fetchPreview(openScope);
            return true;
        }
        const slim = btn.dataset.budgetSlim;
        if (slim && SLIM_SET.has(slim)) {
            states[openScope].overrides.slimMode = slim;
            states[openScope].driftNotice = '';
            void fetchPreview(openScope);
            return true;
        }
        return false;
    }

    function handleChange(target) {
        if (!openScope) return false;
        const st = states[openScope];
        const muteCat = target.dataset?.budgetMute;
        if (muteCat && MUTEABLE_SET.has(muteCat)) {
            const set = new Set(st.overrides.muteCategories);
            if (target.checked) set.add(muteCat);
            else set.delete(muteCat);
            st.overrides.muteCategories = [...set].sort();
            st.driftNotice = '';
            void fetchPreview(openScope);
            return true;
        }
        const pinSceneId = target.dataset?.budgetPin;
        if (pinSceneId) {
            const list = [...st.overrides.pinMemorySceneIds];
            const idx = list.indexOf(pinSceneId);
            if (target.checked && idx < 0) {
                if (list.length >= MAX_PIN_MEMORY_SCENES) {
                    target.checked = false;
                    return true;
                }
                list.push(pinSceneId);
            } else if (!target.checked && idx >= 0) {
                list.splice(idx, 1);
            }
            st.overrides.pinMemorySceneIds = list;
            st.driftNotice = '';
            void fetchPreview(openScope);
            return true;
        }
        return false;
    }

    function handleKeydown(event) {
        if (!openScope) return false;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close({ restoreFocus: true });
            return true;
        }
        return false;
    }

    return {
        setWork,
        reset,
        open,
        close,
        syncAll,
        fetchPreview,
        invalidateFingerprint,
        getTurnAttachment,
        handleDriftMismatch,
        handleClick,
        handleChange,
        handleKeydown,
        get isOpen() { return Boolean(openScope); },
        getPlanFingerprint(scope = 'director') {
            const st = states[scope];
            return st?.fingerprintValid && st.preview?.planFingerprint ? st.preview.planFingerprint : '';
        },
    };
}
