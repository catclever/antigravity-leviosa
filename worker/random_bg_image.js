'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const WALLPAPER_CACHE_TTL_MS = 60 * 1000;

module.exports = async function(query = {}) {
    const dirsParam = query.dirs ? decodeURIComponent(query.dirs) : '[]';
    let dirs = [];
    try {
        dirs = JSON.parse(dirsParam);
    } catch (e) {
        return { success: false, error: 'Invalid dirs parameter' };
    }

    if (!Array.isArray(dirs) || dirs.length === 0) {
        return { success: false, error: 'No directories specified' };
    }

    const logFile = '/tmp/ag_random_bg.log';
    const log = (msg) => {
        fs.promises.appendFile(logFile, `[${new Date().toISOString()}] ${msg}\n`).catch(() => {});
    };

    try {
        const validExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
        const cacheKey = JSON.stringify(dirs);
        if (!(globalThis.__leviosaWallpaperListCache instanceof Map)) {
            globalThis.__leviosaWallpaperListCache = new Map();
        }
        const listCache = globalThis.__leviosaWallpaperListCache;
        const cachedEntry = listCache.get(cacheKey);
        const now = Date.now();

        let allImages = null;
        if (cachedEntry && (now - cachedEntry.ts) < WALLPAPER_CACHE_TTL_MS) {
            allImages = cachedEntry.images;
        } else {
            const homedir = os.homedir();
            const perDirResults = await Promise.all(dirs.map(async (dir) => {
                const resolvedDir = dir.startsWith('~') ? path.join(homedir, dir.slice(1)) : dir;
                try {
                    const st = await fs.promises.stat(resolvedDir);
                    if (!st.isDirectory()) {
                        log(`Directory not found or invalid: ${resolvedDir}`);
                        return [];
                    }
                    const files = await fs.promises.readdir(resolvedDir);
                    const imgs = [];
                    for (const file of files) {
                        const ext = path.extname(file).toLowerCase();
                        if (validExtensions.has(ext)) {
                            imgs.push(path.join(resolvedDir, file));
                        }
                    }
                    return imgs;
                } catch (e) {
                    log(`Directory not found or invalid: ${resolvedDir}`);
                    return [];
                }
            }));

            allImages = perDirResults.flat();
            listCache.set(cacheKey, { ts: now, images: allImages });
        }

        if (allImages.length === 0) {
            return { success: false, error: 'No images found in specified directories' };
        }

        // Pick a random image
        const randomImage = allImages[Math.floor(Math.random() * allImages.length)];
        log(`Selected random image: ${randomImage}`);

        const webDir = path.join(__dirname, '../web');
        const extWithDot = path.extname(randomImage).toLowerCase();
        const cacheFilename = 'bg_cache' + extWithDot;
        const targetPath = path.join(webDir, cacheFilename);

        const lastCopy = globalThis.__leviosaLastBgCopy;
        let skipCopy = false;
        if (lastCopy && lastCopy.source === randomImage && lastCopy.targetPath === targetPath) {
            try {
                await fs.promises.stat(targetPath);
                skipCopy = true;
            } catch (e) {
                skipCopy = false;
            }
        }

        if (!skipCopy) {
            const tmpPath = path.join(webDir, `bg_cache.tmp.${process.pid}.${Date.now()}${extWithDot}`);
            await fs.promises.copyFile(randomImage, tmpPath);
            await fs.promises.rename(tmpPath, targetPath);
            globalThis.__leviosaLastBgCopy = { source: randomImage, targetPath };

            try {
                const webFiles = await fs.promises.readdir(webDir);
                const unlinkPromises = [];
                for (const f of webFiles) {
                    if (f.startsWith('bg_cache.') && f !== cacheFilename && !f.startsWith('bg_cache.tmp.')) {
                        unlinkPromises.push(fs.promises.unlink(path.join(webDir, f)).catch(() => {}));
                    }
                }
                if (unlinkPromises.length > 0) {
                    await Promise.all(unlinkPromises);
                }
            } catch (e) {}
        }

        const imageUrl = `http://127.0.0.1:9216/src/apps/com.google.antigravity/web/${cacheFilename}?t=${Date.now()}`;

        return { success: true, image: imageUrl, source: randomImage };
    } catch (e) {
        log(`Error: ${e.message}`);
        return { success: false, error: e.message };
    }
};
