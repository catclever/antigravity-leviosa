// ==========================================
// 🚀 Antigravity IDE - 本地应用打开配置区
// ==========================================
// 定义可用的 IDE 选项
// 图标(icon)支持任意 HTML，例如：
// - SVG 代码: `<svg>...</svg>`
// - 图片文件: `<img src="https://example.com/icon.png" class="w-full h-full object-contain" />`
// - Emoji 图标: `🍎` 或者 `💻`
export const CONFIG = {
    // 默认选中的应用 ID
    defaultAppId: 'vscode',
    
    // 是否强制将原版按钮的文字改为 "Open in"
    renameNativeButton: true,

    // 支持的应用列表，可随意增加或修改！
    // name: 下拉列表展示的名字
    // icon: 可以是任意 SVG 代码，或者 emoji 比如 "💻"
    // appName: 传给后端 api 打开的具体 macOS App 名称
    // supportsWorkspace: 是否支持多目录工作区模式 (VS Code 支持)
    // isWeb: 是否是原版的云端 IDE
    apps: [
        
        { 
            id: 'vscode', 
            name: 'VS Code', 
            appName: 'Visual Studio Code', 
            supportsWorkspace: true,
            icon: `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M23 18.5986L17.5 22.0986L2 15.0986L6.5 12.0986L2 9.09863L17.5 2.09863L23 5.59863V18.5986Z" fill="#0065A9"/><path d="M17.5 2.09863V22.0986L23 18.5986V5.59863L17.5 2.09863Z" fill="#007ACC"/><path d="M6.5 12.0986L17.5 22.0986V13.0986L6.5 12.0986Z" fill="#1F9CF0"/><path d="M6.5 12.0986L17.5 2.09863V11.0986L6.5 12.0986Z" fill="#1F9CF0"/></svg>`
        },
        { 
            id: 'kitty', 
            name: 'Kitty', 
            appName: 'kitty',
            icon: `<svg viewBox="0 0 24 24" fill="none" stroke="#22C55E" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="3" width="20" height="18" rx="2" ry="2"></rect><polyline points="8 9 12 13 8 17"></polyline><line x1="13" y1="17" x2="18" y2="17"></line></svg>`
        },
        { 
            id: 'finder', 
            name: 'Finder', 
            appName: 'Finder',
            icon: `<svg viewBox="0 0 24 24" fill="none" stroke="#3B82F6" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`
        }
    ]
};
// ==========================================

import { openProjectBackend } from './api.js';

const KITTY_DIR_PREF_STORAGE_KEY = 'ag_kitty_dir_pref_v1';
const KITTY_API_ENDPOINT = 'http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/antigravity_kitty_api';
const KITTY_BUTTON_TOOLTIP = 'Summon Kitty Companion (⌥+Click to Toggle/Hide)';

let currentProject = "";
let selectedApp = CONFIG.apps.find(app => app.id === CONFIG.defaultAppId) || CONFIG.apps.find(app => !app.isWeb) || CONFIG.apps[0];
let appSelectorMenu = null;

function normalizePrefProjectKey(project) {
    if (!project || typeof project !== 'string') return '';
    return project.split('/')[0].trim();
}

function readKittyDirPrefStore() {
    try {
        if (typeof localStorage === 'undefined') {
            return { byUuid: {}, byProject: {} };
        }
        const raw = localStorage.getItem(KITTY_DIR_PREF_STORAGE_KEY);
        if (!raw) {
            return { byUuid: {}, byProject: {} };
        }
        const parsed = JSON.parse(raw);
        return {
            byUuid: parsed && parsed.byUuid && typeof parsed.byUuid === 'object' ? parsed.byUuid : {},
            byProject: parsed && parsed.byProject && typeof parsed.byProject === 'object' ? parsed.byProject : {}
        };
    } catch (e) {
        return { byUuid: {}, byProject: {} };
    }
}

function writeKittyDirPrefStore(store) {
    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(KITTY_DIR_PREF_STORAGE_KEY, JSON.stringify(store));
    } catch (e) {}
}

export function getPreferredKittyDir(project, uuid) {
    const store = readKittyDirPrefStore();
    const cleanUuid = typeof uuid === 'string' ? uuid.trim() : '';
    if (cleanUuid && store.byUuid[cleanUuid]) {
        return store.byUuid[cleanUuid];
    }
    const projKey = normalizePrefProjectKey(project);
    if (projKey && store.byProject[projKey]) {
        return store.byProject[projKey];
    }
    return null;
}

export function setPreferredKittyDir(project, uuid, dirPath) {
    if (!dirPath || typeof dirPath !== 'string') return;
    const cleanDir = dirPath.trim();
    if (!cleanDir) return;

    const store = readKittyDirPrefStore();
    const cleanUuid = typeof uuid === 'string' ? uuid.trim() : '';
    if (cleanUuid) {
        store.byUuid[cleanUuid] = cleanDir;
    }
    const projKey = normalizePrefProjectKey(project);
    if (projKey) {
        store.byProject[projKey] = cleanDir;
    }
    writeKittyDirPrefStore(store);
}

if (typeof window !== 'undefined') {
    window.__agKittyDirPrefs = {
        get: getPreferredKittyDir,
        set: setPreferredKittyDir
    };
}

async function invokeKittyCompanionBackend({ action = 'summon', project = '', uuid = '', cwd = '' }) {
    const params = [];
    params.push(`action=${encodeURIComponent(action)}`);
    params.push(`project=${encodeURIComponent(project || '')}`);
    params.push(`uuid=${encodeURIComponent(uuid || '')}`);
    if (cwd) {
        params.push(`cwd=${encodeURIComponent(cwd)}`);
    }
    const url = `${KITTY_API_ENDPOINT}?${params.join('&')}`;
    try {
        const response = await fetch(url);
        const data = await response.json();
        if (!data.success) {
            console.error('[Antigravity Mod] Kitty Companion 操作失败:', data.error || data);
            if (typeof alert === 'function') {
                alert(`⚠️ Kitty Companion 操作失败:\n${data.error || '未知错误'}\n项目: ${project || '(未命名)'}`);
            }
        }
        return data;
    } catch (err) {
        console.error('[Antigravity Mod] 请求 Kitty Companion 后台失败', err);
        if (typeof alert === 'function') {
            alert(`⚠️ Antigravity 请求后台失败！Taichi服务是否在 9216 端口运行？\n${err.message}`);
        }
        return { success: false, error: err.message };
    }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window._ag_global_listener_added_v5) {
    window._ag_global_listener_added_v5 = true;
    document.addEventListener('click', (e) => {
        if (e.target.closest('.ag-dropdown-menu')) return;
        
        if (appSelectorMenu && appSelectorMenu.style.display !== 'none' && !e.target.closest('#ag-app-selector-btn')) {
            appSelectorMenu.style.display = 'none';
        }

        if (selectedApp.isWeb) return;

        const btn = e.target.closest('[data-testid^="open-editor"], [data-testid="install-editor"], #ag-app-action-btn');
        if (btn && btn.id !== 'ag-app-selector-btn') {
            e.preventDefault();
            e.stopPropagation();
            
            const uuid = extractActiveUUID();
            const proj = extractActiveProjectName() || currentProject;

            // ⌥ Option + Click when Kitty is selected: immediately toggle/hide Companion Kitty window
            if (selectedApp.id === 'kitty' && e.altKey) {
                btn.style.opacity = '0.5';
                const preferredDir = getPreferredKittyDir(proj, uuid) || '';
                const toggleUrl = `${KITTY_API_ENDPOINT}?action=toggle&project=${encodeURIComponent(proj || '')}&uuid=${encodeURIComponent(uuid || '')}${preferredDir ? `&cwd=${encodeURIComponent(preferredDir)}` : ''}`;
                fetch(toggleUrl)
                    .then(res => res.json())
                    .then(data => {
                        btn.style.opacity = '1';
                        if (!data.success) {
                            console.error('[Antigravity Mod] Toggle Kitty Companion failed:', data.error || data);
                        }
                    })
                    .catch(err => {
                        btn.style.opacity = '1';
                        console.error('[Antigravity Mod] Toggle Kitty Companion request failed:', err);
                    });
                return;
            }
            
            // Add a simple loading state to the button
            btn.style.opacity = '0.5';
            
            fetch(`http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/antigravity_list_project_dirs?uuid=${uuid || ''}&project=${encodeURIComponent(proj || '')}`)
                .then(res => res.json())
                .then(data => {
                    btn.style.opacity = '1';
                    if (data.success && data.paths && data.paths.length > 1) {
                        showSubProjectSelector(btn, proj, data.paths, uuid);
                    } else if (selectedApp.id === 'kitty') {
                        const singleCwd = (data.success && data.paths && data.paths[0]) || getPreferredKittyDir(proj, uuid) || '';
                        invokeKittyCompanionBackend({
                            action: 'summon',
                            project: proj || '',
                            uuid: uuid || '',
                            cwd: singleCwd
                        });
                    } else {
                        openProjectBackend(proj, selectedApp.appName, !!selectedApp.supportsWorkspace, uuid);
                    }
                })
                .catch(err => {
                    btn.style.opacity = '1';
                    if (selectedApp.id === 'kitty') {
                        const fallbackCwd = getPreferredKittyDir(proj, uuid) || '';
                        invokeKittyCompanionBackend({
                            action: 'summon',
                            project: proj || '',
                            uuid: uuid || '',
                            cwd: fallbackCwd
                        });
                    } else {
                        openProjectBackend(proj, selectedApp.appName, !!selectedApp.supportsWorkspace, uuid);
                    }
                });
            return;
        }
    }, true); 
}

let subProjSelectorMenu = null;
function showSubProjectSelector(anchorElement, repoName, paths, uuid) {
    if (subProjSelectorMenu) {
        subProjSelectorMenu.remove();
    }
    
    subProjSelectorMenu = document.createElement('div');
    subProjSelectorMenu.className = 'ag-dropdown-menu border rounded-lg bg-card text-foreground shadow-lg animate-slideIn origin-top min-w-[150px]';
    subProjSelectorMenu.setAttribute('role', 'listbox');
    
    const wrapper = document.createElement('div');
    wrapper.className = 'py-1 overflow-auto flex flex-col overscroll-y-none max-h-60';
    subProjSelectorMenu.appendChild(wrapper);

    const preferredDir = getPreferredKittyDir(repoName, uuid);
    
    paths.forEach(p => {
        const basename = p.split('/').pop();
        const isPreferred = preferredDir === p;
        const item = document.createElement('button');
        item.className = 'w-full text-left whitespace-nowrap transition-colors duration-150 select-none flex items-center gap-2 px-3 py-2 text-[13px] focus-visible:bg-secondary/50 focus:outline-none no-focus-ring cursor-pointer text-secondary-foreground hover:bg-secondary/50 hover:text-foreground';
        item.setAttribute('role', 'option');
        item.title = p;
        
        // Add a generic folder icon
        const folderIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="opacity-70"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-1.22-1.8A2 2 0 0 0 8.4 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"></path></svg>`;
        const prefBadge = isPreferred
            ? `<span class="ml-auto pl-2 text-[10px] opacity-60">●</span>`
            : '';
        item.innerHTML = `<div class="flex items-center gap-2 w-full"><div class="flex-shrink-0 flex items-center justify-center">${folderIcon}</div><span class="truncate">${basename}</span>${prefBadge}</div>`;
        
        item.onclick = (ev) => {
            ev.stopPropagation();
            subProjSelectorMenu.style.display = 'none';
            setPreferredKittyDir(repoName, uuid, p);
            const queryProj = (repoName && repoName !== basename) ? `${repoName}/${basename}` : basename;
            if (selectedApp.id === 'kitty') {
                invokeKittyCompanionBackend({
                    action: 'summon',
                    project: queryProj,
                    uuid: uuid || '',
                    cwd: p
                });
            } else {
                openProjectBackend(queryProj, selectedApp.appName, !!selectedApp.supportsWorkspace, uuid);
            }
        };
        wrapper.appendChild(item);
    });
    
    document.body.appendChild(subProjSelectorMenu);
    
    const rect = anchorElement.getBoundingClientRect();
    subProjSelectorMenu.style.cssText = `
        position: fixed;
        top: ${rect.bottom + 8}px;
        right: ${window.innerWidth - rect.right}px;
        z-index: 3000;
        display: block;
    `;
    
    const closeListener = (e) => {
        if (!e.target.closest('.ag-dropdown-menu')) {
            if (subProjSelectorMenu) subProjSelectorMenu.style.display = 'none';
            document.removeEventListener('click', closeListener, true);
        }
    };
    // Use a small timeout so the current click doesn't immediately close it
    setTimeout(() => {
        document.addEventListener('click', closeListener, true);
    }, 10);
}

function showAppSelector(anchorElement) {
    if (appSelectorMenu && appSelectorMenu.style.display !== 'none') {
        appSelectorMenu.style.display = 'none';
        return;
    }

    if (appSelectorMenu) {
        appSelectorMenu.remove();
        appSelectorMenu = null;
    }

    if (!appSelectorMenu) {
        if (!document.getElementById('ag-dropdown-styles')) {
            const style = document.createElement('style');
            style.id = 'ag-dropdown-styles';
            style.textContent = `
                @keyframes slideIn { 0% { opacity: 0; transform: translateY(-8px) scaleY(0.95); } 100% { opacity: 1; transform: translateY(0) scaleY(1); } }
                .animate-slideIn { animation: slideIn 200ms cubic-bezier(0.16, 1, 0.3, 1) forwards; }
            `;
            document.head.appendChild(style);
        }

        appSelectorMenu = document.createElement('div');
        appSelectorMenu.className = 'ag-dropdown-menu border rounded-lg bg-card text-foreground shadow-lg animate-slideIn origin-top min-w-[150px]';
        appSelectorMenu.setAttribute('role', 'listbox');
        
        const wrapper = document.createElement('div');
        wrapper.className = 'py-1 overflow-auto flex flex-col overscroll-y-none max-h-60';
        appSelectorMenu.appendChild(wrapper);
        
        const anchorResult = captureNativeIdeAnchor();
        const nativeBtn = anchorResult && anchorResult.type === 'native' ? anchorResult.element : null;
        const isInstall = nativeBtn && nativeBtn.getAttribute('data-testid') === 'install-editor';
        const availableApps = CONFIG.apps.filter(app => !(app.id === 'web' && isInstall));
        
        availableApps.forEach(app => {
            const item = document.createElement('button');
            item.className = 'w-full text-left whitespace-nowrap transition-colors duration-150 select-none flex items-center gap-2 px-3 py-2 text-[13px] focus-visible:bg-secondary/50 focus:outline-none no-focus-ring cursor-pointer text-secondary-foreground hover:bg-secondary/50 hover:text-foreground';
            item.setAttribute('role', 'option');
            
            const iconHtml = app.isWeb 
                ? `<div class="w-4 h-4 flex items-center justify-center">${app.icon}</div>` 
                : `<span class="flex-shrink-0 w-4 h-4 flex items-center justify-center text-base">${app.icon}</span>`;
            
            item.innerHTML = `<div class="flex items-center gap-2 w-full">${iconHtml}<span class="truncate">${app.name}</span></div>`;
            
            item.onclick = (ev) => {
                ev.stopPropagation();
                appSelectorMenu.style.display = 'none';
                selectedApp = app;
                updateSelectorButton();
                
                // 选中后自动触发一次原生的 Open In 按钮
                const currentAnchor = captureNativeIdeAnchor();
                if (currentAnchor && currentAnchor.type === 'native') {
                    currentAnchor.element.click();
                } else {
                    const actionBtn = document.getElementById('ag-app-action-btn');
                    if (actionBtn) {
                        actionBtn.click();
                    }
                }
            };
            wrapper.appendChild(item);
        });
        document.body.appendChild(appSelectorMenu);
    }
    
    const rect = anchorElement.getBoundingClientRect();
    appSelectorMenu.style.cssText = `
        position: fixed;
        top: ${rect.bottom + 8}px;
        right: ${window.innerWidth - rect.right}px;
        z-index: 3000;
        display: block;
    `;
}

function syncActionTooltip(anchorResult) {
    const tooltipText = selectedApp.id === 'kitty' ? KITTY_BUTTON_TOOLTIP : `Open in ${selectedApp.name}`;
    if (anchorResult && anchorResult.type === 'native' && anchorResult.element) {
        if (anchorResult.element.getAttribute('title') !== tooltipText) {
            anchorResult.element.setAttribute('title', tooltipText);
        }
    }
    const actionBtn = document.getElementById('ag-app-action-btn');
    if (actionBtn && actionBtn.getAttribute('title') !== tooltipText) {
        actionBtn.setAttribute('title', tooltipText);
    }
    const selectorBtn = document.getElementById('ag-app-selector-btn');
    if (selectorBtn) {
        const selectorTip = selectedApp.id === 'kitty'
            ? `${KITTY_BUTTON_TOOLTIP} — Click arrow to switch app`
            : 'Switch target application';
        if (selectorBtn.getAttribute('title') !== selectorTip) {
            selectorBtn.setAttribute('title', selectorTip);
        }
    }
}

function updateSelectorButton() {
    const anchorResult = captureNativeIdeAnchor();
    const isStandalone = anchorResult && anchorResult.type === 'fallback';

    if (isStandalone) {
        const actionBtn = document.getElementById('ag-app-action-btn');
        if (actionBtn) {
            actionBtn.innerHTML = `<span>Open in</span>`;
        }
        const selectorBtn = document.getElementById('ag-app-selector-btn');
        if (selectorBtn) {
            selectorBtn.innerHTML = `<span class="flex items-center justify-center w-4 h-4">${selectedApp.icon}</span> <span class="text-[10px] opacity-50 ml-1">▼</span>`;
        }
    } else {
        const btn = document.getElementById('ag-app-selector-btn');
        if (btn) {
            btn.innerHTML = `<span class="flex items-center justify-center w-4 h-4">${selectedApp.icon}</span> <span class="text-[10px] opacity-50 ml-1">▼</span>`;
        }
    }
    syncActionTooltip(anchorResult);
}

export function extractActiveProjectName() {
    // 0. 尝试新版 UI 提取
    const trigger = document.querySelector('[data-testid="project-selector-trigger"]');
    if (trigger) {
        const ariaLabel = trigger.getAttribute('aria-label') || '';
        const match = ariaLabel.match(/current:\s*(.+)$/);
        if (match && match[1]) {
            return match[1].trim();
        }
        const span = trigger.querySelector('span.truncate');
        if (span && span.textContent.trim()) {
            return span.textContent.trim();
        }
    }

    // 1. 优先尝试从面包屑 (breadcrumb) 中提取，兼容新版 <a> 标签及旧版 <span> 标签，并显式避开 Conversation 标题段
    const projectBreadcrumb = document.querySelector('[data-testid="breadcrumb-segment"][aria-label^="Project:"]');
    if (projectBreadcrumb) {
        const truncateEl = projectBreadcrumb.querySelector('.truncate');
        const text = (truncateEl ? truncateEl.textContent : '').trim();
        if (text) {
            return text;
        }
        const label = (projectBreadcrumb.getAttribute('aria-label') || '').replace(/^Project:\s*/i, '').trim();
        if (label) {
            return label;
        }
    }

    const breadcrumbSegments = Array.from(document.querySelectorAll('[data-testid="breadcrumb-segment"]'));
    if (breadcrumbSegments.length > 0) {
        for (const segment of breadcrumbSegments) {
            const ariaLabel = segment.getAttribute('aria-label') || '';
            if (/^conversation:/i.test(ariaLabel)) {
                continue;
            }
            const truncateEl = segment.querySelector('.truncate');
            const text = (truncateEl ? truncateEl.textContent : segment.textContent || '').trim();
            if (text) {
                return text;
            }
        }
    }

    /*
     * [Bug Fix Document]
     * 1. Problem: First time entering "New Chat" page (no breadcrumbs), the topbar background color disappears to transparent.
     * 2. Root Cause: React SPA routes lazily mount DOM. If topbar isn't fully rendered, topbarAnchor is missing. The old logic defaulted searchRoot to `document`, accidentally searching the entire page body and wrongly extracting random body texts (like prompt suggestions) as the active project name.
     * 3. Method: Initialized searchRoot to `null` and explicitly return `null` if topbar isn't found. This prevents document-wide pollution and safely triggers the fallback to the previous valid `currentProject`, preserving the topbar color during SPA transitions.
     */
    // 2. 限定搜索范围在顶栏内，防止误抓取页面主体中的内容（如模型名称）
    let searchRoot = null;
    const topbarAnchor = document.querySelector('[data-testid="titlebar-more-actions"], [data-testid^="open-editor"], [data-testid="install-editor"]');
    if (topbarAnchor) {
        searchRoot = topbarAnchor.closest('.justify-between') || topbarAnchor.parentElement;
    }

    if (!searchRoot) {
        return null;
    }

    const spans = Array.from(searchRoot.querySelectorAll('span.truncate.inline-block'));
    
    // 2. 兼容旧版多目录模式：寻找后面跟着 '/' 的 span，正向遍历找到第一个
    for (let i = 0; i < spans.length; i++) {
        const span = spans[i];
        
        const parent = span.parentElement;
        if (parent) {
            const nextSibling = parent.nextElementSibling;
            if (nextSibling && nextSibling.textContent.trim() === '/') {
                return span.textContent.trim();
            }
        }
    }
    
    // 3. 降级：单目录模式。直接取最后一个可见的 truncate span（跳过明确标记为 Conversation 的面包屑节点）
    let result = null;
    for (let i = spans.length - 1; i >= 0; i--) {
        const span = spans[i];
        if (span.closest('[data-testid="breadcrumb-segment"][aria-label^="Conversation:"]')) {
            continue;
        }
        const text = span.textContent.trim();
        if (text && text !== '/') {
            result = text;
            break;
        }
    }
    
    if (result) {
        // 过滤掉已知的非项目名称的 UI 文案，精准匹配模型名称，避免误杀名为 "gemini" 的真实项目
        const lowerResult = result.toLowerCase();
        const ignoreList = ['new chat', '新对话', 'new conversation', 'untitled', 'antigravity'];
        const isModelName = /^gemini\s+\d+\.\d+/.test(lowerResult) || lowerResult.includes('pro (') || lowerResult.includes('flash (') || lowerResult === 'gemini advanced' || lowerResult === 'gemini';
        
        if (ignoreList.includes(lowerResult) || isModelName) {
            return null;
        }
    }
    
    return result;
}

export function extractActiveUUID() {
    // 1. Try URL first
    const match = window.location.pathname.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
    if (match) return match[1];

    // 2. Try DOM fallback (兼容现代 conversation-row-sidebar 与旧版结构)
    const activeRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"], [data-testid="conversation-row-sidebar"].bg-sidebar-secondary, div[role="button"].bg-sidebar-secondary');
    if (activeRow) {
        const cascadeId = activeRow.getAttribute('data-cascade-id');
        if (cascadeId) return cascadeId;

        const link = activeRow.querySelector('a');
        if (link && link.getAttribute('href')) {
            const m = link.getAttribute('href').match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
            if (m) return m[1];
        }

        const pill = activeRow.querySelector('span[data-testid^="convo-pill-"]');
        if (pill) {
            return pill.getAttribute('data-testid').replace('convo-pill-', '');
        }
    }
    return null;
}

function captureNativeIdeAnchor() {
    const btns = Array.from(document.querySelectorAll('[data-testid^="open-editor"], [data-testid="install-editor"]'));
    for (let i = btns.length - 1; i >= 0; i--) {
        const btn = btns[i];
        if (btn.getBoundingClientRect().width > 0) return { type: 'native', element: btn };
    }
    const fallback = document.querySelector('[data-testid="titlebar-more-actions"]');
    if (fallback && fallback.getBoundingClientRect().width > 0) return { type: 'fallback', element: fallback };
    return null;
}

function maintainSelectorButton() {
    const existingBtn = document.getElementById('ag-app-selector-btn');
    if (
        existingBtn &&
        existingBtn.isConnected &&
        existingBtn.parentElement?.id !== 'ag-standalone-open-in-group'
    ) {
        const prev = existingBtn.previousElementSibling;
        if (
            prev &&
            typeof prev.matches === 'function' &&
            prev.matches('[data-testid^="open-editor"], [data-testid="install-editor"]') &&
            (!CONFIG.renameNativeButton || document.getElementById('ag-pure-css-overrides'))
        ) {
            syncActionTooltip({ type: 'native', element: prev });
            return;
        }
    }

    const anchorResult = captureNativeIdeAnchor();
    if (!anchorResult) return;

    if (anchorResult.type === 'native') {
        const nativeBtn = anchorResult.element;
        // 先清理可能存在的独立按钮组
        const standaloneGroup = document.getElementById('ag-standalone-open-in-group');
        if (standaloneGroup) standaloneGroup.remove();

        if (CONFIG.renameNativeButton) {
            if (!document.getElementById('ag-pure-css-overrides')) {
                const style = document.createElement('style');
                style.id = 'ag-pure-css-overrides';
                style.textContent = `
                    /* 1. 强制隐藏原生按钮自带的图标 (第一个包含 SVG 的 div) */
                    [data-testid^="open-editor"] > div:first-child,
                    [data-testid="install-editor"] > div:first-child {
                        display: none !important;
                    }
                    
                    /* 2. 隐藏多目录模式下的 span 文字 */
                    [data-testid^="open-editor"] > span,
                    [data-testid="install-editor"] > span {
                        display: none !important;
                    }
                    
                    /* 3. 修改原版按钮 (视觉左侧)：隐藏裸露文字、合体、调整间距 */
                    [data-testid^="open-editor"],
                    [data-testid="install-editor"] {
                        font-size: 0 !important;          /* 隐藏单目录下的裸露文字 */
                        border-top-right-radius: 0 !important;
                        border-bottom-right-radius: 0 !important;
                        border-right-width: 0 !important; /* 去掉右边框 */
                        padding-right: 6px !important;    /* 拉近内部距离 */
                    }
                    
                    /* 4. 重新注入 "Open in" 文字 */
                    [data-testid^="open-editor"]::after,
                    [data-testid="install-editor"]::after {
                        content: "Open in";
                        font-size: 13px !important;
                        visibility: visible !important;
                        order: 1; /* 确保文字排在可能存在的箭头前面 */
                    }
                    
                    /* 5. 确保多目录下的原生下拉箭头排在文字后面 */
                    [data-testid^="open-editor"] > svg,
                    [data-testid="install-editor"] > svg {
                        order: 2;
                    }
                    
                    /* 6. 自定义按钮 (视觉右侧) 完美合体 */
                    #ag-app-selector-btn {
                        border-top-left-radius: 0 !important;
                        border-bottom-left-radius: 0 !important;
                        border-left-width: 0 !important;  /* 彻底干掉中间的接缝线 */
                        border-top-right-radius: 6px !important;
                        border-bottom-right-radius: 6px !important;
                        padding-left: 6px !important;     /* 拉近距离 */
                        margin: 0 !important;
                        height: 24px !important;
                    }
                `;
                document.head.appendChild(style);
            }
        }

        let btn = document.getElementById('ag-app-selector-btn');
        if (!btn || btn.parentElement?.id === 'ag-standalone-open-in-group') {
            if (btn) btn.remove();
            btn = document.createElement('button');
            btn.id = 'ag-app-selector-btn';
            btn.className = 'flex items-center px-2 py-1.5 border border-border bg-background text-foreground shadow-sm hover:bg-secondary/80 transition-colors cursor-pointer';
            
            btn.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                showAppSelector(btn);
            };
            
            if (nativeBtn.parentElement) {
                nativeBtn.after(btn);
            }
            updateSelectorButton();
        } else {
            if (btn.previousElementSibling !== nativeBtn && nativeBtn.parentElement) {
                nativeBtn.after(btn);
            }
            syncActionTooltip(anchorResult);
        }
    } else if (anchorResult.type === 'fallback') {
        const fallbackBtn = anchorResult.element;
        // 先清理可能存在的原生依附按钮
        const oldBtn = document.getElementById('ag-app-selector-btn');
        if (oldBtn && (!oldBtn.parentElement || oldBtn.parentElement.id !== 'ag-standalone-open-in-group')) {
            oldBtn.remove();
        }

        let group = document.getElementById('ag-standalone-open-in-group');
        if (!group) {
            group = document.createElement('div');
            group.id = 'ag-standalone-open-in-group';
            group.className = 'flex items-center rounded-lg bg-transparent transition-colors mr-1 h-7 text-secondary-foreground hover:bg-secondary hover:text-foreground';
            group.style.appRegion = 'no-drag';
            
            const actionBtn = document.createElement('button');
            actionBtn.id = 'ag-app-action-btn';
            actionBtn.className = 'flex items-center pl-2 pr-1 py-1 h-full cursor-pointer text-[13px] font-medium outline-none focus:outline-none rounded-l-lg';
            
            const selectorBtn = document.createElement('button');
            selectorBtn.id = 'ag-app-selector-btn';
            selectorBtn.className = 'flex items-center pr-2 pl-1 h-full cursor-pointer outline-none focus:outline-none rounded-r-lg opacity-80 hover:opacity-100';
            selectorBtn.innerHTML = `<span class="text-[10px] opacity-60">▼</span>`;
            
            selectorBtn.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                showAppSelector(group);
            };

            group.appendChild(actionBtn);
            group.appendChild(selectorBtn);
            
            if (fallbackBtn.parentElement) {
                fallbackBtn.before(group);
            }
            updateSelectorButton();
        } else {
            if (group.nextElementSibling !== fallbackBtn && fallbackBtn.parentElement) {
                fallbackBtn.before(group);
            }
            syncActionTooltip(anchorResult);
        }
    }
}

export function initProjectOpener() {
    const checkAndInject = () => {
        const foundProject = extractActiveProjectName();
        if (foundProject) {
            currentProject = foundProject;
        }
        maintainSelectorButton();
    };

    let rafId = null;
    const scheduleCheck = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            checkAndInject();
        });
    };

    const observer = new MutationObserver(scheduleCheck);
    observer.observe(document.body, { childList: true, subtree: true });

    checkAndInject();
    setInterval(checkAndInject, 1500);
}
