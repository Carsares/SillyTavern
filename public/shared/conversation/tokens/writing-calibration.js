import { estimateTokens } from './index.js';

export const WRITING_METHOD = 'grok-writing-cjk-v1';

export function isCalibratedWritingModel(model) {
    return typeof model === 'string' && /^grok-(?:4|chat|composer)/i.test(model);
}

// Measure serialized input so escaping and JSON structural characters are charged.
// Integer quarters avoid drift at exact budget boundaries. Unknown scripts and
// supplementary code points retain a byte reserve. The compiler independently
// reserves output and a context safety margin.
export function measureWritingText(text) {
    let quarters = 0;
    for (const char of text) {
        const n = char.codePointAt(0);
        if (n <= 127) quarters += /[a-zA-Z0-9 ]/.test(char) ? 2 : 4;
        else if (n >= 0x4e00 && n <= 0x9fff) quarters += 6;
        else if (n >= 0x3000 && n <= 0x303f || n >= 0xff01 && n <= 0xff60) quarters += 5;
        else quarters += n < 0x800 ? 8 : n <= 0xffff ? 12 : 16;
    }
    return Math.ceil(quarters / 4);
}

export function countWritingTokens(request, mediaTokenCost) {
    return { tokens: estimateTokens(request, { mediaTokenCost, measure: measureWritingText }), method: WRITING_METHOD, exact: false };
}

export function writingCalibration(method, usage) {
    const input = usage?.inputTokens;
    const calibrated = method === WRITING_METHOD && Number.isSafeInteger(input) && input > 0 && usage.estimated !== true;
    return { calibrated, method: method ?? 'utf8-conservative-estimate', usageCalibrated: calibrated };
}
