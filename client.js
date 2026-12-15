/**
 * Client half of dsh-local-llm: a right-Sidebar tab that shows the local Qwen4
 * server's state, switches its context tier, and starts/stops/restarts it.
 *
 * The panel talks to the Host half's loopback control server (127.0.0.1:8096);
 * it never spawns processes itself.
 */
window.__ModuleLoader__.load({
  id: 'dsh-local-llm',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const CONTROL = 'http://127.0.0.1:8096'

    const css = `
      .dllm-panel { display: flex; flex-direction: column; gap: 10px; padding: 12px; font-size: 13px; }
      .dllm-head { display: flex; align-items: center; gap: 8px; font-weight: 600; }
      .dllm-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-text-tertiary, #9aa0a6); flex: none; }
      .dllm-dot.ok { background: var(--dsw-alias-success, #2ea043); }
      .dllm-dot.bad { background: var(--dsw-alias-danger, #d1242f); }
      .dllm-dot.wait { background: var(--dsw-alias-warning, #bf8700); }
      .dllm-meta { color: var(--dsw-alias-text-secondary, #666); font-size: 12px; line-height: 1.5; word-break: break-all; }
      .dllm-section { color: var(--dsw-alias-text-tertiary, #9aa0a6); font-size: 11px; letter-spacing: .04em; margin-top: 2px; }
      .dllm-tiers { display: flex; flex-direction: column; gap: 6px; }
      .dllm-tier { display: flex; align-items: center; justify-content: space-between; gap: 8px;
        border: 1px solid var(--dsw-alias-border, rgba(0,0,0,.14)); border-radius: 8px; padding: 8px 10px; cursor: pointer;
        background: transparent; color: inherit; font: inherit; text-align: left; }
      .dllm-tier:hover { border-color: var(--dsw-alias-accent, #247bbf); }
      .dllm-tier[data-active="true"] { border-color: var(--dsw-alias-accent, #247bbf); background: var(--dsw-alias-bg-elevated, rgba(36,123,191,.08)); }
      .dllm-tier[disabled] { opacity: .55; cursor: not-allowed; }
      .dllm-tier-label { font-weight: 600; }
      .dllm-tier-note { color: var(--dsw-alias-text-secondary, #666); font-size: 11px; margin-top: 2px; }
      .dllm-confirm { color: var(--dsw-alias-danger, #d1242f); font-size: 11px; }
      .dllm-actions { display: flex; gap: 6px; }
      .dllm-act { flex: 1 1 0; min-width: 0; border: 1px solid var(--dsw-alias-border, rgba(0,0,0,.14));
        border-radius: 8px; padding: 7px 4px; cursor: pointer; background: transparent; color: inherit;
        font: inherit; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .dllm-act:hover { border-color: var(--dsw-alias-accent, #247bbf); }
      .dllm-act[disabled] { opacity: .5; cursor: not-allowed; }
      .dllm-act-danger { color: var(--dsw-alias-danger, #d1242f); }
      .dllm-foot { color: var(--dsw-alias-text-tertiary, #9aa0a6); font-size: 11px; line-height: 1.5; }
      .dllm-err { color: var(--dsw-alias-danger, #d1242f); font-size: 11px; white-space: pre-wrap; word-break: break-all; max-height: 120px; overflow: auto; }
    `

    async function post(path, body) {
      const res = await fetch(CONTROL + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
      return res.json()
    }

    function useStatus() {
      const [status, setStatus] = React.useState(null)
      const [err, setErr] = React.useState('')
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const res = await fetch(CONTROL + '/status', { cache: 'no-store' })
            const json = await res.json()
            if (alive) { setStatus(json); setErr('') }
          } catch (e) {
            if (alive) setErr('控制服务未响应（Host 插件是否加载？）')
          }
        }
        tick()
        const id = setInterval(tick, 2000)
        return () => { alive = false; clearInterval(id) }
      }, [])
      return { status, err }
    }

    function Panel() {
      const { status, err } = useStatus()
      const [pending, setPending] = React.useState('')
      const [confirm, setConfirm] = React.useState('')
      const [actionErr, setActionErr] = React.useState('')

      const phase = status ? status.phase : 'unknown'
      const up = status ? status.endpointUp : false
      const busy = phase === 'starting' || phase === 'stopping' || pending !== ''
      const tiers = status && status.tiers ? status.tiers : {}
      const activeTier = status ? status.tier : ''
      const dotClass = busy ? 'wait' : up ? 'ok' : 'bad'

      const doSwitch = async (tier) => {
        if (tier === '1m' && confirm !== '1m') {
          setConfirm('1m')
          return
        }
        setConfirm('')
        setPending('tier:' + tier)
        setActionErr('')
        try {
          const json = await post('/switch', { tier })
          if (!json.ok) setActionErr(json.error || '切换失败')
        } catch (e) {
          setActionErr(String(e))
        } finally {
          setPending('')
        }
      }

      // Restart reuses /stop + /start so the Host half needs no new route.
      const runAction = async (kind) => {
        setPending(kind)
        setActionErr('')
        try {
          if (kind === 'stop') {
            const r = await post('/stop')
            if (!r.ok) setActionErr(r.error || '关闭失败')
            return
          }
          if (kind === 'restart') {
            const r = await post('/restart', { tier: activeTier })
            if (!r.ok) setActionErr(r.error || '重启失败')
            return
          }
          const r = await post('/start', { tier: activeTier })
          if (!r.ok) setActionErr(r.error || '启动失败')
        } catch (e) {
          setActionErr(String(e))
        } finally {
          setPending('')
        }
      }

      const tierRows = Object.keys(tiers).map((key) =>
        h('button', {
          key,
          className: 'dllm-tier',
          'data-active': String(key === activeTier),
          disabled: busy,
          onClick: () => doSwitch(key),
        },
          h('div', null,
            h('div', { className: 'dllm-tier-label' }, tiers[key].label || key),
            h('div', { className: 'dllm-tier-note' }, tiers[key].note || ''),
            confirm === key ? h('div', { className: 'dllm-confirm' }, '再点一次确认（内存会紧张）') : null,
          ),
          h('div', { className: 'dllm-tier-note' },
            pending === 'tier:' + key ? '切换中…' : key === activeTier ? '当前' : '切换'),
        ),
      )

      const act = (label, kind, extra) =>
        h('button', {
          className: 'dllm-act' + (extra || ''),
          disabled: busy,
          onClick: () => runAction(kind),
          title: kind === 'stop' ? '停止服务，会中断正在进行的请求' : kind === 'restart' ? '停止后按当前档位重新启动' : '按当前档位启动服务',
        }, pending === kind ? '…' : label)

      return h('div', { className: 'dllm-panel' },
        h('style', null, css),
        h('div', { className: 'dllm-head' },
          h('span', { className: 'dllm-dot ' + dotClass }),
          h('span', null, '本地 Qwen4-35B'),
        ),
        h('div', { className: 'dllm-meta' },
          status ? `${status.model} · ${status.endpoint}` : '连接控制服务…',
          status ? h('div', null, `状态：${phase}${status.state && status.state.detail ? ' · ' + status.state.detail : ''}`) : null,
        ),
        h('div', { className: 'dllm-section' }, '服务控制'),
        h('div', { className: 'dllm-actions' },
          act('启用', 'start'),
          act('重启', 'restart'),
          act('关闭', 'stop', ' dllm-act-danger'),
        ),
        h('div', { className: 'dllm-section' }, '上下文档位'),
        h('div', { className: 'dllm-tiers' }, tierRows),
        actionErr ? h('div', { className: 'dllm-err' }, actionErr) : null,
        err ? h('div', { className: 'dllm-err' }, err) : null,
        h('div', { className: 'dllm-foot' },
          '启动/重启约 30–50 秒，期间该模型不可用。关闭会中断正在进行的请求。',
        ),
      )
    }

    return {
      inject: ['slots', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => {
          const offType = ctx.sidebarRightTabs.register({
            id: 'dsh-local-llm',
            kind: 'local-llm',
            title: () => '本地 Qwen4',
            // Without a guide entry the right Sidebar's "+" never shows: the
            // strip draws its add control only while the pane holds no guide
            // tab, and the guide only lists types that registered an entry.
            guide: [
              {
                id: 'local-llm',
                order: 15,
                title: () => '本地 Qwen4',
                description: () => '启停、重启、切换 256K / 512K / 1M 档位',
              },
            ],
            keepMounted: true,
          })
          const offBody = ctx.slots.register(
            { name: 'sidebar.right.pane.tab', key: 'dsh-local-llm' },
            Panel,
          )
          return () => { offBody(); offType() }
        })
      },
    }
  },
})
