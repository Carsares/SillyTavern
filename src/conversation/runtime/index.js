import { countWritingTokens, isCalibratedWritingModel, measureWritingText, writingCalibration } from '../../../public/shared/conversation/tokens/writing-calibration.js';
import { randomUUID } from 'node:crypto';
import {
    CONNECTION_TIMEOUT_MS_MAX,
    PLAN_FINGERPRINT_MISMATCH_MESSAGE,
    ProtocolError,
    SCHEMA_VERSION,
    TERMINAL_STATES,
    TOOL_LIMITS,
    invariant,
    requireObject,
    requireRevision,
    validateTurnRequest,
    validateWritingTask,
} from '../../../public/shared/conversation/schemas/index.js';
import { visibleWritingText } from '../../../public/shared/conversation/writing-json.js';
import { applyRegex } from '../../../public/shared/conversation/regex/index.js';
import {
    buildWritingPreviewResponse,
    compilePreparedWritingPlan,
    compileWritingPlan,
    prepareWritingTask,
    writingCandidate,
} from './writing.js';
import { writingContext } from './writing-context.js';
import { verifyStarter } from './writing-starter.js';

export const DELTA_COALESCE_MS = 150;
export const DELTA_COALESCE_CHARS = 4096;

const activeRuntimeFlushers = new Set();
function onProcessSignal() {
    for (const flush of [...activeRuntimeFlushers]) {
        try { flush(); } catch { /* Ignore flush errors during process signal handling. */ }
    }
}
function registerSignalFlusher(flusher) {
    if (activeRuntimeFlushers.has(flusher)) return;
    if (activeRuntimeFlushers.size === 0) {
        process.prependListener('SIGTERM', onProcessSignal);
        process.prependListener('SIGINT', onProcessSignal);
    }
    activeRuntimeFlushers.add(flusher);
}
function unregisterSignalFlusher(flusher) {
    if (!activeRuntimeFlushers.delete(flusher)) return;
    if (activeRuntimeFlushers.size === 0) {
        process.removeListener('SIGTERM', onProcessSignal);
        process.removeListener('SIGINT', onProcessSignal);
    }
}

function validConnectionTimeout(connection) {
    const value = connection?.timeoutMs;
    return Number.isSafeInteger(value) && value >= 1 && value <= CONNECTION_TIMEOUT_MS_MAX ? value : undefined;
}

function sanitizeErrorDetails(details) {
    if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
    const safe = {};
    if (Number.isSafeInteger(details.status) && details.status >= 100 && details.status <= 599) safe.status = details.status;
    if (typeof details.retryable === 'boolean') safe.retryable = details.retryable;
    if (typeof details.category === 'string' && /^[a-z0-9-]{1,32}$/.test(details.category)) safe.category = details.category;
    return Object.keys(safe).length ? safe : undefined;
}

/** Owns business turns, not the SDK's model/tool loop. All dependencies are injected. */
export function createRuntime({ store, executor, compile, memory, retrieval, tools, trace, groups, capabilities }) {
    const active = new Map();
    const automatic = new Map();
    const background = new Set();
    const backgroundController = new AbortController();
    const runtimeFlushers = new Set();
    let closing = false;
    const flushRuntimeDeltas = () => {
        for (const flush of [...runtimeFlushers]) {
            try { flush({ ignoreErrors: true }); } catch { /* Ignore late/closed flush errors. */ }
        }
    };
    const addTurnFlusher = flusher => {
        runtimeFlushers.add(flusher);
        registerSignalFlusher(flushRuntimeDeltas);
    };
    const removeTurnFlusher = flusher => {
        runtimeFlushers.delete(flusher);
        if (runtimeFlushers.size === 0) unregisterSignalFlusher(flushRuntimeDeltas);
    };
    const indexing = new Map();
    function scheduleRetrieval(conversationId) {
        if (!retrieval || closing) return;
        try { retrieval.invalidate?.(conversationId); } catch { /* The queued index reports configuration failures. */ }
        const pending = indexing.get(conversationId);
        if (pending) { pending.dirty = true; return pending.promise; }
        const state = { dirty: true };
        indexing.set(conversationId, state);
        state.promise = Promise.resolve().then(async () => {
            while (state.dirty && !closing) {
                state.dirty = false;
                // Accepted drafts are not final index inputs; terminal execution schedules again.
                if (store.getConversation(conversationId).conversation.activeTurnId) break;
                try { await retrieval.index(conversationId, { signal: backgroundController.signal }); } catch {
                    if (!closing) store.appendEvent(conversationId, 'retrieval.updated', { status: 'error', semanticReady: false, count: 0,
                        error: { code: 'index-failed', message: 'Semantic index unavailable; keyword retrieval remains available' } });
                }
            }
        }).catch(() => { /* The conversation may have been deleted before the queued refresh. */ })
            .finally(() => { indexing.delete(conversationId); background.delete(state.promise); });
        background.add(state.promise);
        return state.promise;
    }
    // Store delivers committed events only; callbacks enqueue work outside the transaction.
    const unsubscribe = store.subscribe?.(event => {
        if (active.get(event.turnId)?.writing) return;
        if (['conversation.changed', 'memory.updated', 'resource.updated', 'resource.deleted', 'turn.completed', 'turn.failed', 'turn.stopped', 'turn.interrupted'].includes(event.type)) scheduleRetrieval(event.conversationId);
    });

    function connectionFor(snapshot) {
        const ref = snapshot.resources.find(resource => resource.id === snapshot.settings.connectionId)
            ?? snapshot.resources.find(resource => resource.kind === 'connection');
        invariant(ref, 'connection-required', 'Select a new connection before generating', 422);
        const resource = store.getConnection(ref.id, ref.revision);
        return { ...resource.data, id: resource.id, revision: resource.revision };
    }

    function preflight(snapshot, request) {
        let members;
        if (request.type === 'group') {
            invariant(groups, 'group-unavailable', 'Group scheduler is unavailable', 422);
            members = groups.select(snapshot, request);
        }
        const connection = connectionFor(snapshot);
        const capability = capabilities(connection);
        invariant(capability.supported !== false, 'unsupported-connection', capability.reason || 'Connection is not supported', 422);
        invariant(!capability.types || capability.types.includes(request.type), 'unsupported-type', 'Connection does not support this generation type', 422);
        for (const media of request.media ?? []) invariant(capability.media?.includes(media.type), 'unsupported-media', `Connection does not support ${media.type}`, 422);
        const chosen = typeof executor === 'function' ? executor(connection) : executor;
        chosen.preflight?.({ snapshot, request, connection });
        invariant(Number.isFinite(connection.contextWindow) && connection.contextWindow > 0, 'model-capability-required', 'Configure the model context window', 422);
        invariant(Number.isFinite(connection.maxOutputTokens) && connection.maxOutputTokens > 0, 'model-capability-required', 'Configure the maximum output tokens', 422);
        invariant(connection.maxOutputTokens <= (connection.outputLimit ?? connection.contextWindow), 'output-limit', 'Output budget exceeds the model limit', 422);
        return { connection, capability, chosen, members };
    }

    function phase(turn, status) {
        if (store.advanceTurn) store.advanceTurn(turn.id, status, turn.attemptEpoch);
        else store.appendEvent(turn.conversationId, 'turn.phase', { status }, turn.id);
    }

    async function runMember(turn, snapshot, request, signal, member) {
        const fatalController = new AbortController();
        signal = AbortSignal.any([signal, fatalController.signal]);
        let fatalError;
        function check() {
            const failure = fatalError ?? tools?.fatalError?.(turn.id);
            if (failure) throw failure;
            signal.throwIfAborted();
        }
        const { connection, capability, chosen } = preflight(snapshot, request);
        let preparedSnapshot = snapshot;
        const definitions = request.writingTask ? [] : tools?.definitions({ type: request.type, enabled: snapshot.settings.tools }) ?? [];
        const enabledTools = capability.tools === false ? [] : definitions;
        const separateDraft = ['auxiliary', 'impersonate'].includes(request.type);
        const query = separateDraft && request.content?.trim() ? request.content
            : snapshot.messages.filter(message => message.role === 'user' && !message.deletedAt && !message.userHidden).at(-1)?.content;
        if (retrieval && snapshot.settings.retrieval !== false && typeof query === 'string' && query.trim()) {
            const matches = await retrieval.search(turn.conversationId, query.slice(0, 4096), { snapshot, signal });
            preparedSnapshot = { ...snapshot, retrieval: matches.map((item, index) => ({ ...item, status: 'valid', id: `retrieved-${index}` })) };
        }
        let requestPlan;
        let writingAudit;
        let lastCompression;
        const compressionBase = preparedSnapshot;
        const proposals = [];
        const compileOptions = {
            type: request.type, targetMessageId: request.targetMessageId, capabilities: { ...capability, ...connection },
            ...(separateDraft ? { draft: request.content, media: request.media } : {}),
            workingBudget: connection.workingBudget, tools: enabledTools,
            variables: snapshot.settings.variables ?? {}, seed: turn.id,
        };
        const calibratedModel = request.writingTask && isCalibratedWritingModel(connection.model);
        if (calibratedModel) compileOptions.countTokens = input => countWritingTokens(input, capability.mediaTokenCost);
        async function compress(budget) {
            const fingerprint = JSON.stringify(preparedSnapshot.folds);
            invariant(fingerprint !== lastCompression, 'compression-failed', 'Compression made no progress', 422);
            lastCompression = fingerprint;
            phase(turn, 'preparing');
            const prepared = await memory.prepareCompact(preparedSnapshot, { signal, budget, turnId: turn.id, attemptEpoch: turn.attemptEpoch });
            proposals.push(prepared.proposal);
            preparedSnapshot = prepared.snapshot;
        }
        // At most two speculative compressions per member run, committed once as a combined proposal.
        async function prepare() {
            if (request.writingTask && preparedSnapshot.writingPlanMeta) {
                check();
                const compiled = compilePreparedWritingPlan(preparedSnapshot, request, { compile, preflight });
                requestPlan = compiled.plan;
                writingAudit = {
                    planFingerprint: compiled.planFingerprint,
                    overrides: compiled.overrides,
                    pinnedMemorySceneIds: compiled.pinnedMemorySceneIds,
                };
                return;
            }
            for (let attempt = proposals.length; attempt < 3; attempt++) {
                check();
                try {
                    requestPlan = compile(preparedSnapshot, compileOptions);
                    break;
                } catch (error) {
                    if (error.code !== 'budget-blocked' || request.writingTask || !memory || attempt === 2) throw error;
                    await compress(error.details?.budget ?? connection.workingBudget);
                }
            }
            check();
            if (proposals.length) {
                const proposal = memory.combineProposals(proposals, compressionBase);
                preparedSnapshot = memory.previewCompact(compressionBase, proposal);
                requestPlan = compile(preparedSnapshot, compileOptions);
                check();
                const committed = store.commitDerived(turn.conversationId, proposal);
                invariant(committed !== false && committed?.accepted !== false && committed?.conflict !== true, 'revision-conflict', 'Prepared compression could not commit', 409);
            }
        }
        await prepare();
        const contextView = request.writingTask && writingContext(requestPlan, request.writingTask.kind, snapshot.writingSkills, connection, snapshot.memoryStats, writingAudit);
        let traceId;
        let callNumber = 0;
        const memoryProposals = [];
        let pendingText = '';
        let pendingReasoning = '';
        let coalesceTimer = null;
        const clearCoalesceTimer = () => {
            if (coalesceTimer !== null) {
                clearTimeout(coalesceTimer);
                coalesceTimer = null;
            }
        };
        const flushPendingDeltas = ({ ignoreErrors = false } = {}) => {
            clearCoalesceTimer();
            if (!pendingText && !pendingReasoning) return;
            const text = pendingText;
            const reasoning = pendingReasoning;
            pendingText = '';
            pendingReasoning = '';
            const delta = {};
            if (text) delta.text = text;
            if (reasoning) delta.reasoning = reasoning;
            try {
                store.appendDelta(turn.id, delta, turn.attemptEpoch);
            } catch (error) {
                if (ignoreErrors || error?.code === 'late-callback' || error?.code === 'store-closed') return;
                throw error;
            }
        };
        const queueDelta = (field, chunk) => {
            if (typeof chunk !== 'string') chunk = '';
            if (field === 'text' && pendingReasoning) flushPendingDeltas();
            else if (field === 'reasoning' && pendingText) flushPendingDeltas();
            if (field === 'text') pendingText += chunk;
            else pendingReasoning += chunk;
            if (!pendingText && !pendingReasoning) return;
            if (pendingText.length + pendingReasoning.length >= DELTA_COALESCE_CHARS) {
                flushPendingDeltas();
                return;
            }
            if (coalesceTimer === null) {
                coalesceTimer = setTimeout(() => {
                    coalesceTimer = null;
                    flushPendingDeltas({ ignoreErrors: true });
                }, DELTA_COALESCE_MS);
                coalesceTimer.unref?.();
            }
        };
        const activeTask = active.get(turn.id);
        if (activeTask) activeTask.flush = flushPendingDeltas;
        addTurnFlusher(flushPendingDeltas);
        const toolDefinitions = enabledTools.map(definition => ({ ...definition,
            execute: async (toolCallId, args, toolSignal) => {
                flushPendingDeltas();
                check();
                const task = active.get(turn.id);
                if (task && task.toolStep !== task.modelStep) {
                    task.toolStep = task.modelStep;
                    task.toolRound = (task.toolRound ?? 0) + 1;
                    tools.beginRound?.({ turnId: turn.id, conversationId: turn.conversationId, round: task.toolRound });
                }
                phase(turn, 'tool_running');
                const result = await tools.execute({ turnId: turn.id, conversationId: turn.conversationId, memberRunId: member?.id, toolCallId, name: definition.name, args, signal: toolSignal ?? signal });
                if (result?.memoryProposal) memoryProposals.push(result.memoryProposal);
                phase(turn, 'generating');
                return result;
            },
        }));
        let result;
        try {
            for (;;) {
                phase(turn, 'generating');
                if (!request.writingTask) tools?.bindTurn?.({ turnId: turn.id, snapshot: preparedSnapshot, requestPlan, onFatal(error) { fatalError ??= error; fatalController.abort(fatalError); } });
                traceId = trace?.begin?.({ conversationId: turn.conversationId, turnId: turn.id, memberRunId: member?.id, requestPlan, connection });
                callNumber = 0;
                let dispatched = false;
                const connectionTimeoutMs = validConnectionTimeout(connection);
                const effectiveTurnTimeoutMs = connectionTimeoutMs
                    ?? snapshot.settings.toolLimits?.turnTimeoutMs
                    ?? snapshot.settings.turnTimeoutMs
                    ?? TOOL_LIMITS.turnTimeoutMs;
                const isStarter = request.writingTask?.kind === 'starter';
                try {
                    result = await chosen.runTurn({
                        ...(calibratedModel ? { measureWritingText } : {}),
                        snapshot: preparedSnapshot, requestPlan, connection, tools: toolDefinitions, traceId,
                        limits: { ...TOOL_LIMITS, ...snapshot.settings.toolLimits, turnTimeoutMs: effectiveTurnTimeoutMs, maxOutputTokens: connection.maxOutputTokens }, signal,
                        beforeRequest: async context => {
                            flushPendingDeltas();
                            check();
                            const current = store.getTurn(turn.id);
                            invariant(!TERMINAL_STATES.includes(current.status) && !current.cancelRequested && current.attemptEpoch === turn.attemptEpoch, 'late-callback', 'Turn no longer accepts model requests', 409);
                            callNumber++;
                            const task = active.get(turn.id);
                            if (task) task.modelStep = Symbol('model-step');
                            // The SDK calls this for every step, including tool continuations.
                            const messages = context?.messages ?? context?.context?.messages;
                            if (messages) {
                                const safety = Math.max(256, Math.ceil(Math.min(connection.contextWindow, connection.inputLimit ?? connection.contextWindow) * 0.02));
                                const limit = Math.min(connection.workingBudget ?? 65536, Math.min(connection.inputLimit ?? connection.contextWindow, connection.contextWindow - connection.maxOutputTokens) - safety);
                                const measured = Number.isSafeInteger(context.estimatedTokens) && context.estimatedTokens >= 0;
                                // Wire-request estimates (SDK gateway) already count tool declarations; message-only estimates do not.
                                const estimated = (measured ? context.estimatedTokens : calibratedModel ? measureWritingText(JSON.stringify(messages)) : Buffer.byteLength(JSON.stringify(messages), 'utf8'))
                                    + (measured && context.request ? 0 : Buffer.byteLength(JSON.stringify(enabledTools), 'utf8'));
                                invariant(estimated <= limit, 'budget-blocked', 'Actual model context exceeds the conservative input budget', 422, { estimatedTokens: estimated, workingBudget: limit });
                            }
                            trace?.record?.(traceId, { type: 'model.prepare', callNumber });
                        },
                        onEvent: async event => {
                            if (['text.delta', 'reasoning.delta', 'tool.call', 'tool.result', 'usage.updated'].includes(event.type)) dispatched = true;
                            check();
                            // Writing clients consume stage metadata only. Never persist private reasoning in the writing event stream.
                            if (request.writingTask && event.type === 'reasoning.delta') return;
                            // Option B: never persist or broadcast unverified starter deltas before server-side verification.
                            if (isStarter && event.type === 'text.delta') return;
                            if (event.type === 'text.delta') queueDelta('text', event.text ?? '');
                            else if (event.type === 'reasoning.delta') queueDelta('reasoning', event.text ?? '');
                            else {
                                flushPendingDeltas();
                                if (event.type === 'turn.stage') store.updateProgress(turn.id, event, turn.attemptEpoch);
                                else if (['tool.call', 'tool.result', 'usage.updated'].includes(event.type)) store.appendEvent(turn.conversationId, event.type, { ...event, memberRunId: member?.id }, turn.id);
                            }
                            trace?.record?.(traceId, event);
                        },
                    });
                    flushPendingDeltas();
                    if (isStarter) {
                        check();
                        invariant(!['error', 'aborted'].includes(result.finishReason), 'model-failed', 'Model did not finish successfully', 502);
                        invariant(result.finishReason !== 'length', 'starter-invalid', '起稿卡输出达到长度上限，未通过校验。', 502);
                        const starterResult = verifyStarter(result.content, snapshot.starterCards ?? []);
                        result = { ...result, content: JSON.stringify(starterResult), starterResult };
                    } else {
                        if (request.writingTask) result = { ...result, content: visibleWritingText(result.content) };
                        if (request.writingTask && result.finishReason === 'length') {
                            invariant(result.content?.trim(), 'writing-truncated', '达到输出上限，正文被截断且没有可恢复的文字。', 502);
                        }
                        if (request.writingTask) invariant(typeof result.content === 'string' && result.content.trim(), 'model-failed', '模型未返回有效文本', 502);
                    }
                    break;
                } catch (error) {
                    flushPendingDeltas({ ignoreErrors: true });
                    const failure = fatalError ?? tools?.fatalError?.(turn.id) ?? error;
                    trace?.fail?.(traceId, failure);
                    // Executors measure their own wire format only at the request boundary, so a plan that fits the compiled
                    // budget can still be blocked there. A first request blocked before any output was never dispatched:
                    // compress and recompile once, exactly like a compile-time block. Runs that already compressed do not retry.
                    if (failure !== error || error?.code !== 'budget-blocked' || request.writingTask || dispatched || callNumber > 1 || proposals.length || !memory?.prepareCompact) throw failure;
                    check();
                    await compress(requestPlan.budget ?? connection.workingBudget);
                    await prepare();
                }
            }
        } finally {
            flushPendingDeltas({ ignoreErrors: true });
            removeTurnFlusher(flushPendingDeltas);
            if (activeTask && activeTask.flush === flushPendingDeltas) activeTask.flush = undefined;
        }
        check();
        invariant(!['error', 'aborted'].includes(result.finishReason), 'model-failed', 'Model did not finish successfully', 502);
        trace?.finish?.(traceId, result);
        if (request.writingTask) {
            contextView.calibration = writingCalibration(requestPlan.tokenCount?.method, result.usage);
            const output = {
                content: result.content,
                usage: result.usage,
                writingContext: contextView,
                ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
                ...(result.starterResult !== undefined ? { starterResult: result.starterResult } : {}),
            };
            if (result.finishReason !== 'length' && ['direct', 'compose'].includes(request.writingTask.kind)) output.writingWorldInfo = writingCandidate(snapshot.settings, requestPlan.effects);
            return output;
        }
        const preset = preparedSnapshot.resources.find(resource => resource.id === preparedSnapshot.settings.presetId && resource.kind === 'preset');
        result.content = applyRegex(result.content ?? '', preset?.data?.regex ?? [], { stage: 'output', role: request.type === 'impersonate' ? 'user' : 'assistant' });
        const media = [...new Map([...(result.media ?? []), ...(tools?.toolArtifacts?.(turn.id, member?.id) ?? [])]
            .map(part => [part.attachmentId, part])).values()];
        return { ...result, media, effects: requestPlan.effects, memoryProposals };
    }

    async function execute(turn, snapshot, request, controller) {
        let timer;
        try {
            let connectionTimeout;
            try { connectionTimeout = validConnectionTimeout(connectionFor(snapshot)); } catch { connectionTimeout = undefined; }
            const memberCount = request.type === 'group' ? Math.max(1, turn.plannedMembers?.length ?? 1) : 1;
            const timeout = connectionTimeout !== undefined
                ? Math.min(connectionTimeout * memberCount, 3600000)
                : Math.min(Math.max(snapshot.settings.turnTimeoutMs ?? TOOL_LIMITS.turnTimeoutMs, 1000), 3600000);
            const timeoutError = connectionTimeout !== undefined
                ? new ProtocolError('provider-timeout', '模型请求超时，可调大连接超时或更换响应更快的模型', 504, { retryable: true, category: 'timeout' })
                : new ProtocolError('turn-timeout', 'Turn deadline exceeded', 408, { retryable: true, category: 'timeout' });
            timer = setTimeout(() => controller.abort(timeoutError), timeout);
            timer.unref?.();
            controller.signal.throwIfAborted();
            phase(turn, 'preparing');
            let result;
            if (request.type === 'group') {
                invariant(groups && store.commitMember, 'group-unavailable', 'Group scheduler is unavailable', 422);
                const members = turn.plannedMembers ?? groups.select(snapshot, request);
                store.appendEvent(turn.conversationId, 'group.started', { members }, turn.id);
                const usages = [];
                const proposals = [];
                let groupFinishReason = 'stop';
                for (const member of members) {
                    controller.signal.throwIfAborted();
                    store.startMember?.(turn.id, { memberRunId: member.id, characterId: member.characterId }, turn.attemptEpoch);
                    const memberSnapshot = groups.snapshot(store.getTurnSnapshot(turn.id), member);
                    store.appendEvent(turn.conversationId, 'group.member', { member }, turn.id);
                    result = await runMember(turn, memberSnapshot, { ...request, type: 'send' }, controller.signal, member);
                    store.commitMember(turn.id, { memberRunId: member.id, characterId: member.characterId, ...result }, turn.attemptEpoch);
                    usages.push(result.usage);
                    proposals.push(...result.memoryProposals);
                    if (result.finishReason === 'length') groupFinishReason = 'length';
                }
                result = { content: '', reasoning: '', usage: { members: usages }, memoryProposals: proposals, finishReason: groupFinishReason };
            } else result = await runMember(turn, snapshot, request, controller.signal);
            if (!request.writingTask && tools?.memoryProposals) result.memoryProposals = tools.memoryProposals(turn.id);
            const toolFailure = tools?.fatalError?.(turn.id);
            if (toolFailure) throw toolFailure;
            controller.signal.throwIfAborted();
            phase(turn, 'finalizing');
            store.finishTurn(turn.id, { status: 'completed', ...result }, turn.attemptEpoch);
            if (request.writingTask) return;
            // Do not keep a DB transaction open across any background model work.
            if (memory && !closing) {
                const task = Promise.resolve().then(() => memory.schedule(turn.conversationId)).then(() => memory.drain?.({ signal: backgroundController.signal })).catch(() => {
                    if (!closing) store.appendEvent(turn.conversationId, 'memory.updated', { status: 'failed', turnId: turn.id, message: 'Background memory update failed' });
                });
                background.add(task);
                task.finally(() => background.delete(task)).catch(() => {});
            }
            scheduleRetrieval(turn.conversationId);
        } catch (error) {
            const automaticTimer = automatic.get(turn.conversationId);
            if (automaticTimer) {
                clearTimeout(automaticTimer);
                automatic.delete(turn.conversationId);
                store.appendEvent(turn.conversationId, 'automatic.changed', { enabled: false, reason: 'turn-failed-or-stopped' });
            }
            const timedOut = controller.signal.aborted && ['turn-timeout', 'provider-timeout'].includes(controller.signal.reason?.code);
            const stopped = controller.signal.aborted && !timedOut;
            const finalError = timedOut && (!error || error.code === 'aborted') ? controller.signal.reason : error;
            const current = store.getTurn(turn.id);
            if (!TERMINAL_STATES.includes(current.status)) {
                const safeDetails = sanitizeErrorDetails(finalError instanceof ProtocolError ? finalError.details : undefined);
                store.finishTurn(turn.id, {
                    status: stopped ? 'stopped' : 'failed',
                    content: current.content ?? '',
                    reasoning: current.reasoning ?? '',
                    usage: null,
                    finishReason: stopped ? 'aborted' : finalError?.code === 'writing-truncated' ? 'length' : 'error',
                    error: {
                        code: finalError?.code ?? (stopped ? 'stopped' : 'generation-failed'),
                        message: finalError instanceof ProtocolError ? finalError.message : 'Generation failed; inspect the sanitized trace',
                        ...(safeDetails ? { details: safeDetails } : {}),
                    },
                }, turn.attemptEpoch);
            }
        } finally {
            clearTimeout(timer);
            tools?.release?.(turn.id);
            active.delete(turn.id);
        }
    }

    const runtime = {
        scheduleRetrieval,
        retrievalStatus(conversationId) { store.getConversation(conversationId); return retrieval?.status?.(conversationId) ?? { status: 'keyword-only', semanticReady: false, count: 0 }; },
        start(conversationId, request) {
            invariant(!closing, 'service-closing', 'Service is shutting down', 503);
            validateTurnRequest(request);
            let writing;
            const accepted = store.beginTurn(conversationId, request, (snapshot, input) => {
                if (input.writingTask !== undefined) {
                    writing = prepareWritingTask(store, snapshot, input);
                    const expectedFp = writing.writingPlanMeta?.expectedPlanFingerprint;
                    if (expectedFp !== undefined) {
                        invariant(
                            writing.writingPlanMeta.planFingerprint === expectedFp,
                            'plan-fingerprint-mismatch',
                            PLAN_FINGERPRINT_MISMATCH_MESSAGE,
                            409,
                        );
                    }
                }
                return preflight(writing ?? snapshot, input);
            });
            const { turn, snapshot, replayed } = accepted;
            if (!replayed) {
                // Keep the exact resources (including an optional connection override) checked at acceptance.
                if (writing) {
                    writing.id = snapshot.id;
                    writing.conversation.activeTurnId = turn.id;
                }
                const controller = new AbortController();
                const task = { controller, promise: null, writing: Boolean(writing) };
                active.set(turn.id, task);
                task.promise = Promise.resolve().then(() => execute(turn, writing ?? snapshot, writing ? turn.request : request, controller));
            }
            const eventCursor = typeof store.latestSeq === 'function' ? store.latestSeq(conversationId) : (store.events(conversationId, 0).at(-1)?.seq ?? 0);
            const contentRevision = replayed ? store.getConversation(conversationId).conversation.contentRevision : snapshot.conversation.contentRevision;
            return { turnId: turn.id, status: turn.status, contentRevision, eventCursor, replayed };
        },
        previewWritingContext(conversationId, body) {
            invariant(!closing, 'service-closing', 'Service is shutting down', 503);
            requireObject(body);
            invariant(body.schemaVersion === SCHEMA_VERSION, 'schema-version', 'Unsupported conversation protocol version', 409);
            if (body.expectedContentRevision !== undefined) requireRevision(body.expectedContentRevision);
            if (body.type !== undefined) invariant(body.type === 'auxiliary', 'invalid-request', '无效的写作任务');
            const normalizedRequest = {
                ...body,
                type: 'auxiliary',
                content: body.content ?? '',
            };
            validateWritingTask(normalizedRequest, { allowEmptyContent: true });
            const snapshot = store.getConversation(conversationId);
            if (body.expectedContentRevision !== undefined) {
                invariant(
                    snapshot.conversation.contentRevision === body.expectedContentRevision,
                    'revision-conflict',
                    'Revision changed',
                    409,
                    { currentRevision: snapshot.conversation.contentRevision },
                );
            }
            const compiled = compileWritingPlan(store, snapshot, normalizedRequest, { compile, preflight, allowEmptyContent: true });
            return buildWritingPreviewResponse(compiled);
        },
        stop(turnId) {
            active.get(turnId)?.flush?.({ ignoreErrors: true });
            const turn = store.getTurn(turnId);
            const timer = automatic.get(turn.conversationId);
            if (timer) clearTimeout(timer);
            automatic.delete(turn.conversationId);
            if (timer) store.appendEvent(turn.conversationId, 'automatic.changed', { enabled: false, reason: 'user-stopped' });
            const result = store.requestStop(turnId);
            active.get(turnId)?.controller.abort(new ProtocolError('stopped', 'Stopped by user'));
            return result;
        },
        async wait(turnId) {
            await active.get(turnId)?.promise;
            return store.getTurn(turnId);
        },
        estimate(conversationId, options = {}) {
            const snapshot = store.getConversation(conversationId);
            const { connection, capability } = preflight(snapshot, { type: options.type ?? 'send' });
            return compile(snapshot, { ...options, capabilities: { ...capability, ...connection }, workingBudget: connection.workingBudget, tools: tools?.definitions({ type: options.type ?? 'send', enabled: snapshot.settings.tools }) ?? [] });
        },
        async compact(conversationId, options = {}) {
            invariant(memory, 'memory-unavailable', 'Memory service is unavailable', 422);
            const snapshot = store.getConversation(conversationId);
            invariant(!snapshot.conversation.activeTurnId, 'conversation-busy', 'Stop the active turn before compacting', 409);
            invariant(options.expectedContentRevision === snapshot.conversation.contentRevision, 'revision-conflict', 'Conversation changed before compression', 409);
            invariant(options.expectedMemoryRevision === snapshot.conversation.memoryRevision, 'revision-conflict', 'Memory changed before compression', 409);
            return memory.compact(snapshot, { ...options, signal: options.signal ?? new AbortController().signal });
        },
        automaticStatus(conversationId) { store.getConversation(conversationId); return { enabled: automatic.has(conversationId) }; },
        setAutomatic(conversationId, { enabled, intervalMs = 30000, content = 'Continue the group conversation.', expectedContentRevision }) {
            invariant(typeof enabled === 'boolean', 'invalid-automatic', 'Enabled must be boolean');
            const snapshot = store.getConversation(conversationId);
            if (enabled) {
                invariant(snapshot.conversation.contentRevision === expectedContentRevision, 'revision-conflict', 'Conversation changed before scheduling', 409);
                invariant(typeof content === 'string' && content.trim() && content.length <= 100000, 'invalid-automatic', 'Automatic prompt must be nonempty text');
                invariant(Number.isSafeInteger(intervalMs) && intervalMs >= 1000 && intervalMs <= 3600000, 'invalid-interval', 'Automatic interval must be 1–3600 seconds');
                invariant(groups, 'group-unavailable', 'Group scheduler is unavailable', 422);
                groups.select(snapshot, { content });
                preflight(snapshot, { type: 'group' });
            }
            clearTimeout(automatic.get(conversationId));
            automatic.delete(conversationId);
            store.appendEvent(conversationId, 'automatic.changed', { enabled, intervalMs });
            if (!enabled) return { enabled: false };
            const tick = () => {
                if (closing || !automatic.has(conversationId)) return;
                let snapshot;
                try { snapshot = store.getConversation(conversationId); } catch { automatic.delete(conversationId); return; }
                if (!snapshot.conversation.activeTurnId) {
                    try { runtime.start(conversationId, { schemaVersion: 1, clientRequestId: randomUUID(), expectedContentRevision: snapshot.conversation.contentRevision, type: 'group', content }); } catch { automatic.delete(conversationId); return; }
                }
                const timer = setTimeout(tick, intervalMs);
                timer.unref?.();
                automatic.set(conversationId, timer);
            };
            const timer = setTimeout(tick, intervalMs);
            timer.unref?.();
            automatic.set(conversationId, timer);
            return { enabled: true, intervalMs };
        },
        async close() {
            closing = true;
            flushRuntimeDeltas();
            unregisterSignalFlusher(flushRuntimeDeltas);
            unsubscribe?.();
            for (const timer of automatic.values()) clearTimeout(timer);
            automatic.clear();
            for (const task of active.values()) task.controller.abort();
            backgroundController.abort();
            await Promise.allSettled([...active.values()].map(task => task.promise));
            await Promise.allSettled([...background]);
            runtimeFlushers.clear();
            unregisterSignalFlusher(flushRuntimeDeltas);
        },
    };
    return runtime;
}
