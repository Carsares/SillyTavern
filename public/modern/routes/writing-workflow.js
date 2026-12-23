import { newReviewSettings } from '../actions/writing-review.js';
import { reviewQuestions } from '../actions/writing-review-panel.js';
import { PROSE_TRUNCATION_WARNING, STRUCTURED_TRUNCATION_MESSAGE } from '../actions/writing-task.js';
import { matchingSkills, newWorkflow, runWorkflowStep, validateWorkflow } from '../actions/writing-workflow.js';
import { sceneProgress } from '../actions/writing-timeline.js';
import { writingProblem } from '../actions/writing.js';
import { renderCandidate, renderReport } from '../components/writing-review.js';
import { renderPanel, renderQuestions } from '../components/writing-review-panel.js';
import { modelOptions, renderItems, skillLabels, stepLabels } from '../components/writing-workflow.js';
import { bindQuestions, carryQuestion, openReviewers } from './writing-review-panel.js';

function makeItem(group, kind = 'direct') {
    const id = globalThis.crypto.randomUUID?.() || Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4))).join('-');
    return group === 'steps' ? { id, enabled: true, kind, instructions: '', connectionId: '' }
        : { id, enabled: true, name: '', text: '', when: '', kinds: ['direct', 'compose'] };
}

export function createWorkflow({ api, view, find, changed, refresh, locked, adopt }) {
    const part = name => find(`[data-flow-${name}]`);
    const button = action => find(`[data-flow="${action}"]`);
    // 旧稿可能有同名扩展，未配置技能和步骤时保留原值，不将其用作流程。
    function config() {
        const value = view.draft.writing.workflow;
        return Array.isArray(value?.steps) && Array.isArray(value?.skills) ? value : newWorkflow();
    }
    const scene = () => view.draft.writing.scenes.find(item => item.id === view.draft.writing.activeSceneId);
    let run = null;
    let invalid = '';

    function dispose() {
        run?.task?.stop();
        run?.resume?.();
        run = null;
    }

    function stale(current) {
        return current !== run || current.draft !== view.draft || view.dirty || view.conflict
            || current.revision !== view.draft.contentRevision || current.scene !== scene() || current.original !== scene().text;
    }

    // 占用时服务器不接受保存，先提示占用者。回调只返回布尔值时用通用提示。
    function blockReason() {
        const reason = locked();
        if (reason) return typeof reason === 'string' ? reason : '请先处理导演、审稿或摘要结果。';
        if (invalid) return invalid;
        if (view.dirty || view.conflict) return '请先保存作品。';
        if (view.busy) return '请等待操作完成。';
        return config().steps.some(step => step.enabled) ? '' : '请添加并启用步骤。';
    }

    function status() {
        if (!view.draft?.id) return;
        showReason(run ? stale(run) ? '作品已修改，候选已过时，请停止流程。' : '' : blockReason());
    }

    function showReason(reason) {
        const hint = part('hint');
        if (hint) hint.textContent = reason;
        for (const action of ['start', 'next', 'skip', 'adopt']) {
            const control = button(action);
            if (control) control.disabled = Boolean(reason);
        }
        button('save').disabled = Boolean(invalid || !view.dirty || view.conflict);
        part('config').disabled = Boolean(run || view.busy);
    }

    function showConnections() {
        if (!view.draft?.id) return;
        config().steps.forEach((step, index) => {
            const select = find(`[data-flow-group="steps"][data-index="${index}"] [data-flow-field="connectionId"]`);
            if (select) select.innerHTML = modelOptions(view.connections, step.connectionId);
        });
    }

    function draw() {
        let controls = '<button type="button" class="primary-button" data-flow="start">运行流程</button>';
        let prompt = '';
        if (run) {
            const { steps, index, busy, resume, failed, text, original, report, panel, questions, remaining } = run;
            const step = steps[index];
            controls = '';
            if (resume) controls = '<button type="button" class="secondary-button" data-flow="check">检查状态</button>';
            else if (!busy && !failed) {
                if (step) {
                    controls = '<button type="button" class="primary-button" data-flow="next">下一步</button>';
                    if (report?.status !== 'fail') controls += '<button type="button" class="secondary-button" data-flow="skip">跳过</button>';
                } else if (text !== original) controls = '<button type="button" class="primary-button" data-flow="adopt">采纳候选</button>';
            }
            if (failed && panel && report?.status === 'uncertain') controls = '<button type="button" class="secondary-button" data-flow="configure">放弃候选并调整审稿人</button>';
            controls += `<button type="button" class="secondary-button" data-flow="stop" ${run.stopping && !resume ? 'disabled' : ''}>停止流程</button>`;
            prompt = `<strong>${failed ? '流程已中止，仅供查看' : step ? `第 ${index + 1}/${steps.length} 步 · ${stepLabels.get(step.kind)}` : '流程完成'} · 剩余返修 ${remaining} 轮</strong>`;
            part('preview').innerHTML = (report ? (panel ? renderPanel(report, panel) : renderReport(report)) + (busy ? '' : renderQuestions(questions, 'data-flow')) : '') + (text !== original ? renderCandidate(original, text) : '');
        } else part('preview').innerHTML = '';
        const step = run ? run.steps[run.index] : config().steps.find(item => item.enabled);
        part('run').innerHTML = `<div class="writing-details">
            ${prompt}
            <div data-flow-plan class="writing-muted"></div>
            ${step && !run?.busy && !run?.failed ? `<label>本步临时补充<textarea class="text-input" data-flow-extra maxlength="${Math.max(0, 3999 - step.instructions.length)}" rows="2"></textarea></label>` : ''}
            <div class="row-actions">${controls}</div>
            <div role="status" data-flow-hint class="writing-muted"></div>
            <div role="status" data-flow-message></div>
            <div class="writing-result-text" data-flow-live hidden></div></div>`;
        plan();
        refresh();
    }

    function plan() {
        invalid = '';
        const lines = [];
        try {
            lines.push(validateWorkflow(config()).steps.filter(item => item.enabled).map(item => stepLabels.get(item.kind)).join(' → '));
            for (const [kind, label] of skillLabels) {
                const names = matchingSkills(view.draft, kind).map(item => item.name);
                if (names.length) lines.push(`${label}发送技能：${names.join(' → ')}`);
            }
        } catch (error) {
            invalid = error.message;
        }
        part('plan').textContent = lines.filter(Boolean).join('\n');
        status();
    }

    function render() {
        if (!view.draft?.id) return;
        bindQuestions(part('preview'), () => run?.questions || []);
        for (const group of ['steps', 'skills']) {
            part(group).innerHTML = renderItems(group, config()[group], view.connections);
            button(group).disabled = config()[group].length >= (group === 'steps' ? 8 : 16);
        }
        draw();
    }

    function replace(value) {
        if (run || view.busy) return;
        view.draft.writing.workflow = value;
        changed();
        render();
    }

    function edit(target) {
        if (run || view.busy) return;
        const { flowGroup, index } = target.closest('[data-flow-group]').dataset;
        const key = target.dataset.flowField;
        const item = config()[flowGroup][index];
        if (key === 'kinds') {
            const kinds = new Set(item.kinds);
            if (target.checked) kinds.add(target.value);
            else kinds.delete(target.value);
            item.kinds = [...kinds];
        } else if (Object.hasOwn(item, key) && key !== 'id') item[key] = key === 'enabled' ? target.checked : target.value;
        changed();
        if (key === 'enabled' && flowGroup === 'steps') draw();
        else plan();
    }

    function configure(action, target) {
        const value = config();
        if (action === 'example') {
            if ((value.steps.length || value.skills.length) && !window.confirm('替换当前技能与步骤？保存作品后生效。')) return;
            replace({
                skills: [{ ...makeItem('skills'), name: '知情与停笔', text: '人物只依据亲历或已获知的信息行动。停在约定的情节节点，不预演后续。' }],
                steps: [makeItem('steps', 'compose'), makeItem('steps', 'repair'), { ...makeItem('steps', 'polish'), enabled: false }],
            });
        } else if (['steps', 'skills'].includes(action)) {
            value[action].push(makeItem(action));
            replace(value);
            find(`[data-flow-group="${action}"][data-index="${value[action].length - 1}"] [data-flow-field="${action === 'steps' ? 'kind' : 'name'}"]`)?.focus();
        } else {
            const { flowGroup, index } = target.closest('[data-flow-group]').dataset;
            const items = value[flowGroup];
            const [item] = items.splice(Number(index), 1);
            if (action !== 'delete') items.splice(Number(index) + (action === 'up' ? -1 : 1), 0, item);
            replace(value);
        }
    }

    async function generate(current, spec) {
        const creative = ['direct', 'compose'].includes(spec.kind);
        if (stale(current) || current.stopping) throw new Error('流程已停止或过时。');
        if (creative && current.turnId) spec.previousTurnId = current.turnId;
        const task = api.createTask(current.draft, spec);
        current.task = task;
        current.lastTruncated = false;
        while (current === run) {
            try {
                part('message').textContent = current.stopping ? '正在停止…' : `正在生成 · ${skillLabels.get(spec.kind)}…`;
                const live = part('live');
                live.hidden = true;
                const text = await task.run(turn => {
                    if (run !== current) return;
                    live.hidden = false;
                    live.textContent = turn.content || '';
                });
                current.task = null;
                const isTruncated = Boolean(task.truncated || task.turn?.finishReason === 'length');
                current.lastTruncated = isTruncated;
                if ((creative || spec.kind === 'polish') && isTruncated) current.proseTruncated = true;
                if (creative) {
                    current.turnId = task.turn?.id;
                    current.clock = task.turn?.writingWorldInfo;
                    if (spec.kind === 'direct') current.rotation++;
                }
                return text;
            } catch (error) {
                if (!error.unresolved || current !== run) throw error;
                // 保留本次调用和审稿栈，人工核对时只继续同一个任务。
                await new Promise(resolve => {
                    current.resume = resolve;
                    draw();
                    part('message').textContent = '调用结果未确认，请检查状态。';
                });
            }
        }
        throw new Error('流程已关闭。');
    }

    async function advance(skip) {
        const current = run;
        const step = { ...current.steps[current.index] };
        const extra = part('extra')?.value.trim();
        if (extra) step.instructions = [step.instructions, extra].filter(Boolean).join('\n');
        if (!skip && step.instructions.length > 4000) {
            part('message').textContent = '步骤指令与临时补充合计不能超过 4000 字。';
            if (!current.index) dispose();
            refresh();
            return;
        }
        current.busy = true;
        draw();
        try {
            if (!skip) {
                const result = await runWorkflowStep({
                    draft: current.draft, step, text: current.text, remainingRounds: current.remaining, repaired: current.repaired,
                    generate: spec => generate(current, spec),
                    onStep: ({ report, reports, reasons }) => {
                        if (report) Object.assign(current, { report, panel: reports ? { reports, reasons } : null });
                    },
                });
                if (stale(current) || current.stopping) return;
                // 续写只在末尾追加，已修位置不变。
                current.repaired = result.repaired || (result.text.startsWith(current.text) ? current.repaired : []);
                current.text = result.text;
                current.report = result.report;
                current.remaining -= result.rounds;
            }
            current.index++;
            const status = current.report?.status;
            if (status === 'fail' && step.kind === 'review') {
                const repair = current.steps.findIndex((item, i) => i >= current.index && item.kind === 'repair');
                if (repair >= 0 && current.remaining > 0) {
                    current.index = repair;
                    return;
                }
            }
            if (status === 'uncertain' && current.panel) throw new Error('审稿人有分歧或待确认，不能采纳。停止流程即保留原稿，也可调整审稿人后重新运行。');
            if (status && status !== 'pass') throw new Error('审稿未通过或待确认，不能采纳。');
        } catch (error) {
            current.failed = current.lastTruncated && /JSON|格式|字段|标记|替换|定位/.test(error?.message || '')
                ? STRUCTURED_TRUNCATION_MESSAGE
                : writingProblem(error).message;
        } finally {
            if (run === current) {
                current.busy = false;
                current.questions = reviewQuestions(current.report, current.panel?.reports);
                if (current.stopping) dispose();
                draw();
                const truncWarn = !current.failed && current.proseTruncated ? `注意：${PROSE_TRUNCATION_WARNING}` : '';
                part('message').textContent = current.stopping ? '已停止，正文未改动。' : current.failed || truncWarn;
            }
        }
    }

    async function handle(target) {
        const action = target.dataset.flow;
        if (view.busy) return;
        if (!run) {
            if (action !== 'start') return configure(action, target);
            const reason = blockReason();
            if (reason) return showReason(reason);
            const steps = validateWorkflow(config()).steps.filter(item => item.enabled);
            const draft = view.draft;
            run = {
                draft, scene: scene(), revision: draft.contentRevision, original: scene().text, text: scene().text,
                index: 0, steps, remaining: draft.writing.review?.maxRounds ?? newReviewSettings().maxRounds, rotation: 0,
                panel: null, repaired: [], questions: [], lastTruncated: false, proseTruncated: false,
            };
            return advance(false);
        }
        if (action === 'stop' || action === 'check') {
            if (action === 'stop' || stale(run)) {
                run.stopping = true;
                run.task?.stop();
                if (!run.busy) dispose();
            }
            if (run?.resume) {
                run.resume();
                run.resume = null;
            }
            return draw();
        }
        if (action === 'research') {
            const hint = carryQuestion(find, run.questions[target.dataset.questionIndex]?.text);
            if (hint) part('message').textContent = hint;
            return;
        }
        if (action === 'configure' && !run.busy && run.failed) {
            if (run.text !== run.original && !window.confirm('当前候选将被放弃，原稿不变。确定调整审稿人吗？')) return;
            dispose();
            draw();
            return openReviewers(find);
        }
        if (run.busy || run.failed || stale(run)) return;
        if (run.steps[run.index]) {
            if (action === 'next' || action === 'skip' && run.report?.status !== 'fail') await advance(action === 'skip');
        } else if (action === 'adopt' && run.text !== run.original && (!run.report || run.report.status === 'pass')) {
            const current = run;
            current.busy = true;
            draw();
            try {
                const saved = await api.open(current.draft.id);
                if (current.stopping || stale(current)) return;
                if (saved.baseline !== current.draft.baseline || saved.contentRevision !== current.revision) throw new Error('服务器作品已更新，请重新打开。');
                const updates = {};
                if (current.clock) updates.worldInfo = structuredClone(current.clock);
                if (current.rotation) {
                    const progress = sceneProgress(current.scene);
                    updates.progress = { ...progress, rotation: progress.rotation + current.rotation };
                }
                adopt(current.text, updates);
                dispose();
                draw();
                part('message').textContent = '已留版并加入草稿，请保存作品。';
            } catch (error) {
                if (current === run) current.failed = writingProblem(error).message;
            } finally {
                if (current === run) {
                    current.busy = false;
                    if (current.stopping) dispose();
                    draw();
                    part('message').textContent = current.failed || '';
                }
            }
        }
    }

    return {
        handle, edit, replace, render, status, plan, showConnections, dispose,
        get active() { return Boolean(run); },
        /** 已有步骤改动了候选文字，但还没有采纳。 */
        get candidate() { return Boolean(run && run.text !== run.original); },
    };
}
