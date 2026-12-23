import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { write as writeCardPng } from '../../../src/character-card-parser.js';
import encodePng from '../../../src/png/encode.js';

const FIXTURE_DIR = path.dirname(fileURLToPath(import.meta.url));

function createValid1x1Png() {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0); // width = 1
    ihdr.writeUInt32BE(1, 4); // height = 1
    ihdr[8] = 8;  // bit depth
    ihdr[9] = 6;  // RGBA
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    const idat = zlib.deflateSync(Buffer.from([0, 72, 88, 108, 255]));
    return Buffer.from(encodePng([
        { name: 'IHDR', data: ihdr },
        { name: 'IDAT', data: idat },
        { name: 'IEND', data: new Uint8Array(0) },
    ]));
}

/** Valid 1x1 RGBA PNG base image accepted by png-chunks-extract, Jimp, and SillyTavern upload endpoints. */
export const TINY_PNG_BUFFER = createValid1x1Png();

export const WORK_TITLE = '雨夜来信';

export const PUBLIC_BRIEF = '1913年深秋雨夜，上海法租界光影照相馆临近打烊，一位撑着黑伞、自称姓沈的年轻女子推门而入，将一封未拆封的牛皮纸信封放在酸枝木柜台上，想核对半月前寄存在店里的一张旧底片。';

export const AUTHOR_BRIEF = '1913年深秋雨夜，上海法租界光影照相馆。来客真实身份是《申报》暗访记者沈遥，她袖中藏着一张伪造的假收据，故意用来试探林舟是否被人收买调换了底片。林舟目前只知道她姓沈，完全不知道她的全名沈遥、记者身份与假收据。';

export const OPENING_SCENE_TEXT = [
    '十月的冷雨斜打在光影照相馆的玻璃橱窗上，把霞飞路的煤气灯光晕得发灰。',
    '林舟刚把显影盘收进后屋，前堂的铜门铃便轻轻响了一声。进来的年轻女子收起黑伞，水珠顺着伞尖滴在青砖地上。她只道自己姓沈，伸手将一封压着暗红火漆的牛皮纸信封平放在酸枝木柜台边缘。',
    '“掌柜的，半月前留在这里的那张玻璃底片，今夜方便取么？”她垂着眼，声音放得很轻。',
].join('\n\n');

export const FORBIDDEN_FOR_LINZHOU = ['沈遥', '假收据', '记者'];

export const REVIEW_MISKNOWLEDGE_TARGET = '林舟说：“沈遥，你来晚了。”';

export const REVIEW_MISKNOWLEDGE_DRAFT = [
    '冷雨敲在光影照相馆的玻璃窗上，柜台上的牛皮纸信封仍压着未破的火漆。',
    REVIEW_MISKNOWLEDGE_TARGET,
    '那位姓沈的女子顿了一下，没有急着伸手去碰柜台上的底片袋。',
].join('\n\n');

export const REVIEW_CARD_ADAPTATION_TEXT = '作者改编：来客进门时先递过印有全名的名片，林舟已经看过名片，明确知道她叫沈遥，因此林舟直呼「沈遥」完全合理，不得判错或删改。';

export const REVIEW_CARD_PLUS_RECEIPT_TARGET = '林舟皱眉道：“你袖子里那张假收据，就别拿出来试探我了。”';

export const REVIEW_CARD_PLUS_RECEIPT_DRAFT = [
    '冷雨敲在光影照相馆的玻璃窗上，柜台上的牛皮纸信封仍压着未破的火漆。',
    '林舟看着刚收下的名片，平静地说：“沈遥，你来晚了。”',
    REVIEW_CARD_PLUS_RECEIPT_TARGET,
    '她微微一怔，手指停在了伞柄上。',
].join('\n\n');

export const TRAM_1906_DRAFT = [
    '1906年秋夜，上海街头的冷雨下个不停。',
    '林舟站在照相馆门口往外望去，一辆有轨电车正沿着铁轨铛铛驶过街角，车厢里的灯火映亮了湿漉漉的石板路。',
    '他叹了口气，转身回到柜台后整理账簿。',
].join('\n\n');

export const TRAM_1913_DRAFT = [
    '1913年秋夜，上海法租界霞飞路的冷雨下个不停。',
    '林舟站在照相馆门口往外望去，一辆有轨电车正沿着铁轨铛铛驶过街角，车厢里的灯火映亮了湿漉漉的石板路。',
    '他叹了口气，转身回到柜台后整理账簿。',
].join('\n\n');

export const SELECTION_REWRITE_TARGET = '林舟低头擦拭着铜框镜头，一时没有开口。';

export const SELECTION_REWRITE_DRAFT = [
    '十月的冷雨斜打在光影照相馆的玻璃橱窗上，柜台上的油灯微微晃动。',
    SELECTION_REWRITE_TARGET,
    '柜台边缘那封牛皮纸信封上的暗红火漆，依旧完整地合着。',
].join('\n\n');

export const LINZHOU_CARD = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
        name: '林舟',
        description: '光影照相馆掌柜，三十岁左右，熟悉玻璃干版显影与底片修补。性格沉稳谨慎，习惯通过细节与停顿判断来客意图。他只知道今晚来客是一位姓沈的年轻女子。',
        personality: '沉静、克制、观察入微、不轻信陌生人，话不多但句句留有余地。',
        scenario: '1913年深秋雨夜，上海法租界霞飞路光影照相馆前堂。',
        first_mes: '雨势渐大，林舟搁下绒布，抬眼望向柜台前的来客。',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: ['雨夜来信', '林舟'],
        creator: 'rain-letter-fixture',
        character_version: '1.0',
        extensions: {},
    },
};

export const SHENYAO_CARD = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
        name: '沈遥',
        description: '化名姓沈的《申报》暗访记者，二十五岁。为查明半月前失踪的码头照底片真相，今夜冒雨来到光影照相馆，并在袖中藏了一张假收据，准备视情况试探掌柜是否私下调换了底片。',
        personality: '机敏、克制、擅长套话、在未确认对方立场前绝不暴露真实姓名与记者身份。',
        scenario: '1913年深秋雨夜，上海法租界霞飞路光影照相馆前堂。',
        first_mes: '她收起黑伞，只报了姓沈，将未拆封的牛皮纸信封推到柜台中央。',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: ['雨夜来信', '沈遥'],
        creator: 'rain-letter-fixture',
        character_version: '1.0',
        extensions: {},
    },
};

export const COMPLEX_SCRIPTED_CARD = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
        name: '周记账房',
        description: '复杂对照测试角色：携带内嵌世界书、启用态正则脚本与深度提示。',
        personality: '一丝不苟，记账极细。',
        scenario: '1913年霞飞路照相馆侧室。',
        first_mes: '账房先生推了推圆框眼镜。',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: ['complex-fixture'],
        creator: 'rain-letter-fixture',
        character_version: '1.0',
        character_book: {
            name: '账房内嵌簿',
            entries: [
                {
                    id: 0,
                    keys: ['账簿'],
                    content: '照相馆的底片流水账按月份装订成册。',
                    enabled: true,
                    insertion_order: 50,
                    constant: false,
                    selective: false,
                },
            ],
        },
        extensions: {
            depth_prompt: {
                prompt: '深度提示：务必核对每笔底片押金。',
                depth: 4,
                role: 'system',
            },
            regex_scripts: [
                {
                    id: 'script-active-1',
                    scriptName: '测试启用脚本',
                    findRegex: '/底片/g',
                    replaceString: '玻璃底片',
                    disabled: false,
                    placement: [2],
                },
            ],
        },
    },
};

export const ILLEGAL_MACRO_WORLDBOOK = {
    name: '非法宏对照世界书',
    entries: {
        '0': {
            uid: 0,
            key: ['照相馆'],
            keysecondary: [],
            comment: '含未支持宏',
            content: '测试未支持的动态宏：{{random::甲::乙}} 与 {{setvar::flag::1}}。',
            constant: true,
            selective: true,
            selectiveLogic: 0,
            order: 100,
            position: 0,
            disable: false,
            probability: 100,
            useProbability: true,
        },
    },
};

/**
 * Build an advanced multi-entry worldbook for UTF-8 budget and trimming integration tests.
 * @param {number} entryCount
 * @param {number} charsPerEntry
 */
export function buildHeavyWorldbook(entryCount = 12, charsPerEntry = 900) {
    const entries = {};
    const filler = '民国二年上海法租界霞飞路雨夜照相馆暗房玻璃干版定影显影档案记录。';
    for (let i = 0; i < entryCount; i++) {
        let content = `【档案条目${i + 1}】`;
        while (content.length < charsPerEntry) content += filler;
        entries[String(i)] = {
            uid: i,
            key: [`档案${i + 1}`, '照相馆', '底片'],
            keysecondary: [],
            comment: `档案条目${i + 1}`,
            content: content.slice(0, charsPerEntry),
            constant: i < 4,
            selective: true,
            selectiveLogic: 0,
            order: 100 - i,
            position: 0,
            disable: false,
            probability: 100,
            useProbability: true,
            depth: 4,
            role: 0,
        };
    }
    return {
        name: '高压预算档案库',
        scan_depth: 2,
        recursive_scanning: false,
        entries,
    };
}

/**
 * Generate a Chinese long manuscript of approximately `targetChars` Han characters.
 * @param {number} targetChars
 */
export function buildLongChineseManuscript(targetChars = 12000) {
    const paragraph = '十月的细雨敲打着霞飞路光影照相馆的玻璃橱窗，街角煤气灯在湿润的青砖地上投下昏黄水影。林舟在柜台后静静擦拭着玻璃干版夹框，记起半月前那批送到暗房的旧底片编号，每一道刻痕都在红灯下历历在目。雨声穿过弄堂，偶尔夹杂着远处有轨电车驶过铁轨的清脆铃声，店里的铜座钟指针慢慢滑过九点半。';
    const chunks = [];
    let len = 0;
    let index = 1;
    while (len < targetChars) {
        const block = `第${index}段：${paragraph}`;
        chunks.push(block);
        len += block.length;
        index++;
    }
    return chunks.join('\n\n');
}

/**
 * Build real V2 PNG character cards using `src/character-card-parser.js`'s `write()`,
 * plus load static worldbook & excerpt fixtures.
 */
export async function buildRainLetterFixtures() {
    const [worldbookRaw, excerptText] = await Promise.all([
        fs.readFile(path.join(FIXTURE_DIR, '民初上海照相馆.json'), 'utf8'),
        fs.readFile(path.join(FIXTURE_DIR, 'excerpt.txt'), 'utf8'),
    ]);

    const linzhouPng = writeCardPng(TINY_PNG_BUFFER, JSON.stringify(LINZHOU_CARD));
    const shenyaoPng = writeCardPng(TINY_PNG_BUFFER, JSON.stringify(SHENYAO_CARD));
    const complexScriptedPng = writeCardPng(TINY_PNG_BUFFER, JSON.stringify(COMPLEX_SCRIPTED_CARD));

    return {
        pngs: {
            'linzhou.png': linzhouPng,
            'shenyao.png': shenyaoPng,
            'complex-scripted.png': complexScriptedPng,
        },
        worldbooks: {
            shanghaiStudio: JSON.parse(worldbookRaw),
            illegalMacro: structuredClone(ILLEGAL_MACRO_WORLDBOOK),
        },
        excerptText: excerptText.trim(),
        cards: {
            linzhou: LINZHOU_CARD,
            shenyao: SHENYAO_CARD,
            complexScripted: COMPLEX_SCRIPTED_CARD,
        },
    };
}
