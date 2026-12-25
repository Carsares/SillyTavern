import {
    MAX_PIN_MEMORY_SCENES,
    MUTEABLE_CATEGORIES,
    SLIM_MODE_MUTES,
} from '../../shared/conversation/writing-overrides.js';
import { escapeHtml, formatNumber } from '../core/utils.js';

const SCOPE_LABELS = {
    director: '导演',
    review: '审稿',
};

const SLIM_PRESETS = [
    ['none', '默认'],
    ['balanced', '均衡瘦身'],
    ['compact', '极简瘦身'],
];

const CATEGORY_LABELS = {
    voice: '文风与语癖参考',
    taste: '个人口味标尺',
    memory: '前情记忆',
    world: '世界书',
};

export function renderBudgetFuelBar(scope) {
    const label = SCOPE_LABELS[scope] || '创作';
    return `
        <div class="writing-fuel-wrap" data-writing-budget-wrap="${escapeHtml(scope)}">
            <button type="button" class="writing-fuel-bar" data-writing-budget-bar="${escapeHtml(scope)}" aria-haspopup="dialog" aria-expanded="false" aria-label="${escapeHtml(label)}发送前上下文预检">
                <span class="writing-fuel-label" data-budget-label>预检上下文</span>
                <span class="writing-fuel-gauge" aria-hidden="true"><span class="writing-fuel-fill" data-budget-fill style="width:0%"></span></span>
            </button>
            <div class="writing-budget-drift" data-budget-drift="${escapeHtml(scope)}" role="status" hidden></div>
        </div>`;
}

export function formatFuelBarSummary({ preview, loading, error, hasOverrides }) {
    if (loading) {
        return { text: '正在预检上下文…', pct: 0, warning: false };
    }
    if (error && !preview) {
        return { text: '预检上下文（点击重试）', pct: 0, warning: true };
    }
    if (!preview) {
        return {
            text: hasOverrides ? '预检上下文 · 已设覆写' : '预检上下文',
            pct: 0,
            warning: Boolean(hasOverrides),
        };
    }
    const { usedTokens = 0, workingBudget = 0, overBudget = false, clippedCount = 0 } = preview.budget || {};
    const omittedBudget = preview.omittedSummary?.budget?.total || 0;
    const pct = workingBudget > 0 ? Math.min(100, Math.round((usedTokens / workingBudget) * 100)) : 100;
    const tags = [];
    if (overBudget || omittedBudget > 0) tags.push('预算偏紧');
    else if (clippedCount > 0) tags.push('已裁剪');
    if (hasOverrides) tags.push('已覆写');
    const suffix = tags.length ? ` · ${tags.join(' / ')}` : '';
    return {
        text: `上下文 ${formatNumber(usedTokens)} / ${formatNumber(workingBudget)} (${pct}%)${suffix}`,
        pct,
        warning: Boolean(overBudget || omittedBudget > 0 || hasOverrides),
    };
}

function blockStatus(block) {
    if (block.included && block.clipped) return { text: '已裁剪', cls: 'is-clipped' };
    if (block.included) return { text: '已纳入', cls: 'is-included' };
    if (block.reason === 'muted') return { text: '已静音', cls: 'is-muted' };
    if (block.reason === 'budget') return { text: '已裁剪', cls: 'is-clipped' };
    return { text: '未纳入', cls: 'is-muted' };
}

function calibrationText(calibration) {
    if (!calibration) return '按保守估算统计上下文占用。';
    if (calibration.calibrated) return `已校准计数（${calibration.method}）`;
    return `估算模式（${calibration.method || 'utf8-conservative-estimate'}）`;
}

export function renderBudgetDrawer({
    scope,
    preview,
    overrides,
    loading,
    error,
    driftNotice,
    dirty,
    hasOverrides,
}) {
    const scopeLabel = SCOPE_LABELS[scope] || '创作';
    const budget = preview?.budget;
    const pct = budget?.workingBudget > 0
        ? Math.min(100, Math.round((budget.usedTokens / budget.workingBudget) * 100))
        : 0;
    const isWarn = Boolean(budget?.overBudget || (preview?.omittedSummary?.budget?.total || 0) > 0);
    const slimMode = overrides?.slimMode || 'none';
    const slimMutedSet = new Set(SLIM_MODE_MUTES[slimMode] || []);
    const explicitMuteSet = new Set(overrides?.muteCategories || []);
    const pinIds = Array.isArray(overrides?.pinMemorySceneIds) ? overrides.pinMemorySceneIds : [];
    const pinSet = new Set(pinIds);
    const pinLimitReached = pinIds.length >= MAX_PIN_MEMORY_SCENES;

    const muteableList = Array.isArray(preview?.muteableCategories) && preview.muteableCategories.length
        ? preview.muteableCategories.filter(item => MUTEABLE_CATEGORIES.includes(item.category))
        : MUTEABLE_CATEGORIES.map(category => ({
            category,
            label: CATEGORY_LABELS[category] || category,
            canMute: true,
            muted: slimMutedSet.has(category) || explicitMuteSet.has(category),
            present: true,
            estimatedTokens: 0,
        }));

    const pins = Array.isArray(preview?.availableMemoryPins) ? preview.availableMemoryPins : [];
    const blocks = Array.isArray(preview?.blocks) ? preview.blocks : [];
    const omittedBudget = preview?.omittedSummary?.budget?.total || 0;
    const omittedMuted = preview?.omittedSummary?.muted ?? blocks.filter(b => b.reason === 'muted').length;

    return `
        <div class="writing-wave5b-backdrop" data-wave5b-backdrop="budget"></div>
        <section class="writing-budget-drawer" data-budget-drawer="${escapeHtml(scope)}" role="dialog" aria-modal="true" aria-labelledby="writing-budget-drawer-title" tabindex="-1">
            <div class="writing-drawer-handle" aria-hidden="true"></div>
            <header class="writing-budget-drawer-head">
                <div>
                    <h2 id="writing-budget-drawer-title">发送前上下文预检</h2>
                    <span class="writing-muted">${escapeHtml(scopeLabel)} · 仅本次生效，不写入作品</span>
                </div>
                <button type="button" class="secondary-button compact-button" data-budget-action="close" aria-label="关闭上下文预检">关闭</button>
            </header>
            <div class="writing-budget-drawer-body">
                ${driftNotice ? `<div class="writing-budget-notice is-warning" data-budget-drift-notice role="status">${escapeHtml(driftNotice)}</div>` : ''}
                ${dirty ? '<p class="writing-director-hint is-warning">当前有未保存修改，预检基于已保存稿件；保存后可再次刷新。</p>' : ''}
                ${error ? `<div class="writing-error" role="alert">${escapeHtml(error)}</div>` : ''}
                ${loading && !preview ? '<p class="writing-muted" role="status">正在向服务器计算发送前上下文…</p>' : ''}
                ${preview ? `
                    <section class="writing-budget-summary ${isWarn ? 'is-warning' : ''}" aria-label="预算概览">
                        <div class="writing-budget-summary-row">
                            <strong>${formatNumber(budget.usedTokens)} / ${formatNumber(budget.workingBudget)}</strong>
                            <span class="writing-muted">硬上限 ${formatNumber(budget.hardInputBudget)} · ${pct}%</span>
                        </div>
                        <div class="writing-fuel-gauge is-large" aria-hidden="true">
                            <span class="writing-fuel-fill ${isWarn ? 'is-warning' : ''}" style="width:${pct}%"></span>
                        </div>
                        <p class="writing-muted">${escapeHtml(calibrationText(preview.calibration))}${loading ? ' · 正在更新…' : ''}</p>
                        ${(omittedBudget > 0 || omittedMuted > 0 || budget.clippedCount > 0) ? `
                            <p class="writing-budget-omitted">
                                ${omittedBudget > 0 ? `预算裁剪 ${formatNumber(omittedBudget)} 项` : ''}
                                ${omittedBudget > 0 && (omittedMuted > 0 || budget.clippedCount > 0) ? ' · ' : ''}
                                ${omittedMuted > 0 ? `已静音 ${formatNumber(omittedMuted)} 项` : ''}
                                ${omittedMuted > 0 && budget.clippedCount > 0 ? ' · ' : ''}
                                ${budget.clippedCount > 0 ? `内容截断 ${formatNumber(budget.clippedCount)} 项` : ''}
                            </p>` : ''}
                    </section>

                    <section class="writing-budget-section" aria-label="瘦身预设">
                        <h3>瘦身预设</h3>
                        <div class="writing-budget-presets" role="group" aria-label="瘦身预设选项">
                            ${SLIM_PRESETS.map(([value, label]) => `
                                <button type="button" class="secondary-button compact-button ${slimMode === value ? 'is-active' : ''}" data-budget-slim="${escapeHtml(value)}" aria-pressed="${slimMode === value ? 'true' : 'false'}" ${loading ? 'disabled' : ''}>${escapeHtml(label)}</button>
                            `).join('')}
                        </div>
                    </section>

                    <section class="writing-budget-section" aria-label="可选静音类别">
                        <h3>可选上下文静音</h3>
                        <p class="writing-muted">仅可选资料可临时静音；人物阵容、作品设定与当前正文始终锁定。</p>
                        <div class="writing-budget-checks">
                            ${muteableList.map(item => {
                                const bySlim = slimMutedSet.has(item.category);
                                const checked = bySlim || explicitMuteSet.has(item.category);
                                return `
                                    <label class="writing-check writing-budget-check">
                                        <input type="checkbox" data-budget-mute="${escapeHtml(item.category)}" ${checked ? 'checked' : ''} ${bySlim || loading ? 'disabled' : ''}>
                                        <span>${escapeHtml(item.label || CATEGORY_LABELS[item.category] || item.category)}</span>
                                        <small class="writing-muted">${bySlim ? '瘦身已静音' : `${formatNumber(item.estimatedTokens || 0)} tok`}</small>
                                    </label>`;
                            }).join('')}
                        </div>
                    </section>

                    <section class="writing-budget-section" aria-label="前情记忆置顶">
                        <h3>前情记忆置顶 <span class="writing-muted" data-budget-pin-count>已置顶 ${pinIds.length} / ${MAX_PIN_MEMORY_SCENES}</span></h3>
                        ${pins.length ? `
                            <div class="writing-budget-checks">
                                ${pins.map(pin => {
                                    const checked = pinSet.has(pin.sceneId);
                                    const disabled = loading || (!checked && pinLimitReached);
                                    return `
                                        <label class="writing-check writing-budget-check">
                                            <input type="checkbox" data-budget-pin="${escapeHtml(pin.sceneId)}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
                                            <span>${escapeHtml(pin.label)}</span>
                                            <small class="writing-muted">${pin.included ? '已纳入' : '未纳入'}</small>
                                        </label>`;
                                }).join('')}
                            </div>` : '<p class="writing-muted">当前场景之前暂无可置顶的前情记忆。</p>'}
                    </section>

                    <section class="writing-budget-section" aria-label="上下文明细">
                        <h3>发送块清单（${blocks.length}）</h3>
                        <ul class="writing-budget-ledger" data-budget-ledger>
                            ${blocks.map(block => {
                                const status = blockStatus(block);
                                return `
                                    <li class="writing-budget-block" data-budget-block-category="${escapeHtml(block.category)}" data-budget-can-mute="${block.canMute ? 'true' : 'false'}">
                                        <div class="writing-budget-block-main">
                                            <strong>${escapeHtml(block.label)}</strong>
                                            <span class="writing-budget-cat">${escapeHtml(block.category)}</span>
                                            ${block.canMute === false ? '<span class="writing-budget-lock" data-budget-locked="true">必选 · 不可关</span>' : ''}
                                        </div>
                                        <div class="writing-budget-block-meta">
                                            <span class="writing-budget-status ${status.cls}">${status.text}</span>
                                            <span class="writing-muted">${formatNumber(block.estimatedTokens)}</span>
                                        </div>
                                    </li>`;
                            }).join('')}
                        </ul>
                    </section>
                ` : ''}
            </div>
            <footer class="writing-budget-drawer-foot">
                <button type="button" class="secondary-button compact-button" data-budget-action="refresh" ${loading ? 'disabled' : ''}>刷新预检</button>
                <button type="button" class="secondary-button compact-button" data-budget-action="reset" ${loading || !hasOverrides ? 'disabled' : ''}>重置覆写</button>
                <button type="button" class="primary-button compact-button" data-budget-action="close">完成</button>
            </footer>
        </section>`;
}
