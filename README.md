# VMP — VCP 模型供应商扩展 & ChatGPT 订阅插件

> Vendor-neutral model provider extension for **VCPToolBox**, bundled with an official **OpenAI Sign in with ChatGPT (SIWC)** provider plugin. Zero VCPChat frontend changes. Zero external npm dependencies.

这是一套面向 **VCPToolBox** 的第三方扩展插件组合：

- **`VMP`（VMP 模型供应商管理）**：通用扩展模型供应商底座，负责目录增量分发、请求级严格绑定、启停与状态持久化、模型显隐开关以及管理面板入口（挂载于后台左侧 **「工具 & 插件」** 下）。虽然当前首发只附带了 ChatGPT 订阅供应商，但底层接口与具体厂商解耦，后续可按相同规范继续接入其他模型商或订阅源。
- **`VMPChatGPT`（VMP ChatGPT 订阅）**：基于 OpenAI 官方 **Sign in with ChatGPT (SIWC)** 协议实现的订阅供应商插件，将你自己的 ChatGPT 套餐模型（如 `vmp/chatgpt-plan/gpt-6.3-astra`、`gpt-6.2-sol` 等）直接带进 VCPChat 原生模型下拉列表。

---

## 先说清楚：这是官方 SIWC，不是反代

本项目 **不是逆向抓包，不是 Cookie 提取，也不是中转反代**：

- 使用 OpenAI 官方 **Sign in with ChatGPT (SIWC)** 标准 **OAuth 2.0 + PKCE** 授权流程，浏览器跳转至 `https://auth.openai.com` 由用户亲自确认授权范围。
- 授权完成后直连官方 `https://api.openai.com/v1/models` 与 `https://api.openai.com/v1/responses`，不经过任何第三方中转服务器。
- 仅面向**本地个人 VCP 实例**使用，严禁将订阅额度改造为对外分发的通用 API 代理。
- 现有普通 API 渠道（如 New API 或其他中转/官方接口）**原样保留、互不干扰**；扩展模型故障时显式报错，**绝不静默回退**到付费 API 渠道。

---

## 核心特性

- **零 VCPChat 前端改动**：扩展模型通过 `/v1/models` 增量下发为 `vmp/<providerId>/<model>`，直接出现在 VCPChat 原生模型选择器中。
- **零外部 npm 依赖**：`Plugin/VMPChatGPT/package.json` 的 `dependencies` 为空 `{}`：
  - 凭据本地存储：Node 原生 `crypto` AES-256-GCM 原子加密文件（`accounts.vmp.enc`），损坏时 fail-closed 不覆盖。
  - ID Token 验签：动态 OIDC Discovery + Node 原生 `crypto` RS256/ES256 JWKS 验签。
  - 系统代理感知：自动读取环境变量代理或 Windows 注册表系统代理（异步 `execFile` + 60s 缓存防阻塞，切换代理自动释放旧连接池；复用宿主已装 `undici` 的 `ProxyAgent`）。
  - 浏览器唤起：Windows 使用 `rundll32 url.dll,FileProtocolHandler` 安全传参，避免 `&` 截断 OAuth 查询串。
- **GPT-6.2 / GPT-6.3 Prompt Caching 适配**：
  - 将全部 `system` / `developer` 消息统一投影到 `input[]` 的 `role: "developer"`（避免 GPT-6.2/6.3 将顶层 `instructions` 视为不缓存的本轮附加字段）。
  - 请求同步携带话题级稳定 `session_id` 请求头与 `prompt_cache_key`（若上游以 HTTP 400 拒绝 `prompt_cache_key`，自动安全回退为仅发送 `session_id` 请求头）。
  - 支持 `<!-- VMP_CACHE_SPLIT -->` 显式消息边界切分，把静态人格/工具规范与动态上下文拆成独立 `developer` 消息；多轮对话中自动将切分后的动态 `developer` 块 **与** 动态 `MemoryThinkingTray` / RAG 托盘一并沉底至本轮最后一条 `user` 消息之前（等效 `depth=1`，避免托盘卡在巨型历史工具回执前面击穿缓存）。
  - **工具循环内冻结动态块**（`VMP_FREEZE_DYNAMIC_IN_LOOP`，默认开启）：在同一次用户回复的多轮工具续写循环内冻结首轮动态块与托盘内容，消除第 2 轮工具返回触发 RAG 刷新导致的缓存塌方；每轮新用户提问仍照常全量刷新，历史被压缩缩短时自动安全重锚定。
  - 内置只记录哈希/错误码、不打印正文/凭据的 `[VMPChatGPT][cache]`（含 `freeze=on|off`）、`[VMPChatGPT][err]` 与高上下文告警（`input_tokens >= 180000`）诊断日志，透传 `cached_tokens` / `cache_write_tokens` / `reasoning_tokens`；`session_id` 会跨全部 `developer` 块扫描话题路径，且采用轻量分块指纹降低超大上下文哈希开销。
- **原生图片输入（含扫描版 PDF 与工具看图）**：
  - 当账户 `/v1/models` 目录标明模型支持 `image` 时，自动将用户消息中的 PNG、JPEG、WebP、GIF Base64 图片或 `https://` 图片链接以 Responses API `input_image` 原样发送（支持透传 `detail: low | high | auto`，默认 `auto`）。
  - 同步打通 VCPChat 扫描版 PDF（前端已自动转为 JPEG `image_url`）以及 Agent 工具返回图片（如截图、浏览器视图）。
  - 音频、视频或不支持的图片格式柔和替换为文字说明占位，防止损坏内容写入历史造成话题永久报错；单次请求上限 `48 MB`。
  - 缓存诊断指纹对长 Base64 图片采用头尾轻量摘要，纯文本仍保持字符串形态不影响既有缓存前缀。
- **可开关的「思考过程」摘要展示（默认开启）**：
  - 管理页提供 **「显示思考过程」** 实时开关（持久化至 `state.json`），也可通过 `VMP_SHOW_REASONING_SUMMARY`（默认 `true`）设置初始默认值；开启时将上游公开思考摘要流转成聊天框可折叠的 `reasoning_content`（不混入正文），若某模型以 HTTP 400 拒绝 `reasoning.summary` 自动按模型回退。
  - 管理页统计卡片同步修复为实时累计 `Tokens` 与 `缓存命中`（`cachedTokens`）。
- **推理档位选择（默认档位 + 按模型展开后缀变体）**：
  - 在 VMP 管理页「模型目录」中，每个支持多档位推理的模型可直接下拉选择默认 `reasoning_effort`（如 `默认（不传）` / `low` / `medium` / `high` / `xhigh`），持久化至 `state.json`。
  - 勾选 **「展开后缀」** 后，`/v1/models` 会额外暴露 `vmp/<providerId>/<modelId>-low` / `-medium` / `-high` / `-xhigh` 变体；不同 Agent 可直接在 VCPChat 原生模型下拉列表中各自选档，请求发往上游时自动还原为真实模型名 + `reasoning_effort`。
  - 隐藏基础模型时，其展开的全部后缀变体一并隐藏并拒绝绑定。
- **可逆最小宿主接线**：附带一键安装与卸载脚本，安装前自动逐字节备份宿主原件，支持 `--dry-run` 预检和 `--uninstall` 完整回滚。

---

## 架构概览

```mermaid
flowchart TD
    UI["VCPChat 原生模型选择器\n(零前端改动)"] --> TB["VCPToolBox"]
    TB -->|"普通模型 (原链路不变)"| API["原有 API / New API 等渠道"]
    TB -->|"vmp/<providerId>/<model>"| VMP["VMP 模型供应商管理\n(modules/modelProvider + Plugin/VMP)"]
    VMP --> GPT["VMPChatGPT 插件\n(零外部依赖)"]
    VMP -.->|"可扩展其他供应商"| OTHER["未来其他模型商 / 订阅源"]
    GPT --> OAUTH["OpenAI 官方 SIWC\nOAuth 2.0 + PKCE"]
    GPT --> RESP["api.openai.com/v1/responses\n(SSE + Prompt Caching)"]
```

---

## 环境要求

- **Node.js** `>= 22.0.0`
- 已部署的 **VCPToolBox**（含 `server.js`、`modules/chatCompletionHandler.js`、`AdminPanel-Vue/`）
- 使用 `VMPChatGPT` 需拥有支持 SIWC 的 ChatGPT 订阅账号

---

## 安装与卸载

### 1. 预检（不修改任何文件）

```bash
node scripts/install.mjs --target /path/to/VCPToolBox --dry-run
```

### 2. 一键安装

```bash
node scripts/install.mjs --target /path/to/VCPToolBox
```

脚本会自动完成：
1. 复制 `Plugin/VMP/`、`Plugin/VMPChatGPT/`、`modules/modelProvider/`；
2. 挂载管理面板组件至 `AdminPanel-Vue/src/pluginPanels/`；
3. 将原始 `server.js`、`modules/chatCompletionHandler.js`、`Sidebar.vue`、`PluginConfig.vue` 逐字节备份至 `<VCPToolBox>/.vmp-backup/` 并写入最小可逆接线；
4. 执行 `node --check` 语法校验并触发 `scripts/ensure_admin_panel.js --force` 重建管理面板（可加 `--skip-build` 跳过）。

安装完成后**手动重启 VCPToolBox** 即可。

### 3. 一键卸载 / 回滚

```bash
node scripts/install.mjs --target /path/to/VCPToolBox --uninstall
```

脚本会校验 `.vmp-backup/manifest.json` 里的 SHA-256 哈希，逐字节还原 4 个宿主文件，并移除 VMP 相关插件与面板目录。

---

## 使用步骤

1. 打开 VCPToolBox Web 管理面板，在左侧 **「工具 & 插件」** 下进入 **「VMP 模型供应商管理」**。
2. 在 **VMP ChatGPT 订阅** 卡片中启用供应商，点击 **Continue with ChatGPT**。
3. 在弹出的 OpenAI 官方授权页确认允许本地 VCP 使用你的 ChatGPT 套餐额度。
4. 授权完成后，管理页会拉取可用模型目录（支持搜索、勾选是否对外展示、按模型设置默认推理档位或勾选「展开后缀」暴露 `-low / -medium / -high / -xhigh` 变体、手动“测试推理”以及刷新目录）。
5. 切回 VCPChat，在任意 Agent 的原生模型下拉列表中选择 `vmp/chatgpt-plan/...`（或勾选展开后的 `...-high` 等档位变体）即可开始对话（原有的人格、记忆/日记与 VCP 文本工具调用全部照常运行）。

---

## Prompt Caching 深度优化（插件底层做了哪些改造）

VCP 的 Agent 提示词、工具指南与日记 RAG 叠加后，单次输入很容易达到 `40k–60k+ tokens`，而一次带工具调用的回复往往要连续发 `3–8` 轮请求。如果静态前缀在任一环节被改写，整段提示词都会退回冷计费，快速耗尽 ChatGPT 的 5 小时订阅额度。

为此，`VMPChatGPT` 在底层做了 **5 项专门适配**：

1. **`system` 统一投影为 `input[]` 内的 `role: "developer"`（弃用顶层 `instructions`）**：
   GPT-6.2 / GPT-6.3 在 `/v1/responses` 中会将顶层 `instructions` 视为本轮附加字段，不参与跨轮前缀缓存；且首轮与追问时记忆托盘搬运会造成 `instructions` 与 `input[0]` 边界漂移。统一投影为 `input[]` 内的 `developer` 消息后，前缀起点彻底锁死。
2. **话题级稳定 `session_id` 请求头 + `prompt_cache_key` 双重亲和路由**：
   插件会跨全部 `developer` 块提取当前话题的不可变聊天记录路径（无路径时回退为静态首块哈希），派生确定性 `vmp-s-<hash>` 同时写入 `session_id` 请求头与 `prompt_cache_key`，将同一话题稳定路由至同一缓存节点并隔离不同话题。若上游对某个模型返回 HTTP 400 拒绝 `prompt_cache_key`，自动无感回退为仅发送 `session_id` 请求头。
3. **`<!-- VMP_CACHE_SPLIT -->` 显式消息边界切分 + 动态尾块自动沉底**：
   GPT-6.2 / GPT-6.3 严格按**消息边界**匹配前缀缓存。插件在 `<!-- VMP_CACHE_SPLIT -->` 处将系统提示词切分为「静态 `developer` 首块」与「动态 `developer` 尾块」（同时移除标记本身），并在多轮对话中将 **动态 `developer` 尾块 + 动态 `MemoryThinkingTray`（记忆思维托盘）** 一并沉底至本轮最后一条 `user` 消息之前（等效 `depth=1`，精准识别带换行的托盘块，不误伤单行静态 `dailychat` 系统规则）：
   ```text
   [静态 developer 前缀]
     → [第 1..N-1 轮完整历史对话与工具回执（逐字节不变）]
     → [沉底的动态 developer 尾块 + 记忆思维托盘]
     → [本轮最新 user 消息]
   ```
   跨消息追问时，不仅静态人设命中缓存，**已发生的全部历史对话与大型工具返回结果也能整段命中缓存**。
4. **同轮多步工具循环动态冻结（`VMP_FREEZE_DYNAMIC_IN_LOOP`，默认 `true`）**：
   在同一次用户提问触发的多步工具调用循环内，插件会自动锁定首步沉底锚点并冻结动态 `developer` 尾块与记忆托盘文本，消除第 2 步工具返回时因时间戳更新或重跑 RAG 造成的缓存塌方（实测工具续写命中率可达 **99.6%**）。用户发下一条新消息时自动解冻并全量刷新；若中途发生历史压缩（消息数变短），也会自动安全重锚定。
   （如希望工具循环内每次都重新读取最新托盘内容，可在插件配置中将其设为 `false`，仍保持沉底位置锁定。）
5. **零隐私泄露的 `[VMPChatGPT][cache]` 分块指纹诊断与管理端缓存看板**：
   插件按 8KB 分块计算短哈希（**零正文、零凭据**，长 Base64 图片仅取头尾轻量摘要），在日志中打印 `match=X/Y` 与精确失配位置（如 `diff=item[0]~char10240` 或 `diff=append@5`）；同时 `VMP` 管理面板的 **「Token 与缓存」** 卡片会实时汇总 `缓存命中数 (命中率%)`。

---

## `Agent/<名称>.txt` 占位符排布建议（无需固定模板）

每位用户的 `Agent/<名称>.txt` 人设结构与自装插件各不相同，**无需套用固定模板或推倒重写**。只需遵循 **「静态在上、动态在下、RAG 进托盘」** 这条原则，把混在人设前中段的“每轮必变”占位符挪到 `<!-- VMP_CACHE_SPLIT -->` 下方（或原生记忆思维托盘内）即可。

### VCP 官方常见占位符静 / 动态分类速查

| 推荐分区 | 常见官方占位符（参考 `config.env.example` / `toolbox_map.json` / 默认 Agent） | 为什么放这里 |
| :--- | :--- | :--- |
| **① 记忆思维托盘区**<br>（顶部 `<---VCP记忆思维区Start--->` … `End`） | `[[...日记本::...]]`、`<<...日记本>>`、`《《...日记本...》》`、`《《...知识库...》》`、`[[VCP元思考...]]` | 随每句提问语义检索变化的 RAG 记忆与元思考块。圈入原生托盘后，`VMPChatGPT` 会在多轮对话中自动将其沉底至末条 `user` 消息前，并在工具循环内冻结。 |
| **② 静态前缀区**<br>（`<!-- VMP_CACHE_SPLIT -->` 上方） | 角色人设正文、长期准则、手写工具速查、`{{VarUser}}`、`{{VarSystemInfo}}`、`{{VarToolList}}` / `{{VarToolLite}}`、`{{VarDailyNoteGuide}}`、`{{VarJEVTool}}`、`{{VarRendering}}`、`{{TarEmojiPrompt}}`、`{{*表情包}}`（以及指向静态文件的 `{{VarForum}}`、固定文本的 `{{VarHome}}`） | 跨轮次逐字不变的内容。放在上半区作为稳定缓存前缀，静态占比越高，跨消息追问省额度越明显。 |
| **③ 每轮动态尾区**<br>（`<!-- VMP_CACHE_SPLIT -->` 下方，或一并放入记忆思维托盘） | **实时时间 / 天气 / 日程（最常见的隐蔽缓存杀手）**：`{{TarSysPrompt}}`（官方默认展开含 `{{VarTimeNow}}` 当前时间与 `{{VCPWeatherInfo}}`！不少默认人设将其写在人设中段、`{{VarToolList}}` 之前，每分钟变动都会连累后方数万字工具说明整段失效）、`{{VarTimeNow}}`、`{{Date}}`、`{{Today}}`、`{{VCPWeatherInfo}}` / `{{VCPWeatherInfoNow}}`、`{{VCPNextSchedule}}` | 每分钟或每小时都会变化，必须放到切分标记下方，避免打断上方静态前缀。 |
| **③ 每轮动态尾区**<br>（同上） | **按问法动态展开/折叠的工具收纳箱（`toolbox_map.json`）**：`{{VCPFileToolBox}}`、`{{VCPMemoToolBox}}`、`{{VCPMediaToolBox}}`、`{{VCPSearchToolBox}}`、`{{VCPContactToolBox}}` 等 | 默认随每句提问语义动态切换展开/折叠状态，放在静态区中段会在追问时击穿前缀；移至 `<!-- VMP_CACHE_SPLIT -->` 下方即可（若希望留在静态区，也可搭配 VCP 原生 `[[VCPStaticFold::Lite]]` / `[[VCPStaticFold::Full]]` 固化折叠态，代价是关闭按问法动态折叠）。 |
| **③ 每轮动态尾区**<br>（同上） | **定时刷新或实时状态类插件占位符**：如 `{{VCPForumLister}}`（5 分钟刷新帖子列表）、被插件动态改写的首页/状态变量，以及自行安装的各类跨端流水、心境状态、实时看板类占位符 | 只要内容可能跨轮次变动，统一放到切分标记下方就能隔离开对静态前缀的影响。 |

### 三区位置示意骨架

```markdown
<---VCP记忆思维区Start--->
# 随每轮提问变化的 RAG 日记、知识库、元思考
<---VCP记忆思维区End--->

# 静态前缀区：固定人设、长期准则、{{VarUser}}、{{VarSystemInfo}}、
# {{VarToolList}}、{{VarDailyNoteGuide}}、{{VarRendering}}、{{TarEmojiPrompt}} 等

<!-- VMP_CACHE_SPLIT -->

# 每轮动态尾区：{{TarSysPrompt}}（含 {{VarTimeNow}} / {{VCPWeatherInfo}}）、
# {{VCPNextSchedule}}、{{VCPForumLister}}、动态折叠的 {{VCP*ToolBox}}、
# 以及其他会随轮次或时间变化的自定义插件占位符
```

### 3 步用日志自检你的 `Agent.txt`

1. 在同一话题里连续发 2 条普通消息（或触发一次工具调用）。
2. 在 VCPToolBox 日志（`ServerLog.txt`）中搜索 `[VMPChatGPT][cache]`，查看第 2 条请求的 `diff=...` 与 `cached=... / in=...`：
   - 若出现 **`diff=item[0]~charX`**（如 `char4200`）：说明系统提示词首块在约第 `X` 个字符附近发生了变动，击穿了静态前缀。找到该位置对应的动态变量或插件占位符，移至 `<!-- VMP_CACHE_SPLIT -->` 下方（或迁入记忆思维区托盘）即可。
   - 若显示 **`diff=append@...`** 且 `cached` 接近 `in`（扣除本轮新增消息与少量动态尾块）：说明前缀命中已达最优，无需调整。
3. 若单次输入达到 `>= 180000` tokens，日志会打印 `[VMPChatGPT][warn]` 提醒开启新话题或裁剪历史；跨天或长时间静置的旧话题缓存已过期，首轮会全量冷计费，建议长任务适时切新话题。

### 实测参考（`vmp/chatgpt-plan/gpt-6.3-astra`，同 2 条消息 + 1 次工具调用）

| 阶段 | 工具续写缓存命中 | 跨消息缓存命中 | 未缓存总输入 |
| :--- | :---: | :---: | :---: |
| 修复前基线 | 1,718 / 58,491 (`2.9%`) | 0 / 59,055 (`0%`) | 174,891 |
| `developer` 消息化 + `prompt_cache_key` | 57,998 / 58,220 (`99.6%`) | 0 / 58,228 (`0%`) | 116,372 |
| + 移出动态工具箱至分隔线下 | 57,926 / 58,148 (`99.6%`) | 21,888 / 58,509 (`37.4%`) | **94,693 (-45.9%)** |

> 注：以上数据来自本机 `ModelTrajectory` 与上游返回的 `usage.input_tokens_details.cached_tokens`。若希望跨消息命中进一步抬升，也可评估 VCP 原生的 `[[VCPStaticFold::Full]]` / `Lite`（代价是关闭按问法动态语义折叠）。

---

## 扩展新的模型供应商

`VMP` 对外通过 `service` / `direct` 插件契约发现供应商。新增一个供应商插件只需在 `plugin-manifest.json` 中声明 `vmpProvider` 字段，并导出：

- `descriptor`：`{ version: 1, providerId, serviceName, displayName, toolMode }`
- `attachVmp({ ProviderError, omitSampling })`：返回包含 `modelProvider`（实现 `isReady`、`listModels`、`generate`）、`management` 与 `detach()` 的受控句柄。

详细参考 `Plugin/VMPChatGPT/index.js` 与 `Plugin/VMPChatGPT/lib/planProvider.js`。

---

## 运行自测

```bash
npm test
```

包含 18 项离线单元测试（零依赖加载、AES-256-GCM 加密与损坏保护、OAuth PKCE + RS256 JWKS 验签、SSE 容错、请求兼容与缓存、`session_id` + `prompt_cache_key` 亲和、HTTP 400 回退、默认推理档位与后缀变体展开及隐藏传播/持久化、动态 `developer` 块沉底与同轮工具续写锚点锁定、首轮托盘边界与静态 `dailychat` 规则保护、`VMP_FREEZE_DYNAMIC_IN_LOOP` 工具循环冻结与高上下文告警、`planStore` mtime/size 缓存与异步代理探测、原生图片输入与 `detail` 透传、思考摘要实时开关与 HTTP 400 回退、实时 Token/缓存统计累加）以及安装/幂等重跑/逐字节卸载测试。

---

## 目录结构

```text
vcp-model-providers/
├── Plugin/
│   ├── VMP/                  # 通用模型供应商管理插件 & 管理页 Vue 组件
│   └── VMPChatGPT/           # 官方 SIWC ChatGPT 订阅插件（零外部依赖）
├── modules/
│   └── modelProvider/        # 宿主无关的供应商注册表、目录协调与请求绑定模块
├── scripts/
│   └── install.mjs           # 一键安装 / 预检 / 卸载回滚脚本
├── tests/
│   ├── vmp040.test.js        # 18 项核心离线测试
│   └── installer.test.mjs    # 安装与逐字节回滚测试
├── LICENSE
├── README.md
└── package.json
```

---

## 作者、声明与许可

- **作者**：瑶序&冬竹子（翔）
- **开源协议**：[MIT](./LICENSE)
- 本项目为社区第三方插件，与 OpenAI 及 VCP 官方无隶属关系。
- 请遵守 OpenAI 服务条款与 SIWC 使用边界，仅将订阅授权用于个人本地应用，**切勿**用于共享反代或商业转售。
