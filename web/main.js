// main.js
import { initTopbar } from './topbar_color.js';
import { initProjectDots } from './project_dots.js';
import { initBackground } from './background.js';
import { initDoubleClickSubmit } from './double_click_submit.js';
import { initProjectOpener } from './project_opener.js';
import { initArchiveHook } from './archive_hook.js';
import { initKbTrigger } from './kb_trigger.js';
import { initSessionSwitcher } from './session_switcher.js';
import { initOpenPathInFinder } from './open_path_in_finder.js';
import { initPanelInject } from './panel_inject.js';
import { initHistoryView } from './history_view.js';
import { initCollectionPanel } from './collection_panel.js';
import { initAccountLoginInject } from './account_login_inject.js';
import { initFileEditor } from './file_editor.js';
import { initProjectPermissions } from './project_permissions.js';
import { initKittyCompanion } from './kitty_companion.js';
import { initModelSearch } from './model_search.js';
import { initSidebarProjectFilter } from './sidebar_project_filter.js';

console.log('🚀 [Antigravity Mod] 正在加载模块化组件...');

if (window === window.top) {
    (() => {
        if (window.__taichi_main_initialized) return;
        window.__taichi_main_initialized = true;
        if (window.__taichi_boot_perf) window.__taichi_boot_perf.modLoaded = performance.now();

        // 依次激活各大功能模块
        initBackground();
        initTopbar();
        initProjectDots();
        initDoubleClickSubmit();
        initProjectOpener();
        initArchiveHook();
        initKbTrigger();
        initSessionSwitcher();
        initOpenPathInFinder();
        
        // 新增面板注入
        initPanelInject();
        
        // 新增 Conversation History ⚡ 复刻中心视图
        initHistoryView();

        // 新增独立对话收藏夹面板与 Pin 菜单联动
        initCollectionPanel();

        // 新增欢迎/登录界面多账号管理与切换注入
        initAccountLoginInject();

        // 新增文件预览面板本地文件双击原地编辑 (Cmd+S / Esc)
        initFileEditor();

        // 新增项目级权限恢复与并发隔离守护引擎
        initProjectPermissions();

        // 新增 KitiGravity 伴生终端前端联动 (划词悬浮发送 & 代码块快捷上膛/执行)
        initKittyCompanion();

        // 新增模型选择器极速搜索与思考深度一键直达浮层 (Cmd+Shift+M)
        initModelSearch();

        // 新增侧边栏 Conversations 项目筛选器与无空隙筛选列表
        initSidebarProjectFilter();

        if (window.__taichi_boot_perf) window.__taichi_boot_perf.modulesInitDone = performance.now();

        console.log('✅ [Antigravity Mod] 所有模块加载完毕！');
    })();
} else {
    console.log('⏭️ [Antigravity Mod] 检测到处于 iframe 中，跳过执行。');
}
