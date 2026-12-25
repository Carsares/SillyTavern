import express from 'express';
import { visibleWritingText } from '../../../public/shared/conversation/writing-json.js';
import { SCHEMA_VERSION, BACKUP_MAX_BYTES, RESOURCE_KINDS, requireObject, requireString, requireRevision, invariant, serializeError } from '../../../public/shared/conversation/schemas/index.js';
import { summarizeUsage } from '../traces/usage.js';

const wrap = handler => (req, res, next) => Promise.resolve().then(() => handler(req, res)).catch(next);

function sanitizePublicError(error) {
    if (!error || typeof error !== 'object' || Array.isArray(error)) return error;
    const rawDetails = error.details;
    const details = {};
    if (rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)) {
        if (Number.isSafeInteger(rawDetails.status) && rawDetails.status >= 100 && rawDetails.status <= 599) details.status = rawDetails.status;
        if (typeof rawDetails.retryable === 'boolean') details.retryable = rawDetails.retryable;
        if (typeof rawDetails.category === 'string' && /^[a-z0-9-]{1,32}$/.test(rawDetails.category)) details.category = rawDetails.category;
    }
    return {
        code: typeof error.code === 'string' ? error.code : 'generation-failed',
        message: typeof error.message === 'string' ? error.message : 'Generation failed',
        ...(Object.keys(details).length ? { details } : {}),
    };
}

const publicTurn = turn => ({
    ...turn,
    payloadHash: undefined,
    ...(turn.request?.writingTask ? { reasoning: undefined, content: visibleWritingText(turn.content) } : {}),
    ...(turn.progress ? { progress: turn.progress } : {}),
    request: turn.request ? { ...turn.request, apiKey: undefined } : undefined,
    ...(turn.error !== undefined ? { error: sanitizePublicError(turn.error) } : {}),
    ...(turn.finishReason !== undefined ? { finishReason: turn.finishReason } : {}),
});

function writingHistory(store, conversationId, query) {
    function positive(value, max) {
        invariant(typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number(value) <= max,
            'invalid-request', '无效的上下文分页参数');
        return Number(value);
    }
    const limit = positive(query.limit ?? '30', 100);
    const before = query.before === undefined ? Infinity : positive(query.before, Number.MAX_SAFE_INTEGER);
    const events = store.events(conversationId, 0);
    const items = [];
    let cursor;
    for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index];
        if (event.seq >= before || event.type !== 'turn.completed' || !event.turnId) continue;
        const turn = store.getTurn(event.turnId);
        if (turn.conversationId !== conversationId || turn.status !== 'completed' || turn.type !== 'auxiliary'
            || !turn.request?.writingTask || turn.writingContext?.version !== 1) continue;
        if (items.length === limit) return { items, nextBefore: cursor };
        const { kind, sceneId } = turn.request.writingTask;
        items.push({ turnId: turn.id, kind, sceneId, completedAt: turn.completedAt });
        cursor = event.seq;
    }
    return { items, nextBefore: null };
}

export function createRouter({ store, runtime, capabilities, maintenance, resources, attachments, providerJobs, sseHeartbeatMs = 15000 }) {
    const router = express.Router();
    const normalBody = express.json({ limit: '20mb' });
    const backupBody = express.json({ limit: BACKUP_MAX_BYTES });
    router.use((req, res, next) => (req.path === '/maintenance/restore' ? backupBody : normalBody)(req, res, next));
    router.use((req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
            try {
                requireObject(req.body);
                invariant(req.body.schemaVersion === SCHEMA_VERSION, 'schema-version', 'Unsupported protocol version', 409);
                if (['/maintenance/cleanup', '/maintenance/restore'].includes(req.path)) invariant(!providerJobs?.busy(), 'provider-job-busy', 'Wait for image job recovery before maintenance', 409);
            } catch (error) { return next(error); }
        }
        next();
    });
    router.get('/resources', wrap((req, res) => res.json(store.listResources(req.query.kind))));
    router.post('/resources', wrap((req, res) => {
        requireString(req.body.name, 'name', 256);
        invariant(RESOURCE_KINDS.includes(req.body.kind), 'invalid-resource', 'Unknown resource kind');
        requireObject(req.body.data, 'data');
        res.status(201).json((resources ?? store).createResource({ kind: req.body.kind, name: req.body.name, data: req.body.data }));
    }));
    router.get('/resources/:id', wrap((req, res) => res.json(store.getResource(req.params.id))));
    router.patch('/resources/:id', wrap((req, res) => {
        requireRevision(req.body.expectedRevision, 'expectedRevision');
        res.json((resources ?? store).updateResource(req.params.id, req.body));
    }));
    router.delete('/resources/:id', wrap((req, res) => res.json(store.deleteResource(req.params.id, requireRevision(req.body.expectedRevision, 'expectedRevision')))));
    router.get('/conversations', wrap((req, res) => res.json(req.query.view === 'summary' ? store.listConversationSummaries() : store.listConversations())));
    router.post('/conversations', wrap((req, res) => res.status(201).json(store.createConversation({ title: req.body.title ?? '新对话', settings: req.body.settings ?? {}, resourceRefs: req.body.resourceRefs ?? [] }))));
    router.get('/conversations/:id', wrap((req, res) => res.json(store.getConversation(req.params.id))));
    router.delete('/conversations/:id', wrap((req, res) => res.json(store.deleteConversation(req.params.id, requireRevision(req.body.expectedContentRevision)))));
    router.post('/conversations/:id/turns', wrap((req, res) => res.status(202).json(runtime.start(req.params.id, req.body))));
    router.post('/conversations/:id/writing-preview-context', wrap((req, res) => res.json(runtime.previewWritingContext(req.params.id, req.body))));
    router.get('/conversations/:id/writing-contexts', wrap((req, res) => res.json(writingHistory(store, req.params.id, req.query))));
    router.get('/conversations/:id/turns/by-request/:requestId', wrap((req, res) => {
        const turn = store.findTurnByRequest(req.params.id, requireString(req.params.requestId, 'clientRequestId', 128));
        res.json(turn ? publicTurn(turn) : null);
    }));
    router.get('/turns/:id', wrap((req, res) => res.json(publicTurn(store.getTurn(req.params.id)))));
    router.post('/turns/:id/stop', wrap((req, res) => res.json(publicTurn(runtime.stop(req.params.id)))));
    router.post('/conversations/:id/commands', wrap((req, res) => {
        requireString(req.body.type, 'type', 80);
        if (req.body.type === 'message.edit' || req.body.type === 'memory.edit') invariant(typeof req.body.content === 'string', 'invalid-content', 'Content must be a string');
        res.json(store.command(req.params.id, req.body));
    }));
    router.post('/conversations/:id/estimate', wrap((req, res) => res.json(runtime.estimate(req.params.id, req.body))));
    router.post('/conversations/:id/compact', wrap(async (req, res) => res.json(await runtime.compact(req.params.id, req.body))));
    router.post('/conversations/:id/automatic', wrap((req, res) => res.json(runtime.setAutomatic(req.params.id, req.body))));
    router.get('/conversations/:id/automatic', wrap((req, res) => res.json(runtime.automaticStatus(req.params.id))));
    router.get('/conversations/:id/retrieval', wrap((req, res) => res.json(runtime.retrievalStatus(req.params.id))));
    router.get('/conversations/:id/messages/:messageId/candidates', wrap((req, res) => res.json(store.getCandidates(req.params.id, req.params.messageId))));
    router.get('/conversations/:id/messages/:messageId/history', wrap((req, res) => res.json(store.getMessageHistory(req.params.id, req.params.messageId))));
    router.get('/conversations/:id/jobs', wrap((req, res) => res.json(store.listJobs(req.params.id))));
    if (providerJobs) {
        router.post('/conversations/:id/jobs/:jobId/resume', wrap(async (req, res) => res.json(await providerJobs.resume(req.params.id, req.params.jobId))));
        router.post('/conversations/:id/jobs/:jobId/cancel', wrap(async (req, res) => res.json(await providerJobs.cancel(req.params.id, req.params.jobId))));
    }
    router.get('/conversations/:id/traces', wrap((req, res) => { store.getConversation(req.params.id); res.json(store.listTraces(req.params.id)); }));
    router.get('/conversations/:id/usage', wrap((req, res) => { store.getConversation(req.params.id); res.json(summarizeUsage(store.listTraces(req.params.id))); }));
    router.get('/traces/:id', wrap((req, res) => res.json(store.getTrace(req.params.id))));
    router.get('/tools/:id', wrap((req, res) => res.json(store.getTool(req.params.id))));
    router.get('/capabilities', wrap((req, res) => {
        if (req.query.connectionId) {
            const resource = store.getConnection(String(req.query.connectionId));
            return res.json(capabilities(resource.data));
        }
        res.json({ schemaVersion: SCHEMA_VERSION, connections: store.listResources('connection').map(resource => ({ id: resource.id, name: resource.name, ...capabilities(store.getConnection(resource.id).data) })) });
    }));
    router.get('/conversations/:id/events', wrap((req, res) => {
        const cid = req.params.id;
        let cursor = Number(req.query.after ?? req.get('Last-Event-ID') ?? 0);
        invariant(Number.isSafeInteger(cursor) && cursor >= 0, 'invalid-cursor', 'Event cursor must be nonnegative');
        const headSeq = store.latestSeq(cid);
        invariant(cursor <= headSeq, 'cursor-expired', 'Reload the conversation snapshot', 409);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        let ended = false;
        let draining = false;
        let backfilling = true;
        let queue = [];
        let queueHead = 0;
        const emit = event => {
            if (ended || event.seq <= cursor) return true;
            cursor = event.seq;
            if (!res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)) {
                draining = true;
                res.once('drain', () => { draining = false; flushQueue(); });
                return false;
            }
            return true;
        };
        const flushQueue = () => {
            if (ended || draining || backfilling) return;
            while (queueHead < queue.length) {
                const next = queue[queueHead];
                queue[queueHead] = undefined;
                queueHead++;
                if (queueHead >= queue.length) {
                    queue = [];
                    queueHead = 0;
                } else if (queueHead >= 1024 && queueHead * 2 >= queue.length) {
                    queue = queue.slice(queueHead);
                    queueHead = 0;
                }
                if (!emit(next)) return;
            }
        };
        const unsubscribe = store.subscribe(event => {
            if (ended || event.conversationId !== cid) return;
            if (backfilling || draining || queueHead < queue.length) {
                queue.push(event);
                return;
            }
            emit(event);
        });
        const heartbeat = setInterval(() => {
            if (ended) return;
            try {
                store.latestSeq(cid);
            } catch {
                cleanup();
                res.end();
                return;
            }
            if (!draining) res.write(': keepalive\n\n');
        }, sseHeartbeatMs);
        heartbeat.unref?.();
        const cleanup = () => {
            if (ended) return;
            ended = true;
            queue = [];
            queueHead = 0;
            unsubscribe();
            clearInterval(heartbeat);
        };
        res.on('close', cleanup);
        res.on('finish', cleanup);
        try {
            const backlog = store.events(cid, cursor);
            if (backlog.length) {
                queue = backlog.concat(queueHead ? queue.slice(queueHead) : queue);
                queueHead = 0;
            }
            backfilling = false;
            flushQueue();
        } catch {
            cleanup();
            res.end();
        }
    }));
    if (attachments) {
        router.post('/attachments', wrap(async (req, res) => res.status(201).json(await attachments.save(req.body))));
        router.get('/attachments/:id', wrap((req, res) => {
            const file = attachments.read(req.params.id);
            res.set({ 'Content-Type': file.mime, 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` });
            res.send(file.bytes);
        }));
    }
    if (maintenance) {
        router.get('/maintenance/status', wrap((req, res) => res.json(maintenance.status())));
        router.get('/maintenance/export', wrap((req, res) => res.json(maintenance.export())));
        router.post('/maintenance/backup', wrap((req, res) => res.json(maintenance.backup(req.body))));
        router.post('/maintenance/restore', wrap(async (req, res) => res.json(await maintenance.restore(req.body.backup ?? req.body.data))));
        router.post('/maintenance/reindex', wrap(async (req, res) => res.json(await maintenance.reindex(req.body.conversationId))));
        router.post('/maintenance/cleanup-preview', wrap((req, res) => res.json(maintenance.previewCleanup(req.body))));
        router.post('/maintenance/cleanup', wrap((req, res) => res.json(maintenance.cleanup(req.body))));
    }
    router.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        res.status(error.status && error.status >= 400 && error.status < 600 ? error.status : 500).json({ error: serializeError(error) });
    });
    return router;
}
