/**
 * Antigravity Model Search Preferences Persistence Worker API
 * Path: worker/model_search_prefs_api.js
 * Task ID: model_search_disk_persistence_101
 *
 * Persists model selector starred (pinned) and recent (MRU) preferences atomically
 * on disk (~/.gemini/antigravity/model_search_prefs.json) so preferences survive
 * Language Server dynamic port changes across Antigravity restarts.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_PINNED = 8;
const MAX_RECENT = 6;

function resolvePrefsPath() {
    return (
        process.env.LEVIOSA_TEST_MODEL_SEARCH_PREFS_PATH ||
        path.join(os.homedir(), '.gemini/antigravity/model_search_prefs.json')
    );
}

function normalizePrefs(raw) {
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const dedupeCap = (arr, limit) => {
        if (!Array.isArray(arr)) return [];
        const seen = new Set();
        const out = [];
        for (const item of arr) {
            if (typeof item !== 'string') continue;
            const trimmed = item.trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            out.push(trimmed);
            if (out.length >= limit) break;
        }
        return out;
    };

    return {
        pinned: dedupeCap(obj.pinned, MAX_PINNED),
        recent: dedupeCap(obj.recent, MAX_RECENT),
    };
}

function readJsonSafe(filePath, fallback = null) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const raw = fs.readFileSync(filePath, 'utf-8');
        return JSON.parse(raw);
    } catch (_err) {
        return fallback;
    }
}

function writeJsonAtomic(filePath, data) {
    const parentDir = path.dirname(filePath);
    if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
    }
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, filePath);
}

function decodePayloadB64(b64Str) {
    if (typeof b64Str !== 'string' || !b64Str.trim()) return null;
    const raw = b64Str.trim();
    const candidates = [raw];
    if (raw.includes('%')) {
        try {
            const decodedUri = decodeURIComponent(raw);
            if (decodedUri && decodedUri !== raw) candidates.push(decodedUri);
        } catch (_err) {
            // Ignore malformed URI percent-encoding
        }
    }

    for (const cand of candidates) {
        try {
            let normalized = cand.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
            const padMod = normalized.length % 4;
            if (padMod === 1) continue;
            if (padMod === 2) normalized += '==';
            else if (padMod === 3) normalized += '=';
            if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) continue;
            const jsonStr = Buffer.from(normalized, 'base64').toString('utf-8');
            return JSON.parse(jsonStr);
        } catch (_err) {
            // Try next candidate or fall through to null
        }
    }
    return null;
}

async function handleModelSearchPrefs(query = {}) {
    try {
        const rawAction = query && typeof query === 'object' ? query.action : '';
        const action = String(rawAction === undefined || rawAction === null ? '' : rawAction).trim() || 'get';
        const prefsPath = resolvePrefsPath();

        if (action === 'get') {
            const data = readJsonSafe(prefsPath, null);
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                return {
                    success: true,
                    exists: false,
                    prefs: { pinned: [], recent: [] },
                    updatedAt: null,
                };
            }
            return {
                success: true,
                exists: true,
                prefs: normalizePrefs(data),
                updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
            };
        }

        if (action === 'save') {
            const decoded = decodePayloadB64(query && query.payload_b64);
            if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
                return {
                    success: false,
                    error: 'Missing or invalid payload_b64',
                };
            }
            const normalized = normalizePrefs(decoded);
            const record = {
                version: 1,
                updatedAt: new Date().toISOString(),
                pinned: normalized.pinned,
                recent: normalized.recent,
            };
            writeJsonAtomic(prefsPath, record);
            return {
                success: true,
                prefs: normalized,
            };
        }

        return {
            success: false,
            error: `Unsupported action: ${action}`,
        };
    } catch (err) {
        return {
            success: false,
            error: err && err.message ? err.message : String(err),
        };
    }
}

module.exports = handleModelSearchPrefs;
module.exports.normalizePrefs = normalizePrefs;
module.exports.decodePayloadB64 = decodePayloadB64;
module.exports.resolvePrefsPath = resolvePrefsPath;
