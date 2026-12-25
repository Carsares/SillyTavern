import { isMemoryStale } from '../../shared/conversation/writing-memory.js';
import { normalizeText } from '../core/utils.js';

export const factCategories = new Map([
    ['character', '人物'], ['relationship', '关系'], ['event', '事件'], ['item', '物件'], ['secret', '秘密'], ['location', '地点'],
]);

export const factLimit = 512;

export function sceneLabel(scene, index) {
    return `${index + 1} · ${scene.title || '未命名场景'}`;
}

/** 作为条目来源时标明出自本作，标题过长则截短。 */
export function sceneSource(title) {
    return `本作场景「${Array.from(title).slice(0, 200).join('')}」`;
}

/** 起效场景和改编关系只看当前故事线，其他分支的设定不参与。 */
export function factTiming({ scenes, activeSceneId, research }) {
    const order = new Map(scenes.map((scene, index) => [scene.id, index]));
    const current = order.get(activeSceneId);
    const applies = item => !item.fromSceneId || order.get(item.fromSceneId) <= current;
    const adapted = new Set((research?.facts || []).filter(item => item.overrides && applies(item)).map(item => item.overrides));
    return { order, applies, adapted };
}

function matcher(query = '') {
    const words = normalizeText(query).split(/\s+/).filter(Boolean);
    return values => {
        const text = normalizeText(values.filter(Boolean).join('\n'));
        return words.every(word => text.includes(word));
    };
}

const inCategory = (category, filter) => !filter || (filter === 'none' ? !category : category === filter);

function hasAccess(visibleTo, filter) {
    if (!filter) return true;
    if (filter === 'author') return visibleTo?.length === 0;
    if (filter === 'public') return visibleTo === null;
    return visibleTo === null || visibleTo.includes(filter.slice('actor:'.length));
}

export function isUnresolvedThreadFact(item) {
    if (!item || item.retired === true) return false;
    const threadState = item.thread?.state;
    if (threadState === 'open') return true;
    if (threadState === 'resolved' || threadState === 'abandoned') return false;
    return item.kind === 'pending' || item.category === 'secret';
}

/**
 * 按条件筛选并分组，返回 [{ label, facts }]。
 * filter: query 多词同时匹配；category 分类或 none；state 为 active、later、unresolved 或条目类型；
 * access 为 author、public 或 actor:角色ID（含公开条目）；group 为 timeline、category 或空（录入顺序）。
 */
export function groupFacts(writing, filter = {}, actors = []) {
    const { query, category, state, access, group } = filter;
    const { order, applies } = factTiming(writing);
    const names = new Map(actors.map(item => [item.id, item.name]));
    const matches = matcher(query);
    const facts = (writing.research?.facts || []).filter(item => inCategory(item.category, category)
        && hasAccess(item.visibleTo, access)
        && (!state || (state === 'active' ? applies(item)
            : state === 'later' ? !applies(item)
                : state === 'unresolved' ? isUnresolvedThreadFact(item)
                    : item.kind === state))
        && matches([item.text, item.source, item.quote, item.url, factCategories.get(item.category), ...(item.visibleTo || []).map(id => names.get(id))]));
    if (!facts.length) return [];
    if (!['timeline', 'category'].includes(group)) return [{ label: '', facts }];
    const buckets = group === 'category'
        ? [...factCategories, [undefined, '未分类']].map(([key, label]) => ({ label, key }))
        : [{ label: '全程', key: '' }, ...writing.scenes.map((scene, index) => ({ label: `自 ${sceneLabel(scene, index)} 起`, key: scene.id })), { label: '场景缺失' }];
    const keyOf = group === 'category' ? item => factCategories.has(item.category) ? item.category : undefined
        : item => !item.fromSceneId ? '' : order.has(item.fromSceneId) ? item.fromSceneId : undefined;
    const grouped = new Map(buckets.map(({ key, label }) => [key, { label, facts: [] }]));
    for (const item of facts) grouped.get(keyOf(item)).facts.push(item);
    return [...grouped.values()].filter(item => item.facts.length);
}

const progressFields = [['location', '地点与时间', 'location'], ['relationships', '人物关系', 'relationship'], ['notes', '物件与备注', 'item']];

/** 汇总当前线各场景已记录的状态和记忆。只读，转为条目时由作者核对。 */
export function progressEntries({ scenes }, { query = '', category = '' } = {}) {
    const matches = matcher(query);
    return scenes.flatMap((scene, index) => {
        const entry = { sceneId: scene.id, scene: sceneLabel(scene, index) };
        const entries = progressFields.flatMap(([field, label, type]) => {
            const text = scene.progress?.[field];
            return typeof text === 'string' && text.trim() ? [{ ...entry, key: `${index}:${field}`, label, category: type, text, visibleTo: [], stale: false }] : [];
        });
        const { memory } = scene;
        if (memory?.text) {
            entries.push({
                ...entry, key: `${index}:memory`, label: '场景记忆', category: 'event', text: memory.text,
                visibleTo: memory.visibleTo, stale: isMemoryStale(memory, scene.text),
            });
        }
        return entries;
    }).filter(item => inCategory(item.category, category) && matches([item.text, item.scene, item.label, factCategories.get(item.category)]));
}

/** 扩大知情范围前的确认文字，无需确认时为空。previous 是修改前的条目。 */
export function disclosureWarning(next, previous) {
    if (next.visibleTo !== null) return '';
    const wasPublic = previous?.visibleTo === null;
    if (next.category === 'secret') {
        return wasPublic && previous.category === 'secret' && previous.kind === next.kind ? ''
            : '这条秘密将公开给所有角色，确定继续吗？';
    }
    return previous && !wasPublic ? '这条资料原本只限部分人知情，将公开给所有角色，确定继续吗？' : '';
}
