import { searchProviders, sourceUrl } from '../actions/writing.js';
import { disclosureWarning, factLimit, groupFacts, progressEntries, sceneLabel, sceneSource } from '../actions/writing-ledger.js';
import { privateHints } from '../actions/writing-questions.js';
import {
    renderAccessFilter, renderAliases, renderAudience, renderFacts, renderOriginals, renderProgress, renderResults, renderStartScenes,
} from '../components/writing-research.js';
import { createHints } from './writing-hints.js';
import { createQuestions } from './writing-questions.js';

const fullMessage = `条目已达 ${factLimit} 条，请整理后再添加。`;

// 编辑中的单条资料先留在表单里。加入作品后才和正文共用保存、冲突保护和审修过期检查。
export function createResearch({ find, api, view, changed, pendingChanged, locked = () => '' }) {
    const part = name => find(`[data-research="${name}"]`);
    const field = name => find(`[data-research-field="${name}"]`);
    const button = action => find(`[data-research-action="${action}"]`);
    const dialog = () => find('.writing-key-dialog');
    let work;
    let editing = '';
    let pending = false;
    let results = [];
    let loading = false;
    let undo = null;
    const hints = createHints({ find, view, listed: id => questions.listed(id) });
    const questions = createQuestions({ find, api, view, locked, pendingChanged, fillQuery, record: recordQuestion, ignore: hints.ignore });
    const facts = () => work.writing.research?.facts || [];
    const newId = () => globalThis.crypto?.randomUUID?.() || `fact-${Date.now().toString(36)}-${facts().length}`;

    function ensureResearch() {
        return work.writing.research ??= { facts: [], aliases: [], strict: true, publicBrief: '' };
    }

    function setPending(value) {
        if (pending === value) return;
        pending = value;
        if (value) part('heading').textContent += ' · 尚未提交';
        pendingChanged();
    }

    function reset() {
        if (work) field('secret').value = '';
        work = null;
        results = [];
        editing = '';
        loading = false;
        undo = null;
        hints.reset();
        questions.setWork(null);
        setPending(false);
    }

    function showMode() {
        const data = work.writing.research;
        field('strict').checked = data?.strict ?? false;
        part('mode').textContent = !data ? '当前沿用普通视角。首次记录自动开启严格视角。'
            : data.strict ? '严格视角已开启。正文和导演指令仍会传给角色模型。'
                : '严格视角已关闭。角色可能看到作品标题、简述和世界书。';
    }

    function showFacts() {
        const actors = work.characters || [];
        const filter = readFilter();
        const shown = groupFacts(work.writing, filter, actors).reduce((sum, item) => sum + item.facts.length, 0);
        const total = facts().length;
        part('count').textContent = `考据条目 · ${shown === total ? total : `${shown} / ${total}`}`;
        part('facts').innerHTML = renderFacts(work.writing, actors, false, filter);
        const entries = progressEntries(work.writing, filter);
        part('progress-count').textContent = `场景进展汇总 · ${entries.length}`;
        part('progress').innerHTML = renderProgress(entries, actors);
        button('undo').hidden = !undoable();
    }

    function readFilter() {
        return Object.fromEntries(['query', 'category', 'state', 'access', 'group'].map(name => [name, field(`filter-${name}`).value]));
    }

    function showAccessFilter() {
        const select = field('filter-access');
        const { value } = select;
        select.innerHTML = renderAccessFilter(work.characters || []);
        select.value = value;
    }

    // 只撤销最近一次条目改动。之后条目另有变化时不再提供，避免覆盖新内容。
    function undoable() {
        return Boolean(undo?.after) && undo.after === JSON.stringify(facts());
    }

    function remember() {
        undo = { before: structuredClone(work.writing.research), after: '' };
    }

    function restore() {
        const { research } = work.writing;
        const { before } = undo;
        // 首条记录会自动开启严格视角，撤销它时一并还原。
        if (!before && research.strict && !research.aliases.length && !research.publicBrief) delete work.writing.research;
        else research.facts = before?.facts || [];
        undo = null;
        edit();
        updated('已撤销上次条目改动，请保存作品。');
    }

    function showScene() {
        if (!work || find('#writing-panel-research').hidden) return;
        const { scenes, activeSceneId } = work.writing;
        const index = scenes.findIndex(scene => scene.id === activeSceneId);
        part('scene').textContent = `当前场景：${sceneLabel(scenes[index], index)}`;
        const start = field('fromSceneId');
        const previous = start.value;
        start.innerHTML = renderStartScenes(work.writing);
        start.value = previous;
        showFacts();
        questions.status();
    }

    function showChoices() {
        field('overrides').closest('label').hidden = field('kind').value !== 'adaptation';
        part('actors').hidden = field('visibility').value !== 'selected';
    }

    function showActors(selected = []) {
        // 无法读取人物时保留已有的授权，不能因重试或编辑文字而扩大可见范围。
        const actors = [...(work.characters || [])];
        for (const id of selected) {
            if (!actors.some(item => item.id === id)) actors.push({ id, name: `未匹配角色 · ${id}` });
        }
        part('actors').innerHTML = renderAudience(actors, selected);
    }

    function selectedActors() {
        return Array.from(part('actors').querySelectorAll('input:checked'), input => input.value);
    }

    async function loadCharacters() {
        if (loading) return;
        const target = work;
        loading = true;
        button('retry').hidden = true;
        part('aliases').textContent = '正在读取角色…';
        try {
            const cached = target.characters;
            const actors = cached || await api.characters(target.id);
            if (target !== work) return;
            target.characters = actors;
            part('aliases').innerHTML = renderAliases(actors, work.writing.research?.aliases || []);
            showActors(selectedActors());
            showAccessFilter();
            if (!cached) showFacts();
        } catch {
            if (target !== work) return;
            part('aliases').textContent = '暂时无法读取角色。';
            button('retry').hidden = false;
        } finally {
            if (target === work) loading = false;
        }
    }

    function refresh() {
        if (!work) return;
        showMode();
        field('brief').value = work.writing.research?.publicBrief || '';
        showOriginals(field('overrides').value);
        showScene();
        void loadCharacters();
    }

    function open() {
        if (!work) {
            work = view.draft;
            const secret = field('secret');
            dialog().addEventListener('close', () => { secret.value = ''; });
            showAccessFilter();
            questions.setWork(work);
            refresh();
            showChoices();
        } else {
            showScene();
            questions.showConnections();
        }
    }

    function showOriginals(selected) {
        field('overrides').innerHTML = renderOriginals(facts(), editing);
        field('overrides').value = selected;
    }

    function edit(item = {}, adapt = false) {
        setPending(false);
        editing = adapt ? '' : item.id || '';
        part('heading').textContent = adapt ? '另存为改编 · 保留原作' : editing ? '编辑条目' : '新增条目';
        button('apply').textContent = editing ? '更新条目' : '加入条目';
        part('error').textContent = '';
        field('kind').value = adapt ? 'adaptation' : item.kind || 'pending';
        showOriginals(adapt ? item.id : item.overrides || '');
        for (const name of ['category', 'text', 'source', 'quote', 'url', 'fromSceneId']) field(name).value = item[name] || '';
        const date = item.at && !adapt ? new Date(item.at) : null;
        field('at').value = date ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, -1) : '';
        field('visibility').value = item.visibleTo === null ? 'public' : item.visibleTo?.length ? 'selected' : 'author';
        showActors(item.visibleTo || []);
        showChoices();
        part('editor').open = Boolean(item.id);
        if (item.id) {
            field('text').focus();
            field('text').select();
        }
    }

    function updated(message) {
        if (undo) undo.after = JSON.stringify(facts());
        changed();
        showMode();
        showFacts();
        part('status').textContent = message;
    }

    function unlink(item, remove) {
        const linked = facts().filter(fact => fact.overrides === item.id);
        const hint = linked.length ? `将解除 ${linked.length} 条改编的关联，改编内容仍保留。` : '';
        if ((remove || hint) && !window.confirm(`${hint}确定${remove ? '删除' : '变更'}这条记录吗？`)) return false;
        remember();
        for (const fact of linked) fact.overrides = '';
        return true;
    }

    function apply() {
        const value = name => field(name).value.trim();
        const kind = value('kind');
        const text = value('text');
        const url = value('url');
        const at = value('at') ? new Date(value('at')) : new Date();
        const visibleTo = value('visibility') === 'public' ? null : value('visibility') === 'selected' ? selectedActors() : [];
        const error = part('error');
        if (!editing && facts().length >= factLimit) error.textContent = fullMessage;
        else if (text.length > 8000) error.textContent = '事实或疑点最多 8000 字，请精简。';
        else if (!text) error.textContent = '请填写事实或疑点。';
        else if (url && !sourceUrl(url)) error.textContent = '请使用不含账号密码的 HTTP 或 HTTPS 链接。';
        else if (!Number.isFinite(at.getTime()) || field('at').validity.badInput || at.getUTCFullYear() > 9999) error.textContent = '请填写有效的录入时间。';
        else if (value('visibility') === 'selected' && !visibleTo.length) error.textContent = '请勾选至少一名知情角色。';
        else error.textContent = '';
        if (error.textContent) return;
        const original = facts().find(item => item.id === editing);
        const category = value('category');
        const warning = disclosureWarning({ kind, category, visibleTo }, original);
        if (warning && !window.confirm(warning)) return;
        if (original?.kind === 'canon' && kind !== 'canon') {
            if (!unlink(original, false)) return;
        } else remember();
        const fact = {
            id: editing || newId(), kind, text, source: value('source'), quote: value('quote'), url,
            at: at.toISOString(), fromSceneId: field('fromSceneId').value, visibleTo,
            overrides: kind === 'adaptation' ? field('overrides').value : '',
            ...(category ? { category } : {}),
        };
        if (original) {
            Object.assign(original, fact);
            if (!category) delete original.category;
        } else ensureResearch().facts.push(fact);
        edit();
        const hidden = !groupFacts(work.writing, readFilter(), work.characters || []).some(item => item.facts.some(({ id }) => id === fact.id));
        updated((original ? '条目已更新。' : '条目已加入作品。') + (hidden ? '当前筛选未显示它。' : ''));
    }

    function recordQuestion(value) {
        if (facts().length >= factLimit) return fullMessage;
        const { category, ...rest } = value;
        remember();
        ensureResearch().facts.push({
            id: newId(), kind: 'pending', url: '', at: new Date().toISOString(), visibleTo: [], overrides: '', ...rest,
            ...(category ? { category } : {}),
        });
        updated('已记录为待确认，核实后可编辑知情范围。');
        return '';
    }

    // 只填入，不搜索。是否发送始终由作者点「搜索」决定。
    function fillQuery(question) {
        const input = field('query');
        if (input.disabled) return false;
        input.value = question;
        clearResults();
        input.closest('details').open = true;
        input.focus();
        return true;
    }

    function clearResults() {
        results = [];
        part('results').replaceChildren();
        part('search-status').textContent = '';
    }

    function locate(id) {
        if (id === work.writing.activeSceneId) return find('[data-writing-field="text"]').focus();
        // 复用目录按钮，切换时的占用检查和提示保持一致。
        Array.from(find('[data-writing-scenes]').children).find(item => item.dataset.writingScene === id)?.click();
    }

    function collect(key) {
        const entry = progressEntries(work.writing).find(item => item.key === key);
        if (!entry || entry.stale) return showFacts();
        edit({
            text: entry.text, category: entry.category, visibleTo: entry.visibleTo, fromSceneId: entry.sceneId,
            source: `${sceneSource(entry.scene)} · ${entry.label}`,
        });
        setPending(true);
        part('editor').open = true;
        field('text').focus();
    }

    function handleInput(target) {
        const { researchField: name, researchAlias: actorId } = target.dataset;
        if (name?.startsWith('ask-')) return questions.handleInput(name.slice(4), target);
        if (name?.startsWith('filter-')) return showFacts();
        if (actorId) {
            const aliases = ensureResearch().aliases;
            const item = aliases.find(alias => alias.actorId === actorId);
            const label = target.value.trim();
            if (item && !label) aliases.splice(aliases.indexOf(item), 1);
            else if (item) item.label = label;
            else if (label) aliases.push({ actorId, label });
        } else if (name === 'brief' || name === 'strict') {
            const data = ensureResearch();
            if (name === 'brief') data.publicBrief = target.value;
            else data.strict = target.checked;
        } else if (name === 'provider' || name === 'query') {
            clearResults();
            return;
        } else if (name !== 'secret') {
            // 改成秘密时先收回公开范围，需要公开时由作者重新选择并确认。
            if (name === 'category' && target.value === 'secret' && field('visibility').value === 'public') field('visibility').value = 'author';
            showChoices();
            setPending(true);
            return;
        } else return;
        showMode();
        changed();
    }

    async function request(action) {
        const target = work;
        const provider = field('provider').value;
        const status = part('search-status');
        const writingKey = action === 'write';
        const input = field(writingKey ? 'secret' : 'query');
        const value = input.value.trim();
        if (!value) {
            if (writingKey) input.placeholder = '请填写搜索密钥';
            else status.textContent = '请先输入可公开的问题。';
            input.focus();
            return;
        }
        if (writingKey) {
            input.value = '';
            dialog().close();
        } else {
            const hints = privateHints(value, target);
            if (hints.length && !window.confirm(`问题含有${hints.join('、')}，将发送给 ${searchProviders.get(provider)}。确定公开搜索吗？`)) {
                status.textContent = '尚未搜索，可先改写问题。';
                return;
            }
            clearResults();
        }
        const controls = [button('key'), button('search'), field('provider'), field('query')];
        for (const control of controls) control.disabled = true;
        status.textContent = writingKey ? '正在保存密钥…' : '正在搜索…';
        try {
            if (writingKey) {
                await api.writeSearchKey(provider, value);
                if (target === work) status.textContent = `已激活当前账号的 ${searchProviders.get(provider)} 搜索密钥。`;
            } else {
                const items = await api.searchResearch(provider, value);
                if (target !== work) return;
                results = items;
                part('results').innerHTML = renderResults(items);
                status.textContent = items.length ? '摘录未经核实。日期为检索时间，记录后仍需确认。' : '未找到可核实的结果，可手填待确认条目。';
            }
        } catch (error) {
            if (target !== work) return;
            status.textContent = writingKey ? '未确认密钥是否保存，请先核对当前账号设置。'
                : error.status === 400 ? `未找到 ${searchProviders.get(provider)} 密钥，请点「配置搜索密钥」或手填条目。`
                    : '搜索失败，请检查网络与账号密钥，或手填待确认条目。';
        } finally {
            if (target === work) for (const control of controls) control.disabled = false;
        }
    }

    function canDiscard() {
        return !pending || window.confirm('当前条目尚未加入或更新，确定放弃表单中的修改吗？');
    }

    // 未打开过考据页时也能显示提示和切换。
    function status() {
        questions.status();
        hints.status();
    }

    function showHints() {
        const found = hints.questions();
        if (!found.items.length) return hints.status();
        find('[data-writing-tab="research"]').click();
        open();
        questions.showHints(found);
    }

    function handleAction(action, target) {
        if (action === 'hint-view') return showHints();
        if (action === 'hint-ignore') return hints.ignoreAll();
        const id = target.dataset.researchId;
        if (action.startsWith('ask-')) return questions.handleAction(action.slice(4), id);
        const item = facts().find(fact => fact.id === id);
        if (action === 'retry') return loadCharacters();
        if (action === 'locate') return locate(id);
        if (action === 'filter-reset') {
            for (const name of ['query', 'category', 'state', 'access']) field(`filter-${name}`).value = '';
            showFacts();
        } else if (action === 'undo' || action === 'collect') {
            if (action === 'undo' && !undoable()) return showFacts();
            if (!canDiscard()) return;
            if (action === 'undo') restore();
            else collect(id);
        } else if (action === 'key') {
            field('secret').value = '';
            part('key-title').textContent = `${searchProviders.get(field('provider').value)} 搜索密钥`;
            dialog().showModal();
        } else if (action === 'close') {
            field('secret').value = '';
            dialog().close();
        } else if (action === 'search' || action === 'write') {
            return request(action);
        } else if (action === 'record' && results[id]) {
            if (facts().length >= factLimit) {
                part('search-status').textContent = fullMessage;
                return;
            }
            const result = results[id];
            remember();
            ensureResearch().facts.push({
                ...result, id: newId(),
                kind: 'pending', text: result.quote || result.source, visibleTo: [], fromSceneId: '', overrides: '',
            });
            target.disabled = true;
            target.textContent = '已记为待确认';
            updated('已记录为待确认，核实后可编辑知情范围。');
        } else if (action === 'cancel') {
            edit();
        } else if (action === 'apply') {
            apply();
        } else if (item) {
            if (!canDiscard()) return;
            if (action === 'delete') {
                if (!unlink(item, true)) return;
                facts().splice(facts().indexOf(item), 1);
                edit();
                updated('条目已删除。');
            } else if (action === 'confirm' && item.kind === 'pending') {
                const warning = disclosureWarning({ ...item, kind: 'canon' }, item);
                if (warning && !window.confirm(warning)) return;
                remember();
                item.kind = 'canon';
                edit();
                updated('已确认为原作，知情范围不变。');
            } else edit(item, action === 'adapt');
        }
    }

    return {
        open, reset, refresh, showScene, handleInput, handleAction,
        status, showConnections: questions.showConnections,
        /** 供审稿等面板带入问题。只填入搜索框，正在搜索时返回 false。 */
        ask(question) {
            open();
            return fillQuery(question);
        },
        /** 模型任务未结束，含结果未确认。 */
        get active() { return questions.active; },
        /** 正在等待模型，此时服务器不接受保存。 */
        get generating() { return questions.generating; },
        get pending() { return pending || questions.pending; },
    };
}
