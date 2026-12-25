import { STARTER_RESOURCE_CONFLICT_MESSAGE } from '../../shared/conversation/schemas/index.js';
import { resolveWritingConnection } from '../../shared/conversation/writing-tiers.js';
import { writingProblem } from '../actions/writing.js';
import {
    applyBeatsToDirective,
    applyHookToSceneText,
    buildStarterPreview,
    isStarterCardVisible,
    planQuirkMerge,
    starterBindingKey,
} from '../actions/writing-starter.js';
import { freezeWritingRun, STRUCTURED_TRUNCATION_MESSAGE } from '../actions/writing-task.js';
import { readVoiceState, writeVoiceToWriting } from '../actions/writing-voice.js';
import { renderStarterCardBody } from '../components/writing-starter.js';

const STARTER_MISSING_RESOURCE_MESSAGE = '已绑定的角色或群组已被删除，请先在「资料」中重新绑定角色后再生成起稿卡。';

/**
 * Controller for Module 2 One-Click Starter Card (`starter`) at the top of the Director tab.
 * Phases: 'idle' | 'loading-preview' | 'preview' | 'running' | 'unknown' | 'ready'.
 */
export function createStarterCard({
    find,
    api,
    view,
    replaceText,
    changed,
    locked = () => '',
    directorBusy = () => false,
    voiceHasInvalidInput = () => false,
    onVoiceUpdated = () => {},
    stateChanged = () => {},
} = {}) {
    const panel = () => find('[data-starter-card="panel"]');
    const body = () => find('[data-starter-card="body"]');

    let work = null;
    let sessionImportedGreeting = '';
    let phase = 'idle';
    let previewGen = 0;
    let runGen = 0;
    let preview = null;
    let previewDraft = null;
    let previewFrozen = null;
    let previewCharacters = [];
    let previewResourceDrift = false;
    let task = null;
    let stopping = false;
    let result = null;
    let resultMeta = null;
    let notice = '';
    let error = '';
    let pendingHookChoice = null;
    let hookUndo = null;
    let selectedBeats = new Set();
    let pendingBeatConfirm = null;
    let selectedQuirks = new Set();
    let quirkPreview = null;

    const currentScene = () => work?.writing?.scenes?.find(item => item.id === work.writing.activeSceneId) || null;
    const isActive = () => phase === 'running' || phase === 'unknown';
    const isGenerating = () => phase === 'running';
    const isPending = () => phase !== 'idle';

    function canUndoHook() {
        if (!hookUndo || !work) return false;
        const scene = currentScene();
        return Boolean(scene && scene.id === hookUndo.sceneId && scene.text === hookUndo.after);
    }

    function isAdoptionContextValid() {
        if (!work || !resultMeta) return false;
        if (work.id !== resultMeta.workId) return false;
        if ((work.writing.timeline?.id || 'main') !== resultMeta.branchId) return false;
        if (work.writing.activeSceneId !== resultMeta.sceneId) return false;
        const liveChars = Array.isArray(work.characters) && work.characters.length ? work.characters : resultMeta.characters;
        if (starterBindingKey(work, liveChars) !== resultMeta.bindingKey) return false;
        return true;
    }

    function sendBlockReason() {
        if (!work || !preview || !previewDraft || !previewFrozen) return '请重新打开预览。';
        if (preview.hasMissingResources) {
            return STARTER_MISSING_RESOURCE_MESSAGE;
        }
        const lockMsg = locked();
        if (lockMsg) return lockMsg;
        if (view.conflict) return '请先处理版本冲突。';
        if (view.busy) return '正在处理作品，完成后即可生成。';
        if (view.dirty) return '有未保存的修改。起稿卡使用已保存的作品，请先保存作品。';
        const first = work.writing.scenes[0];
        if (!first || work.writing.activeSceneId !== preview.sceneId
            || work.contentRevision !== preview.contentRevision
            || first.text !== previewDraft.writing.scenes[0].text
            || work.writing.brief !== previewDraft.writing.brief
            || work.title !== previewDraft.title) {
            return '作品内容已在预览后变动，请重新预览后再发送。';
        }
        const liveConnId = resolveWritingConnection({ settings: work, kind: 'starter' });
        const liveConn = liveConnId ? view.connections.find(item => item.id === liveConnId) : null;
        if (!preview.connection.valid || !liveConnId || !liveConn) {
            return '请选择有效的模型连接（不会静默切换服务商）。';
        }
        if (liveConnId !== preview.connection.connectionId) {
            return '模型连接已在预览后变动，请重新预览后再发送。';
        }
        if (!Object.hasOwn(previewFrozen.connectionRevision || {}, liveConnId)
            || previewFrozen.connectionRevision[liveConnId] !== liveConn.revision) {
            return '模型连接列表或配置已在预览后更新，请重新预览后再发送。';
        }
        if (previewResourceDrift) {
            return STARTER_RESOURCE_CONFLICT_MESSAGE;
        }
        return '';
    }

    function quirkBlockReason() {
        if (!work) return '当前没有打开的作品。';
        const voiceState = readVoiceState(work.writing);
        if (voiceState.legacy) return '当前作品包含旧版文风扩展，无法自动合并角色口癖。';
        if (voiceHasInvalidInput()) return '文风卡存在超长或非法输入，请先修正后再合并角色口癖。';
        return '';
    }

    function captureFocusSelector(host) {
        const activeEl = host?.ownerDocument?.activeElement;
        if (!activeEl || typeof host.contains !== 'function' || !host.contains(activeEl)) return '';
        if (activeEl.dataset?.starterCardBeat !== undefined) {
            return `[data-starter-card-beat="${activeEl.dataset.starterCardBeat}"]`;
        }
        if (activeEl.dataset?.starterCardQuirk !== undefined) {
            return `[data-starter-card-quirk="${activeEl.dataset.starterCardQuirk}"]`;
        }
        if (activeEl.dataset?.starterCardAction) {
            const hook = activeEl.dataset.starterCardHook !== undefined
                ? `[data-starter-card-hook="${activeEl.dataset.starterCardHook}"]`
                : '';
            return `[data-starter-card-action="${activeEl.dataset.starterCardAction}"]${hook}`;
        }
        return '';
    }

    function captureOpenDetails(host) {
        if (typeof host?.querySelectorAll !== 'function') return [];
        const opened = [];
        const nodes = Array.from(host.querySelectorAll('details'));
        nodes.forEach((node, index) => {
            if (node?.open) {
                opened.push(node.dataset?.starterCard ? { key: node.dataset.starterCard } : { index });
            }
        });
        return opened;
    }

    function restoreOpenDetails(host, opened) {
        if (!opened.length || typeof host?.querySelectorAll !== 'function') return;
        const nodes = Array.from(host.querySelectorAll('details'));
        for (const item of opened) {
            const target = item.key
                ? nodes.find(node => node?.dataset?.starterCard === item.key)
                : nodes[item.index];
            if (target) target.open = true;
        }
    }

    function render() {
        const root = panel();
        const host = body();
        if (!root || !host) return;
        const visible = isStarterCardVisible(work, { sessionImportedGreeting, phase });
        root.hidden = !visible;
        if (!visible) {
            host.innerHTML = '';
            return;
        }
        const openBtn = find('[data-starter-card-action="open"]');
        if (openBtn) openBtn.disabled = isActive() || phase === 'loading-preview';

        const focusSelector = captureFocusSelector(host);
        const openDetails = captureOpenDetails(host);

        const liveChars = Array.isArray(work?.characters) && work.characters.length
            ? work.characters
            : (resultMeta?.characters || previewCharacters || []);

        host.innerHTML = renderStarterCardBody({
            phase,
            preview,
            blockReason: phase === 'preview' ? sendBlockReason() : '',
            error,
            notice,
            stopping,
            result,
            characters: liveChars,
            strictPov: Boolean(work?.writing?.research?.strict),
            bindingInvalid: phase === 'ready' ? !isAdoptionContextValid() : false,
            directorBusy: Boolean(directorBusy()),
            pendingHookChoice,
            canUndoHook: canUndoHook(),
            selectedBeats,
            pendingBeatConfirm,
            selectedQuirks,
            quirkBlockReason: phase === 'ready' ? quirkBlockReason() : '',
            quirkPreview,
        });

        restoreOpenDetails(host, openDetails);
        if (focusSelector && typeof host.querySelector === 'function') {
            host.querySelector(focusSelector)?.focus?.({ preventScroll: true });
        }
    }

    function resetState({ clearGreeting = false } = {}) {
        previewGen += 1;
        runGen += 1;
        if (task) {
            const staleTask = task;
            const wasUnknown = phase === 'unknown';
            task = null;
            staleTask.stop();
            if (wasUnknown) staleTask.run().catch(() => {});
        }
        phase = 'idle';
        preview = null;
        previewDraft = null;
        previewFrozen = null;
        previewCharacters = [];
        previewResourceDrift = false;
        stopping = false;
        result = null;
        resultMeta = null;
        notice = '';
        error = '';
        pendingHookChoice = null;
        hookUndo = null;
        selectedBeats = new Set();
        pendingBeatConfirm = null;
        selectedQuirks = new Set();
        quirkPreview = null;
        if (clearGreeting) sessionImportedGreeting = '';
    }

    function dispose() {
        resetState({ clearGreeting: true });
        work = null;
        render();
    }

    function setWork(draft) {
        resetState({ clearGreeting: true });
        work = draft?.id ? draft : null;
        render();
    }

    function setSessionImportedGreeting(text) {
        sessionImportedGreeting = typeof text === 'string' ? text : '';
        render();
    }

    function refresh() {
        if (!work) return;
        // If user edited Scene 1 after adopting a hook, clear 1-step undo.
        if (hookUndo && !canUndoHook()) hookUndo = null;
        // Re-check connection validity when connections list changes during preview.
        if (phase === 'preview' && preview) {
            const refreshed = buildStarterPreview(previewDraft || work, {
                characters: previewCharacters,
                connections: view.connections,
            });
            preview = { ...preview, connection: refreshed.connection };
        }
        render();
    }

    function showConnections() {
        refresh();
    }

    async function openPreview() {
        if (!work || isActive()) return;
        const target = work;
        const gen = ++previewGen;
        phase = 'loading-preview';
        previewResourceDrift = false;
        error = '';
        notice = '';
        pendingHookChoice = null;
        pendingBeatConfirm = null;
        quirkPreview = null;
        render();
        stateChanged();

        try {
            let characters = Array.isArray(target.characters) ? target.characters : [];
            let resourceRevisions = {};
            let hasMissingResources = false;
            if (typeof api.starterSnapshot === 'function') {
                const snap = await api.starterSnapshot(target.id);
                if (gen !== previewGen || work !== target) return;
                characters = snap.characters || [];
                hasMissingResources = Boolean(snap.hasMissingResources);
                target.characters = characters.map(({ id, name }) => ({ id, name }));
                if (snap.resourceRevisions && typeof snap.resourceRevisions === 'object' && !Array.isArray(snap.resourceRevisions)) {
                    resourceRevisions = { ...snap.resourceRevisions };
                } else {
                    for (const char of characters) {
                        if (char?.id && Number.isSafeInteger(char.revision) && char.revision >= 0) {
                            resourceRevisions[char.id] = char.revision;
                        }
                    }
                }
            }
            if (gen !== previewGen || work !== target) return;
            previewCharacters = characters;
            previewDraft = structuredClone(target);
            const baseFrozen = freezeWritingRun(target, view.connections);
            previewFrozen = Object.freeze({
                ...baseFrozen,
                resourceRevisions: Object.freeze({ ...resourceRevisions }),
            });
            preview = {
                ...buildStarterPreview(previewDraft, {
                    characters: previewCharacters,
                    connections: view.connections,
                }),
                hasMissingResources,
            };
            phase = 'preview';
            render();
            stateChanged();
        } catch (err) {
            if (gen !== previewGen || work !== target) return;
            phase = result && resultMeta ? 'ready' : 'idle';
            error = writingProblem(err).message;
            render();
            stateChanged();
        }
    }

    async function runTask(currentGen) {
        phase = 'running';
        error = '';
        notice = '';
        render();
        stateChanged();
        try {
            const text = await task.run();
            if (currentGen !== runGen) return;
            if (stopping) {
                task = null;
                stopping = false;
                phase = preview ? 'preview' : 'idle';
                notice = '已停止生成起稿卡，正文没有改动。';
                error = '';
                render();
                stateChanged();
                return;
            }
            const turn = task.turn;
            if (task.truncated || turn?.finishReason === 'length') {
                throw new Error(STRUCTURED_TRUNCATION_MESSAGE);
            }
            const verified = turn?.starterResult;
            if (!verified || verified.version !== 1 || !Array.isArray(verified.hooks) || !verified.hooks.length) {
                throw new Error(text ? '服务器未返回通过校验的起稿卡结果，请重试。' : '模型返回了空内容，请重试。');
            }
            task = null;
            stopping = false;
            result = verified;
            resultMeta = {
                workId: preview.workId,
                branchId: preview.branchId,
                sceneId: preview.sceneId,
                bindingKey: preview.bindingKey,
                characters: previewCharacters.map(({ id, name }) => ({ id, name })),
            };
            selectedBeats = new Set();
            selectedQuirks = new Set();
            pendingHookChoice = null;
            pendingBeatConfirm = null;
            quirkPreview = null;
            hookUndo = null;
            phase = 'ready';
            notice = '起稿卡已生成，可按需分别采纳开头、节拍与角色口癖。';
            render();
            stateChanged();
        } catch (err) {
            if (currentGen !== runGen) return;
            if (err?.unresolved) {
                phase = 'unknown';
                error = `${writingProblem(err).message} ${stopping ? '停止请求尚未确认，请点击「检查状态」，不会重复生成。' : '本次结果尚未确认，请点击「检查状态」，不会重复生成。'}`;
                render();
                stateChanged();
                return;
            }
            if (err?.stopped) {
                task = null;
                stopping = false;
                phase = preview ? 'preview' : 'idle';
                notice = '已停止生成起稿卡，正文没有改动。';
                error = '';
                render();
                stateChanged();
                return;
            }
            task = null;
            stopping = false;
            phase = preview ? 'preview' : 'idle';
            let serverCode = typeof err?.code === 'string' ? err.code : '';
            if (!serverCode && typeof err?.body === 'string') {
                try { serverCode = JSON.parse(err.body)?.error?.code || ''; } catch { /* ignore */ }
            }
            if (serverCode === 'conflict' || (err?.status === 409 && !serverCode)) {
                previewResourceDrift = true;
                error = STARTER_RESOURCE_CONFLICT_MESSAGE;
            } else {
                error = writingProblem(err).message;
            }
            render();
            stateChanged();
        }
    }

    async function confirmSend() {
        if (phase !== 'preview' || !preview || !previewDraft || !previewFrozen) return;
        const blocked = sendBlockReason();
        if (blocked) {
            render();
            return;
        }
        const currentGen = ++runGen;
        stopping = false;
        task = api.createTask(previewDraft, {
            kind: 'starter',
            sceneId: preview.sceneId,
            connectionId: preview.connection.connectionId,
            resourceRevisions: previewFrozen.resourceRevisions,
            content: preview.content,
        }, previewFrozen);
        await runTask(currentGen);
    }

    function stop() {
        if (!isActive() || stopping) return;
        stopping = true;
        task?.stop();
        if (phase === 'unknown') {
            // Re-run to finish stopping an unconfirmed request without resending.
            void runTask(runGen);
            return;
        }
        render();
        stateChanged();
    }

    async function resume() {
        if (phase !== 'unknown' || !task) return;
        await runTask(runGen);
    }

    function close() {
        resetState({ clearGreeting: false });
        render();
        stateChanged();
    }

    function applyHook(index, mode) {
        if (!isAdoptionContextValid() || !result?.hooks?.[index]) return;
        const scene = currentScene();
        if (!scene) return;
        const before = scene.text;
        const after = applyHookToSceneText(before, result.hooks[index].opening, mode);
        try {
            replaceText(after, '起稿卡采纳开头前');
        } catch (err) {
            error = writingProblem(err).message;
            notice = '';
            render();
            stateChanged();
            return;
        }
        hookUndo = { sceneId: scene.id, before, after };
        pendingHookChoice = null;
        notice = mode === 'append'
            ? '已追加开头到首场，原文已自动留版；可继续采纳节拍与口癖。'
            : '已采纳开头到首场，原文已自动留版；可继续采纳节拍与口癖。';
        error = '';
        render();
        stateChanged();
    }

    function startAdoptHook(index) {
        if (!isAdoptionContextValid() || !result?.hooks?.[index]) return;
        const scene = currentScene();
        if (!scene) return;
        if (scene.text.trim()) {
            pendingHookChoice = { index };
            error = '';
            render();
            return;
        }
        applyHook(index, 'replace');
    }

    function undoHook() {
        if (!canUndoHook()) return;
        const { before } = hookUndo;
        try {
            replaceText(before, '撤销起稿卡开头前');
        } catch (err) {
            error = writingProblem(err).message;
            notice = '';
            render();
            stateChanged();
            return;
        }
        hookUndo = null;
        notice = '已撤销采纳的开头，撤销前的正文已自动留版。';
        error = '';
        render();
        stateChanged();
    }

    function selectedBeatValues() {
        if (!result?.beats?.length) return [];
        return [...selectedBeats].sort((a, b) => a - b).map(i => result.beats[i]).filter(Boolean);
    }

    function writeBeats(mode) {
        if (!isAdoptionContextValid() || directorBusy()) return;
        const beats = selectedBeatValues();
        if (!beats.length) return;
        const directiveEl = find('[data-director-field="directive"]');
        if (!directiveEl) return;
        const liveHasDirective = Boolean(directiveEl.value?.trim());
        if (pendingBeatConfirm && !pendingBeatConfirm.hasExistingDirective && liveHasDirective) {
            pendingBeatConfirm = {
                ...pendingBeatConfirm,
                hasExistingDirective: true,
                directiveChanged: true,
            };
            error = '';
            render();
            stateChanged();
            return;
        }
        directiveEl.value = applyBeatsToDirective(directiveEl.value, beats, mode);
        pendingBeatConfirm = null;
        notice = mode === 'replace' ? '已替换导演指令（可继续编辑后推进）。' : '已追加节拍到导演指令（可继续编辑后推进）。';
        error = '';
        render();
        stateChanged();
    }

    function startAdoptBeats() {
        if (!isAdoptionContextValid() || directorBusy()) return;
        if (!selectedBeats.size) return;
        const directiveEl = find('[data-director-field="directive"]');
        const hasExistingDirective = Boolean(directiveEl?.value?.trim());
        const strictPov = Boolean(work?.writing?.research?.strict);
        if (hasExistingDirective || strictPov) {
            pendingBeatConfirm = { hasExistingDirective, strictPov };
            error = '';
            render();
            return;
        }
        writeBeats('replace');
    }

    function buildQuirkPreview(changedNotice = '') {
        if (!isAdoptionContextValid() || !result?.quirks?.length) return null;
        const blocked = quirkBlockReason();
        if (blocked) return null;
        const voiceState = readVoiceState(work.writing);
        const liveChars = Array.isArray(work.characters) ? work.characters : [];
        const actorMap = new Map(liveChars.map(item => [item.id, item.name]));
        const grouped = new Map();
        for (const index of [...selectedQuirks].sort((a, b) => a - b)) {
            const item = result.quirks[index];
            if (!item || !actorMap.has(item.actorId)) continue;
            if (!grouped.has(item.actorId)) grouped.set(item.actorId, []);
            grouped.get(item.actorId).push(item.rule);
        }
        const entries = [];
        const baseByActor = new Map();
        for (const [actorId, rules] of grouped.entries()) {
            const liveText = voiceState.voice.quirks.find(q => q.actorId === actorId)?.text || '';
            baseByActor.set(actorId, liveText);
            const merged = planQuirkMerge(liveText, rules);
            entries.push({
                actorId,
                actorName: actorMap.get(actorId),
                ...merged,
            });
        }
        const hasApplicable = entries.some(entry => entry.added.length > 0);
        return { entries, baseByActor, hasApplicable, changedNotice };
    }

    function startAdoptQuirks() {
        if (!isAdoptionContextValid() || !selectedQuirks.size) return;
        const blocked = quirkBlockReason();
        if (blocked) {
            error = blocked;
            render();
            return;
        }
        quirkPreview = buildQuirkPreview('');
        error = '';
        render();
    }

    function confirmAdoptQuirks() {
        if (!quirkPreview || !isAdoptionContextValid()) return;
        const blocked = quirkBlockReason();
        if (blocked) {
            quirkPreview = null;
            error = blocked;
            render();
            return;
        }
        const voiceState = readVoiceState(work.writing);
        const liveChars = Array.isArray(work.characters) ? work.characters : [];
        const validActorIds = new Set(liveChars.map(item => item.id));

        // Re-read live quirk right before confirming; if manually edited since preview, re-preview!
        for (const [actorId, baseText] of quirkPreview.baseByActor.entries()) {
            if (!validActorIds.has(actorId)) {
                quirkPreview = buildQuirkPreview('角色绑定已变化，已重新核对预览。');
                render();
                return;
            }
            const liveText = voiceState.voice.quirks.find(q => q.actorId === actorId)?.text || '';
            if (liveText !== baseText) {
                quirkPreview = buildQuirkPreview('检测到角色语癖已在预览后手动修改，已按最新内容重新预览，请再次确认后再写入。');
                render();
                return;
            }
        }

        const updates = new Map();
        for (const entry of quirkPreview.entries) {
            if (entry.added.length > 0 && validActorIds.has(entry.actorId)) {
                updates.set(entry.actorId, entry.nextText);
            }
        }
        if (!updates.size) {
            quirkPreview = null;
            render();
            return;
        }

        const kept = voiceState.voice.quirks.filter(item => !updates.has(item.actorId));
        const nextQuirks = [...kept, ...[...updates.entries()].map(([actorId, text]) => ({ actorId, text }))];
        writeVoiceToWriting(work.writing, { ...voiceState.voice, quirks: nextQuirks });
        quirkPreview = null;
        notice = '已合并所选角色口癖到文风卡（草稿），请检查后保存作品。';
        error = '';
        onVoiceUpdated();
        changed?.();
        render();
        stateChanged();
    }

    async function handleAction(action, target) {
        if (!work) return false;
        if (action === 'open') {
            await openPreview();
            return true;
        }
        if (action === 'close') {
            close();
            return true;
        }
        if (action === 'confirm') {
            await confirmSend();
            return true;
        }
        if (action === 'stop') {
            stop();
            return true;
        }
        if (action === 'resume') {
            await resume();
            return true;
        }
        if (action === 'adopt-hook') {
            startAdoptHook(Number(target?.dataset?.starterCardHook));
            return true;
        }
        if (action === 'hook-replace') {
            applyHook(Number(target?.dataset?.starterCardHook), 'replace');
            return true;
        }
        if (action === 'hook-append') {
            applyHook(Number(target?.dataset?.starterCardHook), 'append');
            return true;
        }
        if (action === 'hook-cancel') {
            pendingHookChoice = null;
            render();
            return true;
        }
        if (action === 'undo-hook') {
            undoHook();
            return true;
        }
        if (action === 'adopt-beats') {
            startAdoptBeats();
            return true;
        }
        if (action === 'beat-confirm-append') {
            writeBeats('append');
            return true;
        }
        if (action === 'beat-confirm-replace') {
            writeBeats('replace');
            return true;
        }
        if (action === 'beat-cancel') {
            pendingBeatConfirm = null;
            render();
            return true;
        }
        if (action === 'adopt-quirks') {
            startAdoptQuirks();
            return true;
        }
        if (action === 'quirk-confirm') {
            confirmAdoptQuirks();
            return true;
        }
        if (action === 'quirk-cancel') {
            quirkPreview = null;
            render();
            return true;
        }
        return false;
    }

    function handleChange(target) {
        if (!target || !work) return false;
        if (target.dataset?.starterCardBeat !== undefined) {
            const idx = Number(target.dataset.starterCardBeat);
            if (Number.isInteger(idx) && idx >= 0) {
                if (target.checked) selectedBeats.add(idx);
                else selectedBeats.delete(idx);
                pendingBeatConfirm = null;
                render();
            }
            return true;
        }
        if (target.dataset?.starterCardQuirk !== undefined) {
            const idx = Number(target.dataset.starterCardQuirk);
            if (Number.isInteger(idx) && idx >= 0) {
                if (target.checked) selectedQuirks.add(idx);
                else selectedQuirks.delete(idx);
                quirkPreview = null;
                render();
            }
            return true;
        }
        return false;
    }

    return {
        setWork,
        setSessionImportedGreeting,
        refresh,
        showConnections,
        handleAction,
        handleChange,
        dispose,
        get phase() { return phase; },
        get active() { return isActive(); },
        get generating() { return isGenerating(); },
        get pending() { return isPending(); },
    };
}
