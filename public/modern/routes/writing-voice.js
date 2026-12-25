import {
    VOICE_ANCHOR_MAX_CHARS,
    VOICE_QUIRK_MAX_CHARS,
    countVoiceChars,
} from '../../shared/conversation/writing-voice.js';
import { writingProblem } from '../actions/writing.js';
import {
    addVoiceAllowLiteral,
    extractCardStarter,
    mergeSelectedQuirkSamples,
    readVoiceState,
    removeVoiceAllowLiteral,
    resolvePostCreateQuirkTarget,
    writeVoiceToWriting,
} from '../actions/writing-voice.js';
import {
    renderBridgeStarterBody,
    renderStarterWarnings,
    renderPostCreateQuirkBanner,
    renderVoicePanelBody,
} from '../components/writing-voice.js';

// eslint-disable-next-line no-control-regex
const forbiddenControls = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

/**
 * Manages the collapsible Voice panel in the writing editor Sources tab.
 * Lazy-renders when opened; exposes `open()`, `refresh()`, `reset()`, `addAllowLiteral(literal)`,
 * `handleInput(target)`, and `handleClick(target)`.
 */
export function createVoiceController({ find, view, api, changed, refresh: onRefresh } = {}) {
    let session = {};
    let invalidAnchor = false;
    const invalidQuirks = new Set();
    const hasInvalidInput = () => Boolean(invalidAnchor || invalidQuirks.size);
    const publicToggle = () => find('[data-voice-field="anchorPublic"]') || find('[data-voice-field="anchor-public"]');
    let error = '';
    let notice = '';
    let boundPanel = null;
    let panelToggleHandler = null;

    const panel = () => find('[data-voice="panel"]');
    const body = () => find('[data-voice="body"]');

    function unbindPanel() {
        if (boundPanel && panelToggleHandler && typeof boundPanel.removeEventListener === 'function') {
            boundPanel.removeEventListener('toggle', panelToggleHandler);
        }
        boundPanel = null;
        panelToggleHandler = null;
    }

    function bindPanel() {
        unbindPanel();
        const el = panel();
        boundPanel = el || null;
        if (boundPanel && typeof boundPanel.addEventListener === 'function') {
            panelToggleHandler = () => {
                if (boundPanel?.open) {
                    renderBody();
                    void ensureCharacters();
                }
            };
            boundPanel.addEventListener('toggle', panelToggleHandler);
        }
    }

    function renderBody() {
        if (hasInvalidInput()) return;
        const host = body();
        const work = view.draft;
        if (!host) return;
        if (!work?.writing) {
            host.innerHTML = renderVoicePanelBody({});
            return;
        }
        const voiceState = readVoiceState(work.writing);
        const characters = Array.isArray(work.characters) ? work.characters : [];
        host.innerHTML = renderVoicePanelBody({ voiceState, characters, error, notice });
    }

    async function ensureCharacters() {
        const work = view.draft;
        if (!work?.id || Array.isArray(work.characters) || !api?.characters) return;
        const current = session;
        try {
            const list = await api.characters(work.id);
            if (current !== session || view.draft?.id !== work.id) return;
            work.characters = list;
            if (panel()?.open) renderBody();
        } catch {
            // Keep UI usable even if character list lookup fails transiently.
        }
    }

    function open() {
        bindPanel();
        if (panel()?.open) {
            renderBody();
            void ensureCharacters();
        }
    }

    function refresh() {
        if (panel()?.open) {
            renderBody();
            void ensureCharacters();
        }
    }

    function reset() {
        unbindPanel();
        session = {};
        invalidAnchor = false;
        invalidQuirks.clear();
        error = '';
        notice = '';
        const host = body();
        if (host) host.innerHTML = '';
    }

    function updateStatus(nextError, nextNotice = '') {
        error = nextError || (hasInvalidInput() ? '请先修正文风参考样段或角色语癖中的超长内容或非法字符。' : '');
        notice = nextNotice;
        const statusEl = find('[data-voice="status"]');
        if (statusEl) {
            statusEl.textContent = error || notice;
            statusEl.classList?.toggle('is-warning', Boolean(error));
        }
    }

    function handleInput(target) {
        if (!target || !view.draft?.writing) return false;
        const field = target.dataset?.voiceField;
        const quirkActorId = target.dataset?.voiceQuirk;
        if (!field && !quirkActorId) return false;

        const state = readVoiceState(view.draft.writing);
        if (state.legacy) return true;

        if (field === 'anchor-text') {
            const text = String(target.value ?? '');
            const count = countVoiceChars(text);
            const counter = find('[data-voice="anchor-count"]');
            if (counter) counter.textContent = `${count}/${VOICE_ANCHOR_MAX_CHARS}`;
            invalidAnchor = count > VOICE_ANCHOR_MAX_CHARS || forbiddenControls.test(text);
            const toggle = publicToggle();
            if (toggle) toggle.disabled = invalidAnchor;
            if (invalidAnchor) {
                changed?.();
                updateStatus(`文风参考样段最多 ${VOICE_ANCHOR_MAX_CHARS} 字，不能含非法字符，请修正后再保存。`);
                return true;
            }
            const nextVoice = {
                ...state.voice,
                anchor: { ...state.voice.anchor, text },
            };
            writeVoiceToWriting(view.draft.writing, nextVoice);
            updateStatus('');
            changed?.();
            onRefresh?.();
            return true;
        }

        if (field === 'anchor-public' || field === 'anchorPublic') {
            if (invalidAnchor) {
                target.checked = state.voice.anchor.public;
                updateStatus('请先修正超出字数上限或含非法字符的参考样段，再更改公开状态。');
                return true;
            }
            const nextVoice = {
                ...state.voice,
                anchor: { ...state.voice.anchor, public: Boolean(target.checked) },
            };
            writeVoiceToWriting(view.draft.writing, nextVoice);
            updateStatus('');
            changed?.();
            onRefresh?.();
            return true;
        }

        if (quirkActorId) {
            const text = String(target.value ?? '');
            const count = countVoiceChars(text);
            const counter = find(`[data-voice-quirk-count="${quirkActorId}"]`);
            if (counter) counter.textContent = `${count}/${VOICE_QUIRK_MAX_CHARS}`;
            if (count > VOICE_QUIRK_MAX_CHARS || forbiddenControls.test(text)) {
                invalidQuirks.add(quirkActorId);
                changed?.();
                updateStatus(`角色语癖最多 ${VOICE_QUIRK_MAX_CHARS} 字，不能含非法字符，请修正后再保存。`);
                return true;
            }
            invalidQuirks.delete(quirkActorId);
            const filtered = state.voice.quirks.filter(item => item.actorId !== quirkActorId);
            const quirks = text.trim() ? [...filtered, { actorId: quirkActorId, text }] : filtered;
            const nextVoice = { ...state.voice, quirks };
            writeVoiceToWriting(view.draft.writing, nextVoice);
            updateStatus('');
            changed?.();
            onRefresh?.();
            return true;
        }

        return false;
    }

    function addAllowLiteral(literal) {
        if (!view.draft?.writing) {
            return { ok: false, error: '当前没有可编辑的作品。' };
        }
        const result = addVoiceAllowLiteral(view.draft.writing, literal);
        if (!result.ok) {
            error = result.error;
            notice = '';
            if (panel()?.open) updateStatus(error);
            return result;
        }
        error = '';
        notice = '';
        changed?.();
        onRefresh?.();
        if (panel()?.open) renderBody();
        return result;
    }

    function handleClick(target) {
        if (!target) return false;
        const action = target.dataset?.voiceAction;
        const removeWord = target.dataset?.voiceRemoveAllow;

        if (action === 'add-allow') {
            const input = find('[data-voice-field="allow-input"]');
            const value = input ? input.value : '';
            const result = addAllowLiteral(value);
            if (result.ok && input) input.value = '';
            return true;
        }

        if (removeWord !== undefined) {
            if (!view.draft?.writing) return true;
            const result = removeVoiceAllowLiteral(view.draft.writing, removeWord);
            if (!result.ok) {
                updateStatus(result.error);
            } else {
                error = '';
                notice = '';
                changed?.();
                onRefresh?.();
                if (panel()?.open) renderBody();
            }
            return true;
        }

        if (action === 'keep-legacy') {
            updateStatus('', '已保留旧版文风扩展，不会覆盖原有数据。');
            return true;
        }

        if (action === 'reset-legacy') {
            if (!view.draft?.writing) return true;
            delete view.draft.writing.voice;
            error = '';
            notice = '已重置为新版文风卡，保存作品后生效。';
            changed?.();
            onRefresh?.();
            renderBody();
            return true;
        }

        return false;
    }

    return {
        open,
        refresh,
        reset,
        hasInvalidInput,
        addAllowLiteral,
        handleInput,
        handleClick,
    };
}

/**
 * Manages the pure-local Bridge Starter card on the New Work screen when
 * `draft.starterCharacterFilename` is present. Zero model calls.
 */
export function createBridgeStarterController({ find, view, apiFetch, applyToNewWork, confirmFn = message => window.confirm(message) } = {}) {
    let generation = 0;
    let abortController = null;
    let characterFilename = '';
    let lastApplied = { title: null, brief: null, text: null };
    let rawCard = null;
    let starter = null;
    let selectedValue = '';
    let userName = '';
    let fillTitle = false;
    let fillBrief = false;
    let selectedSamples = new Set();
    let loading = false;
    let error = '';

    const panel = () => find('[data-starter="panel"]');
    const body = () => find('[data-starter="body"]');

    function cancelInFlight() {
        if (abortController) {
            abortController.abort();
            abortController = null;
        }
    }

    function render() {
        const el = panel();
        const host = body();
        if (!el || !host) return;
        if (!characterFilename) {
            el.hidden = true;
            host.innerHTML = '';
            return;
        }
        el.hidden = false;
        host.innerHTML = renderBridgeStarterBody({
            loading,
            error,
            starter,
            selectedValue,
            userName,
            fillTitle,
            fillBrief,
            selectedSamples,
        });
    }

    function applyField(field, value, automatic = false) {
        const draft = view.draft;
        const current = (field === 'text' ? draft?.writing?.scenes?.[0]?.text
            : field === 'title' ? draft?.title : draft?.writing?.brief) || '';
        if (current === value) return true;
        if (current.trim() && current !== lastApplied[field]) {
            if (automatic || !confirmFn('该字段已有手动编辑的内容，确定用角色卡内容覆盖吗？')) return false;
        }
        applyToNewWork?.({ [field]: value });
        lastApplied[field] = value;
        return true;
    }

    async function load(filename) {
        cancelInFlight();
        lastApplied = { title: null, brief: null, text: null };
        generation += 1;
        const current = generation;
        characterFilename = typeof filename === 'string' ? filename.trim() : '';
        rawCard = null;
        starter = null;
        selectedValue = '';
        fillTitle = false;
        fillBrief = false;
        selectedSamples = new Set();
        error = '';

        if (!characterFilename) {
            loading = false;
            render();
            return null;
        }

        loading = true;
        render();
        const controller = new AbortController();
        abortController = controller;

        try {
            const card = await apiFetch('/api/characters/get', {
                method: 'POST',
                body: { avatar_url: characterFilename },
                signal: controller.signal,
            });
            if (current !== generation) return null;
            if (view?.draft && view.draft.id) return null;
            rawCard = card;
            starter = extractCardStarter(card, { userName });
            loading = false;
            error = '';
            render();
            return starter;
        } catch (err) {
            if (current !== generation || err?.name === 'AbortError') return null;
            loading = false;
            error = `读取角色卡失败：${writingProblem(err).message}`;
            render();
            return null;
        } finally {
            if (abortController === controller) abortController = null;
        }
    }

    function handleInput(target) {
        if (!target || !starter) return false;
        const field = target.dataset?.starterField;
        const sampleIndex = target.dataset?.starterSample;

        if (field === 'greeting') {
            const value = String(target.value ?? '');
            const greeting = starter.greetings.find(item => String(item.index) === value);
            if (applyField('text', greeting?.text || '')) selectedValue = value;
            render();
            return true;
        }

        if (field === 'user-name') {
            userName = String(target.value ?? '');
            starter = extractCardStarter(rawCard, { userName });
            const selected = selectedValue === ''
                ? null
                : starter.greetings.find(item => String(item.index) === String(selectedValue)) || null;
            const preview = find('[data-starter="preview"]');
            if (preview) {
                preview.textContent = selected ? selected.text : '当前选择「空白开始」，不会向开篇正文写入开场白。';
            }
            const warnings = find('[data-starter="warnings"]');
            if (warnings) warnings.innerHTML = renderStarterWarnings(selected);
            if (selected?.text.trim()) applyField('text', selected.text, true);
            return true;
        }

        if (field === 'fill-title') {
            if (applyField('title', target.checked ? starter.suggestedTitle : '')) fillTitle = Boolean(target.checked);
            else target.checked = fillTitle;
            return true;
        }

        if (field === 'fill-brief') {
            if (applyField('brief', target.checked ? starter.suggestedBrief : '')) fillBrief = Boolean(target.checked);
            else target.checked = fillBrief;
            return true;
        }

        if (sampleIndex !== undefined) {
            const idx = Number(sampleIndex);
            if (Number.isInteger(idx) && idx >= 0) {
                if (target.checked) selectedSamples.add(idx);
                else selectedSamples.delete(idx);
            }
            return true;
        }

        return false;
    }

    function handleClick(target) {
        if (!target) return false;
        if (target.dataset?.starterAction === 'retry' && characterFilename) {
            void load(characterFilename);
            return true;
        }
        return false;
    }

    function getPendingQuirks() {
        if (!characterFilename || !starter || !selectedSamples.size) return null;
        const samples = [...selectedSamples]
            .sort((a, b) => a - b)
            .map(idx => starter.dialogueSamples[idx])
            .filter(Boolean);
        if (!samples.length) return null;
        return { characterFilename, selectedSamples: samples };
    }

    function getSelectedGreeting() {
        if (!starter || selectedValue === '') return '';
        const selected = starter.greetings.find(item => String(item.index) === String(selectedValue));
        return selected?.text || '';
    }

    function reset() {
        cancelInFlight();
        generation += 1;
        characterFilename = '';
        rawCard = null;
        starter = null;
        selectedValue = '';
        userName = '';
        fillTitle = false;
        fillBrief = false;
        selectedSamples = new Set();
        loading = false;
        error = '';
        render();
    }

    return {
        load,
        handleInput,
        handleClick,
        getPendingQuirks,
        getSelectedGreeting,
        reset,
        dispose: reset,
    };
}

/**
 * Manages post-create work re-read and explicit confirmation banner for saving
 * checked dialogue samples into `writing.voice.quirks`.
 * Guards against cancel, work switch, offline/save errors, and never overwrites manual edits.
 */
export function createPostCreateQuirkController({ find, view, api, getEdits = () => 0, getGeneration = () => 0, locked = () => '', onSaved } = {}) {
    let generation = 0;
    let pending = null;
    let busy = false;
    let error = '';

    const slot = () => find('[data-post-quirk="slot"]');

    function render() {
        const host = slot();
        if (!host) return;
        if (!pending) {
            host.innerHTML = '';
            return;
        }
        host.innerHTML = renderPostCreateQuirkBanner({
            actorName: pending.actorName,
            proposedText: pending.proposedText,
            busy,
            error,
        });
    }

    function reset() {
        generation += 1;
        pending = null;
        busy = false;
        error = '';
        render();
    }

    async function prepare({ workId, characterFilename, selectedSamples } = {}) {
        generation += 1;
        const current = generation;
        pending = null;
        busy = false;
        error = '';
        render();

        const isCurrent = () => current === generation && view.draft?.id === workId;
        try {
            const target = await resolvePostCreateQuirkTarget({
                api,
                workId,
                characterFilename,
                selectedSamples,
                isCurrent,
            });
            if (!isCurrent() || !target) return null;
            pending = {
                workId,
                actorId: target.actorId,
                actorName: target.actorName,
                proposedText: target.proposedText,
                baseQuirkText: target.baseQuirkText,
                selectedSamples: [...selectedSamples],
            };
            render();
            return pending;
        } catch {
            if (current === generation) {
                pending = null;
                render();
            }
            return null;
        }
    }

    async function confirm() {
        if (!pending || busy) return false;
        const draft = view.draft;
        if (!draft?.id || draft.id !== pending.workId) {
            reset();
            return false;
        }

        const current = generation;
        const target = pending;
        error = locked();
        if (error) {
            render();
            return false;
        }
        const sent = structuredClone(draft);
        const nextWriting = sent.writing;
        const voiceState = readVoiceState(nextWriting);
        if (voiceState.legacy) {
            error = '当前作品包含旧版文风扩展，无法自动写入角色语癖。';
            render();
            return false;
        }

        const quirkText = voice => voice.quirks.find(item => item.actorId === target.actorId)?.text || '';
        const currentText = quirkText(voiceState.voice);
        if (currentText !== target.baseQuirkText) {
            target.baseQuirkText = currentText;
            target.proposedText = mergeSelectedQuirkSamples(currentText, target.selectedSamples);
            error = '检测到该角色语癖已手动修改，已重新合并预览，请再次确认后再写入。';
            render();
            return false;
        }
        const merge = (writing, voice) => writeVoiceToWriting(writing, {
            ...voice,
            quirks: [...voice.quirks.filter(item => item.actorId !== target.actorId),
                { actorId: target.actorId, text: target.proposedText }],
        });
        merge(nextWriting, voiceState.voice);

        busy = true;
        error = '';
        render();

        const workspace = getGeneration();
        const isCurrent = () => current === generation && workspace === getGeneration() && view.draft?.id === target.workId;
        const submitted = getEdits();
        try {
            const saved = await api.save(sent);
            if (!isCurrent()) return false;
            busy = false;
            pending = null;
            const live = view.draft;
            live.contentRevision = saved.contentRevision;
            live.baseline = saved.baseline;
            live.savedConnectionId = saved.connectionId;
            const state = readVoiceState(live.writing);
            if (!state.legacy && quirkText(state.voice) === target.baseQuirkText) merge(live.writing, state.voice);
            view.dirty = getEdits() !== submitted;
            render();
            onSaved?.(live);
            return true;
        } catch (err) {
            if (!isCurrent()) return false;
            busy = false;
            error = `写入失败，未覆盖正文内容。${writingProblem(err).message}`;
            render();
            return false;
        }
    }

    async function handleClick(target) {
        const action = target?.dataset?.postQuirkAction;
        if (!action) return false;
        if (action === 'dismiss') {
            reset();
            return true;
        }
        if (action === 'confirm') {
            await confirm();
            return true;
        }
        return false;
    }

    return {
        prepare,
        confirm,
        get busy() { return busy; },
        handleClick,
        reset,
        dispose: reset,
        get pending() { return Boolean(pending); },
    };
}
