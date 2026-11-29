// The usage meters side by side in one band row, drawn in Savvy Progress' style:
// for each a dot, the title, a rounded track with a dithered, twinkling pixel
// fill and the percent in a pill at the fill head, then the detail; the pixel crab at the end.
// Adapted from savvy-progress by johnnyvizz (MIT), plugins/savvy-progress/hooks/register.tsx
// (`rowSvg`, `crab`), vendored in this repo at plugins/savvy-progress.

export const ROW_H = 22
const BAR_H = 16
const CELL = 3
const CRAB_W = 26
// The crab's drawing grid is 30 units wide.
const CRAB_BOX = 30
const CRAB_SCALE = 0.8
// Room after each bar for its detail ("110k/1M", "↻ 2h 10m").
const DETAIL_W = 66
// Space between two meters.
const GAP = 18
const FONT = "-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',sans-serif"
const CLAY = '#D97757'
const INK = '#1F1E1D'

export type MeterRow = {
  title: string
  percent: number
  color: string
  /** Text after the bar ("110k/1M", "↻ 2h 10m"); the percent itself rides in the pill. */
  detail?: string
}

const clamp = (percent: number): number => (Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0)

// Deterministic noise so the dither doesn't shimmer between redraws.
const noise = (x: number, y: number): number => {
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453
  return s - Math.floor(s)
}

export const xml = (s: string): string =>
  s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c)

// Rough advance of system UI text, in em; good enough to size a slot.
const charEm = (ch: string): number => (/[\s.,:;'|!il1()[\]/]/.test(ch) ? 0.3 : /[A-Zmw@%]/.test(ch) ? 0.72 : 0.56)

export const textWidth = (s: string, size: number): number => [...s].reduce((w, ch) => w + charEm(ch) * size, 0)

// Cuts `s` to fit `maxW` pixels, with an ellipsis when it had to cut.
export function fitText(s: string, size: number, maxW: number): string {
  if (textWidth(s, size) <= maxW) return s
  let out = ''
  for (const ch of s) {
    if (textWidth(`${out}${ch}…`, size) > maxW) break
    out += ch
  }
  return `${out}…`
}


// Plain Clawd crab (24×18 on a 30×28 grid); its legs step while Claude works.
function crab(x: number, isWalking: boolean): string {
  const body: string[] = []
  const legsA: string[] = []
  const legsB: string[] = []
  const rect = (into: string[], cx: number, cy: number, w: number, h: number, c: string) =>
    into.push(`<rect x="${cx}" y="${cy}" width="${w}" height="${h}" fill="${c}"/>`)
  rect(body, 7, 10, 16, 12, CLAY)
  rect(body, 3, 14, 4, 4, CLAY)
  rect(body, 23, 14, 4, 4, CLAY)
  rect(body, 9, 12, 2, 2, INK)
  rect(body, 19, 12, 2, 2, INK)
  for (const lx of [7, 17]) rect(legsA, lx, 22, 2, 4, CLAY)
  for (const lx of [11, 21]) rect(legsB, lx, 22, 2, 4, CLAY)
  return (
    `<g transform="translate(${x},0) scale(${CRAB_SCALE})" shape-rendering="crispEdges">` +
    `<g class="${isWalking ? 'run' : ''}"><g class="bd">${body.join('')}</g><g class="la">${legsA.join('')}</g><g class="lb">${legsB.join('')}</g></g></g>`
  )
}

const STYLE = `<style>
.t{fill:#1f1f1f}.m{fill:#8a8a8a}.k{fill:#e4e4e2}
@media (prefers-color-scheme: dark){.t{fill:#ececec}.m{fill:#9a9a9a}.k{fill:#2c2c2c}}
.t0,.t1,.t2,.t3{animation:tw 2.2s ease-in-out infinite}
.t1{animation-duration:2.8s;animation-delay:-.7s}.t2{animation-duration:1.9s;animation-delay:-1.3s}.t3{animation-duration:3.3s;animation-delay:-.4s}
@keyframes tw{0%,100%{opacity:1}50%{opacity:.3}}
.run .la{animation:st .5s steps(1) infinite}.run .lb{animation:st .5s steps(1) infinite -.25s}
.run .bd{animation:bob .5s steps(1) infinite -.125s}.run g{transform-box:fill-box}
@keyframes st{50%{transform:translateY(-1px)}}@keyframes bob{50%{transform:translateY(1px)}}
@media (prefers-reduced-motion: reduce){.t0,.t1,.t2,.t3,.run g{animation:none!important}}
</style>`

// One meter inside the row, starting at x and `w` px wide: dot, title, bar
// with the percent in the pill at the fill head, then the detail.
function segment(row: MeterRow, x: number, w: number, index: number): string {
  const percent = clamp(row.percent)
  const titleW = textWidth(row.title, 12.5)
  const barX = Math.round(14 + titleW + 8)
  const barW = Math.max(40, w - barX - DETAIL_W)
  const fillW = Math.round((barW * percent) / 100)
  const y0 = (ROW_H - BAR_H) / 2
  const clipId = `c${index}`

  // Dithered fill: sparse at the start, dense toward the head.
  const dots: string[] = []
  const cols = Math.floor(fillW / CELL)
  const rows = Math.floor(BAR_H / CELL)
  for (let c = 0; c < cols; c++) {
    const density = 0.35 + 0.6 * Math.pow(c / Math.max(1, cols), 1.2)
    for (let r = 0; r < rows; r++) {
      if (noise(c + index * 97, r) < density) dots.push(`<rect class="t${Math.floor(noise(r, c) * 4)}" x="${c * CELL + 1}" y="${r * CELL + 1}" width="2" height="2"/>`)
    }
  }

  // The percent rides in the pill centered on the fill head, so the eye reads
  // the pill's middle as the value; it only shifts at the ends to stay in the track.
  const label = `${Math.round(percent)}%`
  const pillW = Math.min(barW, Math.round(14 + textWidth(label, 10.5) * 1.05))
  const pillX = Math.max(0, Math.min(barW - pillW, Math.round(fillW - pillW / 2)))
  const pill =
    `<rect x="${pillX}" width="${pillW}" height="${BAR_H}" rx="${BAR_H / 2}" fill="${row.color}"/>` +
    `<text x="${pillX + pillW / 2}" y="${BAR_H / 2 + 3.8}" text-anchor="middle" font-family="${FONT}" font-size="10.5" font-weight="600" font-variant-numeric="tabular-nums" fill="#ffffff">${label}</text>`
  const detail =
    row.detail === undefined || row.detail === ''
      ? ''
      : `<text class="m" x="${barX + barW + 8}" y="${ROW_H / 2 + 4.3}" font-family="${FONT}" font-size="12" font-variant-numeric="tabular-nums">${xml(fitText(row.detail, 12, DETAIL_W - 8))}</text>`

  return `<g transform="translate(${x},0)">
<defs><clipPath id="${clipId}"><rect width="${barW}" height="${BAR_H}" rx="${BAR_H / 2}"/></clipPath></defs>
<circle cx="4" cy="${ROW_H / 2}" r="3.5" fill="${row.color}"/>
<text class="t" x="14" y="${ROW_H / 2 + 4.3}" font-family="${FONT}" font-size="12.5" font-weight="500">${xml(row.title)}</text>
<g transform="translate(${barX},${y0})">
<rect class="k" width="${barW}" height="${BAR_H}" rx="${BAR_H / 2}"/>
<g clip-path="url(#${clipId})"><g fill="${row.color}">${dots.join('')}</g></g>
${pill}
</g>
${detail}
</g>`
}

/**
 * Every meter side by side in one SVG `width` px wide and ROW_H tall, the
 * width shared evenly, with the crab at the end (walking while Claude works).
 */
export function meterLineSvg(meters: readonly MeterRow[], width: number, isWorking = false): string {
  const usable = width - CRAB_W - 4
  const each = meters.length === 0 ? 0 : usable / meters.length
  const segments = meters.map((meter, i) => segment(meter, Math.round(i * each), Math.round(each - GAP), i)).join('\n')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${ROW_H}" viewBox="0 0 ${width} ${ROW_H}">
${STYLE}
${segments}
${crab(width - CRAB_BOX * CRAB_SCALE, isWorking)}
</svg>`
}

/** Terminal bar in the same spirit: `█` filled, `░` empty. */
export function meterBarText(percent: number, cells: number): string {
  const filled = Math.round((clamp(percent) / 100) * cells)
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, cells - filled))
}
