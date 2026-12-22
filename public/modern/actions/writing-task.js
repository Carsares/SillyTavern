import { SCHEMA_VERSION } from '../../shared/conversation/schemas/index.js';
import { agentTurnTerminal, agentTurnWaitMs } from '../core/chat-agent-state.js';

const messages = {
    'conversation-busy': '这个作品还有未结束的任务，请等它结束，或到 Agent 会话中停止后再试。',
    'revision-conflict': '作品在提交时有更新，本次没有生成，请重试。',
    'budget-blocked': '内容超出模型的上下文预算，请缩短当前场景、减少素材或改用上下文更大的模型。',
    'turn-timeout': '模型生成超时，请重试或减少目标字数。',
    'generation-failed': '模型调用失败，请检查模型连接后重试。',
    'model-capability-required': '模型连接缺少上下文或输出长度设置。',
};

function errorCode(error) {
    try { return JSON.parse(error.body)?.error?.code; } catch { return ''; }
}

function requestId() {
    // 局域网 HTTP 页面没有 randomUUID，getRandomValues 仍可用。
    return globalThis.crypto.randomUUID?.()
        || Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * 一次写作辅助调用，审稿等工具也可使用。结果只返回给调用方，不写聊天，也不改稿。
 * run() 返回非空正文，其余情况都抛错：
 *   error.unresolved  结果未确认（断网、超时），再次 run() 会查询同一次调用，不会重复生成；
 *   error.stopped     已停止；
 *   其他              调用已明确失败，应新建任务重试。
 * @param {{ request: Function, readSnapshot: Function, isCurrent: Function }} api
 * @param {string} workId
 * @param {{ kind: string, sceneId: string, actorId?: string, previousTurnId?: string, connectionId?: string, content: string }} spec
 */
export function createWritingTask({ request, readSnapshot, isCurrent }, workId, spec, { pollMs = 750 } = {}) {
    const { content, kind, sceneId, actorId, connectionId } = spec;
    const writingTask = {
        kind, sceneId, ...(actorId ? { actorId } : {}), ...(connectionId ? { connectionId } : {}),
        ...(spec.previousTurnId ? { previousTurnId: spec.previousTurnId } : {}),
    };
    const turnPath = id => `/turns/${encodeURIComponent(id)}`;
    let body = null;
    let turn = null;
    let waitMs = 0;
    let stopRequested = false;
    let stopSent = false;
    let wake = () => {};

    const stopped = () => Object.assign(new Error('已停止生成。'), { stopped: true });

    async function begin() {
        const snapshot = await readSnapshot(workId);
        waitMs = agentTurnWaitMs(snapshot);
        const { activeTurnId, contentRevision } = snapshot.conversation;
        if (body && stopRequested) {
            // 提交时断线后要求停止：只找回已受理的那次调用，不为了停止而重发。
            const active = activeTurnId && await request(turnPath(activeTurnId));
            if (active?.request?.clientRequestId === body.clientRequestId) return active;
        }
        if (stopRequested) {
            body = null;
            throw stopped();
        }
        if (!body) {
            if (!isCurrent(snapshot.conversation)) throw new Error('服务器上的作品已有更新，请先保存并处理版本冲突，再重新生成。');
            if (activeTurnId) throw new Error(messages['conversation-busy']);
            body = {
                schemaVersion: SCHEMA_VERSION, type: 'auxiliary', clientRequestId: requestId(),
                expectedContentRevision: contentRevision, content, writingTask,
            };
        }
        try {
            // 同一 clientRequestId 重发只会取回原调用。
            const accepted = await request(`/conversations/${encodeURIComponent(workId)}/turns`, body);
            if (!accepted?.turnId) throw new Error('服务器没有确认本次生成。');
            return { id: accepted.turnId, status: accepted.status };
        } catch (error) {
            // 明确拒绝表示没有开始生成，其余情况保留原请求供核对。
            if (error.status >= 400 && error.status < 500 && error.status !== 408) {
                body = null;
                const message = messages[errorCode(error)];
                if (message) throw new Error(message);
            }
            throw error;
        }
    }

    function finish() {
        const { status, error } = turn;
        const text = typeof turn.content === 'string' ? turn.content.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd() : '';
        body = null;
        if (status === 'stopped') throw stopped();
        if (status === 'interrupted') throw new Error('服务重启中断了本次生成，请重试。');
        if (status !== 'completed') throw new Error(messages[error?.code] || `生成失败：${error?.message || '模型没有返回结果'}`);
        if (!text) throw new Error('模型返回了空内容，请重试或更换模型。');
        return text;
    }

    async function run(onUpdate = undefined) {
        try {
            if (!turn) turn = await begin();
            const deadline = Date.now() + waitMs;
            while (true) {
                if (stopRequested && !stopSent) {
                    turn = await request(`${turnPath(turn.id)}/stop`, { schemaVersion: SCHEMA_VERSION });
                    stopSent = true;
                } else {
                    turn = await request(turnPath(turn.id));
                }
                if (agentTurnTerminal(turn.status)) return finish();
                onUpdate?.(turn);
                if (Date.now() >= deadline) throw new Error('等待生成结果超时，服务器可能仍在处理。');
                await new Promise(resolve => {
                    const timer = setTimeout(resolve, pollMs);
                    // 等待期间点停止时立即发送，不等下一次轮询。
                    wake = () => { clearTimeout(timer); resolve(); };
                    if (stopRequested && !stopSent) wake();
                });
            }
        } catch (error) {
            // 404 表示这次调用或作品已不存在，继续查询没有意义。
            if (body && error.status !== 404) error.unresolved = true;
            throw error;
        }
    }

    return {
        run,
        /** 正在 run() 时由它发送停止并等待结束。未在运行时，再次 run() 即可完成停止。 */
        stop() {
            stopRequested = true;
            wake();
        },
        get turn() { return turn; },
    };
}
