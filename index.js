/**
 * dsh-local-llm — Host half.
 *
 * Owns one local inference server (start / stop / restart) and a loopback
 * control server the Client panel talks to. Nothing here is specific to
 * Qwen4 or Strata: the launch command, the stop command and the tier table
 * are configuration, so the same plugin can drive llama.cpp, vLLM or any
 * other OpenAI-compatible server.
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
import { existsSync } from 'node:fs'
import path from 'node:path'

/** Launch/stop commands are configuration; these defaults describe the setup the plugin was written against. */
const DEFAULTS = {
  controlPort: 8096,
  endpoint: 'http://127.0.0.1:8095/v1',
  model: 'qwen4-35b-a3b-ud-iq4_xs',
  /** Empty means "find strata.cmd in the usual portable install location". */
  command: '',
  /** `{context}` `{model}` `{port}` `{dataDir}` are substituted from config and the selected tier. */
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
  /** Extra environment for every spawn (for example a Hugging Face mirror). */
  env: { HF_ENDPOINT: 'https://hf-mirror.com' },
  dataDir: 'D:\\Strata-data',
  defaultTier: '256k',
  tiers: {
    '256k': { context: '256k', label: '256K', note: 'Daily agent use: 75 s prefill per 64K, ~76 tok/s decode' },
    '512k': { context: '512k', label: '512K', note: 'Long documents: ~3 min to first token, ~70 tok/s' },
    '1m': { context: '1m', label: '1M', note: 'One-off bulk read: 8.2 min to first token, ~57 tok/s, 9.8 GB RAM left' },
  },
  /** How long a launch may run before the plugin gives up on it. */
  startTimeoutMs: 300000,
  stopTimeoutMs: 90000,
  /** How long the control server waits for the endpoint to answer after a launch. */
  readyTimeoutMs: 60000,
}

const PHASE = {
  STOPPED: 'stopped',
  STARTING: 'starting',
  READY: 'ready',
  STOPPING: 'stopping',
  ERROR: 'error',
}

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

function fill(template, values) {
  return template.map((token) =>
    typeof token === 'string' ? token.replace(/\{(\w+)\}/g, (m, key) => (key in values ? String(values[key]) : m)) : token,
  )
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
  const tiers = { ...DEFAULTS.tiers, ...(config.tiers || {}) }
  const command = resolveCommand(config.command)
  const state = {
    tier: tiers[config.defaultTier] ? config.defaultTier : Object.keys(tiers)[0],
    phase: PHASE.STOPPED,
    detail: 'nothing started by this plugin yet',
    since: Date.now(),
    lastError: '',
  }
  let busy = false
  let server = null

  const setPhase = (phase, detail) => {
    state.phase = phase
    state.detail = detail
    state.since = Date.now()
  }

  function contextOf(tier) {
    const spec = tiers[tier] || tiers[state.tier]
    return spec ? spec.context : '128k'
  }

  function launchArgs(tier) {
    return fill(config.launchArgs, {
      context: contextOf(tier),
      model: config.model,
      port: 8095,
      dataDir: config.dataDir,
    })
  }

  async function status() {
    const up = await probe(config.endpoint)
    const cli = command ? await run(command, ['launch', '--status'], { timeoutMs: 15000, env: config.env }) : { out: '' }
    return {
      ok: true,
      endpointUp: up,
      phase: up && state.phase !== PHASE.STARTING ? PHASE.READY : state.phase,
      tier: state.tier,
      tiers,
      state: { ...state },
      model: config.model,
      endpoint: config.endpoint,
      command: { path: command, found: Boolean(command) },
      serverStatus: (cli.out || '').trim().slice(0, 1200),
    }
  }

  async function stop() {
    if (!command) return { ok: false, error: 'no launch command configured or found' }
    setPhase(PHASE.STOPPING, 'stopping')
    const r = await run(command, config.stopArgs, { timeoutMs: config.stopTimeoutMs, env: config.env })
    setPhase(PHASE.STOPPED, 'stopped')
    return { ok: true, exit: r.code }
  }

  async function start(tier) {
    const key = tiers[tier] ? tier : state.tier
    if (!command) {
      state.lastError = 'no launch command configured or found'
      setPhase(PHASE.ERROR, state.lastError)
      return { ok: false, error: state.lastError }
    }
    state.tier = key
    setPhase(PHASE.STARTING, `loading ${contextOf(key)} (typically 30-50 s)`)
    const r = await run(command, launchArgs(key), { timeoutMs: config.startTimeoutMs, env: config.env })

    const deadline = Date.now() + config.readyTimeoutMs
    let up = false
    while (Date.now() < deadline) {
      up = await probe(config.endpoint)
      if (up) break
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    if (up) {
      setPhase(PHASE.READY, `serving ${contextOf(key)}`)
      return { ok: true, tier: key, context: contextOf(key) }
    }
    state.lastError = (r.out || '').slice(-2000)
    setPhase(PHASE.ERROR, `did not answer after launch (exit ${r.code})`)
    return { ok: false, error: 'endpoint did not answer after launch', exit: r.code, log: (r.out || '').slice(-2000) }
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
  const restartEx = exclusive(async (tier) => {
    await stop()
    return start(tier || state.tier)
  })
  const switchEx = exclusive(async (tier) => {
    if (!tiers[tier]) return { ok: false, error: `unknown tier: ${tier}` }
    await stop()
    return start(tier)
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
      if (url.pathname === '/start') return send(res, 200, await startEx(payload.tier))
      if (url.pathname === '/stop') return send(res, 200, await stopEx())
      if (url.pathname === '/restart') return send(res, 200, await restartEx(payload.tier))
      if (url.pathname === '/switch') return send(res, 200, await switchEx(payload.tier))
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
