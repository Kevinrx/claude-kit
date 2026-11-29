// Replay Theater: the file edits of the last turn as steps, one diff each.
// Pure logic; recording and the pane live in register.tsx.
// Ported from Anthropic's Replay Theater sample mod
// (anthropics/claude-code-playground, claude-code/mods/replay-theater).
// Copyright 2026 Anthropic PBC, SPDX-License-Identifier: Apache-2.0.

export const MAX_DIFF_LINES = 12
const MAX_LCS_LINES = 400

/** `+` added, `-` removed, ` ` context, `~` skipped context. */
export type DiffLine = { op: '+' | '-' | ' ' | '~'; text: string }
export type ReplayStep = { tool: 'Edit' | 'Write'; file: string; note: string; diff: DiffLine[] }

export function relPath(cwd: string, path: string): string {
  const norm = (p: string) => p.replace(/\\/g, '/')
  const base = norm(cwd).replace(/\/+$/, '')
  const full = norm(path)
  if (base && full.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return full.slice(base.length + 1)
  return full
}

function splitLines(text: string | undefined): string[] {
  if (!text) return []
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

// A line diff: an LCS diff for small inputs, so unchanged lines show as
// context; large ones fall back to all removed, then all added.
export function diffLines(oldText: string | undefined, newText: string | undefined): DiffLine[] {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  if (a.length > MAX_LCS_LINES || b.length > MAX_LCS_LINES) {
    return [...a.map(text => ({ op: '-' as const, text })), ...b.map(text => ({ op: '+' as const, text }))]
  }
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  const at = (i: number, j: number) => dp[i]?.[j] ?? 0
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const row = dp[i]
      if (row) row[j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: ' ', text: a[i] ?? '' })
      i++
      j++
    } else if (at(i + 1, j) >= at(i, j + 1)) out.push({ op: '-', text: a[i++] ?? '' })
    else out.push({ op: '+', text: b[j++] ?? '' })
  }
  while (i < n) out.push({ op: '-', text: a[i++] ?? '' })
  while (j < m) out.push({ op: '+', text: b[j++] ?? '' })
  return trimContext(out)
}

// One line of context around each change, so a long file's Write shows the changes, not the file.
function trimContext(lines: DiffLine[]): DiffLine[] {
  const isChange = (k: number) => {
    const op = lines[k]?.op
    return op !== undefined && op !== ' '
  }
  if (!lines.some((_, k) => isChange(k))) return lines.slice(0, MAX_DIFF_LINES)
  const out: DiffLine[] = []
  let skipped = false
  lines.forEach((line, k) => {
    if (isChange(k) || isChange(k - 1) || isChange(k + 1)) {
      if (skipped && out.length > 0) out.push({ op: '~', text: '⋯' })
      out.push(line)
      skipped = false
    } else skipped = true
  })
  return out
}

export function countChanges(diff: readonly DiffLine[]): { add: number; del: number } {
  return {
    add: diff.filter(line => line.op === '+').length,
    del: diff.filter(line => line.op === '-').length,
  }
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** What the band's replay row says about the last turn: "26 edits in 9 files" and the line totals. */
export function replaySummary(steps: readonly ReplayStep[]): { text: string; add: number; del: number } {
  const files = new Set(steps.map(step => step.file.toLowerCase())).size
  const totals = steps.reduce(
    (sum, step) => {
      const { add, del } = countChanges(step.diff)
      return { add: sum.add + add, del: sum.del + del }
    },
    { add: 0, del: 0 },
  )
  return { text: `${plural(steps.length, 'edit')} in ${plural(files, 'file')}`, ...totals }
}

export const clampIndex = (index: number, total: number): number => Math.max(0, Math.min(index, total - 1))
