import { fields, nonempty } from './writing-workflow.js';
import { countVoiceChars } from './writing-voice.js';

// 个人叙事口味标尺的唯一契约，前后端共用同一套默认模板、上限与校验。
export const TASTE_MAX_CHARS = 4000;

export const DEFAULT_TASTE_PROFILE = "# 个人叙事审美与审修标尺（脱敏只读版）\n\n> 用途：供创作与审修 Agent 作为只读「读者口味标尺」参考（适用于同人改写、短篇与连载审校）。仅含抽象审美规律，不含任何账号或隐私记录。\n\n## 一、核心公式\n\n**「活人感与棱角人物」 × 「可信的时代 / 专业肌理」 × 「单主角清醒务实 + 智力破局」 − 「按头系统 / 软饭油腻 / 枯燥苦修 / 后期注水」**\n\n## 二、正向加分项\n\n1. **活人感与棱角**：配角与感情线对象须有独立立场、性格棱角与真实拉扯，宁克制留白，绝不做工具人或花瓶。\n2. **落地肌理与专业壁垒**：历史制度、市井烟火或技术/行业推演靠真实逻辑、手艺与信息差成事，拒“空手套白狼式数值面板”。\n3. **单主角清醒务实**：主视角清晰，主角有主体性、判断力与尊严感，动机自洽，不降智、不油腻。\n4. **熟 IP 破局张力**：跳过冗长冷启动，直切人物互动、因果重构与“改写意难平”，前中期（0–40% 篇幅）保持紧凑推进与悬念。\n5. **克制篇幅与高级幽默**：收放有度，反套路机智优于尬梗灌水。\n\n## 三、红灯避雷清单（审修必标红）\n\n- **软饭 / 丧失主体性**：依附施舍、油腻撩骚或失人格尊严（一票否决）。\n- **按头任务系统 / 数值堆砌**：强制打卡、机械奖励、靠面板硬推情节。\n- **枯燥凡人苦修**：缺人物互动与生活趣味的漫长闭关、攒资源流水账。\n- **工业糖精**：无铺垫倒贴、降智吃醋、为甜而甜的塑料互动。\n- **中后期换地图注水**：破局结束后强行续命、战力膨胀、重复副本或冗长权谋（40% 中段为最高弃读红线，重点核推进张力与收束时机）。\n- **高风险套路警示**：传统剑与魔法、纯套路商战、时空乱穿、宠物/玄学灌水须加倍核验新意。\n\n## 四、每稿必答三问\n\n1. 人物像活人吗？配角/对手是否各有棱角与合理动机？\n2. 破局靠脑子和肌理吗？关键转折是否基于可信细节与人性判断？\n3. 有没有注水滑坡？当前段落是否守住前中期张力、无油腻模板化？\n";

// 与 writing-voice.js 的 multilineControls 保持一致（允许 \t、\n、\r），并额外拦截 C1 控制字符（\x80-\x9F）。
/* eslint-disable no-control-regex */
const tasteControls = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/;
/* eslint-enable no-control-regex */

const within = (value, limit) => typeof value === 'string' && value.length <= limit * 2 && countVoiceChars(value) <= limit;

/** 返回面向作者的错误说明，合法时为空串。正文清空时调用方必须删除 writing.taste，不保留空对象。 */
export function tasteError(taste) {
    if (!fields(taste, ['enabled', 'text']) || typeof taste.enabled !== 'boolean' || typeof taste.text !== 'string') {
        return '个人口味标尺格式无效。';
    }
    if (!nonempty(taste.text)) {
        return '个人口味标尺正文不能为空；如需清空请移除该设置。';
    }
    if (!within(taste.text, TASTE_MAX_CHARS) || tasteControls.test(taste.text)) {
        return `个人口味标尺无效，最多 ${TASTE_MAX_CHARS} 字，且不能含控制字符或残缺代理对。`;
    }
    return '';
}

export function validTaste(taste) {
    return !tasteError(taste);
}

// 不符合当前契约的旧扩展。只有与已存原稿完全一致时，非可移植路径才可透传。
export function isLegacyTaste(value) {
    return value !== undefined && !validTaste(value);
}

// 调用方先校验再投影，来源对象上的其他键不会带出。
export function portableTaste({ enabled, text }) {
    return { enabled, text };
}
