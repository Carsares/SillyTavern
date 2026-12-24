import {
    buildBridgeWorkDraft,
    commitBridge,
    createBridgeClientRequestId,
    describeBridgeError,
    previewBridge,
    readBridgeReceipt,
} from '../actions/writing-bridge.js';
import {
    renderBridgePreview,
    renderBridgeReceipt,
    renderBridgeStatusPanel,
} from '../components/writing-bridge.js';

function defaultOptions() {
    return {
        stripCharacterExtras: false,
        basicCharactersOnly: false,
        skipUnsupportedEntries: false,
        skipIncompatibleRegex: false,
    };
}

function defaultDecisions() {
    return {
        books: {},
    };
}

function cloneDecisions(decisions) {
    const out = { books: {} };
    if (decisions?.character) {
        out.character = { ...decisions.character };
    }
    if (decisions?.books && typeof decisions.books === 'object') {
        for (const [key, val] of Object.entries(decisions.books)) {
            if (val && typeof val === 'object') out.books[key] = { ...val };
        }
    }
    return out;
}

export function createBridge({ ctx, find, view, startDraft, onImported = undefined, pendingChanged = undefined, refreshLibrary = undefined }) {
    let runGeneration = 0;
    const state = {
        file: null,
        fileName: '',
        preview: null,
        decisions: defaultDecisions(),
        options: defaultOptions(),
        staleOptions: false,
        pendingClientRequestId: '',
        recoverableClientRequestId: '',
        receipt: null,
        busy: '',
        status: '',
        error: '',
        abortController: null,
    };

    function panelHost() {
        return find('[data-bridge="panel"]');
    }

    function openDetailsIfNeeded() {
        const details = find('[data-bridge="details"]');
        if (details && !details.open) details.open = true;
    }

    function cancelInFlight() {
        if (state.abortController) {
            state.abortController.abort();
            state.abortController = null;
        }
    }

    function renderPanel() {
        const host = panelHost();
        if (!host) return;
        if (state.receipt) {
            openDetailsIfNeeded();
            host.innerHTML = renderBridgeReceipt(state.receipt);
            return;
        }
        if (state.preview) {
            openDetailsIfNeeded();
            host.innerHTML = renderBridgePreview(state.preview, state);
            return;
        }
        if (state.busy || state.error || state.status || state.recoverableClientRequestId) {
            openDetailsIfNeeded();
            host.innerHTML = renderBridgeStatusPanel({
                fileName: state.fileName,
                status: state.status,
                error: state.error,
                busy: Boolean(state.busy),
                recoverable: Boolean(state.recoverableClientRequestId),
            });
            return;
        }
        host.innerHTML = '';
    }

    // Update confirm/repreview buttons and status line without clobbering focused rename inputs.
    function syncStaleIndicators() {
        const confirmBtn = find('[data-bridge-action="confirm"]');
        if (confirmBtn) {
            confirmBtn.disabled = !(Boolean(state.preview?.canCommit) && !state.staleOptions && !state.busy);
        }
        const statusEl = find('[data-bridge="status"]');
        if (statusEl && state.staleOptions && !state.busy) {
            statusEl.textContent = '选项或冲突决策已修改，请先点击「应用选项并重新预检」刷新预检凭据后再确认导入。';
        }
    }

    function clearState() {
        runGeneration += 1;
        cancelInFlight();
        state.file = null;
        state.fileName = '';
        state.preview = null;
        state.decisions = defaultDecisions();
        state.options = defaultOptions();
        state.staleOptions = false;
        state.pendingClientRequestId = '';
        state.recoverableClientRequestId = '';
        state.receipt = null;
        state.busy = '';
        state.status = '';
        state.error = '';
    }

    function reset() {
        clearState();
        pendingChanged?.();
        const host = panelHost();
        if (host) host.innerHTML = '';
    }

    function dispose() {
        clearState();
        pendingChanged?.();
    }

    async function refreshModernLibrary(generation = runGeneration) {
        const gen = generation;
        if (typeof refreshLibrary === 'function') {
            await refreshLibrary();
            return;
        }
        const account = ctx.state?.me?.handle;
        const sameAccount = () => !account || account === ctx.state?.me?.handle;
        if (typeof ctx.writing?.extractLibrary === 'function') {
            const latest = await ctx.writing.extractLibrary();
            if (gen !== runGeneration || !sameAccount()) return;
            Object.assign(ctx.state, {
                characters: [...latest.characters],
                worldbooks: [...latest.worldbooks],
            });
            ctx.render?.();
        } else if (typeof ctx.loadData === 'function') {
            await ctx.loadData({ silent: true, notify: false });
        }
    }

    function hasInvalidRenameDecision() {
        if (state.decisions.character?.action === 'rename' && !state.decisions.character.targetName?.trim()) {
            return '请为冲突角色卡填写有效的新名称，再重新预检。';
        }
        for (const [key, entry] of Object.entries(state.decisions.books || {})) {
            if (entry?.action === 'rename' && !entry.targetName?.trim()) {
                const book = state.preview?.books?.find(item => item.bookKey === key);
                const label = book?.originalName || key;
                return `请为冲突世界书「${label}」填写有效的新名称，再重新预检。`;
            }
        }
        return '';
    }

    async function runPreview({ isRepreview = false } = {}) {
        if (!state.file || state.busy) return;
        if (isRepreview) {
            const invalidMsg = hasInvalidRenameDecision();
            if (invalidMsg) {
                state.error = invalidMsg;
                renderPanel();
                return;
            }
        }

        cancelInFlight();
        const generation = ++runGeneration;
        const controller = new AbortController();
        state.abortController = controller;
        state.busy = 'preview';
        state.error = '';
        state.receipt = null;
        state.pendingClientRequestId = '';
        state.recoverableClientRequestId = '';
        state.status = isRepreview ? '正在应用选项并重新预检…' : '正在独立校验并预检素材包…';
        pendingChanged?.();
        renderPanel();

        try {
            const result = await previewBridge(state.file, {
                decisions: state.decisions,
                options: state.options,
                signal: controller.signal,
            });
            if (generation !== runGeneration || state.abortController !== controller) return;
            state.preview = result;
            state.options = { ...defaultOptions(), ...(result.options || {}) };
            // Preserve user's UI decisions (including 'cancel' or rename drafts) merged with server normalized decisions.
            const nextDecisions = cloneDecisions(state.decisions);
            if (result.decisions?.character) {
                nextDecisions.character = { ...result.decisions.character };
            }
            if (result.decisions?.books) {
                for (const [key, val] of Object.entries(result.decisions.books)) {
                    nextDecisions.books[key] = { ...val };
                }
            }
            state.decisions = nextDecisions;
            state.staleOptions = false;
            state.status = '';
            state.error = '';
        } catch (error) {
            if (generation !== runGeneration || state.abortController !== controller || error?.name === 'AbortError') return;
            if (!isRepreview) {
                state.preview = null;
            }
            state.status = '';
            state.error = describeBridgeError(error);
        } finally {
            if (generation === runGeneration && state.abortController === controller) {
                state.abortController = null;
                state.busy = '';
                pendingChanged?.();
                renderPanel();
            }
        }
    }

    async function finishWithReceipt(receipt, generation) {
        if (generation !== runGeneration) return;
        let displayReceipt = receipt;
        let refreshFailed = false;
        try {
            await refreshModernLibrary(generation);
        } catch {
            refreshFailed = true;
        }
        if (generation !== runGeneration) return;
        state.busy = '';
        if (refreshFailed) {
            const refreshNotice = '素材已导入酒馆库，但刷新素材列表失败，可点击页面顶部刷新按钮重试。';
            const prevNotices = Array.isArray(receipt?.notices) ? receipt.notices : [];
            displayReceipt = {
                ...receipt,
                notices: prevNotices.includes(refreshNotice) ? prevNotices : [...prevNotices, refreshNotice],
            };
            ctx.showToast?.('素材已导入', '刷新素材列表失败，请点击页面顶部的刷新按钮重试。');
        }
        state.receipt = displayReceipt;
        state.preview = null;
        state.staleOptions = false;
        state.pendingClientRequestId = '';
        state.recoverableClientRequestId = '';
        state.status = '';
        state.error = '';
        pendingChanged?.();
        onImported?.(displayReceipt);
        renderPanel();
    }

    async function runCommit() {
        if (!state.preview || !state.preview.canCommit || state.staleOptions || state.busy) return;
        cancelInFlight();
        const generation = ++runGeneration;
        const controller = new AbortController();
        const clientRequestId = state.pendingClientRequestId || createBridgeClientRequestId();
        state.pendingClientRequestId = clientRequestId;
        state.abortController = controller;
        state.busy = 'commit';
        state.error = '';
        state.status = '正在写入酒馆库，请勿关闭页面…';
        pendingChanged?.();
        renderPanel();

        try {
            const receipt = await commitBridge({
                token: state.preview.token,
                clientRequestId,
                decisions: state.preview.decisions,
                options: state.preview.options,
                signal: controller.signal,
            });
            if (generation !== runGeneration || state.abortController !== controller) return;
            state.abortController = null;
            await finishWithReceipt(receipt, generation);
        } catch (error) {
            if (generation !== runGeneration || state.abortController !== controller || error?.name === 'AbortError') return;
            state.abortController = null;
            state.busy = '';
            pendingChanged?.();
            state.status = '';
            state.error = describeBridgeError(error);
            // Enable read-only receipt recovery on lost-response network/timeout/408/5xx/unusable-2xx failures.
            if (
                error?.networkError
                || error?.uncertainCommit
                || error?.status === 408
                || (typeof error?.status === 'number' && error.status >= 500)
            ) {
                state.recoverableClientRequestId = clientRequestId;
                state.pendingClientRequestId = clientRequestId;
            } else {
                // Token consumed/expired/plan mismatch/snapshot changed -> clear pending ID so next commit uses a new preview.
                state.pendingClientRequestId = '';
                if (error?.status === 409) {
                    state.staleOptions = true;
                }
            }
            renderPanel();
        }
    }

    async function runRecover() {
        const reqId = state.recoverableClientRequestId;
        if (!reqId || state.busy) return;
        cancelInFlight();
        const generation = ++runGeneration;
        const controller = new AbortController();
        state.abortController = controller;
        state.busy = 'recover';
        state.error = '';
        state.status = '正在查询导入回执（只读，不会重复写入）…';
        pendingChanged?.();
        renderPanel();

        try {
            const receipt = await readBridgeReceipt(reqId, { signal: controller.signal });
            if (generation !== runGeneration || state.abortController !== controller) return;
            state.abortController = null;
            await finishWithReceipt(receipt, generation);
        } catch (error) {
            if (generation !== runGeneration || state.abortController !== controller || error?.name === 'AbortError') return;
            state.abortController = null;
            state.busy = '';
            pendingChanged?.();
            state.status = '';
            if (error?.status === 404) {
                state.recoverableClientRequestId = reqId;
                state.pendingClientRequestId = state.pendingClientRequestId || reqId;
                state.error = '尚未确认该次导入回执（未找到已落盘回执），请先核对酒馆库或稍后再次点击「检查导入结果」，不要直接新建重复提交。';
            } else {
                state.error = describeBridgeError(error);
            }
            renderPanel();
        }
    }

    function updateDecisionRecord(kind, key, updater) {
        if (kind === 'character') {
            const next = updater(state.decisions.character || { action: 'cancel', targetName: '' });
            if (next) state.decisions.character = next;
            else delete state.decisions.character;
        } else if (kind === 'worldbook' && key) {
            const next = updater(state.decisions.books[key] || { action: 'cancel', targetName: '' });
            if (next) state.decisions.books[key] = next;
            else delete state.decisions.books[key];
        }
    }

    async function handleFile(input) {
        const file = input.files?.[0];
        input.value = '';
        if (!file || state.busy) return;
        if (view.busy) {
            ctx.showToast?.('请稍候', '当前作品操作正在进行，完成后再导入素材包。');
            return;
        }
        clearState();
        state.file = file;
        state.fileName = file.name || 'bundle.hp-tavern.json';
        await runPreview({ isRepreview: false });
    }

    function handleOptionChange(target) {
        const key = target.dataset.bridgeOption;
        if (!key || !Object.hasOwn(state.options, key) || state.busy) return false;
        state.options[key] = Boolean(target.checked);
        state.staleOptions = true;
        state.error = '';
        syncStaleIndicators();
        return true;
    }

    function handleDecisionActionChange(target) {
        const kind = target.dataset.bridgeDecisionKind;
        const key = target.dataset.bridgeDecisionKey;
        const action = target.value;
        if (!kind || !key || state.busy) return false;

        updateDecisionRecord(kind, key, current => {
            if (action === 'cancel') {
                return { action: 'cancel', targetName: current.targetName || '' };
            }
            if (action === 'skip') {
                return { action: 'skip' };
            }
            return { action: 'rename', targetName: current.targetName || '' };
        });

        state.staleOptions = true;
        state.error = '';

        // Toggle sibling rename input in place so UX stays crisp and predictable.
        const container = target.closest('[data-bridge-conflict]');
        const renameWrap = container?.querySelector('[data-bridge-rename-wrap]');
        const renameInput = container?.querySelector('[data-bridge-decision-name]');
        if (renameWrap && renameInput) {
            const isRename = action === 'rename';
            renameWrap.hidden = !isRename;
            renameInput.disabled = !isRename;
            if (isRename) renameInput.focus({ preventScroll: true });
        }
        syncStaleIndicators();
        return true;
    }

    function handleDecisionNameInput(target) {
        const kind = target.dataset.bridgeDecisionKind;
        const key = target.dataset.bridgeDecisionKey;
        if (!kind || !key || state.busy) return false;
        updateDecisionRecord(kind, key, current => ({
            action: current.action === 'rename' ? 'rename' : 'rename',
            targetName: target.value,
        }));
        state.staleOptions = true;
        state.error = '';
        syncStaleIndicators();
        return true;
    }

    async function handleAction(action) {
        if (action === 'pick') {
            if (state.busy) return true;
            find('[data-bridge-file]')?.click();
            return true;
        }
        if (action === 'cancel' || action === 'dismiss') {
            reset();
            return true;
        }
        if (action === 'repreview') {
            await runPreview({ isRepreview: true });
            return true;
        }
        if (action === 'confirm') {
            await runCommit();
            return true;
        }
        if (action === 'recover') {
            await runRecover();
            return true;
        }
        if (action === 'create-work') {
            if (!state.receipt) return true;
            const draft = buildBridgeWorkDraft(state.receipt, {
                basicCharactersOnly: state.receipt.recommendedWorkOptions?.basicCharactersOnly,
            });
            startDraft?.(draft);
            return true;
        }
        return false;
    }

    return {
        handleFile,
        handleAction,
        handleOptionChange,
        handleDecisionActionChange,
        handleDecisionNameInput,
        reset,
        dispose,
        get pending() {
            return Boolean(state.busy);
        },
        get active() {
            return Boolean(state.busy);
        },
    };
}
