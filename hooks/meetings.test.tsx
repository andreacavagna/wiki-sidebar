import { expect, test } from 'claude-code/testing'

const V = '/Users/andreacavagna/Documents/LLM-Wiki'
const TODO = `${V}/todo.md`
const SEED = '# To-do\n- [ ] [Send David the Michelin doc](https://tripadvisor.enterprise.slack.com/team/UMZ4WFWBT) · 17 Nov'

const at = (mins: number) => new Date(Date.now() + mins * 60_000).toISOString()
const ME = { email: 'me@example.com', self: true, responseStatus: 'accepted' }
const ROOM = { email: 'room@resource.calendar.google.com', resource: true, displayName: 'Room' }

const EVENTS = {
  events: [
    {
      id: 'past1',
      summary: 'Earlier sync',
      start: { dateTime: at(-120) },
      end: { dateTime: at(-90) },
      attendees: [ME, { email: 'a@example.com' }, { email: 'b@example.com' }],
      organizer: { email: 'a@example.com' },
      eventType: 'DEFAULT',
    },
    {
      id: 'oneone',
      summary: '1:1 Andrea / Ale',
      start: { dateTime: at(60) },
      end: { dateTime: at(90) },
      attendees: [ME, ROOM, { email: 'ale@example.com', displayName: 'Ale' }],
      organizer: { email: 'ale@example.com' },
      htmlLink: 'https://www.google.com/calendar/event?eid=oneone',
      conferenceUrl: 'https://meet.google.com/abc-defg-hij',
      recurringEventId: 'series1',
      eventType: 'DEFAULT',
    },
    {
      id: 'training',
      summary: 'Tags back office training',
      description: '<p>Agenda: what changed</p><p>Open https://backoffice.example.com</p>',
      start: { dateTime: at(120) },
      end: { dateTime: at(150) },
      attendees: [{ ...ME, organizer: true }, { email: 'x@example.com' }, { email: 'y@example.com' }],
      organizer: { email: 'me@example.com', self: true },
      htmlLink: 'https://www.google.com/calendar/event?eid=training',
      eventType: 'DEFAULT',
    },
    {
      id: 'declined',
      summary: 'JE Daily',
      start: { dateTime: at(180) },
      end: { dateTime: at(195) },
      attendees: [{ ...ME, responseStatus: 'declined' }, { email: 'z@example.com' }],
      eventType: 'DEFAULT',
    },
    {
      id: 'lunch',
      summary: 'Pausa pranzo',
      start: { dateTime: at(200) },
      end: { dateTime: at(260) },
      eventType: 'OUT_OF_OFFICE',
    },
  ],
}

const PANE = {
  plugin: 'wiki-sidebar',
  component: 'Pane',
  requestId: 'wiki-sidebar',
  props: {
    title: 'To-do quests',
    isFocused: false,
    bodyColumns: 44,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

type Opts = { sessions?: any[]; copies?: any[]; refuse?: boolean; rejectModel?: boolean }

function engine(on: any, files: Record<string, string>, prompts: any[], calls: any[], store: Record<string, unknown> = {}, o: Opts = {}) {
  // Prepare starts a separate chat through the app's start_session tool; a refusal falls back to the clipboard
  on('tool.call', (_: any, e: any) => {
    o.sessions?.push(e)
    if (o.refuse) return { deny: 'refused' }
    if (o.rejectModel && e.model) return { deny: 'unknown model' }
    return { result: 'started', text: 'Session started' }
  })
  on('ui.copy', (_: any, e: any) => {
    o.copies?.push(e)
    return { value: { isCopied: true } }
  })
  on('store.get', (_: any, e: any) => ({ value: store[e.key] }))
  on('store.set', (_: any, e: any) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  on('command.register', () => ({ value: { command: 'wiki' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('theme.set', () => ({ value: { isDrawn: true } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('fs.exists', (_: any, e: any) => ({ value: e.path in files }))
  on('fs.read', (_: any, e: any) => ({ value: files[e.path] ?? '' }))
  on('fs.write', (_: any, e: any) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('tool.list', () => ({ value: [{ name: 'mcp__cal__list_events', description: 'Returns events', mcp: true }] }))
  on('mcp.call', (_: any, e: any) => {
    calls.push(e)
    return { value: { content: [{ type: 'text', text: JSON.stringify(EVENTS) }], isError: false } }
  })
  on('turn.complete', () => ({ text: '' }))
  on('prompt.submit', (_: any, e: any) => {
    prompts.push(e)
    return { text: e.text }
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`to-dos and meetings share one day line, open by default; it folds from its header (${surface})`, async ($, on) => {
    const files: Record<string, string> = { [TODO]: SEED }
    const prompts: any[] = []
    const calls: any[] = []
    engine(on, files, prompts, calls)
    await $.session.start({ cwd: '/', surface, isInteractive: true })

    const ui = await $.ui.mount({ ...PANE, surface })
    // both lists show at once: to-dos and today's meetings
    expect((await ui.find({ type: 'Text', text: /Send David/ }))?.text).toContain('Send David')
    expect((await ui.find({ type: 'Button', key: 'toggle-today' }))?.text).toContain('▾')
    expect((await ui.find({ type: 'Text', text: /2 MEETINGS · 1 TO DO/ }))?.text).toContain('2 MEETINGS')
    // the meeting an hour away is NEXT, expanded with its call to action; the others are one-line rows
    expect((await ui.find({ type: 'Text', text: /NEXT/ }))?.text).toContain('IN')
    expect((await ui.find({ type: 'Text', text: /1:1 Andrea/ }))?.text).toContain('Ale')
    expect((await ui.find({ type: 'Text', text: /Tags back office training/ }))?.text).toContain('training')
    expect(await ui.find({ type: 'Text', text: /JE Daily/ })).toBeUndefined() // declined
    expect(await ui.find({ type: 'Text', text: /Pausa pranzo/ })).toBeUndefined() // out of office
    expect(await ui.find({ type: 'Text', text: /Earlier sync/ })).toBeUndefined() // past, folded
    expect((await ui.find({ type: 'Text', text: /1:1 with Ale/ }))?.text).toContain('bring updates')
    expect(await ui.find({ type: 'Text', text: /You host/ })).toBeUndefined() // a row has no call to action
    await ui.press({ key: 'row-up-training' }) // ↑ makes it NEXT
    expect((await ui.find({ type: 'Text', text: /You host/ }))?.text).toContain('agenda')
    expect(calls[0]?.server).toBe('cal')
    expect(calls[0]?.tool).toBe('list_events')

    await ui.press({ key: 'toggle-past-meetings' })
    expect((await ui.find({ type: 'Text', text: /Earlier sync/ }))?.text).toContain('Earlier')

    // the whole line folds from its header
    await ui.press({ key: 'toggle-today' })
    expect(await ui.find({ type: 'Text', text: /Send David/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /1:1 Andrea/ })).toBeUndefined()
    expect((await ui.find({ type: 'Button', key: 'toggle-today' }))?.text).toContain('▸')
    await ui.unmount()
  })

  test(`Prepare sends the meeting, its call to action and the prep note path; a note on disk shows Open prep (${surface})`, async ($, on) => {
    const files: Record<string, string> = { [TODO]: SEED }
    const prompts: any[] = []
    const calls: any[] = []
    const store: Record<string, unknown> = {}
    const sessions: any[] = []
    engine(on, files, prompts, calls, store, { sessions })
    await $.session.start({ cwd: '/', surface, isInteractive: true })

    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'row-up-training' })
    await ui.press({ key: 'mnext-training' })
    // Prepare runs in its own chat: this chat gets nothing
    expect(prompts.length).toBe(0)
    expect(sessions.length).toBe(1)
    expect(sessions[0].tool).toBe('mcp__ccd_session__start_session')
    expect(sessions[0].initiation).toBe('user_asked')
    expect(sessions[0].context).toBe('fresh')
    expect(sessions[0].use_worktree).toBe(false)
    expect(sessions[0].model).toBe('sonnet')
    expect(sessions[0].title).toContain('Prep: Tags back office training')
    const text: string = sessions[0].prompt
    expect(text).toContain('Meeting: Tags back office training')
    expect(text).toContain('my role: host')
    expect(text).toContain('Agenda: what changed')
    expect(text).toMatch(/meeting-prep\/\d{4}-\d{2}-\d{2}-tags-back-office-training\.md/)
    expect(text).toContain('Read-only on Notion, Jira, Slack and Gmail')

    // the prep note appears; at the end of the turn the card switches to Open prep
    const path = text.match(/meeting-prep\/[\w-]+\.md/)?.[0] ?? ''
    files[`${V}/${path}`] = '# prep'
    await $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: 't1' })
    expect((await ui.find({ type: 'Button', key: 'prep-open-training' }))?.text).toContain('Prep')
    expect(calls.length).toBe(1) // the calendar is not re-read within 15 minutes

    // prep done, the same button now closes the meeting for XP; ✕ skips another; both can be undone
    expect((await ui.find({ type: 'Button', key: 'mnext-training' }))?.text).toContain('Done')
    await ui.press({ key: 'mnext-training' })
    expect(await ui.find({ type: 'Text', text: /Tags back office training/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /1 MEETING · 1 TO DO/ }))?.text).toContain('1 MEETING')
    await ui.press({ key: 'mskip-oneone' })
    expect((await ui.find({ type: 'Button', text: /1 meeting done · 1 skipped/ }))?.key).toBe('toggle-handled-meetings')
    const stored: any = store.meetingLog
    expect(Object.values(stored).map((x: any) => x.status).sort()).toEqual(['done', 'skipped'])
    await ui.press({ key: 'toggle-handled-meetings' })
    await ui.press({ key: 'unmark-oneone' })
    expect((await ui.find({ type: 'Text', text: /1:1 Andrea/ }))?.text).toContain('Ale')
    await ui.unmount()
  })

  test(`if the app refuses a new chat, Prepare copies the prompt and still sends nothing to this chat (${surface})`, async ($, on) => {
    const files: Record<string, string> = { [TODO]: SEED }
    const prompts: any[] = []
    const sessions: any[] = []
    const copies: any[] = []
    engine(on, files, prompts, [], {}, { sessions, copies, refuse: true })
    await $.session.start({ cwd: '/', surface, isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'row-up-training' })
    await ui.press({ key: 'mnext-training' })
    expect(prompts.length).toBe(0)
    expect(copies.length).toBe(1)
    expect(copies[0].text).toContain('Meeting: Tags back office training')
    await ui.unmount()
  })

  test(`an app that rejects the model hint still starts the chat without it; Prep my day is one chat for all (${surface})`, async ($, on) => {
    const files: Record<string, string> = { [TODO]: SEED }
    const prompts: any[] = []
    const sessions: any[] = []
    engine(on, files, prompts, [], {}, { sessions, rejectModel: true })
    await $.session.start({ cwd: '/', surface, isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'prep-day' })
    expect(prompts.length).toBe(0)
    expect(sessions.length).toBe(2) // with the model hint, then without
    expect(sessions[0].model).toBe('sonnet')
    expect(sessions[1].model).toBeUndefined()
    expect(sessions[1].prompt).toContain('remaining meetings today')
    expect(sessions[1].prompt).toContain('Tags back office training')
    expect(sessions[1].prompt).toContain('1:1 Andrea / Ale')
    await ui.unmount()
  })
}
