// model_search.js
// Flattened Model Search & Effort-Pill Popover (Scheme A — Mixed Recent + Two Collapsible Groups + Native Quota Window)
// Reads live state and invokes official callbacks directly from the React Fiber
// of [data-testid="model-selector-trigger"], mounting fixed singleton overlays
// on document.body with placement-aware bottom-anchored search and strict CSS isolation.

const TRIGGER_SELECTOR = '[data-testid="model-selector-trigger"]';
const OVERLAY_ID = 'leviosa-model-search-overlay';
const QUOTA_OVERLAY_ID = 'leviosa-model-quota-overlay';
const STYLE_ID = 'leviosa-model-search-style';
const PREFS_STORAGE_KEY = 'leviosa_model_search_prefs_v1';
const MAX_PINNED = 8;
const MAX_RECENT = 6;
const MAX_RECENT_ROWS = 4;
const QUOTA_CACHE_TTL_MS = 30000;
const QUOTA_RING_RADIUS = 13;
const QUOTA_RING_CIRCUMFERENCE = 2 * Math.PI * QUOTA_RING_RADIUS;
const SVG_NS = 'http://www.w3.org/2000/svg';

export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];

export const EFFORT_META = {
    low: {
        key: 'low',
        short: 'L',
        display: 'Low',
        order: 0,
        aliases: ['l', 'lo', 'low', '低'],
    },
    medium: {
        key: 'medium',
        short: 'M',
        display: 'Medium',
        order: 1,
        aliases: ['m', 'med', 'medium', 'mid', '中'],
    },
    high: {
        key: 'high',
        short: 'H',
        display: 'High',
        order: 2,
        aliases: ['h', 'hi', 'high', '高'],
    },
    xhigh: {
        key: 'xhigh',
        short: 'XH',
        display: 'Extra High',
        order: 3,
        aliases: ['xh', 'xhigh', 'extra', 'extrahigh', 'extra-high', '超高', '极高'],
    },
};

const EFFORT_ALIAS_TO_KEY = new Map();
for (const key of EFFORT_ORDER) {
    const meta = EFFORT_META[key];
    for (const alias of meta.aliases) {
        EFFORT_ALIAS_TO_KEY.set(alias, key);
    }
}

const ORCH_ALIASES = new Set(['o', 'orch', 'orchestrator', '编排']);

const GEMINI_CODENAME_INITIALS = {
    n: 'neon',
    c: 'carbon',
    a: 'argon',
    h: 'hydrogen',
    f: 'flash',
};

const COMPACT_EFFORT_SUFFIX_MAP = {
    xh: 'xhigh',
    x: 'xhigh',
    h: 'high',
    m: 'medium',
    l: 'low',
};

const COMPACT_FAMILY_PREFIX_MAP = {
    op: 'opus',
    opus: 'opus',
    son: 'sonnet',
    sonnet: 'sonnet',
};

// ============================================================================
// Pure Data, Parsing, Partitioning, Search, Quota & Preference Helpers (Node.js Testable)
// ============================================================================

export function normalizeEffortKey(raw) {
    if (raw == null) return null;
    const cleaned = String(raw)
        .trim()
        .toLowerCase()
        .replace(/^thinking[\s_-]*/, '')
        .replace(/^[\s_-]+/, '');
    if (!cleaned) return null;
    if (EFFORT_ALIAS_TO_KEY.has(cleaned)) {
        return EFFORT_ALIAS_TO_KEY.get(cleaned);
    }
    const compact = cleaned.replace(/[\s_-]+/g, '');
    if (compact === 'extrahigh' || compact === 'xhigh' || compact === 'xh') return 'xhigh';
    if (compact === 'high') return 'high';
    if (compact === 'medium' || compact === 'med') return 'medium';
    if (compact === 'low') return 'low';
    return null;
}

export function parseEffortFromLabel(label, modelId = '') {
    const trimmed = String(label || '').trim();
    if (!trimmed) {
        return { baseName: '', effortKey: null, effortDisplay: '' };
    }

    // 1. Parenthesized effort at the end: e.g. "Gemini 4 Neon (Extra High)", "GPT-OSS 120B (Medium)"
    const parenMatch = trimmed.match(/^(.*?)\s*\(\s*(extra[\s-]?high|xhigh|xh|high|medium|med|low)\s*\)\s*$/i);
    if (parenMatch) {
        const effortKey = normalizeEffortKey(parenMatch[2]);
        if (effortKey) {
            return {
                baseName: parenMatch[1].trim() || trimmed,
                effortKey,
                effortDisplay: EFFORT_META[effortKey].display,
            };
        }
    }

    // 1b. Compound parenthesized effort: e.g. "Claude Opus 4.6 (Thinking, Extra High)"
    const parenCompoundMatch = trimmed.match(
        /^(.*?)\s*\(([^()]*?)[,·\-:|/]\s*(extra[\s-]?high|xhigh|xh|high|medium|med|low)\s*\)\s*$/i
    );
    if (parenCompoundMatch) {
        const effortKey = normalizeEffortKey(parenCompoundMatch[3]);
        if (effortKey) {
            const prefix = parenCompoundMatch[1].trim();
            const inner = parenCompoundMatch[2].trim();
            return {
                baseName: inner ? `${prefix} (${inner})`.trim() : prefix,
                effortKey,
                effortDisplay: EFFORT_META[effortKey].display,
            };
        }
    }

    // 2. Separator-delimited effort at the end: e.g. "Gemini 4 Neon Extra High", "Claude Opus 5.5 - High"
    const tailMatch = trimmed.match(/^(.*?)(?:[\s\-·•:|/]+)(extra[\s-]?high|xhigh|high|medium|low)\s*$/i);
    if (tailMatch && tailMatch[1].trim()) {
        const effortKey = normalizeEffortKey(tailMatch[2]);
        if (effortKey) {
            return {
                baseName: tailMatch[1].trim(),
                effortKey,
                effortDisplay: EFFORT_META[effortKey].display,
            };
        }
    }

    // 3. Fallback to modelId suffix: e.g. "gemini-4-neon-xhigh", "claude_opus_high"
    const idStr = String(modelId || '').trim();
    if (idStr) {
        const idMatch = idStr.match(/(?:^|[-_])(extra[-_]?high|xhigh|high|medium|low)$/i);
        if (idMatch) {
            const effortKey = normalizeEffortKey(idMatch[1]);
            if (effortKey) {
                return {
                    baseName: trimmed,
                    effortKey,
                    effortDisplay: EFFORT_META[effortKey].display,
                };
            }
        }
    }

    return { baseName: trimmed, effortKey: null, effortDisplay: '' };
}

export function isOrchestratorOption(option) {
    if (!option || typeof option !== 'object') return false;
    const modelId = String(option.modelId || '');
    const label = String(option.label || '');
    return /orchestrator/i.test(modelId) || /^orchestrator/i.test(label);
}

export function getEntryKey(kind, option) {
    const rawId = option?.modelId != null && String(option.modelId).trim() !== ''
        ? String(option.modelId).trim()
        : (option?.value != null ? String(option.value).trim() : String(option?.label || '').trim());
    return kind === 'orch' ? `orch:${rawId}` : `model:${rawId}`;
}

// ============================================================================
// Pure Quota Formatting & Normalization Helpers
// ============================================================================

export function getQuotaRingMetrics(remainingFraction) {
    const num = Number(remainingFraction);
    const fraction = Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0;
    const pct = Math.round(fraction * 100);
    let color = '#22c55e'; // green-500 (>= 0.25)
    if (fraction < 0.1) {
        color = '#ef4444'; // red-500 (< 0.1)
    } else if (fraction < 0.25) {
        color = '#eab308'; // yellow-500 (< 0.25)
    }
    const dashArray = QUOTA_RING_CIRCUMFERENCE;
    const dashOffset = QUOTA_RING_CIRCUMFERENCE * (1 - fraction);
    return {
        fraction,
        pct,
        color,
        dashArray,
        dashOffset,
    };
}

function parseTimestampMs(resetTime) {
    if (resetTime == null) return null;
    if (resetTime instanceof Date) {
        const ms = resetTime.getTime();
        return Number.isFinite(ms) ? ms : null;
    }
    if (typeof resetTime === 'bigint') {
        const n = Number(resetTime);
        if (!Number.isFinite(n)) return null;
        return n < 1e12 ? n * 1000 : n;
    }
    if (typeof resetTime === 'number') {
        if (!Number.isFinite(resetTime)) return null;
        return resetTime < 1e12 ? resetTime * 1000 : resetTime;
    }
    if (typeof resetTime === 'string') {
        const trimmed = resetTime.trim();
        if (!trimmed) return null;
        if (/^\d+$/.test(trimmed)) {
            const n = Number(trimmed);
            if (!Number.isFinite(n)) return null;
            return n < 1e12 ? n * 1000 : n;
        }
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
    }
    if (typeof resetTime === 'object' && resetTime.seconds != null) {
        const sec = Number(resetTime.seconds);
        if (!Number.isFinite(sec)) return null;
        const nanos = resetTime.nanos != null ? Number(resetTime.nanos) : 0;
        const extraMs = Number.isFinite(nanos) ? Math.floor(nanos / 1e6) : 0;
        return sec * 1000 + extraMs;
    }
    return null;
}

export function formatResetCountdown(resetTime, nowMs = Date.now()) {
    const targetMs = parseTimestampMs(resetTime);
    if (targetMs == null || !Number.isFinite(nowMs)) return '';
    const diffMs = targetMs - nowMs;
    if (!Number.isFinite(diffMs)) return '';
    if (diffMs < 60000) return 'Resets in <1m';

    const totalMinutes = Math.floor(diffMs / 60000);
    const days = Math.floor(totalMinutes / (60 * 24));
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
    const minutes = totalMinutes % 60;

    if (days > 0) {
        return hours > 0 ? `Resets in ${days}d ${hours}h` : `Resets in ${days}d`;
    }
    if (hours > 0) {
        return minutes > 0 ? `Resets in ${hours}h ${minutes}m` : `Resets in ${hours}h`;
    }
    return `Resets in ${minutes}m`;
}

export function formatCompactBucketLabel(bucket) {
    if (!bucket || typeof bucket !== 'object') return 'Limit';
    const win = String(bucket.window || '').trim().toLowerCase();
    const idAndName = `${bucket.bucketId || ''} ${bucket.displayName || ''}`;
    if (win === 'weekly' || /weekly/i.test(idAndName)) {
        return 'Weekly limit';
    }
    if (win === '5h' || /\b5\s*h\b|five[\s-]*hour/i.test(idAndName)) {
        return '5h limit';
    }
    const cleaned = String(bucket.displayName || bucket.window || 'Limit')
        .trim()
        .replace(/\s+remaining$/i, '')
        .trim();
    return cleaned || 'Limit';
}

function parseShortDurationFromDescription(rawDesc) {
    const text = String(rawDesc || '').trim();
    if (!text) return '';
    // Match short or prose duration phrases: "Resets in 4d 16h", "refresh in 4 days, 17 hours", "in 3 hours, 37 minutes", "in 45 minutes"
    const dayMatch = text.match(/\bin\s+(\d+)\s*d(?:ays?)?(?:[\s,]+(\d+)\s*h(?:ours?)?)?/i);
    if (dayMatch) {
        const d = Number(dayMatch[1]);
        const h = dayMatch[2] != null ? Number(dayMatch[2]) : 0;
        if (Number.isFinite(d) && d > 0) {
            return Number.isFinite(h) && h > 0 ? `Resets in ${d}d ${h}h` : `Resets in ${d}d`;
        }
    }
    const hourMatch = text.match(/\bin\s+(\d+)\s*h(?:ours?)?(?:[\s,]+(\d+)\s*m(?:in(?:utes?)?)?)?/i);
    if (hourMatch) {
        const h = Number(hourMatch[1]);
        const m = hourMatch[2] != null ? Number(hourMatch[2]) : 0;
        if (Number.isFinite(h) && h > 0) {
            return Number.isFinite(m) && m > 0 ? `Resets in ${h}h ${m}m` : `Resets in ${h}h`;
        }
    }
    const minMatch = text.match(/\bin\s+(?:<\s*1\s*m(?:in(?:ute)?)?|(\d+)\s*m(?:in(?:utes?)?)?)/i);
    if (minMatch) {
        if (minMatch[1] == null) return 'Resets in <1m';
        const m = Number(minMatch[1]);
        if (Number.isFinite(m)) {
            return m < 1 ? 'Resets in <1m' : `Resets in ${m}m`;
        }
    }
    return '';
}

function extractBucketRemainingFraction(bucket) {
    if (!bucket || typeof bucket !== 'object') return null;
    if (
        bucket.remaining &&
        typeof bucket.remaining === 'object' &&
        bucket.remaining.case === 'remainingFraction' &&
        typeof bucket.remaining.value === 'number' &&
        Number.isFinite(bucket.remaining.value)
    ) {
        return bucket.remaining.value;
    }
    if (typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)) {
        return bucket.remainingFraction;
    }
    if (typeof bucket.remaining === 'number' && Number.isFinite(bucket.remaining)) {
        return bucket.remaining;
    }
    return null;
}

function buildFallbackQuotaGroups(fallbackModelOptions, nowMs) {
    const options = Array.isArray(fallbackModelOptions) ? fallbackModelOptions : [];
    const bucketsByGroup = new Map([
        ['Gemini Models', []],
        ['Claude and GPT models', []],
        ['Other Models', []],
    ]);

    for (const opt of options) {
        if (!opt || typeof opt !== 'object') continue;
        if (isOrchestratorOption(opt)) continue;
        const rf = opt?.quotaInfo?.remainingFraction;
        if (typeof rf !== 'number' || !Number.isFinite(rf)) continue;

        const idAndLabel = `${opt.modelId || ''} ${opt.label || ''}`;
        let groupName = 'Other Models';
        if (/gemini/i.test(idAndLabel)) {
            groupName = 'Gemini Models';
        } else if (/claude|opus|sonnet|haiku|gpt/i.test(idAndLabel)) {
            groupName = 'Claude and GPT models';
        }
        bucketsByGroup.get(groupName).push(opt);
    }

    const groups = [];
    for (const [displayName, items] of bucketsByGroup.entries()) {
        if (items.length === 0) continue;
        const baseNames = [];
        const seenBase = new Set();
        let minFraction = 1;
        let selectedResetTime = null;

        for (const opt of items) {
            const parsed = parseEffortFromLabel(opt.label, opt.modelId);
            const bn = parsed.baseName || String(opt.label || opt.modelId || '');
            if (bn && !seenBase.has(bn)) {
                seenBase.add(bn);
                baseNames.push(bn);
            }
            const rf = opt.quotaInfo.remainingFraction;
            if (rf <= minFraction) {
                minFraction = rf;
                if (opt.quotaInfo.resetTime != null) {
                    selectedResetTime = opt.quotaInfo.resetTime;
                }
            } else if (selectedResetTime == null && opt.quotaInfo.resetTime != null) {
                selectedResetTime = opt.quotaInfo.resetTime;
            }
        }

        const ring = getQuotaRingMetrics(minFraction);
        const countdown = formatResetCountdown(selectedResetTime, nowMs);
        groups.push({
            displayName,
            description: baseNames.length > 0 ? `Models within this group: ${baseNames.join(', ')}` : '',
            buckets: [
                {
                    bucketId: `fallback-${displayName.toLowerCase().replace(/\s+/g, '-')}`,
                    displayName: 'Quota Remaining',
                    shortLabel: 'Quota',
                    description: countdown || 'Estimated from current model catalog quota.',
                    countdown,
                    resetText: countdown,
                    window: '',
                    remainingFraction: ring.fraction,
                    pct: ring.pct,
                    color: ring.color,
                    dashArray: ring.dashArray,
                    dashOffset: ring.dashOffset,
                    disabled: false,
                },
            ],
        });
    }

    return groups;
}

export function normalizeQuotaSummary(rawResponse, fallbackModelOptions = [], nowMs = Date.now()) {
    const payload = rawResponse?.response || rawResponse || null;

    if (payload && Array.isArray(payload.groups) && payload.groups.length > 0) {
        const groups = [];
        for (const group of payload.groups) {
            if (!group || typeof group !== 'object') continue;
            const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
            const buckets = [];

            for (const bucket of rawBuckets) {
                if (!bucket || typeof bucket !== 'object') continue;
                const rf = extractBucketRemainingFraction(bucket);
                const ring = getQuotaRingMetrics(rf == null ? 0 : rf);
                const countdown = formatResetCountdown(bucket.resetTime, nowMs);
                const rawDesc = String(bucket.description || '').trim();
                const resetText = countdown || parseShortDurationFromDescription(rawDesc);
                buckets.push({
                    bucketId: String(bucket.bucketId || bucket.displayName || '').trim(),
                    displayName: String(bucket.displayName || bucket.window || 'Limit Remaining').trim(),
                    shortLabel: formatCompactBucketLabel(bucket),
                    description: rawDesc || countdown,
                    countdown,
                    resetText,
                    window: String(bucket.window || '').trim(),
                    remainingFraction: ring.fraction,
                    pct: ring.pct,
                    color: ring.color,
                    dashArray: ring.dashArray,
                    dashOffset: ring.dashOffset,
                    disabled: Boolean(bucket.disabled),
                });
            }

            if (buckets.length > 0) {
                groups.push({
                    displayName: String(group.displayName || 'Model Group').trim(),
                    description: String(group.description || '').trim(),
                    buckets,
                });
            }
        }

        if (groups.length > 0) {
            return {
                groups,
                description: String(payload.description || '').trim(),
                source: 'native',
            };
        }
    }

    const fallbackGroups = buildFallbackQuotaGroups(fallbackModelOptions, nowMs);
    if (fallbackGroups.length > 0) {
        return {
            groups: fallbackGroups,
            description: 'Showing locally cached model quota snapshot.',
            source: 'fallback',
        };
    }

    return {
        groups: [],
        description: '',
        source: 'empty',
    };
}

/**
 * BUG-FIX (fix_quota_query_failures_124):
 * 1. Problem: Calling `freshProvider.refreshModels()` right before `retrieveUserQuotaSummary(true)`
 *    caused the Antigravity frontend/LS to cancel the user quota RPC context with
 *    `ConnectError: [internal] internal: context canceled`, making `fetchAndRenderQuota`
 *    silently fall back to `modelOptions`-only `"Quota XX% left"` without Weekly/5h buckets.
 * 2. Resolution: Never invoke `refreshModels()` before/alongside `retrieveUserQuotaSummary`;
 *    retry once with `retrieveUserQuotaSummary(false)` if `forceRefresh=true` throws or yields
 *    empty groups; and preserve any existing `source === 'native'` cache instead of overwriting
 *    it with a degraded `source === 'fallback'` snapshot when the live RPC fails.
 * 3. Caveat: Never trigger `refreshModels()` in the same turn as `retrieveUserQuotaSummary`.
 */
export async function fetchQuotaSummaryWithFallback(cloudCodeService, { forceRefresh = false } = {}) {
    if (!cloudCodeService || typeof cloudCodeService.retrieveUserQuotaSummary !== 'function') {
        return { rawResponse: null, rpcFailed: true };
    }

    const hasValidGroups = (res) => {
        const payload = res?.response || res || null;
        return Boolean(payload && Array.isArray(payload.groups) && payload.groups.length > 0);
    };

    let rawResponse = null;
    let rpcFailed = false;
    try {
        rawResponse = await cloudCodeService.retrieveUserQuotaSummary(Boolean(forceRefresh));
    } catch (_err) {
        rawResponse = null;
        rpcFailed = true;
    }

    if (forceRefresh && !hasValidGroups(rawResponse)) {
        try {
            const fallbackRes = await cloudCodeService.retrieveUserQuotaSummary(false);
            if (hasValidGroups(fallbackRes)) {
                return { rawResponse: fallbackRes, rpcFailed: false };
            }
            rawResponse = null;
            rpcFailed = true;
        } catch (_err) {
            rawResponse = null;
            rpcFailed = true;
        }
    } else if (!hasValidGroups(rawResponse)) {
        rawResponse = null;
        rpcFailed = true;
    }

    return {
        rawResponse,
        rpcFailed,
    };
}

export function resolveQuotaSummaryUpdate(nextSummary, existingCache = null) {
    if (nextSummary?.source !== 'native' && existingCache?.summary?.source === 'native') {
        return {
            summaryToRender: existingCache.summary,
            shouldUpdateCache: false,
            preservedNativeCache: true,
        };
    }
    if (nextSummary && Array.isArray(nextSummary.groups) && nextSummary.groups.length > 0) {
        return {
            summaryToRender: nextSummary,
            shouldUpdateCache: true,
            preservedNativeCache: false,
        };
    }
    return {
        summaryToRender: null,
        shouldUpdateCache: false,
        preservedNativeCache: false,
    };
}

export function computeSideBySideQuotaPos(
    searchRect,
    viewport,
    { quotaWidth = 256, maxHeight = 320, gap = 8, margin = 12, placement = 'above' } = {}
) {
    const vw = Number(viewport?.width) || 1280;
    const vh = Number(viewport?.height) || 800;
    const width = Math.min(quotaWidth, Math.max(220, vw - margin * 2));
    const maxAllowedHeight = Math.min(maxHeight, Math.max(160, vh - 32));

    const sLeft = Number(searchRect?.left) || 0;
    const sRight = searchRect?.right != null
        ? Number(searchRect.right)
        : (sLeft + (Number(searchRect?.width) || 0));
    const sTop = Number(searchRect?.top) || 0;
    const sBottom = searchRect?.bottom != null
        ? Number(searchRect.bottom)
        : (sTop + (Number(searchRect?.height) || 0));

    let side = 'right';
    let left = sRight + gap;
    if (left + width + margin > vw) {
        const leftCandidate = sLeft - width - gap;
        if (leftCandidate >= margin) {
            side = 'left';
            left = leftCandidate;
        } else {
            side = 'clamped';
            left = Math.max(margin, Math.min(left, vw - width - margin));
        }
    } else {
        left = Math.max(margin, left);
    }

    if (placement === 'below') {
        const top = Math.max(margin, Math.round(sTop));
        const availH = Math.max(160, Math.min(maxAllowedHeight, vh - top - margin));
        return {
            side,
            width: Math.round(width),
            left: Math.round(left),
            top,
            bottom: null,
            maxHeight: Math.round(availH),
        };
    }

    const bottom = Math.max(margin, Math.round(vh - sBottom));
    const availH = Math.max(160, Math.min(maxAllowedHeight, vh - bottom - margin));
    return {
        side,
        width: Math.round(width),
        left: Math.round(left),
        top: null,
        bottom,
        maxHeight: Math.round(availH),
    };
}

function iterateMapLike(mapLike) {
    const pairs = [];
    if (!mapLike) return pairs;
    if (mapLike instanceof Map) {
        for (const [k, v] of mapLike.entries()) {
            pairs.push([k, v]);
        }
        return pairs;
    }
    if (typeof mapLike === 'object') {
        for (const k of Object.keys(mapLike)) {
            pairs.push([k, mapLike[k]]);
        }
    }
    return pairs;
}

function getQuotaMetrics(option) {
    const rf = option?.quotaInfo?.remainingFraction;
    if (typeof rf !== 'number' || !Number.isFinite(rf)) {
        return { quotaFraction: null, isZeroQuota: false, isLowQuota: false };
    }
    return {
        quotaFraction: rf,
        isZeroQuota: rf <= 0,
        isLowQuota: rf > 0 && rf < 0.2,
    };
}

function getTagMetrics(option) {
    const tagTitle = String(option?.tagTitle || '').trim();
    const tagDescription = String(option?.tagDescription || '').trim();
    const isLeavingSoon = /leaving\s*soon|deprecat/i.test(tagTitle);
    const isNew = /^new$/i.test(tagTitle);
    return { tagTitle, tagDescription, isLeavingSoon, isNew };
}

function findCanonicalOrchestratorOption(provider) {
    if (!provider || typeof provider !== 'object') return null;
    const groups = Array.isArray(provider.groups) ? provider.groups : [];
    for (const group of groups) {
        const opts = Array.isArray(group?.options) ? group.options : [];
        for (const opt of opts) {
            if (isOrchestratorOption(opt)) {
                return opt;
            }
        }
    }
    const modelOptions = Array.isArray(provider.modelOptions) ? provider.modelOptions : [];
    return modelOptions.find((opt) => isOrchestratorOption(opt)) || null;
}

function buildReverseIndex(indexMap) {
    const byValue = new Map();
    const byModelId = new Map();
    const groupsByBaseId = new Map();

    for (const [baseId, effortMap] of iterateMapLike(indexMap)) {
        const normalizedEfforts = new Map();
        for (const [rawEffortKey, opt] of iterateMapLike(effortMap)) {
            if (!opt || typeof opt !== 'object') continue;
            const effortKey = normalizeEffortKey(rawEffortKey) || parseEffortFromLabel(opt.label, opt.modelId).effortKey;
            if (!effortKey) continue;
            normalizedEfforts.set(effortKey, opt);
            if (opt.value !== undefined && opt.value !== null) {
                byValue.set(opt.value, { baseId, effortKey, option: opt });
            }
            if (opt.modelId) {
                byModelId.set(String(opt.modelId), { baseId, effortKey, option: opt });
            }
        }
        if (normalizedEfforts.size > 0) {
            groupsByBaseId.set(baseId, normalizedEfforts);
        }
    }

    return { byValue, byModelId, groupsByBaseId };
}

function lookupReverse(reverseIndex, opt) {
    if (!opt || typeof opt !== 'object') return null;
    if (opt.value !== undefined && opt.value !== null && reverseIndex.byValue.has(opt.value)) {
        return reverseIndex.byValue.get(opt.value);
    }
    if (opt.modelId && reverseIndex.byModelId.has(String(opt.modelId))) {
        return reverseIndex.byModelId.get(String(opt.modelId));
    }
    return null;
}

function resolveDefaultPill(pills, preferredKeys) {
    if (!Array.isArray(pills) || pills.length === 0) return null;
    const activePill = pills.find((p) => p.isActive);
    if (activePill) return activePill;

    for (const key of preferredKeys) {
        if (!key) continue;
        const found = pills.find((p) => p.effortKey === key);
        if (found) return found;
    }

    for (const fallbackKey of ['high', 'medium', 'xhigh', 'low']) {
        const found = pills.find((p) => p.effortKey === fallbackKey);
        if (found) return found;
    }
    return pills[0];
}

function isOptionActive(opt, targetValue, fallbackModelId) {
    if (!opt) return false;
    if (targetValue !== undefined && targetValue !== null) {
        return opt.value === targetValue;
    }
    if (fallbackModelId && opt.modelId) {
        return String(opt.modelId) === String(fallbackModelId);
    }
    return false;
}

export function normalizeCatalog(provider) {
    const safeProvider = provider && typeof provider === 'object' ? provider : {};
    const lockedReason = safeProvider.lockedReason ? String(safeProvider.lockedReason) : '';
    const isLocked = Boolean(lockedReason);
    const selectedModel = safeProvider.selectedModel || null;
    const groups = Array.isArray(safeProvider.groups) ? safeProvider.groups : [];
    const modelOptions = Array.isArray(safeProvider.modelOptions) ? safeProvider.modelOptions : [];
    const orchestratorPlanners = Array.isArray(safeProvider.orchestratorPlanners)
        ? safeProvider.orchestratorPlanners
        : [];
    const orchestratorPick = safeProvider.orchestratorPick || null;
    const orchestratorDefaultPlanner = safeProvider.orchestratorDefaultPlanner || null;
    const groupedModels = safeProvider?.userStatus?.cascadeModelConfigData?.groupedModels || {};

    const canonicalOrchestratorOption = findCanonicalOrchestratorOption(safeProvider);
    const hasOrchestrator = Boolean(
        orchestratorPlanners.length > 0 &&
        orchestratorPick &&
        canonicalOrchestratorOption
    );

    const isOrchestratorActive = Boolean(
        selectedModel &&
        isOrchestratorOption(selectedModel) &&
        orchestratorPlanners.length > 0
    );

    const activePlannerValue =
        orchestratorPick?.model && orchestratorPick.model !== 0
            ? orchestratorPick.model
            : (orchestratorDefaultPlanner?.value ?? null);

    const activeNormalValue = !isOrchestratorActive ? (selectedModel?.value ?? null) : null;
    const activeNormalFallbackId = !isOrchestratorActive ? (selectedModel?.modelId ?? null) : null;
    const activePlannerFallbackId =
        orchestratorPick?.model && orchestratorPick.model !== 0
            ? null
            : (orchestratorDefaultPlanner?.modelId ?? null);

    const normalReverse = buildReverseIndex(safeProvider.effortIndex);
    const orchReverse = buildReverseIndex(safeProvider.orchestratorPlannerIndex);

    const normalRows = [];
    const orchestratorRows = [];
    const flatEntries = [];
    const entryByKey = new Map();
    let catalogOrderCounter = 0;

    function createFlatEntry({
        kind,
        baseId,
        baseName,
        option,
        effortKey,
        isMultiEffort,
        isActive,
        canonicalOrch,
    }) {
        const parsed = parseEffortFromLabel(option?.label, option?.modelId);
        const resolvedEffortKey = effortKey || parsed.effortKey || null;
        const effortMeta = resolvedEffortKey ? EFFORT_META[resolvedEffortKey] : null;
        const resolvedBaseName = baseName || parsed.baseName || String(option?.label || '');
        const rawLabel = String(option?.label || resolvedBaseName);
        const { tagTitle, tagDescription, isLeavingSoon, isNew } = getTagMetrics(option);
        const { quotaFraction, isZeroQuota, isLowQuota } = getQuotaMetrics(option);
        const key = getEntryKey(kind, option);

        let displayLabel = rawLabel;
        if (kind === 'orch') {
            displayLabel = effortMeta
                ? `Orchestrator · ${resolvedBaseName} · ${effortMeta.display}`
                : `Orchestrator · ${resolvedBaseName}`;
        } else if (isMultiEffort && effortMeta) {
            displayLabel = `${resolvedBaseName} · ${effortMeta.display}`;
        }

        const entry = {
            key,
            kind,
            baseId: String(baseId || resolvedBaseName),
            baseName: resolvedBaseName,
            displayLabel,
            rawLabel,
            modelId: String(option?.modelId || ''),
            value: option?.value,
            effortKey: resolvedEffortKey,
            effortShort: effortMeta ? effortMeta.short : '',
            effortDisplay: effortMeta ? effortMeta.display : '',
            tagTitle,
            tagDescription,
            isLeavingSoon,
            isNew,
            disabled: Boolean(option?.disabled),
            quotaFraction,
            isZeroQuota,
            isLowQuota,
            isActive: Boolean(isActive),
            option,
            canonicalOrchestratorOption: kind === 'orch' ? (canonicalOrch || null) : null,
            catalogOrder: catalogOrderCounter++,
        };

        if (!entryByKey.has(key)) {
            entryByKey.set(key, entry);
            flatEntries.push(entry);
        }
        return entryByKey.get(key);
    }

    function buildRowFromEffortMap({
        kind,
        baseId,
        effortMap,
        representativeOpt,
        preferredDefaultEffortKey,
    }) {
        const gm = groupedModels?.[baseId] || null;
        const sampleOpt = representativeOpt || Array.from(effortMap.values())[0];
        const parsedSample = parseEffortFromLabel(sampleOpt?.label, sampleOpt?.modelId);
        const baseName = String(gm?.displayName || parsedSample.baseName || sampleOpt?.label || baseId).trim();

        const orderedEfforts = EFFORT_ORDER.filter((k) => effortMap.has(k));
        const isMultiEffort = kind === 'orch' ? orderedEfforts.length >= 1 : orderedEfforts.length > 1;

        const pills = [];
        for (const ek of orderedEfforts) {
            const opt = effortMap.get(ek);
            const active = kind === 'orch'
                ? (isOrchestratorActive && isOptionActive(opt, activePlannerValue, activePlannerFallbackId))
                : (!isOrchestratorActive && isOptionActive(opt, activeNormalValue, activeNormalFallbackId));
            const entry = createFlatEntry({
                kind,
                baseId,
                baseName,
                option: opt,
                effortKey: ek,
                isMultiEffort,
                isActive: active,
                canonicalOrch: canonicalOrchestratorOption,
            });
            pills.push(entry);
        }

        if (pills.length === 0) return null;

        const gmDefaultEffort = normalizeEffortKey(gm?.defaultThinkingSuffix);
        const repEffort = representativeOpt
            ? (lookupReverse(kind === 'orch' ? orchReverse : normalReverse, representativeOpt)?.effortKey ||
                parseEffortFromLabel(representativeOpt.label, representativeOpt.modelId).effortKey)
            : null;
        const defaultEntry = resolveDefaultPill(pills, [
            preferredDefaultEffortKey,
            gmDefaultEffort,
            repEffort,
        ]);

        const rowIsActive = pills.some((p) => p.isActive);
        const rowTagSource = pills.find((p) => p.tagTitle) || defaultEntry;
        const rowQuotaSource = defaultEntry?.quotaFraction != null
            ? defaultEntry
            : (pills.find((p) => p.isZeroQuota) || pills.find((p) => p.isLowQuota) || defaultEntry);
        const allDisabled = pills.every((p) => p.disabled);

        return {
            rowId: `${kind}-row:${baseId}`,
            kind,
            baseId: String(baseId),
            baseName: isMultiEffort ? baseName : defaultEntry.rawLabel,
            isMultiEffort,
            pills: isMultiEffort ? pills : [],
            defaultEntry,
            isActive: rowIsActive,
            tagTitle: rowTagSource?.tagTitle || '',
            tagDescription: rowTagSource?.tagDescription || '',
            isLeavingSoon: Boolean(rowTagSource?.isLeavingSoon),
            isNew: Boolean(rowTagSource?.isNew),
            quotaFraction: rowQuotaSource?.quotaFraction ?? null,
            isZeroQuota: Boolean(rowQuotaSource?.isZeroQuota),
            isLowQuota: Boolean(rowQuotaSource?.isLowQuota),
            disabled: allDisabled,
        };
    }

    // ------------------------------------------------------------------------
    // 1. Normal Models (in canonical provider.groups display order)
    // ------------------------------------------------------------------------
    const seenNormalBaseIds = new Set();
    const seenSingleKeys = new Set();

    const orderedNormalSources = [];
    if (groups.length > 0) {
        for (const group of groups) {
            const opts = Array.isArray(group?.options) ? group.options : [];
            for (const opt of opts) {
                orderedNormalSources.push(opt);
            }
        }
    } else {
        for (const opt of modelOptions) {
            orderedNormalSources.push(opt);
        }
    }

    for (const opt of orderedNormalSources) {
        if (!opt || typeof opt !== 'object') continue;
        if (hasOrchestrator && isOrchestratorOption(opt)) continue;

        const match = lookupReverse(normalReverse, opt);
        if (match) {
            if (seenNormalBaseIds.has(match.baseId)) continue;
            seenNormalBaseIds.add(match.baseId);
            const effortMap = normalReverse.groupsByBaseId.get(match.baseId);
            const row = buildRowFromEffortMap({
                kind: 'model',
                baseId: match.baseId,
                effortMap,
                representativeOpt: opt,
                preferredDefaultEffortKey: null,
            });
            if (row) normalRows.push(row);
        } else {
            const singleKey = getEntryKey('model', opt);
            if (seenSingleKeys.has(singleKey)) continue;
            seenSingleKeys.add(singleKey);

            const active = !isOrchestratorActive && isOptionActive(opt, activeNormalValue, activeNormalFallbackId);
            const parsed = parseEffortFromLabel(opt.label, opt.modelId);
            const entry = createFlatEntry({
                kind: 'model',
                baseId: singleKey,
                baseName: parsed.baseName || String(opt.label || ''),
                option: opt,
                effortKey: parsed.effortKey,
                isMultiEffort: false,
                isActive: active,
                canonicalOrch: null,
            });

            normalRows.push({
                rowId: `model-single:${singleKey}`,
                kind: 'model',
                baseId: singleKey,
                baseName: entry.rawLabel,
                isMultiEffort: false,
                pills: [],
                defaultEntry: entry,
                isActive: entry.isActive,
                tagTitle: entry.tagTitle,
                tagDescription: entry.tagDescription,
                isLeavingSoon: entry.isLeavingSoon,
                isNew: entry.isNew,
                quotaFraction: entry.quotaFraction,
                isZeroQuota: entry.isZeroQuota,
                isLowQuota: entry.isLowQuota,
                disabled: entry.disabled,
            });
        }
    }

    // Sweep any normal effortIndex bases not covered by groups
    for (const [baseId, effortMap] of normalReverse.groupsByBaseId.entries()) {
        if (seenNormalBaseIds.has(baseId)) continue;
        const firstOpt = Array.from(effortMap.values())[0];
        if (hasOrchestrator && isOrchestratorOption(firstOpt)) continue;
        seenNormalBaseIds.add(baseId);
        const row = buildRowFromEffortMap({
            kind: 'model',
            baseId,
            effortMap,
            representativeOpt: firstOpt,
            preferredDefaultEffortKey: null,
        });
        if (row) normalRows.push(row);
    }

    // ------------------------------------------------------------------------
    // 2. Orchestrator Planners (preserving orchestratorPlanners order)
    // ------------------------------------------------------------------------
    let defaultOrchestratorBaseId = null;
    if (hasOrchestrator) {
        const seenOrchBaseIds = new Set();
        const fallbackGroups = new Map();
        const fallbackOrder = [];

        const defaultPlannerMatch = lookupReverse(orchReverse, orchestratorDefaultPlanner);
        const defaultPlannerEffortKey = defaultPlannerMatch?.effortKey ||
            parseEffortFromLabel(orchestratorDefaultPlanner?.label, orchestratorDefaultPlanner?.modelId).effortKey;
        if (defaultPlannerMatch) {
            defaultOrchestratorBaseId = String(defaultPlannerMatch.baseId);
        }

        for (const plannerOpt of orchestratorPlanners) {
            if (!plannerOpt || typeof plannerOpt !== 'object') continue;
            const match = lookupReverse(orchReverse, plannerOpt);
            if (match) {
                if (seenOrchBaseIds.has(match.baseId)) continue;
                seenOrchBaseIds.add(match.baseId);
                const effortMap = orchReverse.groupsByBaseId.get(match.baseId);
                const isDefaultBase = defaultPlannerMatch && defaultPlannerMatch.baseId === match.baseId;
                const row = buildRowFromEffortMap({
                    kind: 'orch',
                    baseId: match.baseId,
                    effortMap,
                    representativeOpt: isDefaultBase ? orchestratorDefaultPlanner : plannerOpt,
                    preferredDefaultEffortKey: isDefaultBase ? defaultPlannerEffortKey : null,
                });
                if (row) orchestratorRows.push(row);
            } else {
                const parsed = parseEffortFromLabel(plannerOpt.label, plannerOpt.modelId);
                const fallbackBase = parsed.baseName || String(plannerOpt.label || plannerOpt.value);
                if (!fallbackGroups.has(fallbackBase)) {
                    fallbackGroups.set(fallbackBase, { efforts: new Map(), singles: [] });
                    fallbackOrder.push(fallbackBase);
                }
                const bucket = fallbackGroups.get(fallbackBase);
                if (parsed.effortKey) {
                    bucket.efforts.set(parsed.effortKey, plannerOpt);
                } else {
                    bucket.singles.push(plannerOpt);
                }
            }
        }

        // Fallback grouping for planners not indexed in orchestratorPlannerIndex
        for (const fallbackBase of fallbackOrder) {
            const bucket = fallbackGroups.get(fallbackBase);
            if (bucket.efforts.size > 0) {
                const row = buildRowFromEffortMap({
                    kind: 'orch',
                    baseId: `fallback:${fallbackBase}`,
                    effortMap: bucket.efforts,
                    representativeOpt: Array.from(bucket.efforts.values())[0],
                    preferredDefaultEffortKey: null,
                });
                if (row) orchestratorRows.push(row);
            }
            for (const singleOpt of bucket.singles) {
                const active = isOrchestratorActive &&
                    isOptionActive(singleOpt, activePlannerValue, activePlannerFallbackId);
                const entry = createFlatEntry({
                    kind: 'orch',
                    baseId: fallbackBase,
                    baseName: fallbackBase,
                    option: singleOpt,
                    effortKey: null,
                    isMultiEffort: false,
                    isActive: active,
                    canonicalOrch: canonicalOrchestratorOption,
                });
                orchestratorRows.push({
                    rowId: `orch-single:${entry.key}`,
                    kind: 'orch',
                    baseId: entry.key,
                    baseName: entry.baseName,
                    isMultiEffort: false,
                    pills: [],
                    defaultEntry: entry,
                    isActive: entry.isActive,
                    tagTitle: entry.tagTitle,
                    tagDescription: entry.tagDescription,
                    isLeavingSoon: entry.isLeavingSoon,
                    isNew: entry.isNew,
                    quotaFraction: entry.quotaFraction,
                    isZeroQuota: entry.isZeroQuota,
                    isLowQuota: entry.isLowQuota,
                    disabled: entry.disabled,
                });
            }
        }

        // Sweep any orchestratorPlannerIndex bases not in orchestratorPlanners
        for (const [baseId, effortMap] of orchReverse.groupsByBaseId.entries()) {
            if (seenOrchBaseIds.has(baseId)) continue;
            seenOrchBaseIds.add(baseId);
            const firstOpt = Array.from(effortMap.values())[0];
            const row = buildRowFromEffortMap({
                kind: 'orch',
                baseId,
                effortMap,
                representativeOpt: firstOpt,
                preferredDefaultEffortKey: null,
            });
            if (row) orchestratorRows.push(row);
        }
    }

    const activeEntry = flatEntries.find((e) => e.isActive) || null;
    let activePlannerLabel = '';
    if (isOrchestratorActive && activeEntry && activeEntry.kind === 'orch') {
        activePlannerLabel = activeEntry.effortShort
            ? `${activeEntry.baseName} · ${activeEntry.effortShort}`
            : activeEntry.baseName;
    }

    return {
        lockedReason,
        isLocked,
        selectedModel,
        isOrchestratorActive,
        activeNormalValue,
        activePlannerValue,
        activeEntryKey: activeEntry ? activeEntry.key : null,
        canonicalOrchestratorOption,
        defaultOrchestratorBaseId,
        hasOrchestrator,
        activePlannerLabel,
        normalRows,
        orchestratorRows,
        flatEntries,
        entryByKey,
    };
}

/**
 * Partition Browse Mode into:
 *  - recentRows: mixed normal + orchestrator pinned/MRU/active/seeded rows (up to 4,
 *    deduplicated by `${kind}:${baseId}`, retaining full inline effort pills)
 *  - normalRows: full list of normal model base rows (rendered in collapsible Group 1)
 *  - orchestratorRows: full list of orchestrator planner base rows (rendered in collapsible Group 2)
 */
export function partitionBrowseRows(catalog, prefs = null) {
    const normalRows = Array.isArray(catalog?.normalRows) ? catalog.normalRows.slice() : [];
    const orchestratorRows =
        catalog?.hasOrchestrator && Array.isArray(catalog.orchestratorRows)
            ? catalog.orchestratorRows.slice()
            : [];
    const entryByKey = catalog?.entryByKey instanceof Map ? catalog.entryByKey : new Map();
    const normalizedPrefs = normalizePrefs(prefs);

    const compositeIdOf = (kind, baseId) => `${kind}:${baseId}`;
    const rowByCompositeId = new Map();
    for (const row of normalRows) {
        rowByCompositeId.set(compositeIdOf('model', row.baseId), row);
    }
    for (const row of orchestratorRows) {
        rowByCompositeId.set(compositeIdOf('orch', row.baseId), row);
    }

    const pinnedEntries = [];
    for (const key of normalizedPrefs.pinned) {
        const entry = entryByKey.get(key);
        if (entry && rowByCompositeId.has(compositeIdOf(entry.kind, entry.baseId))) {
            pinnedEntries.push(entry);
        }
    }

    const recentEntries = [];
    const latestRecentByCompositeId = new Map();
    for (const key of normalizedPrefs.recent) {
        const entry = entryByKey.get(key);
        if (entry) {
            const cid = compositeIdOf(entry.kind, entry.baseId);
            if (rowByCompositeId.has(cid)) {
                recentEntries.push(entry);
                if (!latestRecentByCompositeId.has(cid)) {
                    latestRecentByCompositeId.set(cid, entry);
                }
            }
        }
    }

    const hasSavedHistory = pinnedEntries.length > 0 || recentEntries.length > 0;
    const recentRows = [];
    const seenCompositeIds = new Set();
    const pinnedCompositeIds = new Set();

    function buildRecentRowCopy(baseRow, preferredEntry) {
        if (!baseRow) return null;
        if (baseRow.isActive) {
            return { ...baseRow };
        }
        if (preferredEntry) {
            if (baseRow.isMultiEffort && Array.isArray(baseRow.pills)) {
                const matchedPill = baseRow.pills.find((p) => p.key === preferredEntry.key);
                if (matchedPill) {
                    return { ...baseRow, defaultEntry: matchedPill };
                }
            } else if (baseRow.defaultEntry && baseRow.defaultEntry.key === preferredEntry.key) {
                return { ...baseRow, defaultEntry: preferredEntry };
            }
        }
        return { ...baseRow };
    }

    function pushRowByCompositeId(cid, preferredEntry = null) {
        if (seenCompositeIds.has(cid)) return false;
        const baseRow = rowByCompositeId.get(cid);
        if (!baseRow) return false;
        seenCompositeIds.add(cid);
        recentRows.push(buildRecentRowCopy(baseRow, preferredEntry));
        return true;
    }

    // 1. Pinned entries (both normal & orchestrator) float first up to MAX_PINNED
    for (const entry of pinnedEntries) {
        if (pinnedCompositeIds.size >= MAX_PINNED) break;
        const cid = compositeIdOf(entry.kind, entry.baseId);
        const preferred = latestRecentByCompositeId.get(cid) || entry;
        if (pushRowByCompositeId(cid, preferred)) {
            pinnedCompositeIds.add(cid);
        }
    }

    // 2. Saved recent entries (both normal & orchestrator) in MRU order up to MAX_RECENT_ROWS (4)
    for (const entry of recentEntries) {
        if (recentRows.length >= MAX_RECENT_ROWS) break;
        const cid = compositeIdOf(entry.kind, entry.baseId);
        pushRowByCompositeId(cid, entry);
    }

    // 3. Always guarantee the currently active model row (normal OR orchestrator) is visible
    const activeRow =
        (catalog?.isOrchestratorActive
            ? orchestratorRows.find((r) => r.isActive)
            : normalRows.find((r) => r.isActive)) || null;
    if (activeRow) {
        const activeCid = compositeIdOf(activeRow.kind, activeRow.baseId);
        if (!seenCompositeIds.has(activeCid)) {
            if (!hasSavedHistory) {
                seenCompositeIds.add(activeCid);
                recentRows.unshift({ ...activeRow });
            } else if (recentRows.length < MAX_RECENT_ROWS) {
                pushRowByCompositeId(activeCid, activeRow.defaultEntry);
            } else {
                // Replace the oldest non-pinned recent row so active model stays visible within cap
                let replaced = false;
                for (let i = recentRows.length - 1; i >= 0; i--) {
                    const rowCid = compositeIdOf(recentRows[i].kind, recentRows[i].baseId);
                    if (!pinnedCompositeIds.has(rowCid)) {
                        seenCompositeIds.delete(rowCid);
                        recentRows[i] = { ...activeRow };
                        seenCompositeIds.add(activeCid);
                        replaced = true;
                        break;
                    }
                }
                if (!replaced) {
                    pushRowByCompositeId(activeCid, activeRow.defaultEntry);
                }
            }
        }
    }

    // 4. First-use fallback: seed up to 4 useful rows mixing normal (up to 3) + orchestrator (1)
    if (!hasSavedHistory && recentRows.length < MAX_RECENT_ROWS) {
        const hasOrchInRecent = recentRows.some((r) => r.kind === 'orch');
        const reserveOrchSlot = orchestratorRows.length > 0 && !hasOrchInRecent;
        const normalSeedTarget = reserveOrchSlot ? MAX_RECENT_ROWS - 1 : MAX_RECENT_ROWS;

        for (const row of normalRows) {
            if (recentRows.length >= normalSeedTarget) break;
            pushRowByCompositeId(compositeIdOf('model', row.baseId), null);
        }

        if (orchestratorRows.length > 0 && recentRows.length < MAX_RECENT_ROWS) {
            const defaultOrchRow =
                (catalog?.defaultOrchestratorBaseId
                    ? orchestratorRows.find((r) => r.baseId === catalog.defaultOrchestratorBaseId)
                    : null) || orchestratorRows[0];
            if (defaultOrchRow) {
                pushRowByCompositeId(compositeIdOf('orch', defaultOrchRow.baseId), null);
            }
        }

        // Fill any remaining slots if catalog had fewer normal models than expected
        for (const row of normalRows) {
            if (recentRows.length >= MAX_RECENT_ROWS) break;
            pushRowByCompositeId(compositeIdOf('model', row.baseId), null);
        }
        for (const row of orchestratorRows) {
            if (recentRows.length >= MAX_RECENT_ROWS) break;
            pushRowByCompositeId(compositeIdOf('orch', row.baseId), null);
        }
    }

    return {
        recentRows,
        normalRows,
        orchestratorRows,
    };
}

export function filterUnifiedBrowseRows(
    normalRows,
    orchestratorRows,
    { includeSingle = true, includeOrch = true } = {}
) {
    const out = [];
    if (includeSingle && Array.isArray(normalRows)) {
        for (const row of normalRows) {
            out.push(row);
        }
    }
    if (includeOrch && Array.isArray(orchestratorRows)) {
        for (const row of orchestratorRows) {
            out.push(row);
        }
    }
    return out;
}

// ============================================================================
// Query Token Expansion & Deterministic Multi-Token Fuzzy Search
// ============================================================================

export function expandQueryToken(rawToken) {
    const token = String(rawToken || '').trim().toLowerCase();
    if (!token) return [];

    // 1. Direct orchestrator alias
    if (ORCH_ALIASES.has(token)) {
        return [{ type: 'orch', raw: token }];
    }

    // 2. Direct effort alias
    if (EFFORT_ALIAS_TO_KEY.has(token)) {
        return [{ type: 'effort', value: EFFORT_ALIAS_TO_KEY.get(token), raw: token }];
    }

    // 3. Compact codename shorthand: e.g. n4x, n4xh, c4h, a4m, h4x, n4, on4x, oc4m
    const codenameMatch = token.match(/^(o)?([ncah])(\d)(xh|x|h|m|l)?$/);
    if (codenameMatch) {
        const clauses = [];
        if (codenameMatch[1]) {
            clauses.push({ type: 'orch', raw: token });
        }
        const codename = GEMINI_CODENAME_INITIALS[codenameMatch[2]];
        if (codename) {
            clauses.push({ type: 'text', value: codename, raw: token, strict: true });
        }
        clauses.push({ type: 'text', value: codenameMatch[3], raw: token, strict: true });
        if (codenameMatch[4]) {
            const effortKey = COMPACT_EFFORT_SUFFIX_MAP[codenameMatch[4]];
            if (effortKey) {
                clauses.push({ type: 'effort', value: effortKey, raw: token });
            }
        }
        return clauses;
    }

    // 4. Compact Gemini generation shorthand: e.g. g4n, g4nx, g4c, g4ch, g3f, og4nx
    const genMatch = token.match(/^(o)?g(\d)([ncahf])(xh|x|h|m|l)?$/);
    if (genMatch) {
        const clauses = [];
        if (genMatch[1]) {
            clauses.push({ type: 'orch', raw: token });
        }
        clauses.push({ type: 'text', value: 'gemini', raw: token, strict: true });
        clauses.push({ type: 'text', value: genMatch[2], raw: token, strict: true });
        const codename = GEMINI_CODENAME_INITIALS[genMatch[3]];
        if (codename) {
            clauses.push({ type: 'text', value: codename, raw: token, strict: true });
        }
        if (genMatch[4]) {
            const effortKey = COMPACT_EFFORT_SUFFIX_MAP[genMatch[4]];
            if (effortKey) {
                clauses.push({ type: 'effort', value: effortKey, raw: token });
            }
        }
        return clauses;
    }

    // 5. Compact Claude family + optional version + effort: e.g. op5h, opush, opusx, sonm, son4l
    const familyMatch = token.match(/^(o)?(opus|op|sonnet|son)(\d+(?:\.\d+)?)?(xh|x|h|m|l)$/);
    if (familyMatch) {
        const clauses = [];
        if (familyMatch[1]) {
            clauses.push({ type: 'orch', raw: token });
        }
        const family = COMPACT_FAMILY_PREFIX_MAP[familyMatch[2]];
        if (family) {
            clauses.push({ type: 'text', value: family, raw: token, strict: true });
        }
        if (familyMatch[3]) {
            clauses.push({ type: 'text', value: familyMatch[3], raw: token, strict: true });
        }
        const effortKey = COMPACT_EFFORT_SUFFIX_MAP[familyMatch[4]];
        if (effortKey) {
            clauses.push({ type: 'effort', value: effortKey, raw: token });
        }
        return clauses;
    }

    return [{ type: 'text', value: token, raw: token, strict: false }];
}

/*
 * Bug Fix Documentation:
 * 1. Problem: Loose ordered-subsequence matching across composite display labels
 *    (e.g. "orchestrator · gemini 4 neon · medium") allowed codename tokens like
 *    "argon" (from "a4m") to falsely match unrelated orchestrator rows via
 *    widely scattered characters ("orchestr[a]to[r] · [g]emini 4 ne[o][n]").
 * 2. Resolution: (a) Require subsequence matches to have meaningful compactness
 *    or word-boundary alignment; (b) disable subsequence matching on composite
 *    displayLabel / prefix / tag fields (limiting fuzzy subsequence strictly to
 *    baseName and modelId); (c) mark compact-shorthand codename expansions as
 *    strict (prefix/word/substring only).
 * 3. Caveat: Keep subsequence scoring strictly below substring (50) and restrict
 *    fuzzy matching to atomic identity fields when adding new searchable fields.
 */
function scoreOrderedSubsequence(q, text) {
    if (!q || q.length < 2 || !text || q.length > text.length) return 0;
    let qi = 0;
    let firstIdx = -1;
    let lastIdx = -1;
    let prevIdx = -1;
    let consecutiveHits = 0;
    let boundaryHits = 0;

    for (let ti = 0; ti < text.length && qi < q.length; ti++) {
        if (text[ti] === q[qi]) {
            if (firstIdx === -1) firstIdx = ti;
            if (prevIdx !== -1 && ti === prevIdx + 1) consecutiveHits++;
            if (ti === 0 || /[\s\-_./():·]/.test(text[ti - 1])) boundaryHits++;
            prevIdx = ti;
            lastIdx = ti;
            qi++;
        }
    }
    if (qi < q.length) return 0;

    const span = lastIdx - firstIdx + 1;
    const compactness = q.length / span;
    if (compactness < 0.45 && boundaryHits < 2) {
        return 0;
    }

    const boundaryRatio = boundaryHits / q.length;
    const consecutiveRatio = q.length > 1 ? consecutiveHits / (q.length - 1) : 0;
    // Strictly below substring (50)
    return 15 + compactness * 10 + boundaryRatio * 9 + consecutiveRatio * 4;
}

function scoreTextAgainstField(q, field, weight, allowSubsequence = true) {
    if (!q || !field) return 0;
    if (field === q) return 100 * weight;
    if (field.startsWith(q)) return 85 * weight;

    const words = field.split(/[\s\-_./():·]+/).filter(Boolean);
    let bestWordScore = 0;
    for (const w of words) {
        if (w === q) {
            bestWordScore = Math.max(bestWordScore, 78);
        } else if (w.startsWith(q)) {
            bestWordScore = Math.max(bestWordScore, 70);
        }
    }
    if (bestWordScore > 0) return bestWordScore * weight;

    if (field.includes(q)) return 50 * weight;
    if (!allowSubsequence) return 0;

    // Check word-initial acronym before general subsequence
    if (q.length >= 2 && words.length >= 2) {
        const allInitials = words.map((w) => w[0]).join('');
        const alphaInitials = words
            .filter((w) => /^[a-z]/.test(w))
            .map((w) => w[0])
            .join('');
        if (allInitials === q || alphaInitials === q) {
            return 42 * weight;
        }
        if (allInitials.startsWith(q) || alphaInitials.startsWith(q)) {
            return 39 * weight;
        }
    }

    const subseq = scoreOrderedSubsequence(q, field);
    return subseq > 0 ? subseq * weight : 0;
}

function scoreClauseOnEntry(clause, entryFields) {
    if (clause.type === 'orch') {
        return entryFields.kind === 'orch' ? 120 : 0;
    }
    if (clause.type === 'effort') {
        return entryFields.effortKey === clause.value ? 120 : 0;
    }

    const q = clause.value;
    const allowFuzzy = !clause.strict;
    let best = 0;
    best = Math.max(best, scoreTextAgainstField(q, entryFields.baseName, 1.0, allowFuzzy));
    best = Math.max(best, scoreTextAgainstField(q, entryFields.rawLabel, 0.95, false));
    best = Math.max(best, scoreTextAgainstField(q, entryFields.displayLabel, 0.92, false));
    best = Math.max(best, scoreTextAgainstField(q, entryFields.modelId, 0.85, allowFuzzy));
    best = Math.max(best, scoreTextAgainstField(q, entryFields.effortDisplay, 0.82, false));
    best = Math.max(best, scoreTextAgainstField(q, entryFields.effortKeyStr, 0.80, false));
    if (entryFields.orchPrefix) {
        best = Math.max(best, scoreTextAgainstField(q, entryFields.orchPrefix, 0.80, false));
    }
    if (entryFields.tagTitle) {
        best = Math.max(best, scoreTextAgainstField(q, entryFields.tagTitle, 0.70, false));
    }
    return best;
}

export function searchEntries(flatEntries, query, prefs = null) {
    const entries = Array.isArray(flatEntries) ? flatEntries : [];
    const normalizedPrefs = normalizePrefs(prefs);
    const pinnedSet = new Set(normalizedPrefs.pinned);
    const recentIndexMap = new Map();
    normalizedPrefs.recent.forEach((key, idx) => {
        recentIndexMap.set(key, idx);
    });

    const trimmed = String(query || '').trim();
    if (!trimmed) {
        return entries.slice();
    }

    // Normalize multi-word "extra high" before token splitting so "extra" + "high" never conflict
    const normalizedQuery = trimmed.replace(/\bextra\s+high\b/gi, 'xhigh');
    const rawTokens = normalizedQuery.split(/\s+/).filter(Boolean);
    const clauses = [];
    for (const tok of rawTokens) {
        const expanded = expandQueryToken(tok);
        for (const c of expanded) {
            clauses.push(c);
        }
    }
    if (clauses.length === 0) {
        return entries.slice();
    }

    const hasOrchIntent = clauses.some(
        (c) => c.type === 'orch' || (c.type === 'text' && c.value.length >= 2 && 'orchestrator'.startsWith(c.value))
    );

    const scored = [];
    for (const entry of entries) {
        const entryFields = {
            kind: entry.kind,
            effortKey: entry.effortKey,
            baseName: String(entry.baseName || '').toLowerCase(),
            rawLabel: String(entry.rawLabel || '').toLowerCase(),
            displayLabel: String(entry.displayLabel || '').toLowerCase(),
            modelId: String(entry.modelId || '').toLowerCase(),
            effortDisplay: String(entry.effortDisplay || '').toLowerCase(),
            effortKeyStr: String(entry.effortKey || '').toLowerCase(),
            orchPrefix: entry.kind === 'orch' ? 'orchestrator orch 编排' : '',
            tagTitle: String(entry.tagTitle || '').toLowerCase(),
        };

        let matchScore = 0;
        let allMatched = true;
        for (const clause of clauses) {
            const s = scoreClauseOnEntry(clause, entryFields);
            if (s <= 0) {
                allMatched = false;
                break;
            }
            matchScore += s;
        }
        if (!allMatched) continue;

        let tieBonus = 0;
        if (!hasOrchIntent && entry.kind === 'model') {
            tieBonus += 12;
        }
        if (pinnedSet.has(entry.key)) {
            tieBonus += 18;
        } else if (recentIndexMap.has(entry.key)) {
            tieBonus += 8 - recentIndexMap.get(entry.key) * 0.5;
        }
        if (entry.isLeavingSoon) {
            tieBonus -= 6;
        }
        if (entry.isZeroQuota) {
            tieBonus -= 8;
        }
        if (entry.disabled) {
            tieBonus -= 10;
        }

        scored.push({
            entry,
            totalScore: matchScore + tieBonus,
            matchScore,
            order: typeof entry.catalogOrder === 'number' ? entry.catalogOrder : 0,
        });
    }

    scored.sort((a, b) => {
        if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
        if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
        return a.order - b.order;
    });

    return scored.map((item) => item.entry);
}

// ============================================================================
// Persistence (localStorage, Safe & Deduplicated)
// ============================================================================

export function normalizePrefs(raw) {
    const obj = raw && typeof raw === 'object' ? raw : {};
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

export function loadPrefs(storage = null) {
    const store = storage || (typeof globalThis !== 'undefined' ? globalThis.localStorage : null);
    if (!store || typeof store.getItem !== 'function') {
        return { pinned: [], recent: [] };
    }
    try {
        const raw = store.getItem(PREFS_STORAGE_KEY);
        if (!raw) return { pinned: [], recent: [] };
        return normalizePrefs(JSON.parse(raw));
    } catch (_err) {
        return { pinned: [], recent: [] };
    }
}

export function savePrefs(prefs, storage = null) {
    const normalized = normalizePrefs(prefs);
    const store = storage || (typeof globalThis !== 'undefined' ? globalThis.localStorage : null);
    if (!store || typeof store.setItem !== 'function') {
        return normalized;
    }
    try {
        store.setItem(PREFS_STORAGE_KEY, JSON.stringify(normalized));
    } catch (_err) {
        // Ignore quota / private-mode storage errors
    }
    return normalized;
}

export function togglePinPref(prefs, entryKey) {
    const current = normalizePrefs(prefs);
    const key = String(entryKey || '').trim();
    if (!key) return current;
    const exists = current.pinned.includes(key);
    // Append new pins to the end; when already at MAX_PINNED, evict the oldest (first) entry.
    const nextPinned = exists
        ? current.pinned.filter((k) => k !== key)
        : [...current.pinned.filter((k) => k !== key), key].slice(-MAX_PINNED);
    return {
        pinned: nextPinned,
        recent: current.recent,
    };
}

/**
 * Reorder a pinned entry relative to another pinned entry by key.
 * Using key-relative insertion preserves any pinned keys that are temporarily
 * absent from the live catalog.
 */
export function reorderPinPref(prefs, fromKey, toKey, position = 'before') {
    const current = normalizePrefs(prefs);
    const src = String(fromKey || '').trim();
    const dst = String(toKey || '').trim();
    if (!src || !dst || src === dst) {
        return { pinned: current.pinned, recent: current.recent };
    }
    if (!current.pinned.includes(src) || !current.pinned.includes(dst)) {
        return { pinned: current.pinned, recent: current.recent };
    }
    const nextPinned = current.pinned.filter((k) => k !== src);
    const targetIdx = nextPinned.indexOf(dst);
    if (targetIdx < 0) {
        return { pinned: current.pinned, recent: current.recent };
    }
    const insertIdx = position === 'after' ? targetIdx + 1 : targetIdx;
    nextPinned.splice(insertIdx, 0, src);
    return {
        pinned: nextPinned,
        recent: current.recent,
    };
}

/**
 * Bug Fix Documentation (model_search_pin_reorder_151):
 * 1. Problem: In live downward dragging, `onPinDragPointerMove` applied
 *    `translateY(...)` to the dragged row BEFORE calling `getBoundingClientRect()`
 *    on all candidates. Because the dragged row appears earlier in DOM order
 *    when dragging downward and its transformed rect sat under `e.clientY`,
 *    hit-testing matched `fromKey` first, broke out of the loop, and cleared
 *    the drop indicator (upward dragging only worked because targets appeared earlier).
 * 2. Resolution: Snapshot untransformed plain `{ top, bottom, height }` rects once
 *    on drag activation (prior to any transform) and resolve drop targets through
 *    this pure helper, which excludes `fromKey` from hit-test candidates so self-overlap
 *    can never shadow real target rows.
 * 3. Caveat: Never re-read live transformed rects of the dragged element during
 *    pointermove hit-testing; keep `resolvePinDropTarget` paired with `reorderPinPref`
 *    to filter out visual no-op adjacent slots.
 */
export function resolvePinDropTarget(measuredRects, fromKey, clientY) {
    if (!Array.isArray(measuredRects) || measuredRects.length < 2) return null;
    if (typeof clientY !== 'number' || Number.isNaN(clientY)) return null;
    const src = String(fromKey || '').trim();
    const otherRects = measuredRects.filter(
        (item) => item && item.key && item.key !== src && item.rect &&
            typeof item.rect.top === 'number' && typeof item.rect.bottom === 'number'
    );
    if (otherRects.length === 0) return null;

    const first = otherRects[0];
    const last = otherRects[otherRects.length - 1];
    if (clientY < first.rect.top) {
        return { item: first, key: first.key, position: 'before' };
    }
    if (clientY > last.rect.bottom) {
        return { item: last, key: last.key, position: 'after' };
    }

    let matched = null;
    let position = 'before';
    let bestDist = Infinity;
    for (const item of otherRects) {
        const { rect } = item;
        const height = typeof rect.height === 'number' ? rect.height : (rect.bottom - rect.top);
        const mid = rect.top + height / 2;
        if (clientY >= rect.top && clientY <= rect.bottom) {
            matched = item;
            position = clientY < mid ? 'before' : 'after';
            break;
        }
        const dist = Math.abs(clientY - mid);
        if (dist < bestDist) {
            bestDist = dist;
            matched = item;
            position = clientY < mid ? 'before' : 'after';
        }
    }

    return matched ? { item: matched, key: matched.key, position } : null;
}

export function recordRecentPref(prefs, entryKey) {
    const current = normalizePrefs(prefs);
    const key = String(entryKey || '').trim();
    if (!key) return current;
    const nextRecent = [key, ...current.recent.filter((k) => k !== key)].slice(0, MAX_RECENT);
    return {
        pinned: current.pinned,
        recent: nextRecent,
    };
}

/**
 * Bug Fix (model_search_disk_persistence_101):
 * 1. Problem fixed: Antigravity Language Server binds a new dynamic local port
 *    (`https://127.0.0.1:<port>`) on every launch. Because `localStorage` is Origin-scoped
 *    (scheme + host + port), starred (`pinned`) and recent (`recent`) model preferences were
 *    isolated to the dead previous port's Origin and lost after every restart.
 * 2. Resolution: Dual-layer persistence pairing `localStorage` as an instant L1 cache with
 *    atomic disk storage (`~/.gemini/antigravity/model_search_prefs.json`) served by the
 *    TaiChi Node worker (`model_search_prefs_api`). Includes automatic one-time migration from
 *    `localStorage` to disk when the disk file does not exist yet, plus a `prefsMutationSeq`
 *    sequence guard so in-flight hydration cannot overwrite newer user pin/select mutations.
 * 3. Caveat: Never rely solely on renderer `localStorage` for cross-restart persistent state
 *    in Antigravity; keep `MAX_PINNED`/`MAX_RECENT` and `normalizePrefs` aligned with the worker.
 */
export const MODEL_SEARCH_PREFS_API_ENDPOINT =
    'http://127.0.0.1:9216/api/script/apps/com.google.antigravity/worker/model_search_prefs_api';

export function encodePrefsPayloadB64Url(prefs) {
    const normalized = normalizePrefs(prefs);
    const jsonStr = JSON.stringify(normalized);
    const bytes = new TextEncoder().encode(jsonStr);
    let binary = '';
    const chunkLen = 8192;
    for (let i = 0; i < bytes.length; i += chunkLen) {
        const slice = bytes.subarray(i, Math.min(i + chunkLen, bytes.length));
        for (let j = 0; j < slice.length; j++) {
            binary += String.fromCharCode(slice[j]);
        }
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function fetchRemotePrefs(fetchImpl = globalThis.fetch) {
    if (typeof fetchImpl !== 'function') {
        return { ok: false, exists: false, prefs: { pinned: [], recent: [] } };
    }
    try {
        const url = `${MODEL_SEARCH_PREFS_API_ENDPOINT}?action=get&nocache=1&_t=${Date.now()}`;
        const res = await fetchImpl(url);
        if (!res || !res.ok) {
            return { ok: false, exists: false, prefs: { pinned: [], recent: [] } };
        }
        const data = await res.json();
        if (!data || data.success !== true) {
            return { ok: false, exists: false, prefs: { pinned: [], recent: [] } };
        }
        return {
            ok: true,
            exists: Boolean(data.exists),
            prefs: normalizePrefs(data.prefs),
        };
    } catch (_err) {
        return { ok: false, exists: false, prefs: { pinned: [], recent: [] } };
    }
}

export async function saveRemotePrefs(prefs, fetchImpl = globalThis.fetch) {
    const normalized = normalizePrefs(prefs);
    if (typeof fetchImpl !== 'function') {
        return { ok: false, prefs: normalized };
    }
    try {
        const payloadB64 = encodePrefsPayloadB64Url(normalized);
        const url = `${MODEL_SEARCH_PREFS_API_ENDPOINT}?action=save&nocache=1&_t=${Date.now()}&payload_b64=${encodeURIComponent(payloadB64)}`;
        const res = await fetchImpl(url);
        if (!res || !res.ok) {
            return { ok: false, prefs: normalized };
        }
        const data = await res.json();
        if (!data || data.success !== true) {
            return { ok: false, prefs: normalized };
        }
        return {
            ok: true,
            prefs: normalizePrefs(data.prefs || normalized),
        };
    } catch (_err) {
        return { ok: false, prefs: normalized };
    }
}

// ============================================================================
// React Fiber Extraction & Official Selection Bridge
// ============================================================================

export function getLatestCommittedFiber(domEl) {
    if (!domEl || typeof domEl !== 'object') return null;
    const fiberKey = Object.keys(domEl).find((k) => k.startsWith('__reactFiber$'));
    if (!fiberKey) return null;
    const fiber = domEl[fiberKey];
    if (!fiber) return null;

    let root = fiber;
    let guard = 0;
    while (root.return && guard < 300) {
        root = root.return;
        guard++;
    }

    const currentHostRoot = root?.stateNode?.current;
    if (currentHostRoot && root !== currentHostRoot && fiber.alternate) {
        return fiber.alternate;
    }
    return fiber;
}

export function extractModelSelectorProvider(triggerEl) {
    let curr = getLatestCommittedFiber(triggerEl);
    for (let depth = 0; depth < 35 && curr; depth++, curr = curr.return) {
        const mp = curr.memoizedProps;
        if (!mp || typeof mp !== 'object') continue;
        if (
            mp.value &&
            typeof mp.value === 'object' &&
            typeof mp.value.setSelectedModel === 'function' &&
            Array.isArray(mp.value.modelOptions)
        ) {
            return mp.value;
        }
        if (
            typeof mp.setSelectedModel === 'function' &&
            Array.isArray(mp.modelOptions)
        ) {
            return mp;
        }
    }
    return null;
}

export function extractCloudCodeService(rootElArg = null) {
    const rootEl = rootElArg || (typeof document !== 'undefined' ? document.getElementById('root') : null);
    if (!rootEl || typeof rootEl !== 'object') return null;
    const containerKey = Object.keys(rootEl).find((k) => k.startsWith('__reactContainer$'));
    if (!containerKey) return null;

    const startFiber = rootEl[containerKey];
    if (!startFiber) return null;

    const queue = [startFiber];
    let visited = 0;

    while (queue.length > 0 && visited < 400) {
        const curr = queue.shift();
        visited++;
        if (!curr) continue;

        const mp = curr.memoizedProps;
        if (mp && typeof mp === 'object') {
            const candidate =
                mp.services?.core?.cloudCodeService ||
                mp.value?.core?.cloudCodeService ||
                mp.cloudCodeService ||
                null;
            if (candidate && typeof candidate.retrieveUserQuotaSummary === 'function') {
                return candidate;
            }
        }

        if (curr.child) queue.push(curr.child);
        if (curr.sibling) queue.push(curr.sibling);
    }

    return null;
}

export function selectCatalogEntry(provider, entry, catalog = null) {
    if (!provider || !entry) {
        return { ok: false, reason: 'invalid_args' };
    }
    if (provider.lockedReason) {
        return { ok: false, reason: 'locked', lockedReason: String(provider.lockedReason) };
    }
    if (entry.disabled) {
        return { ok: false, reason: 'disabled' };
    }

    if (entry.kind === 'orch') {
        const canonical =
            entry.canonicalOrchestratorOption ||
            catalog?.canonicalOrchestratorOption ||
            findCanonicalOrchestratorOption(provider);
        if (!canonical) {
            return { ok: false, reason: 'missing_orchestrator_option' };
        }
        if (typeof provider.orchestratorPick?.select === 'function') {
            provider.orchestratorPick.select(entry.option.value);
        }
        if (typeof provider.setSelectedModel === 'function') {
            provider.setSelectedModel(canonical);
        }
        return { ok: true, kind: 'orch', key: entry.key };
    }

    if (typeof provider.setSelectedModel === 'function') {
        provider.setSelectedModel(entry.option);
        return { ok: true, kind: 'model', key: entry.key };
    }
    return { ok: false, reason: 'missing_callback' };
}

// ============================================================================
// SVG Icon Builders (Crisp 14x14 / 13x13 Vector Icons)
// ============================================================================

function createSvgIcon(size, className, childrenSpec) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (className) svg.setAttribute('class', className);

    for (const spec of childrenSpec) {
        const el = document.createElementNS(SVG_NS, spec.tag);
        for (const [attr, val] of Object.entries(spec.attrs)) {
            el.setAttribute(attr, String(val));
        }
        svg.appendChild(el);
    }
    return svg;
}

function createGaugeIconSvg(size = 14, className = '') {
    return createSvgIcon(size, className, [
        { tag: 'path', attrs: { d: 'm12 14 4-4' } },
        { tag: 'path', attrs: { d: 'M3.34 19a10 10 0 1 1 17.32 0' } },
    ]);
}

function createNativeMenuIconSvg(size = 14, className = '') {
    return createSvgIcon(size, className, [
        { tag: 'path', attrs: { d: 'M4 7h16' } },
        { tag: 'path', attrs: { d: 'M4 12h16' } },
        { tag: 'path', attrs: { d: 'M4 17h16' } },
    ]);
}

function createRefreshIconSvg(size = 13, className = '') {
    return createSvgIcon(size, className, [
        { tag: 'path', attrs: { d: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8' } },
        { tag: 'path', attrs: { d: 'M21 3v5h-5' } },
    ]);
}

function createGripDotsSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '10');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 10 12');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    const coords = [
        [3, 2.5], [7, 2.5],
        [3, 6], [7, 6],
        [3, 9.5], [7, 9.5],
    ];
    for (const [cx, cy] of coords) {
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('cx', String(cx));
        dot.setAttribute('cy', String(cy));
        dot.setAttribute('r', '1.05');
        svg.appendChild(dot);
    }
    return svg;
}

function createCloseIconSvg(size = 14, className = '') {
    return createSvgIcon(size, className, [
        { tag: 'path', attrs: { d: 'M18 6 6 18' } },
        { tag: 'path', attrs: { d: 'm6 6 12 12' } },
    ]);
}

// ============================================================================
// Browser UI & Runtime Integration (Mixed Recent + Two Collapsible Groups + Quota Window)
// ============================================================================

function buildStylesheetText() {
    return `
        @keyframes leviosa-lmq-spin {
            from { transform: rotate(0deg); }
            to { transform: rotate(360deg); }
        }

        #${OVERLAY_ID} {
            position: fixed !important;
            z-index: 999999 !important;
            width: 376px !important;
            max-width: calc(100vw - 24px) !important;
            height: auto !important;
            max-height: min(400px, calc(100vh - 32px)) !important;
            display: none;
            flex-direction: column !important;
            overflow: hidden !important;
            box-sizing: border-box !important;
            border-radius: 11px !important;
            background: rgba(22, 23, 28, 0.94) !important;
            background-color: rgba(22, 23, 28, 0.94) !important;
            backdrop-filter: blur(22px) saturate(160%) !important;
            -webkit-backdrop-filter: blur(22px) saturate(160%) !important;
            border: 1px solid rgba(255, 255, 255, 0.12) !important;
            box-shadow: 0 18px 48px rgba(0, 0, 0, 0.60), 0 0 0 1px rgba(0, 0, 0, 0.35) !important;
            color: #f1f5f9 !important;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif !important;
            font-size: 12px !important;
            line-height: 1.3 !important;
            user-select: none !important;
            -webkit-user-select: none !important;
        }
        #${OVERLAY_ID}[data-open="true"] {
            display: flex !important;
        }
        #${OVERLAY_ID} * {
            box-sizing: border-box !important;
        }

        /* Placement-aware vertical ordering (3 clean blocks, search closest to trigger) */
        #${OVERLAY_ID}[data-placement="above"] .lms-locked-banner {
            order: 1 !important;
            border-top: none !important;
            border-bottom: 1px solid rgba(245, 158, 11, 0.28) !important;
        }
        #${OVERLAY_ID}[data-placement="above"] .lms-body {
            order: 2 !important;
        }
        #${OVERLAY_ID}[data-placement="above"] .lms-header {
            order: 3 !important;
            border-top: 1px solid rgba(255, 255, 255, 0.08) !important;
            border-bottom: none !important;
        }

        #${OVERLAY_ID}[data-placement="below"] .lms-header {
            order: 1 !important;
            border-top: none !important;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08) !important;
        }
        #${OVERLAY_ID}[data-placement="below"] .lms-locked-banner {
            order: 2 !important;
            border-top: none !important;
            border-bottom: 1px solid rgba(245, 158, 11, 0.28) !important;
        }
        #${OVERLAY_ID}[data-placement="below"] .lms-body {
            order: 3 !important;
        }

        /* Single Compact Search Bar (38px, anchored directly adjacent to trigger) */
        #${OVERLAY_ID} .lms-header {
            display: flex !important;
            align-items: center !important;
            gap: 5px !important;
            padding: 5px 8px !important;
            background: rgba(255, 255, 255, 0.025) !important;
            background-color: rgba(255, 255, 255, 0.025) !important;
            flex: 0 0 auto !important;
        }
        #${OVERLAY_ID} .lms-search-wrap {
            position: relative !important;
            flex: 1 1 auto !important;
            min-width: 0 !important;
            display: flex !important;
            align-items: center !important;
        }
        #${OVERLAY_ID} .lms-search-icon {
            position: absolute !important;
            left: 8px !important;
            width: 12.5px !important;
            height: 12.5px !important;
            color: rgba(148, 163, 184, 0.8) !important;
            pointer-events: none !important;
        }
        #${OVERLAY_ID} input.lms-search-input {
            width: 100% !important;
            height: 28px !important;
            padding: 0 24px 0 26px !important;
            border-radius: 7px !important;
            background: rgba(255, 255, 255, 0.065) !important;
            background-color: rgba(255, 255, 255, 0.065) !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
            border: 1px solid rgba(255, 255, 255, 0.11) !important;
            color: #f8fafc !important;
            font-size: 12px !important;
            outline: none !important;
            box-shadow: none !important;
            transition: border-color 0.14s ease, background-color 0.14s ease !important;
        }
        #${OVERLAY_ID} input.lms-search-input::placeholder {
            color: rgba(148, 163, 184, 0.65) !important;
        }
        #${OVERLAY_ID} input.lms-search-input:focus {
            background: rgba(255, 255, 255, 0.095) !important;
            background-color: rgba(255, 255, 255, 0.095) !important;
            border-color: rgba(56, 189, 248, 0.55) !important;
            box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.16) !important;
        }
        #${OVERLAY_ID} button.lms-clear-btn {
            position: absolute !important;
            right: 5px !important;
            width: 17px !important;
            height: 17px !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 50% !important;
            background: rgba(148, 163, 184, 0.24) !important;
            background-color: rgba(148, 163, 184, 0.24) !important;
            color: #e2e8f0 !important;
            font-size: 12px !important;
            line-height: 1 !important;
            display: none;
            align-items: center !important;
            justify-content: center !important;
            cursor: pointer !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
        }
        #${OVERLAY_ID} button.lms-clear-btn[data-visible="true"] {
            display: inline-flex !important;
        }
        #${OVERLAY_ID} button.lms-clear-btn:hover {
            background: rgba(148, 163, 184, 0.40) !important;
            background-color: rgba(148, 163, 184, 0.40) !important;
            color: #ffffff !important;
        }
        #${OVERLAY_ID} button.lms-icon-btn {
            flex-shrink: 0 !important;
            width: 28px !important;
            height: 28px !important;
            padding: 0 !important;
            border-radius: 7px !important;
            background: rgba(255, 255, 255, 0.055) !important;
            background-color: rgba(255, 255, 255, 0.055) !important;
            border: 1px solid rgba(255, 255, 255, 0.11) !important;
            color: rgba(203, 213, 225, 0.88) !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            cursor: pointer !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease !important;
        }
        #${OVERLAY_ID} button.lms-icon-btn:hover {
            background: rgba(255, 255, 255, 0.13) !important;
            background-color: rgba(255, 255, 255, 0.13) !important;
            border-color: rgba(255, 255, 255, 0.24) !important;
            color: #ffffff !important;
        }
        #${OVERLAY_ID} button.lms-icon-btn.lms-quota-btn:hover {
            border-color: rgba(56, 189, 248, 0.45) !important;
            color: #7dd3fc !important;
        }
        #${OVERLAY_ID} button.lms-icon-btn.lms-quota-btn[data-active="true"] {
            background: rgba(56, 189, 248, 0.18) !important;
            background-color: rgba(56, 189, 248, 0.18) !important;
            border-color: rgba(56, 189, 248, 0.48) !important;
            color: #bae6fd !important;
        }
        #${OVERLAY_ID} button.lms-icon-btn.lms-quota-btn[data-active="true"]:hover {
            background: rgba(56, 189, 248, 0.26) !important;
            background-color: rgba(56, 189, 248, 0.26) !important;
            border-color: rgba(125, 211, 252, 0.68) !important;
            color: #f0f9ff !important;
        }

        /* Locked Banner */
        #${OVERLAY_ID} .lms-locked-banner {
            display: none;
            align-items: center !important;
            gap: 6px !important;
            padding: 5px 9px !important;
            background: rgba(245, 158, 11, 0.14) !important;
            background-color: rgba(245, 158, 11, 0.14) !important;
            color: #fcd34d !important;
            font-size: 11px !important;
            font-weight: 500 !important;
            flex: 0 0 auto !important;
        }
        #${OVERLAY_ID} .lms-locked-banner[data-visible="true"] {
            display: flex !important;
        }

        /* Compact Scrollable Body */
        #${OVERLAY_ID} .lms-body {
            flex: 0 1 auto !important;
            min-height: 0 !important;
            overflow-y: auto !important;
            overflow-x: hidden !important;
            padding: 4px 5px !important;
            background: transparent !important;
        }
        #${OVERLAY_ID} .lms-body::-webkit-scrollbar {
            width: 5px !important;
        }
        #${OVERLAY_ID} .lms-body::-webkit-scrollbar-track {
            background: transparent !important;
        }
        #${OVERLAY_ID} .lms-body::-webkit-scrollbar-thumb {
            background: rgba(148, 163, 184, 0.26) !important;
            border-radius: 999px !important;
        }
        #${OVERLAY_ID} .lms-body::-webkit-scrollbar-thumb:hover {
            background: rgba(148, 163, 184, 0.44) !important;
        }

        /* Compact Section Headers */
        #${OVERLAY_ID} .lms-section {
            display: flex !important;
            flex-direction: column !important;
            gap: 1px !important;
        }
        #${OVERLAY_ID} .lms-section-header {
            display: flex !important;
            align-items: center !important;
            justify-content: space-between !important;
            gap: 8px !important;
            padding: 3px 6px 2px !important;
            font-size: 10px !important;
            font-weight: 600 !important;
            letter-spacing: 0.04em !important;
            color: rgba(148, 163, 184, 0.78) !important;
            text-transform: uppercase !important;
        }
        #${OVERLAY_ID} .lms-section-sub {
            font-size: 10px !important;
            font-weight: 500 !important;
            letter-spacing: 0 !important;
            text-transform: none !important;
            color: #c084fc !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
            max-width: 190px !important;
            flex-shrink: 1 !important;
        }

        /* Unified Collapsible All-Models Bar (Top Section, Default Collapsed, Multi-Select Filter Chips) */
        #${OVERLAY_ID} .lms-all-models-group {
            margin-bottom: 4px !important;
            padding-bottom: 4px !important;
            border-bottom: 1px solid rgba(255, 255, 255, 0.07) !important;
            display: flex !important;
            flex-direction: column !important;
            gap: 2px !important;
        }
        #${OVERLAY_ID} .lms-collapse-bar {
            height: 28px !important;
            padding: 0 5px 0 3px !important;
            border: 1px solid rgba(255, 255, 255, 0.05) !important;
            border-radius: 6px !important;
            background: rgba(255, 255, 255, 0.028) !important;
            background-color: rgba(255, 255, 255, 0.028) !important;
            display: flex !important;
            align-items: center !important;
            justify-content: space-between !important;
            gap: 6px !important;
            transition: background-color 0.12s ease, border-color 0.12s ease !important;
        }
        #${OVERLAY_ID} .lms-collapse-bar:hover {
            background: rgba(255, 255, 255, 0.055) !important;
            background-color: rgba(255, 255, 255, 0.055) !important;
            border-color: rgba(255, 255, 255, 0.09) !important;
        }
        #${OVERLAY_ID} button.lms-collapse-toggle {
            flex: 1 1 auto !important;
            min-width: 0 !important;
            height: 26px !important;
            padding: 0 5px !important;
            border: none !important;
            border-radius: 5px !important;
            background: transparent !important;
            background-color: transparent !important;
            color: rgba(148, 163, 184, 0.92) !important;
            font-size: 11px !important;
            font-weight: 500 !important;
            line-height: 1 !important;
            display: flex !important;
            align-items: center !important;
            justify-content: flex-start !important;
            gap: 4px !important;
            cursor: pointer !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            white-space: nowrap !important;
            transition: color 0.12s ease !important;
        }
        #${OVERLAY_ID} button.lms-collapse-toggle:hover {
            background: transparent !important;
            background-color: transparent !important;
            color: #f8fafc !important;
        }
        #${OVERLAY_ID} button.lms-collapse-toggle[aria-expanded="true"] {
            color: #e2e8f0 !important;
        }
        #${OVERLAY_ID} .lms-filter-tags {
            display: inline-flex !important;
            align-items: center !important;
            gap: 4px !important;
            flex-shrink: 0 !important;
        }
        #${OVERLAY_ID} button.lms-filter-tag {
            height: 20px !important;
            padding: 0 7px !important;
            border-radius: 999px !important;
            font-size: 10px !important;
            font-weight: 600 !important;
            line-height: 1 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            cursor: pointer !important;
            white-space: nowrap !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease !important;
        }
        #${OVERLAY_ID} button.lms-filter-tag[aria-pressed="false"] {
            background: rgba(255, 255, 255, 0.04) !important;
            background-color: rgba(255, 255, 255, 0.04) !important;
            border: 1px solid rgba(255, 255, 255, 0.10) !important;
            color: #64748b !important;
        }
        #${OVERLAY_ID} button.lms-filter-tag[aria-pressed="false"]:hover {
            background: rgba(255, 255, 255, 0.09) !important;
            background-color: rgba(255, 255, 255, 0.09) !important;
            border-color: rgba(255, 255, 255, 0.18) !important;
            color: #cbd5e1 !important;
        }
        #${OVERLAY_ID} button.lms-filter-tag[data-filter="single"][aria-pressed="true"] {
            background: rgba(56, 189, 248, 0.18) !important;
            background-color: rgba(56, 189, 248, 0.18) !important;
            border: 1px solid rgba(56, 189, 248, 0.42) !important;
            color: #bae6fd !important;
        }
        #${OVERLAY_ID} button.lms-filter-tag[data-filter="single"][aria-pressed="true"]:hover {
            background: rgba(56, 189, 248, 0.28) !important;
            background-color: rgba(56, 189, 248, 0.28) !important;
            border-color: rgba(125, 211, 252, 0.60) !important;
            color: #f0f9ff !important;
        }
        #${OVERLAY_ID} button.lms-filter-tag[data-filter="orch"][aria-pressed="true"] {
            background: rgba(168, 85, 247, 0.20) !important;
            background-color: rgba(168, 85, 247, 0.20) !important;
            border: 1px solid rgba(168, 85, 247, 0.45) !important;
            color: #e9d5ff !important;
        }
        #${OVERLAY_ID} button.lms-filter-tag[data-filter="orch"][aria-pressed="true"]:hover {
            background: rgba(168, 85, 247, 0.30) !important;
            background-color: rgba(168, 85, 247, 0.30) !important;
            border-color: rgba(192, 132, 252, 0.65) !important;
            color: #faf5ff !important;
        }
        #${OVERLAY_ID} .lms-group-list {
            display: flex !important;
            flex-direction: column !important;
            gap: 1px !important;
            padding: 2px 0 2px !important;
        }
        #${OVERLAY_ID} .lms-filter-empty {
            padding: 10px 8px !important;
            text-align: center !important;
            font-size: 11px !important;
            color: rgba(148, 163, 184, 0.72) !important;
        }

        /* Compact Model Rows (~26px) */
        #${OVERLAY_ID} .lms-row {
            display: flex !important;
            align-items: center !important;
            justify-content: space-between !important;
            gap: 6px !important;
            min-height: 26px !important;
            padding: 2px 6px !important;
            border-radius: 6px !important;
            background: transparent !important;
            background-color: transparent !important;
            border: 1px solid transparent !important;
            box-shadow: none !important;
            color: #e2e8f0 !important;
            cursor: pointer !important;
            transition: background-color 0.1s ease, border-color 0.1s ease !important;
        }
        #${OVERLAY_ID} .lms-row:hover {
            background: rgba(255, 255, 255, 0.065) !important;
            background-color: rgba(255, 255, 255, 0.065) !important;
            border-color: rgba(255, 255, 255, 0.06) !important;
        }
        #${OVERLAY_ID} .lms-row.lms-row-active {
            background: rgba(56, 189, 248, 0.085) !important;
            background-color: rgba(56, 189, 248, 0.085) !important;
            border-color: rgba(56, 189, 248, 0.22) !important;
        }
        #${OVERLAY_ID} .lms-row.lms-row-focused {
            background: rgba(56, 189, 248, 0.14) !important;
            background-color: rgba(56, 189, 248, 0.14) !important;
            border-color: rgba(56, 189, 248, 0.42) !important;
            box-shadow: inset 0 0 0 1px rgba(56, 189, 248, 0.16) !important;
        }
        #${OVERLAY_ID} .lms-row.lms-row-disabled,
        #${OVERLAY_ID}[data-locked="true"] .lms-row {
            cursor: not-allowed !important;
        }
        #${OVERLAY_ID} .lms-row.lms-row-disabled {
            opacity: 0.48 !important;
        }
        #${OVERLAY_ID} .lms-row-left {
            display: flex !important;
            align-items: center !important;
            gap: 5px !important;
            min-width: 0 !important;
            flex: 1 1 auto !important;
        }
        #${OVERLAY_ID} .lms-row-right {
            display: flex !important;
            align-items: center !important;
            gap: 3px !important;
            flex-shrink: 0 !important;
        }
        #${OVERLAY_ID} button.lms-pin-btn {
            width: 18px !important;
            height: 18px !important;
            padding: 0 !important;
            flex-shrink: 0 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            border: none !important;
            border-radius: 4px !important;
            background: transparent !important;
            background-color: transparent !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            color: rgba(148, 163, 184, 0.40) !important;
            font-size: 12px !important;
            line-height: 1 !important;
            cursor: pointer !important;
            transition: color 0.12s ease, background-color 0.12s ease !important;
        }
        #${OVERLAY_ID} .lms-row:hover button.lms-pin-btn {
            color: rgba(203, 213, 225, 0.72) !important;
        }
        #${OVERLAY_ID} button.lms-pin-btn:hover {
            background: rgba(255, 255, 255, 0.10) !important;
            background-color: rgba(255, 255, 255, 0.10) !important;
            color: #fde68a !important;
        }
        #${OVERLAY_ID} button.lms-pin-btn[data-pinned="true"] {
            color: #fbbf24 !important;
        }
        #${OVERLAY_ID} .lms-section[data-pin-dragging="true"] {
            cursor: grabbing !important;
            user-select: none !important;
        }
        #${OVERLAY_ID} button.lms-drag-handle {
            width: 12px !important;
            height: 18px !important;
            padding: 0 !important;
            margin-left: -2px !important;
            flex-shrink: 0 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            border: none !important;
            border-radius: 3px !important;
            background: transparent !important;
            background-color: transparent !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            color: rgba(148, 163, 184, 0.78) !important;
            opacity: 0.16 !important;
            cursor: grab !important;
            touch-action: none !important;
            transition: opacity 0.12s ease, color 0.12s ease, background-color 0.12s ease !important;
        }
        #${OVERLAY_ID} .lms-row:hover button.lms-drag-handle {
            opacity: 0.85 !important;
            color: rgba(203, 213, 225, 0.90) !important;
        }
        #${OVERLAY_ID} button.lms-drag-handle:hover {
            opacity: 1 !important;
            color: #f8fafc !important;
            background: rgba(255, 255, 255, 0.10) !important;
            background-color: rgba(255, 255, 255, 0.10) !important;
        }
        #${OVERLAY_ID} .lms-row.lms-row-dragging {
            opacity: 0.78 !important;
            background: rgba(56, 189, 248, 0.12) !important;
            background-color: rgba(56, 189, 248, 0.12) !important;
            border-color: rgba(56, 189, 248, 0.36) !important;
            position: relative !important;
            z-index: 4 !important;
            pointer-events: none !important;
        }
        #${OVERLAY_ID} .lms-row.lms-row-dragging button.lms-drag-handle {
            opacity: 1 !important;
            color: #38bdf8 !important;
            cursor: grabbing !important;
        }
        #${OVERLAY_ID} .lms-section[data-pin-dragging="true"] button.lms-drag-handle {
            cursor: grabbing !important;
        }
        #${OVERLAY_ID} .lms-row.lms-drop-before {
            box-shadow: inset 0 2px 0 0 rgba(56, 189, 248, 0.95) !important;
        }
        #${OVERLAY_ID} .lms-row.lms-drop-after {
            box-shadow: inset 0 -2px 0 0 rgba(56, 189, 248, 0.95) !important;
        }
        #${OVERLAY_ID} .lms-row-name {
            color: #f1f5f9 !important;
            font-size: 12px !important;
            font-weight: 500 !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
            min-width: 0 !important;
        }
        #${OVERLAY_ID} .lms-badge {
            flex-shrink: 0 !important;
            padding: 0.5px 4px !important;
            border-radius: 4px !important;
            font-size: 9px !important;
            font-weight: 600 !important;
            line-height: 1.35 !important;
            white-space: nowrap !important;
            border: 1px solid transparent !important;
        }
        #${OVERLAY_ID} .lms-badge-orch {
            background: rgba(168, 85, 247, 0.18) !important;
            border-color: rgba(168, 85, 247, 0.34) !important;
            color: #d8b4fe !important;
        }
        #${OVERLAY_ID} .lms-badge-new {
            background: rgba(34, 197, 94, 0.16) !important;
            border-color: rgba(34, 197, 94, 0.32) !important;
            color: #4ade80 !important;
        }
        #${OVERLAY_ID} .lms-badge-leaving {
            background: rgba(245, 158, 11, 0.14) !important;
            border-color: rgba(245, 158, 11, 0.30) !important;
            color: #fbbf24 !important;
        }
        #${OVERLAY_ID} .lms-badge-default {
            background: rgba(148, 163, 184, 0.15) !important;
            border-color: rgba(148, 163, 184, 0.28) !important;
            color: #cbd5e1 !important;
        }
        #${OVERLAY_ID} .lms-badge-quota-zero {
            background: rgba(239, 68, 68, 0.16) !important;
            border-color: rgba(239, 68, 68, 0.34) !important;
            color: #f87171 !important;
        }
        #${OVERLAY_ID} .lms-badge-quota-low {
            background: rgba(245, 158, 11, 0.15) !important;
            border-color: rgba(245, 158, 11, 0.32) !important;
            color: #fbbf24 !important;
        }
        #${OVERLAY_ID} .lms-pill-group {
            display: inline-flex !important;
            align-items: center !important;
            gap: 2.5px !important;
        }
        #${OVERLAY_ID} button.lms-effort-pill {
            min-width: 23px !important;
            height: 20px !important;
            padding: 0 5px !important;
            border-radius: 5px !important;
            background: rgba(255, 255, 255, 0.055) !important;
            background-color: rgba(255, 255, 255, 0.055) !important;
            border: 1px solid rgba(255, 255, 255, 0.10) !important;
            color: #cbd5e1 !important;
            font-size: 10px !important;
            font-weight: 600 !important;
            line-height: 1 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            cursor: pointer !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            transition: background-color 0.1s ease, border-color 0.1s ease, color 0.1s ease, box-shadow 0.1s ease !important;
        }
        #${OVERLAY_ID} button.lms-effort-pill:hover {
            background: rgba(255, 255, 255, 0.14) !important;
            background-color: rgba(255, 255, 255, 0.14) !important;
            border-color: rgba(255, 255, 255, 0.26) !important;
            color: #ffffff !important;
        }
        #${OVERLAY_ID} button.lms-effort-pill.lms-effort-pill-active {
            background: rgba(56, 189, 248, 0.24) !important;
            background-color: rgba(56, 189, 248, 0.24) !important;
            border-color: rgba(56, 189, 248, 0.72) !important;
            color: #e0f2fe !important;
            box-shadow: 0 0 8px rgba(56, 189, 248, 0.28) !important;
        }
        #${OVERLAY_ID} button.lms-effort-pill.lms-effort-pill-active:hover {
            background: rgba(56, 189, 248, 0.34) !important;
            background-color: rgba(56, 189, 248, 0.34) !important;
            border-color: rgba(125, 211, 252, 0.90) !important;
            color: #ffffff !important;
        }
        #${OVERLAY_ID} button.lms-effort-pill.lms-effort-pill-focused {
            box-shadow: 0 0 0 1.5px rgba(248, 250, 252, 0.88) !important;
            border-color: rgba(248, 250, 252, 0.88) !important;
            color: #ffffff !important;
        }
        #${OVERLAY_ID} button.lms-effort-pill.lms-effort-pill-dim,
        #${OVERLAY_ID}[data-locked="true"] button.lms-effort-pill {
            opacity: 0.45 !important;
        }
        #${OVERLAY_ID}[data-locked="true"] button.lms-effort-pill {
            cursor: not-allowed !important;
        }
        #${OVERLAY_ID} .lms-search-effort-badge {
            flex-shrink: 0 !important;
            padding: 1.5px 6px !important;
            border-radius: 5px !important;
            font-size: 10px !important;
            font-weight: 600 !important;
            background: rgba(255, 255, 255, 0.08) !important;
            border: 1px solid rgba(255, 255, 255, 0.14) !important;
            color: #e2e8f0 !important;
            white-space: nowrap !important;
        }
        #${OVERLAY_ID} .lms-search-effort-badge[data-effort="xhigh"] {
            background: rgba(168, 85, 247, 0.18) !important;
            border-color: rgba(168, 85, 247, 0.36) !important;
            color: #e9d5ff !important;
        }
        #${OVERLAY_ID} .lms-search-effort-badge[data-effort="high"] {
            background: rgba(56, 189, 248, 0.16) !important;
            border-color: rgba(56, 189, 248, 0.34) !important;
            color: #bae6fd !important;
        }
        #${OVERLAY_ID} .lms-search-effort-badge[data-effort="medium"] {
            background: rgba(148, 163, 184, 0.15) !important;
            border-color: rgba(148, 163, 184, 0.30) !important;
            color: #cbd5e1 !important;
        }
        #${OVERLAY_ID} .lms-search-effort-badge[data-effort="low"] {
            background: rgba(100, 116, 139, 0.14) !important;
            border-color: rgba(100, 116, 139, 0.26) !important;
            color: #94a3b8 !important;
        }
        #${OVERLAY_ID} .lms-check {
            color: #38bdf8 !important;
            font-size: 12px !important;
            font-weight: 700 !important;
            line-height: 1 !important;
            flex-shrink: 0 !important;
            margin-left: 2px !important;
        }
        #${OVERLAY_ID} .lms-empty {
            padding: 18px 12px !important;
            text-align: center !important;
            color: rgba(148, 163, 184, 0.8) !important;
            font-size: 11.5px !important;
        }

        /* ===================================================================
           Compact Native-Styled Quota Popover (#leviosa-model-quota-overlay)
           =================================================================== */
        #${QUOTA_OVERLAY_ID} {
            position: fixed !important;
            z-index: 999999 !important;
            width: 256px !important;
            max-width: calc(100vw - 24px) !important;
            height: auto !important;
            max-height: min(320px, calc(100vh - 32px)) !important;
            display: none;
            flex-direction: column !important;
            overflow: hidden !important;
            box-sizing: border-box !important;
            border-radius: 10px !important;
            background: rgba(22, 23, 28, 0.95) !important;
            background-color: rgba(22, 23, 28, 0.95) !important;
            backdrop-filter: blur(22px) saturate(160%) !important;
            -webkit-backdrop-filter: blur(22px) saturate(160%) !important;
            border: 1px solid rgba(255, 255, 255, 0.12) !important;
            box-shadow: 0 16px 42px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(0, 0, 0, 0.35) !important;
            color: #f1f5f9 !important;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif !important;
            font-size: 12px !important;
            line-height: 1.35 !important;
            user-select: none !important;
            -webkit-user-select: none !important;
        }
        #${QUOTA_OVERLAY_ID}[data-open="true"] {
            display: flex !important;
        }
        #${QUOTA_OVERLAY_ID} * {
            box-sizing: border-box !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-header {
            display: flex !important;
            align-items: center !important;
            justify-content: space-between !important;
            gap: 6px !important;
            height: 30px !important;
            padding: 4px 8px !important;
            border-bottom: 1px solid rgba(255, 255, 255, 0.07) !important;
            background: rgba(255, 255, 255, 0.02) !important;
            background-color: rgba(255, 255, 255, 0.02) !important;
            flex: 0 0 auto !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-header-left {
            display: flex !important;
            align-items: center !important;
            gap: 5px !important;
            color: #f8fafc !important;
            font-size: 11.5px !important;
            font-weight: 600 !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-header-icon {
            color: #38bdf8 !important;
            flex-shrink: 0 !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-header-actions {
            display: flex !important;
            align-items: center !important;
            gap: 2px !important;
            flex-shrink: 0 !important;
        }
        #${QUOTA_OVERLAY_ID} button.lmq-icon-btn {
            width: 22px !important;
            height: 22px !important;
            padding: 0 !important;
            border-radius: 5px !important;
            border: 1px solid transparent !important;
            background: transparent !important;
            background-color: transparent !important;
            color: rgba(203, 213, 225, 0.80) !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            cursor: pointer !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease !important;
        }
        #${QUOTA_OVERLAY_ID} button.lmq-icon-btn:hover {
            background: rgba(255, 255, 255, 0.10) !important;
            background-color: rgba(255, 255, 255, 0.10) !important;
            border-color: rgba(255, 255, 255, 0.14) !important;
            color: #ffffff !important;
        }
        #${QUOTA_OVERLAY_ID} button.lmq-refresh-btn[data-loading="true"] svg {
            animation: leviosa-lmq-spin 0.8s linear infinite !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-body {
            flex: 0 1 auto !important;
            min-height: 0 !important;
            overflow-y: auto !important;
            overflow-x: hidden !important;
            padding: 4px 4px 6px !important;
            display: flex !important;
            flex-direction: column !important;
            gap: 4px !important;
            background: transparent !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-body::-webkit-scrollbar {
            width: 4px !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-body::-webkit-scrollbar-track {
            background: transparent !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-body::-webkit-scrollbar-thumb {
            background: rgba(148, 163, 184, 0.26) !important;
            border-radius: 999px !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-group {
            display: flex !important;
            flex-direction: column !important;
            gap: 1px !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-group-title {
            padding: 4px 8px 1px !important;
            font-size: 12px !important;
            font-weight: 600 !important;
            color: #f1f5f9 !important;
            line-height: 1.35 !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-bucket-row {
            display: grid !important;
            grid-template-columns: minmax(0, 1fr) auto !important;
            align-items: center !important;
            column-gap: 12px !important;
            row-gap: 1px !important;
            padding: 4px 8px !important;
            border-radius: 6px !important;
            font-size: 12px !important;
            line-height: 1.35 !important;
            background: transparent !important;
            background-color: transparent !important;
            transition: background-color 0.1s ease !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-bucket-row:hover {
            background: rgba(255, 255, 255, 0.04) !important;
            background-color: rgba(255, 255, 255, 0.04) !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-bucket-row[data-disabled="true"] {
            opacity: 0.50 !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-bucket-label {
            color: rgba(148, 163, 184, 0.90) !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-bucket-right {
            display: flex !important;
            align-items: center !important;
            justify-content: flex-end !important;
            gap: 6px !important;
            flex-shrink: 0 !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-bucket-pct {
            font-size: 12px !important;
            font-weight: 500 !important;
            font-variant-numeric: tabular-nums !important;
            color: rgba(148, 163, 184, 0.92) !important;
            white-space: nowrap !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-ring-wrap {
            width: 16px !important;
            height: 16px !important;
            border-radius: 9999px !important;
            background: rgba(148, 163, 184, 0.12) !important;
            background-color: rgba(148, 163, 184, 0.12) !important;
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            flex-shrink: 0 !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-ring-svg {
            width: 16px !important;
            height: 16px !important;
            transform: rotate(-90deg) !important;
            flex-shrink: 0 !important;
            display: block !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-bucket-reset {
            grid-column: 1 / -1 !important;
            color: rgba(148, 163, 184, 0.72) !important;
            font-size: 11px !important;
            line-height: 1.3 !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-state-box {
            padding: 18px 12px !important;
            display: flex !important;
            flex-direction: column !important;
            align-items: center !important;
            justify-content: center !important;
            gap: 8px !important;
            text-align: center !important;
            color: rgba(148, 163, 184, 0.86) !important;
            font-size: 11.5px !important;
        }
        #${QUOTA_OVERLAY_ID} .lmq-loading-spinner {
            color: #38bdf8 !important;
            animation: leviosa-lmq-spin 0.8s linear infinite !important;
        }
        #${QUOTA_OVERLAY_ID} button.lmq-retry-btn {
            height: 24px !important;
            padding: 0 10px !important;
            border-radius: 6px !important;
            background: rgba(56, 189, 248, 0.16) !important;
            background-color: rgba(56, 189, 248, 0.16) !important;
            border: 1px solid rgba(56, 189, 248, 0.38) !important;
            color: #e0f2fe !important;
            font-size: 11px !important;
            font-weight: 500 !important;
            cursor: pointer !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
        }
        #${QUOTA_OVERLAY_ID} button.lmq-retry-btn:hover {
            background: rgba(56, 189, 248, 0.26) !important;
            background-color: rgba(56, 189, 248, 0.26) !important;
            border-color: rgba(125, 211, 252, 0.65) !important;
            color: #ffffff !important;
        }
    `;
}

export function initModelSearch() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    if (typeof window.__leviosaModelSearchCleanup === 'function') {
        try {
            window.__leviosaModelSearchCleanup();
        } catch (_err) {
            // Ignore cleanup errors on hot reload
        }
    }

    // Remove any stale DOM from prior runs
    document.getElementById(OVERLAY_ID)?.remove();
    document.getElementById(QUOTA_OVERLAY_ID)?.remove();
    document.getElementById(STYLE_ID)?.remove();

    const isMac = typeof navigator !== 'undefined' &&
        /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');

    // Inject isolated stylesheet
    const styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    styleEl.type = 'text/css';
    styleEl.textContent = buildStylesheetText();
    (document.head || document.documentElement).appendChild(styleEl);

    // Model search state
    let overlayEl = null;
    let searchInputEl = null;
    let clearBtnEl = null;
    let lockedBannerEl = null;
    let lockedBannerTextEl = null;
    let bodyEl = null;
    let isOpen = false;
    let isComposing = false;
    let isAllExpanded = false;
    let filterSingle = true;
    let filterOrch = true;
    let bypassNativeUntil = 0;
    let activeTriggerEl = null;
    let activeProvider = null;
    let activeCatalog = null;
    let prefs = loadPrefs();
    let prefsHydratedFromDisk = false;
    let prefsHydrationPromise = null;
    let prefsMutationSeq = 0;
    let searchQuery = '';

    function hydratePrefsFromDisk({ force = false } = {}) {
        if (!force && prefsHydrationPromise) return prefsHydrationPromise;
        const startSeq = prefsMutationSeq;
        const run = (async () => {
            const res = await fetchRemotePrefs();
            if (!res.ok) return prefs;
            prefsHydratedFromDisk = true;
            if (prefsMutationSeq !== startSeq) {
                return prefs;
            }
            if (res.exists) {
                const hasDiskPrefs = res.prefs.pinned.length > 0 || res.prefs.recent.length > 0;
                const hasLocalPrefs = prefs.pinned.length > 0 || prefs.recent.length > 0;
                if (hasDiskPrefs || !hasLocalPrefs) {
                    prefs = savePrefs(res.prefs);
                    if (isOpen && !searchQuery.trim()) {
                        renderBody({ preserveScroll: true });
                    }
                }
            } else if (prefs.pinned.length > 0 || prefs.recent.length > 0) {
                await saveRemotePrefs(prefs);
            }
            return prefs;
        })().finally(() => {
            if (prefsHydrationPromise === run) {
                prefsHydrationPromise = null;
            }
        });
        prefsHydrationPromise = run;
        return run;
    }
    let navItems = [];
    let focusedRowIdx = -1;
    let focusedPillIdx = 0;

    // Pointer-based pin reorder state (scoped to「常用模型」section)
    const PIN_DRAG_THRESHOLD_PX = 3;
    let activePinDrag = null;
    let suppressRowClickUntil = 0;

    // Quota window state
    let quotaBtnEl = null;
    let quotaOverlayEl = null;
    let quotaBodyEl = null;
    let quotaRefreshBtnEl = null;
    let isQuotaOpen = false;
    let quotaTriggerEl = null;
    let cachedCloudCodeService = null;
    let quotaCache = null; // { summary, fetchedAt }
    let quotaRequestId = 0;

    function syncQuotaBtnActive() {
        if (quotaBtnEl) {
            quotaBtnEl.setAttribute('data-active', isQuotaOpen ? 'true' : 'false');
            quotaBtnEl.setAttribute('aria-pressed', isQuotaOpen ? 'true' : 'false');
        }
    }

    function getElementFromTarget(target) {
        if (!target) return null;
        if (target instanceof Element) return target;
        return target.parentElement || null;
    }

    function findVisibleTrigger() {
        const candidates = Array.from(document.querySelectorAll(TRIGGER_SELECTOR));
        let fallback = null;
        for (const el of candidates) {
            const prov = extractModelSelectorProvider(el);
            if (!prov) continue;
            if (!fallback) fallback = el;
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
                return el;
            }
        }
        return fallback;
    }

    function getCloudCodeServiceCached() {
        if (
            cachedCloudCodeService &&
            typeof cachedCloudCodeService.retrieveUserQuotaSummary === 'function' &&
            document.getElementById('root')
        ) {
            return cachedCloudCodeService;
        }
        cachedCloudCodeService = extractCloudCodeService();
        return cachedCloudCodeService;
    }

    function positionFixedOverlay(el, triggerEl, { maxWidth, minWidth = 260, maxHeight, minHeight = 180, setPlacement = false }) {
        if (!el) return;
        const margin = 12;
        const gap = 8;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const panelWidth = Math.min(maxWidth, Math.max(minWidth, vw - margin * 2));
        const maxAllowedHeight = Math.min(maxHeight, Math.max(minHeight, vh - 32));

        const rect = triggerEl && typeof triggerEl.getBoundingClientRect === 'function'
            ? triggerEl.getBoundingClientRect()
            : { width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 };

        if (rect.width === 0 && rect.height === 0) {
            const centeredLeft = Math.max(margin, Math.round((vw - panelWidth) / 2));
            const centeredTop = Math.max(16, Math.round((vh - maxAllowedHeight) / 2));
            if (setPlacement) el.setAttribute('data-placement', 'below');
            el.style.setProperty('width', `${panelWidth}px`, 'important');
            el.style.setProperty('left', `${centeredLeft}px`, 'important');
            el.style.setProperty('top', `${centeredTop}px`, 'important');
            el.style.setProperty('bottom', 'auto', 'important');
            el.style.setProperty('max-height', `${maxAllowedHeight}px`, 'important');
            return;
        }

        const clampedLeft = Math.max(margin, Math.min(rect.left, vw - panelWidth - margin));
        const spaceAbove = rect.top - margin - gap;
        const spaceBelow = vh - rect.bottom - margin - gap;

        el.style.setProperty('width', `${panelWidth}px`, 'important');
        el.style.setProperty('left', `${Math.round(clampedLeft)}px`, 'important');

        if (spaceAbove >= 200 || spaceAbove >= spaceBelow) {
            const bottomPx = Math.max(margin, Math.round(vh - rect.top + gap));
            const availH = Math.max(160, Math.min(maxAllowedHeight, vh - bottomPx - margin));
            if (setPlacement) el.setAttribute('data-placement', 'above');
            el.style.setProperty('top', 'auto', 'important');
            el.style.setProperty('bottom', `${bottomPx}px`, 'important');
            el.style.setProperty('max-height', `${Math.round(availH)}px`, 'important');
        } else {
            const topPx = Math.max(margin, Math.round(rect.bottom + gap));
            const availH = Math.max(160, Math.min(maxAllowedHeight, vh - topPx - margin));
            if (setPlacement) el.setAttribute('data-placement', 'below');
            el.style.setProperty('bottom', 'auto', 'important');
            el.style.setProperty('top', `${topPx}px`, 'important');
            el.style.setProperty('max-height', `${Math.round(availH)}px`, 'important');
        }
    }

    function positionOverlay(triggerEl) {
        positionFixedOverlay(overlayEl, triggerEl, {
            maxWidth: 376,
            minWidth: 260,
            maxHeight: 400,
            minHeight: 180,
            setPlacement: true,
        });
    }

    function positionQuotaOverlay(triggerEl) {
        if (!quotaOverlayEl) return;
        if (isOpen && overlayEl && document.body.contains(overlayEl)) {
            const searchRect = overlayEl.getBoundingClientRect();
            if (searchRect.width > 0 && searchRect.height > 0) {
                const placement = overlayEl.getAttribute('data-placement') || 'above';
                const pos = computeSideBySideQuotaPos(
                    searchRect,
                    { width: window.innerWidth, height: window.innerHeight },
                    { quotaWidth: 256, maxHeight: 320, gap: 8, margin: 12, placement }
                );
                quotaOverlayEl.style.setProperty('width', `${pos.width}px`, 'important');
                quotaOverlayEl.style.setProperty('left', `${pos.left}px`, 'important');
                if (pos.top !== null) {
                    quotaOverlayEl.style.setProperty('top', `${pos.top}px`, 'important');
                    quotaOverlayEl.style.setProperty('bottom', 'auto', 'important');
                } else {
                    quotaOverlayEl.style.setProperty('top', 'auto', 'important');
                    quotaOverlayEl.style.setProperty('bottom', `${pos.bottom}px`, 'important');
                }
                quotaOverlayEl.style.setProperty('max-height', `${pos.maxHeight}px`, 'important');
                return;
            }
        }
        positionFixedOverlay(quotaOverlayEl, triggerEl, {
            maxWidth: 256,
            minWidth: 220,
            maxHeight: 320,
            minHeight: 160,
            setPlacement: false,
        });
    }

    function ensureOverlay() {
        if (overlayEl && document.body.contains(overlayEl)) {
            return overlayEl;
        }

        overlayEl = document.createElement('div');
        overlayEl.id = OVERLAY_ID;
        overlayEl.setAttribute('role', 'dialog');
        overlayEl.setAttribute('aria-label', 'Model Selector Search');
        overlayEl.setAttribute('data-open', 'false');
        overlayEl.setAttribute('data-placement', 'above');

        // 1. Locked banner
        lockedBannerEl = document.createElement('div');
        lockedBannerEl.className = 'lms-locked-banner';
        lockedBannerEl.setAttribute('data-visible', 'false');
        const lockIconSpan = document.createElement('span');
        lockIconSpan.textContent = '🔒';
        lockedBannerTextEl = document.createElement('span');
        lockedBannerEl.appendChild(lockIconSpan);
        lockedBannerEl.appendChild(lockedBannerTextEl);

        // 2. Scrollable body
        bodyEl = document.createElement('div');
        bodyEl.className = 'lms-body';

        // 3. Single compact search bar with two crisp icon-only action buttons (Quota + Native Menu)
        const headerEl = document.createElement('div');
        headerEl.className = 'lms-header';

        const searchWrapEl = document.createElement('div');
        searchWrapEl.className = 'lms-search-wrap';

        const iconSvg = createSvgIcon(13, 'lms-search-icon', [
            { tag: 'circle', attrs: { cx: '11', cy: '11', r: '8' } },
            { tag: 'path', attrs: { d: 'm21 21-4.3-4.3' } },
        ]);

        searchInputEl = document.createElement('input');
        searchInputEl.type = 'text';
        searchInputEl.className = 'lms-search-input';
        searchInputEl.placeholder = `搜索模型/深度 (neon xh, orch carb) · ${isMac ? '⌘⇧M' : '⌃⇧M'}`;
        searchInputEl.autocomplete = 'off';
        searchInputEl.autocorrect = 'off';
        searchInputEl.autocapitalize = 'off';
        searchInputEl.spellcheck = false;

        clearBtnEl = document.createElement('button');
        clearBtnEl.type = 'button';
        clearBtnEl.className = 'lms-clear-btn';
        clearBtnEl.setAttribute('aria-label', '清空搜索');
        clearBtnEl.setAttribute('data-visible', 'false');
        clearBtnEl.textContent = '×';
        clearBtnEl.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        clearBtnEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            searchQuery = '';
            searchInputEl.value = '';
            clearBtnEl.setAttribute('data-visible', 'false');
            renderBody({ preserveScroll: false });
            searchInputEl.focus();
        });

        searchWrapEl.appendChild(iconSvg);
        searchWrapEl.appendChild(searchInputEl);
        searchWrapEl.appendChild(clearBtnEl);

        // Quota Icon Button (28x28 icon-only, toggles side-by-side Quota popover)
        quotaBtnEl = document.createElement('button');
        quotaBtnEl.type = 'button';
        quotaBtnEl.className = 'lms-icon-btn lms-quota-btn';
        quotaBtnEl.title = '查看模型配额';
        quotaBtnEl.setAttribute('aria-label', '查看模型配额');
        quotaBtnEl.setAttribute('data-active', isQuotaOpen ? 'true' : 'false');
        quotaBtnEl.setAttribute('aria-pressed', isQuotaOpen ? 'true' : 'false');
        quotaBtnEl.appendChild(createGaugeIconSvg(14));
        quotaBtnEl.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        quotaBtnEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (isQuotaOpen) {
                closeQuotaPanel({ restoreFocus: false });
            } else {
                openQuotaPanel(activeTriggerEl || findVisibleTrigger());
            }
        });

        // Native Menu Icon Button (28x28 icon-only)
        const nativeBtnEl = document.createElement('button');
        nativeBtnEl.type = 'button';
        nativeBtnEl.className = 'lms-icon-btn lms-native-btn';
        nativeBtnEl.title = '切换原生模型菜单';
        nativeBtnEl.setAttribute('aria-label', '切换原生模型菜单');
        nativeBtnEl.appendChild(createNativeMenuIconSvg(14));
        nativeBtnEl.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        nativeBtnEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openNativeMenuFallback();
        });

        headerEl.appendChild(searchWrapEl);
        headerEl.appendChild(quotaBtnEl);
        headerEl.appendChild(nativeBtnEl);

        overlayEl.appendChild(lockedBannerEl);
        overlayEl.appendChild(bodyEl);
        overlayEl.appendChild(headerEl);

        // Input events & IME isolation
        searchInputEl.addEventListener('compositionstart', () => {
            isComposing = true;
        });
        searchInputEl.addEventListener('compositionend', () => {
            isComposing = false;
            handleSearchInputChange();
        });
        searchInputEl.addEventListener('input', () => {
            handleSearchInputChange();
        });
        searchInputEl.addEventListener('keydown', (e) => {
            e.stopPropagation();
        });
        searchInputEl.addEventListener('keyup', (e) => {
            e.stopPropagation();
        });
        overlayEl.addEventListener('keydown', (e) => {
            e.stopPropagation();
        });
        overlayEl.addEventListener('keyup', (e) => {
            e.stopPropagation();
        });

        document.body.appendChild(overlayEl);
        return overlayEl;
    }

    function ensureQuotaOverlay() {
        if (quotaOverlayEl && document.body.contains(quotaOverlayEl)) {
            return quotaOverlayEl;
        }

        quotaOverlayEl = document.createElement('div');
        quotaOverlayEl.id = QUOTA_OVERLAY_ID;
        quotaOverlayEl.setAttribute('role', 'dialog');
        quotaOverlayEl.setAttribute('aria-label', 'Model Quota');
        quotaOverlayEl.setAttribute('data-open', 'false');

        // Slim header (30px)
        const headerEl = document.createElement('div');
        headerEl.className = 'lmq-header';

        const leftEl = document.createElement('div');
        leftEl.className = 'lmq-header-left';
        leftEl.appendChild(createGaugeIconSvg(12, 'lmq-header-icon'));
        const titleSpan = document.createElement('span');
        titleSpan.textContent = '模型配额';
        leftEl.appendChild(titleSpan);

        const actionsEl = document.createElement('div');
        actionsEl.className = 'lmq-header-actions';

        // Refresh live quota
        quotaRefreshBtnEl = document.createElement('button');
        quotaRefreshBtnEl.type = 'button';
        quotaRefreshBtnEl.className = 'lmq-icon-btn lmq-refresh-btn';
        quotaRefreshBtnEl.title = '刷新实时配额';
        quotaRefreshBtnEl.setAttribute('aria-label', '刷新实时配额');
        quotaRefreshBtnEl.setAttribute('data-loading', 'false');
        quotaRefreshBtnEl.appendChild(createRefreshIconSvg(12));
        quotaRefreshBtnEl.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        quotaRefreshBtnEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            fetchAndRenderQuota({ forceRefresh: true });
        });

        // Close quota window only (leaves Model Search open & focused if open)
        const closeBtnEl = document.createElement('button');
        closeBtnEl.type = 'button';
        closeBtnEl.className = 'lmq-icon-btn lmq-close-btn';
        closeBtnEl.title = '关闭';
        closeBtnEl.setAttribute('aria-label', '关闭');
        closeBtnEl.appendChild(createCloseIconSvg(12));
        closeBtnEl.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        closeBtnEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeQuotaPanel({ restoreFocus: !isOpen });
            if (isOpen && searchInputEl) {
                searchInputEl.focus();
            }
        });

        actionsEl.appendChild(quotaRefreshBtnEl);
        actionsEl.appendChild(closeBtnEl);

        headerEl.appendChild(leftEl);
        headerEl.appendChild(actionsEl);

        quotaBodyEl = document.createElement('div');
        quotaBodyEl.className = 'lmq-body';

        quotaOverlayEl.appendChild(headerEl);
        quotaOverlayEl.appendChild(quotaBodyEl);

        quotaOverlayEl.addEventListener('keydown', (e) => {
            e.stopPropagation();
        });
        quotaOverlayEl.addEventListener('keyup', (e) => {
            e.stopPropagation();
        });

        document.body.appendChild(quotaOverlayEl);
        return quotaOverlayEl;
    }

    function createNativeProgressRingSvg(bucket) {
        const ringWrap = document.createElement('div');
        ringWrap.className = 'lmq-ring-wrap';

        const ringSvg = document.createElementNS(SVG_NS, 'svg');
        ringSvg.setAttribute('viewBox', '0 0 32 32');
        ringSvg.setAttribute('width', '16');
        ringSvg.setAttribute('height', '16');
        ringSvg.setAttribute('class', 'lmq-ring-svg');
        ringSvg.setAttribute('aria-hidden', 'true');

        const trackCircle = document.createElementNS(SVG_NS, 'circle');
        trackCircle.setAttribute('cx', '16');
        trackCircle.setAttribute('cy', '16');
        trackCircle.setAttribute('r', String(QUOTA_RING_RADIUS));
        trackCircle.setAttribute('fill', 'transparent');
        trackCircle.setAttribute('stroke', 'currentColor');
        trackCircle.setAttribute('stroke-opacity', '0.35');
        trackCircle.setAttribute('stroke-width', '3');

        const progCircle = document.createElementNS(SVG_NS, 'circle');
        progCircle.setAttribute('cx', '16');
        progCircle.setAttribute('cy', '16');
        progCircle.setAttribute('r', String(QUOTA_RING_RADIUS));
        progCircle.setAttribute('fill', 'transparent');
        progCircle.setAttribute('stroke', bucket.color);
        progCircle.setAttribute('stroke-width', '4');
        progCircle.setAttribute('stroke-dasharray', String(bucket.dashArray));
        progCircle.setAttribute('stroke-dashoffset', String(bucket.dashOffset));
        progCircle.setAttribute('stroke-linecap', 'butt');

        ringSvg.appendChild(trackCircle);
        ringSvg.appendChild(progCircle);
        ringWrap.appendChild(ringSvg);
        return ringWrap;
    }

    function renderQuotaLoading() {
        if (!quotaBodyEl) return;
        quotaBodyEl.textContent = '';
        const box = document.createElement('div');
        box.className = 'lmq-state-box';
        box.appendChild(createRefreshIconSvg(16, 'lmq-loading-spinner'));
        const text = document.createElement('span');
        text.textContent = '正在获取实时模型配额...';
        box.appendChild(text);
        quotaBodyEl.appendChild(box);
    }

    function renderQuotaError(message = '暂时无法获取模型配额信息') {
        if (!quotaBodyEl) return;
        quotaBodyEl.textContent = '';
        const box = document.createElement('div');
        box.className = 'lmq-state-box';
        const text = document.createElement('span');
        text.textContent = message;
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'lmq-retry-btn';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        retryBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            fetchAndRenderQuota({ forceRefresh: true });
        });
        box.appendChild(text);
        box.appendChild(retryBtn);
        quotaBodyEl.appendChild(box);
    }

    function renderQuotaSummary(summary) {
        if (!quotaBodyEl) return;
        if (!summary || !Array.isArray(summary.groups) || summary.groups.length === 0) {
            renderQuotaError('暂无可显示的模型配额数据');
            return;
        }

        quotaBodyEl.textContent = '';

        for (const group of summary.groups) {
            const groupEl = document.createElement('div');
            groupEl.className = 'lmq-group';
            groupEl.setAttribute('role', 'group');

            const titleEl = document.createElement('div');
            titleEl.className = 'lmq-group-title';
            titleEl.textContent = group.displayName;
            if (group.description) {
                titleEl.title = group.description;
            }
            groupEl.appendChild(titleEl);

            for (const bucket of group.buckets) {
                const rowEl = document.createElement('div');
                rowEl.className = 'lmq-bucket-row';
                rowEl.setAttribute('data-disabled', bucket.disabled ? 'true' : 'false');
                if (bucket.description) {
                    rowEl.title = bucket.description;
                }

                const labelEl = document.createElement('span');
                labelEl.className = 'lmq-bucket-label';
                labelEl.textContent = bucket.shortLabel || formatCompactBucketLabel(bucket);

                const rightEl = document.createElement('span');
                rightEl.className = 'lmq-bucket-right';

                const pctEl = document.createElement('span');
                pctEl.className = 'lmq-bucket-pct';
                pctEl.textContent = `${bucket.pct}% left`;
                rightEl.appendChild(pctEl);
                rightEl.appendChild(createNativeProgressRingSvg(bucket));

                rowEl.appendChild(labelEl);
                rowEl.appendChild(rightEl);

                if (bucket.resetText) {
                    const resetEl = document.createElement('span');
                    resetEl.className = 'lmq-bucket-reset';
                    resetEl.textContent = bucket.resetText;
                    rowEl.appendChild(resetEl);
                }

                groupEl.appendChild(rowEl);
            }

            quotaBodyEl.appendChild(groupEl);
        }
    }

    /**
     * BUG-FIX (fix_quota_query_failures_124):
     * 1. Problem: `freshProvider.refreshModels()` canceled `retrieveUserQuotaSummary(true)`
     *    (`ConnectError: context canceled`), degrading the popover to `"Quota XX% left"`.
     * 2. Resolution: Removed `refreshModels()` call, delegated RPC + single `false` retry to
     *    `fetchQuotaSummaryWithFallback`, and preserved existing native Weekly+5h cache via
     *    `resolveQuotaSummaryUpdate` whenever live RPC fails.
     * 3. Caveat: Never trigger `refreshModels()` in the same turn as `retrieveUserQuotaSummary`.
     */
    async function fetchAndRenderQuota({ forceRefresh = false } = {}) {
        const reqId = ++quotaRequestId;
        const trigger = quotaTriggerEl || activeTriggerEl || findVisibleTrigger();
        const freshProvider = (trigger && extractModelSelectorProvider(trigger)) || activeProvider;
        const fallbackOptions = Array.isArray(freshProvider?.modelOptions) ? freshProvider.modelOptions : [];

        if (!forceRefresh && quotaCache && Date.now() - quotaCache.fetchedAt < QUOTA_CACHE_TTL_MS) {
            renderQuotaSummary(quotaCache.summary);
            return;
        }

        if (quotaRefreshBtnEl) {
            quotaRefreshBtnEl.setAttribute('data-loading', 'true');
        }
        if (!quotaCache || forceRefresh) {
            if (!quotaCache) renderQuotaLoading();
        }

        const cloudCodeService = getCloudCodeServiceCached();
        const { rawResponse } = await fetchQuotaSummaryWithFallback(cloudCodeService, { forceRefresh });

        // Ignore stale in-flight response if panel closed or superseded
        if (reqId !== quotaRequestId) return;

        if (quotaRefreshBtnEl) {
            quotaRefreshBtnEl.setAttribute('data-loading', 'false');
        }

        const latestProvider = (trigger && extractModelSelectorProvider(trigger)) || freshProvider;
        const latestFallbackOptions = Array.isArray(latestProvider?.modelOptions)
            ? latestProvider.modelOptions
            : fallbackOptions;

        const summary = normalizeQuotaSummary(rawResponse, latestFallbackOptions, Date.now());
        const resolution = resolveQuotaSummaryUpdate(summary, quotaCache);
        if (resolution.shouldUpdateCache) {
            quotaCache = { summary: resolution.summaryToRender, fetchedAt: Date.now() };
        }
        if (resolution.summaryToRender) {
            if (isQuotaOpen) {
                renderQuotaSummary(resolution.summaryToRender);
                positionQuotaOverlay(trigger);
            }
        } else if (isQuotaOpen) {
            renderQuotaError('暂时无法获取模型配额，请稍后重试');
        }
    }

    function openQuotaPanel(triggerEl) {
        const trigger = triggerEl || activeTriggerEl || findVisibleTrigger();
        quotaTriggerEl = trigger;
        ensureQuotaOverlay();
        positionQuotaOverlay(trigger);
        quotaOverlayEl.setAttribute('data-open', 'true');
        isQuotaOpen = true;
        syncQuotaBtnActive();

        if (quotaCache?.summary) {
            renderQuotaSummary(quotaCache.summary);
            positionQuotaOverlay(trigger);
        }
        fetchAndRenderQuota({ forceRefresh: false });
    }

    function closeQuotaPanel({ restoreFocus = false } = {}) {
        if (!isQuotaOpen && !quotaOverlayEl) return;
        isQuotaOpen = false;
        quotaRequestId++;
        syncQuotaBtnActive();
        if (quotaRefreshBtnEl) {
            quotaRefreshBtnEl.setAttribute('data-loading', 'false');
        }
        if (quotaOverlayEl) {
            quotaOverlayEl.setAttribute('data-open', 'false');
        }
        if (restoreFocus) {
            restoreEditorFocus();
        }
    }

    function handleSearchInputChange() {
        if (!searchInputEl) return;
        searchQuery = searchInputEl.value || '';
        if (clearBtnEl) {
            clearBtnEl.setAttribute('data-visible', searchQuery.length > 0 ? 'true' : 'false');
        }
        renderBody({ preserveScroll: false });
    }

    function restoreEditorFocus() {
        const editor = document.querySelector('div[data-lexical-editor="true"]');
        if (editor && typeof editor.focus === 'function') {
            editor.focus();
            return;
        }
        const fallbackTrigger = activeTriggerEl || quotaTriggerEl;
        if (fallbackTrigger && document.body.contains(fallbackTrigger) && typeof fallbackTrigger.focus === 'function') {
            fallbackTrigger.focus();
        }
    }

    function openNativeMenuFallback() {
        const trigger = activeTriggerEl;
        const freshProvider = trigger ? (extractModelSelectorProvider(trigger) || activeProvider) : activeProvider;
        closePanel({ restoreFocus: false });
        closeQuotaPanel({ restoreFocus: false });
        bypassNativeUntil = Date.now() + 250;

        if (freshProvider && typeof freshProvider.setIsOpen === 'function') {
            try {
                freshProvider.setIsOpen(true);
                return;
            } catch (_err) {
                // Fall back to synthetic trigger click
            }
        }
        if (trigger && document.body.contains(trigger)) {
            trigger.click();
        }
    }

    function handleSelectEntry(entry) {
        if (!entry || !activeCatalog || activeCatalog.isLocked || entry.disabled) return;
        const freshProvider = (activeTriggerEl && extractModelSelectorProvider(activeTriggerEl)) || activeProvider;
        const result = selectCatalogEntry(freshProvider, entry, activeCatalog);
        if (result.ok) {
            prefsMutationSeq++;
            prefs = savePrefs(recordRecentPref(prefs, entry.key));
            saveRemotePrefs(prefs).catch(() => {});
            closePanel({ restoreFocus: false });
        }
    }

    function areStringArraysEqual(a, b) {
        if (!Array.isArray(a) || !Array.isArray(b)) return false;
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return false;
        }
        return true;
    }

    function isCatalogRowPinned(row, pinnedSet) {
        if (!row || !pinnedSet || pinnedSet.size === 0) return false;
        if (row.defaultEntry && pinnedSet.has(row.defaultEntry.key)) return true;
        if (row.isMultiEffort && Array.isArray(row.pills)) {
            return row.pills.some((p) => pinnedSet.has(p.key));
        }
        return false;
    }

    function handleTogglePin(entryKey) {
        prefsMutationSeq++;
        prefs = savePrefs(togglePinPref(prefs, entryKey));
        saveRemotePrefs(prefs).catch(() => {});
        renderBody({ preserveScroll: true });
    }

    function handleReorderPin(fromKey, toKey, position) {
        const nextPrefs = reorderPinPref(prefs, fromKey, toKey, position);
        if (areStringArraysEqual(nextPrefs.pinned, prefs.pinned)) return false;
        prefsMutationSeq++;
        prefs = savePrefs(nextPrefs);
        saveRemotePrefs(prefs).catch(() => {});
        renderBody({ preserveScroll: true });
        return true;
    }

    function clearPinDragDropTarget(drag) {
        if (!drag) return;
        if (drag.targetRowEl) {
            drag.targetRowEl.classList.remove('lms-drop-before', 'lms-drop-after');
            drag.targetRowEl = null;
        }
        drag.targetKey = null;
        drag.position = null;
    }

    function clearPinDragVisuals(drag) {
        if (!drag) return;
        clearPinDragDropTarget(drag);
        if (drag.sourceRowEl) {
            drag.sourceRowEl.classList.remove('lms-row-dragging');
            drag.sourceRowEl.style.transform = '';
        }
        if (drag.containerEl) {
            drag.containerEl.removeAttribute('data-pin-dragging');
        }
        if (Array.isArray(drag.candidates)) {
            for (const cand of drag.candidates) {
                if (cand.el) {
                    cand.el.classList.remove('lms-drop-before', 'lms-drop-after');
                }
            }
        }
    }

    function onPinDragPointerMove(e) {
        const drag = activePinDrag;
        if (!drag || e.pointerId !== drag.pointerId) return;
        const deltaY = e.clientY - drag.startY;
        if (!drag.activated) {
            if (Math.abs(deltaY) < PIN_DRAG_THRESHOLD_PX) return;
            drag.activated = true;
            // Snapshot untransformed container/row rects ONCE before applying translateY
            const containerRect = drag.containerEl.getBoundingClientRect();
            const sourceRect = drag.sourceRowEl.getBoundingClientRect();
            drag.minDeltaY = containerRect.top - sourceRect.top;
            drag.maxDeltaY = containerRect.bottom - sourceRect.bottom;
            drag.initialScrollTop = drag.scrollEl ? drag.scrollEl.scrollTop : 0;
            drag.initialRects = drag.candidates.map((cand) => {
                const r = cand.el.getBoundingClientRect();
                return {
                    key: cand.key,
                    el: cand.el,
                    rect: { top: r.top, bottom: r.bottom, height: r.height },
                };
            });
            drag.sourceRowEl.classList.add('lms-row-dragging');
            drag.containerEl.setAttribute('data-pin-dragging', 'true');
        }

        const scrollDelta = drag.scrollEl ? (drag.scrollEl.scrollTop - drag.initialScrollTop) : 0;
        const clampedDelta = Math.max(drag.minDeltaY, Math.min(drag.maxDeltaY, deltaY + scrollDelta));
        drag.sourceRowEl.style.transform = `translateY(${clampedDelta}px)`;

        // Use snapshotted untransformed rects adjusted for scroll offset (immune to translateY & zero reflow)
        const target = resolvePinDropTarget(drag.initialRects, drag.fromKey, e.clientY + scrollDelta);
        if (!target || !target.item) {
            clearPinDragDropTarget(drag);
            return;
        }

        const matched = target.item;
        const position = target.position;
        const preview = reorderPinPref(prefs, drag.fromKey, matched.key, position);
        if (areStringArraysEqual(preview.pinned, prefs.pinned)) {
            clearPinDragDropTarget(drag);
            return;
        }

        if (drag.targetRowEl !== matched.el || drag.position !== position) {
            clearPinDragDropTarget(drag);
            drag.targetRowEl = matched.el;
            drag.targetKey = matched.key;
            drag.position = position;
            matched.el.classList.add(position === 'after' ? 'lms-drop-after' : 'lms-drop-before');
        }
    }

    function cancelPinDrag() {
        const drag = activePinDrag;
        if (!drag) return;
        window.removeEventListener('pointermove', onPinDragPointerMove, true);
        window.removeEventListener('pointerup', onPinDragPointerUp, true);
        window.removeEventListener('pointercancel', onPinDragPointerCancel, true);
        clearPinDragVisuals(drag);
        activePinDrag = null;
    }

    function onPinDragPointerCancel(e) {
        if (!activePinDrag) return;
        if (e && typeof e.pointerId === 'number' && e.pointerId !== activePinDrag.pointerId) return;
        cancelPinDrag();
    }

    function onPinDragPointerUp(e) {
        const drag = activePinDrag;
        if (!drag || e.pointerId !== drag.pointerId) return;
        const { fromKey, targetKey, position, activated } = drag;
        cancelPinDrag();
        if (activated) {
            suppressRowClickUntil = Date.now() + 120;
            e.preventDefault();
            e.stopPropagation();
            if (targetKey && position) {
                handleReorderPin(fromKey, targetKey, position);
            }
        }
    }

    function startPinDrag(e, rowEl, fromKey) {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (activePinDrag) {
            cancelPinDrag();
        }
        const containerEl = rowEl.closest('.lms-section');
        if (!containerEl) return;
        const candidateEls = Array.from(containerEl.querySelectorAll('[data-pin-drag-key]'));
        if (candidateEls.length < 2) return;
        const candidates = candidateEls
            .map((el) => ({ key: el.dataset.pinDragKey || '', el }))
            .filter((item) => Boolean(item.key));
        if (candidates.length < 2) return;

        activePinDrag = {
            pointerId: e.pointerId,
            fromKey,
            sourceRowEl: rowEl,
            containerEl,
            scrollEl: containerEl.closest('.lms-body'),
            startY: e.clientY,
            minDeltaY: -240,
            maxDeltaY: 240,
            initialScrollTop: 0,
            initialRects: null,
            activated: false,
            targetKey: null,
            position: null,
            targetRowEl: null,
            candidates,
        };
        window.addEventListener('pointermove', onPinDragPointerMove, true);
        window.addEventListener('pointerup', onPinDragPointerUp, true);
        window.addEventListener('pointercancel', onPinDragPointerCancel, true);
    }

    function createDragHandle(rowEl, dragKey) {
        const handle = document.createElement('button');
        handle.type = 'button';
        handle.className = 'lms-drag-handle';
        handle.setAttribute('aria-label', '拖动调整收藏顺序');
        handle.title = '拖动排序';
        handle.tabIndex = -1;
        handle.appendChild(createGripDotsSvg());
        handle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        handle.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        handle.addEventListener('pointerdown', (e) => {
            startPinDrag(e, rowEl, dragKey);
        });
        return handle;
    }

    function appendTagBadges(container, { tagTitle, tagDescription, isLeavingSoon, isNew, quotaFraction, isZeroQuota, isLowQuota }) {
        if (tagTitle) {
            const tagEl = document.createElement('span');
            tagEl.className = isNew
                ? 'lms-badge lms-badge-new'
                : (isLeavingSoon ? 'lms-badge lms-badge-leaving' : 'lms-badge lms-badge-default');
            tagEl.textContent = tagTitle;
            if (tagDescription) tagEl.title = tagDescription;
            container.appendChild(tagEl);
        }
        if (isZeroQuota) {
            const qEl = document.createElement('span');
            qEl.className = 'lms-badge lms-badge-quota-zero';
            qEl.textContent = '0%';
            qEl.title = '配额已耗尽 (0%)';
            container.appendChild(qEl);
        } else if (isLowQuota && typeof quotaFraction === 'number') {
            const pct = Math.max(1, Math.round(quotaFraction * 100));
            const qEl = document.createElement('span');
            qEl.className = 'lms-badge lms-badge-quota-low';
            qEl.textContent = `${pct}%`;
            qEl.title = `剩余配额较低 (${pct}%)`;
            container.appendChild(qEl);
        }
    }

    function createPinButton(entryKey, isPinned) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lms-pin-btn';
        btn.setAttribute('data-pinned', isPinned ? 'true' : 'false');
        btn.setAttribute('aria-label', isPinned ? '取消置顶' : '置顶此模型');
        btn.title = isPinned ? '取消置顶' : '置顶此模型';
        btn.textContent = isPinned ? '★' : '☆';
        btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            handleTogglePin(entryKey);
        });
        return btn;
    }

    function getDefaultPillIdxForNavItem(navItem) {
        if (!navItem || navItem.type !== 'multi' || !navItem.pills.length) return 0;
        const activeIdx = navItem.pills.findIndex((p) => p.isActive);
        if (activeIdx >= 0) return activeIdx;
        if (navItem.row?.defaultEntry) {
            const defIdx = navItem.pills.findIndex((p) => p.key === navItem.row.defaultEntry.key);
            if (defIdx >= 0) return defIdx;
        }
        return 0;
    }

    function applyFocusHighlight({ scrollIntoView = false } = {}) {
        for (let i = 0; i < navItems.length; i++) {
            const item = navItems[i];
            const isFocused = i === focusedRowIdx;
            item.rowEl.classList.toggle('lms-row-focused', isFocused);
            if (item.type === 'multi' && Array.isArray(item.pillEls)) {
                item.pillEls.forEach((pillEl, pi) => {
                    pillEl.classList.toggle('lms-effort-pill-focused', isFocused && pi === focusedPillIdx);
                });
            }
        }
        if (scrollIntoView && focusedRowIdx >= 0 && navItems[focusedRowIdx]) {
            navItems[focusedRowIdx].rowEl.scrollIntoView({ block: 'nearest' });
        }
    }

    function buildSingleEntryRow(
        entry,
        { isPinned, showOrchBadge, showEffortBadge, allowPinReorder = false, showDragHandle = false }
    ) {
        const rowEl = document.createElement('div');
        rowEl.className = 'lms-row';
        if (entry.isActive) rowEl.classList.add('lms-row-active');
        if (entry.disabled) rowEl.classList.add('lms-row-disabled');
        rowEl.setAttribute('role', 'option');
        rowEl.setAttribute('aria-selected', entry.isActive ? 'true' : 'false');

        const canDrag = Boolean(allowPinReorder && isPinned && entry.key);
        if (canDrag) {
            rowEl.dataset.pinDragKey = entry.key;
        }

        const leftEl = document.createElement('div');
        leftEl.className = 'lms-row-left';

        if (canDrag && showDragHandle) {
            leftEl.appendChild(createDragHandle(rowEl, entry.key));
        }
        leftEl.appendChild(createPinButton(entry.key, isPinned));

        if (showOrchBadge && entry.kind === 'orch') {
            const orchBadge = document.createElement('span');
            orchBadge.className = 'lms-badge lms-badge-orch';
            orchBadge.textContent = 'ORCH';
            leftEl.appendChild(orchBadge);
        }

        const nameEl = document.createElement('span');
        nameEl.className = 'lms-row-name';
        if (showEffortBadge) {
            nameEl.textContent = entry.effortDisplay ? entry.baseName : entry.rawLabel;
        } else {
            nameEl.textContent = showOrchBadge && entry.kind === 'orch'
                ? entry.displayLabel.replace(/^Orchestrator\s*·\s*/i, '')
                : entry.displayLabel;
        }
        nameEl.title = entry.displayLabel;
        leftEl.appendChild(nameEl);

        appendTagBadges(leftEl, entry);

        const rightEl = document.createElement('div');
        rightEl.className = 'lms-row-right';

        if (showEffortBadge && entry.effortDisplay) {
            const effBadge = document.createElement('span');
            effBadge.className = 'lms-search-effort-badge';
            effBadge.setAttribute('data-effort', entry.effortKey || '');
            effBadge.textContent = entry.effortDisplay;
            rightEl.appendChild(effBadge);
        }

        if (entry.isActive) {
            const checkEl = document.createElement('span');
            checkEl.className = 'lms-check';
            checkEl.textContent = '✓';
            rightEl.appendChild(checkEl);
        }

        rowEl.appendChild(leftEl);
        rowEl.appendChild(rightEl);

        const navIndex = navItems.length;
        navItems.push({ type: 'single', rowEl, entry });

        rowEl.addEventListener('mouseenter', () => {
            if (activePinDrag && activePinDrag.activated) return;
            focusedRowIdx = navIndex;
            focusedPillIdx = 0;
            applyFocusHighlight();
        });
        rowEl.addEventListener('mousedown', (e) => {
            e.preventDefault();
        });
        rowEl.addEventListener('click', (e) => {
            if (Date.now() < suppressRowClickUntil) {
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            handleSelectEntry(entry);
        });

        return rowEl;
    }

    function buildBrowseCatalogRow(
        row,
        pinnedSet,
        { showOrchBadge = false, allowPinReorder = false, showDragHandle = false } = {}
    ) {
        if (!row.isMultiEffort || row.pills.length === 0) {
            const entry = row.defaultEntry;
            return buildSingleEntryRow(entry, {
                isPinned: pinnedSet.has(entry.key),
                showOrchBadge,
                showEffortBadge: false,
                allowPinReorder,
                showDragHandle,
            });
        }

        const rowEl = document.createElement('div');
        rowEl.className = 'lms-row';
        if (row.isActive) rowEl.classList.add('lms-row-active');
        if (row.disabled) rowEl.classList.add('lms-row-disabled');
        rowEl.setAttribute('role', 'option');
        rowEl.setAttribute('aria-selected', row.isActive ? 'true' : 'false');

        const leftEl = document.createElement('div');
        leftEl.className = 'lms-row-left';

        const pinnedPill = row.pills.find((p) => pinnedSet.has(p.key)) || null;
        const isRowPinned = pinnedSet.has(row.defaultEntry.key) || Boolean(pinnedPill);
        const pinTargetKey = pinnedSet.has(row.defaultEntry.key)
            ? row.defaultEntry.key
            : (pinnedPill ? pinnedPill.key : row.defaultEntry.key);
        const canDrag = Boolean(allowPinReorder && isRowPinned && pinTargetKey);
        if (canDrag) {
            rowEl.dataset.pinDragKey = pinTargetKey;
        }
        if (canDrag && showDragHandle) {
            leftEl.appendChild(createDragHandle(rowEl, pinTargetKey));
        }
        leftEl.appendChild(createPinButton(pinTargetKey, isRowPinned));

        if (showOrchBadge && row.kind === 'orch') {
            const orchBadge = document.createElement('span');
            orchBadge.className = 'lms-badge lms-badge-orch';
            orchBadge.textContent = 'ORCH';
            leftEl.appendChild(orchBadge);
        }

        const nameEl = document.createElement('span');
        nameEl.className = 'lms-row-name';
        nameEl.textContent = row.baseName;
        nameEl.title = row.kind === 'orch' ? `Orchestrator · ${row.baseName}` : row.baseName;
        leftEl.appendChild(nameEl);

        appendTagBadges(leftEl, row);

        const rightEl = document.createElement('div');
        rightEl.className = 'lms-row-right';

        const pillGroupEl = document.createElement('div');
        pillGroupEl.className = 'lms-pill-group';

        const navIndex = navItems.length;
        const pillEls = [];

        row.pills.forEach((pillEntry, pIdx) => {
            const pillBtn = document.createElement('button');
            pillBtn.type = 'button';
            pillBtn.className = 'lms-effort-pill';
            if (pillEntry.isActive) {
                pillBtn.classList.add('lms-effort-pill-active');
            }
            if (pillEntry.disabled || pillEntry.isZeroQuota) {
                pillBtn.classList.add('lms-effort-pill-dim');
            }
            pillBtn.textContent = pillEntry.effortShort || pillEntry.effortDisplay;
            let pillTitle = `${pillEntry.displayLabel}`;
            if (pillEntry.isZeroQuota) {
                pillTitle += ' (配额 0%)';
            } else if (pillEntry.isLowQuota && typeof pillEntry.quotaFraction === 'number') {
                pillTitle += ` (剩余配额 ${Math.max(1, Math.round(pillEntry.quotaFraction * 100))}%)`;
            }
            if (pillEntry.disabled) {
                pillTitle += ' [不可用]';
            }
            pillBtn.title = pillTitle;

            pillBtn.addEventListener('mouseenter', () => {
                if (activePinDrag && activePinDrag.activated) return;
                focusedRowIdx = navIndex;
                focusedPillIdx = pIdx;
                applyFocusHighlight();
            });
            pillBtn.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
            pillBtn.addEventListener('click', (e) => {
                if (Date.now() < suppressRowClickUntil) {
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                handleSelectEntry(pillEntry);
            });

            pillEls.push(pillBtn);
            pillGroupEl.appendChild(pillBtn);
        });

        rightEl.appendChild(pillGroupEl);
        rowEl.appendChild(leftEl);
        rowEl.appendChild(rightEl);

        const navItem = { type: 'multi', rowEl, row, pills: row.pills, pillEls };
        navItems.push(navItem);

        rowEl.addEventListener('mouseenter', () => {
            if (activePinDrag && activePinDrag.activated) return;
            if (focusedRowIdx !== navIndex) {
                focusedRowIdx = navIndex;
                focusedPillIdx = getDefaultPillIdxForNavItem(navItem);
                applyFocusHighlight();
            }
        });
        rowEl.addEventListener('mousedown', (e) => {
            e.preventDefault();
        });
        rowEl.addEventListener('click', (e) => {
            if (Date.now() < suppressRowClickUntil) {
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            handleSelectEntry(row.defaultEntry);
        });

        return rowEl;
    }

    function createSection(titleText, subText = '') {
        const sec = document.createElement('div');
        sec.className = 'lms-section';
        const header = document.createElement('div');
        header.className = 'lms-section-header';
        const titleSpan = document.createElement('span');
        titleSpan.textContent = titleText;
        header.appendChild(titleSpan);
        if (subText) {
            const subSpan = document.createElement('span');
            subSpan.className = 'lms-section-sub';
            subSpan.textContent = subText;
            subSpan.title = subText;
            header.appendChild(subSpan);
        }
        sec.appendChild(header);
        return sec;
    }

    function buildUnifiedAllModelsGroup({ normalRows, orchestratorRows, hasOrch, pinnedSet }) {
        const filteredRows = filterUnifiedBrowseRows(normalRows, hasOrch ? orchestratorRows : [], {
            includeSingle: filterSingle,
            includeOrch: hasOrch ? filterOrch : false,
        });

        const groupEl = document.createElement('div');
        groupEl.className = 'lms-all-models-group';

        const barEl = document.createElement('div');
        barEl.className = 'lms-collapse-bar';

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'lms-collapse-toggle';
        toggleBtn.setAttribute('data-group', 'all');
        toggleBtn.setAttribute('aria-expanded', isAllExpanded ? 'true' : 'false');
        toggleBtn.textContent = isAllExpanded
            ? `▾ 收起全部模型 (${filteredRows.length})`
            : `▸ 全部模型 (${filteredRows.length})`;
        toggleBtn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        toggleBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            isAllExpanded = !isAllExpanded;
            renderBody({ preserveScroll: true });
        });
        barEl.appendChild(toggleBtn);

        const tagsEl = document.createElement('div');
        tagsEl.className = 'lms-filter-tags';

        const makeFilterChip = (filterKey, label, title, isPressed, onToggle) => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'lms-filter-tag';
            chip.setAttribute('data-filter', filterKey);
            chip.setAttribute('aria-pressed', isPressed ? 'true' : 'false');
            chip.title = title;
            chip.textContent = label;
            chip.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
            chip.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                onToggle();
            });
            return chip;
        };

        tagsEl.appendChild(
            makeFilterChip('single', '单模型', '筛选单模型', filterSingle, () => {
                filterSingle = !filterSingle;
                if (!isAllExpanded) isAllExpanded = true;
                renderBody({ preserveScroll: true });
            })
        );

        if (hasOrch) {
            tagsEl.appendChild(
                makeFilterChip('orch', '编排', '筛选编排模型 (Orchestrator)', filterOrch, () => {
                    filterOrch = !filterOrch;
                    if (!isAllExpanded) isAllExpanded = true;
                    renderBody({ preserveScroll: true });
                })
            );
        }

        barEl.appendChild(tagsEl);
        groupEl.appendChild(barEl);

        if (isAllExpanded) {
            if (filteredRows.length > 0) {
                const listEl = document.createElement('div');
                listEl.className = 'lms-group-list';
                for (const row of filteredRows) {
                    listEl.appendChild(buildBrowseCatalogRow(row, pinnedSet, { showOrchBadge: true }));
                }
                groupEl.appendChild(listEl);
            } else {
                const emptyFilterEl = document.createElement('div');
                emptyFilterEl.className = 'lms-filter-empty';
                emptyFilterEl.textContent = '未选择模型类型，请勾选上方标签';
                groupEl.appendChild(emptyFilterEl);
            }
        }

        return groupEl;
    }

    function renderBody({ preserveScroll = false } = {}) {
        if (!bodyEl || !activeCatalog) return;
        cancelPinDrag();
        const prevScrollTop = preserveScroll ? bodyEl.scrollTop : 0;
        const prevFocusedIdx = preserveScroll ? focusedRowIdx : -1;
        const prevFocusedPillIdx = preserveScroll ? focusedPillIdx : 0;

        bodyEl.textContent = '';
        navItems = [];

        const pinnedSet = new Set(prefs.pinned);
        const trimmedQuery = searchQuery.trim();
        const isSearching = trimmedQuery.length > 0;

        if (isSearching) {
            // Search Mode: STRICTLY matched models only (no recent section, no collapsible bar)
            const matches = searchEntries(activeCatalog.flatEntries, trimmedQuery, prefs);
            if (matches.length === 0) {
                const emptyEl = document.createElement('div');
                emptyEl.className = 'lms-empty';
                emptyEl.textContent = '未找到匹配的模型';
                bodyEl.appendChild(emptyEl);
                focusedRowIdx = -1;
                focusedPillIdx = 0;
                return;
            }

            const sec = createSection(`命中 ${matches.length} 项`);
            for (const entry of matches) {
                sec.appendChild(
                    buildSingleEntryRow(entry, {
                        isPinned: pinnedSet.has(entry.key),
                        showOrchBadge: true,
                        showEffortBadge: true,
                    })
                );
            }
            bodyEl.appendChild(sec);
        } else {
            // Browse Mode: Single Unified Collapsible All-Models Bar (Top) + Mixed Recent Models (Bottom, closest to cursor/search)
            const { recentRows, normalRows, orchestratorRows } = partitionBrowseRows(activeCatalog, prefs);

            // 1. Top Section — Unified Collapsible All-Models Bar (Single + Orchestrator with multi-select filter chips)
            const hasOrch = Boolean(activeCatalog.hasOrchestrator && orchestratorRows.length > 0);
            if (normalRows.length > 0 || hasOrch) {
                bodyEl.appendChild(
                    buildUnifiedAllModelsGroup({
                        normalRows,
                        orchestratorRows,
                        hasOrch,
                        pinnedSet,
                    })
                );
            }

            // 2. Bottom Section — 常用模型 (Normal + Orchestrator with full inline effort pills, closest to trigger)
            if (recentRows.length > 0) {
                const pinnedRecentCount = recentRows.filter((row) => isCatalogRowPinned(row, pinnedSet)).length;
                const allowPinReorder = pinnedRecentCount >= 2;
                const recentSec = createSection('常用模型');
                for (const row of recentRows) {
                    recentSec.appendChild(
                        buildBrowseCatalogRow(row, pinnedSet, {
                            showOrchBadge: true,
                            allowPinReorder,
                            showDragHandle: allowPinReorder,
                        })
                    );
                }
                bodyEl.appendChild(recentSec);
            }

            if (navItems.length === 0 && !isAllExpanded) {
                const emptyEl = document.createElement('div');
                emptyEl.className = 'lms-empty';
                emptyEl.textContent = '暂无可用模型';
                bodyEl.appendChild(emptyEl);
            }
        }

        if (navItems.length > 0) {
            if (preserveScroll && prevFocusedIdx >= 0) {
                focusedRowIdx = Math.max(0, Math.min(prevFocusedIdx, navItems.length - 1));
            } else if (!isSearching) {
                const activeNavIdx = navItems.findIndex((item) =>
                    item.type === 'multi' ? item.row.isActive : item.entry.isActive
                );
                focusedRowIdx = activeNavIdx >= 0 ? activeNavIdx : 0;
            } else {
                focusedRowIdx = 0;
            }

            const curNav = navItems[focusedRowIdx];
            if (curNav.type === 'multi') {
                focusedPillIdx = preserveScroll
                    ? Math.max(0, Math.min(prevFocusedPillIdx, curNav.pills.length - 1))
                    : getDefaultPillIdxForNavItem(curNav);
            } else {
                focusedPillIdx = 0;
            }
            applyFocusHighlight({ scrollIntoView: !preserveScroll && !isSearching });
        } else {
            focusedRowIdx = -1;
            focusedPillIdx = 0;
        }

        if (preserveScroll) {
            bodyEl.scrollTop = prevScrollTop;
        } else if (isSearching) {
            bodyEl.scrollTop = 0;
        }
    }

    function openPanel(triggerEl, { allowLocked = false } = {}) {
        const provider = extractModelSelectorProvider(triggerEl);
        if (!provider) return false;
        if (!allowLocked && provider.lockedReason) return false;

        if (isQuotaOpen) {
            closeQuotaPanel({ restoreFocus: false });
        }

        if (provider.open && typeof provider.setIsOpen === 'function') {
            try {
                provider.setIsOpen(false);
            } catch (_err) {
                // Ignore native close failure
            }
        }

        activeTriggerEl = triggerEl;
        activeProvider = provider;
        activeCatalog = normalizeCatalog(provider);
        if (!prefsHydratedFromDisk) {
            prefs = loadPrefs();
            hydratePrefsFromDisk();
        }
        searchQuery = '';
        isComposing = false;
        isAllExpanded = false; // Always start collapsed on open
        filterSingle = true;   // Both multi-select filter chips checked by default
        filterOrch = true;

        ensureOverlay();
        if (searchInputEl) {
            searchInputEl.value = '';
        }
        if (clearBtnEl) {
            clearBtnEl.setAttribute('data-visible', 'false');
        }
        overlayEl.setAttribute('data-locked', activeCatalog.isLocked ? 'true' : 'false');
        if (lockedBannerEl && lockedBannerTextEl) {
            lockedBannerEl.setAttribute('data-visible', activeCatalog.isLocked ? 'true' : 'false');
            lockedBannerTextEl.textContent = activeCatalog.lockedReason || '';
        }

        positionOverlay(triggerEl);
        overlayEl.setAttribute('data-open', 'true');
        isOpen = true;
        renderBody({ preserveScroll: false });

        if (searchInputEl) {
            searchInputEl.focus();
            requestAnimationFrame(() => {
                if (isOpen && searchInputEl) {
                    searchInputEl.focus();
                }
            });
        }
        return true;
    }

    function closePanel({ restoreFocus = false } = {}) {
        cancelPinDrag();
        const hadOpen = isOpen || isQuotaOpen;
        if (!hadOpen && !overlayEl) return;
        isOpen = false;
        isComposing = false;
        if (overlayEl) {
            overlayEl.setAttribute('data-open', 'false');
        }
        if (isQuotaOpen) {
            closeQuotaPanel({ restoreFocus: false });
        }
        if (restoreFocus && hadOpen) {
            restoreEditorFocus();
        }
    }

    function togglePanel(triggerEl) {
        if (isOpen && activeTriggerEl === triggerEl) {
            closePanel({ restoreFocus: true });
            return;
        }
        if (isQuotaOpen && !isOpen) {
            closeQuotaPanel({ restoreFocus: false });
        }
        openPanel(triggerEl, { allowLocked: false });
    }

    function shouldHijackTrigger(triggerEl) {
        if (!triggerEl) return false;
        if (Date.now() < bypassNativeUntil) return false;
        if (triggerEl.getAttribute('aria-disabled') === 'true' || triggerEl.disabled === true) {
            return false;
        }
        const provider = extractModelSelectorProvider(triggerEl);
        if (!provider || provider.lockedReason) return false;
        return true;
    }

    // ========================================================================
    // Capture-Phase Document Listeners
    // ========================================================================

    const onPointerOrMouseDown = (e) => {
        const el = getElementFromTarget(e.target);
        const trigger = el ? el.closest(TRIGGER_SELECTOR) : null;

        if (trigger) {
            if (e.button !== 0) return;
            if (!shouldHijackTrigger(trigger)) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }

        // Click outside BOTH overlays closes them without swallowing the outside click;
        // clicking inside Quota popover must NOT close Model Search!
        const insideSearch = Boolean(overlayEl && overlayEl.contains(e.target));
        const insideQuota = Boolean(quotaOverlayEl && quotaOverlayEl.contains(e.target));
        if (!insideSearch && !insideQuota) {
            if (isOpen) {
                closePanel({ restoreFocus: false });
            } else if (isQuotaOpen) {
                closeQuotaPanel({ restoreFocus: false });
            }
        }
    };

    const onClickCapture = (e) => {
        const el = getElementFromTarget(e.target);
        const trigger = el ? el.closest(TRIGGER_SELECTOR) : null;
        if (!trigger) return;
        if (e.button !== 0) return;
        if (!shouldHijackTrigger(trigger)) return;

        e.preventDefault();
        e.stopImmediatePropagation();
        togglePanel(trigger);
    };

    const onKeyDownCapture = (e) => {
        const keyLower = (e.key || '').toLowerCase();
        const isShortcut = isMac
            ? (e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey && keyLower === 'm')
            : (e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && keyLower === 'm');

        if (isShortcut && !isComposing && !e.isComposing) {
            if (isOpen) {
                e.preventDefault();
                e.stopImmediatePropagation();
                closePanel({ restoreFocus: true });
                return;
            }
            if (isQuotaOpen) {
                e.preventDefault();
                e.stopImmediatePropagation();
                const trigger = quotaTriggerEl || findVisibleTrigger();
                closeQuotaPanel({ restoreFocus: false });
                if (trigger) openPanel(trigger, { allowLocked: true });
                return;
            }
            const trigger = findVisibleTrigger();
            if (trigger) {
                e.preventDefault();
                e.stopImmediatePropagation();
                openPanel(trigger, { allowLocked: true });
            }
            return;
        }

        if (!isOpen && !isQuotaOpen) return;

        // Protect IME composition while typing in Model Search
        if (isOpen && (isComposing || e.isComposing || e.keyCode === 229)) {
            return;
        }

        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (activePinDrag) {
                cancelPinDrag();
                return;
            }
            if (isOpen) {
                closePanel({ restoreFocus: true });
            } else {
                closeQuotaPanel({ restoreFocus: true });
            }
            return;
        }

        if (!isOpen) return;

        if (e.key === 'Tab') {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }

        if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (navItems.length > 0) {
                focusedRowIdx = (focusedRowIdx + 1) % navItems.length;
                focusedPillIdx = getDefaultPillIdxForNavItem(navItems[focusedRowIdx]);
                applyFocusHighlight({ scrollIntoView: true });
            }
            return;
        }

        if (e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (navItems.length > 0) {
                focusedRowIdx = (focusedRowIdx - 1 + navItems.length) % navItems.length;
                focusedPillIdx = getDefaultPillIdxForNavItem(navItems[focusedRowIdx]);
                applyFocusHighlight({ scrollIntoView: true });
            }
            return;
        }

        if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && searchQuery.length === 0) {
            const curItem = focusedRowIdx >= 0 ? navItems[focusedRowIdx] : null;
            if (curItem && curItem.type === 'multi' && curItem.pills.length > 1) {
                e.preventDefault();
                e.stopImmediatePropagation();
                const delta = e.key === 'ArrowRight' ? 1 : -1;
                focusedPillIdx = (focusedPillIdx + delta + curItem.pills.length) % curItem.pills.length;
                applyFocusHighlight();
            }
            return;
        }

        if (e.key === 'Enter') {
            e.preventDefault();
            e.stopImmediatePropagation();
            const curItem = focusedRowIdx >= 0 ? navItems[focusedRowIdx] : null;
            if (!curItem) return;
            const targetEntry = curItem.type === 'multi'
                ? (curItem.pills[focusedPillIdx] || curItem.row.defaultEntry)
                : curItem.entry;
            handleSelectEntry(targetEntry);
        }
    };

    const onWindowResize = () => {
        if (isOpen && activeTriggerEl) {
            positionOverlay(activeTriggerEl);
        }
        if (isQuotaOpen) {
            positionQuotaOverlay(quotaTriggerEl || activeTriggerEl);
        }
    };

    document.addEventListener('pointerdown', onPointerOrMouseDown, true);
    document.addEventListener('mousedown', onPointerOrMouseDown, true);
    document.addEventListener('click', onClickCapture, true);
    document.addEventListener('keydown', onKeyDownCapture, true);
    window.addEventListener('resize', onWindowResize);

    // ========================================================================
    // Continuous rAF-Throttled MutationObserver (Never Disconnects)
    // ========================================================================

    function scanTriggers() {
        const triggers = document.querySelectorAll(TRIGGER_SELECTOR);
        for (const el of triggers) {
            if (el.getAttribute('data-leviosa-model-search') === '1') continue;
            if (extractModelSelectorProvider(el)) {
                el.setAttribute('data-leviosa-model-search', '1');
            }
        }
        if (isOpen && activeTriggerEl && !document.body.contains(activeTriggerEl)) {
            closePanel({ restoreFocus: false });
        }
        if (isQuotaOpen && quotaTriggerEl && !document.body.contains(quotaTriggerEl)) {
            closeQuotaPanel({ restoreFocus: false });
        }
    }

    scanTriggers();

    let rafPending = false;
    const observer = new MutationObserver(() => {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
            rafPending = false;
            scanTriggers();
        });
    });
    const startObservingBody = () => {
        if (document.body) {
            scanTriggers();
            observer.observe(document.body, { childList: true, subtree: true });
        }
    };
    if (document.body) {
        startObservingBody();
    } else {
        document.addEventListener('DOMContentLoaded', startObservingBody, { once: true });
    }

    // Hot-reload cleanup hook
    window.__leviosaModelSearchCleanup = () => {
        cancelPinDrag();
        observer.disconnect();
        document.removeEventListener('DOMContentLoaded', startObservingBody);
        document.removeEventListener('pointerdown', onPointerOrMouseDown, true);
        document.removeEventListener('mousedown', onPointerOrMouseDown, true);
        document.removeEventListener('click', onClickCapture, true);
        document.removeEventListener('keydown', onKeyDownCapture, true);
        window.removeEventListener('resize', onWindowResize);
        closePanel({ restoreFocus: false });
        closeQuotaPanel({ restoreFocus: false });
        if (overlayEl) {
            overlayEl.remove();
            overlayEl = null;
        }
        if (quotaOverlayEl) {
            quotaOverlayEl.remove();
            quotaOverlayEl = null;
        }
        cachedCloudCodeService = null;
        quotaCache = null;
        document.getElementById(STYLE_ID)?.remove();
        document.querySelectorAll('[data-leviosa-model-search="1"]').forEach((el) => {
            el.removeAttribute('data-leviosa-model-search');
        });
    };

    hydratePrefsFromDisk();
    console.log('⚡ [Antigravity Mod] 模型选择器极速搜索与原生风格配额窗口已就绪 (Cmd+Shift+M)');
}
