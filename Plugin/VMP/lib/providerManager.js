'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,39}$/;
const SERVICE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/;
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function fail(code) {
    throw Object.assign(new Error(code), { code });
}

function defaultStateFile() {
    if (process.platform === 'win32' && process.env.LOCALAPPDATA &&
        path.isAbsolute(process.env.LOCALAPPDATA)) {
        return path.join(process.env.LOCALAPPDATA, 'VCPToolBox', 'VMP', 'state.json');
    }
    return path.join(os.homedir(), '.vcptoolbox', 'vmp', 'state.json');
}

function loadPersistedState(stateFile) {
    if (!stateFile) return { providers: {} };
    try {
        if (!fs.existsSync(stateFile)) return { providers: {} };
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || typeof parsed.providers !== 'object') {
            return { providers: {} };
        }
        return { providers: parsed.providers };
    } catch {
        return { providers: {} };
    }
}

function savePersistedState(stateFile, data) {
    if (!stateFile) return;
    try {
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        const tmp = stateFile + '.' + crypto.randomUUID() + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmp, stateFile);
    } catch {
        // State persistence failure must not crash live runtime.
    }
}

function describe(name, row) {
    const manifest = row?.manifest;
    const service = row?.module;
    const declaration = manifest?.vmpProvider;
    if (!manifest || !service || !declaration ||
        name === 'VMP' || !SERVICE_NAME.test(name) ||
        manifest.name !== name || manifest.isDistributed === true ||
        manifest.pluginType !== 'service' ||
        manifest.communication?.protocol !== 'direct' ||
        declaration.version !== 1 ||
        typeof declaration.providerId !== 'string' ||
        !PROVIDER_ID.test(declaration.providerId)) return null;

    const descriptor = service.descriptor;
    if (!descriptor || !Object.isFrozen(descriptor) ||
        descriptor.version !== 1 ||
        descriptor.providerId !== declaration.providerId ||
        descriptor.serviceName !== name ||
        typeof service.attachVmp !== 'function' ||
        !['text-only', 'explicit-native'].includes(descriptor.toolMode)) {
        return null;
    }
    const label = descriptor.displayName;
    return Object.freeze({
        providerId: declaration.providerId,
        serviceName: name,
        displayName: typeof label === 'string' && label.trim() &&
            label.length <= 120 && !/\p{Cc}/u.test(label) ? label.trim() : name,
        version: typeof manifest.version === 'string'
            ? manifest.version.slice(0, 64) : null,
        toolMode: descriptor.toolMode
    });
}

function createProviderManager({
    pluginManager, createProviderRegistry, ProviderError, authorize,
    onCatalogInvalidated, stateFile = defaultStateFile()
} = {}) {
    if (!(pluginManager?.serviceModules instanceof Map) ||
        typeof pluginManager.getServiceModule !== 'function' ||
        typeof createProviderRegistry !== 'function' ||
        typeof ProviderError !== 'function' ||
        typeof authorize !== 'function' ||
        typeof onCatalogInvalidated !== 'function') {
        fail('VMP_INVALID_DEPENDENCIES');
    }

    const persisted = loadPersistedState(stateFile);
    const records = new Map();
    const attachedServices = new Map();
    const failures = new Map();
    const statsByProvider = new Map();
    let closed = false;
    let shutdownPromise = null;
    let generation = 0;

    function providerConfig(id) {
        if (!persisted.providers[id] || typeof persisted.providers[id] !== 'object') {
            persisted.providers[id] = {
                enabled: false,
                omitSampling: true,
                hiddenModels: []
            };
        }
        const entry = persisted.providers[id];
        if (!Array.isArray(entry.hiddenModels)) entry.hiddenModels = [];
        if (typeof entry.omitSampling !== 'boolean') entry.omitSampling = true;
        return entry;
    }

    function flushState() {
        savePersistedState(stateFile, persisted);
    }

    function ensureStats(id) {
        let s = statsByProvider.get(id);
        if (!s) {
            s = {
                requests: 0,
                succeeded: 0,
                failed: 0,
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                lastLatencyMs: null
            };
            statsByProvider.set(id, s);
        }
        return s;
    }

    function recordUsage(id, { ok = true, latencyMs = null, usage = null } = {}) {
        if (!PROVIDER_ID.test(id)) return;
        const s = ensureStats(id);
        s.requests += 1;
        if (ok) s.succeeded += 1;
        else s.failed += 1;
        if (Number.isFinite(latencyMs) && latencyMs >= 0) {
            s.lastLatencyMs = Math.round(latencyMs);
        }
        if (usage && typeof usage === 'object') {
            if (Number.isSafeInteger(usage.prompt_tokens) && usage.prompt_tokens > 0) {
                s.promptTokens += usage.prompt_tokens;
            }
            if (Number.isSafeInteger(usage.completion_tokens) && usage.completion_tokens > 0) {
                s.completionTokens += usage.completion_tokens;
            }
            if (Number.isSafeInteger(usage.total_tokens) && usage.total_tokens > 0) {
                s.totalTokens += usage.total_tokens;
            }
        }
    }

    function getStats(id) {
        const s = statsByProvider.get(id);
        return Object.freeze(s ? { ...s } : {
            requests: 0, succeeded: 0, failed: 0,
            promptTokens: 0, completionTokens: 0, totalTokens: 0,
            lastLatencyMs: null
        });
    }

    function hiddenModels(id) {
        const entry = persisted.providers[id];
        return new Set(Array.isArray(entry?.hiddenModels) ? entry.hiddenModels : []);
    }

    function isModelHidden(id, modelId) {
        return hiddenModels(id).has(modelId);
    }

    function setModelVisibility(id, modelId, visible) {
        assertId(id);
        if (typeof modelId !== 'string' || !MODEL_ID.test(modelId) ||
            typeof visible !== 'boolean') {
            fail('VMP_INVALID_REQUEST');
        }
        const cfg = providerConfig(id);
        const set = new Set(cfg.hiddenModels);
        if (visible) set.delete(modelId);
        else set.add(modelId);
        cfg.hiddenModels = [...set];
        flushState();
        invalidate(id);
        return Object.freeze({ modelId, visible });
    }

    function discover() {
        const available = new Map();
        const conflicts = new Set();
        for (const [name, row] of pluginManager.serviceModules) {
            try {
                if (typeof name !== 'string' || !row?.manifest?.vmpProvider) continue;
                const descriptor = describe(name, row);
                if (!descriptor) continue;
                const id = descriptor.providerId;
                if (available.has(id)) {
                    conflicts.add(id);
                    continue;
                }
                available.set(id, { descriptor, service: row.module });
            } catch {
                // A broken optional provider must not prevent other discovery.
            }
        }
        for (const id of conflicts) available.delete(id);
        return { available, conflicts };
    }

    function current(record) {
        if (!record || closed || record.retired ||
            records.get(record.descriptor.providerId) !== record) return false;
        try {
            const name = record.descriptor.serviceName;
            const row = pluginManager.serviceModules.get(name);
            return row?.module === record.service &&
                pluginManager.getServiceModule(name) === record.service &&
                describe(name, row)?.providerId === record.descriptor.providerId &&
                !closed && !record.retired;
        } catch {
            return false;
        }
    }

    function invalidate(id) {
        generation++;
        try {
            const result = onCatalogInvalidated(id, generation);
            if (result && typeof result.then === 'function') {
                Promise.resolve(result).catch(() => {});
            }
        } catch {
            // The generation remains invalid even if notification fails.
        }
    }

    const registry = createProviderRegistry({
        getServiceModule(name) {
            const record = attachedServices.get(name);
            return current(record) && record.phase === 'enabled'
                ? record.instance : null;
        },
        async authorize(input) {
            const record = records.get(input.providerId);
            if (!current(record) || record.phase !== 'enabled') return false;
            try {
                const granted = await authorize(input);
                return granted === true && current(record) &&
                    record.phase === 'enabled' && !input.signal?.aborted;
            } catch {
                return false;
            }
        }
    });

    function assertId(id) {
        if (typeof id !== 'string' || !PROVIDER_ID.test(id)) {
            fail('VMP_INVALID_PROVIDER');
        }
    }

    function retire(record) {
        if (record.retired) return;
        record.retired = true;
        record.phase = 'disabling';
        const name = record.descriptor.serviceName;
        if (attachedServices.get(name) === record) attachedServices.delete(name);
        try { record.unregister?.(); } catch { /* Already unavailable. */ }
        record.unregister = null;
        invalidate(record.descriptor.providerId);
    }

    function dispose(record) {
        if (record.disposal) return record.disposal;
        retire(record);
        record.disposal = Promise.resolve().then(async () => {
            try {
                if (record.pending) {
                    try { await record.pending; } catch { /* Initialization already failed. */ }
                }
                if (record.instance) await record.instance.detach();
            } finally {
                record.instance = null;
                const id = record.descriptor.providerId;
                if (records.get(id) === record) records.delete(id);
            }
        });
        return record.disposal;
    }

    async function enable(id, { omitSampling, persist = true } = {}) {
        assertId(id);
        if (closed) fail('VMP_CLOSED');
        const cfg = providerConfig(id);
        const resolvedOmit = typeof omitSampling === 'boolean'
            ? omitSampling : cfg.omitSampling;
        const { available, conflicts } = discover();
        if (conflicts.has(id)) fail('VMP_PROVIDER_CONFLICT');
        const discovered = available.get(id);
        if (!discovered) fail('VMP_PROVIDER_NOT_INSTALLED');

        const previous = records.get(id);
        if (previous) {
            if (current(previous) && previous.phase === 'enabled' &&
                previous.omitSampling === resolvedOmit) return;
            fail('VMP_PROVIDER_BUSY');
        }

        const { descriptor, service } = discovered;
        const record = {
            descriptor, service, omitSampling: resolvedOmit,
            phase: 'enabling', retired: false,
            pending: null, instance: null, unregister: null, disposal: null
        };
        records.set(id, record);
        failures.delete(id);

        record.pending = Promise.resolve().then(async () => {
            if (!current(record)) fail('VMP_PROVIDER_CHANGED');
            const instance = await service.attachVmp({
                version: 1,
                ProviderError,
                omitSampling: resolvedOmit,
                onChange() {
                    if (current(record)) invalidate(id);
                }
            });
            if (!instance || typeof instance.detach !== 'function') {
                fail('INVALID_PROVIDER_CONTRACT');
            }
            record.instance = instance;
            if (!current(record)) fail('VMP_PROVIDER_CHANGED');
            if (instance.descriptor?.providerId !== id ||
                instance.descriptor?.serviceName !== descriptor.serviceName ||
                typeof instance.management?.status !== 'function') {
                fail('INVALID_PROVIDER_CONTRACT');
            }

            const latest = discover();
            if (latest.conflicts.has(id) ||
                latest.available.get(id)?.service !== service) {
                fail('VMP_PROVIDER_CHANGED');
            }

            record.unregister = registry.register({
                providerId: id,
                serviceName: descriptor.serviceName
            });
            attachedServices.set(descriptor.serviceName, record);
            record.phase = 'enabled';
        });

        try {
            await record.pending;
            if (!current(record)) fail('VMP_PROVIDER_CHANGED');
            if (persist) {
                cfg.enabled = true;
                cfg.omitSampling = resolvedOmit;
                flushState();
            }
            invalidate(id);
        } catch (error) {
            const safe = new Set([
                'PLAN_STORAGE_PLATFORM_UNSUPPORTED',
                'PLAN_STORAGE_PROTECTION_UNAVAILABLE',
                'PLAN_STORAGE_DIRECTORY',
                'PLAN_STORAGE_BUSY',
                'PLAN_STORAGE_UNREADABLE',
                'PLAN_STORAGE_UNAVAILABLE',
                'INVALID_PROVIDER_CONTRACT',
                'VMP_PROVIDER_CHANGED'
            ]);
            const code = safe.has(error?.code)
                ? error.code : 'VMP_PROVIDER_INITIALIZATION_FAILED';
            if (!closed && !record.retired) failures.set(id, code);
            await dispose(record).catch(() => {});
            fail(code);
        } finally {
            record.pending = null;
        }
    }

    async function disable(id, { persist = true } = {}) {
        assertId(id);
        const record = records.get(id);
        failures.delete(id);
        if (persist) {
            const cfg = providerConfig(id);
            cfg.enabled = false;
            flushState();
        }
        if (!record) return false;
        await dispose(record);
        return true;
    }

    async function restore() {
        if (closed) return;
        const { available } = discover();
        for (const [id] of available) {
            const cfg = persisted.providers[id];
            if (cfg?.enabled === true && !records.has(id)) {
                await enable(id, {
                    omitSampling: typeof cfg.omitSampling === 'boolean' ? cfg.omitSampling : true,
                    persist: false
                }).catch(() => {});
            }
        }
    }

    function management(id) {
        assertId(id);
        const record = records.get(id);
        if (!current(record) || record.phase !== 'enabled' ||
            !record.instance?.management) fail('VMP_PROVIDER_NOT_ENABLED');
        return record.instance.management;
    }

    function toolMode(id) {
        const record = records.get(id);
        return current(record) && record.phase === 'enabled'
            ? record.descriptor.toolMode : null;
    }

    function list() {
        if (closed) return Object.freeze([]);
        const { available, conflicts } = discover();
        const result = [];
        for (const [id, entry] of available) {
            const record = records.get(id);
            const enabled = current(record) && record.phase === 'enabled';
            const cfg = persisted.providers[id];
            result.push(Object.freeze({
                ...entry.descriptor,
                enabled,
                omitSampling: record?.omitSampling ?? (typeof cfg?.omitSampling === 'boolean' ? cfg.omitSampling : true),
                phase: record?.retired ? 'disabling' :
                    enabled ? 'enabled' :
                    record?.phase === 'enabling' ? 'enabling' :
                    failures.has(id) ? 'failed' : 'disabled',
                error: failures.get(id) ?? null,
                hiddenModels: [...hiddenModels(id)],
                stats: getStats(id)
            }));
        }
        for (const id of conflicts) {
            result.push(Object.freeze({
                providerId: id, displayName: id,
                enabled: false, phase: 'conflict',
                error: 'VMP_PROVIDER_CONFLICT',
                hiddenModels: [],
                stats: getStats(id)
            }));
        }
        return Object.freeze(result);
    }

    async function reconcile() {
        if (closed) return;
        const { available, conflicts } = discover();
        const removals = [];
        for (const [id, record] of records) {
            if (conflicts.has(id) || available.get(id)?.service !== record.service ||
                !current(record)) removals.push(dispose(record));
        }
        const results = await Promise.allSettled(removals);
        if (results.some(item => item.status === 'rejected')) {
            fail('VMP_PROVIDER_CLEANUP_FAILED');
        }
    }

    function close() {
        if (shutdownPromise) return shutdownPromise;
        closed = true;
        shutdownPromise = Promise.allSettled(
            [...records.values()].map(dispose)
        ).then(results => {
            failures.clear();
            if (results.some(item => item.status === 'rejected')) {
                fail('VMP_PROVIDER_CLEANUP_FAILED');
            }
        });
        return shutdownPromise;
    }

    return Object.freeze({
        registry,
        list, enable, disable, restore, reconcile, management, toolMode,
        hiddenModels, isModelHidden, setModelVisibility,
        recordUsage, getStats,
        close,
        generation: () => generation
    });
}

module.exports = Object.freeze({ createProviderManager });
