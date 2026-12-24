import {
    VOICE_ALLOW_ITEM_MAX_CHARS,
    VOICE_ANCHOR_MAX_CHARS,
    VOICE_QUIRK_MAX_CHARS,
    countVoiceChars,
} from '../../shared/conversation/writing-voice.js';
import { escapeHtml } from '../core/utils.js';

function safeCount(text) {
    const count = countVoiceChars(typeof text === 'string' ? text : '');
    return Number.isFinite(count) ? count : 0;
}

export function renderVoicePanel() {
    return `
        <details class="writing-audit-more" data-voice="panel">
            <summary>文风与角色语癖</summary>
            <div class="writing-details" data-voice="body"></div>
        </details>`;
}

export function renderVoicePanelBody({ voiceState, characters = [], error = '', notice = '' } = {}) {
    if (!voiceState) {
        return '<p class="writing-muted">打开作品后可配置文风参考样段、角色语癖与放行词。</p>';
    }
    if (voiceState.legacy) {
        return `
            <p class="writing-director-hint is-warning" role="status">
                当前作品包含旧版文风扩展数据，未自动覆盖。你可以保留原样，或重置为新版文风卡。
            </p>
            <div class="row-actions">
                <button type="button" class="secondary-button" data-voice-action="keep-legacy">保留原样</button>
                <button type="button" class="secondary-button" data-voice-action="reset-legacy">重置为新版文风卡</button>
            </div>
            ${notice ? `<p class="writing-director-hint" data-voice="status" role="status">${escapeHtml(notice)}</p>` : '<p class="writing-director-hint" data-voice="status" role="status"></p>'}`;
    }

    const { anchor, quirks, allow } = voiceState.voice;
    const anchorCount = safeCount(anchor.text);
    const quirkMap = new Map(quirks.map(item => [item.actorId, item.text]));

    const quirkFields = characters.length
        ? characters.map(({ id, name }) => {
            const text = quirkMap.get(id) || '';
            const count = safeCount(text);
            return `
                <label class="field-label">
                    <span>${escapeHtml(name)} <small data-voice-quirk-count="${escapeHtml(id)}">${count}/${VOICE_QUIRK_MAX_CHARS}</small></span>
                    <textarea class="text-input" rows="2" data-voice-quirk="${escapeHtml(id)}" placeholder="记录该角色的口癖、措辞习惯或对话节奏…">${escapeHtml(text)}</textarea>
                </label>`;
        }).join('')
        : '<p class="writing-muted">当前作品尚未绑定角色，添加角色后可在此配置角色语癖。</p>';

    const allowChips = allow.length
        ? `<div class="writing-voice-chips" data-voice="allow-list">${allow.map(word => `
            <span class="writing-kind">
                <span>${escapeHtml(word)}</span>
                <button type="button" class="writing-link" data-voice-remove-allow="${escapeHtml(word)}" aria-label="移除放行词 ${escapeHtml(word)}">×</button>
            </span>`).join('')}</div>`
        : '<p class="writing-muted" data-voice="allow-list">暂无放行词。</p>';

    const statusText = error || notice;
    return `
        <label class="field-label">
            <span>文风参考样段 <small data-voice="anchor-count">${anchorCount}/${VOICE_ANCHOR_MAX_CHARS}</small></span>
            <textarea class="text-input" rows="4" data-voice-field="anchor-text" placeholder="粘贴一段代表本作句式、节奏与叙述距离的样段（仅模仿文风，不采用其中事实）…">${escapeHtml(anchor.text)}</textarea>
        </label>
        <label class="checkbox-label">
            <input type="checkbox" data-voice-field="anchorPublic" ${anchor.public ? 'checked' : ''}>
            <span>允许在严格视点与公开重写中携带该样段</span>
        </label>
        <p class="writing-muted">未勾选时，严格视点角色演绎和无角色严格重写都不会收到该样段，以防泄露幕后信息。</p>
        <div class="writing-details">
            <strong>角色语癖</strong>
            ${quirkFields}
        </div>
        <div class="writing-details">
            <strong>放行词（仅本地文风体检使用，绝不发给模型）</strong>
            <div class="row-actions">
                <input type="text" class="text-input" data-voice-field="allow-input" placeholder="输入单行放行词…" maxlength="${VOICE_ALLOW_ITEM_MAX_CHARS}">
                <button type="button" class="secondary-button" data-voice-action="add-allow">添加</button>
            </div>
            ${allowChips}
        </div>
        <p class="writing-director-hint${error ? ' is-warning' : ''}" data-voice="status" role="status">${escapeHtml(statusText)}</p>`;
}

export function renderBridgeStarterSlot() {
    return `
        <details class="writing-audit-more" data-starter="panel" hidden>
            <summary>角色卡开场白与语癖带入（纯本地）</summary>
            <div class="writing-details" data-starter="body"></div>
        </details>`;
}

export function renderStarterWarnings(selected) {
    const macroBadges = selected?.residualMacros?.length
        ? `<p class="writing-director-hint is-warning">检测到未替换宏：${selected.residualMacros.map(token => `<span class="writing-kind">${escapeHtml(token)}</span>`).join(' ')}</p>`
        : '';

    const secondPersonHint = selected?.hasSecondPerson
        ? '<p class="writing-muted">提示：该开场白含第二人称「你」称呼，可按需在正文中手动调整（不会自动改写原文）。</p>'
        : '';

    return macroBadges + secondPersonHint;
}

export function renderBridgeStarterBody({
    loading = false,
    error = '',
    starter = null,
    selectedValue = '',
    userName = '',
    fillTitle = false,
    fillBrief = false,
    selectedSamples = new Set(),
} = {}) {
    if (loading) {
        return '<p class="writing-director-hint" role="status">正在读取角色卡开场白与对话样例…</p>';
    }
    if (error) {
        return `
            <p class="writing-director-hint is-warning" role="status">${escapeHtml(error)}</p>
            <button type="button" class="secondary-button" data-starter-action="retry">重新读取</button>`;
    }
    if (!starter) {
        return '<p class="writing-muted">未读取到可用的角色卡开场白。</p>';
    }

    const greetings = starter.greetings || [];
    const selected = selectedValue === ''
        ? null
        : greetings.find(item => String(item.index) === String(selectedValue)) || null;

    const options = [
        `<option value="" ${selectedValue === '' ? 'selected' : ''}>空白开始</option>`,
        ...greetings.map(item => `
            <option value="${escapeHtml(String(item.index))}" ${String(selectedValue) === String(item.index) ? 'selected' : ''}>${escapeHtml(item.label)}</option>`),
    ].join('');

    const previewHtml = selected
        ? `<pre class="writing-context-text" data-starter="preview">${escapeHtml(selected.text)}</pre>`
        : '<p class="writing-muted" data-starter="preview">当前选择「空白开始」，不会向开篇正文写入开场白。</p>';

    const sampleItems = starter.dialogueSamples?.length
        ? `
            <div class="writing-details">
                <strong>对话样例（创建作品后二次确认写入角色语癖卡）</strong>
                ${starter.dialogueSamples.map((sample, index) => `
                    <label class="checkbox-label">
                        <input type="checkbox" data-starter-sample="${index}" ${selectedSamples.has(index) ? 'checked' : ''}>
                        <span>${escapeHtml(sample)}</span>
                    </label>`).join('')}
            </div>`
        : '';

    return `
        <div class="writing-fields">
            <label class="field-label">
                <span>开场白选择</span>
                <select class="select-input" data-starter-field="greeting">${options}</select>
            </label>
            <label class="field-label">
                <span>{{user}} 称呼（本地替换）</span>
                <input type="text" class="text-input" data-starter-field="user-name" value="${escapeHtml(userName)}" placeholder="留空或填写称呼">
            </label>
        </div>
        ${previewHtml}
        <div data-starter="warnings">${renderStarterWarnings(selected)}</div>
        <div class="writing-details">
            ${starter.suggestedTitle ? `
                <label class="checkbox-label">
                    <input type="checkbox" data-starter-field="fill-title" ${fillTitle ? 'checked' : ''}>
                    <span>带入作品标题（${escapeHtml(starter.suggestedTitle)}）</span>
                </label>` : ''}
            ${starter.suggestedBrief ? `
                <label class="checkbox-label">
                    <input type="checkbox" data-starter-field="fill-brief" ${fillBrief ? 'checked' : ''}>
                    <span>带入创作简述（来自角色卡场景设定）</span>
                </label>` : ''}
        </div>
        ${sampleItems}`;
}

export function renderPostCreateQuirkBanner({ actorName = '', proposedText = '', busy = false, error = '' } = {}) {
    return `
        <div class="writing-banner" role="region" aria-label="写入角色语癖卡" data-post-quirk="banner">
            <p><strong>是否将所选对话样例写入「${escapeHtml(actorName)}」的角色语癖卡？</strong></p>
            <pre class="writing-context-text">${escapeHtml(proposedText)}</pre>
            ${error ? `<p class="writing-director-hint is-warning" role="status">${escapeHtml(error)}</p>` : ''}
            <div class="row-actions">
                <button type="button" class="primary-button" data-post-quirk-action="confirm" ${busy ? 'disabled' : ''}>确认写入角色语癖卡</button>
                <button type="button" class="secondary-button" data-post-quirk-action="dismiss" ${busy ? 'disabled' : ''}>暂不写入</button>
            </div>
        </div>`;
}
