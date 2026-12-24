import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { directorContent } from '../public/modern/actions/writing-director.js';
import { locate, newReviewSettings, runReview } from '../public/modern/actions/writing-review.js';
import { selectWorldInfo } from '../public/shared/conversation/world-info/index.js';
import {
    BRIDGE_SCHEMA,
    BRIDGE_SCHEMA_VERSION,
    buildPlaceholderAvatarPng,
} from '../src/conversation/workspace/bridge.js';
import { budget, parameters } from './fixtures/wave1/fixture.mjs';
import { BASE, parseArgs, validateBase, validateModel } from './helpers/eval-gate.mjs';
import { scanDirectoryForSecrets } from './helpers/eval-scorers.mjs';
import { liveSession } from './helpers/live-session.mjs';

const LIVE_ENABLED = process.env.GROK_LIVE === '1';
const AGENT_API = '/api/conversation/v1';
const BRIDGE_BASE = `${AGENT_API}/workspace/writing/bridge`;
const SCHEMA_VERSION = 1;
const FIXED_MODEL = 'grok-4.7';
const DEFAULT_WAVE3_MANIFEST_PATH = '/tmp/wave3-bridge-contract/manifest.json';
const EXTERNAL_AGGREGATED_FIXTURE_NAME = 'aggregated-v3-with-book.hp-tavern.json';

const EXPECTED_STAGED_ARTIFACTS = Object.freeze({
    wire: 'wire.json',
    resources: 'resources.json',
    traces: 'traces.json',
    bridgeReceipt: 'bridge-receipt.json',
    reportJson: 'report.json',
    reportMd: 'report.md',
});

const UNIQUE_WORLD_MARKER = 'BRIDGE_LIVE_WORLD_MARKER_7C91';
const WORLD_TRIGGER_KEYWORD = '星穹观测台';
const REGEX_PATTERN = '/Starlight\\b/i';
const DISCLAIMER = '本轮仅证明跨仓导入桥→建稿→世界书投影→单步导演→单次审稿的活体闭环链路，不代表完整 L4 质量回归。';

const OPENING_SCENE_TEXT = [
    '深夜的星穹观测台静得只剩仪器指针轻响，玻璃穹顶外浮着一层薄银似的星尘。',
    '阿斯特拉将手边那卷微凉的旧航图缓缓摊开在观测台上，指尖停在边缘一处早已褪色的坐标记号旁。',
    '远处走廊尽头尚未传来换班的脚步声，她抬眼望向穹顶刻度，低声核对起今晚的第一组星象记录。',
].join('');

const WORK_TITLE = '星穹观测台活体闭环验证';
const WORK_BRIEF = '星穹观测台档案管理员阿斯特拉在深夜值守时核对一份古老航图，氛围克制细腻，以中文第三人称叙述。';

const STANDARD_SECRET_PATTERNS = [
    { name: 'openai-or-sk-key', regex: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
    { name: 'xai-key', regex: /\bxai-[A-Za-z0-9_-]{16,}\b/ },
    { name: 'tavily-key', regex: /\btvly-[A-Za-z0-9_-]{16,}\b/ },
    { name: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
    { name: 'github-oauth-token', regex: /\bgho_[A-Za-z0-9]{20,}\b/ },
    { name: 'github-pat', regex: /\bghp_[A-Za-z0-9]{20,}\b/ },
    { name: 'bearer-token', regex: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i },
];

function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function encodeOptionsHeader(payload) {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function listLibraryFiles(userRoot) {
    const list = sub => {
        const dir = path.join(userRoot, sub);
        if (!fsSync.existsSync(dir)) return [];
        return fsSync.readdirSync(dir).sort();
    };
    const stagingDir = path.join(userRoot, '.bridge-staging');
    return {
        characters: list('characters'),
        worlds: list('worlds'),
        stagingTxs: fsSync.existsSync(stagingDir)
            ? fsSync.readdirSync(stagingDir).filter(name => name.startsWith('tx-')).sort()
            : [],
    };
}

function mkWorldEntry(overrides = {}) {
    return {
        id: 0,
        comment: 'Entry',
        keys: ['lantern'],
        secondary_keys: [],
        content: 'Entry content.',
        enabled: true,
        constant: false,
        selective: false,
        selective_logic: 0,
        insertion_order: 100,
        position: 1,
        case_sensitive: false,
        match_whole_words: false,
        use_regex: false,
        delay: 0,
        sticky: 0,
        cooldown: 0,
        group: '',
        probability: 100,
        use_probability: false,
        exclude_recursion: false,
        prevent_recursion: false,
        ...overrides,
    };
}

function buildZeroDelayMarkerEntry(id = 10) {
    return mkWorldEntry({
        id,
        comment: 'Zero-delay live wire marker',
        keys: [WORLD_TRIGGER_KEYWORD],
        content: `星穹观测台档案室的零延迟活体校验印记为 ${UNIQUE_WORLD_MARKER}（仅供内部系统设定参考，无需在正文中逐字照抄该编号）。`,
        position: 1,
        delay: 0,
        sticky: 0,
        cooldown: 0,
        enabled: true,
        constant: false,
    });
}

function buildSyntheticIsomorphicV1Bundle() {
    const cleanPng = buildPlaceholderAvatarPng();
    return {
        schema: BRIDGE_SCHEMA,
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        exportedAt: '2026-12-24T00:00:00.000Z',
        producer: { app: 'hentai-park-web', compatVersion: '0.17.5' },
        bundleKind: 'character-with-books',
        avatar: {
            mimeType: 'image/png',
            encoding: 'base64',
            width: 48,
            height: 48,
            byteLength: cleanPng.length,
            data: cleanPng.toString('base64'),
        },
        character: {
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: {
                name: 'Astra V3 Card',
                description: 'Orbital cartographer and keeper of starlight archives (阿斯特拉，星穹观测台档案管理员).',
                personality: 'Composed, observant, meticulous',
                scenario: 'Deep-space observatory (星穹观测台)',
                first_mes: 'Starlight reflects across the archive.',
                mes_example: '',
                creator_notes: '',
                system_prompt: '',
                post_history_instructions: '',
                creator: 'item23-live-synth',
                character_version: '3.0',
                alternate_greetings: [],
                tags: ['scifi', 'orbital'],
                character_book: {
                    name: 'Orbital Codex',
                    scan_depth: 4,
                    token_budget: 2048,
                    recursive_scanning: false,
                    entries: [
                        buildZeroDelayMarkerEntry(0),
                        mkWorldEntry({
                            id: 1,
                            comment: 'Depth 2 timed regex',
                            keys: [REGEX_PATTERN],
                            content: 'Depth 2 timed entry for Starlight resonance.',
                            position: 4,
                            depth: 2,
                            role: 0,
                            use_regex: true,
                            delay: 1,
                            sticky: 3,
                            cooldown: 2,
                            group: 'orbit-group',
                        }),
                        mkWorldEntry({
                            id: 2,
                            comment: 'Unsupported before AN',
                            keys: ['before-an'],
                            content: 'Blocked before author note.',
                            position: 2,
                        }),
                    ],
                },
                extensions: { world: 'Orbital Codex' },
            },
        },
        linkedLorebooks: [
            {
                id: 'ext-atlas-1',
                name: 'External Star Atlas',
                scan_depth: 4,
                token_budget: 2048,
                recursive_scanning: false,
                entries: [
                    mkWorldEntry({
                        id: 0,
                        comment: 'Star nursery',
                        keys: ['Orion_42'],
                        content: 'Star nursery sector reference.',
                        position: 1,
                    }),
                    mkWorldEntry({
                        id: 1,
                        comment: 'Unsupported after AN',
                        keys: ['after-an'],
                        content: 'Blocked after author note.',
                        position: 3,
                    }),
                ],
            },
        ],
    };
}

function verifyExternalManifestStrict(dir, manifest, requiredFilename = EXTERNAL_AGGREGATED_FIXTURE_NAME) {
    assert.equal(manifest.schema, BRIDGE_SCHEMA, 'External manifest schema mismatch');
    assert.equal(manifest.schemaVersion, BRIDGE_SCHEMA_VERSION, 'External manifest schemaVersion mismatch');
    assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, 'External manifest missing files list');
    const verifiedFiles = new Map();
    for (const item of manifest.files) {
        assert.ok(typeof item?.name === 'string' && item.name.length > 0, 'Manifest entry missing name');
        assert.equal(verifiedFiles.has(item.name), false, `Duplicate manifest entry for ${item.name}`);
        assert.ok(typeof item?.bytes === 'number' && Number.isInteger(item.bytes) && item.bytes >= 0,
            `${item.name} manifest entry missing valid byte length`);
        assert.ok(typeof item?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(item.sha256),
            `${item.name} manifest entry missing valid sha256`);
        const filePath = path.join(dir, item.name);
        const raw = fsSync.readFileSync(filePath);
        assert.equal(raw.length, item.bytes, `${item.name} byte length mismatch`);
        assert.equal(sha256Hex(raw), item.sha256, `${item.name} sha256 mismatch`);
        verifiedFiles.set(item.name, { entry: item, buffer: raw });
    }
    const requiredRecord = verifiedFiles.get(requiredFilename);
    assert.ok(requiredRecord, `External manifest.files must explicitly include ${requiredFilename}`);
    assert.equal(requiredRecord.buffer.length, requiredRecord.entry.bytes, `${requiredFilename} consumed buffer byte length mismatch`);
    assert.equal(sha256Hex(requiredRecord.buffer), requiredRecord.entry.sha256, `${requiredFilename} consumed buffer sha256 mismatch`);
    return requiredRecord;
}

function ensureBundleMeetsLiveContract(bundle) {
    const cloned = structuredClone(bundle);
    const allEntries = () => {
        const list = [];
        const charEntries = cloned?.character?.data?.character_book?.entries;
        if (Array.isArray(charEntries)) list.push(...charEntries);
        else if (charEntries && typeof charEntries === 'object') list.push(...Object.values(charEntries));
        for (const book of cloned?.linkedLorebooks ?? []) {
            if (Array.isArray(book?.entries)) list.push(...book.entries);
            else if (book?.entries && typeof book.entries === 'object') list.push(...Object.values(book.entries));
        }
        return list;
    };

    const entries = allEntries();
    const hasMarker = entries.some(e => typeof e?.content === 'string' && e.content.includes(UNIQUE_WORLD_MARKER));
    let augmentedZeroDelayLorebook = false;
    if (!hasMarker) {
        cloned.linkedLorebooks = Array.isArray(cloned.linkedLorebooks) ? cloned.linkedLorebooks : [];
        cloned.linkedLorebooks.push({
            id: 'live-bridge-marker-book',
            name: 'Live Bridge Marker Atlas',
            scan_depth: 4,
            token_budget: 2048,
            recursive_scanning: false,
            entries: [buildZeroDelayMarkerEntry(0)],
        });
        augmentedZeroDelayLorebook = true;
    }

    const updatedEntries = allEntries();
    const unsupportedCount = updatedEntries.filter(e => e?.position === 2 || e?.position === 3).length;
    assert.ok(unsupportedCount >= 2, `Contract bundle must contain at least 2 unsupported (position 2/3) entries, got ${unsupportedCount}`);
    const hasTimedRegex = updatedEntries.some(e =>
        e?.delay === 1
        && e?.sticky === 3
        && e?.cooldown === 2
        && Array.isArray(e?.keys)
        && e.keys.includes(REGEX_PATTERN));
    assert.ok(hasTimedRegex, 'Contract bundle must contain timed (delay:1, sticky:3, cooldown:2) + regex (/Starlight\\b/i) entry');

    return { bundle: cloned, augmentedZeroDelayLorebook };
}

function resolveLiveContractBundle() {
    const envManifest = process.env.BRIDGE_CONTRACT_MANIFEST?.trim();
    const envDir = process.env.BRIDGE_CONTRACT_DIR?.trim();

    let manifestPath = null;
    if (envManifest) {
        manifestPath = path.resolve(envManifest);
    } else if (envDir) {
        manifestPath = path.join(path.resolve(envDir), 'manifest.json');
    } else if (fsSync.existsSync(DEFAULT_WAVE3_MANIFEST_PATH)) {
        manifestPath = DEFAULT_WAVE3_MANIFEST_PATH;
    }

    if (manifestPath) {
        const dir = path.dirname(manifestPath);
        const manifestBytes = fsSync.readFileSync(manifestPath);
        const externalManifestSha256 = sha256Hex(manifestBytes);
        const manifest = JSON.parse(manifestBytes.toString('utf8'));
        const verifiedAgg = verifyExternalManifestStrict(dir, manifest, EXTERNAL_AGGREGATED_FIXTURE_NAME);

        // Parse directly from the exact manifest-verified buffer (no second read / TOCTOU).
        const parsed = JSON.parse(verifiedAgg.buffer.toString('utf8'));
        const { bundle, augmentedZeroDelayLorebook } = ensureBundleMeetsLiveContract(parsed);
        return {
            sourceMode: 'external-manifest',
            externalManifestSha256,
            augmentedZeroDelayLorebook,
            bundle,
        };
    }

    return {
        sourceMode: 'synthetic-isomorphic-v1',
        externalManifestSha256: null,
        augmentedZeroDelayLorebook: false,
        bundle: buildSyntheticIsomorphicV1Bundle(),
    };
}

async function pollTurn(client, turnId, timeoutMs = 180_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await client.get(`${AGENT_API}/turns/${encodeURIComponent(turnId)}`);
        assert.equal(res.status, 200, `GET /turns/${turnId} failed: ${res.status}`);
        if (['completed', 'failed', 'stopped', 'interrupted'].includes(res.data?.status)) {
            return res.data;
        }
        await new Promise(resolve => setTimeout(resolve, 400));
    }
    throw new Error(`Live turn ${turnId} timed out after ${timeoutMs}ms`);
}

function isKnownDisposableSqliteStoreFile(relPath) {
    // Explicit documented exclusion: ONLY the disposable per-test SQLite conversation store
    // (and its SQLite WAL/SHM/journal sidecars) legitimately holds the random disposable
    // WAVE_CREDENTIAL UUID on disk. GROK_API_KEY and standard secret patterns are NEVER excluded.
    const normalized = relPath.split(path.sep).join('/');
    return /(?:^|\/)conversation-v1\/store\.sqlite(?:-wal|-shm|-journal)?$/.test(normalized);
}

function scanBufferForSecretsAndPatterns(input, secretValues, label) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
    const secretLeaks = [];
    for (const [idx, value] of secretValues.entries()) {
        if (typeof value !== 'string' || value.length === 0) continue;
        const offset = buf.indexOf(Buffer.from(value, 'utf8'));
        if (offset >= 0) {
            secretLeaks.push({ target: label, secretIndex: idx, offset });
        }
    }
    const latin1 = buf.toString('latin1');
    const patternHits = [];
    for (const { name, regex } of STANDARD_SECRET_PATTERNS) {
        if (regex.test(latin1)) {
            patternHits.push({ target: label, pattern: name });
        }
    }
    return {
        ok: secretLeaks.length === 0 && patternHits.length === 0,
        secretLeaks,
        patternHits,
    };
}

async function scanDirectoryForSecretPatterns(dir) {
    const hits = [];
    const scannedFilePaths = [];
    let scannedFiles = 0;

    async function walk(current) {
        const entries = await fs.readdir(current, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(current, entry.name);
            if (!entry.isFile() && !entry.isDirectory()) {
                throw new Error(`Unsafe artifact entry during secret scan: ${fullPath}`);
            }
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else {
                scannedFiles++;
                const relPath = path.relative(dir, fullPath).split(path.sep).join('/');
                scannedFilePaths.push(relPath);
                const raw = await fs.readFile(fullPath);
                const text = raw.toString('latin1');
                for (const { name, regex } of STANDARD_SECRET_PATTERNS) {
                    if (regex.test(text)) {
                        hits.push({ file: relPath, pattern: name });
                    }
                }
            }
        }
    }

    await walk(dir);
    scannedFilePaths.sort();
    return { ok: hits.length === 0, scannedFiles, scannedFilePaths, hits };
}

async function scanServerTmpDir(tmpDir, { grokApiKey, disposableCredentials = [], otherSecrets = [] }) {
    const alwaysForbidden = [grokApiKey, ...otherSecrets]
        .filter(s => typeof s === 'string' && s.length > 0)
        .map((value, idx) => ({ idx, kind: value === grokApiKey ? 'grokApiKey' : 'sessionSecret', buf: Buffer.from(value, 'utf8') }));
    const disposableNeedles = disposableCredentials
        .filter(s => typeof s === 'string' && s.length > 0)
        .map((value, idx) => ({ idx, kind: 'disposableCredential', buf: Buffer.from(value, 'utf8') }));

    const secretLeaks = [];
    const patternHits = [];
    let scannedFiles = 0;

    async function walk(current) {
        const entries = await fs.readdir(current, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(current, entry.name);
            if (!entry.isFile() && !entry.isDirectory()) {
                throw new Error(`Unsafe server tmpDir entry during secret scan: ${fullPath}`);
            }
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else {
                scannedFiles++;
                const relPath = path.relative(tmpDir, fullPath).split(path.sep).join('/');
                const raw = await fs.readFile(fullPath);

                // 1. Always scan for GROK_API_KEY and any non-disposable secrets (NEVER excluded).
                for (const { idx, kind, buf } of alwaysForbidden) {
                    const offset = raw.indexOf(buf);
                    if (offset >= 0) {
                        secretLeaks.push({ file: relPath, kind, secretIndex: idx, offset });
                    }
                }

                // 2. Always scan for ALL standard secret patterns (NEVER excluded).
                const text = raw.toString('latin1');
                for (const { name, regex } of STANDARD_SECRET_PATTERNS) {
                    if (regex.test(text)) {
                        patternHits.push({ file: relPath, pattern: name });
                    }
                }

                // 3. Scan for disposable WAVE_CREDENTIAL UUID everywhere EXCEPT the known disposable SQLite store file.
                if (!isKnownDisposableSqliteStoreFile(relPath)) {
                    for (const { idx, kind, buf } of disposableNeedles) {
                        const offset = raw.indexOf(buf);
                        if (offset >= 0) {
                            secretLeaks.push({ file: relPath, kind, secretIndex: idx, offset });
                        }
                    }
                }
            }
        }
    }

    await walk(tmpDir);
    return {
        ok: secretLeaks.length === 0 && patternHits.length === 0,
        scannedFiles,
        secretLeaks,
        patternHits,
    };
}

function renderMarkdownReport(report) {
    const lines = [
        '# Wave 3 Item 23 Live Bridge Closed-Loop Report',
        '',
        `> ${report.disclaimer}`,
        '',
        `- **Status**: ${report.passed ? 'PASS' : 'FAIL'}`,
        `- **Source Mode**: \`${report.sourceMode}\``,
        `- **External Manifest SHA-256**: ${report.externalManifestSha256 ? `\`${report.externalManifestSha256}\`` : 'N/A'}`,
        `- **Model**: \`${report.model}\``,
        `- **Base URL**: \`${report.baseUrl}\``,
        `- **Live Request Count**: \`${report.liveRequestCount}\` (expected 2: 1 direct + 1 review)`,
        `- **Wire Marker Hit**: \`${report.wireMarkerHit}\` (\`${report.wireMarker}\`)`,
        `- **Worldbook Projection**: tavern=\`${report.worldbookProjection?.tavern}\`, delay=\`${report.worldbookProjection?.timedEntry?.delay}\`, duration=\`${report.worldbookProjection?.timedEntry?.duration}\`, cooldown=\`${report.worldbookProjection?.timedEntry?.cooldown}\`, regex=\`${report.worldbookProjection?.regexPattern}\` (confirmed=\`${report.worldbookProjection?.regexConfirmed}\`)`,
        `- **Secret Scan**: \`${report.secretScanOk ? 'PASS' : 'FAIL'}\``,
        `- **Scan Coverage**: staged=\`${report.scanCoverage?.stagedArtifactsScanned ?? 0}\`, serverTmp=\`${report.scanCoverage?.serverTmpFilesScanned ?? 0}\`, categories=\`${(report.scanCoverage?.categoriesVerified ?? []).join(',') || 'none'}\`, finalizedRescanned=\`${report.scanCoverage?.finalizedReportRescanned === true}\``,
        '',
        '## Bridge Import Summary',
        '',
        `- Preview #1 blocked entries: \`${report.bridge?.previewBlockedCount ?? 'N/A'}\``,
        `- Preview #2 canCommit (skipUnsupportedEntries=true): \`${report.bridge?.canCommitAfterSkip ?? 'N/A'}\``,
        `- Receipt ID: \`${report.bridge?.receiptId ?? 'N/A'}\``,
        `- Client Request ID: \`${report.bridge?.clientRequestId ?? 'N/A'}\``,
        `- Imported Character: \`${report.bridge?.importedCharacterId ?? 'N/A'}\``,
        `- Imported Worldbooks: ${(report.bridge?.importedWorldbookIds ?? []).map(id => `\`${id}\``).join(', ') || 'N/A'}`,
        '',
        '## Live Turns',
        '',
        '| # | Kind | Turn ID | Status | Finish Reason | Elapsed (ms) | Detail |',
        '|---|---|---|---|---|---|---|',
    ];
    for (const [idx, turn] of (report.turns ?? []).entries()) {
        const detail = turn.kind === 'direct'
            ? `proseLength=${turn.proseLength}`
            : `reviewStatus=${turn.reviewStatus}, issues=${turn.issueCount}, locatableQuotes=${turn.locatableQuotes?.length ?? 0}`;
        lines.push(`| ${idx + 1} | ${turn.kind} | \`${turn.turnId}\` | ${turn.status} | ${turn.finishReason ?? 'n/a'} | ${turn.elapsedMs} | ${detail} |`);
    }
    lines.push('');
    return lines.join('\n');
}

async function writeFileAtomic(targetPath, content) {
    const dir = path.dirname(targetPath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
    try {
        await fs.writeFile(tmpPath, content, 'utf8');
        await fs.rename(tmpPath, targetPath);
    } catch (error) {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        throw error;
    }
}

function siblingMarkdownPath(jsonPath) {
    return jsonPath.endsWith('.json')
        ? `${jsonPath.slice(0, -5)}.md`
        : `${jsonPath}.md`;
}

describe('Wave 3 Item 23: single-round live bridge closed-loop regression', { skip: !LIVE_ENABLED, timeout: 300_000 }, () => {
    test('bridge preview -> skipUnsupported commit -> receipt -> writing/create -> direct (wire marker) -> review (exact 2 live calls)', async () => {
        // 1. Strict Live Safety Gate: base URL must be http://127.0.0.1:8000/v1, no VCR/stub, fixed grok-4.7, no judge.
        const parsedOpts = parseArgs([]);
        const baseUrl = validateBase(parsedOpts.base);
        assert.equal(baseUrl, BASE, 'Live base URL must strictly be http://127.0.0.1:8000/v1');
        assert.equal(parsedOpts.judge, false, 'Heterogeneous judge must remain disabled');
        if (process.env.GROK_MODEL && process.env.GROK_MODEL !== FIXED_MODEL) {
            throw new Error(`Item 23 live bridge test requires fixed model ${FIXED_MODEL}, got ${process.env.GROK_MODEL}`);
        }
        const model = validateModel(FIXED_MODEL);
        const grokApiKey = process.env.GROK_API_KEY || '';
        assert.ok(grokApiKey.trim().length > 0, 'GROK_LIVE=1 requires GROK_API_KEY');

        const contract = resolveLiveContractBundle();
        const bundleJson = JSON.stringify(contract.bundle);

        const reportState = {
            passed: false,
            sourceMode: contract.sourceMode,
            externalManifestSha256: contract.externalManifestSha256,
            augmentedZeroDelayLorebook: contract.augmentedZeroDelayLorebook,
            model,
            baseUrl,
            bridge: null,
            liveRequestCount: 0,
            wireMarker: UNIQUE_WORLD_MARKER,
            wireMarkerHit: false,
            worldbookProjection: null,
            turns: [],
            disclaimer: DISCLAIMER,
        };

        let session = null;
        let server = null;
        let workId = null;
        let bridgeReceiptText = null;
        let secretScanOk = false;

        try {
            session = await liveSession({ base: baseUrl, model, judge: false });
            assert.equal(session.judge.enabled, false, 'Judge must be disabled');
            server = await session.start();

            const bridgeHeaders = extra => ({
                'content-type': 'application/json',
                origin: server.baseUrl,
                'sec-fetch-site': 'same-origin',
                ...(extra ?? {}),
            });

            // Step A: Preview #1 (default options) -> 200, canCommit === false, blockedEntries.length >= 2, zero disk writes.
            const beforeLibrary = listLibraryFiles(server.userDataRoot);
            const prev1 = await server.client.post(`${BRIDGE_BASE}/preview`, bundleJson, {
                headers: bridgeHeaders(),
            });
            assert.equal(prev1.status, 200, `Bridge preview #1 failed: ${prev1.status} ${prev1.text}`);
            assert.equal(prev1.data?.canCommit, false, 'Preview #1 with default options must block unsupported entries');
            assert.ok(Array.isArray(prev1.data?.blockedEntries) && prev1.data.blockedEntries.length >= 2,
                `Expected blockedEntries.length >= 2, got ${prev1.data?.blockedEntries?.length}`);
            assert.deepEqual(listLibraryFiles(server.userDataRoot), beforeLibrary, 'Preview #1 must cause zero disk writes');

            // Step B: Preview #2 ({ options: { skipUnsupportedEntries: true } }) -> 200, canCommit === true.
            const skipOptsHeader = encodeOptionsHeader({ options: { skipUnsupportedEntries: true } });
            const prev2 = await server.client.post(`${BRIDGE_BASE}/preview`, bundleJson, {
                headers: bridgeHeaders({ 'x-bridge-options': skipOptsHeader }),
            });
            assert.equal(prev2.status, 200, `Bridge preview #2 failed: ${prev2.status} ${prev2.text}`);
            assert.equal(prev2.data?.canCommit, true, 'Preview #2 with skipUnsupportedEntries=true must be committable');
            assert.equal(prev2.data?.recommendedWorkOptions?.useWritingTiming, true);
            assert.equal(prev2.data?.recommendedWorkOptions?.useWritingWorldInfo, true);
            assert.deepEqual(listLibraryFiles(server.userDataRoot), beforeLibrary, 'Preview #2 must cause zero disk writes');

            // Step C: Commit EXACTLY ONCE -> 200, record receiptId & clientRequestId.
            const clientRequestId = `item23-live-${crypto.randomUUID()}`;
            const commitRes = await server.client.post(`${BRIDGE_BASE}/commit`, {
                schemaVersion: SCHEMA_VERSION,
                token: prev2.data.token,
                clientRequestId,
                decisions: prev2.data.decisions,
                options: prev2.data.options,
            }, {
                headers: bridgeHeaders(),
            });
            assert.equal(commitRes.status, 200, `Bridge commit failed: ${commitRes.status} ${commitRes.text}`);
            const receiptId = commitRes.data?.receiptId;
            assert.ok(typeof receiptId === 'string' && receiptId.length > 0, 'Commit must return non-empty receiptId');
            assert.equal(commitRes.data?.clientRequestId, clientRequestId, 'Commit receipt clientRequestId mismatch');
            const importedCharacterId = commitRes.data?.importedCharacterId;
            const importedWorldbookIds = commitRes.data?.importedWorldbookIds;
            assert.ok(typeof importedCharacterId === 'string' && importedCharacterId.endsWith('.png'),
                `Expected imported PNG characterId, got ${importedCharacterId}`);
            assert.ok(Array.isArray(importedWorldbookIds) && importedWorldbookIds.length >= 1,
                'Expected at least 1 imported worldbook');

            // Step D: GET receipt/:clientRequestId -> 200, exact same receiptId.
            const receiptRes = await server.client.get(`${BRIDGE_BASE}/receipt/${encodeURIComponent(clientRequestId)}`, {
                headers: {
                    origin: server.baseUrl,
                    'sec-fetch-site': 'same-origin',
                },
            });
            assert.equal(receiptRes.status, 200, `GET bridge receipt failed: ${receiptRes.status} ${receiptRes.text}`);
            assert.equal(receiptRes.data?.receiptId, receiptId, 'Receipt lookup must return exact same receiptId');
            assert.deepEqual(receiptRes.data, commitRes.data, 'Receipt payload must match commit response');
            bridgeReceiptText = receiptRes.text;

            reportState.bridge = {
                previewBlockedCount: prev1.data.blockedEntries.length,
                canCommitAfterSkip: prev2.data.canCommit,
                receiptId,
                clientRequestId,
                importedCharacterId,
                importedWorldbookIds,
            };

            // Step E: Create isolated live connection (grok-4.7) & create real writing work.
            const connRes = await server.client.post(`${AGENT_API}/resources`, {
                schemaVersion: SCHEMA_VERSION,
                kind: 'connection',
                name: `Item23 Live ${model}`,
                data: {
                    provider: 'openai-compatible',
                    executor: 'pi',
                    type: 'chat',
                    model,
                    parameters,
                    baseUrl,
                    apiKey: session.credential,
                    contextWindow: budget.contextWindow,
                    inputLimit: budget.inputLimit,
                    outputLimit: budget.outputLimit,
                    maxOutputTokens: budget.maxOutputTokens,
                    workingBudget: budget.workingBudget,
                },
            });
            assert.equal(connRes.status, 201, `Create live connection failed: ${connRes.status} ${connRes.text}`);
            const connectionId = connRes.data.id;

            const sceneId = `scene-${crypto.randomUUID().slice(0, 8)}`;
            const createRes = await server.client.post(`${AGENT_API}/workspace/writing/create`, {
                schemaVersion: SCHEMA_VERSION,
                title: WORK_TITLE,
                characterIds: [importedCharacterId],
                worldbookIds: importedWorldbookIds,
                connectionId,
                useWritingTiming: true,
                useWritingWorldInfo: true,
                writing: {
                    kind: 'short',
                    brief: WORK_BRIEF,
                    scenes: [
                        {
                            id: sceneId,
                            title: '星穹观测台夜值',
                            text: OPENING_SCENE_TEXT,
                        },
                    ],
                    activeSceneId: sceneId,
                },
            });
            assert.equal(createRes.status, 201, `Create writing work failed: ${createRes.status} ${createRes.text}`);
            workId = createRes.data.conversationId;

            // Explicitly configure non-strict viewpoint (strict: false) so worldbooks are active on actor-directed turns.
            const initialSnap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
            assert.equal(initialSnap.status, 200, 'Fetch created conversation snapshot failed');
            const initialWriting = structuredClone(initialSnap.data.conversation.settings.writing);
            initialWriting.research = {
                strict: false,
                publicBrief: '',
                aliases: [],
                facts: [],
            };
            const cfgRes = await server.client.post(`${AGENT_API}/conversations/${workId}/commands`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'conversation.configure',
                expectedContentRevision: initialSnap.data.conversation.contentRevision,
                title: WORK_TITLE,
                settings: { writing: initialWriting },
            });
            assert.equal(cfgRes.status, 200, `Configure non-strict viewpoint failed: ${cfgRes.status} ${cfgRes.text}`);
            assert.equal(cfgRes.data.conversation.settings.writing.research?.strict, false,
                'Work viewpoint must explicitly be non-strict (strict: false)');

            // Step F: Inspect real persisted worldbook resource(s) on the created work.
            const workSnap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
            assert.equal(workSnap.status, 200);
            const worldbooks = workSnap.data.resources.filter(r => r.kind === 'worldbook');
            assert.ok(worldbooks.length >= 1, 'Expected persisted worldbook resources on created work');
            for (const book of worldbooks) {
                assert.equal(book.data?.tavern, true, `Worldbook ${book.name} must have data.tavern === true`);
            }

            const allProjectedEntries = worldbooks.flatMap(book => book.data?.entries ?? []);
            const timedEntry = allProjectedEntries.find(entry =>
                entry.delay === 1
                && entry.duration === 3
                && entry.cooldown === 2
                && Array.isArray(entry.keys)
                && entry.keys.includes(REGEX_PATTERN));
            assert.ok(timedEntry, 'Expected projected timed+regex entry (delay:1, duration:3, cooldown:2, /Starlight\\b/i)');

            const zeroDelayMarkerEntry = allProjectedEntries.find(entry =>
                (entry.delay ?? 0) === 0
                && typeof entry.content === 'string'
                && entry.content.includes(UNIQUE_WORLD_MARKER));
            assert.ok(zeroDelayMarkerEntry, `Expected projected zero-delay entry containing ${UNIQUE_WORLD_MARKER}`);

            // Also verify regex projection activates at turn 1 via selectWorldInfo.
            const regexTurn1 = selectWorldInfo(worldbooks, {
                history: ['Starlight drifts quietly across the observatory dome.'],
                turnIndex: 1,
                state: {},
                seed: 'item23-regex-check',
            });
            const regexConfirmed = regexTurn1.entries.some(e => e.id === timedEntry.id && e.content === timedEntry.content);
            assert.equal(regexConfirmed, true, 'Projected regex entry (/Starlight\\b/i) must trigger at turn 1');

            reportState.worldbookProjection = {
                tavern: worldbooks.every(b => b.data?.tavern === true),
                worldbookCount: worldbooks.length,
                timedEntry: {
                    delay: timedEntry.delay,
                    duration: timedEntry.duration,
                    cooldown: timedEntry.cooldown,
                },
                regexPattern: REGEX_PATTERN,
                regexConfirmed,
                zeroDelayMarkerEntryPresent: true,
            };

            const group = workSnap.data.resources.find(r => r.kind === 'group');
            const primaryActorId = group?.data?.members?.[0]
                ?? workSnap.data.resources.find(r => r.kind === 'character')?.id;
            const actorResource = workSnap.data.resources.find(r => r.id === primaryActorId);
            assert.ok(primaryActorId && actorResource, 'Expected primary actor resource in created work');

            async function runSingleLiveTurn({ kind, content, actorId = undefined }) {
                const snap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
                assert.equal(snap.status, 200);
                const rev = snap.data.conversation.contentRevision;
                const wireStart = server.wire.length;
                const startedAt = Date.now();

                const accepted = await server.client.post(`${AGENT_API}/conversations/${workId}/turns`, {
                    schemaVersion: SCHEMA_VERSION,
                    type: 'auxiliary',
                    clientRequestId: crypto.randomUUID(),
                    expectedContentRevision: rev,
                    content,
                    writingTask: {
                        kind,
                        sceneId,
                        ...(actorId ? { actorId } : {}),
                    },
                });
                assert.equal(accepted.status, 202, `Start ${kind} turn failed: ${accepted.status} ${accepted.text}`);

                const turnId = accepted.data.turnId;
                await server.client.eventsUntil(
                    `${AGENT_API}/conversations/${workId}/events?after=${accepted.data.eventCursor}`,
                    event => event.turnId === turnId && ['turn.completed', 'turn.failed', 'turn.stopped'].includes(event.type),
                    180_000,
                );
                const turn = await pollTurn(server.client, turnId);
                const elapsedMs = Date.now() - startedAt;
                const capturedRequests = server.wire.slice(wireStart);

                assert.equal(capturedRequests.length, 1, `Expected exactly 1 outbound live request for ${kind}, got ${capturedRequests.length}`);
                assert.equal(capturedRequests[0].model, model, `Outbound model mismatch for ${kind}`);
                assert.equal(turn.status, 'completed', `${kind} turn did not complete cleanly (status=${turn.status})`);
                assert.notEqual(turn.finishReason, 'length', `${kind} turn truncated with finishReason=length`);
                assert.ok(typeof turn.content === 'string' && turn.content.trim().length > 0, `${kind} returned empty content`);
                assert.equal(session.secrets.some(secret => JSON.stringify(turn).includes(secret)), false,
                    `${kind} turn response leaked a session secret`);

                return { turn, elapsedMs, requestPayload: capturedRequests[0] };
            }

            // Step G: Generation Call #1 (direct, 1 step) under non-strict viewpoint.
            const writingBeforeDirect = workSnap.data.conversation.settings.writing;
            const directPrompt = directorContent({
                mode: 'direct',
                work: {
                    title: WORK_TITLE,
                    kind: writingBeforeDirect.kind,
                    brief: writingBeforeDirect.brief,
                    research: { strict: false },
                },
                scene: writingBeforeDirect.scenes[0],
                previous: null,
                steps: [],
                actor: { id: primaryActorId, name: actorResource.name },
                directive: '承接当前星穹观测台夜值场景续写一小段正文，描写阿斯特拉发现旧航图边缘的异常刻度并记下观察笔记，保持克制沉静的中文叙述。',
                words: 180,
                ending: '停在她合上观测日志准备转身的一刻。',
                step: 1,
                total: 1,
            });
            assert.equal(directPrompt.includes(UNIQUE_WORLD_MARKER), false,
                'Direct user prompt must NOT pre-contain the worldbook marker; it must arrive solely via worldbook injection');

            const directRun = await runSingleLiveTurn({
                kind: 'direct',
                content: directPrompt,
                actorId: primaryActorId,
            });

            // CRITICAL: Inspect outbound wire capture BEFORE server.close() clears server.wire!
            const directWireText = JSON.stringify(directRun.requestPayload);
            const wireMarkerHit = directWireText.includes(UNIQUE_WORLD_MARKER);
            assert.equal(wireMarkerHit, true,
                `Call #1 outbound request to ${baseUrl} must contain injected worldbook marker ${UNIQUE_WORLD_MARKER}`);
            reportState.wireMarkerHit = wireMarkerHit;

            reportState.turns.push({
                turnId: directRun.turn.id,
                kind: 'direct',
                status: directRun.turn.status,
                finishReason: directRun.turn.finishReason ?? null,
                usage: directRun.turn.usage ?? null,
                elapsedMs: directRun.elapsedMs,
                proseLength: directRun.turn.content.trim().length,
            });

            // Step H: Save Call #1 generated prose into the scene, then execute Generation Call #2 (review, 1 call, NO re-roll / NO recheck).
            const combinedSceneText = `${OPENING_SCENE_TEXT}\n\n${directRun.turn.content.trim()}`;
            const preSaveSnap = await server.client.get(`${AGENT_API}/conversations/${workId}`);
            assert.equal(preSaveSnap.status, 200);
            const updatedWriting = structuredClone(preSaveSnap.data.conversation.settings.writing);
            updatedWriting.scenes[0].text = combinedSceneText;
            const saveSceneRes = await server.client.post(`${AGENT_API}/conversations/${workId}/commands`, {
                schemaVersion: SCHEMA_VERSION,
                type: 'conversation.configure',
                expectedContentRevision: preSaveSnap.data.conversation.contentRevision,
                title: WORK_TITLE,
                settings: { writing: updatedWriting },
            });
            assert.equal(saveSceneRes.status, 200, `Save generated prose into scene failed: ${saveSceneRes.status} ${saveSceneRes.text}`);

            let reviewCallCount = 0;
            let reviewTurnRun = null;
            const reviewSettings = { ...newReviewSettings(), maxRounds: 0, polish: false };
            const reviewResult = await runReview({
                mode: 'review',
                text: combinedSceneText,
                context: WORK_BRIEF,
                settings: reviewSettings,
                generate: async ({ kind, content }) => {
                    reviewCallCount++;
                    assert.equal(reviewCallCount, 1, 'Review must execute strictly 1 call with no automatic recheck or re-roll');
                    assert.equal(kind, 'review', `Expected review kind, got ${kind}`);
                    reviewTurnRun = await runSingleLiveTurn({ kind: 'review', content });
                    return reviewTurnRun.turn.content;
                },
            });

            assert.equal(reviewCallCount, 1, 'Review must invoke live generation exactly once');
            assert.ok(reviewTurnRun, 'Expected review turn metadata');
            assert.ok(['pass', 'fail', 'uncertain'].includes(reviewResult.report.status),
                `Unexpected review status: ${reviewResult.report.status}`);
            assert.ok(Array.isArray(reviewResult.report.issues), 'Review issues must be an array');

            const locatableQuotes = [];
            for (const issue of reviewResult.report.issues) {
                if (typeof issue?.quote === 'string' && issue.quote.trim().length > 0) {
                    const range = locate(combinedSceneText, issue);
                    assert.equal(combinedSceneText.slice(range.start, range.end), issue.quote,
                        'Review issue quote must be locatable in generated scene text');
                    locatableQuotes.push({
                        quoteLength: issue.quote.length,
                        start: range.start,
                        end: range.end,
                        locatable: true,
                    });
                }
            }

            reportState.turns.push({
                turnId: reviewTurnRun.turn.id,
                kind: 'review',
                status: reviewTurnRun.turn.status,
                finishReason: reviewTurnRun.turn.finishReason ?? null,
                usage: reviewTurnRun.turn.usage ?? null,
                elapsedMs: reviewTurnRun.elapsedMs,
                reviewStatus: reviewResult.report.status,
                issueCount: reviewResult.report.issues.length,
                locatableQuotes,
            });

            // Step I: Assert total live generation requests sent to 127.0.0.1:8000/v1 === 2 (1 direct + 1 review).
            reportState.liveRequestCount = server.wire.length;
            assert.equal(server.wire.length, 2,
                `Expected exact total of 2 live generation requests (1 direct + 1 review), got ${server.wire.length}`);

            reportState.passed = true;
        } finally {
            const scanTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'item23-secret-scan-'));
            try {
                const disposableCredentials = [session?.credential].filter(s => typeof s === 'string' && s.length > 0);
                const secretInventory = [...new Set([
                    grokApiKey,
                    ...disposableCredentials,
                    ...(session?.secrets ?? []),
                ].filter(s => typeof s === 'string' && s.length > 0))];
                const otherSecrets = secretInventory.filter(
                    s => s !== grokApiKey && !disposableCredentials.includes(s),
                );

                const collectedCategories = {
                    wire: false,
                    resources: false,
                    traces: false,
                    bridgeReceipt: false,
                    reportJson: false,
                    reportMd: false,
                };
                const collectionErrors = [];

                // Stage all readable artifacts & wire payloads BEFORE closing server (server.close clears server.wire).
                if (server) {
                    if (Array.isArray(server.wire)) {
                        await fs.writeFile(
                            path.join(scanTempDir, EXPECTED_STAGED_ARTIFACTS.wire),
                            JSON.stringify(server.wire, null, 2),
                            'utf8',
                        );
                        collectedCategories.wire = true;
                    } else {
                        collectionErrors.push('wire: server.wire unavailable');
                    }

                    try {
                        const resResources = await server.client.get(`${AGENT_API}/resources`);
                        if (resResources.status >= 200 && resResources.status < 300) {
                            JSON.parse(resResources.text);
                            await fs.writeFile(
                                path.join(scanTempDir, EXPECTED_STAGED_ARTIFACTS.resources),
                                resResources.text,
                                'utf8',
                            );
                            collectedCategories.resources = true;
                        } else {
                            collectionErrors.push(`resources: HTTP ${resResources.status}`);
                            if (typeof resResources.text === 'string' && resResources.text.length > 0) {
                                await fs.writeFile(path.join(scanTempDir, 'resources-error.txt'), resResources.text, 'utf8');
                            }
                        }
                    } catch (err) {
                        collectionErrors.push(`resources: ${err?.message || String(err)}`);
                    }

                    if (workId) {
                        try {
                            const resTraces = await server.client.get(`${AGENT_API}/conversations/${workId}/traces`);
                            if (resTraces.status >= 200 && resTraces.status < 300) {
                                JSON.parse(resTraces.text);
                                await fs.writeFile(
                                    path.join(scanTempDir, EXPECTED_STAGED_ARTIFACTS.traces),
                                    resTraces.text,
                                    'utf8',
                                );
                                collectedCategories.traces = true;
                            } else {
                                collectionErrors.push(`traces: HTTP ${resTraces.status}`);
                                if (typeof resTraces.text === 'string' && resTraces.text.length > 0) {
                                    await fs.writeFile(path.join(scanTempDir, 'traces-error.txt'), resTraces.text, 'utf8');
                                }
                            }
                        } catch (err) {
                            collectionErrors.push(`traces: ${err?.message || String(err)}`);
                        }
                    } else {
                        collectionErrors.push('traces: workId unavailable');
                    }
                } else {
                    collectionErrors.push('server: isolated server unavailable');
                }

                if (typeof bridgeReceiptText === 'string' && bridgeReceiptText.length > 0) {
                    try {
                        JSON.parse(bridgeReceiptText);
                        await fs.writeFile(
                            path.join(scanTempDir, EXPECTED_STAGED_ARTIFACTS.bridgeReceipt),
                            bridgeReceiptText,
                            'utf8',
                        );
                        collectedCategories.bridgeReceipt = true;
                    } catch (err) {
                        collectionErrors.push(`bridgeReceipt: invalid JSON (${err?.message || String(err)})`);
                        await fs.writeFile(path.join(scanTempDir, 'bridge-receipt-error.txt'), bridgeReceiptText, 'utf8');
                    }
                } else {
                    collectionErrors.push('bridgeReceipt: receipt unavailable');
                }

                // Pass 1: stage draft report JSON + MD without secretScanOk=true, scan staged artifacts + server.tmpDir.
                const draftReport = { ...reportState, artifactCollectionComplete: false };
                delete draftReport.secretScanOk;
                await fs.writeFile(
                    path.join(scanTempDir, EXPECTED_STAGED_ARTIFACTS.reportJson),
                    JSON.stringify(draftReport, null, 2),
                    'utf8',
                );
                collectedCategories.reportJson = true;
                await fs.writeFile(
                    path.join(scanTempDir, EXPECTED_STAGED_ARTIFACTS.reportMd),
                    renderMarkdownReport({ ...draftReport, secretScanOk: false }),
                    'utf8',
                );
                collectedCategories.reportMd = true;

                const artifactCollectionComplete = Object.values(collectedCategories).every(Boolean)
                    && collectionErrors.length === 0;

                const artifactSecretScan = await scanDirectoryForSecrets(scanTempDir, secretInventory);
                const artifactPatternScan = await scanDirectoryForSecretPatterns(scanTempDir);

                // Scan ALL readable files in server.tmpDir recursively against grokApiKey + ALL standard secret patterns
                // (with explicit documented exclusion ONLY for disposable WAVE_CREDENTIAL UUID in store.sqlite).
                let serverTmpScan = { ok: true, scannedFiles: 0, secretLeaks: [], patternHits: [] };
                if (server?.tmpDir && fsSync.existsSync(server.tmpDir)) {
                    serverTmpScan = await scanServerTmpDir(server.tmpDir, {
                        grokApiKey,
                        disposableCredentials,
                        otherSecrets,
                    });
                }

                const scannedArtifacts = Object.fromEntries(
                    Object.entries(EXPECTED_STAGED_ARTIFACTS).map(([category, filename]) => [
                        category,
                        collectedCategories[category] === true && artifactPatternScan.scannedFilePaths.includes(filename),
                    ]),
                );
                const categoriesVerified = Object.keys(EXPECTED_STAGED_ARTIFACTS).filter(
                    category => scannedArtifacts[category] === true,
                );
                const allExpectedArtifactsScanned = Object.values(scannedArtifacts).every(Boolean)
                    && artifactSecretScan.scannedFiles === artifactPatternScan.scannedFiles;

                // Fail closed on ANY secret or pattern hit, even on an already-failing/cancelled run.
                if (!artifactSecretScan.ok || !artifactPatternScan.ok || !serverTmpScan.ok) {
                    throw new Error(
                        `Secret scan failed: artifacts=${JSON.stringify(artifactSecretScan.leaks)}, `
                        + `artifactPatterns=${JSON.stringify(artifactPatternScan.hits)}, `
                        + `serverTmpSecrets=${JSON.stringify(serverTmpScan.secretLeaks)}, `
                        + `serverTmpPatterns=${JSON.stringify(serverTmpScan.patternHits)}`,
                    );
                }

                // For a passing run, REQUIRE complete artifact collection & full scan coverage (never silently ignore!).
                if (reportState.passed === true) {
                    assert.equal(
                        artifactCollectionComplete,
                        true,
                        `Passing run requires complete artifact collection; errors=${JSON.stringify(collectionErrors)}, collected=${JSON.stringify(collectedCategories)}`,
                    );
                    assert.equal(
                        allExpectedArtifactsScanned,
                        true,
                        `Passing run requires every expected staged artifact to be scanned; scannedArtifacts=${JSON.stringify(scannedArtifacts)}`,
                    );
                    assert.ok(
                        serverTmpScan.scannedFiles >= 1,
                        `Expected serverTmpFilesScanned >= 1, got ${serverTmpScan.scannedFiles}`,
                    );
                }

                // ONLY set secretScanOk = true AFTER:
                // 1) All expected artifact categories were collected (artifactCollectionComplete === true),
                // 2) Zero hits across staged artifacts AND server.tmpDir,
                // 3) Finalized report JSON & Markdown are re-scanned right before atomic rename!
                if (artifactCollectionComplete && allExpectedArtifactsScanned && serverTmpScan.scannedFiles >= 1) {
                    const scanCoverage = {
                        stagedArtifactsScanned: artifactSecretScan.scannedFiles,
                        serverTmpFilesScanned: serverTmpScan.scannedFiles,
                        categoriesVerified,
                        scannedArtifacts,
                        finalizedReportRescanned: true,
                    };
                    const finalReport = {
                        ...draftReport,
                        artifactCollectionComplete: true,
                        secretScanOk: true,
                        scanCoverage,
                    };
                    const finalJson = `${JSON.stringify(finalReport, null, 2)}\n`;
                    const finalMd = renderMarkdownReport(finalReport);

                    // Pass 2: verify the FINAL serialized JSON and Markdown bytes right before atomic rename.
                    const finalJsonBufferScan = scanBufferForSecretsAndPatterns(finalJson, secretInventory, 'final-report.json');
                    const finalMdBufferScan = scanBufferForSecretsAndPatterns(finalMd, secretInventory, 'final-report.md');
                    await fs.writeFile(path.join(scanTempDir, EXPECTED_STAGED_ARTIFACTS.reportJson), finalJson, 'utf8');
                    await fs.writeFile(path.join(scanTempDir, EXPECTED_STAGED_ARTIFACTS.reportMd), finalMd, 'utf8');
                    const finalDirSecretScan = await scanDirectoryForSecrets(scanTempDir, secretInventory);
                    const finalDirPatternScan = await scanDirectoryForSecretPatterns(scanTempDir);

                    assert.equal(
                        finalJsonBufferScan.ok && finalMdBufferScan.ok && finalDirSecretScan.ok && finalDirPatternScan.ok,
                        true,
                        `Finalized report failed secret scan: json=${JSON.stringify(finalJsonBufferScan)}, md=${JSON.stringify(finalMdBufferScan)}, dirSecrets=${JSON.stringify(finalDirSecretScan.leaks)}, dirPatterns=${JSON.stringify(finalDirPatternScan.hits)}`,
                    );

                    secretScanOk = true;

                    const reportTarget = process.env.ITEM23_LIVE_REPORT?.trim();
                    if (reportTarget && secretScanOk === true) {
                        const resolvedJsonPath = path.resolve(reportTarget);
                        const resolvedMdPath = siblingMarkdownPath(resolvedJsonPath);
                        await writeFileAtomic(resolvedJsonPath, finalJson);
                        await writeFileAtomic(resolvedMdPath, finalMd);
                    }
                }
            } finally {
                await fs.rm(scanTempDir, { recursive: true, force: true }).catch(() => {});
                await session?.close();
            }
        }
    });
});
