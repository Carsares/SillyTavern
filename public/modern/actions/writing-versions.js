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

const isLowSurrogate = code => code >= 0xDC00 && code <= 0xDFFF;

function trimDiff(before, after) {
    const max = Math.min(before.length, after.length);
    let start = 0;
    while (start < max && before[start] === after[start]) start++;
    let end = 0;
    while (end < max - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
    // 不从 emoji 等代理对中间切开。
    if (start && (isLowSurrogate(before.charCodeAt(start)) || isLowSurrogate(after.charCodeAt(start)))) start--;
    if (end && isLowSurrogate(before.charCodeAt(before.length - end))) end--;
    return [
        [0, before.slice(0, start)],
        [-1, before.slice(start, before.length - end)],
        [1, after.slice(start, after.length - end)],
        [0, before.slice(before.length - end)],
    ];
}

/** 返回 [类型, 文字] 列表：-1 删除，1 新增，0 未变。 */
export function diffText(before, after) {
    const Dmp = globalThis.diff_match_patch;
    if (typeof Dmp === 'function') {
        const dmp = new Dmp();
        const parts = dmp.diff_main(before, after);
        dmp.diff_cleanupSemantic(parts);
        return parts.map(part => [part[0], part[1]]);
    }
    // 局部返修通常不改行数，逐行截取可以分别标出多处修改。
    const oldLines = before.match(/[^\n]*\n|[^\n]+$/g) || [];
    const newLines = after.match(/[^\n]*\n|[^\n]+$/g) || [];
    const parts = oldLines.length === newLines.length
        ? oldLines.flatMap((line, index) => line === newLines[index] ? [[0, line]] : trimDiff(line, newLines[index]))
        : trimDiff(before, after);
    const merged = [];
    for (const [type, text] of parts) {
        if (!text) continue;
        const last = merged.at(-1);
        if (last?.[0] === type) last[1] += text;
        else merged.push([type, text]);
    }
    return merged;
}
