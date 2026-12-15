# dsh-local-llm

A right-Sidebar control panel for a local, OpenAI-compatible LLM server in
[DeepSeek Harness](https://github.com/deepseek-ai/dsh): see whether it is up, start /
stop / restart it, and switch its context tier — without leaving the chat window.

![The panel in the right Sidebar](docs/panel.png)

## Why this exists

DeepSeek Harness picks a model by route; it cannot start or stop the process behind that
route. A local server is a process with a real lifecycle: it takes 30–50 seconds to load,
it holds most of the GPU, and engines such as Strata take their context size as a launch
argument rather than a request parameter. Changing "how much context this model has"
therefore means **restarting it**, and doing that by hand means switching to a terminal,
remembering the flags, and rebuilding the launch line from memory.

This plugin owns that lifecycle and puts it in the Sidebar.

## What it does

- **State** — whether the endpoint answers, which tier is running, and what the server is
  doing right now (loading, serving, stopping) with the engine's own status line.
- **Start / Restart / Stop** — three buttons, serialized so two operations can never race
  over the same port.
- **Context tiers** — 256K / 512K / 1M by default; switching stops the server, relaunches it
  with the tier's context, and waits for the endpoint to answer.
- **Guard rails** — tiers can carry a confirmation step (the 1M tier asks twice) and every
  button disables while an operation runs.

Nothing is Qwen4-specific: the launch command, stop command and tier table are
configuration, so the same panel drives llama.cpp, vLLM or any other OpenAI-compatible
server.

## Install

Requires a Harness that ships `@deepseek-ai/dsh-client-ui-sidebar-right` (the right
Sidebar's tab registry).

```powershell
# from a clone of this repository
#   Plugins > Add plugin > local directory   … or through the agent tool:
#   plugin_manager { action: "install_bundle", target: "<absolute path>" }
```

Then reload the page. The Sidebar's guide page lists **Local Qwen4**; opening it adds the
tab. (The tab strip's `+` only appears while a pane holds no guide tab, so the guide entry
is what makes the panel reachable.)

After installing, tell Harness which credential the route uses — the panel is independent
of that, but the model route is not:

```yaml
# profile patch
- id: llm-pi-ai
  config:
    providers:
      local-qwen4:
        api: openai-completions
        baseURL: http://127.0.0.1:8095/v1
        apiKeyEnv: LOCAL_QWEN4_API_KEY   # any non-empty value; local servers do not check it
        models:
          - id: qwen4-35b-a3b-ud-iq4_xs
            contextWindow: 262144
```

A custom route needs a resolvable credential reference. Leaving `apiKeyEnv` out only works
for routes that ship inside pi-ai's own catalog; for a hand-declared one the request fails
with `No API key for provider`.

## Configure

Edit the bundle's `cordis.patch.yml`. Every key is optional.

| Key | Default | Meaning |
|---|---|---|
| `controlPort` | `8096` | Loopback port the panel calls |
| `endpoint` | `http://127.0.0.1:8095/v1` | The model server's OpenAI-compatible base URL |
| `models` | one `official` entry | **Switchable builds.** A dictionary; each entry has `label`, `model` (API model id), `mode` (`launch` default, or `profile`), plus `launchModel`/`launchArgs`/`stopArgs`/`dataDir` for `launch` mode, or `profile` (a saved Strata run config JSON) for `profile` mode. In profile mode a tier rewrites `--max-context` in that JSON (a `.dsh-backup` is kept on first use) |
| `command` | auto-detect | Executable or `.cmd` shim to run; empty finds Strata's portable install |
| `launchArgs` | Strata line | Arguments for a launch; `{context}` `{model}` `{port}` `{dataDir}` are substituted (`{model}` is `launchModel` when set) |
| `stopArgs` | `[launch, --stop]` | Arguments that stop the server |
| `env` | `HF_ENDPOINT=…` | Extra environment for every spawn |
| `dataDir` | `D:\Strata-data` | Model/prepared-file folder, substituted into `{dataDir}` |
| `defaultTier` / `defaultModel` | `256k` / first key | What the panel shows before the first switch |
| `tiers` | 256k / 512k / 1m | Tier table: each key gets a `context`, `label`, `note` |
| `startTimeoutMs` | `300000` | Give up on a launch after this long |
| `stopTimeoutMs` | `90000` | Give up on a stop after this long |
| `readyTimeoutMs` | `60000` | Wait this long for the endpoint after a launch |

Switching models (`POST /select-model`) stops the current server and starts the selected
build, keeping the current tier name when that build has it. `mode: launch` builds stop via
`stopArgs`; `mode: profile` builds are spawned as `strata serve --profile <json>` and stop by
killing the process tree (fallback: whatever listens on the control port).

## Measured tiers (reference)

RTX 4070 Ti 12 GB + 64 GB RAM, Qwen4-35B-A3B UD-IQ4_XS on Strata 0.1.79, `prefill=16384`:

| Tier | First token at a 64K prompt | Decode | RAM left |
|---|---|---|---|
| 256K | ~12 s | ~76 tok/s | ~18 GB |
| 512K | ~3 min | ~70 tok/s | ~15 GB |
| 1M | ~8.2 min | ~57 tok/s | ~9.8 GB |

Smaller cards will see less; the point of the tier list is that these are the tradeoffs
made explicit instead of left in a README you have to go find.

## How it works

```
┌─────────── Browser (Client half) ───────────┐        ┌──── Host half ────┐
│ sidebar.right.pane.tab                      │  HTTP  │ plugin lifetime   │
│   Panel  ── fetch 127.0.0.1:8096 ───────────┼───────▶│ control server    │
└─────────────────────────────────────────────┘        │  /status /start   │
                                                       │  /stop /restart   │
                                                       │  /switch          │
                                                       └────────┬──────────┘
                                                                │ spawn / probe
                                                       ┌────────▼──────────┐
                                                       │ strata.exe        │
                                                       │ (or any server)   │
                                                       └───────────────────┘
```

The control server is a loopback endpoint rather than a Harness Remote on purpose: the
operations are machine processes, not session data, and a loopback endpoint keeps working
across Harness releases that change the Remote contract.

## Limits

- **A tier switch is a restart.** The engine takes `--context` at launch, so the panel stops
  the server, relaunches it and waits for the endpoint. Expect 30–50 seconds of downtime and
  a failed request if something is in flight.
- **The panel is the only caller.** No agent tool is registered: a model that can restart its
  own server can interrupt its own turn.
- **Loopback, no authentication.** The control server binds `127.0.0.1` and answers any local
  origin. Any local web page can call it. Do not bind it to a routable address.
- **The default launch line is Windows-shaped** (Strata's portable layout). Other platforms
  need their own `command`, `launchArgs` and `stopArgs`.
- **The server is not downloaded for you.** Point `dataDir` at model files that already exist.

## Adapting to another engine

Everything engine-specific lives in three keys. A llama.cpp server, for example:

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
stopArgs: []            # llama-server has no stop subcommand; see Limit above
endpoint: http://127.0.0.1:8080/v1
```

An empty `stopArgs` makes Stop a no-op, so pair it with a process manager or a wrapper
script that really stops the server.

## For agents

[`AGENTS.md`](AGENTS.md) is written for an AI agent helping a user run a local Qwen:
what to probe first, which quantization fits which VRAM, the parameter deltas that were
actually measured, what to install, and the three tests to re-run after any tuning change.
It exists because several commonly repeated recommendations are wrong on a 12 GB card.

## Development

| File | Role |
|---|---|
| `index.js` | Host half: control server, process lifecycle, tier substitution |
| `client.js` | Client half: Sidebar tab type, guide entry, panel |
| `cordis.patch.yml` | Bundle row and default configuration |
| `docs/DETAIL.md` | Plugin-manager detail page |
| `locale/*.json` | Panel title and description |

No build step: `client.js` is a lazy module factory (`window.__ModuleLoader__.load`) and
`index.js` is plain ESM. To check syntax:

```powershell
node --check index.js
node --check client.js
```

## License

MIT — see [LICENSE](LICENSE).
