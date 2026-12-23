/**
 * web/sidebar_project_filter.js
 *
 * Sidebar Conversations Header Project Filter Button, Floating Obsidian Project Selector Dropdown,
 * Persistent Hidden Projects Management, Redux Primary Data Source + API Merge/Fallback,
 * Single-Project Filtered List, and 100% Native-Row-Preserving Embedded Reflow.
 */

import { fetchThemeColor } from './api.js';
import {
    navigateToConversation,
    normalizeUuid,
    getCollectedIdsSet,
    collectConversation,
    uncollectConversation,
    encodePayloadB64Url,
} from './collection_panel.js';
import { extractActiveProjectName } from './project_opener.js';
import {
    extractCascadeIdFromRow,
    findReduxStore,
    resolveProjectFromReduxState,
    decodeUriBasename,
    isIgnoredProjectName,
} from './project_dots.js';

const HISTORY_API_BASE =
    'http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/conversation_history_api';
const HISTORY_API_URL = `${HISTORY_API_BASE}?action=list&filter=active&groupBy=project&nocache=1`;
const COLLECTIONS_API_BASE =
    'http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/conversation_collections_api';

const HIDDEN_PROJECTS_STORAGE_KEY = 'leviosa_hidden_projects_v1';

const STYLE_ID = 'leviosa-sidebar-project-filter-style';
const TRIGGER_BTN_ID = 'leviosa-sidebar-project-filter-btn';
const DROPDOWN_ID = 'leviosa-sidebar-project-dropdown';
const FILTERED_LIST_ID = 'leviosa-sidebar-filtered-list';
const EMBEDDED_LIST_ID = 'leviosa-sidebar-embedded-list';
const HIDDEN_PROJ_LAYER_ID = 'leviosa-hidden-proj-layer';
const ROW_MENU_ID = 'leviosa-spf-row-menu';

const ADD_PROJECT_BTN_SELECTOR = '[data-testid="sidebar-add-project-button"]';
const SECTION_HEADER_SELECTOR = '[class*="group/section-header"]';
const HOVER_REVEAL_SELECTOR = '[data-testid="section-hover-reveal"]';
const DATA_ACTIVE_LIST_ATTR = 'data-leviosa-project-filter-active';
const DATA_HIDDEN_WRAPPER_ATTR = 'data-leviosa-filter-hidden-wrapper';
const DATA_HIDDEN_PROJ_WRAPPER_ATTR = 'data-leviosa-hidden-proj-wrapper';
const DATA_EMBEDDED_REFLOW_ATTR = 'data-leviosa-embedded-reflow';
const CSS_VAR_REFLOW_HEIGHT = '--leviosa-reflow-height';

const DEFAULT_ROW_HEIGHT = 49;
const DEFAULT_CONV_BASE_Y = 66;
const VIEWPORT_OVERSCAN_PX = 150;
export const HIDDEN_BREAKOUT_TOLERANCE_MS = 12 * 3600 * 1000;

const CACHE_TTL_MS = 30 * 1000;
const DEFAULT_DOT_COLOR = 'rgba(156, 163, 175, 0.72)';

let initialized = false;
let selectedProject = null;
let isDropdownOpen = false;
let isLoadingConversations = false;
let lastFetchError = '';
let lastFetchedAt = 0;
let fetchSeq = 0;
let cachedGroups = [];
let cachedItems = [];
let domSyncRafId = null;
let scrollSyncRafId = null;
let lastRenderedListSignature = '';

let hiddenProjects = [];
let hiddenProjectsSet = new Set();
let expandedHiddenProjects = new Set();
let hiddenMutationSeq = 0;
let hiddenHydrationPromise = null;

const sessionArchivedIds = new Set();
const sessionBreakoutIds = new Set();
let reduxUnsubscribe = null;
let subscribedReduxStore = null;
let cachedReduxReflowRefs = {
    summaries: undefined,
    externalSummaries: undefined,
    sidebar: undefined,
};
const PROJECT_COLOR_CACHE = new Map();
const IN_FLIGHT_COLOR_PROJECTS = new Set();
const measuredExpandedBlockHeights = new Map();
const boundScrollContainers = new WeakSet();
const boundMenuDocs = new WeakSet();
let cachedLayoutMetrics = null;
let activeRowMenuConvoId = null;
let activeRowMenuAnchorBtn = null;
let activeRowMenuRowEl = null;
let activeRowMenuEl = null;

function escapeHtml(str) {
    if (str === undefined || str === null) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeConvoId(rawId) {
    if (typeof rawId !== 'string') return '';
    const norm = normalizeUuid(rawId);
    if (norm) return norm;
    return rawId.trim().toLowerCase();
}

function normalizeProjectKey(name) {
    if (typeof name !== 'string') return '';
    return name.trim();
}

function normalizeHiddenProjectsList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
        if (typeof item !== 'string') continue;
        const clean = normalizeProjectKey(item);
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
    }
    return out;
}

function coerceProjectSet(input) {
    const out = new Set();
    if (!input) return out;
    if (typeof input[Symbol.iterator] === 'function' && typeof input !== 'string') {
        for (const item of input) {
            const clean = normalizeProjectKey(item);
            if (clean) out.add(clean);
        }
    }
    return out;
}

function setHiddenProjectsState(nextList, { persistLocal = true } = {}) {
    hiddenProjects = normalizeHiddenProjectsList(nextList);
    hiddenProjectsSet = new Set(hiddenProjects);
    for (const exp of Array.from(expandedHiddenProjects)) {
        if (!hiddenProjectsSet.has(exp)) {
            expandedHiddenProjects.delete(exp);
            measuredExpandedBlockHeights.delete(exp);
        }
    }
    for (const proj of Array.from(measuredExpandedBlockHeights.keys())) {
        if (!hiddenProjectsSet.has(proj)) {
            measuredExpandedBlockHeights.delete(proj);
        }
    }
    if (persistLocal) {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(HIDDEN_PROJECTS_STORAGE_KEY, JSON.stringify(hiddenProjects));
            }
        } catch (_err) {}
    }
    return hiddenProjects;
}

function loadHiddenProjectsFromLocal() {
    try {
        if (typeof localStorage === 'undefined') return [];
        const raw = localStorage.getItem(HIDDEN_PROJECTS_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            return normalizeHiddenProjectsList(parsed);
        }
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.hiddenProjects)) {
            return normalizeHiddenProjectsList(parsed.hiddenProjects);
        }
        return [];
    } catch (_err) {
        return [];
    }
}

export function getHiddenProjectsSet() {
    return new Set(hiddenProjectsSet);
}

function getCurrentUrlUuid(loc = typeof window !== 'undefined' ? window.location : null) {
    if (!loc || !loc.pathname) return null;
    const match = String(loc.pathname).match(
        /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
    );
    return match ? match[1].toLowerCase() : null;
}

function normalizeIdSet(inputSet) {
    const out = new Set();
    if (!inputSet || typeof inputSet === 'string' || typeof inputSet[Symbol.iterator] !== 'function') {
        return out;
    }
    for (const raw of inputSet) {
        const norm = normalizeConvoId(String(raw || ''));
        if (norm) out.add(norm);
    }
    return out;
}

function extractIndexIdList(indexVal) {
    const out = [];
    const seen = new Set();
    const pushId = (raw) => {
        const norm = normalizeConvoId(String(raw || ''));
        if (!norm || seen.has(norm)) return;
        seen.add(norm);
        out.push(norm);
    };

    if (!indexVal) return out;
    if (Array.isArray(indexVal) || indexVal instanceof Set) {
        for (const item of indexVal) {
            pushId(item);
        }
        return out;
    }
    if (typeof indexVal === 'object') {
        for (const [key, val] of Object.entries(indexVal)) {
            if (val) pushId(key);
        }
    }
    return out;
}

function parseTimestampMs(val) {
    if (val === null || val === undefined || val === '') return 0;
    if (typeof val === 'number') {
        if (!Number.isFinite(val) || val <= 0) return 0;
        return val < 1e11 ? Math.round(val * 1000) : Math.round(val);
    }
    if (typeof val === 'object') {
        if (val.seconds !== undefined && val.seconds !== null) {
            const sec = Number(val.seconds);
            const nanos = Number(val.nanos || 0);
            if (Number.isFinite(sec) && sec > 0) {
                const nanoMs = Number.isFinite(nanos) ? nanos / 1e6 : 0;
                return Math.round(sec * 1000 + nanoMs);
            }
        }
        return 0;
    }
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) return 0;
        if (/^\d+(\.\d+)?$/.test(trimmed)) {
            const num = Number(trimmed);
            if (!Number.isFinite(num) || num <= 0) return 0;
            return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
        }
        const normalized = trimmed.includes('T')
            ? (/[zZ]|[+\-]\d{2}:?\d{2}$/.test(trimmed) ? trimmed : `${trimmed}Z`)
            : (trimmed.includes(' ') ? `${trimmed.replace(' ', 'T')}Z` : trimmed);
        const ms = Date.parse(normalized);
        return Number.isFinite(ms) ? ms : 0;
    }
    return 0;
}

function formatRelativeTimeFromMs(lastModMs, nowMs = Date.now()) {
    if (!lastModMs || !Number.isFinite(lastModMs) || lastModMs <= 0) return '';
    const diffSec = Math.max(0, Math.floor((nowMs - lastModMs) / 1000));
    if (diffSec < 60) return 'now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m`;
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) return `${diffHours}h`;
    const diffDays = Math.floor(diffHours / 24);
    if (diffDays < 30) return `${diffDays}d`;
    const diffMonths = Math.floor(diffDays / 30);
    return `${diffMonths}mo`;
}

export function parseTranslateY(transformStr) {
    if (!transformStr || typeof transformStr !== 'string') return null;
    const matchY = transformStr.match(/translateY\(\s*([-\d.]+)px\s*\)/i);
    if (matchY) {
        const val = parseFloat(matchY[1]);
        return Number.isFinite(val) ? val : null;
    }
    const match3d = transformStr.match(/translate3d\(\s*[-\d.]+(?:px|%)?\s*,\s*([-\d.]+)px\s*,/i);
    if (match3d) {
        const val = parseFloat(match3d[1]);
        return Number.isFinite(val) ? val : null;
    }
    const match2d = transformStr.match(/translate\(\s*[-\d.]+(?:px|%)?\s*,\s*([-\d.]+)px\s*\)/i);
    if (match2d) {
        const val = parseFloat(match2d[1]);
        return Number.isFinite(val) ? val : null;
    }
    return null;
}

export function getEffectiveCollectedIds() {
    try {
        const fromApi =
            typeof window !== 'undefined'
                ? window.leviosaCollectionPanelApi?.getCollectedIdsSet?.()
                : null;
        if (fromApi && typeof fromApi[Symbol.iterator] === 'function') {
            return normalizeIdSet(fromApi);
        }
    } catch (_err) {}
    try {
        return normalizeIdSet(getCollectedIdsSet());
    } catch (_err) {
        return new Set();
    }
}

export function getPinnedConversationIds(doc = typeof document !== 'undefined' ? document : null) {
    const pinnedIds = new Set();
    if (!doc || typeof doc.querySelectorAll !== 'function') return pinnedIds;
    const pinnedNodes = doc.querySelectorAll(
        '[data-testid="conversation-row-sidebar"][data-pinned="true"], [data-pinned="true"]'
    );
    for (const node of pinnedNodes) {
        let rawId = '';
        try {
            rawId = extractCascadeIdFromRow(node);
        } catch (_err) {}
        if (!rawId && typeof node.getAttribute === 'function') {
            rawId = node.getAttribute('data-cascade-id') || '';
        }
        const norm = normalizeConvoId(rawId);
        if (norm) pinnedIds.add(norm);
    }
    return pinnedIds;
}

export function extractConversationsFromReduxState(
    state,
    { collectedIds = new Set(), extraPinnedIds = new Set(), nowMs = Date.now() } = {}
) {
    if (!state || typeof state !== 'object') return [];

    const traj = state.trajectorySummaries;
    if (!traj || typeof traj !== 'object') return [];

    const summaries = traj.summaries && typeof traj.summaries === 'object' ? traj.summaries : {};
    const externalSummaries =
        traj.externalSummaries && typeof traj.externalSummaries === 'object' ? traj.externalSummaries : {};

    const summaryById = new Map();
    for (const [rawId, val] of Object.entries(externalSummaries)) {
        const normId = normalizeConvoId(rawId);
        if (normId && val && typeof val === 'object') {
            summaryById.set(normId, { rawId, sum: val });
        }
    }
    for (const [rawId, val] of Object.entries(summaries)) {
        const normId = normalizeConvoId(rawId);
        if (normId && val && typeof val === 'object') {
            summaryById.set(normId, { rawId, sum: val });
        }
    }

    if (summaryById.size === 0) return [];

    const projectById = new Map();
    const rawProjects = Array.isArray(state.sidebarProjects?.projects) ? state.sidebarProjects.projects : [];
    for (const p of rawProjects) {
        if (!p || typeof p !== 'object') continue;
        if (!p.id || p.id === 'outside-of-project') continue;
        let projName = typeof p.name === 'string' ? normalizeProjectKey(p.name) : '';
        if (!projName && Array.isArray(p.folderUris) && p.folderUris.length > 0) {
            projName = decodeUriBasename(p.folderUris[0]);
        }
        if (projName && !isIgnoredProjectName(projName)) {
            projectById.set(p.id, projName);
        }
    }

    const pinnedSet = new Set([
        ...extractIndexIdList(traj.indexes?.pinned),
        ...normalizeIdSet(extraPinnedIds),
    ]);
    const archivedSet = new Set(extractIndexIdList(traj.indexes?.archived));
    const collectedSet = normalizeIdSet(collectedIds);

    const sidebarIds = extractIndexIdList(traj.indexes?.sidebar);
    const candidateIds = sidebarIds.length > 0 ? sidebarIds : Array.from(summaryById.keys());

    const results = [];
    const seen = new Set();

    for (const id of candidateIds) {
        if (!id || seen.has(id)) continue;
        if (pinnedSet.has(id) || archivedSet.has(id) || collectedSet.has(id) || sessionArchivedIds.has(id)) {
            continue;
        }

        const entry = summaryById.get(id);
        if (!entry || !entry.sum) continue;
        const { rawId, sum } = entry;

        if (sum.archived === true || sum.trajectoryMetadata?.archived === true) continue;

        const nestingDepth = Number(sum.trajectoryMetadata?.nestingDepth ?? sum.nestingDepth ?? 0);
        const parentId = sum.trajectoryMetadata?.parentConversationId || sum.parentConversationId || '';
        if (nestingDepth > 0 || parentId) continue;

        seen.add(id);

        const rawTitle =
            (typeof sum.summary === 'string' && sum.summary.trim() ? sum.summary.trim() : '') ||
            (typeof sum.annotations?.title === 'string' && sum.annotations.title.trim()
                ? sum.annotations.title.trim()
                : '') ||
            (typeof sum.title === 'string' && sum.title.trim() ? sum.title.trim() : '');
        const title = rawTitle || 'Untitled Conversation';

        const projectId = sum.trajectoryMetadata?.projectId || '';
        let project = '';
        if (projectId && projectId !== 'outside-of-project' && projectById.has(projectId)) {
            project = projectById.get(projectId);
        }
        if (!project) {
            let resolved = null;
            try {
                resolved = resolveProjectFromReduxState(state, rawId);
            } catch (_err) {}
            if (resolved) {
                const parts = resolved
                    .split(',')
                    .map((s) => normalizeProjectKey(s))
                    .filter((s) => s && !isIgnoredProjectName(s));
                const repoLike = parts.find((s) => s.includes('/'));
                project = repoLike || parts[0] || '';
            }
        }
        if (!project) {
            const uris = [];
            if (Array.isArray(sum.trajectoryMetadata?.workspaceUris)) {
                uris.push(...sum.trajectoryMetadata.workspaceUris);
            }
            if (Array.isArray(sum.workspaces)) {
                for (const w of sum.workspaces) {
                    if (w?.workspaceFolderAbsoluteUri) uris.push(w.workspaceFolderAbsoluteUri);
                }
            }
            for (const uri of uris) {
                const base = decodeUriBasename(uri);
                if (base && !isIgnoredProjectName(base)) {
                    project = base;
                    break;
                }
            }
        }
        project = normalizeProjectKey(project) || 'General';

        const lastModMs = parseTimestampMs(
            sum.lastModifiedTime ?? sum.last_modified_time ?? sum.updatedAt ?? sum.createdTime
        );
        const lastModTime = lastModMs > 0 ? new Date(lastModMs).toISOString() : '';
        const relativeTime = formatRelativeTimeFromMs(lastModMs, nowMs);
        const isRunning =
            sum.status === 'CASCADE_RUN_STATUS_RUNNING' ||
            Boolean(sum.notFullyIdle) ||
            Boolean(sum.hasRunningSubagents) ||
            Number(sum.waitingSteps) > 0;

        results.push({
            id,
            title,
            project,
            lastModMs,
            lastModTime,
            relativeTime,
            isRunning,
            archived: false,
            source: 'redux',
        });
    }

    results.sort((a, b) => (b.lastModMs || 0) - (a.lastModMs || 0));
    return results;
}

/**
 * BUGFIX (Task #125): React 18+ createRoot attaches `__reactContainer$...` (not `__reactFiber$...`)
 * on `#root`, causing `findReduxStore(rootEl)` in `project_dots.js` to return `null` whenever
 * `cachedReduxStore` has not been warmed by a pinned child row.
 * Method: Try `findReduxStore(rootEl)` first, then traverse `#root[__reactContainer$...]` downward
 * via BFS (`child`/`sibling`/`current`) inspecting `memoizedProps` and `dependencies.firstContext`,
 * and finally fall back to `findReduxStore` on mounted sidebar child elements (`__reactFiber$` upward).
 * Caveat: Keep BFS bounded (`MAX_FIBER_VISITS = 600`) with a `visited` Set to avoid stalling UI ticks.
 */
export function resolveReduxStore(doc = typeof document !== 'undefined' ? document : null) {
    const rootEl = doc && typeof doc.querySelector === 'function' ? doc.querySelector('#root') : null;

    try {
        const direct = findReduxStore(rootEl);
        if (direct && typeof direct.getState === 'function') {
            return direct;
        }
    } catch (_err) {}

    if (!doc) return null;

    if (rootEl && typeof rootEl === 'object') {
        try {
            const containerKey = Object.keys(rootEl).find((k) => k.startsWith('__reactContainer$'));
            const startFiber = containerKey ? rootEl[containerKey] : null;
            if (startFiber && typeof startFiber === 'object') {
                const queue = [startFiber];
                if (startFiber.current && typeof startFiber.current === 'object') {
                    queue.push(startFiber.current);
                }
                const visited = new Set();
                let count = 0;
                const MAX_FIBER_VISITS = 600;
                while (queue.length > 0 && count < MAX_FIBER_VISITS) {
                    const curr = queue.shift();
                    if (!curr || typeof curr !== 'object' || visited.has(curr)) continue;
                    visited.add(curr);
                    count++;

                    const propStore =
                        curr.memoizedProps?.store ||
                        curr.memoizedProps?.value?.store ||
                        (curr.memoizedProps?.value && typeof curr.memoizedProps.value.getState === 'function'
                            ? curr.memoizedProps.value
                            : null);
                    if (propStore && typeof propStore.getState === 'function') {
                        return propStore;
                    }

                    if (curr.dependencies && curr.dependencies.firstContext) {
                        let ctx = curr.dependencies.firstContext;
                        let ctxGuard = 0;
                        while (ctx && ctxGuard < 30) {
                            const ctxStore =
                                ctx.memoizedValue?.store ||
                                (ctx.memoizedValue && typeof ctx.memoizedValue.getState === 'function'
                                    ? ctx.memoizedValue
                                    : null);
                            if (ctxStore && typeof ctxStore.getState === 'function') {
                                return ctxStore;
                            }
                            ctx = ctx.next;
                            ctxGuard++;
                        }
                    }

                    if (curr.current && typeof curr.current === 'object') queue.push(curr.current);
                    if (curr.child) queue.push(curr.child);
                    if (curr.sibling) queue.push(curr.sibling);
                }
            }
        } catch (_err) {}
    }

    if (typeof doc.querySelectorAll === 'function') {
        const probes = [
            ...Array.from(doc.querySelectorAll('[data-testid="conversation-row-sidebar"]')).slice(0, 2),
            doc.querySelector?.(ADD_PROJECT_BTN_SELECTOR),
            doc.querySelector?.('#root > *'),
        ].filter(Boolean);
        for (const el of probes) {
            try {
                const store = findReduxStore(el);
                if (store && typeof store.getState === 'function') {
                    return store;
                }
            } catch (_err) {}
        }
    }

    return null;
}

export function collectConversationsFromRedux(
    doc = typeof document !== 'undefined' ? document : null,
    { collectedIds = new Set(), extraPinnedIds = new Set() } = {}
) {
    const store = resolveReduxStore(doc);

    if (!store || typeof store.getState !== 'function') {
        return { available: false, conversations: [] };
    }

    try {
        const state = store.getState();
        if (!state || typeof state !== 'object') {
            return { available: false, conversations: [] };
        }
        const conversations = extractConversationsFromReduxState(state, {
            collectedIds,
            extraPinnedIds,
        });
        return { available: true, conversations };
    } catch (_err) {
        return { available: false, conversations: [] };
    }
}

export function getMergedConversations({
    doc = typeof document !== 'undefined' ? document : null,
    collectedIds = new Set(),
    pinnedIds = new Set(),
    cachedItems: overrideCachedItems = null,
    cachedGroups: overrideCachedGroups = null,
    precollectedRedux = null,
    nowMs = Date.now(),
} = {}) {
    const rawItems = Array.isArray(overrideCachedItems) ? overrideCachedItems : cachedItems;
    const rawGroups = Array.isArray(overrideCachedGroups) ? overrideCachedGroups : cachedGroups;
    const apiList =
        rawItems.length > 0
            ? rawItems
            : rawGroups.flatMap((g) => (Array.isArray(g?.conversations) ? g.conversations : []));

    const apiById = new Map();
    for (const item of apiList) {
        if (!item || typeof item !== 'object') continue;
        if (item.archived === true || item.archived === '1' || item.archived === 1) continue;
        const id = normalizeConvoId(item.id || item.uuid || '');
        if (!id || apiById.has(id)) continue;
        const lastModMs = Number.isFinite(item.lastModMs)
            ? item.lastModMs
            : parseTimestampMs(item.lastModTime);
        apiById.set(id, {
            ...item,
            id,
            title:
                typeof item.title === 'string' && item.title.trim()
                    ? item.title.trim()
                    : 'Untitled Conversation',
            project: normalizeProjectKey(item.project || 'General') || 'General',
            lastModMs,
            relativeTime: item.relativeTime || formatRelativeTimeFromMs(lastModMs, nowMs),
            isRunning: Boolean(item.isRunning),
        });
    }

    const reduxRes =
        precollectedRedux && typeof precollectedRedux === 'object'
            ? precollectedRedux
            : collectConversationsFromRedux(doc, {
                  collectedIds,
                  extraPinnedIds: pinnedIds,
              });

    if (reduxRes.available && reduxRes.conversations.length > 0) {
        const merged = [];
        const seen = new Set();
        for (const r of reduxRes.conversations) {
            if (!r || !r.id || seen.has(r.id)) continue;
            seen.add(r.id);
            const fallback = apiById.get(r.id);
            if (!fallback) {
                merged.push(r);
                continue;
            }
            const title =
                r.title === 'Untitled Conversation' && fallback.title !== 'Untitled Conversation'
                    ? fallback.title
                    : r.title;
            const project =
                r.project === 'General' && fallback.project && fallback.project !== 'General'
                    ? fallback.project
                    : r.project;
            const lastModMs = r.lastModMs || fallback.lastModMs || 0;
            const lastModTime = r.lastModTime || fallback.lastModTime || '';
            const relativeTime = r.relativeTime || fallback.relativeTime || formatRelativeTimeFromMs(lastModMs, nowMs);
            merged.push({
                ...fallback,
                ...r,
                title,
                project,
                lastModMs,
                lastModTime,
                relativeTime,
                isRunning: Boolean(r.isRunning || fallback.isRunning),
            });
        }
        merged.sort((a, b) => (b.lastModMs || 0) - (a.lastModMs || 0));
        return merged;
    }

    const fallbackList = Array.from(apiById.values());
    fallbackList.sort((a, b) => {
        const diff = (b.lastModMs || 0) - (a.lastModMs || 0);
        if (diff !== 0) return diff;
        return String(b.lastModTime || '').localeCompare(String(a.lastModTime || ''));
    });
    return fallbackList;
}

export function filterProjectConversations(
    conversations,
    { project = null, collectedIds = new Set(), pinnedIds = new Set() } = {}
) {
    if (!Array.isArray(conversations)) return [];
    const normCollected = normalizeIdSet(collectedIds);
    const normPinned = normalizeIdSet(pinnedIds);
    const targetProject = project === null || project === undefined ? null : normalizeProjectKey(project);

    const results = [];
    const seen = new Set();
    for (const convo of conversations) {
        if (!convo || typeof convo !== 'object') continue;
        if (convo.archived === true || convo.archived === '1' || convo.archived === 1) continue;

        const id = normalizeConvoId(convo.id || convo.uuid || '');
        if (!id || seen.has(id)) continue;
        if (normCollected.has(id) || normPinned.has(id) || sessionArchivedIds.has(id)) continue;

        const convoProject = normalizeProjectKey(convo.project || 'General') || 'General';
        if (targetProject !== null && convoProject !== targetProject) continue;

        seen.add(id);
        const lastModMs = Number.isFinite(convo.lastModMs)
            ? convo.lastModMs
            : parseTimestampMs(convo.lastModTime);
        results.push({
            ...convo,
            id,
            title:
                typeof convo.title === 'string' && convo.title.trim()
                    ? convo.title.trim()
                    : 'Untitled Conversation',
            project: convoProject,
            lastModMs,
        });
    }
    return results;
}

export function buildProjectOptions(
    data,
    {
        collectedIds = new Set(),
        pinnedIds = new Set(),
        activeProject = null,
        selectedProject: activeFilter = null,
        hiddenProjectsSet: overrideHiddenSet = hiddenProjectsSet,
    } = {}
) {
    const normCollected = normalizeIdSet(collectedIds);
    const normPinned = normalizeIdSet(pinnedIds);
    const normHiddenSet = coerceProjectSet(overrideHiddenSet);
    const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
    const rawItems = Array.isArray(data?.items) ? data.items : [];

    let sourceGroups = rawGroups;
    if (sourceGroups.length === 0 && rawItems.length > 0) {
        const groupedMap = new Map();
        for (const item of rawItems) {
            if (!item || typeof item !== 'object') continue;
            const proj = normalizeProjectKey(item.project || 'General') || 'General';
            if (!groupedMap.has(proj)) {
                groupedMap.set(proj, { project: proj, latestTime: item.lastModTime || '', conversations: [] });
            }
            groupedMap.get(proj).conversations.push(item);
        }
        sourceGroups = Array.from(groupedMap.values());
    }

    const projectOptions = [];
    const mergedById = new Map();
    const countByProject = new Map();

    for (const group of sourceGroups) {
        if (!group || typeof group !== 'object') continue;
        const projName = normalizeProjectKey(group.project || '');
        if (!projName) continue;

        const convos = filterProjectConversations(group.conversations || [], {
            project: null,
            collectedIds: normCollected,
            pinnedIds: normPinned,
        });
        for (const c of convos) {
            if (!mergedById.has(c.id)) {
                mergedById.set(c.id, c);
            }
        }
        if (convos.length > 0) {
            countByProject.set(projName, convos.length);
            projectOptions.push({
                project: projName,
                count: convos.length,
                latestTime: group.latestTime || convos[0]?.lastModTime || '',
                isSelected: activeFilter === projName,
                isHidden: normHiddenSet.has(projName),
            });
        }
    }

    if (mergedById.size === 0 && rawItems.length > 0) {
        const filteredFromItems = filterProjectConversations(rawItems, {
            project: null,
            collectedIds: normCollected,
            pinnedIds: normPinned,
        });
        for (const c of filteredFromItems) {
            mergedById.set(c.id, c);
        }
    }

    const allFilteredConversations = Array.from(mergedById.values()).sort((a, b) => {
        const diff = (b.lastModMs || 0) - (a.lastModMs || 0);
        if (diff !== 0) return diff;
        return String(b.lastModTime || '').localeCompare(String(a.lastModTime || ''));
    });

    const cleanActiveProject = normalizeProjectKey(activeProject || '');
    const activeProjectOption = cleanActiveProject
        ? {
              project: cleanActiveProject,
              count: countByProject.get(cleanActiveProject) || 0,
              isSelected: activeFilter === cleanActiveProject,
              isHidden: normHiddenSet.has(cleanActiveProject),
          }
        : null;

    return {
        totalActiveCount: allFilteredConversations.length,
        activeProjectOption,
        projectOptions,
        allFilteredConversations,
    };
}

export function buildEmbeddedTimeline(
    conversations,
    { hiddenProjectsSet: inputHiddenSet = new Set(), expandedProjectsSet: inputExpandedSet = new Set() } = {}
) {
    if (!Array.isArray(conversations) || conversations.length === 0) return [];
    const hiddenSet = coerceProjectSet(inputHiddenSet);
    const expandedSet = coerceProjectSet(inputExpandedSet);

    const timeline = [];
    const hiddenGroupByProject = new Map();

    for (const convo of conversations) {
        if (!convo || typeof convo !== 'object') continue;
        const proj = normalizeProjectKey(convo.project || 'General') || 'General';
        if (hiddenSet.has(proj)) {
            let group = hiddenGroupByProject.get(proj);
            if (!group) {
                group = {
                    type: 'hidden_project',
                    project: proj,
                    count: 0,
                    isExpanded: expandedSet.has(proj),
                    conversations: [],
                };
                hiddenGroupByProject.set(proj, group);
                timeline.push(group);
            }
            group.conversations.push(convo);
            group.count = group.conversations.length;
        } else {
            timeline.push({
                type: 'conversation',
                convo,
            });
        }
    }

    return timeline;
}

export function shouldBreakoutHiddenConvo(
    convo,
    {
        currentUrlUuid = null,
        nowMs = Date.now(),
        toleranceMs = HIDDEN_BREAKOUT_TOLERANCE_MS,
        breakoutIds = sessionBreakoutIds,
    } = {}
) {
    if (!convo || typeof convo !== 'object') return false;
    const id = normalizeConvoId(convo.id || convo.uuid || '');
    const activeUuid = currentUrlUuid ? normalizeConvoId(String(currentUrlUuid)) : '';

    if (Boolean(convo.isRunning)) return true;
    if (Boolean(activeUuid && id && id === activeUuid)) return true;

    const lastModMs = Number.isFinite(convo.lastModMs)
        ? convo.lastModMs
        : parseTimestampMs(convo.lastModTime);
    if (toleranceMs > 0 && lastModMs > 0 && nowMs - lastModMs < toleranceMs) {
        return true;
    }

    if (Boolean(id && breakoutIds && typeof breakoutIds.has === 'function' && breakoutIds.has(id))) {
        return true;
    }

    return false;
}

function readNumericFromMapOrObj(source, id) {
    if (!source || !id) return undefined;
    if (typeof source.get === 'function') {
        return source.get(id);
    }
    if (typeof source === 'object' && Object.prototype.hasOwnProperty.call(source, id)) {
        return source[id];
    }
    return undefined;
}

/**
 * BUGFIX (Task #148 — Mixed 1-Line/2-Line Row Heights & Pre-Displacement Alignment):
 * 1. Problem Fixed: `computeEmbeddedReflowLayout()` previously stepped both `origY` and
 *    `currentTargetY` by a single scalar `rowHeight`, causing `+16px` gaps or `-16px` overlaps
 *    whenever `48.9px` project rows and `32.9px` projectless rows were mixed, or when an
 *    unmounted offscreen row above had a different height than `rowHeight`.
 * 2. Resolution Method:
 *    - Accept optional `rowHeightsById` and `domOrigYById` maps from `measureNativeLayoutMetrics()`.
 *    - Resolve per-row `itemHeight` from `rowHeightsById` (valid range `(20, 120)`), falling back
 *      to standard `rowHeight`, and anchor `origY` to `domOrigYById` when mounted.
 *    - Before any hidden block or collected-hidden displacement occurs (`!seenReflowDisplacement`),
 *      pin mounted visible rows to their native `domOrigY` (`shiftY = 0`) and sync
 *      `currentTargetY = targetY + itemHeight`, eliminating drift against React's virtualizer.
 * 3. Caveats: `rowHeightsById` and `domOrigYById` remain optional (default `null`) for full
 *    backward compatibility with callers/tests that pass only scalar `rowHeight` and `convBaseY`.
 *
 * Pure, deterministic layout planner for Native-Row-Preserving Embedded Reflow.
 * Walks global chronological sidebar conversations (matching React virtualizer data-index rank)
 * and computes exact slotY for embedded hidden-project blocks plus targetY/shiftY for
 * visible native React conversation rows.
 */
export function computeEmbeddedReflowLayout(
    conversations,
    {
        hiddenProjectsSet: inputHiddenSet = new Set(),
        expandedProjectsSet: inputExpandedSet = new Set(),
        collectedIds: inputCollectedIds = new Set(),
        currentUrlUuid = null,
        rowHeight: inputRowHeight = DEFAULT_ROW_HEIGHT,
        convBaseY: inputConvBaseY = DEFAULT_CONV_BASE_Y,
        rowHeightsById = null,
        domOrigYById = null,
        blockHeights = null,
        breakoutIds: inputBreakoutIds = null,
        nowMs = Date.now(),
        toleranceMs = HIDDEN_BREAKOUT_TOLERANCE_MS,
    } = {}
) {
    const hiddenSet = coerceProjectSet(inputHiddenSet);
    const expandedSet = coerceProjectSet(inputExpandedSet);
    const collectedSet = normalizeIdSet(inputCollectedIds);
    const breakoutInputSet = inputBreakoutIds ? normalizeIdSet(inputBreakoutIds) : new Set();
    const activeUuid = currentUrlUuid ? normalizeConvoId(String(currentUrlUuid)) : null;

    const rowHeight = Number.isFinite(inputRowHeight) && inputRowHeight > 0 ? inputRowHeight : DEFAULT_ROW_HEIGHT;
    const convBaseY = Number.isFinite(inputConvBaseY) && inputConvBaseY >= 0 ? inputConvBaseY : DEFAULT_CONV_BASE_Y;

    const getBlockHeightOverride = (proj) => {
        if (!blockHeights) return 0;
        if (typeof blockHeights.get === 'function') {
            const val = blockHeights.get(proj);
            if (typeof val === 'number') return val > 0 ? val : 0;
            if (val && typeof val === 'object' && Number.isFinite(val.height)) {
                return val.height > 0 ? val.height : 0;
            }
            return 0;
        }
        if (typeof blockHeights === 'object') {
            const val = blockHeights[proj];
            if (typeof val === 'number') return val > 0 ? val : 0;
            if (val && typeof val === 'object' && Number.isFinite(val.height)) {
                return val.height > 0 ? val.height : 0;
            }
        }
        return 0;
    };

    const normalizedList = [];
    if (Array.isArray(conversations)) {
        for (const raw of conversations) {
            if (!raw || typeof raw !== 'object') continue;
            const id = normalizeConvoId(raw.id || raw.uuid || '');
            if (!id) continue;
            const project = normalizeProjectKey(raw.project || 'General') || 'General';
            normalizedList.push({
                ...raw,
                id,
                project,
                title:
                    typeof raw.title === 'string' && raw.title.trim()
                        ? raw.title.trim()
                        : 'Untitled Conversation',
            });
        }
    }

    // Pre-collect hidden project children so expanded default heights know child count immediately.
    const hiddenConvosByProject = new Map();
    const breakoutIdsOut = new Set();
    for (const convo of normalizedList) {
        if (collectedSet.has(convo.id)) continue;
        if (!hiddenSet.has(convo.project)) continue;
        if (
            shouldBreakoutHiddenConvo(convo, {
                currentUrlUuid: activeUuid,
                nowMs,
                toleranceMs,
                breakoutIds: breakoutInputSet,
            })
        ) {
            breakoutIdsOut.add(convo.id);
            continue;
        }
        let list = hiddenConvosByProject.get(convo.project);
        if (!list) {
            list = [];
            hiddenConvosByProject.set(convo.project, list);
        }
        list.push(convo);
    }

    const blocks = [];
    const targetYById = new Map();
    const origYById = new Map();
    const shiftById = new Map();
    const hiddenWrapperIds = new Set();
    const collectedHiddenIds = new Set();
    const visibleConvos = [];
    const firstSeenHiddenProjects = new Set();

    let currentOrigY = convBaseY;
    let currentTargetY = convBaseY;
    let seenReflowDisplacement = false;

    const placeVisibleConvo = (convo, rank, origY, hasDomOrigY, itemHeight) => {
        let targetY;
        let shiftY;
        if (!seenReflowDisplacement && hasDomOrigY) {
            targetY = origY;
            shiftY = 0;
            currentTargetY = targetY + itemHeight;
        } else {
            targetY = currentTargetY;
            shiftY = Math.round(targetY - origY);
            currentTargetY += itemHeight;
        }
        targetYById.set(convo.id, targetY);
        shiftById.set(convo.id, shiftY);
        visibleConvos.push({ convo, rank, origY, targetY, shiftY });
    };

    for (let rank = 0; rank < normalizedList.length; rank++) {
        const convo = normalizedList[rank];
        const rawMeasuredH = readNumericFromMapOrObj(rowHeightsById, convo.id);
        const itemHeight =
            Number.isFinite(rawMeasuredH) && rawMeasuredH > 20 && rawMeasuredH < 120
                ? rawMeasuredH
                : rowHeight;
        const rawDomOrigY = readNumericFromMapOrObj(domOrigYById, convo.id);
        const hasDomOrigY = Number.isFinite(rawDomOrigY);
        const origY = hasDomOrigY ? rawDomOrigY : currentOrigY;
        origYById.set(convo.id, origY);
        currentOrigY = origY + itemHeight;

        if (collectedSet.has(convo.id)) {
            if ((activeUuid && convo.id === activeUuid) || convo.isRunning || breakoutInputSet.has(convo.id)) {
                placeVisibleConvo(convo, rank, origY, hasDomOrigY, itemHeight);
            } else {
                collectedHiddenIds.add(convo.id);
                seenReflowDisplacement = true;
            }
            continue;
        }

        if (hiddenSet.has(convo.project) && !breakoutIdsOut.has(convo.id)) {
            hiddenWrapperIds.add(convo.id);
            seenReflowDisplacement = true;
            if (!firstSeenHiddenProjects.has(convo.project)) {
                firstSeenHiddenProjects.add(convo.project);
                const projConvos = hiddenConvosByProject.get(convo.project) || [convo];
                const isExpanded = expandedSet.has(convo.project);
                const overrideHeight = getBlockHeightOverride(convo.project);
                const blockHeight = isExpanded
                    ? overrideHeight > 0
                        ? overrideHeight
                        : rowHeight + projConvos.length * rowHeight
                    : overrideHeight > 0
                      ? overrideHeight
                      : rowHeight;

                const slotY = currentTargetY;
                blocks.push({
                    project: convo.project,
                    slotY,
                    height: blockHeight,
                    count: projConvos.length,
                    isExpanded,
                    conversations: projConvos,
                    anchorConvoId: convo.id,
                });
                currentTargetY += blockHeight;
            }
            continue;
        }

        placeVisibleConvo(convo, rank, origY, hasDomOrigY, itemHeight);
    }

    return {
        blocks,
        targetYById,
        origYById,
        shiftById,
        hiddenWrapperIds,
        collectedHiddenIds,
        breakoutIds: breakoutIdsOut,
        visibleConvos,
        totalContentHeight: currentTargetY,
        rowHeight,
        convBaseY,
    };
}

export function findConversationsHeaderContext(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || typeof doc.querySelector !== 'function') return null;

    const addBtn = doc.querySelector(ADD_PROJECT_BTN_SELECTOR);
    if (!addBtn || typeof addBtn.closest !== 'function') return null;

    const convHeader = addBtn.closest(SECTION_HEADER_SELECTOR);
    if (!convHeader) return null;

    // Strict guard: never target the Pinned Conversations header
    if (
        convHeader.getAttribute?.('data-title') === 'Pinned Conversations' ||
        convHeader.closest?.('[data-title="Pinned Conversations"]')
    ) {
        return null;
    }

    const hoverReveal =
        addBtn.closest(HOVER_REVEAL_SELECTOR) || convHeader.querySelector?.(HOVER_REVEAL_SELECTOR) || null;
    const controlsContainer = hoverReveal ? hoverReveal.parentElement : addBtn.parentElement;
    if (!controlsContainer) return null;

    const headerOuter = convHeader.parentElement?.parentElement || null;
    const listContainer = headerOuter ? headerOuter.parentElement : null;

    return {
        addBtn,
        convHeader,
        hoverReveal,
        controlsContainer,
        headerOuter,
        listContainer,
    };
}

function isPinnedChildElement(el) {
    if (!el) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('data-pinned') === 'true') {
        return true;
    }
    if (typeof el.matches === 'function' && el.matches('[data-pinned="true"]')) {
        return true;
    }
    if (typeof el.querySelector === 'function' && el.querySelector('[data-pinned="true"]')) {
        return true;
    }
    return false;
}

function extractWrapperUuid(wrapper) {
    if (!wrapper || typeof wrapper.getAttribute !== 'function') return '';
    const directId = wrapper.getAttribute('data-sidebar-row-id');
    if (directId) return normalizeConvoId(directId);

    const nestedAttrEl = wrapper.querySelector?.('[data-sidebar-row-id]');
    if (nestedAttrEl) {
        const nestedId = nestedAttrEl.getAttribute?.('data-sidebar-row-id');
        if (nestedId) return normalizeConvoId(nestedId);
    }

    const row = wrapper.querySelector?.('[data-testid="conversation-row-sidebar"]') || wrapper;
    try {
        const raw = extractCascadeIdFromRow(row);
        if (raw) return normalizeConvoId(raw);
    } catch (_err) {}
    return '';
}

function isAfterConversationsHeader(child, headerOuter, domIdx, convDomIdx) {
    if (!child || child === headerOuter) return false;
    const headerIdxAttr = headerOuter?.getAttribute?.('data-index');
    const childIdxAttr = child.getAttribute?.('data-index');
    const headerDataIdx = headerIdxAttr !== null && headerIdxAttr !== '' && headerIdxAttr !== undefined ? Number(headerIdxAttr) : NaN;
    const childDataIdx = childIdxAttr !== null && childIdxAttr !== '' && childIdxAttr !== undefined ? Number(childIdxAttr) : NaN;

    if (Number.isFinite(headerDataIdx) && Number.isFinite(childDataIdx)) {
        return childDataIdx > headerDataIdx;
    }
    if (convDomIdx >= 0) {
        return domIdx > convDomIdx;
    }
    return true;
}

function findScrollContainer(listContainer) {
    let el = listContainer ? listContainer.parentElement : null;
    while (el) {
        const tag = (el.tagName || '').toUpperCase();
        if (tag === 'BODY' || tag === 'HTML') break;
        if (Number(el.scrollHeight) > Number(el.clientHeight) + 2) {
            return el;
        }
        const ov = el.style?.overflowY || '';
        if (ov === 'auto' || ov === 'scroll') {
            return el;
        }
        if (typeof getComputedStyle === 'function') {
            try {
                const cs = getComputedStyle(el);
                if (cs && (cs.overflowY === 'auto' || cs.overflowY === 'scroll')) {
                    return el;
                }
            } catch (_err) {}
        }
        el = el.parentElement;
    }
    return listContainer ? listContainer.parentElement : null;
}

/**
 * BUGFIX (Task #126 — Avoid Redundant Forced Reflows & Full-Document Style Cache Invalidation):
 * 1. Problem Fixed: Calling `ensureStyles(doc)` on every sync unconditionally rewrote
 *    `styleEl.textContent`, invalidating the entire document CSSOM cache right before
 *    `measureNativeLayoutMetrics()` invoked `getBoundingClientRect()`, triggering 60-80ms
 *    synchronous full-document `RecalcStyle + Layout` thrashing on every rAF tick.
 * 2. Resolution Method:
 *    - Cache `{ listContainer, headerOuter, childCount, headerTransform, rowHeight, convBaseY }`
 *      inside `measureNativeLayoutMetrics()` once real layout dimensions are measured, reusing
 *      the cached metrics while container identity, child count, and header transform are unchanged
 *      (invalidated on `window` resize and `_resetFilterStateForTesting()` / `_setFilterStateForTesting()`).
 *    - Hoist the stylesheet text into `SIDEBAR_FILTER_CSS` and guard `ensureStyles(doc)` so
 *      `styleEl.textContent` is written only once per `<style>` element lifecycle.
 * 3. Caveats: Whenever new layout-affecting structural changes occur (e.g. sidebar density toggle),
 *    reset `cachedLayoutMetrics = null` so the next sync re-measures fresh geometry.
 */
/**
 * BUGFIX (Task #148 — Cold-Start Row Height Poisoning & Mid-Hydration Cache Guard):
 * 1. Problem Fixed: `measureNativeLayoutMetrics()` previously returned on the first mounted
 *    wrapper measuring `> 30 && < 80`. When a projectless `32.9px` row or pre-hydration row
 *    appeared first, it froze `cachedLayoutMetrics.rowHeight = 32.9`, overlapping `48.9px` rows
 *    by `15-16px`. It also returned only a scalar `rowHeight` and missed virtualizer recycling
 *    when `childCount` and `headerTransform` stayed constant.
 * 2. Resolution Method:
 *    - Build a zero-reflow `mountedSignature` across eligible wrappers after `headerOuter`
 *      (`uuid`, `data-index`, `style.transform`, `data-subtext` presence) to validate cache hits
 *      without triggering `getBoundingClientRect()` on steady state.
 *    - Measure all eligible mounted wrappers in a single pass, collecting `rowHeightsById` and
 *      `domOrigYById`, while restricting scalar `rowHeight` selection to `[42, 80)` with
 *      `DEFAULT_ROW_HEIGHT` (`49`) fallback.
 *    - Guard against mid-hydration caching: do not freeze `cachedLayoutMetrics` if any mounted
 *      row with non-empty `data-subtext` measures `< 42`, or if `rowCount > 0` with no `[42, 80)`
 *      row measured yet.
 * 3. Caveats: Whenever new layout-affecting structural changes occur (e.g. sidebar density toggle),
 *    reset `cachedLayoutMetrics = null` so the next sync re-measures fresh geometry.
 */
export function measureNativeLayoutMetrics(listContainer, headerOuter) {
    const children = Array.from(listContainer?.children || []);
    const childCount = children.length;
    const headerTransform = headerOuter?.style?.transform || '';
    const convDomIdx = children.indexOf(headerOuter);

    let mountedSignature = '';
    const eligibleChildren = [];
    for (let idx = 0; idx < children.length; idx++) {
        const child = children[idx];
        if (!child || child.id === HIDDEN_PROJ_LAYER_ID || child.id === FILTERED_LIST_ID || child.id === EMBEDDED_LIST_ID) {
            continue;
        }
        if (!isAfterConversationsHeader(child, headerOuter, idx, convDomIdx)) continue;
        if (isPinnedChildElement(child)) continue;
        if (child.hasAttribute?.(DATA_HIDDEN_PROJ_WRAPPER_ATTR)) continue;
        if (!child.hasAttribute?.('data-index') && !child.hasAttribute?.('data-sidebar-row-id')) continue;

        const uuid = extractWrapperUuid(child);
        if (!uuid) continue;

        const rowEl = child.querySelector?.('[data-testid="conversation-row-sidebar"]');
        if (
            rowEl &&
            rowEl.getAttribute?.('data-leviosa-collected') === 'true' &&
            rowEl.getAttribute?.('data-selected') !== 'true' &&
            rowEl.getAttribute?.('data-leviosa-collection-active') !== 'true' &&
            rowEl.getAttribute?.('data-leviosa-collection-running') !== 'true'
        ) {
            continue;
        }

        const dataIndexAttr = child.getAttribute?.('data-index') ?? '';
        const childTransform = child.style?.transform || '';
        const subtextAttr = (rowEl || child).getAttribute?.('data-subtext') || '';
        mountedSignature += `${uuid}:${dataIndexAttr}:${childTransform}:${subtextAttr.trim() ? 1 : 0}|`;
        eligibleChildren.push({ child, uuid, childTransform, subtextAttr });
    }

    if (
        cachedLayoutMetrics &&
        cachedLayoutMetrics.listContainer === listContainer &&
        cachedLayoutMetrics.headerOuter === headerOuter &&
        cachedLayoutMetrics.childCount === childCount &&
        cachedLayoutMetrics.headerTransform === headerTransform &&
        cachedLayoutMetrics.mountedSignature === mountedSignature
    ) {
        return {
            rowHeight: cachedLayoutMetrics.rowHeight,
            convBaseY: cachedLayoutMetrics.convBaseY,
            rowHeightsById: cachedLayoutMetrics.rowHeightsById,
            domOrigYById: cachedLayoutMetrics.domOrigYById,
        };
    }

    let rowHeight = DEFAULT_ROW_HEIGHT;
    let hasStandardRowHeight = false;
    let hasSubtextRowTooShort = false;
    let measuredCount = 0;
    const rowHeightsById = new Map();
    const domOrigYById = new Map();

    for (const { child, uuid, childTransform, subtextAttr } of eligibleChildren) {
        const domOrigY = parseTranslateY(childTransform);
        if (domOrigY !== null) {
            domOrigYById.set(uuid, domOrigY);
        }

        const rect = typeof child.getBoundingClientRect === 'function' ? child.getBoundingClientRect() : null;
        const measured = (rect && rect.height > 0 ? rect.height : 0) || Number(child.offsetHeight) || 0;
        if (measured > 20 && measured < 120) {
            measuredCount++;
            rowHeightsById.set(uuid, measured);
            if (!hasStandardRowHeight && measured >= 42 && measured < 80) {
                rowHeight = measured;
                hasStandardRowHeight = true;
            }
            if (subtextAttr && subtextAttr.trim() !== '' && measured < 42) {
                hasSubtextRowTooShort = true;
            }
        }
    }

    const rowCount = eligibleChildren.length;
    const isMidHydration = hasSubtextRowTooShort || (rowCount > 0 && !hasStandardRowHeight);

    const headerY = parseTranslateY(headerOuter?.style?.transform);
    const headerRect =
        typeof headerOuter?.getBoundingClientRect === 'function' ? headerOuter.getBoundingClientRect() : null;
    const headerHeight =
        (Number(headerOuter?.offsetHeight) > 0 ? Number(headerOuter.offsetHeight) : 0) ||
        (headerRect && headerRect.height > 0 ? headerRect.height : 0);

    const convBaseY =
        headerY !== null && headerHeight > 0 ? headerY + headerHeight : DEFAULT_CONV_BASE_Y;

    if ((measuredCount > 0 || headerHeight > 0) && !isMidHydration) {
        cachedLayoutMetrics = {
            listContainer,
            headerOuter,
            childCount,
            headerTransform,
            mountedSignature,
            rowHeight,
            convBaseY,
            rowHeightsById,
            domOrigYById,
        };
    }

    return { rowHeight, convBaseY, rowHeightsById, domOrigYById };
}

const SIDEBAR_FILTER_CSS = `
        [${DATA_ACTIVE_LIST_ATTR}="true"] {
            height: auto !important;
            min-height: 100% !important;
        }

        [${DATA_HIDDEN_WRAPPER_ATTR}="true"],
        [${DATA_HIDDEN_PROJ_WRAPPER_ATTR}="true"] {
            display: none !important;
        }

        [${DATA_EMBEDDED_REFLOW_ATTR}="true"] {
            height: var(${CSS_VAR_REFLOW_HEIGHT}) !important;
        }

        #${TRIGGER_BTN_ID},
        #${TRIGGER_BTN_ID} *,
        #${DROPDOWN_ID},
        #${DROPDOWN_ID} *,
        #${FILTERED_LIST_ID},
        #${FILTERED_LIST_ID} *,
        #${EMBEDDED_LIST_ID},
        #${EMBEDDED_LIST_ID} *,
        #${HIDDEN_PROJ_LAYER_ID},
        #${HIDDEN_PROJ_LAYER_ID} *,
        #${ROW_MENU_ID},
        #${ROW_MENU_ID} * {
            -webkit-app-region: no-drag !important;
            app-region: no-drag !important;
        }

        #${TRIGGER_BTN_ID} {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            border-radius: 5px;
            border: 1px solid transparent;
            background: transparent;
            cursor: pointer;
            flex-shrink: 0;
            transition: opacity 0.1s ease, background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
        }

        [class*="group/section-header"]:not(:hover):not(:focus-within) #${TRIGGER_BTN_ID}[data-leviosa-active="false"]:not([data-leviosa-dropdown-open="true"]) {
            opacity: 0;
        }

        #${TRIGGER_BTN_ID}[data-leviosa-active="false"] {
            width: 20px;
            height: 20px;
            padding: 0;
        }

        #${TRIGGER_BTN_ID}[data-leviosa-active="true"] {
            height: 20px;
            padding: 0 5px 0 6px;
            gap: 4px;
            border-radius: 9999px;
            border-color: rgba(255, 255, 255, 0.16);
            background: rgba(255, 255, 255, 0.08);
            color: var(--foreground, #f3f4f6);
            max-width: 128px;
        }

        #${TRIGGER_BTN_ID}[data-leviosa-active="true"]:hover {
            background: rgba(255, 255, 255, 0.14);
            border-color: rgba(255, 255, 255, 0.26);
        }

        #${TRIGGER_BTN_ID} .leviosa-spf-dot {
            width: 6px;
            height: 6px;
            border-radius: 9999px;
            flex-shrink: 0;
        }

        #${TRIGGER_BTN_ID} .leviosa-spf-label {
            font-size: 11px;
            font-weight: 500;
            line-height: 1;
            max-width: 82px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        #${TRIGGER_BTN_ID} .leviosa-spf-clear {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 13px;
            height: 13px;
            border-radius: 9999px;
            font-size: 11px;
            line-height: 1;
            opacity: 0.72;
            flex-shrink: 0;
        }

        #${TRIGGER_BTN_ID} .leviosa-spf-clear:hover {
            opacity: 1;
            background: rgba(255, 255, 255, 0.18);
        }

        #${DROPDOWN_ID} {
            position: fixed;
            z-index: 99999;
            width: 264px;
            max-height: 360px;
            display: none;
            flex-direction: column;
            background: rgba(16, 18, 24, 0.94);
            backdrop-filter: blur(22px) saturate(160%);
            -webkit-backdrop-filter: blur(22px) saturate(160%);
            border: 1px solid rgba(255, 255, 255, 0.14);
            border-radius: 10px;
            box-shadow: 0 14px 36px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.06);
            color: #e5e7eb;
            overflow: hidden;
            font-family: inherit;
        }

        #${DROPDOWN_ID} .leviosa-spd-header {
            padding: 8px 10px 6px 10px;
            font-size: 11px;
            font-weight: 600;
            color: rgba(156, 163, 175, 0.9);
            border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            display: flex;
            align-items: center;
            justify-content: space-between;
            user-select: none;
        }

        #${DROPDOWN_ID} .leviosa-spd-scroll {
            overflow-y: auto;
            padding: 5px;
            display: flex;
            flex-direction: column;
            gap: 2px;
            overscroll-behavior: contain;
            scrollbar-width: thin;
            scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
        }

        #${DROPDOWN_ID} .leviosa-spd-option {
            width: 100%;
            box-sizing: border-box;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            padding: 5px 6px 5px 8px;
            border-radius: 7px;
            border: 1px solid transparent;
            background: transparent;
            color: #e5e7eb;
            font-size: 12px;
            text-align: left;
            cursor: pointer;
            transition: background-color 0.12s ease, border-color 0.12s ease;
        }

        #${DROPDOWN_ID} .leviosa-spd-option:hover {
            background: rgba(255, 255, 255, 0.08);
        }

        #${DROPDOWN_ID} .leviosa-spd-option.is-selected {
            background: rgba(255, 255, 255, 0.12);
            border-color: rgba(255, 255, 255, 0.18);
            color: #ffffff;
            font-weight: 500;
        }

        #${DROPDOWN_ID} .leviosa-spd-option.is-hidden .leviosa-spd-name {
            opacity: 0.6;
        }

        #${DROPDOWN_ID} .leviosa-spd-left {
            display: flex;
            align-items: center;
            gap: 7px;
            min-width: 0;
            flex: 1 1 auto;
        }

        #${DROPDOWN_ID} .leviosa-spd-right {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            flex-shrink: 0;
        }

        #${DROPDOWN_ID} .leviosa-spd-dot {
            width: 7px;
            height: 7px;
            border-radius: 9999px;
            flex-shrink: 0;
        }

        #${DROPDOWN_ID} .leviosa-spd-name {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        #${DROPDOWN_ID} .leviosa-spd-hidden-tag {
            font-size: 9.5px;
            line-height: 1.1;
            padding: 1px 5px;
            border-radius: 4px;
            background: rgba(156, 163, 175, 0.16);
            color: rgba(156, 163, 175, 0.92);
            flex-shrink: 0;
        }

        #${DROPDOWN_ID} .leviosa-spd-count {
            font-size: 10.5px;
            line-height: 1;
            padding: 2px 6px;
            border-radius: 9999px;
            background: rgba(255, 255, 255, 0.08);
            color: rgba(209, 213, 219, 0.9);
            flex-shrink: 0;
        }

        #${DROPDOWN_ID} .leviosa-spd-hide-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 22px;
            height: 22px;
            padding: 0;
            border-radius: 5px;
            border: 1px solid transparent;
            background: transparent;
            color: rgba(156, 163, 175, 0.78);
            cursor: pointer;
            flex-shrink: 0;
            transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
        }

        #${DROPDOWN_ID} .leviosa-spd-hide-btn:hover {
            background: rgba(255, 255, 255, 0.14);
            color: #ffffff;
        }

        #${DROPDOWN_ID} .leviosa-spd-hide-btn.is-hidden {
            color: rgba(251, 191, 36, 0.92);
            background: rgba(251, 191, 36, 0.12);
            border-color: rgba(251, 191, 36, 0.28);
        }

        #${DROPDOWN_ID} .leviosa-spd-divider {
            height: 1px;
            margin: 3px 4px;
            background: rgba(255, 255, 255, 0.08);
            flex-shrink: 0;
        }

        #${DROPDOWN_ID} .leviosa-spd-empty {
            padding: 16px 10px;
            text-align: center;
            font-size: 11.5px;
            color: rgba(156, 163, 175, 0.8);
        }

        #${FILTERED_LIST_ID} {
            position: relative;
            z-index: 5;
            display: flex;
            flex-direction: column;
            gap: 1px;
            width: 100%;
            padding-left: 6px;
            padding-right: 6px;
            padding-bottom: 10px;
            box-sizing: border-box;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            padding: 5px 8px;
            border-radius: 7px;
            cursor: pointer;
            min-height: 28px;
            transition: background-color 0.12s ease, color 0.12s ease;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-row:hover,
        #${FILTERED_LIST_ID} .leviosa-sfl-row.is-menu-open {
            background: var(--sidebar-secondary, rgba(255, 255, 255, 0.07));
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-row.is-active {
            background: var(--sidebar-secondary, rgba(255, 255, 255, 0.12));
            color: var(--foreground, #ffffff);
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-main {
            display: flex;
            align-items: center;
            gap: 7px;
            min-width: 0;
            flex: 1 1 auto;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-dot {
            width: 7px;
            height: 7px;
            border-radius: 9999px;
            flex-shrink: 0;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-title {
            font-size: 12.5px;
            line-height: 1.3;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            min-width: 0;
            flex: 1 1 auto;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-right {
            display: flex;
            align-items: center;
            gap: 4px;
            flex-shrink: 0;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-running,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-sfl-running {
            width: 6px;
            height: 6px;
            border-radius: 9999px;
            background: rgb(251, 191, 36);
            box-shadow: 0 0 6px rgba(251, 191, 36, 0.65);
            flex-shrink: 0;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-time,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-time {
            font-size: 11px;
            color: var(--muted-foreground, rgba(156, 163, 175, 0.78));
            white-space: nowrap;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-action,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-sfl-action {
            display: none;
            align-items: center;
            justify-content: center;
            width: 20px;
            height: 20px;
            padding: 0;
            border-radius: 5px;
            border: 1px solid rgba(255, 255, 255, 0.12);
            background: rgba(255, 255, 255, 0.06);
            color: rgba(209, 213, 219, 0.88);
            cursor: pointer;
            transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-row:hover .leviosa-sfl-action,
        #${FILTERED_LIST_ID} .leviosa-sfl-row.is-menu-open .leviosa-sfl-action,
        #${FILTERED_LIST_ID} .leviosa-sfl-row[data-leviosa-menu-open="true"] .leviosa-sfl-action,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row:hover .leviosa-sfl-action,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row.is-menu-open .leviosa-sfl-action,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row[data-leviosa-menu-open="true"] .leviosa-sfl-action {
            display: inline-flex;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-kebab:hover,
        #${FILTERED_LIST_ID} .leviosa-sfl-row.is-menu-open .leviosa-sfl-kebab,
        #${FILTERED_LIST_ID} .leviosa-sfl-row[data-leviosa-menu-open="true"] .leviosa-sfl-kebab,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-sfl-kebab:hover,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row.is-menu-open .leviosa-sfl-kebab,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row[data-leviosa-menu-open="true"] .leviosa-sfl-kebab {
            background: rgba(255, 255, 255, 0.14);
            border-color: rgba(255, 255, 255, 0.24);
            color: #ffffff;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-empty {
            padding: 18px 10px;
            text-align: center;
            font-size: 12px;
            color: rgba(156, 163, 175, 0.8);
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 8px;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-reset-btn {
            padding: 3px 10px;
            border-radius: 6px;
            border: 1px solid rgba(255, 255, 255, 0.14);
            background: rgba(255, 255, 255, 0.06);
            color: #e5e7eb;
            font-size: 11px;
            cursor: pointer;
        }

        #${FILTERED_LIST_ID} .leviosa-sfl-reset-btn:hover {
            background: rgba(255, 255, 255, 0.12);
        }

        #${HIDDEN_PROJ_LAYER_ID} {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            pointer-events: none;
            z-index: 3;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-blocks-host,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-fillers-host {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            pointer-events: none;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-project-block,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-gap-filler {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            pointer-events: auto;
            box-sizing: border-box;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-summary-row,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row {
            display: flex;
            flex-direction: column;
            justify-content: center;
            gap: 2px;
            min-height: 48px;
            padding: 6px 8px;
            border-radius: 7px;
            box-sizing: border-box;
            cursor: pointer;
            background-color: transparent !important;
            background-image: none !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
            box-shadow: none !important;
            border: none !important;
            transition: background-color 0.12s ease, color 0.12s ease;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-summary-row:hover,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row:hover,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row.is-menu-open,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row[data-leviosa-menu-open="true"] {
            background-color: var(--sidebar-muted, rgba(255, 255, 255, 0.06)) !important;
            background-image: none !important;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-native-row.is-active {
            background-color: var(--sidebar-secondary, rgba(255, 255, 255, 0.12)) !important;
            background-image: none !important;
            color: var(--foreground, #ffffff);
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-line1 {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            min-width: 0;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-line1-right {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            flex-shrink: 0;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-project-name,
        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-convo-title {
            min-width: 0;
            flex: 1 1 auto;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-line2 {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
            color: var(--muted-foreground, rgba(156, 163, 175, 0.85));
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-dot {
            display: inline-block;
            flex-shrink: 0;
            width: 8px;
            height: 8px;
            border-radius: 50%;
            box-shadow: 0 0 3px rgba(0, 0, 0, 0.3);
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-subtitle {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-chevron {
            font-size: 11px;
            line-height: 1;
            color: var(--muted-foreground, rgba(156, 163, 175, 0.85));
            flex-shrink: 0;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-unhide-btn {
            display: inline-flex;
            align-items: center;
            gap: 3px;
            height: 20px;
            padding: 0 6px;
            border-radius: 5px;
            border: 1px solid rgba(255, 255, 255, 0.12);
            background: rgba(255, 255, 255, 0.05);
            color: rgba(209, 213, 219, 0.88);
            font-size: 10.5px;
            line-height: 1;
            cursor: pointer;
            flex-shrink: 0;
            opacity: 0.78;
            transition: opacity 0.12s ease, background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-summary-row:hover .leviosa-emb-unhide-btn {
            opacity: 1;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-unhide-btn:hover {
            opacity: 1;
            background: rgba(255, 255, 255, 0.14);
            border-color: rgba(255, 255, 255, 0.24);
            color: #ffffff;
        }

        #${HIDDEN_PROJ_LAYER_ID} .leviosa-emb-project-children {
            display: flex;
            flex-direction: column;
            margin-left: 10px;
            padding-left: 6px;
            border-left: 2px solid rgba(255, 255, 255, 0.16);
        }

        #${ROW_MENU_ID} {
            position: fixed;
            z-index: 100000;
            padding: 3px;
            display: none;
            flex-direction: row;
            align-items: center;
            gap: 3px;
            border-radius: 8px;
            border: 1px solid rgba(255, 255, 255, 0.14);
            background: rgba(24, 24, 27, 0.94);
            backdrop-filter: blur(14px);
            -webkit-backdrop-filter: blur(14px);
            box-shadow: 0 8px 20px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.06);
            color: #e5e7eb;
            font-family: inherit;
            box-sizing: border-box;
        }

        #${ROW_MENU_ID} .leviosa-spf-menu-item {
            width: 24px;
            height: 24px;
            box-sizing: border-box;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            padding: 0;
            border-radius: 6px;
            border: 1px solid transparent;
            background: transparent;
            color: rgba(229, 231, 235, 0.88);
            cursor: pointer;
            flex-shrink: 0;
            transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
        }

        #${ROW_MENU_ID} .leviosa-spf-menu-item:hover {
            background: rgba(255, 255, 255, 0.10);
            border-color: rgba(255, 255, 255, 0.14);
            color: #ffffff;
        }

        #${ROW_MENU_ID} .leviosa-spf-menu-item.is-collected,
        #${ROW_MENU_ID} .leviosa-spf-menu-item[data-leviosa-spf-menu-action="collect"]:hover {
            color: rgb(253, 224, 71);
        }

        #${ROW_MENU_ID} .leviosa-spf-menu-item[data-leviosa-spf-menu-action="collect"]:hover {
            background: rgba(245, 158, 11, 0.20);
            border-color: rgba(245, 158, 11, 0.38);
        }

        #${ROW_MENU_ID} .leviosa-spf-menu-item[data-leviosa-spf-menu-action="archive"]:hover {
            background: rgba(96, 165, 250, 0.20);
            border-color: rgba(96, 165, 250, 0.38);
            color: rgb(147, 197, 253);
        }

        #${ROW_MENU_ID} .leviosa-spf-menu-icon {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 13px;
            height: 13px;
            flex-shrink: 0;
        }

        #${ROW_MENU_ID} .leviosa-spf-menu-danger {
            color: #f87171;
        }

        #${ROW_MENU_ID} .leviosa-spf-menu-danger:hover {
            background: rgba(239, 68, 68, 0.20);
            border-color: rgba(239, 68, 68, 0.38);
            color: #fca5a5;
        }
    `;

function ensureStyles(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || typeof doc.createElement !== 'function') return;
    let styleEl = doc.getElementById(STYLE_ID);
    if (!styleEl) {
        styleEl = doc.createElement('style');
        styleEl.id = STYLE_ID;
        styleEl.textContent = SIDEBAR_FILTER_CSS;
        if (styleEl.dataset) {
            styleEl.dataset.leviosaCssApplied = '1';
        }
        (doc.head || doc.documentElement).appendChild(styleEl);
        return;
    }
    if (styleEl.dataset?.leviosaCssApplied === '1') {
        return;
    }
    if (styleEl.textContent !== SIDEBAR_FILTER_CSS) {
        styleEl.textContent = SIDEBAR_FILTER_CSS;
    }
    if (styleEl.dataset) {
        styleEl.dataset.leviosaCssApplied = '1';
    }
}

function getCachedProjectColor(projectName) {
    const key = normalizeProjectKey(projectName);
    if (!key) return null;
    return PROJECT_COLOR_CACHE.has(key) ? PROJECT_COLOR_CACHE.get(key) : null;
}

function warmProjectColor(projectName, onResolved) {
    const key = normalizeProjectKey(projectName);
    if (!key || key === 'General') return;
    if (PROJECT_COLOR_CACHE.has(key) || IN_FLIGHT_COLOR_PROJECTS.has(key)) return;

    IN_FLIGHT_COLOR_PROJECTS.add(key);
    (async () => {
        try {
            let color = await fetchThemeColor(key);
            if (!color && key.includes('/')) {
                const tail = key.split('/').pop().trim();
                if (tail && tail !== key) {
                    color = await fetchThemeColor(tail);
                }
                if (!color) {
                    const head = key.split('/')[0].trim();
                    if (head && head !== key && head !== tail) {
                        color = await fetchThemeColor(head);
                    }
                }
            }
            PROJECT_COLOR_CACHE.set(key, color || null);
            if (typeof onResolved === 'function') {
                onResolved(key, color || null);
            }
        } catch (_err) {
        } finally {
            IN_FLIGHT_COLOR_PROJECTS.delete(key);
        }
    })();
}

function applyResolvedColorToDom(projectName, color, doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || !projectName || !color) return;
    const dots = doc.querySelectorAll('[data-leviosa-project-dot]');
    for (const dot of dots) {
        if (dot.getAttribute('data-leviosa-project-dot') === projectName && dot.style.backgroundColor !== color) {
            dot.style.backgroundColor = color;
        }
    }
    const borders = doc.querySelectorAll('[data-leviosa-project-border]');
    for (const borderEl of borders) {
        if (
            borderEl.getAttribute('data-leviosa-project-border') === projectName &&
            borderEl.style.borderLeftColor !== color
        ) {
            borderEl.style.borderLeftColor = color;
        }
    }
}

function buildFunnelSvg() {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon></svg>`;
}

function buildBookmarkSvg() {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg>`;
}

function buildArchiveSvg() {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="5" rx="1"></rect><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"></path><path d="M10 12h4"></path></svg>`;
}

function buildKebabSvg() {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="2"></circle><circle cx="12" cy="12" r="2"></circle><circle cx="12" cy="19" r="2"></circle></svg>`;
}

function buildTrashSvg() {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>`;
}

function buildEyeSvg(isHidden) {
    if (isHidden) {
        return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
}

function updateTriggerButtonAppearance(btn, activeProj) {
    if (!btn) return;
    const targetProject = activeProj ? normalizeProjectKey(activeProj) : null;
    const dotColor = targetProject ? getCachedProjectColor(targetProject) || DEFAULT_DOT_COLOR : '';
    const stateKey = targetProject ? `active:${targetProject}:${dotColor}` : 'idle';

    if (btn.dataset.leviosaRenderKey === stateKey) return;
    btn.dataset.leviosaRenderKey = stateKey;

    if (!targetProject) {
        btn.setAttribute('data-leviosa-active', 'false');
        btn.setAttribute('aria-label', '按项目筛选对话');
        btn.setAttribute('title', '按项目筛选对话');
        btn.className =
            'h-5 w-5 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-sidebar-secondary transition-colors cursor-pointer';
        btn.innerHTML = buildFunnelSvg();
    } else {
        btn.setAttribute('data-leviosa-active', 'true');
        btn.setAttribute('aria-label', `当前筛选项目: ${targetProject}`);
        btn.setAttribute('title', `筛选项目: ${targetProject}（点击切换，× 清除）`);
        btn.className = 'inline-flex items-center text-foreground transition-colors cursor-pointer';
        btn.innerHTML = `
            <span class="leviosa-spf-dot" data-leviosa-project-dot="${escapeHtml(targetProject)}" style="background-color: ${escapeHtml(dotColor)};"></span>
            <span class="leviosa-spf-label">${escapeHtml(targetProject)}</span>
            <span role="button" tabindex="0" class="leviosa-spf-clear" data-leviosa-filter-clear="true" title="清除项目筛选" aria-label="清除项目筛选">×</span>
        `;
        warmProjectColor(targetProject, (proj, color) => applyResolvedColorToDom(proj, color));
    }
}

export function ensureFilterTriggerButton(
    doc = typeof document !== 'undefined' ? document : null,
    { activeProject = selectedProject, onToggleDropdown, onClearFilter } = {}
) {
    const ctx = findConversationsHeaderContext(doc);
    if (!ctx) return null;

    const { hoverReveal, controlsContainer } = ctx;
    const existingGlobal = doc.getElementById(TRIGGER_BTN_ID);
    let btn = existingGlobal;

    if (btn && btn.parentElement !== controlsContainer) {
        btn.remove();
        btn = null;
    }

    if (!btn) {
        btn = doc.createElement('button');
        btn.id = TRIGGER_BTN_ID;
        btn.type = 'button';
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const target = e.target;
            const clearEl =
                target && typeof target.closest === 'function'
                    ? target.closest('[data-leviosa-filter-clear="true"]')
                    : null;
            if (clearEl) {
                if (typeof onClearFilter === 'function') {
                    onClearFilter();
                } else {
                    setSelectedProject(null);
                }
                return;
            }
            if (typeof onToggleDropdown === 'function') {
                onToggleDropdown(btn);
            } else {
                toggleDropdown(btn);
            }
        });
    }

    const anchorNode = hoverReveal || ctx.addBtn;
    if (btn.parentElement !== controlsContainer || btn.nextElementSibling !== anchorNode) {
        controlsContainer.insertBefore(btn, anchorNode);
    }

    updateTriggerButtonAppearance(btn, activeProject);
    return btn;
}

function positionDropdown(dropdownEl, anchorBtn) {
    if (!dropdownEl || !anchorBtn || typeof anchorBtn.getBoundingClientRect !== 'function') return;
    const rect = anchorBtn.getBoundingClientRect();
    const vw = typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
    const dropdownWidth = 264;
    const maxDropdownHeight = 360;

    const left = Math.max(8, Math.min(Math.round(rect.left), vw - dropdownWidth - 8));
    const top = Math.max(8, Math.min(Math.round(rect.bottom + 6), vh - maxDropdownHeight - 12));

    dropdownEl.style.left = `${left}px`;
    dropdownEl.style.top = `${top}px`;
}

function ensureDropdownElement(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || typeof doc.createElement !== 'function') return null;
    let dropdown = doc.getElementById(DROPDOWN_ID);
    if (!dropdown) {
        dropdown = doc.createElement('div');
        dropdown.id = DROPDOWN_ID;
        dropdown.setAttribute('role', 'menu');
        dropdown.setAttribute('aria-label', '按项目筛选对话');
        (doc.body || doc.documentElement).appendChild(dropdown);
    } else if (doc.body && dropdown.parentElement !== doc.body) {
        doc.body.appendChild(dropdown);
    }
    return dropdown;
}

export async function hydrateHiddenProjects({
    fetchImpl = globalThis.fetch,
    doc = typeof document !== 'undefined' ? document : null,
} = {}) {
    const localList = loadHiddenProjectsFromLocal();
    if (localList.length > 0 && hiddenProjects.length === 0) {
        setHiddenProjectsState(localList, { persistLocal: false });
    }

    if (typeof fetchImpl !== 'function') {
        return hiddenProjects.slice();
    }

    const seqAtStart = hiddenMutationSeq;
    try {
        const res = await fetchImpl(`${COLLECTIONS_API_BASE}?action=get&nocache=1&_t=${Date.now()}`);
        if (!res || !res.ok) return hiddenProjects.slice();
        const data = await res.json();
        if (seqAtStart !== hiddenMutationSeq) {
            return hiddenProjects.slice();
        }
        const serverHidden = Array.isArray(data?.hiddenProjects)
            ? data.hiddenProjects
            : Array.isArray(data?.collections?.hiddenProjects)
              ? data.collections.hiddenProjects
              : null;

        if (data?.success && Array.isArray(serverHidden)) {
            if (data.exists === false && hiddenProjects.length > 0 && serverHidden.length === 0) {
                const payloadB64 = encodePayloadB64Url({ hiddenProjects });
                fetchImpl(
                    `${COLLECTIONS_API_BASE}?action=save&nocache=1&payload_b64=${encodeURIComponent(payloadB64)}&_t=${Date.now()}`
                ).catch(() => {});
                return hiddenProjects.slice();
            }
            setHiddenProjectsState(serverHidden, { persistLocal: true });
            lastRenderedListSignature = '';
            if (isDropdownOpen && doc) {
                renderDropdownContent(doc);
            }
            if (doc) {
                syncSidebarFilterState(doc);
            }
        }
    } catch (_err) {}
    return hiddenProjects.slice();
}

export function toggleHiddenProject(
    projectName,
    explicitHidden = null,
    {
        doc = typeof document !== 'undefined' ? document : null,
        fetchImpl = globalThis.fetch,
    } = {}
) {
    const proj = normalizeProjectKey(projectName);
    if (!proj) return Promise.resolve(null);

    const seq = ++hiddenMutationSeq;
    const currentlyHidden = hiddenProjectsSet.has(proj);
    const targetHidden = typeof explicitHidden === 'boolean' ? explicitHidden : !currentlyHidden;

    const nextList = targetHidden
        ? currentlyHidden
            ? hiddenProjects.slice()
            : [...hiddenProjects, proj]
        : hiddenProjects.filter((p) => p !== proj);

    setHiddenProjectsState(nextList, { persistLocal: true });
    if (!targetHidden) {
        expandedHiddenProjects.delete(proj);
        measuredExpandedBlockHeights.delete(proj);
    }

    lastRenderedListSignature = '';
    if (isDropdownOpen && doc) {
        renderDropdownContent(doc);
    }
    if (doc) {
        syncSidebarFilterState(doc);
    }

    const resultPayload = {
        project: proj,
        hidden: targetHidden,
        hiddenProjects: hiddenProjects.slice(),
    };

    if (typeof fetchImpl !== 'function') {
        return Promise.resolve(resultPayload);
    }

    const payloadB64 = encodePayloadB64Url({ project: proj, hidden: targetHidden });
    const url = `${COLLECTIONS_API_BASE}?action=toggle_hidden_project&nocache=1&payload_b64=${encodeURIComponent(payloadB64)}&_t=${Date.now()}`;

    return Promise.resolve(fetchImpl(url))
        .then((res) => (res && typeof res.json === 'function' ? res.json() : null))
        .then((data) => {
            if (seq === hiddenMutationSeq && data?.success && Array.isArray(data.hiddenProjects)) {
                setHiddenProjectsState(data.hiddenProjects, { persistLocal: true });
                lastRenderedListSignature = '';
                if (isDropdownOpen && doc) {
                    renderDropdownContent(doc);
                }
                if (doc) {
                    syncSidebarFilterState(doc);
                }
            }
            return {
                ...resultPayload,
                hiddenProjects: hiddenProjects.slice(),
                synced: Boolean(data?.success),
            };
        })
        .catch(() => resultPayload);
}

function renderDropdownContent(doc = typeof document !== 'undefined' ? document : null) {
    const dropdown = ensureDropdownElement(doc);
    if (!dropdown) return;

    const collectedIds = getEffectiveCollectedIds();
    const pinnedIds = getPinnedConversationIds(doc);
    let activeProject = null;
    try {
        activeProject = extractActiveProjectName() || null;
    } catch (_err) {}

    const mergedConvos = getMergedConversations({ doc, collectedIds, pinnedIds });
    const dataSource =
        mergedConvos.length > 0
            ? { groups: [], items: mergedConvos }
            : { groups: cachedGroups, items: cachedItems };

    const { totalActiveCount, activeProjectOption, projectOptions } = buildProjectOptions(dataSource, {
        collectedIds,
        pinnedIds,
        activeProject,
        selectedProject,
        hiddenProjectsSet,
    });

    const renderProjectOptionRow = (opt, { labelPrefix = '' } = {}) => {
        const color = getCachedProjectColor(opt.project) || DEFAULT_DOT_COLOR;
        const hiddenTitle = opt.isHidden ? '取消隐藏项目' : '在侧边栏中隐藏此项目';
        warmProjectColor(opt.project, (proj, resolvedColor) => applyResolvedColorToDom(proj, resolvedColor, doc));
        return `
            <div role="menuitem" tabindex="0" class="leviosa-spd-option ${opt.isSelected ? 'is-selected' : ''} ${opt.isHidden ? 'is-hidden' : ''}" data-leviosa-project-value="${escapeHtml(opt.project)}">
                <span class="leviosa-spd-left">
                    <span class="leviosa-spd-dot" data-leviosa-project-dot="${escapeHtml(opt.project)}" style="background-color: ${escapeHtml(color)};"></span>
                    <span class="leviosa-spd-name">${labelPrefix}${escapeHtml(opt.project)}</span>
                    ${opt.isHidden ? '<span class="leviosa-spd-hidden-tag">已隐藏</span>' : ''}
                </span>
                <span class="leviosa-spd-right">
                    <span class="leviosa-spd-count">${opt.count}</span>
                    <button type="button" class="leviosa-spd-hide-btn ${opt.isHidden ? 'is-hidden' : ''}" data-leviosa-toggle-hidden="${escapeHtml(opt.project)}" title="${hiddenTitle}" aria-label="${hiddenTitle}">
                        ${buildEyeSvg(opt.isHidden)}
                    </button>
                </span>
            </div>
        `;
    };

    const rowsHtml = [];
    rowsHtml.push(`
        <button type="button" class="leviosa-spd-option ${selectedProject === null ? 'is-selected' : ''}" data-leviosa-project-value="__ALL__">
            <span class="leviosa-spd-left">
                <span class="leviosa-spd-dot" style="background-color: rgba(255, 255, 255, 0.55);"></span>
                <span class="leviosa-spd-name">全部项目</span>
            </span>
            <span class="leviosa-spd-right">
                <span class="leviosa-spd-count">${totalActiveCount}</span>
            </span>
        </button>
    `);

    if (activeProjectOption) {
        rowsHtml.push(renderProjectOptionRow(activeProjectOption, { labelPrefix: '当前项目: ' }));
    }

    rowsHtml.push('<div class="leviosa-spd-divider"></div>');

    if (isLoadingConversations && projectOptions.length === 0) {
        rowsHtml.push('<div class="leviosa-spd-empty">正在加载活跃项目列表...</div>');
    } else if (lastFetchError && projectOptions.length === 0) {
        rowsHtml.push(`<div class="leviosa-spd-empty">加载失败: ${escapeHtml(lastFetchError)}</div>`);
    } else if (projectOptions.length === 0) {
        rowsHtml.push('<div class="leviosa-spd-empty">暂无可筛选的活跃项目</div>');
    } else {
        for (const opt of projectOptions) {
            rowsHtml.push(renderProjectOptionRow(opt));
        }
    }

    dropdown.innerHTML = `
        <div class="leviosa-spd-header">
            <span>按项目筛选对话</span>
            <span>${projectOptions.length} 个项目</span>
        </div>
        <div class="leviosa-spd-scroll">
            ${rowsHtml.join('')}
        </div>
    `;

    const toggleHiddenBtns = dropdown.querySelectorAll('[data-leviosa-toggle-hidden]');
    for (const hideBtn of toggleHiddenBtns) {
        hideBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const proj = hideBtn.getAttribute('data-leviosa-toggle-hidden');
            if (proj) {
                toggleHiddenProject(proj, null, { doc });
            }
        });
    }

    const optionButtons = dropdown.querySelectorAll('[data-leviosa-project-value]');
    for (const optBtn of optionButtons) {
        optBtn.addEventListener('click', (e) => {
            if (
                e.target &&
                typeof e.target.closest === 'function' &&
                e.target.closest('[data-leviosa-toggle-hidden]')
            ) {
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            const val = optBtn.getAttribute('data-leviosa-project-value');
            closeDropdown(doc);
            if (val === '__ALL__') {
                setSelectedProject(null, doc);
            } else {
                setSelectedProject(val, doc);
            }
        });
    }
}

async function fetchActiveConversations({ force = false, fetchImpl = globalThis.fetch } = {}) {
    if (typeof fetchImpl !== 'function') return null;
    const now = Date.now();
    if (
        !force &&
        lastFetchedAt > 0 &&
        now - lastFetchedAt < CACHE_TTL_MS &&
        (cachedGroups.length > 0 || cachedItems.length > 0)
    ) {
        return { groups: cachedGroups, items: cachedItems };
    }

    const seq = ++fetchSeq;
    isLoadingConversations = true;
    lastFetchError = '';
    if (isDropdownOpen) {
        renderDropdownContent();
    }

    try {
        const res = await fetchImpl(`${HISTORY_API_URL}&_t=${now}`);
        if (!res || !res.ok) {
            throw new Error(`HTTP ${res ? res.status : 'Error'}`);
        }
        const data = await res.json();
        if (seq !== fetchSeq) return null;
        if (!data || !data.success) {
            throw new Error(data?.error || '获取对话列表失败');
        }

        cachedGroups = Array.isArray(data.groups) ? data.groups : [];
        cachedItems = Array.isArray(data.items) ? data.items : [];
        lastFetchedAt = Date.now();
        isLoadingConversations = false;
        lastFetchError = '';

        if (isDropdownOpen) {
            renderDropdownContent();
        }
        if (selectedProject !== null || hiddenProjectsSet.size > 0) {
            lastRenderedListSignature = '';
            syncSidebarFilterState();
        }
        return data;
    } catch (err) {
        if (seq === fetchSeq) {
            isLoadingConversations = false;
            lastFetchError = err?.message || String(err);
            if (isDropdownOpen) {
                renderDropdownContent();
            }
        }
        return null;
    }
}

export function closeDropdown(doc = typeof document !== 'undefined' ? document : null) {
    isDropdownOpen = false;
    if (!doc) return;
    const dropdown = doc.getElementById(DROPDOWN_ID);
    if (dropdown && dropdown.style.display !== 'none') {
        dropdown.style.display = 'none';
    }
    const btn = doc.getElementById(TRIGGER_BTN_ID);
    if (btn && btn.hasAttribute?.('data-leviosa-dropdown-open')) {
        btn.removeAttribute('data-leviosa-dropdown-open');
    }
}

export function toggleDropdown(anchorBtn, doc = typeof document !== 'undefined' ? document : null) {
    if (isDropdownOpen) {
        closeDropdown(doc);
        return;
    }
    const dropdown = ensureDropdownElement(doc);
    if (!dropdown) return;

    isDropdownOpen = true;
    renderDropdownContent(doc);
    dropdown.style.display = 'flex';
    const btn = anchorBtn || doc.getElementById(TRIGGER_BTN_ID);
    if (btn) {
        btn.setAttribute('data-leviosa-dropdown-open', 'true');
        positionDropdown(dropdown, btn);
    }

    fetchActiveConversations({ force: true }).catch(() => {});
}

export function handleCollectConversation(convo) {
    if (!convo || !convo.id) return null;
    const payload = {
        id: convo.id,
        title: convo.title || '',
        project: convo.project || '',
    };
    if (typeof window !== 'undefined' && typeof window.leviosaCollectionPanelApi?.collectConversation === 'function') {
        return window.leviosaCollectionPanelApi.collectConversation(payload);
    }
    return collectConversation(payload);
}

export function handleUncollectConversation(convo) {
    if (!convo || (!convo.id && !convo.uuid)) return null;
    const normId = normalizeConvoId(convo.id || convo.uuid);
    if (!normId) return null;
    if (typeof window !== 'undefined' && typeof window.leviosaCollectionPanelApi?.uncollectConversation === 'function') {
        return window.leviosaCollectionPanelApi.uncollectConversation(normId);
    }
    return uncollectConversation(normId);
}

export async function handleArchiveConversation(
    convo,
    { fetchImpl = globalThis.fetch, doc = typeof document !== 'undefined' ? document : null } = {}
) {
    if (!convo || (!convo.id && !convo.uuid) || typeof fetchImpl !== 'function') return null;
    const normId = normalizeConvoId(convo.id || convo.uuid);
    if (!normId) return null;

    const params = new URLSearchParams({
        action: 'archive',
        uuid: normId,
        title: convo.title || '',
        project: convo.project || '',
    });

    try {
        const res = await fetchImpl(`${HISTORY_API_BASE}?${params.toString()}`);
        const data = res && typeof res.json === 'function' ? await res.json() : null;
        if (data && data.success) {
            sessionArchivedIds.add(normId);
            cachedItems = cachedItems.filter((item) => normalizeConvoId(item?.id || item?.uuid) !== normId);
            if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
                window.dispatchEvent(
                    new CustomEvent('leviosa:collection-changed', {
                        detail: {
                            removedUuid: normId,
                            reason: 'archive',
                            source: 'sidebar_project_filter',
                        },
                    })
                );
            }
            // Best-effort native Redux sync: trigger React's native archive button if currently mounted
            if (doc && typeof doc.querySelectorAll === 'function') {
                try {
                    const nativeRows = doc.querySelectorAll('[data-testid="conversation-row-sidebar"]') || [];
                    for (const nativeRow of nativeRows) {
                        if (!nativeRow) continue;
                        if (
                            typeof nativeRow.closest === 'function' &&
                            nativeRow.closest(`#${FILTERED_LIST_ID}, #${HIDDEN_PROJ_LAYER_ID}, #${EMBEDDED_LIST_ID}`)
                        ) {
                            continue;
                        }
                        let rowId = normalizeConvoId(nativeRow.getAttribute?.('data-cascade-id') || '');
                        if (!rowId) {
                            try {
                                rowId = normalizeConvoId(extractCascadeIdFromRow(nativeRow) || '');
                            } catch (_idErr) {}
                        }
                        if (rowId !== normId) continue;
                        const nativeArchiveBtn = nativeRow.querySelector?.('[data-testid="conversation-archive-button"]');
                        if (nativeArchiveBtn && typeof nativeArchiveBtn.click === 'function') {
                            nativeArchiveBtn.click();
                        }
                        break;
                    }
                } catch (_syncErr) {}
            }
        }
        return data;
    } catch (_err) {
        return null;
    }
}

export async function handleDeleteConversation(
    convo,
    { fetchImpl = globalThis.fetch, confirmFn, alertFn } = {}
) {
    if (!convo || (!convo.id && !convo.uuid)) return null;
    const normId = normalizeConvoId(convo.id || convo.uuid);
    if (!normId) return null;

    const resolvedConfirm =
        typeof confirmFn === 'function'
            ? confirmFn
            : typeof window !== 'undefined' && typeof window.confirm === 'function'
              ? window.confirm.bind(window)
              : typeof globalThis.confirm === 'function'
                ? globalThis.confirm.bind(globalThis)
                : () => false;

    const displayLabel = convo.title || normId;
    const confirmed = Boolean(
        resolvedConfirm(
            `确定要彻底删除对话 "${displayLabel}" 吗？\n（删除前系统将自动创建安全深层备份并从历史与侧边栏移除）`
        )
    );
    if (!confirmed) {
        return { cancelled: true };
    }

    if (typeof fetchImpl !== 'function') return null;

    const params = new URLSearchParams({
        action: 'delete',
        uuid: normId,
        title: convo.title || '',
        project: convo.project || '',
    });

    const showAlert = (msg) => {
        const resolvedAlert =
            typeof alertFn === 'function'
                ? alertFn
                : typeof window !== 'undefined' && typeof window.alert === 'function'
                  ? window.alert.bind(window)
                  : typeof globalThis.alert === 'function'
                    ? globalThis.alert.bind(globalThis)
                    : null;
        if (resolvedAlert) {
            try {
                resolvedAlert(msg);
            } catch (_alertErr) {}
        }
    };

    try {
        const res = await fetchImpl(`${HISTORY_API_BASE}?${params.toString()}`);
        const data = res && typeof res.json === 'function' ? await res.json() : null;
        if (data && data.success) {
            sessionArchivedIds.add(normId);
            cachedItems = cachedItems.filter((item) => normalizeConvoId(item?.id || item?.uuid) !== normId);
            if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
                window.dispatchEvent(
                    new CustomEvent('leviosa:collection-changed', {
                        detail: {
                            removedUuid: normId,
                            reason: 'delete',
                            source: 'sidebar_project_filter',
                        },
                    })
                );
            }
        } else {
            showAlert(`操作失败: ${data?.error || '未知错误'}`);
        }
        return data;
    } catch (err) {
        showAlert(`操作失败: ${err?.message || '未知错误'}`);
        return null;
    }
}

function addElementClass(el, cls) {
    if (!el || !cls) return;
    if (el.classList && typeof el.classList.add === 'function') {
        el.classList.add(cls);
        return;
    }
    const parts = String(el.className || '').split(/\s+/).filter(Boolean);
    if (!parts.includes(cls)) {
        parts.push(cls);
        el.className = parts.join(' ');
    }
}

function removeElementClass(el, cls) {
    if (!el || !cls) return;
    if (el.classList && typeof el.classList.remove === 'function') {
        el.classList.remove(cls);
        return;
    }
    const parts = String(el.className || '').split(/\s+/).filter((c) => c && c !== cls);
    el.className = parts.join(' ');
}

function ensureRowActionMenuElement(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || typeof doc.createElement !== 'function') return null;
    let menuEl = doc.getElementById(ROW_MENU_ID);
    if (!menuEl) {
        menuEl = doc.createElement('div');
        menuEl.id = ROW_MENU_ID;
        menuEl.setAttribute('role', 'menu');
        menuEl.setAttribute('aria-label', '对话操作菜单');
        (doc.body || doc.documentElement).appendChild(menuEl);
    } else if (doc.body && menuEl.parentElement !== doc.body) {
        doc.body.appendChild(menuEl);
    }
    return menuEl;
}

function positionRowActionMenu(menuEl, anchorBtn) {
    if (!menuEl || !anchorBtn || typeof anchorBtn.getBoundingClientRect !== 'function') return;
    const rect = anchorBtn.getBoundingClientRect();
    const menuRect = typeof menuEl.getBoundingClientRect === 'function' ? menuEl.getBoundingClientRect() : null;
    const vw = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? window.innerHeight : 800;
    const menuWidth = (menuRect && menuRect.width > 0 ? menuRect.width : 0) || Number(menuEl.offsetWidth) || 86;
    const menuHeight = (menuRect && menuRect.height > 0 ? menuRect.height : 0) || Number(menuEl.offsetHeight) || 32;

    const anchorRight = Number.isFinite(rect.right) ? rect.right : (Number(rect.left) || 0) + 20;
    const preferredLeft = Math.round(anchorRight - menuWidth);
    const left = Math.max(8, Math.min(preferredLeft, vw - menuWidth - 8));

    const belowTop = Math.round((Number(rect.bottom) || 0) + 4);
    const aboveTop = Math.round((Number(rect.top) || 0) - menuHeight - 4);
    let top = belowTop;
    if (belowTop + menuHeight > vh - 8 && aboveTop >= 8) {
        top = aboveTop;
    } else {
        top = Math.max(8, Math.min(belowTop, vh - menuHeight - 8));
    }

    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
}

function ensureRowActionMenuListeners(doc) {
    if (!doc || typeof doc.addEventListener !== 'function') return;
    if (boundMenuDocs.has(doc)) return;
    boundMenuDocs.add(doc);

    doc.addEventListener('keydown', (e) => {
        if (e && e.key === 'Escape' && activeRowMenuEl) {
            closeRowActionMenu(doc);
        }
    });

    doc.addEventListener(
        'click',
        (e) => {
            if (!activeRowMenuEl) return;
            const target = e && e.target;
            if (!target || typeof target.closest !== 'function') {
                closeRowActionMenu(doc);
                return;
            }
            if (!target.closest(`#${ROW_MENU_ID}`) && !target.closest('[data-leviosa-spf-kebab="true"]')) {
                closeRowActionMenu(doc);
            }
        },
        true
    );
}

function closeRowActionMenuIfDetached(doc) {
    if (!activeRowMenuEl || !activeRowMenuAnchorBtn) return;
    const isDisconnected =
        activeRowMenuAnchorBtn.isConnected === false ||
        activeRowMenuAnchorBtn.parentElement === null;
    if (isDisconnected) {
        closeRowActionMenu(doc);
    }
}

export function closeRowActionMenu(doc = typeof document !== 'undefined' ? document : null) {
    if (activeRowMenuAnchorBtn) {
        try {
            activeRowMenuAnchorBtn.setAttribute?.('aria-expanded', 'false');
        } catch (_err) {}
    }
    if (activeRowMenuRowEl) {
        try {
            removeElementClass(activeRowMenuRowEl, 'is-menu-open');
            activeRowMenuRowEl.removeAttribute?.('data-leviosa-menu-open');
        } catch (_err) {}
    }
    const menuEl =
        activeRowMenuEl ||
        (doc && typeof doc.getElementById === 'function' ? doc.getElementById(ROW_MENU_ID) : null);
    if (menuEl && menuEl.style) {
        menuEl.style.display = 'none';
    }
    if (doc && typeof doc.querySelectorAll === 'function') {
        try {
            const openRows = doc.querySelectorAll('[data-leviosa-menu-open="true"]') || [];
            for (const row of openRows) {
                removeElementClass(row, 'is-menu-open');
                row.removeAttribute?.('data-leviosa-menu-open');
                const btn = row.querySelector?.('[data-leviosa-spf-kebab="true"]');
                btn?.setAttribute?.('aria-expanded', 'false');
            }
        } catch (_err) {}
    }
    activeRowMenuConvoId = null;
    activeRowMenuAnchorBtn = null;
    activeRowMenuRowEl = null;
    activeRowMenuEl = null;
}

export function openRowActionMenu(
    doc = typeof document !== 'undefined' ? document : null,
    anchorBtn,
    convo,
    options = {}
) {
    if (!doc || !anchorBtn || !convo || (!convo.id && !convo.uuid)) return null;
    const normId = normalizeConvoId(convo.id || convo.uuid);
    if (!normId) return null;

    if (
        activeRowMenuEl &&
        activeRowMenuEl.style?.display !== 'none' &&
        activeRowMenuAnchorBtn === anchorBtn
    ) {
        closeRowActionMenu(doc);
        return null;
    }

    closeRowActionMenu(doc);
    ensureRowActionMenuListeners(doc);

    const menuEl = ensureRowActionMenuElement(doc);
    if (!menuEl) return null;

    const rowEl =
        options.rowEl ||
        (typeof anchorBtn.closest === 'function'
            ? anchorBtn.closest('.leviosa-sfl-row, .leviosa-emb-native-row')
            : null);

    const collectedSet = options.collectedIds instanceof Set ? options.collectedIds : getEffectiveCollectedIds();
    const isCollected = collectedSet.has(normId);
    const collectLabel = isCollected ? '取消收藏' : '收藏对话';

    menuEl.innerHTML = `
        <button type="button" role="menuitem" class="leviosa-spf-menu-item${isCollected ? ' is-collected' : ''}" data-leviosa-spf-menu-action="collect" title="${collectLabel}" aria-label="${collectLabel}">
            <span class="leviosa-spf-menu-icon">${buildBookmarkSvg()}</span>
        </button>
        <button type="button" role="menuitem" class="leviosa-spf-menu-item" data-leviosa-spf-menu-action="archive" title="归档对话" aria-label="归档对话">
            <span class="leviosa-spf-menu-icon">${buildArchiveSvg()}</span>
        </button>
        <button type="button" role="menuitem" class="leviosa-spf-menu-item leviosa-spf-menu-danger" data-leviosa-spf-menu-action="delete" title="删除对话" aria-label="删除对话">
            <span class="leviosa-spf-menu-icon">${buildTrashSvg()}</span>
        </button>
    `;

    const invokeAfterMutation = () => {
        if (typeof options.onAfterMutation === 'function') {
            options.onAfterMutation();
        }
    };

    const collectItemBtn = menuEl.querySelector('[data-leviosa-spf-menu-action="collect"]');
    if (collectItemBtn) {
        collectItemBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeRowActionMenu(doc);
            const fn = isCollected
                ? options.onUncollectConversation || handleUncollectConversation
                : options.onCollectConversation || handleCollectConversation;
            const res = fn(convo);
            if (res && typeof res.then === 'function') {
                res.catch(() => {}).finally(invokeAfterMutation);
            } else {
                invokeAfterMutation();
            }
        });
    }

    const archiveItemBtn = menuEl.querySelector('[data-leviosa-spf-menu-action="archive"]');
    if (archiveItemBtn) {
        archiveItemBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeRowActionMenu(doc);
            const customHandler = options.onArchiveConversation;
            const promise =
                typeof customHandler === 'function' && customHandler !== handleArchiveConversation
                    ? customHandler(convo)
                    : handleArchiveConversation(convo, { doc });
            Promise.resolve(promise).catch(() => {}).finally(invokeAfterMutation);
        });
    }

    const deleteItemBtn = menuEl.querySelector('[data-leviosa-spf-menu-action="delete"]');
    if (deleteItemBtn) {
        deleteItemBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeRowActionMenu(doc);
            const customHandler = options.onDeleteConversation;
            const promise =
                typeof customHandler === 'function' && customHandler !== handleDeleteConversation
                    ? customHandler(convo)
                    : handleDeleteConversation(convo);
            Promise.resolve(promise)
                .then((res) => {
                    if (res && res.cancelled) return;
                    invokeAfterMutation();
                })
                .catch(() => {});
        });
    }

    if (menuEl.style) {
        menuEl.style.position = 'fixed';
        menuEl.style.zIndex = '100000';
        menuEl.style.display = 'flex';
    }
    positionRowActionMenu(menuEl, anchorBtn);

    anchorBtn.setAttribute?.('aria-expanded', 'true');
    if (rowEl) {
        addElementClass(rowEl, 'is-menu-open');
        rowEl.setAttribute?.('data-leviosa-menu-open', 'true');
    }

    activeRowMenuConvoId = normId;
    activeRowMenuAnchorBtn = anchorBtn;
    activeRowMenuRowEl = rowEl;
    activeRowMenuEl = menuEl;

    return menuEl;
}

function computeTopOffset(headerOuter, listContainer) {
    if (!headerOuter || !listContainer) return 0;
    const headerRect =
        typeof headerOuter.getBoundingClientRect === 'function' ? headerOuter.getBoundingClientRect() : null;
    const listRect =
        typeof listContainer.getBoundingClientRect === 'function' ? listContainer.getBoundingClientRect() : null;
    if (headerRect && listRect && (headerRect.height > 0 || headerRect.bottom > 0)) {
        return Math.max(0, Math.round(headerRect.bottom - listRect.top));
    }
    return headerOuter.offsetHeight || 0;
}

function measureListTopOffset(headerOuter, listContainer, listEl) {
    let topOffset = computeTopOffset(headerOuter, listContainer);
    const headerRect =
        typeof headerOuter.getBoundingClientRect === 'function' ? headerOuter.getBoundingClientRect() : null;
    const listElRect = typeof listEl.getBoundingClientRect === 'function' ? listEl.getBoundingClientRect() : null;
    if (
        headerRect &&
        listElRect &&
        (headerRect.height > 0 || headerRect.bottom > 0) &&
        (listElRect.top !== 0 || listElRect.height > 0)
    ) {
        topOffset = Math.max(0, Math.round(headerRect.bottom - listElRect.top));
    }
    return topOffset;
}

function applyHiddenWrappersAroundList(listContainer, headerOuter, activeListIds) {
    if (listContainer.getAttribute(DATA_ACTIVE_LIST_ATTR) !== 'true') {
        listContainer.setAttribute(DATA_ACTIVE_LIST_ATTR, 'true');
    }

    const children = Array.from(listContainer.children || []);
    const convIdx = children.indexOf(headerOuter);

    for (let idx = 0; idx < children.length; idx++) {
        const child = children[idx];
        if (!child || activeListIds.has(child.id)) continue;

        if (!isAfterConversationsHeader(child, headerOuter, idx, convIdx)) {
            if (child.hasAttribute?.(DATA_HIDDEN_WRAPPER_ATTR)) {
                child.removeAttribute(DATA_HIDDEN_WRAPPER_ATTR);
            }
            continue;
        }

        if (isPinnedChildElement(child)) {
            if (child.hasAttribute?.(DATA_HIDDEN_WRAPPER_ATTR)) {
                child.removeAttribute(DATA_HIDDEN_WRAPPER_ATTR);
            }
            continue;
        }

        if (child.getAttribute?.(DATA_HIDDEN_WRAPPER_ATTR) !== 'true') {
            child.setAttribute(DATA_HIDDEN_WRAPPER_ATTR, 'true');
        }
    }
}

function clearFilteredListArtifacts(doc, ctx) {
    if (ctx && ctx.listContainer && ctx.listContainer.hasAttribute?.(DATA_ACTIVE_LIST_ATTR)) {
        ctx.listContainer.removeAttribute(DATA_ACTIVE_LIST_ATTR);
    }
    const activeLists = doc.querySelectorAll?.(`[${DATA_ACTIVE_LIST_ATTR}]`) || [];
    for (const el of activeLists) {
        el.removeAttribute(DATA_ACTIVE_LIST_ATTR);
    }
    const hiddenWrappers = doc.querySelectorAll?.(`[${DATA_HIDDEN_WRAPPER_ATTR}]`) || [];
    for (const wrapper of hiddenWrappers) {
        wrapper.removeAttribute(DATA_HIDDEN_WRAPPER_ATTR);
    }
    const existingFiltered = doc.getElementById(FILTERED_LIST_ID);
    if (existingFiltered) {
        existingFiltered.remove();
    }
    const existingEmbedded = doc.getElementById(EMBEDDED_LIST_ID);
    if (existingEmbedded) {
        existingEmbedded.remove();
    }
    closeRowActionMenuIfDetached(doc);
}

function clearEmbeddedReflowArtifacts(doc, ctx) {
    const layer = doc.getElementById(HIDDEN_PROJ_LAYER_ID);
    if (layer) {
        layer.remove();
    }
    closeRowActionMenuIfDetached(doc);
    const hiddenProjWrappers = doc.querySelectorAll?.(`[${DATA_HIDDEN_PROJ_WRAPPER_ATTR}]`) || [];
    for (const wrapper of hiddenProjWrappers) {
        wrapper.removeAttribute(DATA_HIDDEN_PROJ_WRAPPER_ATTR);
    }
    if (ctx && ctx.listContainer) {
        if (ctx.listContainer.hasAttribute?.(DATA_EMBEDDED_REFLOW_ATTR)) {
            ctx.listContainer.removeAttribute(DATA_EMBEDDED_REFLOW_ATTR);
        }
        if (ctx.listContainer.style?.getPropertyValue?.(CSS_VAR_REFLOW_HEIGHT)) {
            ctx.listContainer.style.removeProperty(CSS_VAR_REFLOW_HEIGHT);
        }
    }
    const reflowContainers = doc.querySelectorAll?.(`[${DATA_EMBEDDED_REFLOW_ATTR}]`) || [];
    for (const el of reflowContainers) {
        if (el.hasAttribute?.(DATA_EMBEDDED_REFLOW_ATTR)) {
            el.removeAttribute(DATA_EMBEDDED_REFLOW_ATTR);
        }
        if (el.style?.getPropertyValue?.(CSS_VAR_REFLOW_HEIGHT)) {
            el.style.removeProperty(CSS_VAR_REFLOW_HEIGHT);
        }
    }
    const indexedNodes = doc.querySelectorAll?.('div[data-index]') || [];
    for (const node of indexedNodes) {
        if (node.style && node.style.translate) {
            node.style.translate = '';
        }
    }
}

function restoreNativeList(doc, ctx) {
    closeRowActionMenu(doc);
    clearFilteredListArtifacts(doc, ctx);
    clearEmbeddedReflowArtifacts(doc, ctx);
    lastRenderedListSignature = '';
}

function createConversationRowElement(
    doc,
    convo,
    {
        currentUrlUuid,
        collectedIds = null,
        onSelectConversation,
        onCollectConversation,
        onUncollectConversation,
        onArchiveConversation,
        onDeleteConversation,
        onAfterMutation,
    }
) {
    const isActive = Boolean(currentUrlUuid && convo.id === currentUrlUuid);
    const dotColor = getCachedProjectColor(convo.project) || DEFAULT_DOT_COLOR;

    const row = doc.createElement('div');
    row.className = `leviosa-sfl-row${isActive ? ' bg-sidebar-secondary text-foreground is-active' : ''}`;
    row.setAttribute('role', 'listitem');
    row.setAttribute('data-cascade-id', convo.id);
    if (isActive) {
        row.setAttribute('data-selected', 'true');
    }

    row.innerHTML = `
        <div class="leviosa-sfl-main">
            <span class="leviosa-sfl-dot" data-leviosa-project-dot="${escapeHtml(convo.project)}" style="background-color: ${escapeHtml(dotColor)};"></span>
            <span class="leviosa-sfl-title" title="${escapeHtml(convo.title)}">${escapeHtml(convo.title)}</span>
        </div>
        <div class="leviosa-sfl-right">
            ${convo.isRunning ? '<span class="leviosa-sfl-running" title="运行中"></span>' : ''}
            ${convo.relativeTime ? `<span class="leviosa-sfl-time">${escapeHtml(convo.relativeTime)}</span>` : ''}
            <button type="button" class="leviosa-sfl-action leviosa-sfl-kebab" data-leviosa-spf-kebab="true" title="更多操作" aria-label="更多操作" aria-haspopup="menu" aria-expanded="false">
                ${buildKebabSvg()}
            </button>
        </div>
    `;

    warmProjectColor(convo.project, (proj, color) => applyResolvedColorToDom(proj, color, doc));
    bindRowActionHandlers(row, doc, convo, {
        collectedIds,
        onSelectConversation,
        onCollectConversation,
        onUncollectConversation,
        onArchiveConversation,
        onDeleteConversation,
        onAfterMutation,
    });

    return row;
}

function createNativeStyledConversationRow(
    doc,
    convo,
    {
        currentUrlUuid,
        extraClass = '',
        collectedIds = null,
        onSelectConversation,
        onCollectConversation,
        onUncollectConversation,
        onArchiveConversation,
        onDeleteConversation,
        onAfterMutation,
    }
) {
    const isActive = Boolean(currentUrlUuid && convo.id === currentUrlUuid);
    const dotColor = getCachedProjectColor(convo.project) || DEFAULT_DOT_COLOR;

    const row = doc.createElement('div');
    const classes = [
        'leviosa-emb-native-row',
        'px-2',
        'py-1.5',
        'rounded-[7px]',
        'cursor-pointer',
    ];
    if (extraClass) classes.push(extraClass);
    if (isActive) classes.push('text-foreground', 'is-active');
    row.className = classes.join(' ');
    row.setAttribute('role', 'listitem');
    row.setAttribute('data-cascade-id', convo.id);
    if (isActive) {
        row.setAttribute('data-selected', 'true');
    }

    row.innerHTML = `
        <div class="leviosa-emb-line1">
            <span class="leviosa-emb-convo-title text-sm truncate" title="${escapeHtml(convo.title)}">${escapeHtml(convo.title)}</span>
            <span class="leviosa-emb-line1-right">
                ${convo.isRunning ? '<span class="leviosa-sfl-running" title="运行中"></span>' : ''}
                ${convo.relativeTime ? `<span class="leviosa-emb-time text-xs text-muted-foreground">${escapeHtml(convo.relativeTime)}</span>` : ''}
                <button type="button" class="leviosa-sfl-action leviosa-sfl-kebab" data-leviosa-spf-kebab="true" title="更多操作" aria-label="更多操作" aria-haspopup="menu" aria-expanded="false">
                    ${buildKebabSvg()}
                </button>
            </span>
        </div>
        <div class="leviosa-emb-line2 text-sm text-muted-foreground">
            <span class="leviosa-emb-dot" data-leviosa-project-dot="${escapeHtml(convo.project)}" style="background-color: ${escapeHtml(dotColor)};"></span>
            <span class="leviosa-emb-subtitle truncate">${escapeHtml(convo.project)}</span>
        </div>
    `;

    warmProjectColor(convo.project, (proj, color) => applyResolvedColorToDom(proj, color, doc));
    bindRowActionHandlers(row, doc, convo, {
        collectedIds,
        onSelectConversation,
        onCollectConversation,
        onUncollectConversation,
        onArchiveConversation,
        onDeleteConversation,
        onAfterMutation,
    });

    return row;
}

function bindRowActionHandlers(
    row,
    doc,
    convo,
    {
        collectedIds,
        onSelectConversation,
        onCollectConversation,
        onUncollectConversation,
        onArchiveConversation,
        onDeleteConversation,
        onAfterMutation,
    }
) {
    const kebabBtn = row.querySelector('[data-leviosa-spf-kebab="true"]');
    if (kebabBtn) {
        kebabBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openRowActionMenu(doc, kebabBtn, convo, {
                rowEl: row,
                collectedIds,
                onCollectConversation,
                onUncollectConversation,
                onArchiveConversation,
                onDeleteConversation,
                onAfterMutation,
            });
        });
    }

    row.addEventListener('click', (e) => {
        if (
            e.target &&
            typeof e.target.closest === 'function' &&
            e.target.closest('[data-leviosa-spf-kebab="true"]')
        ) {
            return;
        }
        closeRowActionMenu(doc);
        e.preventDefault();
        e.stopPropagation();
        if (typeof onSelectConversation === 'function') {
            onSelectConversation(convo.id);
        }
        setTimeout(() => {
            lastRenderedListSignature = '';
            syncSidebarFilterState(doc);
        }, 60);
    });
}

function applyNativeWrapperReflow(listContainer, headerOuter, layout) {
    const children = Array.from(listContainer.children || []);
    const convDomIdx = children.indexOf(headerOuter);
    const mountedIds = new Set();

    for (let idx = 0; idx < children.length; idx++) {
        const child = children[idx];
        if (
            !child ||
            child.id === HIDDEN_PROJ_LAYER_ID ||
            child.id === FILTERED_LIST_ID ||
            child.id === EMBEDDED_LIST_ID
        ) {
            continue;
        }

        if (!isAfterConversationsHeader(child, headerOuter, idx, convDomIdx) || isPinnedChildElement(child)) {
            if (child.hasAttribute?.(DATA_HIDDEN_PROJ_WRAPPER_ATTR)) {
                child.removeAttribute(DATA_HIDDEN_PROJ_WRAPPER_ATTR);
            }
            if (child.style && child.style.translate) {
                child.style.translate = '';
            }
            continue;
        }

        if (!child.hasAttribute?.('data-index') && !child.hasAttribute?.('data-sidebar-row-id')) {
            continue;
        }

        const uuid = extractWrapperUuid(child);
        if (!uuid) {
            if (child.hasAttribute?.(DATA_HIDDEN_PROJ_WRAPPER_ATTR)) {
                child.removeAttribute(DATA_HIDDEN_PROJ_WRAPPER_ATTR);
            }
            if (child.style && child.style.translate) {
                child.style.translate = '';
            }
            continue;
        }

        if (layout.hiddenWrapperIds.has(uuid) || sessionArchivedIds.has(uuid)) {
            if (child.getAttribute?.(DATA_HIDDEN_PROJ_WRAPPER_ATTR) !== 'true') {
                child.setAttribute(DATA_HIDDEN_PROJ_WRAPPER_ATTR, 'true');
            }
            if (child.style && child.style.translate) {
                child.style.translate = '';
            }
            continue;
        }

        if (child.hasAttribute?.(DATA_HIDDEN_PROJ_WRAPPER_ATTR)) {
            child.removeAttribute(DATA_HIDDEN_PROJ_WRAPPER_ATTR);
        }

        if (layout.collectedHiddenIds.has(uuid)) {
            if (child.style && child.style.translate) {
                child.style.translate = '';
            }
            continue;
        }

        mountedIds.add(uuid);
        const targetY = layout.targetYById.get(uuid);
        if (targetY !== undefined) {
            const domOrigY = parseTranslateY(child.style?.transform);
            const origY = domOrigY !== null ? domOrigY : layout.origYById.get(uuid);
            const deltaY = origY !== undefined ? Math.round(targetY - origY) : (layout.shiftById.get(uuid) || 0);
            const nextTranslate = deltaY !== 0 ? `0px ${deltaY}px` : '';
            if (child.style && child.style.translate !== nextTranslate) {
                child.style.translate = nextTranslate;
            }
        } else if (child.style && child.style.translate) {
            child.style.translate = '';
        }
    }

    return mountedIds;
}

function ensureScrollListenerBound(scrollContainer, doc) {
    if (!scrollContainer || typeof scrollContainer.addEventListener !== 'function') return;
    if (boundScrollContainers.has(scrollContainer)) return;
    boundScrollContainers.add(scrollContainer);

    const scheduleScrollSync = () => {
        if (scrollSyncRafId) return;
        const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
        scrollSyncRafId = raf(() => {
            scrollSyncRafId = null;
            if (selectedProject === null && hiddenProjectsSet.size > 0) {
                syncSidebarFilterState(doc);
            }
        });
    };

    scrollContainer.addEventListener(
        'scroll',
        () => {
            if (activeRowMenuEl) {
                closeRowActionMenu(doc);
            }
            scheduleScrollSync();
        },
        { passive: true }
    );
}

function extractDomFallbackConvo(wrapper, uuid) {
    const row = wrapper.querySelector?.('[data-testid="conversation-row-sidebar"]') || wrapper;
    const subtext = row.getAttribute?.('data-subtext') || '';
    const sub =
        row.querySelector?.('svg[data-project-glyph]')?.parentElement ||
        row.querySelector?.('.text-sm.text-muted-foreground, .text-xs.text-muted-foreground') ||
        null;
    const rawProject =
        (subtext && subtext.trim()) ||
        (sub && sub.textContent ? sub.textContent.trim() : '');
    const project = normalizeProjectKey(rawProject) || 'General';

    const titleEl =
        row.querySelector?.('.flex.items-center > span.truncate') ||
        row.querySelector?.('span.truncate');
    const title =
        titleEl && titleEl.textContent && titleEl.textContent.trim()
            ? titleEl.textContent.trim()
            : 'Untitled Conversation';

    return {
        id: uuid,
        title,
        project,
        lastModMs: 0,
        lastModTime: '',
        relativeTime: '',
        isRunning: false,
        archived: false,
        source: 'dom_reconcile',
    };
}

/**
 * BUGFIX (Task #125): Prevents vertical row overlap when `timelineConvos` omits mounted native
 * sidebar rows (e.g., when Redux is not ready yet and the API fallback lacks projects such as
 * remote/external workspaces, or during a 1-frame React/Redux race).
 * Method: Checks every non-pinned mounted wrapper after `headerOuter`. If any mounted UUID is
 * missing from `timelineConvos`:
 *   - When `!hasFullReduxTimeline && !isOverride` (incomplete API fallback), aborts embedded reflow
 *     so `syncSidebarFilterState` restores native layout instead of shifting rows on top of missing ones.
 *   - When `hasFullReduxTimeline || isOverride`, splices DOM-extracted entries into `timelineConvos`
 *     at their DOM rank order so `computeEmbeddedReflowLayout` accounts for 100% of mounted wrappers.
 * Caveat: `dom_reconcile` fallback rows use `lastModMs: 0` unless hydrated from Redux/API, so missing
 * rows from hidden projects collapse safely rather than causing `-49px * N` vertical overlap.
 */
function reconcileMountedDomTimeline(
    timelineConvos,
    listContainer,
    headerOuter,
    pinnedIds,
    { hasFullReduxTimeline = true, isOverride = false } = {}
) {
    const timelineIds = new Set(timelineConvos.map((c) => c.id));
    const children = Array.from(listContainer?.children || []);
    const convDomIdx = children.indexOf(headerOuter);

    const mountedEntries = [];
    let missingCount = 0;

    for (let idx = 0; idx < children.length; idx++) {
        const child = children[idx];
        if (
            !child ||
            child.id === HIDDEN_PROJ_LAYER_ID ||
            child.id === FILTERED_LIST_ID ||
            child.id === EMBEDDED_LIST_ID
        ) {
            continue;
        }
        if (!isAfterConversationsHeader(child, headerOuter, idx, convDomIdx) || isPinnedChildElement(child)) {
            continue;
        }
        if (!child.hasAttribute?.('data-index') && !child.hasAttribute?.('data-sidebar-row-id')) {
            continue;
        }
        const uuid = extractWrapperUuid(child);
        if (!uuid || pinnedIds.has(uuid) || sessionArchivedIds.has(uuid)) continue;

        const inTimeline = timelineIds.has(uuid);
        if (!inTimeline) missingCount++;
        mountedEntries.push({ child, uuid, inTimeline });
    }

    if (missingCount === 0) {
        return { convos: timelineConvos, abortForIncompleteTimeline: false };
    }

    if (!isOverride && !hasFullReduxTimeline) {
        return { convos: timelineConvos, abortForIncompleteTimeline: true };
    }

    const reconciled = timelineConvos.slice();
    const seenReconciled = new Set(timelineIds);

    for (let i = 0; i < mountedEntries.length; i++) {
        const entry = mountedEntries[i];
        if (seenReconciled.has(entry.uuid)) continue;

        const fallbackConvo = extractDomFallbackConvo(entry.child, entry.uuid);
        let insertIdx = -1;

        for (let prev = i - 1; prev >= 0; prev--) {
            const prevIdx = reconciled.findIndex((c) => c.id === mountedEntries[prev].uuid);
            if (prevIdx >= 0) {
                insertIdx = prevIdx + 1;
                break;
            }
        }

        if (insertIdx < 0) {
            for (let next = i + 1; next < mountedEntries.length; next++) {
                const nextIdx = reconciled.findIndex((c) => c.id === mountedEntries[next].uuid);
                if (nextIdx >= 0) {
                    insertIdx = nextIdx;
                    break;
                }
            }
        }

        if (insertIdx >= 0 && insertIdx <= reconciled.length) {
            reconciled.splice(insertIdx, 0, fallbackConvo);
        } else {
            reconciled.push(fallbackConvo);
        }
        seenReconciled.add(entry.uuid);
    }

    return { convos: reconciled, abortForIncompleteTimeline: false };
}

export function syncSidebarFilterState(
    doc = typeof document !== 'undefined' ? document : null,
    options = {}
) {
    if (!doc) return null;

    const {
        selectedProject: overrideProject = selectedProject,
        hiddenProjects: overrideHiddenProjects = null,
        expandedProjects: overrideExpandedProjects = null,
        conversations: overrideConversations = null,
        collectedIds: overrideCollectedIds = null,
        pinnedIds: overridePinnedIds = null,
        currentUrlUuid: overrideCurrentUuid = undefined,
        breakoutIds: overrideBreakoutIds = null,
        nowMs: overrideNowMs = undefined,
        toleranceMs: overrideToleranceMs = HIDDEN_BREAKOUT_TOLERANCE_MS,
        onSelectConversation = navigateToConversation,
        onCollectConversation = handleCollectConversation,
        onUncollectConversation = handleUncollectConversation,
        onArchiveConversation = handleArchiveConversation,
        onDeleteConversation = handleDeleteConversation,
        onClearFilter = () => setSelectedProject(null),
    } = options;

    ensureReduxSubscription(doc, () => scheduleSync(doc));

    const activeProj = overrideProject === undefined ? selectedProject : overrideProject;
    const effectiveHiddenSet = overrideHiddenProjects
        ? coerceProjectSet(overrideHiddenProjects)
        : hiddenProjectsSet;
    const effectiveExpandedSet = overrideExpandedProjects
        ? coerceProjectSet(overrideExpandedProjects)
        : expandedHiddenProjects;

    const ctx = findConversationsHeaderContext(doc);

    // Case 3: Native untouched list when neither single-project filter nor hidden projects active
    if ((activeProj === null || activeProj === undefined) && effectiveHiddenSet.size === 0) {
        restoreNativeList(doc, ctx);
        return { active: false, mode: 'native', count: 0 };
    }

    if (!ctx || !ctx.listContainer || !ctx.headerOuter) {
        return null;
    }

    const { headerOuter, listContainer } = ctx;
    const collectedIds = overrideCollectedIds ? normalizeIdSet(overrideCollectedIds) : getEffectiveCollectedIds();
    const pinnedIds = overridePinnedIds ? normalizeIdSet(overridePinnedIds) : getPinnedConversationIds(doc);
    const currentUrlUuid = overrideCurrentUuid !== undefined ? overrideCurrentUuid : getCurrentUrlUuid();

    // Case 1: Single-project filter mode
    if (activeProj !== null && activeProj !== undefined) {
        clearEmbeddedReflowArtifacts(doc, ctx);
        const existingEmbedded = doc.getElementById(EMBEDDED_LIST_ID);
        if (existingEmbedded) {
            existingEmbedded.remove();
        }

        const sourceConvos = Array.isArray(overrideConversations)
            ? overrideConversations
            : getMergedConversations({ doc, collectedIds, pinnedIds });

        const activeListIds = new Set([FILTERED_LIST_ID]);
        applyHiddenWrappersAroundList(listContainer, headerOuter, activeListIds);

        const filtered = filterProjectConversations(sourceConvos, {
            project: activeProj,
            collectedIds,
            pinnedIds,
        });

        let listEl = doc.getElementById(FILTERED_LIST_ID);
        if (!listEl) {
            listEl = doc.createElement('div');
            listEl.id = FILTERED_LIST_ID;
            listEl.setAttribute('role', 'list');
        }
        if (listEl.parentElement !== listContainer) {
            listContainer.appendChild(listEl);
        }
        ensureScrollListenerBound(findScrollContainer(listContainer), doc);

        const topOffset = measureListTopOffset(headerOuter, listContainer, listEl);
        const nextPaddingTop = `${topOffset}px`;
        if (listEl.style.position !== 'relative') {
            listEl.style.position = 'relative';
        }
        if (listEl.style.zIndex !== '5') {
            listEl.style.zIndex = '5';
        }
        if (listEl.style.paddingTop !== nextPaddingTop) {
            listEl.style.paddingTop = nextPaddingTop;
        }

        const signature = JSON.stringify({
            mode: 'filtered',
            project: activeProj,
            currentUrlUuid: currentUrlUuid || '',
            topOffset,
            loading: isLoadingConversations && sourceConvos.length === 0,
            items: filtered.map((c) => `${c.id}:${c.title}:${c.isRunning ? 1 : 0}:${c.relativeTime || ''}`),
        });

        if (listEl.dataset.leviosaListSig === signature) {
            return { active: true, mode: 'filtered', count: filtered.length, topOffset };
        }
        listEl.dataset.leviosaListSig = signature;
        lastRenderedListSignature = signature;

        listEl.innerHTML = '';
        closeRowActionMenuIfDetached(doc);

        if (isLoadingConversations && sourceConvos.length === 0) {
            const loadingEl = doc.createElement('div');
            loadingEl.className = 'leviosa-sfl-empty';
            loadingEl.textContent = '正在加载项目对话...';
            listEl.appendChild(loadingEl);
            return { active: true, mode: 'filtered', count: 0, topOffset };
        }

        if (filtered.length === 0) {
            const emptyEl = doc.createElement('div');
            emptyEl.className = 'leviosa-sfl-empty';
            emptyEl.innerHTML = `
                <span>该项目中暂无未收藏的活跃对话</span>
                <button type="button" class="leviosa-sfl-reset-btn">显示全部项目</button>
            `;
            const resetBtn = emptyEl.querySelector('.leviosa-sfl-reset-btn');
            if (resetBtn) {
                resetBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onClearFilter();
                });
            }
            listEl.appendChild(emptyEl);
            return { active: true, mode: 'filtered', count: 0, topOffset };
        }

        const rerenderFiltered = () => {
            lastRenderedListSignature = '';
            syncSidebarFilterState(doc, options);
            if (isDropdownOpen) {
                renderDropdownContent(doc);
            }
        };

        for (const convo of filtered) {
            const row = createConversationRowElement(doc, convo, {
                currentUrlUuid,
                collectedIds: overrideCollectedIds ? collectedIds : null,
                onSelectConversation,
                onCollectConversation,
                onUncollectConversation,
                onArchiveConversation,
                onDeleteConversation,
                onAfterMutation: rerenderFiltered,
            });
            listEl.appendChild(row);
        }

        return { active: true, mode: 'filtered', count: filtered.length, topOffset };
    }

    // Case 2: 100% Native-Row-Preserving Embedded Reflow (selectedProject === null && effectiveHiddenSet.size > 0)
    clearFilteredListArtifacts(doc, ctx);

    // Union DOM-tagged collected rows when overrideCollectedIds was not explicitly supplied
    const effectiveCollectedIds = new Set(collectedIds);
    if (!overrideCollectedIds) {
        const domCollectedRows =
            listContainer.querySelectorAll?.(
                '[data-testid="conversation-row-sidebar"][data-leviosa-collected="true"]:not([data-selected="true"]):not([data-leviosa-collection-active="true"]):not([data-leviosa-collection-running="true"])'
            ) || [];
        for (const row of domCollectedRows) {
            const wrapper = row.closest?.('div[data-index], [data-sidebar-row-id]');
            const rawId = wrapper ? extractWrapperUuid(wrapper) : normalizeConvoId(extractCascadeIdFromRow(row));
            if (rawId) effectiveCollectedIds.add(rawId);
        }
    }

    // Keep collected conversations inside the chronological timeline so rank/origY match React data-index 1:1
    const isOverrideConvos = Array.isArray(overrideConversations);
    const reduxRes = isOverrideConvos
        ? null
        : collectConversationsFromRedux(doc, { collectedIds: new Set(), extraPinnedIds: pinnedIds });
    const rawConvos = isOverrideConvos
        ? overrideConversations
        : getMergedConversations({
              doc,
              collectedIds: new Set(),
              pinnedIds,
              precollectedRedux: reduxRes,
          });
    const hasFullReduxTimeline =
        isOverrideConvos || Boolean(reduxRes && reduxRes.available && reduxRes.conversations.length > 0);

    let timelineConvos = filterProjectConversations(rawConvos, {
        project: null,
        collectedIds: new Set(),
        pinnedIds,
    });

    const reconciled = reconcileMountedDomTimeline(
        timelineConvos,
        listContainer,
        headerOuter,
        pinnedIds,
        {
            hasFullReduxTimeline,
            isOverride: isOverrideConvos,
        }
    );
    if (reconciled.abortForIncompleteTimeline) {
        restoreNativeList(doc, ctx);
        return {
            active: false,
            mode: 'native_waiting_redux',
            count: timelineConvos.length,
        };
    }
    timelineConvos = reconciled.convos;

    const { rowHeight, convBaseY, rowHeightsById, domOrigYById } = measureNativeLayoutMetrics(listContainer, headerOuter);

    // Drop stale measured heights for collapsed projects or changed child counts
    const blockHeightsInput = new Map();
    for (const [proj, entry] of measuredExpandedBlockHeights.entries()) {
        if (!effectiveExpandedSet.has(proj) || !effectiveHiddenSet.has(proj)) {
            measuredExpandedBlockHeights.delete(proj);
            continue;
        }
        blockHeightsInput.set(proj, entry.height);
    }

    const normalizedActiveUuid = currentUrlUuid ? normalizeConvoId(String(currentUrlUuid)) : '';
    if (!overrideBreakoutIds) {
        for (const convo of timelineConvos) {
            if (!convo || !convo.id) continue;
            if (effectiveCollectedIds.has(convo.id)) {
                if (convo.isRunning) {
                    sessionBreakoutIds.add(convo.id);
                }
                continue;
            }
            if (!effectiveHiddenSet.has(convo.project)) continue;
            if (convo.isRunning || (normalizedActiveUuid && convo.id === normalizedActiveUuid)) {
                sessionBreakoutIds.add(convo.id);
            }
        }
    }
    const effectiveBreakoutIds = overrideBreakoutIds
        ? normalizeIdSet(overrideBreakoutIds)
        : (() => {
              const merged = new Set(sessionBreakoutIds);
              if (typeof window !== 'undefined') {
                  try {
                      const extRunning = window.leviosaCollectionPanelApi?.getSessionRunningCollectedIds?.();
                      if (extRunning && typeof extRunning[Symbol.iterator] === 'function') {
                          for (const rawId of extRunning) {
                              const id = normalizeConvoId(rawId);
                              if (id) merged.add(id);
                          }
                      }
                  } catch (_err) {}
              }
              return merged;
          })();
    const effectiveNowMs = Number.isFinite(overrideNowMs) ? overrideNowMs : Date.now();

    let layout = computeEmbeddedReflowLayout(timelineConvos, {
        hiddenProjectsSet: effectiveHiddenSet,
        expandedProjectsSet: effectiveExpandedSet,
        collectedIds: effectiveCollectedIds,
        currentUrlUuid,
        rowHeight,
        convBaseY,
        rowHeightsById,
        domOrigYById,
        blockHeights: blockHeightsInput,
        breakoutIds: effectiveBreakoutIds,
        nowMs: effectiveNowMs,
        toleranceMs: overrideToleranceMs,
    });

    // Invalidate any cached block height whose conversation count changed or whose project fully broke out
    const activeBlockProjects = new Set(layout.blocks.map((b) => b.project));
    for (const proj of Array.from(measuredExpandedBlockHeights.keys())) {
        if (!activeBlockProjects.has(proj)) {
            measuredExpandedBlockHeights.delete(proj);
            blockHeightsInput.delete(proj);
        }
    }
    let invalidatedAnyHeight = false;
    for (const block of layout.blocks) {
        const cached = measuredExpandedBlockHeights.get(block.project);
        if (cached && cached.count !== block.count) {
            measuredExpandedBlockHeights.delete(block.project);
            blockHeightsInput.delete(block.project);
            invalidatedAnyHeight = true;
        }
    }
    if (invalidatedAnyHeight) {
        layout = computeEmbeddedReflowLayout(timelineConvos, {
            hiddenProjectsSet: effectiveHiddenSet,
            expandedProjectsSet: effectiveExpandedSet,
            collectedIds: effectiveCollectedIds,
            currentUrlUuid,
            rowHeight,
            convBaseY,
            rowHeightsById,
            domOrigYById,
            blockHeights: blockHeightsInput,
            breakoutIds: effectiveBreakoutIds,
            nowMs: effectiveNowMs,
            toleranceMs: overrideToleranceMs,
        });
    }

    let mountedIds = applyNativeWrapperReflow(listContainer, headerOuter, layout);

    let layerEl = doc.getElementById(HIDDEN_PROJ_LAYER_ID);
    if (!layerEl) {
        layerEl = doc.createElement('div');
        layerEl.id = HIDDEN_PROJ_LAYER_ID;
        layerEl.setAttribute('role', 'region');
        layerEl.setAttribute('aria-label', '隐藏项目嵌入层');
    }
    if (layerEl.parentElement !== listContainer || listContainer.lastElementChild !== layerEl) {
        listContainer.appendChild(layerEl);
    }

    let blocksHost = layerEl.querySelector?.('.leviosa-emb-blocks-host') || null;
    let fillersHost = layerEl.querySelector?.('.leviosa-emb-fillers-host') || null;
    if (!blocksHost || !fillersHost) {
        layerEl.innerHTML = '';
        blocksHost = doc.createElement('div');
        blocksHost.className = 'leviosa-emb-blocks-host';
        fillersHost = doc.createElement('div');
        fillersHost.className = 'leviosa-emb-fillers-host';
        layerEl.appendChild(blocksHost);
        layerEl.appendChild(fillersHost);
    }

    const rerenderEmbedded = ({ keepOverrideHidden = true } = {}) => {
        lastRenderedListSignature = '';
        const nextOpts = { ...options };
        delete nextOpts.expandedProjects;
        if (!keepOverrideHidden) {
            delete nextOpts.hiddenProjects;
        }
        syncSidebarFilterState(doc, nextOpts);
        if (isDropdownOpen) {
            renderDropdownContent(doc);
        }
    };

    const blocksSignature = JSON.stringify({
        currentUrlUuid: currentUrlUuid || '',
        rowHeight,
        convBaseY,
        hidden: Array.from(effectiveHiddenSet).sort(),
        expanded: Array.from(effectiveExpandedSet).sort(),
        blocks: layout.blocks.map((b) => ({
            p: b.project,
            y: b.slotY,
            h: b.height,
            e: b.isExpanded ? 1 : 0,
            c: b.conversations.map((c) => `${c.id}:${c.title}:${c.isRunning ? 1 : 0}:${c.relativeTime || ''}`),
        })),
    });

    if (blocksHost.dataset.leviosaBlocksSig !== blocksSignature) {
        blocksHost.dataset.leviosaBlocksSig = blocksSignature;
        blocksHost.innerHTML = '';
        closeRowActionMenuIfDetached(doc);

        for (const block of layout.blocks) {
            const proj = block.project;
            const dotColor = getCachedProjectColor(proj) || DEFAULT_DOT_COLOR;

            const blockEl = doc.createElement('div');
            blockEl.className = `leviosa-emb-project-block${block.isExpanded ? ' is-expanded' : ''}`;
            blockEl.setAttribute('data-leviosa-hidden-proj', proj);
            blockEl.style.transform = `translateY(${block.slotY}px)`;

            const summaryRow = doc.createElement('div');
            summaryRow.className =
                'leviosa-emb-summary-row px-2 py-1.5 rounded-[7px] cursor-pointer';
            summaryRow.setAttribute('role', 'button');
            summaryRow.setAttribute('tabindex', '0');
            summaryRow.setAttribute('aria-expanded', block.isExpanded ? 'true' : 'false');

            summaryRow.innerHTML = `
                <div class="leviosa-emb-line1">
                    <span class="leviosa-emb-project-name text-sm truncate font-medium" title="${escapeHtml(proj)}">${escapeHtml(proj)}</span>
                    <span class="leviosa-emb-line1-right">
                        <span class="leviosa-emb-chevron" aria-hidden="true">${block.isExpanded ? '▾' : '▸'}</span>
                        <button type="button" class="leviosa-emb-unhide-btn" data-leviosa-unhide-proj="${escapeHtml(proj)}" title="取消隐藏 ${escapeHtml(proj)}" aria-label="取消隐藏 ${escapeHtml(proj)}">
                            ${buildEyeSvg(false)}
                            <span>取消隐藏</span>
                        </button>
                    </span>
                </div>
                <div class="leviosa-emb-line2 text-sm text-muted-foreground">
                    <span class="leviosa-emb-dot" data-leviosa-project-dot="${escapeHtml(proj)}" style="background-color: ${escapeHtml(dotColor)};"></span>
                    <span class="leviosa-emb-subtitle truncate">${block.count} 条对话</span>
                </div>
            `;

            warmProjectColor(proj, (resolvedProj, resolvedColor) =>
                applyResolvedColorToDom(resolvedProj, resolvedColor, doc)
            );

            const unhideBtn = summaryRow.querySelector('[data-leviosa-unhide-proj]');
            if (unhideBtn) {
                unhideBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    toggleHiddenProject(proj, false, { doc });
                    if (overrideHiddenProjects) {
                        const nextHidden = Array.from(effectiveHiddenSet).filter((p) => p !== proj);
                        lastRenderedListSignature = '';
                        syncSidebarFilterState(doc, { ...options, hiddenProjects: nextHidden });
                    }
                });
            }

            summaryRow.addEventListener('click', (e) => {
                if (
                    e.target &&
                    typeof e.target.closest === 'function' &&
                    e.target.closest('[data-leviosa-unhide-proj]')
                ) {
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                if (expandedHiddenProjects.has(proj)) {
                    expandedHiddenProjects.delete(proj);
                    measuredExpandedBlockHeights.delete(proj);
                } else {
                    expandedHiddenProjects.add(proj);
                }
                rerenderEmbedded();
            });

            blockEl.appendChild(summaryRow);

            if (block.isExpanded) {
                const childrenWrap = doc.createElement('div');
                childrenWrap.className = 'leviosa-emb-project-children';
                childrenWrap.setAttribute('data-leviosa-project-border', proj);
                childrenWrap.style.borderLeftColor = dotColor;

                for (const childConvo of block.conversations) {
                    const childRow = createNativeStyledConversationRow(doc, childConvo, {
                        currentUrlUuid,
                        collectedIds: overrideCollectedIds ? effectiveCollectedIds : null,
                        onSelectConversation,
                        onCollectConversation,
                        onUncollectConversation,
                        onArchiveConversation,
                        onDeleteConversation,
                        onAfterMutation: () => rerenderEmbedded(),
                    });
                    childrenWrap.appendChild(childRow);
                }

                blockEl.appendChild(childrenWrap);
            }

            blocksHost.appendChild(blockEl);
        }

        // Pass 2: measure actual expanded block heights from DOM so shiftY on native rows has 0px error
        let needsPass2 = false;
        const blockEls = blocksHost.querySelectorAll('.leviosa-emb-project-block');
        for (const blockEl of blockEls) {
            const proj = blockEl.getAttribute('data-leviosa-hidden-proj');
            if (!proj || !effectiveExpandedSet.has(proj)) continue;
            const rectH =
                typeof blockEl.getBoundingClientRect === 'function' ? blockEl.getBoundingClientRect()?.height || 0 : 0;
            const measuredH = Math.round(Number(blockEl.offsetHeight) || rectH || 0);
            if (measuredH > rowHeight) {
                const prev = blockHeightsInput.get(proj) || 0;
                const matchingBlock = layout.blocks.find((b) => b.project === proj);
                const count = matchingBlock ? matchingBlock.count : 0;
                if (measuredH !== prev && (!matchingBlock || measuredH !== matchingBlock.height)) {
                    measuredExpandedBlockHeights.set(proj, { count, height: measuredH });
                    blockHeightsInput.set(proj, measuredH);
                    needsPass2 = true;
                }
            }
        }

        if (needsPass2) {
            layout = computeEmbeddedReflowLayout(timelineConvos, {
                hiddenProjectsSet: effectiveHiddenSet,
                expandedProjectsSet: effectiveExpandedSet,
                collectedIds: effectiveCollectedIds,
                currentUrlUuid,
                rowHeight,
                convBaseY,
                rowHeightsById,
                domOrigYById,
                blockHeights: blockHeightsInput,
                breakoutIds: effectiveBreakoutIds,
                nowMs: effectiveNowMs,
                toleranceMs: overrideToleranceMs,
            });
            for (const blockEl of blockEls) {
                const proj = blockEl.getAttribute('data-leviosa-hidden-proj');
                const updatedBlock = layout.blocks.find((b) => b.project === proj);
                if (updatedBlock) {
                    blockEl.style.transform = `translateY(${updatedBlock.slotY}px)`;
                }
            }
            blocksHost.dataset.leviosaBlocksSig = JSON.stringify({
                currentUrlUuid: currentUrlUuid || '',
                rowHeight,
                convBaseY,
                hidden: Array.from(effectiveHiddenSet).sort(),
                expanded: Array.from(effectiveExpandedSet).sort(),
                blocks: layout.blocks.map((b) => ({
                    p: b.project,
                    y: b.slotY,
                    h: b.height,
                    e: b.isExpanded ? 1 : 0,
                    c: b.conversations.map(
                        (c) => `${c.id}:${c.title}:${c.isRunning ? 1 : 0}:${c.relativeTime || ''}`
                    ),
                })),
            });
            mountedIds = applyNativeWrapperReflow(listContainer, headerOuter, layout);
        }
    }

    // Smart Viewport Gap Filler for unmounted off-overscan non-hidden rows
    const scrollContainer = findScrollContainer(listContainer);
    ensureScrollListenerBound(scrollContainer, doc);

    const scrollTop = Number(scrollContainer?.scrollTop) || 0;
    const rawClientHeight = Number(scrollContainer?.clientHeight) || 0;
    const viewportHeight =
        rawClientHeight > 0
            ? rawClientHeight
            : typeof window !== 'undefined' && Number(window.innerHeight) > 0
              ? Number(window.innerHeight)
              : 800;
    const viewportTop = scrollTop - VIEWPORT_OVERSCAN_PX;
    const viewportBottom = scrollTop + viewportHeight + VIEWPORT_OVERSCAN_PX;

    const gapFillers = [];
    for (const item of layout.visibleConvos) {
        const { convo, targetY } = item;
        if (targetY + rowHeight < viewportTop || targetY > viewportBottom) continue;
        if (mountedIds.has(convo.id)) continue;
        gapFillers.push(item);
    }

    const fillersSignature = JSON.stringify({
        currentUrlUuid: currentUrlUuid || '',
        fillers: gapFillers.map(
            ({ convo, targetY }) =>
                `${convo.id}:${targetY}:${convo.title}:${convo.project}:${convo.isRunning ? 1 : 0}:${convo.relativeTime || ''}`
        ),
    });

    if (fillersHost.dataset.leviosaFillersSig !== fillersSignature) {
        fillersHost.dataset.leviosaFillersSig = fillersSignature;
        fillersHost.innerHTML = '';
        closeRowActionMenuIfDetached(doc);

        for (const { convo, targetY } of gapFillers) {
            const fillerRow = createNativeStyledConversationRow(doc, convo, {
                currentUrlUuid,
                extraClass: 'leviosa-emb-gap-filler',
                collectedIds: overrideCollectedIds ? effectiveCollectedIds : null,
                onSelectConversation,
                onCollectConversation,
                onUncollectConversation,
                onArchiveConversation,
                onDeleteConversation,
                onAfterMutation: () => rerenderEmbedded(),
            });
            fillerRow.style.transform = `translateY(${targetY}px)`;
            fillersHost.appendChild(fillerRow);
        }
    }

    const reflowHeight = Math.max(rawClientHeight, layout.totalContentHeight);
    if (listContainer.getAttribute(DATA_EMBEDDED_REFLOW_ATTR) !== 'true') {
        listContainer.setAttribute(DATA_EMBEDDED_REFLOW_ATTR, 'true');
    }
    const nextHeightPx = `${reflowHeight}px`;
    if (listContainer.style.getPropertyValue(CSS_VAR_REFLOW_HEIGHT) !== nextHeightPx) {
        listContainer.style.setProperty(CSS_VAR_REFLOW_HEIGHT, nextHeightPx);
    }

    lastRenderedListSignature = blocksSignature + '|' + fillersSignature;

    return {
        active: true,
        mode: 'embedded_reflow',
        count: timelineConvos.length,
        blocksCount: layout.blocks.length,
        gapFillersCount: gapFillers.length,
        totalContentHeight: layout.totalContentHeight,
        reflowHeight,
    };
}

export function setSelectedProject(projectName, doc = typeof document !== 'undefined' ? document : null) {
    selectedProject = projectName ? normalizeProjectKey(projectName) : null;
    lastRenderedListSignature = '';

    if (doc) {
        ensureFilterTriggerButton(doc, { activeProject: selectedProject });
    }

    if (selectedProject !== null && cachedItems.length === 0 && cachedGroups.length === 0) {
        const reduxRes = collectConversationsFromRedux(doc);
        if (!reduxRes.available || reduxRes.conversations.length === 0) {
            fetchActiveConversations({ force: true }).catch(() => {});
        }
    }

    syncSidebarFilterState(doc);
}

function scheduleSync(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || domSyncRafId) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    domSyncRafId = raf(() => {
        domSyncRafId = null;
        syncAll(doc);
    });
}

export function ensureReduxSubscription(
    doc = typeof document !== 'undefined' ? document : null,
    onRelevantChange = () => scheduleSync(doc)
) {
    const store = resolveReduxStore(doc);

    if (!store || typeof store.subscribe !== 'function' || typeof store.getState !== 'function') {
        return false;
    }

    if (subscribedReduxStore === store && typeof reduxUnsubscribe === 'function') {
        return true;
    }

    if (typeof reduxUnsubscribe === 'function') {
        try {
            reduxUnsubscribe();
        } catch (_err) {}
        reduxUnsubscribe = null;
    }

    try {
        const initState = store.getState();
        const initTraj = initState && typeof initState === 'object' ? initState.trajectorySummaries : null;
        cachedReduxReflowRefs = {
            summaries: initTraj?.summaries ?? null,
            externalSummaries: initTraj?.externalSummaries ?? null,
            sidebar: initTraj?.indexes?.sidebar ?? null,
        };
    } catch (_err) {
        cachedReduxReflowRefs = {
            summaries: null,
            externalSummaries: null,
            sidebar: null,
        };
    }

    subscribedReduxStore = store;
    reduxUnsubscribe = store.subscribe(() => {
        try {
            const state = store.getState();
            const traj = state && typeof state === 'object' ? state.trajectorySummaries : null;
            const nextSummaries = traj?.summaries ?? null;
            const nextExternalSummaries = traj?.externalSummaries ?? null;
            const nextSidebar = traj?.indexes?.sidebar ?? null;

            if (
                nextSummaries === cachedReduxReflowRefs.summaries &&
                nextExternalSummaries === cachedReduxReflowRefs.externalSummaries &&
                nextSidebar === cachedReduxReflowRefs.sidebar
            ) {
                return;
            }

            cachedReduxReflowRefs = {
                summaries: nextSummaries,
                externalSummaries: nextExternalSummaries,
                sidebar: nextSidebar,
            };

            if (typeof window !== 'undefined') {
                try {
                    window.leviosaCollectionPanelApi?.syncSidebarRowsVisibility?.();
                } catch (_err) {}
            }

            if (typeof onRelevantChange === 'function') {
                onRelevantChange();
            }
        } catch (_err) {}
    });

    return true;
}

function syncAll(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc) return;
    ensureStyles(doc);
    ensureFilterTriggerButton(doc, { activeProject: selectedProject });
    ensureReduxSubscription(doc, () => scheduleSync(doc));
    if (typeof window !== 'undefined') {
        try {
            window.leviosaCollectionPanelApi?.syncSidebarRowsVisibility?.();
        } catch (_err) {}
    }
    syncSidebarFilterState(doc);
}

export function initSidebarProjectFilter() {
    if (typeof window !== 'undefined') {
        window.leviosaSidebarProjectFilterApi = {
            initSidebarProjectFilter,
            setSelectedProject,
            getSelectedProject: () => selectedProject,
            filterProjectConversations,
            buildProjectOptions,
            buildEmbeddedTimeline,
            computeEmbeddedReflowLayout,
            shouldBreakoutHiddenConvo,
            HIDDEN_BREAKOUT_TOLERANCE_MS,
            getSessionBreakoutIds: () => Array.from(sessionBreakoutIds),
            parseTranslateY,
            resolveReduxStore,
            extractConversationsFromReduxState,
            collectConversationsFromRedux,
            getMergedConversations,
            toggleHiddenProject,
            getHiddenProjectsSet,
            hydrateHiddenProjects,
            syncSidebarFilterState,
            openRowActionMenu,
            closeRowActionMenu,
            handleCollectConversation,
            handleUncollectConversation,
            handleArchiveConversation,
            handleDeleteConversation,
        };
    }

    if (initialized || typeof document === 'undefined') return;
    initialized = true;

    const localHidden = loadHiddenProjectsFromLocal();
    if (localHidden.length > 0) {
        setHiddenProjectsState(localHidden, { persistLocal: false });
    }

    ensureStyles(document);
    syncAll(document);

    hiddenHydrationPromise = hydrateHiddenProjects({ doc: document }).catch(() => []);

    const reduxCheck = collectConversationsFromRedux(document);
    if (!reduxCheck.available || reduxCheck.conversations.length === 0) {
        fetchActiveConversations({ force: false }).catch(() => {});
    }

    ensureReduxSubscription(document, () => scheduleSync(document));
    ensureRowActionMenuListeners(document);

    /**
     * BUGFIX (Task #126 — Persistent MutationObserver Record Filtering):
     * 1. Problem Fixed: The persistent `MutationObserver` on `document.body` previously called
     *    `scheduleSync(document)` unconditionally on every DOM mutation, waking up for unrelated
     *    `#leviosa-*` widgets (e.g. `#leviosa-collection-badge`, `#leviosa-perm-toast`,
     *    `#leviosa-pm-btn`, `#leviosa-history-counter`) and pure Text node updates outside the sidebar.
     * 2. Resolution Method: Keep the observer permanently attached (never call `disconnect()`),
     *    inspect `records`, and skip `scheduleSync(document)` when every record targets an unrelated
     *    or self-owned `#leviosa-*`/`#ag-*` widget, is a pure Text-node mutation outside the sidebar,
     *    or only inserts known auxiliary extension nodes (e.g. `.ag-project-dot`).
     * 3. Caveats: Attribute mutations on native sidebar rows (`data-index`, `data-sidebar-row-id`,
     *    `data-leviosa-collected`, `data-selected`) and removals of our filter button/layers still
     *    pass through so SPA navigation and self-healing remain intact.
     */
    const isInsideLeviosaOrAgWidget = (el) => {
        let cur = el;
        while (cur && cur.nodeType === 1) {
            const id = typeof cur.id === 'string' ? cur.id : '';
            if (id.startsWith('leviosa-') || id.startsWith('ag-')) {
                return true;
            }
            cur = cur.parentElement;
        }
        return false;
    };
    const isInsideSidebarContainer = (el) => {
        if (!el || el.nodeType !== 1) return false;
        if (typeof el.closest === 'function') {
            return Boolean(el.closest('.bg-sidebar, nav, aside, [data-testid="sidebar"]'));
        }
        return false;
    };
    const isAuxiliaryExtensionNode = (node) => {
        if (!node || node.nodeType !== 1) return false;
        const id = typeof node.id === 'string' ? node.id : '';
        if (id.startsWith('leviosa-') || id.startsWith('ag-')) {
            return true;
        }
        if (node.classList) {
            if (
                node.classList.contains('ag-project-dot') ||
                node.classList.contains('ag-mention-project-dot') ||
                node.classList.contains('ag-mention-project-badge') ||
                node.classList.contains('ag-codeblock-kitty-btn')
            ) {
                return true;
            }
        }
        return false;
    };
    const isSidebarFilterRecordIgnorable = (record) => {
        if (!record) return true;
        const target = record.target;
        const targetEl = target && target.nodeType === 1 ? target : (target && target.parentElement) || null;
        if (isInsideLeviosaOrAgWidget(targetEl)) {
            return true;
        }
        if (record.type === 'childList') {
            const added = record.addedNodes ? Array.from(record.addedNodes) : [];
            const removed = record.removedNodes ? Array.from(record.removedNodes) : [];
            const addedElements = added.filter((n) => n && n.nodeType === 1);
            const removedElements = removed.filter((n) => n && n.nodeType === 1);

            if (addedElements.length === 0 && removedElements.length === 0) {
                if (!isInsideSidebarContainer(targetEl)) {
                    return true;
                }
            } else if (removedElements.length === 0 && addedElements.every(isAuxiliaryExtensionNode)) {
                return true;
            }
        }
        return false;
    };

    // Persistent MutationObserver (never calls disconnect()), throttled via rAF
    const observer = new MutationObserver((records) => {
        if (Array.isArray(records) && records.length > 0 && records.every(isSidebarFilterRecordIgnorable)) {
            return;
        }
        scheduleSync(document);
    });
    if (document.body) {
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: [
                'data-index',
                'data-sidebar-row-id',
                'data-leviosa-collected',
                'data-leviosa-collection-running',
                'data-selected',
            ],
        });
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isDropdownOpen) {
            closeDropdown(document);
        }
    });

    document.addEventListener(
        'click',
        (e) => {
            if (!isDropdownOpen) return;
            const target = e && e.target;
            if (!target || typeof target.closest !== 'function') {
                closeDropdown(document);
                return;
            }
            if (!target.closest(`#${DROPDOWN_ID}`) && !target.closest(`#${TRIGGER_BTN_ID}`)) {
                closeDropdown(document);
            }
        },
        true
    );

    if (typeof window !== 'undefined') {
        window.addEventListener('popstate', () => {
            lastRenderedListSignature = '';
            syncSidebarFilterState(document);
        });

        window.addEventListener('resize', () => {
            cachedLayoutMetrics = null;
            if (activeRowMenuEl) {
                closeRowActionMenu(document);
            }
            if (isDropdownOpen) {
                const dropdown = document.getElementById(DROPDOWN_ID);
                const btn = document.getElementById(TRIGGER_BTN_ID);
                if (dropdown && btn) {
                    positionDropdown(dropdown, btn);
                }
            }
        });

        window.addEventListener('leviosa:collection-changed', (e) => {
            const detail = e && e.detail ? e.detail : {};
            if (detail.reason === 'unarchive' && detail.uuid) {
                const norm = normalizeConvoId(detail.uuid);
                if (norm) sessionArchivedIds.delete(norm);
            }
            if ((detail.reason === 'archive' || detail.reason === 'delete') && detail.removedUuid) {
                const norm = normalizeConvoId(detail.removedUuid);
                if (norm) sessionArchivedIds.add(norm);
            }
            lastRenderedListSignature = '';
            syncSidebarFilterState(document);
            if (isDropdownOpen) {
                renderDropdownContent(document);
            }
            if (detail.source === 'archive_hook' || detail.source === 'history_view') {
                fetchActiveConversations({ force: true }).catch(() => {});
            }
        });
    }
}

export function _setFilterStateForTesting(patch = {}) {
    if ('selectedProject' in patch) selectedProject = patch.selectedProject;
    if ('isDropdownOpen' in patch) isDropdownOpen = Boolean(patch.isDropdownOpen);
    if ('cachedGroups' in patch) cachedGroups = Array.isArray(patch.cachedGroups) ? patch.cachedGroups : [];
    if ('cachedItems' in patch) cachedItems = Array.isArray(patch.cachedItems) ? patch.cachedItems : [];
    if ('lastFetchedAt' in patch) lastFetchedAt = patch.lastFetchedAt || 0;
    if ('isLoadingConversations' in patch) isLoadingConversations = Boolean(patch.isLoadingConversations);
    if ('lastFetchError' in patch) lastFetchError = patch.lastFetchError || '';
    if ('hiddenProjects' in patch) setHiddenProjectsState(patch.hiddenProjects, { persistLocal: false });
    if ('expandedHiddenProjects' in patch) {
        expandedHiddenProjects = coerceProjectSet(patch.expandedHiddenProjects);
    }
    if ('sessionBreakoutIds' in patch) {
        sessionBreakoutIds.clear();
        for (const id of normalizeIdSet(patch.sessionBreakoutIds)) {
            sessionBreakoutIds.add(id);
        }
    }
    lastRenderedListSignature = '';
    cachedLayoutMetrics = null;
}

export function _resetFilterStateForTesting() {
    initialized = false;
    selectedProject = null;
    isDropdownOpen = false;
    isLoadingConversations = false;
    lastFetchError = '';
    lastFetchedAt = 0;
    fetchSeq = 0;
    cachedGroups = [];
    cachedItems = [];
    domSyncRafId = null;
    scrollSyncRafId = null;
    lastRenderedListSignature = '';
    hiddenProjects = [];
    hiddenProjectsSet = new Set();
    expandedHiddenProjects = new Set();
    hiddenMutationSeq = 0;
    hiddenHydrationPromise = null;
    sessionArchivedIds.clear();
    sessionBreakoutIds.clear();
    if (typeof reduxUnsubscribe === 'function') {
        try {
            reduxUnsubscribe();
        } catch (_err) {}
    }
    reduxUnsubscribe = null;
    subscribedReduxStore = null;
    cachedReduxReflowRefs = {
        summaries: undefined,
        externalSummaries: undefined,
        sidebar: undefined,
    };
    PROJECT_COLOR_CACHE.clear();
    IN_FLIGHT_COLOR_PROJECTS.clear();
    measuredExpandedBlockHeights.clear();
    cachedLayoutMetrics = null;
    closeRowActionMenu(typeof document !== 'undefined' ? document : null);
}
