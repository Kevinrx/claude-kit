import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

import { countChanges, diffLines, relPath, replaySummary } from '../hooks/replay'

const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 100, scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const
const PANE = {
  component: 'Pane',
  requestId: 'kit-replay',
  props: { title: 'Replay Theater', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const
const START = { cwd: 'C:\\repo', surface: 'terminal', isInteractive: true } as const

// Events whose full input the tests don't need, raised loosely as the vendored savvy-progress tests do.
type Loose = (e: unknown) => Promise<unknown>

function world(on: On, files: Record<string, string> = {}) {
  const clock = mock.clock(on, { now: Date.parse('2026-10-02T12:00:00Z') })
  mock.store(on, {})
  const opened: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: 'C:\\repo' }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('ui.open', ($, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => ({ value: undefined }))
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => $.ui.resolve(e).Text({ children: 'engine band' }))
  // The engine hands fs hooks absolute, OS-spelled paths (on Linux `C:\repo\x` is resolved
  // against the working folder), so the files are looked up by their last path part.
  const name = (path: string) => path.replace(/\\/g, '/').split('/').pop() ?? ''
  on('fs.exists', ($, e) => ({ value: name(e.path) in files }))
  on('fs.read', ($, e) => ({ value: files[name(e.path)] ?? '' }))
  on('tool.call', { tool: 'Edit' }, () => ({ result: { filePath: '', oldString: '', newString: '', originalFile: '', structuredPatch: [], userModified: false, replaceAll: false } }) as never)
  on('tool.call', { tool: 'Write' }, () => ({ result: { type: 'create', filePath: '', content: '', structuredPatch: [], originalFile: null } }) as never)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }) as never)
  return { clock, opened }
}

describe('replay diffs', () => {
  test('diffs lines with one line of context around each change', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f'].join('\n')
    const after = ['a', 'b', 'C', 'd', 'e', 'f'].join('\n')
    expect(diffLines(before, after)).toEqual([
      { op: ' ', text: 'b' },
      { op: '-', text: 'c' },
      { op: '+', text: 'C' },
      { op: ' ', text: 'd' },
    ])
    expect(diffLines('', 'x\ny\n')).toEqual([
      { op: '+', text: 'x' },
      { op: '+', text: 'y' },
    ])
    const gap = diffLines(['1', 'x', '3', '4', '5', '6', 'y', '8'].join('\n'), ['1', 'X', '3', '4', '5', '6', 'Y', '8'].join('\n'))
    expect(gap.some(line => line.op === '~')).toBe(true)
    expect(countChanges(gap)).toEqual({ add: 2, del: 2 })
  })

  test('names files relative to the session folder and counts edits', () => {
    expect(relPath('C:\\repo', 'C:\\repo\\src\\a.ts')).toBe('src/a.ts')
    expect(relPath('/repo', '/other/a.ts')).toBe('/other/a.ts')
    const step = (file: string, diff: { op: '+' | '-'; text: string }[]) => ({ tool: 'Edit' as const, file, note: '', diff })
    expect(replaySummary([step('a.ts', [{ op: '+', text: 'x' }])])).toEqual({ text: '1 edit in 1 file', add: 1, del: 0 })
    expect(
      replaySummary([step('a.ts', [{ op: '-', text: 'x' }]), step('A.ts', [{ op: '+', text: 'y' }]), step('b.ts', [{ op: '+', text: 'z' }])]),
    ).toEqual({ text: '3 edits in 2 files', add: 2, del: 1 })
  })
})

test('records a turn of edits, hints in the band, and steps through them in the pane', async ($, on) => {
  const w = world(on, { 'old.md': 'one\ntwo\n' })
  await $.session.start(START)

  await ($.turn.start as Loose)({ text: 'rename', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', tool_use_id: 'e1', file_path: 'C:\\repo\\src\\a.ts', old_string: 'const a = 1', new_string: 'const b = 1' })
  // A subagent's turn starting inside the main turn keeps the edits recorded so far.
  await ($.turn.start as Loose)({ text: 'scan', turnId: 's1', agentId: 'a1' })
  await $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: 'C:\\repo\\new.md', content: 'hello\n' })
  await $.tool.call({ tool: 'Write', tool_use_id: 'w2', file_path: 'C:\\repo\\old.md', content: 'one\n2\n' })
  // A subagent's turn ending doesn't make the replay.
  await ($.turn.complete as Loose)({ agentId: 'a1', reason: 'answer', answer: '', text: '' })
  const before = await $.ui.mount({ plugin: 'kit-mods', surface: 'terminal', ...BAND })
  expect(await before.find({ type: 'Text', text: /edits? in/ })).toBe(undefined)
  await before.unmount()

  await ($.turn.complete as Loose)({ reason: 'answer', answer: 'done', text: 'done' })
  const band = await $.ui.mount({ plugin: 'kit-mods', surface: 'desktop', ...BAND })
  expect(await band.find({ type: 'Text', text: '3 edits in 3 files' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: '+3' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: '-2' })).toBeDefined()
  // The row starts where the meters do, and its control reads as text in the dot's color.
  expect((await band.find({ type: 'Box', key: 'replay' }))?.props.paddingX).toBe(undefined)
  expect((await band.find({ type: 'Button', key: 'open-replay' }))?.props).toEqual(expect.objectContaining({ plain: true, hotkey: 'r' }))
  expect((await band.find({ type: 'Text', text: '▶ Play' }))?.props).toEqual(expect.objectContaining({ bold: true, color: 'magenta' }))
  const opening = band.press({ key: 'open-replay' })
  await w.clock.advance(200)
  await opening
  await band.unmount()
  expect(w.opened).toEqual(['kit-replay'])

  const pane = await $.ui.mount({ plugin: 'kit-mods', surface: 'terminal', ...PANE })
  expect(await pane.find({ type: 'Text', text: 'step 1 of 3' })).toBeDefined()
  // Relative to the session folder on Windows; on Linux the engine may hand the Windows-spelled path on resolved.
  expect(await pane.find({ type: 'Text', text: /(^|\/)src\/a\.ts$/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: '- const a = 1' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: '+ const b = 1' })).toBeDefined()
  await pane.press({ key: 'next' })
  expect(await pane.find({ type: 'Text', text: 'Write · new file' })).toBeDefined()
  await pane.press({ key: 'next' })
  expect(await pane.find({ type: 'Text', text: 'Write · rewrite' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: '+ 2' })).toBeDefined()
  await pane.press({ key: 'close' })
  await pane.unmount()

  // The next turn starts a fresh recording; the old replay stays until it ends with edits.
  await ($.turn.start as Loose)({ text: 'next', turnId: 't2' })
  await ($.turn.complete as Loose)({ reason: 'answer', answer: 'ok', text: 'ok' })
  const after = await $.ui.mount({ plugin: 'kit-mods', surface: 'terminal', ...BAND })
  expect(await after.find({ type: 'Text', text: '3 edits in 3 files' })).toBeDefined()
  await after.unmount()
})

test('/replay says so when the last turn made no edits', async ($, on) => {
  world(on)
  await $.session.start(START)
  const result = await ($.command.run as Loose)({ command: 'replay', args: '' })
  expect(result).toEqual(expect.objectContaining({ text: 'Replay Theater: no edits in the last turn.' }))
})
