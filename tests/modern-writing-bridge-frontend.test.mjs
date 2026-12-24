import assert from 'node:assert/strict';
import { describe, test, afterEach } from 'node:test';

import {
    BRIDGE_BASE,
    buildBridgeWorkDraft,
    commitBridge,
    describeBridgeError,
    readBridgeReceipt,
    validateBridgeReceiptResponse,
} from '../public/modern/actions/writing-bridge.js';
import { createBridge } from '../public/modern/routes/writing-bridge.js';
import { createWritingRoute } from '../public/modern/routes/writing.js';

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_WINDOW = globalThis.window;

afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    if (ORIGINAL_WINDOW === undefined) {
        delete globalThis.window;
    } else {
        globalThis.window = ORIGINAL_WINDOW;
    }
});

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const prop of Object.values(value)) {
            deepFreeze(prop);
        }
    }
    return value;
}

function makeJsonResponse(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        async text() {
            return text;
        },
        async json() {
            return JSON.parse(text);
        },
    };
}

function makeDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeFakeFile(content = '{"schema":"hentai-park.tavern.handoff","schemaVersion":1}', name = 'bundle.hp-tavern.json') {
    const bytes = new TextEncoder().encode(content);
    return {
        name,
        size: bytes.byteLength,
        byteLength: bytes.byteLength,
    };
}

function makePreviewPayload(overrides = {}) {
    return {
        bundleKind: 'character-with-books',
        token: 'tok_preview_001',
        canCommit: true,
        character: {
            originalName: 'Astra V3 Card',
            spec: 'chara_card_v3',
            specVersion: '3.0',
            status: 'create',
            hasAvatar: true,
            avatarDimensions: { width: 48, height: 48 },
            finalFilename: 'Astra V3 Card.png',
        },
        books: [
            {
                bookKey: 'embedded:0',
                source: 'embedded',
                originalName: 'Orbital Codex',
                status: 'create',
                totalEntries: 2,
                keptEntries: 2,
                skippedEntries: 0,
            },
        ],
        blockedEntries: [],
        notices: [],
        decisions: { books: {} },
        options: {
            stripCharacterExtras: false,
            basicCharactersOnly: false,
            skipUnsupportedEntries: false,
            skipIncompatibleRegex: false,
        },
        recommendedWorkOptions: {
            useWritingTiming: true,
            useWritingWorldInfo: true,
            basicCharactersOnly: false,
        },
        ...overrides,
    };
}

const VALID_RECEIPT_ID = 'rcpt_0123456789abcdef01234567';

function makeReceiptPayload(overrides = {}) {
    return {
        schemaVersion: 1,
        receiptId: VALID_RECEIPT_ID,
        clientRequestId: 'br_default_001',
        importedCharacterId: 'Astra V3 Card.png',
        importedWorldbookIds: ['Orbital Codex'],
        reusedIds: { character: null, worldbooks: [] },
        createdIds: { character: 'Astra V3 Card.png', worldbooks: ['Orbital Codex'] },
        skippedIds: [],
        notices: [],
        recommendedWorkOptions: {
            useWritingTiming: true,
            useWritingWorldInfo: true,
            basicCharactersOnly: false,
        },
        ...overrides,
    };
}

function createHarness({ startDraft, onImported, refreshLibrary } = {}) {
    const panel = { innerHTML: '' };
    const details = { open: false };
    const toasts = [];
    const ctx = {
        state: { me: { handle: 'tester' }, characters: [], worldbooks: [] },
        showToast(title, body) {
            toasts.push({ title, body });
        },
        render() {},
        writing: {},
    };
    const view = { busy: '' };
    const find = selector => {
        if (selector === '[data-bridge="panel"]') return panel;
        if (selector === '[data-bridge="details"]') return details;
        return null;
    };
    const bridge = createBridge({
        ctx,
        find,
        view,
        startDraft,
        onImported,
        refreshLibrary: refreshLibrary ?? (async () => {}),
    });
    return { bridge, panel, details, toasts, ctx, view };
}

async function pickFile(bridge, file = makeFakeFile()) {
    const input = { files: [file], value: 'fake' };
    await bridge.handleFile(input);
}

// ============================================================================
// 1. buildBridgeWorkDraft & describeBridgeError (L0 Pure Unit Tests)
// ============================================================================

describe('buildBridgeWorkDraft', () => {
    test('handles null, undefined, and empty receipt safely', () => {
        const expected = {
            title: '',
            characterIds: [],
            worldbookIds: [],
            useWritingTiming: false,
            useWritingWorldInfo: false,
            basicCharactersOnly: false,
        };
        assert.deepEqual(buildBridgeWorkDraft(null), expected);
        assert.deepEqual(buildBridgeWorkDraft(undefined), expected);
        assert.deepEqual(buildBridgeWorkDraft({}), expected);
    });

    test('handles books-only receipt with no character', () => {
        const draft = buildBridgeWorkDraft({
            importedWorldbookIds: ['Book One', 'Book Two'],
            recommendedWorkOptions: {
                useWritingWorldInfo: true,
                useWritingTiming: false,
            },
        });
        assert.deepEqual(draft, {
            title: '',
            characterIds: [],
            worldbookIds: ['Book One', 'Book Two'],
            useWritingTiming: false,
            useWritingWorldInfo: true,
            basicCharactersOnly: false,
        });
    });

    test('deduplicates book IDs preserving insertion order and trimming whitespace', () => {
        const draft = buildBridgeWorkDraft({
            importedWorldbookIds: ['Alpha', ' Beta ', 'Alpha', '', 'Gamma', 'Beta'],
        });
        assert.deepEqual(draft.worldbookIds, ['Alpha', 'Beta', 'Gamma']);
    });

    test('filters skippedIds with character:/worldbook: prefixes and .png stem stripping', () => {
        const draft1 = buildBridgeWorkDraft({
            importedCharacterId: 'Astra V3 Card.png',
            importedWorldbookIds: ['Orbital Codex', 'External Star Atlas', 'Kept Book'],
            skippedIds: ['character:Astra V3 Card', 'worldbook:External Star Atlas'],
        });
        assert.deepEqual(draft1.characterIds, []);
        assert.deepEqual(draft1.worldbookIds, ['Orbital Codex', 'Kept Book']);

        const draft2 = buildBridgeWorkDraft({
            importedCharacterId: 'Lyra.PNG',
            importedWorldbookIds: ['Chronicle'],
            skippedIds: ['Lyra', 'Chronicle'],
        });
        assert.deepEqual(draft2.characterIds, []);
        assert.deepEqual(draft2.worldbookIds, []);

        const draft3 = buildBridgeWorkDraft({
            importedCharacterId: 'Nova',
            importedWorldbookIds: [],
            skippedIds: ['character:Nova.png'],
        });
        assert.deepEqual(draft3.characterIds, []);
    });

    test('preserves reusedIds when not skipped and excludes them if skipped', () => {
        const receipt = {
            importedCharacterId: 'Lyra.png',
            importedWorldbookIds: ['Reused Book', 'New Book'],
            reusedIds: {
                character: 'Lyra.png',
                worldbooks: ['Reused Book'],
            },
            skippedIds: [],
        };
        const kept = buildBridgeWorkDraft(receipt);
        assert.deepEqual(kept.characterIds, ['Lyra.png']);
        assert.deepEqual(kept.worldbookIds, ['Reused Book', 'New Book']);

        const skippedReused = buildBridgeWorkDraft({
            ...receipt,
            skippedIds: ['worldbook:Reused Book'],
        });
        assert.deepEqual(skippedReused.characterIds, ['Lyra.png']);
        assert.deepEqual(skippedReused.worldbookIds, ['New Book']);
    });

    test('explicit basicCharactersOnly: false overrides recommendedWorkOptions.basicCharactersOnly: true', () => {
        const receipt = {
            importedCharacterId: 'Astra.png',
            recommendedWorkOptions: {
                basicCharactersOnly: true,
                useWritingTiming: true,
                useWritingWorldInfo: true,
            },
        };
        assert.equal(buildBridgeWorkDraft(receipt).basicCharactersOnly, true);
        assert.equal(buildBridgeWorkDraft(receipt, { basicCharactersOnly: false }).basicCharactersOnly, false);
        assert.equal(
            buildBridgeWorkDraft(
                { recommendedWorkOptions: { basicCharactersOnly: false } },
                { basicCharactersOnly: true },
            ).basicCharactersOnly,
            true,
        );
    });

    test('maps useWritingTiming and useWritingWorldInfo flags accurately', () => {
        const draft = buildBridgeWorkDraft({
            recommendedWorkOptions: {
                useWritingTiming: true,
                useWritingWorldInfo: false,
            },
        });
        assert.equal(draft.useWritingTiming, true);
        assert.equal(draft.useWritingWorldInfo, false);
    });

    test('does not mutate deep-frozen input receipt', () => {
        const frozenReceipt = deepFreeze({
            importedCharacterId: 'Astra V3 Card.png',
            importedWorldbookIds: ['Orbital Codex', 'Orbital Codex', 'Star Atlas'],
            reusedIds: { character: 'Astra V3 Card.png', worldbooks: ['Orbital Codex'] },
            skippedIds: ['worldbook:Star Atlas'],
            recommendedWorkOptions: {
                useWritingTiming: true,
                useWritingWorldInfo: true,
                basicCharactersOnly: true,
            },
        });

        const draft = buildBridgeWorkDraft(frozenReceipt, { basicCharactersOnly: false });
        assert.deepEqual(draft, {
            title: '',
            characterIds: ['Astra V3 Card.png'],
            worldbookIds: ['Orbital Codex'],
            useWritingTiming: true,
            useWritingWorldInfo: true,
            basicCharactersOnly: false,
        });
        // Mutating returned arrays must not affect frozen input
        draft.characterIds.push('Mutated.png');
        draft.worldbookIds.push('Mutated Book');
        assert.deepEqual(frozenReceipt.importedWorldbookIds, ['Orbital Codex', 'Orbital Codex', 'Star Atlas']);
    });
});

describe('describeBridgeError', () => {
    test('status 404 reports unconfirmed receipt without claiming uncommitted', () => {
        const msg = describeBridgeError({ status: 404, message: 'Receipt not found' });
        assert.match(msg, /尚未确认|未确认/);
        assert.doesNotMatch(msg, /说明此前未写入|此前写入尚未完成|未写入酒馆库/);
    });

    test('status 408 and uncertainCommit instruct user to check receipt without re-submitting', () => {
        const msg408 = describeBridgeError({ status: 408, uncertainCommit: true, message: 'Request Timeout' });
        assert.match(msg408, /408|超时/);
        assert.match(msg408, /检查导入结果/);
        assert.match(msg408, /不要.*重复提交/);

        const msgUncertain = describeBridgeError({ uncertainCommit: true, status: 200, code: 'invalid-response-body', message: 'Bad body' });
        assert.match(msgUncertain, /检查导入结果/);
        assert.match(msgUncertain, /不要.*重复提交/);
    });
});

// ============================================================================
// 2. createBridge M4: Receipt Preservation on Cancelled / Missing startDraft
// ============================================================================

describe('createBridge M4: receipt preservation', () => {
    test('preserves receipt when startDraft is missing/undefined', async () => {
        let commitCount = 0;
        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-1' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                commitCount += 1;
                return makeJsonResponse(200, makeReceiptPayload({
                    clientRequestId: JSON.parse(init.body).clientRequestId,
                }));
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        const { bridge, panel } = createHarness({ startDraft: undefined });
        await pickFile(bridge);
        await bridge.handleAction('confirm');

        assert.equal(commitCount, 1);
        assert.match(panel.innerHTML, /data-bridge-action="create-work"/);

        await bridge.handleAction('create-work');
        // Receipt & button must remain intact when startDraft is missing
        assert.match(panel.innerHTML, /writing-bridge-receipt/);
        assert.match(panel.innerHTML, /data-bridge-action="create-work"/);
        assert.equal(commitCount, 1);
    });

    test('preserves receipt on cancelled startDraft, then switches once on confirm without re-committing', async () => {
        let commitCount = 0;
        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-2' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                commitCount += 1;
                return makeJsonResponse(200, makeReceiptPayload({
                    clientRequestId: JSON.parse(init.body).clientRequestId,
                }));
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        let confirmNext = false;
        const switchedDrafts = [];
        let harness;
        harness = createHarness({
            startDraft(draft) {
                if (!confirmNext) return false;
                switchedDrafts.push(draft);
                harness.bridge.reset();
                return true;
            },
        });

        await pickFile(harness.bridge);
        await harness.bridge.handleAction('confirm');
        assert.equal(commitCount, 1);
        assert.match(harness.panel.innerHTML, /data-bridge-action="create-work"/);

        // First click: user cancels confirm dialog -> startDraft returns false without reset
        await harness.bridge.handleAction('create-work');
        assert.equal(switchedDrafts.length, 0);
        assert.equal(commitCount, 1);
        assert.match(harness.panel.innerHTML, /writing-bridge-receipt/);
        assert.match(harness.panel.innerHTML, /data-bridge-action="create-work"/);

        // Second click: user confirms -> switches cleanly ONCE, commit count stays 1
        confirmNext = true;
        await harness.bridge.handleAction('create-work');
        assert.equal(switchedDrafts.length, 1);
        assert.deepEqual(switchedDrafts[0].characterIds, ['Astra V3 Card.png']);
        assert.deepEqual(switchedDrafts[0].worldbookIds, ['Orbital Codex']);
        assert.equal(commitCount, 1);
        assert.equal(harness.panel.innerHTML, '');
    });
});

// ============================================================================
// 3. createBridge M6: Network-Drop, 404 Unconfirmed Recovery, and Race Guards
// ============================================================================

describe('createBridge M6: network-drop 404 unconfirmed recovery & race guards', () => {
    for (const failureKind of ['network', 'timeout', 'http503']) {
        test(`commit ${failureKind} failure keeps clientRequestId, 404 recover stays unconfirmed, then 200 recover succeeds with exact same ID`, async () => {
            const commitRequestIds = [];
            const recoverRequestIds = [];
            let recoverCalls = 0;

            globalThis.fetch = async (url, init = {}) => {
                if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-3' });
                if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
                if (url === `${BRIDGE_BASE}/commit`) {
                    const parsed = JSON.parse(init.body);
                    commitRequestIds.push(parsed.clientRequestId);
                    if (failureKind === 'network') {
                        throw new TypeError('Failed to fetch');
                    }
                    if (failureKind === 'timeout') {
                        const err = new Error('The operation timed out');
                        err.name = 'TimeoutError';
                        throw err;
                    }
                    return makeJsonResponse(503, { error: { code: 'service-unavailable', message: 'Upstream temporarily unavailable' } });
                }
                if (url.startsWith(`${BRIDGE_BASE}/receipt/`)) {
                    const reqId = decodeURIComponent(url.slice(`${BRIDGE_BASE}/receipt/`.length));
                    recoverRequestIds.push(reqId);
                    recoverCalls += 1;
                    if (recoverCalls === 1) {
                        return makeJsonResponse(404, { error: { code: 'receipt-not-found', message: 'Receipt not found' } });
                    }
                    return makeJsonResponse(200, makeReceiptPayload({ clientRequestId: reqId }));
                }
                throw new Error(`Unexpected URL: ${url}`);
            };

            const { bridge, panel } = createHarness();
            await pickFile(bridge);
            await bridge.handleAction('confirm');

            assert.equal(commitRequestIds.length, 1);
            const originalReqId = commitRequestIds[0];
            assert.ok(originalReqId.startsWith('br_'));
            assert.match(panel.innerHTML, /data-bridge-action="recover"/);

            // First recover returns 404 -> MUST keep same clientRequestId, keep recover button, show "未确认"
            await bridge.handleAction('recover');
            assert.deepEqual(recoverRequestIds, [originalReqId]);
            assert.equal(commitRequestIds.length, 1, '404 recover must not trigger a new commit');
            assert.match(panel.innerHTML, /data-bridge-action="recover"/, 'recover button must remain available after 404');
            assert.match(panel.innerHTML, /尚未确认|未确认/);
            assert.doesNotMatch(panel.innerHTML, /说明此前未写入|未写入酒馆库/);

            // Second recover returns 200 -> queries EXACT same clientRequestId and shows receipt!
            await bridge.handleAction('recover');
            assert.deepEqual(recoverRequestIds, [originalReqId, originalReqId]);
            assert.equal(commitRequestIds.length, 1);
            assert.match(panel.innerHTML, /writing-bridge-receipt/);
            assert.match(panel.innerHTML, /Astra V3 Card\.png/);
        });
    }

    test('runRecover handles 403, 409, and 429 safely without duplicate commit', async () => {
        for (const status of [403, 409, 429]) {
            let commitCount = 0;
            let recoverCount = 0;
            globalThis.fetch = async url => {
                if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-4' });
                if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
                if (url === `${BRIDGE_BASE}/commit`) {
                    commitCount += 1;
                    throw new TypeError('network down');
                }
                if (url.startsWith(`${BRIDGE_BASE}/receipt/`)) {
                    recoverCount += 1;
                    return makeJsonResponse(status, { error: { code: `err-${status}`, message: `HTTP ${status}` } });
                }
                throw new Error(`Unexpected URL: ${url}`);
            };

            const { bridge, panel } = createHarness();
            await pickFile(bridge);
            await bridge.handleAction('confirm');
            await bridge.handleAction('recover');

            assert.equal(commitCount, 1);
            assert.equal(recoverCount, 1);
            assert.match(panel.innerHTML, /data-bridge="error"/);
            assert.match(panel.innerHTML, /data-bridge-action="recover"/);
        }
    });

    test('double-click while busy is ignored (only 1 commit request sent)', async () => {
        let commitCount = 0;
        let commitClientRequestId = '';
        const commitDeferred = makeDeferred();

        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-5' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                commitCount += 1;
                commitClientRequestId = JSON.parse(init.body).clientRequestId;
                return commitDeferred.promise;
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        const { bridge, panel } = createHarness();
        await pickFile(bridge);

        const firstClick = bridge.handleAction('confirm');
        const secondClick = bridge.handleAction('confirm');
        assert.equal(bridge.pending, true);
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(commitCount, 1);

        commitDeferred.resolve(makeJsonResponse(200, makeReceiptPayload({ clientRequestId: commitClientRequestId })));
        await Promise.all([firstClick, secondClick]);

        assert.equal(commitCount, 1);
        assert.equal(bridge.pending, false);
        assert.match(panel.innerHTML, /writing-bridge-receipt/);
    });

    test('late commit response and late refreshLibrary after reset() are ignored and never overwrite UI', async () => {
        const commitDeferred = makeDeferred();
        const refreshDeferred = makeDeferred();
        let importedCalls = 0;

        let commitClientRequestId = '';
        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-6' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                commitClientRequestId = JSON.parse(init.body).clientRequestId;
                return commitDeferred.promise;
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        // Case A: reset() while commit is in flight
        const h1 = createHarness({
            onImported() { importedCalls += 1; },
        });
        await pickFile(h1.bridge);
        const p1 = h1.bridge.handleAction('confirm');
        h1.bridge.reset();
        assert.equal(h1.panel.innerHTML, '');
        commitDeferred.resolve(makeJsonResponse(200, makeReceiptPayload({ clientRequestId: commitClientRequestId })));
        await p1;
        assert.equal(h1.panel.innerHTML, '');
        assert.equal(importedCalls, 0);

        // Case B: reset() while refreshLibrary() is in flight inside finishWithReceipt
        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-7' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                return makeJsonResponse(200, makeReceiptPayload({
                    clientRequestId: JSON.parse(init.body).clientRequestId,
                }));
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        const h2 = createHarness({
            onImported() { importedCalls += 1; },
            refreshLibrary: () => refreshDeferred.promise,
        });
        await pickFile(h2.bridge);
        const p2 = h2.bridge.handleAction('confirm');
        // Wait a microtask so commit resolves and enters refreshLibrary()
        await Promise.resolve();
        await Promise.resolve();
        h2.bridge.reset();
        assert.equal(h2.panel.innerHTML, '');
        refreshDeferred.resolve();
        await p2;
        assert.equal(h2.panel.innerHTML, '');
        assert.equal(importedCalls, 0);
    });

    test('refreshLibrary failure during finishWithReceipt still displays committed receipt with non-fatal notice', async () => {
        let importedReceipt = null;
        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-8' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                return makeJsonResponse(200, makeReceiptPayload({
                    clientRequestId: JSON.parse(init.body).clientRequestId,
                }));
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        const { bridge, panel, toasts } = createHarness({
            onImported(receipt) { importedReceipt = receipt; },
            refreshLibrary: async () => {
                throw new Error('Library refresh boom');
            },
        });

        await pickFile(bridge);
        await bridge.handleAction('confirm');

        assert.equal(bridge.pending, false);
        assert.ok(importedReceipt, 'onImported should still receive receipt');
        assert.match(panel.innerHTML, /writing-bridge-receipt/);
        assert.match(panel.innerHTML, /Astra V3 Card\.png/);
        assert.match(panel.innerHTML, /data-bridge-action="create-work"/);
        assert.match(panel.innerHTML, /刷新素材列表失败/);
        assert.equal(toasts.length, 1);
        assert.equal(toasts[0].title, '素材已导入');
    });

    test('B6: response.text() rejecting with TypeError on HTTP 200 is treated as uncertain commit and recovers with exact same clientRequestId', async () => {
        const commitRequestIds = [];
        const recoverRequestIds = [];

        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-b6-1' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                commitRequestIds.push(JSON.parse(init.body).clientRequestId);
                return {
                    ok: true,
                    status: 200,
                    async text() {
                        throw new TypeError('network stream aborted mid-body');
                    },
                };
            }
            if (url.startsWith(`${BRIDGE_BASE}/receipt/`)) {
                const reqId = decodeURIComponent(url.slice(`${BRIDGE_BASE}/receipt/`.length));
                recoverRequestIds.push(reqId);
                return makeJsonResponse(200, makeReceiptPayload({ clientRequestId: reqId }));
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        const { bridge, panel } = createHarness();
        await pickFile(bridge);
        await bridge.handleAction('confirm');

        assert.equal(commitRequestIds.length, 1);
        assert.match(panel.innerHTML, /data-bridge-action="recover"/);
        assert.match(panel.innerHTML, /检查导入结果/);

        await bridge.handleAction('recover');
        assert.deepEqual(recoverRequestIds, [commitRequestIds[0]]);
        assert.equal(commitRequestIds.length, 1);
        assert.match(panel.innerHTML, /writing-bridge-receipt/);
        assert.match(panel.innerHTML, /Astra V3 Card\.png/);
    });

    for (const [label, rawBody] of [
        ['truncated JSON', '{"receiptId":"rcpt_001","importedCharacterId":'],
        ['empty 200 body', ''],
        ['non-object JSON array', '["not-an-object"]'],
    ]) {
        test(`B6: HTTP 200 with ${label} is treated as uncertain commit, exposes recover button, and recovers with exact same clientRequestId`, async () => {
            const commitRequestIds = [];
            const recoverRequestIds = [];

            globalThis.fetch = async (url, init = {}) => {
                if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-b6-2' });
                if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
                if (url === `${BRIDGE_BASE}/commit`) {
                    commitRequestIds.push(JSON.parse(init.body).clientRequestId);
                    return makeJsonResponse(200, rawBody);
                }
                if (url.startsWith(`${BRIDGE_BASE}/receipt/`)) {
                    const reqId = decodeURIComponent(url.slice(`${BRIDGE_BASE}/receipt/`.length));
                    recoverRequestIds.push(reqId);
                    return makeJsonResponse(200, makeReceiptPayload({ clientRequestId: reqId }));
                }
                throw new Error(`Unexpected URL: ${url}`);
            };

            const { bridge, panel } = createHarness();
            await pickFile(bridge);
            await bridge.handleAction('confirm');

            assert.equal(commitRequestIds.length, 1);
            assert.match(panel.innerHTML, /data-bridge-action="recover"/);
            assert.match(panel.innerHTML, /检查导入结果/);

            await bridge.handleAction('recover');
            assert.deepEqual(recoverRequestIds, [commitRequestIds[0]]);
            assert.equal(commitRequestIds.length, 1);
            assert.match(panel.innerHTML, /writing-bridge-receipt/);
        });
    }

    test('B6: HTTP 408 Request Timeout is treated as uncertain commit, retains clientRequestId, and recovers cleanly', async () => {
        const commitRequestIds = [];
        const recoverRequestIds = [];

        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-b6-408' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                commitRequestIds.push(JSON.parse(init.body).clientRequestId);
                return makeJsonResponse(408, { error: { code: 'request-timeout', message: 'Request Timeout' } });
            }
            if (url.startsWith(`${BRIDGE_BASE}/receipt/`)) {
                const reqId = decodeURIComponent(url.slice(`${BRIDGE_BASE}/receipt/`.length));
                recoverRequestIds.push(reqId);
                return makeJsonResponse(200, makeReceiptPayload({ clientRequestId: reqId }));
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        const { bridge, panel } = createHarness();
        await pickFile(bridge);
        await bridge.handleAction('confirm');

        assert.equal(commitRequestIds.length, 1);
        assert.match(panel.innerHTML, /data-bridge-action="recover"/);
        assert.match(panel.innerHTML, /408|超时/);

        await bridge.handleAction('recover');
        assert.deepEqual(recoverRequestIds, [commitRequestIds[0]]);
        assert.equal(commitRequestIds.length, 1);
        assert.match(panel.innerHTML, /writing-bridge-receipt/);
    });

    test('Non-blocking #4: reset() during default extractLibrary() prevents stale library fetch from mutating ctx.state or re-rendering', async () => {
        const extractDeferred = makeDeferred();
        let renderCalls = 0;

        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-nb4' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                return makeJsonResponse(200, makeReceiptPayload({
                    clientRequestId: JSON.parse(init.body).clientRequestId,
                }));
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        const panel = { innerHTML: '' };
        const details = { open: false };
        const ctx = {
            state: { me: { handle: 'tester' }, characters: ['existing-char'], worldbooks: ['existing-book'] },
            showToast() {},
            render() { renderCalls += 1; },
            writing: {
                extractLibrary: () => extractDeferred.promise,
            },
        };
        const bridge = createBridge({
            ctx,
            find: sel => (sel === '[data-bridge="panel"]' ? panel : sel === '[data-bridge="details"]' ? details : null),
            view: { busy: '' },
        });

        await pickFile(bridge);
        const commitPromise = bridge.handleAction('confirm');
        await Promise.resolve();
        await Promise.resolve();

        // Reset while extractLibrary() is in flight
        bridge.reset();
        extractDeferred.resolve({
            characters: ['stale-char'],
            worldbooks: ['stale-book'],
        });
        await commitPromise;

        assert.deepEqual(ctx.state.characters, ['existing-char']);
        assert.deepEqual(ctx.state.worldbooks, ['existing-book']);
        assert.equal(renderCalls, 0);
        assert.equal(panel.innerHTML, '');
    });
});

// ============================================================================
// 4. B7: Block receipt-to-draft transition when view.busy is active on work list
// ============================================================================

describe('B7: writing route blocks startDraftFromBridge while view.busy is active and guards workspace transitions', () => {
    function createMockElement(tag = 'div') {
        const attrs = new Map();
        const children = new Map();
        const classSet = new Set();
        const el = {
            tagName: tag.toUpperCase(),
            className: '',
            dataset: {},
            value: '',
            textContent: '',
            innerHTML: '',
            hidden: false,
            disabled: false,
            checked: false,
            open: false,
            isConnected: false,
            parentNode: null,
            style: { setProperty() {} },
            classList: {
                toggle(name, force) {
                    if (force === undefined) {
                        if (classSet.has(name)) classSet.delete(name);
                        else classSet.add(name);
                    } else if (force) {
                        classSet.add(name);
                    } else {
                        classSet.delete(name);
                    }
                },
                add(name) { classSet.add(name); },
                remove(name) { classSet.delete(name); },
                contains(name) { return classSet.has(name); },
            },
            get firstChild() {
                return el.innerHTML ? {} : null;
            },
            setAttribute(name, value) { attrs.set(name, String(value)); },
            getAttribute(name) { return attrs.get(name) ?? null; },
            hasAttribute(name) { return attrs.has(name); },
            removeAttribute(name) { attrs.delete(name); },
            addEventListener() {},
            removeEventListener() {},
            focus() {},
            scrollIntoView() {},
            closest() { return null; },
            contains() { return true; },
            replaceChildren(child) {
                child.parentNode = el;
            },
            querySelector(selector) {
                if (!children.has(selector)) {
                    children.set(selector, createMockElement());
                }
                return children.get(selector);
            },
            querySelectorAll() {
                return [];
            },
        };
        return el;
    }

    test('blocks create-work when view.busy is active on work list (no open draft), preserving receipt, then succeeds once when busy clears', async () => {
        globalThis.window = {
            addEventListener() {},
            removeEventListener() {},
            confirm: () => true,
            matchMedia: () => ({ matches: false }),
        };

        let commitCount = 0;
        const openDeferred = makeDeferred();

        globalThis.fetch = async (url, init = {}) => {
            if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-b7' });
            if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
            if (url === `${BRIDGE_BASE}/commit`) {
                commitCount += 1;
                return makeJsonResponse(200, makeReceiptPayload({
                    clientRequestId: JSON.parse(init.body).clientRequestId,
                }));
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        const rootDoc = {
            activeElement: null,
            createElement: tag => createMockElement(tag),
        };
        const content = createMockElement('main');
        content.ownerDocument = rootDoc;

        const toasts = [];
        const ctx = {
            state: {
                loaded: true,
                route: 'writing',
                me: { handle: 'tester' },
                characters: [],
                worldbooks: [],
                settings: {},
                settingsBundle: {},
            },
            pageHead: () => '',
            getProviderInfo: () => ({}),
            showToast(title, body) {
                toasts.push({ title, body });
            },
            render() {},
            writing: {
                works: async () => [{ id: 'w-1', title: '已有作品', kind: 'original', sceneCount: 1 }],
                open: () => openDeferred.promise,
                connections: async () => [],
                extractLibrary: async () => ({ characters: ['Astra V3 Card.png'], worldbooks: ['Orbital Codex'] }),
            },
        };

        const route = createWritingRoute(ctx);
        route.render(content, '');
        await Promise.resolve();
        await Promise.resolve();

        // Find the mounted workspace root via content.replaceChildren spy
        // We capture root by intercepting replaceChildren
        let workspaceRoot = null;
        const content2 = createMockElement('main');
        content2.ownerDocument = rootDoc;
        content2.replaceChildren = node => {
            workspaceRoot = node;
            node.parentNode = content2;
        };
        route.render(content2, '');
        assert.ok(workspaceRoot);

        // Import & commit bridge bundle on the work list screen (view.draft is null)
        await route.handleChange({
            target: {
                dataset: { bridgeFile: '' },
                files: [makeFakeFile()],
                value: 'fake',
            },
        });
        await route.handleClick({
            target: {
                closest: () => ({
                    dataset: { bridgeAction: 'confirm' },
                    hasAttribute: () => false,
                }),
            },
        });

        assert.equal(commitCount, 1);
        const bridgePanel = workspaceRoot.querySelector('[data-bridge="panel"]');
        assert.match(bridgePanel.innerHTML, /writing-bridge-receipt/);
        assert.match(bridgePanel.innerHTML, /data-bridge-action="create-work"/);

        // Start opening a work on the work list -> view.busy === 'open', view.draft is STILL null!
        const openClick = route.handleClick({
            target: {
                closest: () => ({
                    dataset: { writingOpen: 'w-1' },
                    hasAttribute: () => false,
                }),
            },
        });

        // While view.busy is active, click「用导入素材新建作品」-> MUST be rejected, keeping receipt intact!
        await route.handleClick({
            target: {
                closest: () => ({
                    dataset: { bridgeAction: 'create-work' },
                    hasAttribute: () => false,
                }),
            },
        });

        assert.ok(toasts.some(t => t.title === '请稍候' && /当前作品操作正在进行/.test(t.body)));
        assert.match(bridgePanel.innerHTML, /writing-bridge-receipt/);
        assert.match(bridgePanel.innerHTML, /data-bridge-action="create-work"/);
        assert.equal(commitCount, 1);

        // Let open fail so we stay on work list and view.busy clears cleanly
        openDeferred.reject(new Error('open cancelled'));
        await openClick;

        // Now view.busy is clear -> clicking「用导入素材新建作品」succeeds cleanly ONCE without re-committing!
        await route.handleClick({
            target: {
                closest: () => ({
                    dataset: { bridgeAction: 'create-work' },
                    hasAttribute: () => false,
                }),
            },
        });

        assert.equal(commitCount, 1);
        // showWork() resets bridge panel and switches page to New Work form
        assert.equal(bridgePanel.innerHTML, '');
        const page = workspaceRoot.querySelector('[data-writing-page]');
        assert.match(page.innerHTML, /data-writing-action="create"/);
    });
});

// ============================================================================
// 5. RB2: Strict Receipt Validation Shared by commitBridge() & readBridgeReceipt()
// ============================================================================

describe('RB2: strict receipt response validation', () => {
    const INVALID_RECEIPT_CASES = [
        ['empty object', () => ({})],
        ['error object on HTTP 200', () => ({ error: { code: 'upstream-error' } })],
        ['valid receipt with error property', reqId => ({ ...makeReceiptPayload({ clientRequestId: reqId }), error: null })],
        ['mismatched clientRequestId', () => makeReceiptPayload({ clientRequestId: 'another-request' })],
        ['clientRequestId with surrounding whitespace', reqId => makeReceiptPayload({ clientRequestId: ` ${reqId} ` })],
        ['wrong schemaVersion', reqId => makeReceiptPayload({ clientRequestId: reqId, schemaVersion: 2 })],
        ['invalid receiptId (missing rcpt_ prefix)', reqId => makeReceiptPayload({ clientRequestId: reqId, receiptId: 'bad_id' })],
        ['invalid receiptId (empty)', reqId => makeReceiptPayload({ clientRequestId: reqId, receiptId: '' })],
        ['invalid receiptId (rcpt_x too short / non-hex)', reqId => makeReceiptPayload({ clientRequestId: reqId, receiptId: 'rcpt_x' })],
        ['invalid receiptId (surrounding whitespace)', reqId => makeReceiptPayload({ clientRequestId: reqId, receiptId: ` rcpt_${'a'.repeat(24)} ` })],
        ['invalid receiptId (uppercase hex)', reqId => makeReceiptPayload({ clientRequestId: reqId, receiptId: `rcpt_${'A'.repeat(24)}` })],
        ['invalid importedCharacterId type', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: 42 })],
        ['invalid importedCharacterId (empty string)', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: '' })],
        ['invalid importedCharacterId (surrounding whitespace)', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: ' Astra.png ' })],
        ['invalid importedCharacterId (path traversal ..)', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: '../invalid.png' })],
        ['invalid importedCharacterId (forward slash)', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: 'sub/char.png' })],
        ['invalid importedCharacterId (backslash)', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: 'sub\\char.png' })],
        ['invalid importedCharacterId (control char / NUL)', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: 'bad\0char.png' })],
        ['invalid importedCharacterId (>255 chars)', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: `${'a'.repeat(252)}.png` })],
        ['importedWorldbookIds not an array', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: 'not-an-array' })],
        ['importedWorldbookIds non-string element', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: ['Book', 123] })],
        ['importedWorldbookIds empty string element', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: [''] })],
        ['importedWorldbookIds path traversal element', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: ['../escape'] })],
        ['importedWorldbookIds control char element', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: ['Book\u0007'] })],
        ['importedWorldbookIds exceeds 32-book cap', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: Array.from({ length: 33 }, (_, i) => `Book ${i}`) })],
        ['reusedIds is null', reqId => makeReceiptPayload({ clientRequestId: reqId, reusedIds: null })],
        ['reusedIds.character empty string', reqId => makeReceiptPayload({ clientRequestId: reqId, reusedIds: { character: '', worldbooks: [] } })],
        ['reusedIds.character path traversal', reqId => makeReceiptPayload({ clientRequestId: reqId, reusedIds: { character: '../escape.png', worldbooks: [] } })],
        ['reusedIds.worldbooks not string array', reqId => makeReceiptPayload({ clientRequestId: reqId, reusedIds: { character: null, worldbooks: [1] } })],
        ['reusedIds.worldbooks slash element', reqId => makeReceiptPayload({ clientRequestId: reqId, reusedIds: { character: null, worldbooks: ['a/b'] } })],
        ['createdIds is null', reqId => makeReceiptPayload({ clientRequestId: reqId, createdIds: null })],
        ['createdIds.character invalid type', reqId => makeReceiptPayload({ clientRequestId: reqId, createdIds: { character: {}, worldbooks: [] } })],
        ['createdIds.worldbooks path traversal', reqId => makeReceiptPayload({ clientRequestId: reqId, createdIds: { character: null, worldbooks: ['../invalid'] } })],
        ['createdIds.worldbooks exceeds 32-book cap', reqId => makeReceiptPayload({ clientRequestId: reqId, createdIds: { character: null, worldbooks: Array.from({ length: 33 }, (_, i) => `Book ${i}`) } })],
        ['skippedIds not an array', reqId => makeReceiptPayload({ clientRequestId: reqId, skippedIds: 'bad' })],
        ['skippedIds empty string element', reqId => makeReceiptPayload({ clientRequestId: reqId, skippedIds: [''] })],
        ['skippedIds path traversal element', reqId => makeReceiptPayload({ clientRequestId: reqId, skippedIds: ['../escape'] })],
        ['skippedIds exceeds 33-item cap', reqId => makeReceiptPayload({ clientRequestId: reqId, skippedIds: Array.from({ length: 34 }, (_, i) => `worldbook:Book ${i}`) })],
        ['recommendedWorkOptions empty object (missing required booleans)', reqId => makeReceiptPayload({ clientRequestId: reqId, recommendedWorkOptions: {} })],
        ['recommendedWorkOptions missing basicCharactersOnly', reqId => makeReceiptPayload({ clientRequestId: reqId, recommendedWorkOptions: { useWritingTiming: true, useWritingWorldInfo: true } })],
        ['recommendedWorkOptions flag non-boolean', reqId => makeReceiptPayload({ clientRequestId: reqId, recommendedWorkOptions: { useWritingTiming: 'yes', useWritingWorldInfo: true, basicCharactersOnly: false } })],
        ['recommendedWorkOptions is null', reqId => makeReceiptPayload({ clientRequestId: reqId, recommendedWorkOptions: null })],
        ['notices contains non-string', reqId => makeReceiptPayload({ clientRequestId: reqId, notices: [123] })],
        ['notices contains empty string', reqId => makeReceiptPayload({ clientRequestId: reqId, notices: [''] })],
        ['notices contains >512 char string', reqId => makeReceiptPayload({ clientRequestId: reqId, notices: ['x'.repeat(513)] })],
        ['notices contains control char', reqId => makeReceiptPayload({ clientRequestId: reqId, notices: ['notice\0bad'] })],
        ['notices exceeds 64-item cap', reqId => makeReceiptPayload({ clientRequestId: reqId, notices: Array.from({ length: 65 }, (_, i) => `Notice ${i}`) })],
        ['importedCharacterId exceeds 255-char cap (256 chars)', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: 'c'.repeat(256) })],
        ['importedWorldbookIds contains 256-char id', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: ['w'.repeat(256)] })],
        ['skippedIds contains 256-char id', reqId => makeReceiptPayload({ clientRequestId: reqId, skippedIds: [`worldbook:${'s'.repeat(246)}`] })],
        ['importedCharacterId has leading space', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: ' Astra.png' })],
        ['importedCharacterId has trailing space', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: 'Astra.png ' })],
        ['importedWorldbookIds has leading space', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: [' Astra'] })],
        ['importedWorldbookIds has trailing space', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: ['Astra '] })],
        ['unknown top-level key on receipt', reqId => ({ ...makeReceiptPayload({ clientRequestId: reqId }), unexpectedTopLevel: true })],
        ['unknown nested key on reusedIds', reqId => makeReceiptPayload({ clientRequestId: reqId, reusedIds: { character: null, worldbooks: [], extra: 1 } })],
        ['unknown nested key on createdIds', reqId => makeReceiptPayload({ clientRequestId: reqId, createdIds: { character: null, worldbooks: [], extra: 1 } })],
        ['unknown nested key on recommendedWorkOptions', reqId => makeReceiptPayload({ clientRequestId: reqId, recommendedWorkOptions: { useWritingTiming: true, useWritingWorldInfo: false, basicCharactersOnly: false, extra: true } })],
    ];

    test('validateBridgeReceiptResponse accepts valid receipts matching exact backend schema', () => {
        const reqId = 'br_valid_req_001';
        const validFull = makeReceiptPayload({
            receiptId: 'rcpt_abcdef0123456789abcdef01',
            clientRequestId: reqId,
        });
        assert.equal(validateBridgeReceiptResponse(validFull, reqId), validFull);

        const maxLenId = 'x'.repeat(255);
        const validMaxBoundary = makeReceiptPayload({
            receiptId: 'rcpt_0123456789abcdef01234567',
            clientRequestId: reqId,
            importedCharacterId: maxLenId,
            importedWorldbookIds: [maxLenId],
            reusedIds: { character: null, worldbooks: [maxLenId] },
            createdIds: { character: maxLenId, worldbooks: [] },
            skippedIds: [`worldbook:${'s'.repeat(245)}`],
        });
        assert.equal(validateBridgeReceiptResponse(validMaxBoundary, reqId), validMaxBoundary);

        const validBooksOnly = makeReceiptPayload({
            receiptId: `rcpt_${'f'.repeat(24)}`,
            clientRequestId: reqId,
            importedCharacterId: null,
            reusedIds: { character: null, worldbooks: ['Orbital Codex'] },
            createdIds: { character: null, worldbooks: [] },
            skippedIds: ['character:Astra V3 Card'],
            recommendedWorkOptions: {
                useWritingTiming: false,
                useWritingWorldInfo: true,
                basicCharactersOnly: false,
            },
            notices: ['已跳过世界书《External Star Atlas》，不会绑定本地同名世界书。'],
        });
        assert.equal(validateBridgeReceiptResponse(validBooksOnly, reqId), validBooksOnly);
    });

    for (const [label, buildInvalid] of INVALID_RECEIPT_CASES) {
        test(`commitBridge() and readBridgeReceipt() reject HTTP 200 with ${label} as uncertainCommit`, async () => {
            const reqId = 'br_direct_rb2_001';
            const badPayload = buildInvalid(reqId);

            globalThis.fetch = async url => {
                if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-rb2-direct' });
                if (url === `${BRIDGE_BASE}/commit`) return makeJsonResponse(200, badPayload);
                if (url === `${BRIDGE_BASE}/receipt/${encodeURIComponent(reqId)}`) return makeJsonResponse(200, badPayload);
                throw new Error(`Unexpected URL: ${url}`);
            };

            await assert.rejects(
                () => commitBridge({ token: 'tok_rb2', clientRequestId: reqId }),
                err => err.status === 200
                    && err.code === 'invalid-receipt-response'
                    && err.uncertainCommit === true
                    && /检查导入结果/.test(err.message),
            );

            await assert.rejects(
                () => readBridgeReceipt(reqId),
                err => err.status === 200
                    && err.code === 'invalid-receipt-response'
                    && err.uncertainCommit === true
                    && /检查导入结果/.test(err.message),
            );
        });
    }

    const E2E_INVALID_CASES = [
        ['empty object {}', () => ({})],
        ['error object on HTTP 200', () => ({ error: { code: 'upstream-error' } })],
        ['mismatched clientRequestId', () => makeReceiptPayload({ clientRequestId: 'another-request' })],
        ['receiptId: "rcpt_x"', reqId => makeReceiptPayload({ clientRequestId: reqId, receiptId: 'rcpt_x' })],
        ['receiptId with surrounding whitespace', reqId => makeReceiptPayload({ clientRequestId: reqId, receiptId: ` rcpt_${'a'.repeat(24)} ` })],
        ['importedCharacterId: ""', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: '' })],
        ['importedCharacterId: "../invalid.png"', reqId => makeReceiptPayload({ clientRequestId: reqId, importedCharacterId: '../invalid.png' })],
        ['importedWorldbookIds: "not-an-array"', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: 'not-an-array' })],
        ['importedWorldbookIds: [""]', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: [''] })],
        ['importedWorldbookIds: ["../escape"]', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: ['../escape'] })],
        ['importedWorldbookIds exceeding 32-book cap', reqId => makeReceiptPayload({ clientRequestId: reqId, importedWorldbookIds: Array.from({ length: 33 }, (_, i) => `Book ${i}`) })],
        ['createdIds.worldbooks: ["../invalid"]', reqId => makeReceiptPayload({ clientRequestId: reqId, createdIds: { character: null, worldbooks: ['../invalid'] } })],
        ['reusedIds: null', reqId => makeReceiptPayload({ clientRequestId: reqId, reusedIds: null })],
        ['reusedIds.character: ""', reqId => makeReceiptPayload({ clientRequestId: reqId, reusedIds: { character: '', worldbooks: [] } })],
        ['recommendedWorkOptions: {}', reqId => makeReceiptPayload({ clientRequestId: reqId, recommendedWorkOptions: {} })],
        ['recommendedWorkOptions: { useWritingTiming: "yes" }', reqId => makeReceiptPayload({ clientRequestId: reqId, recommendedWorkOptions: { useWritingTiming: 'yes', useWritingWorldInfo: true, basicCharactersOnly: false } })],
        ['notices: [123]', reqId => makeReceiptPayload({ clientRequestId: reqId, notices: [123] })],
    ];

    for (const [label, buildInvalid] of E2E_INVALID_CASES) {
        test(`runCommit rejects HTTP 200 with ${label}, preserves recoverable & pending IDs without finishWithReceipt, then valid runRecover succeeds`, async () => {
            const commitRequestIds = [];
            const recoverRequestIds = [];
            let importedCalls = 0;
            let refreshCalls = 0;

            globalThis.fetch = async (url, init = {}) => {
                if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-rb2-commit' });
                if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
                if (url === `${BRIDGE_BASE}/commit`) {
                    const reqId = JSON.parse(init.body).clientRequestId;
                    commitRequestIds.push(reqId);
                    return makeJsonResponse(200, buildInvalid(reqId));
                }
                if (url.startsWith(`${BRIDGE_BASE}/receipt/`)) {
                    const reqId = decodeURIComponent(url.slice(`${BRIDGE_BASE}/receipt/`.length));
                    recoverRequestIds.push(reqId);
                    return makeJsonResponse(200, makeReceiptPayload({
                        clientRequestId: reqId,
                    }));
                }
                throw new Error(`Unexpected URL: ${url}`);
            };

            const { bridge, panel } = createHarness({
                onImported() { importedCalls += 1; },
                refreshLibrary: async () => { refreshCalls += 1; },
            });

            await pickFile(bridge);
            await bridge.handleAction('confirm');

            assert.equal(commitRequestIds.length, 1);
            const originalReqId = commitRequestIds[0];
            assert.equal(importedCalls, 0, 'finishWithReceipt/onImported must NOT be called');
            assert.equal(refreshCalls, 0, 'finishWithReceipt/refreshLibrary must NOT be called');
            assert.doesNotMatch(panel.innerHTML, /writing-bridge-receipt/);
            assert.doesNotMatch(panel.innerHTML, /data-bridge-action="create-work"/);
            assert.match(panel.innerHTML, /data-bridge="error"/);
            assert.match(panel.innerHTML, /导入回执结构异常/);
            assert.match(panel.innerHTML, /data-bridge-action="recover"/);

            // Confirming again would reuse pendingClientRequestId (verify pendingClientRequestId preserved)
            await bridge.handleAction('confirm');
            assert.deepEqual(commitRequestIds, [originalReqId, originalReqId], 'pendingClientRequestId must remain preserved');
            assert.equal(importedCalls, 0);
            assert.equal(refreshCalls, 0);
            assert.doesNotMatch(panel.innerHTML, /writing-bridge-receipt/);
            assert.match(panel.innerHTML, /data-bridge-action="recover"/);

            // Subsequent valid runRecover succeeds cleanly with the EXACT same clientRequestId
            await bridge.handleAction('recover');
            assert.deepEqual(recoverRequestIds, [originalReqId]);
            assert.equal(importedCalls, 1);
            assert.equal(refreshCalls, 1);
            assert.match(panel.innerHTML, /writing-bridge-receipt/);
            assert.match(panel.innerHTML, /Astra V3 Card\.png/);
        });

        test(`runRecover rejects HTTP 200 with ${label}, preserves recoverable & pending IDs without finishWithReceipt, then valid runRecover succeeds`, async () => {
            const commitRequestIds = [];
            const recoverRequestIds = [];
            let recoverCalls = 0;
            let importedCalls = 0;
            let refreshCalls = 0;

            globalThis.fetch = async (url, init = {}) => {
                if (url === '/csrf-token') return makeJsonResponse(200, { token: 'csrf-rb2-recover' });
                if (url === `${BRIDGE_BASE}/preview`) return makeJsonResponse(200, makePreviewPayload());
                if (url === `${BRIDGE_BASE}/commit`) {
                    commitRequestIds.push(JSON.parse(init.body).clientRequestId);
                    throw new TypeError('network interrupted');
                }
                if (url.startsWith(`${BRIDGE_BASE}/receipt/`)) {
                    const reqId = decodeURIComponent(url.slice(`${BRIDGE_BASE}/receipt/`.length));
                    recoverRequestIds.push(reqId);
                    recoverCalls += 1;
                    if (recoverCalls === 1) {
                        return makeJsonResponse(200, buildInvalid(reqId));
                    }
                    return makeJsonResponse(200, makeReceiptPayload({
                        clientRequestId: reqId,
                    }));
                }
                throw new Error(`Unexpected URL: ${url}`);
            };

            const { bridge, panel } = createHarness({
                onImported() { importedCalls += 1; },
                refreshLibrary: async () => { refreshCalls += 1; },
            });

            await pickFile(bridge);
            await bridge.handleAction('confirm');
            assert.equal(commitRequestIds.length, 1);
            const originalReqId = commitRequestIds[0];

            // First recover gets HTTP 200 with invalid receipt -> must NOT call finishWithReceipt
            await bridge.handleAction('recover');
            assert.deepEqual(recoverRequestIds, [originalReqId]);
            assert.equal(importedCalls, 0, 'finishWithReceipt/onImported must NOT be called');
            assert.equal(refreshCalls, 0, 'finishWithReceipt/refreshLibrary must NOT be called');
            assert.doesNotMatch(panel.innerHTML, /writing-bridge-receipt/);
            assert.doesNotMatch(panel.innerHTML, /data-bridge-action="create-work"/);
            assert.match(panel.innerHTML, /data-bridge="error"/);
            assert.match(panel.innerHTML, /导入回执结构异常/);
            assert.match(panel.innerHTML, /data-bridge-action="recover"/);

            // Second recover gets valid receipt -> queries EXACT same clientRequestId and succeeds
            await bridge.handleAction('recover');
            assert.deepEqual(recoverRequestIds, [originalReqId, originalReqId]);
            assert.equal(commitRequestIds.length, 1);
            assert.equal(importedCalls, 1);
            assert.equal(refreshCalls, 1);
            assert.match(panel.innerHTML, /writing-bridge-receipt/);
            assert.match(panel.innerHTML, /Astra V3 Card\.png/);
        });
    }
});
