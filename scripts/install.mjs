#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RELEASE_ROOT = path.resolve(__dirname, '..');
const BACKUP_DIR_NAME = '.vmp-backup';

const COPY_DIRS = [
    'Plugin/VMP',
    'Plugin/VMPChatGPT',
    'modules/modelProvider'
];

const PANELS_TS_SOURCE = `import { defineAsyncComponent, type Component } from 'vue'
import type { PluginInfo } from '@/types/api.plugin'

const pages = new Map<string, Component>()
const assets = import.meta.glob<{ default: Component }>('./pluginPanels/*/index.vue')
for (const [file, load] of Object.entries(assets)) {
  const name = file.split('/')[2]
  if (name && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(name)) {
    pages.set(name, defineAsyncComponent(async () => (await load()).default))
  }
}

export function localPluginPanel(plugin: PluginInfo | null | undefined) {
  if (!plugin || plugin.isDistributed || plugin.enabled !== true) return undefined
  return pages.get(plugin.manifest.name)
}
`;

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function parseArgs(argv) {
    const opts = {
        target: null,
        dryRun: false,
        skipBuild: false,
        uninstall: false,
        help: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--target') {
            opts.target = argv[++i] ?? null;
        } else if (arg.startsWith('--target=')) {
            opts.target = arg.slice('--target='.length);
        } else if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '--skip-build') {
            opts.skipBuild = true;
        } else if (arg === '--uninstall') {
            opts.uninstall = true;
        } else if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return opts;
}

function printHelp() {
    console.log(`Usage: node scripts/install.mjs --target <VCPToolBox路径> [options]

Options:
  --target <path>  Path to VCPToolBox root directory (defaults to cwd if valid)
  --dry-run        Validate target and print planned changes without writing
  --skip-build     Skip rebuilding AdminPanel-Vue via ensure_admin_panel.js
  --uninstall      Restore backed-up host files and remove VMP files
  -h, --help       Show this help message`);
}

async function exists(p) {
    try {
        await fs.lstat(p);
        return true;
    } catch (err) {
        if (err?.code === 'ENOENT') return false;
        throw err;
    }
}

async function resolveTarget(requested) {
    const candidate = path.resolve(requested ?? process.cwd());
    const hasServer = await exists(path.join(candidate, 'server.js'));
    const hasHandler = await exists(path.join(candidate, 'modules', 'chatCompletionHandler.js'));
    if (!hasServer || !hasHandler) {
        throw new Error(
            `Target does not look like a VCPToolBox root (missing server.js or modules/chatCompletionHandler.js): ${candidate}`
        );
    }
    return candidate;
}

function replaceOnce(source, anchor, replacement, label) {
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const original = anchor.split('\n').join(eol);
    const next = replacement.split('\n').join(eol);
    const index = source.indexOf(original);
    if (index < 0) {
        throw new Error(`Anchor not found (${label}): ${anchor.trim().slice(0, 80)}`);
    }
    if (source.indexOf(original, index + original.length) !== -1) {
        throw new Error(`Anchor matched more than once (${label}): ${anchor.trim().slice(0, 80)}`);
    }
    return source.slice(0, index) + next + source.slice(index + original.length);
}

function patchServerJs(text) {
    if (text.includes('resolveVmpModelExtension')) {
        return { content: text, skipped: true };
    }
    let out = text;

    const catalogRoute = "app.get('/v1/models', async (req, res) => {";
    out = replaceOnce(out, catalogRoute, [
        '// Optional third-party model extension. Native providers do not depend on it.',
        'function resolveVmpModelExtension() {',
        '    try {',
        '        const service = pluginManager.getServiceModule("VMP");',
        '        const extension = service?.getModelExtension?.();',
        '        if (!extension || typeof extension.extendCatalog !== "function" ||',
        '            typeof extension.bindExtension !== "function") return null;',
        '        return extension;',
        '    } catch { return null; }',
        '}',
        '',
        catalogRoute
    ].join('\n'), 'server.js#catalogRoute');

    const nativeCatalog = '                modelsData = appendSemanticRouterModels(modelsData);';
    out = replaceOnce(out, nativeCatalog, [
        nativeCatalog,
        '',
        '                // Only append to a successful, complete native catalog.',
        '                // Never route the native upstream request through an extension.',
        '                let vmpExtended = false;',
        '                const extension = resolveVmpModelExtension();',
        '                if (extension && apiResponse.status === 200 &&',
        '                    !apiResponse.redirected && Array.isArray(modelsData?.data) &&',
        '                    modelsData.has_more !== true && !modelsData.next &&',
        '                    !apiResponse.headers.get("link") && !res.destroyed) {',
        '                    const controller = new AbortController();',
        '                    const cancel = () => controller.abort();',
        '                    req.once("aborted", cancel);',
        '                    res.once("close", cancel);',
        '                    try {',
        '                        const extended = await extension.extendCatalog(',
        '                            modelsData, req, controller.signal',
        '                        );',
        '                        if (controller.signal.aborted || res.destroyed) return;',
        '                        if (extended !== modelsData && Array.isArray(extended?.data) &&',
        '                            extended.data.length > modelsData.data.length &&',
        '                            modelsData.data.every((item, i) => extended.data[i] === item) &&',
        '                            resolveVmpModelExtension() === extension) {',
        '                            modelsData = extended;',
        '                            vmpExtended = true;',
        '                        }',
        '                    } catch {',
        '                        if (controller.signal.aborted || res.destroyed) return;',
        '                        // Provider errors leave the original directory available.',
        '                    } finally {',
        '                        req.removeListener("aborted", cancel);',
        '                        res.removeListener("close", cancel);',
        '                    }',
        '                }'
    ].join('\n'), 'server.js#nativeCatalog');

    const sendCatalog = '                res.json(modelsData);';
    out = replaceOnce(out, sendCatalog, [
        '                if (vmpExtended) {',
        '                    res.setHeader("Cache-Control", "private, no-store");',
        '                    res.removeHeader("ETag");',
        '                    res.removeHeader("Last-Modified");',
        '                }',
        sendCatalog
    ].join('\n'), 'server.js#sendCatalog');

    const constructor = 'const chatCompletionHandler = new ChatCompletionHandler({';
    out = replaceOnce(out, constructor, [
        constructor,
        '    resolveVmpModelExtension,'
    ].join('\n'), 'server.js#constructor');

    return { content: out, skipped: false };
}

function patchChatCompletionHandler(text) {
    if (text.includes('vmpRequestBinding')) {
        return { content: text, skipped: true };
    }
    let out = text;

    out = replaceOnce(out,
        'const responseCacheKey = this.responseReplayCache.buildKey(',
        [
            'const vmpRequestedModel = originalBody.model;',
            '        const vmpReserved = typeof vmpRequestedModel === "string" &&',
            '            vmpRequestedModel.trim().toLowerCase().startsWith("vmp/");',
            '        let vmpRequestBinding = null;',
            '        const responseCacheKey = vmpReserved ? null : this.responseReplayCache.buildKey('
        ].join('\n'),
        'chatCompletionHandler.js#replay'
    );

    out = replaceOnce(out,
        'const loopCompaction = createLoopCompaction({',
        'const loopCompaction = vmpReserved ? null : createLoopCompaction({',
        'chatCompletionHandler.js#loopCompaction'
    );

    const route = 'if (originalBody.model) {';
    out = replaceOnce(out, route, [
        'if (vmpReserved) {',
        '                throwIfRequestAborted();',
        '                const extension = this.config.resolveVmpModelExtension?.();',
        '                if (!extension || typeof extension.bindExtension !== "function") {',
        '                    throw new Error("VMP_EXTENSION_UNAVAILABLE");',
        '                }',
        '                vmpRequestBinding = await extension.bindExtension({',
        '                    req, model: vmpRequestedModel, signal: abortController.signal,',
        '                    semanticModelRouter, modelRedirectHandler, agentDelegation,',
        '                    ...(typeof occurrence !== "undefined" ? { occurrence } : {})',
        '                });',
        '                throwIfRequestAborted();',
        '                if (!vmpRequestBinding ||',
        '                    typeof vmpRequestBinding.transport !== "function" ||',
        '                    typeof vmpRequestBinding.release !== "function" ||',
        '                    this.config.resolveVmpModelExtension?.() !== extension ||',
        '                    originalBody.model !== vmpRequestedModel) {',
        '                    throw new Error("VMP_EXTENSION_BINDING_FAILED");',
        '                }',
        '            } else ' + route
    ].join('\n'), 'chatCompletionHandler.js#route');

    const semantic = "if (semanticModelRouter && typeof semanticModelRouter.isRoutingModel === 'function' && semanticModelRouter.isRoutingModel(originalBody.model)) {";
    out = replaceOnce(out, semantic, semantic.replace('if (', 'if (!vmpReserved && '), 'chatCompletionHandler.js#semantic');

    const nativeTools = 'const nativeTools = resolveNativeVcpTools(originalBody, vcpchatExtensions, vcpToolUseForbidden);';
    out = replaceOnce(out, nativeTools, [
        'let nativeTools;',
        '      if (!vmpReserved) {',
        '        nativeTools = resolveNativeVcpTools(originalBody, vcpchatExtensions, vcpToolUseForbidden);',
        '      } else if (vmpRequestBinding.toolMode === "text-only") {',
        '        const nativeKeys = ["tools", "tool_choice", "parallel_tool_calls", "functions", "function_call"];',
        '        if (nativeKeys.some(key => Object.hasOwn(originalBody, key)) ||',
        '            (vcpchatExtensions && Object.hasOwn(vcpchatExtensions, "hostedNativeFc"))) {',
        '          throw new Error("VMP_NATIVE_TOOLS_UNSUPPORTED");',
        '        }',
        '        // No native debug injection. VCP text tools remain host-managed.',
        '        nativeTools = { body: originalBody, owned: false, explicitlyHosted: false };',
        '      } else if (vmpRequestBinding.toolMode === "explicit-native") {',
        '        nativeTools = resolveNativeVcpTools(originalBody, vcpchatExtensions, vcpToolUseForbidden, "false");',
        '      } else {',
        '        throw new Error("VMP_TOOL_MODE_UNAVAILABLE");',
        '      }'
    ].join('\n'), 'chatCompletionHandler.js#nativeTools');

    const pr753Anchor = 'const sendUpstream = projectHome?.wrapFetch(fetchUpstreamWithUsage) || fetchUpstreamWithUsage;';
    if (out.includes(pr753Anchor)) {
        out = replaceOnce(out,
            pr753Anchor,
            [
                'const sendBoundUpstream = vmpReserved',
                '        ? (_nativeUrl, options) => {',
                '            throwIfRequestAborted();',
                '            if (originalBody.model !== vmpRequestedModel ||',
                '                typeof options?.body !== "string") {',
                '                throw new Error("VMP_REQUEST_CHANGED");',
                '            }',
                '            return vmpRequestBinding.transport(null, {',
                '                body: options.body,',
                '                signal: options.signal ?? abortController.signal',
                '            });',
                '        }',
                '        : fetchUpstreamWithUsage;',
                '      const sendUpstream = projectHome?.wrapFetch(sendBoundUpstream) || sendBoundUpstream;'
            ].join('\n'),
            'chatCompletionHandler.js#firstFetchPr753'
        );
    } else {
        out = replaceOnce(out,
            'let firstAiAPIResponse = await fetchUpstreamWithUsage(',
            [
                'const sendBoundUpstream = vmpReserved',
                '                ? (_nativeUrl, options) => {',
                '                    throwIfRequestAborted();',
                '                    if (originalBody.model !== vmpRequestedModel ||',
                '                        typeof options?.body !== "string") {',
                '                        throw new Error("VMP_REQUEST_CHANGED");',
                '                    }',
                '                    return vmpRequestBinding.transport(null, {',
                '                        body: options.body,',
                '                        signal: options.signal ?? abortController.signal',
                '                    });',
                '                }',
                '                : fetchUpstreamWithUsage;',
                '            let firstAiAPIResponse = await sendBoundUpstream('
            ].join('\n'),
            'chatCompletionHandler.js#firstFetch'
        );

        out = replaceOnce(out,
            'fetchWithRetry: fetchUpstreamWithUsage,',
            'fetchWithRetry: sendBoundUpstream,',
            'chatCompletionHandler.js#fetchWithRetry'
        );
    }

    const cleanupAnchor = "      loopCompaction?.atBreakpoint({ kind: 'reply_end', gateBusy: gateBusyAt({ handoffGate }) });";
    out = replaceOnce(out, cleanupAnchor, [
        '      if (vmpRequestBinding) {',
        '        try { vmpRequestBinding.release(); }',
        '        catch { console.warn("[VMP] Request release failed."); }',
        '      }',
        cleanupAnchor
    ].join('\n'), 'chatCompletionHandler.js#cleanup');

    return { content: out, skipped: false };
}

function patchSidebarVue(source) {
    if (source.includes('localPluginPanel')) {
        return { content: source, skipped: true };
    }
    let result = replaceOnce(source,
        'import { computed } from "vue";',
        'import { computed, onMounted } from "vue";\n' +
        'import { localPluginPanel } from "@/pluginPanels";',
        'Sidebar.vue#imports'
    );
    result = replaceOnce(result,
        'const navItems = computed(() => appStore.navItems);',
        `const navItems = computed<NavItem[]>(() => {
  const items = [...appStore.navItems];
  const anchor = items.findIndex(item => item.target === "plugins");
  if (anchor < 0) return items;
  const entries = appStore.plugins.filter(plugin => localPluginPanel(plugin))
    .map<NavItem>(plugin => ({
      target: "plugin-" + plugin.manifest.name + "-config",
      pluginName: plugin.manifest.name,
      label: appStore.getPluginDisplayName(plugin.manifest.name),
      icon: plugin.manifest.icon || "extension",
      enabled: true,
    }));
  items.splice(anchor + 1, 0, ...entries);
  return items;
});

onMounted(() => {
  void appStore.ensurePluginsLoaded().catch(() => {
    // An unavailable optional plugin list cannot hide native navigation.
  });
});`,
        'Sidebar.vue#navItems'
    );
    result = replaceOnce(result,
        '  const matchedPlugins = buildPluginSearchItems(searchTerm);',
        `  const targets = new Set(matchedCoreNav.map(item => item.target));
  const matches = buildPluginSearchItems(searchTerm)
    .filter(item => !item.target || !targets.has(item.target));
  const matchedPlugins = matches.some(item => item.target) ? matches : [];`,
        'Sidebar.vue#search'
    );
    result = replaceOnce(result,
        '  if (appStore.pinnedPlugins.length === 0) {',
        `  const pinned = appStore.pinnedPlugins.filter(plugin => !localPluginPanel(plugin));
  if (pinned.length === 0) {`,
        'Sidebar.vue#pinnedCheck'
    );
    result = replaceOnce(result,
        '    ...appStore.pinnedPlugins.map<NavItem>((plugin) => ({',
        '    ...pinned.map<NavItem>((plugin) => ({',
        'Sidebar.vue#pinnedMap'
    );
    return { content: result, skipped: false };
}

function patchPluginConfigVue(source) {
    if (source.includes('localPluginPanel')) {
        return { content: source, skipped: true };
    }
    let result = replaceOnce(source,
        "import { useRoute } from 'vue-router'",
        "import { useRoute } from 'vue-router'\n" +
        "import { localPluginPanel } from '@/pluginPanels'",
        'PluginConfig.vue#imports'
    );
    result = replaceOnce(result,
        'const isDistributedPlugin = computed(() => Boolean(pluginData.value?.isDistributed))',
        `const isDistributedPlugin = computed(() => Boolean(pluginData.value?.isDistributed))
const customPanel = computed(() => {
  const plugin = pluginData.value
  if (!plugin || plugin.manifest.name !== pluginName.value) return undefined
  return localPluginPanel(plugin)
})`,
        'PluginConfig.vue#computed'
    );
    const saveAnchor = '          v-if="pluginData"\n          type="button"\n          variant="secondary"\n          @click="savePluginConfig"';
    result = replaceOnce(result, saveAnchor,
        `          v-if="pluginData && !customPanel"
          type="button"
          variant="secondary"
          @click="savePluginConfig"`,
        'PluginConfig.vue#saveButton'
    );
    result = replaceOnce(result,
        '<p v-if="pluginName" class="description">配置插件：{{ pluginName }}</p>',
        '<p v-if="pluginName && !customPanel" class="description">配置插件：{{ pluginName }}</p>',
        'PluginConfig.vue#description'
    );
    result = replaceOnce(result,
        '<div v-if="pluginData" class="plugin-config-container">',
        `<component v-if="customPanel" :is="customPanel" :key="pluginName" />
    <div v-else-if="pluginData" class="plugin-config-container">`,
        'PluginConfig.vue#container'
    );
    return { content: result, skipped: false };
}

async function copyTree(srcDir, dstDir) {
    await fs.mkdir(dstDir, { recursive: true });
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
        const srcPath = path.join(srcDir, entry.name);
        const dstPath = path.join(dstDir, entry.name);
        if (entry.isDirectory()) {
            await copyTree(srcPath, dstPath);
        } else if (entry.isFile()) {
            await fs.copyFile(srcPath, dstPath);
        }
    }
}

async function loadManifest(backupDir) {
    const manifestPath = path.join(backupDir, 'manifest.json');
    if (!(await exists(manifestPath))) {
        return { version: 1, files: {} };
    }
    return JSON.parse(await fs.readFile(manifestPath, 'utf8'));
}

async function saveManifest(backupDir, manifest) {
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(
        path.join(backupDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2) + '\n',
        'utf8'
    );
}

async function install(target, opts) {
    const backupDir = path.join(target, BACKUP_DIR_NAME);
    const patchTargets = [
        { rel: 'server.js', patch: patchServerJs },
        { rel: 'modules/chatCompletionHandler.js', patch: patchChatCompletionHandler },
        { rel: 'AdminPanel-Vue/src/components/layout/Sidebar.vue', patch: patchSidebarVue },
        { rel: 'AdminPanel-Vue/src/views/PluginConfig.vue', patch: patchPluginConfigVue }
    ];

    // Pre-validate every patch target before making any disk changes.
    const planned = [];
    for (const item of patchTargets) {
        const abs = path.join(target, item.rel);
        if (!(await exists(abs))) {
            throw new Error(`Required host file not found: ${abs}`);
        }
        const originalBytes = await fs.readFile(abs);
        const originalText = originalBytes.toString('utf8');
        const result = item.patch(originalText);
        planned.push({ ...item, abs, originalBytes, ...result });
    }

    if (opts.dryRun) {
        console.log(`[dry-run] Target: ${target}`);
        for (const dir of COPY_DIRS) {
            console.log(`[dry-run] Would copy ${dir}/`);
        }
        console.log('[dry-run] Would write AdminPanel-Vue/src/pluginPanels.ts');
        console.log('[dry-run] Would write AdminPanel-Vue/src/pluginPanels/VMP/index.vue');
        console.log('[dry-run] Would write AdminPanel-Vue/src/pluginPanels/VMP/VmpProviders.vue');
        for (const item of planned) {
            console.log(`[dry-run] ${item.rel}: ${item.skipped ? 'already patched (skip)' : 'would patch (with backup)'}`);
        }
        console.log('[dry-run] Validation passed. No files were modified.');
        return;
    }

    // 1. Copy plugin & modelProvider directories.
    for (const rel of COPY_DIRS) {
        await copyTree(path.join(RELEASE_ROOT, rel), path.join(target, rel));
        console.log(`[install] Copied ${rel}/`);
    }

    // 2. Stage AdminPanel panel files.
    const panelRoot = path.join(target, 'AdminPanel-Vue', 'src');
    const vmpPanelDir = path.join(panelRoot, 'pluginPanels', 'VMP');
    await fs.mkdir(vmpPanelDir, { recursive: true });
    await fs.writeFile(path.join(panelRoot, 'pluginPanels.ts'), PANELS_TS_SOURCE, 'utf8');
    await fs.copyFile(
        path.join(RELEASE_ROOT, 'Plugin', 'VMP', 'admin', 'VmpAdminEntry.vue'),
        path.join(vmpPanelDir, 'index.vue')
    );
    await fs.copyFile(
        path.join(RELEASE_ROOT, 'Plugin', 'VMP', 'admin', 'VmpProviders.vue'),
        path.join(vmpPanelDir, 'VmpProviders.vue')
    );
    console.log('[install] Staged AdminPanel-Vue VMP panel files');

    // 3. Back up & patch host files (never overwrite an existing backup on re-run).
    const manifest = await loadManifest(backupDir);
    let manifestDirty = false;
    for (const item of planned) {
        if (item.skipped) {
            console.log(`[install] ${item.rel}: already patched, skipped`);
            continue;
        }
        if (!manifest.files[item.rel]) {
            const backupRel = item.rel.replace(/[\\/]/g, '__') + '.bak';
            await fs.mkdir(backupDir, { recursive: true });
            await fs.writeFile(path.join(backupDir, backupRel), item.originalBytes);
            manifest.files[item.rel] = {
                backupFile: backupRel,
                originalSha256: sha256(item.originalBytes)
            };
            manifestDirty = true;
        }
        await fs.writeFile(item.abs, item.content, 'utf8');
        console.log(`[install] Patched ${item.rel}`);
    }
    if (manifestDirty) {
        await saveManifest(backupDir, manifest);
        console.log(`[install] Saved backup manifest in ${path.join(BACKUP_DIR_NAME, 'manifest.json')}`);
    }

    // 4. Syntax check patched backend JS files.
    for (const rel of ['server.js', 'modules/chatCompletionHandler.js']) {
        execFileSync(process.execPath, ['--check', path.join(target, rel)], { stdio: 'inherit' });
    }
    console.log('[install] Syntax check passed for server.js and modules/chatCompletionHandler.js');

    // 5. Rebuild AdminPanel-Vue unless skipped.
    if (!opts.skipBuild) {
        const buildScript = path.join(target, 'scripts', 'ensure_admin_panel.js');
        if (await exists(buildScript)) {
            console.log('[install] Rebuilding AdminPanel-Vue...');
            execFileSync(process.execPath, [buildScript, '--force'], { cwd: target, stdio: 'inherit' });
        } else {
            console.log('[install] scripts/ensure_admin_panel.js not found, skipping AdminPanel build');
        }
    } else {
        console.log('[install] Skipped AdminPanel-Vue rebuild (--skip-build)');
    }

    console.log('\n[done] VMP & VMPChatGPT installed successfully.');
    console.log('Next steps:');
    console.log('  1. Restart VCPToolBox');
    console.log('  2. Open AdminPanel -> 工具 & 插件 -> VMP 模型供应商管理');
    console.log('  3. Click "Continue with ChatGPT" to authorize via official OpenAI SIWC');
    console.log('  4. Select vmp/chatgpt-plan/<model> in VCPChat (zero frontend changes)');
}

async function uninstall(target, opts) {
    const backupDir = path.join(target, BACKUP_DIR_NAME);
    const manifestPath = path.join(backupDir, 'manifest.json');
    if (!(await exists(manifestPath))) {
        throw new Error(`Backup manifest not found: ${manifestPath}`);
    }
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    const removePaths = [
        'Plugin/VMP',
        'Plugin/VMPChatGPT',
        'modules/modelProvider',
        'AdminPanel-Vue/src/pluginPanels.ts',
        'AdminPanel-Vue/src/pluginPanels/VMP'
    ];

    if (opts.dryRun) {
        console.log(`[dry-run] Uninstall target: ${target}`);
        for (const rel of Object.keys(manifest.files || {})) {
            console.log(`[dry-run] Would restore ${rel} from ${BACKUP_DIR_NAME}`);
        }
        for (const rel of removePaths) {
            console.log(`[dry-run] Would remove ${rel}`);
        }
        console.log('[dry-run] No files were modified.');
        return;
    }

    // Restore original host files byte-for-byte.
    for (const [rel, info] of Object.entries(manifest.files || {})) {
        const backupAbs = path.join(backupDir, info.backupFile);
        const bytes = await fs.readFile(backupAbs);
        if (info.originalSha256 && sha256(bytes) !== info.originalSha256) {
            throw new Error(`Backup checksum mismatch for ${rel}: ${backupAbs}`);
        }
        await fs.writeFile(path.join(target, rel), bytes);
        console.log(`[uninstall] Restored ${rel}`);
    }

    // Remove installed VMP directories/files.
    for (const rel of removePaths) {
        const abs = path.join(target, rel);
        if (await exists(abs)) {
            await fs.rm(abs, { recursive: true, force: true });
            console.log(`[uninstall] Removed ${rel}`);
        }
    }

    // Remove empty pluginPanels dir if nothing else lives there.
    const panelsDir = path.join(target, 'AdminPanel-Vue', 'src', 'pluginPanels');
    if (await exists(panelsDir)) {
        const rest = await fs.readdir(panelsDir);
        if (rest.length === 0) {
            await fs.rm(panelsDir, { recursive: true, force: true });
        }
    }

    // Clean backup dir after successful restore.
    await fs.rm(backupDir, { recursive: true, force: true });
    console.log('[uninstall] Removed .vmp-backup');

    if (!opts.skipBuild) {
        const buildScript = path.join(target, 'scripts', 'ensure_admin_panel.js');
        if (await exists(buildScript)) {
            console.log('[uninstall] Rebuilding AdminPanel-Vue...');
            execFileSync(process.execPath, [buildScript, '--force'], { cwd: target, stdio: 'inherit' });
        }
    }

    console.log('\n[done] VMP & VMPChatGPT cleanly uninstalled. Restart VCPToolBox to complete.');
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        printHelp();
        return;
    }
    const target = await resolveTarget(opts.target);
    if (opts.uninstall) {
        await uninstall(target, opts);
    } else {
        await install(target, opts);
    }
}

main().catch(err => {
    console.error(`[error] ${err?.message || err}`);
    process.exit(1);
});
