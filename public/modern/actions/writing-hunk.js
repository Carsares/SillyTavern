/** Pure, zero-DOM line-level hunk adjudication engine for writing revision candidates. Browser + Node ESM. */
import { diffText } from './writing-versions.js';

export const MAX_HUNK_PARTS = 400;
const MAX_LCS_LINES = 2000;
const MAX_LCS_CELLS = 1_000_000;

const splitLines = text => text.match(/[^\r\n]+(?:\r\n|\r|\n)?|\r\n|\r|\n/g) || [];

// Pure-JS FIPS 180-4 SHA-256 fallback for insecure contexts without crypto.subtle.
const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value, bits) {
    return (value >>> bits) | (value << (32 - bits));
}

export function sha256HexSyncFallback(bytes) {
    const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
    const bitLenLo = (bytes.length * 8) >>> 0;
    const paddedLen = ((bytes.length + 9 + 63) & ~63);
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, bitLenHi, false);
    view.setUint32(paddedLen - 4, bitLenLo, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    const w = new Uint32Array(64);
    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + temp1) >>> 0;
            d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
        }
        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, '0')).join('');
}

/** Async SHA-256 hex digest of UTF-8 text (native Web Crypto with pure-JS fallback). */
export async function sha256Hex(text) {
    if (typeof text !== 'string') throw new TypeError('sha256Hex expects a string');
    const bytes = new TextEncoder().encode(text);
    const subtle = globalThis.crypto?.subtle;
    if (subtle && typeof subtle.digest === 'function') {
        const digest = await subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    }
    return sha256HexSyncFallback(bytes);
}

function atLineBoundary(text, nextStartsWithLf) {
    if (!text.length) return true;
    const last = text.charCodeAt(text.length - 1);
    if (last === 0x0A) return true; // \n
    if (last === 0x0D) return !nextStartsWithLf; // standalone \r
    return false;
}

function alignPartsToLineSegments(parts) {
    const tokens = [];
    for (const [type, text] of parts) {
        if (!text) continue;
        for (const piece of splitLines(text)) {
            tokens.push([type, piece]);
        }
    }
    const len = tokens.length;
    const nextOrigStartsLf = new Uint8Array(len);
    const nextPropStartsLf = new Uint8Array(len);
    let origLf = 0;
    let propLf = 0;
    for (let i = len - 1; i >= 0; i--) {
        nextOrigStartsLf[i] = origLf;
        nextPropStartsLf[i] = propLf;
        const [type, piece] = tokens[i];
        const startsLf = piece.charCodeAt(0) === 0x0A ? 1 : 0;
        if (type <= 0) origLf = startsLf;
        if (type >= 0) propLf = startsLf;
    }

    const rawSegments = [];
    let pendingOrig = '';
    let pendingProp = '';
    let pendingHasChange = false;

    const flushPending = () => {
        if (!pendingOrig && !pendingProp) {
            pendingHasChange = false;
            return;
        }
        if (pendingHasChange) {
            rawSegments.push({ type: 'change', orig: pendingOrig, prop: pendingProp });
        } else {
            rawSegments.push({ type: 'equal', text: pendingOrig });
        }
        pendingOrig = '';
        pendingProp = '';
        pendingHasChange = false;
    };

    for (let i = 0; i < len; i++) {
        const [type, piece] = tokens[i];
        const isLast = i === len - 1;
        if (type === 0) {
            const pieceStartsLf = piece.charCodeAt(0) === 0x0A;
            if (pendingHasChange
                && atLineBoundary(pendingOrig, pieceStartsLf)
                && atLineBoundary(pendingProp, pieceStartsLf)) {
                flushPending();
            }
            if (!pendingHasChange && !pendingOrig && !pendingProp
                && (isLast || atLineBoundary(piece, Boolean(nextOrigStartsLf[i] || nextPropStartsLf[i])))) {
                rawSegments.push({ type: 'equal', text: piece });
            } else {
                pendingOrig += piece;
                pendingProp += piece;
                if (isLast || (atLineBoundary(pendingOrig, Boolean(nextOrigStartsLf[i]))
                    && atLineBoundary(pendingProp, Boolean(nextPropStartsLf[i])))) {
                    flushPending();
                }
            }
        } else if (type < 0) {
            pendingOrig += piece;
            pendingHasChange = true;
        } else {
            pendingProp += piece;
            pendingHasChange = true;
        }
    }
    flushPending();

    // Merge consecutive segments of the same kind so contiguous changed lines form one hunk.
    const merged = [];
    for (const seg of rawSegments) {
        const prev = merged.at(-1);
        if (seg.type === 'equal' && prev?.type === 'equal') {
            prev.text += seg.text;
        } else if (seg.type === 'change' && prev?.type === 'change') {
            prev.orig += seg.orig;
            prev.prop += seg.prop;
        } else {
            merged.push(seg);
        }
    }
    return merged;
}

/** Build lossless line-level hunks between originalText and proposedText with bounded fallback. */
export function buildHunks(originalText, proposedText, { contextLines = 2, maxParts = MAX_HUNK_PARTS } = {}) {
    if (typeof originalText !== 'string' || typeof proposedText !== 'string') {
        throw new TypeError('buildHunks expects string inputs');
    }
    const ctxLines = Number.isSafeInteger(contextLines) && contextLines >= 0 ? contextLines : 2;
    const partLimit = Number.isSafeInteger(maxParts) && maxParts >= 2 ? maxParts : MAX_HUNK_PARTS;

    if (originalText === proposedText) {
        return {
            originalText,
            proposedText,
            identical: true,
            boundedFallback: false,
            segments: originalText ? [{ type: 'equal', text: originalText, lines: splitLines(originalText) }] : [],
            hunks: [],
        };
    }

    const oldLines = splitLines(originalText);
    const newLines = splitLines(proposedText);
    const minLen = Math.min(oldLines.length, newLines.length);
    let lead = 0;
    while (lead < minLen && oldLines[lead] === newLines[lead]) lead++;
    let trail = 0;
    while (trail < minLen - lead && oldLines[oldLines.length - 1 - trail] === newLines[newLines.length - 1 - trail]) trail++;
    const oldMidLen = oldLines.length - lead - trail;
    const newMidLen = newLines.length - lead - trail;
    const lcsExceeded = oldMidLen > MAX_LCS_LINES || newMidLen > MAX_LCS_LINES || (oldMidLen + 1) * (newMidLen + 1) > MAX_LCS_CELLS;

    const parts = diffText(originalText, proposedText);
    const partsExceeded = parts.length > partLimit;
    let boundedFallback = lcsExceeded || partsExceeded;

    let merged;
    if (partsExceeded) {
        merged = [];
        if (lead > 0) merged.push({ type: 'equal', text: oldLines.slice(0, lead).join('') });
        merged.push({
            type: 'change',
            orig: oldLines.slice(lead, oldLines.length - trail).join(''),
            prop: newLines.slice(lead, newLines.length - trail).join(''),
        });
        if (trail > 0) merged.push({ type: 'equal', text: oldLines.slice(oldLines.length - trail).join('') });
    } else {
        merged = alignPartsToLineSegments(parts);
        const maxHunks = Math.max(1, Math.floor(partLimit / 2));
        const changeCount = merged.filter(seg => seg.type === 'change').length;
        if (changeCount > maxHunks) {
            boundedFallback = true;
            merged = [];
            if (lead > 0) merged.push({ type: 'equal', text: oldLines.slice(0, lead).join('') });
            merged.push({
                type: 'change',
                orig: oldLines.slice(lead, oldLines.length - trail).join(''),
                prop: newLines.slice(lead, newLines.length - trail).join(''),
            });
            if (trail > 0) merged.push({ type: 'equal', text: oldLines.slice(oldLines.length - trail).join('') });
        }
    }

    const segments = [];
    const hunks = [];
    const segLines = merged.map(seg => (seg.type === 'equal' ? splitLines(seg.text) : null));

    for (let i = 0; i < merged.length; i++) {
        const seg = merged[i];
        if (seg.type === 'equal') {
            segments.push({ type: 'equal', text: seg.text, lines: segLines[i] });
        } else {
            const index = hunks.length;
            const id = `hunk-${index}`;
            const prevLines = i > 0 && merged[i - 1].type === 'equal' ? segLines[i - 1] : [];
            const nextLines = i + 1 < merged.length && merged[i + 1].type === 'equal' ? segLines[i + 1] : [];
            const hunk = {
                id,
                index,
                originalLines: splitLines(seg.orig),
                proposedLines: splitLines(seg.prop),
                originalText: seg.orig,
                proposedText: seg.prop,
                beforeContext: ctxLines > 0 ? prevLines.slice(-ctxLines) : [],
                afterContext: ctxLines > 0 ? nextLines.slice(0, ctxLines) : [],
                decision: 'accept',
            };
            hunks.push(hunk);
            segments.push({ type: 'hunk', hunkId: id, index });
        }
    }

    return {
        originalText,
        proposedText,
        identical: false,
        boundedFallback,
        segments,
        hunks,
    };
}

function readDecision(decisions, hunk) {
    let raw;
    if (decisions instanceof Map) raw = decisions.get(hunk.id);
    else if (decisions && typeof decisions === 'object' && Object.hasOwn(decisions, hunk.id)) raw = decisions[hunk.id];
    const value = raw ?? hunk.decision ?? 'accept';
    if (value !== 'accept' && value !== 'keep') {
        throw new RangeError(`Invalid hunk decision "${value}" for ${hunk.id}; expected "accept" or "keep"`);
    }
    return value;
}

/** Synthesize exact text from a buildHunks plan and per-hunk 'accept' | 'keep' decisions. */
export function composeHunks(plan, decisions) {
    if (!plan || !Array.isArray(plan.segments) || !Array.isArray(plan.hunks)) {
        throw new TypeError('composeHunks expects a plan created by buildHunks');
    }
    const out = [];
    for (const seg of plan.segments) {
        if (seg.type === 'equal') {
            out.push(seg.text);
        } else if (seg.type === 'hunk') {
            const hunk = plan.hunks[seg.index];
            const decision = readDecision(decisions, hunk);
            out.push(decision === 'keep' ? hunk.originalText : hunk.proposedText);
        }
    }
    return out.join('');
}

/** Verify currentText against baselineHash before applying hunk decisions; throws coded error on drift. */
export async function applyHunkDecisions({ currentText, baselineHash, plan, decisions }) {
    if (typeof currentText !== 'string') {
        throw new TypeError('applyHunkDecisions expects currentText string');
    }
    const currentHash = await sha256Hex(currentText);
    if (typeof baselineHash !== 'string' || currentHash !== baselineHash) {
        const error = new Error('当前正文已被修改，为防错位已阻止局部采纳，请重新核对候选稿。');
        error.code = 'hunk-baseline-mismatch';
        throw error;
    }
    let acceptedCount = 0;
    let keptCount = 0;
    for (const hunk of plan.hunks) {
        const decision = readDecision(decisions, hunk);
        if (decision === 'keep') keptCount++;
        else acceptedCount++;
    }
    const text = composeHunks(plan, decisions);
    return {
        text,
        acceptedCount,
        keptCount,
        totalCount: plan.hunks.length,
        changed: text !== currentText,
    };
}
