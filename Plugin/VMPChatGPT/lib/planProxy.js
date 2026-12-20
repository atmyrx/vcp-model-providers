'use strict';

const { execFileSync } = require('node:child_process');

let cachedProxyUrl = null;
let cachedAt = 0;
let cachedAgentUrl = null;
let cachedAgent = null;
const PROXY_CACHE_TTL_MS = 15000;

function normalizeProxyUrl(raw) {
    if (typeof raw !== 'string') return null;
    let value = raw.trim();
    if (!value) return null;
    // Windows ProxyServer can be "http=127.0.0.1:7890;https=127.0.0.1:7890"
    if (value.includes('=')) {
        const map = new Map();
        for (const part of value.split(';')) {
            const idx = part.indexOf('=');
            if (idx > 0) {
                map.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim());
            }
        }
        value = map.get('https') || map.get('http') || '';
        if (!value) return null;
    }
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
        value = 'http://' + value;
    }
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed.href;
    } catch {
        return null;
    }
}

function readWindowsSystemProxy() {
    if (process.platform !== 'win32') return null;
    try {
        const out = execFileSync('reg.exe', [
            'query',
            'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
        ], { encoding: 'utf8', timeout: 2000, windowsHide: true });
        const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
        if (!enableMatch || parseInt(enableMatch[1], 16) !== 1) return null;
        const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/);
        if (!serverMatch) return null;
        return normalizeProxyUrl(serverMatch[1]);
    } catch {
        return null;
    }
}

function resolveProxyUrl() {
    const envProxy = process.env.VMP_PROXY_URL ||
        process.env.HTTPS_PROXY || process.env.https_proxy ||
        process.env.HTTP_PROXY || process.env.http_proxy;
    if (envProxy) return normalizeProxyUrl(envProxy);

    const now = Date.now();
    if (now - cachedAt < PROXY_CACHE_TTL_MS) {
        return cachedProxyUrl;
    }
    cachedProxyUrl = readWindowsSystemProxy();
    cachedAt = now;
    return cachedProxyUrl;
}

function resolveProxyDispatcher() {
    const proxyUrl = resolveProxyUrl();
    if (!proxyUrl) return undefined;
    if (cachedAgent && cachedAgentUrl === proxyUrl) {
        return cachedAgent;
    }
    try {
        const { ProxyAgent } = require('undici');
        cachedAgent = new ProxyAgent(proxyUrl);
        cachedAgentUrl = proxyUrl;
        return cachedAgent;
    } catch {
        return undefined;
    }
}

// Proxy-aware fetch wrapper: automatically honors env proxy or Windows system
// proxy (e.g. Clash/v2rayN 127.0.0.1:7890) while falling back cleanly to direct.
function vmpFetch(url, init = {}) {
    const dispatcher = resolveProxyDispatcher();
    if (dispatcher && !init.dispatcher) {
        return fetch(url, { ...init, dispatcher });
    }
    return fetch(url, init);
}

module.exports = Object.freeze({
    vmpFetch,
    resolveProxyUrl,
    normalizeProxyUrl
});
