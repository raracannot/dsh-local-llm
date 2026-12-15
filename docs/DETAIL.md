# Local Qwen4 control

A right-Sidebar panel for a local, OpenAI-compatible LLM server. It shows whether the
endpoint answers, starts / restarts / stops the server, and switches its context tier.

## What it does

- **State** — endpoint reachability, active tier, current phase (loading / serving /
  stopping) and the engine's own status line.
- **Start / Restart / Stop** — three buttons. Every operation is serialized: a second
  click while one runs is refused instead of racing it.
- **Context tiers** — 256K / 512K / 1M by default. Switching stops the server, relaunches it
  with the new context and waits for the endpoint to answer.
- **Confirmation** — the 1M tier asks for a second click, because it leaves very little RAM
  and a long first-token wait.

## How to open it

The right Sidebar's guide page lists **本地 Qwen4 / Local Qwen4** as a card (the tab strip's
`+` only appears while a pane holds no guide tab). Pick the card and the panel opens in the
active pane. The tab keeps its body mounted, so switching tabs or Sessions does not reload it.

## Switching tiers is a restart

The Strata engine takes `--context` at launch, so changing the tier means:

1. stop the running instance,
2. launch it again with the new context,
3. wait for the model to load and the endpoint to answer.

That takes about **30–50 seconds**, during which the model is unreachable. Any request DSH
sends in that window fails; the panel disables its buttons while the switch runs.

Measured on RTX 4070 Ti 12 GB + 64 GB RAM, 256K with `prefill=16384`:

| Tier | First token at 64K prompt | Decode | RAM left |
|---|---|---|---|
| 256K | about 12 s | about 76 tok/s | about 18 GB |
| 512K | about 3 min | about 70 tok/s | about 15 GB |
| 1M | about 8.2 min | about 57 tok/s | about 9.8 GB |

## Configuration

The bundle patch (`cordis.patch.yml`) carries the settings. Every key is optional.

| Key | Meaning |
|---|---|
| `controlPort` | Loopback control port the panel calls (default `8096`) |
| `endpoint` | The model server's OpenAI-compatible base URL (default `http://127.0.0.1:8095/v1`) |
| `model` | Model id shown by the panel and substituted for `{model}` |
| `command` | Executable or `.cmd` to run; empty finds Strata's portable install |
| `launchArgs` | Launch arguments; `{context}` `{model}` `{port}` `{dataDir}` are substituted |
| `stopArgs` | Arguments that stop the server |
| `env` | Extra environment for every spawn |
| `dataDir` | Model folder substituted for `{dataDir}` |
| `defaultTier` | Tier shown before any switch |
| `tiers` | Tier table: each key gets `context`, `label`, `note` |
| `startTimeoutMs` / `stopTimeoutMs` / `readyTimeoutMs` | Timeouts for launch, stop, and the wait for the endpoint |

## Limits

- The model must already be downloaded into `dataDir`; the plugin runs no download of its own.
- `command` must exist. Without it the panel reports the missing path instead of starting anything.
- The panel is the only caller. No agent tool is registered, so the model cannot switch tiers or
  restart its own server. That is deliberate: a switch interrupts whatever request is in flight.
- The control server listens on loopback only and answers any local origin; it has no
  authentication. Do not bind it beyond `127.0.0.1`.
- Starting a different model family or changing the launch flags is a configuration edit,
  not a panel control.


## Multiple builds

When `models` lists more than one build, the panel shows a row of **模型** buttons. Selecting one
stops the current server and starts the selected build (`POST /select-model`). A build is either
`mode: launch` (a `strata launch` line, e.g. the official UD-IQ4_XS) or `mode: profile` (a saved
Strata run config JSON launched with `strata serve --profile <json>` — used for builds such as
SC117 abliterated that live as a custom run config). Tier buttons apply to the active build:
launch builds substitute `{context}`; profile builds rewrite `--max-context` in the run config.
Switching a model, like switching a tier, is a restart (~30–50 s).

Note for custom Qwen4 profiles: the Strata serve layer decides whether the engine reads images
from the run config's `model_name` (`build_of_model_name`); a custom name it cannot parse makes it
strip `--vision`. Using a recognised GGUF build name (e.g. `qwen4-35b-a3b-ud-iq4_xs`) keeps vision.
