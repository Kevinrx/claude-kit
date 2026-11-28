import type { On, SessionRateLimit } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 100, scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const
const SURFACES = ['terminal', 'desktop'] as const
const START = { cwd: '/repo', surface: 'terminal', isInteractive: true } as const

type World = {
  rateLimits?: SessionRateLimit[]
  tokens?: number
  files?: Record<string, string>
  gitStdout?: string
  stored?: Record<string, unknown>
}

// The world beneath the plugin, answered from memory: session state, limits,
// a flat file map (directories are implied by the paths) and git.
function world(on: On, { rateLimits = [], tokens, files = {}, gitStdout = '', stored = {} }: World): void {
  mock.store(on, stored)
  const values = new Map<string, { value: unknown; version: number }>()
  on('state.get', ($, e) => ({ value: values.get(`${e.plugin}/${e.key}`) ?? { value: undefined, version: 0 } }))
  on('state.set', ($, e) => {
    const version = (values.get(`${e.plugin}/${e.key}`)?.version ?? 0) + 1
    values.set(`${e.plugin}/${e.key}`, { value: e.value, version })
    return { value: { isSet: true, version } }
  })

  // The engine hands fs hooks absolute, OS-spelled paths; the map is keyed relative.
  const rel = (path: string) => path.replace(/\\/g, '/').replace(/^.*?(?=\.claude\/|\.claude$)/, '')
  const paths = Object.keys(files)
  const isDir = (path: string) => paths.some(file => file.startsWith(`${rel(path)}/`))
  mock.clock(on, { now: Date.parse('2026-10-02T12:00:00Z') })
  // What the engine draws in the band when no plugin does.
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => $.ui.resolve(e).Text({ children: 'engine band' }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, tokens }, rateLimits } }))
  on('fs.exists', ($, e) => ({ value: rel(e.path) in files || isDir(e.path) }))
  on('fs.read', ($, e) => ({ value: files[rel(e.path)] ?? '' }))
  on('fs.stat', ($, e) => ({ value: { kind: isDir(e.path) ? 'dir' : 'file', size: 1, mtimeMs: 5, isLink: false } }))
  on('fs.list', ($, e) => {
    const dir = rel(e.path)
    const names = new Set(paths.filter(file => file.startsWith(`${dir}/`)).map(file => file.slice(dir.length + 1).split('/')[0] ?? ''))
    return { value: [...names].map(name => ({ name, kind: isDir(`${dir}/${name}`) ? 'dir' : 'file', size: 1, mtimeMs: 5, isLink: false })) }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: gitStdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
}

test('draws every meter in one Savvy-style row on every surface that has the band', async ($, on) => {
  world(on, {
    rateLimits: [
      { kind: 'five_hour', percentUsed: 42, resetsAt: '2026-10-02T14:10:00Z' },
      { kind: 'seven_day', percentUsed: 91 },
    ],
    tokens: 110_000,
  })
  await $.session.start(START)

  // Desktop: one Svg for the whole row, the meters in order, the crab at the end.
  const desktop = await $.ui.mount({ plugin: 'kit-mods', surface: 'desktop', ...BAND })
  const rows = await desktop.findAll({ type: 'Svg' })
  expect(rows.map(row => row.props.alt)).toEqual(['Context 11% (110k/1M), Session 42% (↻ 2h 10m), Weekly 91%'])
  const source = String(rows[0]?.props.source)
  expect(source).toMatch(/#8f8cf4[\s\S]*#3fb950[\s\S]*#f85149[\s\S]*#D97757/)
  // No plan or agents rows any more.
  expect(await desktop.find({ type: 'Text', text: /Plan|Agents/ })).toBe(undefined)
  await desktop.unmount()

  // Terminal: the same meters side by side in one wrapping row, with a █/░ bar each.
  const terminal = await $.ui.mount({ plugin: 'kit-mods', surface: 'terminal', ...BAND })
  expect(await terminal.findAll({ type: 'Svg' })).toEqual([])
  const row = await terminal.find({ type: 'Box', key: 'meters' })
  expect(row?.props).toEqual(expect.objectContaining({ flexDirection: 'row', flexWrap: 'wrap' }))
  expect(row?.text).toMatch(/Context.*110k\/1M.*Session.*↻ 2h 10m.*Weekly.*91%/s)
  expect((await terminal.findAll({ type: 'Text', text: /^█*░*$/ })).length).toBe(3)
  await terminal.unmount()
})

test('draws only the context meter, with the crab, when there are no plan limits', async ($, on) => {
  world(on, { tokens: 50_000 })
  await $.session.start(START)

  const ui = await $.ui.mount({ plugin: 'kit-mods', surface: 'desktop', ...BAND })
  const rows = await ui.findAll({ type: 'Svg' })
  expect(rows.map(row => row.props.alt)).toEqual(['Context 5% (50k/1M)'])
  expect(rows[0]?.props.source).toContain('#D97757')
  await ui.unmount()
})

test('stays out of the way when there is nothing to show', async ($, on) => {
  world(on, {})
  await $.session.start(START)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'kit-mods', surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: 'engine band' })).toBeDefined()
    expect(await ui.findAll({ type: 'Svg' })).toEqual([])
    await ui.unmount()
  }
})

test("keeps the bands beneath it (savvy-progress' bar) under the meters (review of PR 22)", async ($, on) => {
  world(on, { tokens: 50_000 })
  await $.session.start(START)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'kit-mods', surface, ...BAND })
    // The world's own band hook stands in for the plugins beneath: what it drew must be kept.
    expect(await ui.find({ type: 'Text', text: 'engine band' })).toBeDefined()
    expect((await ui.findAll({ type: 'Svg' })).length).toBe(surface === 'desktop' ? 1 : 0)
    await ui.unmount()
  }
})

test('starts from the limits an earlier session saved when the engine reports none yet', async ($, on) => {
  world(on, {
    stored: {
      limits: [
        { kind: 'five_hour', percentUsed: 44, resetsAt: '2026-10-02T15:00:00Z' },
        // Already reset at the mocked time: dropped, not shown stale.
        { kind: 'seven_day', percentUsed: 12, resetsAt: '2026-10-01T00:00:00Z' },
      ],
    },
  })
  await $.session.start(START)

  const ui = await $.ui.mount({ plugin: 'kit-mods', surface: 'desktop', ...BAND })
  expect((await ui.findAll({ type: 'Svg' })).map(row => row.props.alt)).toEqual(['Session 44% (↻ 3h 0m)'])
  await ui.unmount()
})
