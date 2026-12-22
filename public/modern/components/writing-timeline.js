import { sceneClock, sceneProgress, timelineOf } from '../actions/writing-timeline.js';
import { escapeHtml, formatDate } from '../core/utils.js';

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
        ${choices('branch', '其他分支', branches, button('switch', '切换分支') + button('delete-branch', '删除分支'))}
        ${input('name', '新分支或检查点名称（可选）')}
        <div class="row-actions">${button('fork', '新建分支')}${button('checkpoint', '保存检查点')}</div>
        <p class="writing-muted">分支保留至本场。检查点保存整线，仅在原线上显示（本线 ${points.length} 个，全书 ${checkpoints.length}/24）。操作后请保存作品。</p>
        ${choices('point', '本线检查点', points, button('restore', '从检查点新建分支') + button('delete-point', '删除检查点'))}`;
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
