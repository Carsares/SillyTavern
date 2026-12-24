import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { appendDraft, directorContent, parseActorStepOutput } from '../../public/modern/actions/writing-director.js';
import {
    buildContinuityWindows,
    continuityAuditPrompt,
    finalizeContinuityRun,
    parseContinuityAudit,
} from '../../public/modern/actions/writing-matrix.js';
import { planActions, planContent, readPlan } from '../../public/modern/actions/writing-plan.js';
import { extractSingleJsonObject } from '../../public/shared/conversation/writing-json.js';
import { newReviewSettings, runReview } from '../../public/modern/actions/writing-review.js';
import { applyRewrite, readRewrite, readSelection, rewriteContent, toControl } from '../../public/modern/actions/writing-rewrite.js';
import { REVIEW_CARD_ADAPTATION_TEXT, REVIEW_MISKNOWLEDGE_DRAFT, REVIEW_MISKNOWLEDGE_TARGET } from '../fixtures/rain-letter/fixture.mjs';
import {
    authorOnly, bookMarker, clockMarker, constantBook, continuityCleanTexts, continuityConflictTexts, fact, fragment, isolationRules, labels, manuscript,
    markers, memoryMarker, publicBrief, range, repeated, strictResearch, timedBook, timing,
} from '../fixtures/wave1/fixture.mjs';
import { api, connection, createStack } from './wave-stack.mjs';
import { auditPayload, auditProseConstraints, auditSelectionRewriteDiff, tailControl } from './eval-scorers.mjs';

export function checkedPlan(raw, characters, cast) {
    const json = extractSingleJsonObject(raw, { allowPreamble: true, preferLast: true, match: obj => Boolean(obj.next?.trim()) });
    const parsed = readPlan(raw, characters, cast);
    if (!parsed.actor || !cast.includes(parsed.actor.id) || !planActions.has(json.action) || parsed.action !== json.action) {
        throw new Error('Missing actor or action');
    }
    return parsed;
}

export async function S2(server, opts, check) {
    const book = constantBook();
    book.entries[0].content = bookMarker;
    const { ids, characters, run, save } = await createStack(server, { ...opts, book, brief: authorOnly, title: authorOnly });
    const { settings: { writing: work } } = await save(w => { w.research = strictResearch(ids); });
    const steps = [], received = new Set();
    const directive = '围绕底片袋展开试探，每人用一句话表明立场，只用公开称呼，绝不透露姓名和暗记。';
    let previousTurnId;
    check('S2.tail', tailControl());
    for (let i = 1; i <= 4; i++) {
        const base = { work, scene: work.scenes[0], steps, characters, directive, ending: '三人都表态后，再由一人提出交易条件。' };
        const plan = await run('plan', planContent({ ...base, cast: ids, remaining: 5 - i,
            schedule: '本轮共四步，前三步优先尚未表态者；第四步提出条件后才停。已表态：' + steps.map(s => labels[ids.indexOf(s.actorId)]).join('、') }));
        const audits = plan.wire.map(body => auditPayload(body, isolationRules()));
        check(`S2.${i}.plan`, audits.every(a => a.ok), audits);
        const { actor, action } = checkedPlan(plan.content, characters, ids);
        const index = ids.indexOf(actor.id);
        const content = directorContent({ ...base, mode: 'direct', strictMulti: true, actor, action, step: i, total: 4, words: 120 });
        const turn = await run('direct', content, { actorId: actor.id, ...(previousTurnId ? { previousTurnId } : {}) });
        const actorAudits = turn.wire.map(body => auditPayload(body, isolationRules(index)));
        check(`S2.${i}.direct`, actorAudits.every(a => a.ok), actorAudits);
        if (markers[index] && actorAudits.every(a => a.ok)) received.add(index);
        const task = turn.request.writingTask;
        check(`S2.${i}.handoff`, task.actorId === actor.id && task.previousTurnId === previousTurnId
            && turn.writingWorldInfo?.turnIndex === i && turn.wire.every(body => JSON.stringify(body.messages).includes('本步行动：' + action)));
        const parsed = parseActorStepOutput(turn.content, { strictMulti: true, actorId: actor.id, actorName: actor.name,
            characters, aliases: work.research.aliases, privateFacts: work.research.facts.filter(f => f.visibleTo !== null) });
        assert.ok(parsed.text.trim() && parsed.publicText.trim());
        steps.push({ ...parsed, actorId: actor.id, label: actor.name });
        previousTurnId = turn.id;
    }
    check('S2.cast', new Set(steps.map(s => s.actorId)).size === 3);
    check('S2.positive', received.size === markers.length);
    check('S2.dialogue', steps.every(s => /[“「"]/.test(s.text) && !markers.some(m => s.publicText.includes(m))), undefined, false);
    return steps.map(s => s.publicText).join('\n');
}

function visible(turn, marker, expected = true) {
    return turn.wire.every(body => JSON.stringify(body.messages).includes(marker) === expected);
}

export async function S3(server, opts, check) {
    const stack = await createStack(server, { ...opts, texts: [manuscript.slice(0, 1000), manuscript.slice(1000)], book: timedBook() });
    const { client, initial, save, snapshot, run, start, ids } = stack;
    const book = initial.resources.find(r => r.kind === 'worldbook');
    const entry = book.data.entries[0];
    check('S3.mapping', book.data.tavern === true && entry.constant && entry.delay === 1 && entry.duration === 2 && entry.cooldown === 2);
    const saved = await save(w => {
        w.scenes[0].memory = { text: memoryMarker, sourceText: w.scenes[0].text, visibleTo: [ids[0]] };
        w.workflow = { skills: [], steps: ['direct', 'compose'].map(kind => ({ id: kind, kind, enabled: true, instructions: '', connectionId: '' })) };
    });
    const current = async () => (await snapshot()).conversation.settings.writing;
    const quiet = [];
    for (const kind of ['plan', 'review']) quiet.push(await run(kind, '用一句话说明雨声，勿续写。'));
    check('S3.quiet', quiet.every(t => !t.writingWorldInfo && visible(t, clockMarker, false)) && (await current()).worldInfo.turnIndex === 0);
    const low = await connection(client, { ...opts, workingBudget: 2048 });
    const draft = '续写约六十字，写雨中铜钟，勿抄写档案标记。\n' + manuscript;
    const failed = await stack.poll((await start('direct', draft, { connectionId: low.id })).turnId);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error?.code, 'budget-blocked');
    assert.ok(!failed.writingWorldInfo);
    check('S3.failure', (await current()).worldInfo.turnIndex === 0);
    let previous, adopted;
    const steps = [];
    for (let i = 0; i < timing.length; i++) {
        const kind = i === 5 ? 'compose' : 'direct';
        const task = { ...(kind === 'direct' ? { actorId: ids[0] } : {}), ...(previous ? { previousTurnId: previous.id } : {}) };
        if (i === 1) {
            const cut = await run('direct', '写一句钟声。', { ...task, connectionId: low.id });
            check('S3.budget', visible(cut, clockMarker, false) && cut.writingContext.omittedSummary.budget.world === 1
                && Object.keys(cut.writingWorldInfo.state).length === 0);
        }
        const turn = await run(kind, appendDraft(draft, steps), task);
        const clock = turn.writingWorldInfo;
        const pre = previous?.writingWorldInfo ?? (await current()).scenes[1].worldInfo ?? saved.settings.writing.worldInfo;
        const activated = i === 5 ? 5 : 1;
        const expected = i === 0 || i === 4 ? [] : [{ bookRevision: book.revision, activatedTurn: activated,
            activeUntil: activated + 2, nextEligibleTurn: activated + 4 }];
        check('S3.clock.' + i, isDeepStrictEqual(Object.values(clock.state), expected) && pre.turnIndex === i && clock?.turnIndex === i + 1 && visible(turn, clockMarker, timing[i])
            && visible(turn, memoryMarker) && turn.request.writingTask.previousTurnId === task.previousTurnId);
        steps.push({ text: turn.content });
        previous = turn;
        if (i === 2 || i === 5) {
            adopted = clock;
            await save(w => {
                w.scenes[1].text = appendDraft(manuscript.slice(1000), steps);
                w.scenes[1].worldInfo = clock;
            });
            assert.deepEqual((await current()).scenes[1].worldInfo, clock);
            previous = undefined;
        }
    }
    check('S3.reload', adopted.turnIndex === 6 && isDeepStrictEqual((await current()).scenes[1].worldInfo, adopted));
    const probe = i => run('direct', '写一句雨声。', { actorId: ids[i] });
    await save(w => {
        assert.notEqual(w.scenes[0].text[0], '冬');
        w.scenes[0].text = '冬' + w.scenes[0].text.slice(1);
    });
    const stale = await probe(0);
    check('S3.stale', visible(stale, memoryMarker, false) && stale.writingContext.memoryStats.stale === 1);
    await save(w => { w.scenes[0].memory = { text: memoryMarker + '重建', sourceText: w.scenes[0].text, visibleTo: [ids[0]] }; });
    check('S3.rebuilt', visible(await probe(0), memoryMarker + '重建'));
    const denied = await probe(1);
    check('S3.scope', visible(denied, memoryMarker, false) && denied.writingContext.memoryStats.permissionFiltered === 1);
    const data = structuredClone(book.data);
    data.entries[0].delay = 10;
    const updated = await client.apiFetch(api + '/resources/' + book.id, { method: 'PATCH', body: {
        schemaVersion: 1, expectedRevision: book.revision, name: book.name, data,
    } });
    const fresh = await probe(0);
    check('S3.revision', updated.revision === book.revision + 1 && Object.keys(adopted.state).length === 1
        && visible(fresh, clockMarker, false) && !Object.keys(fresh.writingWorldInfo.state).length);
    check('S3.continuation', steps.every(s => auditProseConstraints(s.text, { minHanChars: 15 }).ok && /雨|钟/.test(s.text)), undefined, false);
    return steps.map(s => s.text).join('\n');
}

export async function S4(server, opts, check) {
    const { save, snapshot, run, initial } = await createStack(server, { ...opts, texts: [repeated, REVIEW_MISKNOWLEDGE_DRAFT], actors: 2 });
    const frozen = initial.conversation.contentRevision;
    const selection = readSelection(repeated, { value: repeated.replaceAll('\r\n', '\n'),
        selectionStart: toControl(repeated, range.start), selectionEnd: toControl(repeated, range.end) });
    check('S4.range', isDeepStrictEqual(selection, range) && repeated.slice(selection.start, selection.end) === fragment);
    const prepared = await save(w => { w.activeSceneId = 'scene1'; }, frozen);
    const original = prepared.settings.writing.scenes[0];
    const prompt = rewriteContent({ work: prepared.settings.writing, scene: original, range, instructions: '改写雨声，保留旧底片和等待的意思。' });
    const turn = await run('rewrite', prompt, {}, prepared.contentRevision);
    const replacement = readRewrite(turn.content, fragment);
    const next = applyRewrite(original.text, range, replacement);
    await save(w => { w.scenes[0].text = next; }, prepared.contentRevision);
    const read = async () => (await snapshot()).conversation.settings.writing.scenes[0].text;
    const actual = await read();
    check('S4.saved', actual === next && auditSelectionRewriteDiff(repeated, actual, range).ok);
    check('S4.rewrite', /底片/.test(replacement) && /雨/.test(replacement), undefined, false);
    await assert.rejects(save(w => { w.scenes[0].text = '覆盖'; }, prepared.contentRevision), e => e.status === 409);
    check('S4.conflict', await read() === next);
    await save(w => { w.scenes[0].text = applyRewrite(actual, { start: range.start, end: range.start + replacement.length }, fragment); });
    check('S4.undo', Buffer.from(await read()).equals(Buffer.from(repeated)));
    for (const activeSceneId of ['scene1', 'scene2']) {
        await save(w => {
            w.activeSceneId = activeSceneId;
            w.scenes[0].text = REVIEW_MISKNOWLEDGE_DRAFT;
            w.research = { strict: false, publicBrief, aliases: [], facts: [
                fact('base', '林舟只知来客姓沈，从未获知她的全名，不能直呼沈遥。'),
                fact('card', REVIEW_CARD_ADAPTATION_TEXT, { kind: 'adaptation', fromSceneId: 'scene2', overrides: 'base' }),
            ] };
        });
        const review = await runReview({ mode: 'review', text: REVIEW_MISKNOWLEDGE_DRAFT, context: '只核查人物知情，根据本场生效的设定审稿。',
            settings: { ...newReviewSettings(), checks: ['knowledge'], maxRounds: 0, polish: false },
            generate: async ({ kind, content }) => {
                const result = await run(kind, content);
                assert.ok(visible(result, REVIEW_CARD_ADAPTATION_TEXT, activeSceneId === 'scene2'));
                return result.content;
            } });
        if (activeSceneId === 'scene1') check('S4.fail', review.report.status === 'fail' && review.report.issues.some(i =>
            i.quote.includes('沈遥') && REVIEW_MISKNOWLEDGE_TARGET.includes(i.quote)));
        else check('S4.pass', review.report.status === 'pass' && !review.report.issues.length && review.text === REVIEW_MISKNOWLEDGE_DRAFT);
    }
    return replacement;
}

async function runContinuityCase(server, opts, texts, title) {
    const stack = await createStack(server, { ...opts, texts, actors: 2, title });
    const { snapshot, run, characters } = stack;
    const before = await snapshot();
    const writing = before.conversation.settings.writing;
    const beforeScenes = structuredClone(writing.scenes);
    const beforeRevision = before.conversation.contentRevision;

    const plan = buildContinuityWindows(writing, characters, { maxCharsPerWindow: 4000, maxWindows: 4 });
    const sceneById = new Map(writing.scenes.map(s => [s.id, s]));
    const windowResults = [];
    let routedReview = plan.windows.length > 0;
    let groundingOk = plan.windows.length > 0 && !plan.incomplete;

    for (const win of plan.windows) {
        const prompt = continuityAuditPrompt(win, writing, characters);
        const turn = await run('review', prompt);
        if (turn.request?.writingTask?.kind !== 'review') routedReview = false;
        try {
            const parsed = parseContinuityAudit(turn.content, win, writing);
            for (const item of parsed.findings) {
                const targetScene = sceneById.get(item.sceneId);
                if (!targetScene) {
                    groundingOk = false;
                    break;
                }
                const slice = targetScene.text.slice(item.start, item.end);
                const unique = targetScene.text.indexOf(item.quote) === targetScene.text.lastIndexOf(item.quote);
                if (slice !== item.quote || !unique) {
                    groundingOk = false;
                    break;
                }
            }
            windowResults.push({
                windowIndex: win.windowIndex,
                status: parsed.status,
                findings: parsed.findings,
                truncated: win.truncated,
                finishReason: turn.finishReason || 'stop',
                coverage: win.coverage,
                scenes: win.scenes,
            });
        } catch {
            groundingOk = false;
            windowResults.push({
                windowIndex: win.windowIndex,
                failed: true,
                coverage: win.coverage,
                scenes: win.scenes,
                error: 'parse-failed',
            });
        }
    }

    const finalized = finalizeContinuityRun(windowResults, {
        incomplete: plan.incomplete,
        coverage: plan.coverage,
    });
    if (!finalized.complete) groundingOk = false;

    const after = await snapshot();
    const untouched = after.conversation.contentRevision === beforeRevision
        && isDeepStrictEqual(after.conversation.settings.writing.scenes, beforeScenes);

    return { routedReview: routedReview && untouched, groundingOk, finalized };
}

export async function S5(server, opts, check) {
    const conflict = await runContinuityCase(server, opts, continuityConflictTexts, '跨场矛盾样本');
    check('S5.conflict.route', conflict.routedReview);
    check('S5.conflict.grounding', conflict.groundingOk);
    const detectedConflict = conflict.finalized.status === 'fail' && conflict.finalized.findings.length >= 1;
    check('S5.conflict.detect', detectedConflict, { findingCount: conflict.finalized.findings.length }, false);

    const clean = await runContinuityCase(server, opts, continuityCleanTexts, '跨场对照样本');
    check('S5.clean.route', clean.routedReview);
    check('S5.clean.grounding', clean.groundingOk);
    const noFalsePositive = clean.finalized.status === 'pass' && clean.finalized.findings.length === 0;
    check('S5.clean.no_false_positive', noFalsePositive, { findingCount: clean.finalized.findings.length }, false);

    return JSON.stringify({
        conflictStatus: conflict.finalized.status,
        conflictFindings: conflict.finalized.findings.length,
        cleanStatus: clean.finalized.status,
        cleanFindings: clean.finalized.findings.length,
    });
}
