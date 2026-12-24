function chapterTitleOf(scene) {
    return typeof scene?.chapterTitle === 'string' ? scene.chapterTitle.trim() : '';
}

/**
 * 按场景的 chapterTitle 进行视觉分组，保持 scenes[] 完全扁平（纯函数，绝不修改输入）。
 * 若所有场景均无非空 chapterTitle，返回 hasChapters: false，单组直出。
 */
export function groupScenesByChapter(scenes) {
    const list = Array.isArray(scenes) ? scenes : [];
    const hasChapters = list.some(scene => chapterTitleOf(scene).length > 0);
    if (!hasChapters) {
        return {
            hasChapters: false,
            groups: [{ chapterTitle: '', scenes: list.map((scene, index) => ({ scene, index })) }],
        };
    }

    const groups = [];
    let current = null;
    for (let index = 0; index < list.length; index++) {
        const scene = list[index];
        const chapterTitle = chapterTitleOf(scene);
        if (chapterTitle) {
            current = { chapterTitle, scenes: [{ scene, index }] };
            groups.push(current);
        } else {
            if (!current) {
                current = { chapterTitle: '', scenes: [] };
                groups.push(current);
            }
            current.scenes.push({ scene, index });
        }
    }
    return { hasChapters: true, groups };
}

/**
 * 格式化导出文稿（md / txt）。
 * 当所有场景均无非空 chapterTitle 时，输出与旧公式逐字节一致。
 */
export function formatExportManuscript(title, scenes, format = 'txt') {
    const list = Array.isArray(scenes) ? scenes : [];
    const md = format === 'md';
    const hasChapters = list.some(scene => chapterTitleOf(scene).length > 0);
    if (!hasChapters) {
        return [(md ? '# ' : '') + title, ...list.flatMap(scene => [(md ? '## ' : '') + scene.title, scene.text])].join('\n\n');
    }

    const lines = [(md ? '# ' : '') + title];
    let inChapter = false;
    for (const scene of list) {
        const chapterTitle = chapterTitleOf(scene);
        if (chapterTitle) {
            inChapter = true;
            lines.push((md ? '## ' : '') + chapterTitle);
        }
        lines.push((md ? (inChapter ? '### ' : '## ') : '') + scene.title, scene.text);
    }
    return lines.join('\n\n');
}

/**
 * 从 beforeIndex 之前向前查找最近一个包含非空 progress 的场景，仅继承 location/relationships/notes 并重置 rotation 为 0。
 * 绝不复制 memory、versions、worldInfo 或 publicProjections。
 */
export function latestEffectiveProgress(scenes, beforeIndex = scenes?.length ?? 0) {
    const list = Array.isArray(scenes) ? scenes : [];
    const upper = Number.isInteger(beforeIndex) ? Math.min(beforeIndex, list.length) : list.length;
    for (let index = upper - 1; index >= 0; index--) {
        const progress = list[index]?.progress;
        if (!progress || typeof progress !== 'object') continue;
        const location = typeof progress.location === 'string' ? progress.location : '';
        const relationships = typeof progress.relationships === 'string' ? progress.relationships : '';
        const notes = typeof progress.notes === 'string' ? progress.notes : '';
        if (location.trim() || relationships.trim() || notes.trim()) {
            return { rotation: 0, location, relationships, notes };
        }
    }
    return null;
}
