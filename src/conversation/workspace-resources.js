import express from 'express';
import { SCHEMA_VERSION, ProtocolError } from '../../public/shared/conversation/schemas/index.js';
import { compileContext } from '../../public/shared/conversation/assembly/index.js';
import { validateResource } from './resources/index.js';
import { projectWorkspace, projectWriting } from './workspace/projection.js';
import { exportWriting, importWriting } from './workspace/bundle.js';
import { prepareWriting } from './workspace/writing.js';
import { rebindWriting } from './workspace/rebind.js';
import { createBridgeRouter } from './workspace/bridge.js';

function createProjectedConversation({ store, resources }, build) {
    if (store.createConversationWithResources) return store.createConversationWithResources(build);
    // Hosts implementing the original store interface allocate one resource at a time.
    const created = [];
    try {
        const input = build(resource => {
            const result = resources.createResource(resource);
            created.push(result);
            return result;
        });
        return store.createConversation(input);
    } catch (error) {
        // Roll back only resources allocated by this request, never referenced connections or original files.
        for (const resource of created.reverse()) { try { store.deleteResource(resource.id, resource.revision); } catch { /* Preserve the original failure. */ } }
        throw error;
    }
}

const workspaceRequest = handler => (req, res, next) => {
    Promise.resolve().then(() => {
        if (req.body?.schemaVersion !== SCHEMA_VERSION) throw new ProtocolError('schema-version', 'Unsupported protocol version', 409);
        return handler(req, res);
    }).catch(next);
};

/** Mounted by the authenticated original host at /api/conversation/v1/workspace. */
export function createWorkspaceRouter(services, options = {}) {
    const router = express.Router();
    router.use((req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!req.user?.directories?.root) return res.status(401).json({ error: { code: 'authentication-required', message: 'Sign in before starting an Agent conversation' } });
        next();
    });
    // Mounted strictly before express.json({ limit: '20mb' }) so bridge enforces its own pre-body security and 16 MiB streaming limit.
    router.use('/writing/bridge', createBridgeRouter(services, options));
    router.use(express.json({ limit: '20mb' }));
    router.post('/start', workspaceRequest(async (req, res) => {
        const projection = await projectWorkspace(req.user.directories, req.body);
        const temporary = projection.resources.map((resource, i) => ({ ...resource, id: `workspace-${i}`, revision: 1 }));
        for (const resource of temporary) validateResource(resource);
        const configure = resources => {
            const settings = { worldbookIds: [], tools: [] };
            for (const resource of resources) {
                if (resource.kind === 'worldbook') settings.worldbookIds.push(resource.id);
                else settings[`${resource.kind}Id`] = resource.id;
            }
            return settings;
        };
        const capabilities = services.capabilities(temporary[0].data);
        if (capabilities.supported !== true) throw new ProtocolError('workspace-unsupported', 'Current connection is not supported by the Agent provider', 422, { fields: ['connection.capabilities'] });
        // Pure validation only: no runtime start, memory jobs, embeddings or paid calls.
        const settings = configure(temporary);
        compileContext({ conversation: { id: 'workspace-preview', settings }, settings, resources: temporary, messages: [], memories: [], summaries: [], folds: [] }, { capabilities });
        let resourceIds;
        const conversation = createProjectedConversation(services, add => {
            resourceIds = configure(projection.resources.map(resource => add(resource)));
            return { title: projection.title, settings: resourceIds };
        });
        // Never return resource bodies: the internal connection contains the active key.
        res.status(201).json({ schemaVersion: SCHEMA_VERSION, conversationId: conversation.id, conversation, resourceIds, notices: projection.notices });
    }));
    const writing = create => workspaceRequest(async (req, res) => {
        const projection = await projectWriting(req.user.directories, req.body);
        const { preview, build } = prepareWriting(services, projection);
        if (!create) return res.json(preview);
        const conversation = createProjectedConversation(services, build);
        res.status(201).json({ conversationId: conversation.id, conversation, notices: preview.notices });
    });
    const portable = handler => workspaceRequest((req, res) => {
        try {
            const result = handler(services.store, req.body);
            return res.status(result.conversationId ? 201 : 200).json(result);
        } catch (error) {
            if (!(error instanceof ProtocolError) || error.status >= 500) throw error;
            if (error.code === 'not-found') return res.status(404).json({ error: { code: 'not-found', message: '找不到作品或所需素材。' } });
            if (error.code === 'revision-conflict') return res.status(409).json({ error: { code: error.code, message: error.message } });
            const field = error.details?.fields?.[0];
            const message = {
                'bundle.size': '作品包超过 16 MiB。',
                'writing.models': '作品包不能携带模型连接，请使用已脱敏的文件。',
                'writing.worldInfo.bookRevision': '计时记录与世界书版本不一致，无法安全导出。',
                'writing.workflow': '作品包中的技能或流程配置无效。',
            }[field] ?? '作品包格式、素材或引用无效，请检查后重试。';
            return res.status(422).json({ error: { code: 'invalid-writing-bundle', message, field } });
        }
    });
    router.post('/writing/export', portable(exportWriting));
    router.post('/writing/import', portable(importWriting));
    router.post('/writing/preview', writing(false));
    router.post('/writing/create', writing(true));
    router.post('/writing/rebind', workspaceRequest(async (req, res) => {
        try {
            return res.json(await rebindWriting(services, req.user.directories, req.body));
        } catch (error) {
            if (!(error instanceof ProtocolError) || error.status >= 500) throw error;
            const message = {
                'revision-conflict': '作品、素材或选择已变更，请刷新后重新预览。',
                'conversation-busy': '作品正在生成，请结束后重新预览。',
                'not-found': '找不到作品或绑定的素材。',
                'invalid-writing': '请选择已保存的作品。',
                'workspace-resource-unavailable': '所选素材缺失、无法读取或格式无效。',
                'writing-size-limit': error.message,
            }[error.code] ?? {
                'worldbook.keys.regex': '世界书正则不受支持，请简化正则或改用普通关键词。',
                'worldbook.entry.delay': '请检查世界书延迟值并启用按采纳步数计时。',
                'worldbook.entry.sticky': '请检查世界书持续步数并启用按采纳步数计时。',
                'worldbook.entry.cooldown': '请检查世界书冷却步数并启用按采纳步数计时。',
                'connection.budget': '所选素材超出当前模型的上下文预算。',
            }[error.details?.fields?.[0]] ?? '素材选择或预览参数无效，请检查来源、计时选项和预览令牌。';
            return res.status(error.status).json({ error: { code: error.code, message,
                ...(error.details?.fields ? { details: { fields: error.details.fields } } : {}) } });
        }
    }));
    router.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        const known = error instanceof ProtocolError;
        const status = error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : known ? error.status : 500;
        const safe = known && ['workspace-unsupported', 'workspace-resource-unavailable', 'schema-version', 'writing-size-limit'].includes(error.code);
        res.status(status).json({ error: { code: safe ? error.code : status === 413 ? 'request-too-large' : status === 500 ? 'workspace-start-failed' : 'workspace-validation-failed',
            message: safe ? error.message : 'Workspace resources could not be prepared for Agent',
            ...(safe && error.details ? { details: error.details } : {}) } });
    });
    return router;
}
