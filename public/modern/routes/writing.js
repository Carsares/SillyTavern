import { writingProgress } from './writing-progress.js';
import { applyTierPreset, buildTierPresetPatch, WRITING_TIER_LABELS } from '../../shared/conversation/writing-tiers.js';
import { newScene, newWork, writingProblem } from '../actions/writing.js';
import { latestEffectiveProgress } from '../actions/writing-chapter.js';
import { checkSceneSize, keepLegacyExtensions } from '../actions/writing-timeline.js';
import { recordVersion } from '../actions/writing-versions.js';
import { renderConflict, renderConnections, renderEditor, renderNewWork, renderScenes, renderWorks, renderWritingList, syncWritingSizeWarning } from '../components/writing.js';
import { renderPreview } from '../components/writing-sources.js';
import { escapeHtml, formatNumber } from '../core/utils.js';
import { createContextHistory } from './writing-context.js';
import { createBridge } from './writing-bridge.js';
import { createDeslopController } from './writing-deslop.js';
import { createDirector } from './writing-director.js';
import { createExtract } from './writing-extract.js';
import { createMatrix } from './writing-matrix.js';
import { createRebind } from './writing-rebind.js';
import { createResearch } from './writing-research.js';
import { createReview } from './writing-review.js';
import { createSourcePicker } from './writing-sources.js';
import { createStarterCard } from './writing-starter.js';
import { createTasteController } from './writing-taste.js';
import { createTimeline } from './writing-timeline.js';
import { createWorkflow } from './writing-workflow.js';
import { createTransfer } from './writing-transfer.js';
import { createBridgeStarterController, createPostCreateQuirkController, createVoiceController } from './writing-voice.js';

const progress = {
    import: '正在导入作品…',
    open: '正在打开作品…',
    preview: '正在预检素材…',
    create: '正在创建作品…',
    save: '正在保存…',
    compare: '正在读取服务器版本…',
};
const tabs = ['sources', 'director', 'review', 'workflow', 'research', 'timeline'];

// execCommand 不会像键盘输入那样滚动到光标。文中插入时按相同的软换行宽度量到光标为止。
function revealInsertion(editor) {
    const end = editor.selectionEnd;
    if (end === editor.textLength) {
        editor.scrollTop = editor.scrollHeight;
        return;
    }
    const measure = editor.cloneNode(false);
    measure.removeAttribute('data-writing-field');
    measure.style.cssText = 'position:absolute; visibility:hidden; height:0';
    measure.style.width = getComputedStyle(editor).width;
    measure.value = editor.value.slice(0, end);
    editor.after(measure);
    const height = measure.scrollHeight;
    measure.remove();
    editor.scrollTop = height - editor.clientHeight;
}

// Chromium 的 insertText 会逐段排版、派发 input。剪贴板的 insertFromPaste 已经整批处理。
function insertManuscript(event) {
    const { currentTarget: editor, data, inputType } = event;
    if (inputType !== 'insertText' || !event.isTrusted || event.isComposing || !event.cancelable || event.defaultPrevented) return;
    const minBreaks = 64;
    if (!data || data.length < minBreaks || data.split('\n', minBreaks + 1).length <= minBreaks || data.includes('\0')) return;
    const doc = editor.ownerDocument;
    if (doc.activeElement !== editor || editor.readOnly || editor.matches(':disabled') || !navigator.userAgent.includes('Chrome/')) return;

    // 用一次原生编辑保留撤销栈和选区。正文只传转义后的纯文本，末尾空行需占位才能在重做后继续输入。
    const text = data.replace(/\r\n?/g, '\n');
    const fragment = escapeHtml(text) + (text.endsWith('\n') ? '<br>' : '');
    try {
        if (!doc.execCommand?.('insertHTML', false, fragment)) return;
    } catch {
        // 浏览器禁用该命令时保留默认输入。
        return;
    }
    event.preventDefault();
    revealInsertion(editor);
}

export function createWritingRoute(ctx) {
    let session;
    let account;

    function workspace(ownerDocument) {
        // 账号信息可能首次读取失败、刷新后才取到。只有确认换了账号才丢弃未保存的内容。
        const handle = ctx.state.me?.handle;
        if (!session || account && handle && account !== handle) {
            session?.dispose();
            session = createWorkspace(ctx, ownerDocument);
        }
        account = handle || account;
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
    const { state } = ctx;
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
    const monitor = writingProgress({ find, view, api: ctx.writing });
    const api = { ...ctx.writing, createTask: monitor.createTask };
    let tierUndo;
    // 考据、提取和导演状态变化都从 director.refresh() 出发，各工具的按钮和离开提示一起更新。
    const research = createResearch({
        find, api, view, changed, pendingChanged: () => director.refresh(), locked: () => taskReason('research'),
    });
    const timeline = createTimeline({
        find, api, view, changed, refresh: () => director.refresh(),
        locked: () => Boolean(taskReason('timeline')),
        canSwitch() {
            if (taskBlocks('切换分支', 'active')) return false;
            if (voice.hasInvalidInput() || taste.hasInvalidInput()) {
                ctx.showToast?.('请先修正超长或非法输入', taskReason(''));
                return false;
            }
            return !(timeline.pending || director.pending || review.pending || research.pending || rebind.pending || matrix.pending || starterCard.pending)
                || window.confirm('切换将清除未确认的记忆、考据表单与建议、素材调整和临时生成结果，确定继续吗？');
        },
        switchWork(work) {
            research.refresh();
            showWork(work);
            showTab('timeline');
            changed();
        },
    });
    const director = createDirector({
        find, api, view, adopt: adoptText, replaceText, locked: () => taskReason('director'),
        pendingChanged() {
            guardUnload();
            review.refresh();
            starterCard.refresh();
            workflow.status();
            research.status();
            extract.refresh();
            matrix.refresh();
            deslop.refresh();
        },
    });
    const review = createReview({
        find, api, view, replaceText, changed, locked: () => taskReason('review'),
        stateChanged: () => director.refresh(),
    });
    const workflow = createWorkflow({
        api, view, find, changed,
        refresh: () => director.refresh(),
        locked: () => taskReason('workflow') || (timeline.pending || director.pending || review.pending ? '请先处理导演、审稿或摘要结果。' : ''),
        adopt(value, updates) {
            replaceText(value, '流程采纳前', updates);
            timeline.showClock();
        },
    });
    const extract = createExtract({
        ctx: { ...ctx, writing: api }, view, find, pendingChanged: () => director.refresh(), locked: () => taskReason('extract'),
        addSources(ids) {
            const added = rebind.add(ids);
            ctx.showToast(added ? `已带入 ${added} 项素材` : '素材已在清单中', '作品尚未改动，请预览差异后再确认。');
        },
    });
    const contexts = createContextHistory({ find, api, view });
    const matrix = createMatrix({
        find, api, view,
        locked: () => taskReason('matrix'),
        getEdits: () => edits,
        carryToResearch,
        carryToReview,
        stateChanged: () => director.refresh(),
    });
    const rebind = createRebind({
        state, find, api, view, run, pendingChanged: guardUnload,
        blocked: () => view.conflict ? '请先处理版本冲突。'
            : view.busy ? '请等待当前操作完成。'
                : taskReason('') || (extract.importing ? '素材正在导入，请稍候。'
                    : timeline.pending || director.pending || review.pending || research.pending || matrix.pending || starterCard.pending ? '请先确认或放弃未处理的结果和表单。'
                        : view.dirty ? '有未保存的修改，请先保存作品。' : ''),
        showWork: adoptBinding,
    });
    const activePicker = () => view.draft?.id ? rebind.picker : picker;
    const transfer = createTransfer({ ctx, view, find, showWork, workflow });
    const bridge = createBridge({
        ctx,
        find,
        view,
        startDraft: startDraftFromBridge,
        pendingChanged: guardUnload,
    });
    const voice = createVoiceController({
        find,
        view,
        api,
        changed,
        refresh: () => {
            deslop.refresh();
            starterCard.refresh();
            updateFeedback();
        },
    });
    const taste = createTasteController({
        find,
        view,
        changed,
        refresh: () => {
            review.refresh();
            updateFeedback();
        },
    });
    const starterCard = createStarterCard({
        find,
        api,
        view,
        replaceText,
        changed,
        locked: () => taskReason('starterCard'),
        directorBusy: () => director.active,
        voiceHasInvalidInput: () => voice.hasInvalidInput(),
        onVoiceUpdated: () => {
            voice.refresh();
            deslop.refresh();
        },
        stateChanged: () => director.refresh(),
    });
    const starter = createBridgeStarterController({
        find,
        view,
        apiFetch: ctx.apiFetch || api.apiFetch,
        applyToNewWork,
    });
    const postQuirk = createPostCreateQuirkController({
        find,
        view,
        api,
        getEdits: () => edits,
        getGeneration: () => workspaceGeneration,
        locked: () => taskReason('') || (view.busy || view.conflict ? '请等待保存完成并处理版本冲突。' : ''),
        onSaved: () => {
            setDirty(view.dirty);
            voice.refresh();
            deslop.refresh();
            updateFeedback();
        },
    });
    const deslop = createDeslopController({
        find,
        view,
        locked: () => director.pending ? '导演区已有未处理的候选结果，请先采纳或放弃后再带入新的选区重写。' : taskReason(''),
        addAllowLiteral: literal => voice.addAllowLiteral(literal),
        switchSceneForRewrite,
        prepareRewrite,
    });
    let unloadGuarded = false;
    let activeScene;
    let edits = 0;
    let workspaceGeneration = 0;
    let listRequest;
    let connectionLoading = false;
    let connectionError = '';
    let manuscriptHeight = 0;
    const editorSize = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
        for (const { target } of entries) {
            if (target === find('.writing-editor-head')) {
                const head = target.getBoundingClientRect();
                const actions = target.querySelector('.row-actions').getBoundingClientRect();
                // 矮屏单栏在两行间隙的中点吸顶，标题和连接换行时也能完整滚出。
                const gap = parseFloat(getComputedStyle(target).rowGap);
                page.style.setProperty('--writing-head-height', `${Math.ceil(head.height)}px`);
                page.style.setProperty('--writing-actions-offset', `${Math.ceil(head.top - actions.top + gap / 2)}px`);
            } else if (target === field('text')) {
                const previous = manuscriptHeight;
                manuscriptHeight = target.clientHeight;
                if (previous > manuscriptHeight && window.matchMedia(shortScreen).matches) {
                    keepCaretVisible(target, previous);
                }
            }
        }
    }) : null;
    // 与 writing.css 的矮屏布局使用同一条件。
    const shortScreen = '(max-height: 500px)';
    if (editorSize) window.addEventListener('resize', revealManuscript);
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
                    rebind.refreshSources();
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
        rebind.status();
        showCandidate();
        const needed = workflow.active || view.dirty || timeline.pending || director.pending || review.pending || research.pending || rebind.pending || extract.pending || matrix.pending || bridge.pending || starterCard.pending;
        if (unloadGuarded === needed) return;
        unloadGuarded = needed;
        if (needed) window.addEventListener('beforeunload', beforeUnload);
        else window.removeEventListener('beforeunload', beforeUnload);
    }

    function clearCarryBanners() {
        for (const selector of ['[data-writing-carry-research]', '[data-writing-carry-review]']) {
            const banner = find(selector);
            if (banner) {
                banner.innerHTML = '';
                banner.hidden = true;
            }
        }
    }

    function showCarryBanner(selector, heading, payload = {}) {
        const banner = find(selector);
        if (!banner) return;
        const sceneTitle = typeof payload.sceneTitle === 'string' ? payload.sceneTitle.trim() : '';
        const quote = typeof payload.quote === 'string' ? payload.quote.trim() : '';
        const evidence = typeof payload.evidence === 'string' ? payload.evidence.trim() : '';
        banner.innerHTML = `
            <div class="writing-carry-head">
                <strong>${escapeHtml(heading)}${sceneTitle ? ` · ${escapeHtml(sceneTitle)}` : ''}</strong>
                <button type="button" class="secondary-button compact-button" data-writing-action="close-carry">关闭参考</button>
            </div>
            ${quote ? `<blockquote>${escapeHtml(quote)}</blockquote>` : ''}
            ${evidence ? `<p>${escapeHtml(evidence)}</p>` : ''}`;
        banner.hidden = false;
    }

    function carryToResearch(payload) {
        showCarryBanner('[data-writing-carry-research]', '跨场参考（仅只读，未填入表单）', payload);
        showTab('research');
    }

    function carryToReview(payload) {
        showCarryBanner('[data-writing-carry-review]', '跨场参考（仅只读，未改动稿件）', payload);
        showTab('review');
    }

    // 保存状态只针对正文。候选尚未采纳时在旁边单独标明，内容不变时不写入。
    function showCandidate() {
        const badge = find('[data-writing-candidate]');
        if (!badge) return;
        const places = [director.candidate && '导演', review.candidate && '审稿', workflow.candidate && '流程'].filter(Boolean);
        const text = places.length ? `候选未入稿 · ${places.join('、')}` : '';
        if (badge.textContent === text) return;
        badge.textContent = text;
        badge.hidden = !text;
    }

    // 仅跟随缩小前可见的光标，保留手动滚动到别处的阅读位置和选区。
    function keepCaretVisible(text, previousHeight) {
        const end = text.selectionEnd;
        if (text !== ownerDocument.activeElement || text.selectionStart !== end) return;
        if (end === text.textLength) {
            // 末尾是换行时，折叠的 Range 可能返回上一行的位置。
            const style = getComputedStyle(text);
            const inset = parseFloat(style.paddingBottom) + (parseFloat(style.lineHeight) - parseFloat(style.fontSize)) / 2;
            const bottom = text.scrollHeight - text.scrollTop - inset;
            if (bottom > text.clientHeight && bottom <= previousHeight) text.scrollTop = text.scrollHeight;
            return;
        }
        const caret = text.createValueRange?.(end, end);
        if (!caret) return;
        const bottom = caret.getBoundingClientRect().bottom - text.getBoundingClientRect().top;
        if (bottom > text.clientHeight && bottom <= previousHeight + 1) {
            text.scrollTop += Math.ceil(bottom - text.clientHeight);
        }
    }

    // 矮屏上正文可能只露出一条边。已经完整可见时页面不动。
    function revealManuscript() {
        if (state.route !== 'writing' || !view.draft?.id || !window.matchMedia(shortScreen).matches) return;
        const text = field('text');
        if (text === ownerDocument.activeElement) text.closest('.writing-manuscript').scrollIntoView({ block: 'nearest', behavior: 'instant' });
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
            : error ? `<div class="writing-error" role="alert">${escapeHtml(error)}${conflict ? renderConflict(remote, remote && remote.binding !== draft.binding) : ''}</div>`
                : preview ? renderPreview(preview) : '';

        if (draft?.id) {
            const status = find('[data-writing-status]');
            status.textContent = busy === 'save' ? progress.save : dirty ? '有未保存的修改' : `已保存 · v${draft.contentRevision}`;
            status.classList.toggle('is-dirty', dirty);
            button('save').disabled = Boolean(busy || conflict || !dirty);
            syncWritingSizeWarning(find('[data-writing-size-warning]'), draft.writing);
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

    // 服务器上每个作品同时只有一个模型任务。这里列出占用者、停止位置和其他工具的提示。
    function tasks() {
        return [
            { name: 'workflow', tool: workflow, title: '流程还有任务或候选待处理', place: '流程', reason: '请先处理当前流程。' },
            { name: 'timeline', tool: timeline, title: '摘要还在生成', place: '分支', reason: '摘要还在生成，请先停止或等待完成。' },
            { name: 'director', tool: director, title: '导演还在推进这个场景', place: '导演', reason: '导演还在推进场景，请等待完成或先停止。' },
            { name: 'review', tool: review, title: '审稿还在进行', place: '审稿', reason: '审稿还在进行，请等待完成或先停止。' },
            { name: 'research', tool: research, title: '考据建议还在生成', place: '考据', reason: '考据建议还在生成，请先停止或等待完成。' },
            { name: 'extract', tool: extract, title: '素材提取还未结束', place: '资料 → 素材工坊', reason: '素材提取还未结束，请先在「资料 → 素材工坊」中停止或等待完成。' },
            { name: 'matrix', tool: matrix, title: '跨场体检还在进行', place: '资料 → 知情矩阵与跨场体检', reason: '跨场体检还在进行，请等待完成或先停止。' },
            { name: 'starterCard', tool: starterCard, title: '起稿卡还在生成', place: '导演', reason: '起稿卡还在生成，请等待完成或先停止。' },
        ];
    }

    /** @param {string} self @returns {string} 其他工具占用时的原因 */
    function taskReason(self) {
        if (voice.hasInvalidInput()) return '请先修正文风参考样段或角色语癖中的超长内容或非法字符，再保存或生成。';
        if (taste.hasInvalidInput()) return '请先修正个人口味标尺中的超长内容或非法字符，再保存或生成。';
        if (postQuirk.busy) return '正在写入角色语癖，请稍候。';
        return tasks().find(({ name, tool }) => name !== self && tool.active)?.reason || '';
    }

    // 演绎和审稿以已保存的场景为准。等待模型时服务器不接受保存，整轮结束前也不切换场景。
    function taskBlocks(action, status = 'generating') {
        // 流程和摘要不区分等待中与结果未确认，一律按占用处理。
        const running = tasks().find(({ tool }) => tool[status] ?? tool.active);
        if (!running) return false;
        ctx.showToast(running.title, `请等待完成，或在「${running.place}」中停止后再${action}。`);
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
        if (root.isConnected && state.route === 'writing') {
            text.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        }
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

    function changed(routing = false) {
        view.routingOnly = routing === true && (!view.dirty || view.routingOnly);
        edits++;
        const refresh = !view.dirty || view.preview || (view.error && !view.conflict);
        setDirty(true);
        view.preview = null;
        if (!view.conflict) view.error = '';
        if (refresh) updateFeedback();
        else { timeline.status(); director.refresh(); if (view.draft?.id) syncWritingSizeWarning(find('[data-writing-size-warning]'), view.draft.writing, { defer: true }); }
    }

    function showWorks() {
        const query = find('[data-writing-search="works"]').value;
        find('[data-writing-total]').textContent = `${view.works.length} 部`;
        find('[data-writing-works]').innerHTML = view.works.length || !view.error ? renderWorks(view.works, query) : '';
    }

    async function loadWorks() {
        if (listRequest || view.draft) return;
        const generation = workspaceGeneration;
        const request = api.works();
        listRequest = request;
        view.error = '';
        updateFeedback();
        try {
            const works = await request;
            if (request === listRequest && generation === workspaceGeneration) view.works = works;
        } catch (error) {
            if (request === listRequest && generation === workspaceGeneration) view.error = writingProblem(error).message;
        } finally {
            if (request === listRequest) {
                listRequest = null;
                if (generation === workspaceGeneration) {
                    showWorks();
                    updateFeedback();
                }
            }
        }
    }

    function showList() {
        workspaceGeneration += 1;
        transfer.reset();
        bridge.reset();
        voice.reset();
        taste.reset();
        starter.reset();
        starterCard.dispose();
        postQuirk.reset();
        deslop.reset();
        workflow.dispose();
        timeline.reset();
        research.reset();
        rebind.reset();
        contexts.reset();
        monitor.reset();
        matrix.reset();
        clearCarryBanners();
        tierUndo = null;
        extract.reset();
        setDirty(false);
        activeScene = null;
        review.setWork(null);
        director.setWork(null);
        picker.update(null);
        Object.assign(view, { draft: null, error: '', conflict: false, remote: null, preview: null });
        editorSize?.disconnect();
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

    function showTiers() {
        const { tiers } = view.draft.writing;
        const options = (selected, label) => {
            const choices = [['', label], ...view.connections.map(item => [item.id, item.name])];
            if (selected && !view.connections.some(item => item.id === selected)) choices.push([selected, '连接不可用']);
            return choices.map(([id, name]) => '<option value="' + escapeHtml(id) + '"' + (id === selected ? ' selected' : '') + '>' + escapeHtml(name) + '</option>').join('');
        };
        field('assistant').innerHTML = options(tiers?.assistantConnectionId, '沿用主力连接');
        find('[data-tier-overrides]').innerHTML = Object.entries(WRITING_TIER_LABELS).map(([kind, label]) =>
            '<label class="field-label">' + label + '<select class="select-input" data-tier-kind="' + kind + '">' +
            options(tiers?.overrides[kind], '按档位选择') + '</select></label>').join('');
        button('tier-undo').hidden = !tierUndo;
    }

    function preset(action) {
        const { writing, connectionId } = view.draft;
        const note = find('[data-tier-changes]');
        if (action === 'tier-undo') {
            tierUndo?.();
            tierUndo = null;
            note.textContent = '已撤销本次套用。';
        } else {
            const patch = buildTierPresetPatch({ writing, primaryId: connectionId, assistantId: writing.tiers?.assistantConnectionId });
            if (!patch.changes.length) {
                note.textContent = '没有可补充的空项。' + (tierUndo ? note.textContent.replace(/^没有可补充的空项。/, '') : '');
                return;
            }
            const result = applyTierPreset(writing, patch);
            tierUndo = result.undo;
            note.textContent = '已固定连接，保存后生效。' + result.changes.join('、');
        }
        showConnections();
        changed(true);
    }

    function showConnections() {
        if (view.draft.id) showTiers();
        field('connection').innerHTML = renderConnections(view, ctx);
        showConnectionNote();
        timeline.showConnections();
        director.showConnections();
        starterCard.showConnections();
        review.showConnections();
        workflow.showConnections();
        research.showConnections();
        extract.showConnections();
        matrix.showConnections();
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
        const chapterInput = field('chapterTitle');
        if (chapterInput) chapterInput.value = activeScene.chapterTitle || '';
        const text = field('text');
        text.value = activeScene.text;
        if (!view.draft.id) return;
        find('[data-writing-budget]').hidden = find('[data-writing-fragment]').hidden = true;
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
        matrix.refresh();
        starterCard.refresh();
    }

    // 换绑成功后换成服务器上的新版本，留在原来的编辑位置。
    function adoptBinding(work, notices) {
        if (view.dirty) {
            view.conflict = true;
            view.error = '素材已调整，但本页在提交期间有新的修改，没有自动载入。';
            return;
        }
        const { selectionStart: start, selectionEnd: end, scrollTop: top } = field('text');
        scenePositions.set(work.writing.scenes.find(scene => scene.id === work.writing.activeSceneId), { start, end, top });
        showWork(work, notices);
        ctx.showToast('素材已调整', '角色和世界书已更新，正文与分支保持不变。');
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

    function startDraftFromBridge(draft) {
        if (view.busy) {
            ctx.showToast?.('请稍候', '当前作品操作正在进行，完成后再新建作品。');
            return false;
        }
        if (view.draft?.id) {
            if (taskBlocks('新建作品')) return false;
            const losing = [
                timeline.pending && '未确认的记忆',
                view.dirty && '未保存的内容', research.pending && '未处理的考据内容',
                rebind.pending && '未确认的素材调整', director.pending && '未采纳的生成结果', review.pending && '未处理的审稿结果',
                extract.pending && '未处理的提取素材', matrix.pending && '未完成的跨场体检', starterCard.pending && '未处理的起稿卡',
            ].filter(Boolean).join('、');
            if (losing && !window.confirm(`当前作品还有${losing}，确定放弃并新建作品吗？`)) return false;
        }
        const work = newWork();
        work.title = typeof draft?.title === 'string' ? draft.title : '';
        work.writing.sources = {
            characterIds: Array.isArray(draft?.characterIds) ? [...draft.characterIds] : [],
            worldbookIds: Array.isArray(draft?.worldbookIds) ? [...draft.worldbookIds] : [],
        };
        work.useWritingTiming = Boolean(draft?.useWritingTiming);
        work.useWritingWorldInfo = Boolean(draft?.useWritingWorldInfo);
        work.basicCharactersOnly = Boolean(draft?.basicCharactersOnly);
        if (draft?.characterIds?.length === 1) {
            work.starterCharacterFilename = draft.characterIds[0];
        }
        showWork(work);
        return true;
    }

    function applyToNewWork({ title, brief, text } = {}) {
        if (!view.draft || view.draft.id) return;
        if (typeof title === 'string') {
            view.draft.title = title;
            const titleEl = field('title');
            if (titleEl) titleEl.value = title;
        }
        if (typeof brief === 'string') {
            view.draft.writing.brief = brief;
            const briefEl = field('brief');
            if (briefEl) briefEl.value = brief;
        }
        if (typeof text === 'string') {
            view.draft.writing.scenes[0].text = text;
            const textEl = field('text');
            if (textEl) {
                textEl.value = text;
                if (text.trim()) {
                    const details = textEl.closest?.('details');
                    if (details) details.open = true;
                }
            }
        }
        changed();
    }

    async function switchSceneForRewrite(sceneId) {
        const failed = { ok: false };
        if (taskBlocks('切换场景', 'active')) return failed;
        if (timeline.pending && !window.confirm('切换场景将放弃尚未确认的记忆，确定继续吗？')) return failed;
        const draft = view.draft;
        if (view.dirty || view.conflict || view.busy || taskReason('') || director.pending
            || !draft?.writing.scenes.some(scene => scene.id === sceneId)) return failed;
        const { writing } = draft;
        const previous = writing.activeSceneId;
        const display = id => {
            writing.activeSceneId = id;
            showScene();
            research.showScene();
            review.showVersions();
            director.refresh();
            find('[data-writing-scene][aria-current="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        };
        const text = field('text');
        scenePositions.set(activeScene, { start: text.selectionStart, end: text.selectionEnd, top: text.scrollTop });
        let result = failed;
        await run('save', async (submitted, generation) => {
            try {
                display(sceneId);
                const saved = await api.save(structuredClone(draft));
                if (generation !== workspaceGeneration) return;
                draft.contentRevision = saved.contentRevision;
                draft.baseline = saved.baseline;
                draft.savedConnectionId = saved.connectionId;
                if (submitted !== edits) return;
                setDirty(false);
                result = { ok: true, revision: draft.contentRevision };
            } catch (error) {
                if (generation === workspaceGeneration) display(previous);
                throw error;
            }
        });
        return result;
    }

    function prepareRewrite(spec) {
        showTab('director');
        director.prepareTargetedRewrite(spec);
    }

    function showWork(work, notices = []) {
        workspaceGeneration += 1;
        transfer.reset();
        bridge.reset();
        voice.reset();
        taste.reset();
        starter.reset();
        starterCard.dispose();
        postQuirk.reset();
        deslop.reset();
        workflow.dispose();
        timeline.reset();
        research.reset();
        rebind.reset();
        contexts.reset();
        monitor.reset();
        matrix.reset();
        clearCarryBanners();
        tierUndo = null;
        // 提取结果与正文版本无关，同一作品重新绘制后继续使用。
        if (view.draft?.id !== work.id) extract.reset();
        setDirty(false);
        // 只有沿用酒馆模型时，创建作品才会同时生成新的 Agent 连接。
        const reuseConnections = view.busy === 'create' && !view.draft.useWorkspaceConnection;
        // 离开列表后，旧请求不能再覆盖新建作品后读取的列表。
        listRequest = null;
        Object.assign(view, { draft: work, error: '', conflict: false, remote: null, preview: null });
        page.innerHTML = work.id ? renderEditor(work, notices) : renderNewWork(work, ctx);
        editorSize?.disconnect();
        if (work.id) {
            editorSize?.observe(find('.writing-editor-head'), { box: 'border-box' });
            manuscriptHeight = 0;
            editorSize?.observe(field('text'));
        }
        field('brief').value = work.writing.brief;
        field('text').addEventListener?.('beforeinput', insertManuscript);
        if (work.id) {
            field('text').addEventListener?.('click', revealManuscript);
            field('text').addEventListener?.('keyup', ({ key }) => key === 'Tab' && revealManuscript());
        }
        showScene();
        if (!work.id) {
            for (const key of ['useWritingTiming', 'useWritingWorldInfo', 'basicCharactersOnly']) {
                const checkbox = field(key);
                if (checkbox) checkbox.checked = Boolean(work[key]);
            }
        }
        review.setWork(work);
        director.setWork(work);
        starterCard.setWork(work);
        workflow.render();
        extract.render();
        matrix.open();
        if (work.id) {
            voice.open();
            taste.open();
            deslop.open();
        } else if (work.starterCharacterFilename) {
            void starter.load(work.starterCharacterFilename);
        }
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
        const generation = workspaceGeneration;
        view.busy = action;
        view.error = '';
        view.preview = null;
        updateFeedback();
        try {
            await task(submitted, generation);
        } catch (error) {
            if (generation !== workspaceGeneration) return;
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
            if (generation === workspaceGeneration && action === 'save' && view.conflict && root.isConnected && state.route === 'writing') {
                find('[data-writing-feedback]').scrollIntoView({ block: 'start', behavior: 'instant' });
                button('compare').scrollIntoView({ block: 'nearest', behavior: 'instant' });
            }
        }
    }

    async function submit(action) {
        if (voice.hasInvalidInput() || taste.hasInvalidInput() || postQuirk.busy) {
            view.error = taskReason('');
            updateFeedback();
            return;
        }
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
        const pendingQuirks = action === 'create' ? starter.getPendingQuirks() : null;
        const importedGreeting = action === 'create' ? starter.getSelectedGreeting() : '';
        const sent = structuredClone(draft);
        delete sent.starterCharacterFilename;
        await run(action, async (submitted, generation) => {
            if (action === 'preview') {
                const result = await api.preview(sent);
                if (generation !== workspaceGeneration || edits !== submitted) return;
                view.preview = result;
            } else if (action === 'create') {
                const { work, notices } = await api.create(sent);
                if (generation !== workspaceGeneration) return;
                showWork(work, notices);
                if (importedGreeting) starterCard.setSessionImportedGreeting(importedGreeting);
                if (pendingQuirks?.selectedSamples?.length) {
                    void postQuirk.prepare({
                        workId: work.id,
                        characterFilename: pendingQuirks.characterFilename,
                        selectedSamples: pendingQuirks.selectedSamples,
                    });
                }
            } else {
                const saved = await api.save(sent);
                if (generation !== workspaceGeneration) return;
                draft.contentRevision = saved.contentRevision;
                draft.baseline = saved.baseline;
                draft.savedConnectionId = saved.connectionId;
                if (edits === submitted) setDirty(false);
                deslop.refresh();
                starterCard.refresh();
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
            const carried = find('[data-writing-field="carryProgress"]')?.checked
                ? latestEffectiveProgress(writing.scenes)
                : null;
            const scene = newScene(writing.scenes.length + 1);
            if (carried) scene.progress = carried;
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
        if (remote.binding !== draft.binding) return;
        // 仅在用户看过差异并明确选择本地稿后更新基准。保存仍需匹配这个版本。
        draft.contentRevision = remote.contentRevision;
        draft.baseline = remote.baseline;
        keepLegacyExtensions(draft.writing, remote.writing);
        research.refresh();
        matrix.refresh();
        voice.refresh();
        taste.refresh();
        deslop.refresh();
        starterCard.refresh();
        if (draft.savedConnectionId === draft.connectionId) draft.connectionId = remote.connectionId;
        draft.savedConnectionId = remote.connectionId;
        Object.assign(view, { conflict: false, remote: null, error: '' });
        picker.update(draft);
        review.showSettings();
        showScene();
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
        if (target.dataset.rebindAction || target.dataset.rebindMove) {
            await rebind.handle(target);
        } else if (target.dataset.contextAction || target.dataset.contextTurn) {
            if (target.dataset.writingAudit !== undefined) showTab('sources');
            await contexts.handle(target);
        } else if (target.dataset.extractAction) {
            await extract.handleAction(target.dataset.extractAction, target);
        } else if (target.dataset.matrixAction) {
            await matrix.handleAction(target.dataset.matrixAction, target);
        } else if (target.dataset.voiceAction || target.dataset.voiceRemoveAllow !== undefined) {
            voice.handleClick(target);
        } else if (target.dataset.tasteAction) {
            taste.handleClick(target);
        } else if (target.dataset.starterCardAction) {
            await starterCard.handleAction(target.dataset.starterCardAction, target);
        } else if (target.dataset.starterAction) {
            starter.handleClick(target);
        } else if (target.dataset.postQuirkAction) {
            await postQuirk.handleClick(target);
        } else if (target.dataset.deslopAction) {
            await deslop.handleAction(target.dataset.deslopAction, target);
        } else if (target.dataset.bridgeAction) {
            await bridge.handleAction(target.dataset.bridgeAction);
        } else if (target.dataset.transfer) {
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
            await run('open', async (_submitted, generation) => {
                const work = await api.open(writingOpen);
                if (generation !== workspaceGeneration) return;
                showWork(work);
            });
        } else if (writingScene) {
            chooseScene(target);
        } else if (writingMore) {
            activePicker().showOptions(writingMore, true);
        } else if (writingRemove) {
            activePicker().remove(writingRemove, target.dataset.writingSourceId);
        } else if (action === 'close-carry') {
            const banner = target.closest('.writing-carry-banner');
            if (banner) {
                banner.innerHTML = '';
                banner.hidden = true;
            }
        } else if (action === 'tools') {
            find('[data-writing-tab][aria-selected="true"]').focus({ preventScroll: true });
            find('.writing-tabs').scrollIntoView({ block: 'start', behavior: 'instant' });
        } else if (action === 'add-scene') {
            chooseScene();
        } else if (action === 'tier-preset' || action === 'tier-undo') {
            preset(action);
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
                view.dirty && '未保存的内容', research.pending && '未处理的考据内容',
                rebind.pending && '未确认的素材调整', director.pending && '未采纳的生成结果', review.pending && '未处理的审稿结果',
                extract.pending && '未处理的提取素材', matrix.pending && '未完成的跨场体检', starterCard.pending && '未处理的起稿卡',
            ].filter(Boolean).join('、');
            if (losing && !window.confirm(`作品还有${losing}，确定放弃并返回列表吗？`)) return;
            showList();
            root.scrollIntoView?.({ block: 'start' });
        } else if (action === 'compare') {
            await run('compare', async (_submitted, generation) => {
                const remote = await api.open(view.draft.id);
                if (generation !== workspaceGeneration) return;
                view.remote = remote;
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
        if (target.dataset?.bridgeDecisionName !== undefined) return bridge.handleDecisionNameInput(target);
        if (target.dataset.voiceField === 'anchor-text' || target.dataset.voiceQuirk) return voice.handleInput(target);
        if (target.dataset.tasteField === 'text') return taste.handleInput(target);
        if (target.dataset.starterField === 'user-name') return starter.handleInput(target);
        const { writingSearch, writingField: name } = target.dataset;
        if (target.dataset.extractField) return extract.handleInput(target);
        if (target.dataset.flowField) return workflow.edit(target);
        if (target.dataset.progressField || target.dataset.timelineField) return timeline.handleInput(target);
        if (writingSearch === 'works') return showWorks();
        if (writingSearch) return activePicker().showOptions(writingSearch);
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
        } else if (name === 'chapterTitle') {
            const clean = value.replace(/[\r\n]+/g, '');
            if (clean !== value) target.value = clean;
            if (!clean) delete activeScene.chapterTitle;
            else activeScene.chapterTitle = clean;
            if (draft.id) find('[data-writing-scenes]').innerHTML = renderScenes(draft.writing);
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
        if (target.dataset?.bridgeFile !== undefined) return bridge.handleFile(target);
        if (target.dataset?.bridgeOption) return bridge.handleOptionChange(target);
        if (target.dataset?.bridgeDecisionAction !== undefined) return bridge.handleDecisionActionChange(target);
        if (target.dataset?.bridgeDecisionName !== undefined) return bridge.handleDecisionNameInput(target);
        const { writingField, writingSource, directorField, directorCast, reviewField } = target.dataset;
        if (!view.draft) return false;
        if (['anchor-public', 'anchorPublic'].includes(target.dataset.voiceField)) return voice.handleInput(target);
        if (target.dataset.tasteField === 'enabled') return taste.handleInput(target);
        if (target.dataset.starterCardBeat !== undefined || target.dataset.starterCardQuirk !== undefined) {
            return starterCard.handleChange(target);
        }
        if (['greeting', 'fill-title', 'fill-brief'].includes(target.dataset.starterField) || target.dataset.starterSample !== undefined) {
            return starter.handleInput(target);
        }
        if (writingField === 'carryProgress') return true;
        if (target.dataset.rebindField || target.dataset.rebindSync) return rebind.handleChange(target);
        if (target.dataset.extractField) return extract.handleChange(target);
        if (target.dataset.matrixField) return matrix.handleChange(target);
        if (target.dataset.flowField) return workflow.edit(target);
        if (reviewField) return review.handleField(target);
        if (directorField || directorCast !== undefined) return director.handleChange(target);
        if (writingSource) return activePicker().select(writingSource, target.value, target.checked);
        if (writingField === 'assistant' || target.dataset.tierKind) {
            const writing = view.draft.writing;
            const tiers = writing.tiers ??= { assistantConnectionId: '', overrides: {} };
            if (writingField === 'assistant') tiers.assistantConnectionId = target.value;
            else tiers.overrides[target.dataset.tierKind] = target.value;
            tierUndo = null;
            find('[data-tier-changes]').textContent = '保存后用于下次生成，已固定的环节保持原连接。';
            showConnections();
        } else if (writingField === 'connection') {
            view.draft.useWorkspaceConnection = target.value === 'workspace';
            view.draft.connectionId = target.value.startsWith('agent:') ? target.value.slice(6) : '';
            showConnectionNote();
            timeline.showConnections();
            director.showConnections();
            starterCard.showConnections();
            review.showConnections();
            research.showConnections();
            extract.showConnections();
            matrix.showConnections();
        } else if (['useWritingTiming', 'useWritingWorldInfo', 'basicCharactersOnly'].includes(writingField)) {
            view.draft[writingField] = target.checked;
        } else if (writingField === 'kind') {
            view.draft.writing.kind = target.value;
            if (view.draft.id) workflow.plan();
        } else {
            return false;
        }
        changed(Boolean(target.dataset.tierKind || ['assistant', 'connection'].includes(writingField)));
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
        workspaceGeneration += 1;
        editorSize?.disconnect();
        if (editorSize) window.removeEventListener('resize', revealManuscript);
        transfer.reset();
        bridge.dispose();
        starter.dispose();
        starterCard.dispose();
        postQuirk.dispose();
        deslop.dispose();
        voice.reset();
        taste.reset();
        workflow.dispose();
        timeline.reset();
        research.reset();
        rebind.reset();
        contexts.reset();
        monitor.reset();
        tierUndo = null;
        extract.reset();
        matrix.dispose();
        clearCarryBanners();
        review.dispose();
        director.dispose();
        setDirty(false);
    }

    return { mount, startFromChat, handleClick, handleInput, handleChange, handleKeydown, dispose };
}
