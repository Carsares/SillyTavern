import { resolveWritingConnection } from '../../shared/conversation/writing-tiers.js';
import { reviewersError } from '../../shared/conversation/writing-panel.js';
import { validTaste } from '../../shared/conversation/writing-taste.js';
import { writingKinds, writingProblem } from '../actions/writing.js';
import { buildReviewBasis, buildReviewTaskContent, newReviewSettings, reviewChecks, runReview } from '../actions/writing-review.js';
import { toControl } from '../actions/writing-rewrite.js';
import { reviewQuestions } from '../actions/writing-review-panel.js';
import { freezeWritingRun, PROSE_TRUNCATION_WARNING, STRUCTURED_TRUNCATION_MESSAGE } from '../actions/writing-task.js';
import { checkSceneSize } from '../actions/writing-timeline.js';
import { readVersions, recordVersion, versionLimit } from '../actions/writing-versions.js';
import { createHunkController } from '../components/writing-hunk.js';
import {
    renderCandidate, renderDiff, renderReport, renderReviewConnections, renderReviewSteps, renderReviewSummaryStrip, renderTasteReport, renderVersions, reviewModels,
} from '../components/writing-review.js';
import { renderPanel, renderQuestions } from '../components/writing-review-panel.js';
import { escapeHtml } from '../core/utils.js';
import { revealInsertion } from './writing-editor-helpers.js';
import { bindQuestions, carryQuestion, createReviewers, openReviewers, readReviewers } from './writing-review-panel.js';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stepLabels = { review: '审稿', revise: '局部返修', polish: '润色' };
const POLISH_EMPTY_TRUNCATION_MESSAGE = '达到输出上限，润色输出被截断且没有可恢复的文字。';

// 旧作品没有设置，外部写入的值也可能无效，逐项退回默认值。
function readSettings({ review }) {
    const defaults = newReviewSettings();
    if (!isObject(review)) return defaults;
    const { checks, instructions, maxRounds, polish, models } = review;
    for (const [key] of reviewModels) {
        if (typeof models?.[key] === 'string') defaults.models[key] = models[key];
    }
    return {
        checks: Array.isArray(checks) ? [...reviewChecks.keys()].filter(key => checks.includes(key)) : defaults.checks,
        instructions: typeof instructions === 'string' ? instructions : defaults.instructions,
        maxRounds: [0, 1, 2].includes(maxRounds) ? maxRounds : defaults.maxRounds,
        polish: typeof polish === 'boolean' ? polish : defaults.polish,
        models: defaults.models,
        ...(readReviewers(review).length ? { reviewers: readReviewers(review) } : {}),
    };
}

// 一个作品同时只有一次审修。run 保存起审时的原文和资料，采纳前不接触草稿。
// phase：running 调用中，unknown 结果未确认，ready 已结束（complete 表示流程走完）。
export function createReview({ find, api, view, locked, replaceText, changed, stateChanged, budget = null }) {
    const part = name => find(`[data-review="${name}"]`);
    const field = name => find(`[data-review-field="${name}"]`);
    const button = action => find(`[data-review-action="${action}"]`);
    const check = key => find(`[data-review-field="check"][value="${key}"]`);
    let work = null;
    let run = null;
    let notice = '';
    let selected = null;
    let comparing = false;
    let compared = null;
    let summaryItems = [];
    let lastSummaryHtml = '';

    const reviewers = createReviewers({
        find, view,
        read: () => readReviewers(work.writing.review),
        write: items => saveSettings({ ...readSettings(work.writing), reviewers: items }),
    });

    const active = () => Boolean(run && run.phase !== 'ready');
    const revised = () => Boolean(run && run.text !== run.original);
    const adoptable = () => Boolean(run?.complete && revised() && run.report?.status === 'pass');
    // 多位审稿人意见不一或待确认，只能由作者决定下一步。
    const disputed = () => Boolean(run?.panel && run.report?.status === 'uncertain');
    const currentScene = () => work.writing.scenes.find(scene => scene.id === work.writing.activeSceneId);
    const hunk = createHunkController({
        scope: 'review',
        find,
        getCurrentScene: () => work ? currentScene() : null,
        canApply: () => Boolean(
            work
            && !active()
            && revised()
            && run?.complete
            && (run.report?.status === 'pass' || disputed())
            && !locked()
            && !view.conflict
            && !staleReason(),
        ),
        canUndo: () => !active() && !locked() && !view.conflict,
        onApply(text) {
            if (disputed() && !window.confirm('审稿意见尚未统一。确定由你裁定采纳这份修订吗？原文会先留版。')) {
                return false;
            }
            replaceText(text, '逐块审修采纳前');
            clear('已应用逐块采纳，原文已留版，请检查后保存作品。');
            return true;
        },
        onUndo(text) {
            replaceText(text, '撤销逐块采纳前');
            notice = '已撤销本次逐块采纳，请检查后保存作品。';
            refresh();
        },
    });

    function reviewContext() {
        const { title, writing } = work;
        const index = writing.scenes.findIndex(scene => scene.id === writing.activeSceneId);
        const previous = writing.scenes[index - 1]?.text.slice(-1500);
        return [
            `标题：${title}`,
            `类型：${writingKinds.get(writing.kind)}`,
            `当前场景：${writing.scenes[index].title || '未命名场景'}`,
            `创作简述：${writing.brief || '（未填写）'}`,
            ...(previous ? [`上一场景结尾：\n${previous}`] : []),
        ].join('\n');
    }

    // 单独比对审稿依据，不把控制项拼进正文或作品资料。更换模型不影响已有结果。
    function reviewBasis(settings, usesTaste = false) {
        return buildReviewBasis(work, settings, usesTaste);
    }

    function staleReason(settings = readSettings(work.writing)) {
        if (!run) return '';
        const scene = currentScene();
        const outdated = '这份结果已过时，不能采纳。可复制需要的文字，或放弃后重新审稿。';
        if (scene.id !== run.sceneId) return `场景已切换，这份结果属于「${run.sceneTitle || '未命名场景'}」，不能在此采纳。`;
        if (scene.text !== run.original) return `正文已在审稿后修改，${outdated}`;
        if (reviewContext() !== run.context) return `作品资料已在审稿后变动，${outdated}`;
        if (reviewBasis(settings, run.usesTaste) !== run.basis) return `审稿要求、维度或考据已变动，或分支、记忆、状态已变动，${outdated}`;
        if (view.conflict) return '服务器上的作品已有更新，请先处理版本冲突。';
        return '';
    }

    function blockReason(settings) {
        if (locked()) return locked();
        if (view.conflict) return '请先处理版本冲突。';
        if (view.busy) return '正在处理作品，完成后即可审稿。';
        if (view.dirty) return '有未保存的修改。审稿使用已保存的当前场景，请先保存作品。';
        if (!currentScene().text.trim()) return '当前场景还没有正文。';
        if (!settings.checks.length) return '请至少勾选一个审稿维度。';
        return reviewersError(settings.reviewers);
    }

    function missingModel(mode, { models, polish, reviewers = [] }) {
        if (work.connectionId) return '';
        const resolved = kind => resolveWritingConnection({ settings: work, kind, explicitConnectionId: models[kind] });
        const needed = mode === 'review' ? ['review'] : mode === 'polish' ? ['polish', 'review'] : ['review', 'revise', ...(polish ? ['polish'] : [])];
        const missing = reviewModels.find(([key]) => needed.includes(key) && !resolved(key));
        if (missing) return `请选择作品的模型连接，或指定${missing[1]}模型。`;
        const reviewer = reviewers.find(item => !item.connectionId && !resolved('review'));
        return reviewer ? `请选择作品的模型连接，或为审稿人「${reviewer.name}」指定模型。` : '';
    }

    function repairProblem(settings) {
        const problem = missingModel('repair', settings);
        // 返修后会自动润色，不需要时关闭即可。
        return problem && settings.polish && !missingModel('repair', { ...settings, polish: false })
            ? `${problem}也可以关闭「返修通过后润色」。` : problem;
    }

    function setText(node, text) {
        // 内容不变时不写入，避免读屏软件重复播报。
        if (node.textContent !== text) node.textContent = text;
    }

    // 正文每次输入都会调用，只改状态文字和按钮，不重建报告。
    function refresh() {
        if (!work) return;
        const busy = active();
        const settings = readSettings(work.writing);
        const stale = staleReason(settings);
        const blocked = blockReason(settings);
        const undecided = revised();
        const dispute = !busy && disputed();
        // 重审不要求依据未变，但必须仍是同一场景、同一原文。
        const moved = Boolean(run && (currentScene().id !== run.sceneId || currentScene().text !== run.original));
        const unrepairable = repairProblem(settings);
        const hint = busy ? '' : dispute ? blocked || missingModel('review', settings) || '审稿意见待处理：可采用某条意见，或调整设置并保存后重审当前稿，也可以保留原稿。'
            : undecided ? '请先采纳或放弃当前修订，再开始新的审稿。'
                : blocked || missingModel('review', settings) || (unrepairable ? `审稿并返修不可用：${unrepairable}`
                    : `将使用已保存的场景「${currentScene().title || '未命名场景'}」。`);
        setText(part('hint'), hint);
        part('hint').classList.toggle('is-warning', Boolean(undecided || blocked || (dispute ? missingModel('review', settings) : unrepairable)));
        for (const mode of ['review', 'repair', 'polish']) {
            button(mode).disabled = Boolean(busy || undecided || blocked || missingModel(mode, settings));
        }
        part('panel-box').inert = busy;
        button('stop').disabled = !busy || run.stopping;
        button('resume').hidden = run?.phase !== 'unknown';
        const running = run?.phase === 'running';
        setText(part('status'), running ? run.stopping ? '正在停止…' : `正在${run.label}…` : busy ? '' : notice);
        part('result').hidden = busy || !(run?.report || undecided);
        // 报告里有可返修的单条意见时，在结果旁说明按钮为何不可用。
        const issueHint = stale || (!busy && !blocked && unrepairable && (run?.fixable.some(Boolean) || run?.usable.size)
            ? `暂不能返修单条意见：${unrepairable}` : '');
        part('stale').hidden = !issueHint;
        setText(part('stale'), issueHint);
        button('adopt').hidden = !undecided;
        button('adopt').disabled = Boolean(busy || stale || !adoptable());
        for (const action of ['recheck', 'configure']) button(action).hidden = !dispute;
        button('recheck').disabled = Boolean(moved || blocked || missingModel('review', settings));
        button('decide').hidden = !dispute || !undecided || !run.complete;
        button('decide').disabled = Boolean(stale || blocked);
        setText(button('discard'), dispute ? '保留原稿' : undecided ? '放弃修订' : '清除报告');
        // 调用期间不显示报告，也就没有逐条按钮。
        for (const [index, fixable] of (!busy && run?.fixable || []).entries()) {
            if (!fixable) continue;
            const item = find(`[data-review-issue="${index}"]`);
            if (item) item.disabled = Boolean(stale || blocked || missingModel('repair', settings));
        }
        for (const key of !busy && run?.usable || []) {
            const item = find(`[data-panel-issue="${key}"]`);
            if (item) item.disabled = Boolean(stale || blocked || missingModel('repair', settings));
        }
        updateSummaryStrip(settings, stale);
        hunk.syncState();
        refreshVersions(busy);
    }

    function refreshVersions(busy) {
        const { text } = currentScene();
        button('keep').disabled = !text;
        button('restore').disabled = Boolean(busy || !selected || selected.text === text);
        button('compare').hidden = !selected;
        part('version-diff').hidden = !comparing || !selected;
        // 展开时才计算差异，正文和所选版本都没变时沿用。
        if (!comparing || !selected || compared?.version === selected && compared.text === text) return;
        compared = { version: selected, text };
        part('version-diff').innerHTML = `
            <p class="writing-muted">还原后：<del>删除</del>　<ins>恢复</ins></p>
            ${renderDiff(text, selected.text, '当前正文与所选版本的差异')}`;
    }

    function showError(message) {
        part('error').innerHTML = message ? `<div class="writing-error" role="alert">${escapeHtml(message)}</div>` : '';
    }

    function showSteps() {
        part('steps').innerHTML = renderReviewSteps(run?.steps || []);
        stateChanged();
    }

    function updateSummaryStrip(settings = undefined, precomputedStale = undefined) {
        const strip = find('[data-review-summary-strip]');
        if (!strip) return;
        const report = !active() && run?.report;
        const scene = work ? currentScene() : null;
        const sameScene = Boolean(scene && run && scene.id === run.sceneId);
        const stale = Boolean(run && (precomputedStale !== undefined ? precomputedStale : staleReason(settings)));
        const canLocate = sameScene && !stale;
        const sceneText = typeof scene?.text === 'string' ? scene.text : '';
        const items = [];
        const seen = new Set();
        const pushItem = (tag, quote, fallback = '') => {
            const q = typeof quote === 'string' ? quote.trim() : '';
            const preview = (q || fallback || '').replace(/\s+/g, ' ').slice(0, 64);
            const key = `${tag}:${q}:${preview}`;
            if (!preview || seen.has(key)) return;
            seen.add(key);
            items.push({ tag, quote: q, preview, locatable: Boolean(canLocate && q && sceneText.includes(q)) });
        };
        if (report && report.status !== 'pass') {
            for (const issue of report.issues || []) {
                pushItem(report.status === 'uncertain' ? '待确认' : '审稿问题', issue.quote, issue.evidence);
            }
        }
        if (report && disputed() && Array.isArray(run.panel?.reports)) {
            for (const r of run.panel.reports) {
                for (const issue of r.issues || []) {
                    pushItem(`分歧·${r.name || '审稿人'}`, issue.quote, issue.evidence);
                }
            }
        }
        if (report && Array.isArray(run.questions)) {
            for (const q of run.questions) {
                pushItem('待核实', q.quote, q.text);
            }
        }
        summaryItems = items;
        if (!items.length) {
            if (lastSummaryHtml || !strip.hidden) {
                strip.innerHTML = '';
                strip.hidden = true;
                lastSummaryHtml = '';
            }
            return;
        }
        const nextHtml = renderReviewSummaryStrip(items, {
            sceneTitle: run.sceneTitle || '',
            stale,
            sameScene,
        });
        strip.hidden = false;
        if (lastSummaryHtml !== nextHtml) {
            strip.innerHTML = nextHtml;
            lastSummaryHtml = nextHtml;
        }
    }

    function locateQuote(index) {
        const item = summaryItems[index];
        if (!item?.locatable || !item?.quote || !work || !run || staleReason()) return;
        const scene = currentScene();
        if (!scene || scene.id !== run.sceneId) return;
        const pos = scene.text.indexOf(item.quote);
        if (pos < 0) return;
        const editor = find('[data-writing-field="text"]');
        if (!editor) return;
        const start = toControl(scene.text, pos);
        const end = toControl(scene.text, pos + item.quote.length);
        editor.focus({ preventScroll: false });
        editor.setSelectionRange(start, end);
        revealInsertion(editor);
    }

    function showRun() {
        const report = !active() && run?.report;
        // 只允许替换唯一定位的原句。
        const unique = ({ quote }) => Boolean(quote) && run.text.includes(quote) && run.text.indexOf(quote) === run.text.lastIndexOf(quote);
        if (run) {
            run.fixable = (report?.status === 'fail' ? report.issues : []).map(unique);
            // 有分歧时，作者只能采用明确判为需修改的意见。待确认的意见先去核实。
            run.usable = new Set(report && disputed() ? run.panel.reports.flatMap(({ status, issues }, reviewer) =>
                status === 'fail' ? issues.flatMap((issue, index) => unique(issue) ? [`${reviewer}:${index}`] : []) : []) : []);
            run.questions = report ? reviewQuestions(report, run.panel?.reports) : [];
        }
        const tasteHtml = report && run.usesTaste
            ? renderTasteReport({ items: run.taste, dropped: run.tasteDropped, omitted: run.tasteOmitted })
            : '';
        part('report').innerHTML = report ? (run.panel ? renderPanel(report, run.panel, run.fixable, run.usable) : renderReport(report, run.fixable))
            + renderQuestions(run.questions, 'data-review-action')
            + tasteHtml
            : !active() && revised() ? '<p class="writing-director-hint is-warning">这份修订没有完成复检，仅供查看，不能采纳。</p>' : '';
        part('candidate').innerHTML = !active() && revised() ? renderCandidate(run.original, run.text) : '';
        if (!active() && revised()) {
            hunk.setCandidate({ sceneId: run.sceneId, originalText: run.original, proposedText: run.text });
        } else {
            hunk.clearCandidate();
        }
        updateSummaryStrip();
        showSteps();
    }

    function showVersions() {
        const versions = readVersions(currentScene());
        if (!versions.includes(selected)) selected = versions.at(-1) || null;
        const select = field('version');
        select.innerHTML = renderVersions(versions, selected);
        select.hidden = !versions.length;
        part('count').textContent = versions.length ? `${versions.length} / ${versionLimit}` : '暂无';
        refresh();
    }

    function showSummary({ maxRounds, polish, models }) {
        const custom = reviewModels.filter(([key]) => models[key]).length;
        part('summary').textContent = [`${maxRounds} 轮`, polish ? '润色' : '不润色', custom ? `${custom} 项指定模型` : '默认模型'].join(' · ');
    }

    function showConnections() {
        if (!work) return;
        const { models } = readSettings(work.writing);
        for (const [key] of reviewModels) {
            find(`[data-review-model="${key}"]`).innerHTML = renderReviewConnections(view.connections, resolveWritingConnection({ settings: work, kind: key }), models[key]);
        }
        reviewers.showConnections(resolveWritingConnection({ settings: work, kind: 'review' }));
        refresh();
    }

    function showSettings() {
        if (!work) return;
        const settings = readSettings(work.writing);
        for (const key of reviewChecks.keys()) check(key).checked = settings.checks.includes(key);
        field('instructions').value = settings.instructions;
        field('maxRounds').value = String(settings.maxRounds);
        field('polish').checked = settings.polish;
        showSummary(settings);
        reviewers.show(resolveWritingConnection({ settings: work, kind: 'review' }));
        showConnections();
    }

    function dispose() {
        // 离开作品时停掉仍在进行的调用。迟到的结果因 run 已换而丢弃。
        const current = run;
        run = null;
        summaryItems = [];
        lastSummaryHtml = '';
        const strip = find('[data-review-summary-strip]');
        if (strip) {
            strip.innerHTML = '';
            strip.hidden = true;
        }
        hunk.resetAll();
        if (!current) return;
        current.stopping = true;
        current.task?.stop();
        current.wake?.();
    }

    function setWork(draft) {
        dispose();
        work = draft?.id ? draft : null;
        notice = '';
        selected = compared = null;
        comparing = false;
        if (!work) return;
        bindQuestions(part('report'), () => run?.questions || []);
        showSettings();
        showVersions();
    }

    function stoppedError() {
        return Object.assign(new Error('已停止审稿。'), { stopped: true });
    }

    function previewSpec() {
        if (!work) return null;
        const scene = currentScene();
        if (!scene) return null;
        const settings = readSettings(work.writing);
        const usesTaste = work.writing.taste?.enabled === true && validTaste(work.writing.taste);
        const content = buildReviewTaskContent({
            kind: 'review',
            text: scene.text,
            context: reviewContext(),
            settings,
            taste: usesTaste,
        });
        const connectionId = settings.models.review || '';
        return {
            kind: 'review',
            sceneId: scene.id,
            ...(connectionId ? { connectionId } : {}),
            ...(usesTaste ? { taste: true } : {}),
            content,
        };
    }

    // 每一步都重新核对依据。结果未确认时停在这里等作者检查，整个流程不会重来。
    async function generate(current, { kind, content, connectionId, taste }) {
        if (run !== current || current.stopping) throw stoppedError();
        const stale = staleReason();
        if (stale) throw Object.assign(new Error('审稿依据已变动，后续步骤没有继续。'), { outdated: true });
        // 连着的审稿属于同一轮，由不同的人依次完成。
        const previous = current.steps.at(-1);
        const turn = kind === 'review' && previous?.kind === 'review' ? previous.turn + 1 : 0;
        const step = { kind, state: 'running', turn };
        current.steps.push(step);
        if (!turn) current.label = kind === 'review' && previous ? '复检' : stepLabels[kind];
        const attach = budget?.getTurnAttachment('review', { kind, content, connectionId, sceneId: current.sceneId, taste }) || {};
        const task = api.createTask(
            current.draft,
            { kind, content, connectionId, sceneId: current.sceneId, ...(taste === true ? { taste: true } : {}), ...attach },
            current.frozen,
        );
        current.task = task;
        try {
            while (true) {
                current.phase = 'running';
                showSteps();
                try {
                    const text = await task.run();
                    if (run !== current || current.stopping) throw stoppedError();
                    const isTruncated = Boolean(task.truncated || task.turn?.finishReason === 'length');
                    if (isTruncated) {
                        if (kind === 'polish') {
                            throw new Error(text && text.trim() ? PROSE_TRUNCATION_WARNING : POLISH_EMPTY_TRUNCATION_MESSAGE);
                        }
                        throw new Error(STRUCTURED_TRUNCATION_MESSAGE);
                    }
                    if (taste === true && Array.isArray(task.turn?.writingContext?.omitted)
                        && task.turn.writingContext.omitted.some(item => item?.source === 'taste')) {
                        current.tasteOmitted = true;
                    }
                    step.state = 'done';
                    return text;
                } catch (problem) {
                    // 接口错误先转成中文说明，审稿流程不认识 HTTP 状态。
                    if (problem.stopped || run !== current) throw stoppedError();
                    if (!problem.unresolved) {
                        const parsed = writingProblem(problem);
                        if (problem?.code === 'plan-fingerprint-mismatch' || parsed.code === 'plan-fingerprint-mismatch') {
                            const mismatch = new Error(parsed.message, { cause: problem });
                            mismatch.code = 'plan-fingerprint-mismatch';
                            throw mismatch;
                        }
                        const isTruncated = Boolean(task.truncated || task.turn?.finishReason === 'length');
                        if (kind === 'polish' && isTruncated && (task.turn?.error?.code === 'writing-truncated'
                            || problem.message === '达到输出上限，正文被截断且没有可恢复的文字。')) {
                            throw new Error(POLISH_EMPTY_TRUNCATION_MESSAGE, { cause: problem });
                        }
                        throw new Error(parsed.message, { cause: problem });
                    }
                    current.phase = 'unknown';
                    showError(`${writingProblem(problem).message} 本次结果尚未确认，请点「检查状态」，不会重复生成。`);
                    stateChanged();
                    await new Promise(resolve => { current.wake = resolve; });
                    current.wake = null;
                    if (run === current) showError('');
                }
            }
        } finally {
            current.task = null;
        }
    }

    function finishNotice({ mode, report }, rounds) {
        if (report.status === 'pass') return (revised() ? '复检通过，采纳后才会替换正文。' : '审稿通过，正文没有改动。');
        if (disputed()) return '审稿人有分歧或待确认，已停止自动修改，原稿没有改动。请在下方处理。';
        if (report.status === 'uncertain') return '依据不足或有冲突，需要作者确认。可在审稿要求中写明设定后重审，原稿没有改动。';
        const count = `${report.issues.length} 处问题`;
        return (mode === 'review' ? `发现 ${count}，可逐条返修。`
            : `${rounds ? `已返修 ${rounds} 轮，` : ''}仍有 ${count}，原稿没有改动。`);
    }

    // recheck 沿用当前稿件，按最新设置重审，不要求旧依据仍然有效。
    async function start(mode, issue = undefined, recheck = false) {
        const settings = readSettings(work.writing);
        if (active() || blockReason(settings) || missingModel(mode, settings)) return;
        // 逐条返修接着已有的稿件和报告做，其余都从当前正文开始。
        if (issue ? run?.report?.status !== 'fail' && !disputed() || staleReason(settings) : recheck ? !disputed() : revised()) return;
        const scene = currentScene();
        if (recheck && (scene.id !== run.sceneId || scene.text !== run.original)) return;
        const kept = issue || recheck ? run : null;
        const text = kept ? kept.text : scene.text;
        const usesTaste = mode === 'review' && !issue && work.writing.taste?.enabled === true && validTaste(work.writing.taste);
        const current = {
            frozen: freezeWritingRun(work, view.connections), draft: structuredClone(work),
            phase: 'running', mode, label: '准备', sceneId: scene.id, sceneTitle: scene.title,
            usesTaste, taste: [], tasteDropped: 0, tasteOmitted: false,
            original: scene.text, context: reviewContext(), basis: reviewBasis(settings, usesTaste), text, report: kept?.report || null,
            panel: kept?.panel || null, repaired: kept?.repaired || [], questions: [], usable: new Set(), fixable: [], steps: [], task: null, wake: null, stopping: false, complete: false,
        };
        run = current;
        notice = '';
        showError('');
        showRun();
        // 作者点选单条就是要求修这一处，不受自动返修轮数为 0 的限制。
        if (issue) settings.maxRounds = Math.max(1, settings.maxRounds);
        try {
            const result = await runReview({
                mode, text, context: current.context, settings, issue: issue && { ...issue }, repaired: current.repaired,
                taste: usesTaste,
                generate: spec => generate(current, spec),
                onReviewer({ report }) {
                    if (run !== current || current.stopping) return;
                    current.steps.at(-1).report = report;
                    showSteps();
                },
                onStep: ({ kind, text: value, report, reports, reasons }) => {
                    if (run !== current || current.stopping) return;
                    // 中途失败时仍能查看已有的稿件，报告只对应它审过的那一版。
                    if (typeof value === 'string' && value !== current.text) Object.assign(current, { text: value, report: null, panel: null });
                    if (report) {
                        current.report = report;
                        current.panel = reports ? { reports, reasons } : null;
                        const step = current.steps.at(-1);
                        if (reports) current.steps.slice(-reports.length).forEach((item, index) => { item.name = reports[index].name; });
                        else if (step?.kind === kind) step.report = report;
                    }
                    showSteps();
                },
            });
            if (run !== current) return;
            if (current.stopping) throw stoppedError();
            Object.assign(current, {
                text: result.text,
                report: result.report,
                repaired: result.repaired || [],
                taste: result.taste || [],
                tasteDropped: result.tasteDropped || 0,
                complete: true,
            });
            notice = finishNotice(current, result.rounds);
        } catch (problem) {
            if (run !== current) return;
            const stopped = problem.stopped || current.stopping;
            const step = current.steps.at(-1);
            if (step && !problem.outdated && (!stopped || step.state === 'running')) step.state = stopped ? 'stopped' : 'failed';
            if (problem?.code === 'plan-fingerprint-mismatch') {
                showError(problem.message);
                void budget?.handleDriftMismatch('review');
            } else if (stopped) notice = '已停止，原稿没有改动。';
            else showError(`${writingProblem(problem).message} 原稿没有改动。`);
        } finally {
            if (run === current) {
                current.phase = 'ready';
                current.stopping = false;
                showRun();
            }
        }
    }

    function stop() {
        if (!active() || run.stopping) return;
        run.stopping = true;
        run.task?.stop();
        // 结果未确认时没有正在等待的请求，唤醒后由任务自行收尾。
        run.wake?.();
        stateChanged();
    }

    function resume() {
        if (run?.phase !== 'unknown') return;
        // 依据已变且提交未获确认时，只找回已受理的调用并停止，不重发旧请求。
        if (!run.task.turn && staleReason()) stop();
        else run.wake?.();
    }

    function clear(message) {
        run = null;
        notice = message;
        showError('');
        showRun();
    }

    function adopt(decided = false) {
        if (active() || staleReason() || !(decided ? run?.complete && revised() && disputed() : adoptable())) return;
        if (decided && !window.confirm('审稿意见尚未统一。确定由你裁定采纳这份修订吗？原文会先留版。')) return;
        const { text } = run;
        replaceText(text, '审修采纳前');
        clear('已采纳到草稿，原文已留版，请检查后保存作品。');
    }

    function restore() {
        if (active() || !selected || selected.text === currentScene().text) return;
        const { text } = selected;
        replaceText(text, '还原版本前');
        notice = '已还原版本，还原前的正文已留版，请检查后保存作品。';
        refresh();
    }

    function keep() {
        if (!currentScene().text) return;
        const next = { ...currentScene() };
        const version = recordVersion(next, '手动保留');
        checkSceneSize(work.writing, currentScene(), next);
        currentScene().versions = next.versions;
        selected = version;
        showVersions();
        changed();
    }

    async function handleAction(action, target) {
        if (!work) return;
        if (['review', 'repair', 'polish'].includes(action)) await start(action);
        else if (action === 'fix') {
            const index = target.dataset.reviewIssue;
            if (run?.fixable[index] === true) await start('repair', run.report.issues[index]);
        } else if (action === 'use') {
            const key = target.dataset.panelIssue;
            const [reviewer, index] = key.split(':');
            if (run?.usable.has(key)) await start('repair', run.panel.reports[reviewer].issues[index]);
        } else if (action === 'recheck') await start('review', undefined, true);
        else if (action === 'configure') openReviewers(find);
        else if (action === 'add-reviewer' && !active()) reviewers.add();
        else if (action === 'remove-reviewer' && !active()) reviewers.remove(Number(target.dataset.reviewerIndex));
        else if (action === 'research') showError(carryQuestion(find, run?.questions[target.dataset.questionIndex]?.text));
        else if (action === 'locate-quote') locateQuote(Number(target.dataset.quoteIndex));
        else if (action === 'stop') stop();
        else if (action === 'resume') resume();
        else if (action === 'discard' && !active()) clear(disputed() ? '已保留原稿，正文没有改动。' : revised() ? '已放弃修订，正文没有改动。' : '');
        else if (['adopt', 'decide', 'keep', 'restore'].includes(action)) {
            try {
                if (action === 'adopt' || action === 'decide') adopt(action === 'decide');
                else if (action === 'keep') keep();
                else restore();
            } catch (problem) {
                showError(problem.message);
            }
        } else if (action === 'compare') {
            comparing = !comparing;
            target.setAttribute('aria-expanded', String(comparing));
            refresh();
        }
    }

    function handleField(target) {
        if (!work) return;
        const name = target.dataset.reviewField;
        if (name === 'version') {
            selected = readVersions(currentScene())[Number(target.value)] || null;
            refresh();
            return;
        }
        const settings = readSettings(work.writing);
        if (name === 'check') settings.checks = [...reviewChecks.keys()].filter(key => check(key).checked);
        else if (name === 'instructions') {
            // 离开输入框时还会触发 change，内容没变不算修改。
            if (settings.instructions === target.value) return;
            settings.instructions = target.value;
        } else if (name === 'maxRounds') settings.maxRounds = Number(target.value);
        else if (name === 'polish') settings.polish = target.checked;
        else if (name === 'model') settings.models[target.dataset.reviewModel] = target.value;
        saveSettings(settings, name === 'model');
    }

    function saveSettings(settings, routing = false) {
        const review = isObject(work.writing.review) ? { ...work.writing.review } : {};
        delete review.reviewers;
        const { reviewers: items, ...rest } = settings;
        // 没有其他审稿人时不写这个字段，与旧作品保持一致。
        work.writing.review = { ...review, ...rest, ...(items?.length ? { reviewers: items } : {}) };
        showSummary(settings);
        budget?.invalidateFingerprint('review');
        changed(routing);
    }

    return {
        setWork, refresh, showSettings, showConnections, showVersions, handleAction, handleField, dispose, previewSpec,
        handleHunkClick: event => hunk.handleClick(event),
        handleHunkKeydown: event => hunk.handleKeydown(event),
        /** 正在等待模型。此时服务器不接受保存，也不能切换场景。 */
        get generating() { return run?.phase === 'running'; },
        get active() { return active(); },
        /** 有未采纳的修订。只有报告或仍在审修时不算。 */
        get candidate() { return !active() && revised(); },
        /** 有未结束的调用、未处理的修订或待处理的问题。 */
        get pending() { return Boolean(run && (active() || revised() || run.report && run.report.status !== 'pass')); },
    };
}
