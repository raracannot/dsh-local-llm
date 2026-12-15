/**
 * dsh-local-llm — Host half.
 *
 * Owns one local inference server (start / stop / restart) and a loopback
 * control server the Client panel talks to. Several Qwen4 builds can be
 * configured under `models`; the panel switches between them in addition to
 * switching context tiers.
 *
 * Why a loopback HTTP control server rather than a Harness Remote: these are
 * machine processes with side effects, not session data. A loopback endpoint
 * keeps the whole feature inside this package and survives Harness releases
 * that move the Remote contract.
 *
 * @module dsh-local-llm
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import path from 'node:path'

/** Defaults describe the setup the plugin was written against. */
const DEFAULTS = {
  controlPort: 8096,
  endpoint: 'http://127.0.0.1:8095/v1',
  /** Empty means "find strata.cmd in the usual portable install location". */
  command: '',
  /** Extra environment for every spawn. */
  env: { HF_ENDPOINT: 'https://hf-mirror.com' },
  dataDir: 'D:\\Strata-data',
  defaultTier: '256k',
  tiers: {
    '256k': { context: '256k', label: '256K', note: 'Daily agent use: 75 s prefill per 64K, ~76 tok/s decode' },
    '512k': { context: '512k', label: '512K', note: 'Long documents: ~3 min to first token, ~70 tok/s' },
    '1m': { context: '1m', label: '1M', note: 'One-off bulk read: 8.2 min to first token, ~57 tok/s, 9.8 GB RAM left' },
  },
  /** Strata launch arguments; `{context}` `{model}` `{port}` `{dataDir}` are substituted. */
  launchArgs: [
    'launch',
    '--family', 'qwen4-35b-a3b',
    '--model', '{model}',
    '--context', '{context}',
    '--vision', 'on',
    '--mtp', 'off',
    '--effort', 'high',
    '--parallel', '1',
    '--access', 'local',
    '--port', '{port}',
    '--data-dir', '{dataDir}',
    '--feed', 'https://gh-proxy.org/https://github.com/Niko1221/Strata/releases/latest/download',
    '--yes',
    '--no-tui',
    '--set', 'prefill=16384',
  ],
  stopArgs: ['launch', '--stop'],
  /** Arguments for a profile-based build (`mode: profile`): a saved run config JSON. */
  startArgs: ['serve', '--profile', '{profile}', '--port', '{port}'],
  stopProfileArgs: ['runtime', 'stop', '--profile', '{profile}'],
  startTimeoutMs: 300000,
  stopTimeoutMs: 90000,
  readyTimeoutMs: 60000,
}

const PHASE = { STOPPED: 'stopped', STARTING: 'starting', READY: 'ready', STOPPING: 'stopping', ERROR: 'error' }

/** Windows needs cmd.exe for .cmd shims; other platforms exec the binary directly. */
function shellFor(command, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    return { file: 'cmd.exe', argv: ['/c', command, ...args] }
  }
  return { file: command, argv: args }
}

function run(command, args, { timeoutMs, env }) {
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    const finish = (code, extra) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, out: extra ? out + extra : out })
    }
    const { file, argv } = shellFor(command, args)
    let child
    try {
      child = spawn(file, argv, { windowsHide: true, env: { ...process.env, ...env } })
    } catch (err) {
      resolve({ code: -1, out: String(err) })
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish(-1, `\n[timed out after ${Math.round(timeoutMs / 1000)} s]`)
    }, timeoutMs)
    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.stderr.on('data', (d) => { out += d.toString('utf8') })
    child.on('error', (err) => finish(-1, String(err)))
    child.on('close', (code) => finish(code))
  })
}

async function probe(endpoint, timeoutMs = 2500) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const url = endpoint.replace(/\/v1\/?$/, '') + '/v1/models'
    const res = await fetch(url, { signal: ctrl.signal })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Start a long-running foreground server (mode: profile) without waiting for it to exit. */
function spawnServer(command, args, { env }) {
  const { file, argv } = shellFor(command, args)
  const child = spawn(file, argv, { windowsHide: true, env: { ...process.env, ...env } })
  const box = { child, out: '' }
  const add = (d) => {
    box.out += d.toString('utf8')
    if (box.out.length > 400000) box.out = box.out.slice(-200000)
  }
  child.stdout.on('data', add)
  child.stderr.on('data', add)
  child.on('error', (err) => { box.out += '\n' + String(err) })
  return box
}

async function killTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    await run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: 15000, env: {} })
  } else {
    try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
  }
}

/** Fallback for a profile server started by an earlier plugin generation: kill whatever listens on the port. */
async function killPortListener(port) {
  if (process.platform !== 'win32' || !port) return false
  const r = await run('netstat', ['-ano'], { timeoutMs: 15000, env: {} })
  const pids = new Set()
  for (const line of (r.out || '').split(/\r?\n/)) {
    if (!line.includes(':' + port + ' ') || !/LISTENING/i.test(line)) continue
    const parts = line.trim().split(/\s+/)
    const pid = Number(parts[parts.length - 1])
    if (pid > 0) pids.add(pid)
  }
  for (const pid of pids) await killTree(pid)
  return pids.size > 0
}

function portOf(endpoint) {
  try {
    const u = new URL(endpoint)
    return Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
  } catch {
    return 0
  }
}

function fill(template, values) {
  return template.map((token) =>
    typeof token === 'string' ? token.replace(/\{(\w+)\}/g, (m, key) => (key in values ? String(values[key]) : m)) : token,
  )
}

/** '256k' / '512k' / '1m' / 262144 -> a token count. */
function parseTokens(value) {
  if (typeof value === 'number') return value
  const m = String(value || '').trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km])?$/)
  if (!m) return null
  const n = Number(m[1])
  if (m[2] === 'k') return Math.round(n * 1024)
  if (m[2] === 'm') return Math.round(n * 1024 * 1024)
  return Math.round(n)
}

/** @returns {string} the command to run, or '' when the configured one cannot be found. */
function resolveCommand(configured) {
  if (configured) return existsSync(configured) ? configured : ''
  if (process.platform !== 'win32') return ''
  const local = process.env.LOCALAPPDATA
  if (!local) return ''
  const candidate = path.join(local, 'Strata', 'terminal', 'current', 'bin', 'strata.cmd')
  return existsSync(candidate) ? candidate : ''
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig || {}) }

  // `models` is a dictionary; the old single-model configuration (no
  // `models`) still works and becomes one "default" entry.
  const models = {}
  if (config.models && typeof config.models === 'object' && Object.keys(config.models).length) {
    for (const [key, entry] of Object.entries(config.models)) {
      models[key] = { ...config, ...(entry || {}), key }
    }
  } else {
    models.default = { ...config, key: 'default' }
  }
  const modelKeys = Object.keys(models)
  const defaultModelKey = config.defaultModel && models[config.defaultModel] ? config.defaultModel : modelKeys[0]

  const state = {
    modelKey: defaultModelKey,
    tier: null,
    phase: PHASE.STOPPED,
    detail: 'nothing started by this plugin yet',
    since: Date.now(),
    lastError: '',
  }

  function modelOf(key) {
    return models[key] || models[state.modelKey] || models[modelKeys[0]]
  }

  function tiersOf(model) {
    return (model && model.tiers) || config.tiers
  }

  function defaultTierOf(model) {
    const tiers = tiersOf(model)
    const want = model.defaultTier || config.defaultTier
    return tiers[want] ? want : Object.keys(tiers)[0]
  }

  if (!state.tier) state.tier = defaultTierOf(modelOf(state.modelKey))

  let busy = false
  let server = null
  /** Live child for a `mode: profile` (strata serve) build. */
  let serveChild = null

  const setPhase = (phase, detail) => {
    state.phase = phase
    state.detail = detail
    state.since = Date.now()
  }

  /**
   * A `mode: profile` build runs a saved Strata run config (`strata runtime
   * start --profile`). Its context is a fixed argument inside that JSON, so the
   * tier is applied by rewriting `--max-context` in place (first use keeps a
   * `.dsh-backup` copy of the original).
   */
  function prepareProfile(model, tierKey) {
    const profilePath = model.profile
    const tiers = tiersOf(model)
    const spec = tiers[tierKey] || tiers[defaultTierOf(model)] || {}
    const tokens = spec.contextTokens || parseTokens(spec.context)
    if (!tokens) return profilePath
    const backup = profilePath + '.dsh-backup'
    if (!existsSync(backup)) copyFileSync(profilePath, backup)
    const cfg = JSON.parse(readFileSync(profilePath, 'utf8'))
    const args = Array.isArray(cfg.args) ? cfg.args.slice() : []
    const i = args.indexOf('--max-context')
    if (i >= 0 && i + 1 < args.length) args[i + 1] = String(tokens)
    else args.push('--max-context', String(tokens))
    cfg.args = args
    writeFileSync(profilePath, JSON.stringify(cfg, null, 1), 'utf8')
    return profilePath
  }

  function resolveModelCommand(model) {
    return resolveCommand(model.command || config.command)
  }

  async function status() {
    const model = modelOf(state.modelKey)
    const up = await probe(model.endpoint || config.endpoint)
    const cmd = resolveModelCommand(model)
    const cli = cmd && model.mode !== 'profile'
      ? await run(cmd, model.launchArgs.includes('--model') ? ['launch', '--status'] : ['runtime', 'status', '--profile', model.profile], { timeoutMs: 15000, env: model.env || config.env })
      : { out: '' }
    return {
      ok: true,
      endpointUp: up,
      phase: up && state.phase !== PHASE.STARTING ? PHASE.READY : state.phase,
      modelKey: state.modelKey,
      model: state.modelKey,
      modelId: model.model,
      modelLabel: model.label || state.modelKey,
      models: modelKeys.map((k) => {
        const m = models[k]
        return { key: k, label: m.label || k, model: m.model, mode: m.mode || 'launch' }
      }),
      tier: state.tier,
      tiers: tiersOf(model),
      state: { ...state },
      endpoint: model.endpoint || config.endpoint,
      command: { path: cmd, found: Boolean(cmd) },
      serverStatus: (cli.out || '').trim().slice(0, 1200),
    }
  }

  async function stop() {
    const model = modelOf(state.modelKey)
    const cmd = resolveModelCommand(model)
    if (!cmd) return { ok: false, error: 'no launch command configured or found' }
    setPhase(PHASE.STOPPING, 'stopping')
    if (model.mode === 'profile') {
      if (serveChild && serveChild.child && serveChild.child.exitCode === null) {
        await killTree(serveChild.child.pid)
      } else {
        await killPortListener(portOf(model.endpoint || config.endpoint))
      }
      serveChild = null
      const endpoint = model.endpoint || config.endpoint
      for (let i = 0; i < 15; i++) {
        if (!(await probe(endpoint))) break
        await sleep(1000)
      }
      setPhase(PHASE.STOPPED, 'stopped')
      return { ok: true }
    }
    const args = model.mode === 'profile'
      ? fill(model.stopProfileArgs || DEFAULTS.stopProfileArgs, { profile: model.profile, model: model.model, context: state.tier })
      : model.stopArgs
    const r = await run(cmd, args, { timeoutMs: config.stopTimeoutMs, env: model.env || config.env })
    setPhase(PHASE.STOPPED, 'stopped')
    return { ok: true, exit: r.code }
  }

  async function start(tier, modelKey) {
    const key = modelKey && models[modelKey] ? modelKey : state.modelKey
    const model = models[key]
    const tiers = tiersOf(model)
    const tierKey = tier && tiers[tier] ? tier : defaultTierOf(model)
    state.modelKey = key
    state.tier = tierKey
    const cmd = resolveModelCommand(model)
    if (!cmd) {
      state.lastError = 'no launch command configured or found'
      setPhase(PHASE.ERROR, state.lastError)
      return { ok: false, error: state.lastError }
    }
    const spec = tiers[tierKey] || {}
    setPhase(PHASE.STARTING, `loading ${key} / ${spec.label || tierKey} (typically 30-50 s)`)

    let args
    if (model.mode === 'profile') {
      if (!model.profile || !existsSync(model.profile)) {
        state.lastError = `profile not found: ${model.profile || '(unset)'}`
        setPhase(PHASE.ERROR, state.lastError)
        return { ok: false, error: state.lastError }
      }
      prepareProfile(model, tierKey)
      args = fill(model.startArgs || DEFAULTS.startArgs, {
        profile: model.profile,
        model: model.model,
        context: spec.context,
        contextTokens: spec.contextTokens || parseTokens(spec.context),
        dataDir: model.dataDir || config.dataDir,
        port: 8095,
      })
    } else {
      args = fill(model.launchArgs || DEFAULTS.launchArgs, {
        context: spec.context || tierKey,
        model: model.launchModel || model.model,
        port: 8095,
        dataDir: model.dataDir || config.dataDir,
      })
    }

    const env = model.env || config.env
    let r
    if (model.mode === 'profile') {
      // Foreground server (strata serve). We keep the child so stop can kill
      // its tree; the shell wrapper (cmd.exe) is the parent of the engine.
      serveChild = spawnServer(cmd, args, { env })
      r = { code: null, out: '' }
    } else {
      r = await run(cmd, args, { timeoutMs: config.startTimeoutMs, env })
    }

    const endpoint = model.endpoint || config.endpoint
    const deadline = Date.now() + config.readyTimeoutMs
    let up = false
    while (Date.now() < deadline) {
      up = await probe(endpoint)
      if (up) break
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    if (up) {
      setPhase(PHASE.READY, `serving ${key} / ${spec.label || tierKey}`)
      return { ok: true, model: key, modelKey: key, tier: tierKey, context: spec.context }
    }
    const tail = model.mode === 'profile' ? (serveChild ? serveChild.out : '') : (r.out || '')
    if (model.mode === 'profile' && serveChild) {
      try { await killTree(serveChild.child.pid) } catch { /* already gone */ }
      serveChild = null
    }
    state.lastError = (tail || '').slice(-2000)
    setPhase(PHASE.ERROR, `did not answer after launch (exit ${r.code})`)
    return { ok: false, error: 'endpoint did not answer after launch', exit: r.code, log: (tail || '').slice(-2000) }
  }

  /** Serialize every mutating operation: two concurrent launches would fight over the port. */
  function exclusive(fn) {
    return async (...args) => {
      if (busy) return { ok: false, error: 'another operation is in progress' }
      busy = true
      try {
        return await fn(...args)
      } finally {
        busy = false
      }
    }
  }

  const startEx = exclusive(start)
  const stopEx = exclusive(stop)
  const restartEx = exclusive(async (tier, modelKey) => {
    await stop()
    return start(tier || state.tier, modelKey || state.modelKey)
  })
  const switchEx = exclusive(async (tier) => {
    if (!tiersOf(modelOf(state.modelKey))[tier]) return { ok: false, error: `unknown tier: ${tier}` }
    await stop()
    return start(tier, state.modelKey)
  })
  const selectModelEx = exclusive(async (modelKey) => {
    if (!models[modelKey]) return { ok: false, error: `unknown model: ${modelKey}` }
    await stop()
    const model = models[modelKey]
    const tiers = tiersOf(model)
    const tierKey = tiers[state.tier] ? state.tier : defaultTierOf(model)
    return start(tierKey, modelKey)
  })

  function send(res, code, body) {
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  function body(req) {
    return new Promise((resolve) => {
      let buf = ''
      req.on('data', (chunk) => {
        buf += chunk
        if (buf.length > 65536) req.destroy()
      })
      req.on('end', () => {
        try { resolve(buf ? JSON.parse(buf) : {}) } catch { resolve({}) }
      })
      req.on('error', () => resolve({}))
    })
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (url.pathname === '/health') return send(res, 200, { ok: true })
    if (url.pathname === '/status' && req.method === 'GET') {
      try { return send(res, 200, await status()) } catch (err) { return send(res, 500, { ok: false, error: String(err) }) }
    }
    if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not found' })

    const payload = await body(req)
    try {
      if (url.pathname === '/start') return send(res, 200, await startEx(payload.tier, payload.model))
      if (url.pathname === '/stop') return send(res, 200, await stopEx())
      if (url.pathname === '/restart') return send(res, 200, await restartEx(payload.tier, payload.model))
      if (url.pathname === '/switch') return send(res, 200, await switchEx(payload.tier))
      if (url.pathname === '/select-model') return send(res, 200, await selectModelEx(payload.model || payload.key))
      return send(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err) })
    }
  }

  ctx.effect(() => {
    server = http.createServer((req, res) => {
      handle(req, res).catch((err) => {
        try { send(res, 500, { ok: false, error: String(err) }) } catch { /* client gone */ }
      })
    })
    server.on('error', (err) => {
      state.lastError = `control server: ${err.message}`
      setPhase(PHASE.ERROR, state.lastError)
    })
    server.listen(config.controlPort, '127.0.0.1', () => {
      setPhase(PHASE.STOPPED, `control server on 127.0.0.1:${config.controlPort}`)
    })
    return () => {
      try { server && server.close() } catch { /* already closed */ }
      server = null
    }
  })
}
