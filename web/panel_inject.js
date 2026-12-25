/**
 * web/panel_inject.js
 */
import { extractActiveProjectName } from './project_opener.js';
import { setTopbarPreviewProject } from './topbar_color.js';

function escapeAttr(val) {
    if (val === undefined || val === null) return '';
    return String(val)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function parseTaskNumberAndSlug(taskId, explicitNum) {
    const raw = String(taskId || '');
    const noExt = raw.replace(/\.md$/i, '');
    if (explicitNum) {
        return { taskNumber: String(explicitNum).replace(/^#/, ''), displaySlug: noExt };
    }
    const trailingMatch = noExt.match(/^(.*?)[_-](\d+)$/);
    if (trailingMatch) {
        return { taskNumber: trailingMatch[2], displaySlug: trailingMatch[1] || noExt };
    }
    const leadingMatch = noExt.match(/^(\d+)[_-](.+)$/);
    if (leadingMatch) {
        return { taskNumber: leadingMatch[1], displaySlug: leadingMatch[2] };
    }
    if (/^\d+$/.test(noExt)) {
        return { taskNumber: noExt, displaySlug: noExt };
    }
    return { taskNumber: null, displaySlug: noExt };
}

export function initPanelInject() {
    const API_BASE = 'http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/pm_dashboard_api';
    const PROJECT_SELECTOR_TRIGGER_QUERY = '[data-testid="project-selector-trigger"]';
    const PROJECT_SELECTOR_ITEM_QUERY = '[data-testid="project-selector-item"], [data-testid="project-selector-clone-local-item"]';
    const SUPPRESS_SELECTOR_FLASH_CLASS = 'leviosa-pm-suppress-selector-flash';

    let isOpen = false;
    let wrapper = null;
    let panel = null;
    let animationFrameId = null;
    let closeHideTimer = null;
    let closeTransitionHandler = null;
    let openAnimRafId = null;
    let openAnimTimer = null;
    let openTransitionHandler = null;
    let isOpenAnimating = false;
    let pendingDeferredRender = null;
    let renderedProjectKey = null;
    let renderedTasksSignature = null;
    const projectTasksCache = new Map();
    let cachedReactNavigate = null;
    let activeViewProject = null;
    let isSwitcherExpanded = false;
    let switcherSearchQuery = '';
    let isProgrammaticSelectorClick = false;
    let hostSwitchSeq = 0;
    let switcherHintTimer = null;
    let projectsList = [];
    let projectsFetchSeq = 0;
    let tasksFetchSeq = 0;
    const expandedCompletedArchivedProjects = new Set();

    function getCurrentConversationUuid() {
        const match = window.location.pathname.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        return match ? match[1].toLowerCase() : null;
    }

    function isInsideLeviosa(el) {
        if (!el) return false;
        if (typeof el.id === 'string' && el.id.startsWith('leviosa-')) return true;
        if (typeof el.closest === 'function' && el.closest('[id^="leviosa-"]')) return true;
        return false;
    }

    function isElementVisibleForSync(el) {
        if (!el || el.isConnected === false) return false;
        if (typeof el.getBoundingClientRect === 'function') {
            const r = el.getBoundingClientRect();
            return Boolean(r && r.width > 0 && r.height > 0);
        }
        return true;
    }

    function findNewChatProjectSelectorTrigger() {
        if (getCurrentConversationUuid()) return null;
        const nodes = document.querySelectorAll(PROJECT_SELECTOR_TRIGGER_QUERY);
        if (!nodes || nodes.length === 0) return null;

        const visible = [];
        for (const el of nodes) {
            if (isInsideLeviosa(el)) continue;
            if (!isElementVisibleForSync(el)) continue;
            visible.push(el);
        }
        if (visible.length === 0) return null;
        if (visible.length === 1) return visible[0];

        const activeEl = document.activeElement;
        if (activeEl) {
            for (const trigger of visible) {
                if (trigger === activeEl) return trigger;
                const paneRoot = typeof trigger.closest === 'function'
                    ? trigger.closest('[data-pane-id], [data-tiling-pane], section, main')
                    : null;
                if (paneRoot && typeof paneRoot.contains === 'function' && paneRoot.contains(activeEl)) {
                    return trigger;
                }
            }
        }
        return visible[0];
    }

    function readTriggerLabel(trigger) {
        if (!trigger) return '';
        const span = typeof trigger.querySelector === 'function' ? trigger.querySelector('span.truncate') : null;
        if (span && span.textContent && span.textContent.trim()) {
            return span.textContent.trim();
        }
        const ariaLabel = typeof trigger.getAttribute === 'function' ? (trigger.getAttribute('aria-label') || '') : '';
        const match = ariaLabel.match(/current:\s*(.+)$/i);
        if (match && match[1]) {
            return match[1].trim();
        }
        return (trigger.textContent || '').trim();
    }

    function isNewChatProjectSyncMode() {
        return Boolean(findNewChatProjectSelectorTrigger());
    }

    function programmaticClick(el) {
        if (!el || typeof el.click !== 'function') return false;
        const prev = isProgrammaticSelectorClick;
        isProgrammaticSelectorClick = true;
        try {
            el.click();
            return true;
        } finally {
            isProgrammaticSelectorClick = prev;
        }
    }

    function setSelectorFlashSuppression(active) {
        const root = document.documentElement;
        if (!root || !root.classList) return;
        if (active) {
            root.classList.add(SUPPRESS_SELECTOR_FLASH_CLASS);
        } else {
            root.classList.remove(SUPPRESS_SELECTOR_FLASH_CLASS);
        }
    }

    function sleepMs(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function findMatchingProjectSelectorItem(targetProject) {
        const target = String(targetProject || '').trim();
        if (!target) return { matched: null, count: 0 };
        const targetLower = target.toLowerCase();
        const items = Array.from(document.querySelectorAll(PROJECT_SELECTOR_ITEM_QUERY) || [])
            .filter(el => !isInsideLeviosa(el));
        if (items.length === 0) return { matched: null, count: 0 };

        for (const item of items) {
            const attrName = typeof item.getAttribute === 'function' ? (item.getAttribute('data-project-name') || '').trim() : '';
            if (attrName && attrName === target) {
                return { matched: item, count: items.length };
            }
        }
        for (const item of items) {
            const attrName = typeof item.getAttribute === 'function' ? (item.getAttribute('data-project-name') || '').trim() : '';
            if (attrName && attrName.toLowerCase() === targetLower) {
                return { matched: item, count: items.length };
            }
        }
        for (const item of items) {
            const attrName = typeof item.getAttribute === 'function' ? item.getAttribute('data-project-name') : null;
            if (attrName !== null && attrName !== undefined && String(attrName).trim() !== '') continue;
            const txt = (item.textContent || '').trim();
            if (txt === target || txt.toLowerCase() === targetLower) {
                return { matched: item, count: items.length };
            }
        }
        return { matched: null, count: items.length };
    }

    async function switchHostNewChatProject(targetProject, seq) {
        const trigger = findNewChatProjectSelectorTrigger();
        if (!trigger) return { synced: false, reason: 'no_trigger' };

        if (readTriggerLabel(trigger).toLowerCase() === String(targetProject || '').trim().toLowerCase()) {
            return { synced: true, alreadySelected: true };
        }

        setSelectorFlashSuppression(true);
        try {
            const initialItems = document.querySelectorAll(PROJECT_SELECTOR_ITEM_QUERY);
            if (!initialItems || initialItems.length === 0) {
                programmaticClick(trigger);
            }

            let lastItemCount = 0;
            let stableTicksWithItems = 0;
            for (let i = 0; i < 30; i++) {
                if (seq !== hostSwitchSeq) {
                    return { synced: false, reason: 'superseded' };
                }
                const { matched, count } = findMatchingProjectSelectorItem(targetProject);
                if (matched) {
                    programmaticClick(matched);
                    return { synced: true };
                }
                if (count > 0) {
                    if (count > lastItemCount) {
                        lastItemCount = count;
                        stableTicksWithItems = 0;
                    } else {
                        stableTicksWithItems += 1;
                    }
                    if (stableTicksWithItems >= 3) {
                        break;
                    }
                }
                await sleepMs(20);
            }

            if (seq !== hostSwitchSeq) {
                return { synced: false, reason: 'superseded' };
            }

            const openItems = document.querySelectorAll(PROJECT_SELECTOR_ITEM_QUERY);
            if (openItems && openItems.length > 0 && trigger.isConnected !== false) {
                programmaticClick(trigger);
            }
            return { synced: false, reason: 'item_not_found' };
        } finally {
            if (seq === hostSwitchSeq) {
                setSelectorFlashSuppression(false);
            }
        }
    }

    function clearSwitcherHint() {
        if (switcherHintTimer) {
            clearTimeout(switcherHintTimer);
            switcherHintTimer = null;
        }
        const existing = document.getElementById('leviosa-pm-switcher-hint');
        if (existing && typeof existing.remove === 'function') {
            existing.remove();
        }
    }

    function showSwitcherHint(message) {
        clearSwitcherHint();
        const switcherBar = panel ? panel.querySelector('#leviosa-pm-switcher-bar') : document.getElementById('leviosa-pm-switcher-bar');
        if (!switcherBar) return;
        const hint = document.createElement('div');
        hint.id = 'leviosa-pm-switcher-hint';
        hint.setAttribute('role', 'status');
        hint.textContent = message;
        switcherBar.appendChild(hint);

        switcherHintTimer = setTimeout(() => {
            if (hint.classList) hint.classList.add('is-fading');
            switcherHintTimer = setTimeout(() => {
                switcherHintTimer = null;
                if (hint.parentNode) {
                    if (typeof hint.remove === 'function') hint.remove();
                    else hint.parentNode.removeChild(hint);
                }
            }, 220);
        }, 2200);
    }

    function tryReactNavigate(targetPath) {
        if (typeof cachedReactNavigate === 'function') {
            try {
                cachedReactNavigate(targetPath);
                return true;
            } catch (e) {
                cachedReactNavigate = null;
            }
        }

        const candidateNodes = [
            document.querySelector('[data-testid="new-conversation-button"]'),
            document.querySelector('[data-testid="history-button"]'),
            document.querySelector('nav a[href^="/"]'),
            document.querySelector('aside a[href^="/"]'),
            document.querySelector('#root')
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
                        try { cachedReactNavigate(targetPath); return true; } catch (e) {}
                    }
                    if (props.router && typeof props.router.navigate === 'function') {
                        cachedReactNavigate = (p) => props.router.navigate(p);
                        try { cachedReactNavigate(targetPath); return true; } catch (e) {}
                    }
                    if (props.value && props.value.navigator && typeof props.value.navigator.push === 'function') {
                        cachedReactNavigate = (p) => props.value.navigator.push(p);
                        try { cachedReactNavigate(targetPath); return true; } catch (e) {}
                    }
                }

                if (curr.memoizedState) {
                    let stateNode = curr.memoizedState;
                    let hookDepth = 0;
                    while (stateNode && hookDepth < 15) {
                        if (stateNode.memoizedState) {
                            const ms = stateNode.memoizedState;
                            if (typeof ms === 'function') {
                                if (ms.name === 'navigate' || ms.toString().includes('navigate') || ms.toString().includes('dispatch')) {
                                    try {
                                        ms(targetPath);
                                        cachedReactNavigate = ms;
                                        return true;
                                    } catch (e) {}
                                }
                            } else if (Array.isArray(ms) && ms.length > 1 && Array.isArray(ms[1])) {
                                for (const dep of ms[1]) {
                                    if (typeof dep === 'function') {
                                        try {
                                            dep(targetPath);
                                            cachedReactNavigate = dep;
                                            return true;
                                        } catch (e) {}
                                    }
                                }
                            }
                        }
                        stateNode = stateNode.next;
                        hookDepth++;
                    }
                }

                if (curr.dependencies && curr.dependencies.firstContext) {
                    let ctx = curr.dependencies.firstContext;
                    while (ctx) {
                        const val = ctx.memoizedValue;
                        if (val) {
                            if (typeof val.navigate === 'function') {
                                cachedReactNavigate = val.navigate;
                                try { cachedReactNavigate(targetPath); return true; } catch (e) {}
                            }
                            if (val.navigator && typeof val.navigator.push === 'function') {
                                cachedReactNavigate = (p) => val.navigator.push(p);
                                try { cachedReactNavigate(targetPath); return true; } catch (e) {}
                            }
                            if (val.router && typeof val.router.navigate === 'function') {
                                cachedReactNavigate = (p) => val.router.navigate(p);
                                try { cachedReactNavigate(targetPath); return true; } catch (e) {}
                            }
                        }
                        ctx = ctx.next;
                    }
                }

                curr = curr.return;
                depth++;
            }
        }

        return false;
    }

    function getCurrentProjectName() {
        let proj = extractActiveProjectName();
        if (proj && proj !== 'Unknown') return proj;

        try {
            const activeSidebarRow = document.querySelector('nav a[href="' + window.location.pathname + '"]')
                                    || document.querySelector('div[role="button"].bg-secondary, button.bg-secondary, .group.bg-secondary');

            if (activeSidebarRow) {
                const rowDom = activeSidebarRow.closest('div[role="button"], button, a, .group, [data-testid="conversation-row-sidebar"]');
                if (rowDom) {
                    const subtext = rowDom.getAttribute('data-subtext');
                    if (subtext && subtext.trim()) return subtext.trim();

                    const projectSpan = rowDom.querySelector('.text-sm.text-muted-foreground, .text-xs.text-muted-foreground, .text-\\[10px\\]');
                    if (projectSpan && projectSpan.textContent) {
                        return projectSpan.textContent.trim();
                    }
                }
            }
        } catch (e) {}

        return null;
    }

    function ensureStyles() {
        if (document.getElementById('leviosa-pm-styles')) return;
        const style = document.createElement('style');
        style.id = 'leviosa-pm-styles';
        style.textContent = `
            #leviosa-pm-btn,
            #leviosa-pm-btn * {
                -webkit-app-region: no-drag !important;
                app-region: no-drag !important;
                cursor: pointer !important;
            }
            #leviosa-pm-wrapper,
            #leviosa-pm-panel,
            #leviosa-pm-panel * {
                -webkit-app-region: no-drag !important;
                app-region: no-drag !important;
            }
            .leviosa-session-current-badge {
                background-color: rgba(14, 165, 233, 0.20);
                color: rgb(125, 211, 252);
                border: 1px solid rgba(56, 189, 248, 0.40);
            }
            .leviosa-session-jump-btn {
                background-color: rgba(99, 102, 241, 0.15);
                color: rgb(165, 180, 252);
                border: 1px solid rgba(129, 140, 248, 0.30);
                transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
            }
            .leviosa-session-jump-btn:hover {
                background-color: rgba(99, 102, 241, 0.30);
                border-color: rgba(129, 140, 248, 0.50);
                color: rgb(199, 210, 254);
            }
            .leviosa-session-cold-pill {
                background-color: rgba(255, 255, 255, 0.04);
                color: rgba(156, 163, 175, 0.78);
                border: 1px solid rgba(255, 255, 255, 0.10);
            }
            #leviosa-pm-switcher-bar {
                position: absolute;
                top: 8px;
                left: 12px;
                z-index: 30;
                display: inline-flex;
                flex-direction: column;
                align-items: flex-start;
            }
            .leviosa-pm-color-dot {
                width: 7px;
                height: 7px;
                border-radius: 9999px;
                flex-shrink: 0;
            }
            #leviosa-pm-switcher-trigger.is-collapsed {
                width: 26px;
                height: 26px;
                padding: 0;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 2px;
                border-radius: 7px;
                background-color: rgba(16, 20, 28, 0.52);
                border: 1px solid rgba(255, 255, 255, 0.12);
                color: rgba(209, 213, 219, 0.78);
                backdrop-filter: blur(14px) saturate(150%);
                -webkit-backdrop-filter: blur(14px) saturate(150%);
                opacity: 0.78;
                cursor: pointer;
                transition: opacity 0.15s ease, background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
            }
            #leviosa-pm-switcher-trigger.is-collapsed:hover,
            #leviosa-pm-switcher-trigger.is-collapsed:focus-visible {
                opacity: 1;
                background-color: rgba(16, 20, 28, 0.82);
                border-color: rgba(255, 255, 255, 0.22);
                color: #ffffff;
                outline: none;
            }
            #leviosa-pm-switcher-capsule {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                padding: 3px 8px;
                border-radius: 9999px;
                background-color: rgba(16, 20, 28, 0.86);
                border: 1px solid rgba(255, 255, 255, 0.18);
                backdrop-filter: blur(18px) saturate(160%);
                -webkit-backdrop-filter: blur(18px) saturate(160%);
                box-shadow: 0 8px 24px rgba(0, 0, 0, 0.38);
            }
            #leviosa-pm-switcher-trigger.is-expanded {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                background: transparent;
                border: none;
                padding: 1px 2px;
                color: #f3f4f6;
                font-size: 11px;
                line-height: 16px;
                font-weight: 500;
                cursor: pointer;
                outline: none;
                max-width: 220px;
            }
            #leviosa-pm-switcher-trigger.is-expanded:hover {
                color: #ffffff;
            }
            #leviosa-pm-reset-project-btn {
                background-color: rgba(255, 255, 255, 0.08);
                color: rgba(209, 213, 219, 0.92);
                border: 1px solid rgba(255, 255, 255, 0.14);
                border-radius: 9999px;
                padding: 1px 6px;
                font-size: 10px;
                line-height: 14px;
                cursor: pointer;
                flex-shrink: 0;
                transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
            }
            #leviosa-pm-reset-project-btn:hover {
                background-color: rgba(59, 130, 246, 0.24);
                border-color: rgba(96, 165, 250, 0.48);
                color: #ffffff;
            }
            #leviosa-pm-switcher-dropdown {
                margin-top: 6px;
                width: 236px;
                display: flex;
                flex-direction: column;
                gap: 4px;
                padding: 6px 4px 4px;
                overflow: hidden;
                border-radius: 0.625rem;
                background-color: rgba(16, 20, 28, 0.94);
                border: 1px solid rgba(255, 255, 255, 0.16);
                box-shadow: 0 16px 40px rgba(0, 0, 0, 0.60);
                backdrop-filter: blur(20px) saturate(180%);
                -webkit-backdrop-filter: blur(20px) saturate(180%);
            }
            #leviosa-pm-switcher-search-row {
                position: relative;
                display: flex;
                align-items: center;
                padding: 0 2px 4px;
                border-bottom: 1px solid rgba(255, 255, 255, 0.08);
                flex-shrink: 0;
            }
            #leviosa-pm-switcher-search {
                width: 100%;
                box-sizing: border-box;
                padding: 4px 22px 4px 8px;
                border-radius: 0.375rem;
                border: 1px solid rgba(255, 255, 255, 0.12);
                background-color: rgba(255, 255, 255, 0.06);
                color: #f3f4f6;
                font-size: 11px;
                line-height: 16px;
                outline: none;
                transition: border-color 0.12s ease, background-color 0.12s ease;
            }
            #leviosa-pm-switcher-search::placeholder {
                color: rgba(156, 163, 175, 0.68);
            }
            #leviosa-pm-switcher-search:focus {
                border-color: rgba(96, 165, 250, 0.52);
                background-color: rgba(255, 255, 255, 0.09);
            }
            #leviosa-pm-switcher-search-clear {
                position: absolute;
                right: 6px;
                top: 50%;
                transform: translateY(calc(-50% - 2px));
                width: 16px;
                height: 16px;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                border: none;
                border-radius: 9999px;
                background: transparent;
                color: rgba(156, 163, 175, 0.80);
                font-size: 12px;
                line-height: 1;
                padding: 0;
                cursor: pointer;
                transition: background-color 0.12s ease, color 0.12s ease;
            }
            #leviosa-pm-switcher-search-clear:hover {
                background-color: rgba(255, 255, 255, 0.12);
                color: #ffffff;
            }
            #leviosa-pm-switcher-search-clear.hidden {
                display: none;
            }
            #leviosa-pm-switcher-options {
                display: flex;
                flex-direction: column;
                gap: 2px;
                max-height: 196px;
                overflow-y: auto;
                overscroll-behavior: contain;
                scrollbar-width: thin;
                scrollbar-color: rgba(255, 255, 255, 0.22) transparent;
            }
            #leviosa-pm-switcher-options::-webkit-scrollbar {
                width: 4px;
            }
            #leviosa-pm-switcher-options::-webkit-scrollbar-track {
                background: transparent;
            }
            #leviosa-pm-switcher-options::-webkit-scrollbar-thumb {
                background: rgba(255, 255, 255, 0.20);
                border-radius: 9999px;
            }
            #leviosa-pm-switcher-hint {
                position: absolute;
                top: 2px;
                left: calc(100% + 8px);
                white-space: nowrap;
                padding: 3px 8px;
                border-radius: 9999px;
                background-color: rgba(16, 20, 28, 0.90);
                border: 1px solid rgba(251, 191, 36, 0.35);
                color: rgba(253, 230, 138, 0.95);
                font-size: 10px;
                line-height: 14px;
                box-shadow: 0 6px 18px rgba(0, 0, 0, 0.42);
                backdrop-filter: blur(14px) saturate(150%);
                -webkit-backdrop-filter: blur(14px) saturate(150%);
                pointer-events: none;
                opacity: 1;
                transition: opacity 0.2s ease;
            }
            #leviosa-pm-switcher-hint.is-fading {
                opacity: 0;
            }
            .leviosa-pm-option {
                width: 100%;
                display: flex;
                align-items: center;
                gap: 8px;
                padding: 5px 8px;
                border-radius: 0.375rem;
                background: transparent;
                border: none;
                color: #e5e7eb;
                font-size: 11px;
                line-height: 16px;
                cursor: pointer;
                text-align: left;
                transition: background-color 0.12s ease, color 0.12s ease;
            }
            .leviosa-pm-option:hover {
                background-color: rgba(255, 255, 255, 0.08);
                color: #ffffff;
            }
            .leviosa-pm-option.is-selected {
                background-color: rgba(59, 130, 246, 0.24);
                color: #ffffff;
                font-weight: 600;
            }
            @keyframes leviosa-pm-sync-slide {
                0% { transform: translateX(-100%); }
                100% { transform: translateX(300%); }
            }
            @keyframes leviosa-pm-skeleton-pulse {
                0%, 100% { opacity: 0.45; }
                50% { opacity: 0.85; }
            }
            #leviosa-pm-sync-bar {
                position: absolute;
                top: 0;
                left: 0;
                right: 0;
                height: 2px;
                z-index: 30;
                pointer-events: none;
                overflow: hidden;
                opacity: 0;
                transition: opacity 0.16s ease;
            }
            #leviosa-pm-sync-bar::after {
                content: '';
                display: block;
                width: 35%;
                height: 100%;
                border-radius: 9999px;
                background: linear-gradient(90deg, rgba(56, 189, 248, 0), rgba(56, 189, 248, 0.88), rgba(99, 102, 241, 0.85), rgba(56, 189, 248, 0));
                animation: none;
            }
            #leviosa-pm-sync-bar.is-syncing {
                opacity: 1;
            }
            #leviosa-pm-sync-bar.is-syncing::after {
                animation: leviosa-pm-sync-slide 1.1s ease-in-out infinite;
            }
            .leviosa-pm-skeleton-card {
                border-radius: 0.75rem;
                padding: 0.75rem;
                border: 1px solid rgba(255, 255, 255, 0.08);
                background-color: rgba(255, 255, 255, 0.05);
                animation: leviosa-pm-skeleton-pulse 1.3s ease-in-out infinite;
            }
            .leviosa-pm-skeleton-bar {
                height: 8px;
                border-radius: 9999px;
                background-color: rgba(255, 255, 255, 0.10);
            }
            html.leviosa-pm-suppress-selector-flash [role="menu"]:has([data-testid="project-selector-item"]),
            html.leviosa-pm-suppress-selector-flash [role="listbox"]:has([data-testid="project-selector-item"]),
            html.leviosa-pm-suppress-selector-flash [data-radix-popper-content-wrapper]:has([data-testid="project-selector-item"]),
            html.leviosa-pm-suppress-selector-flash [role="menu"]:has([data-testid="project-selector-clone-local-item"]),
            html.leviosa-pm-suppress-selector-flash [role="listbox"]:has([data-testid="project-selector-clone-local-item"]),
            html.leviosa-pm-suppress-selector-flash [data-radix-popper-content-wrapper]:has([data-testid="project-selector-clone-local-item"]) {
                opacity: 0 !important;
                pointer-events: none !important;
            }
        `;
        document.head.appendChild(style);
    }

    ensureStyles();

    const tryInjectPmBtn = () => {
        if (document.getElementById('leviosa-pm-btn')) return;
        const searchBtn = document.querySelector('[data-testid="sidebar-search-button"]');
        if (searchBtn) {
            injectButton(searchBtn);
        }
    };

    tryInjectPmBtn();

    const isSelfLeviosaNode = (node) => {
        if (!node || node.nodeType !== 1) return false;
        if (typeof node.id === 'string' && node.id.startsWith('leviosa-')) return true;
        if (typeof node.closest === 'function' && node.closest('[id^="leviosa-"]')) return true;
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
    const scheduleInject = () => {
        if (document.getElementById('leviosa-pm-btn')) return;
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            tryInjectPmBtn();
        });
    };

    const observer = new MutationObserver((records) => {
        if (document.getElementById('leviosa-pm-btn')) return;
        if (!hasRelevantHostMutation(records)) return;
        scheduleInject();
    });

    observer.observe(document.body, { childList: true, subtree: true });

    function injectButton(searchBtn) {
        ensureStyles();
        const pmBtn = document.createElement('button');
        pmBtn.id = 'leviosa-pm-btn';
        pmBtn.type = 'button';
        pmBtn.className = searchBtn.className;
        pmBtn.setAttribute('aria-label', 'Project Dashboard');
        pmBtn.setAttribute('data-no-drag', '');
        pmBtn.style.setProperty('-webkit-app-region', 'no-drag', 'important');
        pmBtn.style.setProperty('app-region', 'no-drag', 'important');
        pmBtn.style.cursor = 'pointer';
        pmBtn.style.pointerEvents = 'auto';
        pmBtn.innerHTML = `
            <span class="relative flex items-center justify-center pointer-events-none" style="width: 18px; height: 18px; -webkit-app-region: no-drag; app-region: no-drag;">
                <span class="absolute inset-0 flex items-center justify-center pointer-events-none">
                    <svg class="pointer-events-none" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
                        <line x1="3" y1="9" x2="21" y2="9"></line>
                        <line x1="9" y1="21" x2="9" y2="9"></line>
                    </svg>
                </span>
            </span>
        `;

        searchBtn.parentNode.insertBefore(pmBtn, searchBtn.nextSibling);
        pmBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            togglePanel();
        });

        if (!wrapper || !document.getElementById('leviosa-pm-wrapper')) {
            initPanel();
        }
    }

    function initPanel() {
        cancelPendingPanelClose();
        cancelPendingPanelOpen();
        pendingDeferredRender = null;
        wrapper = document.createElement('div');
        wrapper.id = 'leviosa-pm-wrapper';
        Object.assign(wrapper.style, {
            position: 'fixed',
            top: '44px',
            left: '0',
            width: '100vw',
            height: '0',
            overflow: 'hidden',
            visibility: 'hidden',
            zIndex: '99998',
            pointerEvents: 'none'
        });

        panel = document.createElement('div');
        panel.id = 'leviosa-pm-panel';
        Object.assign(panel.style, {
            position: 'absolute',
            top: '0',
            left: '0',
            width: '100%',
            height: '60vh',
            overflow: 'hidden',
            backgroundColor: 'rgba(16, 18, 24, 0.55)',
            borderBottom: '1px solid rgba(255, 255, 255, 0.12)',
            boxShadow: '0 16px 48px rgba(0, 0, 0, 0.4)',
            transform: 'translateY(-100%)',
            transition: 'transform 0.3s cubic-bezier(0.2, 0.8, 0.2, 1)',
            display: 'none',
            flexDirection: 'column',
            pointerEvents: 'auto'
        });

        // 视口无缝锚定背景层（始终充满真实屏幕宽高，解决侧边栏开启时宽度压缩导致背景缩放偏移的问题）
        const bgLayer = document.createElement('div');
        bgLayer.id = 'leviosa-pm-bg';
        Object.assign(bgLayer.style, {
            position: 'absolute',
            top: '-44px',
            left: '0',
            width: '100vw',
            height: '100vh',
            backgroundImage: "linear-gradient(rgba(14, 16, 20, 0.42), rgba(14, 16, 20, 0.42)), var(--antigravity-bg, none)",
            backgroundSize: 'cover',
            backgroundPosition: 'center',
            backgroundRepeat: 'no-repeat',
            pointerEvents: 'none',
            zIndex: '0'
        });

        const content = document.createElement('div');
        content.id = 'leviosa-pm-content';
        content.className = "flex-1 min-h-0 overflow-hidden p-4 bg-transparent flex flex-col gap-3 relative z-10";

        panel.appendChild(bgLayer);
        panel.appendChild(content);
        wrapper.appendChild(panel);
        document.body.appendChild(wrapper);

        document.addEventListener('click', (e) => {
            if (isProgrammaticSelectorClick) return;
            if (!isOpen) return;
            if (isSwitcherExpanded) {
                const switcherBar = document.getElementById('leviosa-pm-switcher-bar');
                if (switcherBar && !switcherBar.contains(e.target)) {
                    collapseSwitcher();
                }
            }
            if (wrapper.contains(e.target)) return;
            if (document.getElementById('leviosa-pm-btn')?.contains(e.target)) return;

            const searchBtn = document.querySelector('[data-testid="sidebar-search-button"]');
            if (searchBtn) {
                const topbar = searchBtn.closest('header') || searchBtn.closest('div.sticky, div.flex.items-center.justify-between');
                if (topbar && topbar.contains(e.target)) return;
            }

            const btn = e.target.closest('button');
            if (btn && btn.textContent.trim() === '' && btn.querySelector('svg')) {
                return;
            }

            togglePanel();
        });

        document.addEventListener('keydown', (e) => {
            if (e.defaultPrevented) return;
            if (e.target && e.target.id === 'leviosa-pm-switcher-search') return;
            if (e.key === 'Escape' && isOpen && isSwitcherExpanded) {
                e.stopPropagation();
                collapseSwitcher();
            }
        });
    }

    /*
     * [Bug Fix Document - Task idle_raf_polling_throttle_127]
     * 1. Problem: Previously, opening the PM panel started an unconditional self-recursing
     *    requestAnimationFrame(layoutLoop) running at 60-120 FPS while idle, rescanning every
     *    .flex-col element via getBoundingClientRect() every 500ms and rewriting 6 inline style
     *    properties on every frame.
     * 2. Method: Replaced the infinite rAF loop with an event-driven, single-shot coalesced
     *    scheduleLayoutUpdate() driven by ResizeObserver (documentElement, body, #root, sidebars,
     *    aux-pane-split), window resize, and a debounced MutationObserver (skipping non-Element
     *    and #leviosa-* self-mutations) to detect right-sidebar mount/unmount. Inline style writes
     *    are now strictly idempotent (setStyleIfChanged), and all panel layout observers/listeners
     *    disconnect cleanly when the panel closes.
     * 3. Caveat: Keep the top-level button-injection MutationObserver persistent across SPA routes
     *    (never disconnect it); only the panel-scoped layout observers disconnect on panel close.
     */
    let cachedRightSidebar = null;
    let sidebarNeedsRescan = true;
    let layoutResizeObserver = null;
    let layoutMutationObserver = null;
    let layoutObservedSidebar = null;
    let layoutMutationDebounceTimer = null;

    function setStyleIfChanged(el, prop, value) {
        if (el && el.style && el.style[prop] !== value) {
            el.style[prop] = value;
        }
    }

    function syncObservedRightSidebar(sidebar) {
        if (!layoutResizeObserver) return;
        if (sidebar !== layoutObservedSidebar) {
            if (layoutObservedSidebar) {
                try { layoutResizeObserver.unobserve(layoutObservedSidebar); } catch (e) {}
            }
            layoutObservedSidebar = sidebar || null;
            if (layoutObservedSidebar) {
                try { layoutResizeObserver.observe(layoutObservedSidebar); } catch (e) {}
            }
        }
    }

    function detectRightSidebar(forceRescan = false) {
        if (!forceRescan && !sidebarNeedsRescan) {
            if (cachedRightSidebar && document.body && document.body.contains(cachedRightSidebar)) {
                return cachedRightSidebar;
            }
            if (!cachedRightSidebar) {
                return null;
            }
        }
        sidebarNeedsRescan = false;

        /*
         * [Perf Fix Document - Task pm_board_instant_open_perf_161]
         * 1. Problem: Querying `.flex-col` scanned every chat-stream node in the document on
         *    open/resize, adding measurable layout thrash before the panel slide animation.
         * 2. Method: Use a two-tier lookup starting with fast semantic right-panel selectors
         *    (excluding `.flex-col` and bare `.border-l`, and skipping `#leviosa-*` nodes);
         *    only fall back to `.border-l` when zero semantic candidates match and forceRescan
         *    is true.
         * 3. Caveat: Never re-add `.flex-col` to detectRightSidebar().
         */
        const pickBestRightCandidate = (nodeList) => {
            if (!nodeList || nodeList.length === 0) return null;
            let best = null;
            let bestLeft = Infinity;
            for (const el of nodeList) {
                if (isInsideLeviosa(el)) continue;
                const rect = el.getBoundingClientRect();
                if (rect.height > window.innerHeight * 0.4 && rect.width > 50 && rect.width < window.innerWidth * 0.5) {
                    if (window.innerWidth - rect.right < 25) {
                        if (rect.left > window.innerWidth / 2 && rect.left < window.innerWidth) {
                            if (!best || rect.left < bestLeft) {
                                best = el;
                                bestLeft = rect.left;
                            }
                        }
                    }
                }
            }
            return best;
        };

        const primarySelector = '[data-testid="aux-pane-split"], [data-side-panel-focus-scope], aside, section, [id*="idePanel"], [id*="Side"], [data-testid*="sidebar"], [data-testid*="panel"]';
        let bestCandidate = pickBestRightCandidate(document.querySelectorAll(primarySelector));

        if (!bestCandidate && forceRescan) {
            bestCandidate = pickBestRightCandidate(document.querySelectorAll('.border-l'));
        }

        cachedRightSidebar = bestCandidate;
        syncObservedRightSidebar(bestCandidate);
        return bestCandidate;
    }

    function updateLayout(forceSidebarRescan = false) {
        if (!wrapper) return;
        const searchBtn = document.querySelector('[data-testid="sidebar-search-button"]');
        let topOffset = 44;
        if (searchBtn) {
            const container = searchBtn.closest('.flex.items-center.gap-1')?.parentElement;
            if (container) topOffset = container.getBoundingClientRect().bottom;
        }

        let rightEdge = window.innerWidth;

        const sidebar = detectRightSidebar(forceSidebarRescan);
        if (sidebar) {
            const sbLeft = sidebar.getBoundingClientRect().left;
            if (sbLeft > 0 && sbLeft < rightEdge) {
                rightEdge = sbLeft;
            }
        }

        setStyleIfChanged(wrapper, 'top', `${topOffset}px`);
        setStyleIfChanged(wrapper, 'left', '0px');
        setStyleIfChanged(wrapper, 'width', `${rightEdge}px`);

        const bgLayer = document.getElementById('leviosa-pm-bg');
        if (bgLayer) {
            setStyleIfChanged(bgLayer, 'top', `-${topOffset}px`);
            setStyleIfChanged(bgLayer, 'width', `${window.innerWidth}px`);
            setStyleIfChanged(bgLayer, 'height', `${window.innerHeight}px`);
        }
    }

    function scheduleLayoutUpdate(options) {
        if (!isOpen) return;
        if (options && options.rescanSidebar) {
            sidebarNeedsRescan = true;
        }
        if (animationFrameId) return;
        animationFrameId = requestAnimationFrame(() => {
            animationFrameId = null;
            if (!isOpen) return;
            updateLayout(sidebarNeedsRescan);
        });
    }

    const onWindowResize = () => {
        scheduleLayoutUpdate({ rescanSidebar: true });
    };

    function detachLayoutObservers() {
        window.removeEventListener('resize', onWindowResize);
        if (layoutResizeObserver) {
            try { layoutResizeObserver.disconnect(); } catch (e) {}
            layoutResizeObserver = null;
        }
        layoutObservedSidebar = null;
        if (layoutMutationObserver) {
            try { layoutMutationObserver.disconnect(); } catch (e) {}
            layoutMutationObserver = null;
        }
        if (layoutMutationDebounceTimer) {
            clearTimeout(layoutMutationDebounceTimer);
            layoutMutationDebounceTimer = null;
        }
        if (animationFrameId) {
            cancelAnimationFrame(animationFrameId);
            animationFrameId = null;
        }
    }

    function attachLayoutObservers() {
        detachLayoutObservers();
        sidebarNeedsRescan = false;

        window.addEventListener('resize', onWindowResize);

        if (typeof ResizeObserver === 'function') {
            layoutResizeObserver = new ResizeObserver(() => {
                scheduleLayoutUpdate();
            });
            const observeTarget = (el) => {
                if (!el) return;
                try { layoutResizeObserver.observe(el); } catch (e) {}
            };
            observeTarget(document.documentElement);
            observeTarget(document.body);
            observeTarget(document.getElementById('root'));
            observeTarget(document.querySelector('nav, aside, [data-testid="sidebar"], .bg-sidebar'));
            observeTarget(document.querySelector('[data-testid="aux-pane-split"]'));
            if (cachedRightSidebar && document.body && document.body.contains(cachedRightSidebar)) {
                syncObservedRightSidebar(cachedRightSidebar);
            }
        }

        if (typeof MutationObserver === 'function' && document.body) {
            layoutMutationObserver = new MutationObserver((records) => {
                if (!isOpen || !hasRelevantHostMutation(records)) return;
                if (layoutMutationDebounceTimer) clearTimeout(layoutMutationDebounceTimer);
                layoutMutationDebounceTimer = setTimeout(() => {
                    layoutMutationDebounceTimer = null;
                    scheduleLayoutUpdate({ rescanSidebar: true });
                }, 120);
            });
            layoutMutationObserver.observe(document.body, { childList: true, subtree: true });
        }
    }

    function collapseSwitcher({ rerender = true } = {}) {
        isSwitcherExpanded = false;
        switcherSearchQuery = '';
        if (rerender) {
            renderProjectSwitcher();
        }
    }

    /*
     * [Perf/Bug Fix Document - Task pm_board_nested_blur_and_hide_159 & pm_board_instant_open_perf_161]
     * 1. Problem: Closed PM panel stayed display: flex / visibility: visible keeping GPU layers
     *    alive; opening from hidden caused a synchronous reflow + immediate transform start
     *    without a pre-slide compositor warmup frame, and permanent will-change was avoided at rest.
     * 2. Method: Initialize wrapper as visibility: hidden and panel as display: none with empty
     *    willChange. On open, cancel pending open/close handlers, restore visibility: visible and
     *    display: flex, promote willChange: 'transform' only for the animation, mount cached SWR
     *    content synchronously before sliding, wait one requestAnimationFrame when transitioning
     *    from hidden so Chromium commits the layer first, then slide to translateY(0). On open
     *    transitionend (or 340ms fallback), clear willChange and flush any deferred fetch render.
     *    On close, cancel pending open handlers, clear deferred render and sync bar, promote
     *    willChange: 'transform', slide to translateY(-100%), and finalize to height: 0,
     *    display: none, visibility: hidden, willChange: ''.
     * 3. Caveat: Never leave will-change: transform set at rest; always guard rAF/timer callbacks
     *    with isOpen and clean up both transitionend listener and fallback timeout.
     */
    function cancelPendingPanelOpen() {
        if (openAnimRafId) {
            cancelAnimationFrame(openAnimRafId);
            openAnimRafId = null;
        }
        if (openAnimTimer) {
            clearTimeout(openAnimTimer);
            openAnimTimer = null;
        }
        if (openTransitionHandler && panel && typeof panel.removeEventListener === 'function') {
            panel.removeEventListener('transitionend', openTransitionHandler);
        }
        openTransitionHandler = null;
        isOpenAnimating = false;
    }

    function flushPendingDeferredRender() {
        if (!pendingDeferredRender) return;
        const pending = pendingDeferredRender;
        pendingDeferredRender = null;
        if (!isOpen || pending.reqSeq !== tasksFetchSeq) return;
        const content = document.getElementById('leviosa-pm-content');
        if (!content) return;
        const { boardNode } = ensurePanelStructure(content);
        renderKanban(pending.tasks, boardNode, pending.path, pending.projectName, {
            signature: pending.signature,
            preserveScroll: renderedProjectKey === pending.projectKey && hasRenderedKanbanGrid(boardNode),
        });
    }

    function finishPanelOpenAnimation() {
        cancelPendingPanelOpen();
        if (!isOpen) return;
        setStyleIfChanged(panel, 'willChange', '');
        flushPendingDeferredRender();
    }

    function cancelPendingPanelClose() {
        if (closeHideTimer) {
            clearTimeout(closeHideTimer);
            closeHideTimer = null;
        }
        if (closeTransitionHandler && panel && typeof panel.removeEventListener === 'function') {
            panel.removeEventListener('transitionend', closeTransitionHandler);
        }
        closeTransitionHandler = null;
    }

    function finalizePanelClose() {
        cancelPendingPanelClose();
        if (isOpen) return;
        setStyleIfChanged(panel, 'willChange', '');
        setStyleIfChanged(wrapper, 'height', '0');
        setStyleIfChanged(panel, 'display', 'none');
        setStyleIfChanged(wrapper, 'visibility', 'hidden');
    }

    function togglePanel() {
        isOpen = !isOpen;
        if (isOpen) {
            cancelPendingPanelClose();
            cancelPendingPanelOpen();
            pendingDeferredRender = null;
            clearSwitcherHint();
            activeViewProject = getCurrentProjectName() || null;
            collapseSwitcher({ rerender: false });
            const wasHidden = Boolean(panel && panel.style.display !== 'flex');
            updateLayout(true);
            setStyleIfChanged(wrapper, 'visibility', 'visible');
            setStyleIfChanged(wrapper, 'height', '60vh');
            setStyleIfChanged(wrapper, 'pointerEvents', 'auto');
            setStyleIfChanged(panel, 'display', 'flex');
            setStyleIfChanged(panel, 'willChange', 'transform');
            isOpenAnimating = true;

            loadPanelData({ refreshProjects: true, deferDomPatch: true });

            const startOpenSlide = () => {
                openAnimRafId = null;
                if (!isOpen) return;
                if (panel && typeof panel.addEventListener === 'function') {
                    openTransitionHandler = (e) => {
                        if (e && e.target === panel && e.propertyName === 'transform') {
                            finishPanelOpenAnimation();
                        }
                    };
                    panel.addEventListener('transitionend', openTransitionHandler);
                }
                openAnimTimer = setTimeout(finishPanelOpenAnimation, 340);
                setStyleIfChanged(panel, 'transform', 'translateY(0)');
            };

            if (wasHidden) {
                openAnimRafId = requestAnimationFrame(startOpenSlide);
            } else {
                startOpenSlide();
            }

            attachLayoutObservers();
        } else {
            hostSwitchSeq += 1;
            setSelectorFlashSuppression(false);
            clearSwitcherHint();
            collapseSwitcher({ rerender: false });
            setTopbarPreviewProject(null);
            cancelPendingPanelOpen();
            cancelPendingPanelClose();
            pendingDeferredRender = null;
            setSyncBarActive(false);
            setStyleIfChanged(panel, 'willChange', 'transform');
            setStyleIfChanged(panel, 'transform', 'translateY(-100%)');
            setStyleIfChanged(wrapper, 'pointerEvents', 'none');

            if (panel && typeof panel.addEventListener === 'function') {
                closeTransitionHandler = (e) => {
                    if (e && e.target === panel && e.propertyName === 'transform') {
                        finalizePanelClose();
                    }
                };
                panel.addEventListener('transitionend', closeTransitionHandler);
            }
            closeHideTimer = setTimeout(finalizePanelClose, 340);

            detachLayoutObservers();
        }
    }

    function ensurePanelStructure(contentNode) {
        let switcherBar = panel ? panel.querySelector('#leviosa-pm-switcher-bar') : document.getElementById('leviosa-pm-switcher-bar');
        let syncBar = panel ? panel.querySelector('#leviosa-pm-sync-bar') : document.getElementById('leviosa-pm-sync-bar');
        let boardNode = contentNode.querySelector('#leviosa-pm-board');

        if (!syncBar && panel) {
            syncBar = document.createElement('div');
            syncBar.id = 'leviosa-pm-sync-bar';
            syncBar.setAttribute('aria-hidden', 'true');
            panel.appendChild(syncBar);
        }

        if (!switcherBar && panel) {
            switcherBar = document.createElement('div');
            switcherBar.id = 'leviosa-pm-switcher-bar';
            panel.appendChild(switcherBar);
        }

        if (!boardNode) {
            contentNode.innerHTML = '';
            boardNode = document.createElement('div');
            boardNode.id = 'leviosa-pm-board';
            boardNode.className = 'flex-1 min-h-0 overflow-hidden';
            contentNode.appendChild(boardNode);
        }

        return { switcherBar, boardNode, syncBar };
    }

    function setSyncBarActive(active) {
        const bar = panel ? panel.querySelector('#leviosa-pm-sync-bar') : document.getElementById('leviosa-pm-sync-bar');
        if (bar && bar.classList) {
            bar.classList.toggle('is-syncing', Boolean(active));
        }
    }

    function getMergedProjectOptions() {
        const sessionProject = getCurrentProjectName();
        const optionMap = new Map();

        for (const p of projectsList) {
            if (p && p.name) {
                optionMap.set(p.name, p);
            }
        }

        for (const fallbackName of [sessionProject, activeViewProject]) {
            if (fallbackName && !optionMap.has(fallbackName)) {
                optionMap.set(fallbackName, {
                    name: fallbackName,
                    themeColor: null,
                    counts: null
                });
            }
        }

        return Array.from(optionMap.values());
    }

    function getFilteredProjectOptions(options, query) {
        const q = String(query || '').trim().toLowerCase();
        if (!q) return options;
        return options.filter(p => p && p.name && p.name.toLowerCase().includes(q));
    }

    function buildOptionsHtml(options, selectedProject, query) {
        if (options.length === 0) {
            return `<div class="text-[11px] text-muted-foreground/70 px-2 py-2 text-center">暂无可用项目</div>`;
        }
        const filtered = getFilteredProjectOptions(options, query);
        if (filtered.length === 0) {
            return `<div class="text-[11px] text-muted-foreground/70 px-2 py-2 text-center">未找到匹配项目</div>`;
        }
        return filtered.map(p => {
            const isSelected = p.name === selectedProject;
            const pDotColor = p.themeColor || 'rgba(148, 163, 184, 0.45)';
            const pDotGlow = p.themeColor ? `0 0 6px ${p.themeColor}` : 'none';
            const countsHtml = p.counts
                ? `<span class="text-[10px] opacity-65 shrink-0 font-mono">${p.counts.active}/${p.counts.backlog}</span>`
                : '';
            return `
                <button type="button"
                        role="option"
                        aria-selected="${isSelected ? 'true' : 'false'}"
                        data-project="${escapeAttr(p.name)}"
                        class="leviosa-pm-option${isSelected ? ' is-selected' : ''}">
                    <span class="leviosa-pm-color-dot" style="background-color: ${escapeAttr(pDotColor)}; box-shadow: ${escapeAttr(pDotGlow)};"></span>
                    <span class="truncate flex-1 text-left">${escapeAttr(p.name)}</span>
                    ${countsHtml}
                </button>
            `;
        }).join('');
    }

    function selectProject(nextProject) {
        activeViewProject = nextProject || null;
        collapseSwitcher({ rerender: false });
        clearSwitcherHint();

        const currentSessionProj = getCurrentProjectName();
        setTopbarPreviewProject(activeViewProject && activeViewProject !== currentSessionProj ? activeViewProject : null);

        renderProjectSwitcher();
        fetchAndRenderData();

        if (activeViewProject && isNewChatProjectSyncMode()) {
            const seq = ++hostSwitchSeq;
            switchHostNewChatProject(activeViewProject, seq).then((res) => {
                if (seq !== hostSwitchSeq || activeViewProject !== nextProject) return;
                if (res && res.synced) {
                    setTopbarPreviewProject(null);
                    renderProjectSwitcher();
                } else if (res && res.reason === 'item_not_found') {
                    showSwitcherHint('仅预览（原生列表未找到）');
                }
            }).catch(() => {
                // Keep preview mode gracefully on unexpected host DOM error
            });
        }
    }

    function bindOptionClickHandlers(container) {
        if (!container) return;
        const optionBtns = container.querySelectorAll('.leviosa-pm-option[role="option"]');
        for (const optBtn of optionBtns) {
            optBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const nextProject = optBtn.getAttribute('data-project') || null;
                selectProject(nextProject);
            });
        }
    }

    function updateSwitcherCapsuleDot() {
        const switcherBar = panel ? panel.querySelector('#leviosa-pm-switcher-bar') : document.getElementById('leviosa-pm-switcher-bar');
        const dotEl = switcherBar?.querySelector('#leviosa-pm-switcher-trigger .leviosa-pm-color-dot');
        if (!dotEl || !dotEl.style) return;
        const options = getMergedProjectOptions();
        const activeMeta = options.find(p => p.name === (activeViewProject || '')) || null;
        const dotColor = activeMeta?.themeColor || 'rgba(148, 163, 184, 0.55)';
        const dotGlow = activeMeta?.themeColor ? `0 0 8px ${activeMeta.themeColor}` : 'none';
        dotEl.style.backgroundColor = dotColor;
        dotEl.style.boxShadow = dotGlow;
    }

    function renderSwitcherOptions() {
        const switcherBar = panel ? panel.querySelector('#leviosa-pm-switcher-bar') : document.getElementById('leviosa-pm-switcher-bar');
        if (!switcherBar) return false;
        const optionsEl = switcherBar.querySelector('#leviosa-pm-switcher-options');
        if (!optionsEl) return false;

        const options = getMergedProjectOptions();
        optionsEl.innerHTML = buildOptionsHtml(options, activeViewProject || '', switcherSearchQuery);
        bindOptionClickHandlers(optionsEl);

        const clearBtn = switcherBar.querySelector('#leviosa-pm-switcher-search-clear');
        if (clearBtn && clearBtn.classList) {
            clearBtn.classList.toggle('hidden', !switcherSearchQuery);
        }
        return true;
    }

    function renderProjectSwitcher() {
        const content = document.getElementById('leviosa-pm-content');
        if (!content) return;
        const { switcherBar } = ensurePanelStructure(content);
        if (!switcherBar) return;

        const sessionProject = getCurrentProjectName();
        const options = getMergedProjectOptions();
        const selectedProject = activeViewProject || '';
        const activeMeta = options.find(p => p.name === selectedProject) || null;
        const dotColor = activeMeta?.themeColor || 'rgba(148, 163, 184, 0.55)';
        const dotGlow = activeMeta?.themeColor ? `0 0 8px ${activeMeta.themeColor}` : 'none';

        if (!isSwitcherExpanded) {
            const tooltip = selectedProject ? `切换项目 (${selectedProject})` : '切换项目';
            switcherBar.innerHTML = `
                <button id="leviosa-pm-switcher-trigger"
                        type="button"
                        class="is-collapsed"
                        aria-haspopup="listbox"
                        aria-expanded="false"
                        title="${escapeAttr(tooltip)}">
                    <span class="leviosa-pm-color-dot" style="background-color: ${escapeAttr(dotColor)}; box-shadow: ${escapeAttr(dotGlow)};"></span>
                    <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.78;"><polyline points="6 9 12 15 18 9"></polyline></svg>
                </button>
            `;
        } else {
            const showResetBtn = Boolean(sessionProject && activeViewProject && activeViewProject !== sessionProject);
            const resetBtnHtml = showResetBtn
                ? `<button id="leviosa-pm-reset-project-btn" type="button" title="回到当前会话项目 (${escapeAttr(sessionProject)})">↺ 回到当前项目</button>`
                : '';

            const optionsHtml = buildOptionsHtml(options, selectedProject, switcherSearchQuery);
            const clearHiddenClass = switcherSearchQuery ? '' : ' hidden';

            switcherBar.innerHTML = `
                <div id="leviosa-pm-switcher-capsule">
                    <button id="leviosa-pm-switcher-trigger"
                            type="button"
                            class="is-expanded"
                            aria-haspopup="listbox"
                            aria-expanded="true"
                            title="收起项目切换器">
                        <span class="leviosa-pm-color-dot" style="background-color: ${escapeAttr(dotColor)}; box-shadow: ${escapeAttr(dotGlow)};"></span>
                        <span class="truncate">${escapeAttr(selectedProject || '选择项目...')}</span>
                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.72; flex-shrink: 0;"><polyline points="18 15 12 9 6 15"></polyline></svg>
                    </button>
                    ${resetBtnHtml}
                </div>
                <div id="leviosa-pm-switcher-dropdown">
                    <div id="leviosa-pm-switcher-search-row">
                        <input id="leviosa-pm-switcher-search"
                               type="text"
                               placeholder="搜索项目..."
                               autocomplete="off"
                               spellcheck="false"
                               aria-label="搜索项目"
                               value="${escapeAttr(switcherSearchQuery)}" />
                        <button id="leviosa-pm-switcher-search-clear"
                                type="button"
                                class="${clearHiddenClass.trim()}"
                                aria-label="清除搜索"
                                title="清除搜索">×</button>
                    </div>
                    <div id="leviosa-pm-switcher-options" role="listbox" aria-label="切换预览项目">
                        ${optionsHtml}
                    </div>
                </div>
            `;
        }

        const triggerBtn = switcherBar.querySelector('#leviosa-pm-switcher-trigger');
        if (triggerBtn) {
            triggerBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (isSwitcherExpanded) {
                    collapseSwitcher();
                } else {
                    clearSwitcherHint();
                    isSwitcherExpanded = true;
                    renderProjectSwitcher();
                }
            });
        }

        if (isSwitcherExpanded) {
            const searchInput = switcherBar.querySelector('#leviosa-pm-switcher-search');
            const clearBtn = switcherBar.querySelector('#leviosa-pm-switcher-search-clear');

            if (searchInput) {
                searchInput.addEventListener('click', (e) => {
                    e.stopPropagation();
                });

                searchInput.addEventListener('input', () => {
                    switcherSearchQuery = searchInput.value;
                    renderSwitcherOptions();
                });

                searchInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        if (e.isComposing) return;
                        e.preventDefault();
                        e.stopPropagation();
                        const optionsContainer = switcherBar.querySelector('#leviosa-pm-switcher-options');
                        const firstOpt = optionsContainer?.querySelector('.leviosa-pm-option[role="option"]');
                        if (firstOpt) {
                            const nextProject = firstOpt.getAttribute('data-project') || null;
                            selectProject(nextProject);
                        }
                        return;
                    }
                    if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        if (switcherSearchQuery) {
                            switcherSearchQuery = '';
                            searchInput.value = '';
                            renderSwitcherOptions();
                            if (typeof searchInput.focus === 'function') {
                                try { searchInput.focus(); } catch (err) {}
                            }
                        } else {
                            collapseSwitcher();
                        }
                    }
                });

                const focusInput = () => {
                    const liveInput = document.getElementById('leviosa-pm-switcher-search') || searchInput;
                    if (isSwitcherExpanded && liveInput && typeof liveInput.focus === 'function') {
                        try { liveInput.focus(); } catch (e) {}
                    }
                };
                if (typeof requestAnimationFrame === 'function') {
                    requestAnimationFrame(focusInput);
                } else {
                    setTimeout(focusInput, 0);
                }
            }

            if (clearBtn) {
                clearBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    switcherSearchQuery = '';
                    if (searchInput) {
                        searchInput.value = '';
                    }
                    renderSwitcherOptions();
                    if (searchInput && typeof searchInput.focus === 'function') {
                        try { searchInput.focus(); } catch (err) {}
                    }
                });
            }

            bindOptionClickHandlers(switcherBar.querySelector('#leviosa-pm-switcher-options') || switcherBar);
        }

        const resetBtn = switcherBar.querySelector('#leviosa-pm-reset-project-btn');
        if (resetBtn) {
            resetBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                hostSwitchSeq += 1;
                setSelectorFlashSuppression(false);
                clearSwitcherHint();
                activeViewProject = getCurrentProjectName() || null;
                collapseSwitcher({ rerender: false });
                setTopbarPreviewProject(null);
                renderProjectSwitcher();
                fetchAndRenderData();
            });
        }
    }

    async function fetchProjectsList() {
        const reqSeq = ++projectsFetchSeq;
        try {
            const res = await fetch(`${API_BASE}?action=list_projects&nocache=1`);
            const data = await res.json();
            if (reqSeq !== projectsFetchSeq) return;
            if (data && data.success && Array.isArray(data.projects)) {
                projectsList = data.projects;
                const existingSearch = document.getElementById('leviosa-pm-switcher-search');
                if (isSwitcherExpanded && existingSearch) {
                    updateSwitcherCapsuleDot();
                    renderSwitcherOptions();
                } else {
                    renderProjectSwitcher();
                }
            }
        } catch (e) {
            // Gracefully keep fallback option(s) when list_projects fails
        }
    }

    function loadPanelData({ refreshProjects = false, deferDomPatch = false } = {}) {
        renderProjectSwitcher();
        fetchAndRenderData({ deferDomPatch });
        if (refreshProjects || projectsList.length === 0) {
            fetchProjectsList();
        }
    }

    window.leviosaJumpToSession = function(convoId) {
        if (!convoId) return;

        // 1. 平滑收起看板面板
        if (isOpen) {
            togglePanel();
        }

        const targetPath = '/c/' + convoId;
        if (window.location.pathname === targetPath) {
            return;
        }

        // Tier 1: 直接调度 Antigravity 宿主 TanStack Router 实例 (无刷新 SPA 路由跳转，绝不修改 window.location.href)
        if (window.__TSR_ROUTER__ && typeof window.__TSR_ROUTER__.navigate === 'function') {
            try {
                window.__TSR_ROUTER__.navigate({ to: targetPath });
                setTimeout(() => {
                    const sidebarItem = document.querySelector(`.bg-sidebar a[href="${targetPath}"], a[href="${targetPath}"]`);
                    if (sidebarItem && !sidebarItem.closest('#leviosa-pm-panel') && !sidebarItem.closest('#leviosa-history-view')) {
                        sidebarItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                    }
                }, 80);
                return;
            } catch (err) {
                console.warn('[PanelInject] TanStack Router navigation failed, trying fallbacks:', err);
            }
        }

        // Tier 2: 侧边栏原生 DOM 链接代理点击降级
        const sidebarMatch = document.querySelector(`.bg-sidebar a[href="${targetPath}"], a[href="${targetPath}"]`);
        if (sidebarMatch && !sidebarMatch.closest('#leviosa-pm-panel') && !sidebarMatch.closest('#leviosa-history-view')) {
            sidebarMatch.click();
            sidebarMatch.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            return;
        }

        // Tier 3: React Fiber navigate 逆向调度
        if (tryReactNavigate(targetPath)) {
            return;
        }

        // Tier 4: HTML5 pushState + popstate 终极兜底
        try {
            window.history.pushState(null, '', targetPath);
            window.dispatchEvent(new PopStateEvent('popstate'));
        } catch (e) {
            console.warn('[PanelInject] popstate dispatch failed:', e);
        }
    };

    window.leviosaCompleteTask = async function(taskId) {
        const targetProject = activeViewProject || getCurrentProjectName();
        if (!targetProject) return;
        try {
            const res = await fetch(`${API_BASE}?action=complete_task&project=${encodeURIComponent(targetProject)}&task=${encodeURIComponent(taskId)}`);
            const data = await res.json();
            if (data.success) {
                fetchAndRenderData();
                fetchProjectsList();
            }
        } catch (e) {}
    };

    window.leviosaAbandonTask = async function(taskId) {
        if (!window.confirm(`确定要放弃并删除任务 [${taskId}] 吗？\n此操作将直接物理删除该任务文件，且无法恢复。`)) {
            return;
        }
        const targetProject = activeViewProject || getCurrentProjectName();
        if (!targetProject) return;
        try {
            const res = await fetch(`${API_BASE}?action=abandon_task&project=${encodeURIComponent(targetProject)}&task=${encodeURIComponent(taskId)}`);
            const data = await res.json();
            if (data.success) {
                fetchAndRenderData();
                fetchProjectsList();
            } else {
                alert(`删除失败: ${data.error || '未知错误'}`);
            }
        } catch (e) {
            console.error('Abandon task failed', e);
        }
    };

    window.leviosaOpenTask = async function(taskId, fullPath) {
        const targetProject = activeViewProject || getCurrentProjectName();
        try {
            if (targetProject) {
                const res = await fetch(`${API_BASE}?action=open_task&project=${encodeURIComponent(targetProject)}&task=${encodeURIComponent(taskId)}`);
                const data = await res.json();
                if (data.success) {
                    return;
                }
            }
        } catch (e) {
            console.warn('[leviosaOpenTask] backend open failed, falling back to protocol navigation', e);
        }

        if (fullPath) {
            const qledUrl = `qled://open?path=${encodeURIComponent(fullPath)}`;
            const a = document.createElement('a');
            a.href = qledUrl;
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            setTimeout(() => a.remove(), 500);
        }
    };

    window.leviosaStartTaskInNewChat = function(taskId) {
        const targetProject = activeViewProject || getCurrentProjectName() || 'Unknown';
        const task = window.leviosaTasksCache?.find(t => t.id === taskId);
        const title = task?.title || taskId;
        const body = task?.body?.trim() || '';

        // 1. 平滑收起看板
        if (isOpen) {
            togglePanel();
        }

        // 2. 触发原生新建会话
        const newBtn = document.querySelector('[data-testid="new-conversation-button"], a[href="/"]');
        if (newBtn) {
            newBtn.click();
        }

        // 3. 构建语义化、强规范的启动 Prompt
        let promptText = `请开始执行项目 [${targetProject}] 的任务 [${taskId}]：\n- 任务标题：${title}\n`;
        if (body) {
            promptText += `\n【任务详情与背景】：\n${body}\n`;
        }
        promptText += `\n【执行要求】：\n1. 查阅相关项目知识库与规范，评估技术方案；\n2. 在开始执行前，调用 kanban-task-manager MCP 工具将该任务状态推进为 active，并在 session 字段关联本会话；\n3. 执行具体实现并验证。`;

        // 4. 等待新会话挂载并填充输入框
        const startTime = Date.now();
        const inputSelector = 'div[aria-label="Message input"][contenteditable="true"], div[data-lexical-editor="true"], [contenteditable="true"]';

        const pollTimer = setInterval(() => {
            const inputEl = document.querySelector(inputSelector);
            if (inputEl) {
                clearInterval(pollTimer);
                setTimeout(() => {
                    inputEl.focus();
                    const sel = window.getSelection();
                    if (sel) {
                        const range = document.createRange();
                        range.selectNodeContents(inputEl);
                        sel.removeAllRanges();
                        sel.addRange(range);
                    }
                    document.execCommand('insertText', false, promptText);
                }, 80);
                return;
            }
            if (Date.now() - startTime > 3500) {
                clearInterval(pollTimer);
                console.warn('[leviosaStartTaskInNewChat] 等待新会话输入框超时');
            }
        }, 50);
    };

    function normalizeProjectKey(projectName) {
        return String(projectName || '').trim();
    }

    function computeTasksSignature(tasks, tasksPath) {
        const list = Array.isArray(tasks) ? tasks : [];
        const snapshot = list.map(t => ({
            id: t?.id ?? '',
            taskNumber: t?.taskNumber ?? '',
            status: t?.status ?? '',
            priority: t?.priority ?? '',
            title: t?.title ?? '',
            session: t?.session ?? '',
            session_title: t?.sessionInfo?.sessionTitle ?? t?.session_title ?? '',
            archived: Boolean(t?.sessionInfo?.archived),
            deepArchived: Boolean(t?.sessionInfo?.deepArchived),
            localEvicted: Boolean(t?.sessionInfo?.localEvicted),
            existsInDb: t?.sessionInfo?.existsInDb !== false,
            completedAt: t?.completedAt ?? '',
            mtimeMs: t?.mtimeMs ?? '',
            filePath: t?.filePath ?? '',
            tags: Array.isArray(t?.tags) ? [...t.tags].map(String).sort() : [],
        })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
        return JSON.stringify({
            path: tasksPath || '',
            convo: getCurrentConversationUuid() || '',
            tasks: snapshot,
        });
    }

    function hasRenderedKanbanGrid(boardNode) {
        if (!boardNode) return false;
        if (typeof boardNode.querySelector === 'function' && boardNode.querySelector('[data-leviosa-kanban-grid="1"]')) {
            return true;
        }
        return typeof boardNode.innerHTML === 'string' && boardNode.innerHTML.includes('data-leviosa-kanban-grid="1"');
    }

    function saveColumnScrollPositions(boardNode) {
        const positions = {};
        if (!boardNode || typeof boardNode.querySelectorAll !== 'function') return positions;
        const scrollers = boardNode.querySelectorAll('[data-leviosa-col-scroll]');
        for (const el of scrollers) {
            const key = typeof el.getAttribute === 'function' ? el.getAttribute('data-leviosa-col-scroll') : null;
            if (key && typeof el.scrollTop === 'number') {
                positions[key] = el.scrollTop;
            }
        }
        return positions;
    }

    function restoreColumnScrollPositions(boardNode, positions) {
        if (!boardNode || !positions || typeof boardNode.querySelectorAll !== 'function') return;
        const scrollers = boardNode.querySelectorAll('[data-leviosa-col-scroll]');
        for (const el of scrollers) {
            const key = typeof el.getAttribute === 'function' ? el.getAttribute('data-leviosa-col-scroll') : null;
            if (key && Object.prototype.hasOwnProperty.call(positions, key)) {
                el.scrollTop = positions[key];
            }
        }
    }

    function buildSkeletonHtml() {
        const card = (w1, w2) => `
            <div class="leviosa-pm-skeleton-card flex flex-col gap-2">
                <div class="flex items-center justify-between gap-2">
                    <div class="leviosa-pm-skeleton-bar" style="width: ${w1};"></div>
                    <div class="leviosa-pm-skeleton-bar" style="width: 38px;"></div>
                </div>
                <div class="leviosa-pm-skeleton-bar" style="width: ${w2}; height: 11px;"></div>
                <div class="leviosa-pm-skeleton-bar" style="width: 44%;"></div>
            </div>
        `;
        return `
            <div data-leviosa-kanban-skeleton="1" class="h-full min-h-0 flex flex-col overflow-hidden px-4 pb-4 w-full max-w-7xl mx-auto pt-1">
                <div class="grid grid-cols-3 gap-6 flex-1 min-h-0 h-full overflow-hidden">
                    <div class="flex flex-col gap-3 p-3.5 rounded-2xl border border-white/10 shadow-lg h-full min-h-0 overflow-hidden"
                         style="background-color: rgba(22, 25, 32, 0.52); backdrop-filter: blur(14px) saturate(150%); -webkit-backdrop-filter: blur(14px) saturate(150%);">
                        <h3 class="text-xs font-bold text-muted-foreground uppercase tracking-wider flex items-center justify-between shrink-0">Backlog</h3>
                        <div class="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto pb-4 pr-0.5">${card('46%', '86%')}${card('52%', '74%')}</div>
                    </div>
                    <div class="flex flex-col gap-3 p-3.5 rounded-2xl border border-blue-400/20 shadow-lg h-full min-h-0 overflow-hidden"
                         style="background-color: rgba(16, 18, 24, 0.18); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px);">
                        <h3 class="text-xs font-bold text-blue-400 uppercase tracking-wider flex items-center justify-between shrink-0">Active</h3>
                        <div class="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto pb-4 pr-0.5">${card('50%', '90%')}${card('40%', '72%')}</div>
                    </div>
                    <div class="flex flex-col gap-3 p-3.5 rounded-2xl border border-white/10 shadow-lg h-full min-h-0 overflow-hidden"
                         style="background-color: rgba(22, 25, 32, 0.52); backdrop-filter: blur(14px) saturate(150%); -webkit-backdrop-filter: blur(14px) saturate(150%);">
                        <h3 class="text-xs font-bold text-muted-foreground uppercase tracking-wider flex items-center justify-between shrink-0">Completed</h3>
                        <div class="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto pb-4 pr-0.5">${card('48%', '80%')}${card('42%', '68%')}</div>
                    </div>
                </div>
            </div>
        `;
    }

    async function fetchAndRenderData(options = {}) {
        const {
            deferDomPatch = false,
            forceRender = false,
            silent = false,
        } = options;
        const content = document.getElementById('leviosa-pm-content');
        if (!content) return;
        const { boardNode } = ensurePanelStructure(content);
        const targetProject = activeViewProject || getCurrentProjectName();
        const projectKey = normalizeProjectKey(targetProject);

        if (!projectKey) {
            pendingDeferredRender = null;
            setSyncBarActive(false);
            renderedProjectKey = null;
            renderedTasksSignature = null;
            boardNode.innerHTML = `<div class="text-yellow-500 p-4 text-sm text-center mt-10">未检测到当前选中的项目上下文，请在上方选择要预览的项目。</div>`;
            return;
        }

        const cached = projectTasksCache.get(projectKey) || null;
        if (cached) {
            const needImmediateMount = forceRender
                || renderedProjectKey !== projectKey
                || !hasRenderedKanbanGrid(boardNode);
            if (needImmediateMount) {
                renderKanban(cached.tasks, boardNode, cached.path, targetProject, {
                    signature: cached.signature,
                    preserveScroll: renderedProjectKey === projectKey && hasRenderedKanbanGrid(boardNode),
                });
            } else {
                window.leviosaTasksCache = cached.tasks;
            }
            if (!silent) {
                setSyncBarActive(true);
            }
        } else {
            renderedProjectKey = null;
            renderedTasksSignature = null;
            pendingDeferredRender = null;
            boardNode.innerHTML = buildSkeletonHtml();
            if (!silent) {
                setSyncBarActive(true);
            }
        }

        const reqSeq = ++tasksFetchSeq;
        pendingDeferredRender = null;
        try {
            const tasksRes = await fetch(`${API_BASE}?action=get_tasks&project=${encodeURIComponent(targetProject)}`);
            const tasksData = await tasksRes.json();
            if (reqSeq !== tasksFetchSeq) return;

            if (tasksData && tasksData.success) {
                const nextSignature = computeTasksSignature(tasksData.tasks, tasksData.path);
                projectTasksCache.set(projectKey, {
                    tasks: tasksData.tasks,
                    path: tasksData.path,
                    signature: nextSignature,
                });

                if (!isOpen) {
                    setSyncBarActive(false);
                    return;
                }

                window.leviosaTasksCache = tasksData.tasks;

                const isUnchanged = !forceRender
                    && renderedProjectKey === projectKey
                    && renderedTasksSignature === nextSignature
                    && hasRenderedKanbanGrid(boardNode);
                if (isUnchanged) {
                    setSyncBarActive(false);
                    return;
                }

                if (deferDomPatch || (isOpenAnimating && cached)) {
                    if (isOpenAnimating) {
                        pendingDeferredRender = {
                            tasks: tasksData.tasks,
                            path: tasksData.path,
                            projectName: targetProject,
                            projectKey,
                            signature: nextSignature,
                            reqSeq,
                        };
                        setSyncBarActive(false);
                        return;
                    }
                }

                renderKanban(tasksData.tasks, boardNode, tasksData.path, targetProject, {
                    signature: nextSignature,
                    preserveScroll: renderedProjectKey === projectKey && hasRenderedKanbanGrid(boardNode),
                });
            }
            setSyncBarActive(false);
        } catch (err) {
            if (reqSeq === tasksFetchSeq) {
                setSyncBarActive(false);
            }
        }
    }

    function renderKanban(tasks, boardNode, tasksPath, projectName, options = {}) {
        window.leviosaTasksCache = tasks;
        const currentConvoUuid = getCurrentConversationUuid();
        const isCurrentSessionTask = (t) => Boolean(currentConvoUuid && t.session && t.session.toLowerCase() === currentConvoUuid);
        const priorityRank = (p) => (p === 'high' ? 3 : p === 'medium' ? 2 : 1);

        const backlogStates = ['backlog', 'todo', 'pending', 'open'];
        const completedStates = ['completed', 'done', 'closed', 'resolved'];

        const backlog = tasks.filter(t => backlogStates.includes(t.status));
        const completed = tasks.filter(t => completedStates.includes(t.status));
        const active = tasks.filter(t => !backlogStates.includes(t.status) && !completedStates.includes(t.status));

        // 当前打开对话所关联的任务置顶，同层级内保持原有优先级或完成时间倒序
        const sortByCurrentSessionThenPriority = (a, b) => {
            const currDiff = Number(isCurrentSessionTask(b)) - Number(isCurrentSessionTask(a));
            if (currDiff !== 0) return currDiff;
            const prioDiff = priorityRank(b.priority) - priorityRank(a.priority);
            if (prioDiff !== 0) return prioDiff;
            return 0;
        };

        backlog.sort(sortByCurrentSessionThenPriority);
        active.sort(sortByCurrentSessionThenPriority);

        completed.sort((a, b) => {
            const currDiff = Number(isCurrentSessionTask(b)) - Number(isCurrentSessionTask(a));
            if (currDiff !== 0) return currDiff;
            const timeA = a.completedAt || a.mtimeMs || 0;
            const timeB = b.completedAt || b.mtimeMs || 0;
            if (timeA !== timeB) return timeB - timeA;
            return String(b.id).localeCompare(String(a.id));
        });

        function generateTaskCards(taskList, columnType) {
            if (taskList.length === 0) {
                return `<div class="text-center py-6 text-xs text-muted-foreground/60 border border-dashed border-white/10 rounded-xl bg-white/[0.02]">Empty</div>`;
            }
            return taskList.map(t => {
                const isCurrSession = isCurrentSessionTask(t);

                // 优先级映射：提取颜色与语义，兼顾卡片左边框高亮线与卡片内发光圆点，防止Tailwind类未预编译丢失
                let prioColor = '#60a5fa'; // low / default
                let prioLabel = 'LOW';
                if (t.priority === 'high') {
                    prioColor = '#f43f5e';
                    prioLabel = 'HIGH';
                } else if (t.priority === 'medium') {
                    prioColor = '#fbbf24';
                    prioLabel = 'MED';
                } else {
                    prioColor = '#60a5fa';
                    prioLabel = 'LOW';
                }

                // 卡片容器基础样式
                let containerClass = 'rounded-xl p-3 shadow-sm relative group cursor-pointer transition-all active:scale-[0.99]';
                let cardStyle = '';

                /*
                 * [Perf Fix Document - Task pm_board_nested_blur_and_hide_159]
                 * 1. Problem: Inner Kanban task cards applied backdrop-filter inside the 3 outer
                 *    column containers that already use backdrop-filter, causing expensive
                 *    double-nested blur GPU compositing for every card.
                 * 2. Method: Removed backdrop-filter / -webkit-backdrop-filter from all inner task
                 *    card style branches while keeping the outer 3 column containers' frosted blur
                 *    intact; compensated visually with slightly higher translucent alpha fills and
                 *    crisp subtle inset top highlight borders.
                 * 3. Caveat: Do not re-introduce backdrop-filter on repeating cards inside the
                 *    blurred Kanban columns; reserve backdrop-filter for singletons/outer containers
                 *    and floating overlays (#leviosa-pm-switcher-*).
                 */
                if (columnType === 'active') {
                    // Active 栏反转视觉层级：栏位轻透，卡片本身为深色高透玻璃质感，悬浮感突出（无嵌套 backdrop-filter）
                    containerClass += ' hover:brightness-110 hover:border-blue-400/40';
                    if (isCurrSession) {
                        cardStyle = `background-color: rgba(18, 28, 42, 0.92); border: 1px solid rgba(56, 189, 248, 0.55); border-left: 3.5px solid ${prioColor} !important; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 0 0 1.5px rgba(56, 189, 248, 0.75), 0 8px 28px -4px rgba(14, 165, 233, 0.28) !important;`;
                    } else {
                        cardStyle = `background-color: rgba(16, 20, 28, 0.88); border: 1px solid rgba(255, 255, 255, 0.16); border-left: 3.5px solid ${prioColor} !important; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09), 0 8px 24px -4px rgba(0, 0, 0, 0.5), 0 0 16px rgba(59, 130, 246, 0.08);`;
                    }
                } else if (columnType === 'completed') {
                    // Completed 栏：由高度磨砂底栏托底，卡片自身高透并保留微弱高光描边，略带暗淡 (当前对话聚光灯卡片保持清晰高亮)
                    if (isCurrSession) {
                        containerClass += ' hover:opacity-100 hover:bg-white/[0.10]';
                        cardStyle = `background-color: rgba(14, 165, 233, 0.14); border: 1px solid rgba(56, 189, 248, 0.50); border-left: 3.5px solid ${prioColor} !important; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.10), 0 0 0 1.5px rgba(56, 189, 248, 0.75), 0 8px 28px -4px rgba(14, 165, 233, 0.28) !important;`;
                    } else {
                        containerClass += ' opacity-75 hover:opacity-100 hover:bg-white/[0.08]';
                        cardStyle = `background-color: rgba(255, 255, 255, 0.065); border: 1px solid rgba(255, 255, 255, 0.11); border-left: 3.5px solid ${prioColor} !important; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 1px 2px rgba(0, 0, 0, 0.18);`;
                    }
                } else {
                    // Backlog 栏：由高度磨砂底栏托底，卡片自身高透并保留微弱高光描边
                    containerClass += ' hover:bg-white/[0.08]';
                    if (isCurrSession) {
                        cardStyle = `background-color: rgba(14, 165, 233, 0.14); border: 1px solid rgba(56, 189, 248, 0.50); border-left: 3.5px solid ${prioColor} !important; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.10), 0 0 0 1.5px rgba(56, 189, 248, 0.75), 0 8px 28px -4px rgba(14, 165, 233, 0.28) !important;`;
                    } else {
                        cardStyle = `background-color: rgba(255, 255, 255, 0.065); border: 1px solid rgba(255, 255, 255, 0.11); border-left: 3.5px solid ${prioColor} !important; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 1px 2px rgba(0, 0, 0, 0.18);`;
                    }
                }

                let badgeColor = 'bg-white/10 text-foreground border border-white/10';
                if (t.status === 'in_review') badgeColor = 'bg-purple-500/20 text-purple-300 border border-purple-500/30';
                else if (t.status === 'active' || t.status === 'in_progress') badgeColor = 'bg-blue-500/20 text-blue-300 border border-blue-500/30';
                else if (columnType === 'completed') badgeColor = 'bg-green-500/20 text-green-300 border border-green-500/30';

                let sessionPillHtml = '';
                if (isCurrSession) {
                    sessionPillHtml = `<span onclick="event.stopPropagation()" title="当前打开的对话关联任务" class="leviosa-session-current-badge text-[10px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-400/40 font-medium inline-flex items-center gap-1">📍 当前对话</span>`;
                } else if (t.session) {
                    const sessionTitleText = escapeAttr(t.sessionInfo?.sessionTitle || t.session);
                    if (t.sessionInfo?.deepArchived) {
                        if (t.sessionInfo.localEvicted) {
                            sessionPillHtml = `<span onclick="event.stopPropagation()" title="关联会话已深归档至云端: ${sessionTitleText}" class="leviosa-session-cold-pill text-[10px] px-1.5 py-0.5 rounded bg-white/[0.04] text-muted-foreground/75 border border-white/10 inline-flex items-center gap-1 cursor-default">☁️ 云端冷备</span>`;
                        } else {
                            sessionPillHtml = `<span onclick="event.stopPropagation()" title="关联会话已深归档至本地压缩包: ${sessionTitleText}" class="leviosa-session-cold-pill text-[10px] px-1.5 py-0.5 rounded bg-white/[0.04] text-muted-foreground/75 border border-white/10 inline-flex items-center gap-1 cursor-default">📦 本地冷备</span>`;
                        }
                    } else if (t.sessionInfo?.existsInDb !== false) {
                        const jumpLabel = t.sessionInfo?.archived ? '📦 跳转归档' : '💬 跳转对话';
                        const safeSessionId = escapeAttr(t.session);
                        sessionPillHtml = `<button type="button" onclick="event.stopPropagation(); window.leviosaJumpToSession('${safeSessionId}')" title="跳转到对话: ${sessionTitleText}" class="leviosa-session-jump-btn text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 hover:bg-indigo-500/30 text-indigo-300 border border-indigo-400/30 transition-colors cursor-pointer inline-flex items-center gap-1">${jumpLabel}</button>`;
                    }
                }

                const tagsHtml = t.tags.map(tag => `<span class="text-[10px] px-1.5 py-0.5 border border-white/10 rounded text-muted-foreground/80 bg-white/[0.03]">${tag}</span>`).join('');

                const actionBtn = t.status === 'in_review' ? `
                    <div class="mt-3 pt-3 border-t border-white/10">
                        <button onclick="event.stopPropagation(); window.leviosaCompleteTask('${t.id}')" class="w-full flex items-center justify-center gap-1.5 py-1.5 rounded-lg bg-green-500/15 text-green-400 hover:bg-green-500/25 transition-colors text-xs font-medium border border-green-500/30 shadow-sm cursor-pointer">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
                            Complete Task
                        </button>
                    </div>
                ` : '';

                const deleteBtn = columnType === 'backlog' ? `
                    <button onclick="event.stopPropagation(); window.leviosaAbandonTask('${t.id}')" title="放弃任务 (删除文件)" class="opacity-40 group-hover:opacity-100 hover:!opacity-100 hover:text-red-400 hover:bg-red-500/20 p-0.5 rounded transition-all cursor-pointer flex items-center justify-center">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 6h18"></path>
                            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path>
                            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path>
                        </svg>
                    </button>
                ` : '';

                const startBtn = columnType === 'backlog' ? `
                    <div class="mt-3 pt-3 border-t border-white/10">
                        <button onclick="event.stopPropagation(); window.leviosaStartTaskInNewChat('${t.id}')" class="w-full flex items-center justify-center gap-1.5 py-1.5 rounded-lg bg-blue-500/15 text-blue-400 hover:bg-blue-500/25 transition-colors text-xs font-medium border border-blue-500/30 shadow-sm cursor-pointer group/start">
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="group-hover/start:translate-x-0.5 transition-transform"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
                            在新对话中启动
                        </button>
                    </div>
                ` : '';

                const filePath = t.filePath || (tasksPath ? `${tasksPath}/${t.id}` : '');
                const safeFilePath = filePath.replace(/'/g, "\\'");

                let completionTimeHtml = '';
                if (columnType === 'completed' && (t.completedAt || t.mtimeMs)) {
                    const d = new Date(t.completedAt || t.mtimeMs);
                    if (!isNaN(d.getTime())) {
                        const now = new Date();
                        const isToday = d.toDateString() === now.toDateString();
                        const timeStr = isToday
                            ? `今天 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
                            : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

                        completionTimeHtml = `
                            <span class="text-[9px] px-1.5 py-0.5 rounded text-muted-foreground/60 border border-white/5 bg-white/[0.02] ml-auto shrink-0 flex items-center gap-1 font-mono" title="完成时间: ${d.toLocaleString()}">
                                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="opacity-70"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>
                                ${timeStr}
                            </span>
                        `;
                    }
                }

                const { taskNumber, displaySlug } = parseTaskNumberAndSlug(t.id, t.taskNumber);
                const taskNumberHtml = taskNumber
                    ? `<span class="text-foreground/95 font-bold shrink-0 tracking-tight">#${escapeAttr(taskNumber)}</span>`
                    : '';

                return `
                    <div onclick="window.leviosaOpenTask('${t.id}', '${safeFilePath}')"
                         class="${containerClass}"
                         style="${cardStyle}"
                         title="点击使用 Qled 查看/编辑此任务 (${prioLabel} 优先级)">
                        <div class="flex justify-between items-center gap-2 mb-2 min-w-0">
                            <span class="text-[10px] font-mono text-muted-foreground bg-black/40 px-1.5 py-0.5 rounded min-w-0 flex items-center gap-1.5 border border-white/5" title="[${prioLabel} 优先级] ${escapeAttr(t.id)}">
                                <span class="w-1.5 h-1.5 rounded-full shrink-0" style="background-color: ${prioColor}; box-shadow: 0 0 6px ${prioColor};"></span>
                                ${taskNumberHtml}
                                <span class="truncate min-w-0 opacity-80">${escapeAttr(displaySlug)}</span>
                            </span>
                            <div class="flex items-center gap-1.5 shrink-0">
                                <span class="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${badgeColor}">${t.status}</span>
                                ${deleteBtn}
                            </div>
                        </div>
                        <h4 class="text-sm font-semibold mb-2 text-foreground/90 leading-tight">${t.title}</h4>
                        <div class="flex items-center gap-1 flex-wrap">${sessionPillHtml}${tagsHtml}${completionTimeHtml}</div>
                        ${actionBtn}
                        ${startBtn}
                    </div>`;
            }).join('');
        }

        // Completed 栏：将非当前会话且关联已归档/深归档会话的任务收拢至默认折叠抽屉，Backlog/Active 保持全量展开
        const visibleCompleted = [];
        const archivedCompleted = [];
        for (const t of completed) {
            const isArchivedSessionTask = !isCurrentSessionTask(t) && Boolean(t.sessionInfo?.archived || t.sessionInfo?.deepArchived);
            if (isArchivedSessionTask) {
                archivedCompleted.push(t);
            } else {
                visibleCompleted.push(t);
            }
        }

        const projectKey = normalizeProjectKey(projectName || activeViewProject || getCurrentProjectName() || '__default__');
        const shouldPreserveScroll = Boolean(options.preserveScroll ?? (renderedProjectKey === projectKey && hasRenderedKanbanGrid(boardNode)));
        const savedScrollPositions = shouldPreserveScroll ? saveColumnScrollPositions(boardNode) : null;
        const isCompletedArchivedExpanded = expandedCompletedArchivedProjects.has(projectKey);

        const visibleCompletedHtml = visibleCompleted.length > 0
            ? generateTaskCards(visibleCompleted, 'completed')
            : (archivedCompleted.length === 0 ? generateTaskCards([], 'completed') : '');

        const archivedCompletedDrawerHtml = archivedCompleted.length > 0 ? `
            <div data-leviosa-toggle-completed-archived="1" class="flex items-center py-2 px-1 my-1 cursor-pointer select-none text-muted-foreground/60 hover:text-muted-foreground transition-colors group/archived-divider">
                <div class="h-px bg-white/10 grow"></div>
                <span class="px-2.5 text-[11px] font-normal transition-colors group-hover/archived-divider:text-foreground">已归档会话任务 (${archivedCompleted.length}) ${isCompletedArchivedExpanded ? '▾' : '▸'}</span>
                <div class="h-px bg-white/10 grow"></div>
            </div>
            <div id="leviosa-completed-archived-list" class="flex flex-col gap-3 ${isCompletedArchivedExpanded ? '' : 'hidden'}">${generateTaskCards(archivedCompleted, 'completed')}</div>
        ` : '';

        let emptyTasksWarning = '';
        if (tasks.length === 0) {
            emptyTasksWarning = `<div class="col-span-3 text-center py-6 text-sm text-yellow-400 bg-yellow-500/10 border border-yellow-500/20 rounded-xl mb-3 shrink-0 backdrop-blur-md">
                当前项目没有读取到任务卡片。<br/>
                请在 <code>${tasksPath || '未知路径'}</code> 下创建 YAML Frontmatter Markdown。
            </div>`;
        }

        /*
         * [Perf Fix Document - Task pm_board_instant_open_perf_161]
         * 1. Problem: Outer board container scrolled all 3 columns together, allowing columns to
         *    grow past the ~460px viewport height and multiplying backdrop-filter blur area.
         * 2. Method: Switched to independent per-column scrolling (h-full min-h-0 overflow-hidden
         *    on grid and columns; flex-1 min-h-0 overflow-y-auto on each card list with stable
         *    data-leviosa-col-scroll keys for SWR scroll restoration) and reduced Backlog/Completed
         *    outer blur from blur(24px) saturate(160%) to blur(14px) saturate(150%).
         * 3. Caveat: Keep min-h-0 on every flex ancestor of the column scrollers so flex shrinking
         *    constrains height properly instead of expanding the column box.
         */
        boardNode.innerHTML = `
            <div data-leviosa-kanban-grid="1" class="h-full min-h-0 flex flex-col overflow-hidden px-4 pb-4 w-full max-w-7xl mx-auto pt-1">
                ${emptyTasksWarning}
                <div class="grid grid-cols-3 gap-6 flex-1 min-h-0 h-full overflow-hidden">
                    <!-- Backlog 栏 (高度磨砂，与完成栏一致，独立滚动) -->
                    <div class="flex flex-col gap-3 p-3.5 rounded-2xl border border-white/10 shadow-lg h-full min-h-0 overflow-hidden"
                         style="background-color: rgba(22, 25, 32, 0.52); backdrop-filter: blur(14px) saturate(150%); -webkit-backdrop-filter: blur(14px) saturate(150%);">
                        <h3 class="text-xs font-bold text-muted-foreground uppercase tracking-wider flex items-center justify-between shrink-0">
                            Backlog
                            <span class="bg-black/30 border border-white/10 text-foreground px-2 py-0.5 rounded-full text-[10px] shadow-sm">${backlog.length}</span>
                        </h3>
                        <div data-leviosa-col-scroll="backlog" class="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto pb-4 pr-0.5">${generateTaskCards(backlog, 'backlog')}</div>
                    </div>

                    <!-- Active 栏 (反转视觉：高透轻量栏位，托起内部高对比卡片，独立滚动) -->
                    <div class="flex flex-col gap-3 p-3.5 rounded-2xl border border-blue-400/20 shadow-lg h-full min-h-0 overflow-hidden"
                         style="background-color: rgba(16, 18, 24, 0.18); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px);">
                        <h3 class="text-xs font-bold text-blue-400 uppercase tracking-wider flex items-center justify-between shrink-0">
                            Active
                            <span class="bg-blue-500/20 border border-blue-500/30 text-blue-300 px-2 py-0.5 rounded-full text-[10px] shadow-sm">${active.length}</span>
                        </h3>
                        <div data-leviosa-col-scroll="active" class="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto pb-4 pr-0.5">${generateTaskCards(active, 'active')}</div>
                    </div>

                    <!-- Completed 栏 (高度磨砂，与 Backlog 栏风格完全一致，独立滚动) -->
                    <div class="flex flex-col gap-3 p-3.5 rounded-2xl border border-white/10 shadow-lg h-full min-h-0 overflow-hidden"
                         style="background-color: rgba(22, 25, 32, 0.52); backdrop-filter: blur(14px) saturate(150%); -webkit-backdrop-filter: blur(14px) saturate(150%);">
                        <h3 class="text-xs font-bold text-muted-foreground uppercase tracking-wider flex items-center justify-between shrink-0">
                            Completed
                            <span class="bg-black/30 border border-white/10 text-foreground px-2 py-0.5 rounded-full text-[10px] shadow-sm">${completed.length}</span>
                        </h3>
                        <div data-leviosa-col-scroll="completed" class="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto pb-4 pr-0.5">${visibleCompletedHtml}${archivedCompletedDrawerHtml}</div>
                    </div>
                </div>
            </div>
        `;

        if (savedScrollPositions) {
            restoreColumnScrollPositions(boardNode, savedScrollPositions);
        }
        renderedProjectKey = projectKey;
        renderedTasksSignature = options.signature ?? computeTasksSignature(tasks, tasksPath);

        const completedArchivedToggle = boardNode.querySelector('[data-leviosa-toggle-completed-archived]');
        if (completedArchivedToggle) {
            completedArchivedToggle.addEventListener('click', (e) => {
                e.stopPropagation();
                let isNowExpanded = false;
                if (expandedCompletedArchivedProjects.has(projectKey)) {
                    expandedCompletedArchivedProjects.delete(projectKey);
                    isNowExpanded = false;
                } else {
                    expandedCompletedArchivedProjects.add(projectKey);
                    isNowExpanded = true;
                }
                const listEl = boardNode.querySelector('#leviosa-completed-archived-list');
                if (listEl) {
                    listEl.classList.toggle('hidden', !isNowExpanded);
                }
                const labelEl = completedArchivedToggle.querySelector('span');
                if (labelEl) {
                    labelEl.textContent = `已归档会话任务 (${archivedCompleted.length}) ${isNowExpanded ? '▾' : '▸'}`;
                }
            });
        }
    }
}
