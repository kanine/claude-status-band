import { expect, mock, test } from 'claude-code/testing'

const DIR = '/spool'
const DEFAULT_DIR = '/home/u/.claude/usage-spool'

type File = { text: string; mtimeMs: number }

// stands in for the engine: answers the session/env/clock calls the spool
// reads, and keeps in-memory files for $.fs
function engine(
  on: any,
  files: Map<string, File>,
  opts: { cost?: number; limits?: any[]; env?: Record<string, string>; uname?: string; ownClock?: boolean } = {},
) {
  let renamed: () => void = () => {}
  let rotated: () => void = () => {}
  const written = () => new Promise<void>(resolve => { renamed = resolve })
  const listed = () => new Promise<void>(resolve => { rotated = resolve })
  const now = Date.parse('2026-12-04T10:00:00.123Z')

  const env: Record<string, string> = { HOME: '/home/u', ...opts.env }
  on('env.get', (_: any, e: any) => ({ value: env[e.name] }))
  // ownClock: the test answers $.clock itself, with mock.clock
  if (!opts.ownClock) {
    on('clock.now', () => ({ value: now }))
    on('clock.sleep', () => ({ value: undefined }))
  }
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.root', () => ({ value: '/home/u/proj' }))
  on('session.usage', () => ({
    value: {
      context: { percent: 12 },
      rateLimits: opts.limits ?? [
        { kind: 'five_hour', percentUsed: 30, resetsAt: '2026-12-04T12:00:00Z' },
        { kind: 'seven_day', percentUsed: 9, resetsAt: '2026-12-11T03:00:00Z' },
      ],
      cost: opts.cost === undefined ? undefined : { usd: opts.cost },
    },
  }))
  on('state.get', () => ({ value: { value: null, version: 0 } }))
  on('state.set', () => ({ value: { isSet: true, version: 1 } }))
  on('process.run', (_: any, e: any) =>
    e.argv?.[0] === 'uname' && opts.uname !== undefined
      ? { value: { exitCode: 0, stdout: `${opts.uname}\n`, stderr: '' } }
      : { value: { exitCode: 1, stdout: '', stderr: '' } },
  )
  on('fs.read', (_: any, e: any) => {
    if (e.path.endsWith('/.claude-plugin/plugin.json')) return { value: JSON.stringify({ name: 'status-band', version: '9.8.7' }) }
    const f = files.get(e.path)
    if (!f) throw new Error('ENOENT')
    return { value: f.text }
  })
  on('fs.write', (_: any, e: any) => {
    files.set(e.path, { text: e.text, mtimeMs: now })
    return { value: undefined }
  })
  on('fs.remove', (_: any, e: any) => {
    files.delete(e.path)
    return { value: undefined }
  })
  on('fs.rename', (_: any, e: any) => {
    const f = files.get(e.from)
    if (!f) throw new Error('ENOENT')
    if (files.has(e.to)) throw new Error('EEXIST')
    files.delete(e.from)
    files.set(e.to, f)
    renamed()
    return { value: undefined }
  })
  on('fs.list', (_: any, e: any) => {
    const prefix = `${e.path}/`
    const value = [...files.entries()]
      .filter(([p]) => p.startsWith(prefix))
      .map(([p, f]) => ({ name: p.slice(prefix.length), kind: 'file', size: f.text.length, mtimeMs: f.mtimeMs, isLink: false }))
    rotated()
    return { value }
  })
  return { written, listed }
}

const turn = (n: number) => ({
  answer: 'ok', durationMs: 1000, isAborted: false, turnId: `t${n}`, reason: 'answer', text: 'ok',
})

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 100))

const jsonFiles = (files: Map<string, File>, dir: string) =>
  [...files.keys()].filter(p => p.startsWith(`${dir}/`) && p.endsWith('.json')).sort()

const NEW = (dir: string) => `${dir}/20261204T100000123Z-status-band-sess-1-t1.json`

test('writes one uniquely named file per turn in the default folder', { options: { logUsage: true } }, async ($, on) => {
  const files = new Map<string, File>()
  const fake = engine(on, files, { cost: 0.25, env: { WSL_DISTRO_NAME: 'Ubuntu' } })
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.listed()
  await $.turn.complete(turn(1) as any)
  await done
  await settle()

  expect(jsonFiles(files, DEFAULT_DIR)).toEqual([NEW(DEFAULT_DIR)])
  const entry = JSON.parse(files.get(NEW(DEFAULT_DIR))!.text)
  expect(entry.tool).toBe('claude')
  expect(entry.account).toBe('.claude')
  expect(entry.source).toBe('status-band')
  expect(entry.version).toBe('9.8.7')
  expect(entry.host).toBe('wsl')
  expect(entry.session).toBe('sess-1')
  expect(entry.turnId).toBe('t1')
  expect(entry.rateLimits[0].kind).toBe('five_hour')
  expect(entry.costUsd).toBe(0.25)
  // no temp file left behind
  expect([...files.keys()].some(p => p.endsWith('.tmp'))).toBe(false)
})

test('another session in the same millisecond gets its own file', { options: { logUsage: true, logDir: DIR } }, async ($, on) => {
  const twin = `${DIR}/20261204T100000123Z-status-band-sess-2-t9.json`
  const files = new Map<string, File>([[twin, { text: '{}\n', mtimeMs: 0 }]])
  const fake = engine(on, files)
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.listed()
  await $.turn.complete(turn(1) as any)
  await done
  await settle()

  expect(jsonFiles(files, DIR)).toEqual([NEW(DIR), twin].sort())
})

test('keeps only the newest 25 of its session\'s files by default', { options: { logUsage: true, logDir: DIR } }, async ($, on) => {
  const old = Array.from({ length: 30 }, (_, i) => `${DIR}/20261204T0900${String(i).padStart(2, '0')}000Z-status-band-sess-1-t${i}.json`)
  const other = `${DIR}/20261204T080000000Z-other-writer-x-1.json`
  const files = new Map<string, File>([...old, other].map(p => [p, { text: '{}\n', mtimeMs: 0 }]))
  const fake = engine(on, files)
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.listed()
  await $.turn.complete(turn(1) as any)
  await done
  await settle()

  const ours = jsonFiles(files, DIR).filter(p => p.includes('-status-band-'))
  expect(ours.length).toBe(25)
  expect(ours[24]).toBe(NEW(DIR))
  expect(ours[0]).toBe(old[6])
  // another source's file is left alone
  expect(files.has(other)).toBe(true)
})

test('keepFiles sets how many files are kept', { options: { logUsage: true, logDir: DIR, keepFiles: 3 } }, async ($, on) => {
  const old = Array.from({ length: 5 }, (_, i) => `${DIR}/20261204T09000${i}000Z-status-band-sess-1-t${i}.json`)
  const files = new Map<string, File>(old.map(p => [p, { text: '{}\n', mtimeMs: 0 }]))
  const fake = engine(on, files)
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.listed()
  await $.turn.complete(turn(1) as any)
  await done
  await settle()

  expect(jsonFiles(files, DIR)).toEqual([old[3], old[4], NEW(DIR)])
})

test('leaves other sessions\' files alone', { options: { logUsage: true, logDir: DIR, keepFiles: 2 } }, async ($, on) => {
  const theirs = Array.from({ length: 5 }, (_, i) => `${DIR}/20261204T09000${i}000Z-status-band-sess-2-t${i}.json`)
  const mine = Array.from({ length: 3 }, (_, i) => `${DIR}/20261204T09100${i}000Z-status-band-sess-1-t${i}.json`)
  const files = new Map<string, File>([...theirs, ...mine].map(p => [p, { text: '{}\n', mtimeMs: 0 }]))
  const fake = engine(on, files)
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.listed()
  await $.turn.complete(turn(1) as any)
  await done
  await settle()

  expect(jsonFiles(files, DIR)).toEqual([...theirs, mine[2], NEW(DIR)].sort())
})

test('deletes any session\'s files older than 24 hours', { options: { logUsage: true, logDir: DIR } }, async ($, on) => {
  const expired = `${DIR}/20261203T095959000Z-status-band-sess-2-t1.json`
  const recent = `${DIR}/20261203T100001000Z-status-band-sess-2-t2.json`
  const other = `${DIR}/20261201T000000000Z-other-writer-x-1.json`
  const files = new Map<string, File>([expired, recent, other].map(p => [p, { text: '{}\n', mtimeMs: 0 }]))
  const fake = engine(on, files)
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.listed()
  await $.turn.complete(turn(1) as any)
  await done
  await settle()

  expect(jsonFiles(files, DIR)).toEqual([other, recent, NEW(DIR)].sort())
})

test('writes a reading every 2 minutes during a turn, even mid-step', { options: { logUsage: true, logDir: DIR } }, async ($, on) => {
  const files = new Map<string, File>()
  const clock = mock.clock(on, { now: Date.parse('2026-12-04T10:00:00.000Z') })
  engine(on, files, { ownClock: true })
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: 'ok' }))
  // a step whose response is held open until the test lets it end
  let release: () => void = () => {}
  on('turn.step', async function* (_: any, e: any) {
    if (e.index === 1) await new Promise<void>(resolve => { release = resolve })
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] }
  })
  const drain = async (index: number) => {
    for await (const _ of ($ as any).turn.step({ turnId: 't1', index, model: 'claude-opus-5-5', messageCount: 1 })) { /* drain */ }
  }

  await ($ as any).turn.start({ text: 'go', turnId: 't1' })
  await drain(0)
  await clock.advance(60000)
  expect(jsonFiles(files, DIR)).toEqual([])

  // step 1 is still streaming when 2 minutes pass: the reading isn't held up
  const long = drain(1)
  await clock.advance(60000)
  await settle()
  expect(jsonFiles(files, DIR)).toEqual([`${DIR}/20261204T100200000Z-status-band-sess-1-t1-s1.json`])
  expect(JSON.parse(files.get(`${DIR}/20261204T100200000Z-status-band-sess-1-t1-s1.json`)!.text).reason).toBe('step')
  release()
  await long

  await drain(2)
  await clock.advance(120000)
  await settle()
  expect(jsonFiles(files, DIR)).toContain(`${DIR}/20261204T100400000Z-status-band-sess-1-t1-s2.json`)

  // the turn's end stops the timer
  await $.turn.complete({ ...turn(1), durationMs: 250000 } as any)
  await settle()
  const ended = jsonFiles(files, DIR)
  await clock.advance(600000)
  await settle()
  expect(jsonFiles(files, DIR)).toEqual(ended)
  expect(ended.filter(f => /-s\d+\.json$/.test(f))).toHaveLength(2)
})

test('clears its own stale temp files', { options: { logUsage: true, logDir: DIR } }, async ($, on) => {
  const stale = `${DIR}/20261204T090000000Z-status-band-dead-t1.json.tmp`
  const files = new Map<string, File>([[stale, { text: '{', mtimeMs: 0 }]])
  const fake = engine(on, files)
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.listed()
  await $.turn.complete(turn(1) as any)
  await done
  await settle()

  expect(files.has(stale)).toBe(false)
})

test('sends a window the response left out as missing', { options: { logUsage: true, logDir: DIR } }, async ($, on) => {
  const files = new Map<string, File>()
  const fake = engine(on, files, { limits: [{ kind: 'seven_day', percentUsed: 9, resetsAt: '2026-12-11T03:00:00Z' }] })
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.written()
  await $.turn.complete(turn(1) as any)
  await done

  const entry = JSON.parse(files.get(NEW(DIR))!.text)
  expect(entry.rateLimits).toEqual([
    { kind: 'seven_day', percentUsed: 9, resetsAt: '2026-12-11T03:00:00Z' },
    { kind: 'five_hour', missing: true },
  ])
})

test('writes nothing when there are no rate limits', { options: { logUsage: true, logDir: DIR } }, async ($, on) => {
  const files = new Map<string, File>()
  engine(on, files, { limits: [] })
  on('turn.complete', () => ({ text: 'ok' }))

  await $.turn.complete(turn(1) as any)
  await settle()

  expect(files.size).toBe(0)
})

test('reports a macOS host from uname', { options: { logUsage: true, logDir: DIR } }, async ($, on) => {
  const files = new Map<string, File>()
  const fake = engine(on, files, { uname: 'Darwin' })
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.written()
  await $.turn.complete(turn(1) as any)
  await done

  expect(JSON.parse(files.get(NEW(DIR))!.text).host).toBe('macos')
})

test('writes nothing when logging is off', async ($, on) => {
  const files = new Map<string, File>()
  engine(on, files)
  on('turn.complete', () => ({ text: 'ok' }))

  await $.turn.complete(turn(1) as any)
  await settle()

  expect(files.size).toBe(0)
})
