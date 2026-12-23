import { findHints } from '../actions/writing-hints.js';
import { questionLimits, topicQuestion } from '../actions/writing-questions.js';
import { renderHint } from '../components/writing-questions.js';

// 只在稿件已保存时提示。结果不写入作品，也不算未处理内容。忽略记录保留到当前账号离开工作台。
export function createHints({ find, view, listed }) {
    const ignored = new Set();
    let scans = new WeakMap();
    let latest = null;

    const currentScene = () => view.draft.writing.scenes.find(scene => scene.id === view.draft.writing.activeSceneId);
    const ignoreKey = (sceneId, term) => JSON.stringify([view.draft.id, view.draft.writing.timeline?.id, sceneId, term]);

    // 输入时稿件未保存，直接返回。保存后同一版本只扫描一次。
    function read() {
        const { draft, dirty, conflict } = view;
        if (!draft?.id || dirty || conflict) return [];
        const scene = currentScene();
        const { text } = scene;
        if (latest?.scene !== scene || latest.text !== text || latest.revision !== draft.contentRevision) {
            latest = { scene, text, revision: draft.contentRevision, found: findHints(draft.writing, scans.get(scene)) };
            scans.set(scene, latest);
        }
        return latest.found.filter(({ term }) => !ignored.has(ignoreKey(scene.id, term)));
    }

    function unseen() {
        const found = read();
        if (!found.length) return found;
        const terms = listed(currentScene().id);
        return found.filter(({ term }) => !terms.has(term));
    }

    function status() {
        const { length } = unseen();
        let box = find('[data-research="hint"]');
        if (!box) {
            if (!length) return;
            // 放在页签下方，资料、导演等页共用一处。
            find('.writing-tabs')?.insertAdjacentHTML('afterend', renderHint());
            box = find('[data-research="hint"]');
            if (!box) return;
        }
        box.hidden = !length;
        const text = length ? `当前场景有 ${length} 个资料点尚未考据。` : '';
        const label = find('[data-research="hint-text"]');
        if (label.textContent !== text) label.textContent = text;
    }

    function ignore(sceneId, term, value = true) {
        if (value) ignored.add(ignoreKey(sceneId, term));
        else ignored.delete(ignoreKey(sceneId, term));
    }

    function ignoreAll() {
        for (const { term } of unseen()) ignore(currentScene().id, term);
        status();
        find('[data-writing-tab][aria-selected="true"]')?.focus();
    }

    /** 供考据页列出的疑点，超出上限的留待下次查看。 */
    function questions() {
        const found = read();
        return {
            items: found.slice(0, questionLimits.items).map(item => topicQuestion(currentScene().text, item)),
            more: Math.max(0, found.length - questionLimits.items),
        };
    }

    function reset() {
        scans = new WeakMap();
        latest = null;
    }

    return { status, ignore, ignoreAll, questions, reset };
}
