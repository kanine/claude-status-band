import { expect, test } from 'claude-code/testing'

const LOG = '/logs/usage.jsonl'

// stands in for the engine: answers the session/env/clock calls the log reads,
// and keeps an in-memory file for $.fs
function engine(on: any, file: { text?: string; version: number }) {
  const writes: string[] = []
  let wrote: () => void = () => {}
  const written = () => new Promise<void>(resolve => { wrote = resolve })

  on('env.get', (_: any, e: any) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('clock.now', () => ({ value: Date.parse('2026-12-04T10:00:00Z') }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.root', () => ({ value: '/home/u/proj' }))
  on('session.usage', () => ({
    value: {
      context: { percent: 12 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 30, resetsAt: '2026-12-04T12:00:00Z' }],
    },
  }))
  on('state.get', () => ({ value: { value: null, version: 0 } }))
  on('state.set', () => ({ value: { isSet: true, version: 1 } }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }))
  on('fs.exists', () => ({ value: file.text !== undefined }))
  on('fs.stat', () => ({
    value: { kind: 'file', size: file.text?.length ?? 0, mtimeMs: 0, isLink: false, version: file.version },
  }))
  on('fs.read', () => ({ value: file.text ?? '' }))
  on('fs.write', (_: any, e: any) => {
    if (e.ifVersion !== undefined && e.ifVersion !== (file.text === undefined ? 0 : file.version)) {
      return { value: { isSet: false, version: file.version } }
    }
    file.text = e.text
    file.version += 1
    writes.push(e.path)
    wrote()
    return { value: { isSet: true, version: file.version } }
  })
  return { writes, written }
}

const turn = (n: number) => ({
  answer: 'ok', durationMs: 1000, isAborted: false, turnId: `t${n}`, reason: 'answer', text: 'ok',
})

test('logs one line per turn to the default path', { options: { logUsage: true } }, async ($, on) => {
  const file: { text?: string; version: number } = { version: 0 }
  const fake = engine(on, file)
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.written()
  await $.turn.complete(turn(1) as any)
  await done

  expect(fake.writes[0]).toBe('/home/u/.claude/status-band/usage.jsonl')
  const entry = JSON.parse(file.text!.trim())
  expect(entry.session).toBe('sess-1')
  expect(entry.turnId).toBe('t1')
  expect(entry.contextPercent).toBe(12)
  expect(entry.rateLimits[0].kind).toBe('five_hour')
})

test('keeps only the last 100 turns', { options: { logUsage: true, logPath: LOG } }, async ($, on) => {
  const old = Array.from({ length: 100 }, (_, i) => JSON.stringify({ turnId: `old${i}` }))
  const file: { text?: string; version: number } = { text: `${old.join('\n')}\n`, version: 5 }
  const fake = engine(on, file)
  on('turn.complete', () => ({ text: 'ok' }))

  const done = fake.written()
  await $.turn.complete(turn(101) as any)
  await done

  expect(fake.writes[0]).toBe(LOG)
  const lines = file.text!.trim().split('\n')
  expect(lines.length).toBe(100)
  expect(JSON.parse(lines[0]!).turnId).toBe('old1')
  expect(JSON.parse(lines[99]!).turnId).toBe('t101')
})

test('writes nothing when logging is off', async ($, on) => {
  const file: { text?: string; version: number } = { version: 0 }
  const fake = engine(on, file)
  on('turn.complete', () => ({ text: 'ok' }))

  await $.turn.complete(turn(1) as any)
  for (let i = 0; i < 100; i++) await Promise.resolve()

  expect(fake.writes.length).toBe(0)
})
