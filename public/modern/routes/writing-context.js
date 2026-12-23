import { writingProblem } from '../actions/writing.js';
import { renderContext, renderContextItems } from '../components/writing-context.js';

// 只在用户打开时读取。session 随作品或账号切换失效，迟到的响应不再显示。
export function createContextHistory({ find, api, view }) {
    const part = name => find(`[data-context="${name}"]`);
    const button = action => find(`[data-context-action="${action}"]`);
    let session = {};
    let loading = false;
    let next = null;
    let selected = '';

    function reset() {
        session = {};
        loading = false;
        next = null;
        selected = '';
    }

    async function load(more) {
        if (loading || more && !next) return;
        const work = view.draft;
        if (!more) {
            reset();
            part('list').innerHTML = part('detail').innerHTML = '';
        }
        const current = session;
        loading = true;
        part('status').textContent = '正在读取发送记录…';
        button('load').disabled = button('more').disabled = true;
        let message;
        try {
            const { items, nextBefore } = await api.contexts(work.id, more ? next : undefined);
            if (current !== session) return;
            next = nextBefore;
            const html = renderContextItems(items, view.draft.writing);
            if (more) part('list').insertAdjacentHTML('beforeend', html);
            else part('list').innerHTML = html;
            message = items.length || more ? '' : '还没有发送记录。成功生成一次后再来查看。';
        } catch (error) {
            if (current !== session) return;
            message = `读取失败。${writingProblem(error).message}`;
        }
        loading = false;
        part('status').textContent = message;
        button('load').textContent = '刷新发送记录';
        button('load').disabled = button('more').disabled = false;
        button('more').hidden = !next;
    }

    async function show(target) {
        const id = target.dataset.contextTurn;
        if (target.dataset.writingAudit !== undefined) {
            part('detail').closest('details').open = true;
        }
        const current = session;
        const work = view.draft;
        selected = id;
        for (const item of part('list').querySelectorAll('[data-context-turn]')) {
            item.setAttribute('aria-pressed', String(item.dataset.contextTurn === id));
        }
        part('detail').innerHTML = '';
        part('status').textContent = '正在读取发送内容…';
        const latest = () => current === session && selected === id;
        try {
            const context = await api.context(work.id, id);
            if (!latest()) return;
            part('detail').innerHTML = renderContext(context);
            part('status').textContent = '';
            part('content').focus();
        } catch (error) {
            if (latest()) part('status').textContent = `读取失败。${writingProblem(error).message}`;
        }
    }

    async function handle(target) {
        if (target.dataset.contextTurn) await show(target);
        else await load(target.dataset.contextAction === 'more');
    }

    return { reset, handle };
}
