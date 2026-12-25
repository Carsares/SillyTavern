import { invariant } from '../../../public/shared/conversation/schemas/index.js';

export const ENTITY_TABLES = ['conversations', 'resources', 'messages', 'turns', 'snapshots', 'summaries', 'memories', 'folds', 'jobs', 'tools', 'traces', 'attachments'];
export const UNIT = Symbol('sqlite-unit');
export const SECRET_SCHEMA = Object.freeze({ version: 1, containsCredentials: true, purpose: 'internal-backup' });
export const STORAGE_VERSION = '3';

export function initializeDatabase(db) {
    const tables = db.prepare('SELECT name FROM sqlite_master WHERE type=\'table\' AND name NOT LIKE \'sqlite_%\'').all();
    if (tables.length) {
        invariant(tables.some(table => table.name === 'metadata'), 'schema-version', 'Unsupported storage schema', 409);
        const existing = db.prepare('SELECT value FROM metadata WHERE key=\'storageVersion\'').get();
        invariant(existing?.value === STORAGE_VERSION, 'schema-version', 'Unsupported storage schema', 409);
    }
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA wal_autocheckpoint=1000; PRAGMA journal_size_limit=67108864;');
    db.exec('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.exec('BEGIN IMMEDIATE');
    try {
        for (const table of ENTITY_TABLES) {
            db.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, conversation_id TEXT, data TEXT NOT NULL CHECK(json_valid(data)));
                CREATE INDEX IF NOT EXISTS ${table}_conversation ON ${table}(conversation_id)`);
        }
        db.exec(`CREATE TABLE IF NOT EXISTS events (
            conversation_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq > 0), event_id TEXT NOT NULL UNIQUE,
            data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(conversation_id, seq));
            CREATE UNIQUE INDEX IF NOT EXISTS turns_request ON turns(conversation_id, json_extract(data, '$.clientRequestId'));
            CREATE UNIQUE INDEX IF NOT EXISTS jobs_fingerprint ON jobs(json_extract(data, '$.fingerprint'));
            CREATE UNIQUE INDEX IF NOT EXISTS tools_call ON tools(conversation_id, json_extract(data, '$.turnId'), COALESCE(json_extract(data, '$.memberRunId'), ''), json_extract(data, '$.toolCallId'));`);
        db.exec(`CREATE TABLE IF NOT EXISTS trace_streams (
            trace_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, turn_id TEXT, status TEXT, next_seq INTEGER NOT NULL DEFAULT 1);
            CREATE TABLE IF NOT EXISTS trace_events (
            trace_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(trace_id,seq));`);
        db.prepare('INSERT OR IGNORE INTO metadata VALUES (\'storageVersion\', ?)').run(STORAGE_VERSION);
        db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
}

const dbStateCache = new WeakMap();
function dbState(db) {
    let entry = dbStateCache.get(db);
    if (!entry) {
        entry = { statements: new Map(), metaCache: new Map(), dataVersion: null };
        dbStateCache.set(db, entry);
    }
    return entry;
}
export function invalidateDbCache(db) {
    const entry = dbStateCache.get(db);
    if (entry) {
        entry.metaCache.clear();
        entry.dataVersion = null;
    }
}
function prepare(db, sql) {
    const { statements } = dbState(db);
    let stmt = statements.get(sql);
    if (!stmt) {
        stmt = db.prepare(sql);
        statements.set(sql, stmt);
    }
    return stmt;
}

const CONVERSATION_META_SQL = `SELECT
    json_extract(data, '$.activeTurnId') AS activeTurnId,
    json_extract(data, '$.contentRevision') AS contentRevision,
    json_extract(data, '$.memoryRevision') AS memoryRevision
FROM conversations WHERE id=?`;

const CONVERSATION_SUMMARIES_SQL = `SELECT
    c.id AS id,
    json_extract(c.data, '$.title') AS title,
    json_extract(c.data, '$.createdAt') AS createdAt,
    json_extract(c.data, '$.contentRevision') AS contentRevision,
    json_extract(c.data, '$.memoryRevision') AS memoryRevision,
    json_extract(c.data, '$.activeTurnId') AS activeTurnId,
    CASE WHEN json_type(c.data, '$.settings.writing') = 'object'
        THEN json_extract(c.data, '$.settings.writing.version')
        ELSE NULL
    END AS writingVersion,
    CASE WHEN json_type(c.data, '$.settings.writing') = 'object'
        THEN json_extract(c.data, '$.settings.writing.kind')
        ELSE NULL
    END AS writingKind,
    CASE WHEN json_type(c.data, '$.settings.writing') = 'object'
        THEN json_extract(c.data, '$.settings.writing.activeSceneId')
        ELSE NULL
    END AS activeSceneId,
    CASE WHEN json_type(c.data, '$.settings.writing') = 'object'
          AND json_type(c.data, '$.settings.writing.scenes') = 'array'
        THEN json_array_length(c.data, '$.settings.writing.scenes')
        ELSE 0
    END AS sceneCount,
    CASE WHEN json_type(c.data, '$.settings.writing') = 'object'
          AND json_type(c.data, '$.settings.writing.scenes') = 'array'
        THEN (
            SELECT CASE WHEN s.type = 'object' THEN json_extract(s.value, '$.title') END
            FROM json_each(c.data, '$.settings.writing.scenes') AS s
            WHERE s.type = 'object'
              AND CASE WHEN s.type = 'object' THEN json_extract(s.value, '$.id') END = json_extract(c.data, '$.settings.writing.activeSceneId')
            LIMIT 1
        )
        ELSE NULL
    END AS activeSceneTitle,
    CASE WHEN json_type(c.data, '$.settings.writing') = 'object'
        THEN octet_length(json_extract(c.data, '$.settings.writing'))
        ELSE 0
    END AS writingBytes
FROM conversations AS c
ORDER BY c.rowid`;

const TERMINAL_TURNS_SQL = `SELECT
    t.id AS turnId,
    t.conversation_id AS conversationId,
    json_extract(t.data, '$.snapshotId') AS snapshotId,
    CASE WHEN json_extract(t.data, '$.type') = 'auxiliary'
          AND json_type(t.data, '$.request.writingTask') IS NOT NULL
        THEN 1
        ELSE 0
    END AS isWritingTurn
FROM turns AS t
WHERE t.conversation_id = ?
  AND json_extract(t.data, '$.status') IN ('completed', 'failed', 'stopped', 'interrupted')
ORDER BY t.rowid ASC`;

/** A transaction-local identity map: load records on demand and write only changed records. */
export function unitOfWork(db) {
    const stateEntry = dbState(db);
    const { metaCache } = stateEntry;
    const tracked = [];
    const scoped = {};
    const state = { schemaVersion: 1 };
    let conversationsCache;
    let conversationsRemoved;
    for (const table of ENTITY_TABLES) {
        const cache = Object.create(null);
        const originals = new Map();
        const originalTraceEvents = new Map();
        const removed = new Set();
        if (table === 'conversations') {
            conversationsCache = cache;
            conversationsRemoved = removed;
        }
        const fetch = prepare(db, `SELECT data FROM ${table} WHERE id=?`);
        const keys = prepare(db, `SELECT id FROM ${table} ORDER BY rowid`);
        const scopedKeys = prepare(db, `SELECT id FROM ${table} WHERE conversation_id=? ORDER BY rowid`);
        const load = key => {
            if (removed.has(key)) return undefined;
            if (Object.hasOwn(cache, key)) return cache[key];
            const row = fetch.get(key);
            if (!row) return undefined;
            originals.set(key, row.data);
            const value = JSON.parse(row.data);
            if (table === 'traces') {
                const rows = prepare(db, 'SELECT data FROM trace_events WHERE trace_id=? ORDER BY seq').all(key);
                originalTraceEvents.set(key, rows.map(r => r.data));
                if (rows.length || Object.hasOwn(value, 'events')) value.events = rows.map(r => JSON.parse(r.data));
            }
            return cache[key] = value;
        };
        const map = new Proxy(cache, {
            get: (_, key) => typeof key === 'string' ? load(key) : undefined,
            getOwnPropertyDescriptor: (_, key) => load(key) === undefined ? undefined : { configurable: true, enumerable: true, writable: true, value: cache[key] },
            ownKeys: () => [...new Set([...keys.all().map(row => row.id), ...Object.keys(cache)])].filter(key => !removed.has(key)),
            set: (_, key, value) => { load(key); removed.delete(key); cache[key] = value; return true; },
            deleteProperty: (_, key) => { load(key); removed.add(key); delete cache[key]; return true; },
        });
        state[table] = map;
        scoped[table] = cid => [...new Set([...scopedKeys.all(cid).map(row => row.id), ...Object.keys(cache)])].filter(key => !removed.has(key)).map(load).filter(value => value?.conversationId === cid);
        const upsert = prepare(db, `INSERT INTO ${table}(id,conversation_id,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id,data=excluded.data`);
        const remove = prepare(db, `DELETE FROM ${table} WHERE id=?`);
        tracked.push(() => {
            if (!removed.size && !Object.keys(cache).length) return;
            for (const key of removed) {
                if (table === 'traces') {
                    prepare(db, 'DELETE FROM trace_events WHERE trace_id=?').run(key);
                    prepare(db, 'DELETE FROM trace_streams WHERE trace_id=?').run(key);
                    originalTraceEvents.delete(key);
                }
                remove.run(key); originals.delete(key);
                if (table === 'conversations') metaCache.delete(key);
            }
            removed.clear();
            for (const [key, value] of Object.entries(cache)) {
                const json = JSON.stringify(table === 'traces' && Object.hasOwn(value, 'events') ? { ...value, events: [] } : value);
                const changed = json !== originals.get(key);
                if (changed) {
                    upsert.run(key, value.conversationId ?? (table === 'conversations' ? key : null), json);
                    originals.set(key, json);
                    if (table === 'conversations') {
                        metaCache.set(key, {
                            activeTurnId: value.activeTurnId ?? null,
                            contentRevision: value.contentRevision,
                            memoryRevision: value.memoryRevision,
                        });
                    }
                }
                if (table === 'traces') {
                    const events = (value.events ?? []).map(e => JSON.stringify(e));
                    const previous = originalTraceEvents.get(key) ?? [];
                    let prefix = 0;
                    while (prefix < previous.length && prefix < events.length && previous[prefix] === events[prefix]) prefix++;
                    if (prefix < previous.length) prepare(db, 'DELETE FROM trace_events WHERE trace_id=? AND seq>?').run(key, prefix);
                    const insert = prepare(db, 'INSERT INTO trace_events(trace_id,seq,data) VALUES(?,?,?)');
                    for (let i = prefix; i < events.length; i++) insert.run(key, i + 1, events[i]);
                    originalTraceEvents.set(key, events);
                    if (changed || prefix !== previous.length || prefix !== events.length) prepare(db, `INSERT INTO trace_streams(trace_id,conversation_id,turn_id,status,next_seq) VALUES(?,?,?,?,?)
                        ON CONFLICT(trace_id) DO UPDATE SET status=excluded.status,next_seq=excluded.next_seq`).run(key, value.conversationId, value.turnId ?? null, value.detailsPrunedAt ? 'pruned' : value.status ?? null, events.length + 1);
                }
            }
        });
    }
    // Event lists are loaded only for exports/deletes. Streaming appends never read historical events.
    const eventCache = Object.create(null);
    const eventOriginals = new Map();
    const eventRemoved = new Set();
    const loadEvents = cid => {
        if (eventRemoved.has(cid)) return undefined;
        if (Object.hasOwn(eventCache, cid)) return eventCache[cid];
        const rows = prepare(db, 'SELECT data FROM events WHERE conversation_id=? ORDER BY seq').all(cid);
        if (!rows.length) return undefined;
        const list = rows.map(row => JSON.parse(row.data));
        eventOriginals.set(cid, new Map(list.map(e => [e.seq, JSON.stringify(e)])));
        return eventCache[cid] = list;
    };
    state.events = new Proxy(eventCache, {
        get: (_, key) => typeof key === 'string' ? loadEvents(key) : undefined,
        getOwnPropertyDescriptor: (_, key) => loadEvents(key) === undefined ? undefined : { configurable: true, enumerable: true, writable: true, value: eventCache[key] },
        ownKeys: () => [...new Set([...prepare(db, 'SELECT DISTINCT conversation_id FROM events').all().map(row => row.conversation_id), ...Object.keys(eventCache)])].filter(cid => !eventRemoved.has(cid)),
        set: (_, key, value) => { loadEvents(key); eventRemoved.delete(key); eventCache[key] = value; return true; },
        deleteProperty: (_, key) => { eventRemoved.add(key); delete eventCache[key]; return true; },
    });
    const append = prepare(db, 'INSERT INTO events(conversation_id,seq,event_id,data) VALUES(?,?,?,?)');
    const latestSeqStmt = prepare(db, 'SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE conversation_id=?');
    const conversationMetaStmt = prepare(db, CONVERSATION_META_SQL);
    const conversationIdsStmt = prepare(db, 'SELECT id FROM conversations ORDER BY rowid');
    const conversationSummariesStmt = prepare(db, CONVERSATION_SUMMARIES_SQL);
    const terminalTurnsStmt = prepare(db, TERMINAL_TURNS_SQL);
    const dataVersionStmt = prepare(db, 'PRAGMA data_version');
    let versionChecked = false;
    const syncMetaCache = () => {
        if (versionChecked) return;
        versionChecked = true;
        const ver = Number(dataVersionStmt.get().data_version);
        if (stateEntry.dataVersion !== ver) {
            metaCache.clear();
            stateEntry.dataVersion = ver;
        }
    };
    state[UNIT] = {
        conversationMeta: cid => {
            if (conversationsRemoved.has(cid)) return undefined;
            if (Object.hasOwn(conversationsCache, cid)) {
                const cached = conversationsCache[cid];
                return {
                    activeTurnId: cached.activeTurnId ?? null,
                    contentRevision: cached.contentRevision,
                    memoryRevision: cached.memoryRevision,
                };
            }
            syncMetaCache();
            const cachedMeta = metaCache.get(cid);
            if (cachedMeta) return { ...cachedMeta };
            const row = conversationMetaStmt.get(cid);
            if (!row) return undefined;
            const meta = {
                activeTurnId: row.activeTurnId ?? null,
                contentRevision: Number(row.contentRevision),
                memoryRevision: Number(row.memoryRevision),
            };
            metaCache.set(cid, meta);
            return { ...meta };
        },
        conversationIds: () => [...new Set([...conversationIdsStmt.all().map(row => row.id), ...Object.keys(conversationsCache)])].filter(id => !conversationsRemoved.has(id)),
        prunableSnapshotCandidates: (cid, retainRecent = 50) => {
            const rows = terminalTurnsStmt.all(cid);
            if (rows.length <= retainRecent) return [];
            return rows.slice(0, rows.length - retainRecent).map(row => ({
                turnId: row.turnId,
                conversationId: row.conversationId,
                snapshotId: row.snapshotId,
                isWritingTurn: Boolean(row.isWritingTurn),
            }));
        },
        latestSeq: cid => Number(latestSeqStmt.get(cid).seq),
        listConversationSummaries: () => conversationSummariesStmt.all().map(row => ({
            id: row.id,
            title: row.title ?? '',
            createdAt: row.createdAt ?? null,
            contentRevision: Number(row.contentRevision ?? 0),
            memoryRevision: Number(row.memoryRevision ?? 0),
            activeTurnId: row.activeTurnId ?? null,
            writingVersion: row.writingVersion ?? null,
            writingKind: row.writingKind ?? null,
            activeSceneId: row.activeSceneId ?? null,
            sceneCount: row.sceneCount == null ? 0 : Number(row.sceneCount),
            activeSceneTitle: row.activeSceneTitle ?? null,
            writingBytes: Number(row.writingBytes ?? 0),
        })),
        appendTraceEvent: (traceId, event) => {
            const stream = prepare(db, 'SELECT status,next_seq FROM trace_streams WHERE trace_id=?').get(traceId);
            invariant(stream, 'not-found', 'Trace not found', 404);
            invariant(stream.status === 'running', 'trace-finalized', 'Trace does not accept more events', 409);
            prepare(db, 'INSERT INTO trace_events(trace_id,seq,data) VALUES(?,?,?)').run(traceId, stream.next_seq, JSON.stringify(event));
            prepare(db, 'UPDATE trace_streams SET next_seq=next_seq+1 WHERE trace_id=?').run(traceId);
            return { traceId, seq: stream.next_seq };
        },
        nextSeq: cid => Number(latestSeqStmt.get(cid).seq) + 1,
        appendEvent: e => append.run(e.conversationId, e.seq, e.eventId, JSON.stringify(e)),
        events: (cid, after) => prepare(db, 'SELECT data FROM events WHERE conversation_id=? AND seq>? ORDER BY seq').all(cid, after).map(row => JSON.parse(row.data)),
        values: (table, cid) => scoped[table](cid),
        isEmpty: () => [...ENTITY_TABLES, 'events', 'trace_streams', 'trace_events'].every(table => !prepare(db, `SELECT 1 FROM ${table} LIMIT 1`).get()),
        flush: () => {
            for (const commit of tracked) commit();
            for (const cid of eventRemoved) { prepare(db, 'DELETE FROM events WHERE conversation_id=?').run(cid); eventOriginals.delete(cid); }
            eventRemoved.clear();
            for (const [cid, list] of Object.entries(eventCache)) for (const e of list) {
                if (eventOriginals.get(cid)?.get(e.seq) !== JSON.stringify(e)) { append.run(cid, e.seq, e.eventId, JSON.stringify(e)); if (!eventOriginals.has(cid)) eventOriginals.set(cid, new Map()); eventOriginals.get(cid).set(e.seq, JSON.stringify(e)); }
            }
        },
    };
    return state;
}

export function materialize(state) {
    return { schemaVersion: state.schemaVersion, secretSchema: { ...SECRET_SCHEMA },
        ...Object.fromEntries([...ENTITY_TABLES, 'events'].map(table => [table, Object.fromEntries(Object.entries(state[table]))])) };
}
