import { resolveWritingConnection } from '../../shared/conversation/writing-tiers.js';
import {
    buildContinuityWindows, buildKnowledgeMatrix, continuityAuditPrompt,
    finalizeContinuityRun, parseContinuityAudit, runDeterministicContinuityAudit,
} from '../actions/writing-matrix.js';
import { freezeWritingRun, STRUCTURED_TRUNCATION_MESSAGE } from '../actions/writing-task.js';
import { writingProblem } from '../actions/writing.js';
import { renderDirectorConnections } from '../components/writing-director.js';
import {
    renderContinuityResults, renderMatrixActorOptions, renderMatrixGrid,
    renderMatrixOverview, renderMatrixPreview, renderMatrixSceneOptions, renderStaticAudit,
} from '../components/writing-matrix.js';
import { escapeHtml } from '../core/utils.js';

const DEFAULT_MAX_WINDOWS = 4;
const DEFAULT_MAX_DURATION_MS = 120000;
const DEFAULT_MAX_CHARS_PER_WINDOW = 12000;

function branchKeyOf(work) {
    if (!work?.id) return '';
    return `${work.id}:${work.writing?.timeline?.id || ''}`;
}

function setText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
}

/**
 * 知情矩阵与跨场只读体检路由控制器。
 * 严格只读：定位仅渲染 [data-matrix="preview"]，绝不调用 chooseScene，绝不改动正文/dirty/activeSceneId。
 */
export function createMatrix({
    find,
    api,
    view,
    locked = () => '',
    getEdits = () => 0,
    carryToResearch = () => {},
    carryToReview = () => {},
    stateChanged = () => {},
    maxWindows = DEFAULT_MAX_WINDOWS,
    maxDurationMs = DEFAULT_MAX_DURATION_MS,
    maxCharsPerWindow = DEFAULT_MAX_CHARS_PER_WINDOW,
    now = () => Date.now(),
    buildMatrix = buildKnowledgeMatrix,
    runStaticAudit = runDeterministicContinuityAudit,
}) {
    const part = name => find(`[data-matrix="${name}"]`);
    const field = name => find(`[data-matrix-field="${name}"]`);
    const button = action => find(`[data-matrix-action="${action}"]`);

    let work = null;
    let loadedActorsForWorkId = '';
    let loadedActors = [];
    let loadingActors = false;
    let filter = { actorId: '', sceneId: '' };
    let connectionId = '';
    let matrix = null;
    let staticFindings = [];
    let preview = null;
    let run = null;
    let notice = '';
    let errorMessage = '';
    let lastBranchKey = '';
    let sessionToken = 0;
    let viewsDirty = false;
    let controlsDirty = false;
    let connectionsDirty = false;
    let boundPanel = null;
    let panelToggleHandler = null;
    let boundSourcesPanel = null;
    let sourcesObserver = null;

    const active = () => Boolean(run && run.phase !== 'ready');
    const generating = () => Boolean(run && run.phase === 'running');
    const pending = () => active();

    function isPanelVisible() {
        const panel = part('panel');
        if (!panel || !panel.open) return false;
        if (panel.hidden) return false;
        if (typeof panel.closest === 'function' && panel.closest('[hidden]')) return false;
        const sourcesPanel = find('#writing-panel-sources');
        if (sourcesPanel && sourcesPanel.hidden) return false;
        return true;
    }

    function unbindPanel() {
        if (boundPanel && panelToggleHandler && typeof boundPanel.removeEventListener === 'function') {
            boundPanel.removeEventListener('toggle', panelToggleHandler);
        }
        boundPanel = null;
        panelToggleHandler = null;
        if (sourcesObserver) {
            sourcesObserver.disconnect();
            sourcesObserver = null;
        }
        boundSourcesPanel = null;
    }

    function flushIfVisible() {
        if (!work || !isPanelVisible()) return;
        if (!viewsDirty && !controlsDirty && !connectionsDirty) return;
        const needViews = viewsDirty;
        const needConnections = connectionsDirty;
        const needControls = controlsDirty;
        viewsDirty = false;
        connectionsDirty = false;
        controlsDirty = false;
        if (needConnections) syncConnectionsDom();
        if (needViews) renderMatrixViews();
        if (needControls || needViews || needConnections) {
            showError(errorMessage);
            showPreview();
            showResults();
            updateControls();
        }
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
        const sourcesPanel = (typeof panel?.closest === 'function' ? panel.closest('#writing-panel-sources') : null)
            || find('#writing-panel-sources');
        boundSourcesPanel = sourcesPanel || null;
        if (boundSourcesPanel && typeof MutationObserver === 'function' && typeof boundSourcesPanel.nodeType === 'number') {
            sourcesObserver = new MutationObserver(() => {
                flushIfVisible();
            });
            sourcesObserver.observe(boundSourcesPanel, { attributes: true, attributeFilter: ['hidden'] });
        }
    }

    function currentActors() {
        if (!work) return [];
        if (Array.isArray(work.characters)) return work.characters;
        if (loadedActorsForWorkId === work.id) return loadedActors;
        return [];
    }

    function snapshotWork(target) {
        const scenes = Array.isArray(target.writing?.scenes) ? target.writing.scenes : [];
        return {
            workId: target.id,
            branchId: target.writing?.timeline?.id || '',
            sceneOrder: scenes.map(scene => scene.id),
            sceneTexts: new Map(scenes.map(scene => [scene.id, scene.text])),
            sceneTitles: new Map(scenes.map(scene => [scene.id, scene.title || ''])),
            research: structuredClone(target.writing?.research ?? null),
            researchJson: JSON.stringify(target.writing?.research ?? null),
            edits: getEdits(),
            frozen: freezeWritingRun(target, view.connections || []),
            draft: structuredClone(target),
            actors: structuredClone(currentActors()),
        };
    }

    function isStale(current) {
        if (!current) return true;
        if (run !== current) return true;
        if (!work || work.id !== current.snapshot.workId) return true;
        if ((work.writing?.timeline?.id || '') !== current.snapshot.branchId) return true;
        if (getEdits() !== current.snapshot.edits) return true;
        if (view.dirty || view.conflict) return true;
        const scenes = Array.isArray(work.writing?.scenes) ? work.writing.scenes : [];
        if (scenes.length !== current.snapshot.sceneOrder.length) return true;
        for (let i = 0; i < scenes.length; i++) {
            if (scenes[i].id !== current.snapshot.sceneOrder[i]) return true;
            if (scenes[i].text !== current.snapshot.sceneTexts.get(scenes[i].id)) return true;
        }
        if (JSON.stringify(work.writing?.research ?? null) !== current.snapshot.researchJson) return true;
        return false;
    }

    function blockReason() {
        if (!work) return '当前没有打开的作品。';
        if (active()) return '跨场体检正在进行，请等待完成或先停止。';
        const lockReason = locked();
        if (lockReason) return lockReason;
        if (view.conflict) return '请先处理版本冲突。';
        if (view.busy) return '正在处理作品，完成后即可体检。';
        if (view.dirty) return '有未保存的修改。跨场体检仅分析已保存的正文，请先保存作品。';
        const scenes = Array.isArray(work.writing?.scenes) ? work.writing.scenes : [];
        if (!scenes.some(scene => typeof scene.text === 'string' && scene.text.trim())) {
            return '当前故事线还没有正文。';
        }
        if (!connectionId && !resolveWritingConnection({ settings: work, kind: 'review' })) {
            return '请选择作品的模型连接，或在体检模型中选择连接。';
        }
        return '';
    }

    function showError(message) {
        errorMessage = message || '';
        if (!isPanelVisible()) {
            controlsDirty = true;
            return;
        }
        const el = part('error');
        if (el) {
            el.innerHTML = errorMessage
                ? `<div class="writing-error" role="alert">${escapeHtml(errorMessage)}</div>`
                : '';
        }
    }

    function showPreview() {
        if (!isPanelVisible()) {
            controlsDirty = true;
            return;
        }
        const el = part('preview');
        if (!el) return;
        el.hidden = !preview;
        el.innerHTML = preview ? renderMatrixPreview(preview) : '';
    }

    function showResults() {
        if (!isPanelVisible()) {
            controlsDirty = true;
            return;
        }
        const el = part('results');
        if (!el) return;
        const result = !active() && run?.result ? run.result : null;
        el.innerHTML = result ? renderContinuityResults(result) : '';
    }

    function updateControls() {
        if (!work) return;
        if (!isPanelVisible()) {
            controlsDirty = true;
            return;
        }
        const busy = active();
        const reason = busy ? '' : blockReason();

        const hintEl = part('hint');
        if (hintEl) {
            setText(hintEl, reason || '将使用已保存的活动线场景进行作者全局只读体检，不修改正文。');
            hintEl.classList?.toggle('is-warning', Boolean(reason));
        }

        const statusEl = part('status');
        if (statusEl) {
            const statusText = run?.phase === 'running'
                ? (run.stopping ? '正在停止跨场体检…' : run.progressText || '正在执行跨场体检…')
                : run?.phase === 'unknown'
                    ? '本次调用结果尚未确认，请点「检查状态」，不会重复生成。'
                    : notice;
            setText(statusEl, statusText);
        }

        const auditBtn = button('audit');
        if (auditBtn) auditBtn.disabled = Boolean(busy || reason);

        const stopBtn = button('stop');
        if (stopBtn) {
            stopBtn.hidden = !busy;
            stopBtn.disabled = !busy || Boolean(run?.stopping);
        }

        const resumeBtn = button('resume');
        if (resumeBtn) resumeBtn.hidden = run?.phase !== 'unknown';

        const clearBtn = button('clear');
        if (clearBtn) clearBtn.hidden = busy || !run?.result;

        const connField = field('connection');
        if (connField) connField.disabled = busy;
    }

    function renderMatrixViews() {
        if (!work) return;
        viewsDirty = false;
        const actors = currentActors();
        matrix = buildMatrix(work.writing, actors);
        staticFindings = runStaticAudit(work.writing, actors);

        if (filter.actorId && !matrix.actors.some(item => item.id === filter.actorId)) {
            filter.actorId = '';
        }
        if (filter.sceneId && !matrix.scenes.some(item => item.id === filter.sceneId)) {
            filter.sceneId = '';
        }

        const actorSelect = field('actor');
        if (actorSelect) {
            actorSelect.innerHTML = renderMatrixActorOptions(matrix, filter.actorId);
            actorSelect.value = filter.actorId;
        }
        const sceneSelect = field('scene');
        if (sceneSelect) {
            sceneSelect.innerHTML = renderMatrixSceneOptions(matrix, filter.sceneId);
            sceneSelect.value = filter.sceneId;
        }

        const overviewEl = part('overview');
        if (overviewEl) overviewEl.innerHTML = renderMatrixOverview(matrix);

        const gridEl = part('grid');
        if (gridEl) gridEl.innerHTML = renderMatrixGrid(matrix, filter);

        const staticEl = part('static');
        if (staticEl) staticEl.innerHTML = renderStaticAudit(staticFindings);
    }

    function abortRun(clearResult = true) {
        const current = run;
        if (clearResult) run = null;
        if (!current) return;
        current.stopping = true;
        current.task?.stop();
        if (current.phase === 'unknown' && current.task) {
            current.task.run?.().catch(() => {});
        }
        current.wake?.();
    }

    function cancelForBranchOrReset(message = '') {
        abortRun(true);
        preview = null;
        notice = message;
        errorMessage = '';
        if (!isPanelVisible()) {
            controlsDirty = true;
            return;
        }
        showError('');
        showPreview();
        showResults();
    }

    function syncConnectionsDom() {
        const connEl = field('connection');
        if (connEl) {
            connEl.innerHTML = renderDirectorConnections(
                view.connections || [],
                resolveWritingConnection({ settings: work, kind: 'review' }),
                connectionId,
            );
            connEl.value = connectionId;
        }
    }

    function showConnections() {
        if (!work) return;
        if (!isPanelVisible()) {
            connectionsDirty = true;
            controlsDirty = true;
            return;
        }
        connectionsDirty = false;
        syncConnectionsDom();
        updateControls();
    }

    async function ensureActorsLoaded() {
        if (!work || Array.isArray(work.characters) || loadingActors) return;
        if (loadedActorsForWorkId === work.id || typeof api?.characters !== 'function') return;
        const targetId = work.id;
        const token = sessionToken;
        loadingActors = true;
        try {
            const actors = await api.characters(targetId);
            if (token !== sessionToken || !work || work.id !== targetId) return;
            loadedActorsForWorkId = targetId;
            loadedActors = Array.isArray(actors) ? actors : [];
            if (!isPanelVisible()) {
                viewsDirty = true;
                controlsDirty = true;
                return;
            }
            renderMatrixViews();
            updateControls();
        } catch {
            // 角色列表读取失败时保持当前只读展示，不阻断面板。
        } finally {
            if (token === sessionToken) loadingActors = false;
        }
    }

    function refresh() {
        const nextWork = view.draft?.id ? view.draft : null;
        const nextBranch = branchKeyOf(nextWork);
        if (nextWork !== work || (lastBranchKey && nextBranch !== lastBranchKey)) {
            const switched = Boolean(lastBranchKey && nextBranch !== lastBranchKey);
            work = nextWork;
            lastBranchKey = nextBranch;
            if (switched) {
                cancelForBranchOrReset('故事线或作品已切换，已清空旧分支的跨场体检结果。');
                filter = { actorId: '', sceneId: '' };
                if (work?.id !== loadedActorsForWorkId) {
                    loadedActorsForWorkId = '';
                    loadedActors = [];
                }
            }
        }
        if (!work) {
            viewsDirty = false;
            controlsDirty = false;
            connectionsDirty = false;
            if (isPanelVisible()) updateControls();
            return;
        }
        if (run && active() && isStale(run)) {
            abortRun(true);
            notice = '作品内容或分支已变动，已停止并丢弃过时的跨场体检。';
            errorMessage = '';
            if (isPanelVisible()) {
                showError('');
                showResults();
            } else {
                controlsDirty = true;
            }
        }
        if (!isPanelVisible()) {
            viewsDirty = true;
            controlsDirty = true;
            return;
        }
        if (connectionsDirty) {
            connectionsDirty = false;
            syncConnectionsDom();
        }
        controlsDirty = false;
        renderMatrixViews();
        showError(errorMessage);
        showPreview();
        showResults();
        updateControls();
    }

    function open() {
        work = view.draft?.id ? view.draft : null;
        lastBranchKey = branchKeyOf(work);
        unbindPanel();
        if (!work) {
            viewsDirty = false;
            controlsDirty = false;
            connectionsDirty = false;
            return;
        }
        bindPanel();
        showConnections();
        refresh();
        void ensureActorsLoaded();
    }

    function reset() {
        sessionToken++;
        unbindPanel();
        abortRun(true);
        work = null;
        loadedActorsForWorkId = '';
        loadedActors = [];
        loadingActors = false;
        filter = { actorId: '', sceneId: '' };
        connectionId = '';
        matrix = null;
        staticFindings = [];
        preview = null;
        notice = '';
        errorMessage = '';
        lastBranchKey = '';
        viewsDirty = false;
        controlsDirty = false;
        connectionsDirty = false;
        if (isPanelVisible()) {
            showError('');
            showPreview();
            showResults();
        }
    }

    function dispose() {
        reset();
    }

    async function executeAudit() {
        if (!work || active() || blockReason()) return;

        const snapshot = snapshotWork(work);
        const plan = buildContinuityWindows(snapshot.draft.writing, snapshot.actors, {
            maxCharsPerWindow,
            maxWindows,
        });

        const current = {
            snapshot,
            plan,
            phase: 'running',
            stopping: false,
            task: null,
            wake: null,
            progressText: `正在执行跨场体检（0 / ${plan.windows.length}）…`,
            result: null,
        };
        run = current;
        notice = '';
        preview = null;
        showError('');
        showPreview();
        showResults();
        updateControls();
        stateChanged();

        const startedAt = now();
        const windowResults = [];
        let timedOut = false;

        try {
            if (!plan.windows.length) {
                current.result = finalizeContinuityRun([], {
                    incomplete: true,
                    coverage: plan.coverage,
                });
                notice = '当前故事线没有可供体检的正文内容。';
                return;
            }

            for (let idx = 0; idx < plan.windows.length; idx++) {
                if (run !== current || current.stopping || isStale(current)) break;
                if (now() - startedAt >= maxDurationMs) {
                    timedOut = true;
                    break;
                }

                const win = plan.windows[idx];
                current.progressText = `正在执行跨场体检（窗口 ${idx + 1} / ${plan.windows.length}）…`;
                updateControls();

                const content = continuityAuditPrompt(win, snapshot.draft.writing, snapshot.actors);
                const task = api.createTask(
                    snapshot.draft,
                    {
                        kind: 'review',
                        sceneId: snapshot.draft.writing.activeSceneId,
                        ...(connectionId ? { connectionId } : {}),
                        content,
                    },
                    snapshot.frozen,
                );
                current.task = task;

                try {
                    while (true) {
                        if (run !== current || current.stopping || isStale(current)) break;
                        current.phase = 'running';
                        showError('');
                        updateControls();
                        stateChanged();

                        try {
                            const raw = await task.run();
                            if (run !== current || current.stopping || isStale(current)) break;
                            const finishReason = task.finishReason || task.turn?.finishReason || '';
                            const isTruncated = Boolean(task.truncated || finishReason === 'length');
                            if (isTruncated) {
                                windowResults.push({
                                    windowIndex: win.windowIndex,
                                    failed: true,
                                    truncated: true,
                                    finishReason: 'length',
                                    coverage: win.coverage,
                                    scenes: win.scenes,
                                    error: STRUCTURED_TRUNCATION_MESSAGE,
                                });
                            } else {
                                try {
                                    const parsed = parseContinuityAudit(raw, win, snapshot.draft.writing);
                                    windowResults.push({
                                        windowIndex: win.windowIndex,
                                        status: parsed.status,
                                        findings: parsed.findings,
                                        truncated: win.truncated,
                                        finishReason,
                                        coverage: win.coverage,
                                        scenes: win.scenes,
                                    });
                                } catch (parseError) {
                                    windowResults.push({
                                        windowIndex: win.windowIndex,
                                        failed: true,
                                        coverage: win.coverage,
                                        scenes: win.scenes,
                                        error: parseError.message,
                                    });
                                }
                            }
                            break;
                        } catch (problem) {
                            if (run !== current || current.stopping || problem?.stopped) break;
                            if (problem?.unresolved) {
                                current.phase = 'unknown';
                                showError(`${writingProblem(problem).message} 本次结果尚未确认，请点「检查状态」，不会重复生成。`);
                                updateControls();
                                stateChanged();
                                await new Promise(resolve => { current.wake = resolve; });
                                current.wake = null;
                                if (run !== current) break;
                                if (current.stopping) {
                                    task.stop();
                                    task.run?.().catch(() => {});
                                    break;
                                }
                                if (isStale(current)) {
                                    if (!task.turn) task.stop();
                                    break;
                                }
                                continue;
                            }
                            const message = writingProblem(problem).message;
                            const budgetBlocked = problem?.code === 'budget-blocked'
                                || /budget-blocked|上下文预算/.test(message);
                            windowResults.push({
                                windowIndex: win.windowIndex,
                                failed: true,
                                budgetBlocked,
                                coverage: win.coverage,
                                scenes: win.scenes,
                                error: message,
                            });
                            break;
                        }
                    }
                } finally {
                    if (run === current && current.task === task) {
                        current.task = null;
                    }
                }
            }

            if (run !== current) return;
            if (current.stopping) {
                current.result = null;
                notice = '已停止跨场体检，未采用任何结果。';
                return;
            }
            if (isStale(current)) {
                current.result = null;
                notice = '作品内容或分支已变动，已丢弃过时的跨场体检结果。';
                return;
            }

            const incomplete = Boolean(
                plan.incomplete
                || timedOut
                || windowResults.length < plan.windows.length,
            );
            const result = finalizeContinuityRun(windowResults, {
                incomplete,
                truncated: Boolean(plan.truncated || timedOut),
                budgetBlocked: windowResults.some(item => item.budgetBlocked),
                anyFailed: windowResults.some(item => item.failed),
                coverage: plan.coverage,
            });
            if (timedOut) {
                result.reasons.push('跨场体检超过总耗时上限，已中止剩余窗口。');
            }
            current.result = result;
            notice = result.status === 'pass'
                ? '跨场体检完成，未发现明显跨场冲突。'
                : result.status === 'failed'
                    ? '跨场体检执行失败，请检查模型连接或重试。'
                    : result.status === 'incomplete'
                        ? '跨场体检覆盖不全，未判全稿通过，请查看覆盖说明与已发现项。'
                        : `跨场体检完成，共发现 ${result.findings.length} 处待核对建议（只读）。`;
        } finally {
            // 严格隔离旧 run 的 finally，绝不污染后续新任务。
            if (run === current) {
                current.phase = 'ready';
                current.stopping = false;
                current.task = null;
                current.wake = null;
                showResults();
                updateControls();
                stateChanged();
            }
        }
    }

    function stop() {
        if (!active() || run.stopping) return;
        run.stopping = true;
        run.task?.stop();
        run.wake?.();
        updateControls();
        stateChanged();
    }

    function resume() {
        if (run?.phase !== 'unknown') return;
        if (!run.task?.turn && isStale(run)) {
            stop();
            return;
        }
        run.wake?.();
    }

    function clear() {
        if (active()) return;
        run = null;
        preview = null;
        notice = '';
        showError('');
        showPreview();
        showResults();
        updateControls();
        stateChanged();
    }

    function resolveItem(target) {
        const source = target?.dataset?.matrixSource || '';
        if (source === 'preview') {
            return preview ? {
                sceneId: preview.sceneId,
                sceneTitle: preview.sceneTitle,
                quote: preview.quote || '',
                evidence: preview.evidence || '',
                suggestion: preview.suggestion || '',
                start: preview.start,
                end: preview.end,
                text: preview.text,
            } : null;
        }
        const index = Number(target?.dataset?.matrixIndex);
        if (!Number.isInteger(index) || index < 0) return null;

        if (source === 'ai') {
            const finding = run?.result?.findings?.[index];
            if (!finding) return null;
            const frozenText = run.snapshot.sceneTexts.get(finding.sceneId) ?? '';
            const frozenTitle = run.snapshot.sceneTitles.get(finding.sceneId) || finding.sceneTitle || '';
            return {
                sceneId: finding.sceneId,
                sceneTitle: frozenTitle,
                quote: finding.quote,
                evidence: finding.evidence,
                suggestion: finding.suggestion,
                start: finding.start,
                end: finding.end,
                text: frozenText,
            };
        }
        if (source === 'static') {
            const finding = staticFindings[index];
            if (!finding) return null;
            const scene = work?.writing?.scenes?.find(item => item.id === finding.sceneId);
            return {
                sceneId: finding.sceneId,
                sceneTitle: scene?.title || finding.sceneTitle || '',
                quote: finding.quote || '',
                evidence: finding.message || '',
                suggestion: finding.caveat || '',
                start: finding.start,
                end: finding.end,
                text: scene?.text || '',
            };
        }
        return null;
    }

    function locate(target) {
        const item = resolveItem(target);
        if (!item) return;
        preview = {
            sceneId: item.sceneId,
            sceneTitle: item.sceneTitle,
            text: item.text,
            start: item.start,
            end: item.end,
            quote: item.quote,
            evidence: item.evidence,
            suggestion: item.suggestion,
        };
        showPreview();
    }

    function carry(kind, target) {
        const item = resolveItem(target);
        if (!item) return;
        const payload = {
            sceneTitle: item.sceneTitle || '',
            quote: item.quote || '',
            evidence: item.evidence || '',
        };
        if (kind === 'research') carryToResearch(payload);
        else if (kind === 'review') carryToReview(payload);
    }

    async function handleAction(action, target) {
        if (!work) return;
        if (action === 'audit') {
            await executeAudit();
        } else if (action === 'stop') {
            stop();
        } else if (action === 'resume') {
            resume();
        } else if (action === 'clear') {
            clear();
        } else if (action === 'locate') {
            locate(target);
        } else if (action === 'close-preview') {
            preview = null;
            showPreview();
        } else if (action === 'carry-research') {
            carry('research', target);
        } else if (action === 'carry-review') {
            carry('review', target);
        }
    }

    function handleChange(target) {
        if (!work || !target?.dataset) return;
        const key = target.dataset.matrixField;
        if (key === 'actor') {
            filter.actorId = target.value || '';
            if (!isPanelVisible()) {
                viewsDirty = true;
                return;
            }
            if (viewsDirty || !matrix) {
                renderMatrixViews();
            } else {
                const gridEl = part('grid');
                if (gridEl) gridEl.innerHTML = renderMatrixGrid(matrix, filter);
            }
        } else if (key === 'scene') {
            filter.sceneId = target.value || '';
            if (!isPanelVisible()) {
                viewsDirty = true;
                return;
            }
            if (viewsDirty || !matrix) {
                renderMatrixViews();
            } else {
                const gridEl = part('grid');
                if (gridEl) gridEl.innerHTML = renderMatrixGrid(matrix, filter);
            }
        } else if (key === 'connection') {
            if (active()) return;
            connectionId = target.value || '';
            updateControls();
        }
    }

    return {
        open,
        reset,
        dispose,
        refresh,
        showConnections,
        handleAction,
        handleChange,
        get active() { return active(); },
        get generating() { return generating(); },
        get pending() { return pending(); },
    };
}
