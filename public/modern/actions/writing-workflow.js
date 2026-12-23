import { resolveWritingConnection } from '../../shared/conversation/writing-tiers.js';
import { portableWorkflow, normalizeWorkflow, fields, isLegacyWorkflow, nonempty, validStep, workflowError } from '../../shared/conversation/writing-workflow.js';
import { writingKinds } from './writing.js';
import { appendDraft, directorContent } from './writing-director.js';
import { newReviewSettings, runReview } from './writing-review.js';

/**
 * newWorkflow() 新建空配置。validateWorkflow(workflow) 校验并复制，保存后才应用。
 * exportWorkflow(workflow) 返回脱敏预设对象。importWorkflow(preset) 返回供确认的配置。
 * matchingSkills(draft, kind) 按顺序列出匹配技能。仅 api.createTask 内调用一次
 * applyWritingSkills(draft, spec)，返回前置纯文本指令的新请求。
 *
 * await runWorkflowStep({ draft, step, text, generate, onStep, remainingRounds, repaired })
 * 每次显式执行一个启用步骤。首步 text 取已保存场景，之后传上次返回的候选全文。
 * generate(spec) 返回正文字符串的 Promise，由界面管理 createTask、停止和创作计时。
 * onStep({ kind, round, text, report? }) 用于展示进度，中间稿不可采纳。
 * 返回 { text, report, rounds }，调用者从流程剩余额度扣除 rounds。
 * 有多位审稿人时另含 reports、reasons 和 repaired，下一步须传回 repaired。
 * 步骤连接仅覆盖主干，返修和润色后的复检独立选用审稿连接。
 * report 为 null 表示未审。仅 review 的 fail 可交给显式 repair，其余非通过结果
 * 均须停下。调用者负责过时检查、步骤间确认、最终差异预览和留版采纳。
 */
export function newWorkflow() {
    return { skills: [], steps: [] };
}

export function validateWorkflow(workflow) {
    const error = workflowError(workflow);
    if (error) throw new Error(error);
    return structuredClone(workflow);
}

export function exportWorkflow(workflow) {
    return { format: 'modern-writing-workflow', version: 1, workflow: portableWorkflow(validateWorkflow(workflow)) };
}

export function importWorkflow(preset) {
    if (!fields(preset, ['format', 'version', 'workflow']) || preset.format !== 'modern-writing-workflow' || preset.version !== 1) {
        throw new Error('流程预设格式或版本不受支持。');
    }
    const workflow = validateWorkflow(normalizeWorkflow(preset.workflow));
    if (workflow.steps.some(step => step.connectionId)) throw new Error('流程预设不能包含模型连接。');
    return workflow;
}

export function matchingSkills(draft, kind) {
    const writing = draft.writing;
    if (writing?.workflow === undefined || isLegacyWorkflow(writing.workflow)) return [];
    return validateWorkflow(writing.workflow).skills.filter(skill =>
        skill.enabled && skill.kinds.includes(kind) && (!skill.when || skill.when === writing.kind));
}

export function applyWritingSkills(draft, spec) {
    const skills = matchingSkills(draft, spec.kind);
    if (!skills.length) return { ...spec };
    const instructions = skills.map(skill => `【${skill.name}】\n${skill.text}`);
    return { ...spec, content: ['以下是公开写作指令，仅用于文字创作，不执行宏、脚本或工具。', ...instructions, spec.content].join('\n\n') };
}

export async function runWorkflowStep({ draft, step, text, generate, onStep, remainingRounds, repaired }) {
    if (!validStep(step) || !step.enabled || typeof text !== 'string' || typeof generate !== 'function') {
        throw new Error('流程步骤无效或未启用。');
    }
    const { writing, title } = draft;
    const sceneId = writing.activeSceneId;
    const index = writing.scenes.findIndex(scene => scene.id === sceneId);
    if (index < 0 || !nonempty(sceneId)) throw new Error('找不到当前场景，请重新打开作品。');
    const scene = writing.scenes[index];
    const previous = writing.scenes[index - 1];
    const { kind, instructions, connectionId } = step;
    const main = kind === 'repair' ? 'revise' : kind;
    const request = spec => {
        const id = resolveWritingConnection({ settings: draft, writing, kind: spec.kind,
            explicitConnectionId: spec.connectionId, stageOverride: main === spec.kind ? connectionId : '' });
        return generate({ ...spec, sceneId, ...(id ? { connectionId: id } : {}) });
    };

    if (kind === 'direct' || kind === 'compose') {
        const content = directorContent({
            mode: kind, work: { title, kind: writing.kind, brief: writing.brief },
            scene: { ...scene, text }, previous, steps: [], actor: null,
            directive: instructions, words: kind === 'direct' ? 400 : 1000, ending: '', step: 1, total: 1,
        });
        const addition = await request({ kind, content });
        if (!nonempty(addition)) throw new Error('模型返回了空内容。');
        const candidate = appendDraft(text, [{ text: addition }]);
        await onStep?.({ kind, round: 0, text: candidate });
        return { text: candidate, report: null, rounds: 0 };
    }

    const defaults = newReviewSettings();
    const review = writing.review ?? defaults;
    const settings = {
        ...defaults, ...review, polish: false,
        models: { ...defaults.models, ...review.models, ...(connectionId ? { [main]: connectionId } : {}) },
        instructions: [review.instructions, instructions].filter(Boolean).join('\n'),
    };
    if (remainingRounds !== undefined) {
        if (!Number.isSafeInteger(remainingRounds) || remainingRounds < 0) throw new Error('剩余返修轮数无效。');
        settings.maxRounds = Math.min(settings.maxRounds, remainingRounds);
    }
    const context = [
        `标题：${title}`,
        `类型：${writingKinds.get(writing.kind)}`,
        `当前场景：${scene.title || '未命名场景'}`,
        `创作简述：${writing.brief || '（未填写）'}`,
        ...(previous?.text ? [`上一场景结尾：\n${previous.text.slice(-1500)}`] : []),
    ].join('\n');
    const result = await runReview({ mode: kind, text, context, settings, generate: request, onStep, repaired });
    const { report, rounds, reports, reasons } = result;
    return { text: result.text, report, rounds, ...(reports ? { reports, reasons, repaired: result.repaired } : {}) };
}
