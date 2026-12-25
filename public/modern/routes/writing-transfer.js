import { isLegacyTaste, DEFAULT_TASTE_PROFILE } from '../../shared/conversation/writing-taste.js';
import { isLegacyVoice } from '../../shared/conversation/writing-voice.js';
import { formatExportManuscript } from '../actions/writing-chapter.js';
import { exportWorkflow, importWorkflow, newWorkflow } from '../actions/writing-workflow.js';
import { writingKinds, writingProblem } from '../actions/writing.js';
import { writingSources } from '../components/writing-sources.js';
import { stepLabels, skillLabels } from '../components/writing-workflow.js';
import { downloadFile, escapeHtml } from '../core/utils.js';

function describe(workflow) {
    const { skills, steps } = workflow;
    return [
        `技能 ${skills.length} 个，步骤 ${steps.length} 个。以下文本指令会在手动调用模型时使用，请核对后确认。`,
        ...skills.map(item => `${item.enabled ? '启用' : '停用'} · ${item.name}（${writingKinds.get(item.when) || '全部类型'} · ${item.kinds.map(kind => skillLabels.get(kind)).join('、')}）\n${item.text}`),
        ...steps.map(item => `${item.enabled ? '启用' : '停用'} · ${stepLabels.get(item.kind)}\n${item.instructions}`),
    ];
}

function downloadJson(data, name, limit) {
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    if (blob.size > limit * 1024 * 1024) throw new Error(`文件超过 ${limit} MiB，无法作为可导入文件下载。`);
    downloadFile(blob, name);
}

export function createTransfer({ ctx, view, find, showWork, workflow }) {
    const api = ctx.writing;
    let pending;
    let loading;
    let observer;

    function reset() {
        observer?.disconnect();
        pending = loading = null;
        const area = find('[data-writing-import]');
        if (area) area.innerHTML = '';
    }

    async function readFile(input) {
        const file = input.files[0];
        input.value = '';
        const preset = input.dataset.writingFile === 'preset';
        if (!file || preset !== Boolean(view.draft?.id) || view.busy || workflow.active || loading) return;
        reset();
        const area = find('[data-writing-import]');
        const limit = preset ? 1 : 16;
        loading = file;
        area.textContent = '正在校验文件…';
        try {
            if (!/\.json$/i.test(file.name) || file.size > limit * 1024 * 1024) throw new Error(`请选择不超过 ${limit} MiB 的 JSON 文件。`);
            const data = JSON.parse(await file.text());
            if (loading !== file) return;
            const lines = [file.name];
            if (preset) {
                const config = importWorkflow(data);
                lines.push(`流程预设 → ${view.draft.title}（替换当前配置）`, ...describe(config));
                pending = { config };
            } else {
                if (data?.format !== 'modern-writing' || data.version !== 1 || !data.writing) throw new Error('不是受支持的作品包。');
                const config = importWorkflow({ format: 'modern-writing-workflow', version: 1, workflow: data.writing.workflow === undefined ? newWorkflow() : data.writing.workflow });
                const info = await api.importWork(data, true);
                if (loading !== file) return;
                const { title, scenes, characters, worldbooks, notices } = info;
                lines.push(`新建《${title}》 · ${scenes} 场景，${characters} 张角色卡，${worldbooks} 本世界书`, ...notices, ...describe(config));
                pending = { bundle: data };
            }
            area.innerHTML = `<div class="writing-review" role="region" aria-label="导入预览" tabindex="0"><div>${lines.map(line => `<p>${escapeHtml(line)}</p>`).join('')}</div></div>
                <p class="writing-muted" hidden>预览较长，请在框内滚动阅读全部指令。</p>
                <div class="row-actions"><button type="button" class="primary-button" data-transfer="confirm">${preset ? '确认替换预设' : '确认导入为新作品'}</button>
                <button type="button" class="secondary-button" data-transfer="cancel">取消</button></div>`;
            const preview = area.firstElementChild;
            const hint = preview.nextElementSibling;
            observer = new ResizeObserver(() => {
                hint.hidden = preview.scrollHeight <= preview.clientHeight;
            });
            observer.observe(preview);
            observer.observe(preview.firstElementChild);
            preview.focus();
        } catch (error) {
            if (loading === file) area.textContent = error instanceof SyntaxError ? 'JSON 文件格式错误。' : writingProblem(error).message;
        } finally {
            if (loading === file) loading = null;
        }
    }

    async function handle(target, run) {
        if (view.busy) return;
        const { transfer, sourceKey, sourceId } = target.dataset;
        const { draft } = view;
        try {
            if (transfer === 'cancel') return reset();
            if (transfer === 'confirm') {
                if (!pending || workflow.active) return;
                const { config, bundle } = pending;
                reset();
                if (config) return workflow.replace(config);
                await run('import', async () => {
                    const { work, notices } = await api.importWork(bundle);
                    showWork(work, notices);
                });
                return;
            }
            if (transfer === 'import' || transfer === 'preset') {
                find(`[data-writing-file="${draft ? 'preset' : 'work'}"]`).click();
                return;
            }
            const { title, writing } = draft;
            const name = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || '作品';
            if (transfer === 'download') {
                downloadJson(exportWorkflow(writing.workflow ?? newWorkflow()), name + '-流程.json', 1);
            } else if (transfer === 'source') {
                const choices = writingSources(ctx.state, writing.sources);
                // 只把当前账号资源列表里的文件标识交给酒馆导出器。
                const id = ['characterIds', 'worldbookIds'].includes(sourceKey)
                    && choices[sourceKey].has(sourceId) && sourceId;
                if (!id || /[\\/]/.test(id) || ['.', '..'].includes(id)) throw new Error('当前库中找不到对应文件。');
                if (sourceKey === 'characterIds') await ctx.exportCharacter(id, 'png');
                else await ctx.exportWorldbook(id);
            } else if (transfer === 'export') {
                if (view.dirty || view.conflict) throw new Error('请先保存作品再导出。');
                if (writing.voice && !isLegacyVoice(writing.voice) && writing.voice.anchor.text.trim() && !writing.voice.anchor.public) {
                    if (!window.confirm('当前作品包含仅作者可见的私有文风样段，导出的作品 JSON 将包含该样段正文，确定继续导出吗？')) return;
                }
                if (writing.taste && !isLegacyTaste(writing.taste) && writing.taste.text.trim() && writing.taste.text !== DEFAULT_TASTE_PROFILE) {
                    if (!window.confirm('当前作品包含自定义个人口味标尺，导出的作品 JSON 将包含该标尺正文，确定继续导出吗？')) return;
                }
                target.disabled = true;
                const data = await api.exportWork(draft);
                if (target.isConnected && draft === view.draft) downloadJson(data, name + '.json', 16);
            } else if (['md', 'txt'].includes(transfer)) {
                const md = transfer === 'md';
                downloadFile(formatExportManuscript(title, writing.scenes, transfer), `${name}.${transfer}`, md ? 'text/markdown' : 'text/plain');
            }
        } catch (error) {
            if (draft === view.draft) ctx.showToast('文件操作失败', writingProblem(error).message);
        } finally {
            target.disabled = false;
        }
    }

    return { handle, readFile, reset, get pending() { return Boolean(pending || loading); } };
}
