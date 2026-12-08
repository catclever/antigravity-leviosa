// project_dots.js
import { fetchThemeColor, getLuminance } from './api.js';

// 全局会话与项目映射缓存
const CONVO_PROJECT_CACHE = new Map();
const TITLE_PROJECT_CACHE = new Map();
let isCacheLoading = false;
let activeCacheWarmPromise = null;
let lastCacheFetchTime = 0;
let lastSidebarWarmAttempt = 0;
let hasScheduledSidebarWarmRerender = false;
let cachedReduxStore = null;

const SIDEBAR_ROW_SELECTOR = 'div[data-testid="conversation-row-sidebar"]';
const IGNORED_PROJECT_NAMES = new Set([
    'general',
    'outside-of-project',
    'outside of project'
]);

/**
 * 预热与同步全局会话 ID -> 项目名映射表
 */
async function warmConvoProjectCache() {
    const now = Date.now();
    // 缓存 3 分钟有效期
    if (CONVO_PROJECT_CACHE.size > 0 && (now - lastCacheFetchTime < 180000)) {
        return;
    }
    if (activeCacheWarmPromise) {
        return activeCacheWarmPromise;
    }
    isCacheLoading = true;

    activeCacheWarmPromise = (async () => {
        try {
            const hydrateFromGroups = (groups) => {
                for (const group of groups) {
                    const proj = group.project;
                    if (!proj) continue;
                    for (const convo of group.conversations || []) {
                        if (convo.id) {
                            CONVO_PROJECT_CACHE.set(convo.id, proj);
                        }
                        if (convo.title) {
                            const t = convo.title.trim();
                            if (t && !TITLE_PROJECT_CACHE.has(t)) {
                                TITLE_PROJECT_CACHE.set(t, proj);
                            }
                        }
                    }
                }
            };

            const hydrateFromItems = (items) => {
                if (Array.isArray(items)) {
                    for (const item of items) {
                        if (!item || typeof item !== 'object') continue;
                        const proj = item.project || item.projectName;
                        const id = item.id || item.uuid;
                        const title = item.title;
                        if (!proj) continue;
                        if (id) {
                            CONVO_PROJECT_CACHE.set(id, proj);
                        }
                        if (title) {
                            const t = String(title).trim();
                            if (t && !TITLE_PROJECT_CACHE.has(t)) {
                                TITLE_PROJECT_CACHE.set(t, proj);
                            }
                        }
                    }
                    return true;
                }
                if (items && typeof items === 'object') {
                    for (const [id, val] of Object.entries(items)) {
                        const proj = typeof val === 'string' ? val : (val?.project || val?.projectName);
                        const title = typeof val === 'object' && val ? val.title : null;
                        if (!proj) continue;
                        if (id) {
                            CONVO_PROJECT_CACHE.set(id, proj);
                        }
                        if (title) {
                            const t = String(title).trim();
                            if (t && !TITLE_PROJECT_CACHE.has(t)) {
                                TITLE_PROJECT_CACHE.set(t, proj);
                            }
                        }
                    }
                    return true;
                }
                return false;
            };

            let hydrated = false;
            const res = await fetch('http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/conversation_history_api?action=project_map');
            const data = await res.json();
            if (data && data.success) {
                if (data.items) {
                    hydrated = hydrateFromItems(data.items) || hydrated;
                }
                if (Array.isArray(data.groups)) {
                    hydrateFromGroups(data.groups);
                    hydrated = true;
                }
            }

            if (!hydrated) {
                const fallbackRes = await fetch('http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/conversation_history_api?action=list&filter=all');
                const fallbackData = await fallbackRes.json();
                if (fallbackData && fallbackData.success && Array.isArray(fallbackData.groups)) {
                    hydrateFromGroups(fallbackData.groups);
                    hydrated = true;
                }
            }

            if (hydrated) {
                lastCacheFetchTime = now;
            }
        } catch (err) {
            console.warn('⚠️ [Antigravity Mod] 预热会话项目映射缓存失败:', err);
        } finally {
            isCacheLoading = false;
            activeCacheWarmPromise = null;
        }
    })();

    return activeCacheWarmPromise;
}

export function isIgnoredProjectName(name) {
    if (!name || typeof name !== 'string') return true;
    const trimmed = name.trim();
    if (!trimmed) return true;
    return IGNORED_PROJECT_NAMES.has(trimmed.toLowerCase());
}

export function decodeUriBasename(uri) {
    if (!uri || typeof uri !== 'string') return '';
    let cleaned = uri.trim();
    if (!cleaned) return '';

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned)) {
        cleaned = cleaned.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, '');
    }

    cleaned = cleaned.split(/[?#]/)[0].replace(/\/+$/, '');
    if (!cleaned) return '';

    const parts = cleaned.split('/').filter(Boolean);
    if (parts.length === 0) return '';
    const last = parts[parts.length - 1];
    try {
        return decodeURIComponent(last).trim();
    } catch (e) {
        return last.trim();
    }
}

function normalizeUriForCompare(uri) {
    if (!uri || typeof uri !== 'string') return '';
    return uri.trim().replace(/\/+$/, '');
}

export function extractCascadeIdFromRow(row) {
    if (!row || typeof row.getAttribute !== 'function') return '';
    const attrId = (row.getAttribute('data-cascade-id') || '').trim();
    if (attrId) return attrId;

    const link = row.querySelector?.('a[href^="/c/"]');
    const href = link?.getAttribute?.('href') || '';
    if (!href) return '';

    const uuidMatch = href.match(/^\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i);
    if (uuidMatch) return uuidMatch[1];

    const segMatch = href.match(/^\/c\/([^/?#]+)/);
    return segMatch ? segMatch[1].trim() : '';
}

export function findReduxStore(startEl) {
    if (cachedReduxStore && typeof cachedReduxStore.getState === 'function') {
        try {
            const st = cachedReduxStore.getState();
            if (st && typeof st === 'object') {
                return cachedReduxStore;
            }
        } catch (e) {
            cachedReduxStore = null;
        }
    }

    const candidates = [
        startEl,
        typeof document !== 'undefined' ? document.querySelector('#root') : null
    ].filter(Boolean);

    for (const el of candidates) {
        try {
            const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
            if (!fiberKey) continue;

            let curr = el[fiberKey];
            let depth = 0;
            while (curr && depth < 120) {
                if (curr.dependencies && curr.dependencies.firstContext) {
                    let ctx = curr.dependencies.firstContext;
                    let ctxGuard = 0;
                    while (ctx && ctxGuard < 30) {
                        const store = ctx.memoizedValue?.store;
                        if (store && typeof store.getState === 'function') {
                            cachedReduxStore = store;
                            return store;
                        }
                        ctx = ctx.next;
                        ctxGuard++;
                    }
                }

                const propStore = curr.memoizedProps?.store || curr.memoizedProps?.value?.store;
                if (propStore && typeof propStore.getState === 'function') {
                    cachedReduxStore = propStore;
                    return propStore;
                }

                curr = curr.return;
                depth++;
            }
        } catch (e) {}
    }

    return null;
}

export function resolveProjectFromReduxState(state, cascadeId) {
    if (!state || typeof state !== 'object' || !cascadeId) return null;

    const summaries = state.trajectorySummaries?.summaries;
    const externalSummaries = state.trajectorySummaries?.externalSummaries;
    const primarySum = summaries?.[cascadeId] || null;
    const secondarySum = externalSummaries?.[cascadeId] || null;
    const sum = primarySum || secondarySum;

    const workspaceUris = [];
    const pushUri = (u) => {
        if (typeof u === 'string' && u.trim()) {
            workspaceUris.push(u.trim());
        }
    };

    for (const s of [primarySum, secondarySum]) {
        if (!s || typeof s !== 'object') continue;
        if (Array.isArray(s.trajectoryMetadata?.workspaceUris)) {
            for (const u of s.trajectoryMetadata.workspaceUris) pushUri(u);
        }
        if (Array.isArray(s.workspaces)) {
            for (const w of s.workspaces) pushUri(w?.workspaceFolderAbsoluteUri);
        }
    }

    const newConvoUris = state.newConvoWorkspace?.workspaceUrisByCascadeId?.[cascadeId];
    if (Array.isArray(newConvoUris)) {
        for (const u of newConvoUris) pushUri(u);
    }

    const projects = Array.isArray(state.sidebarProjects?.projects)
        ? state.sidebarProjects.projects
        : [];
    const validProjects = projects.filter(p => p && typeof p === 'object' && p.id !== 'outside-of-project');

    const projectId = sum?.trajectoryMetadata?.projectId || secondarySum?.trajectoryMetadata?.projectId || '';
    let matchedProject = null;
    if (projectId && projectId !== 'outside-of-project') {
        matchedProject = validProjects.find(p => p.id === projectId) || null;
    }

    if (!matchedProject && workspaceUris.length > 0) {
        const normalizedSet = new Set(workspaceUris.map(normalizeUriForCompare).filter(Boolean));
        matchedProject = validProjects.find(p =>
            Array.isArray(p.folderUris) &&
            p.folderUris.some(fu => normalizedSet.has(normalizeUriForCompare(fu)))
        ) || null;
    }

    if (matchedProject && workspaceUris.length === 0 && Array.isArray(matchedProject.folderUris)) {
        for (const fu of matchedProject.folderUris) pushUri(fu);
    }

    const candidates = [];
    const seen = new Set();
    const addCandidate = (name) => {
        if (isIgnoredProjectName(name)) return;
        const trimmed = name.trim();
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            candidates.push(trimmed);
        }
    };

    for (const uri of workspaceUris) {
        addCandidate(decodeUriBasename(uri));
    }

    if (matchedProject && typeof matchedProject.name === 'string') {
        addCandidate(matchedProject.name);
    }

    return candidates.length > 0 ? candidates.join(',') : null;
}

export function resolveSidebarRowProject(row, sub, subtext, deps = {}) {
    const rawProject = (subtext && subtext.trim()) || (sub && sub.textContent ? sub.textContent.trim() : '');
    if (rawProject) {
        const projectPart = rawProject.includes('/') ? rawProject.split('/')[0].trim() : rawProject;
        return (projectPart && !isIgnoredProjectName(projectPart)) ? projectPart : null;
    }

    const cascadeId = extractCascadeIdFromRow(row);
    if (!cascadeId) return null;

    // 1. 主路径：通过缓存的 Redux Store 解析（覆盖置顶且无副标题行的会话）
    const store = findReduxStore(row);
    if (store) {
        try {
            const state = store.getState();
            const fromRedux = resolveProjectFromReduxState(state, cascadeId);
            if (fromRedux) {
                return fromRedux;
            }
        } catch (e) {}
    }

    // 2. 降级兜底：全局会话项目映射缓存
    const cachedProj = CONVO_PROJECT_CACHE.get(cascadeId);
    if (cachedProj && !isIgnoredProjectName(cachedProj)) {
        return cachedProj.trim();
    }

    if (CONVO_PROJECT_CACHE.size === 0 && !hasScheduledSidebarWarmRerender) {
        const now = Date.now();
        if (isCacheLoading || lastSidebarWarmAttempt === 0 || (now - lastSidebarWarmAttempt >= 30000)) {
            if (!isCacheLoading) {
                lastSidebarWarmAttempt = now;
            }
            hasScheduledSidebarWarmRerender = true;
            const warmFn = deps.warmConvoProjectCache || warmConvoProjectCache;
            const rerenderFn = deps.onCacheWarmed || (() => renderSidebarDots(deps));
            Promise.resolve(warmFn())
                .then(() => {
                    hasScheduledSidebarWarmRerender = false;
                    if (CONVO_PROJECT_CACHE.size > 0) {
                        rerenderFn();
                    }
                })
                .catch(() => {
                    hasScheduledSidebarWarmRerender = false;
                });
        }
    }

    return null;
}

function findSidebarRowSubtitle(row) {
    if (!row || typeof row.querySelector !== 'function') return null;
    return row.querySelector('svg[data-project-glyph]')?.parentElement
        || row.querySelector('.text-sm.text-muted-foreground, .text-xs.text-muted-foreground')
        || null;
}

function findSidebarRowTitleRow(row) {
    if (!row || typeof row.querySelector !== 'function') return null;
    const titleSpan = row.querySelector('.flex.items-center > span.truncate')
        || row.querySelector('span.truncate');
    return titleSpan?.parentElement || null;
}

function hideOfficialProjectGlyph(row, sub) {
    const svg = (sub && sub.querySelector('svg'))
        || row.querySelector('svg[data-project-glyph], .flex.items-center.text-muted-foreground svg');
    if (svg && svg.style && svg.style.display !== 'none') {
        svg.style.display = 'none';
    }
}

function createSidebarProjectDot(color, placement, projectKey) {
    const dot = document.createElement('span');
    dot.className = 'ag-project-dot';
    dot.dataset.agDotPlacement = placement === 'title' ? 'title' : 'subtitle';
    if (projectKey) {
        dot.dataset.agDotProject = projectKey;
    }
    const marginRight = placement === 'title' ? '0' : '2px';
    dot.style.cssText = `
        display: inline-block;
        flex-shrink: 0;
        width: 8px;
        height: 8px;
        border-radius: 50%;
        margin-right: ${marginRight};
        background-color: ${color};
        vertical-align: middle;
        box-shadow: 0 0 3px rgba(0,0,0,0.3);
    `;
    return dot;
}

/**
 * 1. 渲染侧边栏项目圆点（严格保持原本纯正主题色，不对指示灯做任何提亮篡改）
 */
export function renderSidebarDots(deps = {}) {
    const fetchColor = deps.fetchThemeColor || fetchThemeColor;

    // 1. 现代侧边栏结构适配：支持常规带副标题行及置顶无副标题行 (data-pinned="true", data-subtext="")
    const rows = document.querySelectorAll(SIDEBAR_ROW_SELECTOR);
    for (const row of rows) {
        const subtext = row.getAttribute('data-subtext');
        const sub = findSidebarRowSubtitle(row);
        const titleRow = sub ? null : findSidebarRowTitleRow(row);
        const targetContainer = sub || titleRow;
        const expectedPlacement = sub ? 'subtitle' : 'title';

        if (!targetContainer) continue;

        const existingDot = row.querySelector('.ag-project-dot');
        if (existingDot) {
            const isInExpectedContainer = targetContainer.contains(existingDot);
            const placementAttr = existingDot.dataset?.agDotPlacement || '';
            const isPlacementMatch = sub
                ? (isInExpectedContainer && placementAttr !== 'title')
                : (isInExpectedContainer && placementAttr === 'title');

            if (!isPlacementMatch) {
                existingDot.remove();
            } else {
                const currentProject = resolveSidebarRowProject(row, sub, subtext, deps);
                if (!currentProject) {
                    existingDot.remove();
                    continue;
                }
                const prevProject = existingDot.dataset?.agDotProject || '';
                if (prevProject && prevProject !== currentProject) {
                    existingDot.remove();
                } else {
                    if (sub) {
                        hideOfficialProjectGlyph(row, sub);
                    }
                    continue;
                }
            }
        }

        const projectPart = resolveSidebarRowProject(row, sub, subtext, deps);
        if (!projectPart) continue;

        // 顺手把官方新增的 svg 图标隐藏掉
        if (sub) {
            hideOfficialProjectGlyph(row, sub);
        }

        // 防止异步等待期间重复注入（挂载在 row 上，兼容 sub 为 null 的置顶行）
        if (row.dataset.agDotLoading) continue;
        row.dataset.agDotLoading = projectPart;

        Promise.resolve(fetchColor(projectPart))
            .then((color) => {
                if (!row.isConnected || !targetContainer.isConnected) return;
                if (!color) return;
                if (row.querySelector('.ag-project-dot')) return;

                const latestSub = findSidebarRowSubtitle(row);
                if (Boolean(latestSub) !== Boolean(sub)) return;
                if (latestSub && latestSub !== targetContainer) return;
                if (!latestSub) {
                    const latestTitleRow = findSidebarRowTitleRow(row);
                    if (latestTitleRow !== targetContainer) return;
                }

                const latestSubtext = row.getAttribute('data-subtext');
                const latestProject = resolveSidebarRowProject(row, latestSub, latestSubtext, deps);
                if (latestProject !== projectPart) return;

                const dot = createSidebarProjectDot(color, expectedPlacement, projectPart);
                targetContainer.prepend(dot);
            })
            .catch(() => {})
            .finally(() => {
                if (row.dataset.agDotLoading === projectPart) {
                    delete row.dataset.agDotLoading;
                }
            });
    }

    // 2. 降级兼容：历史版本非 conversation-row-sidebar 包装的副标题
    const legacySubtitles = document.querySelectorAll('.text-xs.text-muted-foreground.truncate.text-left, div:not([data-testid="conversation-row-sidebar"]) > .text-xs.text-muted-foreground');
    for (const sub of legacySubtitles) {
        if (sub.closest('[data-testid="conversation-row-sidebar"]')) continue;
        if (sub.querySelector('.ag-project-dot')) continue;

        const text = sub.textContent.trim();
        if (!text) continue;

        const projectPart = text.includes('/') ? text.split('/')[0].trim() : text;
        if (isIgnoredProjectName(projectPart)) continue;

        const svgIcon = sub.querySelector('svg');
        if (svgIcon && svgIcon.style.display !== 'none') {
            svgIcon.style.display = 'none';
        }

        if (sub.dataset.agDotLoading) continue;
        sub.dataset.agDotLoading = 'true';

        Promise.resolve(fetchColor(projectPart))
            .then((color) => {
                if (!sub.isConnected) return;
                if (!color) return;
                if (sub.querySelector('.ag-project-dot')) return;

                const dot = document.createElement('span');
                dot.className = 'ag-project-dot';
                dot.style.cssText = `
                    display: inline-block;
                    flex-shrink: 0;
                    width: 8px;
                    height: 8px;
                    border-radius: 50%;
                    margin-right: 6px;
                    background-color: ${color};
                    vertical-align: middle;
                    transform: translateY(-1px);
                    box-shadow: 0 0 3px rgba(0,0,0,0.3);
                `;
                sub.prepend(dot);
            })
            .catch(() => {})
            .finally(() => {
                delete sub.dataset.agDotLoading;
            });
    }
}

export function _setConvoProjectCacheForTesting(entries) {
    CONVO_PROJECT_CACHE.clear();
    if (entries && typeof entries[Symbol.iterator] === 'function') {
        for (const [k, v] of entries) {
            CONVO_PROJECT_CACHE.set(k, v);
        }
    }
}

export function _resetProjectDotsCachesForTesting() {
    CONVO_PROJECT_CACHE.clear();
    TITLE_PROJECT_CACHE.clear();
    isCacheLoading = false;
    activeCacheWarmPromise = null;
    lastCacheFetchTime = 0;
    lastSidebarWarmAttempt = 0;
    hasScheduledSidebarWarmRerender = false;
    cachedReduxStore = null;
}

/**
 * 深度解析 Mention 选项中的真实项目名称
 */
function resolveProjectForMentionOption(optionEl) {
    // 1. 优先通过 React Fiber 树提取底层 item 对象与会话唯一 ID
    try {
        const innerRow = optionEl.querySelector('.flex.w-full') || optionEl;
        const fiberKey = Object.keys(innerRow).find(k => k.startsWith('__reactFiber$')) ||
                         Object.keys(optionEl).find(k => k.startsWith('__reactFiber$'));
        let fiber = (innerRow && innerRow[fiberKey]) || (optionEl && optionEl[fiberKey]);
        let depth = 0;

        while (fiber && depth < 10) {
            const item = fiber.memoizedProps?.item;
            if (item && item.item && item.item.scopeItem) {
                const scope = item.item.scopeItem;
                if (scope.case === 'conversation') {
                    const convoId = scope.value?.id;
                    const source = scope.value?.source;
                    // 如果 source 直接携带有效工作区名称（非 cli / cider / IDE 标记）
                    if (source && source !== 'cli' && source !== 'cider' && source !== 'IDE') {
                        return source;
                    }
                    if (convoId && CONVO_PROJECT_CACHE.has(convoId)) {
                        return CONVO_PROJECT_CACHE.get(convoId);
                    }
                }
                break;
            }
            fiber = fiber.return;
            depth++;
        }
    } catch (e) {}

    // 2. 降级兜底：通过标题文本进行模糊匹配
    const labelEl = optionEl.querySelector('[data-testid="menu-option-label"]');
    if (labelEl) {
        const titleText = labelEl.textContent.trim();
        if (titleText && TITLE_PROJECT_CACHE.has(titleText)) {
            return TITLE_PROJECT_CACHE.get(titleText);
        }
    }

    return null;
}

export function initProjectDots() {
    console.log('🎨 [Antigravity Mod] 初始化项目指示灯 (侧边栏 + Mention 提及面板 + 项目选择面板)');

    const processedMentionItems = new WeakSet();

    // 空闲延迟预热会话与项目映射缓存（打开 @ mention 菜单时会立即按需加载）
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(() => {
            warmConvoProjectCache();
        }, { timeout: 5000 });
    } else {
        setTimeout(() => {
            warmConvoProjectCache();
        }, 4000);
    }

    /**
     * 2. 渲染 Mention 提及菜单中的指示灯与微型项目徽标
     */
    const renderMentionDots = () => {
        const mentionMenu = document.querySelector('div[data-mention-menu]');
        if (!mentionMenu) return;

        // 若缓存未就绪，触发静默同步并继续尝试解析
        if (CONVO_PROJECT_CACHE.size === 0) {
            warmConvoProjectCache().then(() => {
                if (document.querySelector('div[data-mention-menu]')) {
                    renderMentionDots();
                }
            });
        }

        const options = mentionMenu.querySelectorAll('div[role="option"]');
        for (const opt of options) {
            if (processedMentionItems.has(opt)) continue;

            // 避免因 React 快速重新挂载导致重复渲染
            if (opt.querySelector('.ag-mention-project-dot')) {
                processedMentionItems.add(opt);
                continue;
            }

            const project = resolveProjectForMentionOption(opt);
            if (!project) continue;

            processedMentionItems.add(opt);

            fetchThemeColor(project)
                .then((color) => {
                    if (!opt.isConnected) return;
                    const row = opt.querySelector('.flex.w-full') || opt;
                    if (!row || !row.isConnected) return;

                    if (opt.querySelector('.ag-mention-project-dot') || row.querySelector('.ag-mention-project-dot')) return;

                    // A. 左侧：指示灯严格保持原本的项目真实颜色（不做任何全局颜色修改）
                    const dot = document.createElement('span');
                    dot.className = 'ag-mention-project-dot';
                    dot.style.cssText = `
                        display: inline-block;
                        flex-shrink: 0;
                        width: 7px;
                        height: 7px;
                        border-radius: 50%;
                        margin-right: 3px;
                        background-color: ${color || 'var(--primary, #3b82f6)'};
                        box-shadow: 0 0 3px rgba(0,0,0,0.3);
                        vertical-align: middle;
                    `;

                    const labelEl = row.querySelector('[data-testid="menu-option-label"]');
                    if (labelEl) {
                        labelEl.parentElement.insertBefore(dot, labelEl);
                    } else {
                        row.prepend(dot);
                    }

                    // B. 右侧微型项目徽标：仅对 Badge 的文字进行独立对比度保障，不影响任何指示灯
                    if (!row.querySelector('.ag-mention-project-badge')) {
                        const badge = document.createElement('span');
                        badge.className = 'ag-mention-project-badge';
                        badge.textContent = project;
                        badge.title = `Project: ${project}`;

                        const lum = getLuminance(color);
                        // 仅当颜色过暗（如 HollyShit #121a21, EnginEdge #1a2b4c）导致文字融入背景看不见时，
                        // 单独将 Badge 内部文字使用浅白微调，明亮主题色则继续保持纯正色彩
                        const textColor = (!color || lum < 0.45)
                            ? `color-mix(in srgb, ${color || '#ffffff'} 25%, #f1f5f9)`
                            : color;
                        const bgColor = color
                            ? `color-mix(in srgb, ${color} 35%, rgba(255, 255, 255, 0.06))`
                            : 'rgba(255, 255, 255, 0.08)';
                        const borderColor = color
                            ? `color-mix(in srgb, ${color} 55%, rgba(255, 255, 255, 0.22))`
                            : 'rgba(255, 255, 255, 0.18)';

                        badge.style.cssText = `
                            margin-left: auto;
                            flex-shrink: 0;
                            font-size: 10px;
                            line-height: 1.1;
                            padding: 2px 7px;
                            border-radius: 9999px;
                            color: ${textColor};
                            background-color: ${bgColor};
                            border: 1px solid ${borderColor};
                            font-weight: 500;
                            letter-spacing: 0.02em;
                            pointer-events: none;
                            max-width: 130px;
                            overflow: hidden;
                            text-overflow: ellipsis;
                            white-space: nowrap;
                        `;
                        row.appendChild(badge);
                    }
                })
                .catch(() => {});
        }
    };

    /**
     * 3. 渲染项目选择面板（Project Selector）下拉项与触发按钮中项目名称前的文件夹图标主题色
     *    - 有项目主题色则染成对应纯正颜色，无主题色则保持原样并清理复用/切换节点残留色
     */
    const PROJECT_SELECTOR_ITEM_QUERY = '[data-testid="project-selector-item"], [data-testid="project-selector-clone-local-item"]';
    const PROJECT_SELECTOR_TRIGGER_QUERY = '[data-testid="project-selector-trigger"]';
    const TRIGGER_PLACEHOLDER_LABELS = new Set([
        'Select Project',
        'Select Workspace',
        'New Workspace',
        'Outside of project',
        'Loading...'
    ]);
    const watchedSelectorTriggers = new WeakSet();

    const resolveProjectSelectorIcon = (item) => {
        const projectIcon = item.querySelector('svg[data-project-icon]');
        if (projectIcon) return projectIcon;

        const wrappedIcon = item.querySelector(':scope > span[data-icon] > svg');
        if (wrappedIcon && !wrappedIcon.classList.contains('animate-spin')) {
            return wrappedIcon;
        }

        const directSvg = item.querySelector(':scope > svg');
        if (directSvg && !directSvg.classList.contains('animate-spin')) {
            return directSvg;
        }

        return null;
    };

    const extractTriggerProjectName = (trigger) => {
        const labelSpan = trigger.querySelector('span.truncate');
        let name = (labelSpan?.textContent || '').trim();
        if (!name) {
            const ariaLabel = trigger.getAttribute('aria-label') || '';
            const match = ariaLabel.match(/current:\s*(.+)$/);
            if (match && match[1]) {
                name = match[1].trim();
            }
        }
        if (!name || TRIGGER_PLACEHOLDER_LABELS.has(name)) return '';
        return name;
    };

    const syncProjectFolderIconColor = (hostEl, iconEl, projectName, readCurrentName) => {
        if (!projectName) {
            iconEl.style.removeProperty('color');
            delete iconEl.dataset.agFolderProject;
            delete iconEl.dataset.agFolderStatus;
            return;
        }

        const prevProject = iconEl.dataset.agFolderProject || '';
        const prevStatus = iconEl.dataset.agFolderStatus || '';
        const hasInlineColor = Boolean(iconEl.style.getPropertyValue('color'));

        // 已完成当前项目的染色/留原样处理，且内联样式未被 React 重置时直接跳过
        if (prevProject === projectName && (prevStatus === 'none' || (prevStatus === 'colored' && hasInlineColor))) {
            return;
        }

        // 节点被 React 复用或就地切换为其他项目时，立即清除旧颜色避免闪烁错色
        if (prevProject && prevProject !== projectName) {
            iconEl.style.removeProperty('color');
            delete iconEl.dataset.agFolderStatus;
        }

        if (iconEl.dataset.agFolderLoading === projectName) return;
        iconEl.dataset.agFolderLoading = projectName;

        fetchThemeColor(projectName)
            .then((color) => {
                if (!hostEl.isConnected || !iconEl.isConnected) return;
                if (readCurrentName() !== projectName) return;

                iconEl.dataset.agFolderProject = projectName;
                if (color) {
                    iconEl.style.setProperty('color', color, 'important');
                    iconEl.dataset.agFolderStatus = 'colored';
                } else {
                    iconEl.style.removeProperty('color');
                    iconEl.dataset.agFolderStatus = 'none';
                }
            })
            .catch(() => {})
            .finally(() => {
                if (iconEl.dataset.agFolderLoading === projectName) {
                    delete iconEl.dataset.agFolderLoading;
                }
            });
    };

    const renderProjectSelectorFolders = () => {
        const items = document.querySelectorAll(PROJECT_SELECTOR_ITEM_QUERY);
        for (const item of items) {
            const projectName = (item.getAttribute('data-project-name') || '').trim();
            if (!projectName) continue;

            const iconEl = resolveProjectSelectorIcon(item);
            if (!iconEl) continue;

            syncProjectFolderIconColor(
                item,
                iconEl,
                projectName,
                () => (item.getAttribute('data-project-name') || '').trim()
            );
        }

        const triggers = document.querySelectorAll(PROJECT_SELECTOR_TRIGGER_QUERY);
        for (const trigger of triggers) {
            if (!watchedSelectorTriggers.has(trigger)) {
                watchedSelectorTriggers.add(trigger);
                const triggerObserver = new MutationObserver(() => {
                    scheduleRender();
                });
                triggerObserver.observe(trigger, {
                    characterData: true,
                    childList: true,
                    subtree: true,
                    attributes: true,
                    attributeFilter: ['aria-label']
                });
            }

            const iconEl = trigger.querySelector('svg[data-project-icon]');
            if (!iconEl) continue;

            const projectName = extractTriggerProjectName(trigger);
            syncProjectFolderIconColor(
                trigger,
                iconEl,
                projectName,
                () => extractTriggerProjectName(trigger)
            );
        }
    };

    const renderAll = () => {
        renderSidebarDots();
        if (document.querySelector('div[data-mention-menu]')) {
            renderMentionDots();
        }
        if (document.querySelector(`${PROJECT_SELECTOR_ITEM_QUERY}, ${PROJECT_SELECTOR_TRIGGER_QUERY}`)) {
            renderProjectSelectorFolders();
        }
    };

    let rafId = null;
    const scheduleRender = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            renderAll();
        });
    };

    const observer = new MutationObserver(() => {
        scheduleRender();
    });

    observer.observe(document.body, { childList: true, subtree: true });

    scheduleRender();
    setTimeout(scheduleRender, 600);
}
