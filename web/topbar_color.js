// topbar_color.js
import { fetchThemeColor, getLuminance } from './api.js';
import {
    extractActiveProjectName,
    resolveActiveProjectState,
    extractProjectStateFromContainer,
    extractTriggerRawLabel,
    classifyProjectLabel
} from './project_opener.js';

const TOPBAR_BG_VAR = "--topbar-bg-color";
const TOPBAR_TEXT_VAR = "--topbar-text-color";
const PANE_TITLEBAR_SELECTOR = [
    'div[class*="@container/titlebar"]',
    'div.select-none.justify-between:has([data-testid="pane-titlebar-toolbar"])',
    'div.select-none.justify-between:has(button[data-testid="titlebar-more-actions"])',
    'div.select-none.justify-between:has([data-testid="breadcrumb-segment"])'
].join(', ');
let paneStateMap = new WeakMap();
let currentProject = "";
let previewProject = "";
let checkAndSyncFn = null;
let themeRequestSeq = 0;

/**
 * Idempotently apply theme CSS variables onto a target element (e.g. documentElement or a pane titlebar).
 * Explicitly sets transparent/inherit when color is null to avoid inheriting stale parent variables.
 */
export function applyThemeVars(targetEl, color) {
    if (!targetEl || !targetEl.style) return;
    const bgValue = color ? `color-mix(in srgb, ${color} 90%, transparent)` : 'transparent';
    const textValue = color ? (getLuminance(color) > 0.6 ? '#4b5563' : '#e5e7eb') : 'inherit';

    if (targetEl.style.getPropertyValue(TOPBAR_BG_VAR) !== bgValue) {
        targetEl.style.setProperty(TOPBAR_BG_VAR, bgValue);
    }
    if (targetEl.style.getPropertyValue(TOPBAR_TEXT_VAR) !== textValue) {
        targetEl.style.setProperty(TOPBAR_TEXT_VAR, textValue);
    }
}

/**
 * Remove inline theme CSS variables from a target element so it cleanly inherits documentElement.
 */
export function clearThemeVars(targetEl) {
    if (!targetEl || !targetEl.style) return;
    if (targetEl.style.getPropertyValue(TOPBAR_BG_VAR)) {
        targetEl.style.removeProperty(TOPBAR_BG_VAR);
    }
    if (targetEl.style.getPropertyValue(TOPBAR_TEXT_VAR)) {
        targetEl.style.removeProperty(TOPBAR_TEXT_VAR);
    }
}

/**
 * Walk upward from titlebarEl to find its largest exclusive ancestor pane container
 * that does not enclose any sibling titlebar.
 */
export function findExclusivePaneScope(titlebarEl, allTitlebars) {
    if (!titlebarEl) return null;
    let scope = titlebarEl;
    let cur = titlebarEl.parentElement;
    while (cur) {
        if (typeof document !== 'undefined' && (cur === document.body || cur === document.documentElement)) {
            break;
        }
        if (Array.isArray(allTitlebars) && allTitlebars.some(other => other !== titlebarEl && typeof cur.contains === 'function' && cur.contains(other))) {
            break;
        }
        scope = cur;
        cur = cur.parentElement;
    }
    return scope;
}

/**
 * Resolve project attribution status ('project' | 'none' | 'unknown') scoped strictly to a single pane titlebar.
 */
export function resolveTitlebarProjectState(titlebarEl, allTitlebars = null) {
    if (!titlebarEl || typeof titlebarEl.querySelector !== 'function') {
        return { status: 'unknown', project: null };
    }

    const inner = extractProjectStateFromContainer(titlebarEl, { narrowToTopbarAnchor: false });
    if (inner.status === 'project' && inner.project) {
        return { status: 'project', project: inner.project };
    }
    if (inner.status === 'loading') {
        return { status: 'unknown', project: null };
    }

    let sawExplicitNone = Boolean(inner.sawExplicitNone);

    // Check enclosing split pane's project-selector-trigger (for New Chat panes without breadcrumbs)
    const paneRoot = typeof titlebarEl.closest === 'function' ? titlebarEl.closest('[data-pane-id], [data-tiling-pane]') : null;
    if (paneRoot && typeof paneRoot.querySelector === 'function') {
        const paneTrigger = paneRoot.querySelector('[data-testid="project-selector-trigger"]');
        if (paneTrigger && typeof paneTrigger.closest === 'function' && paneTrigger.closest('[data-pane-id], [data-tiling-pane]') === paneRoot) {
            const cls = classifyProjectLabel(extractTriggerRawLabel(paneTrigger));
            if (cls.status === 'project') {
                return { status: 'project', project: cls.project };
            }
            if (cls.status === 'loading') {
                return { status: 'unknown', project: null };
            }
            if (cls.status === 'none') {
                sawExplicitNone = true;
            }
        }
    }

    let exclusiveScope = null;
    if (Array.isArray(allTitlebars) && allTitlebars.length > 0) {
        exclusiveScope = findExclusivePaneScope(titlebarEl, allTitlebars);
        if (exclusiveScope && exclusiveScope !== titlebarEl && typeof exclusiveScope.querySelector === 'function') {
            const scopeTrigger = exclusiveScope.querySelector('[data-testid="project-selector-trigger"]');
            if (scopeTrigger) {
                const cls = classifyProjectLabel(extractTriggerRawLabel(scopeTrigger));
                if (cls.status === 'project') {
                    return { status: 'project', project: cls.project };
                }
                if (cls.status === 'loading') {
                    return { status: 'unknown', project: null };
                }
                if (cls.status === 'none') {
                    sawExplicitNone = true;
                }
            }
        }
    }

    if (sawExplicitNone || inner.sawConversationBreadcrumb) {
        return { status: 'none', project: null };
    }

    if (Array.isArray(allTitlebars) && allTitlebars.length > 1) {
        const hasMoreActions = Boolean(titlebarEl.querySelector('[data-testid="titlebar-more-actions"]'));
        const hasNativeEditor = Boolean(titlebarEl.querySelector('[data-testid^="open-editor"], [data-testid="install-editor"]'));
        const scopeHasConvView = Boolean(exclusiveScope && typeof exclusiveScope.querySelector === 'function' && exclusiveScope.querySelector('[data-testid="conversation-view"]'));
        if (hasMoreActions && !hasNativeEditor && scopeHasConvView) {
            return { status: 'none', project: null };
        }
    }

    return { status: 'unknown', project: null };
}

/**
 * Extract active project name scoped strictly to a single pane titlebar (or its enclosing split pane).
 */
export function extractProjectNameFromTitlebar(titlebarEl, allTitlebars = null) {
    return resolveTitlebarProjectState(titlebarEl, allTitlebars).project;
}

/**
 * Query leaf pane titlebars so nested structural matches never duplicate work on ancestors.
 */
export function getLeafPaneTitlebars(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    const raw = Array.from(root.querySelectorAll(PANE_TITLEBAR_SELECTOR) || []);
    return raw.filter(el => !raw.some(other => other !== el && el.contains(other)));
}

function syncSplitPaneTitlebars() {
    const titlebars = getLeafPaneTitlebars(document);

    if (previewProject || titlebars.length <= 1) {
        for (const titlebarEl of titlebars) {
            clearThemeVars(titlebarEl);
            paneStateMap.delete(titlebarEl);
        }
        return;
    }

    for (const titlebarEl of titlebars) {
        const state = paneStateMap.get(titlebarEl) || { project: '', inFlightProject: '', requestSeq: 0 };
        const paneRes = resolveTitlebarProjectState(titlebarEl, titlebars);

        if (paneRes.status === 'none') {
            paneStateMap.delete(titlebarEl);
            applyThemeVars(titlebarEl, null);
            continue;
        }

        const resolvedProject = paneRes.project || state.project;

        if (!resolvedProject) {
            clearThemeVars(titlebarEl);
            continue;
        }

        const isPaneVarMissing = !titlebarEl.style.getPropertyValue(TOPBAR_BG_VAR);
        if (resolvedProject !== state.project || (isPaneVarMissing && state.inFlightProject !== resolvedProject)) {
            state.project = resolvedProject;
            state.inFlightProject = resolvedProject;
            state.requestSeq += 1;
            const reqSeq = state.requestSeq;
            paneStateMap.set(titlebarEl, state);

            fetchThemeColor(resolvedProject)
                .then(color => {
                    if (!titlebarEl.isConnected) return;
                    const latest = paneStateMap.get(titlebarEl);
                    if (!latest || latest.requestSeq !== reqSeq) return;
                    applyThemeVars(titlebarEl, color);
                })
                .finally(() => {
                    const latest = paneStateMap.get(titlebarEl);
                    if (latest && latest.requestSeq === reqSeq) {
                        latest.inFlightProject = '';
                    }
                });
        }
    }
}

async function syncTopbarTheme(projectName) {
    const reqSeq = ++themeRequestSeq;
    const color = await fetchThemeColor(projectName);
    if (reqSeq !== themeRequestSeq) return;
    applyThemeVars(document.documentElement, color);
}

/**
 * Temporarily override the topbar theme color to preview another project (e.g. from the PM dashboard switcher).
 * Pass null or "" to clear preview mode and immediately restore the active conversation's project color.
 */
export function setTopbarPreviewProject(projectName) {
    const normalized = projectName ? String(projectName).trim() : '';

    if (normalized) {
        previewProject = normalized;
        currentProject = '';
        if (typeof checkAndSyncFn === 'function') {
            checkAndSyncFn();
        } else {
            currentProject = normalized;
            syncTopbarTheme(normalized);
        }
        return;
    }

    previewProject = '';
    currentProject = '';
    paneStateMap = new WeakMap();
    themeRequestSeq += 1;

    if (typeof checkAndSyncFn === 'function') {
        checkAndSyncFn();
    } else if (typeof document !== 'undefined') {
        applyThemeVars(document.documentElement, null);
    }
}

export function initTopbar() {
    // 注入顶栏变色的 CSS 样式
    const style = document.createElement('style');
    style.textContent = `
        /*
         * [Bug Fix Document]
         * 1. Problem: The previous CSS selectors targeting the topbar were extremely fragile (e.g., #root > div...) and broke when the DOM structure updated. Furthermore, relying purely on buttons failed when the titlebar was empty.
         * 2. Method: Replaced fragile DOM paths with robust characteristic-based selectors using :has() and [style*="app-region: drag"] to capture the structural layout directly.
         * 3. Caveat: If the application removes or alters these specific attributes (data-testid, app-region), the topbar will lose its customized background color again.
         * 4. SPA Bug: React route changes (like navigating to "New Chat") can wipe document.documentElement.style, losing CSS variables. We now use MutationObserver to detect variable loss and restore them, while gracefully handling "New Chat" empty DOM states by falling back to currentProject and adding open-editor buttons to the CSS selector.
         * 5. Split-Pane Titlebar Bug: New multi-pane splits render per-pane titlebars ('div[class*="@container/titlebar"]' with '[data-testid="pane-titlebar-toolbar"]') that lack 'app-region: drag' and can be overridden by 'background.js' browser-hole transparent rules '(0, 7, 1)'. We now target them directly, boost specificity with ':is(html, #ag-topbar-specificity)', and inject per-pane CSS variables independently based on each pane's project.
         * 6. New Chat Project Switch Bug: Stamping inline '--topbar-bg-color: transparent' onto a single main titlebar blocks inheriting updated colors from 'document.documentElement' when switching projects in New Chat. Single-pane mode now clears per-pane inline vars so inheritance stays synced, while multi-pane New Chat panes resolve '[data-testid="project-selector-trigger"]' via exclusive ancestor scope.
         * 7. Projectless Conversation Leakage: Conversations without a project ("Outside of project", unattached '/c/<uuid>' with only a 'Conversation:' breadcrumb) previously fell back to previous 'currentProject' / 'state.project' and inherited the prior conversation's color. We now distinguish explicit 'none' from transient 'unknown' via 'resolveActiveProjectState' / 'resolveTitlebarProjectState' and explicitly set 'transparent'/'inherit' (while keeping single-pane cleared to inherit 'document.documentElement').
         */
        /* 智能追踪特征选择器（兼容旧版备选） */
        :is(html, #ag-topbar-specificity) :is(
            div.shrink-0[style*="app-region: drag"],
            div.select-none.justify-between[style*="app-region: drag"],
            div[class*="@container/titlebar"],
            div.select-none.justify-between:has([data-testid="pane-titlebar-toolbar"]),
            div.select-none.justify-between:has(button[data-testid="titlebar-more-actions"]),
            div.select-none.justify-between:has([data-testid="breadcrumb-segment"]),
            div.flex.justify-between:has([data-testid^="open-editor"]),
            div.flex.justify-between:has([data-testid="install-editor"]),
            div.border-b:has(button[data-tab-id="overview"]),
            div[data-active-tab-id],
            div[data-side-panel-strip],
            [data-side-panel-strip],
            header, [data-test-id="chat-header"], .top-bar-class,
            div:has(> button[data-testid="close-aux-pane"])
        ) {
            background-color: var(--topbar-bg-color, transparent) !important;
            color: var(--topbar-text-color, inherit) !important;
            
            /* Material 3 & Web Components Shadow DOM 穿透变量 */
            --md-icon-color: var(--topbar-text-color) !important;
            --md-icon-button-icon-color: var(--topbar-text-color) !important;
            --md-sys-color-on-surface: var(--topbar-text-color) !important;
            --md-sys-color-on-surface-variant: var(--topbar-text-color) !important;
            --md-sys-color-primary: var(--topbar-text-color) !important;
            --gm3-sys-color-on-surface: var(--topbar-text-color) !important;
            --gm3-sys-color-on-surface-variant: var(--topbar-text-color) !important;
            --icon-color: var(--topbar-text-color) !important;

            transition: background-color 0.3s ease, color 0.3s ease;
        }

        /* 强制穿透：覆盖内部元素（span, button, svg 等）自带的 Tailwind 颜色，强制跟随 Topbar 变色 */
        :is(html, #ag-topbar-specificity) :is(
            div.shrink-0[style*="app-region: drag"],
            div.select-none.justify-between[style*="app-region: drag"],
            div[class*="@container/titlebar"],
            div.select-none.justify-between:has([data-testid="pane-titlebar-toolbar"]),
            div.select-none.justify-between:has(button[data-testid="titlebar-more-actions"]),
            div.select-none.justify-between:has([data-testid="breadcrumb-segment"]),
            div.flex.justify-between:has([data-testid^="open-editor"]),
            div.flex.justify-between:has([data-testid="install-editor"]),
            div.border-b:has(button[data-tab-id="overview"]),
            div[data-active-tab-id],
            div[data-side-panel-strip],
            [data-side-panel-strip],
            header, [data-test-id="chat-header"], .top-bar-class,
            div:has(> button[data-testid="close-aux-pane"])
        ) *:not(#ag-dummy-bump-specificity):not([data-testid="app-update-button"]):not([data-testid="app-update-button"] *) {
            color: var(--topbar-text-color, inherit) !important;
        }

        /* 针对那些游离在主容器之外的独立顶栏按钮（侧边栏开关、前进后退、辅助面板开关等）进行硬匹配 */
        :is(
            button[data-testid="sidebar-toggle"],
            button[aria-label="Go Back"],
            button[aria-label="Go Forward"],
            button[data-testid="sidebar-search-button"],
            button[data-testid="toggle-aux-sidebar"],
            button#leviosa-pm-btn
        ),
        :is(
            button[data-testid="sidebar-toggle"],
            button[aria-label="Go Back"],
            button[aria-label="Go Forward"],
            button[data-testid="sidebar-search-button"],
            button[data-testid="toggle-aux-sidebar"],
            button#leviosa-pm-btn
        ) * {
            color: var(--topbar-text-color, inherit) !important;
            -webkit-app-region: no-drag !important;
            app-region: no-drag !important;
        }

        /* 消除顶栏右侧浮动集群 (toggle-aux-sidebar 外层) 原生自带的 --shell-canvas 黑底与左侧渐隐黑边 (right-cluster-fade) */
        :is(
            div:has(> button[data-testid="toggle-aux-sidebar"]),
            .agy-inset-shell > div.absolute [class*="shell-canvas"],
            [data-testid="right-cluster-fade"],
            [data-testid="left-cluster-fade"],
            [data-testid$="-cluster-fade"],
            [data-testid="pane-titlebar-toolbar"]
        ) {
            background: transparent !important;
            background-color: transparent !important;
            background-image: none !important;
            box-shadow: none !important;
        }
    `;
    document.head.appendChild(style);

    const checkAndSync = () => {
        if (previewProject) {
            const isVarMissing = !document.documentElement.style.getPropertyValue(TOPBAR_BG_VAR);
            if (previewProject !== currentProject || isVarMissing) {
                currentProject = previewProject;
                syncTopbarTheme(previewProject);
            }
            syncSplitPaneTitlebars();
            return;
        }

        const activeState = resolveActiveProjectState();

        if (activeState.status === 'none') {
            if (currentProject !== "" || document.documentElement.style.getPropertyValue(TOPBAR_BG_VAR) !== 'transparent') {
                console.log('[Antigravity] 当前对话无项目归属，清除顶栏主题色');
                currentProject = "";
                applyThemeVars(document.documentElement, null);
            }
        } else {
            // 如果提取不到项目名（如 SPA 瞬态），回退使用已知的 currentProject，防止在新对话页面 UI 隐藏项目名时闪烁失效
            const foundProject = activeState.project || currentProject;

            // 检查 CSS 变量是否被 SPA 路由重置了（React 等框架在路由切换时可能会清空 html 的 inline style）
            const isVarMissing = foundProject && !document.documentElement.style.getPropertyValue(TOPBAR_BG_VAR);

            if (foundProject && (foundProject !== currentProject || isVarMissing)) {
                // 如果发现了新的项目，或者变量丢失了，则进行同步
                if (foundProject !== currentProject) {
                    console.log(`[Antigravity] 识别到当前项目变化: ${foundProject}`);
                } else {
                    console.log(`[Antigravity] SPA 路由切换导致主题变量丢失，尝试重新注入...`);
                }
                currentProject = foundProject;
                syncTopbarTheme(currentProject);
            } else if (!foundProject && document.documentElement.style.getPropertyValue(TOPBAR_BG_VAR)) {
                applyThemeVars(document.documentElement, null);
            }
        }

        // 多分屏场景下，为每个独立分屏顶栏注入各自对应项目的主题色与文字对比度变量
        syncSplitPaneTitlebars();
    };

    checkAndSyncFn = checkAndSync;

    /*
     * [Bug Fix Document - Task idle_raf_polling_throttle_127]
     * 1. Problem: topbar_color ran an unconditional 1500ms setInterval even while the Electron
     *    window was unfocused/occluded (macOS launches Electron with CalculateNativeWinOcclusion
     *    disabled, keeping document.hidden === false), and its MutationObserver scheduled rAF
     *    syncs on every text/self-injected leviosa mutation.
     * 2. Method: Added fast-skip filtering in the persistent MutationObserver for non-Element
     *    and #leviosa-* / .leviosa-* nodes (excluding host .leviosa-settings-dialog-card), and
     *    replaced the 1500ms interval with a focus/visibility-aware 5000ms safety timer that
     *    pauses completely when unfocused or hidden, plus immediate scheduleSync() on popstate,
     *    focus, and visibilitychange.
     * 3. Caveat: Never disconnect the MutationObserver or remove the isVarMissing guard in
     *    checkAndSync() (per spa-css-variables-loss.md).
     */
    const hasSelfLeviosaClass = (node) => {
        if (!node) return false;
        if (node.classList && typeof node.classList.forEach === 'function') {
            let found = false;
            node.classList.forEach((cls) => {
                if (cls.startsWith('leviosa-') && cls !== 'leviosa-settings-dialog-card') {
                    found = true;
                }
            });
            return found;
        }
        if (typeof node.className === 'string' && node.className) {
            return node.className.split(/\s+/).some(
                (cls) => cls.startsWith('leviosa-') && cls !== 'leviosa-settings-dialog-card'
            );
        }
        return false;
    };

    const isSelfLeviosaNode = (node) => {
        if (!node || node.nodeType !== 1) return false;
        if (typeof node.id === 'string' && node.id.startsWith('leviosa-')) return true;
        if (hasSelfLeviosaClass(node)) return true;
        if (typeof node.closest === 'function') {
            if (node.closest('[id^="leviosa-"]')) return true;
            const leviosaAncestor = node.closest('[class*="leviosa-"]');
            if (leviosaAncestor && hasSelfLeviosaClass(leviosaAncestor)) return true;
        }
        return false;
    };

    const hasRelevantHostMutation = (records) => {
        if (!Array.isArray(records) || records.length === 0) return false;
        for (const m of records) {
            if (m.target && isSelfLeviosaNode(m.target)) continue;
            const added = m.addedNodes;
            if (added) {
                for (let i = 0; i < added.length; i++) {
                    const n = added[i];
                    if (n && n.nodeType === 1 && !isSelfLeviosaNode(n)) return true;
                }
            }
            const removed = m.removedNodes;
            if (removed) {
                for (let i = 0; i < removed.length; i++) {
                    const n = removed[i];
                    if (n && n.nodeType === 1 && !isSelfLeviosaNode(n)) return true;
                }
            }
        }
        return false;
    };

    let rafId = null;
    const scheduleSync = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            checkAndSync();
        });
    };

    const observer = new MutationObserver((records) => {
        if (!hasRelevantHostMutation(records)) return;
        scheduleSync();
    });
    observer.observe(document.body, { childList: true, subtree: true });

    const isWindowActive = () => {
        if (typeof document === 'undefined') return false;
        return !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus());
    };

    let safetyIntervalId = null;
    const pauseSafetyTimer = () => {
        if (safetyIntervalId !== null) {
            clearInterval(safetyIntervalId);
            safetyIntervalId = null;
        }
    };
    const startSafetyTimer = () => {
        if (safetyIntervalId !== null) return;
        // 安全网：仅在窗口可见且聚焦时以 5000ms 低频检查，防止 React 无缝路由静默刷掉 inline style
        safetyIntervalId = setInterval(() => {
            if (!isWindowActive()) {
                pauseSafetyTimer();
                return;
            }
            checkAndSync();
        }, 5000);
    };
    const syncActivityState = (triggerImmediateSync = false) => {
        if (isWindowActive()) {
            startSafetyTimer();
            if (triggerImmediateSync) {
                scheduleSync();
            }
        } else {
            pauseSafetyTimer();
        }
    };

    window.addEventListener('focus', () => syncActivityState(true));
    window.addEventListener('blur', () => pauseSafetyTimer());
    document.addEventListener('visibilitychange', () => syncActivityState(true));
    window.addEventListener('popstate', () => scheduleSync());

    syncActivityState(false);
    checkAndSync();
    setTimeout(checkAndSync, 600);
}
