# AGENTS.md — helping a user run a local Qwen well

**Audience:** an AI agent setting up, tuning or debugging a local Qwen server for a
user. Read this instead of guessing from general knowledge: the numbers below were
measured, and several of them contradict advice that is commonly repeated.

**Ground rule: measure, do not extrapolate.** Every figure marked *(measured)* came
from one machine — RTX 4070 Ti 12 GB, 64 GB RAM, Windows, Strata 0.1.79, Qwen4-35B-A3B
UD-IQ4_XS. On other hardware the direction usually holds; the absolute values do not.

---

## 1. Probe the machine before recommending anything

Run these first. A recommendation made without them is a guess.

| Question | How to check |
|---|---|
| GPU and free VRAM | `nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv` |
| System RAM | `Get-CimInstance Win32_OperatingSystem` → `FreePhysicalMemory` |
| Disk for models | 33 GB download + ~23 GB prepared files for the 4-bit tier |
| Engine present | `%LOCALAPPDATA%\Strata\terminal\current\bin\strata.cmd`, or `llama-server --version` |
| Model files present | `<dataDir>\models\qwen4-35b-a3b\` — shard 1 (19.1 GiB), shard 2 / PLE (10.7 GiB), `mmproj-BF16.gguf` (0.86 GiB) |
| Network reality | `huggingface.co` may be unreachable; `hf-mirror.com` and `api.github.com` usually are |

Do not tell the user "it should fit" — compute the three parts separately: trunk
weights, the PLE table, and KV. They live in different places and have different
constraints.

## 2. Quantization follows VRAM, not preference

| VRAM | Build | Why |
|---|---|---|
| 8–12 GB | `UD-IQ4_XS` (32.9 GB download) with expert streaming | only part of the experts fit; the rest stream from RAM |
| 16 GB | `UD-IQ4_XS` or a `.strata` tier | better expert-cache hit rate, fewer PCIe reads |
| 24 GB | `UD-Q4_K_XL` | the whole trunk fits; name it as the comfortable baseline |
| 32 GB+ | `UD-Q6_K` / `UD-Q8_K_XL` | quality ceiling |

Two facts that surprise people:

- **A 12 GB card cannot run the 24 GB recipe.** At 256K context this build holds 11.2 GB
  of VRAM and about 50 GB of RAM *(measured)*. Both budgets matter.
- **The "35B" name is not the file size.** The 4-bit set is 32.9 GB because a 20B-parameter
  n-gram (PLE/engram) table rides along; that table can live on RAM or SSD.

## 3. Engine choice changes speed by 1.5–2.5×

| Engine | Strength | Cost |
|---|---|---|
| **Strata** | expert cache, PLE streaming, KV streaming, suffix-lookup speculation | Windows-oriented, own model preparation step, no LoRA |
| **llama.cpp** | simple, portable, `--lora` hot-swap | no expert cache: expect roughly half the decode rate on a 12 GB card |

Do not switch engines for a small tuning win. Switch when the user needs a capability
only one of them has (LoRA, multi-GPU, a non-Windows host).

## 4. The parameters that actually move the needle

### `--prefill` — the single biggest prefill win *(measured)*

Strata hardcodes `--prefill 4096` for the Qwen4 GGUF path, which bypasses the engine's
own chunk rule. On a 12 GB card the engine's `auto` rule does not apply either (it is
limited to cards above 16.5 GiB), so the value has to be set by hand:

| `--prefill` | 64K prompt | TTFT at 64K | answer quality |
|---|---|---|---|
| 4096 (default) | 4 068 tok/s | 15.9 s | baseline |
| 8192 | 5 139 tok/s (+26%) | 12.6 s | not regressed |
| **16384** | **5 372 tok/s (+32%)** | **12.1 s** | **identical to baseline** |
| 32768 | 5 371 tok/s (+32%) | 12.1 s | **degraded**: lost a value, mislabelled a metric |

**Recommend 16384, never 32768.** The extra chunk buys nothing because the prompt
working set stops growing at about 5 GiB (`borrowed N cache slots` is identical across
4096/16384/32768), and 32768 produced a measurably wrong answer on an enumerate-and-sort
task. `--tune quick` does **not** search this space; it changed nothing *(measured)*.

### Context tier — a restart, not a setting

The tier is a launch argument. Every switch is stop → launch → wait for readiness.

| Tier | TTFT at 64K | Decode | RAM left |
|---|---|---|---|
| 256K | ~12 s | ~76 tok/s | ~18 GB |
| 512K | ~3 min | ~70 tok/s | ~15 GB |
| 1M | ~8.2 min | ~57 tok/s | ~9.8 GB |

Guidance: 256K for agent work, 512K for a long document, 1M only for a single bulk read.
Opening a bigger tier permanently costs every turn, not just the first one, because the
KV cache takes VRAM from the expert cache.

### MTP and suffix-lookup speculation

- The neural MTP draft head gives +15–20% decode on hardware that supports it, but it
  needs tensors fetched from `huggingface.co`; where that host is blocked the build leaves
  a `.mtp_fetch.lock` and silently runs without it. Do not claim MTP is on — check for
  `drafts accepted` lines in the engine log.
- Strata's own suffix-lookup speculation runs regardless and is what produces the
  `suffix drafts: N windows, X of Y accepted` lines. Decode numbers already include it.
- On cards of 12 GB or less MTP is **off by default**; forcing it on costs about 1 GB.

### KV format and expert cache

- `--kv int8` is the default and halves KV versus fp16.
- `--kv q4_0` halves it again at a small precision cost — the right lever when the user
  wants more context without more RAM.
- Expert-cache hit rate is the best single health metric: 77–83% *(measured)* is healthy
  on a 12 GB card; a sudden drop means KV grew and stole slots.

### Thinking effort

`--effort off|low|high|xhigh` decides how long the model thinks before answering.
It does not change capability, only token spend and latency. For benchmarks, turn it
**off** — otherwise a 512-token cap is exhausted by reasoning and the answer looks empty.

## 5. What the user needs installed

Required:

1. **Strata Terminal** (or llama.cpp if the user wants LoRA).
   - Windows: `install.ps1` from the project's releases.
   - Where `github.com` is interfered with, fetch release assets through a mirror
     (for example `https://gh-proxy.com/https://github.com/...`); `api.github.com`
     usually answers directly even when the main host does not.
2. **Model files** — 32.9 GB. `huggingface.co` may be blocked; `hf-mirror.com` serves the
   same pinned revision at 18–38 MB/s *(measured)*. Verify sha256 against the sizes and
   hashes the engine expects; a truncated shard fails late and confusingly.
3. **Disk headroom** — the download plus ~23 GB of prepared files (trunk view, pack,
   expert profile).

Optional but often wanted:

4. **A Harness route** for the server. In DeepSeek Harness, a hand-declared pi-ai route
   **must** name a resolvable `apiKeyEnv`, or every request fails with
   `No API key for provider`. Any non-empty value works because local servers do not
   check it; store it in `$DSH_HOME/.credentials.yaml` under `refs:`.
5. **ComfyUI coexistence.** Both want the whole card. Prefer strict alternation
   (stop the LLM, generate, unload ComfyUI models via `POST /free`, restart the LLM) over
   trying to split VRAM; a 12 GB card at 256K leaves about 1 GB, which is not enough for
   any useful diffusion model.

## 6. Verification — mandatory after any tuning change

A speed win that changes answers is not a win. After changing prefill, KV, quantization
or MTP, run all three:

1. **Speed** — time to first token and decode tok/s on 8K / 32K / 64K prompts. Use a
   unique nonce per prompt, or the prefix cache will hide the prefill cost.
2. **Retrieval** — hide several unique codes at 15% / 50% / 85% of a long document and ask
   for all of them. All-or-nothing scoring; partial recall is a failure.
3. **Answer consistency** — one task that requires reading the whole prompt (enumerate N
   values across sections, sort them, attribute each). Compare against the previous
   configuration value by value. This is the test that caught `prefill=32768`.

Also record peak VRAM and free RAM. A configuration that passes speed and quality but
leaves 500 MB of RAM will fail on the user's next application launch.

## 7. Known failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `No API key for provider: <route>` | custom pi-ai route without a resolvable `apiKeyEnv` | add the reference and a value |
| Very slow prefill, GPU at 100% | KV spilled to host memory (VRAM exhausted) | lower context, use `--kv q4_0`/`k8v4`, or a smaller quantization |
| Prefill takes 20+ minutes | context far beyond what the card can hold | step the tier down; do not wait it out |
| Model loads but answers are wrong for long prompts | chunk size too aggressive or KV precision too low | go back to 16384 / int8 and re-run §6 |
| `--mtp on` stalls ~40 s every start | draft head needs `huggingface.co` | leave MTP off where that host is blocked |
| Two models "at once" is unusable | 11.2 GB + anything does not fit 12 GB | alternate them; unload between uses |

## 8. Do not

- Do not recommend the 1M tier as a default. It costs 8 minutes of prefill and leaves
  under 10 GB of RAM.
- Do not raise `--prefill` past 16384 without the §6 consistency test.
- Do not report decode speed without saying whether thinking was on and whether a draft
  head was active.
- Do not enable MTP and claim a speedup without re-running the coding/quality checks —
  the draft layer has a documented history of changing answers.
- Do not tune two variables at once; every claim in this file is a one-variable change
  against a measured baseline.
