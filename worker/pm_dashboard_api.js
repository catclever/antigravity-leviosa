const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, exec } = require('child_process');
const themeSync = require('./antigravity_theme_sync');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NON_ACTIVE_TASK_STATES = new Set([
    'backlog', 'todo', 'pending', 'open',
    'completed', 'done', 'closed', 'resolved'
]);
const BACKLOG_TASK_STATES = new Set(['backlog', 'todo', 'pending', 'open']);
const COMPLETED_TASK_STATES = new Set(['completed', 'done', 'closed', 'resolved']);

function parseJSONWithComments(str) {
    const cleaned = str.replace(/\/\*[\s\S]*?\*\/|([^\\:]|^)\/\/.*$/gm, '$1');
    return JSON.parse(cleaned);
}

function readLocalProjectThemeColor(projectDir) {
    if (!projectDir) return null;

    const settingsPath = path.join(projectDir, '.vscode', 'settings.json');
    if (fs.existsSync(settingsPath)) {
        try {
            const settings = parseJSONWithComments(fs.readFileSync(settingsPath, 'utf-8'));
            const colors = settings['workbench.colorCustomizations'] || {};
            const color = colors['titleBar.activeBackground'] || colors['editor.background'] || settings['peacock.color'] || null;
            if (color) return color;
        } catch (e) {}
    }

    const rulesPath = path.join(projectDir, 'IRON_RULES.md');
    if (fs.existsSync(rulesPath)) {
        try {
            const content = fs.readFileSync(rulesPath, 'utf-8');
            const match = content.match(/Theme-Color\*?\*?:\s*`?(#[0-9a-fA-F]{6})\b/i);
            if (match && match[1]) return match[1];
        } catch (e) {}
    }

    const kbPath = path.join(projectDir, 'kb', 'knowledge.md');
    if (fs.existsSync(kbPath)) {
        try {
            const content = fs.readFileSync(kbPath, 'utf-8');
            const match = content.match(/Primary Theme Color\*?\*?:\s*`?(#[0-9a-fA-F]{6})\b/i);
            if (match && match[1]) return match[1];
        } catch (e) {}
    }

    return null;
}

async function resolveProjectThemeColor(projectName, projectDir) {
    const useCustomRoot = Boolean(process.env.AGY_PROJECTS_ROOT);
    if (useCustomRoot) {
        const localColor = readLocalProjectThemeColor(projectDir);
        if (localColor) return localColor;
    }

    try {
        const res = await themeSync({ project: projectName });
        if (res && res.success && res.color) {
            return res.color;
        }
    } catch (e) {}

    return readLocalProjectThemeColor(projectDir);
}

function hasValidProjectMetadata(projectDir) {
    if (fs.existsSync(path.join(projectDir, 'tasks'))) return true;
    const metadataMarkers = [
        'IRON_RULES.md',
        'kb',
        path.join('.vscode', 'settings.json')
    ];
    return metadataMarkers.some(marker => fs.existsSync(path.join(projectDir, marker)));
}

function countHotTierTasks(tasksDir) {
    const counts = { backlog: 0, active: 0, completed: 0 };
    if (!fs.existsSync(tasksDir)) return counts;

    let files = [];
    try {
        files = fs.readdirSync(tasksDir).filter(f => f.endsWith('.md'));
    } catch (e) {
        return counts;
    }

    for (const file of files) {
        try {
            const content = fs.readFileSync(path.join(tasksDir, file), 'utf-8');
            const parsed = parseTaskFrontmatter(content);
            if (!parsed) continue;
            if (BACKLOG_TASK_STATES.has(parsed.status)) {
                counts.backlog += 1;
            } else if (COMPLETED_TASK_STATES.has(parsed.status)) {
                counts.completed += 1;
            } else {
                counts.active += 1;
            }
        } catch (e) {
            // Ignore unreadable or malformed task files
        }
    }

    return counts;
}

function normalizeSessionUuid(raw) {
    if (raw === undefined || raw === null) return null;
    const cleaned = String(raw)
        .trim()
        .replace(/^['"]|['"]$/g, '')
        .trim()
        .replace(/^conversation:\/\//i, '')
        .replace(/\/+$/, '')
        .trim();
    if (!cleaned || cleaned.toLowerCase() === 'null' || cleaned === '~') {
        return null;
    }
    return UUID_REGEX.test(cleaned) ? cleaned.toLowerCase() : null;
}

function parseTaskFrontmatter(content) {
    const parts = content.split('---');
    if (parts.length < 3) return null;

    const frontmatterText = parts[1];
    let frontmatterId = null;
    let title = 'Unknown';
    let status = 'backlog';
    let priority = 'low';
    let tags = [];
    let completedAt = null;
    let session = null;

    const lines = frontmatterText.split('\n');
    let inTags = false;
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;

        if (!line.startsWith(' ') && !line.startsWith('\t') && !line.startsWith('-')) {
            inTags = false;
        }

        if (line.startsWith('id:')) {
            frontmatterId = line.substring(3).trim().replace(/^['"]|['"]$/g, '');
        } else if (line.startsWith('title:')) {
            title = line.substring(6).trim().replace(/^['"]|['"]$/g, '');
        } else if (line.startsWith('status:')) {
            status = line.substring(7).trim().replace(/^['"]|['"]$/g, '').toLowerCase();
        } else if (line.startsWith('priority:')) {
            priority = line.substring(9).trim().replace(/^['"]|['"]$/g, '').toLowerCase();
        } else if (line.startsWith('completed_at:')) {
            completedAt = line.substring(13).trim().replace(/^['"]|['"]$/g, '');
        } else if (line.startsWith('session:')) {
            session = normalizeSessionUuid(line.substring(8));
        } else if (line.startsWith('tags:')) {
            inTags = true;
            const inlineTags = line.substring(5).trim().replace(/[\[\]]/g, '');
            if (inlineTags) {
                tags = inlineTags.split(',').map(t => t.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
                inTags = false;
            }
        } else if (inTags && trimmed.startsWith('-')) {
            tags.push(trimmed.substring(1).trim().replace(/^['"]|['"]$/g, ''));
        }
    }

    const body = parts.slice(2).join('---').trim();
    return {
        frontmatterId,
        title,
        status,
        priority,
        tags,
        completedAt,
        session,
        body
    };
}

function resolveCleanSubagentsScript() {
    if (process.env.AGY_CLEAN_SUBAGENTS_SCRIPT) {
        return process.env.AGY_CLEAN_SUBAGENTS_SCRIPT;
    }
    const candidates = [
        path.join(__dirname, '../scripts/clean_subagents.py'),
        path.join(__dirname, 'scripts/clean_subagents.py'),
        path.join(os.homedir(), '.gemini/config/scripts/clean_subagents.py')
    ];
    return candidates.find(p => fs.existsSync(p)) || path.join(os.homedir(), '.gemini/config/scripts/clean_subagents.py');
}

module.exports = async function(query) {
    const action = query.action;
    const rawProjectName = query.project || 'antigravity-leviosa';

    // 解析真实的项目目录 (包含模糊匹配 taichi_launcher -> taichi 的逻辑，并支持测试沙盒环境变量覆盖)
    const projectsRoot = process.env.AGY_PROJECTS_ROOT || path.join(os.homedir(), '.gemini/Projects');
    const workspaceRoot = process.env.AGY_WORKSPACE_ROOT || path.join(os.homedir(), '.gemini/antigravity');
    const cliRoot = process.env.AGY_CLI_ROOT || path.join(os.homedir(), '.gemini', 'antigravity-cli');
    const archivesIndexPath = process.env.AGY_ARCHIVES_INDEX || path.join(__dirname, '..', 'web', 'archives', 'archive_index.json');
    const tmpDir = process.env.AGY_TMP_DIR || '/tmp';
    const skipRemoteSync = process.env.AGY_SKIP_REMOTE_SYNC === '1';

    if (action === 'list_projects') {
        if (!fs.existsSync(projectsRoot)) {
            return { success: true, projects: [] };
        }

        let entries = [];
        try {
            entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
        } catch (err) {
            return { success: false, error: err.message };
        }

        const projects = [];
        for (const entry of entries) {
            if (!entry.name || entry.name.startsWith('.')) continue;

            const projectDir = path.join(projectsRoot, entry.name);
            let isDir = entry.isDirectory();
            if (!isDir && entry.isSymbolicLink()) {
                try {
                    isDir = fs.statSync(projectDir).isDirectory();
                } catch (e) {
                    isDir = false;
                }
            }
            if (!isDir) continue;
            if (!hasValidProjectMetadata(projectDir)) continue;

            const counts = countHotTierTasks(path.join(projectDir, 'tasks'));
            const themeColor = await resolveProjectThemeColor(entry.name, projectDir);
            projects.push({
                name: entry.name,
                themeColor: themeColor || null,
                counts
            });
        }

        projects.sort((a, b) => {
            const aHasActive = a.counts.active > 0 ? 1 : 0;
            const bHasActive = b.counts.active > 0 ? 1 : 0;
            if (bHasActive !== aHasActive) return bHasActive - aHasActive;
            return a.name.localeCompare(b.name);
        });

        return { success: true, projects };
    }

    let targetDir = path.join(projectsRoot, rawProjectName);

    if (!fs.existsSync(targetDir) && fs.existsSync(projectsRoot)) {
        const dirs = fs.readdirSync(projectsRoot);
        const fuzzy = dirs.find(d => {
            const a = rawProjectName.toLowerCase();
            const b = d.toLowerCase();
            return a.startsWith(b) || b.startsWith(a);
        });
        if (fuzzy) {
            targetDir = path.join(projectsRoot, fuzzy);
        }
    }

    const tasksDir = path.join(targetDir, 'tasks');

    if (action === 'get_tasks') {
        if (!fs.existsSync(tasksDir)) {
            return { success: true, tasks: [], path: tasksDir };
        }

        const files = fs.readdirSync(tasksDir).filter(f => f.endsWith('.md'));
        const rawTasks = [];
        const uniqueSessionsSet = new Set();

        for (const file of files) {
            try {
                const filePath = path.join(tasksDir, file);
                const stat = fs.statSync(filePath);
                const mtimeMs = stat.mtimeMs;
                const content = fs.readFileSync(filePath, 'utf-8');
                const parsed = parseTaskFrontmatter(content);
                if (parsed) {
                    const parsedCompletedAt = parsed.completedAt ? (Date.parse(parsed.completedAt) || mtimeMs) : mtimeMs;
                    if (parsed.session) {
                        uniqueSessionsSet.add(parsed.session);
                    }
                    rawTasks.push({
                        id: file,
                        title: parsed.title,
                        status: parsed.status,
                        priority: parsed.priority,
                        tags: parsed.tags,
                        filePath,
                        body: parsed.body,
                        mtimeMs,
                        completedAt: parsedCompletedAt,
                        session: parsed.session
                    });
                }
            } catch (e) {
                // Ignore parse errors
            }
        }

        // 批量单次查询 SQLite 会话元数据
        const dbSessionMap = new Map();
        const dbPath = path.join(workspaceRoot, 'conversation_summaries.db');
        if (uniqueSessionsSet.size > 0 && fs.existsSync(dbPath)) {
            try {
                const quotedUuids = Array.from(uniqueSessionsSet).map(u => `'${u}'`).join(',');
                const sql = `
                    SELECT cs.conversation_id, REPLACE(REPLACE(cs.title, '|', ' '), CHAR(10), ' '), COALESCE(fts.archived, 0)
                    FROM conversation_summaries cs
                    LEFT JOIN (SELECT conversation_id, MAX(archived) as archived FROM conversations_fts GROUP BY conversation_id) fts
                    ON cs.conversation_id = fts.conversation_id
                    WHERE cs.conversation_id IN (${quotedUuids});
                `;
                const output = execSync(`sqlite3 "${dbPath}" "${sql}"`, {
                    encoding: 'utf-8',
                    stdio: ['pipe', 'pipe', 'ignore'],
                    maxBuffer: 5 * 1024 * 1024
                }).trim();

                if (output) {
                    for (const rowLine of output.split('\n')) {
                        if (!rowLine.trim()) continue;
                        const cols = rowLine.split('|');
                        if (cols.length < 3) continue;
                        const cid = cols[0].trim().toLowerCase();
                        const cleanTitle = cols[1].replace(/\r/g, '').trim();
                        const archivedVal = cols[2].trim();
                        dbSessionMap.set(cid, {
                            title: cleanTitle || null,
                            archived: archivedVal
                        });
                    }
                }
            } catch (e) {
                // Non-fatal SQLite query failure
            }
        }

        /*
         * Cold-Restore State Lag & Mixed-Case Archive Index Fix:
         * 1. Problem:
         *    - After `handleRestore` rehydrates SQLite (`conversation_summaries.db`) and restores
         *      `.db` / `.pb` trajectory files on disk, `archive_index.json` retains the historical
         *      `deepArchive` metadata object (with `restoredAt` and `localEvicted: false`). Previously,
         *      checking `Boolean(archiveEntry && archiveEntry.deepArchive)` alone caused restored
         *      sessions to stay marked as `deepArchived: true`.
         *    - Conversely, Antigravity's `PruneAll` or incomplete cleanup can leave ghost rows in
         *      `conversation_summaries.db` even after local trajectory files were evicted during deep
         *      archiving.
         *    - Additionally, `archive_index.json` may contain mixed-case UUID keys while `t.session`
         *      is lowercased by `normalizeSessionUuid`.
         * 2. Method / Logic:
         *    - Scan both `workspaceRoot/conversations` (`.db` and `.pb`) and `cliRoot/conversations`
         *      (`.db` only) purely with `fs.readdirSync` into a lowercased `localConvSet`, tracking
         *      `convDirScanned = true` if either directory existed and was scanned cleanly.
         *    - Build a lowercased `archiveIndexLowerMap` from `archive_index.json` so mixed-case UUID
         *      keys resolve reliably.
         *    - Compute `isRestoredOrLive = Boolean(dbRow) && hasLocalData` so only sessions present in
         *      both SQLite and local disk storage clear `deepArchived` (`hasDeepRecord && !isRestoredOrLive`),
         *      while ghost SQLite rows for deep-archived sessions are flagged `existsInDb: false`.
         * 3. Caveats:
         *    - NEVER open individual conversation `.db` files with `sqlite3` or `mode=ro` without
         *      `immutable=1`, as doing so touches `-shm` mtimes and breaks `PruneAll` / age-based
         *      cleanup heuristics. Directory scanning via `fs.readdirSync` avoids touching any `.db`.
         *    - When neither conversations directory exists (`convDirScanned === false`), `hasLocalData`
         *      falls back to `true` so `dbRow` presence governs live state without false cold-marks.
         */
        const localConvSet = new Set();
        let convDirScanned = false;

        const ideConvDir = path.join(workspaceRoot, 'conversations');
        if (fs.existsSync(ideConvDir)) {
            try {
                const ideFiles = fs.readdirSync(ideConvDir);
                convDirScanned = true;
                for (const fname of ideFiles) {
                    const lowerName = fname.toLowerCase();
                    if (lowerName.endsWith('.db') || lowerName.endsWith('.pb')) {
                        const stem = lowerName.slice(0, -3);
                        if (UUID_REGEX.test(stem)) {
                            localConvSet.add(stem);
                        }
                    }
                }
            } catch (e) {
                // Non-fatal directory scan failure
            }
        }

        const cliConvDir = path.join(cliRoot, 'conversations');
        if (fs.existsSync(cliConvDir)) {
            try {
                const cliFiles = fs.readdirSync(cliConvDir);
                convDirScanned = true;
                for (const fname of cliFiles) {
                    const lowerName = fname.toLowerCase();
                    if (lowerName.endsWith('.db')) {
                        const stem = lowerName.slice(0, -3);
                        if (UUID_REGEX.test(stem)) {
                            localConvSet.add(stem);
                        }
                    }
                }
            } catch (e) {
                // Non-fatal CLI directory scan failure
            }
        }

        // 单次读取冷备归档索引 archive_index.json 并构建小写 UUID 查找表
        const archiveIndexLowerMap = new Map();
        if (fs.existsSync(archivesIndexPath)) {
            try {
                const parsedIdx = JSON.parse(fs.readFileSync(archivesIndexPath, 'utf-8'));
                if (parsedIdx && typeof parsedIdx === 'object') {
                    for (const [uuidKey, entry] of Object.entries(parsedIdx)) {
                        if (uuidKey) {
                            archiveIndexLowerMap.set(String(uuidKey).trim().toLowerCase(), entry);
                        }
                    }
                }
            } catch (e) {
                // Ignore malformed archive index
            }
        }

        const tasks = rawTasks.map(t => {
            if (!t.session) {
                return { ...t, sessionInfo: null };
            }
            const dbRow = dbSessionMap.get(t.session) || null;
            const archiveEntry = archiveIndexLowerMap.get(t.session) || null;
            const hasDeepRecord = Boolean(archiveEntry && archiveEntry.deepArchive);
            const hasLocalData = !convDirScanned || localConvSet.has(t.session);
            const isRestoredOrLive = Boolean(dbRow) && hasLocalData;
            const deepArchived = hasDeepRecord && !isRestoredOrLive;
            const existsInDb = Boolean(dbRow) && (hasLocalData || !hasDeepRecord);
            const localEvicted = deepArchived ? Boolean(archiveEntry.deepArchive.localEvicted) : false;

            return {
                ...t,
                sessionInfo: {
                    existsInDb,
                    archived: dbRow ? String(dbRow.archived) === '1' : false,
                    deepArchived,
                    localEvicted,
                    sessionTitle: (dbRow && dbRow.title) || (archiveEntry && archiveEntry.title) || null
                }
            };
        });

        return { success: true, tasks, path: tasksDir };
    }

    // 全新接口：一键完成任务 + 引用计数安全 GC (防并行任务误伤)
    if (action === 'complete_task') {
        const taskId = query.task;
        if (!taskId) return { success: false, error: 'No task id' };

        const safeTaskId = path.basename(taskId);
        const taskPath = path.join(tasksDir, safeTaskId);
        if (fs.existsSync(taskPath)) {
            try {
                let content = fs.readFileSync(taskPath, 'utf-8');
                const parsedTask = parseTaskFrontmatter(content);

                const nowIso = new Date().toISOString();
                if (/^completed_at:\s*.*$/m.test(content)) {
                    content = content.replace(/^completed_at:\s*.*$/m, `completed_at: ${nowIso}`);
                } else {
                    content = content.replace(/^status:\s*.*$/m, `status: completed\ncompleted_at: ${nowIso}`);
                }
                content = content.replace(/^status:\s*.*$/m, 'status: completed');
                fs.writeFileSync(taskPath, content, 'utf-8');

                const gcSummary = {
                    tmpCleaned: [],
                    subagentGc: { executed: false, reason: 'no_valid_session' }
                };

                // Step 1: 任务级隔离 /tmp 临时派发日志清理 (并行安全，仅清理当前任务词干)
                const stems = new Set();
                const collectStem = (rawStem) => {
                    if (!rawStem) return;
                    const base = String(rawStem).trim().replace(/\.md$/i, '');
                    if (/^[a-zA-Z0-9_.-]+$/.test(base)) {
                        stems.add(base);
                        const strippedSeq = base.replace(/_\d+$/, '');
                        if (strippedSeq && /^[a-zA-Z0-9_.-]+$/.test(strippedSeq)) {
                            stems.add(strippedSeq);
                        }
                    }
                };
                collectStem(safeTaskId);
                if (parsedTask && parsedTask.frontmatterId) {
                    collectStem(parsedTask.frontmatterId);
                }

                const remoteTmpTargets = [];
                for (const stem of stems) {
                    const candidateNames = [
                        `descartes_${stem}.log`,
                        `remote_${stem}.log`,
                        `remote_${stem}.stdin`,
                        `${stem}.signal`
                    ];
                    for (const fname of candidateNames) {
                        const localTmpFile = path.join(tmpDir, fname);
                        try {
                            if (fs.existsSync(localTmpFile)) {
                                fs.unlinkSync(localTmpFile);
                                gcSummary.tmpCleaned.push(localTmpFile);
                            }
                        } catch (unlinkErr) {
                            // Best-effort local tmp cleanup
                        }
                        remoteTmpTargets.push(`/tmp/${fname}`);
                    }
                }

                if (!skipRemoteSync && remoteTmpTargets.length > 0) {
                    try {
                        const child = exec(
                            `ssh -o ConnectTimeout=2 -o StrictHostKeyChecking=no Antigravity "rm -f ${remoteTmpTargets.join(' ')}"`,
                            { timeout: 4000 },
                            () => {}
                        );
                        if (child && typeof child.unref === 'function') child.unref();
                    } catch (sshErr) {
                        // Best-effort non-blocking remote tmp cleanup
                    }
                }

                // Step 2: 会话引用计数 Subagent 安全清理 (严禁浅层归档主会话，且存在并行兄弟任务时跳过)
                const session = parsedTask ? parsedTask.session : null;
                if (session) {
                    let siblingActiveCount = 0;
                    if (fs.existsSync(tasksDir)) {
                        const allTaskFiles = fs.readdirSync(tasksDir).filter(f => f.endsWith('.md') && f !== safeTaskId);
                        for (const otherFile of allTaskFiles) {
                            try {
                                const otherContent = fs.readFileSync(path.join(tasksDir, otherFile), 'utf-8');
                                const otherParsed = parseTaskFrontmatter(otherContent);
                                if (
                                    otherParsed &&
                                    otherParsed.session === session &&
                                    otherParsed.status &&
                                    !NON_ACTIVE_TASK_STATES.has(otherParsed.status)
                                ) {
                                    siblingActiveCount++;
                                }
                            } catch (e) {
                                // Ignore unreadable sibling task
                            }
                        }
                    }

                    if (siblingActiveCount > 0) {
                        gcSummary.subagentGc = {
                            executed: false,
                            reason: 'sibling_active_tasks',
                            siblingActiveCount
                        };
                    } else {
                        const dbPath = path.join(workspaceRoot, 'conversation_summaries.db');
                        let isParentRunning = false;

                        if (fs.existsSync(dbPath)) {
                            try {
                                const checkSql = `
                                    SELECT COALESCE(status, ''), COALESCE(CAST(not_fully_idle AS TEXT), '0')
                                    FROM conversation_summaries
                                    WHERE conversation_id = '${session}'
                                    LIMIT 1;
                                `;
                                const checkRow = execSync(`sqlite3 "${dbPath}" "${checkSql}"`, {
                                    encoding: 'utf-8',
                                    stdio: ['pipe', 'pipe', 'ignore']
                                }).trim();

                                if (checkRow) {
                                    const [parentStatus = '', parentNotIdle = '0'] = checkRow.split('|');
                                    if (parentStatus.trim() === 'CASCADE_RUN_STATUS_RUNNING' || String(parentNotIdle).trim() === '1') {
                                        isParentRunning = true;
                                    }
                                }
                            } catch (e) {
                                // Proceed if status check fails cleanly
                            }
                        }

                        if (isParentRunning) {
                            gcSummary.subagentGc = {
                                executed: false,
                                reason: 'parent_session_running',
                                siblingActiveCount: 0
                            };
                        } else {
                            // 1) 删除本地 SQLite 中挂载在该主会话下的空闲 Subagent 记录
                            if (fs.existsSync(dbPath)) {
                                try {
                                    const deleteIdleSubagentsSql = `
                                        DELETE FROM conversation_summaries
                                        WHERE parent_conversation_id = '${session}'
                                          AND (status IS NULL OR status != 'CASCADE_RUN_STATUS_RUNNING')
                                          AND (not_fully_idle IS NULL OR CAST(not_fully_idle AS TEXT) != '1');
                                        DELETE FROM conversations_fts
                                        WHERE conversation_id NOT IN (SELECT conversation_id FROM conversation_summaries);
                                    `;
                                    execSync(`sqlite3 "${dbPath}" "${deleteIdleSubagentsSql}"`, {
                                        stdio: ['pipe', 'pipe', 'ignore']
                                    });
                                } catch (e) {
                                    // Best-effort SQLite cleanup
                                }
                            }

                            // 2) Best-effort 异步清理 Antigravity (PVE) 远端数据库同源空闲 Subagent 记录
                            if (!skipRemoteSync) {
                                try {
                                    const remotePy = `import sqlite3, os; db=os.path.expanduser('~/.gemini/antigravity/conversation_summaries.db'); conn=sqlite3.connect(db) if os.path.exists(db) else None; conn and (conn.execute("DELETE FROM conversation_summaries WHERE parent_conversation_id = '${session}' AND (status IS NULL OR status != 'CASCADE_RUN_STATUS_RUNNING') AND (not_fully_idle IS NULL OR CAST(not_fully_idle AS TEXT) != '1')"), conn.execute("DELETE FROM conversations_fts WHERE conversation_id NOT IN (SELECT conversation_id FROM conversation_summaries)"), conn.commit())`;
                                    const child = exec(
                                        `ssh -o ConnectTimeout=2 -o StrictHostKeyChecking=no Antigravity "python3 -c \\"${remotePy.replace(/"/g, '\\"')}\\""`,
                                        { timeout: 5000 },
                                        () => {}
                                    );
                                    if (child && typeof child.unref === 'function') child.unref();
                                } catch (e) {
                                    // Best-effort remote SQLite cleanup
                                }
                            }

                            // 3) 调用 clean_subagents.py 物理清理该会话派生的磁盘孤儿 Subagent 目录
                            const cleanScriptPath = resolveCleanSubagentsScript();
                            if (cleanScriptPath && fs.existsSync(cleanScriptPath)) {
                                try {
                                    execSync(`python3 "${cleanScriptPath}" --session "${session}" --min-age-hours 0 --quiet`, {
                                        stdio: ['pipe', 'pipe', 'pipe'],
                                        timeout: 20000
                                    });
                                } catch (e) {
                                    // Best-effort subagent disk cleanup
                                }
                            }

                            gcSummary.subagentGc = { executed: true };
                        }
                    }
                }

                return { success: true, gc: gcSummary };
            } catch (err) {
                return { success: false, error: err.message };
            }
        }
        return { success: false, error: 'Task not found' };
    }

    // 全新接口：放弃/删除任务 (直接删除对应的 Markdown 文件)
    if (action === 'abandon_task' || action === 'delete_task') {
        const taskId = query.task;
        if (!taskId) return { success: false, error: 'No task id' };

        const safeTaskId = path.basename(taskId);
        const taskPath = path.join(tasksDir, safeTaskId);
        if (fs.existsSync(taskPath)) {
            try {
                fs.unlinkSync(taskPath);
                return { success: true };
            } catch (err) {
                return { success: false, error: err.message };
            }
        }
        return { success: false, error: 'Task not found' };
    }

    // 全新接口：使用 Qled 打开任务 Markdown 文件
    if (action === 'open_task' || action === 'open_qled') {
        const taskId = query.task;
        if (!taskId) return { success: false, error: 'No task id' };

        const safeTaskId = path.basename(taskId);
        const taskPath = path.join(tasksDir, safeTaskId);
        if (fs.existsSync(taskPath)) {
            exec(`open "qled://open?path=${encodeURI(taskPath)}"`, (err) => {
                if (err) console.error('[pm_dashboard_api] open qled error:', err);
            });
            return { success: true, path: taskPath };
        }
        return { success: false, error: 'Task not found' };
    }

    return { success: false, error: 'Unknown action' };
};
