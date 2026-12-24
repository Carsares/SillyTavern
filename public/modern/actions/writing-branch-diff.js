import { timelineOf } from './writing-timeline.js';

function textOf(value) {
    return typeof value === 'string' ? value : '';
}

function normalizeSceneList(scenes) {
    if (!Array.isArray(scenes)) return [];
    const seen = new Set();
    const list = [];
    for (const scene of scenes) {
        if (!scene || typeof scene.id !== 'string' || !scene.id || seen.has(scene.id)) continue;
        seen.add(scene.id);
        list.push({
            id: scene.id,
            title: textOf(scene.title),
            chapterTitle: textOf(scene.chapterTitle),
            text: textOf(scene.text),
        });
    }
    return list;
}

/**
 * 严格按 scene.id 对齐当前活动线与指定分支的场景差异（纯函数，绝不修改输入）。
 */
export function compareBranches(writing, otherBranchId) {
    const timeline = timelineOf(writing || {});
    const otherBranch = timeline.branches.find(item => item.id === otherBranchId);
    if (!otherBranch) {
        throw new Error('请先选择要对比的分支。');
    }

    const currentScenes = normalizeSceneList(writing?.scenes);
    const otherScenes = normalizeSceneList(otherBranch.data?.scenes);

    const currentById = new Map(currentScenes.map((scene, index) => [scene.id, { scene, index }]));
    const otherById = new Map(otherScenes.map((scene, index) => [scene.id, { scene, index }]));

    // 仅在共同存在的场景中比较相对顺序，避免前部插入场景时把后续未调序场景误标为重排。
    const currentSharedRank = new Map();
    let rank = 0;
    for (const scene of currentScenes) {
        if (otherById.has(scene.id)) currentSharedRank.set(scene.id, rank++);
    }
    const otherSharedRank = new Map();
    rank = 0;
    for (const scene of otherScenes) {
        if (currentById.has(scene.id)) otherSharedRank.set(scene.id, rank++);
    }

    const items = [];
    let modified = 0;
    let onlyCurrent = 0;
    let onlyOther = 0;
    let reordered = 0;
    let unchanged = 0;

    for (let currentIndex = 0; currentIndex < currentScenes.length; currentIndex++) {
        const current = currentScenes[currentIndex];
        const otherEntry = otherById.get(current.id);
        if (!otherEntry) {
            onlyCurrent++;
            items.push({
                sceneId: current.id,
                status: 'only-current',
                currentIndex,
                otherIndex: -1,
                reordered: false,
                currentTitle: current.title,
                otherTitle: '',
                currentChapterTitle: current.chapterTitle,
                otherChapterTitle: '',
                beforeText: '',
                afterText: current.text,
            });
            continue;
        }

        const { scene: other, index: otherIndex } = otherEntry;
        const moved = currentSharedRank.get(current.id) !== otherSharedRank.get(current.id);
        const changed = current.title !== other.title
            || current.chapterTitle !== other.chapterTitle
            || current.text !== other.text;

        if (moved) reordered++;
        if (changed) modified++;
        else unchanged++;

        items.push({
            sceneId: current.id,
            status: changed ? 'modified' : 'unchanged',
            currentIndex,
            otherIndex,
            reordered: moved,
            currentTitle: current.title,
            otherTitle: other.title,
            currentChapterTitle: current.chapterTitle,
            otherChapterTitle: other.chapterTitle,
            beforeText: other.text,
            afterText: current.text,
        });
    }

    for (let otherIndex = 0; otherIndex < otherScenes.length; otherIndex++) {
        const other = otherScenes[otherIndex];
        if (currentById.has(other.id)) continue;
        onlyOther++;
        items.push({
            sceneId: other.id,
            status: 'only-other',
            currentIndex: -1,
            otherIndex,
            reordered: false,
            currentTitle: '',
            otherTitle: other.title,
            currentChapterTitle: '',
            otherChapterTitle: other.chapterTitle,
            beforeText: other.text,
            afterText: '',
        });
    }

    return {
        currentName: timeline.name,
        otherName: otherBranch.name,
        otherBranchId: otherBranch.id,
        summary: {
            total: items.length,
            modified,
            onlyCurrent,
            onlyOther,
            reordered,
            unchanged,
        },
        items,
    };
}
