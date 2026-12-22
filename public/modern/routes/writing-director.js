import { sceneProgress } from '../actions/writing-timeline.js';
import { writingProblem } from '../actions/writing.js';
import { appendDraft, directorContent } from '../actions/writing-director.js';
import { renderActors, renderCast, renderDirectorConnections, renderSteps } from '../components/writing-director.js';
import { escapeHtml } from '../core/utils.js';

// 一个作品同时只有一轮演绎。run 保存起稿时的正文和各步结果，采纳前不接触草稿。
// phase：running 生成中，paused 等作者继续，unknown 结果未确认，ready 可采纳。
export function createDirector({ find, api, view, adopt, locked, pendingChanged }) {
    const part = name => find(`[data-director="${name}"]`);
    const field = name => find(`[data-director-field="${name}"]`);
    const button = action => find(`[data-director-action="${action}"]`);
    let work = null;
    let run = null;
    let characters = null;
    let cast = [];
    let loading = false;
    let loadError = '';
    let opened = false;
    let notice = '';
    let error = '';

    const active = () => Boolean(run && run.phase !== 'ready');
    const currentScene = () => work.writing.scenes.find(scene => scene.id === work.writing.activeSceneId);

    function staleReason() {
        if (!run) return '';
        const scene = currentScene();
        if (scene.id !== run.scene.id) return `场景已切换，这份结果属于「${run.scene.title || '未命名场景'}」，已过时，不能采纳。可复制需要的文字，或放弃后重新生成。`;
        if (scene.text !== run.scene.text) return '正文已在生成后修改，这份结果已过时，不能采纳。可复制需要的文字，或放弃后重新生成。';
        // 起稿时作品必定已保存，之后出现未保存修改、冲突或新版本都表示依据已变。
        if (view.conflict || view.dirty || work.contentRevision !== run.revision) {
            return '作品资料已在生成后变动，这份结果已过时，不能采纳。可复制需要的文字，或放弃后重新生成。';
        }
        return '';
    }

    // 暂停后依据已变时无法继续，允许直接放弃。
    const discardable = () => Boolean(run && (!active() || run.phase === 'paused' && staleReason()));

    function blockReason() {
        if (locked()) return locked();
        if (view.conflict) return '请先处理版本冲突。';
        if (view.busy === 'save') return '正在保存，完成后即可生成。';
        if (view.dirty) return '有未保存的修改。生成使用已保存的当前场景，请先保存作品。';
        if (!work.connectionId && !field('connection').value) return '请在「本次使用」中选择模型连接。';
        return '';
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
        const reminder = work.writing.research?.strict && field('actor').value
            ? '严格视角下，角色自己的卡片、当前正文和续稿、导演指令、停笔要求及公开简述仍会传给模型。' : '';
        hint.textContent = busy ? '' : blocked || `将使用已保存的场景「${currentScene().title || '未命名场景'}」。${reminder}`;
        hint.classList.toggle('is-warning', Boolean(blocked));
        for (const action of ['step', 'continuous']) {
            button(action).disabled = Boolean(busy || blocked || stale || run?.mode === 'compose');
        }
        button('compose').disabled = Boolean(busy || blocked || run);
        button('stop').disabled = !busy || run.stopping;
        button('resume').hidden = !['paused', 'unknown'].includes(phase);
        button('resume').disabled = Boolean(phase === 'paused' && stale);
        button('resume').textContent = phase === 'unknown' ? '检查状态' : '继续下一步';
        const status = phase === 'running' ? run.stopping ? '正在停止…' : `正在生成：${run.label}…`
            : phase === 'paused' ? stale ? '已暂停，后续步骤不能继续。' : `已暂停，还有 ${run.remaining} 步。可修改导演指令后继续。` : notice;
        // 流式更新时不重复播报相同状态。
        if (part('status').textContent !== status) part('status').textContent = status;
        part('result').hidden = !run?.steps.length && !run?.live;
        part('live').hidden = !run?.live;
        part('live').textContent = run?.live || '';
        part('stale').hidden = !stale;
        if (part('stale').textContent !== stale) part('stale').textContent = stale;
        button('adopt').disabled = Boolean(busy || stale || !run?.steps.length);
        button('discard').disabled = !discardable();
    }

    function showError(message) {
        error = message;
        part('error').innerHTML = error ? `<div class="writing-error" role="alert">${escapeHtml(error)}</div>` : '';
    }

    function showSteps() {
        part('steps').innerHTML = renderSteps(run?.steps || []);
        refresh();
    }

    function showCast() {
        const rotating = field('actor').value === 'rotate';
        part('cast').hidden = !rotating;
        if (rotating) part('cast').innerHTML = renderCast(characters, cast);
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
        select.innerHTML = renderDirectorConnections(view.connections, work.connectionId, select.value);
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
        run = null;
        pendingChanged();
    }

    function setWork(draft) {
        dispose();
        work = draft?.id ? draft : null;
        characters = null;
        opened = false;
        loadError = notice = '';
        if (!work) return;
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

    // 每一步开始时才读取表单，作者在上一步期间写下的意图会直接生效。
    function prepare(current) {
        if (staleReason()) {
            throw new Error(`${currentScene().text === current.scene.text ? '作品资料已变动' : '当前场景正文已修改'}，后续步骤没有继续生成。`);
        }
        const compose = current.mode === 'compose';
        const actor = compose ? null : nextActor(current.firstTurn + current.steps.length);
        const { title, writing } = work;
        const index = writing.scenes.findIndex(scene => scene.id === current.scene.id);
        const content = directorContent({
            mode: current.mode, work: { title, kind: writing.kind, brief: writing.brief, research: writing.research },
            scene: current.scene, previous: writing.scenes[index - 1], steps: current.steps, actor,
            directive: field('directive').value.trim(), ending: field('ending').value.trim(),
            words: readNumber('words', '目标字数'),
            step: current.total - current.remaining + 1, total: current.total,
        });
        current.label = compose ? '短篇' : `第 ${current.steps.length + 1} 步 · ${actor?.name || '叙述者'}`;
        current.task = api.createTask(work, {
            kind: compose ? 'compose' : 'direct', sceneId: current.scene.id, actorId: actor?.id,
            previousTurnId: current.previousTurnId,
            connectionId: field('connection').value, content,
        });
    }

    async function advance() {
        const current = run;
        current.phase = 'running';
        notice = '';
        showError('');
        try {
            // 停止时仍要等未确认的调用收尾，但不再开始新的一步。
            while (current.remaining && (current.task || !current.stopping)) {
                if (!current.task) prepare(current);
                refresh();
                const text = await current.task.run(turn => {
                    if (run !== current) return;
                    current.live = turn.content || '';
                    refresh();
                });
                if (run !== current) return;
                current.previousTurnId = current.task.turn?.id;
                current.worldInfo = current.task.turn?.writingWorldInfo;
                current.steps.push({ label: current.label, text });
                current.task = null;
                current.live = '';
                current.remaining--;
                showSteps();
                // 依据已变时不停在暂停，由 prepare 拒绝下一步并收尾。
                if (current.remaining && !current.stopping && field('pause').checked && !staleReason()) {
                    current.phase = 'paused';
                    return;
                }
            }
            current.phase = 'ready';
            notice = current.stopping ? '已停止，已完成的部分可以采纳或放弃。' : '生成完成，采纳后才会加入草稿。';
        } catch (problem) {
            if (run !== current) return;
            const { message } = writingProblem(problem);
            if (problem.unresolved) {
                current.phase = 'unknown';
                showError(`${message} 本次结果尚未确认，请点「检查状态」，不会重复生成。`);
                return;
            }
            current.task = null;
            current.live = '';
            current.phase = 'ready';
            if (!problem.stopped) showError(message);
            else notice = current.steps.length ? '已停止，已完成的部分可以采纳或放弃。' : '已停止，正文没有改动。';
        } finally {
            if (run === current) {
                // 结果未确认时保留停止意图，核对到已完成的结果后也不再开始下一步。
                if (current.phase === 'ready') current.stopping = false;
                if (current.phase === 'ready' && !current.steps.length) run = null;
                refresh();
            }
        }
    }

    async function start(mode) {
        if (active() || blockReason() || staleReason() || run && [mode, run.mode].includes('compose')) return;
        let total = 1;
        try {
            if (mode === 'continuous') total = readNumber('steps', '连续步数');
        } catch (problem) {
            showError(problem.message);
            return;
        }
        const { id, title, text } = currentScene();
        // 未采纳的步骤继续累积，新一步能看到前面的稿子。
        // 各个场景独立轮换。轮次在采纳时才推进，放弃后仍从 firstTurn 重来。
        run ||= {
            scene: { id, title, text }, revision: work.contentRevision,
            firstTurn: sceneProgress(currentScene()).rotation, steps: [], live: '', task: null,
        };
        Object.assign(run, { mode, total, remaining: total, stopping: false });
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
        await advance();
    }

    function clear(message) {
        run = null;
        notice = message;
        showError('');
        showSteps();
    }

    async function handleAction(action) {
        if (!work) return;
        if (['step', 'continuous', 'compose'].includes(action)) await start(action);
        else if (action === 'stop') await stop();
        else if (action === 'characters') await loadCharacters();
        else if (action === 'resume') await resume();
        else if (action === 'discard' && discardable()) clear('已放弃，正文没有改动。');
        else if (action === 'adopt' && run?.steps.length && !active() && !staleReason()) {
            const text = appendDraft(run.scene.text, run.steps);
            const updates = {};
            if (run.mode !== 'compose') updates.progress = { ...sceneProgress(currentScene()), rotation: run.firstTurn + run.steps.length };
            if (run.worldInfo) updates.worldInfo = structuredClone(run.worldInfo);
            try {
                adopt(text, updates);
                clear('已加入草稿，请检查后保存作品。');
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
        } else if (target.dataset.directorField === 'actor') {
            showCast();
        }
        refresh();
    }

    return {
        open, setWork, refresh, showConnections, handleAction, handleChange, dispose,
        /** 正在等待模型。此时服务器不接受保存，也不能切换场景。 */
        get generating() { return run?.phase === 'running'; },
        /** 还有未完成的步骤或未处理的结果。 */
        get active() { return active(); },
        get pending() { return Boolean(run); },
    };
}
