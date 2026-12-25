import { sceneClock, sceneProgress, timelineOf } from '../actions/writing-timeline.js';
import { escapeHtml, formatDate, formatNumber } from '../core/utils.js';
import { renderDiff } from './writing-review.js';

const button = (action, label) => `<button type="button" class="secondary-button compact-button" data-timeline-action="${action}">${label}</button>`;
const input = (key, label, value = '') => `
    <label class="field-label">${label}
        <input type="text" class="text-input" maxlength="128" data-timeline-field="${key}" value="${escapeHtml(value)}">
    </label>`;

function choices(key, label, items, actions) {
    if (!items.length) return '';
    return `
        <label class="field-label">${label}
            <select class="select-input" data-timeline-field="${key}">
                ${items.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)} · ${formatDate(item.at)}</option>`).join('')}
            </select>
        </label>
        <div class="row-actions">${actions}</div>`;
}

export function renderBranches(writing) {
    const { name, id, branches, checkpoints } = timelineOf(writing);
    const points = checkpoints.filter(item => item.branchId === id).reverse();
    return `
        <p class="writing-muted">本场截至第 <span data-timeline="clock">${sceneClock(writing).turnIndex}</span> 步 · 故事线 ${branches.length + 1}/12</p>
        ${input('current', '当前线名称', name)}
        <div class="row-actions">${button('rename', '重命名当前线')}</div>
        ${choices('branch', '其他分支', branches, button('compare-branch', '对比分支') + button('switch', '切换分支') + button('delete-branch', '删除分支'))}
        <div data-timeline="branch-diff" hidden></div>
        ${input('name', '新分支或检查点名称（可选）')}
        <label class="writing-check"><input type="checkbox" data-timeline-field="light"> 轻快照（不含各场历史版本，节省空间）</label>
        <div class="row-actions">${button('fork', '新建分支')}${button('checkpoint', '保存检查点')}</div>
        <p class="writing-muted">新分支默认不复制分叉前历史版本，历史版本仍留在原线查看。</p>
        <p class="writing-muted">分支保留至本场。检查点保存整线，仅在原线上显示（本线 ${points.length} 个，全书 ${checkpoints.length}/24）。操作后请保存作品。</p>
        ${choices('point', '本线检查点', points, button('restore', '从检查点新建分支') + button('delete-point', '删除检查点'))}`;
}

const branchDiffStatusLabels = {
    modified: '已修改',
    'only-current': '仅当前线',
    'only-other': '仅对比分支',
    unchanged: '未变更',
};

function renderBranchSceneCard(item) {
    const statusLabel = branchDiffStatusLabels[item.status] || item.status;
    const reorderLabel = item.reordered ? ' · 顺序已调' : '';
    const titleText = item.status === 'only-other'
        ? item.otherTitle || item.sceneId
        : item.status === 'modified' && item.otherTitle !== item.currentTitle
            ? `${item.otherTitle || '未命名场景'} → ${item.currentTitle || '未命名场景'}`
            : item.currentTitle || item.sceneId;
    const chapterNote = item.status === 'modified' && item.otherChapterTitle !== item.currentChapterTitle
        ? `<p class="writing-muted">章节：${escapeHtml(item.otherChapterTitle || '无')} → ${escapeHtml(item.currentChapterTitle || '无')}</p>`
        : (item.currentChapterTitle || item.otherChapterTitle)
            ? `<p class="writing-muted">章节：${escapeHtml(item.currentChapterTitle || item.otherChapterTitle)}</p>`
            : '';

    let body = '';
    if (item.status === 'modified') {
        body = renderDiff(item.beforeText, item.afterText, `${titleText} 差异对比`);
    } else if (item.status === 'only-current') {
        body = `<div class="writing-result-text">${escapeHtml(item.afterText || '（空场景）')}</div>`;
    } else if (item.status === 'only-other') {
        body = `<div class="writing-result-text">${escapeHtml(item.beforeText || '（空场景）')}</div>`;
    }

    return `
        <article class="writing-result" data-branch-diff-status="${escapeHtml(item.status)}" data-branch-diff-scene="${escapeHtml(item.sceneId)}" style="min-width:0; max-width:100%; overflow-wrap:anywhere;">
            <p><strong>[${escapeHtml(statusLabel)}${escapeHtml(reorderLabel)}]</strong> ${escapeHtml(titleText)}</p>
            ${chapterNote}
            ${body}
        </article>`;
}

export function renderBranchComparison(comparison) {
    if (!comparison) return '';
    const { currentName, otherName, summary, items } = comparison;
    const stats = [
        ['场景总数', summary.total],
        ['已修改', summary.modified],
        ['仅当前线', summary.onlyCurrent],
        ['仅对比分支', summary.onlyOther],
        ['顺序调整', summary.reordered],
        ['未变更', summary.unchanged],
    ].map(([label, count]) =>
        `<span class="writing-matrix-stat">${escapeHtml(label)}：<strong>${formatNumber(count)}</strong></span>`).join(' ');

    return `
        <section class="writing-branch-compare" aria-label="分支场景对比" style="display:grid; grid-template-columns:minmax(0, 1fr); gap:0.75rem; max-width:100%; overflow-wrap:anywhere;">
            <div class="writing-branch-compare-head" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap:0.5rem; align-items:center; min-width:0;">
                <p class="writing-muted" style="margin:0;">只读对比（不切换分支）：<strong>${escapeHtml(otherName)}</strong> → <strong>${escapeHtml(currentName)}</strong></p>
                <div class="row-actions">${button('close-compare', '关闭对比')}</div>
            </div>
            <p class="writing-muted" style="margin:0;">${stats}</p>
            <div class="writing-branch-compare-list" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap:0.75rem; min-width:0;">
                ${items.length ? items.map(renderBranchSceneCard).join('') : '<p class="writing-muted">两条故事线暂无可对比场景。</p>'}
            </div>
        </section>`;
}

export function renderMemoryActors(actors, selected) {
    const names = new Map(actors.map(item => [item.id, item.name]));
    return [...new Set([...names.keys(), ...selected])].map(id => `
        <label class="writing-check"><input type="checkbox" data-timeline-field="actor" value="${escapeHtml(id)}" ${selected.includes(id) ? 'checked' : ''}>
            ${escapeHtml(names.get(id) || id)}</label>`).join('') || '暂无可选角色。';
}

export function renderTimeline(writing, scene) {
    const progress = sceneProgress(scene);
    const visible = scene.memory?.visibleTo;
    const scope = visible === null ? 'public' : visible?.length ? 'selected' : 'author';
    const scopes = [['author', '仅作者与叙述'], ['public', '公开'], ['selected', '指定角色']];
    return `
        <p role="status" class="writing-director-hint is-warning" data-timeline="notice"></p>
        <details open>
            <summary>分支与检查点</summary>
            <div class="writing-details" data-timeline="branches">${renderBranches(writing)}</div>
        </details>
        <details open>
            <summary>人物状态 · 本场轮换 <span data-timeline="rotation">${progress.rotation}</span> 步</summary>
            <div class="writing-details">
                <p class="writing-muted">仅供作者、叙述与审修使用。要让角色知情，请确认场景记忆。</p>
                ${[['location', '地点与时间'], ['relationships', '人物关系'], ['notes', '物件与备注']].map(([key, label]) => `
                    <label class="field-label">${label}
                        <textarea rows="2" maxlength="16000" class="text-input" data-progress-field="${key}">${escapeHtml(progress[key])}</textarea>
                    </label>`).join('')}
            </div>
        </details>
        <details open>
            <summary>场景记忆</summary>
            <div class="writing-details">
                <p role="status" class="writing-director-hint is-warning" data-timeline="summary"></p>
                <p data-timeline="status" class="writing-muted"></p>
                <label class="field-label">摘要模型
                    <select class="select-input" data-timeline-field="connection"></select>
                </label>
                <div class="row-actions">${button('summarize', '生成摘要')}${button('stop', '停止')}${button('retry', '检查状态')}</div>
                <label class="field-label">记忆内容
                    <textarea class="text-input" rows="5" maxlength="16000" data-timeline-field="memory" placeholder="手写或生成后编辑，确认后供后续场景使用"></textarea>
                </label>
                <label class="field-label">记忆可见范围
                    <select class="select-input" data-timeline-field="scope">
                        ${scopes.map(([key, label]) => `<option value="${key}" ${key === scope ? 'selected' : ''}>${label}</option>`).join('')}
                    </select>
                </label>
                <div data-timeline="actors"></div>
                <div class="row-actions">${button('confirm', '确认记忆')}${button('discard', '放弃候选')}${button('remove', '移除记忆')}</div>
            </div>
        </details>`;
}
