import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const INSTALLER = path.resolve(__dirname, '../scripts/install.mjs');

const FAKE_SERVER_JS = `'use strict';
app.get('/v1/models', async (req, res) => {
    const apiResponse = { status: 200, redirected: false, headers: new Headers() };
    let modelsData = { data: [] };
                modelsData = appendSemanticRouterModels(modelsData);
                res.json(modelsData);
});
const chatCompletionHandler = new ChatCompletionHandler({
    config: {}
});
`;

const FAKE_HANDLER_JS = `'use strict';
class Demo {
    async run(originalBody, req, abortController, semanticModelRouter, modelRedirectHandler, agentDelegation, occurrence, vcpchatExtensions, vcpToolUseForbidden, handoffGate, throwIfRequestAborted, fetchUpstreamWithUsage, createLoopCompaction, resolveNativeVcpTools, gateBusyAt) {
        const responseCacheKey = this.responseReplayCache.buildKey(originalBody);
        const loopCompaction = createLoopCompaction({});
        if (originalBody.model) {
            void responseCacheKey;
            void loopCompaction;
        }
        if (semanticModelRouter && typeof semanticModelRouter.isRoutingModel === 'function' && semanticModelRouter.isRoutingModel(originalBody.model)) {
            return null;
        }
      const nativeTools = resolveNativeVcpTools(originalBody, vcpchatExtensions, vcpToolUseForbidden);
      void nativeTools;
      let firstAiAPIResponse = await fetchUpstreamWithUsage('http://example.invalid', { body: '{}' });
      const opts = {
        fetchWithRetry: fetchUpstreamWithUsage,
      };
      void firstAiAPIResponse;
      void opts;
      loopCompaction?.atBreakpoint({ kind: 'reply_end', gateBusy: gateBusyAt({ handoffGate }) });
    }
}
`;

const FAKE_SIDEBAR_VUE = `<script setup lang="ts">
import { computed } from "vue";
const navItems = computed(() => appStore.navItems);
function search(searchTerm: string) {
  const matchedPlugins = buildPluginSearchItems(searchTerm);
  return matchedPlugins;
}
function pinnedList() {
  if (appStore.pinnedPlugins.length === 0) {
    return [];
  }
  return [
    ...appStore.pinnedPlugins.map<NavItem>((plugin) => ({
      target: plugin.manifest.name,
    })),
  ];
}
</script>
`;

const FAKE_PLUGIN_CONFIG_VUE = `<script setup lang="ts">
import { useRoute } from 'vue-router'
const isDistributedPlugin = computed(() => Boolean(pluginData.value?.isDistributed))
</script>
<template>
  <div>
    <button
          v-if="pluginData"
          type="button"
          variant="secondary"
          @click="savePluginConfig"
    >Save</button>
    <p v-if="pluginName" class="description">配置插件：{{ pluginName }}</p>
    <div v-if="pluginData" class="plugin-config-container"></div>
  </div>
</template>
`;

async function createFakeHost() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vmp-installer-test-'));
    await fs.mkdir(path.join(dir, 'modules'), { recursive: true });
    await fs.mkdir(path.join(dir, 'AdminPanel-Vue', 'src', 'components', 'layout'), { recursive: true });
    await fs.mkdir(path.join(dir, 'AdminPanel-Vue', 'src', 'views'), { recursive: true });

    await fs.writeFile(path.join(dir, 'server.js'), FAKE_SERVER_JS, 'utf8');
    await fs.writeFile(path.join(dir, 'modules', 'chatCompletionHandler.js'), FAKE_HANDLER_JS, 'utf8');
    await fs.writeFile(path.join(dir, 'AdminPanel-Vue', 'src', 'components', 'layout', 'Sidebar.vue'), FAKE_SIDEBAR_VUE, 'utf8');
    await fs.writeFile(path.join(dir, 'AdminPanel-Vue', 'src', 'views', 'PluginConfig.vue'), FAKE_PLUGIN_CONFIG_VUE, 'utf8');
    return dir;
}

function runInstaller(args) {
    return execFileSync(process.execPath, [INSTALLER, ...args], { encoding: 'utf8' });
}

test('installer dry-run, install, idempotent re-run, and byte-exact uninstall', async () => {
    const host = await createFakeHost();
    try {
        // 1. Dry-run makes zero changes.
        const dryOut = runInstaller(['--target', host, '--dry-run']);
        assert.match(dryOut, /Validation passed\. No files were modified\./);
        assert.equal(await fs.readFile(path.join(host, 'server.js'), 'utf8'), FAKE_SERVER_JS);
        await assert.rejects(() => fs.lstat(path.join(host, 'Plugin', 'VMP')));

        // 2. Install (--skip-build) copies plugins, patches host files, creates backup.
        const installOut = runInstaller(['--target', host, '--skip-build']);
        assert.match(installOut, /installed successfully/);
        assert.ok((await fs.lstat(path.join(host, 'Plugin', 'VMP', 'index.js'))).isFile());
        assert.ok((await fs.lstat(path.join(host, 'Plugin', 'VMPChatGPT', 'index.js'))).isFile());
        assert.ok((await fs.lstat(path.join(host, 'modules', 'modelProvider', 'providerRegistry.js'))).isFile());
        assert.ok((await fs.lstat(path.join(host, 'AdminPanel-Vue', 'src', 'pluginPanels.ts'))).isFile());
        assert.ok((await fs.lstat(path.join(host, 'AdminPanel-Vue', 'src', 'pluginPanels', 'VMP', 'index.vue'))).isFile());
        assert.ok((await fs.lstat(path.join(host, '.vmp-backup', 'manifest.json'))).isFile());

        const patchedServer = await fs.readFile(path.join(host, 'server.js'), 'utf8');
        const patchedHandler = await fs.readFile(path.join(host, 'modules', 'chatCompletionHandler.js'), 'utf8');
        const patchedSidebar = await fs.readFile(path.join(host, 'AdminPanel-Vue', 'src', 'components', 'layout', 'Sidebar.vue'), 'utf8');
        const patchedConfig = await fs.readFile(path.join(host, 'AdminPanel-Vue', 'src', 'views', 'PluginConfig.vue'), 'utf8');
        assert.ok(patchedServer.includes('resolveVmpModelExtension'));
        assert.ok(patchedHandler.includes('vmpRequestBinding'));
        assert.ok(patchedSidebar.includes('localPluginPanel'));
        assert.ok(patchedConfig.includes('localPluginPanel'));

        // 3. Re-run is idempotent and does not double-patch.
        const rerunOut = runInstaller(['--target', host, '--skip-build']);
        assert.match(rerunOut, /already patched, skipped/);
        assert.equal(await fs.readFile(path.join(host, 'server.js'), 'utf8'), patchedServer);
        assert.equal(await fs.readFile(path.join(host, 'modules', 'chatCompletionHandler.js'), 'utf8'), patchedHandler);

        // 4. Uninstall restores original host files byte-for-byte and removes VMP files.
        const uninstallOut = runInstaller(['--target', host, '--uninstall', '--skip-build']);
        assert.match(uninstallOut, /cleanly uninstalled/);
        assert.equal(await fs.readFile(path.join(host, 'server.js'), 'utf8'), FAKE_SERVER_JS);
        assert.equal(await fs.readFile(path.join(host, 'modules', 'chatCompletionHandler.js'), 'utf8'), FAKE_HANDLER_JS);
        assert.equal(await fs.readFile(path.join(host, 'AdminPanel-Vue', 'src', 'components', 'layout', 'Sidebar.vue'), 'utf8'), FAKE_SIDEBAR_VUE);
        assert.equal(await fs.readFile(path.join(host, 'AdminPanel-Vue', 'src', 'views', 'PluginConfig.vue'), 'utf8'), FAKE_PLUGIN_CONFIG_VUE);
        await assert.rejects(() => fs.lstat(path.join(host, 'Plugin', 'VMP')));
        await assert.rejects(() => fs.lstat(path.join(host, 'Plugin', 'VMPChatGPT')));
        await assert.rejects(() => fs.lstat(path.join(host, 'modules', 'modelProvider')));
        await assert.rejects(() => fs.lstat(path.join(host, 'AdminPanel-Vue', 'src', 'pluginPanels.ts')));
        await assert.rejects(() => fs.lstat(path.join(host, '.vmp-backup')));
    } finally {
        await fs.rm(host, { recursive: true, force: true });
    }
});
