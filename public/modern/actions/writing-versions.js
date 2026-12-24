export const versionLimit = 20;

let sequence = 0;

/** 只取可用的版本。扩展字段可能缺失或被外部写坏，不能因此打不开作品。 */
export function readVersions(scene) {
    const { versions } = scene;
    return Array.isArray(versions) ? versions.filter(item => typeof item?.id === 'string' && typeof item.text === 'string') : [];
}

/** 把场景当前正文记为一个版本，超过上限时移除最早的。 */
export function recordVersion(scene, label) {
    const id = globalThis.crypto?.randomUUID?.() || `version-${Date.now().toString(36)}-${++sequence}`;
    const version = { id, at: new Date().toISOString(), label, text: scene.text };
    scene.versions = [...readVersions(scene), version].slice(-versionLimit);
    return version;
}

// 先裁掉首尾相同的行，再按这两项上限决定是否建表，长稿不会占用大块内存。
const MAX_LCS_LINES = 2000;
const MAX_LCS_CELLS = 1_000_000;
const MAX_PAIRED_LINES = 64;

const isLowSurrogate = code => code >= 0xDC00 && code <= 0xDFFF;
const splitsCrlf = (text, index) => text[index - 1] === '\r' && text[index] === '\n';

/** 只裁首尾相同的文字，耗时与长度成正比。 */
function trimDiff(before, after) {
    const max = Math.min(before.length, after.length);
    let start = 0;
    while (start < max && before[start] === after[start]) start++;
    let end = 0;
    while (end < max - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
    // 不从 emoji 等代理对或 CRLF 中间切开。
    if (start && (isLowSurrogate(before.charCodeAt(start)) || isLowSurrogate(after.charCodeAt(start))
        || splitsCrlf(before, start) || splitsCrlf(after, start))) start--;
    if (end && (isLowSurrogate(before.charCodeAt(before.length - end))
        || splitsCrlf(before, before.length - end) || splitsCrlf(after, after.length - end))) end--;
    return [
        [0, before.slice(0, start)],
        [-1, before.slice(start, before.length - end)],
        [1, after.slice(start, after.length - end)],
        [0, before.slice(before.length - end)],
    ];
}

const splitLines = text => text.match(/[^\r\n]+(?:\r\n|\r|\n)?|\r\n|\r|\n/g) || [];

/** 返回保持不变的行在两侧的位置，按先后排列。 */
function matchLines(before, after) {
    const rows = before.length;
    const columns = after.length;
    const matches = [];
    if (!rows || !columns) return matches;
    if (rows > MAX_LCS_LINES || columns > MAX_LCS_LINES || rows * columns > MAX_LCS_CELLS) {
        // 超限时不建表。行数相同且多数行仍在原位，才逐行对照，否则整段视为一处修改。
        if (rows !== columns) return matches;
        before.forEach((line, index) => {
            if (line === after[index]) matches.push([index, index]);
        });
        return matches.length * 2 >= rows ? matches : [];
    }
    // 用编号比较，避免反复比较长行。
    const ids = new Map();
    const encode = line => {
        if (!ids.has(line)) ids.set(line, ids.size);
        return ids.get(line);
    };
    const left = before.map(encode);
    const right = after.map(encode);
    const width = columns + 1;
    const table = new Uint32Array((rows + 1) * width);
    for (let row = rows - 1; row >= 0; row--) {
        for (let column = columns - 1; column >= 0; column--) {
            const cell = row * width + column;
            table[cell] = left[row] === right[column] ? table[cell + width + 1] + 1
                : Math.max(table[cell + width], table[cell + 1]);
        }
    }
    let row = 0;
    let column = 0;
    while (row < rows && column < columns) {
        const cell = row * width + column;
        if (left[row] === right[column]) matches.push([row++, column++]);
        else if (table[cell + width] >= table[cell + 1]) row++;
        else column++;
    }
    return matches;
}

/** 行数相同的小段逐行细分，其余整段只裁首尾。 */
function diffHunk(before, after) {
    return before.length === after.length && before.length <= MAX_PAIRED_LINES
        ? before.flatMap((line, index) => trimDiff(line, after[index]))
        : trimDiff(before.join(''), after.join(''));
}

function diffLines(before, after) {
    const oldLines = splitLines(before);
    const newLines = splitLines(after);
    const max = Math.min(oldLines.length, newLines.length);
    let start = 0;
    while (start < max && oldLines[start] === newLines[start]) start++;
    let end = 0;
    while (end < max - start && oldLines[oldLines.length - 1 - end] === newLines[newLines.length - 1 - end]) end++;
    const oldMiddle = oldLines.slice(start, oldLines.length - end);
    const newMiddle = newLines.slice(start, newLines.length - end);

    const parts = [[0, oldLines.slice(0, start).join('')]];
    let row = 0;
    let column = 0;
    for (const [nextRow, nextColumn] of [...matchLines(oldMiddle, newMiddle), [oldMiddle.length, newMiddle.length]]) {
        if (nextRow > row || nextColumn > column) {
            parts.push(...diffHunk(oldMiddle.slice(row, nextRow), newMiddle.slice(column, nextColumn)));
        }
        if (nextRow < oldMiddle.length) parts.push([0, oldMiddle[nextRow]]);
        row = nextRow + 1;
        column = nextColumn + 1;
    }
    parts.push([0, oldLines.slice(oldLines.length - end).join('')]);
    return parts;
}

/**
 * 返回 [类型, 文字] 列表：-1 删除，1 新增，0 未变。
 * 去掉新增即为原文，去掉删除即为新文，逐字一致。
 */
export function diffText(before, after) {
    const Dmp = globalThis.diff_match_patch;
    if (typeof Dmp === 'function') {
        const dmp = new Dmp();
        const parts = dmp.diff_main(before, after);
        dmp.diff_cleanupSemantic(parts);
        return parts.map(part => [part[0], part[1]]);
    }
    const merged = [];
    for (const [type, text] of diffLines(before, after)) {
        if (!text) continue;
        const last = merged.at(-1);
        if (last?.[0] === type) last[1] += text;
        else merged.push([type, text]);
    }
    return merged;
}
