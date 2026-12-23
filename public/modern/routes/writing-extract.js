import { resolveWritingConnection } from '../../shared/conversation/writing-tiers.js';
import { cardFile, extractPrompt, parseExtraction, worldbookFile } from '../../shared/conversation/writing-extract.js';
import { checkBookName, readSourceFile } from '../actions/writing-extract.js';
import { STRUCTURED_TRUNCATION_MESSAGE } from '../actions/writing-task.js';
import { writingProblem } from '../actions/writing.js';
import { renderDirectorConnections } from '../components/writing-director.js';
import { renderExtractItem, renderExtractItems, renderExtractRaw } from '../components/writing-extract.js';
import { downloadFile, formatNumber } from '../core/utils.js';

const newSession = () => ({
    source: '', instructions: '', connectionId: '', bookName: '', sent: '', items: [], raw: '', message: '',
    task: null, unknown: false, stopping: false, importing: false, loading: false,
});

// 提取和导入都不接触草稿。同一作品换绑、切换分支或重新载入时保留 session，换作品时才丢弃。
// addSources 把已导入的素材带入「调整素材」清单，不直接改作品。
export function createExtract({ ctx, view, find, locked, pendingChanged, addSources }) {
    const api = ctx.writing;
    const part = name => find(`[data-extract="${name}"]`);
    const field = name => find(`[data-extract-field="${name}"]`);
    const button = name => find(`[data-extract-action="${name}"]`);
    let session = newSession();

    const chosen = kind => session.items.filter(item => item.kind === kind && item.selected && !item.saved);
    const unsaved = () => session.items.some(item => !item.saved);
    const savedFiles = kind => [...new Set(session.items.filter(item => item.kind === kind && item.saved).map(item => item.saved))];
    const stale = () => Boolean(session.items.length) && session.source !== session.sent;
    const busy = () => Boolean(session.task || session.importing || session.loading);

    function notice(text) {
        session.message = text;
        part('status').textContent = text;
    }

    function blockReason() {
        const { source, connectionId } = session;
        const reason = locked();
        if (reason) return reason;
        if (view.conflict) return '请先处理版本冲突。';
        if (view.busy) return '请等待作品操作完成。';
        if (view.dirty) return '请先保存作品，再开始提取。';
        if (!source.trim()) return '请粘贴或加载原作文本。';
        if (source.length > 120000) return '原作超过 120000 字，请分段提取。';
        if (!connectionId && !resolveWritingConnection({ settings: view.draft, kind: 'extract' })) return '请选择提取模型。';
        return '';
    }

    // 作者写正文时也会调用，只更新状态和按钮，不重绘候选。
    function refresh() {
        if (!view.draft?.id) return;
        const { source, task, unknown, stopping, importing, items } = session;
        const idle = !busy();
        const reason = idle ? blockReason() : '';
        const cards = chosen('character').length;
        const entries = chosen('entry').length;
        const outdated = stale();
        part('length').textContent = `${formatNumber(source.length)} / 120,000 字`;
        part('hint').textContent = reason;
        for (const name of ['source', 'instructions', 'connection']) field(name).disabled = !idle;
        button('file').disabled = !idle;
        button('start').disabled = Boolean(!idle || reason);
        button('retry').hidden = !unknown;
        button('stop').hidden = !task && !importing;
        button('stop').disabled = stopping;
        part('result').hidden = !items.length;
        part('result').disabled = !idle;
        part('stale').hidden = !outdated;
        part('book').hidden = !items.some(item => item.kind === 'entry');
        button('import').disabled = Boolean(outdated || !cards && !entries);
        button('import').textContent = cards || entries ? `导入所选（${cards} 角色 / ${entries} 词条）` : '导入所选到酒馆库';
        button('export-book').disabled = Boolean(outdated || !entries);
        button('bind').hidden = !items.some(item => item.saved);
    }

    function update() {
        refresh();
        pendingChanged();
    }

    function showItems() {
        part('items').innerHTML = renderExtractItems(session.items);
        part('raw').innerHTML = renderExtractRaw(session.raw);
    }

    function showItem(item) {
        const index = session.items.indexOf(item);
        find(`[data-extract-item="${index}"]`).innerHTML = renderExtractItem(item, index);
    }

    function showConnections() {
        if (!view.draft?.id) return;
        field('connection').innerHTML = renderDirectorConnections(view.connections, resolveWritingConnection({ settings: view.draft, kind: 'extract' }), session.connectionId);
        refresh();
    }

    function render() {
        if (!view.draft?.id) return;
        session.bookName ||= `${view.draft.title.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 50) || '作品'}-设定`;
        for (const [name, key] of [['source', 'source'], ['instructions', 'instructions'], ['book', 'bookName']]) field(name).value = session[key];
        part('status').textContent = session.message;
        // 重新绘制后仍有候选或任务时保持展开。
        if (session.items.length || busy()) part('panel').open = true;
        showItems();
        showConnections();
    }

    function reset() {
        const { task, unknown } = session;
        task?.stop();
        // 结果未确认时没有轮询在运行，补一次查询才能把停止送达。
        if (unknown) task.run().catch(() => {});
        session.stopping = true;
        session = newSession();
    }

    // 编辑后允许改写原文，仍须通过共享的导出校验。
    function validate(item) {
        try {
            if (item.kind === 'character') cardFile(item.value);
            else worldbookFile([item.value]);
            item.error = '';
        } catch (error) {
            item.error = error.message;
        }
    }

    async function follow() {
        const current = session;
        const { task } = current;
        current.unknown = false;
        notice(current.stopping ? '正在停止…' : '正在提取，请稍候…');
        update();
        let text = '';
        let message = '';
        try {
            text = await task.run();
            if (current !== session) return;
            if (current.stopping) message = '已停止，没有采用任何结果。';
            else {
                const isTruncated = Boolean(task.truncated || task.turn?.finishReason === 'length');
                if (isTruncated) throw new Error(STRUCTURED_TRUNCATION_MESSAGE);
                const parsed = parseExtraction(text, current.sent, { partial: true });
                const { characters, entries, rejected = [] } = parsed;
                const make = kind => value => ({ kind, value, original: structuredClone(value), selected: false, saved: '', error: '' });
                current.items = [...characters.map(make('character')), ...entries.map(make('entry'))];
                if (rejected.length) current.raw = text;
                const filteredNote = rejected.length ? `（另有 ${rejected.length} 条未通过逐字引文核验已过滤）` : '';
                message = `提取到 ${characters.length} 位角色、${entries.length} 条世界书${filteredNote}，请逐项核对。`;
            }
        } catch (error) {
            if (current !== session) return;
            current.unknown = Boolean(error.unresolved);
            if (text) current.raw = text;
            message = current.unknown ? '结果未确认。请检查状态，会继续查询同一次提取。'
                : current.stopping && error.stopped ? '已停止，没有采用任何结果。' : writingProblem(error).message;
        }
        if (!current.unknown) {
            current.task = null;
            current.stopping = false;
        }
        showItems();
        notice(message);
        update();
    }

    async function start() {
        const reason = busy() ? '请等待当前操作完成。' : blockReason();
        if (reason) throw new Error(reason);
        const { source, instructions, connectionId } = session;
        const content = extractPrompt(source, instructions);
        if (unsaved() && !window.confirm('重新提取将清除尚未导入的候选和修改，确定继续吗？')) return;
        const task = api.createTask(view.draft, { kind: 'extract', sceneId: view.draft.writing.activeSceneId, connectionId, content });
        Object.assign(session, { task, sent: source, items: [], raw: '', stopping: false });
        showItems();
        await follow();
    }

    // 全部校验通过并确认后才开始写入，之后只使用这份冻结内容。
    function importPlan() {
        const characters = chosen('character');
        const entries = chosen('entry');
        const names = new Set();
        const cards = characters.map(item => {
            const card = cardFile(item.value);
            const name = card.data.name.normalize('NFKC').toLowerCase();
            if (names.has(name)) throw new Error(`所选角色「${card.data.name}」重名，请先改名。`);
            names.add(name);
            return { items: [item], label: `角色卡「${card.data.name}」`, save: library => api.importCard(library, card) };
        });
        if (!entries.length) return cards;
        const name = checkBookName(session.bookName);
        const book = worldbookFile(entries.map(item => item.value));
        return [...cards, {
            items: entries, label: `世界书「${name}」（${entries.length} 条）`,
            save: library => api.importBook(library, name, book, ctx.importWorldbookFile),
        }];
    }

    function showLibrary({ characters, worldbooks }) {
        Object.assign(ctx.state, { characters, worldbooks });
        ctx.render();
    }

    async function importSelected() {
        if (busy() || stale()) return;
        const plan = importPlan();
        if (!plan.length || !window.confirm(`将在本地酒馆库新建：\n${plan.map(step => step.label).join('\n')}\n\n不会覆盖同名素材，也不会改动当前作品。确认导入吗？`)) return;
        const current = session;
        const { state } = ctx;
        const account = state.me?.handle;
        const sameAccount = () => !account || account === state.me?.handle;
        current.importing = true;
        update();
        let saved = 0;
        let failed = 0;
        let message = '';
        try {
            notice('正在核对酒馆库…');
            const library = await api.extractLibrary();
            if (current !== session || !sameAccount()) return;
            // 现有世界书导入动作按页面列表查重，先换成刚读取的列表。
            Object.assign(state, { characters: [...library.characters], worldbooks: [...library.worldbooks] });
            for (const { items, label, save } of plan) {
                if (current.stopping) break;
                notice(`正在导入${label}…`);
                let unresolved = false;
                try {
                    const file = await save(library);
                    for (const item of items) Object.assign(item, { saved: file, selected: false, error: '' });
                    saved++;
                } catch (error) {
                    for (const item of items) item.error = writingProblem(error).message;
                    unresolved = error.unresolved;
                    failed++;
                }
                if (!sameAccount()) return;
                // 中途离开作品时停在当前项，仍刷新素材库。
                if (current === session) items.forEach(showItem);
                // 断线时不再逐项等待超时，剩余项目保持勾选。
                if (unresolved) break;
            }
            const rest = plan.length - saved - failed;
            message = [`已完成 ${saved} 项`, failed && `${failed} 项未完成，原因见对应条目`, rest && `${rest} 项尚未开始`].filter(Boolean).join('，')
                + (failed || rest ? '。再次导入只处理仍勾选的项目。' : '。');
            try {
                const latest = await api.extractLibrary();
                if (!sameAccount()) return;
                showLibrary(latest);
            } catch {
                message += '素材列表刷新失败，请用页面顶部的刷新重试。';
            }
        } catch (error) {
            message = writingProblem(error).message;
        } finally {
            current.importing = current.stopping = false;
            if (current === session) {
                notice(message);
                update();
            }
        }
    }

    function exportFile(data, name) {
        downloadFile(JSON.stringify(data, null, 2), `${name}.json`, 'application/json');
    }

    async function perform(action, target) {
        const item = session.items[target?.closest('[data-extract-item]')?.dataset.extractItem];
        if (action === 'stop') {
            if (session.stopping || !session.task && !session.importing) return;
            session.stopping = true;
            session.task?.stop();
            if (session.unknown) return follow();
            notice(session.importing ? '将在当前项目完成后停止…' : '正在停止…');
            return refresh();
        }
        if (action === 'retry') return session.unknown ? follow() : undefined;
        if (action === 'start') return start();
        if (busy()) return;
        if (action === 'file') return field('file').click();
        if (action === 'import') return importSelected();
        if (action === 'bind') return addSources({ characterIds: savedFiles('character'), worldbookIds: savedFiles('entry') });
        if (action === 'restore') {
            session.source = field('source').value = session.sent;
        } else if (action === 'all' || action === 'none') {
            for (const entry of session.items) entry.selected = action === 'all' && !entry.saved;
            showItems();
        } else if (action === 'discard') {
            if (unsaved() && !window.confirm('清除全部提取结果和修改？已导入酒馆库的素材不受影响。')) return;
            Object.assign(session, { items: [], raw: '' });
            showItems();
            notice('');
        } else if (action === 'revert' && item && !item.saved) {
            Object.assign(item, { value: structuredClone(item.original), error: '' });
            showItem(item);
        } else if (action === 'export-card' && item) {
            if (stale()) throw new Error('原作已修改，请先恢复或重新提取。');
            const card = cardFile(item.value);
            exportFile(card, card.data.name);
        } else if (action === 'export-book' && !stale() && chosen('entry').length) {
            exportFile(worldbookFile(chosen('entry').map(entry => entry.value)), checkBookName(session.bookName));
        }
        update();
    }

    async function handleAction(action, target) {
        const current = session;
        try {
            await perform(action, target);
        } catch (error) {
            if (current === session) notice(writingProblem(error).message);
        }
    }

    function handleInput(target) {
        const { extractField: key } = target.dataset;
        if (busy() || ['selected', 'file', 'connection'].includes(key)) return;
        const index = target.closest('[data-extract-item]')?.dataset.extractItem;
        if (index === undefined) {
            session[key === 'book' ? 'bookName' : key] = target.value;
            return refresh();
        }
        const item = session.items[index];
        if (item.saved) return;
        item.value[key] = key === 'keys' ? target.value.split('\n').map(text => text.trim()).filter(Boolean) : target.value;
        validate(item);
        if (key === 'name' || key === 'title') find(`[data-extract-name="${index}"]`).textContent = target.value || '未命名';
        find(`[data-extract-note="${index}"]`).textContent = item.error;
    }

    async function loadFile(input) {
        const file = input.files[0];
        input.value = '';
        if (!file || busy()) return;
        const current = session;
        current.loading = true;
        refresh();
        let message;
        try {
            const text = await readSourceFile(file);
            if (current !== session) return;
            if (!current.source.trim() || window.confirm('用文件内容替换当前原作文本？')) {
                current.source = field('source').value = text;
                message = '已加载到本页，尚未发送。';
            }
        } catch (error) {
            message = error.message;
        }
        current.loading = false;
        if (current !== session) return;
        if (message) notice(message);
        refresh();
    }

    function handleChange(target) {
        const { extractField: key } = target.dataset;
        if (key === 'file') return loadFile(target);
        if (busy()) return;
        if (key === 'connection') session.connectionId = target.value;
        else if (key === 'selected') {
            const item = session.items[target.closest('[data-extract-item]').dataset.extractItem];
            item.selected = target.checked && !item.saved;
        } else return;
        refresh();
    }

    return {
        reset, render, refresh, showConnections, handleAction, handleInput, handleChange,
        /** 模型任务未结束，含结果未确认。 */
        get active() { return Boolean(session.task); },
        /** 正在等待模型，此时服务器不接受保存。 */
        get generating() { return Boolean(session.task && !session.unknown); },
        get importing() { return session.importing; },
        get pending() { return Boolean(session.task || session.importing || unsaved()); },
    };
}
