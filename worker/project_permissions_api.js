/**
 * Antigravity Project-Level Permissions & MCP Isolation Worker API
 * Path: worker/project_permissions_api.js
 * Task ID: subagent_mcp_isolation_auto_allow_094
 *
 * Restores and manages per-project permission presets, granular execution/file/network policies,
 * project-scoped allow/deny/ask permission grants, per-project & global scoped rejected merge ancestor directories,
 * and per-project MCP server isolation policies via orthogonal whole-server mcp(<server>/*) deny rules
 * (plus auto-allow mcp(<server>/*) rules for enabled subagent-private MCP servers)
 * across ~/.gemini/config/projects/*.json, ~/.gemini/antigravity/project_permissions.json,
 * and ~/.gemini/antigravity/project_mcp.json.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_PROJECTS_DIR = path.join(os.homedir(), '.gemini/config/projects');
const DEFAULT_GLOBAL_CONFIG_PATH = path.join(os.homedir(), '.gemini/config/config.json');
const DEFAULT_CANONICAL_STORE_PATH = path.join(os.homedir(), '.gemini/antigravity/project_permissions.json');
const DEFAULT_MCP_STORE_PATH = path.join(os.homedir(), '.gemini/antigravity/project_mcp.json');
const DEFAULT_MCP_CONFIG_PATH = path.join(os.homedir(), '.gemini/config/mcp_config.json');
const DEFAULT_PLUGINS_DIR = path.join(os.homedir(), '.gemini/config/plugins');

const MCP_DISCOVERY_CACHE_TTL_MS = 10 * 1000;
const PERM_RECONCILE_CACHE_TTL_MS = 15 * 1000;

function resolveStorePaths() {
    return {
        PROJECTS_DIR: process.env.LEVIOSA_TEST_PROJECTS_DIR || DEFAULT_PROJECTS_DIR,
        GLOBAL_CONFIG_PATH: process.env.LEVIOSA_TEST_GLOBAL_CONFIG_PATH || DEFAULT_GLOBAL_CONFIG_PATH,
        CANONICAL_STORE_PATH: process.env.LEVIOSA_TEST_CANONICAL_STORE_PATH || DEFAULT_CANONICAL_STORE_PATH,
        MCP_STORE_PATH: process.env.LEVIOSA_TEST_MCP_STORE_PATH || DEFAULT_MCP_STORE_PATH,
        MCP_CONFIG_PATH: process.env.LEVIOSA_TEST_MCP_CONFIG_PATH || DEFAULT_MCP_CONFIG_PATH,
        PLUGINS_DIR: process.env.LEVIOSA_TEST_PLUGINS_DIR || DEFAULT_PLUGINS_DIR
    };
}

function safeDecode(val) {
    if (typeof val !== 'string') return '';
    try {
        return val.includes('%') ? decodeURIComponent(val) : val;
    } catch (e) {
        return val;
    }
}

function readJsonSafe(filePath, fallback = null) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const raw = fs.readFileSync(filePath, 'utf-8');
        return JSON.parse(raw);
    } catch (e) {
        return fallback;
    }
}

function writeJsonAtomic(filePath, data) {
    const parentDir = path.dirname(filePath);
    if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
    }
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, filePath);
}

function normalizeBareDirTarget(rawTarget, isUrlHint = false) {
    const raw = String(rawTarget || '').trim();
    if (!raw) return '';

    const urlMatch = raw.match(/^(https?:\/\/[^\/]+)(\/.*)?$/i);
    if (urlMatch) {
        const origin = urlMatch[1].toLowerCase();
        const strippedRest = (urlMatch[2] || '').replace(/(?:\/\*\*|\/\*|\/)+$/, '');
        const segs = strippedRest.split('/').filter(Boolean);
        return segs.length === 0 ? `${origin}/` : `${origin}/${segs.join('/')}/`;
    }

    const decoded = safeDecode(raw.replace(/^file:\/\//i, '')).trim();
    if (!decoded) return '';

    if (decoded.startsWith('~/') || decoded === '~' || decoded === '~/**' || decoded === '~/*') {
        const stripped = decoded.replace(/(?:\/\*\*|\/\*|\/)+$/, '');
        const sub = stripped === '~' ? '' : stripped.slice(2);
        const segs = sub.split('/').filter(Boolean);
        return segs.length === 0 ? '~/' : `~/${segs.join('/')}/`;
    }

    if (decoded.startsWith('/')) {
        const stripped = decoded.replace(/(?:\/\*\*|\/\*|\/)+$/, '');
        const segs = stripped.split('/').filter(Boolean);
        return segs.length === 0 ? '/' : `/${segs.join('/')}/`;
    }

    const domainRegex = isUrlHint
        ? /^([a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d+)?)(\/.*)?$/i
        : /^([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?)(\/.*)?$/i;
    const domainMatch = decoded.match(domainRegex);
    if (domainMatch) {
        const host = domainMatch[1].toLowerCase();
        const strippedRest = (domainMatch[2] || '').replace(/(?:\/\*\*|\/\*|\/)+$/, '');
        const segs = strippedRest.split('/').filter(Boolean);
        return segs.length === 0 ? `${host}/` : `${host}/${segs.join('/')}/`;
    }

    return decoded.replace(/\/+$/, '') + '/';
}

function normalizeRejectedActionToken(rawAction) {
    const norm = String(rawAction || '').trim().toLowerCase();
    switch (norm) {
        case 'read':
        case 'read_file':
            return 'read_file';
        case 'write':
        case 'write_file':
            return 'write_file';
        case 'url':
        case 'read_url':
            return 'read_url';
        case 'execute_url':
            return 'execute_url';
        case 'download_url':
            return 'download_url';
        case '*':
            return '*';
        default:
            return norm || '*';
    }
}

function normalizeSingleRejectedDir(dirVal) {
    const raw = String(dirVal || '').trim();
    if (!raw) return '';

    const scopedMatch = raw.match(/^(allow|deny|ask|\*):([a-zA-Z_][a-zA-Z0-9_*-]*|\*):([\s\S]+)$/i);
    if (scopedMatch) {
        const mode = scopedMatch[1].toLowerCase();
        const exactAction = normalizeRejectedActionToken(scopedMatch[2]);
        const isUrlHint =
            exactAction === 'read_url' ||
            exactAction === 'execute_url' ||
            exactAction === 'download_url';
        const normDir = normalizeBareDirTarget(scopedMatch[3], isUrlHint);
        if (!normDir) return '';
        if (mode === '*' && exactAction === '*') {
            return normDir;
        }
        return `${mode}:${exactAction}:${normDir}`;
    }

    return normalizeBareDirTarget(raw, false);
}

function normalizeRejectedMergeDirs(rawArr, canonicalArr) {
    const source = Array.isArray(rawArr)
        ? rawArr
        : Array.isArray(canonicalArr)
            ? canonicalArr
            : [];
    const out = [];
    const seen = new Set();
    for (const item of source) {
        const norm = normalizeSingleRejectedDir(item);
        if (norm && !seen.has(norm)) {
            seen.add(norm);
            out.push(norm);
        }
    }
    return out;
}

function normalizeGlobalRejectedMergeDirs(rawObj) {
    if (Array.isArray(rawObj)) {
        return {
            local: normalizeRejectedMergeDirs(rawObj, []),
            remote: []
        };
    }
    if (rawObj && typeof rawObj === 'object') {
        return {
            local: normalizeRejectedMergeDirs(rawObj.local, []),
            remote: normalizeRejectedMergeDirs(rawObj.remote, [])
        };
    }
    return { local: [], remote: [] };
}

function loadCanonicalStore(canonicalStorePath) {
    const data = readJsonSafe(canonicalStorePath, null);
    if (data && typeof data === 'object') {
        data.projects = data.projects && typeof data.projects === 'object' ? data.projects : {};
        data.byName = data.byName && typeof data.byName === 'object' ? data.byName : {};
        data.globalRejectedMergeDirs = normalizeGlobalRejectedMergeDirs(data.globalRejectedMergeDirs);
        return data;
    }
    return {
        version: 1,
        updatedAt: new Date().toISOString(),
        projects: {},
        byName: {},
        globalRejectedMergeDirs: { local: [], remote: [] }
    };
}

function saveCanonicalStore(canonicalStorePath, store) {
    store.updatedAt = new Date().toISOString();
    writeJsonAtomic(canonicalStorePath, store);
}

/**
 * Canonical MCP Policy Store & Discovery Helpers
 */
function sortServerNamesAlphabetically(namesIterable) {
    const arr = Array.from(new Set(
        Array.from(namesIterable || [])
            .map(s => String(s || '').trim())
            .filter(Boolean)
    ));
    arr.sort((a, b) => {
        const cmp = a.toLowerCase().localeCompare(b.toLowerCase());
        if (cmp !== 0) return cmp;
        return a < b ? -1 : a > b ? 1 : 0;
    });
    return arr;
}

function sanitizeMcpComponent(val) {
    return String(val || '').trim().replace(/[^a-zA-Z0-9_-]+/g, '_');
}

function loadMcpStore(mcpStorePath) {
    const data = readJsonSafe(mcpStorePath, null);
    if (data && typeof data === 'object') {
        const rawPolicies = (data.serverPolicies && typeof data.serverPolicies === 'object') ? data.serverPolicies : {};
        const normalizedPolicies = {};
        for (const [k, v] of Object.entries(rawPolicies)) {
            const cleanName = String(k || '').trim();
            if (!cleanName) continue;
            normalizedPolicies[cleanName] = {
                defaultEnabled: v && typeof v === 'object' ? v.defaultEnabled !== false : true
            };
        }

        // Populate knownServers strictly from data.knownServers when present (fall back to
        // serverPolicies keys only if knownServers is missing) so pruned/inactive servers
        // with remembered defaultEnabled=false policies do not resurrect as phantom rows.
        const rawKnownSource = Array.isArray(data.knownServers)
            ? data.knownServers
            : Object.keys(normalizedPolicies);
        const knownServers = sortServerNamesAlphabetically(rawKnownSource);
        for (const srv of knownServers) {
            if (!normalizedPolicies[srv]) {
                normalizedPolicies[srv] = { defaultEnabled: true };
            }
        }

        return {
            version: data.version || 1,
            updatedAt: data.updatedAt || new Date().toISOString(),
            knownServers,
            serverPolicies: normalizedPolicies,
            projects: data.projects && typeof data.projects === 'object' ? data.projects : {},
            byName: data.byName && typeof data.byName === 'object' ? data.byName : {}
        };
    }

    return {
        version: 1,
        updatedAt: new Date().toISOString(),
        knownServers: [],
        serverPolicies: {},
        projects: {},
        byName: {}
    };
}

function saveMcpStore(mcpStorePath, store) {
    store.version = store.version || 1;
    store.updatedAt = new Date().toISOString();
    writeJsonAtomic(mcpStorePath, store);
}

function parseYamlScalar(rawVal) {
    let s = String(rawVal || '').trim();
    if (!s) return '';
    if (s.startsWith('"')) {
        let out = '';
        for (let i = 1; i < s.length; i++) {
            if (s[i] === '\\' && i + 1 < s.length) {
                out += s[i + 1];
                i++;
            } else if (s[i] === '"') {
                return out.trim();
            } else {
                out += s[i];
            }
        }
        return out.trim();
    }
    if (s.startsWith("'")) {
        let out = '';
        for (let i = 1; i < s.length; i++) {
            if (s[i] === "'" && s[i + 1] === "'") {
                out += "'";
                i++;
            } else if (s[i] === "'") {
                return out.trim();
            } else {
                out += s[i];
            }
        }
        return out.trim();
    }
    const commentIdx = s.search(/(?:^|\s)#/);
    if (commentIdx !== -1) {
        s = s.slice(0, commentIdx);
    }
    return s.trim();
}

function parseInlineYamlObjectFields(rawObjStr) {
    const trimmed = String(rawObjStr || '').trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return {};
    const fields = {};
    // Split on top-level commas outside quotes
    const parts = [];
    let curr = '';
    let quoteChar = '';
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quoteChar) {
            curr += ch;
            if (ch === '\\' && quoteChar === '"' && i + 1 < inner.length) {
                curr += inner[++i];
            } else if (ch === quoteChar) {
                quoteChar = '';
            }
        } else if (ch === '"' || ch === "'") {
            quoteChar = ch;
            curr += ch;
        } else if (ch === ',') {
            parts.push(curr);
            curr = '';
        } else {
            curr += ch;
        }
    }
    if (curr.trim()) parts.push(curr);

    for (const part of parts) {
        const colonIdx = part.indexOf(':');
        if (colonIdx === -1) continue;
        const key = parseYamlScalar(part.slice(0, colonIdx)).toLowerCase();
        const val = parseYamlScalar(part.slice(colonIdx + 1));
        if (key) fields[key] = val;
    }
    return fields;
}

/**
 * Defensive zero-dependency YAML frontmatter parser for custom agent markdown files.
 * Extracts top-level `name`, `disabled`, and `mcpServers` sequence (or mapping) entries.
 */
function parseAgentMarkdownMcpServers(markdownText, fallbackAgentName = '') {
    const fallbackName = String(fallbackAgentName || '').trim();
    const emptyResult = { agentName: fallbackName, servers: [] };
    if (typeof markdownText !== 'string' || !markdownText.trim()) {
        return emptyResult;
    }

    const normalized = markdownText.replace(/^\uFEFF/, '');
    const fmMatch = normalized.match(/^[ \t]*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
    if (!fmMatch) {
        return emptyResult;
    }

    const lines = fmMatch[1].split(/\r?\n/);
    let agentName = fallbackName;
    let agentDisabled = false;
    let inMcpServers = false;
    let mcpMode = null; // 'sequence' | 'map'
    let mcpItemIndent = null;
    let currentItem = null;
    let currentPropIndent = null;
    const rawItems = [];

    const flushCurrentItem = () => {
        if (currentItem) {
            rawItems.push(currentItem);
            currentItem = null;
            currentPropIndent = null;
        }
    };

    const applyFieldToCurrentItem = (rawKey, rawVal) => {
        if (!currentItem) return;
        const key = parseYamlScalar(rawKey).toLowerCase();
        const val = parseYamlScalar(rawVal);
        if (key === 'name') {
            currentItem.name = val;
        } else if (key === 'disabled') {
            currentItem.disabled = val.toLowerCase() === 'true';
        }
    };

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        const leadingMatch = rawLine.match(/^[ \t]*/);
        const indent = leadingMatch ? leadingMatch[0].replace(/\t/g, '  ').length : 0;

        if (inMcpServers) {
            // Top-level key (indent 0 and not a YAML sequence item) ends the mcpServers block
            if (indent === 0 && !trimmed.startsWith('-')) {
                flushCurrentItem();
                inMcpServers = false;
                mcpMode = null;
                mcpItemIndent = null;
            } else {
                const seqMatch = rawLine.match(/^[ \t]*-(?:[ \t]+(.*))?$/);
                if (mcpMode === null) {
                    if (seqMatch) {
                        mcpMode = 'sequence';
                        mcpItemIndent = indent;
                    } else if (indent > 0 && trimmed.includes(':')) {
                        mcpMode = 'map';
                        mcpItemIndent = indent;
                    } else {
                        continue;
                    }
                }

                if (mcpMode === 'sequence') {
                    if (seqMatch && indent === mcpItemIndent) {
                        flushCurrentItem();
                        currentItem = { name: '', disabled: false };
                        currentPropIndent = null;

                        const rest = String(seqMatch[1] || '').trim();
                        if (rest && !rest.startsWith('#')) {
                            const inlineObj = parseInlineYamlObjectFields(rest);
                            if (inlineObj) {
                                if (inlineObj.name) currentItem.name = inlineObj.name;
                                if (inlineObj.disabled && inlineObj.disabled.toLowerCase() === 'true') {
                                    currentItem.disabled = true;
                                }
                            } else {
                                const kvMatch = rest.match(/^([^:#]+):(.*)$/);
                                if (kvMatch) {
                                    applyFieldToCurrentItem(kvMatch[1], kvMatch[2]);
                                }
                            }
                        }
                        continue;
                    }

                    if (currentItem && indent > mcpItemIndent) {
                        // Only inspect direct properties of the current sequence object,
                        // ignoring nested blocks such as `args:` items or `env:` keys.
                        if (currentPropIndent === null && !trimmed.startsWith('-')) {
                            currentPropIndent = indent;
                        }
                        if (currentPropIndent !== null && indent === currentPropIndent && !trimmed.startsWith('-')) {
                            const kvMatch = trimmed.match(/^([^:#]+):(.*)$/);
                            if (kvMatch) {
                                applyFieldToCurrentItem(kvMatch[1], kvMatch[2]);
                            }
                        }
                    }
                    continue;
                }

                if (mcpMode === 'map') {
                    if (indent === mcpItemIndent && !trimmed.startsWith('-')) {
                        const kvMatch = trimmed.match(/^([^:#]+):(.*)$/);
                        if (kvMatch) {
                            flushCurrentItem();
                            const srvKey = parseYamlScalar(kvMatch[1]);
                            const restVal = String(kvMatch[2] || '').trim();
                            currentItem = { name: srvKey, disabled: false };
                            currentPropIndent = null;
                            if (restVal) {
                                const inlineObj = parseInlineYamlObjectFields(restVal);
                                if (inlineObj) {
                                    if (inlineObj.name) currentItem.name = inlineObj.name;
                                    if (inlineObj.disabled && inlineObj.disabled.toLowerCase() === 'true') {
                                        currentItem.disabled = true;
                                    }
                                }
                            }
                        }
                    } else if (currentItem && indent > mcpItemIndent) {
                        if (currentPropIndent === null && !trimmed.startsWith('-')) {
                            currentPropIndent = indent;
                        }
                        if (currentPropIndent !== null && indent === currentPropIndent && !trimmed.startsWith('-')) {
                            const kvMatch = trimmed.match(/^([^:#]+):(.*)$/);
                            if (kvMatch) {
                                const key = parseYamlScalar(kvMatch[1]).toLowerCase();
                                const val = parseYamlScalar(kvMatch[2]);
                                if (key === 'disabled') {
                                    currentItem.disabled = val.toLowerCase() === 'true';
                                } else if (key === 'name' && val) {
                                    currentItem.name = val;
                                }
                            }
                        }
                    }
                    continue;
                }
            }
        }

        // Top-level frontmatter key
        if (indent === 0) {
            const topKv = trimmed.match(/^([^:#]+):(.*)$/);
            if (!topKv) continue;
            const key = parseYamlScalar(topKv[1]).toLowerCase();
            const rawVal = String(topKv[2] || '').trim();
            if (key === 'name') {
                const parsedName = parseYamlScalar(rawVal);
                if (parsedName) agentName = parsedName;
            } else if (key === 'disabled') {
                agentDisabled = parseYamlScalar(rawVal).toLowerCase() === 'true';
            } else if (key === 'mcpservers') {
                const scalarVal = parseYamlScalar(rawVal);
                if (!scalarVal || scalarVal === '') {
                    inMcpServers = true;
                    mcpMode = null;
                    mcpItemIndent = null;
                    currentItem = null;
                    currentPropIndent = null;
                }
            }
        }
    }

    flushCurrentItem();

    if (agentDisabled) {
        return { agentName, servers: [] };
    }

    const seen = new Set();
    const servers = [];
    for (const item of rawItems) {
        if (!item || item.disabled === true) continue;
        const cleanName = String(item.name || '').trim();
        if (!cleanName || seen.has(cleanName)) continue;
        seen.add(cleanName);
        servers.push(cleanName);
    }

    return { agentName, servers };
}

function collectAgentMarkdownFiles(agentsDir) {
    const found = [];
    if (!agentsDir || !fs.existsSync(agentsDir)) return found;
    let entries = [];
    try {
        entries = fs.readdirSync(agentsDir);
    } catch (e) {
        return found;
    }

    for (const entry of entries) {
        const entryPath = path.join(agentsDir, entry);
        let stat = null;
        try {
            stat = fs.statSync(entryPath);
        } catch (e) {
            continue;
        }
        if (stat.isFile() && /\.md$/i.test(entry)) {
            found.push({
                filePath: entryPath,
                fallbackAgentName: path.basename(entry, path.extname(entry))
            });
        } else if (stat.isDirectory()) {
            const nestedAgentPath = path.join(entryPath, 'agent.md');
            try {
                if (fs.existsSync(nestedAgentPath) && fs.statSync(nestedAgentPath).isFile()) {
                    found.push({
                        filePath: nestedAgentPath,
                        fallbackAgentName: entry
                    });
                }
            } catch (e) {}
        }
    }
    return found;
}

/**
 * Bug Fix Documentation:
 * 1. Specific Problem Fixed:
 *    When a plugin (e.g. plugin.json name="gemini-api") declared an MCP server key sharing a hyphenated
 *    prefix (e.g. "gemini-api-docs"), the previous `!serverKey.startsWith(\`${pluginPrefix}-\`)` guard
 *    treated it as already prefixed and emitted a phantom unprefixed server name ("gemini-api-docs")
 *    alongside the live LanguageServer name ("gemini-api_gemini-api-docs").
 * 2. Resolution Logic:
 *    Always join `${pluginPrefix}_${sanitizeMcpComponent(serverKey)}` (only skipping prefixing if the
 *    key already begins with `${pluginPrefix}_`), matching Antigravity Go's PluginMcpServerName convention.
 *    Extended in Task 094 to also scan custom agent markdown frontmatter (`agents/<file>.md` and
 *    `agents/<dir>/agent.md`) across enabled plugins and standalone `~/.gemini/config/agents` for
 *    subagent-private MCP servers with global-wins scope precedence.
 * 3. Caveats for Subsequent Development:
 *    Live `GetMcpServerStates` remains authoritative for global runtime names; `discoverConfiguredMcpServersWithMeta()`
 *    must never re-introduce hyphen-prefix exemptions or downgrade a `'global'` server to `'subagent'`.
 */
function discoverConfiguredMcpServersWithMeta(mcpConfigPath, globalConfigPath, pluginsDir) {
    const discovered = new Set();
    const serverMeta = {};

    // 1. Standalone mcp_config.json (global scope)
    const mcpCfg = readJsonSafe(mcpConfigPath, null);
    if (mcpCfg && mcpCfg.mcpServers && typeof mcpCfg.mcpServers === 'object') {
        for (const [rawKey, entry] of Object.entries(mcpCfg.mcpServers)) {
            const serverKey = String(rawKey || '').trim();
            if (!serverKey) continue;
            if (entry && typeof entry === 'object' && entry.disabled === true) continue;
            discovered.add(serverKey);
            serverMeta[serverKey] = { scope: 'global' };
        }
    }

    // 2. Installed enabled plugins (1 level deep in pluginsDir)
    const globalCfg = readJsonSafe(globalConfigPath, {}) || {};
    const enabledPluginAgentDirs = [];
    if (pluginsDir && fs.existsSync(pluginsDir)) {
        let entries = [];
        try {
            entries = fs.readdirSync(pluginsDir);
        } catch (e) {
            entries = [];
        }

        for (const dirName of entries) {
            const subDirPath = path.join(pluginsDir, dirName);
            let isDir = false;
            try {
                isDir = fs.statSync(subDirPath).isDirectory();
            } catch (e) {
                isDir = false;
            }
            if (!isDir) continue;

            const pluginJsonPath = path.join(subDirPath, 'plugin.json');
            const pluginMcpPath = path.join(subDirPath, 'mcp_config.json');
            const pluginAgentsDir = path.join(subDirPath, 'agents');
            const hasPluginJson = fs.existsSync(pluginJsonPath);
            const pluginJson = hasPluginJson ? readJsonSafe(pluginJsonPath, null) : null;

            const globalPluginEntry = globalCfg?.plugins && typeof globalCfg.plugins === 'object'
                ? globalCfg.plugins[dirName]
                : undefined;
            const isEnabled = (globalPluginEntry && typeof globalPluginEntry.enabled === 'boolean')
                ? globalPluginEntry.enabled
                : (pluginJson && typeof pluginJson === 'object' ? pluginJson.disabled !== true : true);
            if (!isEnabled) continue;

            if (fs.existsSync(pluginAgentsDir)) {
                enabledPluginAgentDirs.push({
                    agentsDir: pluginAgentsDir,
                    pluginName: String((pluginJson && typeof pluginJson === 'object' && pluginJson.name) || dirName).trim()
                });
            }

            if (!hasPluginJson || !fs.existsSync(pluginMcpPath)) continue;
            const pluginMcp = readJsonSafe(pluginMcpPath, null);
            if (!pluginJson || typeof pluginJson !== 'object' || !pluginMcp || typeof pluginMcp !== 'object') continue;

            const pluginPrefix = sanitizeMcpComponent(pluginJson.name || dirName);
            const pluginServers = pluginMcp.mcpServers;
            if (!pluginServers || typeof pluginServers !== 'object') continue;

            for (const [rawKey, entry] of Object.entries(pluginServers)) {
                const serverKey = String(rawKey || '').trim();
                if (!serverKey) continue;
                if (entry && typeof entry === 'object' && entry.disabled === true) continue;

                const sanitizedKey = sanitizeMcpComponent(serverKey) || serverKey;
                let finalName = sanitizedKey;
                if (pluginPrefix && !sanitizedKey.startsWith(`${pluginPrefix}_`)) {
                    finalName = `${pluginPrefix}_${sanitizedKey}`;
                }
                discovered.add(finalName);
                serverMeta[finalName] = { scope: 'global' };
            }
        }
    }

    // 3. Subagent-private MCP servers declared in custom agent markdown frontmatter
    //    Scan AFTER global discovery so global-wins precedence is strictly guaranteed.
    const agentScanSources = [...enabledPluginAgentDirs];
    if (mcpConfigPath) {
        const standaloneAgentsDir = path.join(path.dirname(mcpConfigPath), 'agents');
        if (fs.existsSync(standaloneAgentsDir)) {
            agentScanSources.push({
                agentsDir: standaloneAgentsDir,
                pluginName: ''
            });
        }
    }

    for (const source of agentScanSources) {
        const mdFiles = collectAgentMarkdownFiles(source.agentsDir);
        for (const mdInfo of mdFiles) {
            let mdText = '';
            try {
                mdText = fs.readFileSync(mdInfo.filePath, 'utf-8');
            } catch (e) {
                continue;
            }
            const parsed = parseAgentMarkdownMcpServers(mdText, mdInfo.fallbackAgentName);
            for (const srvName of parsed.servers) {
                const cleanSrv = String(srvName || '').trim();
                if (!cleanSrv) continue;
                // Precedence: NEVER downgrade a server already discovered as 'global'
                if (serverMeta[cleanSrv]?.scope === 'global') continue;
                discovered.add(cleanSrv);
                if (!serverMeta[cleanSrv]) {
                    serverMeta[cleanSrv] = {
                        scope: 'subagent',
                        agentName: parsed.agentName || mdInfo.fallbackAgentName || '',
                        pluginName: source.pluginName || ''
                    };
                }
            }
        }
    }

    return {
        servers: sortServerNamesAlphabetically(discovered),
        serverMeta
    };
}

function getCachedConfiguredMcpServersWithMeta(mcpConfigPath, globalConfigPath, pluginsDir, forceDiscovery = false) {
    if (!(globalThis.__leviosaMcpDiscoveryCache instanceof Map)) {
        globalThis.__leviosaMcpDiscoveryCache = new Map();
    }
    const cache = globalThis.__leviosaMcpDiscoveryCache;
    const key = `${mcpConfigPath || ''}|${globalConfigPath || ''}|${pluginsDir || ''}`;
    const now = Date.now();

    if (!forceDiscovery) {
        const cached = cache.get(key);
        if (cached && (now - cached.ts) < MCP_DISCOVERY_CACHE_TTL_MS) {
            return cached.value;
        }
    } else {
        cache.delete(key);
    }

    const value = discoverConfiguredMcpServersWithMeta(mcpConfigPath, globalConfigPath, pluginsDir);
    cache.set(key, { ts: now, value });
    return value;
}

function discoverConfiguredMcpServers(mcpConfigPath, globalConfigPath, pluginsDir) {
    return discoverConfiguredMcpServersWithMeta(mcpConfigPath, globalConfigPath, pluginsDir).servers;
}

function mergeKnownServersIntoMcpStore(mcpStore, serverNames, serverMetaMap = {}) {
    if (!mcpStore || typeof mcpStore !== 'object') return false;
    const prevKnown = Array.isArray(mcpStore.knownServers) ? mcpStore.knownServers : [];
    const knownSet = new Set(prevKnown.map(s => String(s || '').trim()).filter(Boolean));
    let changed = false;

    for (const rawName of (Array.isArray(serverNames) ? serverNames : [])) {
        const name = String(rawName || '').trim();
        if (!name) continue;
        if (!knownSet.has(name)) {
            knownSet.add(name);
            changed = true;
        }
        if (!mcpStore.serverPolicies[name] || typeof mcpStore.serverPolicies[name] !== 'object') {
            const isSubagent = serverMetaMap?.[name]?.scope === 'subagent';
            mcpStore.serverPolicies[name] = { defaultEnabled: !isSubagent };
            changed = true;
        }
    }

    const sorted = sortServerNamesAlphabetically(knownSet);
    if (sorted.length !== prevKnown.length || sorted.some((v, idx) => v !== prevKnown[idx])) {
        mcpStore.knownServers = sorted;
        changed = true;
    }
    return changed;
}

function buildMcpPolicyResponse(mcpStore, serverMetaMap = {}) {
    const serverPolicies = {};
    for (const [k, v] of Object.entries(mcpStore?.serverPolicies || {})) {
        serverPolicies[k] = {
            defaultEnabled: v && typeof v === 'object' ? v.defaultEnabled !== false : true
        };
    }
    const knownServers = [...(mcpStore?.knownServers || [])];
    const serverMeta = {};
    for (const srv of knownServers) {
        const meta = serverMetaMap && typeof serverMetaMap === 'object' ? serverMetaMap[srv] : null;
        if (meta && typeof meta === 'object' && meta.scope === 'subagent') {
            serverMeta[srv] = {
                scope: 'subagent',
                agentName: String(meta.agentName || '').trim(),
                pluginName: String(meta.pluginName || '').trim()
            };
        } else {
            serverMeta[srv] = {
                scope: 'global',
                agentName: '',
                pluginName: ''
            };
        }
    }
    return {
        knownServers,
        serverPolicies,
        serverMeta
    };
}

/**
 * Orthogonal Rule Computation & Clobber-Proof Merging
 */
function formatManagedMcpRule(serverName) {
    return `mcp(${String(serverName || '').trim()}/*)`;
}

function formatManagedMcpDenyRule(serverName) {
    return formatManagedMcpRule(serverName);
}

function parseWholeServerMcpRule(ruleStr) {
    const m = String(ruleStr || '').trim().match(/^mcp\(([^\/:*\s]+)[\/:]\*\)$/i);
    return m ? m[1].trim() : null;
}

function getManagedServerSet(mcpStore) {
    return new Set([
        ...(Array.isArray(mcpStore?.knownServers) ? mcpStore.knownServers : []),
        ...Object.keys(mcpStore?.serverPolicies || {})
    ]);
}

function getManagedSubagentServerSet(mcpStore, serverMetaMap = {}) {
    const subagentSet = new Set();
    if (serverMetaMap && typeof serverMetaMap === 'object') {
        for (const [srv, meta] of Object.entries(serverMetaMap)) {
            const cleanSrv = String(srv || '').trim();
            if (cleanSrv && meta && meta.scope === 'subagent') {
                subagentSet.add(cleanSrv);
            }
        }
    }
    return subagentSet;
}

function computeEffectiveProjectMcpState(projectId, projectName, mcpStore, serverMetaMap = {}) {
    const cleanId = String(projectId || '').trim();
    const lowerName = String(projectName || '').toLowerCase().trim();
    const projEntry = (cleanId && mcpStore?.projects?.[cleanId]) ||
        (lowerName && mcpStore?.byName?.[lowerName]) ||
        null;

    // Iterate ONLY mcpStore.knownServers so inactive/pruned servers with remembered
    // defaultEnabled=false policies in serverPolicies do not generate phantom entries or denies.
    const allKnownServers = sortServerNamesAlphabetically(
        Array.isArray(mcpStore?.knownServers) ? mcpStore.knownServers : []
    );
    const servers = {};
    const disabledServers = [];
    const enabledSubagentServers = [];
    let enabledCount = 0;
    let overrideCount = 0;

    for (const srv of allKnownServers) {
        const meta = serverMetaMap && typeof serverMetaMap === 'object' ? (serverMetaMap[srv] || null) : null;
        const scope = meta?.scope === 'subagent' ? 'subagent' : 'global';
        const fallbackDefault = scope === 'subagent' ? false : true;
        const storedPolicy = mcpStore?.serverPolicies?.[srv];
        const defaultEnabled = storedPolicy && typeof storedPolicy.defaultEnabled === 'boolean'
            ? storedPolicy.defaultEnabled
            : fallbackDefault;
        const rawOverride = projEntry?.overrides?.[srv];
        const hasOverride = typeof rawOverride === 'boolean';
        const enabled = hasOverride ? rawOverride : defaultEnabled;

        servers[srv] = {
            enabled,
            defaultEnabled,
            hasOverride,
            scope,
            agentName: String(meta?.agentName || '').trim(),
            pluginName: String(meta?.pluginName || '').trim()
        };
        if (enabled) {
            enabledCount++;
            if (scope === 'subagent') {
                enabledSubagentServers.push(srv);
            }
        } else {
            disabledServers.push(srv);
        }
        if (hasOverride) {
            overrideCount++;
        }
    }

    return {
        servers,
        disabledServers,
        enabledSubagentServers,
        enabledCount,
        totalCount: allKnownServers.length,
        overrideCount
    };
}

function mergeManualAndManagedMcpGrants(
    grantsObj,
    disabledServers,
    managedServerSet,
    enabledSubagentServers = [],
    managedSubagentServerSet = null
) {
    const baseAllow = Array.isArray(grantsObj?.allow) ? [...grantsObj.allow] : [];
    const baseDeny = Array.isArray(grantsObj?.deny) ? [...grantsObj.deny] : [];
    const baseAsk = Array.isArray(grantsObj?.ask) ? [...grantsObj.ask] : [];

    const managedLower = new Set();
    if (managedServerSet) {
        for (const s of managedServerSet) {
            managedLower.add(String(s).toLowerCase());
        }
    }

    const managedSubagentLower = new Set();
    if (managedSubagentServerSet) {
        for (const s of managedSubagentServerSet) {
            managedSubagentLower.add(String(s).toLowerCase());
        }
    }

    const manualAllow = baseAllow.filter(rule => {
        const parsedSrv = parseWholeServerMcpRule(rule);
        if (!parsedSrv) return true;
        if (!managedSubagentServerSet || managedSubagentServerSet.size === 0) return true;
        return !(managedSubagentServerSet.has(parsedSrv) || managedSubagentLower.has(parsedSrv.toLowerCase()));
    });

    const manualDeny = baseDeny.filter(rule => {
        const parsedSrv = parseWholeServerMcpRule(rule);
        if (!parsedSrv) return true;
        return !(managedServerSet?.has(parsedSrv) || managedLower.has(parsedSrv.toLowerCase()));
    });

    const manualGrants = {
        allow: manualAllow,
        deny: manualDeny,
        ask: baseAsk
    };

    const effectiveAllowSet = new Set(manualAllow);
    for (const srv of (Array.isArray(enabledSubagentServers) ? enabledSubagentServers : [])) {
        const cleanSrv = String(srv || '').trim();
        if (cleanSrv) {
            effectiveAllowSet.add(formatManagedMcpRule(cleanSrv));
        }
    }

    const effectiveDenySet = new Set(manualDeny);
    for (const srv of (Array.isArray(disabledServers) ? disabledServers : [])) {
        const cleanSrv = String(srv || '').trim();
        if (cleanSrv) {
            effectiveDenySet.add(formatManagedMcpRule(cleanSrv));
        }
    }

    const effectiveGrants = {
        allow: Array.from(effectiveAllowSet),
        deny: Array.from(effectiveDenySet),
        ask: [...baseAsk]
    };

    return { manualGrants, effectiveGrants };
}

function loadGlobalBaseline(globalConfigPath) {
    const cfg = readJsonSafe(globalConfigPath, {});
    const us = (cfg && cfg.userSettings) || {};
    const grantsObj = us.globalPermissionGrants || {};
    return {
        permissionPreset: us.permissionPreset || 'AGENT_PERMISSION_PRESET_DEFAULT',
        autoExecutionPolicy: us.autoExecutionPolicy || 'CASCADE_COMMANDS_AUTO_EXECUTION_PROCEED_IN_SANDBOX',
        sandboxMode: us.enableTerminalSandbox !== undefined ? Boolean(us.enableTerminalSandbox) : true,
        fileAccessPolicy: us.nonWorkspaceFileAccessPolicy || 'AGENT_SETTING_POLICY_ASK',
        internetPolicy: us.internetPolicy || 'AGENT_SETTING_POLICY_ASK',
        artifactReviewMode: us.artifactReviewMode || 'ARTIFACT_REVIEW_MODE_DEFAULT',
        permissionGrants: {
            allow: Array.isArray(grantsObj.allow) ? grantsObj.allow : [],
            deny: Array.isArray(grantsObj.deny) ? grantsObj.deny : [],
            ask: Array.isArray(grantsObj.ask) ? grantsObj.ask : []
        }
    };
}

function extractWorkspacePaths(rawProject) {
    const workspaces = [];
    const resources = rawProject?.projectResources?.resources;
    if (Array.isArray(resources)) {
        for (const r of resources) {
            const uri = r?.gitFolder?.folderUri || r?.folderUri || '';
            if (uri) {
                const cleanPath = safeDecode(uri.replace(/^file:\/\//, ''));
                workspaces.push(cleanPath);
            }
        }
    }
    const envs = rawProject?.environments?.environments;
    if (Array.isArray(envs)) {
        for (const env of envs) {
            const envRes = env?.resources?.resources;
            if (Array.isArray(envRes)) {
                for (const r of envRes) {
                    const uri = r?.gitFolder?.folderUri || r?.folderUri || '';
                    if (uri) {
                        const cleanPath = safeDecode(uri.replace(/^file:\/\//, ''));
                        if (!workspaces.includes(cleanPath)) workspaces.push(cleanPath);
                    }
                }
            }
        }
    }
    return workspaces;
}

function normalizeGrants(rawGrantsContainer, canonicalGrants) {
    const inner = rawGrantsContainer?.permissionGrants || rawGrantsContainer || {};
    const allow = Array.isArray(inner.allow)
        ? inner.allow
        : Array.isArray(canonicalGrants?.allow)
            ? canonicalGrants.allow
            : [];
    const deny = Array.isArray(inner.deny)
        ? inner.deny
        : Array.isArray(canonicalGrants?.deny)
            ? canonicalGrants.deny
            : [];
    const ask = Array.isArray(inner.ask)
        ? inner.ask
        : Array.isArray(canonicalGrants?.ask)
            ? canonicalGrants.ask
            : [];
    return {
        allow: Array.from(new Set(allow.map(s => String(s).trim()).filter(Boolean))),
        deny: Array.from(new Set(deny.map(s => String(s).trim()).filter(Boolean))),
        ask: Array.from(new Set(ask.map(s => String(s).trim()).filter(Boolean)))
    };
}

function normalizeSettings(rawSettings, canonicalSettings, globalBaseline) {
    const s = { ...(canonicalSettings || {}), ...(rawSettings || {}) };
    return {
        permissionPreset: s.permissionPreset || globalBaseline.permissionPreset || 'AGENT_PERMISSION_PRESET_DEFAULT',
        autoExecutionPolicy: s.autoExecutionPolicy || globalBaseline.autoExecutionPolicy || 'CASCADE_COMMANDS_AUTO_EXECUTION_PROCEED_IN_SANDBOX',
        sandboxMode: s.sandboxMode !== undefined ? Boolean(s.sandboxMode) : Boolean(globalBaseline.sandboxMode),
        fileAccessPolicy: s.fileAccessPolicy || globalBaseline.fileAccessPolicy || 'AGENT_SETTING_POLICY_ASK',
        internetPolicy: s.internetPolicy || globalBaseline.internetPolicy || 'AGENT_SETTING_POLICY_ASK',
        artifactReviewMode: s.artifactReviewMode || globalBaseline.artifactReviewMode || 'ARTIFACT_REVIEW_MODE_ALWAYS'
    };
}

function hasConfiguredProjectPermissions(rawProject, manualGrants) {
    const s = rawProject?.settings;
    const hasSettings = Boolean(
        s &&
        typeof s === 'object' &&
        (
            (s.autoExecutionPolicy && s.autoExecutionPolicy !== 'CASCADE_COMMANDS_AUTO_EXECUTION_UNSPECIFIED') ||
            (s.fileAccessPolicy && s.fileAccessPolicy !== 'AGENT_SETTING_POLICY_UNSPECIFIED') ||
            (s.internetPolicy && s.internetPolicy !== 'AGENT_SETTING_POLICY_UNSPECIFIED') ||
            s.sandboxMode !== undefined
        )
    );
    const hasGrants = Boolean(
        manualGrants &&
        (
            (Array.isArray(manualGrants.allow) && manualGrants.allow.length > 0) ||
            (Array.isArray(manualGrants.deny) && manualGrants.deny.length > 0) ||
            (Array.isArray(manualGrants.ask) && manualGrants.ask.length > 0)
        )
    );
    return hasSettings || hasGrants;
}

function normalizeProjectRecord(rawProject, filePath, canonicalStore, globalBaseline, mcpStore, serverMetaMap = {}) {
    const id = rawProject.id || path.basename(filePath, '.json');
    const name = rawProject.name || (id === 'outside-of-project' ? 'Outside of Project' : id);
    const canonical = canonicalStore.projects[id] || canonicalStore.byName[name] || null;
    const workspaces = extractWorkspacePaths(rawProject);
    const workspaceBasenames = workspaces.map(w => path.basename(w)).filter(Boolean);
    const rawGrants = normalizeGrants(rawProject.permissionGrants, canonical?.permissionGrants);
    const mcpState = computeEffectiveProjectMcpState(id, name, mcpStore, serverMetaMap);
    const managedServerSet = getManagedServerSet(mcpStore);
    const managedSubagentServerSet = getManagedSubagentServerSet(mcpStore, serverMetaMap);
    const { manualGrants, effectiveGrants } = mergeManualAndManagedMcpGrants(
        rawGrants,
        mcpState.disabledServers,
        managedServerSet,
        mcpState.enabledSubagentServers,
        managedSubagentServerSet
    );
    const rejectedMergeDirs = normalizeRejectedMergeDirs(rawProject.taichiRejectedMergeDirs, canonical?.rejectedMergeDirs);
    const settings = normalizeSettings(rawProject.settings, canonical?.settings, globalBaseline);

    let enabled = false;
    if (canonical && typeof canonical.enabled === 'boolean') {
        enabled = canonical.enabled;
    } else if (typeof rawProject.taichiProjectPermissionsEnabled === 'boolean') {
        enabled = rawProject.taichiProjectPermissionsEnabled;
    } else {
        // Guard: evaluate manualGrants (NOT effectiveGrants) so managed MCP allow/deny rules
        // NEVER falsely flip File/Exec permissions enabled state to true.
        enabled = hasConfiguredProjectPermissions(rawProject, manualGrants);
    }

    return {
        id,
        name,
        filePath,
        workspaces,
        workspaceBasenames,
        enabled,
        taichiProjectPermissionsEnabled: enabled,
        settings,
        permissionGrants: manualGrants,
        effectivePermissionGrants: effectiveGrants,
        mcpState,
        rejectedMergeDirs,
        isWorkspaceOnly: Boolean(rawProject.isWorkspaceOnly),
        archived: Boolean(rawProject.archived),
        updatedAt: rawProject.updatedAt || canonical?.updatedAt || null
    };
}

function scanAllProjects(projectsDir, canonicalStore, globalBaseline, mcpStore, serverMetaMap = {}) {
    const results = [];
    if (fs.existsSync(projectsDir)) {
        const files = fs.readdirSync(projectsDir).filter(f => f.endsWith('.json'));
        for (const file of files) {
            const fullPath = path.join(projectsDir, file);
            const raw = readJsonSafe(fullPath, null);
            if (!raw || typeof raw !== 'object') continue;
            results.push(normalizeProjectRecord(raw, fullPath, canonicalStore, globalBaseline, mcpStore, serverMetaMap));
        }
    }
    return results;
}

function writeEffectiveGrantsToRawProject(rawProject, effectiveGrants) {
    const prevOuter = (rawProject.permissionGrants && typeof rawProject.permissionGrants === 'object')
        ? rawProject.permissionGrants
        : {};
    const prevInner = (prevOuter.permissionGrants && typeof prevOuter.permissionGrants === 'object')
        ? prevOuter.permissionGrants
        : {};

    const nextInner = {
        ...prevInner,
        allow: [...effectiveGrants.allow]
    };
    if (effectiveGrants.deny.length > 0) {
        nextInner.deny = [...effectiveGrants.deny];
    } else {
        delete nextInner.deny;
    }
    if (effectiveGrants.ask.length > 0) {
        nextInner.ask = [...effectiveGrants.ask];
    } else {
        delete nextInner.ask;
    }

    rawProject.permissionGrants = {
        ...prevOuter,
        permissionGrants: nextInner,
        v2Migrated: true
    };
}

/**
 * Bug Fix Documentation:
 * 1. Specific Problem Fixed:
 *    Previously `reconcileAllProjectsMcpGrants` only compared `currentDiskDeny` against
 *    `effectiveGrants.deny` before deciding whether to write disk JSON. With dual-track
 *    subagent MCP auto-allow (`allow: ["mcp(<srv>/*)"]`), toggling or reconciling a subagent
 *    MCP whose `allow` list changed (while `deny` happened to match or vice versa) could skip
 *    writing the updated `allow` list to disk.
 * 2. Resolution Logic:
 *    Compare BOTH `currentDiskAllow` vs `effectiveGrants.allow` (`allowDiffers`) AND
 *    `currentDiskDeny` vs `effectiveGrants.deny` (`denyDiffers`), writing atomically whenever
 *    `allowDiffers || denyDiffers`, using `managedSubagentServerSet` derived from live `serverMetaMap`.
 * 3. Caveats for Subsequent Development:
 *    Always pass `serverMetaMap` from `discoverConfiguredMcpServersWithMeta` into reconciliation so
 *    subagent-private MCP servers keep orthogonal `allow`/`deny` symmetry without touching manual rules.
 */
function reconcileAllProjectsMcpGrants(
    projectsDir,
    canonicalStorePath,
    canonicalStore,
    mcpStore,
    globalBaseline,
    serverMetaMap = {}
) {
    if (!projectsDir || !fs.existsSync(projectsDir)) return 0;

    let updatedCount = 0;
    const nowIso = new Date().toISOString();
    const managedServerSet = getManagedServerSet(mcpStore);
    const managedSubagentServerSet = getManagedSubagentServerSet(mcpStore, serverMetaMap);
    const files = fs.readdirSync(projectsDir).filter(f => f.endsWith('.json') && f !== 'custom-project.json');

    for (const file of files) {
        const fullPath = path.join(projectsDir, file);
        const rawProject = readJsonSafe(fullPath, null);
        if (!rawProject || typeof rawProject !== 'object') continue;

        const id = rawProject.id || path.basename(file, '.json');
        const name = rawProject.name || (id === 'outside-of-project' ? 'Outside of Project' : id);
        const canonical = canonicalStore?.projects?.[id] || canonicalStore?.byName?.[name] || null;

        const rawGrants = normalizeGrants(rawProject.permissionGrants, canonical?.permissionGrants);
        const mcpState = computeEffectiveProjectMcpState(id, name, mcpStore, serverMetaMap);
        const { effectiveGrants } = mergeManualAndManagedMcpGrants(
            rawGrants,
            mcpState.disabledServers,
            managedServerSet,
            mcpState.enabledSubagentServers,
            managedSubagentServerSet
        );

        const diskInner = rawProject.permissionGrants?.permissionGrants;
        const currentDiskAllow = Array.isArray(diskInner?.allow)
            ? Array.from(new Set(diskInner.allow.map(s => String(s).trim()).filter(Boolean)))
            : [];
        const nextAllow = effectiveGrants.allow;
        const allowDiffers =
            currentDiskAllow.length !== nextAllow.length ||
            currentDiskAllow.some((val, idx) => val !== nextAllow[idx]);

        const currentDiskDeny = Array.isArray(diskInner?.deny)
            ? Array.from(new Set(diskInner.deny.map(s => String(s).trim()).filter(Boolean)))
            : [];
        const nextDeny = effectiveGrants.deny;
        const denyDiffers =
            currentDiskDeny.length !== nextDeny.length ||
            currentDiskDeny.some((val, idx) => val !== nextDeny[idx]);

        if (allowDiffers || denyDiffers) {
            writeEffectiveGrantsToRawProject(rawProject, effectiveGrants);
            rawProject.updatedAt = nowIso;
            writeJsonAtomic(fullPath, rawProject);
            updatedCount++;
        }
    }

    return updatedCount;
}

function matchProject(projects, projectId, projectName) {
    const cleanId = (projectId || '').trim();
    const cleanName = (projectName || '').trim();
    const lowerName = cleanName.toLowerCase();

    if (cleanId) {
        const byId = projects.find(p => p.id === cleanId);
        if (byId) return byId;
    }
    if (cleanName) {
        const byExactName = projects.find(p => (p.name || '').toLowerCase() === lowerName);
        if (byExactName) return byExactName;

        const byBasename = projects.find(p =>
            Array.isArray(p.workspaceBasenames) &&
            p.workspaceBasenames.some(b => b.toLowerCase() === lowerName)
        );
        if (byBasename) return byBasename;

        const byWorkspaceSuffix = projects.find(p =>
            Array.isArray(p.workspaces) &&
            p.workspaces.some(w => w.toLowerCase().endsWith('/' + lowerName))
        );
        if (byWorkspaceSuffix) return byWorkspaceSuffix;
    }
    return null;
}

function decodeBase64Json(rawB64) {
    if (typeof rawB64 !== 'string' || !rawB64.trim()) return null;
    const candidates = [rawB64.trim(), safeDecode(rawB64.trim())];
    for (const cand of candidates) {
        try {
            // Normalize URL-safe base64 (-_ -> +/) and restore spaces mangled from +
            let normalized = cand.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
            const padMod = normalized.length % 4;
            if (padMod === 2) normalized += '==';
            else if (padMod === 3) normalized += '=';
            const jsonStr = Buffer.from(normalized, 'base64').toString('utf-8');
            const parsed = JSON.parse(jsonStr);
            if (parsed && typeof parsed === 'object') return parsed;
        } catch (e) {}
    }
    return null;
}

function parseInputPayload(query = {}, body = {}) {
    if (
        body &&
        typeof body === 'object' &&
        Object.keys(body).length > 0 &&
        (
            body.settings ||
            body.permissionGrants ||
            body.projectId ||
            body.projectName !== undefined ||
            body.enabled !== undefined ||
            body.rejectedMergeDirs !== undefined ||
            body.globalRejectedMergeDirs !== undefined ||
            body.scope !== undefined ||
            body.servers !== undefined ||
            body.serverName !== undefined ||
            body.defaultEnabled !== undefined ||
            body.projectEnabled !== undefined ||
            body.clearOverride !== undefined
        )
    ) {
        return body;
    }
    if (typeof query.payload_b64 === 'string' && query.payload_b64.trim()) {
        const decoded = decodeBase64Json(query.payload_b64);
        if (decoded) return decoded;
    }
    if (typeof query.payload === 'string' && query.payload.trim()) {
        try {
            return JSON.parse(safeDecode(query.payload));
        } catch (e) {}
    }
    return {
        projectId: safeDecode(query.projectId || query.id || ''),
        projectName: safeDecode(query.projectName || query.project || query.name || ''),
        enabled: query.enabled !== undefined ? (query.enabled === 'true' || query.enabled === true || query.enabled === '1') : undefined
    };
}

function cleanupBogusCustomProject(projectsDir, canonicalStorePath, canonicalStore) {
    let storeMutated = false;
    const bogusPath = path.join(projectsDir, 'custom-project.json');
    if (fs.existsSync(bogusPath)) {
        try { fs.unlinkSync(bogusPath); } catch (e) {}
    }
    if (canonicalStore && canonicalStore.projects && canonicalStore.projects['custom-project']) {
        delete canonicalStore.projects['custom-project'];
        storeMutated = true;
    }
    if (canonicalStore && canonicalStore.byName && canonicalStore.byName['custom-project']) {
        delete canonicalStore.byName['custom-project'];
        storeMutated = true;
    }
    if (storeMutated) {
        saveCanonicalStore(canonicalStorePath, canonicalStore);
    }
}

module.exports = async function(query = {}, body = {}) {
    const {
        PROJECTS_DIR,
        GLOBAL_CONFIG_PATH,
        CANONICAL_STORE_PATH,
        MCP_STORE_PATH,
        MCP_CONFIG_PATH,
        PLUGINS_DIR
    } = resolveStorePaths();
    const action = safeDecode(query.action || body?.action || 'list') || 'list';
    const isMutatingAction = action !== 'list' && action !== 'get';
    const forceDiscovery =
        query.forceDiscovery === '1' ||
        query.forceDiscovery === 'true' ||
        query.forceDiscovery === true ||
        isMutatingAction;

    const canonicalStore = loadCanonicalStore(CANONICAL_STORE_PATH);
    cleanupBogusCustomProject(PROJECTS_DIR, CANONICAL_STORE_PATH, canonicalStore);
    const globalBaseline = loadGlobalBaseline(GLOBAL_CONFIG_PATH);

    const mcpStore = loadMcpStore(MCP_STORE_PATH);
    const { servers: discoveredServers, serverMeta: serverMetaMap } =
        getCachedConfiguredMcpServersWithMeta(MCP_CONFIG_PATH, GLOBAL_CONFIG_PATH, PLUGINS_DIR, forceDiscovery);

    let mcpStoreChanged = false;
    if (mergeKnownServersIntoMcpStore(mcpStore, discoveredServers, serverMetaMap)) {
        saveMcpStore(MCP_STORE_PATH, mcpStore);
        mcpStoreChanged = true;
    }

    if (isMutatingAction) {
        globalThis.__leviosaPermReconcileState = null;
    }

    try {
        if (action === 'list' || action === 'get') {
            const payload = parseInputPayload(query, body);
            const reconcileKey = JSON.stringify({
                projectsDir: PROJECTS_DIR,
                mcpStorePath: MCP_STORE_PATH,
                canonicalStorePath: CANONICAL_STORE_PATH,
                canonicalProjects: canonicalStore.projects || {},
                canonicalByName: canonicalStore.byName || {},
                knownServers: mcpStore.knownServers || [],
                serverPolicies: mcpStore.serverPolicies || {},
                projects: mcpStore.projects || {},
                byName: mcpStore.byName || {}
            });
            const prevReconcile = globalThis.__leviosaPermReconcileState;
            const skipReconcile =
                !mcpStoreChanged &&
                prevReconcile &&
                prevReconcile.key === reconcileKey &&
                (Date.now() - prevReconcile.ts) < PERM_RECONCILE_CACHE_TTL_MS;

            if (!skipReconcile) {
                reconcileAllProjectsMcpGrants(
                    PROJECTS_DIR,
                    CANONICAL_STORE_PATH,
                    canonicalStore,
                    mcpStore,
                    globalBaseline,
                    serverMetaMap
                );
                globalThis.__leviosaPermReconcileState = {
                    ts: Date.now(),
                    key: reconcileKey
                };
            }

            const projects = scanAllProjects(PROJECTS_DIR, canonicalStore, globalBaseline, mcpStore, serverMetaMap);
            const reqId = (payload.projectId || safeDecode(query.projectId || query.id || '')).trim();
            const reqName = (payload.projectName || safeDecode(query.projectName || query.project || query.name || '')).trim();

            const matched = (reqId || reqName) ? matchProject(projects, reqId, reqName) : null;

            return {
                success: true,
                action,
                project: matched,
                projects,
                globalBaseline,
                globalRejectedMergeDirs: canonicalStore.globalRejectedMergeDirs,
                canonicalStorePath: CANONICAL_STORE_PATH,
                mcpPolicy: buildMcpPolicyResponse(mcpStore, serverMetaMap)
            };
        }

        if (action === 'save_global_rejected') {
            const payload = parseInputPayload(query, body);
            const current = normalizeGlobalRejectedMergeDirs(canonicalStore.globalRejectedMergeDirs);

            if (payload.globalRejectedMergeDirs !== undefined && payload.globalRejectedMergeDirs !== null && typeof payload.globalRejectedMergeDirs === 'object') {
                canonicalStore.globalRejectedMergeDirs = normalizeGlobalRejectedMergeDirs(payload.globalRejectedMergeDirs);
            } else {
                const rawScope = payload.scope !== undefined ? payload.scope : query.scope;
                const scopeKey = String(rawScope || '').trim().toLowerCase() === 'remote' ? 'remote' : 'local';
                const nextScopeList = Array.isArray(payload.rejectedMergeDirs)
                    ? normalizeRejectedMergeDirs(payload.rejectedMergeDirs, [])
                    : current[scopeKey];
                canonicalStore.globalRejectedMergeDirs = {
                    local: scopeKey === 'local' ? nextScopeList : current.local,
                    remote: scopeKey === 'remote' ? nextScopeList : current.remote
                };
            }

            saveCanonicalStore(CANONICAL_STORE_PATH, canonicalStore);
            return {
                success: true,
                action: 'save_global_rejected',
                globalRejectedMergeDirs: canonicalStore.globalRejectedMergeDirs,
                mcpPolicy: buildMcpPolicyResponse(mcpStore, serverMetaMap)
            };
        }

        if (action === 'enable_all_configured') {
            let enabledCount = 0;
            const updatedProjects = [];
            const nowIso = new Date().toISOString();
            const managedServerSet = getManagedServerSet(mcpStore);
            const managedSubagentServerSet = getManagedSubagentServerSet(mcpStore, serverMetaMap);

            if (fs.existsSync(PROJECTS_DIR)) {
                const files = fs.readdirSync(PROJECTS_DIR).filter(f => f.endsWith('.json') && f !== 'custom-project.json');
                for (const file of files) {
                    const fullPath = path.join(PROJECTS_DIR, file);
                    const rawProject = readJsonSafe(fullPath, null);
                    if (!rawProject || typeof rawProject !== 'object') continue;

                    const id = rawProject.id || path.basename(file, '.json');
                    const name = rawProject.name || (id === 'outside-of-project' ? 'Outside of Project' : id);
                    const canonical = canonicalStore.projects[id] || canonicalStore.byName[name] || null;
                    const rawGrants = normalizeGrants(rawProject.permissionGrants, canonical?.permissionGrants);
                    const mcpState = computeEffectiveProjectMcpState(id, name, mcpStore, serverMetaMap);
                    const { manualGrants, effectiveGrants } = mergeManualAndManagedMcpGrants(
                        rawGrants,
                        mcpState.disabledServers,
                        managedServerSet,
                        mcpState.enabledSubagentServers,
                        managedSubagentServerSet
                    );

                    if (hasConfiguredProjectPermissions(rawProject, manualGrants)) {
                        const norm = normalizeProjectRecord(
                            rawProject,
                            fullPath,
                            canonicalStore,
                            globalBaseline,
                            mcpStore,
                            serverMetaMap
                        );
                        norm.enabled = true;

                        rawProject.taichiProjectPermissionsEnabled = true;
                        rawProject.taichiRejectedMergeDirs = norm.rejectedMergeDirs;
                        writeEffectiveGrantsToRawProject(rawProject, effectiveGrants);
                        rawProject.updatedAt = nowIso;
                        writeJsonAtomic(fullPath, rawProject);

                        canonicalStore.projects[id] = {
                            id,
                            name,
                            enabled: true,
                            settings: norm.settings,
                            permissionGrants: manualGrants,
                            rejectedMergeDirs: norm.rejectedMergeDirs,
                            updatedAt: nowIso
                        };
                        if (name) {
                            canonicalStore.byName[name] = canonicalStore.projects[id];
                        }
                        enabledCount++;
                        updatedProjects.push(name);
                    }
                }
                saveCanonicalStore(CANONICAL_STORE_PATH, canonicalStore);
            }

            return {
                success: true,
                action,
                enabledCount,
                projects: updatedProjects,
                timestamp: nowIso,
                mcpPolicy: buildMcpPolicyResponse(mcpStore, serverMetaMap)
            };
        }

        if (action === 'save') {
            const payload = parseInputPayload(query, body);
            const projects = scanAllProjects(PROJECTS_DIR, canonicalStore, globalBaseline, mcpStore, serverMetaMap);
            const reqId = (payload.projectId || safeDecode(query.projectId || '')).trim();
            const reqName = (payload.projectName || safeDecode(query.projectName || query.project || '')).trim();

            const matched = matchProject(projects, reqId, reqName);
            let targetFilePath = matched ? matched.filePath : null;
            let rawProject = targetFilePath ? readJsonSafe(targetFilePath, null) : null;

            if (!rawProject) {
                if (!reqId || reqId === 'custom-project') {
                    return {
                        success: false,
                        action: 'save',
                        error: `Cannot save project permissions: missing or unmatched projectId (reqId="${reqId}", reqName="${reqName}")`
                    };
                }
                const effectiveId = reqId;
                targetFilePath = path.join(PROJECTS_DIR, `${effectiveId}.json`);
                rawProject = readJsonSafe(targetFilePath, null) || {
                    id: effectiveId,
                    name: reqName || effectiveId,
                    projectResources: { resources: [] },
                    permissionGrants: { permissionGrants: { allow: [], deny: [], ask: [] }, v2Migrated: true },
                    settings: {}
                };
            }

            const prevNormalized = normalizeProjectRecord(
                rawProject,
                targetFilePath,
                canonicalStore,
                globalBaseline,
                mcpStore,
                serverMetaMap
            );
            const nextEnabled = payload.enabled !== undefined ? Boolean(payload.enabled) : prevNormalized.enabled;

            const incomingSettings = payload.settings || {};
            const nextSettings = {
                fileAccessPolicy: incomingSettings.fileAccessPolicy || prevNormalized.settings.fileAccessPolicy || globalBaseline.fileAccessPolicy || 'AGENT_SETTING_POLICY_ASK',
                internetPolicy: incomingSettings.internetPolicy || prevNormalized.settings.internetPolicy || globalBaseline.internetPolicy || 'AGENT_SETTING_POLICY_ASK',
                sandboxMode: incomingSettings.sandboxMode !== undefined ? Boolean(incomingSettings.sandboxMode) : prevNormalized.settings.sandboxMode,
                autoExecutionPolicy: incomingSettings.autoExecutionPolicy || prevNormalized.settings.autoExecutionPolicy || globalBaseline.autoExecutionPolicy || 'CASCADE_COMMANDS_AUTO_EXECUTION_PROCEED_IN_SANDBOX',
                artifactReviewMode: incomingSettings.artifactReviewMode || prevNormalized.settings.artifactReviewMode || 'ARTIFACT_REVIEW_MODE_ALWAYS',
                permissionPreset: incomingSettings.permissionPreset || prevNormalized.settings.permissionPreset || globalBaseline.permissionPreset || 'AGENT_PERMISSION_PRESET_DEFAULT'
            };

            const incomingGrants = payload.permissionGrants || prevNormalized.permissionGrants || {};
            const normalizedIncomingGrants = {
                allow: Array.isArray(incomingGrants.allow)
                    ? Array.from(new Set(incomingGrants.allow.map(s => String(s).trim()).filter(Boolean)))
                    : prevNormalized.permissionGrants.allow,
                deny: Array.isArray(incomingGrants.deny)
                    ? Array.from(new Set(incomingGrants.deny.map(s => String(s).trim()).filter(Boolean)))
                    : prevNormalized.permissionGrants.deny,
                ask: Array.isArray(incomingGrants.ask)
                    ? Array.from(new Set(incomingGrants.ask.map(s => String(s).trim()).filter(Boolean)))
                    : prevNormalized.permissionGrants.ask
            };

            // Preserve managed MCP isolation & subagent auto-allow rules orthogonally while keeping manualGrants clean
            const mcpState = computeEffectiveProjectMcpState(
                rawProject.id || prevNormalized.id,
                rawProject.name || prevNormalized.name,
                mcpStore,
                serverMetaMap
            );
            const managedServerSet = getManagedServerSet(mcpStore);
            const managedSubagentServerSet = getManagedSubagentServerSet(mcpStore, serverMetaMap);
            const { manualGrants, effectiveGrants } = mergeManualAndManagedMcpGrants(
                normalizedIncomingGrants,
                mcpState.disabledServers,
                managedServerSet,
                mcpState.enabledSubagentServers,
                managedSubagentServerSet
            );

            const nextRejectedMergeDirs = Array.isArray(payload.rejectedMergeDirs)
                ? normalizeRejectedMergeDirs(payload.rejectedMergeDirs, [])
                : prevNormalized.rejectedMergeDirs;

            const nowIso = new Date().toISOString();

            // Preserve all existing fields on rawProject; write effectiveGrants to disk
            rawProject.taichiProjectPermissionsEnabled = nextEnabled;
            rawProject.taichiRejectedMergeDirs = nextRejectedMergeDirs;
            rawProject.settings = {
                ...(rawProject.settings || {}),
                ...nextSettings
            };
            writeEffectiveGrantsToRawProject(rawProject, effectiveGrants);
            rawProject.updatedAt = nowIso;

            writeJsonAtomic(targetFilePath, rawProject);

            // Store clean manualGrants (free of managed whole-server MCP allow/deny rules) in canonicalStore
            const canonicalEntry = {
                id: rawProject.id,
                name: rawProject.name,
                enabled: nextEnabled,
                settings: nextSettings,
                permissionGrants: manualGrants,
                rejectedMergeDirs: nextRejectedMergeDirs,
                updatedAt: nowIso
            };
            canonicalStore.projects[rawProject.id] = canonicalEntry;
            if (rawProject.name) {
                canonicalStore.byName[rawProject.name] = canonicalEntry;
            }
            saveCanonicalStore(CANONICAL_STORE_PATH, canonicalStore);

            const updatedProject = normalizeProjectRecord(
                rawProject,
                targetFilePath,
                canonicalStore,
                globalBaseline,
                mcpStore,
                serverMetaMap
            );
            const allProjects = scanAllProjects(PROJECTS_DIR, canonicalStore, globalBaseline, mcpStore, serverMetaMap);

            return {
                success: true,
                action: 'save',
                project: updatedProject,
                projects: allProjects,
                globalBaseline,
                globalRejectedMergeDirs: canonicalStore.globalRejectedMergeDirs,
                mcpPolicy: buildMcpPolicyResponse(mcpStore, serverMetaMap)
            };
        }

        /**
         * Bug Fix Documentation:
         * 1. Specific Problem Fixed:
         *    Previously `sync_mcp_servers` only performed additive merging (`mergeKnownServersIntoMcpStore`),
         *    leaving stale/phantom entries (such as unprefixed "gemini-api-docs" or uninstalled plugins)
         *    permanently in `project_mcp.json`'s `knownServers` and UI list.
         * 2. Resolution Logic:
         *    When `incomingServers` from live `GetMcpServerStates` is non-empty, compute
         *    `authoritativeKnown` from `[...discoveredServers, ...cleanIncoming]`, replace `knownServers`,
         *    and prune stale default-ON (`defaultEnabled === true`) entries from `serverPolicies` while
         *    preserving customized `defaultEnabled === false` entries in case the plugin returns later.
         *    Because `discoveredServers` now includes subagent-private MCPs discovered from agent
         *    markdown frontmatter, active subagent MCPs remain preserved even though `GetMcpServerStates`
         *    only reports global servers, and newly initialized subagent entries default to `defaultEnabled: false`.
         * 3. Caveats for Subsequent Development:
         *    Do not wipe `knownServers` when `incomingServers` is empty (e.g. during early startup before
         *    LanguageServer finishes booting). Always reconcile projects afterwards so stale disk rules clear.
         */
        if (action === 'sync_mcp_servers') {
            const payload = parseInputPayload(query, body);
            const rawIncoming = Array.isArray(payload.servers) ? payload.servers : [];
            const cleanIncoming = rawIncoming.map(s => String(s || '').trim()).filter(Boolean);

            if (cleanIncoming.length > 0) {
                const prevKnown = Array.isArray(mcpStore.knownServers) ? mcpStore.knownServers : [];
                const authoritativeKnown = sortServerNamesAlphabetically([...discoveredServers, ...cleanIncoming]);
                const knownChanged =
                    authoritativeKnown.length !== prevKnown.length ||
                    authoritativeKnown.some((v, idx) => v !== prevKnown[idx]);

                mcpStore.knownServers = authoritativeKnown;
                const authoritativeSet = new Set(authoritativeKnown);
                let policiesChanged = false;

                for (const srv of authoritativeKnown) {
                    if (!mcpStore.serverPolicies[srv] || typeof mcpStore.serverPolicies[srv] !== 'object') {
                        const isSubagent = serverMetaMap?.[srv]?.scope === 'subagent';
                        mcpStore.serverPolicies[srv] = { defaultEnabled: !isSubagent };
                        policiesChanged = true;
                    }
                }

                for (const [srv, pol] of Object.entries(mcpStore.serverPolicies)) {
                    if (!authoritativeSet.has(srv) && (!pol || pol.defaultEnabled !== false)) {
                        delete mcpStore.serverPolicies[srv];
                        policiesChanged = true;
                    }
                }

                if (knownChanged || policiesChanged) {
                    saveMcpStore(MCP_STORE_PATH, mcpStore);
                }
            }

            reconcileAllProjectsMcpGrants(
                PROJECTS_DIR,
                CANONICAL_STORE_PATH,
                canonicalStore,
                mcpStore,
                globalBaseline,
                serverMetaMap
            );
            const projects = scanAllProjects(PROJECTS_DIR, canonicalStore, globalBaseline, mcpStore, serverMetaMap);

            return {
                success: true,
                action: 'sync_mcp_servers',
                mcpPolicy: buildMcpPolicyResponse(mcpStore, serverMetaMap),
                projects
            };
        }

        if (action === 'save_mcp_policy') {
            const payload = parseInputPayload(query, body);
            const serverName = String(payload.serverName || safeDecode(query.serverName || '')).trim();
            if (!serverName) {
                return {
                    success: false,
                    action: 'save_mcp_policy',
                    error: 'Missing serverName'
                };
            }

            mergeKnownServersIntoMcpStore(mcpStore, [serverName], serverMetaMap);

            if (typeof payload.defaultEnabled === 'boolean') {
                mcpStore.serverPolicies[serverName] = { defaultEnabled: payload.defaultEnabled };
            }

            const reqId = String(payload.projectId || safeDecode(query.projectId || '')).trim();
            const reqName = String(payload.projectName || safeDecode(query.projectName || query.project || '')).trim();

            if (reqId || reqName) {
                const existingProjects = scanAllProjects(
                    PROJECTS_DIR,
                    canonicalStore,
                    globalBaseline,
                    mcpStore,
                    serverMetaMap
                );
                const matched = matchProject(existingProjects, reqId, reqName);
                const effectiveId = matched ? matched.id : reqId;
                const effectiveName = matched ? matched.name : reqName;
                const lowerName = effectiveName ? effectiveName.toLowerCase().trim() : '';

                const existingById = (effectiveId && mcpStore.projects[effectiveId]?.overrides) || null;
                const existingByName = (lowerName && mcpStore.byName[lowerName]?.overrides) || null;
                const baseOverrides = {
                    ...(existingByName || {}),
                    ...(existingById || {})
                };

                let overrideMutated = false;
                if (payload.clearOverride === true) {
                    if (Object.prototype.hasOwnProperty.call(baseOverrides, serverName)) {
                        delete baseOverrides[serverName];
                    }
                    overrideMutated = true;
                } else if (typeof payload.projectEnabled === 'boolean') {
                    baseOverrides[serverName] = payload.projectEnabled;
                    overrideMutated = true;
                }

                if (overrideMutated) {
                    const hasRemaining = Object.keys(baseOverrides).length > 0;
                    if (effectiveId && effectiveId !== 'custom-project') {
                        if (hasRemaining) {
                            mcpStore.projects[effectiveId] = { overrides: { ...baseOverrides } };
                        } else {
                            delete mcpStore.projects[effectiveId];
                        }
                    }
                    if (lowerName && lowerName !== 'custom-project') {
                        if (hasRemaining) {
                            mcpStore.byName[lowerName] = { overrides: { ...baseOverrides } };
                        } else {
                            delete mcpStore.byName[lowerName];
                        }
                    }
                }
            }

            saveMcpStore(MCP_STORE_PATH, mcpStore);
            reconcileAllProjectsMcpGrants(
                PROJECTS_DIR,
                CANONICAL_STORE_PATH,
                canonicalStore,
                mcpStore,
                globalBaseline,
                serverMetaMap
            );
            const allProjects = scanAllProjects(PROJECTS_DIR, canonicalStore, globalBaseline, mcpStore, serverMetaMap);
            const matchedUpdatedProject = (reqId || reqName) ? matchProject(allProjects, reqId, reqName) : null;

            return {
                success: true,
                action: 'save_mcp_policy',
                project: matchedUpdatedProject,
                projects: allProjects,
                mcpPolicy: buildMcpPolicyResponse(mcpStore, serverMetaMap)
            };
        }

        return {
            success: false,
            error: `Unknown action: ${action}`
        };
    } catch (err) {
        return {
            success: false,
            error: err.message || String(err)
        };
    }
};

module.exports.normalizeRejectedMergeDirs = normalizeRejectedMergeDirs;
module.exports.normalizeGlobalRejectedMergeDirs = normalizeGlobalRejectedMergeDirs;
module.exports.normalizeSingleRejectedDir = normalizeSingleRejectedDir;
module.exports.parseAgentMarkdownMcpServers = parseAgentMarkdownMcpServers;
module.exports.discoverConfiguredMcpServers = discoverConfiguredMcpServers;
module.exports.discoverConfiguredMcpServersWithMeta = discoverConfiguredMcpServersWithMeta;
module.exports.formatManagedMcpRule = formatManagedMcpRule;
module.exports.formatManagedMcpDenyRule = formatManagedMcpDenyRule;
module.exports.parseWholeServerMcpRule = parseWholeServerMcpRule;
module.exports.getManagedSubagentServerSet = getManagedSubagentServerSet;
module.exports.computeEffectiveProjectMcpState = computeEffectiveProjectMcpState;
module.exports.mergeManualAndManagedMcpGrants = mergeManualAndManagedMcpGrants;
