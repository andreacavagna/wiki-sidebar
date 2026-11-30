import { atom, read, update } from 'claude-code'
import type { Register, ThemeSetArgs } from 'claude-code'

import type { MeetingItem, MeetingLog, MeetingMark, MeetingsSnapshot, Snapshot, TodoItem, TodoKind } from '../types'
import { makeColors } from './make-colors.js'
import { dayIn, fetchMeetings, isLive, isPast, prepDayPrompt, prepPrompt } from './meetings'

// "Ember quest": warm charcoal by night, warm paper by day, coral accent (matches the quest board tiles).
const { theme: emberColors, problems: lookProblems } = makeColors({
  label: 'Ember quest',
  roles: { accent: '#d97757', danger: '#c9483b', success: '#5f9a4a', warning: '#d39a2c', pro: '#9a6fc4' },
  light: {
    gray: {
      anchors: {
        'surface-0': '#efe7dc',
        'surface-1': '#f5efe6',
        'surface-2': '#fbf7f1',
        'text-primary': '#2b2420',
        'text-secondary': '#57493f',
        'text-muted': '#6e6157',
      },
    },
  },
  dark: {
    gray: {
      anchors: {
        'surface-0': '#161412',
        'surface-1': '#1c1a18',
        'surface-2': '#23201d',
        'surface-3': '#2a2623',
        'text-primary': '#f2efe9',
        'text-secondary': '#cdc6bc',
        'text-muted': '#a39b90',
      },
    },
  },
})
const LOOK: ThemeSetArgs = { colors: emberColors }

const PANE = 'wiki-sidebar'
const OPEN_ASK = /\b(open|show|reopen|apri|mostra|riapri)\b[^.?!\n]{0,40}\b(wiki[\s-]*)?side\s*bar\b/i
const TITLE = 'To-do quests'
// The local Obsidian vault is the source of truth; Obsidian Git keeps it in sync with GitHub.
const VAULT = '/Users/andreacavagna/Documents/LLM-Wiki'
const ROOTS = [VAULT, '.', '/home/user/llm-wiki']
const TODO_FILE = 'todo.md'

const snapshot = atom({ plugin: 'wiki-sidebar', key: 'snapshot' } as const, null, { shape: 'snapshot-4' })
const busy = atom({ plugin: 'wiki-sidebar', key: 'busy' } as const, false)
const showDone = atom({ plugin: 'wiki-sidebar', key: 'showDone' } as const, false)
const meetings = atom({ plugin: 'wiki-sidebar', key: 'meetings' } as const, null, { shape: 'meetings-1' })
const meetingsBusy = atom({ plugin: 'wiki-sidebar', key: 'meetingsBusy' } as const, false)
// To-dos open by default, meetings folded: both toggle from their section header.
const todosOpen = atom({ plugin: 'wiki-sidebar', key: 'todosOpen' } as const, true)
const meetingsOpen = atom({ plugin: 'wiki-sidebar', key: 'meetingsOpen' } as const, false)
const showPastMeetings = atom({ plugin: 'wiki-sidebar', key: 'showPastMeetings' } as const, false)
const showMeetingsHandled = atom({ plugin: 'wiki-sidebar', key: 'showMeetingsHandled' } as const, false)
// Meetings marked done or skipped: the session's copy of what $.store keeps across sessions.
const meetingLog = atom({ plugin: 'wiki-sidebar', key: 'meetingLog' } as const, {} as MeetingLog, { shape: 'meeting-log-1' })
const LOG_KEY = 'meetingLog'
// The crew mate shown big on the game card: a level picked from the crew row, or null for the latest unlocked.
const crewPick = atom({ plugin: 'wiki-sidebar', key: 'crewPick' } as const, null as number | null)
const PICK_KEY = 'crewPick'
// Re-read the calendar at the end of a turn when the last read is older than this.
const MEETINGS_TTL_MS = 15 * 60 * 1000

// ---------- game rules ----------

const XP_PER_TODO = 10
const XP_PER_MEETING = 10
// XP from level n to n + 1: 20, 30, 40, then 50 for every level after (2 to 5 to-dos or meetings a level)
const stepXp = (n: number) => Math.min(50, 10 * (n + 1))
// Level n starts at: 0, 20, 50, 90, 140, 190, ...
const xpForLevel = (n: number) => {
  let total = 0
  for (let k = 1; k < n; k++) total += stepXp(k)
  return total
}
const levelOf = (xp: number) => {
  let level = 1
  while (xpForLevel(level + 1) <= xp) level++
  return level
}

const KIND: Record<TodoKind, { label: string; open: string; color: string }> = {
  slack: { label: 'SLACK', open: 'Open in Slack', color: '#C08BE0' },
  notion: { label: 'NOTION', open: 'Open in Notion', color: '#9DB4D8' },
  artifact: { label: 'ARTIFACT', open: 'Open artifact', color: '#D97757' },
  workday: { label: 'WORKDAY', open: 'Open in Workday', color: '#E8B04B' },
  jira: { label: 'JIRA', open: 'Open in Jira', color: '#6FA8F5' },
  meeting: { label: 'MEETING', open: 'Open meeting notes', color: '#7CC4A0' },
}

// ---------- helpers ----------

const hash = (s: string): string => {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

const isoDay = (d: Date) => d.toISOString().slice(0, 10)
const today = () => isoDay(new Date())

const join = (root: string, rel: string) => (root === '.' ? rel : `${root}/${rel}`)

function kindOf(url: string): TodoKind | null {
  if (/^https:\/\/[^/]*slack\.com\//.test(url) || url.startsWith('slack://')) return 'slack'
  if (/^https:\/\/([^/]*\.)?notion\.(so|com)\//.test(url) || url.startsWith('notion://')) return 'notion'
  if (/^https:\/\/claude\.ai\/(code\/)?artifact\//.test(url)) return 'artifact'
  if (/^https:\/\/([^/]*\.)?myworkday\.com\//.test(url)) return 'workday'
  if (/^https:\/\/[^/]*\.atlassian\.net\//.test(url)) return 'jira'
  // Meeting output: the Gemini notes email (or the Meet link) of the meeting where the action was agreed
  if (/^https:\/\/(mail|meet)\.google\.com\//.test(url)) return 'meeting'
  return null
}

const LINE = /^(\s*)- \[( |x|X|\/|-)\] \[([^\]]+)\]\((\S+?)\)(.*)$/

function parseLine(line: string): TodoItem | null {
  const m = LINE.exec(line)
  if (!m) return null
  const text = (m[3] ?? '').trim()
  const url = m[4] ?? ''
  const kind = kindOf(url)
  if (!kind) return null
  const rest = m[5] ?? ''
  const doneDate = /✅\s*(\d{4}-\d{2}-\d{2})/.exec(rest)?.[1] ?? ''
  const context = rest
    .replace(/✅\s*\d{4}-\d{2}-\d{2}/, '')
    .replace(/^\s*[·—–-]\s*/, '')
    .trim()
  return {
    id: hash(text + url),
    text,
    url,
    kind,
    context,
    isDone: m[2] === 'x' || m[2] === 'X',
    isStarted: m[2] === '/',
    isSkipped: m[2] === '-',
    doneDate,
  }
}

async function findRoot($: any): Promise<string> {
  for (const root of ROOTS) {
    if (await $.fs.exists(join(root, TODO_FILE))) return root
  }
  throw new Error(`${TODO_FILE} not found (looked in ${ROOTS.join(', ')})`)
}

/** Consecutive days with a to-do ticked, counting back from today (or yesterday); weekends never break it. */
function streakFrom(dates: Set<string>): number {
  const d = new Date()
  if (!dates.has(isoDay(d))) d.setDate(d.getDate() - 1)
  let n = 0
  for (let i = 0; i < 365; i++) {
    const isWeekend = d.getDay() === 0 || d.getDay() === 6
    if (dates.has(isoDay(d))) n++
    else if (!isWeekend) break
    d.setDate(d.getDate() - 1)
  }
  return n
}

// ---------- loading ----------

async function loadSnapshot($: any): Promise<Snapshot> {
  try {
    const root = await findRoot($)
    const text: string = await $.fs.read(join(root, TODO_FILE))
    const todos = text
      .split('\n')
      .map(parseLine)
      .filter((t): t is TodoItem => t !== null)
    return { root, todos, loadedAt: Date.now() }
  } catch (err: any) {
    return { root: '', todos: [], loadedAt: Date.now(), error: String(err?.message ?? err) }
  }
}

async function refresh($: any) {
  await update($, busy, () => true)
  try {
    const snap = await loadSnapshot($)
    await update($, snapshot, () => snap)
  } finally {
    await update($, busy, () => false)
  }
}

// ---------- actions ----------

/** Tick or untick in todo.md itself, so Obsidian and the daily routine see it. */
async function toggleDone($: any, id: string) {
  const root = await findRoot($)
  const path = join(root, TODO_FILE)
  const text: string = await $.fs.read(path)
  const lines = text.split('\n')
  let isNowDone = false
  const at = lines.findIndex(l => parseLine(l)?.id === id)
  if (at < 0) {
    void $.ui.toast('That to-do changed in todo.md; refreshed the list')
    await refresh($)
    return
  }
  const meetXp = meetingXp(await read($, meetingLog))
  const todoXp = (ls: string[]) => ls.map(parseLine).filter(t => t?.isDone).length * XP_PER_TODO
  const xpBefore = todoXp(lines) + meetXp
  const line = lines[at] ?? ''
  if (/^(\s*)- \[[ /]\]/.test(line)) {
    lines[at] = `${line.replace(/^(\s*)- \[[ /]\]/, '$1- [x]').trimEnd()} ✅ ${today()}`
    isNowDone = true
  } else {
    lines[at] = line.replace(/^(\s*)- \[[xX]\]/, '$1- [ ]').replace(/\s*✅\s*\d{4}-\d{2}-\d{2}/, '')
  }
  await $.fs.write(path, lines.join('\n'))
  await refresh($)
  if (isNowDone) celebrate($, xpBefore, todoXp(lines) + meetXp, 'Quest complete')
}

/** The toast after XP lands: a level-up (and its Clawd) wins over the plain XP note. */
function celebrate($: any, xpBefore: number, xpAfter: number, what: string) {
  const levelBefore = levelOf(xpBefore)
  const levelAfter = levelOf(xpAfter)
  if (levelAfter > levelBefore && levelAfter <= CLAWDS.length) {
    void $.ui.toast(`Level ${levelAfter}! New crew mate: ${clawdFor(levelAfter).name}`)
  } else if (levelAfter > levelBefore) {
    void $.ui.toast(`Level ${levelAfter}! The ${clawdFor(levelAfter).name} still rules the crew`)
  } else {
    void $.ui.toast(`${what}: +${xpAfter - xpBefore} XP`)
  }
}

/** Skip a to-do (`- [-]`, the Obsidian Tasks "cancelled" mark: no XP), or bring a skipped one back (`- [ ]`). */
async function setSkipped($: any, id: string, isSkipped: boolean) {
  const root = await findRoot($)
  const path = join(root, TODO_FILE)
  const text: string = await $.fs.read(path)
  const lines = text.split('\n')
  const at = lines.findIndex(l => parseLine(l)?.id === id)
  if (at < 0) {
    void $.ui.toast('That to-do changed in todo.md; refreshed the list')
    await refresh($)
    return
  }
  const line = lines[at] ?? ''
  const from = isSkipped ? /^(\s*)- \[[ /]\]/ : /^(\s*)- \[-\]/
  if (!from.test(line)) return refresh($)
  lines[at] = line.replace(from, isSkipped ? '$1- [-]' : '$1- [ ]')
  await $.fs.write(path, lines.join('\n'))
  await refresh($)
  if (isSkipped) void $.ui.toast(`Skipped: ${cut(parseLine(line)?.text ?? '', 40)}`)
}

/** Mark a to-do in progress (`- [/]`, the Obsidian Tasks convention) or back to not started (`- [ ]`). */
async function setStarted($: any, id: string, isStarted: boolean) {
  const root = await findRoot($)
  const path = join(root, TODO_FILE)
  const text: string = await $.fs.read(path)
  const lines = text.split('\n')
  const at = lines.findIndex(l => parseLine(l)?.id === id)
  if (at < 0) {
    void $.ui.toast('That to-do changed in todo.md; refreshed the list')
    await refresh($)
    return
  }
  const line = lines[at] ?? ''
  const from = isStarted ? /^(\s*)- \[ \]/ : /^(\s*)- \[\/\]/
  if (!from.test(line)) return refresh($)
  lines[at] = line.replace(from, isStarted ? '$1- [/]' : '$1- [ ]')
  await $.fs.write(path, lines.join('\n'))
  await refresh($)
}

async function openLink($: any, url: string) {
  const res = await $.process.run(['open', url], { timeoutMs: 10000 })
  if (res.exitCode !== 0) void $.ui.toast('Could not open the link')
}

async function openTodoFile($: any) {
  const root = await findRoot($).catch(() => VAULT)
  const abs = root.startsWith('/') ? `${root}/${TODO_FILE}` : `${VAULT}/${TODO_FILE}`
  await openLink($, `obsidian://open?path=${encodeURIComponent(abs)}`)
}

const askClaude = ($: any, text: string) => void $.prompt.submit({ text, asUser: true })

/** The prompt a to-do's Start button sends: the item, its link and its source line, under the vault rules. */
function startPrompt(t: TodoItem): string {
  return [
    `Start working on: ${t.text} (${t.url})${t.context ? ` · ${t.context}` : ''}`,
    '',
    'This is an open item from todo.md. Follow the vault rules in CLAUDE.md: read the linked source first; drafts only for anything outward-facing (Slack, Notion, Jira, email), so show me the draft and wait for my OK before sending or posting. Do not tick the item in todo.md; I do that from the sidebar.',
  ].join('\n')
}

function startTodo($: any, t: TodoItem) {
  askClaude($, startPrompt(t))
  if (!t.isStarted) void setStarted($, t.id, true)
  void $.ui.toast(`${t.isStarted ? 'Continuing' : 'Started'}: ${cut(t.text, 40)}`)
}

// ---------- meetings ----------

/** Mark which meetings already have a prep note in the vault. */
async function withPrepStatus($: any, ms: MeetingItem[]): Promise<MeetingItem[]> {
  const root = await findRoot($).catch(() => VAULT)
  return Promise.all(ms.map(async m => ({ ...m, hasPrep: Boolean(await $.fs.exists(join(root, m.prepPath)).catch(() => false)) })))
}

/** Re-read today's calendar (or, with `onlyPrep`, just re-check which prep notes exist). */
async function refreshMeetings($: any, opts: { onlyPrep?: boolean } = {}) {
  const day = dayIn()
  const prev = await read($, meetings)
  if (opts.onlyPrep && prev && !prev.error && prev.day === day) {
    const next = await withPrepStatus($, prev.meetings)
    await update($, meetings, () => ({ ...prev, meetings: next }))
    return
  }
  await update($, meetingsBusy, () => true)
  try {
    const ms = await withPrepStatus($, await fetchMeetings($, day))
    await update($, meetings, () => ({ day, meetings: ms, loadedAt: Date.now() }))
  } catch (err: any) {
    const error = String(err?.message ?? err)
    // keep the last good list if there is one for today
    await update($, meetings, () => (prev && prev.day === day && !prev.error ? { ...prev, error } : { day, meetings: [], loadedAt: Date.now(), error }))
  } finally {
    await update($, meetingsBusy, () => false)
  }
}

function prepMeeting($: any, m: MeetingItem, day: string) {
  askClaude($, prepPrompt(m, day))
  void $.ui.toast(`Preparing: ${cut(m.title, 40)}`)
}

async function openPrep($: any, m: MeetingItem) {
  const root = await findRoot($).catch(() => VAULT)
  const abs = root.startsWith('/') ? `${root}/${m.prepPath}` : `${VAULT}/${m.prepPath}`
  await openLink($, `obsidian://open?path=${encodeURIComponent(abs)}`)
}

const meetingKey = (day: string, m: MeetingItem) => `${day}|${m.id}`
const meetingXp = (log: MeetingLog) => Object.values(log).filter(x => x.status === 'done').length * XP_PER_MEETING

/** Read the meeting log kept across sessions into the session's state. */
async function loadCrewPick($: any) {
  try {
    const stored = await $.store.get(PICK_KEY)
    if (typeof stored === 'number') await update($, crewPick, () => stored)
  } catch {
    // no store on this host: the latest crew mate shows
  }
}

/** Show this level's crew mate big on the card; picking the one already shown goes back to the latest. */
async function pickCrew($: any, level: number) {
  const next = await update($, crewPick, cur => (cur === level ? null : level))
  try {
    await $.store.set(PICK_KEY, next)
  } catch {
    // kept for this session only
  }
}

async function loadMeetingLog($: any) {
  try {
    const stored = (await $.store.get(LOG_KEY)) as MeetingLog | undefined
    if (stored && typeof stored === 'object') await update($, meetingLog, () => stored)
  } catch {
    // no store on this host: the log starts empty for the session
  }
}

/** Mark a meeting done (+XP) or skipped, or clear the mark (`status` null), in state and in $.store. */
async function markMeeting($: any, m: MeetingItem, day: string, status: MeetingMark['status'] | null) {
  const key = meetingKey(day, m)
  const before = await read($, meetingLog)
  const snap = await read($, snapshot)
  const todoXp = snap && !snap.error ? snap.todos.filter(t => t.isDone).length * XP_PER_TODO : 0
  const next = await update($, meetingLog, log => {
    const copy = { ...log }
    if (status) copy[key] = { status, day, title: m.title, at: Date.now() }
    else delete copy[key]
    return copy
  })
  await $.store.set(LOG_KEY, next)
  if (status === 'done' && before[key]?.status !== 'done') {
    celebrate($, todoXp + meetingXp(before), todoXp + meetingXp(next), 'Meeting done')
  } else if (status === 'skipped') {
    void $.ui.toast(`Skipped: ${cut(m.title, 40)}`)
  }
}

const ROLE: Record<MeetingItem['role'], { label: string; color: string }> = {
  host: { label: 'YOU HOST', color: '#D97757' },
  'one-on-one': { label: '1:1', color: '#C08BE0' },
  daily: { label: 'DAILY', color: '#9DB4D8' },
  broadcast: { label: 'LISTEN-IN', color: '#8F8A82' },
  meeting: { label: 'MEETING', color: '#E8B04B' },
}

// ---------- derived game state ----------

/** The game counts both to-dos (todo.md) and meetings marked done (the meeting log). */
function gameOf(snap: Snapshot | null, log: MeetingLog = {}) {
  const todos = snap && !snap.error ? snap.todos : []
  // in-progress first, then the rest in file order
  const open = todos.filter(t => !t.isDone && !t.isSkipped).sort((a, b) => Number(b.isStarted) - Number(a.isStarted))
  const closed = todos.filter(t => t.isDone)
  const skipped = todos.filter(t => t.isSkipped)
  const meetingsDone = Object.values(log).filter(x => x.status === 'done')
  const todoXp = closed.length * XP_PER_TODO
  const meetXp = meetingsDone.length * XP_PER_MEETING
  const xp = todoXp + meetXp
  const level = levelOf(xp)
  const floor = xpForLevel(level)
  const ceil = xpForLevel(level + 1)
  const title = clawdFor(level).name
  const doneToday = closed.filter(t => t.doneDate === today()).length + meetingsDone.filter(x => x.day === dayIn()).length
  const streak = streakFrom(new Set([...closed.map(t => t.doneDate), ...meetingsDone.map(x => x.day)].filter(Boolean)))
  const openBy = (k: TodoKind) => open.filter(t => t.kind === k).length
  const started = open.filter(t => t.isStarted).length
  return { xp, todoXp, meetXp, level, floor, ceil, title, open, closed, skipped, doneToday, streak, openBy, started }
}

// ---------- text fallback ----------

function meetingsReport(ms: MeetingsSnapshot | null): string {
  if (!ms) return 'MEETINGS TODAY · loading'
  if (ms.error && ms.meetings.length === 0) return `MEETINGS TODAY · ${ms.error}`
  const upcoming = ms.meetings.filter(m => !isPast(m))
  const lines = [`MEETINGS TODAY · ${upcoming.length} to go`]
  if (upcoming.length === 0) lines.push('  nothing left today')
  upcoming.forEach(m => lines.push(`  ${m.startLabel} ${m.title} · ${m.cta}${m.hasPrep ? ' · prep ready' : ''}`))
  return lines.join('\n')
}

function textReport(snap: Snapshot, log: MeetingLog): string {
  if (snap.error) return `To-do: ${snap.error}`
  const g = gameOf(snap, log)
  const lines: string[] = []
  lines.push(`TO-DO · Lv ${g.level} ${g.title} · ${g.xp} XP · 🔥 ${g.streak}-day streak · ${g.doneToday} done today · Clawd: ${clawdFor(g.level).name}`)
  lines.push('')
  if (g.open.length === 0) lines.push('☐ nothing pending')
  g.open.forEach(t => lines.push(`${t.isStarted ? '◐' : '☐'} [${KIND[t.kind].label}]${t.isStarted ? ' IN PROGRESS' : ''} ${t.text}${t.context ? ` (${t.context})` : ''}\n   ${t.url}`))
  return lines.join('\n')
}

// ---------- design ----------

// Claude Code mod look: warm dark tiles, coral accent, mono labels.
const C = {
  tile: '#1C1A18',
  tileLine: '#34302C',
  ink: '#F2EFE9',
  muted: '#8F8A82',
  coral: '#D97757',
  coralSoft: '#3A2A23',
  gold: '#E8B04B',
  green: '#7FB069',
}
const MONO = "ui-monospace, 'SF Mono', Menlo, monospace"
const SANS = "system-ui, -apple-system, 'Inter', sans-serif"
// SVG tiles are drawn at a narrow design width and scale to the sidebar
const W = 320

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const svgRoot = (h: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${h}" width="100%" preserveAspectRatio="xMidYMid meet">${body}</svg>`

/** The level card: level, XP, streak and today, the crew mate on deck animated beside it. The crew grid sits below it. */
function heroSvg(g: ReturnType<typeof gameOf>, meetingsLeft: number, current: Clawd) {
  const xpIn = g.xp - g.floor
  const xpSpan = g.ceil - g.floor
  const pct = Math.max(0, Math.min(1, xpSpan > 0 ? xpIn / xpSpan : 0))
  const H = 200
  const barW = W - 40
  // where the XP came from: to-dos and meetings
  const counts = [
    `<tspan fill="${C.coral}">TO-DOS</tspan> <tspan fill="${C.ink}" font-weight="700">${g.todoXp} XP</tspan>`,
    `<tspan fill="${ROLE['one-on-one'].color}">MEETINGS</tspan> <tspan fill="${C.ink}" font-weight="700">${g.meetXp} XP</tspan>`,
  ].join('   ')
  const big = 1.3
  const bigX = W - 20 - 14 * P * big
  const unlocked = Math.min(g.level, CLAWDS.length)
  const next = CLAWDS[g.level]
  return svgRoot(
    H,
    `<defs>
    <linearGradient id="bar" x1="0" x2="1"><stop offset="0" stop-color="${C.coral}"/><stop offset="1" stop-color="${C.gold}"/></linearGradient>
    <radialGradient id="glow" cx="0.85" cy="0.2" r="0.6"><stop offset="0" stop-color="${C.coral}" stop-opacity="0.22"/><stop offset="1" stop-color="${C.coral}" stop-opacity="0"/></radialGradient>
  </defs>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="14" fill="${C.tile}" stroke="${C.tileLine}"/>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="14" fill="url(#glow)"/>
  <text x="20" y="30" font-family="${MONO}" font-size="10" letter-spacing="2" fill="${C.coral}">◆ ${g.open.length} TO-DO · ${meetingsLeft} MEETINGS · ${g.doneToday} DONE TODAY</text>
  <text x="20" y="66" font-family="${SANS}" font-size="28" font-weight="700" fill="${C.ink}">Level ${g.level}</text>
  <text x="20" y="96" font-family="${SANS}" font-size="24" font-weight="700" fill="${C.coral}">${esc(g.title)}.</text>
  <g transform="translate(${bigX.toFixed(1)} 58) scale(${big})"><g>${current.motion}${clawdArt(current)}</g></g>
  <text x="${(bigX + 7 * P * big).toFixed(1)}" y="112" text-anchor="middle" font-family="${MONO}" font-size="8" letter-spacing="1" fill="${C.muted}">${current.name === g.title ? '' : esc(current.name.toUpperCase())}</text>
  <text x="20" y="122" font-family="${MONO}" font-size="9" letter-spacing="1">${counts}</text>
  <rect x="20" y="134" width="${barW}" height="7" rx="3.5" fill="${C.tileLine}"/>
  <rect x="20" y="134" width="${Math.max(7, barW * pct).toFixed(1)}" height="7" rx="3.5" fill="url(#bar)"/>
  <text x="20" y="162" font-family="${MONO}" font-size="10" fill="${C.muted}"><tspan fill="${C.ink}" font-weight="700">${g.xp}</tspan> XP · ${xpSpan - xpIn} to Lv ${g.level + 1}</text>
  <text x="${W - 20}" y="162" text-anchor="end" font-family="${MONO}" font-size="10" fill="${g.streak > 0 ? C.gold : C.muted}">🔥 ${g.streak}-DAY STREAK</text>
  <line x1="20" x2="${W - 20}" y1="176" y2="176" stroke="${C.tileLine}"/>
  <text x="20" y="190" font-family="${MONO}" font-size="8.5" letter-spacing="1" fill="${C.muted}">CREW <tspan fill="${C.ink}" font-weight="700">${unlocked} OF ${CLAWDS.length}</tspan></text>
  <text x="${W - 20}" y="190" text-anchor="end" font-family="${MONO}" font-size="8.5" letter-spacing="1" fill="${C.coral}">${next ? `NEXT: ${esc(next.name.toUpperCase())} AT LV ${g.level + 1}` : 'ALL UNLOCKED'}</text>
`,
  )
}

// ---------- Clawds: an original pirate crew of 40, one crew mate unlocked per level ----------

/**
 * One crew mate. `back` is drawn behind the body, `extra` over it; `rightArm` / `leftArm` ride with that arm;
 * `armMotion` / `leftMotion` animate the arms, `walk` the legs, `motion` the whole Clawd (big card only).
 */
type Clawd = {
  name: string
  body: string
  extra: string
  motion: string
  back?: string
  rightArm?: string
  leftArm?: string
  armMotion?: string
  leftMotion?: string
  walk?: boolean
  eyes?: string
  ghost?: boolean
}

const P = 4 // one Clawd pixel in SVG units
const px = (x: number, y: number, w: number, h: number, fill: string, more = '') =>
  `<rect x="${x * P}" y="${y * P}" width="${w * P}" height="${h * P}" fill="${fill}" ${more}/>`
const dot = (cx: number, cy: number, r: number, fill: string, more = '') =>
  `<circle cx="${cx * P}" cy="${cy * P}" r="${r * P}" fill="${fill}" ${more}/>`
const ring = (cx: number, cy: number, r: number, stroke: string, w: number, more = '') =>
  `<circle cx="${cx * P}" cy="${cy * P}" r="${r * P}" fill="none" stroke="${stroke}" stroke-width="${w * P}" ${more}/>`
const loop = (attr: string, values: string, dur: string, extra = '') =>
  `<animate attributeName="${attr}" values="${values}" dur="${dur}" repeatCount="indefinite" ${extra}/>`
const move = (values: string, dur: string, extra = '') =>
  `<animateTransform attributeName="transform" type="translate" values="${values}" dur="${dur}" repeatCount="indefinite" ${extra}/>`
const spin = (cx: number, cy: number, dur: string) =>
  `<animateTransform attributeName="transform" type="rotate" values="0 ${cx * P} ${cy * P};360 ${cx * P} ${cy * P}" dur="${dur}" repeatCount="indefinite"/>`
/** Little things that blink in and out around a Clawd (sparkles, notes, stars, drops). */
const twinkle = (spots: [number, number, string][], fill: string, w = 1, h = 1, dur = '1.4s') =>
  spots.map(([x, y, d]) => `<rect x="${x * P}" y="${y * P}" width="${w * P}" height="${h * P}" fill="${fill}" opacity="0">${loop('opacity', '0;1;0', dur, `begin="${d}"`)}</rect>`).join('')
/** Things that fall past a Clawd (rain, snow). */
const falling = (xs: [number, string][], fill: string, w = 0.3, h = 1) =>
  xs.map(([x, d]) => `<rect x="${x * P}" y="${-4 * P}" width="${w * P}" height="${h * P}" fill="${fill}" opacity="0.8">${loop('y', `${-4 * P};${8 * P}`, '1.1s', `begin="${d}"`)}</rect>`).join('')
/** Things that rise from a Clawd (bubbles, steam). */
const rising = (xs: [number, string][], fill: string) =>
  xs.map(([x, d]) => `<rect x="${x * P}" y="0" width="${0.7 * P}" height="${0.7 * P}" fill="${fill}" opacity="0">${loop('y', `${2 * P};${-5 * P}`, '1.8s', `begin="${d}"`)}${loop('opacity', '0;0.9;0', '1.8s', `begin="${d}"`)}</rect>`).join('')

const EYE = '#2b2420'
const blinkEyes = (color = EYE) =>
  [4, 9]
    .map(
      x =>
        `<rect x="${x * P}" y="${2 * P}" width="${P}" height="${2 * P}" fill="${color}">${loop('height', `${2 * P};${2 * P};1;${2 * P}`, '3.2s', 'keyTimes="0;0.9;0.95;1"')}${loop('y', `${2 * P};${2 * P};${3.5 * P};${2 * P}`, '3.2s', 'keyTimes="0;0.9;0.95;1"')}</rect>`,
    )
    .join('')
const stillEyes = [4, 9].map(x => px(x, 2, 1, 2, EYE)).join('')

/** Clawd's own shape: body, two arms, four legs. Arms and legs come as separate groups so they can move. */
function clawdShape(body: string, opts: { leftArm?: string; rightArm?: string; legsA?: string; legsB?: string; eyes?: string } = {}) {
  return [
    px(2, 0, 10, 6, body),
    `<g>${px(0, 2, 2, 2, body)}${opts.leftArm ?? ''}</g>`,
    `<g>${px(12, 2, 2, 2, body)}${opts.rightArm ?? ''}</g>`,
    `<g>${px(3, 6, 1, 2, body)}${px(8, 6, 1, 2, body)}${opts.legsA ?? ''}</g>`,
    `<g>${px(5, 6, 1, 2, body)}${px(10, 6, 1, 2, body)}${opts.legsB ?? ''}</g>`,
    opts.eyes ?? blinkEyes(),
  ].join('')
}

const CORAL = '#D97757'
const GOLDC = '#E8B04B'
const WOOD = '#8a5a2b'
const WOOD_DARK = '#5b3a1c'
const RED = '#c9483b'
const INK = '#1d1b19'
const STEEL = '#cfd8dc'
const BRASS = '#c8a24a'
const NAVY = '#2f3d63'
const SEA = '#3d6e8f'
const WHITE = '#ffffff'
const PAPER = '#efe1b5'

/** A three-cornered captain's hat with gold trim and an anchor badge (original design). */
const tricorn = (feather = '') =>
  `${px(1, -1.2, 12, 1.2, INK)}${px(3, -3.2, 8, 2, INK)}${px(0.5, -2, 2, 1, INK)}${px(11.5, -2, 2, 1, INK)}${px(1, -0.5, 12, 0.4, GOLDC)}` +
  `${px(6.6, -2.9, 0.8, 1.7, WHITE)}${px(6, -1.6, 2, 0.4, WHITE)}${feather}`
/** A wide two-cornered officer's hat, worn sideways. */
const bicorne = (plume = '') => `${px(0, -1.4, 14, 1.4, INK)}${px(3.5, -2.8, 7, 1.6, INK)}${px(0, -0.3, 14, 0.3, GOLDC)}${px(6.4, -2.4, 1.2, 1.2, GOLDC)}${plume}`
const epaulettes = `${px(-0.3, 1.5, 2.6, 0.8, GOLDC)}${px(11.7, 1.5, 2.6, 0.8, GOLDC)}${px(-0.3, 2.3, 0.4, 0.6, GOLDC)}${px(1, 2.3, 0.4, 0.6, GOLDC)}${px(12.6, 2.3, 0.4, 0.6, GOLDC)}${px(13.9, 2.3, 0.4, 0.6, GOLDC)}`
const bandana = (color: string, dots = '') => `${px(2, 0, 10, 1.2, color)}${px(1, 0.4, 1.2, 0.8, color)}${px(0.4, 1, 0.8, 1, color)}${dots}`
const notes = twinkle([[15, -2, '0s'], [16, 1, '0.5s'], [-2.5, -1, '0.9s']], INK, 0.8, 1.2, '1.6s')
const sparkles = twinkle([[-2, -3, '0s'], [15, 0, '0.6s'], [-1.5, 6, '1.1s'], [15.5, 6.5, '0.3s']], '#fff6d8')

const CLAWDS: Clawd[] = [
  // ---- the harbor (1-10) ----
  {
    name: 'Stowaway',
    body: CORAL,
    extra: `${px(1, 4, 12, 4, WOOD)}${px(1, 4.5, 12, 0.6, WOOD_DARK)}${px(1, 6.9, 12, 0.6, WOOD_DARK)}${px(4, 5.3, 0.4, 1.4, WOOD_DARK)}${px(9.6, 5.3, 0.4, 1.4, WOOD_DARK)}`,
    motion: move('0 2;0 -2;0 -2;0 2', '2.4s', 'keyTimes="0;0.3;0.7;1"'),
  },
  {
    name: 'Deckhand',
    body: CORAL,
    extra: bandana(RED, `${px(3.5, 0.3, 0.5, 0.5, WHITE)}${px(6.5, 0.3, 0.5, 0.5, WHITE)}${px(9.5, 0.3, 0.5, 0.5, WHITE)}`),
    armMotion: '0 0;0 -8;0 -4;0 -8;0 0',
    motion: move('0 0;0 -1;0 0', '1.6s'),
  },
  {
    name: 'Lookout',
    body: CORAL,
    extra: `${px(2, -0.6, 10, 0.8, SEA)}${px(9, 2.2, 5, 1.4, BRASS)}${px(13.6, 1.9, 1.2, 2, '#8a6d2a')}${px(10.6, 2.2, 0.4, 1.4, '#8a6d2a')}`,
    motion: move('-3 0;3 0;-3 0', '3s'),
  },
  {
    name: 'Navigator',
    body: CORAL,
    extra: `${px(2.5, 3.6, 9, 3, PAPER)}${px(2.3, 3.4, 0.6, 3.4, '#c9b27a')}${px(11.1, 3.4, 0.6, 3.4, '#c9b27a')}${px(3.6, 4.3, 3, 0.35, '#b08a4a')}${px(5.6, 5.3, 3, 0.35, '#b08a4a')}${px(9.2, 4.6, 0.8, 0.8, RED)}`,
    walk: true,
    motion: move('-6 0;6 0;-6 0', '3s'),
  },
  {
    name: 'Cook',
    body: CORAL,
    extra: `${px(3, -1.6, 8, 1.8, WHITE)}${px(2.5, -3.6, 3.4, 2.2, WHITE)}${px(5.3, -4.2, 3.4, 2.8, WHITE)}${px(8.1, -3.6, 3.4, 2.2, WHITE)}${px(3, -0.2, 8, 0.4, '#d9d4cc')}`,
    rightArm: `${px(13, -1.5, 0.6, 4, '#8F8A82')}${px(12.4, -2.2, 1.8, 1, '#8F8A82')}`,
    armMotion: '0 0;2 1;0 2;-1 1;0 0',
    motion: move('0 0;0 -1;0 0', '1.2s'),
  },
  {
    name: 'Shipwright',
    body: CORAL,
    extra: `${px(2, 4.4, 10, 0.9, WOOD_DARK)}${px(4, 4.5, 1, 1.4, '#8F8A82')}${px(8.6, 4.5, 1.2, 1.2, BRASS)}${px(2, 0, 10, 0.8, '#3f7f5f')}`,
    rightArm: `${px(13, -1.4, 0.8, 4, WOOD)}${px(12, -2.6, 3, 1.5, '#5d5a55')}`,
    armMotion: '0 0;0 -3;0 0;0 0',
    motion: move('0 0;0 -1;0 0', '0.6s'),
  },
  {
    name: 'Swordsman',
    body: '#C96A4B',
    extra: `${px(2, 0.6, 10, 0.8, INK)}${px(12, 0.6, 1.4, 0.6, INK)}${px(13, 1.1, 0.8, 1.2, INK)}${px(2, 4.3, 10, 0.7, '#6b4c9a')}`,
    rightArm: `${px(13.1, -2.6, 0.7, 4.6, STEEL)}${px(13.1, -3, 0.5, 0.6, STEEL)}${px(12.4, 1.8, 2.1, 0.5, BRASS)}`,
    motion: move('0 0;0 -5;0 0;0 0', '0.9s', 'keyTimes="0;0.25;0.5;1"'),
  },
  {
    name: 'First Mate',
    body: CORAL,
    extra: `${px(2, 1.2, 10, 0.4, INK)}${px(3.5, 1.6, 2, 2.6, INK)}${px(12.2, 3.6, 0.7, 0.7, GOLDC)}`,
    leftArm: `${px(0, -1.6, 2.2, 2, '#5aa05a')}${px(-0.6, -1.1, 0.7, 0.6, GOLDC)}${px(0.4, -1.2, 0.4, 0.4, INK)}${px(1.6, 0.2, 0.8, 1.4, '#3f7f3f')}`,
    motion: move('0 0;0 -1;0 0', '1.4s'),
  },
  {
    name: 'Captain',
    body: CORAL,
    extra: `${tricorn()}${px(2, 4.8, 10, 1.2, NAVY)}${px(6.5, 4.8, 1, 1.2, GOLDC)}`,
    motion: move('0 0;0 -2;0 0', '2s'),
  },
  {
    name: 'Quartermaster',
    body: CORAL,
    extra: `${px(2, 0, 10, 0.8, '#6b2e3a')}${px(3.2, 1.6, 2.6, 0.3, INK)}${px(8.2, 1.6, 2.6, 0.3, INK)}`,
    leftArm: `${px(-1.6, 2.4, 2.8, 3.4, '#6b2e3a')}${px(-1.2, 2.8, 2, 2.6, PAPER)}${px(-1, 3.4, 1.6, 0.25, '#b08a4a')}${px(-1, 4.2, 1.6, 0.25, '#b08a4a')}`,
    rightArm: `${ring(14, 4.4, 0.8, GOLDC, 0.3)}${px(14.4, 4.6, 0.4, 1.6, GOLDC)}${px(14.4, 5.8, 0.9, 0.4, GOLDC)}`,
    armMotion: '0 0;0 -1;0 0',
    motion: move('0 0;0 -1;0 0', '1.8s'),
  },
  // ---- the open sea (11-20) ----
  {
    name: "Ship's Doctor",
    body: CORAL,
    extra: `${px(2, 0.1, 10, 0.6, '#e8e8e8')}${dot(7, -0.4, 1, '#cfe3ea')}${ring(4.5, 3, 1.2, INK, 0.25)}${ring(9.5, 3, 1.2, INK, 0.25)}${px(5.7, 2.9, 2.6, 0.25, INK)}`,
    leftArm: `${px(-1.4, 3.2, 3, 2.4, '#7a3b2e')}${px(-0.2, 3.5, 0.6, 1.8, WHITE)}${px(-0.8, 4.1, 1.8, 0.6, WHITE)}`,
    walk: true,
    motion: move('-4 0;4 0;-4 0', '2s'),
  },
  {
    name: 'Musician',
    body: CORAL,
    extra: `${px(2, -0.6, 10, 0.8, '#3f7f5f')}${notes}`,
    rightArm: `${px(11.2, 3.2, 2.8, 2.8, '#9a5226')}${px(11.8, 3.8, 1.6, 0.4, INK)}${px(12.3, 0.6, 0.6, 2.8, INK)}`,
    leftArm: px(0, 3.6, 10, 0.35, '#d9c9a3'),
    leftMotion: '0 0;5 0;0 0',
    motion: move('0 0;0 -1;0 0', '0.8s'),
  },
  {
    name: 'Helmsman',
    body: CORAL,
    extra: `${px(2, -0.8, 10, 1, SEA)}${px(6.4, -1.8, 1.2, 1.2, WHITE)}<g>${spin(7, 5.2, '3s')}${ring(7, 5.2, 2.3, WOOD, 0.6)}${px(6.7, 2.2, 0.6, 6, WOOD)}${px(4, 4.9, 6, 0.6, WOOD)}${dot(7, 5.2, 0.6, WOOD_DARK)}</g>`,
    motion: move('0 0;0 -1;0 0', '1.5s'),
  },
  {
    name: 'Gunner',
    body: CORAL,
    extra: `${bandana(INK)}${px(9.6, 4.2, 1.4, 0.6, '#5d5a55')}${px(3, 4.6, 1, 0.5, '#5d5a55')}`,
    rightArm: `${dot(14, 1.8, 1.3, INK)}${px(14.2, -0.2, 0.3, 0.8, '#7d5528')}`,
    armMotion: '0 0;0 -2;0 0',
    motion: move('0 0;0 -1;0 0', '1s'),
  },
  {
    name: 'Rigger',
    body: CORAL,
    extra: `${px(2, 4.2, 10, 0.5, WHITE)}${px(2, 5.2, 10, 0.5, WHITE)}${ring(1, 3, 1.4, '#c9a86a', 0.45)}${ring(1, 3, 0.8, '#c9a86a', 0.35)}${px(2, -0.2, 10, 0.7, RED)}`,
    motion: move('0 2;0 -4;0 2', '1.6s'),
  },
  {
    name: 'Fisher',
    body: CORAL,
    extra: `${px(2.5, -1.6, 9, 1.8, '#6b8f5a')}${px(1.5, -0.2, 11, 0.6, '#6b8f5a')}`,
    rightArm: `${px(13, -4, 0.4, 6.2, '#7d5528')}${px(13, -4, 2.2, 0.3, '#7d5528')}${px(15, -4, 0.15, 6, '#e8e2d8')}<g>${move('0 0;0 1;0 0', '1.2s')}${px(14.2, 2, 1.8, 0.9, '#7fb3c8')}${px(13.8, 2.1, 0.5, 0.7, '#7fb3c8')}</g>`,
    motion: move('0 0;0 -1;0 0', '2.2s'),
  },
  {
    name: 'Cartographer',
    body: CORAL,
    extra: `${px(2.4, -1.2, 9, 1.4, '#6b2e3a')}${px(6.4, -1.9, 1.2, 0.8, '#6b2e3a')}`,
    rightArm: `${px(13.2, -1.8, 0.5, 3.6, '#f4efe2')}${px(13.5, -2.4, 0.9, 1.4, '#f4efe2')}`,
    leftArm: `${ring(0.6, 4.6, 1.2, BRASS, 0.35)}${px(0.4, 3.8, 0.4, 1.2, RED)}`,
    armMotion: '0 0;1 1;0 0;1 1;0 0',
    motion: move('0 0;0 -1;0 0', '1.8s'),
  },
  {
    name: 'Diver',
    body: CORAL,
    extra: `${px(1.4, -1.2, 11.2, 6, BRASS)}${px(3.4, 0.8, 7.2, 3.6, '#9fd3e6')}${px(4.6, 1.8, 1, 1.8, EYE)}${px(8.4, 1.8, 1, 1.8, EYE)}${dot(2.2, -0.4, 0.4, '#8a6d2a')}${dot(11.8, -0.4, 0.4, '#8a6d2a')}${dot(2.2, 4, 0.4, '#8a6d2a')}${dot(11.8, 4, 0.4, '#8a6d2a')}${rising([[6, '0s'], [8, '0.7s'], [7, '1.2s']], '#bfe6f2')}`,
    motion: move('0 -1;0 2;0 -1', '3s'),
  },
  {
    name: 'Bosun',
    body: CORAL,
    extra: `${px(2, -0.9, 10, 1.1, NAVY)}${px(9, 0, 4.4, 0.5, NAVY)}${px(4.8, 4.1, 4.4, 0.6, WOOD_DARK)}${px(6.8, 4.7, 0.3, 0.8, '#ccc')}${px(6.2, 5.4, 1.4, 0.6, '#ccc')}`,
    armMotion: '0 0;0 -6;0 -6;0 0',
    motion: move('0 0;0 -1;0 0', '1.4s'),
  },
  {
    name: 'Treasure Hunter',
    body: CORAL,
    extra: `${px(0.6, -0.6, 12.8, 0.7, '#b08a4a')}${px(3, -2.2, 8, 1.7, '#b08a4a')}${px(3, -0.9, 8, 0.4, WOOD_DARK)}`,
    rightArm: `${px(13.3, -1, 0.5, 5, WOOD)}${px(12.7, 4, 1.7, 1.6, '#8F8A82')}`,
    leftArm: `${px(-2.4, 4.8, 3.2, 2.4, WOOD)}${px(-2.4, 5.6, 3.2, 0.4, GOLDC)}${px(-1, 5.8, 0.5, 0.6, GOLDC)}`,
    armMotion: '0 0;0 2;0 0',
    motion: move('0 0;0 -1;0 0', '1s'),
  },
  // ---- the storm isles (21-30) ----
  {
    name: 'Storm Chaser',
    body: CORAL,
    extra: `${px(1, -0.8, 12, 1, '#f2c14e')}${px(3, -2.2, 8, 1.6, '#f2c14e')}${px(2, 4, 10, 2, '#f2c14e')}${px(6.8, 4.2, 0.4, 1.6, '#c99a2e')}${falling([[-1, '0s'], [15, '0.4s'], [3, '0.7s'], [12, '0.2s']], '#8fc3dd')}`,
    motion: move('-1 0;1 0;-1 0', '0.6s'),
  },
  {
    name: 'Lantern Keeper',
    body: CORAL,
    extra: `${px(1.6, -0.8, 10.8, 2, '#4a4440')}${px(1.6, 1.2, 1, 2.4, '#4a4440')}${px(11.4, 1.2, 1, 2.4, '#4a4440')}`,
    rightArm: `${px(13.6, 1.4, 0.3, 1.4, '#3a3632')}${px(12.8, 2.8, 2, 2.8, '#3a3632')}<rect x="${13.2 * P}" y="${3.2 * P}" width="${1.2 * P}" height="${2 * P}" fill="#ffd27a">${loop('opacity', '1;0.55;0.9;0.6;1', '0.9s')}</rect>`,
    walk: true,
    motion: move('-4 0;4 0;-4 0', '3.4s'),
  },
  {
    name: 'Signalman',
    body: CORAL,
    extra: px(2, -0.6, 10, 0.8, WHITE),
    rightArm: `${px(13, -3, 0.4, 5.2, '#ddd')}${px(13.4, -3, 2.4, 1.6, RED)}${px(13.4, -2.2, 2.4, 0.8, '#f2c14e')}`,
    leftArm: `${px(0.6, -3, 0.4, 5.2, '#ddd')}${px(-1.8, -3, 2.4, 1.6, SEA)}${px(-1.8, -3, 1.2, 0.8, WHITE)}`,
    armMotion: '0 0;0 3;0 0',
    leftMotion: '0 3;0 0;0 3',
    motion: move('0 0;0 -1;0 0', '1s'),
  },
  {
    name: 'Harpooner',
    body: CORAL,
    extra: `${px(2.4, -1, 9.2, 1.4, RED)}${px(6.4, -1.8, 1.2, 1, WHITE)}${px(2, 4.4, 10, 0.6, SEA)}`,
    rightArm: `${px(13.3, -5, 0.5, 10, '#7d5528')}${px(12.9, -6.2, 1.3, 1.4, STEEL)}${px(13.1, -4.8, 0.9, 0.4, STEEL)}`,
    armMotion: '0 0;0 -2;0 0',
    motion: move('0 0;0 -2;0 0', '1.6s'),
  },
  {
    name: 'Smuggler',
    body: CORAL,
    extra: `${px(1.5, -0.8, 11, 2.4, '#3b3a48')}${px(1.5, 1.6, 1.2, 3, '#3b3a48')}${px(11.3, 1.6, 1.2, 3, '#3b3a48')}`,
    leftArm: `${px(-2.4, 2.4, 3.4, 3.4, WOOD)}${px(-2.4, 2.4, 3.4, 0.4, WOOD_DARK)}${px(-0.9, 2.4, 0.4, 3.4, WOOD_DARK)}`,
    walk: true,
    motion: move('4 0;-4 0;4 0', '2.6s'),
  },
  {
    name: 'Duelist',
    body: CORAL,
    extra: `${px(0.8, -0.6, 12.4, 0.7, '#6b4c9a')}${px(3.5, -2.2, 7, 1.7, '#6b4c9a')}${px(8.6, -3.4, 3.4, 0.7, WHITE)}${px(11.4, -3.9, 1.2, 0.7, WHITE)}`,
    rightArm: `${px(13.6, 2.7, 4.4, 0.3, STEEL)}${px(13.2, 2.1, 0.6, 1.4, BRASS)}`,
    motion: move('0 0;4 0;0 0;0 0', '1.2s', 'keyTimes="0;0.2;0.5;1"'),
  },
  {
    name: 'Alchemist',
    body: CORAL,
    extra: `${px(2.6, 0.2, 8.8, 1, '#5d5a55')}${px(3.4, 0.3, 1.6, 0.8, '#7fe3ff')}${px(9, 0.3, 1.6, 0.8, '#7fe3ff')}${px(2, 4.2, 10, 1.8, '#5a3f6b')}`,
    rightArm: `${px(13.4, -0.4, 0.8, 1, '#cfe3ea')}${px(12.8, 0.6, 2, 2.4, '#7fb069')}${rising([[13.4, '0s'], [14, '0.8s']], '#b7e09b')}`,
    armMotion: '0 0;1 0;-1 0;0 0',
    motion: move('0 0;0 -1;0 0', '1.4s'),
  },
  {
    name: 'Shanty Singer',
    body: CORAL,
    extra: `${px(2, -0.6, 10, 0.8, '#3d6e8f')}${px(6, 4, 2, 1, '#5a2a20')}<g>${move('0 0;1 0;0 0', '0.6s')}${px(2.6, 4.4, 8.8, 2, RED)}${px(4, 4.4, 0.4, 2, WHITE)}${px(5.6, 4.4, 0.4, 2, WHITE)}${px(8, 4.4, 0.4, 2, WHITE)}${px(9.6, 4.4, 0.4, 2, WHITE)}</g>${notes}`,
    motion: move('0 0;0 -2;0 0', '0.9s'),
  },
  {
    name: 'Ghost Sailor',
    body: '#cfe0ea',
    ghost: true,
    extra: `${px(3.5, -1, 7, 1, WHITE)}${px(3, -0.2, 8, 0.5, NAVY)}${px(4.6, 4.2, 4.8, 0.5, '#a8bfcc')}`,
    eyes: [4, 9].map(x => px(x, 2, 1, 2, '#5a6d7a')).join(''),
    motion: move('0 0;0 -4;0 0', '2.6s'),
  },
  {
    name: 'Admiral',
    body: CORAL,
    extra: `${bicorne()}${px(2, 4, 10, 2, NAVY)}${epaulettes}${px(4, 4.4, 0.8, 1, RED)}${px(5.2, 4.4, 0.8, 1, SEA)}${px(6.4, 4.4, 0.8, 1, GOLDC)}`,
    motion: move('0 0;0 -1;0 0', '2.2s'),
  },
  // ---- the legends (31-40) ----
  {
    name: 'Kraken Tamer',
    body: CORAL,
    extra: `${px(2, -0.4, 10, 1, '#2f8f8a')}`,
    leftArm: `<g>${move('0 0;0 -1;0 0', '0.8s')}${dot(-1.2, 4.6, 1.6, '#9a5aa8')}${px(-1.8, 4.2, 0.5, 0.6, INK)}${px(-0.8, 4.2, 0.5, 0.6, INK)}${px(-2.8, 5.8, 0.6, 1.6, '#9a5aa8')}${px(-1.6, 6, 0.6, 1.6, '#9a5aa8')}${px(-0.4, 5.8, 0.6, 1.6, '#9a5aa8')}</g>`,
    motion: move('0 0;0 -1;0 0', '1.6s'),
  },
  {
    name: 'Star Navigator',
    body: CORAL,
    extra: `${px(1.6, -0.8, 10.8, 2, '#22305a')}${px(6.4, -0.4, 1.2, 1.2, '#ffe9a8')}${twinkle([[-2, -3, '0s'], [15, -2, '0.5s'], [16, 3, '1s'], [-2.5, 2, '0.3s']], '#ffe9a8', 0.8, 0.8)}`,
    rightArm: `${px(12.6, -0.6, 3, 0.4, BRASS)}${px(12.6, -0.6, 0.4, 3, BRASS)}${px(13.2, 0, 2.2, 0.3, BRASS)}${ring(14.6, 1.2, 0.9, BRASS, 0.3)}`,
    armMotion: '0 0;0 -1;0 0',
    motion: move('0 0;0 -1;0 0', '2s'),
  },
  {
    name: 'Storm Caller',
    body: CORAL,
    extra: `<g>${move('-1 0;1 0;-1 0', '2s')}${px(3, -4.4, 8, 1.8, '#8f9aa6')}${px(2, -3.4, 10, 1.4, '#8f9aa6')}<rect x="${6.8 * P}" y="${-2 * P}" width="${0.7 * P}" height="${1.8 * P}" fill="#ffd27a">${loop('opacity', '0;0;1;0;1;0', '1.6s')}</rect></g>${px(2, 4.2, 10, 1.8, '#3b4a6b')}`,
    armMotion: '0 0;0 -5;0 0',
    motion: move('0 0;0 -1;0 0', '1.6s'),
  },
  {
    name: 'Deep-Sea Knight',
    body: CORAL,
    extra: `${px(1.6, -1, 10.8, 2.4, STEEL)}${px(6.4, -2.6, 1.2, 1.6, '#2f8f8a')}${px(1.6, 1.4, 1, 2.2, STEEL)}${px(11.4, 1.4, 1, 2.2, STEEL)}${px(2, 4.2, 10, 1.8, '#9fb0b8')}`,
    leftArm: `${dot(0.2, 3.6, 2, '#e9a3a0')}${px(-0.1, 1.8, 0.4, 3.6, '#c9706b')}${px(-1.4, 2.4, 0.3, 2.6, '#c9706b')}${px(1.5, 2.4, 0.3, 2.6, '#c9706b')}`,
    rightArm: `${px(13.3, -2, 0.5, 4.4, STEEL)}${px(12.6, 1.8, 1.9, 0.5, BRASS)}`,
    motion: move('0 0;0 -1;0 0', '1.2s'),
  },
  {
    name: 'Sky Pirate',
    body: CORAL,
    extra: `${px(2, -1, 10, 1.6, '#7d5528')}${px(2, 0.6, 1.2, 2, '#7d5528')}${px(10.8, 0.6, 1.2, 2, '#7d5528')}${px(3.4, -0.2, 2.6, 1, '#7fe3ff')}${px(8, -0.2, 2.6, 1, '#7fe3ff')}<g>${move('0 0;2 0;0 0', '0.5s')}${px(9.6, 4, 5.4, 0.9, RED)}</g>`,
    rightArm: `${px(14.2, -3, 0.15, 5, '#d9d4cc')}<g>${move('0 0;0 -1;0 0', '1.4s')}${dot(14.3, -4.6, 1.7, RED)}${px(13.9, -6, 0.8, 0.6, '#f08a7a')}</g>`,
    motion: move('0 0;0 -3;0 0', '2.4s'),
  },
  {
    name: 'Ice Breaker',
    body: '#D0806A',
    extra: `${px(1.6, -1.8, 10.8, 2.2, '#e8e2d8')}${px(2.4, -1.4, 0.6, 1.6, '#cfc8bc')}${px(5, -1.4, 0.6, 1.6, '#cfc8bc')}${px(8, -1.4, 0.6, 1.6, '#cfc8bc')}${px(10.6, -1.4, 0.6, 1.6, '#cfc8bc')}${falling([[-1, '0s'], [15, '0.5s'], [4, '0.8s']], WHITE, 0.6, 0.6)}`,
    rightArm: `${px(13.3, -2, 0.5, 4.6, WOOD)}${px(12, -2.4, 3.4, 0.8, '#8F8A82')}${px(11.6, -2.2, 0.6, 0.8, '#8F8A82')}`,
    armMotion: '0 0;0 -3;0 1;0 0',
    motion: move('0 0;0 -1;0 0', '0.7s'),
  },
  {
    name: 'Fire Brand',
    body: CORAL,
    extra: `${bandana(INK, px(3, 0.3, 8, 0.4, RED))}${px(3, 4.4, 1.2, 0.6, '#5d5a55')}`,
    rightArm: `${px(13.3, -0.6, 0.6, 3.6, WOOD)}<rect x="${12.8 * P}" y="${-2.6 * P}" width="${1.6 * P}" height="${2 * P}" fill="#f29a3a">${loop('height', `${2 * P};${2.6 * P};${1.8 * P};${2 * P}`, '0.5s')}${loop('y', `${-2.6 * P};${-3.2 * P};${-2.4 * P};${-2.6 * P}`, '0.5s')}</rect>${px(13.2, -1.6, 0.8, 1, '#ffd27a')}`,
    motion: move('0 0;0 -1;0 0', '0.9s'),
  },
  {
    name: 'Coral Queen',
    body: '#E9806A',
    extra: `${px(3, -1, 8, 1, '#ff8fa3')}${px(3, -2.8, 1, 1.8, '#ff8fa3')}${px(4.4, -3.6, 0.8, 1.2, '#ff8fa3')}${px(6.6, -3.4, 1, 2.4, '#ff8fa3')}${px(8.8, -3.6, 0.8, 1.2, '#ff8fa3')}${px(10, -2.8, 1, 1.8, '#ff8fa3')}${[3.4, 5, 6.6, 8.2, 9.8].map(x => dot(x, 4.6, 0.4, '#fff8ee')).join('')}${sparkles}`,
    motion: move('0 0;0 -2;0 0', '2.4s'),
  },
  {
    name: 'Fleet Commodore',
    body: CORAL,
    back: `<g>${move('0 0;1 0;0 0', '1.2s')}${px(1, 1, 12, 6.6, '#6b1f2a')}${px(0.4, 6.6, 1, 1.2, '#6b1f2a')}${px(12.6, 6.6, 1, 1.2, '#6b1f2a')}</g>`,
    extra: `${bicorne(`${px(5.6, -4.4, 3, 1.6, WHITE)}${px(6.6, -5, 1.2, 0.8, WHITE)}`)}${epaulettes}${px(2, 4, 10, 0.8, GOLDC)}${px(3.6, 4.8, 0.8, 1, RED)}${px(4.8, 4.8, 0.8, 1, SEA)}`,
    motion: move('0 0;0 -2;0 0', '2.2s'),
  },
  {
    name: 'Sea Legend',
    body: GOLDC,
    extra: `${tricorn(`${px(10.4, -5.2, 0.9, 2.6, RED)}${px(11.2, -5.6, 0.8, 1.2, RED)}`)}${sparkles}`,
    motion: move('0 0;0 -4;0 0', '2s'),
  },
]

/** The big, animated crew mate on the game card. */
function clawdArt(c: Clawd): string {
  const right = c.armMotion ? `${move(c.armMotion, c.name === 'Deckhand' ? '1.2s' : '0.6s')}${c.rightArm ?? ''}` : c.rightArm
  const left = c.leftMotion ? `${move(c.leftMotion, '0.8s')}${c.leftArm ?? ''}` : c.leftArm
  const step = c.walk ? move('0 0;0 -3;0 0;0 0', '0.5s') : ''
  const art = (c.back ?? '') + clawdShape(c.body, { rightArm: right, leftArm: left, legsA: step, eyes: c.eyes }) + c.extra
  return c.ghost ? `<g opacity="0.72">${art}</g>` : art
}

/** A still crew mate for the crew grid: its outfit, no motion. */
function miniArt(c: Clawd): string {
  const still = (s: string) => s.replace(/<animate(Transform)?\b[^>]*\/>/g, '')
  const art = still((c.back ?? '') + clawdShape(c.body, { eyes: c.eyes ?? stillEyes, rightArm: c.rightArm, leftArm: c.leftArm }) + c.extra)
    .replace(/ opacity="0"/g, ' opacity="0.9"')
  return c.ghost ? `<g opacity="0.72">${art}</g>` : art
}

/** A locked crew mate: a plain outline with a question mark. */
const lockedArt = (line: string, ink: string) =>
  `${clawdShape(line, { eyes: '' })}<text x="${7 * P}" y="${4.6 * P}" text-anchor="middle" font-family="${MONO}" font-size="${3.4 * P}" font-weight="700" fill="${ink}">?</text>`

/** One crew mate on its own, framed for a small cell in the crew grid. */
const crewSvg = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-4 * P} ${-7 * P} ${22 * P} ${16 * P}" width="100%" preserveAspectRatio="xMidYMid meet">${body}</svg>`

const clawdFor = (level: number) => CLAWDS[Math.min(level, CLAWDS.length) - 1] ?? CLAWDS[0]!

// ---------- drawing ----------

/** A section header that folds its section: ▾ open, ▸ folded, the summary on the right. */
function SectionToggle(E: any, key: string, label: string, right: string, isOpen: boolean, onPress: () => void) {
  const { Box, Button, Text } = E
  return (
    <Box flexDirection="row" justifyContent="space-between" alignItems="center" marginTop={1}>
      <Button key={key} plain onPress={onPress}>
        {`${isOpen ? '▾' : '▸'} ${label}`}
      </Button>
      <Text mono size="caption" color={C.coral}>
        {right}
      </Text>
    </Box>
  )
}

/** The game card: level, XP, streak and Clawds, fed by to-dos and meetings alike. Sits above both lists. */
function drawGame(E: any, g: ReturnType<typeof gameOf>, meetingsLeft: number, pick: number | null, $: any) {
  const { Box, Text, Progress, Button } = E
  const unlocked = Math.min(g.level, CLAWDS.length)
  const shownLevel = pick !== null && pick >= 1 && pick <= unlocked ? pick : unlocked
  const shown = CLAWDS[shownLevel - 1]!
  const Svg = E.Svg
  const total = g.doneToday + g.open.length + meetingsLeft
  return (
    <Box flexDirection="column" gap={1}>
      {Svg ? (
        <Svg
          source={heroSvg(g, meetingsLeft, shown)}
          alt={`Level ${g.level} ${g.title}, ${g.xp} XP (${g.todoXp} from to-dos, ${g.meetXp} from meetings), ${g.open.length} to-dos open, ${meetingsLeft} meetings left, ${g.doneToday} done today, ${g.streak}-day streak. On deck: ${shown.name}. Crew: ${unlocked} of ${CLAWDS.length} unlocked.`}
        />
      ) : (
        <Box flexDirection="column" borderStyle="round" borderColor={C.coral} paddingX={1}>
          <Text bold>
            Level {g.level} <Text color={C.coral}>{g.title}.</Text> <Text color={C.gold}>🔥 {g.streak}</Text>
          </Text>
          <Text dimColor>
            ⚓ {shown.name} · crew {unlocked} of {CLAWDS.length} · to-dos {g.todoXp} XP · meetings {g.meetXp} XP
          </Text>
          <Progress label={`XP to level ${g.level + 1}`} value={g.xp - g.floor} max={g.ceil - g.floor} valueText={`${g.xp} XP`} color={C.coral} />
        </Box>
      )}
      {Svg && drawCrew(E, g.level, shownLevel, $)}
      {total > 0 && (
        <Progress label="Today" value={g.doneToday} max={total} valueText={`${g.doneToday} of ${total} done today`} color={C.green} />
      )}
    </Box>
  )
}

/** How many locked crew mates the grid previews after the unlocked ones. */
const CREW_PREVIEW = 3

/** The crew grid: every unlocked crew mate as its own small drawing, its level number under it puts it on deck. */
function drawCrew(E: any, level: number, shownLevel: number, $: any) {
  const { Box, Button, Svg, Text } = E
  const unlocked = Math.min(level, CLAWDS.length)
  const shownCount = Math.min(CLAWDS.length, unlocked + CREW_PREVIEW)
  const hidden = CLAWDS.length - shownCount
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        {CLAWDS.slice(0, shownCount).map((c, i) => {
          const lv = i + 1
          const isOn = lv <= unlocked
          return (
            <Box key={`cell-${lv}`} flexDirection="column" alignItems="center">
              <Svg
                source={crewSvg(isOn ? miniArt(c) : lockedArt(C.tileLine, C.muted))}
                alt={isOn ? `${c.name}, level ${lv}` : `Locked until level ${lv}`}
                width={44}
                height={32}
              />
              {isOn ? (
                <Button key={`crew-${lv}`} label={`Show ${c.name}`} plain onPress={() => void pickCrew($, lv)}>
                  <Text mono size="caption" dimColor={lv !== shownLevel}>
                    {lv === shownLevel ? `●${lv}` : String(lv)}
                  </Text>
                </Button>
              ) : (
                <Text mono size="caption" dimColor>
                  {String(lv)}
                </Text>
              )}
            </Box>
          )
        })}
      </Box>
      {hidden > 0 && (
        <Text mono size="caption" dimColor>
          {`${hidden} MORE CREW MATES TO FIND`}
        </Text>
      )}
    </Box>
  )
}

/** One to-do: one button that moves it along (Start, then Done), ✕ to skip, the title links to where it gets done. */
function TodoCard($: any, E: any, t: TodoItem, textLen: number) {
  const { Box, Text, Button, Link } = E
  return (
    <Box
      key={`q-${t.id}`}
      flexDirection="column"
      borderStyle="round"
      borderColor={t.isStarted ? C.coral : C.tileLine}
      paddingX={1}
    >
      <Box flexDirection="row" justifyContent="space-between" alignItems="center">
        <Box flexDirection="row" gap={1}>
          <Text mono size="caption" weight="bold" color={KIND[t.kind].color}>
            {KIND[t.kind].label}
          </Text>
          {t.isStarted ? (
            <Text mono size="caption" weight="bold" color={C.coral}>
              · IN PROGRESS
            </Text>
          ) : null}
        </Box>
        <Button key={`skip-${t.id}`} plain dimColor onPress={() => void setSkipped($, t.id, true)}>
          ✕
        </Button>
      </Box>
      <Text>
        <Link href={t.url}>{cut(t.text, textLen)}</Link>
      </Text>
      {t.context ? (
        <Text mono size="caption" color={C.muted}>
          {cut(t.context, 60)}
        </Text>
      ) : null}
      <Box flexDirection="row">
        {t.isStarted ? (
          <Button key={`next-${t.id}`} variant="primary" onPress={() => void toggleDone($, t.id)}>
            ✓ Done · +{XP_PER_TODO} XP
          </Button>
        ) : (
          <Button key={`next-${t.id}`} variant="primary" onPress={() => startTodo($, t)}>
            ▶ Start
          </Button>
        )}
      </Box>
    </Box>
  )
}

function drawTodos($: any, E: any, snap: Snapshot | null, g: ReturnType<typeof gameOf>, isShowingDone: boolean, textLen: number) {
  const { Box, Text, Button } = E
  if (!snap) return <Text dimColor>Loading your to-dos…</Text>
  if (snap.error) {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color={C.coral}>{snap.error}</Text>
        <Button key="retry" onPress={() => void refresh($)}>
          Retry
        </Button>
      </Box>
    )
  }
  const handled = g.closed.length + g.skipped.length
  return (
    <Box flexDirection="column" gap={1}>
      {g.open.length === 0 && <Text color={C.green}>Nothing pending. 🏆</Text>}
      {g.open.map(t => TodoCard($, E, t, textLen))}
      {handled > 0 && (
        <Button key="toggle-done" plain dimColor onPress={() => void update($, showDone, v => !v)}>
          {isShowingDone ? '▾' : '▸'} {g.closed.length} done{g.skipped.length ? ` · ${g.skipped.length} skipped` : ''}
        </Button>
      )}
      {isShowingDone &&
        g.closed.map(t => (
          <Box key={`c-${t.id}`} flexDirection="row" gap={1} paddingX={1}>
            <Button key={`undo-${t.id}`} plain dimColor onPress={() => void toggleDone($, t.id)}>
              ☑
            </Button>
            <Box flexGrow={1} flexShrink={1}>
              <Text dimColor strikethrough>
                {cut(t.text, textLen)}
              </Text>
            </Box>
          </Box>
        ))}
      {isShowingDone &&
        g.skipped.map(t => (
          <Box key={`s-${t.id}`} flexDirection="row" gap={1} paddingX={1}>
            <Button key={`unskip-${t.id}`} plain dimColor onPress={() => void setSkipped($, t.id, false)}>
              ↺
            </Button>
            <Box flexGrow={1} flexShrink={1}>
              <Text dimColor>skipped · {cut(t.text, textLen)}</Text>
            </Box>
          </Box>
        ))}
    </Box>
  )
}

/** One meeting: Prepare, then Done (+XP); ✕ to skip; Join while it can still be joined; the title links to the event. */
function MeetingCard($: any, E: any, m: MeetingItem, day: string, textLen: number, now: number, mark?: MeetingMark) {
  const { Box, Text, Button, Link } = E
  const live = isLive(m, now)
  const past = isPast(m, now)
  const role = ROLE[m.role]
  const needsPrep = !m.hasPrep && m.role !== 'broadcast' && !past
  const title = cut(m.title, textLen)
  return (
    <Box
      key={`m-${m.id}`}
      flexDirection="column"
      borderStyle="round"
      borderColor={mark ? C.tileLine : live ? C.coral : m.hasPrep ? C.green : C.tileLine}
      paddingX={1}
    >
      <Box flexDirection="row" justifyContent="space-between" alignItems="center">
        <Box flexDirection="row" gap={1} flexWrap="wrap" flexShrink={1}>
          <Text mono size="caption" weight="bold" color={past || mark ? C.muted : C.ink}>
            {m.startLabel}–{m.endLabel}
          </Text>
          <Text mono size="caption" weight="bold" color={role.color}>
            {role.label}
          </Text>
          {live && !mark ? (
            <Text mono size="caption" weight="bold" color={C.coral}>
              · NOW
            </Text>
          ) : null}
          {m.hasPrep && !mark ? (
            <Text mono size="caption" weight="bold" color={C.green}>
              · PREP READY
            </Text>
          ) : null}
          {mark ? (
            <Text mono size="caption" weight="bold" color={mark.status === 'done' ? C.green : C.muted}>
              {mark.status === 'done' ? `· DONE +${XP_PER_MEETING} XP` : '· SKIPPED'}
            </Text>
          ) : null}
        </Box>
        {mark ? (
          <Button key={`unmark-${m.id}`} plain dimColor onPress={() => void markMeeting($, m, day, null)}>
            ↺
          </Button>
        ) : (
          <Button key={`mskip-${m.id}`} plain dimColor onPress={() => void markMeeting($, m, day, 'skipped')}>
            ✕
          </Button>
        )}
      </Box>
      <Text dimColor={past || Boolean(mark)}>{m.link ? <Link href={m.link}>{title}</Link> : title}</Text>
      {!past && !mark ? (
        <Text mono size="caption" color={C.muted}>
          → {cut(m.cta, 70)}
        </Text>
      ) : null}
      {!mark ? (
        <Box flexDirection="row" gap={1} flexWrap="wrap">
          {needsPrep ? (
            <Button key={`mnext-${m.id}`} variant="primary" onPress={() => prepMeeting($, m, day)}>
              ▶ Prepare
            </Button>
          ) : (
            <Button key={`mnext-${m.id}`} variant="primary" onPress={() => void markMeeting($, m, day, 'done')}>
              ✓ Done · +{XP_PER_MEETING} XP
            </Button>
          )}
          {m.callUrl && !past ? (
            <Button key={`join-${m.id}`} plain onPress={() => void openLink($, m.callUrl)}>
              ↗ Join
            </Button>
          ) : null}
          {m.hasPrep ? (
            <Button key={`prep-open-${m.id}`} plain dimColor onPress={() => void openPrep($, m)}>
              ↗ Prep
            </Button>
          ) : null}
        </Box>
      ) : null}
    </Box>
  )
}

function drawMeetings(
  $: any,
  E: any,
  ms: MeetingsSnapshot | null,
  log: MeetingLog,
  isShowingPast: boolean,
  isShowingHandled: boolean,
  isBusy: boolean,
  textLen: number,
) {
  const { Box, Text, Button } = E
  if (!ms) return <Text dimColor>{isBusy ? 'Reading your calendar…' : 'No calendar read yet.'}</Text>
  const now = Date.now()
  const markOf = (m: MeetingItem) => log[meetingKey(ms.day, m)]
  const handled = ms.meetings.filter(m => markOf(m))
  const past = ms.meetings.filter(m => !markOf(m) && isPast(m, now))
  const upcoming = ms.meetings.filter(m => !markOf(m) && !isPast(m, now))
  const unprepared = upcoming.filter(m => !m.hasPrep && m.role !== 'broadcast')
  const doneCount = handled.filter(m => markOf(m)?.status === 'done').length
  const skippedCount = handled.length - doneCount
  return (
    <Box flexDirection="column" gap={1}>
      {ms.error ? (
        <Box flexDirection="column">
          <Text color={C.coral}>{cut(ms.error, 160)}</Text>
          <Button key="meetings-retry" plain onPress={() => void refreshMeetings($)}>
            Retry
          </Button>
        </Box>
      ) : null}
      {!ms.error && upcoming.length === 0 ? <Text color={C.green}>No more meetings today.</Text> : null}
      {upcoming.map(m => MeetingCard($, E, m, ms.day, textLen, now))}
      {past.length > 0 && (
        <Button key="toggle-past-meetings" plain dimColor onPress={() => void update($, showPastMeetings, v => !v)}>
          {isShowingPast ? '▾' : '▸'} {past.length} earlier today, not marked
        </Button>
      )}
      {isShowingPast && past.map(m => MeetingCard($, E, m, ms.day, textLen, now))}
      {handled.length > 0 && (
        <Button key="toggle-handled-meetings" plain dimColor onPress={() => void update($, showMeetingsHandled, v => !v)}>
          {isShowingHandled ? '▾' : '▸'} {doneCount} done{skippedCount ? ` · ${skippedCount} skipped` : ''}
        </Button>
      )}
      {isShowingHandled && handled.map(m => MeetingCard($, E, m, ms.day, textLen, now, markOf(m)))}
      <Box flexDirection="row" gap={1} flexWrap="wrap">
        {unprepared.length > 1 ? (
          <Button key="prep-day" variant="primary" onPress={() => askClaude($, prepDayPrompt(unprepared, ms.day))}>
            ▶ Prep my day ({unprepared.length})
          </Button>
        ) : null}
        <Button key="meetings-refresh" variant="secondary" onPress={() => void refreshMeetings($)}>
          {isBusy ? 'Reading calendar…' : 'Refresh calendar'}
        </Button>
      </Box>
    </Box>
  )
}

async function drawPanel($: any, e: any) {
  const E = $.ui.resolve(e) as any
  const { Box, Text, Button } = E
  const snap = await read($, snapshot)
  const isBusy = await read($, busy)
  const isShowingDone = await read($, showDone)
  const ms = await read($, meetings)
  const isMeetingsBusy = await read($, meetingsBusy)
  const isTodosOpen = await read($, todosOpen)
  const isMeetingsOpen = await read($, meetingsOpen)
  const isShowingPast = await read($, showPastMeetings)
  const isShowingHandled = await read($, showMeetingsHandled)
  const log = await read($, meetingLog)
  const pick = await read($, crewPick)
  const cols = Math.max(24, (e.props as any)?.bodyColumns ?? e.viewport?.columns ?? 60)
  const isWidget = (e.props as any)?.placement === 'widget'
  const textLen = Math.max(40, cols * 2 - 12)
  const now = Date.now()
  const pending = ms ? ms.meetings.filter(m => !log[meetingKey(ms.day, m)] && !isPast(m, now)) : []
  const nextMeeting = pending[0]
  const meetingsLeft = pending.length
  const g = gameOf(snap, log)

  if (isWidget) {
    return (
      <Box flexDirection="column">
        <Text bold>
          Lv {g.level} <Text color={C.coral}>{g.title}</Text> · 🔥 {g.streak}
        </Text>
        <Text dimColor>
          {snap && !snap.error ? `${g.open.length} to do · ${meetingsLeft} meetings · ${g.doneToday} done today` : 'To-dos loading'}
          {nextMeeting ? ` · next ${nextMeeting.startLabel} ${cut(nextMeeting.title, 24)}` : ''}
        </Text>
      </Box>
    )
  }

  const hasTodos = Boolean(snap && !snap.error)
  const todoRight = hasTodos ? (g.started ? `${g.started} IN PROGRESS` : `+${XP_PER_TODO} XP EACH`) : ''
  const meetRight = ms?.error && !ms.meetings.length
    ? 'CALENDAR ERROR'
    : nextMeeting
      ? `NEXT ${nextMeeting.startLabel}${isMeetingsOpen ? '' : ` · ${cut(nextMeeting.title, 18).toUpperCase()}`}`
      : ms
        ? 'DONE FOR TODAY'
        : ''

  return (
    <Box flexDirection="column" gap={1}>
      {/* The game: fed by both lists below */}
      {drawGame(E, g, meetingsLeft, pick, $)}

      {/* To do: open by default */}
      {SectionToggle(E, 'toggle-todos', `TO DO · ${hasTodos ? g.open.length : '…'}`, todoRight, isTodosOpen, () => void update($, todosOpen, v => !v))}
      {isTodosOpen && drawTodos($, E, snap, g, isShowingDone, textLen)}

      {/* Today's meetings: folded by default */}
      {SectionToggle(
        E,
        'toggle-meetings',
        `MEETINGS TODAY · ${ms ? meetingsLeft : '…'}`,
        meetRight,
        isMeetingsOpen,
        () => void update($, meetingsOpen, v => !v),
      )}
      {isMeetingsOpen && drawMeetings($, E, ms, log, isShowingPast, isShowingHandled, isMeetingsBusy, textLen)}

      {/* Footer */}
      <Box flexDirection="row" gap={1} flexWrap="wrap" marginTop={1}>
        <Button
          key="refresh"
          variant="secondary"
          onPress={() => {
            void refresh($)
            void refreshMeetings($)
          }}
        >
          {isBusy || isMeetingsBusy ? 'Refreshing…' : 'Refresh'}
        </Button>
        <Button key="edit" variant="secondary" onPress={() => void openTodoFile($)}>
          Edit list
        </Button>
        <Button
          key="daily"
          variant="primary"
          onPress={() =>
            askClaude(
              $,
              'Run the daily routine from CLAUDE.md now (pull first, then Gmail meetings, Notion, Jira CM, Slack, light lint, update todo.md, commit and push).',
            )
          }
        >
          Run daily
        </Button>
      </Box>
    </Box>
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'wiki',
      description: "To-do quests: your to-dos from todo.md and today's meetings with what to prepare",
    })
    const unpainted = lookProblems.find(line => line.startsWith("Desktop won't paint"))
    if (unpainted !== undefined) void $.ui.toast(unpainted)
    void $.theme.set(LOOK)
    void $.ui.open({ id: PANE, title: TITLE })
    // to-dos first (local file), then the calendar (a network call)
    void loadMeetingLog($)
    void loadCrewPick($)
    void refresh($).then(() => refreshMeetings($))
    return next(e)
  })

  on('command.run', { command: 'wiki' }, async $ => {
    await Promise.all([refresh($), refreshMeetings($)])
    const opened: any = await $.ui.open({ id: PANE, title: TITLE })
    const snap = await read($, snapshot)
    const report = `${snap ? textReport(snap, await read($, meetingLog)) : 'To-do: still loading, run /wiki again.'}\n\n${meetingsReport(await read($, meetings))}`
    return { text: report + (opened?.isPlaced ? '\n\n(To-do quests opened beside the chat.)' : '') }
  })

  // "open the (wiki) sidebar" in plain words (EN/IT) opens the pane, like /wiki
  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || !OPEN_ASK.test(e.text)) return next(e)
    await refresh($)
    const opened: any = await $.ui.open({ id: PANE, title: TITLE })
    const note = opened?.isPlaced
      ? 'The wiki-sidebar mod has just opened the to-do quests pane beside the chat. Confirm in one line; do not explain how to open it.'
      : 'The wiki-sidebar mod tried to open its pane, but no surface placed it. Say so in one line and suggest /wiki.'
    return next({ ...e, context: [...(e.context ?? []), note] })
  })

  // todo.md and prep notes change during a turn (the daily run, a prep): reload when it ends;
  // the calendar itself only when the last read is stale or from another day
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    void refresh($)
    const ms = await read($, meetings)
    const isStale = !ms || ms.day !== dayIn() || Date.now() - ms.loadedAt > MEETINGS_TTL_MS
    void refreshMeetings($, { onlyPrep: !isStale })
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => drawPanel($, e))
  on('ui.render', { component: 'CommandOutput', props: { command: 'wiki' } }, async ($, e) => drawPanel($, e))
}
