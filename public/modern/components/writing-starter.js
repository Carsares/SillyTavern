import {
    STARTER_EXCLUDED_ITEMS,
    STARTER_FIELD_LABELS,
    STARTER_PREVIEW_MAX_CHARS,
    STARTER_STRICT_BEAT_WARNING,
    STARTER_STRICT_HOOK_REMINDER,
    STARTER_STRICT_QUIRK_REMINDER,
} from '../actions/writing-starter.js';
import { escapeHtml, formatNumber } from '../core/utils.js';

/**
 * Lightweight trigger & container placed at the top of the Director tab.
 * Exclusively uses `data-starter-card*` attributes (never collides with M-1 `data-starter*`).
 */
export function renderStarterCardSlot() {
    return `
        <section class="writing-starter-card" data-starter-card="panel" aria-label="一键起稿卡" hidden>
            <div class="writing-starter-card-head">
                <button type="button" class="secondary-button" data-starter-card-action="open">
                    <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> 生成起稿卡（3 组开头 + 节拍 + 口癖）
                </button>
            </div>
            <div class="writing-details" data-starter-card="body"></div>
        </section>`;
}

function renderPreviewBody({ preview, blockReason = '', notice = '', error = '' }) {
    const missingWarning = preview.hasMissingResources
        ? `<p class="writing-director-hint is-warning" data-starter-card="missing-resources" role="status">${
            preview.characters.length
                ? '部分已绑定的角色或群组已被删除，请先在「资料」中重新绑定角色。'
                : '已绑定的角色或群组已被删除，无法读取角色卡摘要，请先在「资料」中重新绑定角色。'
        }</p>`
        : '';
    const charsHtml = preview.characters.length
        ? `${missingWarning}<ul class="writing-starter-card-list">${preview.characters.map(char => `
            <li>
                <strong>${escapeHtml(char.ref)} · ${escapeHtml(char.name)}</strong>
                <span class="writing-muted">描述 ${formatNumber(char.descriptionChars)} 字 · 性格 ${formatNumber(char.personalityChars)} 字 · 背景 ${formatNumber(char.scenarioChars)} 字</span>
                ${char.snippet ? `<p class="writing-muted">${escapeHtml(char.snippet)}</p>` : ''}
            </li>`).join('')}</ul>`
        : (preview.hasMissingResources
            ? missingWarning
            : '<p class="writing-muted">当前未绑定角色（仅生成开头与节拍，口癖将为空）。</p>');

    return `
        <div class="writing-starter-card-box" data-starter-card="preview">
            <h3 class="writing-audit-title">发送前预览 <span class="writing-muted">确认前不会调用模型</span></h3>
            <p class="writing-muted" data-starter-card="connection">
                目标连接：<strong>${escapeHtml(preview.connection.connectionName)}</strong>（${escapeHtml(preview.connection.tierLabel)}）
            </p>
            <div class="writing-details">
                <strong>将发送的角色卡摘要</strong>
                ${charsHtml}
            </div>
            <div class="writing-details">
                <strong>创作简述预览${preview.briefPreview.truncated ? ` <span class="writing-kind">已按 ${formatNumber(STARTER_PREVIEW_MAX_CHARS)} 字截断</span>` : ''}</strong>
                <p class="writing-starter-card-snippet">${escapeHtml(preview.briefPreview.text || '（未填写）')}</p>
            </div>
            <div class="writing-details">
                <strong>首场正文预览${preview.scenePreview.truncated ? ` <span class="writing-kind">已按 ${formatNumber(STARTER_PREVIEW_MAX_CHARS)} 字截断</span>` : ''}</strong>
                <p class="writing-starter-card-snippet">${escapeHtml(preview.scenePreview.text || '（当前为空白首场）')}</p>
            </div>
            <div class="writing-starter-card-excluded" data-starter-card="excluded">
                <strong>不发送的内容</strong>
                <p class="writing-muted">${escapeHtml((preview.excluded || STARTER_EXCLUDED_ITEMS).join('、'))}</p>
            </div>
            ${preview.hasMissingResources ? '' : `
            <details data-starter-card="frozen-details">
                <summary>查看本次冻结发送文本</summary>
                <pre class="writing-context-text" data-starter-card="frozen-content">${escapeHtml(preview.content)}</pre>
            </details>`}
            ${notice ? `<p class="writing-muted" data-starter-card="status" role="status">${escapeHtml(notice)}</p>` : ''}
            ${blockReason ? `<p class="writing-director-hint is-warning" data-starter-card="block-reason" role="status">${escapeHtml(blockReason)}</p>` : ''}
            ${error ? `<div class="writing-error" data-starter-card="error" role="alert">${escapeHtml(error)}</div>` : ''}
            <div class="row-actions">
                <button type="button" class="primary-button" data-starter-card-action="confirm" ${blockReason ? 'disabled' : ''}>确认发送</button>
                <button type="button" class="secondary-button" data-starter-card-action="close">取消</button>
            </div>
        </div>`;
}

function renderResultBody({
    result,
    characters = [],
    strictPov = false,
    bindingInvalid = false,
    directorBusy = false,
    notice = '',
    error = '',
    pendingHookChoice = null,
    canUndoHook = false,
    selectedBeats = new Set(),
    pendingBeatConfirm = null,
    selectedQuirks = new Set(),
    quirkBlockReason = '',
    quirkPreview = null,
}) {
    const actorMap = new Map(characters.map(item => [item.id, item.name]));
    const rejected = result.rejected || { hooks: 0, beats: 0, quirks: 0 };
    const rejectedTotal = (rejected.hooks || 0) + (rejected.beats || 0) + (rejected.quirks || 0);

    const hooksHtml = result.hooks.map((hook, index) => {
        const choosing = pendingHookChoice?.index === index;
        return `
            <li class="writing-starter-card-item" data-starter-card-hook-item="${index}">
                <p><strong>开头 ${index + 1} · ${escapeHtml(hook.angle)}</strong></p>
                <blockquote>${escapeHtml(hook.opening)}</blockquote>
                <p class="writing-muted"><strong>悬念</strong>　${escapeHtml(hook.question)}</p>
                ${choosing ? `
                    <div class="writing-starter-card-confirm" data-starter-card="hook-choice" role="region" aria-label="首场非空写入选择">
                        <p class="writing-director-hint is-warning">首场已有正文，请选择替换或追加（不会静默覆盖）：</p>
                        <div class="row-actions">
                            <button type="button" class="primary-button compact-button" data-starter-card-action="hook-replace" data-starter-card-hook="${index}">替换首场</button>
                            <button type="button" class="secondary-button compact-button" data-starter-card-action="hook-append" data-starter-card-hook="${index}">追加到首场</button>
                            <button type="button" class="secondary-button compact-button" data-starter-card-action="hook-cancel">取消</button>
                        </div>
                    </div>` : `
                    <div class="row-actions">
                        <button type="button" class="secondary-button compact-button" data-starter-card-action="adopt-hook" data-starter-card-hook="${index}" ${bindingInvalid ? 'disabled' : ''}>采纳此开头</button>
                    </div>`}
            </li>`;
    }).join('');

    const beatsHtml = result.beats.length ? `
        <div class="writing-details" data-starter-card="beats-list">
            ${result.beats.map((beat, index) => `
                <label class="checkbox-label">
                    <input type="checkbox" data-starter-card-beat="${index}" ${selectedBeats.has(index) ? 'checked' : ''} ${bindingInvalid ? 'disabled' : ''}>
                    <span>${escapeHtml(beat)}</span>
                </label>`).join('')}
        </div>
        ${directorBusy ? '<p class="writing-director-hint is-warning" data-starter-card="beats-busy">导演正在运行，暂不可写入导演指令。</p>' : ''}
        ${pendingBeatConfirm ? `
            <div class="writing-starter-card-confirm" data-starter-card="beat-confirm" role="region" aria-label="确认写入导演指令">
                ${(pendingBeatConfirm.strictPov || strictPov) ? `<p class="writing-director-hint is-warning" data-starter-card="strict-beat-confirm" role="status">${escapeHtml(STARTER_STRICT_BEAT_WARNING)}</p>` : ''}
                ${pendingBeatConfirm.hasExistingDirective ? `<p class="writing-muted">${pendingBeatConfirm.directiveChanged ? '检测到导演指令已输入新内容，未自动覆盖，请选择追加或替换：' : '导演指令已有内容，请选择追加或替换：'}</p>` : ''}
                <div class="row-actions">
                    ${pendingBeatConfirm.hasExistingDirective ? `
                        <button type="button" class="primary-button compact-button" data-starter-card-action="beat-confirm-append" ${directorBusy ? 'disabled' : ''}>追加</button>
                        <button type="button" class="secondary-button compact-button" data-starter-card-action="beat-confirm-replace" ${directorBusy ? 'disabled' : ''}>替换</button>
                    ` : `
                        <button type="button" class="primary-button compact-button" data-starter-card-action="beat-confirm-replace" ${directorBusy ? 'disabled' : ''}>确认写入导演指令</button>
                    `}
                    <button type="button" class="secondary-button compact-button" data-starter-card-action="beat-cancel">取消</button>
                </div>
            </div>` : `
            <div class="row-actions">
                <button type="button" class="secondary-button compact-button" data-starter-card-action="adopt-beats" ${!selectedBeats.size || directorBusy || bindingInvalid ? 'disabled' : ''}>写入导演指令</button>
            </div>`}` : '<p class="writing-muted">本次未返回节拍建议。</p>';

    const quirksHtml = result.quirks.length ? `
        <ol class="writing-audit-issues writing-starter-card-quirks" data-starter-card="quirks-list">
            ${result.quirks.map((item, index) => {
                const actorName = actorMap.get(item.actorId);
                const fieldLabel = STARTER_FIELD_LABELS[item.field] || item.field || '原卡';
                const missingActor = !actorName;
                return `
                    <li>
                        <label class="checkbox-label">
                            <input type="checkbox" data-starter-card-quirk="${index}" ${selectedQuirks.has(index) ? 'checked' : ''} ${missingActor || Boolean(quirkBlockReason) || bindingInvalid ? 'disabled' : ''}>
                            <span><strong>${escapeHtml(actorName || '未绑定角色')}</strong> · ${escapeHtml(fieldLabel)}</span>
                        </label>
                        <p><strong>模型归纳规则</strong>　${escapeHtml(item.rule)}</p>
                        <blockquote><strong>原卡引文</strong>　${escapeHtml(item.quote)}</blockquote>
                        ${missingActor ? '<p class="writing-director-hint is-warning">该角色已不在当前作品绑定列表中，无法写入。</p>' : ''}
                    </li>`;
            }).join('')}
        </ol>
        ${quirkBlockReason ? `<p class="writing-director-hint is-warning" data-starter-card="quirk-blocked" role="status">${escapeHtml(quirkBlockReason)}</p>` : ''}
        ${quirkPreview ? `
            <div class="writing-starter-card-confirm" data-starter-card="quirk-preview" role="region" aria-label="口癖合并预览">
                ${quirkPreview.changedNotice ? `<p class="writing-director-hint is-warning" role="status">${escapeHtml(quirkPreview.changedNotice)}</p>` : ''}
                ${quirkPreview.entries.map(entry => `
                    <div class="writing-details">
                        <strong>${escapeHtml(entry.actorName)}</strong>
                        ${entry.added.length ? `<pre class="writing-context-text">${escapeHtml(entry.nextText)}</pre>` : ''}
                        ${entry.skippedDuplicate.length ? `<p class="writing-muted">已跳过 ${formatNumber(entry.skippedDuplicate.length)} 条重复口癖。</p>` : ''}
                        ${entry.rejected.map(rej => `<p class="writing-director-hint is-warning">${escapeHtml(rej.rule)}：${escapeHtml(rej.reason)}</p>`).join('')}
                    </div>`).join('')}
                <div class="row-actions">
                    <button type="button" class="primary-button compact-button" data-starter-card-action="quirk-confirm" ${quirkPreview.hasApplicable ? '' : 'disabled'}>确认写入角色语癖</button>
                    <button type="button" class="secondary-button compact-button" data-starter-card-action="quirk-cancel">取消</button>
                </div>
            </div>` : `
            <div class="row-actions">
                <button type="button" class="secondary-button compact-button" data-starter-card-action="adopt-quirks" ${!selectedQuirks.size || Boolean(quirkBlockReason) || bindingInvalid ? 'disabled' : ''}>合并到角色语癖</button>
            </div>`}` : '<p class="writing-muted">暂无通过原卡核验的角色口癖建议。</p>';

    return `
        <div class="writing-starter-card-box" data-starter-card="result">
            <div class="writing-starter-card-bar">
                <h3 class="writing-audit-title">起稿卡结果</h3>
                <div class="row-actions">
                    <button type="button" class="secondary-button compact-button" data-starter-card-action="open">重新预览</button>
                    <button type="button" class="secondary-button compact-button" data-starter-card-action="close">关闭</button>
                </div>
            </div>
            ${bindingInvalid ? '<p class="writing-director-hint is-warning" role="status">作品、分支、场景或角色绑定已变化，此起稿卡已不可采纳，请重新生成。</p>' : ''}
            ${rejectedTotal > 0 ? `<p class="writing-director-hint is-warning" data-starter-card="rejected" role="status">已自动过滤 ${formatNumber(rejectedTotal)} 条无原句依据或超限的建议。</p>` : ''}
            ${notice ? `<p class="writing-muted" data-starter-card="status" role="status">${escapeHtml(notice)}</p>` : ''}
            ${error ? `<div class="writing-error" data-starter-card="error" role="alert">${escapeHtml(error)}</div>` : ''}

            <section class="writing-details writing-starter-card-section" data-starter-card="block-hooks" aria-label="开头建议">
                <h4 class="writing-starter-card-heading">1. 开头建议（${formatNumber(result.hooks.length)} 组）</h4>
                ${strictPov ? `<p class="writing-director-hint is-warning" data-starter-card="strict-hook">${escapeHtml(STARTER_STRICT_HOOK_REMINDER)}</p>` : ''}
                <ol class="writing-audit-issues">${hooksHtml}</ol>
                ${canUndoHook ? '<div class="row-actions"><button type="button" class="secondary-button compact-button" data-starter-card-action="undo-hook">撤销采纳</button></div>' : ''}
            </section>

            <section class="writing-details writing-starter-card-section" data-starter-card="block-beats" aria-label="节拍建议">
                <h4 class="writing-starter-card-heading">2. 节拍建议（${formatNumber(result.beats.length)} 条）</h4>
                ${strictPov && !pendingBeatConfirm ? `<p class="writing-director-hint is-warning" data-starter-card="strict-beat">${escapeHtml(STARTER_STRICT_BEAT_WARNING)}</p>` : ''}
                ${beatsHtml}
            </section>

            <section class="writing-details writing-starter-card-section" data-starter-card="block-quirks" aria-label="角色口癖建议">
                <h4 class="writing-starter-card-heading">3. 角色口癖（${formatNumber(result.quirks.length)} 条）</h4>
                <p class="writing-muted" data-starter-card="quirk-note"><strong>引文已核对原卡，规则为模型归纳</strong></p>
                ${strictPov ? `<p class="writing-director-hint is-warning" data-starter-card="strict-quirk">${escapeHtml(STARTER_STRICT_QUIRK_REMINDER)}</p>` : ''}
                ${quirksHtml}
            </section>
        </div>`;
}

export function renderStarterCardBody(state) {
    if (!state) return '';
    if (state.phase === 'idle') {
        if (!state.error && !state.notice) return '';
        return `
            <div class="writing-starter-card-box" data-starter-card="idle-feedback">
                ${state.notice ? `<p class="writing-muted" data-starter-card="status" role="status">${escapeHtml(state.notice)}</p>` : ''}
                ${state.error ? `<div class="writing-error" data-starter-card="error" role="alert">${escapeHtml(state.error)}</div>` : ''}
            </div>`;
    }
    if (state.phase === 'loading-preview') {
        return `
            <div class="writing-starter-card-box">
                <p class="writing-muted" role="status">正在读取作品与角色卡摘要（仅本地读取，不调用模型）…</p>
                <div class="row-actions">
                    <button type="button" class="secondary-button" data-starter-card-action="close">取消</button>
                </div>
            </div>`;
    }
    if (state.phase === 'preview' && state.preview) {
        return renderPreviewBody(state);
    }
    if (state.phase === 'running' || state.phase === 'unknown') {
        return `
            <div class="writing-starter-card-box" data-starter-card="progress">
                <p class="writing-muted" data-starter-card="status" role="status">
                    ${state.phase === 'unknown'
                        ? (state.stopping ? '停止请求尚未确认，请点击「检查状态」，不会重复发送。' : '本次生成结果尚未确认，请点击「检查状态」，不会重复发送。')
                        : state.stopping ? '正在停止起稿卡生成…' : '正在生成起稿卡…'}
                </p>
                ${state.error ? `<div class="writing-error" data-starter-card="error" role="alert">${escapeHtml(state.error)}</div>` : ''}
                <div class="row-actions">
                    ${state.phase === 'unknown' ? '<button type="button" class="primary-button" data-starter-card-action="resume">检查状态</button>' : ''}
                    <button type="button" class="secondary-button" data-starter-card-action="stop" ${state.stopping ? 'disabled' : ''}>停止</button>
                </div>
            </div>`;
    }
    if (state.phase === 'ready' && state.result) {
        return renderResultBody(state);
    }
    return '';
}
