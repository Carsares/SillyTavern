import { freezeWritingRun } from '../actions/writing-task.js';

const stages = {
    connecting: '正在连接', waiting_retry: '等待重试', reasoning: '正在思考',
    writing: '正在写作', tool_running: '正在执行工具', finalizing: '正在收尾',
};

export function writingProgress({ find, view, api }) {
    let latest = 0;
    let runId = 0;
    let timer;
    function reset() {
        latest++;
        clearInterval(timer);
    }

    function createTask(draft, spec, frozen = freezeWritingRun(draft, view.connections)) {
        const task = api.createTask(draft, spec, frozen);
        const run = task.run.bind(task);
        let pending;
        async function observe(onUpdate) {
            if (frozen.runId < runId) throw new Error('本次生成已过时。');
            runId = frozen.runId;
            reset();
            const id = latest;
            const status = find('[data-writing-progress]');
            const warning = find('[data-writing-budget]');
            const fragment = find('[data-writing-fragment]');
            const current = () => id === latest && runId === frozen.runId && view.draft?.id === frozen.workId
                && view.draft.writing.activeSceneId === frozen.sceneId;
            let start = Date.now();
            let progress;
            function tick() {
                if (!current()) return;
                const elapsed = Math.floor((Date.now() - start) / 1000);
                const stage = stages[progress?.stage];
                const retry = progress?.stage === 'waiting_retry' && Number.isFinite(progress.retryDelayMs) ? ' · 退避 ' + progress.retryDelayMs + ' 毫秒' : '';
                status.textContent = (stage ? stage + ' · 第 ' + progress.attempt + '/' + progress.maxAttempts + ' 次' + retry : '等待生成') + ' · ' + elapsed + ' 秒';
            }
            warning.hidden = fragment.hidden = true;
            tick();
            timer = setInterval(tick, 500);
            try {
                const text = await run(turn => {
                    if (!current()) return;
                    if (!progress && turn.progress) {
                        const startedAt = Date.parse(turn.progress.startedAt);
                        if (Number.isFinite(startedAt)) start = Math.min(start, startedAt);
                    }
                    progress = turn.progress;
                    tick();
                    onUpdate?.(turn);
                });
                if (current()) {
                    const turn = task.turn;
                    if (turn?.writingContext?.omittedSummary?.budget?.total > 0) {
                        warning.hidden = false;
                        find('[data-writing-audit]').dataset.contextTurn = turn.id;
                    }
                    if (task.truncated) {
                        fragment.hidden = false;
                        find('[data-writing-recovery]').textContent = text;
                    }
                }
                return text;
            } finally {
                if (id === latest) {
                    clearInterval(timer);
                    status.textContent = '';
                }
            }
        }
        task.run = onUpdate => {
            pending ??= observe(onUpdate).finally(() => { pending = null; });
            return pending;
        };
        return task;
    }
    return { createTask, reset };
}
