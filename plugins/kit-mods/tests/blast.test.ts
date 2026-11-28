import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  component: 'Pane',
  requestId: 'kit-blast',
  props: { title: 'Blast Radius', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const
const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 100, scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const
const START = { cwd: '/repo', surface: 'terminal', isInteractive: true } as const
const BASH_RESULT = { result: { stdout: 'ran', stderr: '', interrupted: false } } as const

type World = { isPlaced?: boolean; gitStdout?: string; waitMs?: number }

// The hold waits in `node -e` children; the mock counts them and answers each
// after `waitMs` (half a second, as the real wait) on the mocked clock, and `waits(n)` resolves once the hold has waited n times.
function world(on: On, { isPlaced = true, gitStdout = '', waitMs = 500 }: World) {
  const clock = mock.clock(on, { now: Date.parse('2026-10-02T12:00:00Z') })
  const ran: string[][] = []
  const waiters: { n: number; resolve: () => void }[] = []
  const nodeRuns = () => ran.filter(argv => argv[0] === 'node').length
  mock.store(on, {})
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }))
  on('ui.open', () => ({ value: isPlaced ? { isPlaced: true } : { isPlaced: false, reason: 'narrow' } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => $.ui.resolve(e).Text({ children: 'engine band' }))
  on('process.run', async ($, e) => {
    ran.push([...e.argv])
    for (const w of waiters.filter(w => nodeRuns() >= w.n)) w.resolve()
    // A hold wait takes `waitMs` of the mocked clock, so time moves only when the test moves it.
    if (e.argv[0] === 'node') await clock.sleep(waitMs)
    return { value: { exitCode: 0, stdout: e.argv[0] === 'git' ? gitStdout : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  let bashRuns = 0
  on('tool.call', { tool: 'Bash' }, () => {
    bashRuns += 1
    return BASH_RESULT
  })
  const waits = (n: number) => new Promise<void>(resolve => (nodeRuns() >= n ? resolve() : waiters.push({ n, resolve })))
  return { clock, ran, waits, bashRuns: () => bashRuns }
}

test('holds a destructive command past the 10 s hook budget and refuses it on Cancel', async ($, on) => {
  const w = world(on, { gitStdout: ' a.rb | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n' })
  await $.session.start(START)

  const call = $.tool.call({ tool: 'Bash', tool_use_id: 't1', command: 'git reset --hard' })
  await w.waits(1)
  // Twelve seconds on the clock: past the hook's 10 s budget, still held.
  await w.clock.advance(12_000)
  await w.waits(5)

  const pane = await $.ui.mount({ plugin: 'kit-mods', surface: 'terminal', ...PANE })
  expect(await pane.find({ type: 'Text', text: /1 file changed/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /git reset --hard discards/ })).toBeDefined()
  await pane.press({ key: 'cancel' })
  await w.clock.advance(500)
  await pane.unmount()

  const result = await call
  expect(result).toEqual({ deny: expect.stringMatching(/the user pressed Cancel.*1 file changed/) })
  expect(w.bashRuns()).toBe(0)
})

test('runs the command on Proceed', async ($, on) => {
  const w = world(on, {})
  await $.session.start(START)

  const call = $.tool.call({ tool: 'Bash', tool_use_id: 't2', command: 'git clean -fd' })
  await w.waits(1)
  const pane = await $.ui.mount({ plugin: 'kit-mods', surface: 'desktop', ...PANE })
  await pane.press({ key: 'proceed' })
  await w.clock.advance(500)
  await pane.unmount()

  expect(await call).toEqual(BASH_RESULT)
  expect(w.bashRuns()).toBe(1)
})

test('answers with letter hotkeys, never digits a prompt could type (review of PR 22)', async ($, on) => {
  const w = world(on, {})
  await $.session.start(START)

  const call = $.tool.call({ tool: 'Bash', tool_use_id: 't7', command: 'rm -f app.log' })
  await w.waits(1)
  const pane = await $.ui.mount({ plugin: 'kit-mods', surface: 'terminal', ...PANE })
  expect((await pane.find({ type: 'Button', key: 'proceed' }))?.props.hotkey).toBe('y')
  expect((await pane.find({ type: 'Button', key: 'cancel' }))?.props.hotkey).toBe('n')
  await pane.press({ key: 'cancel' })
  await w.clock.advance(500)
  await pane.unmount()
  expect(await call).toEqual({ deny: expect.stringMatching(/Cancel/) })
})

test('refuses after 10 minutes without an answer', async ($, on) => {
  // Minute-long waits, so ten minutes pass in a few steps.
  const w = world(on, { waitMs: 60_000 })
  await $.session.start(START)

  const call = $.tool.call({ tool: 'Bash', tool_use_id: 't3', command: 'git push --force' })
  await w.waits(1)
  await w.clock.advance(11 * 60 * 1000)
  expect(await call).toEqual({ deny: expect.stringMatching(/no answer within 10 minutes/) })
  expect(w.bashRuns()).toBe(0)
})

test('draws the report and the buttons in the band when the pane is not placed', async ($, on) => {
  const w = world(on, { isPlaced: false })
  await $.session.start(START)

  const call = $.tool.call({ tool: 'Bash', tool_use_id: 't4', command: 'cd app && git checkout -- .' })
  await w.waits(1)
  const band = await $.ui.mount({ plugin: 'kit-mods', surface: 'terminal', ...BAND })
  expect(await band.find({ type: 'Text', text: /discards every unstaged change/ })).toBeDefined()
  await band.press({ key: 'cancel' })
  await w.clock.advance(500)
  await band.unmount()

  expect(await call).toEqual({ deny: expect.stringMatching(/Cancel/) })
})

test('lets safe commands, and every command in a -p run, through without holding', async ($, on) => {
  const w = world(on, {})
  await $.session.start(START)
  expect(await $.tool.call({ tool: 'Bash', tool_use_id: 't5', command: 'git status' })).toEqual(BASH_RESULT)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  expect(await $.tool.call({ tool: 'Bash', tool_use_id: 't6', command: 'rm -rf build' })).toEqual(BASH_RESULT)
  expect(w.ran.some(argv => argv[0] === 'node')).toBe(false)
  expect(w.bashRuns()).toBe(2)
})
