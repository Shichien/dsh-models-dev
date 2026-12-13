# dsh-model-autosync

<p align="center">
  <img src="assets/logo.svg" alt="DSH Model Auto Sync 项目图标" width="128" height="128" />
</p>

<p align="center">
  <a href="https://github.com/Shichien/dsh-models-dev/actions/workflows/test.yml"><img alt="自动测试" src="https://github.com/Shichien/dsh-models-dev/actions/workflows/test.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/Shichien/dsh-models-dev/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/Shichien/dsh-models-dev?style=flat"></a>
  <a href="https://github.com/Shichien/dsh-models-dev/network/members"><img alt="Forks" src="https://img.shields.io/github/forks/Shichien/dsh-models-dev?style=flat"></a>
  <a href="https://github.com/Shichien/dsh-models-dev/blob/main/LICENSE"><img alt="许可证" src="https://img.shields.io/github/license/Shichien/dsh-models-dev"></a>
  <a href="https://github.com/Shichien/dsh-models-dev/releases"><img alt="包版本" src="https://img.shields.io/github/package-json/v/Shichien/dsh-models-dev?filename=package.json"></a>
</p>

<p align="center"><a href="https://star-history.com/#Shichien/dsh-models-dev&Date"><img alt="Star History 星标趋势" src="https://api.star-history.com/svg?repos=Shichien/dsh-models-dev&type=Date" width="600"></a></p>

[English](README.md)

DSH 插件（Host 侧，无前端产物）。**每次打开 DSH 页面时**，自动把第三方网关 `/models` 里新增的模型同步进模型配置，按家族各自走对应端点，并补好思考强度。

解决的四个重复劳动：

| 以前 | 现在 |
| --- | --- |
| 每次网关上了新模型，要手动去 Models 页点一次同步 | 打开页面就同步，节流合并，一次页面加载只发一次列举请求 |
| 每个新模型都要手写 `cordis.patch.yml` 里的 `models:` 条目 | 自动追加，且**从不改动**已有条目（你手调的名字、上下文窗口、思考映射全部原样保留） |
| Claude 模型被塞进 chat completions 路由 → 404 / 400 | 按 id 家族分流：Anthropic 协议走 anthropic 路由，国模走 completions，其余走 responses |
| 新模型没有 `reasoningEfforts`，思考档位调不出来 | 先查公开目录（models.dev + OpenRouter）拿到**这个模型真正支持的档位**，查不到才退回该路由已有形状 |

## 它怎么触发

- **页面打开**：`webServer.tapIndex` 在每次渲染 `index.html` 时被调用（刷新、开新标签、重启后首次访问都算），调度一次同步。
- **启动**：进程起来后延迟 `startupDelayMs` 跑一次。
- 两个触发会**合并**：同一时刻只挂一个待执行任务；`minIntervalMs` 内再触发直接跳过，所以连点五次刷新只发一轮列举请求。
- **手动**：`GET /model-autosync/status?sync=1` 强制立即同步（跳过节流），方便看第一份报告。

## 端点分流规则

网关（例如 `oinkie.top`）在同一个 host 上开三条路由，`api` 字段不同。插件按 `baseURL` 的 host + `apiKeyEnv` 把 provider 归成**一组**，一组共享一次列举结果，再按模型 id 家族分到各组内的目标路由：

| 家族 | 判定（id 小写包含） | 目标路由的 `api` |
| --- | --- | --- |
| `anthropic` | `claude`、`anthropic` | `anthropic-messages` |
| `completions` | `qwen` `qwq` `deepseek` `glm` `chatglm` `zhipu` `kimi` `moonshot` `minimax` `abab` `ernie` `wenxin` `doubao` `seed-` `hunyuan` `stepfun` `step-` `baichuan` `internlm` `yi-` `01-ai` `lingyi` `sensenova` `qianfan` `baidu` `metaso` `gpt-oss` | `openai-completions` |
| `responses` | 其余全部（GPT、Grok、Gemini、Codex、本地模型…） | `openai-responses` |

`overrides` 可以逐 id 钉死家族，或写 `skip` 永不纳入。家族没有对应路由时，模型进 `skipped` 报告，不会被硬塞。

## 思考档位从哪来

网关的 `/models` 只给 id，一个字都不提推理能力；路由里已有的 `reasoningEfforts` 是操作者从某个模型抄过去的约定，不是能力 —— 于是只吃 `low|medium|high` 的模型也被塞了 `xhigh`、`max`，选中就在请求上出错。档位按下面的顺序取：

| 顺序 | 来源 | 说明 |
| --- | --- | --- |
| 1 | `effortOverrides` | 你亲手钉死的，最高优先 |
| 2 | 档位别名 | 网关把档位烤进 id 时（`gemini-4-neon-xhigh`），基座在目录里就只给它那一档，避免在 `-xhigh` 上还能选 `low` |
| 3 | models.dev (`https://models.dev/api.json`) | 每模型 × 每 provider 的 `reasoning_options`；同一 id 被几十家转发，取多数派的档位集合 |
| 4 | OpenRouter (`https://openrouter.ai/api/v1/models`) | `reasoning.supported_efforts`，补 models.dev 未收录的新模型；`none` 折叠成 `off` |
| 5 | 路由已有形状 | 前四条都查不到时才用（如 `gemini-4-hydrogen-sonar` 这类本地别名） |

真机实测（2026-12，网关 34 个模型、新增 25 个）：目录命中 11、档位别名 11、只有 3 个退回路由形状。

| 模型 | 实际档位 |
| --- | --- |
| `gemini-3.1-pro-preview` | `low` `medium` `high`（没有 `xhigh`/`max`，旧逻辑会错给） |
| `gemini-3.6-flash` | `minimal` `low` `medium` `high` |
| `gemini-4-hydrogen` / `-neon` | `low` `medium` `high` `xhigh` |
| `gemini-4-hydrogen-xhigh` | 只有 `xhigh`（别名） |
| `claude-sonnet-5-5` / `-haiku-5-5` | `low` `medium` `high` `xhigh` `max` |
| `deepseek-v4.1-flash-1017` | `off` `low` `high` `max` |
| `gemini-4-hydrogen-sonar` / `-tiered-*` | 目录无此 id，退回路由形状 |

缓存：第一次拉 7 MB（约 2.8 s），蒸馏成 250 KB 的 id→档位索引写进 `<DSH_HOME>/cache/model-autosync/catalog.json`，之后读取 3 ms；默认 168 小时过期，下载失败用旧缓存，两个源全挂也不影响同步（退回第 4 档）。状态接口的 `effortSources` 会告诉你这次新增的模型各自走了哪一档。

## 配置

在 profile 的 patch 文件里重复 `id: model-autosync` 覆盖任意字段：

```yaml
- id: model-autosync
  config:
    dryRun: false            # 关掉试运行，开始真正写入
    minIntervalMs: 300000    # 5 分钟节流
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | `false` 时插件启动即退出（不注册路由、不调度） |
| `dryRun` | **`true`** | 只记录将追加什么，不写配置。确认无误后设 `false` |
| `syncOnStartup` | `true` | 启动时跑一次 |
| `syncOnPageOpen` | `true` | 每次页面加载触发（受节流约束） |
| `minIntervalMs` | `60000` | 两次真实列举之间的最小间隔 |
| `startupDelayMs` | `5000` | 启动后延迟，等网关和凭据就绪 |
| `discoveryTimeoutMs` | `20000` | 单次列举超时 |
| `settingsNamespace` | 自动 | 传给 `llm.discoverModels` 的存储命名空间，默认取 `llm-pi-ai` 条目的 id |
| `onlyProviders` | 全部 | 只管理列出的 provider 名 |
| `reasoning` | `true` | 是否给新模型补 `reasoningEfforts` |
| `reasoningFor` | 自动 | 按家族钉死映射，如 `{anthropic: {low: low, medium: medium, high: high}}`；`false` 表示该家族不加思考 |
| `effortOverrides` | `{}` | 按模型钉死档位，键写完整 id 或前缀（末尾带 `-`），值是从 `off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` 里挑的数组 |
| `catalog` | 见下节 | 公开档位目录：`{enabled, ttlHours, modelsDevURL, openrouterURL, cacheDir, timeoutMs}` |
| `families` | 见上表 | 覆盖家族关键词（小写子串） |
| `overrides` | `{}` | `{model-id: anthropic\|completions\|responses\|skip}` |
| `nonReasoning` | 内置列表 | id 含这些子串的不加 `reasoningEfforts`（默认含 `embed` `rerank` `whisper` `tts` `dall-e` `moderation` `ocr` `clip` `sd-` `flux` `stable-diffusion`） |
| `includeInput` | `true` | 把网关报的 `inputModalities` 写进 `input`（只保留 `text`/`image`） |

## 安全边界

- **不覆盖**：`planSync` 只对未知 id 调用 `push`；已有条目一个字段都不改。重复运行结果完全相同（幂等，有单测）。
- **不串路由**：同组内所有成员 provider 的已有 id 汇成一个集合，同一个模型绝不会同时进两条路由。
- **不吞错**：某个网关 401/超时会记进该组 `error`，其余网关照常处理；不会因为一个网关失败而丢整轮。
- **不留脏写**：`configEditor.edit` 因条目在读写之间被替换而拒绝时，重读配置重试一次。
- **密钥不出内存**：用 `credentials.resolve(apiKeyEnv)` 或环境变量解析，只把结果传给 `discoverModels`，任何日志、报告、HTTP 响应都不含密钥。

## 安装

把本仓库作为依赖加入负责加载插件 bundle 的 DSH profile，并在该 profile 的 `dsh.profile.bundles` 中加入 `dsh-model-autosync`。例如：

```json
{
  "dependencies": {
    "dsh-model-autosync": "github:Shichien/dsh-models-dev"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-model-autosync"]
    }
  }
}
```

请把这些字段合并进已有 `package.json`，不要覆盖文件里的其他配置。bundle 加载时，包里的 `dsh.bundle.patch` 元数据会自动注册 `cordis.patch.yml` 中的默认 host 条目。改依赖或 bundle 注册后需要重启 DSH。

初始配置为 `dryRun: true`。先看状态接口报告，确认新增条目落在正确路由后，再在 profile patch 中设为 `false`。插件不会改动已有模型条目。

安装后启动日志应出现：

```
model-autosync: ready (dryRun=true, throttle=60000ms, page-open=on)
```

## 验证

```bash
# 单测：家族判定、分组、追加、幂等、目录和档位校验
node --test test/*.test.js          # 21 passed

# 真机报告：强制同步一次并打印本次发现/追加了什么
curl -s "http://127.0.0.1:43120/model-autosync/status?sync=1"
```

第一次跑 keep `dryRun: true`，看 `added` 是否落在你想去的那条路由；确认后改成 `false`，再发一次 `?sync=1` 落盘，Models 页刷新即可看到。

## 状态响应示例

```json
{
  "status": "applied",
  "reason": "page-open",
  "discovered": 42,
  "added": [
    { "provider": "apig", "id": "glm-6" },
    { "provider": "apig-anthropic", "id": "claude-opus-4-6" }
  ],
  "skipped": [],
  "errors": [],
  "groups": [{ "group": "oinkie.top|APIG_API_KEY", "discovered": 42, "added": { "apig": ["glm-6"] } }]
}
```

## 文件

```
lib/families.js   家族判定表、默认思考映射、非推理名单
lib/merge.js      纯函数：配置校验、网关分组、档位决议、计划生成、层级合并
lib/catalog.js    公开档位目录：models.dev / OpenRouter 拉取、蒸馏、缓存、查表
lib/index.js      cordis 接线：触发、节流、列举、持久化、状态路由
test/merge.test.js
cordis.patch.yml  默认条目（dryRun 安全档）
```
