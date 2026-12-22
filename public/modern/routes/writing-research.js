import { searchProviders, sourceUrl } from '../actions/writing.js';
import {
    renderAliases, renderAudience, renderFacts, renderOriginals, renderResults, renderStartScenes, sceneLabel,
} from '../components/writing-research.js';

// 编辑中的单条资料先留在表单里。加入作品后才和正文共用保存、冲突保护和审修过期检查。
export function createResearch({ find, api, view, changed, pendingChanged }) {
    const part = name => find(`[data-research="${name}"]`);
    const field = name => find(`[data-research-field="${name}"]`);
    const button = action => find(`[data-research-action="${action}"]`);
    const dialog = () => find('.writing-key-dialog');
    let work;
    let editing = '';
    let pending = false;
    let results = [];
    let loading = false;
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
        part('count').textContent = `考据条目 · ${facts().length}`;
        part('facts').innerHTML = renderFacts(work.writing, work.characters || []);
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
            refresh();
            showChoices();
        } else {
            showScene();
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
        for (const name of ['text', 'source', 'quote', 'url', 'fromSceneId']) field(name).value = item[name] || '';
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
        changed();
        showMode();
        showFacts();
        part('status').textContent = message;
    }

    function unlink(item, remove) {
        const linked = facts().filter(fact => fact.overrides === item.id);
        const hint = linked.length ? `将解除 ${linked.length} 条改编的关联，改编内容仍保留。` : '';
        if ((remove || hint) && !window.confirm(`${hint}确定${remove ? '删除' : '变更'}这条记录吗？`)) return false;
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
        if (!editing && facts().length >= 512) error.textContent = '条目已达 512 条，请整理后再添加。';
        else if (!text) error.textContent = '请填写事实或疑点。';
        else if (url && !sourceUrl(url)) error.textContent = '请使用不含账号密码的 HTTP 或 HTTPS 链接。';
        else if (!Number.isFinite(at.getTime()) || field('at').validity.badInput || at.getUTCFullYear() > 9999) error.textContent = '请填写有效的录入时间。';
        else if (value('visibility') === 'selected' && !visibleTo.length) error.textContent = '请勾选至少一名知情角色。';
        else error.textContent = '';
        if (error.textContent) return;
        const original = facts().find(item => item.id === editing);
        if (original?.kind === 'canon' && kind !== 'canon' && !unlink(original, false)) return;
        const fact = {
            id: editing || newId(), kind, text, source: value('source'), quote: value('quote'), url,
            at: at.toISOString(), fromSceneId: field('fromSceneId').value, visibleTo,
            overrides: kind === 'adaptation' ? field('overrides').value : '',
        };
        if (original) Object.assign(original, fact);
        else ensureResearch().facts.push(fact);
        edit();
        updated(original ? '条目已更新。' : '条目已加入作品。');
    }

    function handleInput(target) {
        const { researchField: name, researchAlias: actorId } = target.dataset;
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
            results = [];
            part('results').replaceChildren();
            part('search-status').textContent = '';
            return;
        } else if (name !== 'secret') {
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
            results = [];
            part('results').replaceChildren();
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

    function handleAction(action, target) {
        const id = target.dataset.researchId;
        const item = facts().find(fact => fact.id === id);
        if (action === 'retry') return loadCharacters();
        if (action === 'key') {
            field('secret').value = '';
            part('key-title').textContent = `${searchProviders.get(field('provider').value)} 搜索密钥`;
            dialog().showModal();
        } else if (action === 'close') {
            field('secret').value = '';
            dialog().close();
        } else if (action === 'search' || action === 'write') {
            return request(action);
        } else if (action === 'record' && results[id]) {
            if (facts().length >= 512) {
                part('search-status').textContent = '条目已达 512 条，请整理后再添加。';
                return;
            }
            const result = results[id];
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
            if (pending && !window.confirm('当前条目尚未加入或更新，确定放弃表单中的修改吗？')) return;
            if (action === 'delete') {
                if (!unlink(item, true)) return;
                facts().splice(facts().indexOf(item), 1);
                edit();
                updated('条目已删除。');
            } else if (action === 'confirm' && item.kind === 'pending') {
                item.kind = 'canon';
                edit();
                updated('已确认为原作，知情范围不变。');
            } else edit(item, action === 'adapt');
        }
    }

    return { open, reset, refresh, showScene, handleInput, handleAction, get pending() { return pending; } };
}
