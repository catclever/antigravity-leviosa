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

const NON_PROJECT_LABELS = new Set([
    'new chat',
    '新对话',
    'new conversation',
    'untitled',
    'antigravity',
    'general',
    'outside of project',
    'outside-of-project',
    'select project',
    'select workspace',
    'new workspace',
    'no project',
    'no workspace',
    'none',
    'unassigned',
    '无项目'
]);
const LOADING_PROJECT_LABELS = new Set(['loading...']);

export function classifyProjectLabel(rawLabel) {
    const trimmed = typeof rawLabel === 'string' ? rawLabel.trim() : '';
    if (!trimmed) {
        return { status: 'empty', project: null };
    }
    const lower = trimmed.toLowerCase();
    if (LOADING_PROJECT_LABELS.has(lower)) {
        return { status: 'loading', project: null };
    }
    const isModelName =
        /^gemini\s+\d+\.\d+/.test(lower) ||
        lower.includes('pro (') ||
        lower.includes('flash (') ||
        lower === 'gemini advanced' ||
        lower === 'gemini';
    if (NON_PROJECT_LABELS.has(lower) || isModelName) {
        return { status: 'none', project: null };
    }
    return { status: 'project', project: trimmed };
}

export function extractTriggerRawLabel(trigger) {
    if (!trigger) return null;
    const ariaLabel = typeof trigger.getAttribute === 'function' ? (trigger.getAttribute('aria-label') || '') : '';
    const match = ariaLabel.match(/current:\s*(.+)$/);
    if (match && match[1]) {
        return match[1].trim();
    }
    const span = typeof trigger.querySelector === 'function' ? trigger.querySelector('span.truncate') : null;
    if (span && span.textContent && span.textContent.trim()) {
        return span.textContent.trim();
    }
    return null;
}

/**
 * Extract project resolution details from a titlebar element (or full document with searchRoot narrowing).
 */
export function extractProjectStateFromContainer(containerEl, { narrowToTopbarAnchor = false } = {}) {
    if (!containerEl || typeof containerEl.querySelector !== 'function') {
        return { status: 'empty', project: null, sawExplicitNone: false, sawConversationBreadcrumb: false };
    }

    let sawExplicitNone = false;
    let sawLoading = false;

    const recordCandidate = (rawText) => {
        const cls = classifyProjectLabel(rawText);
        if (cls.status === 'project') return cls;
        if (cls.status === 'none') sawExplicitNone = true;
        if (cls.status === 'loading') sawLoading = true;
        return null;
    };

    // 1. Explicit Project breadcrumb segment
    const projectBreadcrumb = containerEl.querySelector('[data-testid="breadcrumb-segment"][aria-label^="Project:"]');
    if (projectBreadcrumb) {
        const truncateEl = projectBreadcrumb.querySelector('.truncate');
        const text = (truncateEl && truncateEl.textContent ? truncateEl.textContent : '').trim();
        const label = (projectBreadcrumb.getAttribute('aria-label') || '').replace(/^Project:\s*/i, '').trim();
        const hit = recordCandidate(text || label);
        if (hit) {
            return { status: 'project', project: hit.project, sawExplicitNone: false, sawConversationBreadcrumb: false };
        }
    }

    // 2. Any non-conversation breadcrumb segment
    const breadcrumbSegments = Array.from(containerEl.querySelectorAll('[data-testid="breadcrumb-segment"]') || []);
    let sawConversationBreadcrumb = false;
    for (const segment of breadcrumbSegments) {
        const ariaLabel = segment.getAttribute('aria-label') || '';
        if (/^conversation:/i.test(ariaLabel)) {
            sawConversationBreadcrumb = true;
            continue;
        }
        const truncateEl = segment.querySelector('.truncate');
        const text = (truncateEl && truncateEl.textContent ? truncateEl.textContent : segment.textContent || '').trim();
        const hit = recordCandidate(text);
        if (hit) {
            return { status: 'project', project: hit.project, sawExplicitNone: false, sawConversationBreadcrumb };
        }
    }

    // 3. Inline project-selector-trigger inside container
    const inlineTrigger = containerEl.querySelector('[data-testid="project-selector-trigger"]');
    if (inlineTrigger) {
        const hit = recordCandidate(extractTriggerRawLabel(inlineTrigger));
        if (hit) {
            return { status: 'project', project: hit.project, sawExplicitNone: false, sawConversationBreadcrumb };
        }
    }

    // 4. Legacy topbar span extraction (narrowed to topbar anchor when inspecting full document)
    let searchRoot = containerEl;
    if (narrowToTopbarAnchor) {
        searchRoot = null;
        const topbarAnchor = containerEl.querySelector('[data-testid="titlebar-more-actions"], [data-testid^="open-editor"], [data-testid="install-editor"]');
        if (topbarAnchor) {
            searchRoot = (typeof topbarAnchor.closest === 'function' ? topbarAnchor.closest('.justify-between') : null) || topbarAnchor.parentElement;
        }
    }

    if (searchRoot && typeof searchRoot.querySelectorAll === 'function') {
        const spans = Array.from(searchRoot.querySelectorAll('span.truncate.inline-block') || []);

        // 4a. Legacy multi-dir mode: span whose wrapper is followed by '/'
        for (let i = 0; i < spans.length; i++) {
            const span = spans[i];
            const parent = span.parentElement;
            if (parent) {
                const nextSibling = parent.nextElementSibling;
                if (nextSibling && nextSibling.textContent && nextSibling.textContent.trim() === '/') {
                    const hit = recordCandidate(span.textContent ? span.textContent.trim() : '');
                    if (hit) {
                        return { status: 'project', project: hit.project, sawExplicitNone: false, sawConversationBreadcrumb };
                    }
                }
            }
        }

        // 4b. Legacy single-dir fallback: last visible truncate span not inside Conversation breadcrumb
        for (let i = spans.length - 1; i >= 0; i--) {
            const span = spans[i];
            if (typeof span.closest === 'function' && span.closest('[data-testid="breadcrumb-segment"][aria-label^="Conversation:"]')) {
                continue;
            }
            const text = span.textContent ? span.textContent.trim() : '';
            if (text && text !== '/') {
                const hit = recordCandidate(text);
                if (hit) {
                    return { status: 'project', project: hit.project, sawExplicitNone: false, sawConversationBreadcrumb };
                }
                break;
            }
        }
    }

    if (sawLoading) {
        return { status: 'loading', project: null, sawExplicitNone, sawConversationBreadcrumb };
    }
    if (sawExplicitNone) {
        return { status: 'none', project: null, sawExplicitNone: true, sawConversationBreadcrumb };
    }
    return { status: 'empty', project: null, sawExplicitNone: false, sawConversationBreadcrumb };
}

/*
 * [Bug Fix Document]
 * 1. Problem: First time entering "New Chat" page (no breadcrumbs), the topbar background color disappears to transparent.
 * 2. Root Cause: React SPA routes lazily mount DOM. If topbar isn't fully rendered, topbarAnchor is missing. The old logic defaulted searchRoot to `document`, accidentally searching the entire page body and wrongly extracting random body texts (like prompt suggestions) as the active project name.
 * 3. Method: Initialized searchRoot to `null` and explicitly return `null` if topbar isn't found. This prevents document-wide pollution and safely triggers the fallback to the previous valid `currentProject`, preserving the topbar color during SPA transitions.
 * 4. Projectless Conversation Fix: Conversations without a project ("Outside of project", unattached `/c/<uuid>` with only a `Conversation:` breadcrumb) returned `null`, causing topbar_color to fall back to the previous conversation's `currentProject` and project_opener to inject "Open in". Added `resolveActiveProjectState()` to distinguish explicit `'none'` (no-project conversation / non-project trigger) from transient `'unknown'`, clearing both topbar color and "Open in" UI when `'none'`.
 */
export function resolveActiveProjectState(doc = typeof document !== 'undefined' ? document : null, loc = typeof window !== 'undefined' ? window.location : null) {
    if (!doc || typeof doc.querySelector !== 'function') {
        return { status: 'unknown', project: null };
    }

    let sawExplicitNone = false;
    let sawLoading = false;

    // 0. Check New-Chat project selector trigger(s) first (preferred live control)
    const triggers = Array.from(doc.querySelectorAll('[data-testid="project-selector-trigger"]') || []);
    for (const trigger of triggers) {
        const cls = classifyProjectLabel(extractTriggerRawLabel(trigger));
        if (cls.status === 'project') {
            return { status: 'project', project: cls.project };
        }
        if (cls.status === 'loading') {
            sawLoading = true;
        } else if (cls.status === 'none') {
            sawExplicitNone = true;
        }
    }

    // 1 & 2. Check breadcrumbs and topbar-anchored spans
    const domState = extractProjectStateFromContainer(doc, { narrowToTopbarAnchor: true });
    if (domState.status === 'project' && domState.project) {
        return { status: 'project', project: domState.project };
    }
    if (domState.status === 'loading') {
        sawLoading = true;
    }
    if (domState.sawExplicitNone) {
        sawExplicitNone = true;
    }

    if (sawLoading) {
        return { status: 'unknown', project: null };
    }
    if (sawExplicitNone) {
        return { status: 'none', project: null };
    }

    // 3. Check explicit non-project URL query (?project=outside-of-project)
    try {
        const search = loc && typeof loc.search === 'string' ? loc.search : '';
        if (search) {
            const urlProj = new URLSearchParams(search).get('project');
            if (urlProj && urlProj.trim().toLowerCase() === 'outside-of-project') {
                return { status: 'none', project: null };
            }
        }
    } catch (e) {}

    // 4. Mounted conversation without a Project breadcrumb and without native editor open buttons -> explicitly no project
    const hasNativeEditorBtn = Boolean(doc.querySelector('[data-testid^="open-editor"], [data-testid="install-editor"]'));
    if (!hasNativeEditorBtn) {
        if (domState.sawConversationBreadcrumb) {
            return { status: 'none', project: null };
        }
        const pathname = loc && typeof loc.pathname === 'string' ? loc.pathname : '';
        const isConvoRoute = /^\/c\/[a-f0-9-]+/i.test(pathname);
        const hasMoreActions = Boolean(doc.querySelector('[data-testid="titlebar-more-actions"]'));
        if (isConvoRoute && hasMoreActions) {
            return { status: 'none', project: null };
        }
    }

    return { status: 'unknown', project: null };
}

export function extractActiveProjectName() {
    return resolveActiveProjectState().project;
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

function isFallbackAnchorOwnedByProjectlessTitlebar(fb) {
    if (!fb || typeof fb.closest !== 'function') return false;
    const titlebar = fb.closest('div[class*="@container/titlebar"], div.select-none.justify-between');
    if (!titlebar) return false;
    const state = extractProjectStateFromContainer(titlebar, { narrowToTopbarAnchor: false });
    if (state.status === 'project') return false;
    if (state.status === 'none' || state.sawConversationBreadcrumb) return true;
    return false;
}

function captureNativeIdeAnchor() {
    const btns = Array.from(document.querySelectorAll('[data-testid^="open-editor"], [data-testid="install-editor"]'));
    for (let i = btns.length - 1; i >= 0; i--) {
        const btn = btns[i];
        if (btn.getBoundingClientRect().width > 0) return { type: 'native', element: btn };
    }
    const fallbacks = Array.from(document.querySelectorAll('[data-testid="titlebar-more-actions"]'));
    for (const fallback of fallbacks) {
        if (fallback.getBoundingClientRect().width > 0 && !isFallbackAnchorOwnedByProjectlessTitlebar(fallback)) {
            return { type: 'fallback', element: fallback };
        }
    }
    return null;
}

function removeInjectedOpenInUI() {
    const standaloneGroup = document.getElementById('ag-standalone-open-in-group');
    if (standaloneGroup) standaloneGroup.remove();

    const selectorBtn = document.getElementById('ag-app-selector-btn');
    if (selectorBtn) selectorBtn.remove();

    const pureCssOverrides = document.getElementById('ag-pure-css-overrides');
    if (pureCssOverrides) pureCssOverrides.remove();

    if (appSelectorMenu && appSelectorMenu.style.display !== 'none') {
        appSelectorMenu.style.display = 'none';
    }
    if (subProjSelectorMenu && subProjSelectorMenu.style.display !== 'none') {
        subProjSelectorMenu.style.display = 'none';
    }
}

export function maintainSelectorButton(projectState = resolveActiveProjectState()) {
    if (projectState && projectState.status === 'none') {
        removeInjectedOpenInUI();
        return;
    }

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
    if (!anchorResult) {
        if (!projectState || projectState.status !== 'project') {
            removeInjectedOpenInUI();
        }
        return;
    }

    if (anchorResult.type === 'fallback' && (!projectState || projectState.status !== 'project')) {
        removeInjectedOpenInUI();
        return;
    }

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
        const projectState = resolveActiveProjectState();
        if (projectState.status === 'project' && projectState.project) {
            currentProject = projectState.project;
        } else if (projectState.status === 'none') {
            currentProject = "";
        }
        maintainSelectorButton(projectState);
    };

    /*
     * [Bug Fix Document - Task idle_raf_polling_throttle_127]
     * 1. Problem: project_opener ran an unconditional 1500ms setInterval even when unfocused or
     *    occluded (Electron disables CalculateNativeWinOcclusion on macOS), and its body
     *    MutationObserver scheduled rAF checks on every text/self-injected mutation.
     * 2. Method: Added fast-skip filtering in the persistent MutationObserver (ignoring non-Element
     *    nodes and #leviosa-* / #ag-project-opener-* self-injected elements, plus self-added opener
     *    button nodes), replaced the 1500ms interval with a focus/visibility-aware 5000ms safety
     *    timer that pauses completely when unfocused/hidden, and added popstate/focus/visibilitychange
     *    listeners for immediate re-sync.
     * 3. Caveat: Never disconnect the MutationObserver so React SPA container recreation always
     *    re-injects the opener button immediately.
     */
    const isSelfStrictNode = (node) => {
        if (!node || node.nodeType !== 1) return false;
        const id = typeof node.id === 'string' ? node.id : '';
        if (id.startsWith('leviosa-') || id.startsWith('ag-project-opener-')) return true;
        if (typeof node.closest === 'function' && node.closest('[id^="leviosa-"], [id^="ag-project-opener-"]')) {
            return true;
        }
        return false;
    };

    const isSelfOpenerControl = (node) => {
        if (!node || node.nodeType !== 1) return false;
        const id = typeof node.id === 'string' ? node.id : '';
        if (id === 'ag-app-selector-btn' || id === 'ag-standalone-open-in-group' || id === 'ag-app-action-btn') {
            return true;
        }
        if (typeof node.closest === 'function' && node.closest('#ag-standalone-open-in-group')) {
            return true;
        }
        return false;
    };

    const hasRelevantHostMutation = (records) => {
        if (!Array.isArray(records) || records.length === 0) return false;
        for (const m of records) {
            if (m.target && (isSelfStrictNode(m.target) || isSelfOpenerControl(m.target))) continue;
            const added = m.addedNodes;
            if (added) {
                for (let i = 0; i < added.length; i++) {
                    const n = added[i];
                    if (n && n.nodeType === 1 && !isSelfStrictNode(n) && !isSelfOpenerControl(n)) {
                        return true;
                    }
                }
            }
            const removed = m.removedNodes;
            if (removed) {
                for (let i = 0; i < removed.length; i++) {
                    const n = removed[i];
                    if (n && n.nodeType === 1 && !isSelfStrictNode(n)) {
                        return true;
                    }
                }
            }
        }
        return false;
    };

    let rafId = null;
    const scheduleCheck = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            checkAndInject();
        });
    };

    const observer = new MutationObserver((records) => {
        if (!hasRelevantHostMutation(records)) return;
        scheduleCheck();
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
        safetyIntervalId = setInterval(() => {
            if (!isWindowActive()) {
                pauseSafetyTimer();
                return;
            }
            checkAndInject();
        }, 5000);
    };
    const syncActivityState = (triggerImmediateCheck = false) => {
        if (isWindowActive()) {
            startSafetyTimer();
            if (triggerImmediateCheck) {
                scheduleCheck();
            }
        } else {
            pauseSafetyTimer();
        }
    };

    window.addEventListener('focus', () => syncActivityState(true));
    window.addEventListener('blur', () => pauseSafetyTimer());
    document.addEventListener('visibilitychange', () => syncActivityState(true));
    window.addEventListener('popstate', () => scheduleCheck());

    checkAndInject();
    syncActivityState(false);
}
