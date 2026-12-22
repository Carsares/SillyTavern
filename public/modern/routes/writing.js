import { newScene, newWork, writingProblem } from '../actions/writing.js';
import { checkSceneSize, keepLegacyExtensions } from '../actions/writing-timeline.js';
import { recordVersion } from '../actions/writing-versions.js';
import { renderConflict, renderConnections, renderEditor, renderNewWork, renderScenes, renderWorks, renderWritingList } from '../components/writing.js';
import { renderPreview } from '../components/writing-sources.js';
import { escapeHtml, formatNumber } from '../core/utils.js';
import { createDirector } from './writing-director.js';
import { createResearch } from './writing-research.js';
import { createReview } from './writing-review.js';
import { createSourcePicker } from './writing-sources.js';
import { createTimeline } from './writing-timeline.js';
import { createWorkflow } from './writing-workflow.js';
import { createTransfer } from './writing-transfer.js';

const progress = {
    import: '正在导入作品…',
    open: '正在打开作品…',
    preview: '正在预检素材…',
    create: '正在创建作品…',
    save: '正在保存…',
    compare: '正在读取服务器版本…',
};
const tabs = ['sources', 'director', 'review', 'workflow', 'research', 'timeline'];

export function createWritingRoute(ctx) {
    let session;
    let account;

    function workspace(ownerDocument) {
        const handle = ctx.state.me?.handle ?? ctx.state.me;
        if (!session || account !== handle) {
            session?.dispose();
            account = handle;
            session = createWorkspace(ctx, ownerDocument);
        }
        return session;
    }

    function render(content, banner) {
        if (!ctx.state.loaded) return;
        workspace(content.ownerDocument).mount(content, banner);
    }

    return {
        render,
        startFromChat: text => workspace(document).startFromChat(text),
        handleClick: event => session?.handleClick(event) ?? false,
        handleChange: event => session?.handleChange(event) ?? false,
        handleInput: event => session?.handleInput(event) ?? false,
        handleKeydown: event => session?.handleKeydown(event) ?? false,
    };
}

function createWorkspace(ctx, ownerDocument) {
    const { state, writing: api } = ctx;
    const root = ownerDocument.createElement('div');
    root.className = 'writing-workspace';
    root.innerHTML = '<div data-writing-banner></div><div data-writing-page></div>';
    const find = selector => root.querySelector(selector);
    const field = name => find(`[data-writing-field="${name}"]`);
    const button = action => find(`[data-writing-action="${action}"]`);
    const page = find('[data-writing-page]');
    const picker = createSourcePicker({ state, find, changed });
    const scenePositions = new WeakMap();
    const view = {
        draft: null, works: [], connections: [], busy: '', dirty: false,
        error: '', preview: null, conflict: false, remote: null,
    };
    const research = createResearch({ find, api, view, changed, pendingChanged: guardUnload });
    const timeline = createTimeline({
        find, api, view, changed, refresh: () => director.refresh(),
        locked: () => workflow.active || director.active || review.active,
        canSwitch() {
            if (taskBlocks('切换分支', 'active')) return false;
            return !(timeline.pending || director.pending || review.pending || research.pending)
                || window.confirm('切换将清除未确认的记忆、考据表单和临时生成结果，确定继续吗？');
        },
        switchWork(work) {
            showWork(work);
            showTab('timeline');
            changed();
        },
    });
    // 导演、审稿、摘要共用一个调用名额。director.refresh() 带动审稿一起更新。
    const director = createDirector({
        find, api, view, adopt: adoptText,
        locked: () => workflow.active ? '请先处理当前流程。' : timeline.active ? '摘要还在生成，请先停止或等待完成。' : review.active ? '审稿还在进行，请等待完成或先停止。' : '',
        pendingChanged: () => { guardUnload(); review.refresh(); workflow.status(); },
    });
    const review = createReview({
        find, api, view, replaceText, changed,
        locked: () => workflow.active ? '请先处理当前流程。' : timeline.active ? '摘要还在生成，请先停止或等待完成。' : director.active ? '导演还在推进场景，请等待完成或先停止。' : '',
        stateChanged: () => director.refresh(),
    });
    const workflow = createWorkflow({
        api, view, find, changed,
        refresh: () => director.refresh(),
        locked: () => timeline.pending || director.pending || review.pending,
        adopt(value, updates) {
            replaceText(value, '流程采纳前', updates);
            timeline.showClock();
        },
    });
    const transfer = createTransfer({ ctx, view, find, showWork, workflow });
    let unloadGuarded = false;
    let activeScene;
    let edits = 0;
    let listRequest;
    let connectionLoading = false;
    let connectionError = '';
    let previousBanner;
    let characters;
    let books;
    let settings;

    function mount(content, banner) {
        const entering = root.parentNode !== content;
        if (entering) content.replaceChildren(root);
        if (banner !== previousBanner) {
            find('[data-writing-banner]').innerHTML = banner;
            previousBanner = banner;
        }
        const refreshed = characters !== state.characters || books !== state.worldbooks || settings !== state.settingsBundle;
        characters = state.characters;
        books = state.worldbooks;
        settings = state.settingsBundle;
        if (!page.firstChild) showList();
        else if (refreshed || entering) {
            if (view.draft) {
                if (refreshed) {
                    picker.update(view.draft);
                    if (!view.draft.id) edits++;
                    view.preview = null;
                    updateFeedback();
                }
                void loadConnections();
            } else {
                void loadWorks();
            }
        }
    }

    function beforeUnload(event) {
        event.preventDefault();
        event.returnValue = true;
    }

    // 未保存的修改、未处理的生成和审修结果共用一个离开提示。
    function guardUnload() {
        const needed = workflow.active || view.dirty || timeline.pending || director.pending || review.pending || research.pending;
        if (unloadGuarded === needed) return;
        unloadGuarded = needed;
        if (needed) window.addEventListener('beforeunload', beforeUnload);
        else window.removeEventListener('beforeunload', beforeUnload);
    }

    function setDirty(value) {
        view.dirty = value;
        guardUnload();
    }

    function updateFeedback() {
        const area = find('[data-writing-feedback]');
        const { busy, draft, error, conflict, remote, preview, dirty } = view;
        const pending = busy && busy !== 'save' ? progress[busy] : '';
        const message = pending || (!draft && listRequest ? '正在读取作品列表…' : '');
        area.innerHTML = message ? `<p class="writing-muted">${message}</p>`
            : error ? `<div class="writing-error" role="alert">${escapeHtml(error)}${conflict ? renderConflict(remote) : ''}</div>`
                : preview ? renderPreview(preview) : '';

        if (draft?.id) {
            const status = find('[data-writing-status]');
            status.textContent = busy === 'save' ? progress.save : dirty ? '有未保存的修改' : `已保存 · v${draft.contentRevision}`;
            status.classList.toggle('is-dirty', dirty);
            button('save').disabled = Boolean(busy || conflict || !dirty);
        } else if (draft) {
            button('preview').disabled = Boolean(busy);
            button('create').disabled = Boolean(busy);
            find('.writing-setup').disabled = busy === 'create';
        } else {
            button('refresh').disabled = Boolean(busy || listRequest);
            button('new').disabled = Boolean(busy);
        }
        if (draft) button('back').disabled = Boolean(busy);
        timeline.status();
        director.refresh();
    }

    // 演绎和审稿以已保存的场景为准。等待模型时服务器不接受保存，整轮结束前也不切换场景。
    function taskBlocks(action, status = 'generating') {
        const running = workflow.active ? ['流程还有任务或候选待处理', '流程'] : timeline.active ? ['摘要还在生成', '分支'] : director[status] ? ['导演还在推进这个场景', '导演'] : review[status] ? ['审稿还在进行', '审稿'] : null;
        if (!running) return false;
        ctx.showToast(running[0], `请等待完成，或在「${running[1]}」中停止后再${action}。`);
        return true;
    }

    // 整段替换正文前先留版，原文随时可以还原。
    function replaceText(value, label, updates = {}) {
        const text = field('text');
        const { scrollTop } = text;
        const next = { ...activeScene, ...updates };
        recordVersion(next, label);
        next.text = value;
        const { writing } = view.draft;
        // 重写前面的场景只推进本场时钟，保留后续场景已经采纳的时钟。
        const clock = updates.worldInfo && !writing.scenes.slice(writing.scenes.indexOf(activeScene) + 1).some(scene => scene.worldInfo)
            ? updates.worldInfo : undefined;
        checkSceneSize(writing, activeScene, next, clock);
        Object.assign(activeScene, next);
        if (clock) writing.worldInfo = structuredClone(clock);
        text.value = value;
        showLength();
        review.showVersions();
        changed();
        text.focus({ preventScroll: true });
        text.setSelectionRange(0, 0);
        text.scrollTop = scrollTop;
    }

    function adoptText(value, updates) {
        replaceText(value, '导演采纳前', updates);
        timeline.showClock();
        const text = field('text');
        text.setSelectionRange(value.length, value.length);
        text.scrollTop = text.scrollHeight;
    }

    function showLength() {
        find('[data-writing-length]').textContent = `${formatNumber(activeScene.text.length)} 字符`;
    }

    function showTab(name) {
        for (const id of tabs) {
            const tab = find(`[data-writing-tab="${id}"]`);
            const selected = id === name;
            tab.setAttribute('aria-selected', String(selected));
            tab.classList.toggle('active', selected);
            tab.tabIndex = selected ? 0 : -1;
            find(`#writing-panel-${id}`).hidden = !selected;
        }
        if (name === 'workflow') workflow.status();
        if (name === 'director') director.open();
        if (name === 'research') research.open();
        if (name === 'timeline') void timeline.open();
    }

    function changed() {
        edits++;
        const refresh = !view.dirty || view.preview || (view.error && !view.conflict);
        setDirty(true);
        view.preview = null;
        if (!view.conflict) view.error = '';
        if (refresh) updateFeedback();
        else {
            timeline.status();
            director.refresh();
        }
    }

    function showWorks() {
        const query = find('[data-writing-search="works"]').value;
        find('[data-writing-total]').textContent = `${view.works.length} 部`;
        find('[data-writing-works]').innerHTML = view.works.length || !view.error ? renderWorks(view.works, query) : '';
    }

    async function loadWorks() {
        if (listRequest || view.draft) return;
        const request = api.works();
        listRequest = request;
        view.error = '';
        updateFeedback();
        try {
            const works = await request;
            if (request === listRequest) view.works = works;
        } catch (error) {
            if (request === listRequest) view.error = writingProblem(error).message;
        } finally {
            if (request === listRequest) {
                listRequest = null;
                showWorks();
                updateFeedback();
            }
        }
    }

    function showList() {
        transfer.reset();
        workflow.dispose();
        timeline.reset();
        research.reset();
        setDirty(false);
        activeScene = null;
        review.setWork(null);
        director.setWork(null);
        picker.update(null);
        Object.assign(view, { draft: null, error: '', conflict: false, remote: null, preview: null });
        page.innerHTML = renderWritingList(ctx);
        if (view.works.length) showWorks();
        void loadWorks();
    }

    function showConnectionNote() {
        const { connectionId, useWorkspaceConnection } = view.draft;
        const connection = view.connections.find(item => item.id === connectionId);
        const missing = connectionId && !connection;
        if (view.draft.id) {
            const name = connection?.name?.trim();
            const safe = name && !name.includes(connectionId) && !/[:/\\@]|(?:api[-_ ]?key|token|bearer|sk-)/i.test(name);
            const label = !connectionId ? '仅手写' : connectionLoading ? '读取中…'
                : connectionError ? '读取失败' : missing ? '连接不可用'
                    : safe ? Array.from(name).slice(0, 18).join('') : '已选连接';
            find('[data-writing-default]').textContent = `作品默认 · ${label}`;
        }
        const note = useWorkspaceConnection ? '将使用酒馆已保存的模型配置，请先预检确认兼容性。'
            : connectionId ? '保存作品不会发起模型调用。' : '无需模型即可编辑和保存。';
        const info = connectionLoading ? '正在读取 Agent 连接…' : connectionError || (missing ? '当前连接不在可用列表中，请重新选择。' : '');
        find('[data-writing-connection-note]').textContent = note + info;
        button('connections').hidden = connectionLoading || !info;
    }

    function showConnections() {
        field('connection').innerHTML = renderConnections(view, ctx);
        showConnectionNote();
        timeline.showConnections();
        director.showConnections();
        review.showConnections();
        workflow.showConnections();
    }

    async function loadConnections() {
        if (connectionLoading) return showConnections();
        connectionLoading = true;
        showConnections();
        try {
            view.connections = await api.connections();
            connectionError = '';
        } catch (error) {
            connectionError = `读取 Agent 连接失败。${writingProblem(error).message}`;
        } finally {
            connectionLoading = false;
            if (view.draft) showConnections();
        }
    }

    function showScene(selectedButton = null) {
        const { writing } = view.draft;
        activeScene = writing.scenes.find(scene => scene.id === writing.activeSceneId);
        field('sceneTitle').value = activeScene.title;
        const text = field('text');
        text.value = activeScene.text;
        if (!view.draft.id) return;
        if (selectedButton) {
            find('[data-writing-scene][aria-current="true"]').setAttribute('aria-current', 'false');
            selectedButton.setAttribute('aria-current', 'true');
        } else {
            find('[data-writing-scenes]').innerHTML = renderScenes(writing);
        }
        const position = scenePositions.get(activeScene);
        if (position) text.setSelectionRange(position.start, position.end);
        text.scrollTop = position?.top || 0;
        timeline.showScene(activeScene);
        showLength();
    }

    function startFromChat(text) {
        if (view.draft || view.busy || transfer.pending || unloadGuarded) {
            ctx.showToast('创作工作台正在使用中', '请切回「创作」，处理任务或导入，保存作品并返回作品列表后再试。');
            return false;
        }
        const work = newWork();
        work.writing.kind = 'continuation';
        work.writing.scenes[0].text = text;
        showWork(work);
        field('text').closest('details').open = true;
        setDirty(true);
        return true;
    }

    function showWork(work, notices = []) {
        transfer.reset();
        workflow.dispose();
        timeline.reset();
        research.reset();
        setDirty(false);
        // 只有沿用酒馆模型时，创建作品才会同时生成新的 Agent 连接。
        const reuseConnections = view.busy === 'create' && !view.draft.useWorkspaceConnection;
        // 离开列表后，旧请求不能再覆盖新建作品后读取的列表。
        listRequest = null;
        Object.assign(view, { draft: work, error: '', conflict: false, remote: null, preview: null });
        page.innerHTML = work.id ? renderEditor(work, notices) : renderNewWork(work, ctx);
        field('brief').value = work.writing.brief;
        showScene();
        review.setWork(work);
        director.setWork(work);
        workflow.render();
        picker.update(work);
        if (reuseConnections) showConnections();
        else void loadConnections();
        updateFeedback();
        if (root.isConnected && state.route === 'writing') {
            (work.id ? field('text') : field('title')).focus({ preventScroll: true });
            root.scrollIntoView?.({ block: 'start' });
        }
    }

    async function run(action, task) {
        if (view.busy) return;
        const submitted = edits;
        view.busy = action;
        view.error = '';
        view.preview = null;
        updateFeedback();
        try {
            await task(submitted);
        } catch (error) {
            if (action === 'preview' && edits !== submitted) return;
            const problem = writingProblem(error);
            view.error = problem.message;
            if (action === 'save' && problem.conflict) view.conflict = true;
            if (['import', 'create', 'save'].includes(action) && (!error.status || error.status >= 500 || error.status === 408)) {
                view.error += ' 写入结果未确认，请先核对服务器上的作品，避免重复提交。';
            }
        } finally {
            view.busy = '';
            updateFeedback();
        }
    }

    async function submit(action) {
        if (view.busy || view.conflict || taskBlocks('保存')) return;
        const { draft } = view;
        if (!draft.title.trim() || draft.title.length > 256) {
            const hint = find('#writing-title-error');
            hint.hidden = false;
            view.error = hint.textContent;
            field('title').setAttribute('aria-invalid', 'true');
            field('title').closest('details')?.setAttribute('open', '');
            field('title').focus();
            updateFeedback();
            return;
        }
        // 发送时冻结一份，保存期间继续编辑的内容仍留在原控件和草稿内。
        const sent = structuredClone(draft);
        await run(action, async submitted => {
            if (action === 'preview') {
                const result = await api.preview(sent);
                if (edits === submitted) view.preview = result;
            } else if (action === 'create') {
                const { work, notices } = await api.create(sent);
                showWork(work, notices);
            } else {
                const saved = await api.save(sent);
                draft.contentRevision = saved.contentRevision;
                draft.baseline = saved.baseline;
                draft.savedConnectionId = saved.connectionId;
                if (edits === submitted) setDirty(false);
            }
        });
    }

    function chooseScene(selectedButton = null) {
        const { writing } = view.draft;
        const id = selectedButton?.dataset.writingScene;
        if (id === writing.activeSceneId || taskBlocks('切换场景', 'active')) return;
        const text = field('text');
        if (timeline.pending && !window.confirm('切换场景将放弃尚未确认的记忆，确定继续吗？')) return;
        scenePositions.set(activeScene, { start: text.selectionStart, end: text.selectionEnd, top: text.scrollTop });
        if (!id) {
            const scene = newScene(writing.scenes.length + 1);
            writing.scenes.push(scene);
            writing.activeSceneId = scene.id;
        } else {
            writing.activeSceneId = id;
        }
        showScene(selectedButton);
        research.showScene();
        review.showVersions();
        changed();
        find('[data-writing-scene][aria-current="true"]').scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        if (!id) field('sceneTitle').select();
        else field('text').focus({ preventScroll: true });
    }

    function keepLocal() {
        const { remote, draft } = view;
        // 仅在用户看过差异并明确选择本地稿后更新基准。保存仍需匹配这个版本。
        draft.contentRevision = remote.contentRevision;
        draft.baseline = remote.baseline;
        keepLegacyExtensions(draft.writing, remote.writing);
        research.refresh();
        if (draft.savedConnectionId === draft.connectionId) draft.connectionId = remote.connectionId;
        draft.savedConnectionId = remote.connectionId;
        Object.assign(view, { conflict: false, remote: null, error: '' });
        picker.update(draft);
        review.showSettings();
        showConnections();
        updateFeedback();
    }

    async function handleClick(event) {
        const target = event.target.closest('button');
        if (!target || !root.contains(target)) return false;
        const { writingAction: action, writingOpen, writingScene, writingMore, writingRemove, writingTab, directorAction, reviewAction } = target.dataset;
        if (target.hasAttribute('data-writing-source-link')) {
            state.query = '';
            return false; // 交给 Modern 现有的资源跳转处理器。
        }
        if (target.dataset.transfer) {
            await transfer.handle(target, run);
        } else if (target.dataset.flow === 'save') {
            if (view.dirty) await submit('save');
        } else if (target.dataset.flow) {
            await workflow.handle(target);
        } else if (target.dataset.timelineAction) {
            await timeline.handleAction(target.dataset.timelineAction);
        } else if (target.dataset.researchAction) {
            await research.handleAction(target.dataset.researchAction, target);
        } else if (directorAction) {
            await director.handleAction(directorAction);
        } else if (reviewAction) {
            await review.handleAction(reviewAction, target);
        } else if (writingTab) {
            showTab(writingTab);
        } else if (writingOpen) {
            await run('open', async () => showWork(await api.open(writingOpen)));
        } else if (writingScene) {
            chooseScene(target);
        } else if (writingMore) {
            picker.showOptions(writingMore, true);
        } else if (writingRemove) {
            picker.remove(writingRemove, target.dataset.writingSourceId);
        } else if (action === 'add-scene') {
            chooseScene();
        } else if (action === 'connections') {
            await loadConnections();
        } else if (action === 'new') {
            showWork(newWork());
        } else if (action === 'refresh') {
            await loadWorks();
        } else if (action === 'back') {
            if (taskBlocks('离开')) return;
            const losing = [
                timeline.pending && '未确认的记忆',
                view.dirty && '未保存的内容', research.pending && '未提交的考据条目',
                director.pending && '未采纳的生成结果', review.pending && '未处理的审稿结果',
            ].filter(Boolean).join('和');
            if (losing && !window.confirm(`作品还有${losing}，确定放弃并返回列表吗？`)) return;
            showList();
            root.scrollIntoView?.({ block: 'start' });
        } else if (action === 'compare') {
            await run('compare', async () => {
                view.remote = await api.open(view.draft.id);
                view.error = '请对照服务器版本，选择要保留的内容。';
            });
        } else if (action === 'use-remote') {
            if (taskBlocks('载入服务器版本')) return;
            if (window.confirm('载入服务器版本将替换本页所有未保存的修改，确定继续吗？')) showWork(view.remote);
        } else if (action === 'keep-local') {
            keepLocal();
        } else if (['create', 'preview', 'save'].includes(action)) {
            await submit(action);
        } else {
            return false;
        }
    }

    function handleInput({ target }) {
        const { writingSearch, writingField: name } = target.dataset;
        if (target.dataset.flowField) return workflow.edit(target);
        if (target.dataset.progressField || target.dataset.timelineField) return timeline.handleInput(target);
        if (writingSearch === 'works') return showWorks();
        if (writingSearch) return picker.showOptions(writingSearch);
        if (target.dataset.reviewField === 'instructions') return review.handleField(target);
        if (target.dataset.researchField || target.dataset.researchAlias) return research.handleInput(target);
        if (!name || !view.draft) return false;
        const { draft } = view;
        const value = target.value;
        if (name === 'title') {
            draft.title = value;
            if (target.hasAttribute('aria-invalid')) {
                target.removeAttribute('aria-invalid');
                find('#writing-title-error').hidden = true;
            }
            if (draft.id) find('[data-writing-heading]').textContent = value || '未命名作品';
        } else if (name === 'brief') {
            draft.writing.brief = value;
        } else if (name === 'sceneTitle') {
            activeScene.title = value;
            research.showScene();
            if (draft.id) find('[data-writing-scene][aria-current="true"] strong').textContent = value || '未命名场景';
        } else if (name === 'text') {
            activeScene.text = value;
            if (draft.id) showLength();
        } else {
            return false;
        }
        changed();
    }

    function handleChange({ target }) {
        if (target.dataset.writingFile) return transfer.readFile(target);
        const { writingField, writingSource, directorField, directorCast, reviewField } = target.dataset;
        if (!view.draft) return false;
        if (target.dataset.flowField) return workflow.edit(target);
        if (reviewField) return review.handleField(target);
        if (directorField || directorCast !== undefined) return director.handleChange(target);
        if (writingSource) return picker.select(writingSource, target.value, target.checked);
        if (writingField === 'connection') {
            view.draft.useWorkspaceConnection = target.value === 'workspace';
            view.draft.connectionId = target.value.startsWith('agent:') ? target.value.slice(6) : '';
            showConnectionNote();
            timeline.showConnections();
            director.showConnections();
            review.showConnections();
        } else if (writingField === 'useWritingTiming') {
            view.draft.useWritingTiming = target.checked;
        } else if (writingField === 'kind') {
            view.draft.writing.kind = target.value;
            if (view.draft.id) workflow.plan();
        } else {
            return false;
        }
        changed();
    }

    function handleKeydown(event) {
        const tab = event.target.dataset?.writingTab;
        if (tab && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
            event.preventDefault();
            const step = event.key === 'ArrowRight' ? 1 : -1;
            const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
            showTab(next);
            find(`[data-writing-tab="${next}"]`).focus();
            return;
        }
        if (!view.draft?.id || event.isComposing || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return false;
        event.preventDefault();
        if (!button('save').disabled) void submit('save');
    }

    function dispose() {
        transfer.reset();
        workflow.dispose();
        timeline.reset();
        research.reset();
        review.dispose();
        director.dispose();
        setDirty(false);
    }

    return { mount, startFromChat, handleClick, handleInput, handleChange, handleKeydown, dispose };
}
