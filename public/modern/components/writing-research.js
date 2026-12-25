import { searchProviders, sourceUrl, wikiLanguages } from '../actions/writing.js';
import { factCategories, factTiming, groupFacts, sceneLabel } from '../actions/writing-ledger.js';
import { escapeHtml } from '../core/utils.js';
import { renderQuestions } from './writing-questions.js';

const kinds = new Map([['pending', '待确认'], ['canon', '原作'], ['adaptation', '作者改编']]);
const threadStates = new Map([['', '不追踪'], ['open', '待回收'], ['resolved', '已回收'], ['abandoned', '已放弃']]);
const threadBadges = new Map([['open', '待回收'], ['resolved', '已回收'], ['abandoned', '已放弃']]);

const option = ([id, label]) => `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`;
const button = (action, label, id = '') => `<button type="button" class="secondary-button compact-button" data-research-action="${action}" data-research-id="${escapeHtml(id)}">${label}</button>`;

function field(name, label, type, extra = '', wrapAttr = '') {
    const attr = `data-research-field="${name}"`;
    const control = type === 'select' ? `<select class="select-input" ${attr}>${extra}</select>`
        : type === 'textarea' ? `<textarea class="text-input" ${attr} ${extra}></textarea>`
            : `<input class="text-input" type="${type}" ${attr} ${extra}>`;
    return `<label class="field-label"${wrapAttr ? ` ${wrapAttr}` : ''}><span>${label}</span>${control}</label>`;
}

export function renderResearch() {
    return `
        <p class="writing-director-hint" data-research="scene"></p>
        <p class="writing-director-hint" data-research="mode"></p>
        ${renderQuestions()}
        <details>
            <summary>搜索公开资料</summary>
            <div class="writing-details">
                ${field('provider', '搜索来源', 'select', [...searchProviders].map(option).join(''))}
                ${field('wiki-lang', '百科语言', 'select', [...wikiLanguages].map(option).join(''), 'data-research="wiki-lang-wrap" hidden')}
                ${field('query', '公开问题', 'search', 'autocomplete="off" placeholder="仅手填可公开的问题"')}
                <small>只向所选服务发送这里的问题，服务可能记录查询。请勿填写私密资料、文稿或密钥。</small>
                <div class="row-actions">${button('search', '搜索')}${button('key', '配置搜索密钥')}</div>
                <small data-research="search-key-note">使用当前账号已激活的搜索密钥。没有密钥也可手填条目。</small>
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
                ${field('category', '资料分类', 'select', [['', '未分类'], ...factCategories].map(option).join(''))}
                ${field('overrides', '关联原作（保留原文）', 'select')}
                ${field('text', '事实或疑点', 'textarea', 'rows="3" maxlength="8000" placeholder="例如：只有沈遥知道收据是假的"')}
                ${field('source', '书名、章节或来源标题', 'text', 'maxlength="512"')}
                ${field('quote', '原文摘录', 'textarea', 'rows="2" maxlength="8000"')}
                ${field('url', '来源链接（可选）', 'url', 'maxlength="2048" placeholder="https://…"')}
                ${field('at', '录入时间（本地，留空为现在）', 'datetime-local', 'step="any"')}
                ${field('fromSceneId', '从何时开始', 'select')}
                ${field('threadState', '伏笔/承诺状态', 'select', [...threadStates].map(option).join(''))}
                ${field('resolvedScene', '回收场景', 'select', '', 'data-research="resolved-scene-wrap" hidden')}
                ${field('visibility', '知情范围', 'select', '<option value="author">仅作者和叙述者</option><option value="public">公开给所有角色</option><option value="selected">指定角色</option>')}
                <fieldset class="writing-cast" data-research="actors" hidden></fieldset>
                <label class="writing-check"><input type="checkbox" data-research-field="retired"> 已归档（退出默认热注入，仍保留在台账与知情矩阵）</label>
                <small>秘密默认仅作者可见，公开前会再次确认。待确认只作为审稿疑点。加入或更新条目后，请保存作品。</small>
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
            <div class="writing-details">
                ${field('filter-query', '搜索条目与进展', 'search', 'autocomplete="off" placeholder="内容、来源或人物，空格分隔多个词"')}
                ${field('filter-category', '按分类筛选', 'select', [['', '全部分类'], ...factCategories, ['none', '未分类']].map(option).join(''))}
                ${field('filter-state', '按状态筛选', 'select', [['', '全部状态'], ['active', '本场已生效'], ['later', '本场未生效'], ['unresolved', '未回收伏笔'], ...kinds].map(option).join(''))}
                ${field('filter-access', '按知情人筛选', 'select')}
                ${field('filter-group', '排列方式', 'select', [['', '录入顺序'], ['timeline', '按时间线'], ['category', '按分类']].map(option).join(''))}
                <div class="row-actions"><button type="button" class="secondary-button compact-button" data-research-action="filter-unresolved" data-research-unresolved aria-pressed="false">未回收伏笔</button>${button('filter-reset', '清除筛选')}${button('undo', '撤销上次条目改动')}</div>
            </div>
            <p class="writing-director-hint" data-research="status" role="status"></p>
            <ul class="writing-audit-issues" data-research="facts"></ul>
        </details>
        <details>
            <summary data-research="progress-count">场景进展汇总</summary>
            <small>来自当前故事线「分支」页的人物状态与场景记忆，随上方搜索和分类筛选。转为条目后默认待确认。</small>
            <ul class="writing-audit-issues" data-research="progress"></ul>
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

export function renderAccessFilter(actors) {
    return [['', '全部'], ['author', '仅作者和叙述者'], ['public', '公开给所有角色'], ...actors.map(({ id, name }) => [`actor:${id}`, `${name} 可知`])].map(option).join('');
}

export function renderProgress(entries, actors) {
    const names = new Map(actors.map(item => [item.id, item.name]));
    return entries.map(({ key, sceneId, scene, label, text, visibleTo, stale }) => `<li>
            <strong>${escapeHtml(scene)} · ${label}</strong>
            <p>${escapeHtml(text)}</p>
            <small>${stale ? '记忆已过期，请先核对正文 · ' : ''}知情：${escapeHtml(audience(visibleTo, names))}</small>
            <div class="row-actions">${button('locate', '定位场景', sceneId)}${stale ? '' : button('collect', '转为条目', key)}</div>
        </li>`).join('') || '<li>没有匹配的场景进展。</li>';
}

export function renderStartScenes({ scenes, activeSceneId }) {
    return option(['', '全程']) + scenes.map((scene, index) => option([scene.id, sceneLabel(scene, index) + (scene.id === activeSceneId ? '（当前）' : '')])).join('');
}

export function renderResolvedScenes({ scenes, activeSceneId }, fromSceneId = '') {
    const startIndex = fromSceneId ? scenes.findIndex(scene => scene.id === fromSceneId) : 0;
    const minIndex = startIndex >= 0 ? startIndex : 0;
    return option(['', '请选择回收场景']) + scenes
        .map((scene, index) => ({ scene, index }))
        .filter(({ index }) => index >= minIndex)
        .map(({ scene, index }) => option([scene.id, sceneLabel(scene, index) + (scene.id === activeSceneId ? '（当前）' : '')]))
        .join('');
}

const audience = (visibleTo, names) => visibleTo === null ? '所有角色' : visibleTo.map(key => names.get(key) || key).join('、') || '仅作者和叙述者';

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

export function renderFacts(writing, actors, readOnly = false, filter = {}) {
    const { scenes, research } = writing;
    const names = new Map(actors.map(item => [item.id, item.name]));
    const facts = research?.facts || [];
    const originals = new Map(facts.filter(item => item.kind === 'canon').map(item => [item.id, item.text]));
    const { order, applies, adapted } = factTiming(writing);
    const renderFact = item => {
        const { id, kind, visibleTo, fromSceneId, overrides } = item;
        const category = factCategories.get(item.category);
        const start = order.get(fromSceneId);
        const period = !fromSceneId ? '全程' : start === undefined ? '场景缺失' : `自 ${sceneLabel(scenes[start], start)} 起`;
        const access = audience(visibleTo, names);
        const state = !applies(item) ? '本场未生效' : kind === 'pending' ? '仅审稿疑点' : adapted.has(id) ? '本场有改编' : '本场适用';
        const threadBadge = threadBadges.get(item.thread?.state);
        const retiredBadge = item.retired ? ' <span class="writing-fact-retired" data-research-retired="true">已归档</span>' : '';
        const resolvedIdx = item.thread?.state === 'resolved' ? order.get(item.thread.resolvedSceneId) : undefined;
        return `<li>
            <strong>${kinds.get(kind)} · ${state}${category ? ` · ${category}` : ''}${threadBadge ? ` · ${threadBadge}` : ''}${retiredBadge}</strong>
            <p>${escapeHtml(item.text)}</p>
            <small>${escapeHtml(period)} · ${kind === 'pending' ? '确认后知情' : '知情'}：${escapeHtml(access)}${item.thread?.state === 'resolved' ? ` · 回收于：${escapeHtml(resolvedIdx === undefined ? '场景缺失' : sceneLabel(scenes[resolvedIdx], resolvedIdx))}` : ''}</small>
            ${adapted.has(id) ? '<small>已获知改编的角色以改编为准。</small>' : ''}
            ${overrides ? `<small>改编自：${escapeHtml(originals.get(overrides) || '原作缺失')}</small>` : ''}
            ${citation(item)}
            ${readOnly ? '' : `<div class="row-actions">
                ${button('edit', '编辑', id)}
                ${kind === 'pending' ? button('confirm', '确认为原作', id) : ''}
                ${kind === 'canon' ? button('adapt', '另存为改编', id) : ''}
                ${start === undefined ? '' : `<button type="button" class="secondary-button compact-button" data-peek-open="${escapeHtml(fromSceneId)}" title="只读对照起效场景">对照场景</button>${button('locate', '定位场景', fromSceneId)}`}
                ${button('delete', '删除', id)}
            </div>`}
        </li>`;
    };
    return groupFacts(writing, filter, actors).map(({ label, facts: items }) =>
        (label ? `<li><strong>${escapeHtml(label)}（${items.length}）</strong></li>` : '') + items.map(renderFact).join('')).join('')
        || (facts.length ? '<li>没有符合筛选条件的条目。</li>' : '<li>暂无条目，可手填原文或搜索公开资料。</li>');
}
