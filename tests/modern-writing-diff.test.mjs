import test from 'node:test';
import assert from 'node:assert/strict';
import { diffText } from '../public/modern/actions/writing-versions.js';
import { capDiffParts, MAX_DIFF_DOM_PARTS, renderDiff } from '../public/modern/components/writing-review.js';
import { renderRewriteDiff } from '../public/modern/components/writing-rewrite.js';

const side = (parts, sign) => parts.filter(([type]) => type * sign >= 0).map(([, text]) => text).join('');
const pick = (parts, type) => parts.filter(part => part[0] === type).map(([, text]) => text);
const count = (html, pattern) => (html.match(pattern) || []).length;

/** 两侧逐字还原，且没有空片段、相邻同类片段或被切开的字符。 */
function check(before, after) {
    const parts = diffText(before, after);
    assert.ok(side(parts, -1) === before, '未能还原原文');
    assert.ok(side(parts, 1) === after, '未能还原新文');
    parts.forEach(([type, text], index) => {
        assert.ok(text);
        assert.notEqual(type, parts[index - 1]?.[0]);
    });
    for (const sign of [-1, 1]) {
        const visible = parts.filter(([type]) => type * sign >= 0);
        visible.slice(1).forEach(([, text], index) => {
            const joint = visible[index][1].at(-1) + text[0];
            assert.doesNotMatch(joint, /^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|\r\n)$/);
        });
    }
    return parts;
}

function timed(run, limit = 500) {
    const start = performance.now();
    const result = run();
    const elapsed = performance.now() - start;
    assert.ok(elapsed < limit, `耗时 ${Math.round(elapsed)} 毫秒`);
    return result;
}

/** 记录运行期间最大的定长数组，确认超限时没有建表。 */
function largestTable(run) {
    const Original = globalThis.Uint32Array;
    let largest = 0;
    globalThis.Uint32Array = class extends Original {
        constructor(size) {
            super(size);
            largest = Math.max(largest, this.length);
        }
    };
    try {
        run();
    } finally {
        globalThis.Uint32Array = Original;
    }
    return largest;
}

test('相同与空文本', () => {
    assert.deepEqual(check('', ''), []);
    assert.deepEqual(check('甲\n乙', '甲\n乙'), [[0, '甲\n乙']]);
    assert.deepEqual(check('', '甲\n'), [[1, '甲\n']]);
    assert.deepEqual(check('甲\n', ''), [[-1, '甲\n']]);
});

test('行内小改逐处标出，未变的文字不重复', () => {
    assert.deepEqual(check('他说你好。\n雨停了。\n她走了。\n', '他说您好。\n雨停了。\n她来了。\n'), [
        [0, '他说'], [-1, '你'], [1, '您'], [0, '好。\n雨停了。\n她'], [-1, '走'], [1, '来'], [0, '了。\n'],
    ]);
    // 相邻两行都有修改时仍逐行对照。
    assert.deepEqual(pick(check('甲一乙\n丙二丁\n', '甲三乙\n丙四丁\n'), -1), ['一', '二']);
});

test('插入和删除段落不会合并成一大段', () => {
    const lines = Array.from({ length: 40 }, (_, index) => `第${index}段正文。\n`);
    const added = [...lines.slice(0, 5), '新增甲。\n', ...lines.slice(5, 30), '新增乙。\n', ...lines.slice(30)].join('');
    assert.deepEqual(pick(check(lines.join(''), added), 1), ['新增甲。\n', '新增乙。\n']);
    assert.deepEqual(pick(check(lines.join(''), added), -1), []);
    assert.deepEqual(pick(check(added, lines.join('')), -1), ['新增甲。\n', '新增乙。\n']);
});

test('行数相同但整体移位或换序时按内容对齐', () => {
    assert.deepEqual(check('甲\n乙\n丙\n丁\n', '新\n甲\n乙\n丙\n'), [[1, '新\n'], [0, '甲\n乙\n丙\n'], [-1, '丁\n']]);
    const parts = check('甲\n乙\n丙\n', '丙\n甲\n乙\n');
    assert.deepEqual(parts, [[1, '丙\n'], [0, '甲\n乙\n'], [-1, '丙\n']]);
});

test('重复行只标出实际增减', () => {
    assert.deepEqual(check('雨。\n雨。\n', '雨。\n雨。\n雨。\n'), [[0, '雨。\n雨。\n'], [1, '雨。\n']]);
    const parts = check('甲\n\n甲\n\n乙\n\n甲\n', '甲\n\n乙\n\n甲\n\n甲\n');
    assert.equal(pick(parts, -1).join('').length, pick(parts, 1).join('').length);
});

test('末尾换行的有无单独标出，续写不重复原段', () => {
    assert.deepEqual(check('甲\n乙', '甲\n乙\n'), [[0, '甲\n乙'], [1, '\n']]);
    assert.deepEqual(check('甲\n乙\n', '甲\n乙'), [[0, '甲\n乙'], [-1, '\n']]);
    assert.deepEqual(check('甲\n乙', '甲\n乙\n\n丙'), [[0, '甲\n乙'], [1, '\n\n丙']]);
});

test('保留 CRLF、CR 与混合换行，不切开 CRLF', () => {
    assert.deepEqual(check('甲\r\n乙\r\n', '甲\r\n丙\r\n乙\r\n'), [[0, '甲\r\n'], [1, '丙\r\n'], [0, '乙\r\n']]);
    assert.deepEqual(check('甲\r\n', '甲\n'), [[0, '甲'], [-1, '\r\n'], [1, '\n']]);
    check('甲\r\n', '甲\r');
    check('甲\r', '甲\r\n');
    check('甲\r\n', '甲\r\r\n');
    check('\n\r\n\r', '\r\n\n\r\n');
    assert.deepEqual(check('甲\r乙\r丙', '甲\r丁\r丙'), [[0, '甲\r'], [-1, '乙'], [1, '丁'], [0, '\r丙']]);
});

test('不切开代理对', () => {
    // 两组分别共用高位和低位代理。
    assert.deepEqual(check('雨😀停', '雨😁停'), [[0, '雨'], [-1, '😀'], [1, '😁'], [0, '停']]);
    assert.deepEqual(check('雨\u{1F600}停', '雨\u{1FA00}停'), [[0, '雨'], [-1, '\u{1F600}'], [1, '\u{1FA00}'], [0, '停']]);
    check('😀😀\n', '😀\n');
    check('👨‍👩‍👧\n甲', '👨‍👩‍👦\n甲\n😀');
});

test('随机短文本双向还原', () => {
    let seed = 7;
    const random = limit => (seed = seed * 48271 % 2147483647) % limit;
    const tokens = ['甲', '乙', '\n', '\r\n', '\r', '😀', '😁', '\u{1FA00}', 'a'];
    const make = () => Array.from({ length: random(14) }, () => tokens[random(tokens.length)]).join('');
    for (let round = 0; round < 3000; round++) check(make(), make());
});

test('一万行全不相同也不建表，两侧仍可还原', () => {
    const before = Array.from({ length: 10_000 }, (_, index) => `旧${index}句\n`).join('');
    const after = Array.from({ length: 10_000 }, (_, index) => `新${index}段\n`).join('');
    const parts = timed(() => diffText(before, after));
    assert.ok(parts.length <= 4);
    check(before, after);
    assert.equal(largestTable(() => diffText(before, after)), 0);
    assert.ok(count(timed(() => renderDiff(before, after, '对比')), /<(?:del|ins|span|p)\b/g) <= 4);
});

test('建表大小受行数和乘积两项上限约束，首尾相同的行不计入', () => {
    const make = (length, name) => Array.from({ length }, (_, index) => `${name}${index}\n`).join('');
    const cells = (rows, columns) => largestTable(() => check(make(rows, '旧'), make(columns, '新')));
    assert.equal(cells(999, 999), 1_000_000);
    assert.equal(cells(1000, 1000), 0);
    assert.equal(cells(1001, 1000), 0);
    assert.equal(cells(2001, 2), 0);
    assert.equal(cells(2000, 498), 2001 * 499);
    const shared = make(20_000, '同');
    const parts = timed(() => check(shared + '甲\n' + shared, shared + '乙\n丙\n' + shared));
    assert.deepEqual(parts.map(([type]) => type), [0, -1, 1, 0]);
});

test('超限长稿行数不变时仍逐处标出少量修改', () => {
    const lines = Array.from({ length: 5000 }, (_, index) => `第${index}行。\n`);
    const edited = lines.map((line, index) => index % 1000 === 500 ? line.replace('行', '句') : line);
    const parts = timed(() => check(lines.join(''), edited.join('')));
    assert.deepEqual(pick(parts, -1), Array(5).fill('行'));
    assert.deepEqual(pick(parts, 1), Array(5).fill('句'));
});

test('二十万字单行只裁首尾', () => {
    const text = '雨'.repeat(200_000);
    const edited = text.slice(0, 100_000) + '晴' + text.slice(100_001);
    const parts = timed(() => diffText(text, edited));
    assert.deepEqual(parts.map(([type, part]) => [type, part.length]), [[0, 100_000], [-1, 1], [1, 1], [0, 99_999]]);
    check(text, edited);
    const other = '晴'.repeat(200_000);
    assert.equal(timed(() => diffText(text, other)).length, 2);
    check(text, other);
});

test('片段过多时限制页面节点并说明省略处数', () => {
    const lines = Array.from({ length: 900 }, (_, index) => `第${index}行。\n`);
    const before = lines.join('');
    const after = lines.map((line, index) => index % 2 ? line : line.replace('行', '句')).join('');
    const parts = check(before, after);
    assert.ok(parts.length > MAX_DIFF_DOM_PARTS);
    const { shown, omitted } = capDiffParts(parts);
    assert.ok(shown.length <= MAX_DIFF_DOM_PARTS);
    assert.equal(pick(shown, -1).length, pick(shown, 1).length);
    assert.equal(pick(shown, -1).length + omitted, 450);
    for (const html of [renderDiff(before, after, '对比'), renderRewriteDiff(before, after)]) {
        assert.ok(html.includes(`其余 ${omitted} 处差异已省略，避免页面卡顿`));
        assert.equal(count(html, /<del>第|<del>行/g), pick(shown, -1).length);
        assert.ok(count(html, /<(?:del|ins|span|p)\b/g) <= MAX_DIFF_DOM_PARTS + 2);
    }
});

test('上限以内完整显示，末尾只剩未变文字时不提示省略', () => {
    const html = renderDiff('他说<你>好。\n雨停了。\n', '他说<您>好。\n雨停了。\n完', '对比');
    assert.match(html, /他说&lt;<del>你<\/del><ins>您<\/ins>&gt;好。\n雨停了。\n<ins>完<\/ins><\/div>/);
    assert.match(renderDiff('甲', '甲', '对比'), /内容相同。/);
    const parts = [[-1, '甲'], [1, '乙'], [0, '丙']];
    assert.deepEqual(capDiffParts(parts, 3), { shown: parts, omitted: 0 });
    assert.deepEqual(capDiffParts(parts, 2), { shown: parts.slice(0, 2), omitted: 0 });
    const longer = [...parts, [-1, '丁'], [1, '戊']];
    assert.deepEqual(capDiffParts(longer, 4), { shown: parts, omitted: 1 });
});

test('global diff library cannot split surrogate pairs or CRLF', t => {
    const old = globalThis.diff_match_patch;
    t.after(() => {
        if (old === undefined) delete globalThis.diff_match_patch;
        else globalThis.diff_match_patch = old;
    });
    globalThis.diff_match_patch = class { constructor() { assert.fail('unsafe diff path'); } };
    check('😀', '😁');
    check('\r\n', '\n');
});

test('80 emoji stay intact and unchanged trailing text respects the DOM limit', () => {
    const middle = '😀'.repeat(80);
    const html = renderDiff('甲\n' + middle + '\n乙', '丙\n' + middle + '\n丁', '对比');
    assert.ok(html.includes(middle));
    assert.doesNotMatch(html, /省略/);
    const parts = Array.from({ length: 401 }, (_, i) => [i % 2, '文']);
    assert.deepEqual(capDiffParts(parts), { shown: parts.slice(0, 400), omitted: 0 });
});
