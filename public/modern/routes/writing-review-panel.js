import { reviewChecks } from '../actions/writing-review.js';
import { maxReviewers, newReviewer, reviewerWhens } from '../actions/writing-review-panel.js';
import { renderReviewers } from '../components/writing-review-panel.js';
import { renderReviewConnections } from '../components/writing-review.js';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' ? value : '';

/** 旧作品没有审稿人时返回空列表。外部写入的无效值逐项退回默认值。 */
export function readReviewers(review) {
    if (!isObject(review) || !Array.isArray(review.reviewers)) return [];
    return review.reviewers.filter(isObject).slice(0, maxReviewers).map(({ name, instructions, checks, connectionId, when }) => ({
        name: text(name), instructions: text(instructions),
        checks: Array.isArray(checks) ? [...reviewChecks.keys()].filter(key => checks.includes(key)) : [...reviewChecks.keys()],
        connectionId: text(connectionId), when: reviewerWhens.has(when) ? when : 'always',
    }));
}

/** 编辑问题只影响本次结果，不算修改作品。 */
export function bindQuestions(container, questions) {
    container.oninput = ({ target }) => {
        const item = questions()[target.dataset.reviewQuestion];
        if (item) item.text = target.value;
    };
}

/** 只切到考据页并填写问题，搜索仍由作者点击。返回需要提示的文字。 */
export function carryQuestion(find, question) {
    const value = question?.trim();
    if (!value) return '请先填写待核实问题。';
    find('[data-writing-tab="research"]')?.click();
    const input = find('[data-research-field="question"]') || find('[data-research-field="query"]');
    if (!input) return '考据页暂时无法填写，请手动复制问题。';
    if (input.disabled) return '考据正在搜索，请等待完成后再带入问题。';
    const existing = input.value.trim();
    if (existing && existing !== value && !window.confirm('考据页已有问题，确定替换吗？')) return '';
    for (let box = input.closest('details'); box; box = box.parentElement?.closest('details')) box.open = true;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    return '';
}

/** 打开审稿页的审稿人设置，两个页面共用。 */
export function openReviewers(find) {
    find('[data-writing-tab="review"]')?.click();
    const box = find('[data-review="panel"]');
    box.open = true;
    (box.querySelector('[data-reviewer-field="name"]') || box.querySelector('[data-review-action="add-reviewer"]'))?.focus();
}

/** 审稿人名单的编辑。read 返回当前名单，write 保存到草稿并刷新。 */
export function createReviewers({ find, view, read, write }) {
    const list = () => find('[data-review="reviewers"]');
    let savedId = '';

    function show(workConnectionId) {
        savedId = workConnectionId;
        list().innerHTML = renderReviewers(read(), view.connections, savedId);
        // 共用入口只转发单人审稿的字段，这里直接监听。每次打开作品都会换新节点。
        list().oninput = ({ target }) => edit(target);
        showSummary();
    }

    function showSummary() {
        const { length } = read();
        find('[data-review="panel-summary"]').textContent = length ? `首审 + ${length} 人` : '仅首审';
        find('[data-review-action="add-reviewer"]').disabled = length >= maxReviewers;
    }

    // 只更新模型选项，保留其他输入框的光标。
    function showConnections(workConnectionId) {
        savedId = workConnectionId;
        read().forEach(({ connectionId }, index) => {
            const select = find(`[data-reviewer="${index}"] [data-reviewer-field="connectionId"]`);
            if (select) select.innerHTML = renderReviewConnections(view.connections, savedId, connectionId);
        });
    }

    function edit(target) {
        const name = target.dataset.reviewerField;
        const box = target.closest('[data-reviewer]');
        const reviewers = read();
        const item = reviewers[box?.dataset.reviewer];
        if (!item || !Object.hasOwn(item, name)) return;
        item[name] = name === 'checks'
            ? Array.from(box.querySelectorAll('[data-reviewer-field="checks"]:checked'), input => input.value)
            : target.value;
        write(reviewers);
    }

    function add() {
        const reviewers = read();
        if (reviewers.length >= maxReviewers) return;
        write([...reviewers, newReviewer(reviewers)]);
        show(savedId);
        const input = find(`[data-reviewer="${reviewers.length}"] [data-reviewer-field="name"]`);
        input?.focus();
        input?.select();
    }

    function remove(index) {
        const reviewers = read();
        if (!reviewers[index] || !window.confirm(`确定删除审稿人「${reviewers[index].name || '未命名'}」吗？`)) return;
        reviewers.splice(index, 1);
        write(reviewers);
        show(savedId);
        find('[data-review-action="add-reviewer"]').focus();
    }

    return { show, showConnections, add, remove };
}
