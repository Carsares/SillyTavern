import { MATRIX_NOTICE } from '../actions/writing-matrix.js';
import { escapeHtml, formatNumber } from '../core/utils.js';

const AI_STATUS_LABELS = {
    pass: '跨场建议：未发现明显冲突',
    fail: '跨场建议：发现待核对问题',
    uncertain: '跨场建议：存在待作者确认项',
    incomplete: '跨场建议：覆盖不全（未判通过）',
    failed: '跨场建议：执行失败',
};

const AI_TYPE_LABELS = {
    alias_drift: '称呼/别名漂移',
    timeline_conflict: '时间线冲突',
    unclosed_foreshadow: '未回收伏笔',
};

const SEVERITY_LABELS = {
    error: '异常',
    warning: '警示',
    hint: '提示',
    info: '清单',
};

function option(value, label, selected = false) {
    return `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
}

export function renderMatrix() {
    return `
        <details class="writing-audit-more" data-matrix="panel">
            <summary>知情矩阵与跨场体检</summary>
            <div class="writing-details writing-matrix-panel">
                <p class="panel-subtitle" data-matrix="notice">${escapeHtml(MATRIX_NOTICE)}跨场 AI 建议仅从作者全局视角提供只读参考，不裁定角色严格视角知情，辅助调用仍会记录发送日志。</p>
                <div class="writing-matrix-filters">
                    <label class="field-label">
                        <span>筛选角色</span>
                        <select class="select-input" data-matrix-field="actor" aria-label="筛选角色">
                            <option value="">全部角色</option>
                        </select>
                    </label>
                    <label class="field-label">
                        <span>筛选场景</span>
                        <select class="select-input" data-matrix-field="scene" aria-label="筛选场景">
                            <option value="">全部场景</option>
                        </select>
                    </label>
                </div>
                <section class="writing-matrix-section" aria-label="台账总览">
                    <div data-matrix="overview"></div>
                </section>
                <section class="writing-matrix-section" aria-label="角色场景知情矩阵">
                    <div class="writing-matrix-scroll" style="overflow-x:auto; max-width:100%;" data-matrix="grid"></div>
                </section>
                <section class="writing-matrix-section" aria-label="本地确定性体检">
                    <h4>本地确定性体检（纯只读）</h4>
                    <div data-matrix="static"></div>
                </section>
                <section class="writing-matrix-section" aria-label="跨场作者全局建议">
                    <h4>跨场作者全局建议（只读辅助）</h4>
                    <label class="field-label">
                        <span>体检模型（默认沿用审稿档）</span>
                        <select class="select-input" data-matrix-field="connection" aria-label="跨场体检模型"></select>
                    </label>
                    <p class="writing-director-hint" data-matrix="hint"></p>
                    <div class="writing-director-actions">
                        <button type="button" class="secondary-button" data-matrix-action="audit">
                            <i class="fa-solid fa-table-cells" aria-hidden="true"></i> 跨场全局建议
                        </button>
                        <button type="button" class="secondary-button" data-matrix-action="stop" disabled hidden>
                            <i class="fa-solid fa-stop" aria-hidden="true"></i> 停止
                        </button>
                        <button type="button" class="secondary-button" data-matrix-action="resume" hidden>检查状态</button>
                        <button type="button" class="secondary-button" data-matrix-action="clear" hidden>清除结果</button>
                    </div>
                    <p class="writing-muted" data-matrix="status" role="status"></p>
                    <div data-matrix="error"></div>
                    <div data-matrix="results"></div>
                </section>
                <section class="writing-result writing-matrix-preview" data-matrix="preview" aria-label="只读定位预览" hidden></section>
            </div>
        </details>`;
}

export function renderMatrixActorOptions(matrix, selected = '') {
    const actors = matrix?.actors || [];
    return [
        option('', '全部角色', !selected),
        ...actors.map(actor => option(
            actor.id,
            actor.alias ? `${actor.name}（${actor.alias}）` : actor.name || actor.id,
            actor.id === selected,
        )),
    ].join('');
}

export function renderMatrixSceneOptions(matrix, selected = '') {
    const scenes = matrix?.scenes || [];
    return [
        option('', '全部场景', !selected),
        ...scenes.map(scene => option(scene.id, scene.label || scene.title || scene.id, scene.id === selected)),
    ].join('');
}

export function renderMatrixOverview(matrix) {
    if (!matrix) return '<p class="writing-muted">暂无矩阵数据。</p>';
    const { overview } = matrix;
    const stats = [
        ['改编条目', overview.adaptations.length],
        ['改编冲突', overview.adaptationConflicts.length],
        ['秘密条目', overview.secrets.length],
        ['待确认', overview.pending.length],
        ['过期记忆', overview.staleMemories.length],
        ['台账异常', overview.anomalies.length],
    ];
    const threads = overview.threads;
    if (threads && (threads.open.length || threads.resolved.length || threads.abandoned.length)) {
        stats.push(
            ['待回收伏笔', threads.open.length],
            ['已回收伏笔', threads.resolved.length],
            ['已放弃伏笔', threads.abandoned.length],
        );
    }
    const items = stats.map(([label, count]) =>
        `<span class="writing-matrix-stat">${escapeHtml(label)}：<strong>${formatNumber(count)}</strong></span>`).join(' ');

    const details = [];
    if (overview.adaptationConflicts.length) {
        details.push(`<p class="writing-director-hint is-warning">存在 ${formatNumber(overview.adaptationConflicts.length)} 处并行改编覆盖同一原作，相关单元格已并列标注冲突。</p>`);
    }
    if (overview.staleMemories.length) {
        details.push(`<p class="writing-director-hint is-warning">有 ${formatNumber(overview.staleMemories.length)} 条场景记忆已过期，未计入有效知情集。</p>`);
    }
    if (overview.anomalies.length) {
        details.push(`<ul class="writing-audit-issues">${overview.anomalies.map(item =>
            `<li><small>${escapeHtml(item.message)}</small></li>`).join('')}</ul>`);
    }
    return `<div class="writing-matrix-overview"><p class="writing-muted">${items}</p>${details.join('')}</div>`;
}

function renderCellContent(cell) {
    if (!cell) return '<span class="writing-muted">—</span>';
    const parts = [];
    if (cell.facts.length) {
        parts.push(`<ul class="writing-matrix-cell-list">${cell.facts.map(fact => {
            const badge = fact.kind === 'adaptation'
                ? (fact.conflict ? '改编·冲突' : '改编')
                : '原作';
            const retiredTag = fact.retired ? ' <span class="writing-fact-retired" data-matrix-retired="true">已归档</span>' : '';
            return `<li${fact.conflict ? ' data-matrix-conflict="true"' : ''}${fact.retired ? ' data-matrix-retired-item="true"' : ''}><strong>[${escapeHtml(badge)}]</strong>${retiredTag} ${escapeHtml(fact.text)}</li>`;
        }).join('')}</ul>`);
    }
    if (cell.memories.length) {
        parts.push(`<ul class="writing-matrix-cell-memories">${cell.memories.map(mem =>
            `<li><small>[记忆·${escapeHtml(mem.sceneTitle || mem.sceneId)}] ${escapeHtml(mem.text)}</small></li>`).join('')}</ul>`);
    }
    if (!parts.length) {
        return '<span class="writing-muted">无可见条目</span>';
    }
    return parts.join('');
}

export function renderMatrixGrid(matrix, { actorId = '', sceneId = '' } = {}) {
    if (!matrix || !matrix.scenes.length) {
        return '<p class="writing-muted">当前故事线暂无场景。</p>';
    }
    if (!matrix.actors.length) {
        return '<p class="writing-muted">当前作品暂无角色，无法生成角色×场景矩阵。</p>';
    }
    const scenes = sceneId ? matrix.scenes.filter(scene => scene.id === sceneId) : matrix.scenes;
    const actors = actorId ? matrix.actors.filter(actor => actor.id === actorId) : matrix.actors;
    if (!scenes.length || !actors.length) {
        return '<p class="writing-muted">当前筛选条件下没有可显示的单元格。</p>';
    }

    const cellMap = new Map(matrix.cells.map(cell => [`${cell.actorId}::${cell.sceneId}`, cell]));
    const header = `<thead><tr><th scope="col">角色 / 场景</th>${scenes.map(scene =>
        `<th scope="col">${escapeHtml(scene.label || scene.title || scene.id)}</th>`).join('')}</tr></thead>`;
    const body = `<tbody>${actors.map(actor => {
        const actorLabel = actor.alias ? `${actor.name}（${actor.alias}）` : actor.name || actor.id;
        const cols = scenes.map(scene => {
            const cell = cellMap.get(`${actor.id}::${scene.id}`);
            return `<td data-matrix-cell="${escapeHtml(`${actor.id}:${scene.id}`)}">${renderCellContent(cell)}</td>`;
        }).join('');
        return `<tr><th scope="row">${escapeHtml(actorLabel)}</th>${cols}</tr>`;
    }).join('')}</tbody>`;

    return `<table class="writing-matrix-table" style="width:100%; border-collapse:collapse;">${header}${body}</table>`;
}

export function renderStaticAudit(findings = []) {
    if (!findings.length) {
        return '<p class="writing-muted">本地确定性体检未发现异常或待核查项。</p>';
    }
    return `<ul class="writing-audit-issues">${findings.map((item, index) => {
        const badge = SEVERITY_LABELS[item.severity] || '提示';
        const actions = [];
        if (item.sceneId && Number.isInteger(item.start) && item.start >= 0 && item.end > item.start) {
            actions.push(`<button type="button" class="secondary-button compact-button" data-matrix-action="locate" data-matrix-source="static" data-matrix-index="${index}">只读定位</button>`);
        }
        actions.push(`<button type="button" class="secondary-button compact-button" data-matrix-action="carry-research" data-matrix-source="static" data-matrix-index="${index}">带去考据</button>`);
        actions.push(`<button type="button" class="secondary-button compact-button" data-matrix-action="carry-review" data-matrix-source="static" data-matrix-index="${index}">带去审稿</button>`);
        return `
            <li data-matrix-finding-type="${escapeHtml(item.type)}">
                <strong>[${escapeHtml(badge)}] ${escapeHtml(item.label || item.type)}</strong>
                <p>${escapeHtml(item.message)}</p>
                ${item.caveat ? `<small class="writing-muted">${escapeHtml(item.caveat)}</small>` : ''}
                <div class="row-actions">${actions.join('')}</div>
            </li>`;
    }).join('')}</ul>`;
}

export function renderContinuityResults(result) {
    if (!result) return '';
    const heading = AI_STATUS_LABELS[result.status] || '跨场建议结果';
    const reasonsHtml = result.reasons?.length
        ? `<ul class="writing-audit-issues">${result.reasons.map(reason => `<li><small>${escapeHtml(reason)}</small></li>`).join('')}</ul>`
        : '';
    const windows = result.coverage?.windows || [];
    const coverageText = windows.length
        ? `已汇总 ${formatNumber(windows.length)} 个窗口（成功 ${formatNumber(windows.filter(w => w.ok).length)}，覆盖状态：${result.complete ? '完整' : '不完整'}）。`
        : '';

    const findingsHtml = result.findings?.length
        ? `<ul class="writing-audit-issues">${result.findings.map((item, index) => `
            <li data-matrix-ai-type="${escapeHtml(item.type)}">
                <strong>[${escapeHtml(AI_TYPE_LABELS[item.type] || item.type)}] ${escapeHtml(item.sceneTitle || item.sceneId)}</strong>
                <blockquote>${escapeHtml(item.quote)}</blockquote>
                <p>依据：${escapeHtml(item.evidence)}</p>
                <p>建议：${escapeHtml(item.suggestion)}</p>
                <div class="row-actions">
                    <button type="button" class="secondary-button compact-button" data-matrix-action="locate" data-matrix-source="ai" data-matrix-index="${index}">只读定位</button>
                    <button type="button" class="secondary-button compact-button" data-matrix-action="carry-research" data-matrix-source="ai" data-matrix-index="${index}">带去考据</button>
                    <button type="button" class="secondary-button compact-button" data-matrix-action="carry-review" data-matrix-source="ai" data-matrix-index="${index}">带去审稿</button>
                </div>
            </li>`).join('')}</ul>`
        : `<p class="writing-muted">${result.status === 'pass' ? '全稿各窗口均未发现明显跨场冲突。' : '本次没有可展示的定位条目。'}</p>`;

    return `
        <div class="writing-matrix-ai-report" data-matrix-status="${escapeHtml(result.status)}">
            <h5>${escapeHtml(heading)}</h5>
            ${coverageText ? `<p class="writing-muted">${escapeHtml(coverageText)}</p>` : ''}
            ${reasonsHtml}
            ${findingsHtml}
        </div>`;
}

export function renderMatrixPreview(preview) {
    if (!preview) return '';
    const text = typeof preview.text === 'string' ? preview.text : '';
    const hasRange = Number.isInteger(preview.start) && Number.isInteger(preview.end)
        && preview.start >= 0 && preview.end > preview.start && preview.end <= text.length;

    let excerptHtml;
    if (hasRange) {
        const radius = 120;
        const winStart = Math.max(0, preview.start - radius);
        const winEnd = Math.min(text.length, preview.end + radius);
        const prefix = winStart > 0 ? '…' : '';
        const suffix = winEnd < text.length ? '…' : '';
        const before = text.slice(winStart, preview.start);
        const target = text.slice(preview.start, preview.end);
        const after = text.slice(preview.end, winEnd);
        excerptHtml = `${prefix}${escapeHtml(before)}<mark>${escapeHtml(target)}</mark>${escapeHtml(after)}${suffix}`;
    } else {
        const clipped = text.length > 260 ? `${text.slice(0, 260)}…` : text;
        excerptHtml = escapeHtml(clipped || preview.quote || '');
    }

    return `
        <div class="writing-matrix-preview-card">
            <p class="writing-muted">只读定位预览（不切换当前场景，不改动正文）：<strong>${escapeHtml(preview.sceneTitle || preview.sceneId || '未命名场景')}</strong></p>
            <div class="writing-result-text">${excerptHtml}</div>
            ${preview.evidence ? `<p><small>依据：${escapeHtml(preview.evidence)}</small></p>` : ''}
            ${preview.suggestion ? `<p><small>建议：${escapeHtml(preview.suggestion)}</small></p>` : ''}
            <div class="row-actions">
                <button type="button" class="secondary-button compact-button" data-matrix-action="carry-research" data-matrix-source="preview">带去考据</button>
                <button type="button" class="secondary-button compact-button" data-matrix-action="carry-review" data-matrix-source="preview">带去审稿</button>
                <button type="button" class="secondary-button compact-button" data-matrix-action="close-preview">关闭预览</button>
            </div>
        </div>`;
}
