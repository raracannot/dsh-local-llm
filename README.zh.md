# dsh-local-llm

一个 DeepSeek Harness 的右侧 Sidebar 控制面板：查看本地 OpenAI 兼容模型服务的状态，
启用 / 重启 / 关闭它，并切换上下文档位——全程不离开聊天窗口。

![面板在右侧 Sidebar 中](docs/panel.png)

## 为什么需要它

DeepSeek Harness 通过“路由”选择模型，但没法起停路由背后的进程。本地服务是真正的进程：
加载要 30–50 秒、占掉大半张显卡，而且像 Strata 这类引擎把上下文长度当成启动参数而不是请求参数。
想把“这个模型有多少上下文”从 256K 变成 512K，就得**重启它**——手动做这件事意味着切到终端、
记启动参数、凭记忆重拼一行命令行。

这个插件接管这套生命周期，把它放进 Sidebar。

## 功能

- **状态** — 端点是否应答、当前档位、服务现在在做什么（加载中 / 运行中 / 停止中），以及引擎自己的状态行。
- **启用 / 重启 / 关闭** — 三个按钮；操作串行化，两次操作不可能同时抢同一个端口。
- **上下文档位** — 默认 256K / 512K / 1M；切换会停服务、按新上下文重启、等端点应答。
- **保护** — 档位可要求二次确认（1M 档要点两次），操作进行中所有按钮禁用。

它不绑定 Qwen4：启动命令、停止命令和档位表都是配置项，所以同一块面板也能驱动 llama.cpp、
vLLM 或其他任何 OpenAI 兼容服务。

## 安装

需要带 `@deepseek-ai/dsh-client-ui-sidebar-right`（右侧 Sidebar 的标签注册表）的 Harness 版本。

```
Plugins > Add plugin > local directory
```

或者让 agent 调 `plugin_manager { action: "install_bundle", target: "<插件目录绝对路径>" }`。

安装完刷新页面。Sidebar 的 “开始” 页会列出 **本地 Qwen4**，点开即为面板。
（只有当面板里没有任何 guide 标签时，标签栏才会出现 `+`，所以要让入口出现在“开始”页。）

面板和模型路由是两件事。要让 Harness 能用这个模型，还需要在 profile patch 里声明路由：

```yaml
- id: llm-pi-ai
  config:
    providers:
      local-qwen4:
        api: openai-completions
        baseURL: http://127.0.0.1:8095/v1
        apiKeyEnv: LOCAL_QWEN4_API_KEY   # 任意非空值；本地服务不校验
        models:
          - id: qwen4-35b-a3b-ud-iq4_xs
            contextWindow: 262144
```

自定义路由必须有一个能解析到的凭据引用。省略 `apiKeyEnv` 只对 pi-ai 自带 catalog 的路由有效，
手声明的路由会报 `No API key for provider`。

## 配置

编辑插件的 `cordis.patch.yml`，所有键都是可选的。

| 键 | 默认值 | 含义 |
|---|---|---|
| `controlPort` | `8096` | 面板调用的回环端口 |
| `models` | 一个 `official` | **可切换的构建。** 字典；每项 `label`、`model`（API 模型 id）、`mode`（默认 `launch`，或 `profile`）。`launch` 模式用 `launchModel`/`launchArgs`/`stopArgs`/`dataDir`；`profile` 模式用 `profile`（Strata 运行配置 JSON），切档改写其中 `--max-context`（首次留下 `.dsh-backup`） |
| `endpoint` | `http://127.0.0.1:8095/v1` | 模型服务的 OpenAI 兼容地址 |
| `model` | `qwen4-35b-a3b-ud-iq4_xs` | 面板显示的模型名，也是 `{model}` 的替换值 |
| `command` | 自动探测 | 要运行的可执行文件或 `.cmd`；留空则找 Strata 便携安装位置 |
| `launchArgs` | Strata 启动行 | 启动参数；`{context}` `{model}` `{port}` `{dataDir}` 会被替换 |
| `stopArgs` | `[launch, --stop]` | 停止服务的参数 |
| `env` | `HF_ENDPOINT=…` | 每次启动附加的环境变量 |
| `dataDir` | `D:\Strata-data` | 模型/准备文件目录，替换 `{dataDir}` |
| `defaultTier` / `defaultModel` | `256k` / 第一个键 | 首次切换前显示的档位 / 模型 |
| `tiers` | 256k / 512k / 1m | 档位表：每个键含 `context`、`label`、`note` |
| `startTimeoutMs` | `300000` | 启动超时 |
| `stopTimeoutMs` | `90000` | 停止超时 |
| `readyTimeoutMs` | `60000` | 启动后等待端点应答的时长 |

切换模型（`POST /select-model`）会停掉当前服务再启动所选构建，若新构建也有当前档位名则沿用。`mode: launch` 通过 `stopArgs` 停止（`strata launch --stop`）；`mode: profile` 以 `strata serve --profile <json>` 后台启动，停止时杀进程树（兜底：杀掉控制端口上的监听进程）。

## 实测档位（参考）

RTX 4070 Ti 12 GB + 64 GB RAM，Qwen4-35B-A3B UD-IQ4_XS，Strata 0.1.79，`prefill=16384`：

| 档位 | 64K prompt 出首字 | decode | 剩余内存 |
|---|---|---|---|
| 256K | ~12 秒 | ~76 tok/s | ~18 GB |
| 512K | ~3 分钟 | ~70 tok/s | ~15 GB |
| 1M | ~8.2 分钟 | ~57 tok/s | ~9.8 GB |

显存更小的卡数字会更低；档位表的意义是让这些取舍显式可见，而不是藏在另一份文档里。

## 工作原理

- **Host 半边**：在插件生命周期内监听 `127.0.0.1:8096`，提供 `/status`、`/start`、`/stop`、
  `/restart`、`/switch`；负责 `spawn` 进程、探测端点、串行化操作。
- **Client 半边**：注册右侧 Sidebar 的标签类型和 guide 入口，面板每 2 秒轮询一次状态。

用回环 HTTP 而不是 Harness Remote 是刻意的：这些是机器进程操作，不是会话数据，
回环端点不会因为 Harness 升级改动 Remote 契约而失效。

## 限制

- **切换档位等于重启**：引擎在启动时接收 `--context`，所以会停机再启动，约 30–50 秒不可用；
  正在进行的请求会失败。
- **只有面板能调用**：不注册 agent 工具——能重启自己服务器的模型也能打断自己这一轮。
- **回环且无鉴权**：控制服务绑定 `127.0.0.1`，任何本地网页都能调用。不要绑到可路由地址。
- **默认启动行面向 Windows**（Strata 便携布局）；其他平台需要自己的 `command` / `launchArgs` / `stopArgs`。
- **不会替你下载模型**：`dataDir` 要指向已经存在的模型文件。

## 适配其他引擎

跟引擎有关的一切只在三个键里。例如 llama.cpp：

```yaml
command: C:\tools\llama-server.exe
launchArgs:
  - -m
  - D:\models\model.gguf
  - --host
  - 127.0.0.1
  - --port
  - '8080'
  - -c
  - '{context}'
  - -ngl
  - '99'
stopArgs: []            # llama-server 没有 stop 子命令，见上方限制
endpoint: http://127.0.0.1:8080/v1
```

`stopArgs` 为空时“关闭”按钮是空操作，这时需要搭配进程管理器或一个真正会停服务的包装脚本。

## 给 agent 的文档

[`AGENTS.md`](AGENTS.md) 写给“替用户配置本地 Qwen 的 AI agent”：先探测什么、哪个量化配多少显存、
哪些参数调整是实测有效的、需要安装哪些东西，以及每次调参后必须重跑的三种验证。
写它的原因是：12 GB 卡上有好几条流行的建议是错的。

## 开发

| 文件 | 作用 |
|---|---|
| `index.js` | Host：控制服务、进程生命周期、档位替换 |
| `client.js` | Client：Sidebar 标签类型、guide 入口、面板 |
| `cordis.patch.yml` | 插件行与默认配置 |
| `docs/DETAIL.md` | 插件管理页的详情文档 |
| `locale/*.json` | 面板标题与描述 |

没有构建步骤：`client.js` 是惰性模块工厂（`window.__ModuleLoader__.load`），`index.js` 是纯 ESM。
语法检查：

```powershell
node --check index.js
node --check client.js
```

## 许可

MIT —— 见 [LICENSE](LICENSE)。
