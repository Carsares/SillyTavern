import { maxSources, moveSource, sourceKeys } from '../actions/writing-rebind.js';
import { writingProblem } from '../actions/writing.js';
import { renderBindings, renderRebind, renderRebindError, renderRebindPreview } from '../components/writing-rebind.js';
import { createSourcePicker } from './writing-sources.js';

// 选择只保存在这里，不写进草稿。预览绑定当时的选择和作品版本，任一变化都要重新预览。
export function createRebind({ state, find, api, view, run, blocked, pendingChanged, showWork }) {
    const part = name => find(`[data-rebind="${name}"]`);
    const button = action => find(`[data-rebind-action="${action}"]`);
    const picker = createSourcePicker({
        state, find, changed: edited,
        renderSelected: (key, choices, ids) => renderBindings(key, choices, ids, {
            bound: view.draft.writing.sources[key], synced: choice.synced[key], mode: choice.mode,
        }),
    });
    /** @type {any} */
    let choice = null;
    let preview = null;
    let edits = 0;
    let touched = false;

    function reset() {
        edits++;
        choice = preview = null;
        touched = false;
    }

    function close() {
        reset();
        find('[data-writing-rebind]').innerHTML = '';
        button('open').hidden = false;
        pendingChanged();
    }

    function open() {
        const { sources, worldInfo } = view.draft.writing;
        choice = {
            sources: structuredClone(sources), mode: 'frozen',
            synced: { characterIds: new Set(), worldbookIds: new Set() },
            timing: Boolean(worldInfo), advanced: Boolean(view.draft.useWritingWorldInfo), basic: false,
        };
        find('[data-writing-rebind]').innerHTML = renderRebind(choice);
        button('open').hidden = true;
        refreshSources();
        status();
        find('[data-writing-search="characterIds"]').focus();
    }

    // 素材库刷新后只更新候选，保留尚未确认的选择。
    function refreshSources() {
        if (choice) picker.update({ id: '', writing: { sources: choice.sources } });
    }

    function edited() {
        edits++;
        touched = true;
        preview = null;
        part('result').innerHTML = '';
        pendingChanged();
    }

    const stale = () => Boolean(preview && preview.body.contentRevision !== view.draft.contentRevision);

    function blockReason() {
        const large = sourceKeys.some(key => choice.sources[key].length > maxSources);
        return blocked() || (large ? `角色卡和世界书各最多 ${maxSources} 项。` : '');
    }

    function status() {
        if (!choice || !view.draft) return;
        const working = { rebindPreview: '正在比较素材…', rebind: '正在调整素材…' }[view.busy];
        const reason = working || blockReason() || (stale() ? '作品已在预览后更新，请重新预览。' : '');
        const hint = part('hint');
        if (hint.textContent !== reason) hint.textContent = reason;
        button('preview').disabled = Boolean(working || blockReason());
        // 有预览时，取消按钮改到确认旁边，始终只显示一个。
        button('close').hidden = Boolean(preview);
        (preview ? part('cancel') : button('close')).disabled = view.busy === 'rebind';
        if (preview) button('confirm').disabled = Boolean(reason);
    }

    function showError(error, confirming) {
        const problem = writingProblem(error);
        const unknown = confirming && (!error.status || error.status >= 500 || error.status === 408);
        const message = unknown ? `${problem.message} 调整结果未确认，请重新载入作品核对，不要重复提交。`
            : !problem.conflict ? problem.message
                : confirming ? '作品或素材文件已在预览后变更，本次没有调整。请重新预览。'
                    : '服务器上的作品或素材已有更新，本次没有调整。请重新载入作品后再选择。';
        preview = null;
        part('result').innerHTML = renderRebindError(message, unknown || problem.conflict && !confirming);
    }

    async function submit(confirming) {
        if (!choice || blockReason() || confirming && (!preview || stale())) return status();
        const work = view.draft;
        const submitted = edits;
        const sent = preview;
        const current = () => work === view.draft && submitted === edits;
        const editor = find('.writing-editor');
        // 提交期间锁住编辑区，成功后才能安全换成服务器上的新版本。
        editor.inert = confirming;
        if (!confirming) {
            preview = null;
            part('result').innerHTML = '';
        }
        try {
            await run(confirming ? 'rebind' : 'rebindPreview', async () => {
                let result;
                try {
                    result = confirming ? await api.confirmRebind(sent) : await api.previewRebind(work, choice);
                } catch (error) {
                    if (current()) showError(error, confirming);
                    return;
                }
                if (!current()) return;
                if (confirming) {
                    showWork(result.work, result.notices);
                } else {
                    // 聊天只会推进版本。动作层已核对作品内容一致，可直接沿用新版本。
                    if (!view.dirty) work.contentRevision = result.body.contentRevision;
                    preview = result;
                    part('result').innerHTML = renderRebindPreview(result);
                    part('preview').focus();
                }
            });
        } finally {
            editor.inert = false;
            pendingChanged();
        }
    }

    async function reload() {
        const work = view.draft;
        const submitted = edits;
        const reason = blocked();
        if (reason) {
            part('hint').textContent = reason;
            return;
        }
        await run('open', async () => {
            const latest = await api.open(work.id);
            if (work !== view.draft || submitted !== edits) return;
            if (view.dirty) throw new Error('读取期间作品有新的修改，没有载入。请先保存或处理冲突。');
            showWork(latest);
        });
    }

    // 只加入待选清单，仍由作者预览差异并确认。返回新加入的数量。
    function add(ids) {
        if (!choice) open();
        let added = 0;
        for (const key of sourceKeys) {
            const missing = ids[key].filter(id => !choice.sources[key].includes(id));
            for (const id of missing) picker.select(key, id, true);
            if (missing.length) picker.showOptions(key);
            added += missing.length;
        }
        part('panel').closest('details').open = true;
        part('panel').focus();
        return added;
    }

    async function handle({ dataset }) {
        const { rebindAction: action, rebindMove, rebindKey: key, rebindId: id } = dataset;
        if (rebindMove) {
            const step = Number(rebindMove);
            if (!choice || !moveSource(choice.sources[key], id, step)) return;
            picker.showSelection(key);
            edited();
            // 重绘后焦点留在同一素材上，移到两端时改用反方向按钮。
            const moves = Array.from(find(`[data-writing-chips="${key}"]`).querySelectorAll('[data-rebind-move]'))
                .filter(item => item.dataset.rebindId === id && !item.disabled);
            (moves.find(item => Number(item.dataset.rebindMove) === step) || moves[0])?.focus();
        } else if (action === 'open') open();
        else if (action === 'close') {
            close();
            button('open').focus();
        } else if (action === 'reload') await reload();
        else if (action === 'preview' || action === 'confirm') await submit(action === 'confirm');
    }

    function handleChange(target) {
        if (!choice) return;
        const { rebindField: field, rebindSync: key } = target.dataset;
        if (key) {
            if (target.checked) choice.synced[key].add(target.value);
            else choice.synced[key].delete(target.value);
        } else if (field === 'mode') {
            choice.mode = target.value;
            for (const name of sourceKeys) picker.showSelection(name);
        } else if (field === 'useWritingTiming') choice.timing = target.checked;
        else if (field === 'useWritingWorldInfo') choice.advanced = target.checked;
        else if (field === 'basicCharactersOnly') choice.basic = target.checked;
        else return;
        edited();
    }

    return {
        reset, status, refreshSources, add, handle, handleChange, picker,
        get pending() { return touched; },
    };
}
