import { describe, expect, test } from 'claude-code/testing'

import { classify, cleanSummary, diffSummary, migrationSummary, pushSummary } from '../hooks/blast'
import { limitHex, mergeLimits, parseStoredLimits, pickContext, pickLimits, shortTokens, untilReset } from '../hooks/limits'
import { meterBarText, meterLineSvg } from '../hooks/meter-svg'

describe('blast radius', () => {
  test('recognizes the destructive commands guard-commands asks about', () => {
    expect(classify('git reset --hard HEAD~1')).toEqual({ kind: 'reset-hard', cwd: undefined })
    expect(classify('git checkout -- .')).toEqual({ kind: 'discard', cwd: undefined })
    expect(classify('git restore .')).toEqual({ kind: 'discard', cwd: undefined })
    expect(classify('git clean -fdx')).toEqual({ kind: 'clean', cwd: undefined, flags: ['d', 'x'] })
    expect(classify('git push --force-with-lease origin main')).toEqual({ kind: 'force-push', cwd: undefined })
    expect(classify('git push origin +main')).toEqual({ kind: 'force-push', cwd: undefined })
    expect(classify('rm -rf dist "build out"')).toEqual({ kind: 'rm', cwd: undefined, paths: ['dist', '"build', 'out"'] })
  })

  test('follows cd and git -C into the directory it measures', () => {
    expect(classify('cd app && git reset --hard')).toEqual({ kind: 'reset-hard', cwd: 'app' })
    expect(classify('git -C /repo clean -f')).toEqual({ kind: 'clean', cwd: '/repo', flags: [] })
    expect(classify('cd app; rm -r tmp')).toEqual({ kind: 'rm', cwd: 'app', paths: ['tmp'] })
  })

  test('recognizes what Blast Radius adds: rm -f, prefixes, pushd/popd, subshells and migrations', () => {
    expect(classify('rm -f app.log')).toEqual({ kind: 'rm', cwd: undefined, paths: ['app.log'] })
    expect(classify('sudo -u web \\rm -r /srv/old')).toEqual({ kind: 'rm', cwd: undefined, paths: ['/srv/old'] })
    expect(classify('FOO=1 nohup git reset --hard')).toEqual({ kind: 'reset-hard', cwd: undefined })
    expect(classify('pushd app && popd && git clean -f')).toEqual({ kind: 'clean', cwd: undefined, flags: [] })
    expect(classify('pushd app && git clean -f')).toEqual({ kind: 'clean', cwd: 'app', flags: [] })
    expect(classify('(cd sub && make) && rm -r tmp')).toEqual({ kind: 'rm', cwd: undefined, paths: ['tmp'] })
    expect(classify('bin/rails db:migrate')).toEqual({ kind: 'migrate', cwd: undefined, tool: 'rails' })
    expect(classify('cd api && python3 manage.py migrate')).toEqual({ kind: 'migrate', cwd: 'api', tool: 'django' })
    expect(classify('npx prisma migrate deploy')).toEqual({ kind: 'migrate', cwd: undefined, tool: 'prisma' })
    expect(classify('alembic upgrade head')).toEqual({ kind: 'migrate', cwd: undefined, tool: 'alembic' })
    expect(classify('knex migrate')).toEqual({ kind: 'migrate', cwd: undefined, tool: 'unknown' })
    expect(classify('bin/rails db:migrate:status')).toBe(undefined)
    expect(classify('grep -r migrate .')).toBe(undefined)
  })

  test('catches clustered and long flags and git global options (review of PR 22)', () => {
    expect(classify('git push -fu origin main')).toEqual({ kind: 'force-push', cwd: undefined })
    expect(classify('git push -uf origin main')).toEqual({ kind: 'force-push', cwd: undefined })
    expect(classify('git clean --force -d')).toEqual({ kind: 'clean', cwd: undefined, flags: ['d'] })
    expect(classify('git -c core.pager=cat reset --hard')).toEqual({ kind: 'reset-hard', cwd: undefined })
    expect(classify('git --no-pager reset --hard')).toEqual({ kind: 'reset-hard', cwd: undefined })
    expect(classify('git -C app --no-pager clean -f')).toEqual({ kind: 'clean', cwd: 'app', flags: [] })
  })

  test('leaves read-only commands that mention a migration alone (review of PR 22)', () => {
    for (const command of [
      'grep -rn "db:migrate" config/',
      'rg "alembic upgrade" docs',
      'echo "run bin/rails db:migrate next"',
      'gh pr list --search migrate',
      'python manage.py migrate --plan',
      'npx prisma migrate status',
      'npx prisma migrate diff --from-empty',
      'git clean -nf',
      'git clean -f --dry-run',
      'git push -u origin main',
    ]) {
      expect(classify(command)).toBe(undefined)
    }
    expect(migrationSummary('django', '[X] 0001_initial\n[ ] 0002_add\n[ ] 0003_drop\n')).toEqual(['2 pending migration(s)', '  0002_add', '  0003_drop'])
    expect(migrationSummary('rails', '   up     1 Init\n')).toEqual(['nothing pending'])
  })

  test('leaves safe commands alone', () => {
    for (const command of ['git status', 'git reset HEAD file', 'git clean -n', 'git push origin main', 'rm file.txt', 'git checkout main', 'ls -rf']) {
      expect(classify(command)).toBe(undefined)
    }
  })

  test('summarizes git output', () => {
    expect(diffSummary('')).toEqual(['nothing to discard'])
    expect(diffSummary(' a.rb | 2 +-\n b.rb | 1 +\n 2 files changed, 2 insertions(+), 1 deletion(-)\n')).toEqual([
      '2 files changed, 2 insertions(+), 1 deletion(-)',
      '  a.rb | 2 +-',
      '  b.rb | 1 +',
    ])
    expect(cleanSummary('Would remove tmp/\nWould remove x.log\n')).toEqual(['2 untracked path(s)', '  tmp/', '  x.log'])
    expect(pushSummary('origin/main', '')).toEqual(['drops no commits from origin/main (as of the last fetch)'])
    const many = Array.from({ length: 7 }, (_, i) => `abc${i} commit ${i}`).join('\n')
    expect(pushSummary('origin/main', many)).toHaveLength(7)
  })
})

describe('limits', () => {
  test('keeps the session and weekly windows only', () => {
    const limits = pickLimits([
      { kind: 'five_hour', percentUsed: 42, resetsAt: '2026-10-02T14:00:00Z' },
      { kind: 'seven_day', percentUsed: 12.5 },
      { kind: 'spend_limit', percentUsed: 3 },
    ])
    expect(limits.map(limit => limit.kind)).toEqual(['five_hour', 'seven_day'])
  })

  test('keeps the last reading of each window until it resets', () => {
    const now = Date.parse('2026-10-02T12:00:00Z')
    const session = { kind: 'five_hour', percentUsed: 44, resetsAt: '2026-10-02T15:00:00Z' }
    const week = { kind: 'seven_day', percentUsed: 12, resetsAt: '2026-10-08T00:00:00Z' }
    // A response without rate-limit headers reports nothing: keep both.
    expect(mergeLimits([session, week], [], now)).toEqual([session, week])
    // A new reading replaces the old one, the other window is kept.
    expect(mergeLimits([session, week], [{ ...session, percentUsed: 50 }], now)).toEqual([{ ...session, percentUsed: 50 }, week])
    // A window past its reset is dropped rather than shown stale.
    expect(mergeLimits([{ ...session, resetsAt: '2026-10-02T11:00:00Z' }, week], [], now)).toEqual([week])
    // A reading with no reset time can't be aged: shown while reported, never carried.
    expect(mergeLimits([{ kind: 'seven_day', percentUsed: 9 }], [], now)).toEqual([])
    expect(mergeLimits([{ ...week, resetsAt: 'soon' }], [], now)).toEqual([])
    // Order is always session, then week.
    expect(mergeLimits([], [week, session], now)).toEqual([session, week])
  })

  test('reads stored limits defensively', () => {
    expect(parseStoredLimits([{ kind: 'five_hour', percentUsed: 44, resetsAt: '2026-10-02T15:00:00Z' }])).toEqual([
      { kind: 'five_hour', percentUsed: 44, resetsAt: '2026-10-02T15:00:00Z' },
    ])
    expect(parseStoredLimits([{ kind: 'seven_day', percentUsed: 3, resetsAt: 7 }])).toEqual([{ kind: 'seven_day', percentUsed: 3, resetsAt: undefined }])
    expect(parseStoredLimits([{ kind: 'spend_limit', percentUsed: 1 }, { kind: 'five_hour' }, null, 'x'])).toEqual([])
    expect(parseStoredLimits(undefined)).toEqual([])
    expect(parseStoredLimits({ kind: 'five_hour', percentUsed: 1 })).toEqual([])
  })

  test('reads the context window, computing the percent when the engine leaves it out', () => {
    expect(pickContext({ tokens: 110_000, window: 1_000_000, percent: 11 })).toEqual({ tokens: 110_000, window: 1_000_000, percent: 11 })
    expect(pickContext({ tokens: 50_000, window: 200_000 })).toEqual({ tokens: 50_000, window: 200_000, percent: 25 })
    expect(pickContext({ window: 200_000 })).toBe(null)
    expect(shortTokens(110_000)).toBe('110k')
    expect(shortTokens(1_000_000)).toBe('1M')
    expect(shortTokens(8_640)).toBe('8.6k')
  })

  test('formats bars and countdowns', () => {
    expect(meterBarText(42, 10)).toBe('████░░░░░░')
    expect(meterBarText(130, 6)).toBe('██████')
    expect(meterBarText(-5, 6)).toBe('░░░░░░')
    expect(limitHex(44)).toBe('#3fb950')
    expect(limitHex(95)).toBe('#f85149')
    const now = Date.parse('2026-10-02T12:00:00Z')
    expect(untilReset('2026-10-02T14:10:00Z', now)).toBe('2h 10m')
    expect(untilReset('2026-10-05T16:00:00Z', now)).toBe('3d 4h')
    expect(untilReset('2026-10-02T12:00:30Z', now)).toBe('1m')
    expect(untilReset('2026-10-02T11:00:00Z', now)).toBe('now')
    expect(untilReset(undefined, now)).toBe(undefined)
  })
})

describe('meter row', () => {
  const session = { title: 'Session', percent: 42, color: '#3fb950', detail: '↻ 2h 10m' }
  const context = { title: 'Context', percent: 11, color: '#8f8cf4', detail: '110k/1M' }
  const weekly = { title: 'Weekly', percent: 91, color: '#f85149' }

  test('draws every meter side by side: the percent in the pill, the detail after the bar', () => {
    const svg = meterLineSvg([context, session, weekly], 900)
    expect(svg).toMatch(/^<svg [^>]*width="900" height="22"/)
    expect(svg.indexOf('>Context</text>')).toBeLessThan(svg.indexOf('>Session</text>'))
    expect(svg.indexOf('>Session</text>')).toBeLessThan(svg.indexOf('>Weekly</text>'))
    // The pill (white text on the meter color) carries the percent; the grey text after the bar the detail.
    expect(svg).toMatch(/fill="#ffffff">42%<\/text>/)
    expect(svg).toMatch(/<text class="m"[^>]*>↻ 2h 10m<\/text>/)
    expect(svg).not.toMatch(/fill="#ffffff">↻/)
    expect(svg).toContain('<g fill="#3fb950"><rect class="t')
    expect(svg).toContain('prefers-reduced-motion')
    // Each meter clips its own fill, so clip ids never collide.
    expect(svg.match(/clipPath id="c\d"/g)).toEqual(['clipPath id="c0"', 'clipPath id="c1"', 'clipPath id="c2"'])
  })

  test('clamps the percent, escapes text, and cuts a detail too long for its slot', () => {
    const svg = meterLineSvg([{ title: 'A<b>&', percent: 140, color: '#f85149', detail: '<x>' }], 400)
    expect(svg).toContain('>100%</text>')
    expect(svg).toContain('>A&lt;b&gt;&amp;</text>')
    expect(svg).toContain('>&lt;x&gt;</text>')
    expect(meterLineSvg([{ ...session, percent: Number.NaN }], 400)).toContain('>0%</text>')
    expect(meterLineSvg([{ ...session, detail: 'resets in a very long while' }], 600)).toMatch(/>resets[^<]*…<\/text>/)
    // No detail, no text after the bar.
    expect(meterLineSvg([weekly], 600)).not.toContain('<text class="m"')
  })

  test('centers the pill on the fill head, and keeps it inside the track at the ends', () => {
    const pillOf = (percent: number) => {
      const svg = meterLineSvg([{ ...session, percent }], 800)
      const track = Number(svg.match(/<rect class="k" width="(\d+)"/)?.[1])
      const [, x, w] = svg.match(/<rect x="(\d+)" width="(\d+)" height="16" rx="8" fill="#3fb950"\/>/) ?? []
      return { track, x: Number(x), w: Number(w) }
    }
    const mid = pillOf(51)
    expect(Math.abs(mid.x + mid.w / 2 - mid.track * 0.51)).toBeLessThanOrEqual(1)
    const low = pillOf(1)
    expect(low.x).toBe(0)
    const high = pillOf(99)
    expect(high.x + high.w).toBe(high.track)
  })

  test('ends with the crab, which walks while Claude works', () => {
    expect(meterLineSvg([session], 600)).toContain('#D97757')
    expect(meterLineSvg([session], 600, true)).toContain('class="run"')
    expect(meterLineSvg([session], 600, false)).not.toContain('class="run"')
  })
})
