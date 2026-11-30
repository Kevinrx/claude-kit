// kit-mods: the usage band above the prompt (context window, session and weekly
// limits), side by side in one row in Savvy Progress' style; and Blast Radius, which
// holds a destructive command until you press Proceed or Cancel; and Replay
// Theater, which steps through the last turn's file edits (/replay).
// Everything that touches `$` lives in this file: the engine only follows `$`
// into functions declared here, so the other files hold pure logic.
import type { EngineInterface, Register } from 'claude-code'

import type { KitModsLimit } from '../types'
import type { Risk } from './blast'
import { classify, cleanSummary, describeRisk, diffSummary, formatBytes, isUnmeasurable, joinPath, MIGRATION_LISTERS, migrationSummary, pushSummary } from './blast'
import { CONTEXT_COLOR, limitHex, limitLabel, mergeLimits, parseStoredLimits, pickContext, pickLimits, shortTokens, untilReset } from './limits'
import type { MeterRow } from './meter-svg'
import { meterBarText, meterLineSvg, ROW_H } from './meter-svg'
import type { ReplayStep } from './replay'
import { clampIndex, countChanges, diffLines, MAX_DIFF_LINES, relPath, replaySummary } from './replay'

const limitsRef = { plugin: 'kit-mods', key: 'limits' } as const
const contextRef = { plugin: 'kit-mods', key: 'context' } as const
const LIMITS_STORE_KEY = 'limits'

const MAX_WALK = 10_000
const BLAST_PANE = 'kit-blast'
// The hold waits in short child processes: a `$` call's time is free against the
// hook's 10 s budget, while `$.clock.sleep` is not (past the budget the engine
// would run the command unanswered).
const HOLD_WAIT = ['node', '-e', 'setTimeout(() => {}, 500)']
const HOLD_LIMIT_MS = 10 * 60 * 1000

type Decision = 'proceed' | 'cancel' | 'timeout' | 'interrupted' | 'error'
type Held = { command: string; title: string; lines: string[]; decision: Decision | null; where: 'pane' | 'band' }

// The call being held, or null; one at a time, as Bash calls in a turn run in order.
let held: Held | null = null
// Whether a person can answer: false for -p and SDK runs, and in VS Code, where mods don't draw.
let canHold = false

// The limits last written to `$.store`, so an unchanged reading isn't rewritten every minute.
let savedLimits = ''

// Work after `next` only redraws the band: a failure there must never fail the
// hook after the tool already ran, so it's dropped (the band is just stale).
async function quietly(work: Promise<unknown>): Promise<void> {
  try {
    await work
  } catch {
    // nothing to do: the next refresh redraws it
  }
}

// `seed` is the last reading saved by an earlier session, used only at session start.
async function refreshUsage($: EngineInterface, seed: readonly KitModsLimit[] = []): Promise<void> {
  const [{ rateLimits, context }, { value: previous = [] }, now] = await Promise.all([
    $.session.usage(),
    $.state.get(limitsRef),
    $.clock.now(),
  ])
  const latest = pickLimits(rateLimits)
  const limits = mergeLimits([...seed, ...previous], latest, now)
  await Promise.all([$.state.set(limitsRef, limits), $.state.set(contextRef, pickContext(context))])
  const serialized = JSON.stringify(limits)
  if (latest.length > 0 && serialized !== savedLimits) {
    await $.store.set(LIMITS_STORE_KEY, limits)
    savedLimits = serialized
  }
}

// ---------------------------------------------------------------------------
// Blast radius: measuring what a destructive command would destroy.

async function git($: EngineInterface, cwd: string | undefined, args: string[]): Promise<string> {
  const run = await $.process.run(['git', ...args], { cwd, timeoutMs: 10_000 })
  if (run.exitCode !== 0) throw new Error(run.stderr.trim().split('\n')[0] || `git ${args[0] ?? ''} failed`)
  return run.stdout
}

async function walk($: EngineInterface, root: string): Promise<{ files: number; bytes: number; isCapped: boolean }> {
  const stat = await $.fs.stat(root)
  if (stat.kind !== 'dir') return { files: 1, bytes: stat.size, isCapped: false }
  let files = 0
  let bytes = 0
  const queue = [root]
  for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
    for (const entry of await $.fs.list(dir)) {
      if (entry.kind === 'dir') {
        queue.push(`${dir}/${entry.name}`)
        continue
      }
      files += 1
      bytes += entry.size
      if (files >= MAX_WALK) return { files, bytes, isCapped: true }
    }
  }
  return { files, bytes, isCapped: false }
}

async function measurePaths($: EngineInterface, cwd: string | undefined, paths: readonly string[]): Promise<string[]> {
  const lines: string[] = []
  for (const given of paths) {
    const path = joinPath(cwd, given)
    if (isUnmeasurable(path)) lines.push(`${given}: couldn't measure (glob, variable or ~)`)
    else if (!(await $.fs.exists(path))) lines.push(`${given}: doesn't exist`)
    else {
      const { files, bytes, isCapped } = await walk($, path)
      lines.push(`${given}: ${isCapped ? 'over ' : ''}${files} file(s), ${formatBytes(bytes)}`)
    }
  }
  return lines
}

async function measureRisk($: EngineInterface, risk: Risk): Promise<string[]> {
  switch (risk.kind) {
    case 'reset-hard':
      return diffSummary(await git($, risk.cwd, ['diff', '--stat', 'HEAD']))
    case 'discard':
      return diffSummary(await git($, risk.cwd, ['diff', '--stat']))
    case 'clean':
      return cleanSummary(await git($, risk.cwd, ['clean', '-n', ...risk.flags.map(flag => `-${flag}`)]))
    case 'force-push': {
      const upstream = (await git($, risk.cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).catch(() => '')).trim()
      if (!upstream) return ["no upstream branch: can't tell which remote commits would be dropped"]
      return pushSummary(upstream, await git($, risk.cwd, ['log', '--oneline', 'HEAD..@{u}']))
    }
    case 'rm':
      return measurePaths($, risk.cwd, risk.paths)
    case 'migrate': {
      if (risk.tool === 'unknown') return ["can't list the pending migrations for this tool"]
      const lister = MIGRATION_LISTERS[risk.tool]
      const run = await $.process.run(lister.argv, { cwd: risk.cwd, timeoutMs: 20_000 })
      if (run.exitCode !== 0) return [`couldn't list pending migrations (${lister.argv.join(' ')} failed)`]
      return migrationSummary(risk.tool, run.stdout)
    }
    default: {
      const unreachable: never = risk
      return unreachable
    }
  }
}

// Holds a destructive command: measures it, shows the report in a pane (or the
// band when no pane is placed) and waits for Proceed or Cancel. guard-commands
// still asks about the same commands after a Proceed.
async function holdRisky<T>($: EngineInterface, command: string, signal: AbortSignal, run: () => Promise<T>): Promise<T | { deny: string }> {
  const risk = classify(command)
  if (risk === undefined || !canHold) return run()
  // Another risky call is held (a subagent's, say): wait for its answer first.
  while (held !== null) {
    if (signal.aborted) return { deny: 'Blast Radius held this command and did not run it: the turn was interrupted. Do not retry it unless the user asks you to.' }
    await $.process.run(HOLD_WAIT, { timeoutMs: 5000 })
  }
  const mine: Held = { command, title: describeRisk(risk), lines: [], decision: null, where: 'pane' }
  held = mine
  let isPlaced = false
  try {
    mine.lines = await measureRisk($, risk).catch((error: unknown) => [`couldn't measure it: ${error instanceof Error ? error.message : String(error)}`])
    isPlaced = (await $.ui.open({ id: BLAST_PANE, title: 'Blast Radius', focus: true })).isPlaced
    if (!isPlaced) mine.where = 'band'
    $.ui.invalidate('ui.render')
    const startedAt = await $.clock.now()
    while (mine.decision === null) {
      if (signal.aborted) mine.decision = 'interrupted'
      else if ((await $.clock.now()) - startedAt > HOLD_LIMIT_MS) mine.decision = 'timeout'
      else await $.process.run(HOLD_WAIT, { timeoutMs: 5000 })
    }
  } catch {
    mine.decision = 'error' // anything unexpected refuses the command
  } finally {
    // Close this call's pane before releasing the hold, so the next call's pane isn't the one closed.
    if (isPlaced) await quietly($.ui.close({ id: BLAST_PANE }))
    if (held === mine) held = null
    $.ui.invalidate('ui.render')
  }
  if (mine.decision === 'proceed') return run()
  const why = {
    cancel: 'the user pressed Cancel',
    timeout: 'no answer within 10 minutes',
    interrupted: 'the turn was interrupted',
    error: 'Blast Radius hit an error while holding it',
  }[mine.decision ?? 'error']
  const would = [mine.title, ...mine.lines.map(line => line.trim())].join('; ')
  return { deny: `Blast Radius held this command and did not run it: ${why}. It would have: ${would}. Do not retry it unless the user asks you to.` }
}

// ---------------------------------------------------------------------------
// Replay Theater: the last turn's edits, stepped through in a pane.

const REPLAY_PANE = 'kit-replay'

// `pending` fills during a turn; `steps` is the last finished turn's, the ones the pane shows.
const replay = { pending: [] as ReplayStep[], steps: [] as ReplayStep[], index: 0, isOpen: false, inBand: false }

async function recordEdit($: EngineInterface, step: Omit<ReplayStep, 'file'>, filePath: string): Promise<void> {
  replay.pending.push({ ...step, file: relPath(await $.session.cwd(), filePath) })
}

async function recordWrite($: EngineInterface, filePath: string, content: string): Promise<void> {
  const exists = await $.fs.exists(filePath)
  const before = exists ? await $.fs.read(filePath) : ''
  await recordEdit($, { tool: 'Write', note: exists ? 'rewrite' : 'new file', diff: diffLines(before, content) }, filePath)
}

async function openReplay($: EngineInterface): Promise<boolean> {
  if (replay.steps.length === 0) return false
  replay.index = 0
  replay.isOpen = true
  // The pane takes the keyboard only while nothing else holds it: hide the band
  // (whose button may hold the keys) before opening.
  $.ui.invalidate('ui.render')
  await $.clock.sleep(200)
  const placed = await $.ui.open({ id: REPLAY_PANE, title: 'Replay Theater', focus: true, closeOnEscape: true })
  replay.inBand = !placed.isPlaced
  $.ui.invalidate('ui.render')
  return true
}

function replayView($: EngineInterface, ui: Elements, bodyColumns: number, maxDiff: number) {
  const { Box, Text, Button } = ui
  const total = replay.steps.length
  const k = clampIndex(replay.index, total)
  const step = replay.steps[k]
  if (step === undefined) return <Text dimColor>No edits to replay.</Text>
  const width = Math.max(40, bodyColumns - 4)
  const { add, del } = countChanges(step.diff)
  const shown = step.diff.slice(0, maxDiff)
  const go = (to: number) => () => {
    replay.index = clampIndex(to, total)
    $.ui.invalidate('ui.render')
  }
  const close = () => {
    replay.isOpen = false
    if (!replay.inBand) void quietly($.ui.close({ id: REPLAY_PANE }))
    replay.inBand = false
    $.ui.invalidate('ui.render')
  }
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text bold color="magenta">▶ Replay Theater</Text>
        <Text bold>{`step ${k + 1} of ${total}`}</Text>
      </Box>
      <Box flexDirection="row">
        {replay.steps.map((_, n) => (
          <Text key={`s${n}`} inverse={n === k} color={n === k ? 'cyan' : undefined} dimColor={n !== k}>{` ${n + 1} `}</Text>
        ))}
      </Box>
      <Text bold color="cyan" wrap="truncate-start">{step.file}</Text>
      <Box flexDirection="row" gap={2}>
        <Text dimColor>{step.note ? `${step.tool} · ${step.note}` : step.tool}</Text>
        <Text color="green">{`+${add}`}</Text>
        <Text color="red">{`-${del}`}</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {shown.map((line, n) => (
          <Text
            key={`d${n}`}
            color={line.op === '+' ? 'green' : line.op === '-' ? 'red' : undefined}
            dimColor={line.op === ' ' || line.op === '~'}
            wrap="truncate-end"
          >
            {`${line.op === '~' ? ' ' : line.op} ${line.text}`.slice(0, width)}
          </Text>
        ))}
        {step.diff.length > maxDiff && <Text dimColor>{`  … ${step.diff.length - maxDiff} more lines`}</Text>}
        {shown.length === 0 && <Text dimColor>  (no line changes)</Text>}
      </Box>
      <Box flexDirection="row" gap={2} marginTop={1}>
        <Button key="prev" label="◀ Prev" hotkey="p" onPress={go(k - 1)} />
        <Button key="next" label="Next ▶" hotkey="n" autoFocus onPress={go(k + 1)} />
        <Button key="close" label="Close" hotkey="c" onPress={close} />
      </Box>
    </Box>
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    canHold = e.isInteractive && e.surface !== 'vscode'
    const seed = parseStoredLimits(await $.store.get(LIMITS_STORE_KEY))
    await refreshUsage($, seed)
    // Keeps the reset countdowns current between turns.
    $.clock.every(60_000, () => void quietly(refreshUsage($)))
    await $.command.register({ name: 'replay', description: "Replay Theater: step through the last turn's file edits" })
    return result
  })

  on('command.run', { command: 'replay' }, async $ => {
    const opened = await openReplay($)
    return { text: opened ? `Replay Theater: ${replay.steps.length} edits` : 'Replay Theater: no edits in the last turn.' }
  })

  // Record each edit, then let it run: recording never blocks or changes a call.
  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    await quietly(recordEdit($, { tool: 'Edit', note: e.replace_all ? 'replace all' : '', diff: diffLines(e.old_string, e.new_string) }, e.file_path))
    return next(e)
  })
  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    await quietly(recordWrite($, e.file_path, e.content))
    return next(e)
  })

  // Only a main-loop turn starts a fresh recording: a subagent's turn starts inside it.
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) replay.pending = []
    return next(e)
  })

  on('ui.close', ($, e, next) => {
    if (e.id === REPLAY_PANE) replay.isOpen = false
    // Closing Blast Radius' pane while it holds a command answers Cancel, so the hold never waits on buttons nobody sees.
    if (e.id === BLAST_PANE && held !== null && held.decision === null) held.decision = 'cancel'
    $.ui.invalidate('ui.render')
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: REPLAY_PANE }, ($, e) =>
    replayView($, $.ui.resolve(e), e.props.bodyColumns || 100, MAX_DIFF_LINES),
  )

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) await quietly(refreshUsage($))
    // At the end of a main-loop turn with edits, they become the replay.
    if (e.agentId === undefined && replay.pending.length > 0) {
      replay.steps = replay.pending
      replay.pending = []
      replay.index = 0
      $.ui.invalidate('ui.render')
    }
    return result
  })

  // A failure before the command ran refuses it rather than letting it through unanswered.
  const HOLD_FAILED = { deny: 'Blast Radius failed while holding this command, so it did not run. Tell the user; do not retry it unless they ask.' }
  on('tool.call', { tool: 'Bash' }, ($, e, next) => holdRisky($, e.command, next.signal, () => next(e))).catch(($, e, next) =>
    next.called ? next(e) : HOLD_FAILED,
  )
  on('tool.call', { tool: 'PowerShell' }, ($, e, next) => holdRisky($, e.command, next.signal, () => next(e))).catch(($, e, next) =>
    next.called ? next(e) : HOLD_FAILED,
  )

  on('ui.render', { component: 'Pane', requestId: BLAST_PANE }, ($, e, next) => {
    const shown = held
    if (shown === null) return next(e)
    return blastReport($.ui.resolve(e), shown)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const ui = $.ui.resolve(e)
    const { Box, Text } = ui
    // A held command whose pane wasn't placed answers from the band, even over a survey:
    // otherwise the hold waits on buttons nobody can see.
    const blastShown = held
    if (blastShown !== null && blastShown.where === 'band') return blastReport(ui, blastShown)
    if (e.props.hasSurvey) return next(e)
    // A replay whose pane wasn't placed plays in the band.
    if (replay.isOpen && replay.inBand) {
      return replayView($, ui, e.props.bodyColumns || 100, Math.max(3, Math.min(MAX_DIFF_LINES, (e.props.maxRows || 20) - 7)))
    }
    // The last turn's edits as one row in the meters' style: dot, title, what changed, then the button.
    const summary = replay.steps.length > 0 && !replay.isOpen ? replaySummary(replay.steps) : null
    const hint =
      summary === null ? null : (
        // No padding of its own: it starts where the meters' dots do, on both surfaces.
        <Box key="replay" flexDirection="row" alignItems="center" columnGap={1}>
          <Text color="magenta">●</Text>
          <Text bold>Replay</Text>
          <Text dimColor>{summary.text}</Text>
          <Text color="green">{`+${summary.add}`}</Text>
          <Text color="red">{`-${summary.del}`}</Text>
          {/* A text-like control in the dot's color rather than a chip. */}
          <Box marginLeft={1}>
            <ui.Button key="open-replay" hotkey="r" plain onPress={() => void openReplay($)}>
              <Text bold color="magenta">▶ Play</Text>
            </ui.Button>
          </Box>
        </Box>
      )

    const [{ value: limits = [] }, { value: context = null }] = await Promise.all([$.state.get(limitsRef), $.state.get(contextRef)])
    if (limits.length === 0 && context === null && hint === null) return next(e)

    // Draw the other plugins' bands (savvy-progress' bar among them) beneath ours, as
    // savvy-progress does; Claude Code's own placeholder ({ type: 'engine' }) is never
    // nested, since the desktop drops a band that nests it.
    const drawn: unknown = await Promise.resolve(next(e)).catch(() => null)
    const below = drawn !== null && typeof drawn === 'object' && (drawn as { type?: unknown }).type !== 'engine' ? (drawn as JSX.Element) : null
    if (limits.length === 0 && context === null) {
      return (
        <Box flexDirection="column">
          {hint}
          {below}
        </Box>
      )
    }

    const now = await $.clock.now()
    const meters: MeterRow[] = [
      ...(context === null
        ? []
        : [{ title: 'Context', percent: context.percent, color: CONTEXT_COLOR, detail: `${shortTokens(context.tokens)}/${shortTokens(context.window)}` }]),
      ...limits.map(limit => {
        const reset = untilReset(limit.resetsAt, now)
        return { title: limitLabel(limit.kind), percent: limit.percentUsed, color: limitHex(limit.percentUsed), detail: reset === undefined ? undefined : `↻ ${reset}` }
      }),
    ]

    // The terminal's element table is completed with an `Svg` that draws nothing: test the surface too.
    if (e.surface !== 'terminal' && 'Svg' in ui) {
      const { Svg } = ui
      // About 8 CSS px per reported column, as Savvy Progress sizes its row.
      const width = Math.max(220, Math.min(1600, (e.props.bodyColumns || 100) * 8 - 48))
      const alt = meters
        .map(meter => `${meter.title} ${Math.round(meter.percent)}%${meter.detail === undefined ? '' : ` (${meter.detail})`}`)
        .join(', ')
      return (
        <Box flexDirection="column">
          {hint}
          <Svg key="meters" source={meterLineSvg(meters, width, e.props.isWorking)} alt={alt} width={width} height={ROW_H} />
          {below}
        </Box>
      )
    }

    const cells = e.props.bodyColumns >= 120 ? 10 : 6
    return (
      <Box flexDirection="column" paddingX={1}>
        {hint}
        {/* One row that wraps when the band runs out of width; each meter keeps its own width. */}
        <Box key="meters" flexDirection="row" flexWrap="wrap" columnGap={3}>
          {meters.map(meter => (
            <Box key={meter.title} flexDirection="row" columnGap={1} flexShrink={0}>
              <Text color={meter.color}>●</Text>
              <Text>{meter.title}</Text>
              <Text color={meter.color}>{meterBarText(meter.percent, cells)}</Text>
              <Text bold color={meter.color}>{`${Math.round(meter.percent)}%`}</Text>
              {meter.detail !== undefined && <Text dimColor>{meter.detail}</Text>}
            </Box>
          ))}
        </Box>
        {below}
      </Box>
    )
  })
}

type Elements = Pick<ReturnType<EngineInterface['ui']['resolve']>, 'Box' | 'Text' | 'Button'>

// The report and its buttons; the buttons answer the call this was drawn for.
function blastReport({ Box, Text, Button }: Elements, shown: Held) {
  const decide = (choice: Decision) => () => {
    if (shown.decision === null) shown.decision = choice
  }
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold color="yellow">{`⚠ Blast Radius · ${shown.title}`}</Text>
      <Text wrap="truncate-end">
        <Text dimColor>{'Command  '}</Text>
        <Text bold>{shown.command}</Text>
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {shown.lines.map((line, i) => (
          <Text key={`l${i}`} color="red" wrap="truncate-end">
            {line}
          </Text>
        ))}
      </Box>
      <Box flexDirection="row" marginTop={1} gap={2}>
        {/* Letter hotkeys: a bare digit typed into an empty prompt presses a band Button, letters never do. */}
        <Button key="proceed" label="Proceed" hotkey="y" plain onPress={decide('proceed')} />
        <Button key="cancel" label="Cancel" hotkey="n" plain autoFocus onPress={decide('cancel')} />
        <Text dimColor>Claude is waiting on your answer</Text>
      </Box>
    </Box>
  )
}
