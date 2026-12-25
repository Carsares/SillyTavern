import { writingKinds } from '../actions/writing.js';
import { writingSizeStatus } from '../actions/writing-timeline.js';
import { getEffectiveConnection } from '../core/connection-labels.js';
import { escapeHtml, formatDate, formatNumber, normalizeText } from '../core/utils.js';
import { renderWorkflow } from './writing-workflow.js';
import { renderDirector } from './writing-director.js';
import { renderFacts, renderResearch } from './writing-research.js';
import { renderReview } from './writing-review.js';
import { renderContextPanel } from './writing-context.js';
import { renderExtract } from './writing-extract.js';
import { renderBridgeLauncher } from './writing-bridge.js';
import { renderMatrix } from './writing-matrix.js';
import { renderBasicOption, renderWorldInfoOptions } from './writing-rebind.js';
import { renderNotices, renderSourcePickers } from './writing-sources.js';
import { renderBridgeStarterSlot, renderVoicePanel } from './writing-voice.js';
import { groupScenesByChapter } from '../actions/writing-chapter.js';

const backButton = `
    <button type="button" class="secondary-button" data-writing-action="back">
        <i class="fa-solid fa-arrow-left" aria-hidden="true"></i> 作品列表
    </button>`;

const connectionField = `
    <div class="writing-connection">
        <label class="field-label">
            <span>模型连接</span>
            <select class="select-input" data-writing-field="connection"></select>
        </label>
        <p class="panel-subtitle" data-writing-connection-note></p>
        <button type="button" class="writing-link" data-writing-action="connections" hidden>重新读取连接</button>
    </div>`;

function workFields(work) {
    const { kind } = work.writing;
    return `
        <div class="writing-fields">
            <label class="field-label">
                <span>作品标题</span>
                <input class="text-input" type="text" data-writing-field="title" value="${escapeHtml(work.title)}" placeholder="给作品起个名字" maxlength="256" required aria-describedby="writing-title-error">
                <span class="field-error" id="writing-title-error" hidden>请填写 1 到 256 个字符的作品标题。</span>
            </label>
            <label class="field-label">
                <span>类型</span>
                <select class="select-input" data-writing-field="kind">
                    ${[...writingKinds].map(([value, label]) => `<option value="${value}" ${value === kind ? 'selected' : ''}>${label}</option>`).join('')}
                </select>
            </label>
        </div>
        <label class="field-label">
            <span>创作简述</span>
            <textarea class="text-input" data-writing-field="brief" rows="4" placeholder="故事背景、人物关系，或你想写的一个画面…"></textarea>
        </label>
        ${connectionField}`;
}

export function renderConnections({ draft, connections }, { state, getProviderInfo }) {
    const existing = draft.connectionId;
    const selected = draft.useWorkspaceConnection ? 'workspace' : existing ? `agent:${existing}` : '';
    const options = [['', '仅手写（无模型）']];
    if (!draft.id) {
        const provider = getEffectiveConnection(state.settings || {}, getProviderInfo());
        options.push(['workspace', `沿用酒馆模型 · ${provider.label}`]);
    }
    if (existing && !connections.some(item => item.id === existing)) {
        options.push([`agent:${existing}`, '当前 Agent 连接（不可用）']);
    }
    for (const item of connections) {
        const version = item.revision ? ` · v${item.revision}` : '';
        options.push([`agent:${item.id}`, `Agent · ${item.name}${version}`]);
    }
    return options.map(([value, label]) => `<option value="${escapeHtml(value)}" ${selected === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');
}

export function renderWritingList({ pageHead }) {
    return `
        ${pageHead('创作工作台', '作品保存在当前账号下，可随时打开继续写。', `
            <button type="button" class="secondary-button" data-transfer="import">导入作品</button>
            <button type="button" class="secondary-button" data-writing-action="refresh">
                <i class="fa-solid fa-rotate" aria-hidden="true"></i> 刷新列表
            </button>
            <button type="button" class="primary-button" data-writing-action="new">
                <i class="fa-solid fa-plus" aria-hidden="true"></i> 新建作品
            </button>`)}
        <section class="panel">
            <div class="panel-header">
                <h2 class="panel-title">我的作品 <span class="writing-muted" data-writing-total></span></h2>
                <input type="search" class="text-input writing-filter" data-writing-search="works" aria-label="搜索作品" placeholder="搜索标题、类型或当前场景">
            </div>
            <div data-writing-feedback role="status"></div>
            <input type="file" hidden data-writing-file="work" accept=".json" aria-label="作品 JSON">
            <div data-writing-import></div>
            ${renderBridgeLauncher()}
            <div class="writing-library" data-writing-works></div>
        </section>`;
}

export function renderWorks(works, query) {
    const search = normalizeText(query.trim());
    const matches = works.filter(work => !search || normalizeText([work.title, writingKinds.get(work.kind), work.sceneTitle].join(' ')).includes(search));
    return matches.map(work => `
        <button class="writing-work" data-writing-open="${escapeHtml(work.id)}" type="button">
            <span class="writing-kind">${writingKinds.get(work.kind) || '作品'}</span>
            <strong>${escapeHtml(work.title)}</strong>
            <span class="writing-current">${escapeHtml(work.sceneTitle || '未命名场景')}</span>
            <span class="writing-byline">
                <span>${formatNumber(work.sceneCount)} 个场景</span>
                ${work.createdAt ? `<span>${formatDate(work.createdAt)} 创建</span>` : ''}
                <i class="fa-solid fa-arrow-right" aria-hidden="true"></i>
            </span>
        </button>`).join('') || `
        <div class="writing-empty">
            <i class="fa-solid fa-pen-nib" aria-hidden="true"></i>
            <strong>${search ? '没有匹配的作品' : '还没有作品'}</strong>
            <span>${search ? '试试其他关键词。' : '点击「新建作品」，从空白场景开始，或带入角色卡和世界书。'}</span>
        </div>`;
}

export function renderNewWork(work, { pageHead }) {
    return `
        ${pageHead('新建作品', '填写标题即可开始。素材和模型都可以不选。', backButton)}
        <fieldset class="writing-setup">
            <legend class="visually-hidden">新建作品</legend>
            <section class="panel writing-details">
                <h2 class="panel-title">作品信息</h2>
                ${workFields(work)}
                <details>
                    <summary>开篇场景（可选）</summary>
                    <div class="writing-details">
                        <label class="field-label">
                            <span>场景标题</span>
                            <input class="text-input" type="text" data-writing-field="sceneTitle" value="${escapeHtml(work.writing.scenes[0].title)}">
                        </label>
                        <label class="field-label">
                            <span>场景正文</span>
                            <textarea class="text-input" rows="5" data-writing-field="text" placeholder="写下开头，或粘贴需要续写的原文…"></textarea>
                        </label>
                    </div>
                </details>
            </section>
            ${renderBridgeStarterSlot()}
            ${renderSourcePickers()}
            <section class="panel writing-launch">
                ${renderBasicOption('data-writing-field', Boolean(work.basicCharactersOnly))}
                ${renderWorldInfoOptions('data-writing-field', Boolean(work.useWritingTiming), Boolean(work.useWritingWorldInfo))}
                <div class="row-actions">
                    <button class="secondary-button" type="button" data-writing-action="preview">
                        <i class="fa-solid fa-list-check" aria-hidden="true"></i> 预检素材
                    </button>
                    <button class="primary-button" type="button" data-writing-action="create">
                        <i class="fa-solid fa-pen-nib" aria-hidden="true"></i> 创建作品
                    </button>
                </div>
                <p class="panel-subtitle">预检只检查所选素材和连接，不会创建作品。</p>
                <div data-writing-feedback role="status"></div>
            </section>
        </fieldset>`;
}

export function renderScenes({ scenes, activeSceneId }) {
    const renderSceneButton = (scene, index) => `
        <div class="writing-scene-row">
            <button type="button" data-writing-scene="${escapeHtml(scene.id)}" aria-current="${activeSceneId === scene.id}" class="resource-row">
                <span>${index + 1}</span>
                <strong>${escapeHtml(scene.title || '未命名场景')}</strong>
            </button>
            <button type="button" class="writing-scene-peek-btn" data-peek-open="${escapeHtml(scene.id)}" title="只读对照" aria-label="只读对照第 ${index + 1} 场">
                <i class="fa-solid fa-eye" aria-hidden="true"></i>
            </button>
        </div>`;
    const { hasChapters, groups } = groupScenesByChapter(scenes);
    if (!hasChapters) {
        return scenes.map((scene, index) => renderSceneButton(scene, index)).join('');
    }
    return groups.map(group => {
        const buttons = group.scenes.map(({ scene, index }) => renderSceneButton(scene, index)).join('');
        if (!group.chapterTitle) return buttons;
        return `
            <details class="writing-chapter-group" open>
                <summary class="writing-chapter-summary">${escapeHtml(group.chapterTitle)}</summary>
                <div class="writing-chapter-scenes">${buttons}</div>
            </details>`;
    }).join('');
}

const sizeWarningTimers = new WeakMap();

export function writingSizeWarningInfo(writing) {
    const status = writingSizeStatus(writing);
    if (!status.warn) return { hidden: true, overLimit: false, text: '' };
    const size = status.mib.toFixed(1);
    return {
        hidden: false,
        overLimit: status.overLimit,
        text: status.overLimit
            ? `当前作品体积 ${size} MiB（已超 16 MiB 上限，仅支持删减瘦身后保存）。`
            : `当前作品体积 ${size} MiB（接近 16 MiB 上限，建议清理旧版本或使用轻分支）。`,
    };
}

export function syncWritingSizeWarning(banner, writing, { defer = false } = {}) {
    if (!banner) return;
    const prev = sizeWarningTimers.get(banner);
    if (prev !== undefined) {
        clearTimeout(prev);
        sizeWarningTimers.delete(banner);
    }
    const apply = () => {
        const info = writingSizeWarningInfo(writing);
        banner.hidden = info.hidden;
        banner.classList?.toggle?.('is-over-limit', info.overLimit);
        banner.textContent = info.text;
    };
    if (defer) {
        const timer = setTimeout(() => {
            sizeWarningTimers.delete(banner);
            apply();
        }, 250);
        timer?.unref?.();
        sizeWarningTimers.set(banner, timer);
    } else {
        apply();
    }
}

export function renderEditor(work, notices) {
    const agent = `/modern/?view=agent&amp;cid=${encodeURIComponent(work.id)}`;
    return `
        <header class="writing-editor-head">
            ${backButton}
            <div><h1 data-writing-heading class="page-title">${escapeHtml(work.title)}</h1>
            <div class="writing-muted writing-work-meta">
                <span data-writing-branch></span>
                <span data-writing-default title="保存在作品中，可在「资料」里更改。导演可用「本次使用」另选"></span>
            </div></div>
            <div class="row-actions">
                <span class="writing-save-state">
                    <span data-writing-status role="status"></span>
                    <span class="writing-kind" data-writing-candidate role="status" title="候选还没有写入正文，采纳后仍需手动保存" hidden></span>
                </span>
                <button type="button" class="secondary-button writing-tools-link" data-writing-action="tools">创作工具</button>
                <a class="secondary-button" href="${agent}" target="_blank" rel="noopener noreferrer" title="在新标签页打开已保存的 Agent 会话">
                    Agent 会话 <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i>
                </a>
                <button type="button" class="primary-button" data-writing-action="save" title="保存作品（Ctrl / ⌘ + S）">
                    <i class="fa-solid fa-floppy-disk" aria-hidden="true"></i> 保存作品
                </button>
            </div>
        </header>
        <div data-writing-feedback role="status"></div>
        <div class="writing-size-warning" data-writing-size-warning role="status" hidden></div>
        <div class="writing-run">
            <div role="status" data-writing-progress></div>
            <div data-writing-budget hidden>上下文预算不足，部分资料未发送。
                <button type="button" class="writing-link" data-writing-audit>查看本次发送记录</button>
            </div>
            <details data-writing-fragment hidden><summary>输出已截断，可复制片段手动恢复</summary>
                <pre class="writing-context-text" data-writing-recovery></pre>
            </details>
        </div>
        <div data-post-quirk="slot"></div>
        <div class="writing-editor">
            <section class="panel writing-toc">
                <div class="panel-header">
                    <h2 class="panel-title">场景</h2>
                    <div class="writing-toc-actions">
                        <button type="button" class="secondary-button compact-button" data-writing-cmdk-open title="快速跳转场景（⌘K / Ctrl+K）" aria-label="快速跳转场景">⌘K</button>
                        <button type="button" class="secondary-button compact-button" data-writing-action="add-scene">
                            <i class="fa-solid fa-plus" aria-hidden="true"></i> 新增场景
                        </button>
                    </div>
                </div>
                <label class="writing-check writing-toc-carry"><input type="checkbox" data-writing-field="carryProgress"><span>承接上一场状态</span></label>
                <div class="writing-scenes" data-writing-scenes></div>
            </section>
            <section class="panel writing-manuscript" aria-label="场景编辑">
                <div class="writing-scene-head">
                    <input class="text-input" type="text" data-writing-field="sceneTitle" aria-label="场景标题" placeholder="场景标题">
                    <input class="text-input writing-chapter-input" type="text" data-writing-field="chapterTitle" aria-label="章标题（可选）" placeholder="章标题（章首可选）" maxlength="128">
                    <span class="writing-muted" data-writing-length></span>
                </div>
                <div data-writing-ghost-peek-slot hidden></div>
                <textarea data-writing-field="text" aria-label="场景正文" placeholder="在这里写下这个场景…" spellcheck="false"></textarea>
            </section>
            <div class="writing-peek-host" data-writing-peek-host hidden></div>
            <aside class="panel writing-settings" aria-label="创作工具">
                <div class="segmented-control writing-tabs" role="tablist" aria-label="创作工具">
                    <button type="button" class="active" role="tab" id="writing-tab-sources" data-writing-tab="sources" aria-controls="writing-panel-sources" aria-selected="true">资料</button>
                    <button type="button" role="tab" id="writing-tab-director" data-writing-tab="director" aria-controls="writing-panel-director" aria-selected="false" tabindex="-1">导演</button>
                    <button type="button" role="tab" id="writing-tab-review" data-writing-tab="review" aria-controls="writing-panel-review" aria-selected="false" tabindex="-1">审稿</button>
                    <button type="button" role="tab" id="writing-tab-workflow" data-writing-tab="workflow" aria-controls="writing-panel-workflow" aria-selected="false" tabindex="-1">流程</button>
                    <button type="button" role="tab" id="writing-tab-research" data-writing-tab="research" aria-controls="writing-panel-research" aria-selected="false" tabindex="-1">考据</button>
                    <button type="button" role="tab" id="writing-tab-timeline" data-writing-tab="timeline" aria-controls="writing-panel-timeline" aria-selected="false" tabindex="-1">分支</button>
                </div>
                <div role="tabpanel" id="writing-panel-sources" aria-labelledby="writing-tab-sources">
                    <details open>
                        <summary>作品信息</summary>
                        <div class="writing-details">${workFields(work)}
                            <label class="field-label">可选辅助连接
                                <select class="select-input" data-writing-field="assistant"></select>
                            </label>
                            <p class="writing-muted">主力负责正文、返修和润色。辅助负责调度、审稿、提取、考据和摘要。未选辅助时沿用主力。</p>
                            <div class="row-actions">
                                <button type="button" class="secondary-button" data-writing-action="tier-preset">一键套用分层预设</button>
                                <button type="button" class="writing-link" data-writing-action="tier-undo" hidden>撤销分层预设</button>
                            </div>
                            <p class="writing-muted" data-tier-changes role="status"></p>
                            <details><summary>各环节固定连接</summary><div class="writing-details" data-tier-overrides></div></details>
                        </div>
                    </details>
                    <details>
                        <summary>导出作品与正文</summary>
                        <p class="writing-muted">正文只含当前分支。作品 JSON 包含所有分支及转换后的素材副本，需先保存。</p>
                        <div class="row-actions">
                            <button type="button" class="secondary-button" data-transfer="txt">正文 TXT</button>
                            <button type="button" class="secondary-button" data-transfer="md">正文 Markdown</button>
                            <button type="button" class="secondary-button" data-transfer="export">导出作品 JSON</button>
                        </div>
                    </details>
                    <details open>
                        <summary>素材来源</summary>
                        <p class="writing-muted">原格式导出取自当前酒馆库中匹配的文件，可能与作品快照不同。</p>
                        <div class="writing-links" data-writing-links></div>
                        <button type="button" class="secondary-button" data-rebind-action="open">调整素材</button>
                        <div data-writing-rebind></div>
                        ${notices.length ? `<p class="panel-subtitle">素材提示</p>${renderNotices(notices)}` : ''}
                    </details>
                    <details>
                        <summary>模型实际收到的内容</summary>
                        <div class="writing-details writing-context">${renderContextPanel()}</div>
                    </details>
                    ${renderExtract()}
                    <div data-writing-voice-slot>${renderVoicePanel()}</div>
                    <div data-writing-bridge-slot>${renderBridgeLauncher({ collapsible: true })}</div>
                    <div data-writing-matrix-slot>${renderMatrix()}</div>
                </div>
                <div role="tabpanel" id="writing-panel-director" aria-labelledby="writing-tab-director" hidden>${renderDirector()}</div>
                <div role="tabpanel" id="writing-panel-review" aria-labelledby="writing-tab-review" hidden><div class="writing-carry-banner" data-writing-carry-review role="status" hidden></div>${renderReview()}</div>
                <div role="tabpanel" id="writing-panel-workflow" aria-labelledby="writing-tab-workflow" hidden>${renderWorkflow()}</div>
                <div role="tabpanel" id="writing-panel-research" aria-labelledby="writing-tab-research" hidden><div class="writing-carry-banner" data-writing-carry-research role="status" hidden></div>${renderResearch()}</div>
                <div role="tabpanel" id="writing-panel-timeline" aria-labelledby="writing-tab-timeline" hidden></div>
                <div class="writing-mobile-drawer-head" data-wave5b-tools-drawer-head hidden>
                    <div class="writing-drawer-handle" aria-hidden="true"></div>
                    <div class="writing-mobile-drawer-bar">
                        <strong>创作工具</strong>
                        <button type="button" class="secondary-button compact-button" data-wave5b-action="close-tools" aria-label="关闭创作工具抽屉">关闭</button>
                    </div>
                </div>
            </aside>
        </div>
        <div class="writing-wave5b-backdrop" data-wave5b-backdrop="tools" hidden></div>
        <div data-wave5b-budget-host hidden></div>
        <div data-wave5b-cmdk-host hidden></div>`;
}

export function renderConflict(remote, rebound = false) {
    if (!remote) return '<button type="button" class="secondary-button" data-writing-action="compare">查看最新版本</button>';
    const data = remote.writing.research;
    const actors = remote.characters || [];
    return `
        <details class="writing-compare" open>
            <summary>服务器版本 v${remote.contentRevision} · ${escapeHtml(remote.writing.timeline?.name || '主线')} · ${escapeHtml(remote.title)} · ${writingKinds.get(remote.writing.kind)}</summary>
            <div class="writing-review">
                <p>${escapeHtml(remote.writing.brief)}</p>
                ${data ? `<h3>考据 · 严格视角${data.strict ? '开启' : '关闭'}</h3>
                    <p>公开简述：${escapeHtml(data.publicBrief)}</p>
                    ${data.aliases.map(alias => `<p>${escapeHtml(actors.find(item => item.id === alias.actorId)?.name || alias.actorId)} → ${escapeHtml(alias.label)}</p>`).join('')}
                    <ul class="writing-audit-issues">${renderFacts(remote.writing, actors, true)}</ul>` : ''}
                ${remote.writing.scenes.map(scene => `<h3>${escapeHtml(scene.title)}</h3><p>${escapeHtml(scene.text)}</p>`).join('')}
            </div>
        </details>
        <p>${rebound ? '服务器上的素材已调整，本地稿的角色和知情范围不再对应，不能直接覆盖。请先导出正文 TXT 保留本地文字，再载入服务器版本。'
        : '本地稿仍可编辑。选择保留本地稿后，需再次保存才会替换服务器上的整套故事线、检查点、记忆、考据和稿件。仅远端存在的内容也会被覆盖。'}</p>
        <div class="row-actions">
            ${rebound ? '' : '<button type="button" class="secondary-button" data-writing-action="keep-local">保留本地稿继续编辑</button>'}
            <button type="button" class="secondary-button" data-writing-action="use-remote">载入服务器版本</button>
        </div>`;
}
