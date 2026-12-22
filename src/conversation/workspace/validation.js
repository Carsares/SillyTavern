import { isDeepStrictEqual } from 'node:util';
import { ProtocolError } from '../../../public/shared/conversation/schemas/index.js';

const WRITING_KINDS = ['fanfic', 'original', 'short', 'interactive', 'continuation'];

export function unsupported(...fields) { throw new ProtocolError('workspace-unsupported', 'Selected workspace settings cannot be represented by this Agent adapter', 422, { fields }); }
export function check(ok, field) { if (!ok) unsupported(field); }
export function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

export function checkWritingTitle(title) {
    check(typeof title === 'string' && title.trim() && title.length <= 256, 'title');
}

// Creation accepts only the workspace input fields. Saved manuscripts may carry extensions.
export function checkWriting(writing, { creating = false } = {}) {
    check(object(writing), 'writing');
    if (creating) check(Object.keys(writing).every(key => ['kind', 'brief', 'scenes', 'activeSceneId'].includes(key)), 'writing');
    else check(writing.version === 1, 'writing.version');
    const { kind, brief, scenes, activeSceneId } = writing;
    check(WRITING_KINDS.includes(kind), 'writing.kind');
    check(typeof brief === 'string', 'writing.brief');
    check(Array.isArray(scenes) && scenes.length > 0, 'writing.scenes');
    const ids = new Set();
    for (const scene of scenes) {
        check(object(scene), 'writing.scenes');
        if (creating) check(Object.keys(scene).every(key => ['id', 'title', 'text'].includes(key)), 'writing.scenes');
        check(typeof scene.id === 'string' && scene.id.trim() && scene.id.length <= 256 && !ids.has(scene.id), 'writing.scenes.id');
        check(typeof scene.title === 'string', 'writing.scenes.title');
        check(typeof scene.text === 'string', 'writing.scenes.text');
        ids.add(scene.id);
    }
    check(ids.has(activeSceneId), 'writing.activeSceneId');
}

export function checkWritingUpdate(conversation, { title, settings }) {
    const current = conversation.settings.writing;
    const changesWriting = Object.hasOwn(settings ?? {}, 'writing');
    if (!changesWriting && (current === undefined || title === undefined)) return;
    checkWritingTitle(title === undefined ? conversation.title : title);
    if (!changesWriting) return;
    checkWriting(settings.writing);
    // Only workspace creation binds sources. Key order is immaterial, member order is significant.
    check(object(current?.sources) && isDeepStrictEqual(settings.writing.sources, current.sources), 'writing.sources');
}
