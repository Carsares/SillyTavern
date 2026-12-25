import { escapeHtml, formatNumber } from '../core/utils.js';
import { renderBudgetFuelBar } from './writing-budget.js';
import { renderRewrite } from './writing-rewrite.js';
import { renderStarterCardSlot } from './writing-starter.js';

export function renderDirector() {
    return `
        <div class="writing-details">
            ${renderStarterCardSlot()}
            <label class="field-label">
                <span>导演指令</span>
                <textarea class="text-input" rows="4" data-director-field="directive" aria-label="导演指令" aria-describedby="writing-director-tip" placeholder="接下来发生什么？例如：让她发现信是假的，但先不说破。"></textarea>
            </label>
            <p class="panel-subtitle" id="writing-director-tip">可留空自由发挥。演绎途中也能修改，从下一步起生效。</p>
            <label class="field-label">
                <span>由谁推进</span>
                <select class="select-input" data-director-field="actor"></select>
            </label>
            <fieldset class="writing-cast" data-director="cast" hidden></fieldset>
            <button type="button" class="writing-link" data-director-action="characters" hidden></button>
            <label class="field-label" data-director="schedule" hidden>
                <span>调度要求（只用于选人，不传给演员）</span>
                <textarea class="text-input" rows="2" data-director-field="schedule" maxlength="4000" placeholder="例如：乙拿到信之前，不要让甲离场。"></textarea>
            </label>
            <div class="writing-director-numbers">
                <label class="field-label">
                    <span>目标字数</span>
                    <input class="text-input" type="number" data-director-field="words" min="50" max="10000" value="500" inputmode="numeric" aria-describedby="writing-words-tip">
                </label>
                <label class="field-label">
                    <span>连续步数</span>
                    <input class="text-input" type="number" data-director-field="steps" min="1" max="6" value="3" inputmode="numeric">
                </label>
            </div>
            <p class="panel-subtitle" id="writing-words-tip">演绎按每步计，短篇按全文计。短篇会带入全部角色。</p>
            <label class="field-label">
                <span>停笔要求</span>
                <input class="text-input" type="text" data-director-field="ending" maxlength="500" placeholder="例如：停在敲门声响起时">
            </label>
            <label class="field-label">
                <span>本次使用</span>
                <select class="select-input" data-director-field="connection"></select>
            </label>
            <label class="writing-check">
                <input type="checkbox" data-director-field="pause">
                <span>连续演绎时每步后暂停</span>
            </label>
            ${renderRewrite()}
            <p class="writing-director-hint" data-director="hint"></p>
            ${renderBudgetFuelBar('director')}
            <div class="writing-director-actions" data-director="actions">
                <button type="button" class="primary-button" data-director-action="step">
                    <i class="fa-solid fa-forward-step" aria-hidden="true"></i> 推进一步
                </button>
                <button type="button" class="secondary-button" data-director-action="continuous">
                    <i class="fa-solid fa-forward" aria-hidden="true"></i> 连续演绎
                </button>
                <button type="button" class="secondary-button" data-director-action="compose">
                    <i class="fa-solid fa-feather" aria-hidden="true"></i> 生成短篇
                </button>
                <button type="button" class="secondary-button" data-director-action="pause" disabled>
                    <i class="fa-solid fa-pause" aria-hidden="true"></i> 暂停
                </button>
                <button type="button" class="secondary-button" data-director-action="stop" disabled>
                    <i class="fa-solid fa-stop" aria-hidden="true"></i> 停止
                </button>
            </div>
            <p class="writing-muted" data-director="status" role="status"></p>
            <div data-director="error"></div>
            <button type="button" class="secondary-button" data-director-action="resume" hidden></button>
            <button type="button" class="secondary-button" data-director-action="undo" hidden>
                <i class="fa-solid fa-rotate-left" aria-hidden="true"></i> 撤销重写
            </button>
            <div data-hunk-undo-slot="director" hidden></div>
            <section class="writing-result" data-director="result" aria-label="生成预览" hidden>
                <div class="writing-result-text" data-director="preview" tabindex="0" role="group" aria-label="预览正文">
                    <div data-director="steps"></div>
                    <p data-director="live" hidden></p>
                </div>
                <div data-director="diff" hidden></div>
                <div data-hunk-slot="director" hidden></div>
                <p class="writing-director-hint is-warning" data-director="stale" role="status" hidden></p>
                <div class="row-actions">
                    <button type="button" class="primary-button" data-director-action="adopt">
                        <i class="fa-solid fa-check" aria-hidden="true"></i> 采纳
                    </button>
                    <button type="button" class="secondary-button" data-director-action="discard">
                        <i class="fa-solid fa-xmark" aria-hidden="true"></i> 放弃
                    </button>
                </div>
            </section>
        </div>`;
}

const renderOptions = (options, selected) => options.map(([value, label]) =>
    `<option value="${escapeHtml(value)}" ${value === selected ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');

export function renderActors(characters, selected) {
    const options = [['', '自由叙述（全体角色）'], ...characters.map(({ id, name }) => [id, name])];
    if (characters.length) options.push(['rotate', '多人轮换'], ['auto', '人物自主']);
    return renderOptions(options, selected);
}

export function renderCast(characters, cast, auto = false) {
    return `<legend>${auto ? '可自主行动的人物' : '按此顺序轮换'}</legend>${[...characters, ...auto ? [] : [{ id: '', name: '叙述者' }]].map(({ id, name }) => `
        <label class="writing-check">
            <input type="checkbox" data-director-cast value="${escapeHtml(id)}" ${cast.includes(id) ? 'checked' : ''}>
            <span>${escapeHtml(name)}</span>
        </label>`).join('')}`;
}

export function renderDirectorConnections(connections, savedId, selected) {
    const saved = connections.find(item => item.id === savedId);
    return renderOptions([
        ['', savedId ? `作品默认 · ${saved?.name || '连接不可用'}` : '请选择模型连接'],
        ...(selected && !connections.some(item => item.id === selected) ? [[selected, '连接不可用']] : []),
        ...connections.map(({ id, name }) => [id, name]),
    ], selected);
}

export function renderSteps(steps) {
    return steps.map(({ label, text }) => `
        <article>
            <h3>${escapeHtml(label)} <span class="writing-muted">${formatNumber(text.length)} 字符</span></h3>
            <p>${escapeHtml(text)}</p>
        </article>`).join('');
}
