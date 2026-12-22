import { searchProviders, sourceUrl } from '../actions/writing.js';
import { escapeHtml } from '../core/utils.js';

const kinds = new Map([['pending', '待确认'], ['canon', '原作'], ['adaptation', '作者改编']]);

const option = ([id, label]) => `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`;
const button = (action, label, id = '') => `<button type="button" class="secondary-button compact-button" data-research-action="${action}" data-research-id="${escapeHtml(id)}">${label}</button>`;

function field(name, label, type, extra = '') {
    const attr = `data-research-field="${name}"`;
    const control = type === 'select' ? `<select class="select-input" ${attr}>${extra}</select>`
        : type === 'textarea' ? `<textarea class="text-input" ${attr} ${extra}></textarea>`
            : `<input class="text-input" type="${type}" ${attr} ${extra}>`;
    return `<label class="field-label"><span>${label}</span>${control}</label>`;
}

export function renderResearch() {
    return `
        <p class="writing-director-hint" data-research="scene"></p>
        <p class="writing-director-hint" data-research="mode"></p>
        <details>
            <summary>搜索公开资料</summary>
            <div class="writing-details">
                ${field('provider', '搜索来源', 'select', [...searchProviders].map(option).join(''))}
                ${field('query', '公开问题', 'search', 'autocomplete="off" placeholder="仅手填可公开的问题"')}
                <small>只向所选服务发送这里的问题，服务可能记录查询。请勿填写私密资料、文稿或密钥。</small>
                <div class="row-actions">${button('search', '搜索')}${button('key', '配置搜索密钥')}</div>
                <small>使用当前账号已激活的搜索密钥。没有密钥也可手填条目。</small>
                <p class="writing-director-hint" data-research="search-status" role="status"></p>
                <ul class="writing-audit-issues" data-research="results"></ul>
            </div>
        </details>
        <details>
            <summary>角色视角与公开称呼</summary>
            <div class="writing-details">
                <label class="writing-check"><input type="checkbox" data-research-field="strict">严格角色视角</label>
                <small>严格时隐藏作品和场景标题、创作简述及世界书。角色自己的卡片、当前正文和续稿、导演指令、停笔要求及公开简述仍会传给模型，请勿写入秘密。</small>
                ${field('brief', '公开简述', 'textarea', 'rows="3" maxlength="16000" placeholder="所有角色都能看到的背景"')}
                <small>其他角色用公开称呼，严格时留空则用人物编号。若某人知道真名，另加一条只对他可见的事实。</small>
                <div class="writing-details" data-research="aliases"></div>
            </div>
        </details>
        <details data-research="editor">
            <summary data-research="heading">新增条目</summary>
            <div class="writing-details">
                ${field('kind', '条目类型', 'select', [...kinds].map(option).join(''))}
                ${field('overrides', '关联原作（保留原文）', 'select')}
                ${field('text', '事实或疑点', 'textarea', 'rows="3" maxlength="8000" placeholder="例如：只有沈遥知道收据是假的"')}
                ${field('source', '书名、章节或来源标题', 'text', 'maxlength="512"')}
                ${field('quote', '原文摘录', 'textarea', 'rows="2" maxlength="8000"')}
                ${field('url', '来源链接（可选）', 'url', 'maxlength="2048" placeholder="https://…"')}
                ${field('at', '录入时间（本地，留空为现在）', 'datetime-local', 'step="any"')}
                ${field('fromSceneId', '从何时开始', 'select')}
                ${field('visibility', '知情范围', 'select', '<option value="author">仅作者和叙述者</option><option value="public">公开给所有角色</option><option value="selected">指定角色</option>')}
                <fieldset class="writing-cast" data-research="actors" hidden></fieldset>
                <small>待确认只作为审稿疑点。加入或更新条目后，请保存作品。</small>
                <p class="writing-director-hint is-warning" data-research="error" role="alert"></p>
                <div class="row-actions">
                    <button type="button" class="primary-button" data-research-action="apply">加入条目</button>
                    ${button('cancel', '取消')}
                </div>
            </div>
        </details>
        <details open>
            <summary data-research="count">考据条目</summary>
            <button type="button" class="writing-link" data-research-action="retry" hidden>读取角色失败，点此重试</button>
            <p class="writing-director-hint" data-research="status" role="status"></p>
            <ul class="writing-audit-issues" data-research="facts"></ul>
        </details>
        <dialog class="writing-key-dialog" aria-labelledby="writing-key-title">
            <div class="writing-details">
                <label class="field-label"><span id="writing-key-title" data-research="key-title"></span>
                    <input class="text-input" type="password" autocomplete="new-password" data-research-field="secret" spellcheck="false">
                </label>
                <p>保存会立即激活当前账号的这项搜索设置，替换现用密钥。密钥不会写入作品。</p>
                <div class="row-actions">${button('write', '保存并激活')}${button('close', '取消')}</div>
            </div>
        </dialog>`;
}

export function renderAliases(actors, aliases) {
    const labels = new Map(aliases.map(item => [item.actorId, item.label]));
    return actors.map(({ id, name }) => `
        <label class="field-label"><span>${escapeHtml(name)} 的公开称呼</span>
            <input class="text-input" data-research-alias="${escapeHtml(id)}" value="${escapeHtml(labels.get(id))}" maxlength="128" placeholder="如沈女士">
        </label>`).join('') || '<small>作品暂无可选角色。</small>';
}

export function renderAudience(actors, selected) {
    return '<legend>已知情的角色</legend>' + (actors.map(({ id, name }) => `
        <label class="writing-check"><input type="checkbox" data-research-field="actor" value="${escapeHtml(id)}" ${selected.includes(id) ? 'checked' : ''}>
            ${escapeHtml(name)}</label>`).join('') || '<small>暂无可选角色。</small>');
}

export function renderOriginals(facts, editing) {
    return option(['', '独立改编']) + facts.filter(item => item.kind === 'canon' && item.id !== editing)
        .map(item => option([item.id, item.text])).join('');
}

export function sceneLabel(scene, index) {
    return `${index + 1} · ${scene.title || '未命名场景'}`;
}

export function renderStartScenes({ scenes, activeSceneId }) {
    return option(['', '全程']) + scenes.map((scene, index) => option([scene.id, sceneLabel(scene, index) + (scene.id === activeSceneId ? '（当前）' : '')])).join('');
}

function citation({ source, url, at, quote, text }) {
    const href = sourceUrl(url);
    const label = escapeHtml(source || href);
    const link = href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label} ↗</a>` : label;
    return `${quote && quote !== text ? `<blockquote>${escapeHtml(quote)}</blockquote>` : ''}
        <small>${link} ${at ? escapeHtml(new Date(at).toLocaleString('zh-CN')) : ''}</small>`;
}

export function renderResults(results) {
    return results.map((item, index) => `<li>${citation(item)}${button('record', '记为待确认', index)}</li>`).join('');
}

export function renderFacts({ scenes, activeSceneId, research }, actors, readOnly = false) {
    const names = new Map(actors.map(item => [item.id, item.name]));
    const facts = research?.facts || [];
    const originals = new Map(facts.filter(item => item.kind === 'canon').map(item => [item.id, item.text]));
    const order = new Map(scenes.map((scene, index) => [scene.id, index]));
    const current = order.get(activeSceneId);
    const applies = item => !item.fromSceneId || order.get(item.fromSceneId) <= current;
    const adapted = new Set(facts.filter(item => item.overrides && applies(item)).map(item => item.overrides));
    return facts.map(item => {
        const { id, kind, visibleTo, fromSceneId, overrides } = item;
        const start = order.get(fromSceneId);
        const period = !fromSceneId ? '全程' : start === undefined ? '场景缺失' : `自 ${sceneLabel(scenes[start], start)} 起`;
        const access = visibleTo === null ? '所有角色' : visibleTo.map(key => names.get(key) || key).join('、') || '仅作者和叙述者';
        const state = !applies(item) ? '本场未生效' : kind === 'pending' ? '仅审稿疑点' : adapted.has(id) ? '本场有改编' : '本场适用';
        return `<li>
            <strong>${kinds.get(kind)} · ${state}</strong>
            <p>${escapeHtml(item.text)}</p>
            <small>${escapeHtml(period)} · ${kind === 'pending' ? '确认后知情' : '知情'}：${escapeHtml(access)}</small>
            ${adapted.has(id) ? '<small>已获知改编的角色以改编为准。</small>' : ''}
            ${overrides ? `<small>改编自：${escapeHtml(originals.get(overrides) || '原作缺失')}</small>` : ''}
            ${citation(item)}
            ${readOnly ? '' : `<div class="row-actions">
                ${button('edit', '编辑', id)}
                ${kind === 'pending' ? button('confirm', '确认为原作', id) : ''}
                ${kind === 'canon' ? button('adapt', '另存为改编', id) : ''}
                ${button('delete', '删除', id)}
            </div>`}
        </li>`;
    }).join('') || '<li>暂无条目，可手填原文或搜索公开资料。</li>';
}
