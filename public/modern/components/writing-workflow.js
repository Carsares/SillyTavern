import { writingKinds } from '../actions/writing.js';
import { escapeHtml } from '../core/utils.js';

export const skillLabels = new Map([
    ['direct', '推进'], ['compose', '成篇'], ['review', '审稿与复检'],
    ['revise', '返修'], ['polish', '润色'], ['summarize', '摘要'],
    ['rewrite', '重写选区'],
]);
export const stepLabels = new Map([
    ['direct', '推进一步'], ['compose', '成篇'], ['review', '审稿'],
    ['repair', '审查返修'], ['polish', '润色并复检'],
]);

function button(action, label, disabled = false) {
    return `<button type="button" class="secondary-button compact-button" data-flow="${action}" ${disabled ? 'disabled' : ''}>${label}</button>`;
}

export function renderWorkflow() {
    return `<div class="writing-details writing-flow">
        <div data-flow-run></div>
        <div data-flow-preview></div>
        <fieldset data-flow-config class="writing-details">
            <div data-flow-steps></div>
            <div class="row-actions">${button('steps', '添加步骤')}${button('example', '使用短篇同人预设')}</div>
            <strong>公开技能</strong>
            <p class="writing-muted">技能按顺序加入匹配请求，不增加调用。所有分支共用，请勿填写私密事实、凭据或脚本。保存作品后生效。</p>
            <div data-flow-skills></div>
            <div class="row-actions">${button('skills', '添加技能')}${button('save', '保存作品与流程')}</div>
            <details>
                <summary>预设导入与导出</summary>
                <p class="writing-muted">仅含技能和步骤，不含模型连接。导入后仍需保存作品。</p>
                <div class="row-actions">
                    <button type="button" class="secondary-button" data-transfer="preset">导入预设</button>
                    <button type="button" class="secondary-button" data-transfer="download">导出预设</button>
                </div>
                <input type="file" hidden data-writing-file="preset" accept=".json" aria-label="流程预设 JSON">
                <div data-writing-import></div>
            </details>
        </fieldset>
    </div>`;
}

function options(items, value) {
    return [...items].map(([id, label]) => `<option value="${escapeHtml(id)}" ${id === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');
}

export function modelOptions(connections, selected) {
    const models = new Map([['', '沿用阶段或作品模型']]);
    for (const { id, name } of connections) models.set(id, name);
    if (!models.has(selected)) models.set(selected, '原连接不可用，请重选');
    return options(models, selected);
}

export function renderItems(group, items, connections) {
    const skill = group === 'skills';
    return items.map((item, index) => `
        <fieldset class="writing-details" data-flow-group="${group}" data-index="${index}">
            <legend>${skill ? '技能' : '步骤'} ${index + 1}</legend>
            <div class="row-actions">
                <label><input type="checkbox" data-flow-field="enabled" ${item.enabled ? 'checked' : ''}> 启用</label>
                ${button('up', '上移', !index)}${button('down', '下移', index === items.length - 1)}${button('delete', '删除')}
            </div>
            ${skill ? `
                <label>技能名称<input class="text-input" data-flow-field="name" maxlength="128" value="${escapeHtml(item.name)}"></label>
                <label>适用作品<select class="select-input" data-flow-field="when">${options([['', '全部类型'], ...writingKinds], item.when)}</select></label>
                <div class="row-actions">${[...skillLabels].map(([id, label]) => `<label><input type="checkbox" data-flow-field="kinds" value="${id}" ${item.kinds.includes(id) ? 'checked' : ''}> ${label}</label>`).join('')}</div>`
        : `<label>步骤类型<select class="select-input" data-flow-field="kind">${options(stepLabels, item.kind)}</select></label>
                <label>本步模型<select class="select-input" data-flow-field="connectionId">${modelOptions(connections, item.connectionId)}</select></label>`}
            <label>${skill ? '技能正文' : '步骤指令（可选）'}<textarea class="text-input" rows="3" maxlength="4000" data-flow-field="${skill ? 'text' : 'instructions'}">${escapeHtml(skill ? item.text : item.instructions)}</textarea></label>
        </fieldset>`).join('');
}
