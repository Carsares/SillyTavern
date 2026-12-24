import { escapeHtml, formatNumber } from '../core/utils.js';

const BUNDLE_KIND_LABELS = {
    character: '角色卡封包',
    'character-with-books': '角色卡与世界书封包',
    lorebook: '独立世界书封包',
};

const STATUS_LABELS = {
    create: '新建入库',
    identical: '同内容复用',
    conflict: '存在同名冲突',
    skipped: '已跳过（不导入）',
    stripped: '已剥离（不入库）',
};

const CONFLICT_REASON_LABELS = {
    'local-exists': '本地酒馆库中已存在同名但内容不同的文件，不可静默覆盖。',
    'intra-bundle': '同一封包内存在同名但内容不同的世界书。',
    'rename-target-exists': '所填新名称与本地已有文件或同批素材重名，请更换名称。',
};

const BLOCKED_CODE_LABELS = {
    position_before_an: '位置 2（作者注释前 before_an，不支持，不会静默降级为位置 0）',
    position_after_an: '位置 3（作者注释后 after_an，不支持，不会静默降级为位置 0）',
    delay_until_recursion: '递归延迟（delayUntilRecursion，不支持）',
    incompatible_regex_key: '不兼容的正则关键词',
};

function renderSpecLabel(character) {
    if (character.spec === 'chara_card_v3') return `CCv3 (${character.specVersion || '3.0'})`;
    if (character.spec === 'chara_card_v2') return `CCv2 (${character.specVersion || '2.0'})`;
    return `${character.spec || '未知规格'}`;
}

function renderAvatarSummary(character) {
    if (character.hasAvatar) {
        const dims = character.avatarDimensions
            ? `${formatNumber(character.avatarDimensions.width)}×${formatNumber(character.avatarDimensions.height)}`
            : '已校验';
        return `清洁 PNG 头像（${dims}，入库前自动重编码）`;
    }
    return '无头像（入库时自动生成 48×48 纯色占位图）';
}

function renderConflictControl({ kind, key, originalName, existingName, conflictType, decision, busy }) {
    const action = decision?.action || 'cancel';
    const targetName = typeof decision?.targetName === 'string' ? decision.targetName : '';
    const reason = CONFLICT_REASON_LABELS[conflictType] || '存在同名冲突，请选择处理方式。';
    const disabled = busy ? 'disabled' : '';
    const kindLabel = kind === 'character' ? '角色卡' : '世界书';
    const attr = `data-bridge-decision-kind="${escapeHtml(kind)}" data-bridge-decision-key="${escapeHtml(key)}"`;

    return `
        <div class="writing-bridge-conflict" data-bridge-conflict="${escapeHtml(key)}">
            <div class="writing-bridge-conflict-head">
                <strong>${kindLabel}冲突 · ${escapeHtml(originalName)}</strong>
                ${existingName ? `<span class="writing-muted">本地已有：${escapeHtml(existingName)}</span>` : ''}
            </div>
            <p class="writing-muted">${escapeHtml(reason)}</p>
            <label class="field-label">
                <span>冲突处理方式</span>
                <select class="select-input" data-bridge-decision-action ${attr} ${disabled} aria-label="${escapeHtml(`${kindLabel} ${originalName} 冲突处理方式`)}">
                    <option value="cancel" ${action === 'cancel' ? 'selected' : ''}>暂不处理（取消 / 阻止提交）</option>
                    <option value="rename" ${action === 'rename' ? 'selected' : ''}>重命名入库</option>
                    <option value="skip" ${action === 'skip' ? 'selected' : ''}>跳过此项（不导入，也不绑定本地同名素材）</option>
                </select>
            </label>
            <label class="field-label" data-bridge-rename-wrap ${action === 'rename' ? '' : 'hidden'}>
                <span>新名称（不含扩展名）</span>
                <input
                    type="text"
                    class="text-input"
                    data-bridge-decision-name
                    ${attr}
                    value="${escapeHtml(targetName)}"
                    placeholder="${escapeHtml(`例如：${originalName} Renamed`)}"
                    maxlength="128"
                    aria-label="${escapeHtml(`${kindLabel} ${originalName} 新名称`)}"
                    ${action === 'rename' ? '' : 'disabled'}
                    ${disabled}
                >
            </label>
            <p class="writing-muted">提示：选择「跳过此项」后不会覆盖本地同名文件，新建作品时也绝不会自动绑定本地同名${kindLabel}。</p>
        </div>`;
}

function renderBlockedEntriesSection(blockedEntries) {
    if (!Array.isArray(blockedEntries) || blockedEntries.length === 0) return '';
    const rows = blockedEntries.map(item => {
        const codes = Array.isArray(item.codes)
            ? item.codes.map(code => BLOCKED_CODE_LABELS[code] || code).join('；')
            : '';
        const regexText = Array.isArray(item.incompatibleRegexKeys) && item.incompatibleRegexKeys.length
            ? `<small>不兼容正则：${escapeHtml(item.incompatibleRegexKeys.join('、'))}</small>`
            : '';
        const stateLabel = item.resolved ? '已按选项跳过' : '待确认跳过（阻断提交）';
        return `
            <li class="writing-bridge-blocked-item ${item.resolved ? 'is-resolved' : 'is-blocked'}">
                <strong>${escapeHtml(item.bookName || item.bookKey)} · #${formatNumber(item.entryIndex)} ${escapeHtml(item.comment || '未命名条目')}</strong>
                <span class="writing-kind">${escapeHtml(stateLabel)}</span>
                <p class="writing-muted">${escapeHtml(codes)}</p>
                ${regexText}
            </li>`;
    }).join('');

    return `
        <section class="writing-bridge-section" aria-label="受阻或不兼容条目">
            <h4>受阻条目（需显式确认跳过）</h4>
            <ul class="writing-audit-issues writing-bridge-list">${rows}</ul>
        </section>`;
}

/**
 * Compact launcher containing trigger button, hidden `.hp-tavern.json` file input,
 * and `[data-bridge="panel"]` container.
 * Reusable on both the work-list screen and `[data-writing-bridge-slot]` in `#writing-panel-sources`.
 */
export function renderBridgeLauncher({ collapsible = false } = {}) {
    const body = `
        <div class="writing-bridge-launcher" data-bridge="launcher">
            <div class="row-actions writing-bridge-trigger-row">
                <button type="button" class="secondary-button" data-bridge-action="pick">
                    <i class="fa-solid fa-file-import" aria-hidden="true"></i> 导入酒馆素材包
                </button>
                <span class="writing-muted">支持 .hp-tavern.json 角色卡与 V3 世界书交接包，先预检再入库。</span>
            </div>
            <input type="file" hidden accept=".json,.hp-tavern.json" data-bridge-file aria-label="酒馆素材包 JSON">
            <div class="writing-bridge-panel-host" data-bridge="panel"></div>
        </div>`;

    if (collapsible) {
        return `
            <details class="writing-audit-more" data-bridge="details">
                <summary>跨站素材包导入（.hp-tavern.json）</summary>
                ${body}
            </details>`;
    }
    return body;
}

/**
 * Render an error/status-only panel when no valid preview is available (e.g. rejected bundle or loading).
 */
export function renderBridgeStatusPanel({ fileName = '', status = '', error = '', busy = false, recoverable = false } = {}) {
    return `
        <div class="writing-bridge-panel" role="region" aria-label="素材包导入状态">
            ${fileName ? `<div class="writing-bridge-header"><strong>素材包 · ${escapeHtml(fileName)}</strong></div>` : ''}
            <p class="writing-muted" data-bridge="status" role="status">${escapeHtml(status)}</p>
            ${error ? `<div class="writing-error" data-bridge="error" role="alert">${escapeHtml(error)}</div>` : '<div data-bridge="error" hidden></div>'}
            <div class="row-actions">
                ${recoverable ? `<button type="button" class="secondary-button" data-bridge-action="recover" ${busy ? 'disabled' : ''}>检查导入结果</button>` : ''}
                <button type="button" class="secondary-button" data-bridge-action="cancel">${busy ? '取消' : '关闭'}</button>
            </div>
        </div>`;
}

/**
 * Render full independent bridge preview with character/book summaries, blocked entries,
 * separated character options, conflict controls, and fresh-token gated actions.
 */
export function renderBridgePreview(preview, state = {}) {
    const busy = Boolean(state.busy);
    const staleOptions = Boolean(state.staleOptions);
    const options = state.options || preview?.options || {};
    const decisions = state.decisions || preview?.decisions || { books: {} };
    const statusText = state.status
        || (staleOptions
            ? '选项或冲突决策已修改，请先点击「应用选项并重新预检」刷新预检凭据后再确认导入。'
            : preview.canCommit
                ? '预检通过，未发现阻断项，可确认导入到酒馆库。'
                : '存在未解决的冲突或受阻条目，请调整下方选项或冲突处理后重新预检。');
    const errorText = state.error || '';
    const recoverable = Boolean(state.recoverableClientRequestId);
    const canConfirm = Boolean(preview.canCommit) && !staleOptions && !busy;
    const disabled = busy ? 'disabled' : '';

    const kindLabel = BUNDLE_KIND_LABELS[preview.bundleKind] || preview.bundleKind || '素材包';
    const character = preview.character;
    const books = Array.isArray(preview.books) ? preview.books : [];
    const blockedEntries = Array.isArray(preview.blockedEntries) ? preview.blockedEntries : [];
    const notices = Array.isArray(preview.notices) ? preview.notices : [];
    const hasUnsupportedBlocked = blockedEntries.some(item => Array.isArray(item.codes) && item.codes.some(c => c !== 'incompatible_regex_key'));
    const hasRegexBlocked = blockedEntries.some(item => Array.isArray(item.codes) && item.codes.includes('incompatible_regex_key'));

    const characterHtml = character ? `
        <section class="writing-bridge-section" aria-label="角色卡摘要">
            <h4>角色卡</h4>
            <div class="writing-bridge-item">
                <div class="writing-bridge-item-head">
                    <strong>${escapeHtml(character.originalName)}</strong>
                    <span class="writing-kind">${escapeHtml(renderSpecLabel(character))}</span>
                    <span class="writing-kind">${escapeHtml(STATUS_LABELS[character.status] || character.status)}</span>
                </div>
                <p class="writing-muted">头像：${escapeHtml(renderAvatarSummary(character))}</p>
                ${character.finalFilename ? `<p class="writing-muted">目标文件：${escapeHtml(character.finalFilename)}</p>` : ''}
            </div>
        </section>` : '';

    const booksHtml = books.length ? `
        <section class="writing-bridge-section" aria-label="世界书列表">
            <h4>世界书（${formatNumber(books.length)} 本）</h4>
            <ul class="writing-audit-issues writing-bridge-list">
                ${books.map(book => {
                    const sourceLabel = book.source === 'embedded' ? '角色内嵌书' : '独立关联书';
                    const featureText = Array.isArray(book.v3Features) && book.v3Features.length
                        ? `V3 特性：${book.v3Features.join('、')}`
                        : '';
                    return `
                        <li class="writing-bridge-item">
                            <div class="writing-bridge-item-head">
                                <strong>${escapeHtml(book.originalName)}</strong>
                                <span class="writing-kind">${escapeHtml(sourceLabel)}</span>
                                <span class="writing-kind">${escapeHtml(STATUS_LABELS[book.status] || book.status)}</span>
                            </div>
                            <p class="writing-muted">共 ${formatNumber(book.totalEntries)} 条 · 将保留 ${formatNumber(book.keptEntries)} 条${book.skippedEntries ? ` · 跳过 ${formatNumber(book.skippedEntries)} 条` : ''}${book.finalName && book.finalName !== book.originalName ? ` · 入库名：${escapeHtml(book.finalName)}` : ''}</p>
                            ${featureText ? `<small>${escapeHtml(featureText)}</small>` : ''}
                        </li>`;
                }).join('')}
            </ul>
        </section>` : '';

    // Show conflict controls for every unresolved conflict AND any item with a non-empty user decision so the user can revise it.
    const conflictControls = [];
    if (character && (character.status === 'conflict' || decisions.character)) {
        conflictControls.push(renderConflictControl({
            kind: 'character',
            key: 'character',
            originalName: character.originalName,
            existingName: character.existingFilename || '',
            conflictType: character.conflictType || 'local-exists',
            decision: decisions.character,
            busy,
        }));
    }
    for (const book of books) {
        const bookDecision = decisions.books?.[book.bookKey];
        if (book.status === 'conflict' || bookDecision) {
            conflictControls.push(renderConflictControl({
                kind: 'worldbook',
                key: book.bookKey,
                originalName: book.originalName,
                existingName: book.existingName || '',
                conflictType: book.conflictType || 'local-exists',
                decision: bookDecision,
                busy,
            }));
        }
    }

    const conflictsHtml = conflictControls.length ? `
        <section class="writing-bridge-section" aria-label="同名冲突处理">
            <h4>同名冲突处理</h4>
            <div class="writing-bridge-conflicts">${conflictControls.join('')}</div>
        </section>` : '';

    const noticesHtml = notices.length ? `
        <section class="writing-bridge-section" aria-label="独立重验提示">
            <h4>兼容性与导入提示</h4>
            <ul class="writing-notices">${notices.map(note => `<li>${escapeHtml(note)}</li>`).join('')}</ul>
        </section>` : '';

    const recommended = preview.recommendedWorkOptions || {};
    const recommendedHints = [];
    if (recommended.useWritingWorldInfo) recommendedHints.push('启用酒馆高级世界书');
    if (recommended.useWritingTiming) recommendedHints.push('按采纳步数计时');
    if (recommended.basicCharactersOnly) recommendedHints.push('只取角色基础资料');

    return `
        <div class="writing-bridge-panel" role="region" aria-label="素材包导入预检">
            <div class="writing-bridge-header">
                <strong>预检结果 · ${escapeHtml(kindLabel)}</strong>
                ${state.fileName ? `<span class="writing-muted">${escapeHtml(state.fileName)}</span>` : ''}
            </div>
            ${characterHtml}
            ${booksHtml}
            ${renderBlockedEntriesSection(blockedEntries)}
            ${conflictsHtml}
            <section class="writing-bridge-section writing-bridge-options" aria-label="导入与建稿选项">
                <h4>导入选项</h4>
                ${(hasUnsupportedBlocked || options.skipUnsupportedEntries) ? `
                    <label class="writing-check">
                        <input type="checkbox" data-bridge-option="skipUnsupportedEntries" ${options.skipUnsupportedEntries ? 'checked' : ''} ${disabled}>
                        <span>跳过不支持的位置/递归条目</span>
                    </label>
                    <p class="writing-muted">显式跳过位置 2（before_an）、位置 3（after_an）及 delayUntilRecursion 条目，不将其静默改为位置 0。</p>` : ''}
                ${(hasRegexBlocked || options.skipIncompatibleRegex) ? `
                    <label class="writing-check">
                        <input type="checkbox" data-bridge-option="skipIncompatibleRegex" ${options.skipIncompatibleRegex ? 'checked' : ''} ${disabled}>
                        <span>跳过不兼容的正则条目/关键词</span>
                    </label>
                    <p class="writing-muted">显式跳过两端引擎不兼容的正则关键词（若条目失去全部主关键词且非常驻则跳过该条目）。</p>` : ''}
                ${character ? `
                    <label class="writing-check">
                        <input type="checkbox" data-bridge-option="stripCharacterExtras" ${options.stripCharacterExtras ? 'checked' : ''} ${disabled}>
                        <span>入库时剥离扩展与内嵌世界书（修改保存到酒馆库的角色卡）</span>
                    </label>
                    <label class="writing-check">
                        <input type="checkbox" data-bridge-option="basicCharactersOnly" ${options.basicCharactersOnly ? 'checked' : ''} ${disabled}>
                        <span>建稿时仅用角色基础资料（保留酒馆库完整卡，建稿不使用扩展与自动关联书）</span>
                    </label>` : ''}
                ${recommendedHints.length ? `<p class="writing-muted">建稿推荐设置：${escapeHtml(recommendedHints.join('、'))}</p>` : ''}
            </section>
            ${noticesHtml}
            <p class="writing-muted" data-bridge="status" role="status">${escapeHtml(statusText)}</p>
            ${errorText ? `<div class="writing-error" data-bridge="error" role="alert">${escapeHtml(errorText)}</div>` : '<div data-bridge="error" hidden></div>'}
            <div class="row-actions writing-bridge-actions">
                <button type="button" class="secondary-button" data-bridge-action="repreview" ${disabled}>应用选项并重新预检</button>
                <button type="button" class="primary-button" data-bridge-action="confirm" ${canConfirm ? '' : 'disabled'}>确认导入到酒馆库</button>
                ${recoverable ? `<button type="button" class="secondary-button" data-bridge-action="recover" ${disabled}>检查导入结果</button>` : ''}
                <button type="button" class="secondary-button" data-bridge-action="cancel">取消</button>
            </div>
        </div>`;
}

/**
 * Render committed import receipt with exact imported/reused/skipped IDs and explicit New Work button.
 */
export function renderBridgeReceipt(receipt) {
    const importedChar = receipt?.importedCharacterId || '';
    const importedBooks = Array.isArray(receipt?.importedWorldbookIds) ? receipt.importedWorldbookIds : [];
    const skippedIds = Array.isArray(receipt?.skippedIds) ? receipt.skippedIds : [];
    const notices = Array.isArray(receipt?.notices) ? receipt.notices : [];
    const reusedChar = receipt?.reusedIds?.character || '';
    const reusedBooks = new Set(Array.isArray(receipt?.reusedIds?.worldbooks) ? receipt.reusedIds.worldbooks : []);
    const hasImportedAssets = Boolean(importedChar || importedBooks.length);

    return `
        <div class="writing-bridge-panel writing-bridge-receipt" role="region" aria-label="素材包导入回执">
            <div class="writing-bridge-header">
                <strong><i class="fa-solid fa-circle-check" aria-hidden="true"></i> 已导入到酒馆库</strong>
                ${receipt?.receiptId ? `<span class="writing-muted">回执：${escapeHtml(receipt.receiptId)}</span>` : ''}
            </div>
            <dl class="writing-bridge-summary-list">
                <div>
                    <dt>角色卡</dt>
                    <dd>${importedChar
                        ? `${escapeHtml(importedChar)}${reusedChar === importedChar ? '（同内容复用）' : ''}`
                        : '无'}</dd>
                </div>
                <div>
                    <dt>世界书</dt>
                    <dd>${importedBooks.length
                        ? importedBooks.map(name => `${escapeHtml(name)}${reusedBooks.has(name) ? '（同内容复用）' : ''}`).join('、')
                        : '无'}</dd>
                </div>
                ${skippedIds.length ? `
                <div>
                    <dt>已跳过</dt>
                    <dd>${skippedIds.map(id => escapeHtml(id)).join('、')}</dd>
                </div>` : ''}
            </dl>
            ${notices.length ? `<ul class="writing-notices">${notices.map(note => `<li>${escapeHtml(note)}</li>`).join('')}</ul>` : ''}
            <p class="writing-muted" data-bridge="status" role="status">素材已写入当前账号酒馆库。新建作品为独立步骤，如后续建稿失败可直接重试，无需重复导入。</p>
            <div class="row-actions writing-bridge-actions">
                ${hasImportedAssets ? '<button type="button" class="primary-button" data-bridge-action="create-work">用导入素材新建作品</button>' : ''}
                <button type="button" class="secondary-button" data-bridge-action="dismiss">完成</button>
            </div>
        </div>`;
}
