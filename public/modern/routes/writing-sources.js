import { renderSourceChips, renderSourceLinks, renderSourceOptions, sourcePageSize, writingSources } from '../components/writing-sources.js';

// 搜索和勾选只触及对应素材列表。选择顺序由 sources 持有，与搜索结果或当前页无关。
export function createSourcePicker({ state, find, changed, renderSelected = renderSourceChips }) {
    let choices;
    let work;
    const limits = {};

    function showOptions(key, more = false) {
        const query = find(`[data-writing-search="${key}"]`).value;
        const list = find(`[data-writing-options="${key}"]`);
        const top = more ? list.scrollTop : 0;
        limits[key] = more ? limits[key] + sourcePageSize : sourcePageSize;
        list.innerHTML = renderSourceOptions(key, choices[key], work.writing.sources[key], query, limits[key]);
        list.scrollTop = top;
    }

    function showSelection(key) {
        const ids = work.writing.sources[key];
        find(`[data-writing-count="${key}"]`).textContent = `已选 ${ids.length}${key === 'characterIds' ? ' 张' : ' 本'}`;
        find(`[data-writing-chips="${key}"]`).innerHTML = renderSelected(key, choices[key], ids);
    }

    function select(key, id, checked) {
        const ids = work.writing.sources[key];
        if (checked === ids.includes(id)) return;
        if (checked) ids.push(id);
        else ids.splice(ids.indexOf(id), 1);
        showSelection(key);
        changed();
    }

    function remove(key, id) {
        select(key, id, false);
        const list = find(`[data-writing-options="${key}"]`);
        const input = Array.from(list.querySelectorAll('input')).find(control => control.value === id);
        if (input) input.checked = false;
        find(`[data-writing-search="${key}"]`).focus({ preventScroll: true });
    }

    function update(draft) {
        work = draft;
        if (!work) {
            choices = null;
            return;
        }
        choices = writingSources(state, work.id ? work.writing.sources : null);
        if (work.id) {
            find('[data-writing-links]').innerHTML = renderSourceLinks(choices, work.writing.sources);
        } else {
            for (const key of Object.keys(choices)) {
                showOptions(key);
                showSelection(key);
            }
        }
    }

    return { update, select, remove, showOptions, showSelection };
}
