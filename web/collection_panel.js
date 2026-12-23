/**
 * web/collection_panel.js
 *
 * Independent Conversation Collection Panel, Sidebar Hiding & Activation Visibility,
 * Context Menu Collect/Uncollect Integration (with native Pin reuse), and Pinned Snapshot Sync.
 */

import { fetchThemeColor } from './api.js';
import {
    findReduxStore,
    extractCascadeIdFromRow,
    resolveSidebarRowProject,
    resolveProjectFromReduxState,
} from './project_dots.js';

const API_BASE = 'http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/conversation_collections_api';
const STORAGE_KEY = 'leviosa_conversation_collections_v1';
const PANEL_ID = 'leviosa-collection-panel';
const STYLE_ID = 'leviosa-collection-style';
const TAG_POPOVER_ID = 'leviosa-lcp-tag-popover';
const PRESET_FAVORITE_TAGS = ['待验证'];
const COLLECT_MENU_ITEM_TESTID = 'leviosa-conversation-collect-menu-item';
const PIN_MENU_ITEM_SELECTOR = '[data-testid="conversation-pin-menu-item"]';
const CONTEXT_MENU_SELECTOR = '.agy-overlay[role="menu"]';
const SIDEBAR_ROW_SELECTOR = '[data-testid="conversation-row-sidebar"]';
const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROJECT_COLOR_CACHE = new Map();

let initialized = false;
let isPanelOpen = false;
let isHiddenSectionExpanded = false;
let panelEl = null;
let searchQuery = '';
let isListLoading = false;
let lastListError = '';
let enrichedItems = [];
let enrichedLoaded = false;

let mutationSeq = 0;
let hydrationPromise = null;
let listFetchSeq = 0;
let pinSyncDebounceTimer = null;
let domSyncRafId = null;
let lastSyncedPinnedKey = '';
let cachedReactNavigate = null;

let activatedFromPanelUuid = null;
let activationConfirmed = false;
let activationStartedAt = 0;
let lastMenuTriggerConvo = null;

let activeTagPopoverEl = null;
let activeTagPopoverAnchor = null;
let activeTagPopoverUuid = null;

let collectionsState = createEmptyCollectionsState();
let favoritesSet = new Set();
// Pure in-memory session latch for collected conversations observed running;
// intentionally never persisted so a page reload naturally re-hides finished items.
const sessionRunningCollectedIds = new Set();
const autoExpandedPinnedForIds = new Set();

function normalizeFavoriteTag(rawTag) {
    if (typeof rawTag !== 'string') return '';
    return rawTag.trim().replace(/\s+/g, ' ').slice(0, 24);
}

function createEmptyCollectionsState() {
    return {
        version: 1,
        updatedAt: null,
        favorites: [],
        pinnedSnapshot: {
            updatedAt: null,
            ids: [],
        },
    };
}

export function normalizeUuid(id) {
    if (typeof id !== 'string') return null;
    const trimmed = id.trim();
    return STRICT_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function encodePayloadB64Url(obj) {
    const jsonStr = JSON.stringify(obj ?? {});
    const bytes = new TextEncoder().encode(jsonStr);
    let base64 = '';
    if (typeof btoa === 'function') {
        let binary = '';
        const chunkLen = 8192;
        for (let i = 0; i < bytes.length; i += chunkLen) {
            const slice = bytes.subarray(i, Math.min(i + chunkLen, bytes.length));
            for (let j = 0; j < slice.length; j++) {
                binary += String.fromCharCode(slice[j]);
            }
        }
        base64 = btoa(binary);
    } else if (typeof Buffer !== 'undefined') {
        base64 = Buffer.from(bytes).toString('base64');
    } else {
        throw new Error('No Base64 encoder available');
    }
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function escapeHtml(str) {
    if (str === undefined || str === null) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeStateShape(raw) {
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const rawFavs = Array.isArray(obj.favorites) ? obj.favorites : [];
    const seenFavs = new Set();
    const favorites = [];
    for (const item of rawFavs) {
        if (!item) continue;
        const id = typeof item === 'string'
            ? normalizeUuid(item)
            : normalizeUuid(item.id !== undefined ? item.id : item.uuid);
        if (!id || seenFavs.has(id)) continue;
        seenFavs.add(id);
        const fav = {
            id,
            title: typeof item === 'object' && typeof item.title === 'string' ? item.title.trim() : '',
            project: typeof item === 'object' && typeof item.project === 'string' ? item.project.trim() : '',
            note: typeof item === 'object' && typeof item.note === 'string' ? item.note.trim() : '',
            addedAt: typeof item === 'object' && typeof item.addedAt === 'string' ? item.addedAt : new Date().toISOString(),
        };
        const tag = typeof item === 'object' ? normalizeFavoriteTag(item.tag) : '';
        if (tag) {
            fav.tag = tag;
        }
        if (Boolean(item && typeof item === 'object' && item.hidden)) {
            fav.hidden = true;
        }
        favorites.push(fav);
    }

    const rawPinned = obj.pinnedSnapshot && typeof obj.pinnedSnapshot === 'object' ? obj.pinnedSnapshot : {};
    const rawIds = Array.isArray(obj.pinnedSnapshot) ? obj.pinnedSnapshot : (Array.isArray(rawPinned.ids) ? rawPinned.ids : []);
    const seenPinned = new Set();
    const pinnedIds = [];
    for (const rawId of rawIds) {
        const id = normalizeUuid(rawId);
        if (!id || seenPinned.has(id)) continue;
        seenPinned.add(id);
        pinnedIds.push(id);
    }

    return {
        version: 1,
        updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : null,
        favorites,
        pinnedSnapshot: {
            updatedAt: typeof rawPinned.updatedAt === 'string' ? rawPinned.updatedAt : null,
            ids: pinnedIds,
        },
    };
}

function rebuildFavoritesSet() {
    const next = new Set();
    for (const fav of collectionsState.favorites) {
        const id = normalizeUuid(fav && fav.id);
        if (id) next.add(id);
    }
    favoritesSet = next;
}

function loadLocalCollections() {
    try {
        if (typeof localStorage === 'undefined') return createEmptyCollectionsState();
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return createEmptyCollectionsState();
        return normalizeStateShape(JSON.parse(raw));
    } catch (_err) {
        return createEmptyCollectionsState();
    }
}

function saveLocalCollections(state) {
    const normalized = normalizeStateShape(state);
    collectionsState = normalized;
    rebuildFavoritesSet();
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
        }
    } catch (_err) {
        // Ignore storage quota or private mode failures
    }
    return normalized;
}

function dispatchCollectionChanged(detail = {}) {
    if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
    try {
        window.dispatchEvent(new CustomEvent('leviosa:collection-changed', {
            detail: {
                source: 'collection_panel',
                count: getVisibleCollectionCount(),
                ...detail,
            },
        }));
    } catch (_err) {}
}

export function getCollectedIdsSet() {
    return new Set(favoritesSet);
}

export function getSessionRunningCollectedIds() {
    return new Set(sessionRunningCollectedIds);
}

export function getVisibleCollectionCount() {
    let count = 0;
    for (const fav of collectionsState.favorites) {
        if (fav && !fav.hidden) {
            count++;
        }
    }
    return count;
}

export function _resetCollectionStateForTesting() {
    closeTagPopover();
    collectionsState = createEmptyCollectionsState();
    favoritesSet = new Set();
    sessionRunningCollectedIds.clear();
    autoExpandedPinnedForIds.clear();
    mutationSeq = 0;
    hydrationPromise = null;
    listFetchSeq = 0;
    lastSyncedPinnedKey = '';
    activatedFromPanelUuid = null;
    activationConfirmed = false;
    activationStartedAt = 0;
    lastMenuTriggerConvo = null;
    isPanelOpen = false;
    isHiddenSectionExpanded = false;
    searchQuery = '';
    enrichedItems = [];
    enrichedLoaded = false;
}

function getCurrentUrlUuid() {
    if (typeof window === 'undefined' || !window.location) return null;
    const path = String(window.location.pathname || '');
    const match = path.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    return match ? match[1].toLowerCase() : null;
}

function getSelectedSidebarUuid() {
    if (typeof document === 'undefined') return null;
    const selectedRow = document.querySelector(`${SIDEBAR_ROW_SELECTOR}[data-selected="true"]`);
    if (!selectedRow) return null;
    return normalizeUuid(extractCascadeIdFromRow(selectedRow));
}

function extractRowMetadata(row) {
    if (!row) return null;
    const uuid = normalizeUuid(extractCascadeIdFromRow(row));
    if (!uuid) return null;

    let title = '';
    const pillSpan = row.querySelector?.('[data-testid^="convo-pill-"]');
    if (pillSpan && pillSpan.textContent) {
        title = pillSpan.textContent.trim();
    }
    if (!title) {
        const titleEl = row.querySelector?.('.truncate, span[title], [aria-label]');
        if (titleEl) {
            title = (titleEl.getAttribute?.('aria-label') || titleEl.getAttribute?.('title') || titleEl.textContent || '').trim();
        }
    }
    if (!title) {
        const link = row.querySelector?.('a[aria-label]');
        if (link) title = (link.getAttribute('aria-label') || '').trim();
    }

    let project = '';
    const subtext = row.getAttribute?.('data-subtext') || '';
    try {
        const resolved = resolveSidebarRowProject(row, null, subtext);
        if (resolved) project = resolved;
    } catch (_err) {}

    if (!project && subtext.trim()) {
        project = subtext.trim();
    }
    if (!project) {
        try {
            const store = findReduxStore(row);
            const state = store && typeof store.getState === 'function' ? store.getState() : null;
            const fromRedux = resolveProjectFromReduxState(state, uuid);
            if (fromRedux) project = fromRedux;
        } catch (_err) {}
    }

    const isPinned = row.getAttribute?.('data-pinned') === 'true';

    return {
        uuid,
        title,
        project,
        isPinned,
        rowEl: row,
        ts: Date.now(),
    };
}

function resolveCurrentConversationMeta() {
    const uuid = getCurrentUrlUuid();
    if (!uuid) return null;

    let row = document.querySelector(`${SIDEBAR_ROW_SELECTOR}[data-cascade-id="${uuid}"]`)
        || document.querySelector(`${SIDEBAR_ROW_SELECTOR}[data-selected="true"]`);
    if (!row) {
        const link = document.querySelector(`.bg-sidebar a[href="/c/${uuid}"], a[href="/c/${uuid}"]`);
        if (link && !link.closest?.(`#${PANEL_ID}`) && !link.closest?.('#leviosa-history-view')) {
            row = link.closest?.(SIDEBAR_ROW_SELECTOR) || null;
        }
    }

    const fromRow = row ? extractRowMetadata(row) : null;
    if (fromRow && fromRow.uuid === uuid) {
        return fromRow;
    }

    let project = '';
    try {
        const store = findReduxStore();
        const state = store && typeof store.getState === 'function' ? store.getState() : null;
        if (state) {
            project = resolveProjectFromReduxState(state, uuid) || '';
        }
    } catch (_err) {}

    let title = '';
    if (typeof document !== 'undefined' && document.title) {
        const cleanedTitle = document.title.replace(/\s*[-–|]\s*Antigravity.*$/i, '').trim();
        if (cleanedTitle && cleanedTitle.toLowerCase() !== 'antigravity') {
            title = cleanedTitle;
        }
    }

    return {
        uuid,
        title,
        project,
        isPinned: false,
        rowEl: row || null,
        ts: Date.now(),
    };
}

export function reconcileActivatedVisibility() {
    if (!activatedFromPanelUuid) return;

    const urlUuid = getCurrentUrlUuid();
    const selectedUuid = getSelectedSidebarUuid();

    if (urlUuid === activatedFromPanelUuid || selectedUuid === activatedFromPanelUuid) {
        activationConfirmed = true;
        return;
    }

    const hasMovedElsewhere = Boolean(
        (urlUuid && urlUuid !== activatedFromPanelUuid) ||
        (selectedUuid && selectedUuid !== activatedFromPanelUuid) ||
        (!urlUuid && activationConfirmed)
    );

    if (hasMovedElsewhere && (activationConfirmed || (Date.now() - activationStartedAt > 1200))) {
        activatedFromPanelUuid = null;
        activationConfirmed = false;
    }
}

function readReduxTrajectorySummaries(firstRow = null) {
    let store = null;
    try {
        if (typeof window !== 'undefined' && typeof window.leviosaSidebarProjectFilterApi?.resolveReduxStore === 'function') {
            store = window.leviosaSidebarProjectFilterApi.resolveReduxStore(document);
        }
    } catch (_err) {}
    if (!store && firstRow) {
        try {
            store = findReduxStore(firstRow);
        } catch (_err) {}
    }
    if (!store || typeof store.getState !== 'function') {
        return null;
    }
    try {
        const state = store.getState();
        const traj = state && typeof state === 'object' ? state.trajectorySummaries : null;
        if (!traj || typeof traj !== 'object') return null;
        return {
            summaries: traj.summaries && typeof traj.summaries === 'object' ? traj.summaries : null,
            externalSummaries: traj.externalSummaries && typeof traj.externalSummaries === 'object' ? traj.externalSummaries : null,
        };
    } catch (_err) {
        return null;
    }
}

function isCollectedRowRunning(row, uuid, reduxSums) {
    if (row && typeof row.querySelector === 'function') {
        if (row.querySelector('[data-testid="status-loading-spinner"]')) {
            return true;
        }
    }
    if (!uuid || !reduxSums) return false;
    const sum = reduxSums.summaries?.[uuid] || reduxSums.externalSummaries?.[uuid];
    if (!sum || typeof sum !== 'object') return false;
    return (
        sum.status === 'CASCADE_RUN_STATUS_RUNNING' ||
        Boolean(sum.notFullyIdle) ||
        Boolean(sum.hasRunningSubagents) ||
        Number(sum.waitingSteps) > 0
    );
}

export function syncSidebarRowsVisibility() {
    if (typeof document === 'undefined') return;

    reconcileActivatedVisibility();

    const rows = document.querySelectorAll(SIDEBAR_ROW_SELECTOR);
    const reduxSums = (rows.length > 0 || favoritesSet.size > 0)
        ? readReduxTrajectorySummaries(rows.length > 0 ? rows[0] : null)
        : null;

    if (reduxSums) {
        for (const favUuid of favoritesSet) {
            if (!sessionRunningCollectedIds.has(favUuid) && isCollectedRowRunning(null, favUuid, reduxSums)) {
                sessionRunningCollectedIds.add(favUuid);
            }
        }
    }

    for (const row of rows) {
        const uuid = normalizeUuid(extractCascadeIdFromRow(row));
        const isCollected = Boolean(uuid && favoritesSet.has(uuid));

        if (isCollected) {
            if (row.getAttribute('data-leviosa-collected') !== 'true') {
                row.setAttribute('data-leviosa-collected', 'true');
            }
            if (isCollectedRowRunning(row, uuid, reduxSums)) {
                sessionRunningCollectedIds.add(uuid);
            }
            if (sessionRunningCollectedIds.has(uuid)) {
                if (row.getAttribute('data-leviosa-collection-running') !== 'true') {
                    row.setAttribute('data-leviosa-collection-running', 'true');
                }
            } else if (row.hasAttribute('data-leviosa-collection-running')) {
                row.removeAttribute('data-leviosa-collection-running');
            }
            if (activatedFromPanelUuid && uuid === activatedFromPanelUuid) {
                if (row.getAttribute('data-leviosa-collection-active') !== 'true') {
                    row.setAttribute('data-leviosa-collection-active', 'true');
                }
            } else if (row.hasAttribute('data-leviosa-collection-active')) {
                row.removeAttribute('data-leviosa-collection-active');
            }
        } else {
            if (uuid) {
                sessionRunningCollectedIds.delete(uuid);
                autoExpandedPinnedForIds.delete(uuid);
            }
            if (row.hasAttribute('data-leviosa-collected')) {
                row.removeAttribute('data-leviosa-collected');
            }
            if (row.hasAttribute('data-leviosa-collection-running')) {
                row.removeAttribute('data-leviosa-collection-running');
            }
            if (row.hasAttribute('data-leviosa-collection-active')) {
                row.removeAttribute('data-leviosa-collection-active');
            }
        }
    }

    if (sessionRunningCollectedIds.size > 0) {
        const pinnedSnapshotIds = Array.isArray(collectionsState.pinnedSnapshot?.ids)
            ? collectionsState.pinnedSnapshot.ids
            : [];
        const newPinnedRunningIds = [];
        for (const runUuid of sessionRunningCollectedIds) {
            if (autoExpandedPinnedForIds.has(runUuid)) continue;
            const sum = (reduxSums?.summaries && reduxSums.summaries[runUuid])
                || (reduxSums?.externalSummaries && reduxSums.externalSummaries[runUuid]);
            const isPinnedRunning = Boolean(
                sum?.annotations?.pinned === true || pinnedSnapshotIds.includes(runUuid)
            );
            if (isPinnedRunning) {
                newPinnedRunningIds.push(runUuid);
            }
        }
        if (newPinnedRunningIds.length > 0) {
            const pinnedExpandBtn = document.querySelector?.('[data-testid="pinned-section-header"] button[aria-expanded="false"]');
            if (pinnedExpandBtn && typeof pinnedExpandBtn.click === 'function') {
                for (const runUuid of newPinnedRunningIds) {
                    autoExpandedPinnedForIds.add(runUuid);
                }
                try {
                    pinnedExpandBtn.click();
                } catch (_err) {}
            } else if (document.querySelector?.('[data-testid="pinned-section-header"] button[aria-expanded="true"]')) {
                for (const runUuid of newPinnedRunningIds) {
                    autoExpandedPinnedForIds.add(runUuid);
                }
            }
        }
    }

    updateCollectionButtonBadge();
}

/**
 * BUGFIX (Task #126 — Idle MutationObserver Perpetual Loop):
 * 1. Problem Fixed: Unconditionally assigning `badge.textContent`, `badge.style.display`,
 *    `btn.setAttribute(...)`, and `btn.classList.toggle(...)` on every rAF sync removed and
 *    re-inserted the badge's child Text node even when the count had not changed, firing a
 *    `childList` mutation on `document.body` every frame and keeping all observers spinning.
 * 2. Resolution Method: Guard every DOM property, style, attribute, and classList write with
 *    a strict equality check against the current live value so unchanged runs perform 0 DOM writes.
 * 3. Caveats: Any future badge/button DOM writes added to this function or `scheduleDomSync()`
 *    MUST maintain strict idempotency checks to avoid re-introducing cross-script observer loops.
 */
export function updateCollectionButtonBadge() {
    if (typeof document === 'undefined') return;
    const badge = document.getElementById('leviosa-collection-badge');
    const btn = document.getElementById('leviosa-collection-button');
    const count = getVisibleCollectionCount();

    if (badge) {
        const nextText = count > 99 ? '99+' : String(count);
        if (badge.textContent !== nextText) {
            badge.textContent = nextText;
        }
        const nextDisplay = count > 0 ? 'inline-flex' : 'none';
        if (badge.style.display !== nextDisplay) {
            badge.style.display = nextDisplay;
        }
    }
    if (btn) {
        const label = count > 0 ? `对话收藏夹 (${count})` : '对话收藏夹';
        if (btn.getAttribute('aria-label') !== label) {
            btn.setAttribute('aria-label', label);
        }
        if (btn.getAttribute('title') !== label) {
            btn.setAttribute('title', label);
        }
        const wantActive = Boolean(isPanelOpen);
        if (btn.classList.contains('text-amber-400') !== wantActive) {
            btn.classList.toggle('text-amber-400', wantActive);
        }
    }
}

export function collectPinnedUuids() {
    const ids = new Set();
    let hasSignal = false;

    if (typeof document !== 'undefined') {
        const allRows = document.querySelectorAll(SIDEBAR_ROW_SELECTOR);
        if (allRows.length > 0) {
            hasSignal = true;
        }
        const pinnedRows = document.querySelectorAll(`${SIDEBAR_ROW_SELECTOR}[data-pinned="true"]`);
        for (const row of pinnedRows) {
            const uuid = normalizeUuid(extractCascadeIdFromRow(row));
            if (uuid) ids.add(uuid);
        }
    }

    try {
        const store = findReduxStore();
        const state = store && typeof store.getState === 'function' ? store.getState() : null;
        if (state && typeof state === 'object') {
            const candidateArrays = [
                state.pinnedConversations?.ids,
                Array.isArray(state.pinnedConversations) ? state.pinnedConversations : null,
                state.sidebar?.pinnedConversationIds,
                state.sidebar?.pinnedIds,
                state.trajectorySummaries?.pinnedIds,
                state.trajectorySummaries?.pinnedConversationIds,
            ];
            for (const arr of candidateArrays) {
                if (Array.isArray(arr)) {
                    hasSignal = true;
                    for (const rawId of arr) {
                        const uuid = normalizeUuid(typeof rawId === 'object' && rawId ? (rawId.id || rawId.uuid || rawId.cascadeId) : rawId);
                        if (uuid) ids.add(uuid);
                    }
                }
            }
            const summaries = state.trajectorySummaries?.summaries;
            if (summaries && typeof summaries === 'object') {
                for (const [key, val] of Object.entries(summaries)) {
                    if (val && typeof val === 'object' && (val.pinned === true || val.isPinned === true)) {
                        hasSignal = true;
                        const uuid = normalizeUuid(key) || normalizeUuid(val.id || val.cascadeId);
                        if (uuid) ids.add(uuid);
                    }
                }
            }
        }
    } catch (_err) {}

    return {
        ids: Array.from(ids),
        hasSignal,
    };
}

export async function syncPinnedToBackend({ force = false, fetchImpl = globalThis.fetch } = {}) {
    const { ids, hasSignal } = collectPinnedUuids();
    if (ids.length === 0 && !hasSignal) {
        return {
            success: true,
            skipped: true,
            pinnedIds: collectionsState.pinnedSnapshot.ids.slice(),
        };
    }

    const sortedKey = ids.slice().sort().join(',');
    if (!force && sortedKey === lastSyncedPinnedKey) {
        return {
            success: true,
            skipped: true,
            pinnedIds: ids,
        };
    }

    if (typeof fetchImpl !== 'function') {
        return { success: false, error: 'fetch unavailable', pinnedIds: ids };
    }

    try {
        const payloadB64 = encodePayloadB64Url({ ids });
        const url = `${API_BASE}?action=sync_pinned&nocache=1&_t=${Date.now()}&payload_b64=${encodeURIComponent(payloadB64)}`;
        const res = await fetchImpl(url);
        const data = await res.json();
        if (data && data.success) {
            lastSyncedPinnedKey = sortedKey;
            if (data.collections) {
                // Only update pinnedSnapshot if a local favorites mutation did not happen mid-flight
                collectionsState = normalizeStateShape({
                    ...collectionsState,
                    pinnedSnapshot: data.collections.pinnedSnapshot || {
                        updatedAt: data.updatedAt || new Date().toISOString(),
                        ids,
                    },
                });
                saveLocalCollections(collectionsState);
            }
            return {
                success: true,
                pinnedIds: ids,
            };
        }
        return {
            success: false,
            error: data?.error || 'sync_pinned failed',
            pinnedIds: ids,
        };
    } catch (err) {
        return {
            success: false,
            error: err?.message || String(err),
            pinnedIds: ids,
        };
    }
}

function schedulePinnedSync() {
    if (pinSyncDebounceTimer) {
        clearTimeout(pinSyncDebounceTimer);
    }
    pinSyncDebounceTimer = setTimeout(() => {
        pinSyncDebounceTimer = null;
        syncPinnedToBackend({ force: false }).catch(() => {});
    }, 600);
}

async function hydrateFromBackend({ force = false, fetchImpl = globalThis.fetch } = {}) {
    if (!force && hydrationPromise) return hydrationPromise;
    if (typeof fetchImpl !== 'function') return collectionsState;

    const startSeq = mutationSeq;
    const run = (async () => {
        try {
            const url = `${API_BASE}?action=get&nocache=1&_t=${Date.now()}`;
            const res = await fetchImpl(url);
            if (!res || !res.ok) return collectionsState;
            const data = await res.json();
            if (!data || !data.success) return collectionsState;

            if (mutationSeq !== startSeq) {
                return collectionsState;
            }

            if (data.exists && data.collections) {
                saveLocalCollections(data.collections);
                syncSidebarRowsVisibility();
                if (isPanelOpen) {
                    fetchAndRenderCollectionList();
                }
            } else if (!data.exists && (collectionsState.favorites.length > 0 || collectionsState.pinnedSnapshot.ids.length > 0)) {
                const payloadB64 = encodePayloadB64Url({
                    favorites: collectionsState.favorites,
                    pinnedSnapshot: collectionsState.pinnedSnapshot,
                });
                const saveRes = await fetchImpl(`${API_BASE}?action=save&nocache=1&_t=${Date.now()}&payload_b64=${encodeURIComponent(payloadB64)}`);
                const saveData = await saveRes.json().catch(() => null);
                if (saveData && saveData.success && saveData.collections && mutationSeq === startSeq) {
                    saveLocalCollections(saveData.collections);
                }
            }
            return collectionsState;
        } catch (_err) {
            return collectionsState;
        } finally {
            if (hydrationPromise === run) {
                hydrationPromise = null;
            }
        }
    })();

    hydrationPromise = run;
    return run;
}

export async function collectConversation(meta, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const rawId = typeof meta === 'string' ? meta : (meta && (meta.id !== undefined ? meta.id : meta.uuid));
    const uuid = normalizeUuid(rawId);
    if (!uuid) {
        return { success: false, error: 'Invalid uuid' };
    }

    const title = (typeof meta === 'object' && meta && typeof meta.title === 'string') ? meta.title.trim() : '';
    const project = (typeof meta === 'object' && meta && typeof meta.project === 'string') ? meta.project.trim() : '';
    const note = (typeof meta === 'object' && meta && typeof meta.note === 'string') ? meta.note.trim() : '';
    const hasTagOverride = typeof meta === 'object' && meta && meta.tag !== undefined;
    const overrideTag = hasTagOverride ? normalizeFavoriteTag(meta.tag) : '';
    const hasHiddenOverride = typeof meta === 'object' && meta && meta.hidden !== undefined;
    const nowIso = new Date().toISOString();

    mutationSeq++;
    const opSeq = mutationSeq;

    const nextFavorites = collectionsState.favorites.slice();
    const existingIdx = nextFavorites.findIndex(item => item.id === uuid);
    if (existingIdx >= 0) {
        const prev = nextFavorites[existingIdx];
        const nextHidden = hasHiddenOverride ? Boolean(meta.hidden) : Boolean(prev.hidden);
        const nextTag = hasTagOverride ? overrideTag : normalizeFavoriteTag(prev.tag);
        const updatedEntry = {
            id: uuid,
            title: title || prev.title,
            project: project || prev.project,
            note: note || prev.note,
            addedAt: prev.addedAt || nowIso,
        };
        if (nextTag) {
            updatedEntry.tag = nextTag;
        }
        if (nextHidden) {
            updatedEntry.hidden = true;
        }
        nextFavorites[existingIdx] = updatedEntry;
    } else {
        const newEntry = {
            id: uuid,
            title,
            project,
            note,
            addedAt: nowIso,
        };
        if (hasTagOverride && overrideTag) {
            newEntry.tag = overrideTag;
        }
        if (hasHiddenOverride && Boolean(meta.hidden)) {
            newEntry.hidden = true;
        }
        nextFavorites.unshift(newEntry);
    }

    saveLocalCollections({
        ...collectionsState,
        updatedAt: nowIso,
        favorites: nextFavorites,
    });
    syncSidebarRowsVisibility();
    dispatchCollectionChanged({ addedUuid: uuid });

    if (isPanelOpen) {
        renderPanelBody();
    }

    if (typeof fetchImpl !== 'function') {
        return { success: true, id: uuid, localOnly: true };
    }

    try {
        const payloadObj = {
            id: uuid,
            title,
            project,
            note,
            addedAt: nowIso,
        };
        if (hasTagOverride) {
            payloadObj.tag = overrideTag;
        }
        if (hasHiddenOverride) {
            payloadObj.hidden = Boolean(meta.hidden);
        }
        const payloadB64 = encodePayloadB64Url(payloadObj);
        const url = `${API_BASE}?action=add&nocache=1&_t=${Date.now()}&payload_b64=${encodeURIComponent(payloadB64)}`;
        const res = await fetchImpl(url);
        const data = await res.json();
        if (data && data.success && data.collections && mutationSeq === opSeq) {
            saveLocalCollections(data.collections);
            syncSidebarRowsVisibility();
        }
        if (isPanelOpen && !options.skipRefresh) {
            fetchAndRenderCollectionList();
        }
        return data || { success: true, id: uuid };
    } catch (err) {
        return { success: false, error: err?.message || String(err), id: uuid };
    }
}

export async function setFavoriteTag(rawUuid, rawTag, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const uuid = normalizeUuid(rawUuid);
    if (!uuid) {
        return { success: false, error: 'Invalid uuid' };
    }

    const idx = collectionsState.favorites.findIndex(item => item.id === uuid);
    if (idx < 0) {
        return { success: false, error: 'Favorite not found' };
    }

    const tag = normalizeFavoriteTag(rawTag);
    const nowIso = new Date().toISOString();

    mutationSeq++;
    const opSeq = mutationSeq;

    const nextFavorites = collectionsState.favorites.slice();
    const updatedEntry = { ...nextFavorites[idx] };
    if (tag) {
        updatedEntry.tag = tag;
    } else {
        delete updatedEntry.tag;
    }
    nextFavorites[idx] = updatedEntry;

    if (Array.isArray(enrichedItems) && enrichedItems.length > 0) {
        enrichedItems = enrichedItems.map(item => {
            if (item && normalizeUuid(item.id) === uuid) {
                return { ...item, tag };
            }
            return item;
        });
    }

    saveLocalCollections({
        ...collectionsState,
        updatedAt: nowIso,
        favorites: nextFavorites,
    });
    dispatchCollectionChanged({ tagUpdatedUuid: uuid, tag });
    if (isPanelOpen) {
        renderPanelBody();
    }

    if (options.skipBackend || typeof fetchImpl !== 'function') {
        return { success: true, id: uuid, tag, localOnly: true };
    }

    try {
        const payloadB64 = encodePayloadB64Url({ uuid, tag });
        const url = `${API_BASE}?action=set_favorite_tag&nocache=1&_t=${Date.now()}&payload_b64=${encodeURIComponent(payloadB64)}`;
        const res = await fetchImpl(url);
        const data = await res.json();
        if (data && data.success && data.collections && mutationSeq === opSeq) {
            saveLocalCollections(data.collections);
            if (isPanelOpen) {
                renderPanelBody();
            } else {
                renderPanelHeaderActions();
            }
        }
        return data || { success: true, id: uuid, tag };
    } catch (err) {
        return { success: false, error: err?.message || String(err), id: uuid, tag };
    }
}

export async function toggleFavoriteHidden(rawUuid, forceHidden = null, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const uuid = normalizeUuid(rawUuid);
    if (!uuid) {
        return { success: false, error: 'Invalid uuid' };
    }

    const idx = collectionsState.favorites.findIndex(item => item.id === uuid);
    if (idx < 0) {
        return { success: false, error: 'Favorite not found' };
    }

    const prev = collectionsState.favorites[idx];
    const targetHidden = typeof forceHidden === 'boolean' ? forceHidden : !Boolean(prev.hidden);
    const nowIso = new Date().toISOString();

    mutationSeq++;
    const opSeq = mutationSeq;

    const nextFavorites = collectionsState.favorites.slice();
    const updatedEntry = { ...prev };
    if (targetHidden) {
        updatedEntry.hidden = true;
    } else {
        delete updatedEntry.hidden;
    }
    nextFavorites[idx] = updatedEntry;

    if (Array.isArray(enrichedItems) && enrichedItems.length > 0) {
        enrichedItems = enrichedItems.map(item => (
            item && normalizeUuid(item.id) === uuid
                ? { ...item, hidden: targetHidden }
                : item
        ));
    }

    saveLocalCollections({
        ...collectionsState,
        updatedAt: nowIso,
        favorites: nextFavorites,
    });
    updateCollectionButtonBadge();
    dispatchCollectionChanged({ hiddenToggledUuid: uuid, hidden: targetHidden });
    if (isPanelOpen) {
        renderPanelBody();
    }

    if (options.skipBackend || typeof fetchImpl !== 'function') {
        return { success: true, id: uuid, hidden: targetHidden, localOnly: true };
    }

    try {
        const payloadB64 = encodePayloadB64Url({ uuid, hidden: targetHidden });
        const url = `${API_BASE}?action=set_favorite_hidden&nocache=1&_t=${Date.now()}&payload_b64=${encodeURIComponent(payloadB64)}`;
        const res = await fetchImpl(url);
        const data = await res.json();
        if (data && data.success && data.collections && mutationSeq === opSeq) {
            saveLocalCollections(data.collections);
            updateCollectionButtonBadge();
            if (isPanelOpen) {
                renderPanelBody();
            } else {
                renderPanelHeaderActions();
            }
        }
        return data || { success: true, id: uuid, hidden: targetHidden };
    } catch (err) {
        return { success: false, error: err?.message || String(err), id: uuid };
    }
}

export async function uncollectConversation(rawUuid, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const uuid = normalizeUuid(rawUuid);
    if (!uuid) {
        return { success: false, error: 'Invalid uuid' };
    }

    const nowIso = new Date().toISOString();
    mutationSeq++;
    const opSeq = mutationSeq;

    if (activatedFromPanelUuid === uuid) {
        activatedFromPanelUuid = null;
        activationConfirmed = false;
    }
    sessionRunningCollectedIds.delete(uuid);
    autoExpandedPinnedForIds.delete(uuid);

    const nextFavorites = collectionsState.favorites.filter(item => item.id !== uuid);
    enrichedItems = enrichedItems.filter(item => item.id !== uuid);

    saveLocalCollections({
        ...collectionsState,
        updatedAt: nowIso,
        favorites: nextFavorites,
    });
    syncSidebarRowsVisibility();

    if (!options.silentEvent) {
        dispatchCollectionChanged({ removedUuid: uuid });
    }
    if (isPanelOpen) {
        renderPanelBody();
    }

    if (options.skipBackend || typeof fetchImpl !== 'function') {
        return { success: true, removed: true, id: uuid };
    }

    try {
        const url = `${API_BASE}?action=remove&uuid=${encodeURIComponent(uuid)}&nocache=1&_t=${Date.now()}`;
        const res = await fetchImpl(url);
        const data = await res.json();
        if (data && data.success && data.collections && mutationSeq === opSeq) {
            saveLocalCollections(data.collections);
            syncSidebarRowsVisibility();
        }
        if (isPanelOpen && !options.skipRefresh) {
            fetchAndRenderCollectionList();
        }
        return data || { success: true, id: uuid };
    } catch (err) {
        return { success: false, error: err?.message || String(err), id: uuid };
    }
}

async function importAllPinnedConversations() {
    const candidates = collectUncollectedPinnedRows();
    if (candidates.length === 0) return;

    const nowIso = new Date().toISOString();
    mutationSeq++;
    const opSeq = mutationSeq;

    const merged = collectionsState.favorites.slice();
    const seen = new Set(merged.map(f => f.id));
    for (const item of candidates) {
        if (!item.uuid || seen.has(item.uuid)) continue;
        seen.add(item.uuid);
        merged.unshift({
            id: item.uuid,
            title: item.title || '',
            project: item.project || '',
            note: '',
            addedAt: nowIso,
        });
    }

    saveLocalCollections({
        ...collectionsState,
        updatedAt: nowIso,
        favorites: merged,
    });
    syncSidebarRowsVisibility();
    dispatchCollectionChanged({ importedCount: candidates.length });
    renderPanelBody();

    if (typeof globalThis.fetch === 'function') {
        try {
            const payloadB64 = encodePayloadB64Url({
                favorites: merged,
            });
            const url = `${API_BASE}?action=save&nocache=1&_t=${Date.now()}&payload_b64=${encodeURIComponent(payloadB64)}`;
            const res = await globalThis.fetch(url);
            const data = await res.json();
            if (data && data.success && data.collections && mutationSeq === opSeq) {
                saveLocalCollections(data.collections);
                syncSidebarRowsVisibility();
            }
        } catch (_err) {}
    }

    if (isPanelOpen) {
        fetchAndRenderCollectionList();
    }
}

function collectUncollectedPinnedRows() {
    if (typeof document === 'undefined') return [];
    const results = [];
    const seen = new Set();

    const pinnedRows = document.querySelectorAll(`${SIDEBAR_ROW_SELECTOR}[data-pinned="true"]`);
    for (const row of pinnedRows) {
        const meta = extractRowMetadata(row);
        if (!meta || !meta.uuid || seen.has(meta.uuid) || favoritesSet.has(meta.uuid)) continue;
        seen.add(meta.uuid);
        results.push(meta);
    }

    const { ids } = collectPinnedUuids();
    for (const uuid of ids) {
        if (seen.has(uuid) || favoritesSet.has(uuid)) continue;
        seen.add(uuid);
        let project = '';
        let title = '';
        try {
            const store = findReduxStore();
            const state = store && typeof store.getState === 'function' ? store.getState() : null;
            if (state) {
                project = resolveProjectFromReduxState(state, uuid) || '';
                const sum = state.trajectorySummaries?.summaries?.[uuid] || state.trajectorySummaries?.externalSummaries?.[uuid];
                if (sum && typeof sum.title === 'string') {
                    title = sum.title.trim();
                }
            }
        } catch (_err) {}
        results.push({
            uuid,
            title,
            project,
            isPinned: true,
            rowEl: null,
        });
    }

    return results;
}

function tryReactNavigate(targetPath) {
    if (typeof cachedReactNavigate === 'function') {
        try {
            cachedReactNavigate(targetPath);
            return true;
        } catch (_e) {
            cachedReactNavigate = null;
        }
    }

    const candidateNodes = [
        document.querySelector('[data-testid="new-conversation-button"]'),
        document.querySelector('[data-testid="history-button"]'),
        document.querySelector('nav a[href^="/"]'),
        document.querySelector('aside a[href^="/"]'),
        document.querySelector('#root'),
    ].filter(Boolean);

    for (const node of candidateNodes) {
        const fiberKey = Object.keys(node).find(k => k.startsWith('__reactFiber$'));
        if (!fiberKey) continue;

        let curr = node[fiberKey];
        let depth = 0;
        while (curr && depth < 35) {
            if (curr.memoizedProps) {
                const props = curr.memoizedProps;
                if (typeof props.navigate === 'function') {
                    cachedReactNavigate = props.navigate;
                    try { cachedReactNavigate(targetPath); return true; } catch (_e) {}
                }
                if (props.router && typeof props.router.navigate === 'function') {
                    cachedReactNavigate = (p) => props.router.navigate(p);
                    try { cachedReactNavigate(targetPath); return true; } catch (_e) {}
                }
                if (props.value && props.value.navigator && typeof props.value.navigator.push === 'function') {
                    cachedReactNavigate = (p) => props.value.navigator.push(p);
                    try { cachedReactNavigate(targetPath); return true; } catch (_e) {}
                }
            }

            if (curr.dependencies && curr.dependencies.firstContext) {
                let ctx = curr.dependencies.firstContext;
                let guard = 0;
                while (ctx && guard < 30) {
                    const val = ctx.memoizedValue;
                    if (val) {
                        if (typeof val.navigate === 'function') {
                            cachedReactNavigate = val.navigate;
                            try { cachedReactNavigate(targetPath); return true; } catch (_e) {}
                        }
                        if (val.navigator && typeof val.navigator.push === 'function') {
                            cachedReactNavigate = (p) => val.navigator.push(p);
                            try { cachedReactNavigate(targetPath); return true; } catch (_e) {}
                        }
                        if (val.router && typeof val.router.navigate === 'function') {
                            cachedReactNavigate = (p) => val.router.navigate(p);
                            try { cachedReactNavigate(targetPath); return true; } catch (_e) {}
                        }
                    }
                    ctx = ctx.next;
                    guard++;
                }
            }

            curr = curr.return;
            depth++;
        }
    }

    return false;
}

function scrollSidebarRowIntoView(targetPath) {
    if (typeof document === 'undefined') return;
    const links = document.querySelectorAll(`.bg-sidebar a[href="${targetPath}"], a[href="${targetPath}"]`);
    for (const link of links) {
        if (link.closest(`#${PANEL_ID}`) || link.closest('#leviosa-history-view')) continue;
        const row = link.closest(SIDEBAR_ROW_SELECTOR) || link;
        if (typeof row.scrollIntoView === 'function') {
            row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
        break;
    }
}

export function navigateToConversation(convoId) {
    const uuid = normalizeUuid(convoId);
    if (!uuid || typeof window === 'undefined') return;
    const targetPath = `/c/${uuid}`;

    if (window.location?.pathname === targetPath) {
        setTimeout(() => scrollSidebarRowIntoView(targetPath), 40);
        return;
    }

    // 1. Prefer TanStack Router
    if (window.__TSR_ROUTER__ && typeof window.__TSR_ROUTER__.navigate === 'function') {
        try {
            window.__TSR_ROUTER__.navigate({ to: targetPath });
            setTimeout(() => scrollSidebarRowIntoView(targetPath), 80);
            return;
        } catch (_err) {}
    }

    // 2. Fallback: Sidebar link click
    if (typeof document !== 'undefined') {
        const links = document.querySelectorAll(`.bg-sidebar a[href="${targetPath}"], a[href="${targetPath}"]`);
        for (const link of links) {
            if (link.closest(`#${PANEL_ID}`) || link.closest('#leviosa-history-view')) continue;
            link.click();
            const row = link.closest(SIDEBAR_ROW_SELECTOR) || link;
            if (typeof row.scrollIntoView === 'function') {
                row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
            return;
        }
    }

    // 3. Fallback: React Fiber navigate
    if (tryReactNavigate(targetPath)) {
        setTimeout(() => scrollSidebarRowIntoView(targetPath), 80);
        return;
    }

    // 4. Fallback: HTML5 history.pushState + popstate
    try {
        window.history.pushState(null, '', targetPath);
        if (typeof PopStateEvent === 'function') {
            window.dispatchEvent(new PopStateEvent('popstate'));
        }
        setTimeout(() => scrollSidebarRowIntoView(targetPath), 80);
    } catch (_e) {}
}

export function activateConversationFromPanel(rawUuid) {
    const uuid = normalizeUuid(rawUuid);
    if (!uuid) return;

    activatedFromPanelUuid = uuid;
    activationConfirmed = false;
    activationStartedAt = Date.now();
    syncSidebarRowsVisibility();
    toggleCollectionPanel(false);
    navigateToConversation(uuid);
    // Re-sync after synchronous/async route updates
    syncSidebarRowsVisibility();
}

const COLLECTION_PANEL_CSS = `
        [data-testid="conversation-row-sidebar"][data-leviosa-collected="true"]:not([data-selected="true"]):not([data-leviosa-collection-active="true"]):not([data-leviosa-collection-running="true"]) {
            display: none !important;
        }

        #leviosa-history-row,
        #leviosa-history-row *,
        #leviosa-collection-button,
        #leviosa-collection-button *,
        #${PANEL_ID},
        #${PANEL_ID} *,
        #${TAG_POPOVER_ID},
        #${TAG_POPOVER_ID} *,
        [data-testid="${COLLECT_MENU_ITEM_TESTID}"],
        [data-testid="${COLLECT_MENU_ITEM_TESTID}"] * {
            -webkit-app-region: no-drag !important;
            app-region: no-drag !important;
        }

        [data-testid="${COLLECT_MENU_ITEM_TESTID}"] {
            pointer-events: auto !important;
            cursor: pointer !important;
        }

        [data-testid="${COLLECT_MENU_ITEM_TESTID}"]:hover {
            background-color: var(--secondary, rgba(255, 255, 255, 0.08)) !important;
            color: var(--foreground, #ffffff) !important;
        }

        #${PANEL_ID} {
            position: fixed;
            z-index: 99997;
            display: none;
            flex-direction: column;
            background: transparent !important;
            border-top: 1px solid rgba(255, 255, 255, 0.08);
            border-right: 1px solid rgba(255, 255, 255, 0.10);
            border-radius: 0 8px 0 0;
            box-shadow: inset 1px 0 0 0 rgba(255, 255, 255, 0.05), 8px 0 28px rgba(0, 0, 0, 0.35);
            color: #e5e7eb;
            overflow: hidden;
            font-family: inherit;
        }

        #${PANEL_ID} .lcp-bg-layer {
            position: absolute;
            top: -40px;
            left: 0;
            width: 100vw;
            height: 100vh;
            background-image:
                linear-gradient(
                    color-mix(in srgb, var(--my-custom-theme-color, #1e1e1e) 75%, transparent),
                    color-mix(in srgb, var(--my-custom-theme-color, #1e1e1e) 75%, transparent)
                ),
                linear-gradient(135deg, transparent 0%, rgba(0, 0, 0, 0.05) 40%),
                var(--antigravity-bg) !important;
            background-size: cover !important;
            background-position: center !important;
            background-repeat: no-repeat !important;
            pointer-events: none;
            z-index: 0;
        }

        #${PANEL_ID} .lcp-header {
            position: relative;
            z-index: 1;
            display: flex;
            flex-direction: column;
            gap: 7px;
            padding: 10px 10px 9px 10px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            background: rgba(255, 255, 255, 0.02);
        }

        #${PANEL_ID} .lcp-title-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
        }

        #${PANEL_ID} .lcp-title {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            font-size: 12.5px;
            font-weight: 600;
            color: #f9fafb;
            user-select: none;
            min-width: 0;
        }

        #${PANEL_ID} .lcp-close-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 22px;
            height: 22px;
            border-radius: 6px;
            border: 1px solid transparent;
            background: transparent;
            color: rgba(156, 163, 175, 0.85);
            cursor: pointer;
            flex-shrink: 0;
            transition: background-color 0.12s ease, color 0.12s ease;
        }

        #${PANEL_ID} .lcp-close-btn:hover {
            background: rgba(255, 255, 255, 0.10);
            color: #ffffff;
        }

        #${PANEL_ID} .lcp-count-pill {
            font-size: 10.5px;
            line-height: 1;
            padding: 2px 6px;
            border-radius: 9999px;
            background: rgba(245, 158, 11, 0.16);
            color: rgb(251, 191, 36);
            border: 1px solid rgba(245, 158, 11, 0.32);
            font-weight: 600;
        }

        #${PANEL_ID} .lcp-actions-row {
            display: flex;
            align-items: center;
            gap: 6px;
            width: 100%;
        }

        #${PANEL_ID} .lcp-action-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex: 1 1 0;
            min-width: 0;
            gap: 4px;
            height: 25px;
            padding: 0 7px;
            border-radius: 7px;
            font-size: 11px;
            font-weight: 500;
            cursor: pointer;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            border: 1px solid rgba(255, 255, 255, 0.14);
            background: rgba(255, 255, 255, 0.06);
            color: #e5e7eb;
            transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
        }

        #${PANEL_ID} .lcp-action-btn:hover:not(:disabled) {
            background: rgba(255, 255, 255, 0.12);
            border-color: rgba(255, 255, 255, 0.26);
            color: #ffffff;
        }

        #${PANEL_ID} .lcp-action-btn:disabled {
            opacity: 0.45;
            cursor: not-allowed;
        }

        #${PANEL_ID} .lcp-action-btn.is-primary {
            background: rgba(245, 158, 11, 0.16);
            border-color: rgba(245, 158, 11, 0.36);
            color: rgb(253, 224, 71);
        }

        #${PANEL_ID} .lcp-action-btn.is-primary:hover:not(:disabled) {
            background: rgba(245, 158, 11, 0.28);
            border-color: rgba(245, 158, 11, 0.55);
            color: #ffffff;
        }

        #${PANEL_ID} .lcp-search-wrap {
            position: relative;
            display: flex;
            align-items: center;
        }

        #${PANEL_ID} .lcp-search-icon {
            position: absolute;
            left: 9px;
            color: rgba(156, 163, 175, 0.8);
            pointer-events: none;
        }

        #${PANEL_ID} .lcp-search-input {
            width: 100%;
            height: 30px;
            padding: 0 10px 0 28px;
            border-radius: 8px;
            border: 1px solid rgba(255, 255, 255, 0.12);
            background: rgba(0, 0, 0, 0.28);
            color: #f3f4f6;
            font-size: 12px;
            outline: none;
            transition: border-color 0.15s ease, background-color 0.15s ease;
        }

        #${PANEL_ID} .lcp-search-input:focus {
            border-color: rgba(245, 158, 11, 0.55);
            background: rgba(0, 0, 0, 0.42);
        }

        #${PANEL_ID} .lcp-search-input::placeholder {
            color: rgba(156, 163, 175, 0.65);
        }

        #${PANEL_ID} .lcp-list {
            position: relative;
            z-index: 1;
            flex: 1 1 auto;
            overflow-y: auto;
            padding: 6px;
            display: flex;
            flex-direction: column;
            gap: 3px;
            overscroll-behavior: contain;
            scrollbar-width: thin;
            scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
        }

        #${PANEL_ID} .lcp-list::-webkit-scrollbar {
            width: 5px;
        }
        #${PANEL_ID} .lcp-list::-webkit-scrollbar-thumb {
            background: rgba(255, 255, 255, 0.18);
            border-radius: 9999px;
        }

        #${PANEL_ID} .lcp-item {
            position: relative;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            padding: 6px 8px;
            border-radius: 7px;
            cursor: pointer;
            border: 1px solid transparent;
            transition: background-color 0.12s ease, border-color 0.12s ease;
        }

        #${PANEL_ID} .lcp-item:hover {
            background: rgba(255, 255, 255, 0.08);
            border-color: rgba(255, 255, 255, 0.08);
        }

        #${PANEL_ID} .lcp-item.is-active {
            background: rgba(245, 158, 11, 0.12);
            border-color: rgba(245, 158, 11, 0.30);
        }

        #${PANEL_ID} .lcp-item-main {
            min-width: 0;
            flex: 1 1 auto;
            display: flex;
            flex-direction: column;
            gap: 3px;
        }

        #${PANEL_ID} .lcp-item-top {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
        }

        #${PANEL_ID} .lcp-dot {
            width: 7px;
            height: 7px;
            border-radius: 9999px;
            flex-shrink: 0;
            background-color: rgba(156, 163, 175, 0.65);
        }

        #${PANEL_ID} .lcp-item-title {
            font-size: 12.5px;
            font-weight: 500;
            color: #f3f4f6;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        #${PANEL_ID} .lcp-item-meta {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
            padding-left: 13px;
            font-size: 11px;
            color: rgba(156, 163, 175, 0.85);
        }

        #${PANEL_ID} .lcp-project-badge {
            padding: 1px 6px;
            border-radius: 9999px;
            background: rgba(255, 255, 255, 0.07);
            border: 1px solid rgba(255, 255, 255, 0.12);
            color: rgba(229, 231, 235, 0.9);
            font-size: 10px;
            line-height: 1.35;
            max-width: 140px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        #${PANEL_ID} .lcp-pill {
            font-size: 10px;
            line-height: 1.35;
            padding: 1px 6px;
            border-radius: 9999px;
            white-space: nowrap;
            display: inline-flex;
            align-items: center;
            gap: 3px;
            flex-shrink: 0;
        }

        #${PANEL_ID} .lcp-pill-running {
            background: rgba(245, 158, 11, 0.16);
            color: rgb(251, 191, 36);
            border: 1px solid rgba(245, 158, 11, 0.34);
        }

        #${PANEL_ID} .lcp-pill-archived {
            background: rgba(148, 163, 184, 0.14);
            color: rgb(203, 213, 225);
            border: 1px solid rgba(148, 163, 184, 0.28);
        }

        #${PANEL_ID} .lcp-pill-cold {
            background: rgba(56, 189, 248, 0.12);
            color: rgb(125, 211, 252);
            border: 1px solid rgba(56, 189, 248, 0.28);
        }

        #${PANEL_ID} .lcp-pill-deep {
            background: rgba(168, 85, 247, 0.12);
            color: rgb(216, 180, 254);
            border: 1px solid rgba(168, 85, 247, 0.28);
        }

        #${PANEL_ID} .lcp-pill-tag {
            background: rgba(45, 212, 191, 0.14);
            color: rgb(153, 246, 228);
            border: 1px solid rgba(45, 212, 191, 0.34);
            max-width: 120px;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        #${PANEL_ID} .lcp-pill-tag.is-verify {
            background: rgba(245, 158, 11, 0.18);
            color: rgb(253, 224, 71);
            border: 1px solid rgba(245, 158, 11, 0.44);
        }

        #${PANEL_ID} .lcp-item-actions {
            display: none;
            align-items: center;
            gap: 4px;
            flex-shrink: 0;
        }

        #${PANEL_ID} .lcp-item:hover .lcp-item-actions,
        #${PANEL_ID} .lcp-item:focus-within .lcp-item-actions {
            display: inline-flex;
        }

        #${PANEL_ID} .lcp-row-action-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            width: 22px;
            height: 22px;
            padding: 0;
            border-radius: 6px;
            border: 1px solid rgba(255, 255, 255, 0.12);
            background: rgba(255, 255, 255, 0.06);
            color: rgba(156, 163, 175, 0.92);
            cursor: pointer;
            transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
        }

        #${PANEL_ID} .lcp-tag-btn.has-tag {
            color: rgb(253, 224, 71);
            border-color: rgba(245, 158, 11, 0.38);
            background: rgba(245, 158, 11, 0.12);
        }

        #${PANEL_ID} .lcp-tag-btn:hover {
            background: rgba(56, 189, 248, 0.18);
            border-color: rgba(56, 189, 248, 0.42);
            color: rgb(186, 230, 253);
        }

        #${PANEL_ID} .lcp-hide-btn:hover {
            background: rgba(245, 158, 11, 0.18);
            border-color: rgba(245, 158, 11, 0.42);
            color: rgb(253, 224, 71);
        }

        #${PANEL_ID} .lcp-remove-btn:hover {
            background: rgba(239, 68, 68, 0.20);
            border-color: rgba(239, 68, 68, 0.42);
            color: rgb(252, 165, 165);
        }

        #${PANEL_ID} .lcp-empty-visible {
            padding: 14px 10px 8px 10px;
            text-align: center;
            font-size: 11px;
            color: rgba(156, 163, 175, 0.72);
        }

        #${PANEL_ID} .lcp-hidden-divider {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 8px 6px 6px 6px;
            margin-top: 4px;
            cursor: pointer;
            user-select: none;
            color: rgba(156, 163, 175, 0.78);
            font-size: 11px;
            transition: color 0.12s ease;
        }

        #${PANEL_ID} .lcp-hidden-divider:hover {
            color: #e5e7eb;
        }

        #${PANEL_ID} .lcp-hidden-line {
            flex: 1 1 auto;
            height: 1px;
            background: rgba(255, 255, 255, 0.10);
        }

        #${PANEL_ID} .lcp-hidden-label {
            flex-shrink: 0;
            white-space: nowrap;
            letter-spacing: 0.01em;
        }

        #${PANEL_ID} .lcp-hidden-list {
            display: flex;
            flex-direction: column;
            gap: 3px;
        }

        #${PANEL_ID} .lcp-item.is-hidden {
            opacity: 0.78;
        }

        #${PANEL_ID} .lcp-item.is-hidden:hover {
            opacity: 1;
        }

        #${PANEL_ID} .lcp-empty {
            padding: 28px 16px;
            text-align: center;
            font-size: 12px;
            color: rgba(156, 163, 175, 0.75);
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 6px;
        }

        #${TAG_POPOVER_ID} {
            position: fixed;
            z-index: 100001;
            width: 196px;
            padding: 8px;
            border-radius: 9px;
            border: 1px solid rgba(255, 255, 255, 0.14);
            background: rgba(20, 22, 28, 0.94);
            backdrop-filter: blur(18px) saturate(140%);
            -webkit-backdrop-filter: blur(18px) saturate(140%);
            box-shadow: 0 12px 30px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.08);
            display: flex;
            flex-direction: column;
            gap: 6px;
            color: #e5e7eb;
            font-family: inherit;
        }

        #${TAG_POPOVER_ID} .lcp-tag-popover-presets {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
        }

        #${TAG_POPOVER_ID} .lcp-tag-preset-btn,
        #${TAG_POPOVER_ID} .lcp-tag-clear-btn,
        #${TAG_POPOVER_ID} .lcp-tag-save-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            height: 24px;
            padding: 0 8px;
            border-radius: 6px;
            font-size: 11px;
            font-weight: 500;
            cursor: pointer;
            border: 1px solid rgba(255, 255, 255, 0.14);
            background: rgba(255, 255, 255, 0.06);
            color: #e5e7eb;
            white-space: nowrap;
            transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
        }

        #${TAG_POPOVER_ID} .lcp-tag-preset-btn:hover {
            background: rgba(245, 158, 11, 0.18);
            border-color: rgba(245, 158, 11, 0.42);
            color: rgb(253, 224, 71);
        }

        #${TAG_POPOVER_ID} .lcp-tag-preset-btn.is-active {
            background: rgba(245, 158, 11, 0.24);
            border-color: rgba(245, 158, 11, 0.58);
            color: rgb(254, 240, 138);
        }

        #${TAG_POPOVER_ID} .lcp-tag-clear-btn {
            color: rgba(209, 213, 219, 0.85);
            background: rgba(255, 255, 255, 0.04);
        }

        #${TAG_POPOVER_ID} .lcp-tag-clear-btn:hover {
            background: rgba(239, 68, 68, 0.20);
            border-color: rgba(239, 68, 68, 0.44);
            color: rgb(252, 165, 165);
        }

        #${TAG_POPOVER_ID} .lcp-tag-input-row {
            display: flex;
            align-items: center;
            gap: 5px;
        }

        #${TAG_POPOVER_ID} .lcp-tag-input {
            flex: 1 1 auto;
            min-width: 0;
            height: 24px;
            padding: 0 7px;
            border-radius: 6px;
            border: 1px solid rgba(255, 255, 255, 0.14);
            background: rgba(0, 0, 0, 0.36);
            color: #f3f4f6;
            font-size: 11px;
            outline: none;
        }

        #${TAG_POPOVER_ID} .lcp-tag-input:focus {
            border-color: rgba(245, 158, 11, 0.55);
            background: rgba(0, 0, 0, 0.52);
        }

        #${TAG_POPOVER_ID} .lcp-tag-input::placeholder {
            color: rgba(156, 163, 175, 0.65);
        }

        #${TAG_POPOVER_ID} .lcp-tag-save-btn {
            flex-shrink: 0;
            padding: 0 7px;
            background: rgba(45, 212, 191, 0.14);
            border-color: rgba(45, 212, 191, 0.36);
            color: rgb(153, 246, 228);
        }

        #${TAG_POPOVER_ID} .lcp-tag-save-btn:hover {
            background: rgba(45, 212, 191, 0.26);
            border-color: rgba(45, 212, 191, 0.55);
            color: #ffffff;
        }
    `;

/**
 * BUGFIX (Task #126 — Style Cache Preservation):
 * 1. Problem Fixed: Unconditionally rewriting `styleEl.textContent` invalidated the document
 *    CSS stylesheet cache whenever `ensureStyles()` was re-invoked (e.g. toggling the panel).
 * 2. Resolution Method: Hoist stylesheet text into `COLLECTION_PANEL_CSS` and apply it once,
 *    skipping subsequent writes when `dataset.leviosaCssApplied === '1'` or text already matches.
 * 3. Caveats: If the `<style>` tag is removed during SPA navigation, a fresh tag is recreated
 *    and styled once automatically.
 */
function ensureStyles() {
    if (typeof document === 'undefined') return;
    let styleEl = document.getElementById(STYLE_ID);
    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = STYLE_ID;
        styleEl.textContent = COLLECTION_PANEL_CSS;
        if (styleEl.dataset) {
            styleEl.dataset.leviosaCssApplied = '1';
        }
        (document.head || document.documentElement).appendChild(styleEl);
        return;
    }
    if (styleEl.dataset?.leviosaCssApplied === '1') {
        return;
    }
    if (styleEl.textContent !== COLLECTION_PANEL_CSS) {
        styleEl.textContent = COLLECTION_PANEL_CSS;
    }
    if (styleEl.dataset) {
        styleEl.dataset.leviosaCssApplied = '1';
    }
}

function ensurePanelElement() {
    if (typeof document === 'undefined') return null;
    ensureStyles();

    const existing = document.getElementById(PANEL_ID);
    if (existing) {
        panelEl = existing;
        return panelEl;
    }

    const el = document.createElement('div');
    el.id = PANEL_ID;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', '对话收藏夹');
    el.innerHTML = `
        <div id="leviosa-collection-bg" class="lcp-bg-layer"></div>
        <div class="lcp-header">
            <div class="lcp-title-row">
                <div class="lcp-title">
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="color: rgb(251, 191, 36); flex-shrink: 0;">
                        <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
                    </svg>
                    <span class="truncate">对话收藏夹</span>
                    <span id="lcp-count-pill" class="lcp-count-pill">0</span>
                </div>
                <button type="button" id="lcp-close-btn" class="lcp-close-btn" title="关闭收藏夹 (Esc)" aria-label="关闭收藏夹">
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M18 6 6 18"></path>
                        <path d="m6 6 12 12"></path>
                    </svg>
                </button>
            </div>
            <div class="lcp-actions-row">
                <button type="button" id="lcp-collect-current-btn" class="lcp-action-btn is-primary" title="收藏当前会话">+ 收藏当前</button>
                <button type="button" id="lcp-import-pinned-btn" class="lcp-action-btn" title="将侧边栏已 Pin 但未收藏的会话导入收藏夹">导入已 Pin (0)</button>
            </div>
            <div class="lcp-search-wrap">
                <svg class="lcp-search-icon" xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <circle cx="11" cy="11" r="8"></circle>
                    <path d="m21 21-4.3-4.3"></path>
                </svg>
                <input type="text" id="lcp-search-input" class="lcp-search-input" placeholder="搜索收藏会话..." value="">
            </div>
        </div>
        <div id="lcp-list" class="lcp-list"></div>
    `;

    document.body.appendChild(el);
    panelEl = el;

    const closeBtn = el.querySelector('#lcp-close-btn');
    if (closeBtn) {
        closeBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleCollectionPanel(false);
        });
    }

    const searchInput = el.querySelector('#lcp-search-input');
    searchInput.addEventListener('input', (e) => {
        searchQuery = String(e.target.value || '').trim();
        renderPanelBody();
    });

    const collectCurrentBtn = el.querySelector('#lcp-collect-current-btn');
    collectCurrentBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const meta = resolveCurrentConversationMeta();
        if (!meta || !meta.uuid) return;
        collectCurrentBtn.disabled = true;
        try {
            await collectConversation({
                id: meta.uuid,
                title: meta.title,
                project: meta.project,
            });
        } finally {
            renderPanelHeaderActions();
        }
    });

    const importPinnedBtn = el.querySelector('#lcp-import-pinned-btn');
    importPinnedBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        importPinnedBtn.disabled = true;
        try {
            await importAllPinnedConversations();
        } finally {
            renderPanelHeaderActions();
        }
    });

    const listEl = el.querySelector('#lcp-list');
    if (listEl) {
        listEl.addEventListener('scroll', () => {
            if (activeTagPopoverEl) {
                closeTagPopover();
            }
        }, { passive: true });
    }

    return panelEl;
}

function positionPanel() {
    if (!panelEl || typeof document === 'undefined' || typeof window === 'undefined') return;

    const dragBar = document.querySelector('div.shrink-0[style*="app-region: drag"], [style*="app-region: drag"]');
    let topBase = 40;
    if (dragBar) {
        const r = dragBar.getBoundingClientRect();
        if (r.height > 20 && r.bottom > 20 && r.bottom < 80) {
            topBase = r.bottom;
        }
    }

    const sidebar = document.querySelector('nav, aside, [data-testid="sidebar"], .bg-sidebar');
    let leftBase = 0;
    let widthBase = 256;
    let bottomBase = window.innerHeight;
    if (sidebar) {
        const r = sidebar.getBoundingClientRect();
        if (r.width > 150 && r.width < window.innerWidth * 0.5) {
            leftBase = Math.max(0, r.left);
            widthBase = r.width;
            if (r.bottom > topBase + 100) {
                bottomBase = r.bottom;
            }
        }
    }

    const top = Math.round(topBase);
    const left = Math.round(leftBase);
    const width = Math.round(Math.min(widthBase, Math.max(220, window.innerWidth - left)));
    const height = Math.max(240, Math.round(bottomBase - top));

    panelEl.style.top = `${top}px`;
    panelEl.style.left = `${left}px`;
    panelEl.style.width = `${width}px`;
    panelEl.style.height = `${height}px`;
    panelEl.style.maxHeight = `${height}px`;

    const bgLayer = panelEl.querySelector('#leviosa-collection-bg');
    if (bgLayer) {
        bgLayer.style.top = `${-top - (panelEl.clientTop || 0)}px`;
        bgLayer.style.left = `${-left - (panelEl.clientLeft || 0)}px`;
        bgLayer.style.width = '100vw';
        bgLayer.style.height = '100vh';
    }
}

function getDisplayItems() {
    if (enrichedLoaded) {
        const favMap = new Map(collectionsState.favorites.map(fav => [fav.id, fav]));
        return enrichedItems.map(item => {
            const normId = normalizeUuid(item && item.id) || item.id;
            const fav = favMap.get(normId);
            return {
                ...item,
                tag: fav ? normalizeFavoriteTag(fav.tag) : normalizeFavoriteTag(item.tag),
                hidden: fav ? Boolean(fav.hidden) : Boolean(item.hidden),
            };
        });
    }
    return collectionsState.favorites.map(fav => ({
        id: fav.id,
        title: fav.title || 'Untitled Conversation',
        project: fav.project || 'General',
        note: fav.note || '',
        tag: normalizeFavoriteTag(fav.tag),
        addedAt: fav.addedAt,
        hidden: Boolean(fav.hidden),
        isRunning: false,
        archived: false,
        coldArchived: false,
        localEvicted: false,
        relativeTime: '',
    }));
}

/**
 * BUGFIX (Task #126 — Open-Panel Idempotent Header Sync):
 * 1. Problem Fixed: `renderPanelHeaderActions()` runs on every `scheduleDomSync()` tick while
 *    the panel is open and previously overwrote `textContent`, `disabled`, and `title`
 *    unconditionally, generating self-triggered `childList` Text-node mutations inside the panel.
 * 2. Resolution Method: Compare current DOM state before every `textContent`, `disabled`, and
 *    `title` assignment so identical ticks produce zero DOM mutations.
 * 3. Caveats: Keep any newly added header action badges/buttons guarded with equality checks.
 */
function renderPanelHeaderActions() {
    if (!panelEl) return;
    const countPill = panelEl.querySelector('#lcp-count-pill');
    const collectCurrentBtn = panelEl.querySelector('#lcp-collect-current-btn');
    const importPinnedBtn = panelEl.querySelector('#lcp-import-pinned-btn');

    if (countPill) {
        const nextCountText = String(getVisibleCollectionCount());
        if (countPill.textContent !== nextCountText) {
            countPill.textContent = nextCountText;
        }
    }

    if (collectCurrentBtn) {
        const currentUuid = getCurrentUrlUuid();
        let nextDisabled = false;
        let nextText = '+ 收藏当前';
        let nextTitle = '';
        if (!currentUuid) {
            nextDisabled = true;
            nextText = '+ 收藏当前';
            nextTitle = '当前不在具体会话页面';
        } else if (favoritesSet.has(currentUuid)) {
            nextDisabled = true;
            nextText = '✓ 已收藏当前';
            nextTitle = '当前会话已在收藏夹中';
        } else {
            nextDisabled = false;
            nextText = '+ 收藏当前';
            nextTitle = `收藏当前会话 (${currentUuid.slice(0, 8)})`;
        }
        if (Boolean(collectCurrentBtn.disabled) !== nextDisabled) {
            collectCurrentBtn.disabled = nextDisabled;
        }
        if (collectCurrentBtn.textContent !== nextText) {
            collectCurrentBtn.textContent = nextText;
        }
        if (collectCurrentBtn.title !== nextTitle) {
            collectCurrentBtn.title = nextTitle;
        }
    }

    if (importPinnedBtn) {
        const uncollectedPinned = collectUncollectedPinnedRows();
        const n = uncollectedPinned.length;
        const nextImportText = `导入已 Pin (${n})`;
        const nextImportDisabled = n === 0;
        if (importPinnedBtn.textContent !== nextImportText) {
            importPinnedBtn.textContent = nextImportText;
        }
        if (Boolean(importPinnedBtn.disabled) !== nextImportDisabled) {
            importPinnedBtn.disabled = nextImportDisabled;
        }
    }
}

function applyProjectDotColor(projectName) {
    if (!projectName || projectName === 'General' || !panelEl) return;
    const cached = PROJECT_COLOR_CACHE.get(projectName);
    if (cached !== undefined) {
        if (cached) {
            panelEl.querySelectorAll(`[data-lcp-dot-project="${CSS.escape ? CSS.escape(projectName) : projectName}"]`).forEach(dot => {
                if (dot.style.backgroundColor !== cached) {
                    dot.style.backgroundColor = cached;
                }
            });
        }
        return;
    }

    PROJECT_COLOR_CACHE.set(projectName, null);
    Promise.resolve(fetchThemeColor(projectName)).then(color => {
        PROJECT_COLOR_CACHE.set(projectName, color || null);
        if (!color || !panelEl || !isPanelOpen) return;
        const dots = panelEl.querySelectorAll('[data-lcp-dot-project]');
        for (const dot of dots) {
            if (dot.getAttribute('data-lcp-dot-project') === projectName && dot.style.backgroundColor !== color) {
                dot.style.backgroundColor = color;
            }
        }
    }).catch(() => {});
}

function buildTagSvg() {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"></path><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"></circle></svg>`;
}

export function closeTagPopover() {
    if (activeTagPopoverEl && activeTagPopoverEl.parentElement) {
        activeTagPopoverEl.parentElement.removeChild(activeTagPopoverEl);
    } else if (typeof document !== 'undefined') {
        const orphan = document.getElementById(TAG_POPOVER_ID);
        if (orphan && orphan.parentElement) {
            orphan.parentElement.removeChild(orphan);
        }
    }
    activeTagPopoverEl = null;
    activeTagPopoverAnchor = null;
    activeTagPopoverUuid = null;
}

function positionTagPopover(popoverEl, anchorEl) {
    if (!popoverEl || typeof window === 'undefined') return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const anchorRect = anchorEl && typeof anchorEl.getBoundingClientRect === 'function'
        ? anchorEl.getBoundingClientRect()
        : { left: 16, top: 80, right: 38, bottom: 102, width: 22, height: 22 };
    const popRect = typeof popoverEl.getBoundingClientRect === 'function'
        ? popoverEl.getBoundingClientRect()
        : { width: 196, height: 76 };
    const popW = popRect.width > 0 ? popRect.width : 196;
    const popH = popRect.height > 0 ? popRect.height : 76;

    let left = anchorRect.right - popW;
    if (left < 8) left = anchorRect.left;
    left = Math.max(8, Math.min(left, Math.max(8, vw - popW - 8)));

    let top = anchorRect.bottom + 6;
    if (top + popH > vh - 8) {
        top = Math.max(8, anchorRect.top - popH - 6);
    }

    popoverEl.style.left = `${Math.round(left)}px`;
    popoverEl.style.top = `${Math.round(top)}px`;
}

function openTagPopover(anchorBtn, rawUuid) {
    if (typeof document === 'undefined' || !document.body) return;
    const uuid = normalizeUuid(rawUuid);
    if (!uuid) return;

    if (activeTagPopoverEl && activeTagPopoverUuid === uuid) {
        closeTagPopover();
        return;
    }

    closeTagPopover();
    ensureStyles();

    const fav = collectionsState.favorites.find(item => item.id === uuid);
    if (!fav) return;
    const currentTag = normalizeFavoriteTag(fav.tag);

    const pop = document.createElement('div');
    pop.id = TAG_POPOVER_ID;
    pop.className = 'lcp-tag-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '设置收藏标签');
    pop.style.position = 'fixed';
    pop.style.zIndex = '100001';

    const presetButtonsHtml = PRESET_FAVORITE_TAGS.map(preset => (
        `<button type="button" class="lcp-tag-preset-btn${currentTag === preset ? ' is-active' : ''}" data-lcp-preset-tag="${escapeHtml(preset)}">${escapeHtml(preset)}</button>`
    )).join('');
    const clearButtonHtml = currentTag
        ? `<button type="button" class="lcp-tag-clear-btn" data-lcp-clear-tag="true">清除</button>`
        : '';

    pop.innerHTML = `
        <div class="lcp-tag-popover-presets">
            ${presetButtonsHtml}
            ${clearButtonHtml}
        </div>
        <div class="lcp-tag-input-row">
            <input type="text" class="lcp-tag-input" data-lcp-tag-input="true" maxlength="24" placeholder="自定义标签..." value="${escapeHtml(currentTag)}">
            <button type="button" class="lcp-tag-save-btn" data-lcp-save-tag="true" title="保存标签" aria-label="保存标签">确定</button>
        </div>
    `;

    document.body.appendChild(pop);
    activeTagPopoverEl = pop;
    activeTagPopoverAnchor = anchorBtn;
    activeTagPopoverUuid = uuid;

    positionTagPopover(pop, anchorBtn);

    const inputEl = pop.querySelector('[data-lcp-tag-input="true"]');
    if (inputEl) {
        inputEl.value = currentTag;
    }

    pop.addEventListener('click', (e) => {
        e.stopPropagation();
    });

    pop.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeTagPopover();
        }
    });

    pop.querySelectorAll('[data-lcp-preset-tag]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const preset = btn.getAttribute('data-lcp-preset-tag') || '';
            const nextTag = currentTag === preset ? '' : preset;
            closeTagPopover();
            setFavoriteTag(uuid, nextTag);
        });
    });

    const clearBtn = pop.querySelector('[data-lcp-clear-tag="true"]');
    if (clearBtn) {
        clearBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeTagPopover();
            setFavoriteTag(uuid, '');
        });
    }

    const commitInputTag = () => {
        const nextVal = inputEl ? inputEl.value : '';
        closeTagPopover();
        setFavoriteTag(uuid, nextVal);
    };

    const saveBtn = pop.querySelector('[data-lcp-save-tag="true"]');
    if (saveBtn) {
        saveBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            commitInputTag();
        });
    }

    if (inputEl) {
        inputEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                commitInputTag();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeTagPopover();
            }
        });
        if (typeof inputEl.focus === 'function') {
            try {
                inputEl.focus();
            } catch (_err) {}
        }
    }
}

function buildEyeSvg(isHidden) {
    if (isHidden) {
        return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"></path><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"></path><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"></path><path d="m2 2 20 20"></path></svg>`;
}

function renderPanelBody() {
    if (!panelEl) return;
    renderPanelHeaderActions();

    const listEl = panelEl.querySelector('#lcp-list');
    if (!listEl) return;

    if (activeTagPopoverUuid && !favoritesSet.has(activeTagPopoverUuid)) {
        closeTagPopover();
    }

    const allItems = getDisplayItems();
    const q = searchQuery.toLowerCase();
    const filtered = q
        ? allItems.filter(item => {
            const title = String(item.title || '').toLowerCase();
            const project = String(item.project || '').toLowerCase();
            const note = String(item.note || '').toLowerCase();
            const tag = String(item.tag || '').toLowerCase();
            const id = String(item.id || '').toLowerCase();
            return title.includes(q) || project.includes(q) || note.includes(q) || tag.includes(q) || id.includes(q);
        })
        : allItems;

    if (isListLoading && !enrichedLoaded && filtered.length === 0) {
        listEl.innerHTML = `<div class="lcp-empty">正在加载收藏会话...</div>`;
        return;
    }

    if (lastListError && filtered.length === 0) {
        listEl.innerHTML = `<div class="lcp-empty" style="color: rgb(252, 165, 165);">加载失败: ${escapeHtml(lastListError)}</div>`;
        return;
    }

    if (filtered.length === 0) {
        listEl.innerHTML = q
            ? `<div class="lcp-empty">没有匹配的收藏会话</div>`
            : `<div class="lcp-empty">暂无收藏会话<br><span style="opacity:0.7;">可通过会话菜单 Collect 或上方按钮添加</span></div>`;
        return;
    }

    const activeUrlUuid = getCurrentUrlUuid();
    const renderItemHtml = (item) => {
        const proj = item.project || 'General';
        const cachedColor = PROJECT_COLOR_CACHE.get(proj) || '';
        const isCurrent = activeUrlUuid === item.id;
        const isHidden = Boolean(item.hidden);
        const tag = normalizeFavoriteTag(item.tag);
        const tagPillHtml = tag
            ? `<span class="lcp-pill lcp-pill-tag${tag === '待验证' ? ' is-verify' : ''}" title="${escapeHtml(tag)}">${escapeHtml(tag)}</span>`
            : '';
        const statusPills = [];
        if (item.isRunning) {
            statusPills.push(`<span class="lcp-pill lcp-pill-running">Running</span>`);
        }
        if (item.coldArchived) {
            if (item.localEvicted) {
                statusPills.push(`<span class="lcp-pill lcp-pill-cold">☁️ 115</span>`);
            } else {
                statusPills.push(`<span class="lcp-pill lcp-pill-deep">📦 Deep</span>`);
            }
        } else if (item.archived) {
            statusPills.push(`<span class="lcp-pill lcp-pill-archived">Archived</span>`);
        }

        return `
            <div class="lcp-item ${isCurrent ? 'is-active' : ''} ${isHidden ? 'is-hidden' : ''}" data-lcp-uuid="${escapeHtml(item.id)}">
                <div class="lcp-item-main">
                    <div class="lcp-item-top">
                        <span class="lcp-dot" data-lcp-dot-project="${escapeHtml(proj)}" style="${cachedColor ? `background-color:${escapeHtml(cachedColor)};` : ''}"></span>
                        <span class="lcp-item-title" title="${escapeHtml(item.title || item.id)}">${escapeHtml(item.title || 'Untitled Conversation')}</span>
                    </div>
                    <div class="lcp-item-meta">
                        <span class="lcp-project-badge" title="${escapeHtml(proj)}">${escapeHtml(proj)}</span>
                        ${tagPillHtml}
                        ${item.relativeTime ? `<span>${escapeHtml(item.relativeTime)}</span>` : ''}
                        ${statusPills.join('')}
                    </div>
                </div>
                <div class="lcp-item-actions">
                    <button type="button" class="lcp-row-action-btn lcp-tag-btn${tag ? ' has-tag' : ''}" data-lcp-edit-tag="${escapeHtml(item.id)}" title="${tag ? `修改标签: ${escapeHtml(tag)}` : '添加标签'}" aria-label="设置标签">${buildTagSvg()}</button>
                    <button type="button" class="lcp-row-action-btn lcp-hide-btn" data-lcp-toggle-hidden="${escapeHtml(item.id)}" data-lcp-is-hidden="${isHidden ? 'true' : 'false'}" title="${isHidden ? '取消隐藏收藏' : '隐藏收藏（不计入数量，长期收纳）'}" aria-label="${isHidden ? '取消隐藏收藏' : '隐藏收藏'}">${buildEyeSvg(isHidden)}</button>
                    <button type="button" class="lcp-row-action-btn lcp-remove-btn" data-lcp-remove="${escapeHtml(item.id)}" title="从收藏夹移出" aria-label="从收藏夹移出">
                        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M18 6 6 18"></path>
                            <path d="m6 6 12 12"></path>
                        </svg>
                    </button>
                </div>
            </div>
        `;
    };

    const visibleFiltered = filtered.filter(item => !item.hidden);
    const hiddenFiltered = filtered.filter(item => Boolean(item.hidden));
    const showHidden = Boolean(isHiddenSectionExpanded || q);

    const htmlParts = [];
    if (visibleFiltered.length > 0) {
        htmlParts.push(visibleFiltered.map(renderItemHtml).join(''));
    } else if (hiddenFiltered.length > 0 && !q) {
        htmlParts.push(`<div class="lcp-empty-visible">当前列表收藏均已隐藏，可在下方展开查看</div>`);
    }

    if (hiddenFiltered.length > 0) {
        htmlParts.push(`
            <div id="lcp-hidden-divider" class="lcp-hidden-divider" data-lcp-toggle-hidden-drawer="true" role="button" tabindex="0" aria-expanded="${showHidden ? 'true' : 'false'}">
                <div class="lcp-hidden-line"></div>
                <span class="lcp-hidden-label">Hidden (${hiddenFiltered.length})</span>
                <div class="lcp-hidden-line"></div>
            </div>
        `);
        if (showHidden) {
            htmlParts.push(`<div id="lcp-hidden-list" class="lcp-hidden-list">${hiddenFiltered.map(renderItemHtml).join('')}</div>`);
        }
    }

    listEl.innerHTML = htmlParts.join('');

    const seenProjects = new Set();
    for (const item of filtered) {
        const proj = item.project || 'General';
        if (!seenProjects.has(proj)) {
            seenProjects.add(proj);
            applyProjectDotColor(proj);
        }
    }

    listEl.querySelectorAll('.lcp-item').forEach(rowEl => {
        rowEl.addEventListener('click', (e) => {
            if (e.target.closest('[data-lcp-remove], [data-lcp-toggle-hidden], [data-lcp-edit-tag]')) return;
            e.preventDefault();
            e.stopPropagation();
            const uuid = rowEl.getAttribute('data-lcp-uuid');
            if (uuid) {
                activateConversationFromPanel(uuid);
            }
        });
    });

    listEl.querySelectorAll('[data-lcp-edit-tag]').forEach(btnEl => {
        btnEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const uuid = btnEl.getAttribute('data-lcp-edit-tag');
            if (uuid) {
                openTagPopover(btnEl, uuid);
            }
        });
    });

    listEl.querySelectorAll('[data-lcp-toggle-hidden]').forEach(btnEl => {
        btnEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const uuid = btnEl.getAttribute('data-lcp-toggle-hidden');
            if (uuid) {
                toggleFavoriteHidden(uuid);
            }
        });
    });

    listEl.querySelectorAll('[data-lcp-remove]').forEach(btnEl => {
        btnEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const uuid = btnEl.getAttribute('data-lcp-remove');
            if (uuid) {
                uncollectConversation(uuid);
            }
        });
    });

    listEl.querySelectorAll('[data-lcp-toggle-hidden-drawer]').forEach(dividerEl => {
        const handleToggle = (e) => {
            e.preventDefault();
            e.stopPropagation();
            isHiddenSectionExpanded = !isHiddenSectionExpanded;
            renderPanelBody();
        };
        dividerEl.addEventListener('click', handleToggle);
        dividerEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                handleToggle(e);
            }
        });
    });
}

async function fetchAndRenderCollectionList() {
    if (!panelEl || typeof globalThis.fetch !== 'function') return;
    const seq = ++listFetchSeq;
    isListLoading = true;
    lastListError = '';
    renderPanelBody();

    try {
        const url = `${API_BASE}?action=list&nocache=1&_t=${Date.now()}`;
        const res = await globalThis.fetch(url);
        const data = await res.json();
        if (seq !== listFetchSeq) return;

        if (data && data.success) {
            enrichedItems = Array.isArray(data.items) ? data.items : [];
            enrichedLoaded = true;
            lastListError = '';
            // Filter enriched items against local favoritesSet in case a mutation occurred while fetching
            enrichedItems = enrichedItems.filter(it => favoritesSet.has(normalizeUuid(it.id)));
        } else {
            lastListError = data?.error || '获取收藏列表失败';
        }
    } catch (err) {
        if (seq !== listFetchSeq) return;
        lastListError = err?.message || String(err);
    } finally {
        if (seq === listFetchSeq) {
            isListLoading = false;
            if (isPanelOpen) {
                renderPanelBody();
            }
        }
    }
}

export function toggleCollectionPanel(forceState = null) {
    const el = ensurePanelElement();
    if (!el) return false;

    const nextOpen = forceState !== null ? Boolean(forceState) : !isPanelOpen;
    isPanelOpen = nextOpen;

    if (isPanelOpen) {
        positionPanel();
        el.style.display = 'flex';
        renderPanelBody();
        fetchAndRenderCollectionList();
        const input = el.querySelector('#lcp-search-input');
        if (input) {
            setTimeout(() => {
                if (isPanelOpen && input.isConnected) {
                    input.focus();
                }
            }, 30);
        }
    } else {
        closeTagPopover();
        isHiddenSectionExpanded = false;
        el.style.display = 'none';
    }

    updateCollectionButtonBadge();
    return isPanelOpen;
}

function closeContextMenu(menuEl) {
    if (typeof document === 'undefined') return;
    try {
        const evt = new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            which: 27,
            bubbles: true,
            cancelable: true,
        });
        if (menuEl && menuEl.isConnected) {
            menuEl.dispatchEvent(evt);
        }
        document.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            which: 27,
            bubbles: true,
            cancelable: true,
        }));
    } catch (_err) {}

    setTimeout(() => {
        if (menuEl && menuEl.isConnected && document.body) {
            try {
                document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
                document.body.click();
            } catch (_err) {}
        }
    }, 0);
}

function resolveMenuConversationMeta(menuEl) {
    if (!menuEl) return null;
    const labelledBy = menuEl.getAttribute('aria-labelledby');
    if (labelledBy && typeof document !== 'undefined') {
        const ownerEl = document.getElementById(labelledBy);
        const ownerRow = ownerEl ? ownerEl.closest(SIDEBAR_ROW_SELECTOR) : null;
        if (ownerRow) {
            const meta = extractRowMetadata(ownerRow);
            if (meta && meta.uuid) return meta;
        }
    }

    if (lastMenuTriggerConvo && lastMenuTriggerConvo.uuid) {
        return lastMenuTriggerConvo;
    }

    return null;
}

function buildBookmarkSvg(filled) {
    return filled
        ? `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color:rgb(251,191,36);"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg>`
        : `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg>`;
}

export function shouldReuseNativePin(pinMenuItem, rowEl) {
    if (!pinMenuItem) return false;
    const pinText = (pinMenuItem.textContent || '').trim();
    const rowIsPinned = rowEl?.getAttribute?.('data-pinned') === 'true';
    return /\bpin\b/i.test(pinText) && !/\bunpin\b/i.test(pinText) && !rowIsPinned;
}

export function injectContextMenuCollectItem() {
    if (typeof document === 'undefined') return;
    const menus = document.querySelectorAll(CONTEXT_MENU_SELECTOR);
    for (const menu of menus) {
        const pinItem = menu.querySelector(PIN_MENU_ITEM_SELECTOR);
        if (!pinItem) continue; // Strict scoping: only menus containing conversation-pin-menu-item

        const meta = resolveMenuConversationMeta(menu);
        if (!meta || !meta.uuid) continue;

        const isCollected = favoritesSet.has(meta.uuid);
        let collectItem = menu.querySelector(`[data-testid="${COLLECT_MENU_ITEM_TESTID}"]`);

        if (!collectItem) {
            collectItem = document.createElement('div');
            collectItem.setAttribute('role', 'menuitem');
            collectItem.setAttribute('tabindex', '-1');
            collectItem.setAttribute('data-testid', COLLECT_MENU_ITEM_TESTID);
            collectItem.className = pinItem.className
                ? `${pinItem.className} hover:bg-secondary hover:text-foreground`
                : 'agy-overlay-item flex items-center gap-2 px-2 py-1.5 text-sm rounded-md cursor-pointer select-none hover:bg-secondary hover:text-foreground';

            collectItem.addEventListener('mouseenter', () => {
                collectItem.setAttribute('data-highlighted', '');
            });
            collectItem.addEventListener('mouseleave', () => {
                collectItem.removeAttribute('data-highlighted');
            });
            collectItem.addEventListener('pointerdown', (e) => {
                e.stopPropagation();
            });
            collectItem.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
            collectItem.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();

                const activeUuid = normalizeUuid(collectItem.dataset.leviosaUuid || '');
                if (!activeUuid) {
                    closeContextMenu(menu);
                    return;
                }

                const activeTitle = collectItem.dataset.leviosaTitle || '';
                const activeProject = collectItem.dataset.leviosaProject || '';
                const currentlyCollected = favoritesSet.has(activeUuid);

                if (!currentlyCollected) {
                    collectConversation({
                        id: activeUuid,
                        title: activeTitle,
                        project: activeProject,
                    });

                    const livePinItem = menu.querySelector(PIN_MENU_ITEM_SELECTOR);
                    const freshMeta = resolveMenuConversationMeta(menu);
                    const candidateRow = freshMeta && freshMeta.uuid === activeUuid ? freshMeta.rowEl : null;
                    const liveRow = (candidateRow && candidateRow.isConnected)
                        ? candidateRow
                        : document.querySelector(`${SIDEBAR_ROW_SELECTOR}[data-cascade-id="${activeUuid}"]`);

                    if (shouldReuseNativePin(livePinItem, liveRow)) {
                        livePinItem.click();
                    } else {
                        closeContextMenu(menu);
                    }
                } else {
                    uncollectConversation(activeUuid);
                    closeContextMenu(menu);
                }
            });
        }

        const nextState = isCollected ? 'collected' : 'uncollected';
        if (collectItem.dataset.leviosaUuid !== meta.uuid) {
            collectItem.dataset.leviosaUuid = meta.uuid;
        }
        if (collectItem.dataset.leviosaTitle !== (meta.title || '')) {
            collectItem.dataset.leviosaTitle = meta.title || '';
        }
        if (collectItem.dataset.leviosaProject !== (meta.project || '')) {
            collectItem.dataset.leviosaProject = meta.project || '';
        }
        if (collectItem.dataset.leviosaState !== nextState) {
            collectItem.dataset.leviosaState = nextState;
            collectItem.innerHTML = `${buildBookmarkSvg(isCollected)}<span>${isCollected ? 'Uncollect' : 'Collect'}</span>`;
        }

        if (pinItem.nextElementSibling !== collectItem) {
            pinItem.insertAdjacentElement('afterend', collectItem);
        }
    }
}

export function initCollectionPanel() {
    if (typeof window !== 'undefined') {
        window.leviosaToggleCollectionPanel = toggleCollectionPanel;
        window.leviosaSyncPinnedToBackend = syncPinnedToBackend;
        window.leviosaCollectionPanelApi = {
            initCollectionPanel,
            toggleCollectionPanel,
            syncPinnedToBackend,
            getCollectedIdsSet,
            getSessionRunningCollectedIds,
            syncSidebarRowsVisibility,
            getVisibleCollectionCount,
            collectConversation,
            uncollectConversation,
            toggleFavoriteHidden,
            setFavoriteTag,
            closeTagPopover,
        };
    }

    if (initialized) return;
    initialized = true;

    ensureStyles();
    ensurePanelElement();

    // 1. Instant localStorage hydration + async authoritative backend hydration
    collectionsState = loadLocalCollections();
    rebuildFavoritesSet();
    syncSidebarRowsVisibility();

    hydrateFromBackend().catch(() => {});

    // 2. Listen for external collection changes (e.g. history_view / archive_hook cleanup)
    window.addEventListener('leviosa:collection-changed', (e) => {
        const detail = e && e.detail ? e.detail : {};
        if (detail.source === 'collection_panel') return;

        if (detail.removedUuid) {
            const norm = normalizeUuid(detail.removedUuid);
            if (norm && favoritesSet.has(norm)) {
                uncollectConversation(norm, {
                    skipBackend: true,
                    silentEvent: true,
                    skipRefresh: true,
                });
            } else {
                syncSidebarRowsVisibility();
            }
            if (isPanelOpen) {
                fetchAndRenderCollectionList();
            }
            return;
        }

        hydrateFromBackend({ force: true }).catch(() => {});
    });

    // 3. Track menu trigger row on pointerdown/mousedown/contextmenu (capture)
    const recordMenuTrigger = (e) => {
        const target = e && e.target;
        if (!target || typeof target.closest !== 'function') return;
        const row = target.closest(SIDEBAR_ROW_SELECTOR);
        if (row) {
            const meta = extractRowMetadata(row);
            if (meta && meta.uuid) {
                lastMenuTriggerConvo = meta;
            }
        }
    };
    document.addEventListener('pointerdown', recordMenuTrigger, true);
    document.addEventListener('mousedown', recordMenuTrigger, true);
    document.addEventListener('contextmenu', recordMenuTrigger, true);

    // 4. Close popover/panel on Esc / outside click; clear activatedFromPanelUuid on explicit navigation clicks
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (activeTagPopoverEl) {
                e.preventDefault();
                e.stopPropagation();
                closeTagPopover();
                return;
            }
            if (isPanelOpen) {
                toggleCollectionPanel(false);
            }
        }
    });

    document.addEventListener('click', (e) => {
        const target = e && e.target;
        if (!target || typeof target.closest !== 'function') return;

        if (activeTagPopoverEl) {
            if (!target.closest(`#${TAG_POPOVER_ID}`) && !target.closest('[data-lcp-edit-tag]')) {
                closeTagPopover();
            }
        }

        if (isPanelOpen) {
            if (!target.closest(`#${PANEL_ID}`) && !target.closest('#leviosa-collection-button') && !target.closest(`#${TAG_POPOVER_ID}`)) {
                toggleCollectionPanel(false);
            }
        }

        if (activatedFromPanelUuid) {
            const clickedNewBtn = target.closest('[data-testid="new-conversation-button"], a[href="/"]');
            const clickedSidebarRow = target.closest(SIDEBAR_ROW_SELECTOR);
            if (clickedNewBtn) {
                activatedFromPanelUuid = null;
                activationConfirmed = false;
                syncSidebarRowsVisibility();
            } else if (clickedSidebarRow && !target.closest(`#${PANEL_ID}`)) {
                const clickedUuid = normalizeUuid(extractCascadeIdFromRow(clickedSidebarRow));
                if (clickedUuid && clickedUuid !== activatedFromPanelUuid) {
                    activatedFromPanelUuid = null;
                    activationConfirmed = false;
                    syncSidebarRowsVisibility();
                }
            }
        }
    }, true);

    window.addEventListener('popstate', () => {
        syncSidebarRowsVisibility();
    });

    window.addEventListener('resize', () => {
        if (activeTagPopoverEl) closeTagPopover();
        if (isPanelOpen) positionPanel();
    });

    // 5. Persistent MutationObserver (never disconnects) throttled via rAF
    const scheduleDomSync = () => {
        if (domSyncRafId) return;
        domSyncRafId = requestAnimationFrame(() => {
            domSyncRafId = null;
            syncSidebarRowsVisibility();
            injectContextMenuCollectItem();
            if (isPanelOpen) {
                renderPanelHeaderActions();
            }
            schedulePinnedSync();
        });
    };

    /**
     * BUGFIX (Task #126 — Persistent Observer Self-Mutation Filter):
     * 1. Problem Fixed: The persistent `MutationObserver` scheduled `scheduleDomSync()` on every
     *    DOM mutation under `document.body`, including mutations strictly inside our own collection
     *    button/badge/panel and unrelated text-node updates inside `#leviosa-*` widgets.
     * 2. Resolution Method: Inspect incoming `MutationRecord`s while keeping the observer
     *    permanently attached (never calling `disconnect()`). Skip `scheduleDomSync()` when every
     *    record targets our own collection UI (`#leviosa-collection-badge`, `#leviosa-collection-button`,
     *    `#leviosa-collection-panel`) or is a text-only mutation inside any `#leviosa-*` element.
     * 3. Caveats: Mutations on parents outside our UI (e.g. React inserting `#leviosa-collection-button`
     *    or sidebar rows / context menus) still pass through so badge hydration and menu injection work.
     */
    const OWN_COLLECTION_UI_SELECTOR = `#leviosa-collection-badge, #leviosa-collection-button, #${PANEL_ID}, #${TAG_POPOVER_ID}`;
    const isInsideOwnCollectionUi = (el) => {
        if (!el || el.nodeType !== 1) return false;
        const id = el.id || '';
        if (id === 'leviosa-collection-badge' || id === 'leviosa-collection-button' || id === PANEL_ID || id === TAG_POPOVER_ID) {
            return true;
        }
        return typeof el.closest === 'function' && Boolean(el.closest(OWN_COLLECTION_UI_SELECTOR));
    };
    const isInsideLeviosaElement = (el) => {
        let cur = el;
        while (cur && cur.nodeType === 1) {
            if (typeof cur.id === 'string' && cur.id.startsWith('leviosa-')) {
                return true;
            }
            cur = cur.parentElement;
        }
        return false;
    };
    const isCollectionRecordIgnorable = (record) => {
        if (!record) return true;
        const target = record.target;
        const targetEl = target && target.nodeType === 1 ? target : (target && target.parentElement) || null;
        if (isInsideOwnCollectionUi(targetEl)) {
            return true;
        }
        if (isInsideLeviosaElement(targetEl)) {
            if (record.type === 'characterData') {
                return true;
            }
            if (record.type === 'childList') {
                const added = record.addedNodes ? Array.from(record.addedNodes) : [];
                const removed = record.removedNodes ? Array.from(record.removedNodes) : [];
                const hasElementNode = added.some((n) => n && n.nodeType === 1)
                    || removed.some((n) => n && n.nodeType === 1);
                if (!hasElementNode) {
                    return true;
                }
            }
        }
        return false;
    };

    const observer = new MutationObserver((records) => {
        if (Array.isArray(records) && records.length > 0 && records.every(isCollectionRecordIgnorable)) {
            return;
        }
        scheduleDomSync();
    });
    observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-pinned', 'data-selected', 'data-cascade-id'],
    });

    // Initial sync & pinned snapshot sync
    syncSidebarRowsVisibility();
    injectContextMenuCollectItem();
    schedulePinnedSync();
}
