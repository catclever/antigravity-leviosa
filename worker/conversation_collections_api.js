/**
 * Antigravity Conversation Collections Persistence & Enrichment Worker API
 * Path: worker/conversation_collections_api.js
 * Task ID: conversation_collections_backend_and_archive_exemption_118
 *
 * Persists user-favorited conversations and pinned-conversation snapshots atomically
 * on disk (~/.gemini/antigravity/conversation_collections.json) so collections survive
 * Language Server restarts and TaiChi `nocache=1` module reloads.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isStrictUuid(id) {
    return typeof id === 'string' && STRICT_UUID_RE.test(id.trim());
}

function normalizeUuid(id) {
    return isStrictUuid(id) ? id.trim().toLowerCase() : null;
}

function resolveCollectionsPath() {
    return (
        process.env.LEVIOSA_TEST_CONVERSATION_COLLECTIONS_PATH ||
        path.join(os.homedir(), '.gemini/antigravity/conversation_collections.json')
    );
}

function safeDecodeParam(val) {
    if (typeof val !== 'string') return '';
    if (!val.includes('%')) return val;
    try {
        return decodeURIComponent(val);
    } catch (_err) {
        return val;
    }
}

function decodePayloadB64(b64Str) {
    if (typeof b64Str !== 'string' || !b64Str.trim()) return null;
    const raw = b64Str.trim();
    const candidates = [raw];
    if (raw.includes('%')) {
        try {
            const decodedUri = decodeURIComponent(raw);
            if (decodedUri && decodedUri !== raw) candidates.push(decodedUri);
        } catch (_err) {
            // Ignore malformed URI percent-encoding
        }
    }

    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (const cand of candidates) {
        try {
            let normalized = cand.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
            const padMod = normalized.length % 4;
            if (padMod === 1) continue;
            if (padMod === 2) normalized += '==';
            else if (padMod === 3) normalized += '=';
            if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) continue;
            const bytes = Buffer.from(normalized, 'base64');
            const jsonStr = decoder.decode(bytes);
            return JSON.parse(jsonStr);
        } catch (_err) {
            // Try next candidate or fall through to null
        }
    }
    return null;
}

function normalizeIsoOrNull(val) {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? trimmed : null;
}

function normalizeFavoriteTag(rawTag) {
    if (typeof rawTag !== 'string') return '';
    return rawTag.trim().replace(/\s+/g, ' ').slice(0, 24);
}

function normalizeFavorites(rawFavorites, fallbackIso) {
    if (!Array.isArray(rawFavorites)) return [];
    const seen = new Set();
    const out = [];
    const defaultIso = fallbackIso || new Date().toISOString();

    for (const entry of rawFavorites) {
        if (!entry) continue;
        let rawId = '';
        let title = '';
        let project = '';
        let note = '';
        let tag = '';
        let addedAt = null;
        let hidden = false;

        if (typeof entry === 'string') {
            rawId = entry;
        } else if (typeof entry === 'object' && !Array.isArray(entry)) {
            rawId = entry.id !== undefined ? entry.id : entry.uuid;
            title = typeof entry.title === 'string' ? entry.title.trim() : '';
            project = typeof entry.project === 'string' ? entry.project.trim() : '';
            note = typeof entry.note === 'string' ? entry.note.trim() : '';
            tag = normalizeFavoriteTag(entry.tag);
            addedAt = normalizeIsoOrNull(entry.addedAt);
            hidden = parseExplicitBoolean(entry.hidden) === true;
        } else {
            continue;
        }

        const id = normalizeUuid(rawId);
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const normalizedEntry = {
            id,
            title,
            project,
            note,
            addedAt: addedAt || defaultIso
        };
        if (tag) {
            normalizedEntry.tag = tag;
        }
        if (hidden) {
            normalizedEntry.hidden = true;
        }
        out.push(normalizedEntry);
    }

    return out;
}

function normalizeUuidList(rawIds) {
    if (!Array.isArray(rawIds)) return [];
    const seen = new Set();
    const out = [];
    for (const rawId of rawIds) {
        const id = normalizeUuid(rawId);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

function normalizePinnedSnapshot(rawPinned, fallbackUpdatedAt = null) {
    const obj = rawPinned && typeof rawPinned === 'object' && !Array.isArray(rawPinned) ? rawPinned : {};
    const ids = Array.isArray(rawPinned) ? normalizeUuidList(rawPinned) : normalizeUuidList(obj.ids);
    const updatedAt = normalizeIsoOrNull(obj.updatedAt) || (ids.length > 0 ? fallbackUpdatedAt : null);
    return {
        updatedAt,
        ids
    };
}

function normalizeHiddenProjects(rawHiddenProjects) {
    if (!Array.isArray(rawHiddenProjects)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawHiddenProjects) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

function createEmptyCollections() {
    return {
        version: 1,
        updatedAt: null,
        favorites: [],
        pinnedSnapshot: {
            updatedAt: null,
            ids: []
        },
        hiddenProjects: []
    };
}

function normalizeCollections(raw, fallbackIso = null) {
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const updatedAt = normalizeIsoOrNull(obj.updatedAt) || fallbackIso || null;
    return {
        version: 1,
        updatedAt,
        favorites: normalizeFavorites(obj.favorites, updatedAt || new Date().toISOString()),
        pinnedSnapshot: normalizePinnedSnapshot(obj.pinnedSnapshot, updatedAt),
        hiddenProjects: normalizeHiddenProjects(obj.hiddenProjects)
    };
}

function formatCollectionsPayload(collections) {
    return {
        favorites: collections.favorites,
        pinnedSnapshot: collections.pinnedSnapshot,
        hiddenProjects: collections.hiddenProjects
    };
}

function parseExplicitBoolean(val) {
    if (val === undefined || val === null) return null;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') {
        if (val === 1) return true;
        if (val === 0) return false;
        return null;
    }
    if (typeof val === 'string') {
        const norm = safeDecodeParam(val).trim().toLowerCase();
        if (norm === '1' || norm === 'true') return true;
        if (norm === '0' || norm === 'false') return false;
    }
    return null;
}

function readCollectionsWithMeta(filePath = resolveCollectionsPath()) {
    try {
        if (!fs.existsSync(filePath)) {
            return {
                exists: false,
                collections: createEmptyCollections()
            };
        }
        const raw = fs.readFileSync(filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {
                exists: false,
                collections: createEmptyCollections()
            };
        }
        return {
            exists: true,
            collections: normalizeCollections(parsed, null)
        };
    } catch (_err) {
        return {
            exists: false,
            collections: createEmptyCollections()
        };
    }
}

function readCollections(filePath = resolveCollectionsPath()) {
    return readCollectionsWithMeta(filePath).collections;
}

function writeCollectionsAtomic(filePathOrData, maybeData) {
    let filePath;
    let data;
    if (typeof filePathOrData === 'string') {
        filePath = filePathOrData;
        data = maybeData;
    } else {
        filePath = resolveCollectionsPath();
        data = filePathOrData;
    }

    const nowIso = new Date().toISOString();
    const normalized = normalizeCollections(data, nowIso);
    const record = {
        version: 1,
        updatedAt: normalized.updatedAt || nowIso,
        favorites: normalized.favorites,
        pinnedSnapshot: normalized.pinnedSnapshot,
        hiddenProjects: normalized.hiddenProjects
    };

    const parentDir = path.dirname(filePath);
    if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
    }

    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
        fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), 'utf-8');
        fs.renameSync(tmpPath, filePath);
    } catch (err) {
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch (_cleanupErr) {}
        throw err;
    }
    return record;
}

function parseUuidInputs(input) {
    const ids = new Set();
    const collect = (val) => {
        if (!val) return;
        if (Array.isArray(val)) {
            for (const item of val) collect(item);
            return;
        }
        if (typeof val === 'string') {
            for (const part of val.split(',')) {
                const norm = normalizeUuid(part);
                if (norm) ids.add(norm);
            }
        }
    };
    collect(input);
    return ids;
}

function removeFromFavorites(uuidOrUuids, options = {}) {
    const filePath = options.filePath || resolveCollectionsPath();
    const alsoUnpinSnapshot = Boolean(options.alsoUnpinSnapshot);
    const targetIds = parseUuidInputs(uuidOrUuids);

    const { exists, collections } = readCollectionsWithMeta(filePath);
    if (targetIds.size === 0 || !exists) {
        return {
            removed: false,
            removedFavorites: false,
            removedIds: [],
            collections
        };
    }

    const removedIds = [];
    const nextFavorites = [];
    for (const fav of collections.favorites) {
        if (targetIds.has(fav.id)) {
            removedIds.push(fav.id);
        } else {
            nextFavorites.push(fav);
        }
    }

    let nextPinnedSnapshot = collections.pinnedSnapshot;
    let removedPinned = false;
    if (alsoUnpinSnapshot && Array.isArray(collections.pinnedSnapshot.ids)) {
        const filteredPinned = collections.pinnedSnapshot.ids.filter(id => !targetIds.has(id));
        if (filteredPinned.length !== collections.pinnedSnapshot.ids.length) {
            removedPinned = true;
            nextPinnedSnapshot = {
                updatedAt: new Date().toISOString(),
                ids: filteredPinned
            };
        }
    }

    const removedFavorites = removedIds.length > 0;
    const changed = removedFavorites || removedPinned;
    if (!changed) {
        return {
            removed: false,
            removedFavorites: false,
            removedIds: [],
            collections
        };
    }

    const nowIso = new Date().toISOString();
    const written = writeCollectionsAtomic(filePath, {
        version: 1,
        updatedAt: nowIso,
        favorites: nextFavorites,
        pinnedSnapshot: nextPinnedSnapshot,
        hiddenProjects: collections.hiddenProjects
    });

    return {
        removed: true,
        removedFavorites,
        removedIds,
        collections: written
    };
}

function formatRelativeTime(dateStr) {
    if (!dateStr) return '';
    try {
        const normalized = String(dateStr).trim();
        const isoStr = normalized.includes('T')
            ? (/[zZ]|[+\-]\d{2}:?\d{2}$/.test(normalized) ? normalized : normalized + 'Z')
            : normalized.replace(' ', 'T') + 'Z';
        const utcDate = new Date(isoStr);
        if (isNaN(utcDate.getTime())) return '';
        const diffMs = Date.now() - utcDate.getTime();
        const diffSec = Math.floor(diffMs / 1000);

        if (diffSec < 60) return 'now';
        const diffMin = Math.floor(diffSec / 60);
        if (diffMin < 60) return `${diffMin}m`;
        const diffHours = Math.floor(diffMin / 60);
        if (diffHours < 24) return `${diffHours}h`;
        const diffDays = Math.floor(diffHours / 24);
        if (diffDays < 30) return `${diffDays}d`;
        const diffMonths = Math.floor(diffDays / 30);
        return `${diffMonths}mo`;
    } catch (_e) {
        return '';
    }
}

function formatIsoToSqliteUtc(isoStr) {
    if (!isoStr) return '';
    try {
        const d = new Date(isoStr);
        if (isNaN(d.getTime())) return '';
        return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, '');
    } catch (_e) {
        return '';
    }
}

function extractProjectNameOrNull(workspaceUrisRaw) {
    if (!workspaceUrisRaw) return null;
    try {
        const uris = JSON.parse(workspaceUrisRaw);
        if (Array.isArray(uris) && uris.length > 0) {
            const first = uris[0];
            if (typeof first === 'string' && first.trim()) {
                const lastSeg = first.split('/').filter(Boolean).pop();
                if (lastSeg) {
                    const clean = decodeURIComponent(lastSeg);
                    if (clean) return clean;
                }
            }
        }
    } catch (_e) {}
    return null;
}

function deriveConversationTitle(title, preview) {
    if (title && String(title).trim() && String(title).trim() !== 'Untitled Conversation') {
        return String(title).trim();
    }
    if (!preview || !String(preview).trim()) {
        return '';
    }
    const p = String(preview).trim();
    const taskMatch = p.match(/(?:Execute\s+)?Task\s+(?:ID:\s*)?([a-zA-Z0-9_\-]+)/i);
    if (taskMatch) {
        return `Task: ${taskMatch[1]}`;
    }
    const goalMatch = p.match(/^\/goal\s+([^\r\n]+)/i);
    if (goalMatch) {
        return `/goal ${goalMatch[1].slice(0, 35)}`;
    }
    const firstLine = p.split(/[\r\n]+/)[0].trim();
    return firstLine.slice(0, 45) || '';
}

async function scanConvUuidSet(dirPath) {
    try {
        const fnames = await fs.promises.readdir(dirPath);
        const set = new Set();
        for (const fname of fnames) {
            if (fname.endsWith('.db') || fname.endsWith('.pb')) {
                const stem = fname.slice(0, -3).toLowerCase();
                if (isStrictUuid(stem)) set.add(stem);
            }
        }
        return { ok: true, set };
    } catch (_err) {
        return { ok: false, set: new Set() };
    }
}

async function queryFavoritesFromSqlite(dbPath, ids) {
    const map = new Map();
    if (!dbPath || !fs.existsSync(dbPath) || !ids || ids.length === 0) return map;

    const quotedIds = ids.map(id => `'${id.replace(/'/g, "''")}'`).join(',');
    const fullSql = `
        SELECT
            LOWER(cs.conversation_id) AS conversation_id,
            COALESCE(cs.title, '') AS title,
            COALESCE(cs.status, '') AS status,
            COALESCE(CAST(cs.not_fully_idle AS TEXT), '0') AS not_fully_idle,
            COALESCE(cs.workspace_uris, '') AS workspace_uris,
            datetime(cs.last_modified_time) AS last_mod,
            COALESCE(fts.archived, 0) AS archived,
            SUBSTR(COALESCE(cs.preview, ''), 1, 120) AS preview
        FROM conversation_summaries cs
        LEFT JOIN (
            SELECT LOWER(conversation_id) AS cid, MAX(CAST(archived AS INTEGER)) AS archived
            FROM conversations_fts
            GROUP BY LOWER(conversation_id)
        ) fts ON LOWER(cs.conversation_id) = fts.cid
        WHERE LOWER(cs.conversation_id) IN (${quotedIds});
    `;

    let stdout = '';
    try {
        const res = await execFileAsync('sqlite3', ['-json', dbPath, fullSql], {
            encoding: 'utf-8',
            timeout: 5000,
            maxBuffer: 10 * 1024 * 1024
        });
        stdout = res.stdout || '';
    } catch (err) {
        const msg = err && err.message ? err.message : '';
        if (msg.includes('conversations_fts')) {
            const fallbackSql = `
                SELECT
                    LOWER(cs.conversation_id) AS conversation_id,
                    COALESCE(cs.title, '') AS title,
                    COALESCE(cs.status, '') AS status,
                    COALESCE(CAST(cs.not_fully_idle AS TEXT), '0') AS not_fully_idle,
                    COALESCE(cs.workspace_uris, '') AS workspace_uris,
                    datetime(cs.last_modified_time) AS last_mod,
                    0 AS archived,
                    SUBSTR(COALESCE(cs.preview, ''), 1, 120) AS preview
                FROM conversation_summaries cs
                WHERE LOWER(cs.conversation_id) IN (${quotedIds});
            `;
            try {
                const res = await execFileAsync('sqlite3', ['-json', dbPath, fallbackSql], {
                    encoding: 'utf-8',
                    timeout: 5000,
                    maxBuffer: 10 * 1024 * 1024
                });
                stdout = res.stdout || '';
            } catch (_fallbackErr) {
                return map;
            }
        } else {
            return map;
        }
    }

    const trimmed = stdout.trim();
    if (!trimmed) return map;
    try {
        const rows = JSON.parse(trimmed);
        if (Array.isArray(rows)) {
            for (const row of rows) {
                if (row && row.conversation_id) {
                    map.set(String(row.conversation_id).toLowerCase(), row);
                }
            }
        }
    } catch (_parseErr) {}
    return map;
}

async function handleListFavorites(collections) {
    const favorites = collections.favorites || [];
    const pinnedIds = (collections.pinnedSnapshot && Array.isArray(collections.pinnedSnapshot.ids))
        ? collections.pinnedSnapshot.ids
        : [];
    const pinnedSet = new Set(pinnedIds);

    if (favorites.length === 0) {
        return {
            success: true,
            total: 0,
            visibleCount: 0,
            hiddenCount: 0,
            items: [],
            pinnedIds
        };
    }

    const workspaceRoot = process.env.AGY_WORKSPACE_ROOT || path.join(os.homedir(), '.gemini/antigravity');
    const cliRoot = process.env.AGY_CLI_ROOT || path.join(os.homedir(), '.gemini', 'antigravity-cli');
    const dbPath = process.env.LEVIOSA_TEST_DB_PATH || path.join(workspaceRoot, 'conversation_summaries.db');
    const cliDbPath = process.env.LEVIOSA_TEST_CLI_DB_PATH || path.join(cliRoot, 'conversation_summaries.db');
    const archivesIndexPath = process.env.AGY_ARCHIVES_INDEX || (
        process.env.AGY_ARCHIVES_DIR
            ? path.join(process.env.AGY_ARCHIVES_DIR, 'archive_index.json')
            : path.join(__dirname, '..', 'web', 'archives', 'archive_index.json')
    );

    const favIds = favorites.map(f => f.id);
    const ideConvDir = path.join(workspaceRoot, 'conversations');
    const cliConvDir = process.env.AGY_CLI_CONVERSATIONS_DIR || path.join(cliRoot, 'conversations');

    const [ideRowsMap, cliRowsMap, ideConvRes, cliConvRes, archiveIndex] = await Promise.all([
        queryFavoritesFromSqlite(dbPath, favIds),
        queryFavoritesFromSqlite(cliDbPath, favIds),
        scanConvUuidSet(ideConvDir),
        scanConvUuidSet(cliConvDir),
        fs.promises.readFile(archivesIndexPath, 'utf-8')
            .then(raw => {
                const parsed = JSON.parse(raw);
                return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
            })
            .catch(() => null)
    ]);

    const convDirScanned = ideConvRes.ok || cliConvRes.ok;
    const localConvSet = new Set([...ideConvRes.set, ...cliConvRes.set]);

    const items = favorites.map(fav => {
        const id = fav.id;
        const dbRow = ideRowsMap.get(id) || cliRowsMap.get(id) || null;
        const archEntry = archiveIndex ? (archiveIndex[id] || archiveIndex[id.toUpperCase()] || null) : null;
        const hasDeepArchive = Boolean(archEntry && typeof archEntry === 'object' && archEntry.deepArchive);
        const hasLocalData = !convDirScanned || localConvSet.has(id);

        const isColdArchived = hasDeepArchive && (!dbRow || !hasLocalData);
        const localEvicted = isColdArchived ? Boolean(archEntry.deepArchive.localEvicted) : false;

        let title = '';
        if (dbRow) {
            title = deriveConversationTitle(dbRow.title, dbRow.preview);
        }
        if (!title && archEntry && archEntry.title && archEntry.title !== 'Unknown Title' && archEntry.title !== 'Unknown') {
            title = String(archEntry.title).trim();
        }
        if (!title && archEntry && archEntry.sqliteMeta && archEntry.sqliteMeta.title) {
            title = deriveConversationTitle(archEntry.sqliteMeta.title, archEntry.sqliteMeta.preview);
        }
        if (!title) {
            title = fav.title || (isColdArchived ? `Cold Archive (${id.slice(0, 8)})` : 'Untitled Conversation');
        }

        let project = '';
        if (dbRow) {
            project = extractProjectNameOrNull(dbRow.workspace_uris) || '';
        }
        if (!project && archEntry && archEntry.project && archEntry.project !== 'Unknown Project' && archEntry.project !== 'Unknown') {
            project = String(archEntry.project).trim();
        }
        if (!project && archEntry && archEntry.sqliteMeta && archEntry.sqliteMeta.workspace_uris) {
            project = extractProjectNameOrNull(archEntry.sqliteMeta.workspace_uris) || '';
        }
        if (!project) {
            project = fav.project || 'General';
        }

        const isRunning = dbRow
            ? (dbRow.status === 'CASCADE_RUN_STATUS_RUNNING' || String(dbRow.not_fully_idle) === '1')
            : false;

        const archived = isColdArchived
            ? true
            : (dbRow ? String(dbRow.archived).trim() === '1' : false);

        let lastModTime = '';
        if (isColdArchived && archEntry.deepArchive.timestamp) {
            lastModTime = formatIsoToSqliteUtc(archEntry.deepArchive.timestamp);
        }
        if (!lastModTime && dbRow && dbRow.last_mod) {
            lastModTime = String(dbRow.last_mod);
        }
        if (!lastModTime && fav.addedAt) {
            lastModTime = formatIsoToSqliteUtc(fav.addedAt);
        }

        return {
            id,
            title,
            project,
            note: fav.note || '',
            tag: normalizeFavoriteTag(fav.tag || ''),
            addedAt: fav.addedAt,
            hidden: Boolean(fav.hidden),
            isRunning,
            archived,
            coldArchived: isColdArchived,
            localEvicted,
            lastModTime,
            relativeTime: formatRelativeTime(lastModTime),
            isPinned: pinnedSet.has(id)
        };
    });

    const visibleCount = items.filter(i => !i.hidden).length;
    const hiddenCount = items.filter(i => Boolean(i.hidden)).length;

    return {
        success: true,
        total: items.length,
        visibleCount,
        hiddenCount,
        items,
        pinnedIds
    };
}

async function handleConversationCollections(query = {}) {
    try {
        const rawAction = query && typeof query === 'object' ? safeDecodeParam(query.action || '') : '';
        const action = String(rawAction || '').trim() || 'get';
        const filePath = resolveCollectionsPath();

        if (action === 'get') {
            const { exists, collections } = readCollectionsWithMeta(filePath);
            return {
                success: true,
                exists,
                collections: formatCollectionsPayload(collections),
                hiddenProjects: collections.hiddenProjects,
                updatedAt: collections.updatedAt
            };
        }

        if (action === 'save') {
            const decoded = decodePayloadB64(query && query.payload_b64);
            if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
                return {
                    success: false,
                    error: 'Missing or invalid payload_b64'
                };
            }
            const nowIso = new Date().toISOString();
            const existing = readCollectionsWithMeta(filePath);
            const nextFavorites = decoded.favorites !== undefined
                ? normalizeFavorites(decoded.favorites, nowIso)
                : existing.collections.favorites;
            const nextPinned = decoded.pinnedSnapshot !== undefined
                ? normalizePinnedSnapshot(decoded.pinnedSnapshot, nowIso)
                : existing.collections.pinnedSnapshot;
            const nextHiddenProjects = Array.isArray(decoded.hiddenProjects)
                ? normalizeHiddenProjects(decoded.hiddenProjects)
                : existing.collections.hiddenProjects;

            const written = writeCollectionsAtomic(filePath, {
                version: 1,
                updatedAt: nowIso,
                favorites: nextFavorites,
                pinnedSnapshot: nextPinned,
                hiddenProjects: nextHiddenProjects
            });

            return {
                success: true,
                collections: formatCollectionsPayload(written),
                updatedAt: written.updatedAt
            };
        }

        if (action === 'add') {
            const decoded = query && query.payload_b64 ? decodePayloadB64(query.payload_b64) : null;
            if (query && query.payload_b64 && (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))) {
                return {
                    success: false,
                    error: 'Invalid payload_b64'
                };
            }

            const payload = decoded || {};
            const rawId = payload.id !== undefined
                ? payload.id
                : (payload.uuid !== undefined ? payload.uuid : safeDecodeParam(query.uuid || query.id || ''));
            const id = normalizeUuid(rawId);
            if (!id) {
                return {
                    success: false,
                    error: 'Missing or invalid uuid'
                };
            }

            const hasTitle = payload.title !== undefined || query.title !== undefined;
            const hasProject = payload.project !== undefined || query.project !== undefined;
            const hasNote = payload.note !== undefined || query.note !== undefined;
            const hasTag = payload.tag !== undefined || query.tag !== undefined;
            const hasHidden = payload.hidden !== undefined || query.hidden !== undefined;
            const rawTag = payload.tag !== undefined ? payload.tag : (query.tag !== undefined ? safeDecodeParam(query.tag) : '');
            const rawHidden = payload.hidden !== undefined ? payload.hidden : query.hidden;
            const nextTitle = hasTitle ? String(payload.title !== undefined ? payload.title : safeDecodeParam(query.title)).trim() : '';
            const nextProject = hasProject ? String(payload.project !== undefined ? payload.project : safeDecodeParam(query.project)).trim() : '';
            const nextNote = hasNote ? String(payload.note !== undefined ? payload.note : safeDecodeParam(query.note)).trim() : '';
            const nextTag = hasTag ? normalizeFavoriteTag(rawTag) : '';
            const nowIso = new Date().toISOString();

            const existing = readCollectionsWithMeta(filePath).collections;
            const idx = existing.favorites.findIndex(item => item.id === id);
            const nextFavorites = existing.favorites.slice();
            let added = false;

            if (idx >= 0) {
                const prev = nextFavorites[idx];
                const nextHidden = hasHidden
                    ? (parseExplicitBoolean(rawHidden) === true)
                    : Boolean(prev.hidden);
                const finalTag = hasTag ? nextTag : normalizeFavoriteTag(prev.tag);
                const updatedEntry = {
                    id,
                    title: hasTitle && nextTitle ? nextTitle : prev.title,
                    project: hasProject && nextProject ? nextProject : prev.project,
                    note: hasNote ? nextNote : prev.note,
                    addedAt: prev.addedAt || nowIso
                };
                if (finalTag) {
                    updatedEntry.tag = finalTag;
                }
                if (nextHidden) {
                    updatedEntry.hidden = true;
                }
                nextFavorites[idx] = updatedEntry;
            } else {
                added = true;
                const entryAddedAt = normalizeIsoOrNull(payload.addedAt) || nowIso;
                const newEntry = {
                    id,
                    title: nextTitle,
                    project: nextProject,
                    note: nextNote,
                    addedAt: entryAddedAt
                };
                if (nextTag) {
                    newEntry.tag = nextTag;
                }
                if (hasHidden && parseExplicitBoolean(rawHidden) === true) {
                    newEntry.hidden = true;
                }
                nextFavorites.unshift(newEntry);
            }

            const written = writeCollectionsAtomic(filePath, {
                version: 1,
                updatedAt: nowIso,
                favorites: nextFavorites,
                pinnedSnapshot: existing.pinnedSnapshot,
                hiddenProjects: existing.hiddenProjects
            });

            return {
                success: true,
                added,
                collections: formatCollectionsPayload(written),
                updatedAt: written.updatedAt
            };
        }

        if (action === 'remove') {
            const decoded = query && query.payload_b64 ? decodePayloadB64(query.payload_b64) : null;
            if (query && query.payload_b64 && !decoded) {
                return {
                    success: false,
                    error: 'Invalid payload_b64'
                };
            }

            const payloadObj = (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) ? decoded : {};
            const targetInputs = [
                safeDecodeParam(query.uuid || ''),
                safeDecodeParam(query.uuids || ''),
                payloadObj.uuid,
                payloadObj.uuids,
                payloadObj.ids,
                Array.isArray(decoded) ? decoded : null
            ];
            const targetSet = parseUuidInputs(targetInputs);
            if (targetSet.size === 0) {
                return {
                    success: false,
                    error: 'Missing or invalid uuid'
                };
            }

            const alsoUnpinSnapshot = (
                query.alsoUnpinSnapshot === '1' ||
                query.alsoUnpinSnapshot === 'true' ||
                query.alsoUnpinSnapshot === true ||
                Boolean(payloadObj.alsoUnpinSnapshot)
            );

            const res = removeFromFavorites(Array.from(targetSet), {
                filePath,
                alsoUnpinSnapshot
            });

            return {
                success: true,
                removed: res.removed,
                removedIds: res.removedIds,
                collections: formatCollectionsPayload(res.collections),
                updatedAt: res.collections.updatedAt
            };
        }

        if (action === 'sync_pinned') {
            let rawIds = null;
            if (query && query.payload_b64) {
                const decoded = decodePayloadB64(query.payload_b64);
                if (!decoded || (typeof decoded !== 'object')) {
                    return {
                        success: false,
                        error: 'Invalid payload_b64'
                    };
                }
                rawIds = Array.isArray(decoded) ? decoded : (Array.isArray(decoded.ids) ? decoded.ids : null);
                if (!rawIds) {
                    return {
                        success: false,
                        error: 'Missing ids in payload_b64'
                    };
                }
            } else if (query && query.ids !== undefined) {
                const decodedIds = safeDecodeParam(String(query.ids));
                rawIds = decodedIds.split(',').map(s => s.trim()).filter(Boolean);
            } else {
                return {
                    success: false,
                    error: 'Missing ids or payload_b64'
                };
            }

            const nowIso = new Date().toISOString();
            const normalizedIds = normalizeUuidList(rawIds);
            const existing = readCollectionsWithMeta(filePath).collections;
            const written = writeCollectionsAtomic(filePath, {
                version: 1,
                updatedAt: nowIso,
                favorites: existing.favorites,
                pinnedSnapshot: {
                    updatedAt: nowIso,
                    ids: normalizedIds
                },
                hiddenProjects: existing.hiddenProjects
            });

            return {
                success: true,
                pinnedCount: written.pinnedSnapshot.ids.length,
                collections: formatCollectionsPayload(written),
                updatedAt: written.updatedAt
            };
        }

        if (action === 'toggle_hidden_project') {
            const decoded = query && query.payload_b64 ? decodePayloadB64(query.payload_b64) : null;
            if (query && query.payload_b64 && (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))) {
                return {
                    success: false,
                    error: 'Invalid payload_b64'
                };
            }

            const payload = decoded || {};
            const queryProject = (query && typeof query.project === 'string') ? safeDecodeParam(query.project).trim() : '';
            const payloadProject = (typeof payload.project === 'string') ? payload.project.trim() : '';
            const project = queryProject || payloadProject;
            if (!project) {
                return {
                    success: false,
                    error: 'Missing or empty project'
                };
            }

            const queryHidden = query && query.hidden !== undefined ? parseExplicitBoolean(query.hidden) : null;
            const payloadHidden = parseExplicitBoolean(payload.hidden);
            const explicitHidden = queryHidden !== null ? queryHidden : payloadHidden;

            const nowIso = new Date().toISOString();
            const existing = readCollectionsWithMeta(filePath).collections;
            const currentHiddenProjects = Array.isArray(existing.hiddenProjects) ? existing.hiddenProjects : [];
            const currentlyHidden = currentHiddenProjects.includes(project);
            const targetHidden = explicitHidden !== null ? explicitHidden : !currentlyHidden;

            let nextHiddenProjects;
            if (targetHidden) {
                nextHiddenProjects = currentlyHidden
                    ? currentHiddenProjects.slice()
                    : [...currentHiddenProjects, project];
            } else {
                nextHiddenProjects = currentHiddenProjects.filter(p => p !== project);
            }

            const written = writeCollectionsAtomic(filePath, {
                version: 1,
                updatedAt: nowIso,
                favorites: existing.favorites,
                pinnedSnapshot: existing.pinnedSnapshot,
                hiddenProjects: nextHiddenProjects
            });

            return {
                success: true,
                project,
                hidden: targetHidden,
                hiddenProjects: written.hiddenProjects,
                collections: formatCollectionsPayload(written),
                updatedAt: written.updatedAt
            };
        }

        if (action === 'set_favorite_hidden') {
            const decoded = query && query.payload_b64 ? decodePayloadB64(query.payload_b64) : null;
            if (query && query.payload_b64 && (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))) {
                return {
                    success: false,
                    error: 'Invalid payload_b64'
                };
            }

            const payload = decoded || {};
            const rawId = payload.id !== undefined
                ? payload.id
                : (payload.uuid !== undefined ? payload.uuid : safeDecodeParam(query.uuid || query.id || ''));
            const id = normalizeUuid(rawId);
            if (!id) {
                return {
                    success: false,
                    error: 'Missing or invalid uuid'
                };
            }

            const explicitHidden = query.hidden !== undefined
                ? parseExplicitBoolean(query.hidden)
                : parseExplicitBoolean(payload.hidden);

            const nowIso = new Date().toISOString();
            const existing = readCollectionsWithMeta(filePath).collections;
            const idx = existing.favorites.findIndex(item => item.id === id);
            if (idx < 0) {
                return {
                    success: false,
                    error: 'Favorite not found'
                };
            }

            const targetHidden = explicitHidden !== null ? explicitHidden : !Boolean(existing.favorites[idx].hidden);
            const nextFavorites = existing.favorites.slice();
            const updated = { ...nextFavorites[idx] };
            if (targetHidden) {
                updated.hidden = true;
            } else {
                delete updated.hidden;
            }
            nextFavorites[idx] = updated;

            const written = writeCollectionsAtomic(filePath, {
                version: 1,
                updatedAt: nowIso,
                favorites: nextFavorites,
                pinnedSnapshot: existing.pinnedSnapshot,
                hiddenProjects: existing.hiddenProjects
            });

            return {
                success: true,
                id,
                hidden: targetHidden,
                collections: formatCollectionsPayload(written),
                updatedAt: written.updatedAt
            };
        }

        if (action === 'set_favorite_tag') {
            const decoded = query && query.payload_b64 ? decodePayloadB64(query.payload_b64) : null;
            if (query && query.payload_b64 && (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))) {
                return {
                    success: false,
                    error: 'Invalid payload_b64'
                };
            }

            const payload = decoded || {};
            const rawId = payload.id !== undefined
                ? payload.id
                : (payload.uuid !== undefined ? payload.uuid : safeDecodeParam(query.uuid || query.id || ''));
            const id = normalizeUuid(rawId);
            if (!id) {
                return {
                    success: false,
                    error: 'Missing or invalid uuid'
                };
            }

            const rawTag = payload.tag !== undefined
                ? payload.tag
                : (query.tag !== undefined ? safeDecodeParam(query.tag) : '');
            const tag = normalizeFavoriteTag(rawTag);

            const nowIso = new Date().toISOString();
            const existing = readCollectionsWithMeta(filePath).collections;
            const idx = existing.favorites.findIndex(item => item.id === id);
            if (idx < 0) {
                return {
                    success: false,
                    error: 'Favorite not found'
                };
            }

            const nextFavorites = existing.favorites.slice();
            const updated = { ...nextFavorites[idx] };
            if (tag) {
                updated.tag = tag;
            } else {
                delete updated.tag;
            }
            nextFavorites[idx] = updated;

            const written = writeCollectionsAtomic(filePath, {
                version: 1,
                updatedAt: nowIso,
                favorites: nextFavorites,
                pinnedSnapshot: existing.pinnedSnapshot,
                hiddenProjects: existing.hiddenProjects
            });

            return {
                success: true,
                id,
                tag,
                collections: formatCollectionsPayload(written),
                updatedAt: written.updatedAt
            };
        }

        if (action === 'list') {
            const { collections } = readCollectionsWithMeta(filePath);
            return await handleListFavorites(collections);
        }

        return {
            success: false,
            error: `Unsupported action: ${action}`
        };
    } catch (err) {
        return {
            success: false,
            error: err && err.message ? err.message : String(err)
        };
    }
}

module.exports = handleConversationCollections;
module.exports.resolveCollectionsPath = resolveCollectionsPath;
module.exports.readCollections = readCollections;
module.exports.writeCollectionsAtomic = writeCollectionsAtomic;
module.exports.removeFromFavorites = removeFromFavorites;
module.exports.decodePayloadB64 = decodePayloadB64;
module.exports.normalizeCollections = normalizeCollections;
module.exports.createEmptyCollections = createEmptyCollections;
module.exports.normalizeHiddenProjects = normalizeHiddenProjects;
module.exports.STRICT_UUID_RE = STRICT_UUID_RE;
