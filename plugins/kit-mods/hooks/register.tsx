// kit-mods: the usage band above the prompt (context window, session and weekly
// limits), one row per meter in Savvy Progress' style.
// Everything that touches `$` lives in this file: the engine only follows `$`
// into functions declared here, so the other files hold pure logic.
import type { EngineInterface, Register } from 'claude-code'

import type { KitModsLimit } from '../types'
import type { Risk } from './blast'
import { cleanSummary, diffSummary, formatBytes, isUnmeasurable, joinPath, pushSummary } from './blast'
import { CONTEXT_COLOR, limitHex, limitLabel, mergeLimits, parseStoredLimits, pickContext, pickLimits, shortTokens, untilReset } from './limits'
import type { MeterRow } from './meter-svg'
import { meterBarText, meterRowSvg, ROW_H, titleSlot } from './meter-svg'

const limitsRef = { plugin: 'kit-mods', key: 'limits' } as const
const contextRef = { plugin: 'kit-mods', key: 'context' } as const
const LIMITS_STORE_KEY = 'limits'

const MAX_WALK = 10_000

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
    default: {
      const unreachable: never = risk
      return unreachable
    }
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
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

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const [{ value: limits = [] }, { value: context = null }] = await Promise.all([$.state.get(limitsRef), $.state.get(contextRef)])
    if (limits.length === 0 && context === null) return next(e)

    const ui = $.ui.resolve(e)
    const { Box, Text } = ui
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
