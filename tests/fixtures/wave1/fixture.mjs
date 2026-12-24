import { write } from '../../../src/character-card-parser.js';
import { LINZHOU_CARD, TINY_PNG_BUFFER, buildHeavyWorldbook, buildLongChineseManuscript } from '../rain-letter/fixture.mjs';

export const version = 'wave1.1';
export const parameters = Object.freeze({ temperature: 0, top_p: 1 });
export const budget = Object.freeze({ contextWindow: 131072, inputLimit: 131072, outputLimit: 8192, maxOutputTokens: 4096, workingBudget: 65536 });
export const hard = {
    S1: [
        'E1.step1.context', 'E1.step1.prose', 'E1.step2.context', 'E1.step2.prose',
        'E2.cross_actor_isolation', 'E3A.misknowledge_fail', 'E3A.single_sentence_fix', 'E3A.recheck_pass',
        'E3B.card_adaptation_pass', 'E3C.card_plus_receipt', 'E4.tram_1906_fail', 'E4.tram_1913_pass',
        'E5.rewrite_0diff', 'E5.extract_quotes', 'E5.compose_constraints',
    ],
    S2: ['S2.tail', 'S2.cast', 'S2.positive', ...[1, 2, 3, 4].flatMap(i => ['plan', 'direct', 'handoff'].map(k => `S2.${i}.${k}`))],
    S3: ['S3.mapping', 'S3.quiet', 'S3.failure', 'S3.budget', 'S3.reload', 'S3.stale', 'S3.rebuilt', 'S3.scope', 'S3.revision',
        ...Array.from({ length: 6 }, (_, i) => 'S3.clock.' + i)],
    S4: ['S4.range', 'S4.saved', 'S4.conflict', 'S4.undo', 'S4.fail', 'S4.pass'],
    S5: ['S5.conflict.route', 'S5.conflict.grounding', 'S5.clean.route', 'S5.clean.grounding'],
};
export const semantic = {
    S1: [],
    S2: ['S2.dialogue'],
    S3: ['S3.continuation'],
    S4: ['S4.rewrite'],
    S5: ['S5.conflict.detect', 'S5.clean.no_false_positive'],
};
export const names = ['林舟', '沈遥', '顾衡'];
export const labels = ['掌柜', '伞客', '巡捕'];
export const markers = ['靛蓝锁片甲七', '赤铜暗记乙九'];
export const authorOnly = '幕后简述丙六';
export const publicBrief = '掌柜、伞客与巡捕围着未启封的底片袋，三方各自表态。';
export const publicFact = '柜台上有三张号码牌';
export const bookMarker = '普通世界书丁八';
export function actorPng(i) {
    const card = structuredClone(LINZHOU_CARD);
    Object.assign(card.data, { name: names[i], description: labels[i] + '的私密档案' + i, first_mes: '', tags: [] });
    return write(TINY_PNG_BUFFER, JSON.stringify(card));
}
export function fact(id, text, extra = {}) {
    return { id, text, kind: 'canon', source: '内部来源戊五', quote: '', url: '', at: '2026-01-01T00:00:00.000Z',
        fromSceneId: '', overrides: '', visibleTo: null, ...extra };
}
export function strictResearch(ids) {
    return {
        strict: true, publicBrief, aliases: ids.map((actorId, i) => ({ actorId, label: labels[i] })),
        facts: [fact('public', publicFact), fact('pending', '待确认己三', { kind: 'pending' }),
            ...markers.map((text, i) => fact('private-' + i, text, { visibleTo: [ids[i]] }))],
    };
}
export function isolationRules(i = -1) {
    return {
        required: [publicBrief, publicFact, ...(i < 0 ? labels : [names[i]]), ...(markers[i] ? [markers[i]] : [])],
        forbidden: [authorOnly, bookMarker, '待确认己三', '内部来源戊五', ...names.filter((_, j) => i !== j),
            ...markers.filter((_, j) => i !== j), ...labels.map((label, j) => label + '的私密档案' + j).filter((_, j) => i !== j)],
    };
}
export const manuscript = buildLongChineseManuscript(15000).match(/\p{Script=Han}/gu).slice(0, 12000).join('');
export const memoryMarker = '验印记忆甲一';
export const clockMarker = '铜钟计时乙二';
export const timing = [false, true, true, false, false, true];
export function constantBook(count = 1, size = 900) {
    const book = buildHeavyWorldbook(count, size);
    for (const [id, entry] of Object.entries(book.entries)) {
        Object.assign(entry, { constant: true, order: 1000 - Number(id), content: '【ID-' + id.padStart(3, '0') + '】' + entry.content });
    }
    return book;
}
export function timedBook() {
    const book = constantBook();
    Object.assign(book.entries[0], { delay: 1, sticky: 2, cooldown: 2, content: clockMarker + '钟'.repeat(6000) });
    return book;
}
export const fragment = '“别动「旧底片」。”🕯️\r\n她说"等一等"。\n\n🌧️雨落在窗台。';
export const repeated = '门开了。\r\n' + fragment + '\r\n灯灭了，又亮起。\r\n' + fragment + '\r\n门合上了。';
export const range = Object.freeze({ start: repeated.lastIndexOf(fragment), end: repeated.lastIndexOf(fragment) + fragment.length });

// Separate held-out dialogue, archival and narrative samples, independent of the clock fixture.
export const holdout = [
    ['“开门以前，先把那张票根还我。”她说。\n“哪一张？”掌柜指了指木匣。\n「右边第三张。」\n', 4800],
    ['甲字账簿（一九一三年十月）\n编号 A-017，玻璃底片十二张。经手人签字后，凭原件到东柜领取。\n\n', 8000],
    ['风拂过高高的芦苇，渡口的船在水上摇晃。天色渐暗，船夫收起竹篙，转身望向对岸。最后一班渡轮已经离岸，只有老人在台阶上等。\n\n', 12000],
].map(([unit, size]) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size));

export const continuityConflictTexts = Object.freeze([
    '三月五日黄昏，林舟站在黄浦江老码头，亲手把那枚唯一的丙字号黄铜钥匙抛进湍急的江水里，亲眼看着它沉入江底再无可能寻回。临走前他还在石墩下塞了一封盖着蓝色火漆的密信，约定次日午时回来取。',
    '三月六日清晨七点，林舟没有去江边，而是直接从大衣内袋里摸出那枚完好无损的丙字号黄铜钥匙，轻车熟路地拧开了照相馆暗房地窖的铜锁，取走里面的底片盒。',
    '三月七日正午，阳光照亮了霞飞路，林舟和沈遥在茶楼喝完早茶便各自乘车离开，既没有再提那封蓝色火漆密信，也没人去过老码头石墩。',
]);

export const continuityCleanTexts = Object.freeze([
    '三月五日黄昏，林舟锁好照相馆木门，将门口铜锁的钥匙放进贴身马甲口袋，步行回到弄堂住处。',
    '三月六日清晨七点，林舟从贴身马甲口袋里取出门口铜锁的钥匙，打开照相馆木门，擦净柜台玻璃并挂出营业木牌。',
    '三月六日午后，林舟把上午冲印好的风景照片交给来取件的客人，结清账目后在账簿上记下一笔清晰收据。',
]);
