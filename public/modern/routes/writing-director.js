import { sceneProgress } from '../actions/writing-timeline.js';
import { writingProblem } from '../actions/writing.js';
import { appendDraft, directorContent, parseActorStepOutput, sanitizePublicText } from '../actions/writing-director.js';
import { planActions, planContent, readPlan } from '../actions/writing-plan.js';
import { applyRewrite, readRewrite, readSelection, rewriteContent, toControl } from '../actions/writing-rewrite.js';
import { verifyRewriteTarget } from '../actions/writing-deslop.js';
import { freezeWritingRun, PROSE_TRUNCATION_WARNING, STRUCTURED_TRUNCATION_MESSAGE } from '../actions/writing-task.js';
import { renderActors, renderCast, renderDirectorConnections, renderSteps } from '../components/writing-director.js';
import { createHunkController } from '../components/writing-hunk.js';
import { renderRewriteDiff, renderRewritePreview } from '../components/writing-rewrite.js';
import { escapeHtml, formatNumber } from '../core/utils.js';

// 一个作品同时只有一轮演绎。run 保存起稿时的正文和各步结果，采纳前不接触草稿。
// phase：running 生成中，paused 等作者继续，unknown 结果未确认，ready 可采纳。
// 人物自主的每一步先选人再演绎，选人结果记在 run.plan，不算步数，也不进入正文和计时。
// replaceText 可选，提供时重写和撤销使用各自的版本名称。
export function createDirector({ find, api, view, adopt, replaceText, showClock, locked, pendingChanged, budget = null }) {
    const part = name => find(`[data-director="${name}"]`);
    const field = name => find(`[data-director-field="${name}"]`);
    const button = action => find(`[data-director-action="${action}"]`);
    let work = null;
    let run = null;
    let undo = null;
    let hunkUndoMeta = null;
    let pendingTarget = null;
    let characters = null;
    let cast = [];
    let loading = false;
    let loadError = '';
    let opened = false;
    let notice = '';
    let error = '';

    const active = () => Boolean(run && run.phase !== 'ready');
    const currentScene = () => work.writing.scenes.find(scene => scene.id === work.writing.activeSceneId);
    const manuscript = () => find('[data-writing-field="text"]');
    const actorIds = () => cast.filter(Boolean);
    const pausable = () => Boolean(run?.phase === 'running' && !run.stopping && !run.pausing && (run.remaining > 1 || run.planning));
    const undoable = () => {
        if (!undo || run || locked()) return false;
        const scene = currentScene();
        return scene.id === undo.sceneId && scene.text === undo.after;
    };
    function buildAdoptedProjections(composedText) {
        if (!run?.steps.length) return [];
        const fullProposed = appendDraft(run.scene.text, run.steps);
        const newProjections = [];
        if (composedText === fullProposed) {
            for (const step of run.steps) {
                if (step.actorId && step.publicText && step.publicText !== step.text) {
                    newProjections.push({ actorId: step.actorId, text: step.text, publicText: step.publicText });
                }
            }
        } else {
            const searchScope = composedText.startsWith(run.scene.text)
                ? composedText.slice(run.scene.text.length)
                : composedText;
            const knownCharacters = characters || work?.characters || [];
            const privateFacts = (work?.writing?.research?.facts || []).filter(item => item?.visibleTo !== null);
            const aliases = work?.writing?.research?.aliases;
            const strictWork = Boolean(work?.writing?.research?.strict);
            for (const step of run.steps) {
                if (!step.actorId || !step.text) continue;
                const hasCustomPublic = Boolean(step.publicText && step.publicText !== step.text);
                if (!hasCustomPublic && !strictWork) continue;
                if (hasCustomPublic && searchScope.includes(step.text)) {
                    newProjections.push({ actorId: step.actorId, text: step.text, publicText: step.publicText });
                    continue;
                }
                const actorName = knownCharacters.find(item => item.id === step.actorId)?.name || '';
                const lines = step.text.split('\n');
                let idx = 0;
                while (idx < lines.length) {
                    if (!lines[idx].trim() || !searchScope.includes(lines[idx])) {
                        idx++;
                        continue;
                    }
                    let end = idx;
                    while (end + 1 < lines.length) {
                        const candidate = lines.slice(idx, end + 2).join('\n');
                        if (searchScope.includes(candidate)) end++;
                        else break;
                    }
                    const fragment = lines.slice(idx, end + 1).join('\n').trim();
                    idx = end + 1;
                    if (!fragment) continue;
                    const sanitized = sanitizePublicText(fragment, {
                        actorId: step.actorId,
                        actorName,
                        aliases,
                        characters: knownCharacters,
                        privateFacts,
                    });
                    if (sanitized !== fragment) {
                        newProjections.push({ actorId: step.actorId, text: fragment, publicText: sanitized });
                    }
                }
            }
        }
        if (!newProjections.length) return [];
        const existing = Array.isArray(currentScene().publicProjections) ? currentScene().publicProjections : [];
        const seen = new Set();
        const merged = [];
        for (const item of [...existing, ...newProjections]) {
            if (!item?.actorId || !item?.text || !item?.publicText || !composedText.includes(item.text)) continue;
            const key = `${item.actorId}\0${item.text}`;
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(item);
        }
        return merged.slice(-64);
    }

    function buildAdoptUpdates(composedText) {
        const updates = {};
        if (!run || run.mode === 'rewrite') return updates;
        if (run.mode !== 'compose') updates.progress = { ...sceneProgress(currentScene()), rotation: run.firstTurn + run.steps.length };
        if (run.worldInfo) updates.worldInfo = structuredClone(run.worldInfo);
        const projections = buildAdoptedProjections(composedText);
        if (projections.length) updates.publicProjections = projections;
        return updates;
    }

    const hasAnyProgressText = progress => Boolean(
        progress && (
            (typeof progress.location === 'string' && progress.location.length > 0)
            || (typeof progress.relationships === 'string' && progress.relationships.length > 0)
            || (typeof progress.notes === 'string' && progress.notes.length > 0)
        ),
    );

    function capturePreApplyMeta(isRewrite, updates) {
        const scene = currentScene();
        return {
            sceneId: scene.id,
            isRewrite,
            touchedRotation: !isRewrite && updates.progress !== undefined,
            hadProgress: Boolean(scene.progress),
            prevRotation: scene.progress?.rotation,
            touchedWorldInfo: !isRewrite && updates.worldInfo !== undefined,
            hadWorldInfo: Object.hasOwn(scene, 'worldInfo'),
            prevWorldInfo: scene.worldInfo !== undefined ? structuredClone(scene.worldInfo) : undefined,
            hadWritingWorldInfo: Object.hasOwn(work.writing, 'worldInfo'),
            prevWritingWorldInfo: work.writing.worldInfo !== undefined ? structuredClone(work.writing.worldInfo) : undefined,
            touchedPublicProjections: updates.publicProjections !== undefined,
            hadPublicProjections: Object.hasOwn(scene, 'publicProjections'),
            prevPublicProjections: scene.publicProjections !== undefined ? structuredClone(scene.publicProjections) : undefined,
        };
    }

    const hunk = createHunkController({
        scope: 'director',
        find,
        getCurrentScene: () => work ? currentScene() : null,
        canApply: () => Boolean(
            work
            && run?.steps.length
            && !active()
            && !locked()
            && !view.conflict
            && !staleReason()
            && (!run.targeted || verifyPendingTarget(run.targeted).ok),
        ),
        canUndo: () => !active() && !locked() && !view.conflict,
        onApply(text) {
            if (run.mode === 'rewrite' && run.targeted) {
                const check = verifyPendingTarget(run.targeted);
                if (!check.ok) {
                    pendingTarget = null;
                    throw new Error(check.reason);
                }
            }
            const isRewrite = run.mode === 'rewrite';
            const updates = buildAdoptUpdates(text);
            const preApply = capturePreApplyMeta(isRewrite, updates);
            if (replaceText) replaceText(text, '逐块导演采纳前', updates);
            else adopt(text, updates);
            showClock?.();
            hunkUndoMeta = preApply;
            clear('已应用逐块采纳，原文已留版，请检查后保存作品。');
            return true;
        },
        onUndo(text) {
            const meta = hunkUndoMeta;
            const scene = currentScene();
            const restoreUpdates = {};
            const matched = Boolean(meta && scene && scene.id === meta.sceneId);
            let deleteProgress = false;
            if (matched) {
                if (!meta.isRewrite && meta.touchedRotation) {
                    const currentProgress = scene.progress;
                    if (!meta.hadProgress && !hasAnyProgressText(currentProgress) && meta.prevRotation === undefined) {
                        deleteProgress = true;
                    } else {
                        const restoredProgress = { ...sceneProgress(scene) };
                        if (meta.prevRotation === undefined) restoredProgress.rotation = 0;
                        else restoredProgress.rotation = meta.prevRotation;
                        restoreUpdates.progress = restoredProgress;
                    }
                }
                if (!meta.isRewrite && meta.touchedWorldInfo && meta.hadWorldInfo && meta.prevWorldInfo !== undefined) {
                    restoreUpdates.worldInfo = structuredClone(meta.prevWorldInfo);
                }
                if (meta.touchedPublicProjections && meta.hadPublicProjections && meta.prevPublicProjections !== undefined) {
                    restoreUpdates.publicProjections = structuredClone(meta.prevPublicProjections);
                }
            }
            if (replaceText) replaceText(text, '撤销逐块采纳前', restoreUpdates);
            else adopt(text, restoreUpdates);
            hunkUndoMeta = null;
            if (matched) {
                const activeSceneNow = currentScene();
                if (deleteProgress) delete activeSceneNow.progress;
                if (!meta.isRewrite && meta.touchedWorldInfo) {
                    if (!meta.hadWorldInfo) delete activeSceneNow.worldInfo;
                    if (meta.hadWritingWorldInfo) work.writing.worldInfo = structuredClone(meta.prevWritingWorldInfo);
                    else delete work.writing.worldInfo;
                }
                if (meta.touchedPublicProjections && !meta.hadPublicProjections) {
                    delete activeSceneNow.publicProjections;
                }
            }
            showClock?.();
            notice = '已撤销本次逐块采纳，请检查后保存作品。';
            refresh();
        },
    });

    function staleReason() {
        if (!run) return '';
        const scene = currentScene();
        if (scene.id !== run.scene.id) return `场景已切换，这份结果属于「${run.scene.title || '未命名场景'}」，已过时，不能采纳。可复制需要的文字，或放弃后重新生成。`;
        if (scene.text !== run.scene.text) return '正文已在生成后修改，这份结果已过时，不能采纳。可复制需要的文字，或放弃后重新生成。';
        // 本轮使用冻结的连接，修改连接不改变稿件依据。
        if (view.conflict || view.dirty && !view.routingOnly || work.contentRevision !== run.revision) {
            return '作品资料已在生成后变动，这份结果已过时，不能采纳。可复制需要的文字，或放弃后重新生成。';
        }
        return '';
    }

    // 暂停后依据已变时无法继续，允许直接放弃。
    const discardable = () => Boolean(run && (!active() || run.phase === 'paused' && staleReason()));

    function blockReason(kind = 'direct') {
        if (locked()) return locked();
        if (view.conflict) return '请先处理版本冲突。';
        if (view.busy === 'save') return '正在保存，完成后即可生成。';
        if (view.dirty) return '有未保存的修改。生成使用已保存的当前场景，请先保存作品。';
        if (!work.connectionId && !field('connection').value && !work.writing.tiers?.overrides?.[kind]) return '请在「本次使用」中选择模型连接。';
        return '';
    }

    // 划选正文时单独更新。偏移到提交时才精确换算。
    function refreshRewrite() {
        if (!work) return;
        const { selectionStart, selectionEnd } = manuscript();
        if (pendingTarget) {
            const scene = currentScene();
            if (!scene || scene.id !== pendingTarget.sceneId
                || selectionStart !== pendingTarget.controlStart
                || selectionEnd !== pendingTarget.controlEnd) {
                pendingTarget = null;
            }
        }
        const rewriting = run?.mode === 'rewrite';
        const length = rewriting ? run.range.end - run.range.start : selectionEnd - selectionStart || 0;
        part('selection').textContent = length ? `${rewriting ? '已锁定' : '已选'} ${formatNumber(length)} 字符` : '未选择文字';
        button('rewrite').textContent = rewriting && run.steps.length ? '换一版' : '重写选区';
        button('rewrite').disabled = Boolean(active() || blockReason('rewrite') || staleReason() || (run ? !rewriting : !length));
    }

    function verifyPendingTarget(target) {
        if (!target || !work) return { ok: true };
        return verifyRewriteTarget({
            scene: currentScene(),
            expectedSceneId: target.sceneId,
            expectedRevision: target.expectedRevision,
            actualRevision: work.contentRevision,
            expectedParagraph: target.expectedParagraph,
            range: target.range,
            expectedSlice: target.expectedSlice,
        });
    }

    function prepareTargetedRewrite({ sceneId, start, end, expectedSlice, expectedRevision, instruction } = {}) {
        if (!work) return false;
        if (run) {
            showError('导演区已有未处理的候选结果，请先采纳或放弃后再带入新的选区重写。');
            return false;
        }
        const scene = currentScene();
        if (!scene || scene.id !== sceneId) {
            showError('目标场景已切换或不存在，请重新定位后再试。');
            return false;
        }
        const range = { start, end };
        const check = verifyRewriteTarget({
            scene,
            expectedSceneId: sceneId,
            expectedRevision,
            actualRevision: work.contentRevision,
            expectedParagraph: expectedSlice,
            range,
            expectedSlice,
        });
        if (!check.ok) {
            pendingTarget = null;
            showError(check.reason);
            return false;
        }
        const controlStart = toControl(scene.text, start);
        const controlEnd = toControl(scene.text, end);
        pendingTarget = {
            sceneId,
            expectedRevision,
            range,
            expectedSlice,
            expectedParagraph: expectedSlice,
            controlStart,
            controlEnd,
        };
        const editor = manuscript();
        editor?.setSelectionRange?.(controlStart, controlEnd);
        const rewriteInput = field('rewrite');
        if (rewriteInput) {
            rewriteInput.value = typeof instruction === 'string' ? instruction : '';
            const details = rewriteInput.closest?.('details');
            if (details) details.open = true;
        }
        showError('');
        refreshRewrite();
        if (rewriteInput && typeof rewriteInput.focus === 'function') {
            rewriteInput.focus({ preventScroll: false });
        } else {
            button('rewrite')?.focus?.({ preventScroll: false });
        }
        return true;
    }

    function actorHint() {
        const actor = field('actor').value;
        const strict = work.writing.research?.strict;
        if (actor === 'auto') {
            return `每步先选人再演绎，共调用两次模型。演员会收到自己的卡片、所知的记忆与考据、正文和续稿、导演指令及公开简述${strict ? '' : '，以及命中的世界书（开启严格视角可排除）'}，不会收到创作简述、调度要求和停笔要求。`;
        }
        return strict && actor ? '严格视角下，角色自己的卡片、当前正文和续稿、导演指令、停笔要求及公开简述仍会传给模型。' : '';
    }

    // 正文每次输入都会调用，只改状态文字和按钮，不重建表单或预览。
    function refresh() {
        pendingChanged();
        if (!work) return;
        const busy = active();
        const phase = run?.phase;
        const blocked = blockReason();
        const stale = staleReason();
        const hint = part('hint');
        hint.textContent = busy ? '' : blocked || `将使用已保存的场景「${currentScene().title || '未命名场景'}」。${actorHint()}`;
        hint.classList.toggle('is-warning', Boolean(blocked));
        for (const action of ['step', 'continuous']) {
            button(action).disabled = Boolean(busy || blocked || stale || run?.truncated || ['compose', 'rewrite'].includes(run?.mode));
        }
        button('compose').disabled = Boolean(busy || blockReason('compose') || run);
        button('pause').disabled = !pausable();
        button('stop').disabled = !busy || run.stopping;
        button('undo').hidden = !undoable();
        refreshRewrite();
        button('resume').hidden = !['paused', 'unknown'].includes(phase);
        button('resume').disabled = Boolean(phase === 'paused' && stale);
        button('resume').textContent = phase === 'unknown' ? '检查状态' : '继续下一步';
        const status = phase === 'running' ? run.stopping ? '正在停止…'
            : `${run.planning ? '正在选择下一位人物' : `正在生成：${run.label}`}…${run.pausing ? '完成后暂停。' : ''}`
            : phase === 'paused' ? stale ? '已暂停，后续步骤不能继续。' : `已暂停，还有 ${run.remaining} 步。可修改导演指令后继续。${run.truncated ? `注意：${PROSE_TRUNCATION_WARNING}` : ''}` : notice;
        // 流式更新时不重复播报相同状态。
        if (part('status').textContent !== status) part('status').textContent = status;
        part('result').hidden = !run?.steps.length && !run?.live;
        part('live').hidden = !run?.live;
        part('live').textContent = run?.live || '';
        part('stale').hidden = !stale;
        if (part('stale').textContent !== stale) part('stale').textContent = stale;
        button('adopt').disabled = Boolean(busy || stale || locked() || !run?.steps.length);
        button('discard').disabled = !discardable();
        hunk.syncState();
    }

    // 整个字段放不下时从标签开始显示，按钮直接滚到控件本身。
    function revealFocus({ target }) {
        if (!target.matches(':focus-visible') || !target.getClientRects().length) return;
        const field = target.closest('.field-label') || target;
        const available = window.innerHeight - find('.writing-editor-head').getBoundingClientRect().bottom;
        const block = field.getBoundingClientRect().height > available - 16 ? 'start' : 'nearest';
        field.scrollIntoView({ block, behavior: 'instant' });
    }

    // 每次进入暂停只调用一次。作者仍停在操作区且没有在填写时，才露出状态和继续按钮，不移动焦点。
    function revealPause() {
        const actions = part('actions');
        if (!actions.isConnected || document.activeElement?.matches('textarea, select, input:not([type="checkbox"])')) return;
        const { top, bottom, height } = actions.getBoundingClientRect();
        if (!height || top >= window.innerHeight || bottom <= find('.writing-editor-head').getBoundingClientRect().bottom) return;
        for (const element of [part('status'), button('resume')]) element.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }

    function showError(message) {
        error = message;
        part('error').innerHTML = error ? `<div class="writing-error" role="alert">${escapeHtml(error)}</div>` : '';
    }

    function showSteps() {
        const rewritten = run?.mode === 'rewrite' && run.steps[0]?.text;
        part('steps').innerHTML = rewritten ? renderRewritePreview(run.scene.text, run.range, rewritten) : renderSteps(run?.steps || []);
        part('diff').hidden = !rewritten;
        part('diff').innerHTML = rewritten ? renderRewriteDiff(run.original, rewritten) : '';
        if (run?.steps.length && !active()) {
            const proposed = rewritten
                ? applyRewrite(run.scene.text, run.range, rewritten)
                : appendDraft(run.scene.text, run.steps);
            hunk.setCandidate({ sceneId: run.scene.id, originalText: run.scene.text, proposedText: proposed });
        } else {
            hunk.clearCandidate();
        }
        refresh();
    }

    function showCast() {
        const actor = field('actor').value;
        const auto = actor === 'auto';
        part('schedule').hidden = !auto;
        part('cast').hidden = !auto && actor !== 'rotate';
        if (!part('cast').hidden) part('cast').innerHTML = renderCast(characters, cast, auto);
    }

    function showActors() {
        const actor = field('actor');
        actor.innerHTML = renderActors(characters || [], actor.value);
        showCast();
        button('characters').hidden = !loadError;
        button('characters').textContent = `${loadError}点此重试`;
    }

    async function loadCharacters() {
        if (loading || characters) return;
        const target = work;
        loading = true;
        loadError = '';
        try {
            const result = target.characters || await api.characters(target.id);
            if (target !== work) return;
            characters = result;
            cast = characters.map(item => item.id);
        } catch (problem) {
            if (target === work) loadError = `读取角色失败。${writingProblem(problem).message}`;
        } finally {
            loading = false;
            if (target === work) showActors();
            else if (work && opened) void loadCharacters();
        }
    }

    function showConnections() {
        if (!work) return;
        const select = field('connection');
        select.innerHTML = renderDirectorConnections(view.connections, work.writing.tiers?.overrides?.direct || work.connectionId, select.value);
        if (work.writing.tiers && select.options?.length) select.options[0].textContent = '按环节选择（主力 / 辅助）';
        refresh();
    }

    function open() {
        opened = true;
        void loadCharacters();
        refresh();
    }

    function dispose() {
        // 离开作品时停掉仍在进行的调用。迟到的结果因 run 已换而丢弃。
        run?.task?.stop();
        run = undo = pendingTarget = hunkUndoMeta = null;
        hunk.resetAll();
        pendingChanged();
    }

    function setWork(draft) {
        dispose();
        work = draft?.id ? draft : null;
        characters = null;
        opened = false;
        loadError = notice = '';
        if (!work) return;
        for (const type of ['select', 'selectionchange', 'keyup', 'click']) manuscript().addEventListener?.(type, refreshRewrite);
        find('#writing-panel-director').addEventListener?.('focusin', revealFocus);
        showError('');
        showActors();
        showConnections();
    }

    function readNumber(name, label) {
        const input = field(name);
        const value = Number(input.value);
        if (!Number.isInteger(value) || value < Number(input.min) || value > Number(input.max)) {
            input.focus();
            throw new Error(`${label}请填写 ${input.min} 到 ${input.max} 之间的整数。`);
        }
        return value;
    }

    function nextActor(turn) {
        let id = field('actor').value;
        if (id === 'rotate') {
            if (!cast.length) throw new Error('请至少勾选一位参与轮换的角色。');
            id = cast[turn % cast.length];
        }
        return characters?.find(item => item.id === id) || null;
    }

    function previewSpec() {
        if (!work) return null;
        const { title, writing } = work;
        const scene = currentScene();
        if (!scene) return null;
        const index = writing.scenes.findIndex(item => item.id === scene.id);
        const previous = writing.scenes[index - 1];
        const details = { title, kind: writing.kind, brief: writing.brief, research: writing.research };
        const continuing = Boolean(
            run
            && run.phase === 'ready'
            && !staleReason()
            && run.steps?.length > 0
            && !['rewrite', 'compose'].includes(run.mode)
            && !run.truncated,
        );
        const steps = continuing ? run.steps : [];
        const selectedActorMode = field('actor')?.value || '';
        const knownCharacters = characters || work.characters || [];
        let actor = null;
        if (selectedActorMode === 'rotate' && cast.length) {
            const turn = continuing ? run.firstTurn + run.steps.length : sceneProgress(scene).rotation;
            const id = cast[turn % cast.length];
            actor = knownCharacters.find(item => item.id === id) || null;
        } else if (selectedActorMode && selectedActorMode !== 'auto') {
            actor = knownCharacters.find(item => item.id === selectedActorMode) || null;
        }
        const wordsRaw = Number(field('words')?.value);
        const words = Number.isInteger(wordsRaw) && wordsRaw >= 50 && wordsRaw <= 10000 ? wordsRaw : 500;
        const directive = field('directive')?.value.trim() || '';
        const ending = field('ending')?.value.trim() || '';
        const strictMulti = Boolean(writing.research?.strict && actor && ['auto', 'rotate'].includes(selectedActorMode) && knownCharacters.length >= 2);
        const content = directorContent({
            mode: 'step', work: details, scene, previous, steps, actor,
            action: undefined, directive, words, ending, step: continuing ? run.steps.length + 1 : 1, total: 1,
            characters: knownCharacters, strictMulti,
        });
        const connectionId = field('connection')?.value || '';
        const previousTurnId = continuing ? run.previousTurnId : undefined;
        return {
            kind: 'direct',
            sceneId: scene.id,
            ...(actor ? { actorId: actor.id } : {}),
            ...(connectionId ? { connectionId } : {}),
            ...(previousTurnId ? { previousTurnId } : {}),
            content,
        };
    }

    // 每一步开始时才读取表单，作者在上一步期间写下的意图会直接生效。
    function prepare(current) {
        if (staleReason()) {
            throw new Error(`${currentScene().text === current.scene.text ? '作品资料已变动' : '当前场景正文已修改'}，后续步骤没有继续生成。`);
        }
        const { title, writing } = current.draft;
        const { scene } = current;
        const details = { title, kind: writing.kind, brief: writing.brief, research: writing.research };
        const createTask = spec => {
            const attach = budget?.getTurnAttachment('director', { ...spec, sceneId: scene.id, connectionId: current.connectionId }) || {};
            current.task = api.createTask(current.draft, { ...spec, ...attach, sceneId: scene.id, connectionId: current.connectionId }, current.frozen);
        };
        current.planning = false;
        const selectedActorMode = field('actor').value;
        const knownCharacters = characters || work.characters || [];
        if (current.mode === 'rewrite') {
            if (current.targeted) {
                const check = verifyPendingTarget(current.targeted);
                if (!check.ok) throw new Error(check.reason);
            }
            current.label = '选区重写';
            const rewriteActor = writing.research?.strict && !['', 'rotate', 'auto'].includes(selectedActorMode)
                ? knownCharacters.find(item => item.id === selectedActorMode) || null
                : null;
            current.actor = rewriteActor;
            current.actorMode = selectedActorMode;
            current.strictMulti = false;
            createTask({
                kind: 'rewrite',
                validateBeforeSend: () => run === current && !staleReason() && verifyPendingTarget(current.targeted).ok,
                ...(rewriteActor ? { actorId: rewriteActor.id } : {}),
                content: rewriteContent({
                    work: details, scene, range: current.range, instructions: field('rewrite').value.trim(),
                    actor: rewriteActor,
                }),
            });
            return;
        }
        const compose = current.mode === 'compose';
        const index = writing.scenes.findIndex(item => item.id === scene.id);
        const previous = writing.scenes[index - 1];
        const directive = field('directive').value.trim();
        const ending = field('ending').value.trim();
        const words = readNumber('words', '目标字数');
        const auto = !compose && selectedActorMode === 'auto';
        if (auto) {
            const ids = actorIds();
            if (!characters || !ids.length) throw new Error('请至少勾选一位可自主行动的人物。');
            const content = planContent({
                work: details, scene, previous, steps: current.steps, characters, cast: ids,
                directive, schedule: field('schedule').value.trim(), ending, remaining: current.remaining,
            });
            const { plan } = current;
            // 暂停期间改过依据才重新选人，否则沿用已完成的选择。
            if (!plan || !ids.includes(plan.actor.id) || current.resumed && plan.content !== content) {
                Object.assign(current, { plan: null, planning: true, planInput: { content, cast: ids } });
                createTask({ kind: 'plan', content });
                return;
            }
        } else {
            current.plan = null;
        }
        const { plan } = current;
        const actor = plan ? plan.actor : compose ? null : nextActor(current.firstTurn + current.steps.length);
        const strictMulti = Boolean(writing.research?.strict && actor && ['auto', 'rotate'].includes(selectedActorMode) && knownCharacters.length >= 2);
        current.actor = actor;
        current.actorMode = selectedActorMode;
        current.strictMulti = Boolean(writing.research?.strict && actor);
        const content = directorContent({
            mode: current.mode, work: details, scene, previous, steps: current.steps, actor,
            action: plan && planActions.get(plan.action), directive, words,
            // 步数和停笔安排属于调度，不告诉自主行动的演员。
            ending: plan ? '' : ending,
            step: plan ? 1 : current.total - current.remaining + 1, total: plan ? 1 : current.total,
            characters: knownCharacters, strictMulti,
        });
        current.label = compose ? '短篇' : `第 ${current.steps.length + 1} 步 · ${actor?.name || '叙述者'}`;
        createTask({
            kind: compose ? 'compose' : 'direct', actorId: actor?.id,
            previousTurnId: current.previousTurnId, content,
        });
    }

    // 只有演绎结果计入步数和世界书计时。
    function receive(current, text) {
        const { turn, truncated } = current.task;
        const isTruncated = Boolean(truncated || turn?.finishReason === 'length');
        current.live = '';
        if (current.planning) {
            if (isTruncated) throw new Error(STRUCTURED_TRUNCATION_MESSAGE);
            const { content, cast: ids } = current.planInput;
            const plan = readPlan(text, characters, ids);
            if (plan.stop) {
                current.remaining = 0;
                current.ended = `人物自主停笔${plan.reason ? `：${plan.reason}` : ''}。`;
            } else {
                current.plan = { ...plan, content };
            }
        } else if (current.mode === 'rewrite') {
            let rewritten;
            try {
                rewritten = readRewrite(text, current.original);
            } catch (problem) {
                throw isTruncated ? new Error(STRUCTURED_TRUNCATION_MESSAGE) : problem;
            }
            if (isTruncated) current.truncated = true;
            current.steps = [{ label: current.label, text: rewritten }];
            current.remaining = 0;
        } else {
            current.previousTurnId = isTruncated ? undefined : turn?.id;
            current.worldInfo = isTruncated ? undefined : turn?.writingWorldInfo;
            if (isTruncated) current.truncated = true;
            const knownCharacters = characters || work.characters || [];
            const privateFacts = (current.draft.writing.research?.facts || []).filter(item => item?.visibleTo !== null);
            const parsed = parseActorStepOutput(text, {
                strictMulti: Boolean(current.strictMulti),
                actorId: current.actor?.id || '',
                actorName: current.actor?.name || '',
                aliases: current.draft.writing.research?.aliases,
                characters: knownCharacters,
                privateFacts,
            });
            current.steps.push({
                label: current.label,
                text: parsed.text,
                ...(current.actor ? { actorId: current.actor.id } : {}),
                publicText: parsed.publicText,
            });
            current.plan = null;
            current.remaining = isTruncated ? 0 : current.remaining - 1;
        }
        current.task = null;
    }

    function finishNotice({ stopping, ended, steps, truncated }) {
        const kept = steps.length ? '已完成的部分可以采纳或放弃。' : '正文没有改动。';
        const warning = truncated && steps.length ? `注意：${PROSE_TRUNCATION_WARNING}` : '';
        if (ended) return ended + kept + warning;
        if (stopping) return `已停止，${kept}${warning}`;
        return (run.mode === 'rewrite' ? '重写完成，采纳后才会替换选区。' : '生成完成，采纳后才会加入草稿。') + warning;
    }

    async function advance() {
        const current = run;
        current.phase = 'running';
        current.pausing = false;
        notice = '';
        showError('');
        try {
            // 停止时仍要等未确认的调用收尾，但不再开始新的一步。
            while (current.remaining && (current.task || !current.stopping)) {
                if (!current.task) prepare(current);
                current.resumed = false;
                refresh();
                const text = await current.task.run(turn => {
                    if (run !== current || current.planning) return;
                    current.live = turn.content || '';
                    refresh();
                });
                if (run !== current) return;
                const planned = current.planning;
                receive(current, text);
                showSteps();
                // 依据已变时不停在暂停，由 prepare 拒绝下一步并收尾。
                if (current.remaining && !current.stopping && (current.pausing || !planned && field('pause').checked) && !staleReason()) {
                    current.phase = 'paused';
                    return;
                }
            }
            current.phase = 'ready';
            notice = finishNotice(current);
        } catch (problem) {
            if (run !== current) return;
            const parsed = writingProblem(problem);
            const { message } = parsed;
            if (problem?.code === 'plan-fingerprint-mismatch' || parsed.code === 'plan-fingerprint-mismatch') {
                current.task = null;
                current.live = '';
                current.phase = 'ready';
                showError(message);
                void budget?.handleDriftMismatch('director');
                return;
            }
            if (problem.unresolved) {
                current.phase = 'unknown';
                showError(`${message} 本次结果尚未确认，请点「检查状态」，不会重复生成。`);
                return;
            }
            current.task = null;
            current.live = '';
            current.phase = 'ready';
            if (!problem.stopped) showError(message);
            else notice = finishNotice({ ...current, stopping: true });
        } finally {
            if (run === current) {
                // 结果未确认时保留停止意图，核对到已完成的结果后也不再开始下一步。
                if (current.phase === 'ready') current.stopping = false;
                if (current.phase === 'ready' && !current.steps.length) run = null;
                if (current.phase === 'ready' && current.steps.length) showSteps();
                else refresh();
                if (current.phase === 'paused') revealPause();
            }
        }
    }

    async function start(mode) {
        if (run?.truncated && mode !== 'rewrite') return showError('请先恢复或放弃截断片段。');
        if (active() || blockReason(['compose', 'rewrite'].includes(mode) ? mode : 'direct') || staleReason() || run && (mode !== run.mode || mode === 'compose')
            && [mode, run.mode].some(value => ['compose', 'rewrite'].includes(value))) return;
        let total = 1;
        let range = run?.range;
        let targeted = run?.targeted || null;
        try {
            if (mode === 'continuous') total = readNumber('steps', '连续步数');
            if (mode === 'rewrite') {
                if (!run && pendingTarget) {
                    const check = verifyPendingTarget(pendingTarget);
                    if (!check.ok) {
                        pendingTarget = null;
                        throw new Error(check.reason);
                    }
                    targeted = { ...pendingTarget };
                    range = { ...pendingTarget.range };
                } else if (targeted) {
                    const check = verifyPendingTarget(targeted);
                    if (!check.ok) throw new Error(check.reason);
                }
                range ||= readSelection(currentScene().text, manuscript());
                if (!field('rewrite').value.trim()) {
                    field('rewrite').focus();
                    throw new Error('请填写重写指令。');
                }
            }
        } catch (problem) {
            showError(problem.message);
            return;
        }
        const { text } = currentScene();
        // 未采纳的步骤继续累积，新一步能看到前面的稿子。
        // 各个场景独立轮换。轮次在采纳时才推进，放弃后仍从 firstTurn 重来。
        run ||= {
            scene: structuredClone(currentScene()), revision: work.contentRevision,
            firstTurn: sceneProgress(currentScene()).rotation, steps: [], live: '', task: null,
            ...range ? { range, original: text.slice(range.start, range.end) } : {},
            ...targeted ? { targeted } : {},
        };
        run.draft = structuredClone(work);
        run.frozen = freezeWritingRun(work, view.connections);
        run.connectionId = field('connection').value;
        Object.assign(run, { mode, total, remaining: total, stopping: false, plan: null, ended: '', truncated: false });
        await advance();
    }

    async function stop() {
        if (!active() || run.stopping) return;
        run.stopping = true;
        run.task?.stop();
        // 暂停或结果未确认时没有正在等待的调用，由 advance 收尾。
        if (run.phase === 'running') refresh();
        else await advance();
    }

    async function resume() {
        if (run?.phase === 'paused' ? staleReason() : run?.phase !== 'unknown') return;
        // 依据已变且提交未获确认时，只找回已受理的调用并停止，不重发旧请求。
        if (run.phase === 'unknown' && !run.task.turn && staleReason()) {
            run.stopping = true;
            run.task.stop();
        }
        run.resumed = run.phase === 'paused';
        await advance();
    }

    function clear(message) {
        run = null;
        pendingTarget = null;
        notice = message;
        showError('');
        showSteps();
    }

    // 替换后选中新文字并保持滚动位置，方便核对。
    function replaceSelection(value, label, start, length) {
        const text = manuscript();
        const { scrollTop } = text;
        if (replaceText) replaceText(value, label);
        else adopt(value, {});
        text.setSelectionRange(toControl(value, start), toControl(value, start + length));
        text.scrollTop = scrollTop;
    }

    function adoptRun() {
        if (!run?.steps.length || active() || staleReason() || locked()) return;
        if (run.mode === 'rewrite') {
            adoptRewrite();
            return;
        }
        const text = appendDraft(run.scene.text, run.steps);
        adopt(text, buildAdoptUpdates(text));
        clear('已加入草稿，请检查后保存作品。');
    }

    function adoptRewrite() {
        if (run.targeted) {
            const check = verifyPendingTarget(run.targeted);
            if (!check.ok) {
                pendingTarget = null;
                throw new Error(check.reason);
            }
        }
        const { scene, range, original, steps: [{ text }] } = run;
        const after = applyRewrite(scene.text, range, text);
        replaceSelection(after, '选区重写前', range.start, text.length);
        undo = { sceneId: scene.id, before: scene.text, after, start: range.start, length: original.length };
        clear('已替换选区，原文已留版，请检查后保存作品。');
    }

    function undoRewrite() {
        if (!undoable()) return;
        const { before, start, length } = undo;
        replaceSelection(before, '撤销重写前', start, length);
        undo = null;
        clear('已撤销重写，撤销前的正文已留版，请检查后保存作品。');
    }

    async function handleAction(action) {
        if (!work) return;
        if (['step', 'continuous', 'compose', 'rewrite'].includes(action)) await start(action);
        else if (action === 'stop') await stop();
        else if (action === 'characters') await loadCharacters();
        else if (action === 'resume') await resume();
        else if (action === 'discard' && discardable()) clear('已放弃，正文没有改动。');
        else if (action === 'pause' && pausable()) {
            run.pausing = true;
            refresh();
        } else if (['adopt', 'undo'].includes(action)) {
            try {
                if (action === 'undo') undoRewrite();
                else adoptRun();
            } catch (problem) {
                showError(problem.message);
            }
        }
    }

    function handleChange(target) {
        if (target.dataset.directorCast !== undefined) {
            const ids = new Set(cast);
            if (target.checked) ids.add(target.value);
            else ids.delete(target.value);
            // 顺序固定为界面上的排列，叙述者在最后。
            cast = [...characters.map(item => item.id), ''].filter(id => ids.has(id));
            budget?.invalidateFingerprint('director');
        } else if (target.dataset.directorField === 'actor') {
            showCast();
            budget?.invalidateFingerprint('director');
        } else if (target.dataset.directorField === 'connection') {
            budget?.invalidateFingerprint('director');
        }
        refresh();
    }

    return {
        open, setWork, refresh, showConnections, handleAction, handleChange, dispose, prepareTargetedRewrite, previewSpec,
        handleHunkClick: event => hunk.handleClick(event),
        handleHunkKeydown: event => hunk.handleKeydown(event),
        /** 正在等待模型。此时服务器不接受保存，也不能切换场景。 */
        get generating() { return run?.phase === 'running'; },
        /** 还有未完成的步骤或未处理的结果。 */
        get active() { return active(); },
        get pending() { return Boolean(run); },
        /** 已有可查看但未采纳的文字。 */
        get candidate() { return Boolean(run?.steps.length); },
    };
}
