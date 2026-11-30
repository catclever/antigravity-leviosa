'use strict';

module.exports = async function(query = {}) {
    const port = query.port;
    if (!port) {
        return { success: false, error: "Missing port parameter" };
    }

    const appId = "com.google.antigravity";
    const entryUrl = `http://127.0.0.1:9216/src/apps/${appId}/web/main.js`;

    const fs = require('fs');
    const logFile = '/tmp/taichi_worker.log';
    const log = (msg) => {
        fs.promises.appendFile(logFile, `[${new Date().toISOString()}] ${msg}\n`).catch(() => {});
    };

    log(`Starting injection for app ${appId} on port ${port}...`);

    try {
        // 1. Fetch CDP targets (with retry logic for slow startup)
        log(`Fetching targets from http://127.0.0.1:${port}/json/list...`);
        const injectedTargets = new Set();
        const onceMode = query.once === '1' || query.once === 'true' || query.once === true;
        const parsedMaxWait = Number(query.maxWaitMs);
        const maxWaitMs = Number.isFinite(parsedMaxWait) && parsedMaxWait > 0 ? parsedMaxWait : 15000;
        const pollStart = Date.now();
        const maxTime = pollStart + maxWaitMs;
        const wsRegistry = (globalThis.__taichiAntigravityWsMap = globalThis.__taichiAntigravityWsMap || new Map());

        const expression = `
            (function() {
                if (window.__taichi_injected_v2) return;
                window.__taichi_injected_v2 = true;
                window.__taichi_injected = true;
                window.__taichi_boot_perf = {
                    docStart: performance.now(),
                    domReady: null,
                    modImportStart: null,
                    modLoaded: null,
                    modulesInitDone: null,
                    readyStateAtStart: document.readyState
                };
                console.log("[TaiChi] Injection script active on " + window.location.href);

                const backoffs = [300, 800, 1500];
                const loadMod = (attempt = 0) => {
                    if (window.__taichi_boot_perf && window.__taichi_boot_perf.modImportStart === null) {
                        window.__taichi_boot_perf.modImportStart = performance.now();
                    }
                    import('${entryUrl}')
                        .then(() => console.log("[TaiChi] Import successful! Mod should be active."))
                        .catch(e => {
                            if (attempt < backoffs.length) {
                                console.warn("[TaiChi] Import failed (attempt " + (attempt + 1) + "), retrying in " + backoffs[attempt] + "ms:", e);
                                setTimeout(() => loadMod(attempt + 1), backoffs[attempt]);
                            } else {
                                console.error("[TaiChi] Import Error:", e);
                            }
                        });
                };

                let modStarted = false;
                const startMod = () => {
                    if (modStarted) return;
                    if (!document.body) {
                        requestAnimationFrame(startMod);
                        return;
                    }
                    modStarted = true;
                    if (window.__taichi_boot_perf) {
                        window.__taichi_boot_perf.domReady = performance.now();
                    }
                    loadMod(0);
                };

                if (document.readyState !== 'loading') {
                    startMod();
                } else {
                    document.addEventListener('DOMContentLoaded', startMod, { once: true });
                    window.addEventListener('load', startMod, { once: true });
                }
            })();
        `;

        const injectIntoTarget = (target) => {
            return new Promise((resolve) => {
                if (wsRegistry.has(target.id)) {
                    const prev = wsRegistry.get(target.id);
                    try { prev.close(); } catch (e) {}
                    wsRegistry.delete(target.id);
                }

                const ws = new WebSocket(target.webSocketDebuggerUrl);
                wsRegistry.set(target.id, ws);

                let settled = false;
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timeoutId);
                    resolve();
                };

                const timeoutId = setTimeout(() => {
                    try { ws.close(); } catch (e) {}
                    if (wsRegistry.get(target.id) === ws) {
                        wsRegistry.delete(target.id);
                    }
                    finish();
                }, 5000);

                ws.onopen = () => {
                    log(`WebSocket opened for ${target.id}. Sending Page.enable...`);
                    ws.send(JSON.stringify({ id: 1, method: "Page.enable" }));
                };

                ws.onmessage = (event) => {
                    let res;
                    try {
                        res = JSON.parse(event.data);
                    } catch (e) {
                        return;
                    }
                    if (res.id === 1) {
                        ws.send(JSON.stringify({
                            id: 2,
                            method: "Page.addScriptToEvaluateOnNewDocument",
                            params: { source: expression }
                        }));
                    } else if (res.id === 2) {
                        ws.send(JSON.stringify({
                            id: 3,
                            method: "Runtime.evaluate",
                            params: { expression: expression }
                        }));
                    } else if (res.id === 3) {
                        log(`Injection successful for target ${target.id}!`);
                        // We DO NOT close the WebSocket, so Page.addScriptToEvaluateOnNewDocument survives redirects!
                        finish();
                    }
                };

                ws.onclose = () => {
                    if (wsRegistry.get(target.id) === ws) {
                        wsRegistry.delete(target.id);
                    }
                    finish();
                };

                ws.onerror = () => {
                    if (wsRegistry.get(target.id) === ws) {
                        wsRegistry.delete(target.id);
                    }
                    finish();
                };
            });
        };

        log(`Polling for targets for ${maxWaitMs}ms (once=${onceMode})...`);
        const pendingInjections = [];
        while (Date.now() < maxTime) {
            try {
                const response = await fetch(`http://127.0.0.1:${port}/json/list`);
                const targets = await response.json();

                for (const t of targets) {
                    if (t.type === 'page' && !t.url.includes('devtools://') && !t.url.startsWith('data:')) {
                        if (!injectedTargets.has(t.id)) {
                            injectedTargets.add(t.id);
                            log(`Discovered new target: ${t.id} - ${t.url}`);
                            pendingInjections.push(injectIntoTarget(t));
                        }
                    }
                }
            } catch (e) {}

            if (onceMode && injectedTargets.size > 0) {
                await Promise.all(pendingInjections);
                break;
            }

            const pollDelay = (Date.now() - pollStart) < 3000 ? 300 : 1000;
            await new Promise(r => setTimeout(r, pollDelay));
        }

        if (pendingInjections.length > 0) {
            await Promise.all(pendingInjections);
        }

        if (injectedTargets.size === 0) {
            log(`Error: No suitable page target found for CDP injection after ${maxWaitMs}ms.`);
            return { success: false, error: "No suitable page target found for CDP injection." };
        }

        log(`Finished polling. Injected into ${injectedTargets.size} targets.`);
        return { success: true, message: `Injected into ${injectedTargets.size} targets.` };

    } catch (e) {
        log(`Exception caught: ${e.message}`);
        return { success: false, error: e.message };
    }
};
