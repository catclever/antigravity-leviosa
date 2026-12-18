'use strict';

const { execSync, execFileSync, execFile } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const util = require('util');
const { pathToFileURL } = require('url');

const execFileAsync = util.promisify(execFile);
const PROJECT_MAP_CACHE_TTL_MS = 60 * 1000;
const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DB_META_CACHE_MAX_SIZE = 2000;

function runSqliteAsync(dbPath, sql) {
    return execFileAsync('sqlite3', [dbPath, sql], {
        encoding: 'utf-8',
        timeout: 5000,
        maxBuffer: 10 * 1024 * 1024
    });
}

function isValidUuid(id) {
    return typeof id === 'string' && /^[a-f0-9][a-f0-9\-]{3,63}$/i.test(id) && id.includes('-');
}

function isStrictUuid(id) {
    return typeof id === 'string' && STRICT_UUID_RE.test(id);
}

function loadConversationCollectionsHelper() {
    const candidates = [
        './conversation_collections_api',
        './conversation_collections_api_task_118'
    ];
    for (const modPath of candidates) {
        try {
            const resolved = require.resolve(modPath);
            const mod = require(resolved);
            if (mod && typeof mod.removeFromFavorites === 'function') {
                return mod;
            }
        } catch (_err) {
            // Try next candidate
        }
    }
    return null;
}

function safeRemoveUuidFromFavorites(uuid) {
    if (!isStrictUuid(uuid)) return false;
    try {
        const helper = loadConversationCollectionsHelper();
        if (!helper) return false;
        const res = helper.removeFromFavorites(uuid);
        return Boolean(res && res.removed);
    } catch (_err) {
        return false;
    }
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
    } catch (e) {
        return '';
    }
}

function formatIsoToSqliteUtc(isoStr) {
    if (!isoStr) return '1970-01-01 00:00:00';
    try {
        const d = new Date(isoStr);
        if (isNaN(d.getTime())) return '1970-01-01 00:00:00';
        return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, '');
    } catch (e) {
        return '1970-01-01 00:00:00';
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
    } catch (e) {}
    return null;
}

function extractProjectName(workspaceUrisRaw) {
    return extractProjectNameOrNull(workspaceUrisRaw) || 'General';
}

/*
 * [Bug Fix Document - Task 108]
 * 1. Problem: Subagent counting in `action === 'list'` previously relied solely on a raw SQLite
 *    GROUP BY query that (a) counted CLI main sessions (`source = 'CORTEX_TRAJECTORY_SOURCE_CLI'`)
 *    as subagents, (b) counted ghost SQLite rows whose physical `.db`/`brain/` artifacts were already
 *    deleted, (c) missed unindexed disk-only subagent `.db` files left behind after premature SQLite
 *    deletions, and (d) broke conservation between `totalSubagents` and visible `groups` when search
 *    or status filters were active.
 * 2. Method:
 *    - Implemented a pure-JS protobuf wire parser (`parseProtobufFields`) + strictly read-only
 *      `immutable=1` SQLite metadata reader (`inspectTrajectoryDbMeta`) with bounded memoization in
 *      `globalThis.__leviosaDbMetaCache` (max 2000 entries) so unindexed disk-only IDE/CLI `.db`
 *      trajectories can be authoritatively classified via protobuf fields 5 (`parent_conversation_id`),
 *      6 (`root_conversation_id`), and 17 (`nesting_depth >= 1`).
 *    - Verified SQLite subagent rows against physical `conversations/` and `brain/` presence across
 *      both IDE and CLI roots, separating pure ghost rows into `ghostSubagents` without inflating
 *      `totalSubagents`, and enforcing strict visible/unattached conservation under filters.
 * 3. Caveat:
 *    - `inspectTrajectoryDbMeta` MUST ALWAYS open `.db` files via `file:...?mode=ro&immutable=1`
 *      (never plain `mode=ro`), otherwise SQLite updates `.db-shm` mtime on WAL databases and causes
 *      cleanup age checks to misclassify old trajectories as freshly active.
 */
function readProtobufVarint(buf, pos) {
    let shift = 0n;
    let val = 0n;
    const len = buf.length;
    while (pos < len) {
        const b = buf[pos++];
        val |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) {
            return { value: val, nextPos: pos };
        }
        shift += 7n;
        if (shift > 63n) {
            throw new Error('protobuf varint overflow');
        }
    }
    throw new Error('truncated protobuf varint');
}

function parseProtobufFields(buf) {
    const fields = Object.create(null);
    if (!buf || buf.length === 0) {
        return fields;
    }
    let pos = 0;
    const len = buf.length;
    while (pos < len) {
        const keyRes = readProtobufVarint(buf, pos);
        pos = keyRes.nextPos;
        const fieldNum = Number(keyRes.value >> 3n);
        const wireType = Number(keyRes.value & 0x07n);
        let val;
        if (wireType === 0) {
            const vRes = readProtobufVarint(buf, pos);
            pos = vRes.nextPos;
            val = Number(vRes.value);
        } else if (wireType === 1) {
            if (pos + 8 > len) throw new Error('truncated 64-bit protobuf field');
            val = buf.subarray(pos, pos + 8);
            pos += 8;
        } else if (wireType === 2) {
            const lRes = readProtobufVarint(buf, pos);
            pos = lRes.nextPos;
            const byteLen = Number(lRes.value);
            if (byteLen < 0 || pos + byteLen > len) throw new Error('truncated length-delimited protobuf field');
            val = buf.subarray(pos, pos + byteLen);
            pos += byteLen;
        } else if (wireType === 5) {
            if (pos + 4 > len) throw new Error('truncated 32-bit protobuf field');
            val = buf.subarray(pos, pos + 4);
            pos += 4;
        } else {
            throw new Error(`unsupported protobuf wire type ${wireType}`);
        }
        if (!fields[fieldNum]) fields[fieldNum] = [];
        fields[fieldNum].push(val);
    }
    return fields;
}

function decodeProtobufUuid(fields, fieldNum) {
    const vals = fields[fieldNum];
    if (!Array.isArray(vals)) return null;
    for (const raw of vals) {
        if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
            const s = Buffer.from(raw).toString('utf-8').trim();
            if (isStrictUuid(s)) {
                return s.toLowerCase();
            }
        }
    }
    return null;
}

async function inspectTrajectoryDbMeta(filePath) {
    const emptyMeta = {
        readable: false,
        hasBlob: false,
        isSubagent: false,
        parentId: null,
        rootId: null,
        nestingDepth: null
    };
    try {
        const st = await fs.promises.stat(filePath);
        if (!st.isFile()) return emptyMeta;

        if (!(globalThis.__leviosaDbMetaCache instanceof Map)) {
            globalThis.__leviosaDbMetaCache = new Map();
        }
        const cache = globalThis.__leviosaDbMetaCache;
        const cacheKey = `${filePath}:${st.mtimeMs}:${st.size}`;
        if (cache.has(cacheKey)) {
            return cache.get(cacheKey);
        }

        const uri = `${pathToFileURL(path.resolve(filePath)).href}?mode=ro&immutable=1`;
        const sql = "SELECT hex(data) FROM trajectory_metadata_blob ORDER BY CASE WHEN id = 'main' THEN 0 ELSE 1 END LIMIT 1;";
        const { stdout } = await execFileAsync('sqlite3', [uri, sql], {
            encoding: 'utf-8',
            timeout: 3000,
            maxBuffer: 2 * 1024 * 1024
        });

        const hexStr = (stdout || '').trim();
        const meta = { ...emptyMeta, readable: true };
        if (hexStr && /^[0-9a-fA-F]+$/.test(hexStr) && hexStr.length % 2 === 0) {
            const blob = Buffer.from(hexStr, 'hex');
            const fields = parseProtobufFields(blob);
            meta.hasBlob = true;
            meta.parentId = decodeProtobufUuid(fields, 5);
            meta.rootId = decodeProtobufUuid(fields, 6);
            if (Array.isArray(fields[17]) && typeof fields[17][0] === 'number') {
                meta.nestingDepth = fields[17][0];
            }
            meta.isSubagent = Boolean(meta.parentId) || (meta.nestingDepth !== null && meta.nestingDepth >= 1);
        }

        if (cache.size >= DB_META_CACHE_MAX_SIZE) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey !== undefined) cache.delete(oldestKey);
        }
        cache.set(cacheKey, meta);
        return meta;
    } catch (e) {
        return emptyMeta;
    }
}

async function mapWithConcurrency(items, concurrency, fn) {
    if (!items || items.length === 0) return [];
    const results = new Array(items.length);
    let cursor = 0;
    const workerCount = Math.min(Math.max(1, concurrency), items.length);
    const workers = [];
    for (let w = 0; w < workerCount; w++) {
        workers.push((async () => {
            while (cursor < items.length) {
                const idx = cursor++;
                results[idx] = await fn(items[idx], idx);
            }
        })());
    }
    await Promise.all(workers);
    return results;
}

async function scanConversationsDir(dirPath) {
    try {
        const fnames = await fs.promises.readdir(dirPath);
        const convSet = new Set();
        const dbFileMap = new Map();
        for (const fname of fnames) {
            if (fname.endsWith('.db')) {
                const stem = fname.slice(0, -3).toLowerCase();
                if (isValidUuid(stem)) {
                    convSet.add(stem);
                    dbFileMap.set(stem, path.join(dirPath, fname));
                }
            } else if (fname.endsWith('.pb')) {
                const stem = fname.slice(0, -3).toLowerCase();
                if (isValidUuid(stem)) {
                    convSet.add(stem);
                }
            }
        }
        return { ok: true, missing: false, convSet, dbFileMap };
    } catch (e) {
        return {
            ok: false,
            missing: Boolean(e && e.code === 'ENOENT'),
            convSet: new Set(),
            dbFileMap: new Map()
        };
    }
}

async function scanBrainDir(dirPath) {
    try {
        const dirents = await fs.promises.readdir(dirPath, { withFileTypes: true });
        const brainSet = new Set();
        for (const d of dirents) {
            if (d.isDirectory()) {
                const lower = d.name.toLowerCase();
                if (isValidUuid(lower)) {
                    brainSet.add(lower);
                }
            }
        }
        return { ok: true, missing: false, brainSet };
    } catch (e) {
        return {
            ok: false,
            missing: Boolean(e && e.code === 'ENOENT'),
            brainSet: new Set()
        };
    }
}

function parseSummariesProjectOutput(rawText) {
    const uuidSet = new Set();
    const projectMap = new Map();
    if (!rawText) return { uuidSet, projectMap };
    for (const line of rawText.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const pipeIdx = line.indexOf('|');
        const rawId = pipeIdx >= 0 ? line.slice(0, pipeIdx) : line;
        const uris = pipeIdx >= 0 ? line.slice(pipeIdx + 1) : '';
        const cleanId = rawId.trim().toLowerCase();
        if (!cleanId) continue;
        uuidSet.add(cleanId);
        const proj = extractProjectNameOrNull(uris);
        if (proj) {
            projectMap.set(cleanId, proj);
        }
    }
    return { uuidSet, projectMap };
}

function parseSubagentDetailRows(rawText) {
    const rows = [];
    if (!rawText) return rows;
    for (const line of rawText.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split('|');
        if (parts.length < 5) continue;
        const cid = (parts[0] || '').trim().toLowerCase();
        if (!cid) continue;
        const uris = parts[1] || '';
        const parentId = (parts[2] || '').trim().toLowerCase();
        const status = (parts[3] || '').trim();
        const notFullyIdle = (parts[4] || '').trim();
        rows.push({
            id: cid,
            uris,
            parentId: isValidUuid(parentId) ? parentId : null,
            isRunning: status === 'CASCADE_RUN_STATUS_RUNNING' || notFullyIdle === '1'
        });
    }
    return rows;
}

function deriveConversationTitle(title, preview) {
    if (title && title.trim() && title !== 'Untitled Conversation') {
        return title.trim();
    }
    if (!preview || !preview.trim()) {
        return 'Untitled Conversation';
    }
    const p = preview.trim();
    // 优先匹配 Task ID (如 Task: bugu_dual_track...)
    const taskMatch = p.match(/(?:Execute\s+)?Task\s+(?:ID:\s*)?([a-zA-Z0-9_\-]+)/i);
    if (taskMatch) {
        return `Task: ${taskMatch[1]}`;
    }
    // 匹配 /goal 意图
    const goalMatch = p.match(/^\/goal\s+([^\r\n]+)/i);
    if (goalMatch) {
        return `/goal ${goalMatch[1].slice(0, 35)}`;
    }
    // 降级取首行前 40 字符
    const firstLine = p.split(/[\r\n]+/)[0].trim();
    return firstLine.slice(0, 45) || 'Untitled Conversation';
}

function runArchiveJsonAsync(scriptPath, args) {
    return new Promise((resolve) => {
        execFile(process.execPath, [scriptPath, ...args], {
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
            timeout: 610000
        }, (error, stdout, stderr) => {
            const trimmed = (stdout || '').trim();
            if (trimmed) {
                try {
                    resolve(JSON.parse(trimmed));
                    return;
                } catch (e) {
                    if (!error) {
                        resolve({ success: false, error: 'Failed to parse agy_archive JSON output', output: stdout, stderr });
                        return;
                    }
                }
            }
            if (error) {
                resolve({ success: false, error: error.message, stderr });
            } else {
                resolve({ success: false, error: 'Empty output from agy_archive.js', stderr });
            }
        });
    });
}

module.exports = async function(query = {}) {
    const action = query.action || 'list';
    const filter = query.filter || 'all'; // 'all', 'active', 'archived'
    const search = (query.search || '').trim();
    const groupBy = query.groupBy || 'project'; // 'project' or 'none'
    const includeSubagents = query.includeSubagents === 'true';

    const workspaceRoot = process.env.AGY_WORKSPACE_ROOT || path.join(os.homedir(), '.gemini/antigravity');
    const cliRoot = process.env.AGY_CLI_ROOT || path.join(os.homedir(), '.gemini', 'antigravity-cli');
    const dbPath = path.join(workspaceRoot, 'conversation_summaries.db');
    const cliDbPath = path.join(cliRoot, 'conversation_summaries.db');
    const archiveScriptPath = process.env.AGY_ARCHIVE_SCRIPT_PATH || path.join(__dirname, '..', 'web', 'agy_archive.js');
    const archivesIndexPath = process.env.AGY_ARCHIVES_INDEX || (
        process.env.AGY_ARCHIVES_DIR
            ? path.join(process.env.AGY_ARCHIVES_DIR, 'archive_index.json')
            : path.join(__dirname, '..', 'web', 'archives', 'archive_index.json')
    );

    if (action === 'restore_deep') {
        const uuid = query.uuid ? decodeURIComponent(query.uuid) : '';
        if (!uuid) return { success: false, error: 'Missing uuid' };
        if (!/^[a-f0-9\-]+$/i.test(uuid)) return { success: false, error: 'Invalid uuid format' };
        if (!fs.existsSync(archiveScriptPath)) {
            return { success: false, error: `Archive script not found at ${archiveScriptPath}` };
        }
        const res = await runArchiveJsonAsync(archiveScriptPath, ['restore', uuid, '--json']);
        return { action: 'restore_deep', ...res };
    }

    if (action === 'get_storage_config') {
        if (!fs.existsSync(archiveScriptPath)) {
            return { success: false, error: `Archive script not found at ${archiveScriptPath}` };
        }
        const res = await runArchiveJsonAsync(archiveScriptPath, ['config', '--json']);
        return { action: 'get_storage_config', ...res };
    }

    if (action === 'set_storage_config') {
        if (!fs.existsSync(archiveScriptPath)) {
            return { success: false, error: `Archive script not found at ${archiveScriptPath}` };
        }
        const rcloneDest = query.rcloneDest !== undefined ? decodeURIComponent(query.rcloneDest) : '';
        const pveHost = query.pveHost !== undefined ? decodeURIComponent(query.pveHost) : '';
        const enabled = query.enabled !== undefined ? (query.enabled === 'true' || query.enabled === true) : Boolean(rcloneDest);
        const args = ['config', 'set', rcloneDest, pveHost, String(enabled), '--json'];
        const res = await runArchiveJsonAsync(archiveScriptPath, args);
        return { action: 'set_storage_config', ...res };
    }

    if (action === 'offload_archives') {
        if (!fs.existsSync(archiveScriptPath)) {
            return { success: false, error: `Archive script not found at ${archiveScriptPath}` };
        }
        const uuid = query.uuid ? decodeURIComponent(query.uuid) : '';
        const offloadAll = query.all === true || query.all === 'true' || !uuid || uuid === '--all';
        if (!offloadAll && !/^[a-f0-9\-]+$/i.test(uuid)) {
            return { success: false, error: 'Invalid uuid format' };
        }
        const args = offloadAll ? ['offload', '--all', '--json'] : ['offload', uuid, '--json'];
        const res = await runArchiveJsonAsync(archiveScriptPath, args);
        return { action: 'offload_archives', ...res };
    }

    if (action === 'auto_lifecycle') {
        if (!fs.existsSync(archiveScriptPath)) {
            return { success: false, error: `Archive script not found at ${archiveScriptPath}` };
        }
        const args = ['lifecycle', '--json'];
        if (query.dryRun === 'true' || query.dryRun === true) {
            args.push('--dry-run');
        }
        if (query.force === 'true' || query.force === true) {
            args.push('--force');
        }
        if (query.noAutoOffload === 'true' || query.noAutoOffload === true) {
            args.push('--no-auto-offload');
        }
        if (query.shallowDays !== undefined && query.shallowDays !== '' && !isNaN(Number(query.shallowDays))) {
            args.push('--shallow-days', String(Number(query.shallowDays)));
        }
        if (query.deepDays !== undefined && query.deepDays !== '' && !isNaN(Number(query.deepDays))) {
            args.push('--deep-days', String(Number(query.deepDays)));
        }
        if (query.currentUuid && /^[a-f0-9\-]+$/i.test(String(query.currentUuid))) {
            args.push('--current-uuid', String(query.currentUuid));
        }
        const res = await runArchiveJsonAsync(archiveScriptPath, args);
        return { action: 'auto_lifecycle', ...res };
    }

    if (!fs.existsSync(dbPath)) {
        return { success: false, error: 'Database conversation_summaries.db not found' };
    }

    if (action === 'project_map') {
        const bypassCache = query.nocache === '1' || query.nocache === 'true' || query.nocache === true;
        const cached = globalThis.__leviosaConvoProjectMapCache;
        if (
            !bypassCache &&
            cached &&
            cached.dbPath === dbPath &&
            Array.isArray(cached.items) &&
            (Date.now() - cached.ts) < PROJECT_MAP_CACHE_TTL_MS
        ) {
            return { success: true, items: cached.items };
        }

        try {
            const sql = "SELECT conversation_id, REPLACE(REPLACE(COALESCE(title,''), char(10), ' '), '|', ' '), COALESCE(workspace_uris,'') FROM conversation_summaries ORDER BY last_modified_time DESC;";
            const { stdout } = await runSqliteAsync(dbPath, sql);
            const raw = (stdout || '').trim();
            const items = [];
            if (raw) {
                for (const line of raw.split(/\r?\n/)) {
                    if (!line.trim()) continue;
                    const parts = line.split('|');
                    const id = (parts[0] || '').trim();
                    if (!id) continue;
                    const title = (parts[1] || '').trim();
                    const uris = parts.slice(2).join('|');
                    const project = extractProjectName(uris);
                    items.push({ id, title, project });
                }
            }
            globalThis.__leviosaConvoProjectMapCache = {
                dbPath,
                ts: Date.now(),
                items
            };
            return { success: true, items };
        } catch (err) {
            return { success: false, error: err.message };
        }
    }

    /*
     * [Bug Fix Document - Task 073 & Task 108]
     * 1. Problem:
     *    - (Task 073) `action === 'list'` previously returned early on empty SQLite output and never
     *      surfaced cold-archived conversations stored in `archive_index.json`.
     *    - (Task 108) Subagent counters overcounted ghost SQLite rows and CLI main sessions before clean,
     *      undercounted disk-only unindexed subagent `.db` files after clean, omitted CLI subagents, and
     *      violated `totalSubagents === sum(groups.subagentCount)` under search/status filters.
     * 2. Method:
     *    - Query `conversation_summaries` once for both `allDbUuidSet` and `allSummaryProjectMap`.
     *    - Query true subagent rows (`nesting_depth > 0 OR parent_conversation_id != ''`) from both IDE
     *      and CLI SQLite databases, verify physical presence across `conversations/` & `brain/` (moving
     *      non-running missing-artifact rows to `ghostSubagents`), and inspect unindexed `.db` files via
     *      `immutable=1` protobuf metadata to catch disk-only subagents across IDE and CLI roots.
     *    - Enforce strict conservation: under `search || filter !== 'all'`, `totalSubagents = visibleSubagents`
     *      and `unattachedSubagents = 0`; otherwise `totalSubagents = visibleSubagents + unattachedSubagents`.
     * 3. Caveat:
     *    - Validate every key in `archive_index.json` with `isValidUuid` before merging.
     *    - Keep `localConvSet` as the union of IDE and CLI conversation UUIDs for main-conversation
     *      `hasLocalData` checks, while keeping `localIdeConvSet` / `localCliConvSet` distinct for
     *      per-root subagent classification.
     */
    if (action === 'list') {
        try {
            let sql = `
                SELECT 
                    cs.conversation_id, 
                    REPLACE(REPLACE(COALESCE(cs.title, ''), '|', ' '), CHAR(10), ' ') as clean_title, 
                    COALESCE(cs.status, '') as status, 
                    COALESCE(CAST(cs.not_fully_idle AS TEXT), '0') as not_fully_idle, 
                    REPLACE(COALESCE(cs.workspace_uris, ''), '|', ' ') as workspace_uris, 
                    datetime(cs.last_modified_time) as last_mod,
                    COALESCE(fts.archived, 0) as archived,
                    REPLACE(REPLACE(SUBSTR(COALESCE(cs.preview, ''), 1, 120), '|', ' '), CHAR(10), ' ') as clean_preview
                FROM conversation_summaries cs
                LEFT JOIN (
                    SELECT conversation_id, MAX(CAST(archived AS INTEGER)) as archived 
                    FROM conversations_fts 
                    GROUP BY conversation_id
                ) fts ON cs.conversation_id = fts.conversation_id
            `;

            const whereClauses = [];

            // 过滤子代理与 CLI 自动化任务会话 (只保留真正的主会话)
            if (!includeSubagents) {
                whereClauses.push("cs.nesting_depth = 0 AND (cs.parent_conversation_id IS NULL OR cs.parent_conversation_id = '') AND (cs.source IS NULL OR cs.source = '' OR cs.source != 'CORTEX_TRAJECTORY_SOURCE_CLI')");
            }

            // 过滤未发言且无内容的空白草稿会话 (避免 untitled 污染历史列表)
            whereClauses.push("NOT ((cs.title IS NULL OR cs.title = '' OR cs.title = 'Untitled Conversation') AND cs.last_user_input_step_index = -1 AND (cs.preview IS NULL OR cs.preview = ''))");

            if (filter === 'active') {
                whereClauses.push('COALESCE(fts.archived, 0) = 0');
            } else if (filter === 'archived') {
                whereClauses.push('COALESCE(fts.archived, 0) = 1');
            }

            if (search) {
                const escapedSearch = search.replace(/'/g, "''");
                whereClauses.push(`(cs.title LIKE '%${escapedSearch}%' OR cs.workspace_uris LIKE '%${escapedSearch}%' OR cs.conversation_id LIKE '%${escapedSearch}%')`);
            }

            if (whereClauses.length > 0) {
                sql += ' WHERE ' + whereClauses.join(' AND ');
            }

            sql += ' ORDER BY cs.last_modified_time DESC;';

            const allSummariesSql = "SELECT conversation_id, REPLACE(COALESCE(workspace_uris, ''), '|', ' ') FROM conversation_summaries;";
            const subagentSql = `
                SELECT
                    cs.conversation_id,
                    REPLACE(COALESCE(cs.workspace_uris, ''), '|', ' '),
                    COALESCE(cs.parent_conversation_id, ''),
                    COALESCE(cs.status, ''),
                    COALESCE(CAST(cs.not_fully_idle AS TEXT), '0')
                FROM conversation_summaries cs
                WHERE (cs.nesting_depth > 0 OR (cs.parent_conversation_id IS NOT NULL AND cs.parent_conversation_id != ''));
            `;

            const ideConvDir = path.join(workspaceRoot, 'conversations');
            const cliConvDir = process.env.AGY_CLI_CONVERSATIONS_DIR || path.join(cliRoot, 'conversations');
            const ideBrainDir = path.join(workspaceRoot, 'brain');
            const cliBrainDir = path.join(cliRoot, 'brain');
            const hasCliDb = fs.existsSync(cliDbPath);

            // Run SQLite queries + IDE/CLI directory scans + archive_index.json read concurrently
            const [
                output,
                allSummariesRaw,
                subagentOutput,
                cliAllSummariesRaw,
                cliSubagentOutput,
                ideConvRes,
                cliConvRes,
                ideBrainRes,
                cliBrainRes,
                archiveIndex
            ] = await Promise.all([
                runSqliteAsync(dbPath, sql).then(r => (r.stdout || '').trim()),
                runSqliteAsync(dbPath, allSummariesSql)
                    .then(r => (r.stdout || '').trim())
                    .catch(() => ''),
                runSqliteAsync(dbPath, subagentSql)
                    .then(r => (r.stdout || '').trim())
                    .catch(() => ''),
                hasCliDb
                    ? runSqliteAsync(cliDbPath, allSummariesSql)
                        .then(r => (r.stdout || '').trim())
                        .catch(() => '')
                    : Promise.resolve(''),
                hasCliDb
                    ? runSqliteAsync(cliDbPath, subagentSql)
                        .then(r => (r.stdout || '').trim())
                        .catch(() => '')
                    : Promise.resolve(''),
                scanConversationsDir(ideConvDir),
                scanConversationsDir(cliConvDir),
                scanBrainDir(ideBrainDir),
                scanBrainDir(cliBrainDir),
                fs.promises.readFile(archivesIndexPath, 'utf-8')
                    .then(raw => {
                        const parsed = JSON.parse(raw);
                        return (parsed && typeof parsed === 'object') ? parsed : null;
                    })
                    .catch(() => null)
            ]);

            const { uuidSet: allDbUuidSet, projectMap: allSummaryProjectMap } = parseSummariesProjectOutput(allSummariesRaw);
            const { uuidSet: cliAllDbUuidSet, projectMap: cliSummaryProjectMap } = parseSummariesProjectOutput(cliAllSummariesRaw);

            // Keep localIdeConvSet and localCliConvSet distinct while forming their union for main hasLocalData checks
            const localIdeConvSet = ideConvRes.convSet;
            const localCliConvSet = cliConvRes.convSet;
            const ideBrainSet = ideBrainRes.brainSet;
            const cliBrainSet = cliBrainRes.brainSet;
            const localConvSet = new Set([...localIdeConvSet, ...localCliConvSet]);
            const convDirScanned = ideConvRes.ok || cliConvRes.ok;

            // Keep an immutable snapshot of IDE DB UUIDs before cold-archive filtering mutates allDbUuidSet
            const indexedIdeUuidSnapshot = new Set(allDbUuidSet);

            const projectMap = new Map();
            const allItems = [];
            let totalCount = 0;
            let totalColdArchived = 0;

            if (output) {
                const lines = output.split(/\r?\n/);
                for (const line of lines) {
                    if (!line.trim()) continue;
                    const parts = line.split('|');
                    if (parts.length < 7) continue;

                    const [conversation_id, rawTitle, status, not_fully_idle, workspace_uris, last_mod, archived, clean_preview] = parts;
                    const lowerCid = conversation_id.toLowerCase();
                    const hasLocalData = !convDirScanned || localConvSet.has(lowerCid);
                    const archEntry = archiveIndex ? (archiveIndex[conversation_id] || archiveIndex[lowerCid]) : null;
                    if (!hasLocalData && archEntry && typeof archEntry === 'object' && archEntry.deepArchive) {
                        allDbUuidSet.delete(lowerCid);
                        continue;
                    }

                    const projectName = extractProjectName(workspace_uris);
                    const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING' || not_fully_idle === '1';
                    const isArchived = String(archived).trim() === '1';
                    const finalTitle = deriveConversationTitle(rawTitle, clean_preview);

                    const item = {
                        id: conversation_id,
                        title: finalTitle,
                        project: projectName,
                        isRunning: isRunning,
                        archived: isArchived,
                        coldArchived: false,
                        localEvicted: false,
                        dataMissing: !hasLocalData,
                        lastModTime: last_mod,
                        relativeTime: formatRelativeTime(last_mod)
                    };

                    allItems.push(item);

                    if (!projectMap.has(projectName)) {
                        projectMap.set(projectName, {
                            project: projectName,
                            latestTime: last_mod,
                            conversations: []
                        });
                    }
                    projectMap.get(projectName).conversations.push(item);
                    totalCount++;
                }
            }

            // Merge cold-archived conversations from archive_index.json when filter === 'all' || filter === 'archived'
            if ((filter === 'all' || filter === 'archived') && archiveIndex) {
                try {
                    if (archiveIndex && typeof archiveIndex === 'object') {
                        const searchLower = search ? search.toLowerCase() : '';
                        for (const [uuid, entry] of Object.entries(archiveIndex)) {
                            if (!isValidUuid(uuid)) continue;
                            if (!entry || typeof entry !== 'object' || !entry.deepArchive) continue;
                            if (allDbUuidSet.has(uuid.toLowerCase())) continue;

                            const rawTitle = (entry.title && entry.title !== 'Unknown Title' && entry.title !== 'Unknown')
                                ? String(entry.title).trim()
                                : (entry.sqliteMeta && entry.sqliteMeta.title ? String(entry.sqliteMeta.title).trim() : '');
                            const title = rawTitle || ('Cold Archive (' + uuid.slice(0, 8) + ')');

                            const project = (entry.project && entry.project !== 'Unknown Project' && entry.project !== 'Unknown')
                                ? String(entry.project).trim()
                                : (entry.sqliteMeta && entry.sqliteMeta.workspace_uris
                                    ? extractProjectName(entry.sqliteMeta.workspace_uris)
                                    : 'General');

                            if (searchLower) {
                                const hit = title.toLowerCase().includes(searchLower)
                                    || project.toLowerCase().includes(searchLower)
                                    || uuid.toLowerCase().includes(searchLower);
                                if (!hit) continue;
                            }

                            const lastMod = formatIsoToSqliteUtc(entry.deepArchive.timestamp);
                            const localEvicted = Boolean(entry.deepArchive.localEvicted);
                            const coldItem = {
                                id: uuid,
                                title,
                                project,
                                isRunning: false,
                                archived: true,
                                coldArchived: true,
                                localEvicted,
                                storage: entry.deepArchive.storage || (localEvicted ? 'cloud' : 'local'),
                                sizeBytes: entry.deepArchive.sizeBytes || 0,
                                lastModTime: lastMod,
                                relativeTime: formatRelativeTime(lastMod)
                            };

                            allItems.push(coldItem);

                            if (!projectMap.has(project)) {
                                projectMap.set(project, {
                                    project,
                                    latestTime: lastMod,
                                    conversations: []
                                });
                            }
                            projectMap.get(project).conversations.push(coldItem);
                            totalCount++;
                            totalColdArchived++;
                        }
                    }
                } catch (e) {
                    // Non-fatal if archive_index.json is temporarily unreadable
                }
            }

            // === Single-Source-of-Truth Subagent Counting (IDE + CLI, Physical Verification + Unindexed .db) ===
            const verifiedSubagents = new Map();
            const ghostSubagentSet = new Set();

            const resolveSubagentProject = (ownUris, parentId, rootId, preferCliFirst = false) => {
                const ownProj = extractProjectNameOrNull(ownUris);
                if (ownProj) return ownProj;
                const firstMap = preferCliFirst ? cliSummaryProjectMap : allSummaryProjectMap;
                const secondMap = preferCliFirst ? allSummaryProjectMap : cliSummaryProjectMap;
                if (parentId) {
                    const p = firstMap.get(parentId) || secondMap.get(parentId);
                    if (p) return p;
                }
                if (rootId) {
                    const r = firstMap.get(rootId) || secondMap.get(rootId);
                    if (r) return r;
                }
                return 'General';
            };

            const upsertVerifiedSubagent = (cid, entry) => {
                const existing = verifiedSubagents.get(cid);
                if (!existing) {
                    verifiedSubagents.set(cid, entry);
                } else {
                    existing.isRunning = existing.isRunning || entry.isRunning;
                    existing.isCli = existing.isCli || entry.isCli;
                    if (existing.project === 'General' && entry.project && entry.project !== 'General') {
                        existing.project = entry.project;
                    }
                }
            };

            const idePhysicallyCheckable = ideConvRes.ok || ideConvRes.missing || ideBrainRes.ok || ideBrainRes.missing;
            const cliPhysicallyCheckable = cliConvRes.ok || cliConvRes.missing || cliBrainRes.ok || cliBrainRes.missing;

            // 1. IDE SQLite subagent rows
            for (const row of parseSubagentDetailRows(subagentOutput)) {
                const hasIdePhysical = localIdeConvSet.has(row.id) || ideBrainSet.has(row.id);
                const hasCliPhysical = localCliConvSet.has(row.id) || cliBrainSet.has(row.id);
                if (idePhysicallyCheckable && !row.isRunning && !hasIdePhysical && !hasCliPhysical) {
                    ghostSubagentSet.add(row.id);
                    continue;
                }
                const project = resolveSubagentProject(row.uris, row.parentId, null, false);
                upsertVerifiedSubagent(row.id, {
                    id: row.id,
                    project,
                    isRunning: row.isRunning,
                    isCli: !hasIdePhysical && hasCliPhysical
                });
            }

            // 2. CLI SQLite subagent rows
            for (const row of parseSubagentDetailRows(cliSubagentOutput)) {
                const hasCliPhysical = localCliConvSet.has(row.id) || cliBrainSet.has(row.id);
                if (cliPhysicallyCheckable && !row.isRunning && !hasCliPhysical) {
                    if (!verifiedSubagents.has(row.id)) {
                        ghostSubagentSet.add(row.id);
                    }
                    continue;
                }
                ghostSubagentSet.delete(row.id);
                const project = resolveSubagentProject(row.uris, row.parentId, null, true);
                upsertVerifiedSubagent(row.id, {
                    id: row.id,
                    project,
                    isRunning: row.isRunning,
                    isCli: true
                });
            }

            // 3. Unindexed disk-only .db files across IDE and CLI (strictly read-only immutable=1)
            const unindexedCandidates = [];
            for (const [cid, dbFilePath] of ideConvRes.dbFileMap.entries()) {
                if (!indexedIdeUuidSnapshot.has(cid) && !verifiedSubagents.has(cid)) {
                    unindexedCandidates.push({ cid, dbFilePath, isCli: false });
                }
            }
            for (const [cid, dbFilePath] of cliConvRes.dbFileMap.entries()) {
                if (!cliAllDbUuidSet.has(cid) && !verifiedSubagents.has(cid)) {
                    unindexedCandidates.push({ cid, dbFilePath, isCli: true });
                }
            }

            if (unindexedCandidates.length > 0) {
                const inspected = await mapWithConcurrency(unindexedCandidates, 8, async (cand) => {
                    const meta = await inspectTrajectoryDbMeta(cand.dbFilePath);
                    return { ...cand, meta };
                });
                for (const item of inspected) {
                    if (item.meta && item.meta.isSubagent) {
                        ghostSubagentSet.delete(item.cid);
                        const project = resolveSubagentProject(null, item.meta.parentId, item.meta.rootId, item.isCli);
                        upsertVerifiedSubagent(item.cid, {
                            id: item.cid,
                            project,
                            isRunning: false,
                            isCli: item.isCli
                        });
                    }
                }
            }

            // Aggregate per-project counts & running counts from verifiedSubagents
            const subagentCountsByProject = new Map();
            const runningSubagentCountsByProject = new Map();
            let totalVerifiedSubagents = 0;
            let globalRunningSubagents = 0;
            let globalCliSubagents = 0;

            for (const sub of verifiedSubagents.values()) {
                totalVerifiedSubagents++;
                subagentCountsByProject.set(sub.project, (subagentCountsByProject.get(sub.project) || 0) + 1);
                if (sub.isRunning) {
                    globalRunningSubagents++;
                    runningSubagentCountsByProject.set(sub.project, (runningSubagentCountsByProject.get(sub.project) || 0) + 1);
                }
                if (sub.isCli) {
                    globalCliSubagents++;
                }
            }

            // Sort merged items & project groups chronologically descending by lastModTime
            allItems.sort((a, b) => String(b.lastModTime || '').localeCompare(String(a.lastModTime || '')));
            for (const g of projectMap.values()) {
                g.conversations.sort((a, b) => String(b.lastModTime || '').localeCompare(String(a.lastModTime || '')));
                if (g.conversations.length > 0) {
                    g.latestTime = g.conversations[0].lastModTime;
                }
            }

            const groups = Array.from(projectMap.values())
                .map(g => ({
                    project: g.project,
                    count: g.conversations.length,
                    subagentCount: subagentCountsByProject.get(g.project) || 0,
                    runningSubagentCount: runningSubagentCountsByProject.get(g.project) || 0,
                    latestTime: g.latestTime,
                    conversations: g.conversations
                }))
                .sort((a, b) => String(b.latestTime || '').localeCompare(String(a.latestTime || '')));

            const visibleSubagents = groups.reduce((sum, g) => sum + g.subagentCount, 0);
            const isFiltered = Boolean(search) || filter !== 'all';

            let totalSubagents;
            let unattachedSubagents;
            let runningSubagents;
            let cliSubagents;

            if (isFiltered) {
                const visibleProjectSet = new Set(groups.map(g => g.project));
                totalSubagents = visibleSubagents;
                unattachedSubagents = 0;
                runningSubagents = groups.reduce((sum, g) => sum + g.runningSubagentCount, 0);
                cliSubagents = 0;
                for (const sub of verifiedSubagents.values()) {
                    if (sub.isCli && visibleProjectSet.has(sub.project)) {
                        cliSubagents++;
                    }
                }
            } else {
                totalSubagents = totalVerifiedSubagents;
                unattachedSubagents = Math.max(0, totalVerifiedSubagents - visibleSubagents);
                runningSubagents = globalRunningSubagents;
                cliSubagents = globalCliSubagents;
            }

            const ghostSubagents = ghostSubagentSet.size;

            return {
                success: true,
                total: totalCount,
                totalColdArchived,
                totalSubagents,
                visibleSubagents,
                unattachedSubagents,
                runningSubagents,
                cliSubagents,
                ghostSubagents,
                groupBy,
                groups,
                items: allItems
            };

        } catch (err) {
            return { success: false, error: err.message };
        }
    }

    if (action === 'archive' || action === 'unarchive') {
        const uuid = query.uuid;
        if (!uuid) return { success: false, error: 'Missing uuid' };
        if (!/^[a-f0-9\-]+$/i.test(uuid)) return { success: false, error: 'Invalid uuid format' };
        const newArchivedVal = action === 'archive' ? '1' : '0';
        try {
            const escapedUuid = uuid.replace(/'/g, "''");
            const cntOut = execFileSync('sqlite3', [dbPath, `SELECT COUNT(*) FROM conversations_fts WHERE conversation_id = '${escapedUuid}';`], {
                encoding: 'utf-8',
                stdio: ['ignore', 'pipe', 'ignore']
            }).trim();
            const rowCount = parseInt(cntOut, 10) || 0;

            if (rowCount > 0) {
                const updateSql = `UPDATE conversations_fts SET archived = '${newArchivedVal}' WHERE conversation_id = '${escapedUuid}';`;
                execFileSync('sqlite3', [dbPath, updateSql], { stdio: ['ignore', 'pipe', 'ignore'] });
            } else {
                const nowUtc = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, '');
                const escapedTitle = String(query.title || '').replace(/'/g, "''");
                const escapedProject = String(query.project || '').replace(/'/g, "''");
                const insertSql = `INSERT INTO conversations_fts (conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time, step_count, last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets, title, workspace, project, user_body, agent_body) VALUES ('${escapedUuid}', 0, 0, 1, '${nowUtc}', 1, '${nowUtc}', '${newArchivedVal}', '', '', '${escapedTitle}', '', '${escapedProject}', '', '');`;
                execFileSync('sqlite3', [dbPath, insertSql], { stdio: ['ignore', 'pipe', 'ignore'] });
            }

            /*
             * [Bug Fix Document - Task 128]
             * 1. Problem: Updating only `conversations_fts.archived` in SQLite without updating
             *    `annotations/<uuid>.pbtxt` allowed `language_server` FTS sync to revert
             *    single-chunk conversations back to `archived = 0`.
             * 2. Method: Best-effort sync of `annotations/<uuid>.pbtxt` via `agy_archive.js`
             *    `upsertPbtxtArchived` immediately after updating `conversations_fts`.
             * 3. Caveat: Wrapped in try/catch and guarded by `fs.existsSync(archiveScriptPath)` so
             *    direct worker calls never fail if `agy_archive.js` is absent or `.pbtxt` is locked.
             */
            try {
                if (fs.existsSync(archiveScriptPath)) {
                    const archiveMod = require(archiveScriptPath);
                    if (archiveMod && typeof archiveMod.upsertPbtxtArchived === 'function') {
                        archiveMod.upsertPbtxtArchived(uuid, action === 'archive', query.title || '');
                    }
                }
            } catch (pbtxtErr) {
                console.warn('[Archive] pbtxt sync warning:', pbtxtErr.message);
            }

            // 若执行归档，顺便触发 brain 的浅层压缩清理与 archive_index.json 同步，并自动从收藏夹移除
            if (action === 'archive') {
                const title = query.title || '';
                const project = query.project || '';
                try {
                    if (fs.existsSync(archiveScriptPath)) {
                        const titleB64 = Buffer.from(title).toString('base64');
                        const projectB64 = Buffer.from(project).toString('base64');
                        execFileSync(process.execPath, [archiveScriptPath, 'clean', '--shallow', uuid, titleB64, projectB64], {
                            env: process.env,
                            stdio: ['pipe', 'pipe', 'ignore']
                        });
                    }
                } catch (e) {
                    console.warn('[Archive] shallow clean warning:', e.message);
                }
                const removedFromCollection = safeRemoveUuidFromFavorites(uuid);
                return { success: true, action, uuid, removedFromCollection };
            }

            return { success: true, action, uuid };
        } catch (err) {
            return { success: false, error: err.message };
        }
    }

    /*
     * [Bug Fix Document]
     * 1. Problem: Previously, `action === 'delete'` in History View invoked `agy_archive.js clean --deep`
     *    without `--purge-parent` (and swallowed failures), leaving behind orphaned `brain/<uuid>`,
     *    `conversations/<uuid>.pb`, spawned subagents, `/tmp` task execution logs, remote `Antigravity`
     *    SQLite rows, and un-offloaded local deep tarballs.
     * 2. Method: Invoke `agy_archive.js clean --deep <uuid> "<titleB64>" "<projectB64>" --purge-parent`
     *    so History View deletion atomically packages the deep tarball, cascades cleanup across all
     *    descendant subagents + `.pb` + `brain/` + `/tmp` logs + local/remote SQLite, and spawns
     *    background auto-offload to `alist:115`.
     * 3. Caveat: If `agy_archive.js` fails while archiving existing local parent files (e.g. disk full),
     *    `delete` aborts and returns `{ success: false }` rather than deleting SQLite rows without backup.
     */
    if (action === 'delete') {
        const uuid = query.uuid;
        if (!uuid) return { success: false, error: 'Missing uuid' };
        if (!/^[a-f0-9\-]+$/i.test(uuid)) return { success: false, error: 'Invalid uuid format' };
        try {
            const title = query.title || '';
            const project = query.project || '';
            if (!fs.existsSync(archiveScriptPath)) {
                return { success: false, error: `Archive script not found at ${archiveScriptPath}` };
            }

            const titleB64 = Buffer.from(title).toString('base64');
            const projectB64 = Buffer.from(project).toString('base64');
            const cleanArgs = [archiveScriptPath, 'clean', '--deep', uuid, titleB64, projectB64, '--purge-parent'];
            if (query.noAutoOffload === true || query.noAutoOffload === 'true') {
                cleanArgs.push('--no-auto-offload');
            }

            execFileSync(process.execPath, cleanArgs, {
                env: process.env,
                encoding: 'utf-8',
                stdio: ['ignore', 'pipe', 'pipe']
            });

            // Idempotent safeguard to ensure parent rows are removed from local SQLite
            const escapedUuid = uuid.replace(/'/g, "''");
            const deleteSql = `
                DELETE FROM conversation_summaries WHERE conversation_id = '${escapedUuid}';
                DELETE FROM conversations_fts WHERE conversation_id = '${escapedUuid}';
            `;
            execFileSync('sqlite3', [dbPath, deleteSql], { stdio: ['ignore', 'pipe', 'ignore'] });

            const removedFromCollection = safeRemoveUuidFromFavorites(uuid);
            return { success: true, action: 'delete', uuid, removedFromCollection };
        } catch (err) {
            return { success: false, error: err.message };
        }
    }

    if (action === 'cleanup_empty') {
        try {
            // 查找所有无标题、未产生实际发言且无预览的空白草稿会话
            const selectSql = `
                SELECT conversation_id 
                FROM conversation_summaries 
                WHERE (title IS NULL OR title = '' OR title = 'Untitled Conversation')
                  AND last_user_input_step_index = -1 
                  AND (preview IS NULL OR preview = '');
            `;
            const rawOutput = execSync(`sqlite3 "${dbPath}" "${selectSql}"`, {
                encoding: 'utf-8',
                stdio: ['pipe', 'pipe', 'ignore']
            }).trim();

            if (!rawOutput) {
                return { success: true, cleanedCount: 0 };
            }

            const ids = rawOutput.split('\n').map(id => id.trim()).filter(Boolean);
            if (ids.length === 0) {
                return { success: true, cleanedCount: 0 };
            }

            // 批量从 SQLite 数据库移除孤立记录
            const quotedIds = ids.map(id => `'${id}'`).join(',');
            const deleteSql = `
                DELETE FROM conversation_summaries WHERE conversation_id IN (${quotedIds});
                DELETE FROM conversations_fts WHERE conversation_id IN (${quotedIds});
            `;
            execSync(`sqlite3 "${dbPath}" "${deleteSql}"`, { stdio: ['pipe', 'pipe', 'ignore'] });

            // 安全清理对应的 brain 空目录
            const brainBasePath = path.join(workspaceRoot, 'brain');
            let cleanedDirs = 0;
            for (const id of ids) {
                const convBrainDir = path.join(brainBasePath, id);
                try {
                    if (fs.existsSync(convBrainDir)) {
                        const files = fs.readdirSync(convBrainDir);
                        const isSafeToDelete = files.length === 0 ||
                            (files.length === 1 && files[0] === '.user_uploaded' && fs.readdirSync(path.join(convBrainDir, '.user_uploaded')).length === 0);
                        if (isSafeToDelete) {
                            fs.rmSync(convBrainDir, { recursive: true, force: true });
                            cleanedDirs++;
                        }
                    }
                } catch (e) {}
            }

            // 自动回填带有 preview 但尚未命名（或无标题）的会话，杜绝出现 untitled 脏记录
            try {
                const unTitledSql = `
                    SELECT conversation_id, REPLACE(REPLACE(SUBSTR(preview, 1, 120), '|', ' '), CHAR(10), ' ')
                    FROM conversation_summaries
                    WHERE (title IS NULL OR title = '' OR title = 'Untitled Conversation')
                      AND preview IS NOT NULL AND TRIM(preview) != '';
                `;
                const unTitledRows = execSync(`sqlite3 "${dbPath}" "${unTitledSql}"`, {
                    encoding: 'utf-8',
                    stdio: ['pipe', 'pipe', 'ignore']
                }).trim();
                if (unTitledRows) {
                    for (const row of unTitledRows.split('\n')) {
                        const [cid, prev] = row.split('|');
                        if (cid && prev) {
                            const derived = deriveConversationTitle('', prev);
                            if (derived && derived !== 'Untitled Conversation') {
                                const escaped = derived.replace(/'/g, "''");
                                execSync(`sqlite3 "${dbPath}" "UPDATE conversation_summaries SET title = '${escaped}' WHERE conversation_id = '${cid}'; UPDATE conversations_fts SET title = '${escaped}' WHERE conversation_id = '${cid}';"`, { stdio: ['pipe', 'pipe', 'ignore'] });
                            }
                        }
                    }
                }
            } catch (e) {}

            return { success: true, action: 'cleanup_empty', cleanedCount: ids.length, cleanedDirs };
        } catch (err) {
            return { success: false, error: err.message };
        }
    }

    /*
     * [Bug Fix Document - Task 108]
     * 1. Problem: Previously, `action === 'clean_subagents'` executed a premature local SQLite
     *    `DELETE FROM conversation_summaries` (also wrongly matching CLI main sessions via
     *    `source = 'CORTEX_TRAJECTORY_SOURCE_CLI'`) BEFORE invoking `clean_subagents.py`. This caused
     *    recent subagents with stale SQLite timestamps (but fresh disk `brain/` mtimes) to lose their
     *    SQLite rows while surviving on disk, making them invisible to subsequent `list` counts.
     * 2. Method:
     *    - Remove the premature local SQLite DELETE entirely and delegate atomic disk + SQLite + ghost
     *      + orphan-aux cleanup across IDE & CLI roots to `clean_subagents.py --json` FIRST, passing
     *      `env: process.env`, `--min-age-hours`, `--antigravity-dir`, `--cli-dir`, and optional valid
     *      `--exclude`.
     *    - Parse the script's structured JSON stdout into `summary` (falling back gracefully if non-JSON).
     *    - Restrict optional PVE remote SQLite cleanup strictly to true subagents (`nesting_depth > 0`
     *      or non-empty `parent_conversation_id`) — never deleting CLI main sessions.
     * 3. Caveat:
     *    - `process.env.AGY_CLEAN_SUBAGENTS_SCRIPT` takes highest priority for isolated testing; ensure
     *      production environments do not leave a stale override pointing to an outdated script.
     */
    if (action === 'clean_subagents') {
        try {
            const minAgeHours = (query.minAgeHours !== undefined && query.minAgeHours !== null && !isNaN(parseFloat(query.minAgeHours)))
                ? parseFloat(query.minAgeHours)
                : 1.0;
            const normalizedMinAge = minAgeHours > 0 ? minAgeHours : 0;
            const minutesOffset = Math.max(0, Math.round(normalizedMinAge * 60));

            // 1. Run authoritative disk + SQLite cleanup script FIRST (IDE + CLI + ghost + orphan aux)
            const candidatePaths = [
                process.env.AGY_CLEAN_SUBAGENTS_SCRIPT,
                path.join(__dirname, '../scripts/clean_subagents.py'),
                path.join(__dirname, 'scripts/clean_subagents.py'),
                path.join(os.homedir(), '.gemini/config/scripts/clean_subagents.py')
            ].filter(Boolean);
            const scriptPath = candidatePaths.find(p => fs.existsSync(p));

            let stdout = '';
            let summary = null;
            if (scriptPath) {
                const scriptArgs = [
                    scriptPath,
                    '--min-age-hours', String(normalizedMinAge),
                    '--antigravity-dir', workspaceRoot,
                    '--cli-dir', cliRoot,
                    '--json'
                ];
                const excludeRaw = query.exclude ? String(query.exclude).trim() : '';
                if (excludeRaw && isValidUuid(excludeRaw)) {
                    scriptArgs.push('--exclude', excludeRaw);
                }

                try {
                    stdout = execFileSync('python3', scriptArgs, {
                        encoding: 'utf-8',
                        env: process.env,
                        stdio: ['pipe', 'pipe', 'pipe'],
                        timeout: 30000
                    });
                } catch (scriptErr) {
                    stdout = (scriptErr && scriptErr.stdout) ? String(scriptErr.stdout) : (scriptErr ? scriptErr.message : '');
                }

                const trimmedOut = (stdout || '').trim();
                if (trimmedOut) {
                    try {
                        summary = JSON.parse(trimmedOut);
                    } catch (parseErr) {
                        const lines = trimmedOut.split(/\r?\n/).reverse();
                        for (const line of lines) {
                            const t = line.trim();
                            if (t.startsWith('{') && t.endsWith('}')) {
                                try {
                                    summary = JSON.parse(t);
                                    break;
                                } catch (innerErr) {}
                            }
                        }
                    }
                }
            }

            // 2. Sync cleanup of expired true subagent rows on PVE remote server (never CLI main sessions)
            if (process.env.AGY_SKIP_REMOTE_SYNC !== '1') {
                try {
                    const antigravityHost = process.env.AGY_ANTIGRAVITY_HOST || 'Antigravity';
                    const pveCondition = normalizedMinAge > 0
                        ? `AND datetime(last_modified_time) < datetime(\\'now\\', \\'-${minutesOffset} minutes\\') AND (not_fully_idle IS NULL OR not_fully_idle != \\'1\\') AND (status IS NULL OR status != \\'CASCADE_RUN_STATUS_RUNNING\\')`
                        : `AND (not_fully_idle IS NULL OR not_fully_idle != \\'1\\') AND (status IS NULL OR status != \\'CASCADE_RUN_STATUS_RUNNING\\')`;
                    execSync(`ssh -o ConnectTimeout=3 -o StrictHostKeyChecking=no ${antigravityHost} 'python3 -c "import sqlite3, os; conn=sqlite3.connect(os.path.expanduser(\\"~/.gemini/antigravity/conversation_summaries.db\\")); conn.execute(\\"DELETE FROM conversation_summaries WHERE (nesting_depth > 0 OR (parent_conversation_id IS NOT NULL AND parent_conversation_id != \\x27\\x27)) ${pveCondition}\\"); conn.execute(\\"DELETE FROM conversations_fts WHERE conversation_id NOT IN (SELECT conversation_id FROM conversation_summaries)\\"); conn.commit()"'`, {
                        stdio: ['ignore', 'ignore', 'ignore'],
                        timeout: 5000
                    });
                } catch (pveErr) {
                    console.warn('[clean_subagents] PVE remote sync cleanup warning:', pveErr.message);
                }
            }

            const message = summary
                ? `Cleaned ${summary.deletedTargets || 0} subagent(s), ${summary.deletedGhostSqliteRows || 0} ghost row(s), ${summary.deletedOrphanAuxFiles || 0} orphan aux file(s) (protected: ${summary.protectedRunning || 0} running, ${summary.protectedRecent || 0} recent)`
                : `Subagents older than ${normalizedMinAge}h cleaned (recent and active subagents protected)`;

            return {
                success: true,
                action: 'clean_subagents',
                minAgeHours: normalizedMinAge,
                summary,
                stdout,
                message
            };
        } catch (err) {
            return { success: false, error: err.message };
        }
    }

    return { success: false, error: `Unknown action: ${action}` };
};
