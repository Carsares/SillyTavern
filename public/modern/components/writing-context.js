import { escapeHtml, formatDate, formatNumber } from '../core/utils.js';

const kinds = new Map([
    ['direct', '推进'], ['compose', '成篇'], ['review', '审稿'], ['revise', '返修'], ['polish', '润色'],
    ['summarize', '摘要'], ['extract', '提取'], ['rewrite', '重写选区'], ['plan', '调度'], ['research', '考据建议'],
    ['starter', '起稿卡'],
]);
const sources = new Map([
    ['cast', '阵容'], ['voice', '文风与语癖'], ['taste', '个人口味标尺'], ['character', '视角角色卡'], ['world', '世界书'], ['research', '考据'],
    ['memory', '场景记忆'], ['draft', '正文与本次指令'], ['instruction', '生成指令'],
]);
const roles = new Map([['system', '系统'], ['user', '用户'], ['assistant', '助手']]);
const reasons = new Map([['budget', '超出上下文预算'], ['duplicate-source', '内容重复'], ['stale-source', '来源已过期'], ['muted', '本次已静音']]);
// 未知的新类型按原值显示，不丢信息。
const label = (map, value) => map.get(value) || value || '未知';

export function renderContextPanel() {
    return `
        <p class="writing-muted">查看成功生成时实际交给模型的内容。旧版本生成的任务没有记录。</p>
        <button type="button" class="secondary-button" data-context-action="load">读取发送记录</button>
        <p class="writing-director-hint" data-context="status" role="status"></p>
        <div class="writing-context-list" data-context="list"></div>
        <button type="button" class="secondary-button" data-context-action="more" hidden>加载更早的记录</button>
        <div data-context="detail"></div>`;
}

function sceneTitle({ scenes, timeline }, id) {
    const scene = scenes.find(item => item.id === id)
        || timeline?.branches.flatMap(item => item.data.scenes).find(item => item.id === id);
    return scene ? scene.title || '未命名场景' : '已移除的场景';
}

export function renderContextItems(items, writing) {
    return items.map(({ turnId, kind, sceneId, completedAt }) => `
        <button type="button" class="resource-row" data-context-turn="${escapeHtml(turnId)}" aria-pressed="false">
            <span><strong>${escapeHtml(label(kinds, kind))} · ${escapeHtml(sceneTitle(writing, sceneId))}</strong>
            <small>${escapeHtml(formatDate(completedAt))}</small></span>
        </button>`).join('');
}

export function renderContext({ kind, mode, messages, prompt, skills, estimatedTokens, budget, omitted, truncated, calibration, omittedSummary, memoryStats }) {
    const block = (title, text) => `
        <details>
            <summary>${escapeHtml(title)} <small>${formatNumber(text.length)} 字符</small></summary>
            <pre class="writing-context-text" tabindex="0">${escapeHtml(text)}</pre>
        </details>`;
    const cut = omittedSummary?.budget;
    const other = omittedSummary?.nonBudget;
    const counts = new Map();
    for (const { source, reason } of omitted) {
        const text = `${label(sources, source)}（${label(reasons, reason)}）`;
        counts.set(text, (counts.get(text) || 0) + 1);
    }
    return `
        <div class="writing-context-detail" role="region" aria-label="发送内容" tabindex="-1" data-context="content">
            <strong>${escapeHtml(label(kinds, kind))} · ${mode === 'text' ? '文本补全' : '聊天补全'}</strong>
            <p>估算输入 ${formatNumber(estimatedTokens)} 词元，工作预算 ${formatNumber(budget?.workingBudget)}，输入上限 ${formatNumber(budget?.hardInputBudget)}，安全余量 ${formatNumber(budget?.safetyTokens)}。</p>
            <p>${calibration?.calibrated ? '已校准' : '未校准'} · ${escapeHtml(calibration?.method || '旧记录')}</p>
            ${cut ? `<p>预算裁剪共 ${formatNumber(cut.total)} 块，世界书 ${formatNumber(cut.world)}，记忆 ${formatNumber(cut.memory)}，其他 ${formatNumber(cut.other)}。</p>` : ''}
            ${other ? `<p>来源过滤　重复 ${formatNumber(other.duplicateSource)}，过期 ${formatNumber(other.staleSource)}，其他 ${formatNumber(other.other)}。</p>` : ''}
            ${memoryStats ? `<p>记忆上限（8 块、共 6000 字符、每块 2000 字符）　入选 ${formatNumber(memoryStats.included)}，超限跳过 ${formatNumber(memoryStats.capDropped)}，截短 ${formatNumber(memoryStats.clipped)}。</p>
            <p>记忆失效　过期 ${formatNumber(memoryStats.stale)}，权限过滤 ${formatNumber(memoryStats.permissionFiltered)}。</p>` : ''}
            <p>技能　${skills.length ? skills.map(escapeHtml).join('、') : '未使用'}</p>
            <p>世界书　命中 ${messages.filter(item => item.source === 'world').length} 段</p>
            ${omitted.length ? `<p>未发送　${[...counts].map(([text, count]) => `${escapeHtml(text)} ${count} 段`).join('、')}</p>` : ''}
            ${truncated ? '<p class="writing-director-hint is-warning">内容较长，这里只显示一部分。实际发送的内容更完整。</p>' : ''}
            ${messages.map(item => block(`${label(sources, item.source)} · ${label(roles, item.role)}${item.clipped ? ' · 发送前已裁剪' : ''}`, item.content)).join('')}
            ${mode === 'text' && prompt !== undefined ? block('合并后的完整提示词', prompt) : ''}
        </div>`;
}
