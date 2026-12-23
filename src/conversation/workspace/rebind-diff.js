import { isDeepStrictEqual } from 'node:util';

// Never dump whole resource objects or connection fields into the preview. Suppress
// credential-like literals before trimming, even if the marker lies outside the excerpt.
export function excerpt(value, offset = 0, limit = 72) {
    const text = String(value ?? '');
    if (/\b(?:bearer\s+|sk-[a-z\d_-]{6,}|(?:api[_-]?key|authorization|cookie|password|secret|credential|(?:(?:refresh|access)[_-]?)?token)["']?\s*[:=]|https?:\/\/[^/\s]+@)|[?&]key=/i.test(text)) return '〔敏感内容已隐藏〕';
    const start = Math.max(0, offset - 16);
    const result = text.slice(start, start + limit).toWellFormed().replace(/\s+/g, ' ');
    return (start ? '…' : '') + (result || '（空）') + (start + limit < text.length ? '…' : '');
}

function difference(before = '', after = '') {
    let index = 0;
    while (index < before.length && before[index] === after[index]) index++;
    return excerpt(before, index) + ' → ' + excerpt(after, index);
}

function entryDiff(before, after) {
    const entry = after ?? before;
    const label = '条目 ' + excerpt(entry.id, 0, 24);
    if (!before || !after) return (after ? '新增' : '移除') + label + '「' + excerpt(entry.content) + '」';
    if (before.content !== after.content) return label + ' 内容 ' + difference(before.content, after.content);
    for (const [key, name] of Object.entries({ keys: '关键词', secondaryKeys: '次关键词', enabled: '启用', constant: '常驻',
        duration: '持续', cooldown: '冷却', priority: '优先级', probability: '概率', role: '角色', secondaryMode: '匹配方式',
        matchWholeWords: '全词匹配', caseSensitive: '区分大小写', recursive: '递归', group: '分组', groupWeight: '分组权重',
        groupOverride: '分组优先', useGroupScoring: '分组评分', delay: '延迟', delayUntilRecursion: '递归延迟',
        excludeRecursion: '排除递归', preventRecursion: '阻止递归', scanDepth: '扫描深度' })) {
        if (isDeepStrictEqual(before[key], after[key])) continue;
        const show = value => Array.isArray(value) ? value.join('、') : String(value ?? '无');
        return label + ' ' + name + ' ' + difference(show(before[key]), show(after[key]));
    }
    return label + '「' + excerpt(entry.content) + '」注入位置或规则已变更';
}

function bookDiff(before, after) {
    const details = [];
    const old = new Map(before?.entries.map(item => [item.id, item]));
    const next = new Map(after?.entries.map(item => [item.id, item]));
    let added = 0, removed = 0, changed = 0;
    for (const id of new Set([...old.keys(), ...next.keys()])) {
        const a = old.get(id), b = next.get(id);
        if (!a) added++;
        else if (!b) removed++;
        else if (!isDeepStrictEqual(a, b)) changed++;
        else continue;
        if (details.length < 5) details.push(entryDiff(a, b));
    }
    details.unshift(`共 ${old.size} → ${next.size} 条，新增 ${added}、移除 ${removed}、修改 ${changed} 条${added + removed + changed > 5 ? '（仅列前 5 条）' : ''}`);
    if (before && after) {
        if (Boolean(before.tavern) !== Boolean(after.tavern)) details.push(after.tavern ? '启用高级世界书' : '关闭高级世界书');
        if (before.scanDepth !== after.scanDepth) details.push(`扫描深度 ${before.scanDepth} → ${after.scanDepth}`);
        if (before.maxRecursion !== after.maxRecursion) details.push(`递归层数 ${before.maxRecursion} → ${after.maxRecursion}`);
        if (!added && !removed && !changed && !isDeepStrictEqual([...old.keys()], [...next.keys()])) details.push('条目顺序已变更');
    }
    return details;
}

export function describeChange(sourceId, before, after, retained = false) {
    const { kind, name } = after ?? before;
    const status = !before ? 'added' : !after ? 'removed' : before === after ? 'unchanged' : 'changed';
    const details = [];
    if (status === 'unchanged') details.push(retained ? '保留作品内的快照，未同步。' : '与作品内的快照一致。');
    else {
        if (before && after && before.name !== after.name) details.push('名称 ' + difference(before.name, after.name));
        if (kind === 'worldbook') details.push(...bookDiff(before?.data, after?.data));
        else for (const [key, label] of Object.entries({ description: '描述', personality: '性格', scenario: '场景' })) {
            const old = before?.data[key] ?? '', next = after?.data[key] ?? '';
            if (old !== next) details.push(label + ' ' + difference(old, next));
        }
    }
    return { kind, name: excerpt(name, 0, 256), sourceId: sourceId && excerpt(sourceId, 0, 256), status, details };
}
