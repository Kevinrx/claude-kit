// kit-mods: the usage band above the prompt (context window, session and weekly
// limits), one row per meter in Savvy Progress' style; and Blast Radius, which
// holds a destructive command until you press Proceed or Cancel.
// Everything that touches `$` lives in this file: the engine only follows `$`
// into functions declared here, so the other files hold pure logic.
import type { EngineInterface, Register } from 'claude-code'

import type { KitModsLimit } from '../types'
import type { Risk } from './blast'
import { classify, cleanSummary, describeRisk, diffSummary, formatBytes, isUnmeasurable, joinPath, MIGRATION_LISTERS, migrationSummary, pushSummary } from './blast'
import { CONTEXT_COLOR, limitHex, limitLabel, mergeLimits, parseStoredLimits, pickContext, pickLimits, shortTokens, untilReset } from './limits'
import type { MeterRow } from './meter-svg'
import { meterBarText, meterRowSvg, ROW_H, titleSlot } from './meter-svg'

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

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    canHold = e.isInteractive && e.surface !== 'vscode'
    const seed = parseStoredLimits(await $.store.get(LIMITS_STORE_KEY))
    await refreshUsage($, seed)
    // Keeps the reset countdowns current between turns.
    $.clock.every(60_000, () => void quietly(refreshUsage($)))
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) await quietly(refreshUsage($))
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
    if (e.props.hasSurvey) return next(e)
    const ui = $.ui.resolve(e)
    const { Box, Text } = ui
    // A held command whose pane wasn't placed answers from the band.
    const blastShown = held
    if (blastShown !== null && blastShown.where === 'band') return blastReport(ui, blastShown)

    const [{ value: limits = [] }, { value: context = null }] = await Promise.all([$.state.get(limitsRef), $.state.get(contextRef)])
    if (limits.length === 0 && context === null) return next(e)

    const now = await $.clock.now()
    const meters: MeterRow[] = [
      ...(context === null
        ? []
        : [{ title: 'Context', percent: context.percent, color: CONTEXT_COLOR, pill: `${shortTokens(context.tokens)}/${shortTokens(context.window)}` }]),
      ...limits.map(limit => {
        const reset = untilReset(limit.resetsAt, now)
        return { title: limitLabel(limit.kind), percent: limit.percentUsed, color: limitHex(limit.percentUsed), pill: reset === undefined ? undefined : `↻ ${reset}` }
      }),
    ]

    // The terminal's element table is completed with an `Svg` that draws nothing: test the surface too.
    if (e.surface !== 'terminal' && 'Svg' in ui) {
      const { Svg } = ui
      // About 8 CSS px per reported column, as Savvy Progress sizes its row.
      const width = Math.max(220, Math.min(1600, (e.props.bodyColumns || 100) * 8 - 48))
      const titleW = titleSlot(meters.map(meter => meter.title))
      return (
        <Box flexDirection="column">
          {meters.map((meter, i) => (
            <Svg
              key={meter.title}
              source={meterRowSvg(meter, width, titleW, i === 0, e.props.isWorking)}
              alt={`${meter.title} ${Math.round(meter.percent)}%${meter.pill === undefined ? '' : `, ${meter.pill}`}`}
              width={width}
              height={ROW_H}
            />
          ))}
        </Box>
      )
    }

    const cells = e.props.bodyColumns >= 100 ? 24 : 12
    const titleW = Math.max(...meters.map(meter => meter.title.length)) + 1
    return (
      <Box flexDirection="column" paddingX={1}>
        {meters.map(meter => (
          <Box key={meter.title} flexDirection="row" columnGap={1}>
            <Text color={meter.color}>●</Text>
            <Box width={titleW} flexShrink={0}>
              <Text>{meter.title}</Text>
            </Box>
            <Text color={meter.color}>{meterBarText(meter.percent, cells)}</Text>
            <Text bold color={meter.color}>{`${Math.round(meter.percent)}%`}</Text>
            {meter.pill !== undefined && <Text dimColor>{meter.pill}</Text>}
          </Box>
        ))}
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
        <Button key="proceed" label="Proceed" hotkey="1" plain onPress={decide('proceed')} />
        <Button key="cancel" label="Cancel" hotkey="2" plain autoFocus onPress={decide('cancel')} />
        <Text dimColor>Claude is waiting on your answer</Text>
      </Box>
    </Box>
  )
}
