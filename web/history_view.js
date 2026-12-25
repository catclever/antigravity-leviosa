/**
 * web/history_view.js
 * 
 * Replicated Conversation History Central View + Sidebar Fallback Entry
 * + 30-Day Auto-Archive Lifecycle Controls & Cold Archive (115) Display/Restore
 */

import { fetchThemeColor } from './api.js';
import { syncConversationArchivedAnnotations } from './archive_hook.js';

const API_BASE = 'http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/conversation_history_api';

const DEFAULT_VISIBLE_COUNT = 5;

let isOpen = false;
let historyContainer = null;
let currentFilter = 'all'; // 'all' | 'active' | 'archived'
let currentGroupBy = 'project'; // 'project' | 'none'
let searchQuery = '';
let collapsedProjects = new Set();
let expandedArchivedProjects = new Set(); // 归档会话默认收起在分割线后
let expandedMoreProjects = new Set(); // 非搜索态下超过 5 条的折叠区域默认收起，用户手动展开后记入此集合
let searchCollapsedProjects = new Set(); // 搜索态下默认全部展开，用户手动折叠整组时记入此集合
let searchCollapsedMoreProjects = new Set(); // 搜索态下超过 5 条默认展开，用户手动折叠时记入此集合
let searchCollapsedArchivedProjects = new Set(); // 搜索态下匹配到的归档抽屉默认展开，用户手动折叠时记入此集合
let lastHistoryData = null;
let lastHistoryCacheKey = '';
let isHistoryDataDirty = false;
let dataDirtyVersion = 0;
let latestFetchSeq = 0;
let savedScrollTop = 0;
let globalListenersBound = false;
let layoutRafId = null;
let boundsResizeObserver = null;
let observedDragBar = null;
let observedSidebar = null;

function isSelfLeviosaNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (typeof node.id === 'string' && node.id.startsWith('leviosa-')) return true;
    if (typeof node.closest === 'function' && node.closest('[id^="leviosa-"]')) return true;
    return false;
}

function hasRelevantHostMutation(records) {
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
}

// 项目真实主题色缓存 (仅保存来自 TaiChi / .vscode / Peacock 的真实主题色)
const PROJECT_COLOR_CACHE = new Map();

function getProjectColor(name) {
    if (!name || name === 'General') return null;
    if (PROJECT_COLOR_CACHE.has(name)) return PROJECT_COLOR_CACHE.get(name);

    // 异步从 TaiChi 主题服务获取项目真实专属色并热更新 DOM
    fetchThemeColor(name).then(themeColor => {
        PROJECT_COLOR_CACHE.set(name, themeColor || null);
        if (!isOpen) return;
        if (themeColor) {
            document.querySelectorAll(`[data-project-group="${escapeHtml(name)}"]`).forEach(card => {
                card.style.setProperty('border', `1.5px solid ${themeColor}aa`, 'important');
                card.style.setProperty('box-shadow', `0 0 12px ${themeColor}25, 0 4px 16px rgba(0, 0, 0, 0.2)`, 'important');
            });
            document.querySelectorAll(`[data-project-timeline-dot="${escapeHtml(name)}"]`).forEach(dot => {
                dot.style.backgroundColor = themeColor;
                dot.classList.remove('hidden');
            });
        }
    }).catch(() => {});

    return null;
}

export function initHistoryView() {
    console.log('⚡ [Antigravity Mod] 初始化 Conversation History ⚡ 复刻中心视图');

    // 1. 初始化中央主视图容器 (Singleton on document.body)
    ensureHistoryContainer();

    // 2. 持续监听 DOM 变化以注入侧边栏入口按钮 (遵循 dom-manipulation.md 规范，rAF 节流 + 忽略非元素/自身节点)
    let rafId = null;
    const scheduleInject = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            injectSidebarButton();
        });
    };
    const observer = new MutationObserver((records) => {
        if (!hasRelevantHostMutation(records)) return;
        scheduleInject();
        if (isOpen) {
            scheduleBoundsUpdate();
        }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // 初次尝试注入
    injectSidebarButton();

    // 3. 监听全局事件 (点击新对话、侧边栏会话或 Esc 键时自动隐藏)
    setupGlobalEventListeners();
}

/**
 * 动态注入侧边栏历史入口按钮
 * 优先级 1: 紧跟在原生 [data-testid="history-button"] / a[href="/history"] 之后
 * 优先级 2 (降级): 紧跟在 [data-testid="new-conversation-button"] / a[href="/"] 之后
 */
export function injectSidebarButton() {
    const existingRow = document.getElementById('leviosa-history-row');
    const existingCustomBtn = document.getElementById('leviosa-history-button');
    const existingCollectionBtn = document.getElementById('leviosa-collection-button');
    const origHistoryBtn = document.querySelector('[data-testid="history-button"], a[href="/history"]');
    if (
        existingRow &&
        existingRow.isConnected &&
        existingCustomBtn &&
        existingCollectionBtn &&
        existingRow.contains(existingCustomBtn) &&
        existingRow.contains(existingCollectionBtn) &&
        existingCustomBtn.nextElementSibling === existingCollectionBtn &&
        (!origHistoryBtn || origHistoryBtn.style.display === 'none') &&
        (
            (origHistoryBtn && existingRow.previousElementSibling === origHistoryBtn) ||
            (!origHistoryBtn && existingRow.previousElementSibling?.matches?.('[data-testid="new-conversation-button"], a[href="/"]'))
        )
    ) {
        return;
    }

    const newConvBtn = document.querySelector('[data-testid="new-conversation-button"], a[href="/"]');

    // 隐藏官方原始历史按钮，由 Leviosa 入口完全接管
    if (origHistoryBtn) {
        origHistoryBtn.style.setProperty('display', 'none', 'important');
    }

    let targetAnchor = null;
    if (origHistoryBtn && origHistoryBtn.isConnected) {
        targetAnchor = origHistoryBtn;
    } else if (newConvBtn && newConvBtn.isConnected) {
        targetAnchor = newConvBtn;
    }

    if (!targetAnchor) return;

    const buttonHtml = `
        <span class="shrink-0 flex items-center">
            <!-- 官方原始历史时钟图标 -->
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 -960 960 960" fill="currentColor">
                <path d="M479.23-140q-129.92,0-226.46-85.54T141.62-440h61.23Q218-336.38 296.12-268.19T479.23-200q117,0 198.5-81.5T759.23-480t-81.5-198.5T479.23-760q-65.54,0-122.85,29.12t-98.69,80.11H362.31v60H159.23V-793.85h60v94.77q48.69-57.46 116.61-89.19T479.23-820q70.77,0 132.61,26.77t107.85,72.77t72.77,107.85T819.23-480T792.46-347.39T719.69-239.54T611.85-166.77T479.23-140ZM599.31-318.92L450.39-467.85V-680h60v187.85L641.46-361.08l-42.15,42.15Z"></path>
            </svg>
        </span>
        <span class="truncate text-sm flex-1 text-left">Conversation History <span class="text-amber-500 font-normal">⚡</span></span>
    `;

    const rowContainer = existingRow || document.createElement('div');
    rowContainer.id = 'leviosa-history-row';
    rowContainer.className = 'flex items-center gap-1 w-full';
    if (rowContainer.previousElementSibling !== targetAnchor) {
        targetAnchor.insertAdjacentElement('afterend', rowContainer);
    }

    let customBtn = existingCustomBtn;
    if (!customBtn) {
        customBtn = document.createElement('a');
        customBtn.id = 'leviosa-history-button';
        customBtn.setAttribute('data-testid', 'leviosa-history-button');
        customBtn.setAttribute('role', 'button');
        customBtn.setAttribute('tabindex', '0');
        customBtn.innerHTML = buttonHtml;
        customBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleHistoryView();
        });
    } else if (!customBtn.querySelector('path[d^="M479.23"]')) {
        customBtn.innerHTML = buttonHtml;
    }
    customBtn.className = `inline-flex items-center transition-colors select-none outline-none cursor-pointer disabled:opacity-50 flex-1 min-w-0 justify-start h-8 gap-1.5 px-2 py-1 rounded-lg hover:bg-sidebar-muted hover:text-foreground ${
        isOpen ? 'bg-sidebar-secondary text-foreground font-medium' : 'bg-transparent text-secondary-foreground font-normal'
    }`;

    if (customBtn.parentElement !== rowContainer || rowContainer.firstElementChild !== customBtn) {
        rowContainer.prepend(customBtn);
    }

    let collectionBtn = existingCollectionBtn;
    if (!collectionBtn) {
        collectionBtn = document.createElement('button');
        collectionBtn.id = 'leviosa-collection-button';
        collectionBtn.type = 'button';
        collectionBtn.setAttribute('data-testid', 'leviosa-collection-button');
        collectionBtn.setAttribute('title', '对话收藏夹');
        collectionBtn.setAttribute('aria-label', '对话收藏夹');
        collectionBtn.className = 'inline-flex items-center justify-center shrink-0 h-8 w-8 rounded-lg bg-transparent text-secondary-foreground hover:bg-sidebar-muted hover:text-foreground transition-colors select-none outline-none cursor-pointer relative';
        collectionBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
            </svg>
            <span id="leviosa-collection-badge" style="display:none;position:absolute;top:2px;right:1px;font-size:8.5px;line-height:1;min-width:13px;height:13px;padding:0 3px;border-radius:9999px;align-items:center;justify-content:center;background:rgba(245,158,11,0.92);color:#111827;font-weight:700;pointer-events:none;box-shadow:0 0 0 1.5px rgba(17,17,20,0.85);letter-spacing:-0.02em;">0</span>
        `;
        collectionBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            window.leviosaToggleCollectionPanel?.();
        });
    }

    if (customBtn.nextElementSibling !== collectionBtn) {
        customBtn.insertAdjacentElement('afterend', collectionBtn);
    }

    try {
        const colApi = window.leviosaCollectionPanelApi;
        const count = typeof colApi?.getVisibleCollectionCount === 'function'
            ? colApi.getVisibleCollectionCount()
            : colApi?.getCollectedIdsSet?.()?.size;
        if (typeof count === 'number') {
            const badge = collectionBtn.querySelector('#leviosa-collection-badge');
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
        }
    } catch (_err) {}
}

/**
 * 创建/保证全局唯一的中央主视图挂载点
 */
function ensureHistoryContainer() {
    // 动态注入历史大厅透明毛玻璃联动样式与云端冷备显式 RGBA 样式
    const glassStyleId = 'leviosa-history-glass-style';
    let styleEl = document.getElementById(glassStyleId);
    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = glassStyleId;
        (document.head || document.documentElement).appendChild(styleEl);
    }
    styleEl.textContent = `
        #leviosa-history-view {
            background-image:
                linear-gradient(color-mix(in srgb, var(--antigravity-theme-color, #1e1e1e) 75%, transparent), color-mix(in srgb, var(--antigravity-theme-color, #1e1e1e) 75%, transparent)),
            linear-gradient(135deg, transparent 0%, rgba(0, 0, 0, 0.05) 40%),
                var(--antigravity-bg) !important;
            background-size: cover !important;
            background-position: center !important;
            background-repeat: no-repeat !important;
            background-attachment: fixed !important;
            background-color: transparent !important;
            backdrop-filter: blur(2px) !important;
            -webkit-backdrop-filter: blur(2px) !important;
            box-shadow: inset 1px 0 0 0 rgba(255, 255, 255, 0.05) !important;
        }

        #leviosa-sticky-header {
            background-color: transparent !important;
            background-image: none !important;
            backdrop-filter: blur(16px) !important;
            -webkit-backdrop-filter: blur(16px) !important;
        }

        .leviosa-project-group {
            background-color: color-mix(in srgb, var(--antigravity-theme-color, #1e1e1e) 45%, transparent) !important;
            backdrop-filter: blur(8px) !important;
            -webkit-backdrop-filter: blur(8px) !important;
            transition: border-color 0.25s ease, box-shadow 0.25s ease;
        }
        .leviosa-project-group:hover {
            filter: brightness(1.03);
        }

        #leviosa-history-list [data-leviosa-convo-id]:hover {
            background-color: rgba(255, 255, 255, 0.08) !important;
        }

        /* 云端 115 冷备与本地深归档胶囊样式（显式 RGBA，不依赖宿主未编译的任意 Tailwind JIT 类） */
        .leviosa-cold-pill {
            background-color: rgba(56, 189, 248, 0.12);
            color: rgb(125, 211, 252);
            border: 1px solid rgba(56, 189, 248, 0.28);
            font-size: 10px;
            padding: 1px 6px;
            border-radius: 9999px;
            line-height: 1.4;
            white-space: nowrap;
            display: inline-flex;
            align-items: center;
            gap: 3px;
            flex-shrink: 0;
        }

        .leviosa-local-deep-pill {
            background-color: rgba(168, 85, 247, 0.12);
            color: rgb(216, 180, 254);
            border: 1px solid rgba(168, 85, 247, 0.28);
            font-size: 10px;
            padding: 1px 6px;
            border-radius: 9999px;
            line-height: 1.4;
            white-space: nowrap;
            display: inline-flex;
            align-items: center;
            gap: 3px;
            flex-shrink: 0;
        }

        .leviosa-restore-btn:hover {
            background-color: rgba(56, 189, 248, 0.18) !important;
            color: rgb(125, 211, 252) !important;
        }

        /* 隐藏官方原始历史按钮，由 Leviosa 历史入口无缝接管 */
        [data-testid="history-button"], a[href="/history"] {
            display: none !important;
        }

        #leviosa-history-row,
        #leviosa-history-row *,
        #leviosa-collection-button,
        #leviosa-collection-button * {
            -webkit-app-region: no-drag !important;
            app-region: no-drag !important;
        }
    `;

    if (document.getElementById('leviosa-history-view')) {
        historyContainer = document.getElementById('leviosa-history-view');
        return;
    }

    historyContainer = document.createElement('div');
    historyContainer.id = 'leviosa-history-view';
    Object.assign(historyContainer.style, {
        position: 'fixed',
        top: '40px',
        left: '256px',
        width: 'calc(100vw - 256px)',
        height: 'calc(100vh - 40px)',
        backgroundColor: 'transparent',
        zIndex: '60',
        display: 'none',
        flexDirection: 'column',
        alignItems: 'center',
        overflowY: 'auto'
    });

    historyContainer.innerHTML = `
        <!-- 面板右上角浮动关闭按钮（零占位，不挤压标题栏） -->
        <div style="position: sticky; top: 0; align-self: flex-end; width: 0; height: 0; z-index: 30;">
            <button id="leviosa-history-close-btn" type="button" style="position: absolute; top: 16px; right: 20px;" class="inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer justify-center bg-muted border border-border text-secondary-foreground hover:text-foreground hover:bg-muted/80 h-7 w-7 rounded-lg" title="Close (Esc)" aria-label="Close conversation history">
                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
            </button>
        </div>

        <div class="w-full max-w-2xl flex flex-col px-8 pb-8 pt-0">
            <!-- Sticky Header -->
            <div id="leviosa-sticky-header" class="sticky top-0 z-20 bg-background pt-8 pb-4 flex flex-col gap-4">
                <div class="flex items-center justify-between gap-2 px-3">
                    <h1 class="text-lg font-medium text-foreground select-none m-0 flex items-center gap-2 whitespace-nowrap shrink-0">
                        <span>Conversation History</span>
                        <span class="text-xs px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-500 border border-amber-500/20 font-normal">Leviosa ⚡</span>
                    </h1>
                    <span id="leviosa-history-counter" class="text-xs text-muted-foreground whitespace-nowrap">Loading...</span>
                </div>

                <!-- 搜索与筛选操作栏 -->
                <div class="flex items-center gap-2">
                    <div class="relative flex items-center h-8 grow rounded-lg bg-muted border border-border transition-colors">
                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 -960 960 960" fill="currentColor" class="absolute left-2 text-muted-foreground">
                            <path d="M781.69-136.92L530.46-388.16q-30,24.77-69,38.77t-80.69,14q-102.46,0-173.54-71.08T136.16-580t71.08-173.54t173.54-71.08t173.54,71.08T625.38-580q0,42.85-14.38,81.85t-38.38,67.85L823.84-179.08l-42.15,42.15ZM380.77-395.38q77.31,0 130.96-53.65T565.39-580T511.73-710.96T380.77-764.62T249.81-710.96T196.15-580t53.65,130.96t130.96,53.65Z"></path>
                        </svg>
                        <input type="text" id="leviosa-history-search-input" placeholder="Search conversations..." class="w-full h-full select-none !pl-7 pr-3 placeholder:text-muted-foreground bg-transparent outline-none text-sm text-foreground rounded-md" value="">
                    </div>

                    <!-- 分组视图切换 (Projects / Timeline) -->
                    <button id="leviosa-groupby-btn" class="inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer justify-center disabled:opacity-50 bg-muted border border-border text-secondary-foreground hover:text-foreground h-8 px-2.5 rounded-lg text-xs gap-1.5" title="Switch Grouping">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor">
                            <path d="M170-180q-29.15,0-49.58-20.42T100-250V-707.69q0-29.15 21.58-50.73T172.31-780H391.92l80,80H787.69q26.85,0 46.31,17.35T856.54-640H447.38l-80-80H172.31q-5.39,0-8.85,3.46T160-707.69v455.38q0,4.23 2.12,6.92t5.58,4.62L261-552.31H927.31L830.46-229.69q-6.85,22.54-25.65,36.11T763.08-180H170Zm60.54-60H770.77l75.46-252.31H306L230.54-240Zm0,0L306-492.31L230.54-240ZM160-640v-67.69q0-5.39 0-8.85t0-3.46v80Z"></path>
                        </svg>
                        <span id="leviosa-groupby-label">Projects</span>
                    </button>

                    <!-- 过滤选项菜单切换 (All / Active / Archived) -->
                    <button id="leviosa-filter-btn" class="inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer justify-center disabled:opacity-50 bg-muted border border-border text-secondary-foreground hover:text-foreground h-8 px-2.5 rounded-lg text-xs gap-1.5" title="Filter Status">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor">
                            <path d="M411.15-260v-60H548.46v60H411.15Zm-155-190v-60H703.46v60H256.16ZM140-640v-60H820v60H140Z"></path>
                        </svg>
                        <span id="leviosa-filter-label">All</span>
                    </button>

                    <!-- 一键清理过期子代理按钮 (保护最近1小时活跃子代理) -->
                    <button id="leviosa-clean-subagents-btn" class="inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer justify-center disabled:opacity-50 bg-muted border border-border text-secondary-foreground hover:text-destructive hover:border-destructive/40 h-8 px-2.5 rounded-lg text-xs gap-1.5" title="清理 1 小时以前的子代理（最近活跃及运行中的子代理将安全保留）">
                        <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 6h18"></path>
                            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path>
                            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path>
                        </svg>
                        <span id="leviosa-clean-subagents-label">Clean Subagents</span>
                    </button>

                    <!-- 30天自动归档生命周期巡检与执行按钮 (纯图标，置于刷新按钮左侧) -->
                    <button id="leviosa-auto-archive-btn" class="inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer justify-center disabled:opacity-50 bg-muted border border-border text-secondary-foreground hover:text-foreground h-8 w-8 rounded-lg" title="Auto Archive: 扫描并执行 30 天空闲会话自动浅归档 / 深归档冷备（自动豁免活跃看板任务会话）" aria-label="Auto Archive">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <rect width="20" height="5" x="2" y="3" rx="1"></rect>
                            <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"></path>
                            <path d="M10 12h4"></path>
                        </svg>
                    </button>

                    <!-- 刷新数据按钮 -->
                    <button id="leviosa-refresh-btn" class="inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer justify-center disabled:opacity-50 bg-muted border border-border text-secondary-foreground hover:text-foreground h-8 w-8 rounded-lg" title="Refresh">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M21 2v6h-6"></path>
                            <path d="M3 12a9 9 0 0 1 15-6.7L21 8"></path>
                            <path d="M3 22v-6h6"></path>
                            <path d="M21 12a9 9 0 0 1-15 6.7L3 16"></path>
                        </svg>
                    </button>
                </div>
            </div>

            <!-- 会话列表容器 -->
            <div id="leviosa-history-list" class="relative w-full flex flex-col gap-4 mt-2">
                <!-- 动态渲染项目分组与卡片 -->
            </div>
        </div>
    `;

    document.body.appendChild(historyContainer);

    // 绑定搜索输入防抖
    let debounceTimer = null;
    const searchInput = historyContainer.querySelector('#leviosa-history-search-input');
    searchInput.addEventListener('input', (e) => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            const nextQuery = e.target.value.trim();
            if (nextQuery !== searchQuery) {
                searchQuery = nextQuery;
                savedScrollTop = 0;
                // 搜索词变化时重置搜索态手动折叠记录，确保命中的项目默认展开
                searchCollapsedProjects.clear();
                searchCollapsedMoreProjects.clear();
                searchCollapsedArchivedProjects.clear();
                if (isOpen) {
                    fetchAndRenderHistory();
                } else {
                    markHistoryDataDirty();
                }
            }
        }, 200);
    });

    // 绑定分组视图切换 (Projects <-> Timeline)
    const groupByBtn = historyContainer.querySelector('#leviosa-groupby-btn');
    const groupByLabel = historyContainer.querySelector('#leviosa-groupby-label');
    groupByBtn.addEventListener('click', () => {
        currentGroupBy = currentGroupBy === 'project' ? 'none' : 'project';
        groupByLabel.textContent = currentGroupBy === 'project' ? 'Projects' : 'Timeline';
        savedScrollTop = 0;
        fetchAndRenderHistory();
    });

    // 绑定过滤状态循环切换 (All -> Active -> Archived -> All)
    const filterBtn = historyContainer.querySelector('#leviosa-filter-btn');
    const filterLabel = historyContainer.querySelector('#leviosa-filter-label');
    filterBtn.addEventListener('click', () => {
        if (currentFilter === 'all') currentFilter = 'active';
        else if (currentFilter === 'active') currentFilter = 'archived';
        else currentFilter = 'all';

        filterLabel.textContent = currentFilter.charAt(0).toUpperCase() + currentFilter.slice(1);
        savedScrollTop = 0;
        fetchAndRenderHistory();
    });

    // 绑定关闭按钮
    const closeBtn = historyContainer.querySelector('#leviosa-history-close-btn');
    if (closeBtn) {
        closeBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleHistoryView(false);
        });
    }

    // 绑定刷新按钮
    const refreshBtn = historyContainer.querySelector('#leviosa-refresh-btn');
    refreshBtn.addEventListener('click', () => {
        fetchAndRenderHistory();
    });

    // 绑定 30 天自动归档巡检与执行按钮
    const autoArchiveBtn = historyContainer.querySelector('#leviosa-auto-archive-btn');
    if (autoArchiveBtn) {
        const defaultAutoArchiveTitle = autoArchiveBtn.title;
        const resetAutoArchiveBtn = () => {
            autoArchiveBtn.title = defaultAutoArchiveTitle;
            autoArchiveBtn.classList.remove('animate-pulse');
            autoArchiveBtn.disabled = false;
        };

        autoArchiveBtn.addEventListener('click', async () => {
            autoArchiveBtn.disabled = true;
            autoArchiveBtn.title = 'Scanning...';
            autoArchiveBtn.classList.add('animate-pulse');

            const pathMatch = window.location.pathname.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
            const currUuid = pathMatch ? pathMatch[1] : '';
            const currParam = currUuid ? `&currentUuid=${encodeURIComponent(currUuid)}` : '';

            try {
                try {
                    await window.leviosaSyncPinnedToBackend?.();
                } catch (_syncErr) {}
                const scanRes = await fetch(`${API_BASE}?action=auto_lifecycle&dryRun=true&force=true&nocache=1${currParam}`);
                const scanData = await scanRes.json();

                if (!scanData.success) {
                    window.alert('自动归档巡检失败: ' + (scanData.error || '未知错误'));
                    resetAutoArchiveBtn();
                    return;
                }

                const s1 = Array.isArray(scanData.stage1Candidates) ? scanData.stage1Candidates : [];
                const s2 = Array.isArray(scanData.stage2Candidates) ? scanData.stage2Candidates : [];
                const lockedSkipped = Array.isArray(scanData.lockedSkipped) ? scanData.lockedSkipped : [];
                const lockedCount = lockedSkipped.length;

                if (s1.length === 0 && s2.length === 0) {
                    resetAutoArchiveBtn();
                    window.alert(
                        '30 天自动归档巡检完成：当前没有需要自动浅归档或深归档的空闲会话。' +
                        (lockedCount > 0 ? `\n（已自动豁免 ${lockedCount} 个关联活跃看板任务的会话）` : '')
                    );
                    return;
                }

                const dialogLines = ['30 天自动归档巡检结果：', ''];
                dialogLines.push(`• Stage 1 (>30天活跃 -> 浅归档): ${s1.length} 个`);
                s1.slice(0, 5).forEach(item => {
                    dialogLines.push(`    - [${item.project || 'General'}] ${item.title || item.uuid}`);
                });
                if (s1.length > 5) {
                    dialogLines.push(`    ... 等共 ${s1.length} 个会话`);
                }

                dialogLines.push('');
                dialogLines.push(`• Stage 2 (>30天浅归档 -> 深归档冷备): ${s2.length} 个`);
                s2.slice(0, 5).forEach(item => {
                    dialogLines.push(`    - [${item.project || 'General'}] ${item.title || item.uuid}`);
                });
                if (s2.length > 5) {
                    dialogLines.push(`    ... 等共 ${s2.length} 个会话`);
                }

                if (lockedCount > 0) {
                    dialogLines.push('');
                    dialogLines.push(`🛡 已自动豁免保护 (关联活跃看板任务 / 当前打开会话): ${lockedCount} 个`);
                }

                dialogLines.push('');
                dialogLines.push('确认立即执行上述自动归档操作吗？');

                const confirmed = window.confirm(dialogLines.join('\n'));
                if (!confirmed) {
                    resetAutoArchiveBtn();
                    return;
                }

                autoArchiveBtn.title = 'Archiving...';
                const execRes = await fetch(`${API_BASE}?action=auto_lifecycle&force=true&nocache=1${currParam}`);
                const execData = await execRes.json();

                if (execData.success) {
                    try {
                        localStorage.setItem('leviosa_last_auto_lifecycle_ts', String(Date.now()));
                    } catch (e) {}
                    const uuidsToSync = [
                        ...(Array.isArray(execData.stage1Executed) ? execData.stage1Executed : []).map(x => x && x.uuid),
                        ...(Array.isArray(execData.annotationBackfillUuids) ? execData.annotationBackfillUuids : [])
                    ].filter(Boolean);
                    if (uuidsToSync.length > 0) {
                        await syncConversationArchivedAnnotations(uuidsToSync, true);
                    }
                    autoArchiveBtn.classList.remove('animate-pulse');
                    autoArchiveBtn.title = 'Archived!';
                    setTimeout(() => {
                        resetAutoArchiveBtn();
                    }, 1500);
                    await fetchAndRenderHistory();
                    const errs = Array.isArray(execData.errors) ? execData.errors : [];
                    if (errs.length > 0) {
                        window.alert(`自动归档已完成，但有 ${errs.length} 个会话出现警告:\n` + errs.map(x => `${x.uuid}: ${x.error}`).join('\n'));
                    }
                } else {
                    window.alert('自动归档执行失败: ' + (execData.error || '未知错误'));
                    resetAutoArchiveBtn();
                }
            } catch (err) {
                window.alert('自动归档请求失败: ' + err.message);
                resetAutoArchiveBtn();
            }
        });
    }

    // 绑定一键清理过期子代理按钮 (保护最近 1 小时活跃子代理与当前对话)
    const cleanSubagentsBtn = historyContainer.querySelector('#leviosa-clean-subagents-btn');
    const cleanSubagentsLabel = historyContainer.querySelector('#leviosa-clean-subagents-label');
    if (cleanSubagentsBtn) {
        const defaultCleanTitle = cleanSubagentsBtn.title || '清理 1 小时以前的子代理（最近活跃及运行中的子代理将安全保留）';
        cleanSubagentsBtn.addEventListener('click', async () => {
            const confirmed = window.confirm('确定要清理 1 小时以前的后台 Subagent 孤儿目录与记录吗？\n（最近 1 小时内活跃或正在运行的子代理将安全保留）');
            if (!confirmed) return;

            cleanSubagentsBtn.disabled = true;
            cleanSubagentsLabel.textContent = 'Cleaning...';

            const pathMatch = window.location.pathname.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
            const currUuid = pathMatch ? pathMatch[1] : '';
            const excludeParam = currUuid ? `&exclude=${encodeURIComponent(currUuid)}` : '';

            try {
                const res = await fetch(`${API_BASE}?action=clean_subagents&minAgeHours=1.0&nocache=1${excludeParam}`);
                const data = await res.json();
                if (data.success) {
                    const summary = data.summary && typeof data.summary === 'object' ? data.summary : null;
                    let resetDelayMs = 1500;
                    if (summary) {
                        const deletedTargets = Number(summary.deletedTargets || 0);
                        const deletedGhost = Number(summary.deletedGhostSqliteRows || 0);
                        const deletedOrphanAux = Number(summary.deletedOrphanAuxFiles || 0);
                        const protectedRunning = Number(summary.protectedRunning || 0);
                        const protectedRecent = Number(summary.protectedRecent || 0);
                        const protectedTotal = protectedRunning + protectedRecent;
                        const freedMb = (Number(summary.freedBytes || 0) / (1024 * 1024)).toFixed(2);

                        const detailParts = [
                            `Cleaned ${deletedTargets} subagents`,
                            `${deletedGhost} ghost rows`,
                            `${deletedOrphanAux} orphan aux`,
                            `${freedMb} MB freed`
                        ];
                        if (protectedTotal > 0) {
                            detailParts.push(`protected: ${protectedTotal} (${protectedRunning} running, ${protectedRecent} recent)`);
                        }
                        cleanSubagentsBtn.title = `${detailParts.join(' · ')}\n${defaultCleanTitle}`;

                        if (deletedTargets > 0 || deletedOrphanAux > 0 || deletedGhost > 0) {
                            const cleanedCount = deletedTargets + deletedGhost;
                            cleanSubagentsLabel.textContent = cleanedCount > 0
                                ? `Cleaned ${cleanedCount}`
                                : `Cleaned ${deletedOrphanAux} aux`;
                            resetDelayMs = 2000;
                        } else if (protectedTotal > 0) {
                            cleanSubagentsLabel.textContent = `0 cleanable (${protectedTotal} protected)`;
                            resetDelayMs = 2500;
                        } else {
                            cleanSubagentsLabel.textContent = 'Cleaned!';
                        }
                    } else {
                        cleanSubagentsLabel.textContent = 'Cleaned!';
                    }

                    setTimeout(() => {
                        cleanSubagentsLabel.textContent = 'Clean Subagents';
                        cleanSubagentsBtn.disabled = false;
                    }, resetDelayMs);
                    await fetchAndRenderHistory();
                } else {
                    alert('清理失败: ' + (data.error || '未知错误'));
                    cleanSubagentsLabel.textContent = 'Clean Subagents';
                    cleanSubagentsBtn.disabled = false;
                }
            } catch (e) {
                alert('网络请求失败: ' + e.message);
                cleanSubagentsLabel.textContent = 'Clean Subagents';
                cleanSubagentsBtn.disabled = false;
            }
        });
    }
}

/*
 * [Bug Fix Document - Task idle_raf_polling_throttle_127]
 * 1. Problem: Previously, opening History View ran an unconditional recursive
 *    requestAnimationFrame(layoutLoop) at 60-120 FPS, calling getBoundingClientRect() twice and
 *    unconditionally overwriting historyContainer.style.{top,left,width,height} on every frame.
 * 2. Method: Replaced the infinite rAF loop with a single-shot coalesced scheduleBoundsUpdate()
 *    triggered by ResizeObserver (observing document.body + detected sidebar + dragBar) and
 *    window resize, made inline style writes strictly idempotent, and cleanly disconnect the
 *    ResizeObserver + resize listener whenever History View closes.
 * 3. Caveat: Keep the top-level sidebar-injection MutationObserver persistent across SPA routes
 *    (never disconnect it); only boundsResizeObserver disconnects on close.
 */
function setStyleIfChanged(el, prop, value) {
    if (el && el.style && el.style[prop] !== value) {
        el.style[prop] = value;
    }
}

function syncBoundsResizeTargets(dragBar, sidebar) {
    if (!boundsResizeObserver) return;
    if (dragBar !== observedDragBar) {
        if (observedDragBar) {
            try { boundsResizeObserver.unobserve(observedDragBar); } catch (e) {}
        }
        observedDragBar = dragBar || null;
        if (observedDragBar) {
            try { boundsResizeObserver.observe(observedDragBar); } catch (e) {}
        }
    }
    if (sidebar !== observedSidebar) {
        if (observedSidebar) {
            try { boundsResizeObserver.unobserve(observedSidebar); } catch (e) {}
        }
        observedSidebar = sidebar || null;
        if (observedSidebar) {
            try { boundsResizeObserver.observe(observedSidebar); } catch (e) {}
        }
    }
}

/**
 * 动态自适应中央内容区物理边界
 * 严禁依赖 .sticky.top-0（防止被滚动的消息条带偏）
 */
function updateBounds() {
    if (!historyContainer) return;
    
    // 顶栏高度：检测拖拽栏属性 [style*="app-region: drag"]，稳定基准 40px
    const dragBar = document.querySelector('div.shrink-0[style*="app-region: drag"], [style*="app-region: drag"]');
    let top = 40;
    if (dragBar) {
        const r = dragBar.getBoundingClientRect();
        if (r.height > 20 && r.bottom > 20 && r.bottom < 80) {
            top = r.bottom;
        }
    }
    
    // 侧边栏宽度：检测侧边栏右边界，稳定基准 256px
    const sidebar = document.querySelector('nav, aside, [data-testid="sidebar"], .bg-sidebar');
    let left = 256;
    if (sidebar) {
        const r = sidebar.getBoundingClientRect();
        if (r.width > 150 && r.right > 150 && r.right < window.innerWidth * 0.5) {
            left = r.right;
        }
    }

    syncBoundsResizeTargets(dragBar, sidebar);

    const width = Math.max(200, window.innerWidth - left);
    const height = Math.max(200, window.innerHeight - top);

    setStyleIfChanged(historyContainer, 'top', `${top}px`);
    setStyleIfChanged(historyContainer, 'left', `${left}px`);
    setStyleIfChanged(historyContainer, 'width', `${width}px`);
    setStyleIfChanged(historyContainer, 'height', `${height}px`);
}

function scheduleBoundsUpdate() {
    if (!isOpen) return;
    if (layoutRafId) return;
    layoutRafId = requestAnimationFrame(() => {
        layoutRafId = null;
        if (!isOpen) return;
        updateBounds();
    });
}

function detachBoundsObservers() {
    window.removeEventListener('resize', scheduleBoundsUpdate);
    if (boundsResizeObserver) {
        try { boundsResizeObserver.disconnect(); } catch (e) {}
        boundsResizeObserver = null;
    }
    observedDragBar = null;
    observedSidebar = null;
    if (layoutRafId) {
        cancelAnimationFrame(layoutRafId);
        layoutRafId = null;
    }
}

function attachBoundsObservers() {
    detachBoundsObservers();
    window.addEventListener('resize', scheduleBoundsUpdate);
    if (typeof ResizeObserver === 'function') {
        boundsResizeObserver = new ResizeObserver(() => {
            scheduleBoundsUpdate();
        });
        if (document.body) {
            try { boundsResizeObserver.observe(document.body); } catch (e) {}
        }
        const dragBar = document.querySelector('div.shrink-0[style*="app-region: drag"], [style*="app-region: drag"]');
        const sidebar = document.querySelector('nav, aside, [data-testid="sidebar"], .bg-sidebar');
        syncBoundsResizeTargets(dragBar, sidebar);
    }
}

/*
 * [Performance Optimization - Task history_view_dom_unmount_160]
 * 1. Problem: Keeping #leviosa-history-list mounted while #leviosa-history-view is display:none
 *    retained ~8,300 hidden DOM nodes and row event-listener closures in memory, adding needless
 *    GC pressure and style/layout invalidation overhead whenever the panel was closed.
 * 2. Method: On close, record scrollTop (only on open->close transitions), hide the view, detach
 *    bounds observers, and idempotently clear #leviosa-history-list (replaceChildren() guarded by
 *    a non-empty child check). Preserve in-memory data cache (lastHistoryData, lastHistoryCacheKey),
 *    filters, search query, and collapse Sets. On reopen, synchronously re-render from cache and
 *    restore scrollTop with 0 redundant fetches when cache is valid and clean. Track background
 *    invalidations (leviosa:collection-changed) and in-flight async fetches with isHistoryDataDirty,
 *    dataDirtyVersion, and latestFetchSeq so closed views never repopulate list DOM.
 * 3. Caveat: Always read scrollTop BEFORE setting display:none or clearing children; keep
 *    #leviosa-sticky-header and #leviosa-history-counter mounted so counter updates stay safe
 *    while closed; guard every DOM/class/style write for strict idempotency.
 */
function getHistoryCacheKey() {
    return `${currentFilter}\0${currentGroupBy}\0${searchQuery}`;
}

function markHistoryDataDirty() {
    dataDirtyVersion += 1;
    isHistoryDataDirty = true;
}

function hasListChildren(listEl) {
    return Boolean(listEl && (listEl.firstChild || (listEl.childNodes && listEl.childNodes.length > 0)));
}

function unmountHistoryList() {
    if (!historyContainer) return;
    const listEl = historyContainer.querySelector('#leviosa-history-list');
    if (listEl && hasListChildren(listEl)) {
        if (typeof listEl.replaceChildren === 'function') {
            listEl.replaceChildren();
        } else {
            listEl.innerHTML = '';
        }
    }
}

function restoreScrollTop() {
    if (!historyContainer) return;
    let targetScrollTop = savedScrollTop > 0 ? savedScrollTop : 0;
    if (historyContainer.scrollHeight > 0 && historyContainer.clientHeight > 0) {
        const maxScrollTop = Math.max(0, historyContainer.scrollHeight - historyContainer.clientHeight);
        if (targetScrollTop > maxScrollTop) {
            targetScrollTop = maxScrollTop;
        }
    }
    if (historyContainer.scrollTop !== targetScrollTop) {
        historyContainer.scrollTop = targetScrollTop;
    }
}

function syncSidebarButtonState(customBtn, active) {
    if (!customBtn || !customBtn.classList) return;
    const addClasses = active
        ? ['bg-sidebar-secondary', 'text-foreground', 'font-medium']
        : ['bg-transparent', 'text-secondary-foreground'];
    const removeClasses = active
        ? ['bg-transparent', 'text-secondary-foreground']
        : ['bg-sidebar-secondary', 'text-foreground', 'font-medium'];
    for (const cls of removeClasses) {
        if (customBtn.classList.contains(cls)) {
            customBtn.classList.remove(cls);
        }
    }
    for (const cls of addClasses) {
        if (!customBtn.classList.contains(cls)) {
            customBtn.classList.add(cls);
        }
    }
}

function updateHistoryCounter(data) {
    if (!historyContainer || !data) return;
    const counterEl = historyContainer.querySelector('#leviosa-history-counter');
    if (!counterEl) return;

    const totalActive = data.groups
        ? data.groups.reduce((sum, g) => sum + g.conversations.filter(c => !c.archived).length, 0)
        : (data.items ? data.items.filter(c => !c.archived).length : 0);
    const displayTotal = currentFilter === 'archived' ? data.total : totalActive;
    const totalSubagents = data.totalSubagents || 0;
    const totalCold = data.totalColdArchived || 0;
    const runningSubagents = data.runningSubagents || 0;
    const cliSubagents = data.cliSubagents || 0;
    const unattachedSubagents = data.unattachedSubagents || 0;
    const ghostSubagents = data.ghostSubagents || 0;
    const subagentTooltipParts = [];
    if (runningSubagents > 0) subagentTooltipParts.push(`${runningSubagents} running`);
    if (cliSubagents > 0) subagentTooltipParts.push(`${cliSubagents} CLI`);
    if (unattachedSubagents > 0) subagentTooltipParts.push(`${unattachedSubagents} unattached`);
    if (ghostSubagents > 0) subagentTooltipParts.push(`${ghostSubagents} ghost rows excluded`);
    const subagentTooltip = subagentTooltipParts.length > 0
        ? `Verified subagents: ${totalSubagents} (${subagentTooltipParts.join(', ')})`
        : `Verified subagents: ${totalSubagents}`;
    const nextTitle = ghostSubagents > 0 && totalSubagents === 0
        ? `${ghostSubagents} ghost subagent SQLite row(s) excluded`
        : '';
    if (counterEl.title !== nextTitle) {
        counterEl.title = nextTitle;
    }
    const groupCount = data.groups ? data.groups.length : 0;
    const nextHtml = `Total: <strong class="text-foreground">${displayTotal}</strong> conversations${totalCold > 0 ? ` <span class="text-muted-foreground/80 font-normal">(+${totalCold} cold)</span>` : ''}${totalSubagents > 0 ? ` <span class="text-muted-foreground/80 font-normal" title="${escapeHtml(subagentTooltip)}">(+${totalSubagents} subagents)</span>` : ''} (${groupCount} projects)`;
    if (counterEl.innerHTML !== nextHtml) {
        counterEl.innerHTML = nextHtml;
    }
}

/**
 * 切换中央主视图显示/隐藏
 */
export function toggleHistoryView(forceState = null) {
    const wasOpen = isOpen;
    isOpen = forceState !== null ? forceState : !isOpen;

    const customBtn = document.getElementById('leviosa-history-button');

    if (isOpen) {
        if (!historyContainer) return;
        updateBounds();
        setStyleIfChanged(historyContainer, 'display', 'flex');
        syncSidebarButtonState(customBtn, true);
        attachBoundsObservers();

        const listEl = historyContainer.querySelector('#leviosa-history-list');
        const hasMountedList = hasListChildren(listEl);
        const hasMatchingCache = Boolean(lastHistoryData && lastHistoryCacheKey === getHistoryCacheKey());
        const shouldFetch = !hasMatchingCache || isHistoryDataDirty;

        if (hasMatchingCache && !hasMountedList) {
            renderHistoryList(lastHistoryData);
            restoreScrollTop();
        }

        if (shouldFetch) {
            fetchAndRenderHistory({ restoreScroll: !hasMatchingCache });
            // 异步静默触发后台空白孤岛草稿清理（非阻塞，解耦渲染展示）
            if (!wasOpen) {
                fetch(`${API_BASE}?action=cleanup_empty`).catch(() => {});
            }
        }
    } else {
        if (wasOpen && historyContainer) {
            savedScrollTop = Number.isFinite(historyContainer.scrollTop) ? historyContainer.scrollTop : 0;
        }
        if (historyContainer) {
            setStyleIfChanged(historyContainer, 'display', 'none');
        }
        syncSidebarButtonState(customBtn, false);
        detachBoundsObservers();
        unmountHistoryList();
    }
}

/**
 * 获取并渲染会话列表
 */
async function fetchAndRenderHistory({ restoreScroll = false } = {}) {
    if (!historyContainer) return;
    const listEl = historyContainer.querySelector('#leviosa-history-list');
    const reqSeq = ++latestFetchSeq;
    const reqCacheKey = getHistoryCacheKey();
    const reqDirtyVersion = dataDirtyVersion;

    try {
        const url = `${API_BASE}?action=list&nocache=1&filter=${encodeURIComponent(currentFilter)}&search=${encodeURIComponent(searchQuery)}&groupBy=${encodeURIComponent(currentGroupBy)}`;
        const res = await fetch(url);
        const data = await res.json();

        // 丢弃过期的并发请求响应（防止旧筛选/旧搜索结果覆盖新状态）
        if (reqSeq !== latestFetchSeq) return;

        if (!data.success) {
            if (isOpen && listEl) {
                listEl.innerHTML = `<div class="p-6 text-center text-sm text-destructive">加载失败: ${data.error}</div>`;
            }
            return;
        }

        if (reqCacheKey !== getHistoryCacheKey()) {
            return;
        }

        const invalidatedInFlight = reqDirtyVersion !== dataDirtyVersion;
        lastHistoryData = data;
        lastHistoryCacheKey = reqCacheKey;
        isHistoryDataDirty = invalidatedInFlight;
        updateHistoryCounter(data);

        // 面板已关闭：仅更新内存缓存与计数，严禁重新挂载上千个列表 DOM 节点
        if (!isOpen) return;

        renderHistoryList(data);
        if (restoreScroll) {
            restoreScrollTop();
        }
    } catch (err) {
        if (reqSeq !== latestFetchSeq) return;
        if (isOpen && listEl) {
            listEl.innerHTML = `<div class="p-6 text-center text-sm text-destructive">请求异常: ${err.message}</div>`;
        }
    }
}

/**
 * 基于缓存/最新数据同步渲染列表 DOM 与绑定事件（折叠展开切换无网络闪烁）
 */
function renderHistoryList(data) {
    if (!historyContainer || !data || !isOpen) return;
    const listEl = historyContainer.querySelector('#leviosa-history-list');
    if (!listEl) return;

    updateHistoryCounter(data);

    if (data.total === 0) {
        savedScrollTop = 0;
        listEl.innerHTML = `
            <div class="py-16 text-center flex flex-col items-center justify-center gap-2 text-muted-foreground select-none">
                <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="opacity-40">
                    <circle cx="12" cy="12" r="10"></circle>
                    <path d="M8 12h8"></path>
                </svg>
                <span class="text-sm">No conversations found</span>
            </div>
        `;
        return;
    }

    const isSearching = searchQuery.length > 0;
    let html = '';

    if (currentGroupBy === 'project') {
        // === 模式 1：按项目聚合折叠分组 ===
        for (const group of data.groups) {
            const isCollapsed = isSearching
                ? searchCollapsedProjects.has(group.project)
                : collapsedProjects.has(group.project);
            const projectColor = getProjectColor(group.project);

            const activeConvos = group.conversations.filter(c => !c.archived);
            const archivedConvos = group.conversations.filter(c => c.archived);
            const badgeCount = currentFilter === 'archived' ? archivedConvos.length : activeConvos.length;

            // 主展示区：默认显示未归档活跃会话；若主动切换到 Archived 过滤视图，则主展示区显示已归档会话并同样适用 5 条折叠规则
            const mainConvos = currentFilter === 'archived' ? archivedConvos : activeConvos;
            const drawerArchivedConvos = currentFilter === 'archived' ? [] : archivedConvos;

            const visibleConvos = mainConvos.slice(0, DEFAULT_VISIBLE_COUNT);
            const extraConvos = mainConvos.slice(DEFAULT_VISIBLE_COUNT);
            const hasMore = extraConvos.length > 0;
            const isMoreExpanded = isSearching
                ? !searchCollapsedMoreProjects.has(group.project)
                : expandedMoreProjects.has(group.project);

            const isArchivedExpanded = isSearching
                ? !searchCollapsedArchivedProjects.has(group.project)
                : expandedArchivedProjects.has(group.project);

            const borderStyle = projectColor
                ? `border: 1.5px solid ${projectColor}aa !important; box-shadow: 0 0 12px ${projectColor}25, 0 4px 16px rgba(0, 0, 0, 0.2) !important;`
                : `border: 1px solid rgba(255, 255, 255, 0.08) !important; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.15) !important;`;

            html += `
                <div data-project-group="${escapeHtml(group.project)}" class="leviosa-project-group flex flex-col gap-1 w-full rounded-xl p-1.5 transition-all" style="${borderStyle}">
                    <!-- 可折叠的项目头部 -->
                    <div data-leviosa-project="${escapeHtml(group.project)}" class="flex items-center gap-2 px-2.5 py-1.5 text-sm text-foreground hover:bg-muted/70 cursor-pointer select-none rounded-lg transition-colors group/header">
                        <!-- 经典自然文件夹图标 -->
                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 -960 960 960" fill="currentColor" class="shrink-0 text-amber-500/80">
                            <path d="M170-180q-29.15,0-49.58-20.42T100-250V-707.69q0-29.15 21.58-50.73T172.31-780H391.92l80,80H787.69q26.85,0 46.31,17.35T856.54-640H447.38l-80-80H172.31q-5.39,0-8.85,3.46T160-707.69v455.38q0,4.23 2.12,6.92t5.58,4.62L261-552.31H927.31L830.46-229.69q-6.85,22.54-25.65,36.11T763.08-180H170Zm60.54-60H770.77l75.46-252.31H306L230.54-240Zm0,0L306-492.31L230.54-240ZM160-640v-67.69q0-5.39 0-8.85t0-3.46v80Z"></path>
                        </svg>

                        <!-- 项目名称 -->
                        <span class="truncate flex-1 font-semibold text-sm">${escapeHtml(group.project)}</span>

                        <!-- 会话计数 (仅统计未归档活跃会话) 及独立统计子代理数量 -->
                        <div class="flex items-center gap-1.5 shrink-0">
                            <span class="text-xs px-2 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">${badgeCount}</span>
                            ${group.subagentCount > 0 ? `
                                <span class="text-[11px] px-1.5 py-0.5 rounded-full bg-secondary/80 text-muted-foreground/80 font-normal" title="${escapeHtml(group.runningSubagentCount > 0 ? `${group.subagentCount} background subagent tasks (${group.runningSubagentCount} running)` : `${group.subagentCount} background subagent tasks`)}">
                                    +${group.subagentCount} subagents
                                </span>
                            ` : ''}
                        </div>
                    </div>

                    <!-- 会话列表内容（折叠时隐藏） -->
                    <div class="flex flex-col w-full pl-2 ${isCollapsed ? 'hidden' : ''}">
                        <!-- 默认展示的前 5 个会话 -->
                        <div class="flex flex-col w-full">
                            ${visibleConvos.map(convo => renderConversationRow(convo, false)).join('')}
                        </div>

                        <!-- 超过 5 个会话时的默认折叠区与展开/收起按钮 -->
                        ${hasMore ? `
                            <div class="flex flex-col w-full ${isMoreExpanded ? '' : 'hidden'}">
                                ${extraConvos.map(convo => renderConversationRow(convo, false)).join('')}
                            </div>
                            <div data-leviosa-toggle-more="${escapeHtml(group.project)}" class="flex items-center justify-center gap-1.5 py-1 px-2 mt-0.5 rounded-md cursor-pointer select-none text-[11px] text-muted-foreground/75 hover:text-foreground hover:bg-muted/40 transition-colors">
                                <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="transition-transform ${isMoreExpanded ? 'rotate-180' : ''}">
                                    <polyline points="6 9 12 15 18 9"></polyline>
                                </svg>
                                <span>${isMoreExpanded ? 'Show less' : `Show ${extraConvos.length} more`}</span>
                            </div>
                        ` : ''}

                        <!-- 归档会话抽屉分割线与展开区域 (极简分割线+文字，无按钮与图标) -->
                        ${drawerArchivedConvos.length > 0 ? `
                            <div data-leviosa-toggle-archived="${escapeHtml(group.project)}" class="flex items-center py-2 px-2 my-1 cursor-pointer select-none text-muted-foreground/60 hover:text-muted-foreground transition-colors group/archived-divider">
                                <div class="h-px bg-border/40 grow"></div>
                                <span class="px-2.5 text-[11px] font-normal transition-colors group-hover/archived-divider:text-foreground">Archived (${drawerArchivedConvos.length})</span>
                                <div class="h-px bg-border/40 grow"></div>
                            </div>
                            <div class="flex flex-col w-full opacity-90 transition-all ${isArchivedExpanded ? '' : 'hidden'}">
                                ${drawerArchivedConvos.map(convo => renderConversationRow(convo, false)).join('')}
                            </div>
                        ` : ''}
                    </div>
                </div>
            `;
        }
    } else {
        // === 模式 2：平铺时间线模式 ===
        html += `
            <div class="flex flex-col w-full gap-1">
                ${data.items.map(convo => renderConversationRow(convo, true)).join('')}
            </div>
        `;
    }

    listEl.innerHTML = html;

    // 绑定项目整组折叠/展开事件
    listEl.querySelectorAll('[data-leviosa-project]').forEach(header => {
        header.addEventListener('click', () => {
            const proj = header.getAttribute('data-leviosa-project');
            const targetSet = isSearching ? searchCollapsedProjects : collapsedProjects;
            if (targetSet.has(proj)) {
                targetSet.delete(proj);
            } else {
                targetSet.add(proj);
            }
            renderHistoryList(lastHistoryData);
        });
    });

    // 绑定超过 5 个会话时的展开/折叠切换事件
    listEl.querySelectorAll('[data-leviosa-toggle-more]').forEach(toggle => {
        toggle.addEventListener('click', (e) => {
            e.stopPropagation();
            const proj = toggle.getAttribute('data-leviosa-toggle-more');
            if (isSearching) {
                if (searchCollapsedMoreProjects.has(proj)) {
                    searchCollapsedMoreProjects.delete(proj);
                } else {
                    searchCollapsedMoreProjects.add(proj);
                }
            } else {
                if (expandedMoreProjects.has(proj)) {
                    expandedMoreProjects.delete(proj);
                } else {
                    expandedMoreProjects.add(proj);
                }
            }
            renderHistoryList(lastHistoryData);
        });
    });

    // 绑定归档会话抽屉分割线展开/收起事件
    listEl.querySelectorAll('[data-leviosa-toggle-archived]').forEach(divider => {
        divider.addEventListener('click', (e) => {
            e.stopPropagation();
            const proj = divider.getAttribute('data-leviosa-toggle-archived');
            if (isSearching) {
                if (searchCollapsedArchivedProjects.has(proj)) {
                    searchCollapsedArchivedProjects.delete(proj);
                } else {
                    searchCollapsedArchivedProjects.add(proj);
                }
            } else {
                if (expandedArchivedProjects.has(proj)) {
                    expandedArchivedProjects.delete(proj);
                } else {
                    expandedArchivedProjects.add(proj);
                }
            }
            renderHistoryList(lastHistoryData);
        });
    });

    // 绑定卡片行点击与跳转逻辑（彻底拦截浏览器默认跳转，执行平滑无刷新 SPA 定位；云端冷备会话拦截提示拉回恢复）
    listEl.querySelectorAll('[data-leviosa-convo-id]').forEach(row => {
        const convoId = row.getAttribute('data-leviosa-convo-id');
        const isColdRow = row.getAttribute('data-cold-archived') === 'true';
        const link = row.querySelector('a');

        const handleNavigate = (e) => {
            // 防御：若点击的是归档/删除/冷备恢复等操作按钮，不触发行级跳转
            if (e.target.closest('button[data-action]')) return;
            e.preventDefault();
            e.stopPropagation();

            if (isColdRow) {
                const rowTitle = row.getAttribute('data-convo-title') || convoId;
                const confirmed = window.confirm(`会话 "${rowTitle}" 当前处于冷备状态，是否立即拉回并恢复到本地？`);
                if (confirmed) {
                    const restoreBtn = row.querySelector('button[data-action="restore_deep"]');
                    if (restoreBtn) {
                        restoreBtn.setAttribute('data-skip-confirm', '1');
                        restoreBtn.setAttribute('data-navigate-after-restore', '1');
                        restoreBtn.click();
                    }
                }
                return;
            }

            // 先关闭历史大厅再执行路由跳转，防止旧会话路由异常阻塞面板关闭
            toggleHistoryView(false);
            try {
                navigateToConversation(convoId);
            } catch (navErr) {
                console.warn('[HistoryView] navigateToConversation error:', navErr);
            }
        };

        if (link) {
            link.addEventListener('click', handleNavigate);
        }
        row.addEventListener('click', handleNavigate);
    });

    // 绑定归档/重新打开、删除、冷备拉回恢复按钮操作
    listEl.querySelectorAll('button[data-action]').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();

            const action = btn.getAttribute('data-action');
            const uuid = btn.getAttribute('data-convo-id');
            const title = btn.getAttribute('data-convo-title') || '';
            const project = btn.getAttribute('data-convo-project') || '';

            if (action === 'delete') {
                const confirmed = window.confirm(`确定要彻底删除会话 "${title || uuid}" 吗？\n（系统将自动在删除前创建安全深层备份）`);
                if (!confirmed) return;
            }

            let navigateAfterRestore = false;
            if (action === 'restore_deep') {
                const skipConfirm = btn.getAttribute('data-skip-confirm') === '1';
                navigateAfterRestore = btn.getAttribute('data-navigate-after-restore') === '1';
                btn.removeAttribute('data-skip-confirm');
                btn.removeAttribute('data-navigate-after-restore');

                if (!skipConfirm) {
                    const confirmed = window.confirm(`确定要从冷备拉回并恢复会话 "${title || uuid}" 吗？`);
                    if (!confirmed) return;
                }
            }

            btn.disabled = true;
            btn.style.opacity = '0.4';
            const parentRow = btn.closest('[data-leviosa-convo-id]');
            const timeSpan = parentRow ? parentRow.querySelector('.group-hover\\:opacity-0 span.text-xs') : null;
            const origTimeText = timeSpan ? timeSpan.textContent : '';
            if (action === 'restore_deep' && timeSpan) {
                timeSpan.textContent = 'Restoring...';
            }

            try {
                const params = new URLSearchParams({
                    action,
                    uuid,
                    title,
                    project
                });
                const res = await fetch(`${API_BASE}?${params.toString()}`);
                const result = await res.json();
                if (result.success) {
                    if (action === 'archive' || action === 'delete') {
                        window.dispatchEvent(new CustomEvent('leviosa:collection-changed', {
                            detail: { removedUuid: uuid, reason: action, source: 'history_view' }
                        }));
                    }
                    if (action === 'archive' || action === 'unarchive') {
                        await syncConversationArchivedAnnotations([uuid], action === 'archive');
                    }
                    if (action === 'restore_deep' && navigateAfterRestore) {
                        toggleHistoryView(false);
                        try {
                            navigateToConversation(uuid);
                        } catch (navErr) {
                            console.warn('[HistoryView] navigateToConversation error after restore:', navErr);
                        }
                    } else {
                        await fetchAndRenderHistory();
                    }
                } else {
                    alert(`操作失败: ${result.error || '未知错误'}`);
                    if (timeSpan) timeSpan.textContent = origTimeText;
                    btn.disabled = false;
                    btn.style.opacity = '';
                }
            } catch (err) {
                alert(`网络请求异常: ${err.message}`);
                if (timeSpan) timeSpan.textContent = origTimeText;
                btn.disabled = false;
                btn.style.opacity = '';
            }
        });
    });
}

/**
 * 渲染单个会话行卡片（100% 对齐原生 Tailwind 结构，支持云端 115 冷备胶囊与一键拉回恢复）
 */
function renderConversationRow(convo, showProjectBadge = false) {
    const isRunning = Boolean(convo.isRunning);
    const isArchived = Boolean(convo.archived);
    const isColdArchived = Boolean(convo.coldArchived);
    const isLocalEvicted = Boolean(convo.localEvicted);
    const relTime = convo.relativeTime || '';

    const storageLabel = (convo.storage && String(convo.storage).includes('115')) ? '115' : 'Cloud';
    const coldPillHtml = isColdArchived
        ? (isLocalEvicted
            ? `<span class="leviosa-cold-pill" title="已深归档并卸载至远端冷备 (${escapeHtml(convo.storage || 'Cloud')})">☁️ ${escapeHtml(storageLabel)}</span>`
            : `<span class="leviosa-local-deep-pill" title="已深归档至本地压缩包">📦 Deep</span>`)
        : '';

    return `
        <div data-leviosa-convo-id="${convo.id}" ${isColdArchived ? 'data-cold-archived="true"' : ''} data-convo-title="${escapeHtml(convo.title)}" class="relative w-full select-none cursor-pointer rounded-lg flex flex-row justify-between group items-center px-3 py-2 hover:bg-muted/80 transition-colors">
            ${!isColdArchived ? `
                <!-- 路由原生链接（仅本地可用会话挂载 href，冷备会话点击由冷备恢复拦截器接管） -->
                <a href="/c/${convo.id}" class="absolute inset-0 rounded-lg no-underline z-0" aria-label="${escapeHtml(convo.title)}"></a>
            ` : ''}

            <!-- 标题与云端冷备状态胶囊展示 -->
            <div class="relative flex gap-2 grow min-w-0 items-center pointer-events-none z-10">
                <div class="flex flex-col items-start min-w-0 w-full text-secondary-foreground group-hover:text-foreground">
                    <div class="flex items-center gap-1.5 min-w-0 w-full">
                        <span class="truncate inline-block text-left text-sm font-medium ${isArchived ? 'opacity-70' : ''}">${escapeHtml(convo.title)}</span>
                        ${coldPillHtml}
                    </div>
                    ${showProjectBadge ? `
                        <div class="flex items-center gap-1.5 text-[11px] text-muted-foreground opacity-70 mt-0.5">
                            <span data-project-timeline-dot="${escapeHtml(convo.project)}" class="w-1.5 h-1.5 rounded-full shrink-0 ${getProjectColor(convo.project) ? '' : 'hidden'}" style="background-color: ${getProjectColor(convo.project) || 'transparent'}"></span>
                            <span>${escapeHtml(convo.project)}</span>
                        </div>
                    ` : ''}
                </div>
            </div>

            <!-- 右侧状态指示器与悬停浮动按钮 -->
            <div class="relative flex items-center shrink-0 ml-2 pointer-events-auto z-10 min-h-[24px]">
                <!-- 悬停时浮现的操作栏 -->
                <div class="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                    ${isColdArchived ? `
                        <button type="button" data-action="restore_deep" data-convo-id="${convo.id}" data-convo-title="${escapeHtml(convo.title)}" data-convo-project="${escapeHtml(convo.project)}" class="leviosa-restore-btn p-1 rounded-md text-muted-foreground transition-colors cursor-pointer border-0 bg-transparent flex items-center justify-center" title="从冷备拉回并恢复此会话">
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"></path>
                                <path d="M12 12v9"></path>
                                <path d="m8 17 4 4 4-4"></path>
                            </svg>
                        </button>
                    ` : `
                        ${isRunning ? `
                            <span class="h-5 px-1.5 text-[11px] flex items-center justify-center rounded bg-amber-500/10 text-amber-500 border border-amber-500/20 font-medium">
                                Running
                            </span>
                        ` : ''}
                        
                        ${isArchived ? `
                            <button type="button" data-action="unarchive" data-convo-id="${convo.id}" data-convo-title="${escapeHtml(convo.title)}" data-convo-project="${escapeHtml(convo.project)}" class="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/80 transition-colors cursor-pointer border-0 bg-transparent flex items-center justify-center" title="Reopen conversation">
                                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <rect width="20" height="5" x="2" y="3" rx="1"></rect>
                                    <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"></path>
                                    <path d="m9 15 3-3 3 3"></path>
                                    <path d="M12 12v6"></path>
                                </svg>
                            </button>
                        ` : `
                            <button type="button" data-action="archive" data-convo-id="${convo.id}" data-convo-title="${escapeHtml(convo.title)}" data-convo-project="${escapeHtml(convo.project)}" class="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/80 transition-colors cursor-pointer border-0 bg-transparent flex items-center justify-center" title="Archive conversation">
                                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <rect width="20" height="5" x="2" y="3" rx="1"></rect>
                                    <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"></path>
                                    <path d="M10 12h4"></path>
                                </svg>
                            </button>
                        `}

                        <button type="button" data-action="delete" data-convo-id="${convo.id}" data-convo-title="${escapeHtml(convo.title)}" data-convo-project="${escapeHtml(convo.project)}" class="p-1 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer border-0 bg-transparent flex items-center justify-center" title="Delete conversation">
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M3 6h18"></path>
                                <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path>
                                <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path>
                                <line x1="10" x2="10" y1="11" y2="17"></line>
                                <line x1="14" x2="14" y1="11" y2="17"></line>
                            </svg>
                        </button>
                    `}
                </div>

                <!-- 静止状态下展示的标记（悬停时淡出） -->
                <div class="flex items-center gap-1.5 group-hover:opacity-0 transition-opacity absolute right-0">
                    ${isRunning ? `
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor" class="animate-spin shrink-0 text-amber-500">
                            <path d="M332.55-129.9q-69.29-29.9-121.02-81.63T129.9-332.55T100-480.35t29.96-147.5t81.58-120.61t121.04-81.58T480-860q12.75,0 21.37,8.63T510-829.99t-8.62,21.37T480-800q-133,0-226.5,93.5T160-480t93.5,226.5T480-160t226.5-93.5T800-480q0-12.77 8.63-21.38T830.01-510t21.37,8.62T860-480q0,77.99-29.96,147.42T748.46-211.54T627.85-129.96T480.35-100t-147.8-29.9Z"></path>
                        </svg>
                    ` : ''}
                    <span class="text-xs text-muted-foreground whitespace-nowrap">${escapeHtml(relTime)}</span>
                </div>
            </div>
        </div>
    `;
}

function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

let cachedReactNavigate = null;

/**
 * 尝试从宿主 React Fiber 树中逆向提取 React Router 的 navigate / navigator
 */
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
            // 1. 检查组件 Props 中是否有 router / navigate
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

            // 2. 检查 Hook state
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

            // 3. 检查 dependencies (React Context)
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

/**
 * 平滑 SPA 路由跳转与会话定位（无刷新）
 * 核心机制：利用 Antigravity 宿主 TanStack Router (window.__TSR_ROUTER__) 官方客户端路由驱动
 */
function navigateToConversation(convoId) {
    const targetPath = `/c/${convoId}`;

    if (window.location.pathname === targetPath) {
        return;
    }

    // 1. 最高优先级：直接调度 Antigravity 全局 TanStack Router 实例（原生 SPA 驱动）
    if (window.__TSR_ROUTER__ && typeof window.__TSR_ROUTER__.navigate === 'function') {
        try {
            window.__TSR_ROUTER__.navigate({ to: targetPath });

            // 联动定位：如果在侧边栏中有该会话条目，平滑滚动至该条目
            setTimeout(() => {
                const sidebarItem = document.querySelector(`.bg-sidebar a[href="${targetPath}"], a[href="${targetPath}"]`);
                if (sidebarItem && !sidebarItem.closest('#leviosa-history-view')) {
                    sidebarItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                }
            }, 80);
            return;
        } catch (err) {
            console.warn('[HistoryView] TanStack Router navigation failed, trying fallbacks:', err);
        }
    }

    // 2. 侧边栏原生 DOM 链接代理点击降级
    const sidebarMatch = document.querySelector(`.bg-sidebar a[href="${targetPath}"], a[href="${targetPath}"]`);
    if (sidebarMatch && !sidebarMatch.closest('#leviosa-history-view')) {
        sidebarMatch.click();
        sidebarMatch.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return;
    }

    // 3. 次级降级：从 DOM Fiber 中逆向调度
    const reactNavigated = tryReactNavigate(targetPath);
    if (reactNavigated) {
        return;
    }

    // 4. 终极兜底：HTML5 pushState + popstate 信号派发
    try {
        window.history.pushState(null, '', targetPath);
        window.dispatchEvent(new PopStateEvent('popstate'));
    } catch (e) {
        console.warn('[HistoryView] popstate dispatch failed:', e);
    }
}

/**
 * 全局事件监听：协同原生导航关闭历史大厅
 */
function setupGlobalEventListeners() {
    if (globalListenersBound) return;
    globalListenersBound = true;

    // 监听键盘 Esc 关闭
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isOpen) {
            toggleHistoryView(false);
        }
    });

    // 监听侧边栏新对话或会话切换
    document.addEventListener('click', (e) => {
        if (!isOpen) return;

        // 核心防御：如果点击发生在历史按钮自身或历史面板内部，绝对不要触发关闭！
        if (e.target.closest('#leviosa-history-button') || e.target.closest('#leviosa-history-view')) {
            return;
        }

        const newBtn = e.target.closest('[data-testid="new-conversation-button"], a[href="/"]');
        const sidebarConvo = e.target.closest('a[href^="/c/"]');
        if (newBtn || (sidebarConvo && !sidebarConvo.closest('#leviosa-history-view'))) {
            toggleHistoryView(false);
        }
    }, true);

    // 监听外部归档/删除/集合变更事件：关闭态仅标记缓存失效，严禁重建列表 DOM
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('leviosa:collection-changed', (e) => {
            const detail = e && e.detail ? e.detail : null;
            if (detail && detail.source === 'history_view') return;
            if (detail && detail.source === 'collection_panel' && !detail.removedUuid && !detail.reason) return;

            markHistoryDataDirty();
            if (isOpen) {
                fetchAndRenderHistory();
            }
        });
    }
}
