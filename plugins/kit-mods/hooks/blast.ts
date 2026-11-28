// Blast radius: recognize destructive commands and format what they would
// destroy. Measuring and holding the call happen in register.tsx.
// Parts ported from Anthropic's Blast Radius sample mod
// (anthropics/claude-code-playground, claude-code/mods/blast-radius):
// pushd/popd and ( … ) scoping, rm -f, sudo/env prefixes, and migrations.
// Copyright 2026 Anthropic PBC, SPDX-License-Identifier: Apache-2.0.

export type Risk =
  | { kind: 'reset-hard'; cwd: string | undefined }
  | { kind: 'discard'; cwd: string | undefined }
  | { kind: 'clean'; cwd: string | undefined; flags: string[] }
  | { kind: 'force-push'; cwd: string | undefined }
  | { kind: 'rm'; cwd: string | undefined; paths: string[] }
  | { kind: 'migrate'; cwd: string | undefined; tool: MigrationTool }

export type MigrationTool = 'django' | 'alembic' | 'rails' | 'prisma' | 'unknown'

const MAX_LISTED = 5

// shortcut: splits on && || ; | and newlines without a real shell parser, so
// quoting, subshells and variables aren't understood. A command that hides its
// target that way shows "couldn't measure" or nothing; guard-commands still asks.
export function classify(command: string): Risk | undefined {
  let cwd: string | undefined
  const scopes: (string | undefined)[] = [] // cwd to restore when a ( subshell ) closes
  const pushed: (string | undefined)[] = [] // pushd stack, for popd
  for (const raw of command.split(/&&|\|\||[;|\n]/)) {
    const opens = raw.match(/^\s*\(+/)?.[0].trim().length ?? 0
    // Trailing redirects and & don't hide a closing ): `(cd sub && make) > log`.
    const closes = raw.replace(/(?:\s*(?:\d*>>?|&>>?|<)\s*\S+|\s*&)+\s*$/, '').match(/\)+\s*$/)?.[0].trim().length ?? 0
    for (let k = 0; k < opens; k += 1) scopes.push(cwd)
    const words = stripPrefixes(raw.trim().replace(/^[({]+\s*/, '').replace(/\s*[)}]+$/, '').split(/\s+/).filter(Boolean))
    if ((words[0] === 'cd' || words[0] === 'pushd') && words[1] !== undefined) {
      if (words[0] === 'pushd') pushed.push(cwd)
      cwd = joinPath(cwd, unquote(words[1]))
    } else if (words[0] === 'popd') {
      cwd = pushed.pop()
    } else {
      const risk = classifyWords(words, cwd)
      if (risk) return risk
    }
    for (let k = 0; k < closes && scopes.length > 0; k += 1) cwd = scopes.pop()
  }
  return undefined
}

// Words before the real command that don't change what it does: VAR=x, sudo and its options, env, nohup…
const PREFIXES = new Set(['command', 'exec', 'env', 'nohup', 'time', 'then', 'do', 'else', '!', 'sudo'])
const SUDO_VALUE_OPTIONS = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U'])

function stripPrefixes(words: string[]): string[] {
  let i = 0
  let isSudo = false
  while (i < words.length) {
    const word = words[i] ?? ''
    if (word === 'sudo') isSudo = true
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || PREFIXES.has(word)) i += 1
    else if (isSudo && word.startsWith('-')) i += SUDO_VALUE_OPTIONS.has(word) ? 2 : 1
    else break
  }
  // `\rm` skips aliases; it's still rm.
  return words.slice(i).map((word, j) => (j === 0 ? word.replace(/^\\/, '') : word))
}

// Commands that only read, so a bare word "migrate" in them isn't a migration.
const READ_ONLY = new Set(['ls', 'cat', 'echo', 'printf', 'grep', 'rg', 'find', 'less', 'head', 'tail', 'cd', 'git', 'gh', 'sed', 'awk'])

function classifyMigration(words: string[], cwd: string | undefined): Risk | undefined {
  // A command that only reads ("grep db:migrate", "echo … migrate") is never a migration.
  if (words[0] === undefined || READ_ONLY.has(words[0])) return undefined
  const joined = words.join(' ')
  if (/\balembic\s+upgrade\b/.test(joined)) return { kind: 'migrate', cwd, tool: 'alembic' }
  if (/\bdb:migrate(?!:status\b)/.test(joined)) return { kind: 'migrate', cwd, tool: 'rails' }
  // `prisma migrate status|diff` and `manage.py migrate --plan` only report.
  if (/\bprisma\s+migrate\b/.test(joined) && !/\bprisma\s+migrate\s+(status|diff)\b/.test(joined)) return { kind: 'migrate', cwd, tool: 'prisma' }
  if (/\bmanage\.py\s+migrate\b/.test(joined) && !words.includes('--plan')) return { kind: 'migrate', cwd, tool: 'django' }
  if (/\b(prisma|manage\.py)\s+migrate\b/.test(joined)) return undefined
  if (words.slice(1).includes('migrate')) return { kind: 'migrate', cwd, tool: 'unknown' }
  return undefined
}

// Git's global options that take a value: `-C` moves where it runs, the rest are skipped.
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'])

function classifyWords(words: string[], cwd: string | undefined): Risk | undefined {
  if (words[0] === 'git') {
    let rest = words.slice(1)
    while (rest[0]?.startsWith('-')) {
      const option = rest[0]
      if (GIT_VALUE_OPTIONS.has(option) && rest[1] !== undefined) {
        if (option === '-C') cwd = joinPath(cwd, unquote(rest[1]))
        rest = rest.slice(2)
      } else rest = rest.slice(1)
    }
    const [sub, ...args] = rest
    if (sub === 'reset' && args.includes('--hard')) return { kind: 'reset-hard', cwd }
    if ((sub === 'checkout' || sub === 'restore') && args.filter(a => a !== '--').join(' ') === '.') return { kind: 'discard', cwd }
    if (sub === 'clean') {
      const short = args.filter(a => /^-\w+$/.test(a)).join('')
      const isDryRun = short.includes('n') || args.includes('--dry-run')
      if ((short.includes('f') || args.includes('--force')) && !isDryRun) {
        return { kind: 'clean', cwd, flags: ['d', 'x', 'X'].filter(f => short.includes(f)) }
      }
    }
    // -f, or -f inside a cluster (-fu, -uf), --force*, or a +ref.
    if (sub === 'push' && args.some(a => /^-[^-]*f/.test(a) || a.startsWith('--force') || a.startsWith('+'))) return { kind: 'force-push', cwd }
    return undefined
  }
  if ((words[0] === 'rm' || words[0]?.endsWith('/rm')) && words.slice(1).some(a => /^-[^-]*[rRf]/.test(a) || a === '--recursive' || a === '--force')) {
    return { kind: 'rm', cwd, paths: words.slice(1).filter(a => !a.startsWith('-')).map(unquote) }
  }
  return classifyMigration(words, cwd)
}

type Lister = { argv: string[]; pending: (line: string) => boolean; strip: (line: string) => string }

// How each tool lists its pending migrations: argv, which lines are pending, and the text to show.
export const MIGRATION_LISTERS: Record<Exclude<MigrationTool, 'unknown'>, Lister> = {
  django: { argv: ['python3', 'manage.py', 'showmigrations', '--plan'], pending: l => l.startsWith('[ ]'), strip: l => l.slice(4) },
  alembic: { argv: ['alembic', 'history', '-r', 'current:head'], pending: l => l.includes('->'), strip: l => l },
  rails: { argv: ['bin/rails', 'db:migrate:status'], pending: l => /^\s*down\b/.test(l), strip: l => l.trim() },
  prisma: { argv: ['npx', '--no-install', 'prisma', 'migrate', 'status'], pending: l => /^\s{2}\S/.test(l), strip: l => l.trim() },
}

// A migration tool's status output → how many are pending, then the first ones.
export function migrationSummary(tool: Exclude<MigrationTool, 'unknown'>, out: string): string[] {
  const lister = MIGRATION_LISTERS[tool]
  const pending = out.split('\n').filter(lister.pending).map(lister.strip)
  return pending.length === 0 ? ['nothing pending'] : [`${pending.length} pending migration(s)`, ...listed(pending)]
}

const unquote = (word: string): string => word.replace(/^(['"])(.*)\1$/, '$2')

const isAbsolute = (path: string): boolean => /^([\\/]|[A-Za-z]:)/.test(path) || path.startsWith('~')

export function joinPath(base: string | undefined, path: string): string {
  if (base === undefined || isAbsolute(path)) return path
  return `${base.replace(/[\\/]+$/, '')}/${path}`
}

// A path the band can't measure without a shell: globs, variables, ~.
export const isUnmeasurable = (path: string): boolean => /[*?$`{]|^~/.test(path)

export function describeRisk(risk: Risk): string {
  switch (risk.kind) {
    case 'reset-hard':
      return 'git reset --hard discards every uncommitted change'
    case 'discard':
      return 'discards every unstaged change'
    case 'clean':
      return 'git clean deletes untracked files'
    case 'force-push':
      return 'force push replaces the remote branch'
    case 'rm':
      return 'rm deletes'
    case 'migrate':
      return 'runs database migrations'
    default: {
      const unreachable: never = risk
      return unreachable
    }
  }
}

// `git diff --stat` output → the summary line, then the first files.
export function diffSummary(out: string): string[] {
  if (!out.trim()) return ['nothing to discard']
  const lines = out.trimEnd().split('\n')
  const summary = lines.pop()?.trim() ?? ''
  return [summary, ...listed(lines.map(line => line.trim()))]
}

// `git clean -n` output → how many paths, then the first ones.
export function cleanSummary(out: string): string[] {
  const paths = out.trim() ? out.trim().split('\n').map(line => line.replace(/^Would remove /, '')) : []
  return paths.length === 0 ? ['nothing to delete'] : [`${paths.length} untracked path(s)`, ...listed(paths)]
}

// `git log --oneline HEAD..@{u}` output → the remote commits a force push drops.
export function pushSummary(upstream: string, out: string): string[] {
  const commits = out.trim() ? out.trim().split('\n') : []
  if (commits.length === 0) return [`drops no commits from ${upstream} (as of the last fetch)`]
  return [`drops ${commits.length} commit(s) from ${upstream} (as of the last fetch)`, ...listed(commits)]
}

export function listed(items: readonly string[]): string[] {
  const shown = items.slice(0, MAX_LISTED).map(item => `  ${item}`)
  return items.length > MAX_LISTED ? [...shown, `  … and ${items.length - MAX_LISTED} more`] : shown
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}
