import { resolveWritingConnection } from '../../shared/conversation/writing-tiers.js';
import { writingProblem } from '../actions/writing.js';
import { sceneSource } from '../actions/writing-ledger.js';
import { localQuestions, parseQuestions, questionContent } from '../actions/writing-questions.js';
import { STRUCTURED_TRUNCATION_MESSAGE } from '../actions/writing-task.js';
import { renderDirectorConnections } from '../components/writing-director.js';
import { renderQuestionItems } from '../components/writing-questions.js';

// 建议只留在本页，记入考据后才属于作品。run 是进行中的模型任务，basis 是现有建议的依据。
export function createQuestions({ find, api, view, locked, pendingChanged, fillQuery, record, ignore = undefined }) {
    const part = name => find(`[data-research="ask-${name}"]`);
    const button = action => find(`[data-research-action="ask-${action}"]`);
    const connection = () => find('[data-research-field="ask-connection"]');
    let work = null;
    let run = null;
    let basis = null;
    let items = [];
    let dropped = null;
    // 自动提示带来的建议随时可以重新找到，作者改动前不算未处理内容。
    let untouched = false;

    const currentScene = () => work.writing.scenes.find(scene => scene.id === work.writing.activeSceneId);

    function readBasis() {
        const { id, title, text } = currentScene();
        return { sceneId: id, title, text };
    }

    function staleReason(source) {
        if (!source) return '';
        const { id, text } = currentScene();
        if (id !== source.sceneId) return `场景已切换，这些建议属于「${source.title || '未命名场景'}」。`;
        return text !== source.text ? '正文已在分析后修改，建议可能过时，请核对后使用。' : '';
    }

    function blockReason(model) {
        if (run) return '正在分析，请等待完成或先停止。';
        if (view.conflict) return '请先处理版本冲突。';
        if (view.busy) return '正在处理作品，完成后即可分析。';
        if (view.dirty) return '有未保存的修改。分析使用已保存的当前场景，请先保存作品。';
        if (!currentScene().text.trim()) return '当前场景还没有正文。';
        if (!model) return '';
        return locked() || (!connection().value && !resolveWritingConnection({ settings: work, kind: 'research' }) ? '请选择分析模型，或使用本地分析。' : '');
    }

    function say(message) {
        const status = part('status');
        if (status.textContent !== message) status.textContent = message;
    }

    function status() {
        if (!work) return;
        const busy = Boolean(run);
        for (const action of ['model', 'local']) button(action).disabled = busy;
        button('stop').hidden = !busy;
        button('stop').disabled = Boolean(run?.stopping);
        button('resume').hidden = !run?.unknown;
        button('clear').hidden = busy || !items.length;
        button('undo').hidden = !dropped;
        const stale = items.length ? staleReason(basis) : '';
        if (part('stale').textContent !== stale) part('stale').textContent = stale;
    }

    function show() {
        part('items').innerHTML = renderQuestionItems(items);
        status();
        pendingChanged();
    }

    function showConnections() {
        if (work) connection().innerHTML = renderDirectorConnections(view.connections, resolveWritingConnection({ settings: work, kind: 'research' }), connection().value);
    }

    function setWork(value) {
        const current = run;
        work = value;
        run = basis = dropped = null;
        items = [];
        current?.task.stop();
        if (!work) return;
        showConnections();
        show();
    }

    function present(source, result, note, automatic = false) {
        basis = source;
        items = result;
        untouched = automatic;
        dropped = null;
        show();
        say(items.length ? `找到 ${items.length} 条建议，可逐项修改。${note}` : `没有发现明显的资料缺口。${note}`);
    }

    async function execute() {
        const current = run;
        current.unknown = false;
        say(current.stopping ? '正在停止…' : '正在分析已保存的正文…');
        status();
        pendingChanged();
        try {
            const text = await current.task.run();
            if (run !== current) return;
            const isTruncated = Boolean(current.task.truncated || current.task.turn?.finishReason === 'length');
            if (isTruncated) throw new Error(STRUCTURED_TRUNCATION_MESSAGE);
            const result = current.stopping ? null : parseQuestions(text, current.basis.text);
            run = null;
            if (result) present(current.basis, result, '');
            else say('已停止，没有新增建议。');
        } catch (problem) {
            if (run !== current) return;
            const { message } = writingProblem(problem);
            if (problem.unresolved) {
                current.unknown = true;
                say(`${message} 结果尚未确认，请点「检查分析结果」，不会重复生成。`);
            } else {
                run = null;
                say(problem.stopped ? '已停止，没有新增建议。' : message);
            }
        } finally {
            if (!run || run === current) {
                status();
                pendingChanged();
            }
        }
    }

    async function start(model) {
        const blocked = blockReason(model);
        if (blocked) return say(blocked);
        if (items.length && !untouched && !window.confirm('重新分析会替换现有建议，确定继续吗？')) return;
        const source = readBasis();
        if (!model) return present(source, localQuestions(work.writing), '本地分析只识别常见资料点。');
        const task = api.createTask(work, {
            kind: 'research', sceneId: source.sceneId, connectionId: connection().value, content: questionContent(source.text),
        });
        run = { task, basis: source, stopping: false, unknown: false };
        await execute();
    }

    /** 列出自动发现的疑点。不替换作者正在处理的建议，也不打断分析。 */
    function showHints({ items: found, more }) {
        const summary = part('status').closest('details');
        summary.open = true;
        summary.querySelector('summary').focus();
        if (run || !found.length) return;
        if (items.length && !untouched) return say(`已有 ${items.length} 条建议待处理，没有替换。处理或清空后，可再点「查看疑点」。`);
        present(readBasis(), found, more ? `另有 ${more} 个资料点，处理后可继续查看。` : '仅识别常见资料点，未联网。', true);
    }

    function listed(sceneId) {
        return new Set(basis?.sceneId === sceneId ? items.map(item => item.term) : []);
    }

    async function settle(stop) {
        if (!run || run.stopping && stop && !run.unknown) return;
        // 提交未获确认且依据已变时，只找回已受理的调用并停止，不重发旧请求。
        if (stop || run.unknown && !run.task.turn && (view.dirty || view.conflict || staleReason(run.basis))) {
            run.stopping = true;
            run.task.stop();
            say('正在停止…');
            status();
        }
        if (run.unknown) await execute();
    }

    function drop(index) {
        dropped = { item: items[index], index };
        items.splice(index, 1);
        show();
    }

    async function handleAction(action, id) {
        const item = items[id];
        if (action === 'model' || action === 'local') return start(action === 'model');
        if (action === 'stop' || action === 'resume') return settle(action === 'stop');
        if (action === 'clear') {
            if (run || !window.confirm('确定清空全部考据建议吗？')) return;
            for (const { term } of items) if (term) ignore?.(basis.sceneId, term);
            items = [];
            dropped = null;
            show();
            say('已清空建议，考据条目不受影响。');
        } else if (action === 'undo' && dropped) {
            items.splice(dropped.index, 0, dropped.item);
            if (dropped.item.term) ignore?.(basis.sceneId, dropped.item.term, false);
            dropped = null;
            show();
            say('已恢复建议。');
        } else if (action === 'use' && item) {
            if (!item.question.trim()) say('请先把检索问题改写成可公开的通用问题。');
            else say(fillQuery(item.question) ? '已填入公开问题，尚未搜索。' : '正在搜索，请等待完成后再填入。');
        } else if (action === 'record' && item) {
            const gap = item.gap.trim();
            const question = item.question.trim();
            if (!gap && !question) return say('请先填写资料缺口或检索问题。');
            const scene = work.writing.scenes.find(value => value.id === basis.sceneId);
            const error = record({
                text: [gap, question && `待查：${question}`].filter(Boolean).join('\n'),
                source: scene ? sceneSource(scene.title || '未命名场景') : '',
                quote: scene?.text.includes(item.quote) ? item.quote : '',
                fromSceneId: scene?.id || '', category: item.category,
            });
            if (error) return say(error);
            drop(Number(id));
            dropped = null;
            status();
            say('已记为待确认，仅作者可见。请核对后保存作品。');
        } else if (action === 'drop' && item) {
            if (item.term) ignore?.(basis.sceneId, item.term);
            drop(Number(id));
            say('已忽略这条建议。');
        }
    }

    function handleInput(name, target) {
        const item = items[target.dataset.researchId];
        if (!item || !['gap', 'question', 'category'].includes(name)) return;
        item[name] = target.value;
        if (!untouched) return;
        untouched = false;
        pendingChanged();
    }

    return {
        setWork, showConnections, status, handleAction, handleInput, showHints, listed,
        get active() { return Boolean(run); },
        get generating() { return Boolean(run && !run.unknown); },
        get pending() { return Boolean(run || items.length && !untouched); },
    };
}
