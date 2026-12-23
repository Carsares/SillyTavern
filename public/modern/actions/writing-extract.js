import { canonicalJson } from '../../shared/conversation/schemas/index.js';
import { cardFile } from '../../shared/conversation/writing-extract.js';

const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase();

/** 读取本地纯文本原作。旧中文文本常用 GBK，UTF-8 解码失败时再尝试。 */
export async function readSourceFile(file) {
    if (!/\.(?:txt|md)$/i.test(file.name) || file.size > 512 * 1024) throw new Error('请选择不超过 512 KiB 的 TXT 或 Markdown 纯文本，长篇请分段。');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : '';
    for (const encoding of bom ? [bom] : ['utf-8', 'gb18030']) {
        let text;
        try {
            text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
        } catch {
            continue;
        }
        if (/[\x00-\x08\x0e-\x1f]/.test(text)) break;
        text = text.replace(/\r\n?/g, '\n');
        if (!text.trim() || text.length > 120000) throw new Error('原作须为 1～120000 字，长篇请分段。');
        return text;
    }
    throw new Error('无法识别文件编码，请另存为 UTF-8 纯文本。');
}

/** 世界书名同时用作文件名，沿用角色姓名的安全规则。 */
export function checkBookName(name) {
    try {
        return cardFile({ name, description: '', personality: '', scenario: '', quote: '名' }).data.name;
    } catch {
        throw new Error('世界书名称须为 1～64 字，且不能包含路径、标记或保留名称。');
    }
}

const filled = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item != null && item !== '' && !(Array.isArray(item) && !item.length)));

// 归一为实际生效的数据：只忽略空值、收藏标记和酒馆补上的默认值，其余差异（含未知扩展）都算不同的卡。
function cardContent(card) {
    const { name, description, personality, scenario, first_mes, mes_example, tags, data } = card ?? {};
    const { talkativeness, depth_prompt, ...extensions } = data?.extensions ?? {};
    return canonicalJson({
        // data 缺字段时酒馆沿用顶层旧字段。
        ...filled({ name, description, personality, scenario, first_mes, mes_example, tags, ...data }),
        extensions: filled({
            ...extensions,
            fav: null,
            talkativeness: Number(talkativeness ?? 0.5) === 0.5 ? null : talkativeness,
            depth_prompt: depth_prompt?.prompt ? depth_prompt : null,
        }),
    });
}

// 写库前先读最新列表。请求中断后按内容核对，已写入的视为完成，同名但内容不同的一律拒绝。
export function createExtractActions({ apiFetch }) {
    const post = (url, body, options) => apiFetch(url, { body, signal: AbortSignal.timeout(30000), ...options });
    const conflict = message => Object.assign(new Error(message), { conflict: true });

    async function extractLibrary() {
        const [characters, worldbooks] = await Promise.all([post('/api/characters/all'), post('/api/worldinfo/list')]);
        if (!Array.isArray(characters) || !Array.isArray(worldbooks)) throw new Error('酒馆库列表读取失败，没有开始导入。');
        return { characters, worldbooks };
    }

    async function findCard({ characters }, card) {
        const { data } = card;
        const name = normalize(data.name);
        const matches = characters.filter(item => normalize(item.name) === name || normalize(item.avatar) === `${name}.png`);
        for (const { avatar } of matches) {
            const saved = await post('/api/characters/get', { avatar_url: avatar });
            if (cardContent(saved) === cardContent(card)) return avatar;
        }
        if (matches.length) throw conflict(`酒馆库已有同名角色卡「${data.name}」，内容或附加设定不同，未覆盖。请改名后重试。`);
        return '';
    }

    async function findBook({ worldbooks }, name, book) {
        const match = worldbooks.find(item => normalize(item.file_id) === normalize(name));
        if (!match) return '';
        const saved = await post('/api/worldinfo/get', { name: match.file_id });
        // 这些顶层字段会改变扫描方式或内嵌书去重，提取的世界书从不包含。名称、备注等元数据不影响认领。
        const altered = ['scan_depth', 'recursive_scanning', 'originalData'].some(key => saved?.[key] != null);
        if (!altered && canonicalJson(saved?.entries) === canonicalJson(book.entries)) return match.file_id;
        throw conflict(`酒馆库已有同名世界书「${name}」，内容或附加设定不同，未覆盖。请改名后重试。`);
    }

    async function write(library, find, send) {
        const existing = await find(library);
        if (existing) return existing;
        try {
            return await send();
        } catch (error) {
            // 响应丢失或写入后的刷新失败，都以服务器上的实际内容为准。
            let latest;
            try {
                latest = await extractLibrary();
                const saved = await find(latest);
                if (saved) return saved;
            } catch (problem) {
                if (problem.conflict) throw problem;
                throw Object.assign(new Error('写入结果未确认。恢复连接后再次导入，会先核对，不会重复创建。'), { unresolved: true });
            }
            Object.assign(library, latest);
            throw error.status ? new Error(`酒馆没有接受这个文件（HTTP ${error.status}）。`)
                : error instanceof TypeError || error.name === 'TimeoutError'
                    ? Object.assign(new Error('连接中断，库中尚未发现这项素材，请稍后重试。'), { unresolved: true }) : error;
        }
    }

    /** 返回角色文件名（avatar）。成功后记入 library，同批同名也会被拒绝。 */
    async function importCard(library, card) {
        const avatar = await write(library, latest => findCard(latest, card), async () => {
            const body = new FormData();
            body.set('avatar', new File([JSON.stringify(card)], `${card.data.name}.json`, { type: 'application/json' }));
            body.set('file_type', 'json');
            const result = await post('/api/characters/import', body, { omitContentType: true });
            if (result?.error || !result?.file_name) throw new Error('酒馆没有确认角色卡导入，请重试。');
            return `${result.file_name}.png`;
        });
        if (!library.characters.some(item => item.avatar === avatar)) library.characters.push({ avatar, name: card.data.name });
        return avatar;
    }

    /** importFile 使用酒馆现有的世界书导入动作，它负责删除保护、引擎同步，且不允许覆盖。 */
    function importBook(library, name, book, importFile) {
        return write(library, latest => findBook(latest, name, book), async () => {
            await importFile(new File([JSON.stringify(book)], `${name}.json`, { type: 'application/json' }));
            return name;
        });
    }

    return { extractLibrary, importCard, importBook };
}
