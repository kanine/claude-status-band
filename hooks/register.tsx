import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { BandInfo, Quota } from '../types'

const info = atom({ plugin: 'status-band', key: 'info' } as const, null)

const WINDOWS: Record<string, number> = { five_hour: 18000, seven_day: 604800 }
const LABELS: Record<string, string> = { five_hour: '5h', seven_day: '7d' }

const modelName = (id: string) => {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(id)
  if (!m) return id
  const family = m[1].charAt(0).toUpperCase() + m[1].slice(1)
  return m[3] ? `${family} ${m[2]}.${m[3]}` : `${family} ${m[2]}`
}

const duration = (secs: number) => {
  const mins = Math.floor(Math.max(secs, 0) / 60)
  if (mins >= 1440) {
    const d = Math.floor(mins / 1440)
    const h = Math.floor((mins % 1440) / 60)
    return h === 0 ? `${d}d` : `${d}d${h}h`
  }
  if (mins >= 60) {
    const h = Math.floor(mins / 60)
    const m = mins % 60
    return m === 0 ? `${h}h` : `${h}h${m}m`
  }
  return `${mins}m`
}

// Windows paths: compare and show with forward slashes, ignoring drive-letter case
const slashes = (p: string) => p.replace(/\\/g, '/')
const underHome = (path: string, home: string) => {
  const p = slashes(path)
  const h = slashes(home).replace(/\/+$/, '')
  if (!h) return p
  const win = /^[a-z]:/i.test(h)
  const [pc, hc] = win ? [p.toLowerCase(), h.toLowerCase()] : [p, h]
  return pc === hc || pc.startsWith(`${hc}/`) ? `~${p.slice(h.length)}` : p
}

let effort: string | undefined
let who = ''

async function hostName($: any) {
  // hostname -s fails on Windows, where COMPUTERNAME is set instead
  const computer = await $.env.get('COMPUTERNAME')
  if (computer) return computer
  try {
    const r = await $.process.run(['hostname', '-s'])
    if (r.exitCode === 0 && r.stdout.trim()) return r.stdout.trim()
  } catch {}
  try {
    return (await $.process.run(['hostname'])).stdout.trim().split('.')[0]
  } catch {
    return ''
  }
}

async function refresh($: any, git = true) {
  if (!who) {
    try {
      const user = (await $.env.get('USER')) || (await $.env.get('USERNAME')) || ''
      const host = await hostName($)
      who = user || host ? `${user}${user && host ? '@' : ''}${host}:` : ''
    } catch {
      who = ''
    }
  }
  const usage = await $.session.usage()
  const prev: BandInfo | null = await read($, info)
  let cwd = prev?.cwd ?? ''
  let branch = prev?.branch ?? ''
  let dirty = prev?.dirty ?? false

  if (git || prev === null) {
    // project root: unlike cwd, a shell cd during the session doesn't move it
    cwd = await $.session.root()
    try {
      // show the repo root rather than a deep working directory
      const top = await $.process.run(['git', 'rev-parse', '--show-toplevel'], { cwd })
      if (top.exitCode === 0 && top.stdout.trim()) cwd = top.stdout.trim()
      const b = await $.process.run(['git', 'branch', '--show-current'], { cwd })
      branch = b.exitCode === 0 ? b.stdout.trim() : ''
      if (branch) {
        const s = await $.process.run(['git', 'status', '--porcelain'], { cwd })
        dirty = s.exitCode === 0 && s.stdout.trim().length > 0
      } else dirty = false
    } catch {
      branch = ''
      dirty = false
    }
  }

  const quotas: Quota[] = usage.rateLimits
    .filter((r: any) => r.kind in WINDOWS)
    .map((r: any) => ({
      kind: r.kind,
      percentUsed: r.percentUsed,
      resetsAt: r.resetsAt ? Math.floor(Date.parse(r.resetsAt) / 1000) : undefined,
    }))

  const next: BandInfo = {
    cwd,
    branch,
    dirty,
    model: modelName(await $.session.model()),
    // keep the last level seen across reloads; CLAUDE_EFFORT before the first turn
    effort: effort ?? prev?.effort ?? (await $.env.get('CLAUDE_EFFORT')) ?? undefined,
    ctx: usage.context.percent,
    quotas,
  }
  await update($, info, () => next)
}

// usage spool: one file per main-thread turn, written once and never changed,
// so sessions writing at the same moment never share a file. Each write keeps
// only the newest `keep` files of the session that wrote it, and clears any
// session's files older than MAX_AGE_MS.
const KEEP_DEFAULT = 25
const TMP_STALE_MS = 60000
const MAX_AGE_MS = 24 * 60 * 60 * 1000
// during a turn, a reading is also written this often
const MID_TURN_MS = 120000
// the main turn in progress: its latest step and the timer writing its readings
let current: { turnId: string; step: number; timer?: { cancel: () => void } } | undefined
const SOURCE = 'status-band'
// the mod's version from its own manifest, read once; undefined when unreadable
let modVersion: Promise<string | undefined> | undefined
const versionOf = ($: any) =>
  (modVersion ??= $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`).then(
    (text: string) => {
      const v = JSON.parse(text)?.version
      return typeof v === 'string' ? v : undefined
    },
    () => undefined,
  ))
// clock time of the main thread's last API response, for observedAt
let observedAt: number | undefined

async function configDir($: any) {
  const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
  const config = (await $.env.get('CLAUDE_CONFIG_DIR')) || (home ? `${home}/.claude` : '')
  return { home, config: config.replace(/[\\/]+$/, '') }
}

async function spoolDir($: any, configured: string) {
  const { home, config } = await configDir($)
  const p = configured.trim()
  if (p) return /^~[\\/]/.test(p) && home ? `${home}${p.slice(1)}` : p.replace(/[\\/]+$/, '')
  return config ? `${config}/usage-spool` : ''
}

// sortable UTC stamp with milliseconds: 20261204T094407104Z
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:.]/g, '')
const safe = (s: unknown) => String(s ?? '').replace(/[^\w-]/g, '').slice(0, 64) || 'none'
const ours = (name: string) => name.includes(`-${SOURCE}-`)
const sessionPart = (session: unknown) => `-${SOURCE}-${safe(session)}-`
// the write time from a file's name, so ended sessions' files age out too
const writtenAt = (name: string) => {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z-/.exec(name)
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]) : undefined
}

// what the session runs on: windows, wsl, macos or linux (unix when uname fails)
let hostKind: string | undefined
async function hostOf($: any, config: string) {
  if (hostKind) return hostKind
  if (/^[a-z]:/i.test(config) || config.includes('\\')) hostKind = 'windows'
  else if ((await $.env.get('WSL_DISTRO_NAME')) || (await $.env.get('WSL_INTEROP'))) hostKind = 'wsl'
  else {
    const r = await $.process.run(['uname', '-s']).catch(() => null)
    const name = r?.exitCode === 0 ? String(r.stdout).trim() : ''
    hostKind = name === 'Darwin' ? 'macos' : name === 'Linux' ? 'linux' : 'unix'
  }
  return hostKind
}

// e: turn.complete's input, or { turnId, step, reason: 'step' } for a mid-turn reading
async function spoolTurn($: any, dir: string, keep: number, e: any) {
  const usage = await $.session.usage()
  const limits: any[] = usage.rateLimits ?? []
  if (!limits.length) return
  // a window the response left out is still an observation: send it as missing
  const rateLimits = [...limits]
  for (const kind of ['five_hour', 'seven_day']) {
    if (!rateLimits.some(l => l.kind === kind)) rateLimits.push({ kind, missing: true })
  }
  const data: BandInfo | null = await read($, info)
  const now = await $.clock.now()
  const { config } = await configDir($)
  const session = await $.session.id()
  const entry = {
    tool: 'claude',
    account: config.split(/[\\/]/).pop() || '.claude',
    source: SOURCE,
    version: await versionOf($),
    host: await hostOf($, config),
    session,
    turnId: e.turnId,
    time: new Date(now).toISOString(),
    observedAt: new Date(observedAt ?? now).toISOString(),
    rateLimits,
    contextPercent: usage.context.percent,
    costUsd: usage.cost?.usd,
    model: await $.session.model(),
    effort: data?.effort,
    project: data?.cwd ?? (await $.session.root()),
    branch: data?.branch || undefined,
    reason: e.reason,
    durationMs: e.durationMs,
    tokens: e.usage,
  }
  // time first so names sort by it; session, turn and step make it unique
  const step = e.step === undefined ? '' : `-s${safe(e.step)}`
  const name = `${stamp(now)}-${SOURCE}-${safe(session)}-${safe(e.turnId)}${step}.json`
  const tmp = `${dir}/${name}.tmp`
  await $.fs.write(tmp, `${JSON.stringify(entry)}\n`)
  try {
    // a new name: the rename replaces nothing, so no reader can be in its way
    await $.fs.rename(tmp, `${dir}/${name}`)
  } catch (err) {
    await $.fs.remove(tmp).catch(() => {})
    throw err
  }
  await rotate($, dir, keep, now, session)
}

async function rotate($: any, dir: string, keep: number, now: number, session: unknown) {
  const entries: { name: string; kind: string; mtimeMs: number }[] = await $.fs.list(dir)
  // the cap is per session, so a busy session never pushes out another's files
  const mine = sessionPart(session)
  const files = entries
    .filter(f => f.kind === 'file' && f.name.includes(mine) && f.name.endsWith('.json'))
    .map(f => f.name)
    .sort()
  const stale = entries.filter(
    f => f.kind === 'file' && ours(f.name) && f.name.endsWith('.tmp') && now - f.mtimeMs > TMP_STALE_MS,
  )
  const expired = entries.filter(f => {
    if (f.kind !== 'file' || !ours(f.name) || !f.name.endsWith('.json')) return false
    const at = writtenAt(f.name)
    return at !== undefined && now - at > MAX_AGE_MS
  })
  const doomed = new Set([
    ...files.slice(0, Math.max(files.length - keep, 0)),
    ...stale.map(f => f.name),
    ...expired.map(f => f.name),
  ])
  // stale and expired files are cleared whatever session left them; a failed remove is fine
  for (const name of doomed) {
    await $.fs.remove(`${dir}/${name}`).catch(() => {})
  }
}

export const register: Register = (on, options) => {
  const opts = (options ?? {}) as { logUsage?: boolean; logDir?: string; keepFiles?: number | string }
  const logging = opts.logUsage === true
  const wanted = Number(opts.keepFiles)
  const keep = Number.isInteger(wanted) && wanted >= 1 ? wanted : KEEP_DEFAULT

  on('session.start', ($, e, next) => {
    refresh($).catch(() => {})
    // keeps "time left" ticking between turns
    $.clock.every(60000, () => refresh($, false).catch(() => {}))
    return next(e)
  })

  // a turn writes a reading every MID_TURN_MS on a timer, so readers aren't left
  // with the last turn's numbers until it ends, even while one long response
  // or tool run holds up the next step
  on('turn.start', ($, e, next) => {
    if (logging && e.agentId === undefined) {
      current?.timer?.cancel()
      const turn: NonNullable<typeof current> = { turnId: e.turnId, step: 0 }
      current = turn
      turn.timer = $.clock.every(MID_TURN_MS, () => {
        if (current !== turn) return
        spoolDir($, opts.logDir ?? '')
          .then(dir => (dir ? spoolTurn($, dir, keep, { turnId: turn.turnId, step: turn.step, reason: 'step' }) : undefined))
          .catch(() => {})
      })
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined && e.effort !== effort) {
      effort = typeof e.effort === 'number' ? String(e.effort) : e.effort
      refresh($, false).catch(() => {})
    }
    if (current?.turnId === e.turnId && e.agentId === undefined) current.step = e.index
    const result = yield* next(e)
    // each step is one API response: when the rate limits were last read
    if (logging && e.agentId === undefined) observedAt = await $.clock.now()
    return result
  })

  on('turn.complete', ($, e, next) => {
    refresh($).catch(() => {})
    if (e.agentId === undefined && current !== undefined) {
      current.timer?.cancel()
      current = undefined
    }
    if (logging && e.agentId === undefined) {
      spoolDir($, opts.logDir ?? '')
        .then(dir => (dir ? spoolTurn($, dir, keep, e) : undefined))
        .catch(() => {})
    }
    return next(e)
  })

  on('session.measure', ($, e, next) => {
    refresh($, false).catch(() => {})
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // the terminal CLI already has a status line; only draw the band on desktop
    if (e.surface !== 'desktop') return next(e)
    const data: BandInfo | null = await read($, info)
    if (e.props.hasSurvey || data === null) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const now = Math.floor((await $.clock.now()) / 1000)
    const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
    const cwd = underHome(data.cwd, home)

    const quota = (q: Quota) => {
      const window = WINDOWS[q.kind]
      const pct = Math.round(q.percentUsed)
      const left = q.resetsAt === undefined
        ? Math.round((1 - q.percentUsed / 100) * window)
        : Math.min(Math.max(q.resetsAt - now, 0), window)
      const hasReset = q.resetsAt !== undefined
      const expected = Math.round(((window - left) / window) * 100)
      // Headroom under even-burn pace, from the rounded figures, as rainusage
      // shows it: "♥ N%" under pace, "♥ On Pace" at it, "-N%" over it.
      const headroom = expected - pct
      const healthy = headroom >= 0
      const color = hasReset ? (healthy ? 'green' : 'red')
        : 100 - q.percentUsed > 50 ? 'green' : 100 - q.percentUsed >= 25 ? 'yellow' : 'red'
      const health = headroom > 0 ? ` (♥ ${headroom}%)` : headroom === 0 ? ' (♥ On Pace)' : ` (${headroom}%)`
      return { q, pct, left, color, hasReset, health }
    }

    const quotas = data.quotas
      .slice()
      .sort((a, b) => (a.kind === 'five_hour' ? -1 : b.kind === 'five_hour' ? 1 : 0))
      .map(quota)

    const level = data.effort ? data.effort.charAt(0).toUpperCase() + data.effort.slice(1) : ''

    return (
      <Box flexDirection="column" width="100%">
        <Box flexDirection="row" justifyContent="space-between" width="100%">
          <Text>
            <Text color="green" bold>{who}</Text>
            <Text color="blue" bold>{cwd}</Text>
          </Text>
          <Text>
            {data.ctx !== undefined ? <Text color="cyan">{`ctx:${Math.round(data.ctx)}%`}</Text> : null}
            {quotas.map((x, i) => (
              <Text key={x.q.kind}>
                <Text>{i === 0 ? (data.ctx === undefined ? '' : ' ') : ' / '}</Text>
                <Text>{`${LABELS[x.q.kind]}: `}</Text>
                <Text color={x.color}>{`${x.pct}% ${duration(x.left)}`}</Text>
                {x.hasReset
                  ? <Text color={x.color}>{x.health}</Text>
                  : null}
              </Text>
            ))}
          </Text>
        </Box>
        <Box width="100%">
          <Text>
            {data.branch ? <Text color="magenta">{`(${data.branch}${data.dirty ? '*' : ''}) `}</Text> : null}
            <Text color="#333333">{`[${data.model}${level ? `/${level}` : ''}]`}</Text>
          </Text>
        </Box>
      </Box>
    )
  })
}
