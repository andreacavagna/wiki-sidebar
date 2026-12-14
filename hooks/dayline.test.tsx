import { expect, test } from 'claude-code/testing'

const V = '/Users/andreacavagna/Documents/LLM-Wiki'
const TODO = `${V}/todo.md`
const SEED = [
  '# To-do',
  '- [ ] [Reply on the governance thread](https://tripadvisor.enterprise.slack.com/team/U1)',
  '- [ ] [Write the decom PRD](https://app.notion.com/p/41a1237c10bf815bb20fcaab8f7457be)',
].join('\n')

const at = (mins: number) => new Date(Date.now() + mins * 60_000).toISOString()
const ME = { email: 'me@example.com', self: true, responseStatus: 'accepted' }
const PEER = { email: 'peer@example.com', displayName: 'Peer', responseStatus: 'accepted' }
const EVENTS = {
  events: [
    { id: 'far', summary: 'Cycle planning', start: { dateTime: at(240) }, end: { dateTime: at(270) }, organizer: { self: true }, attendees: [ME, PEER, { ...PEER, email: 'p2@example.com' }] },
  ],
}

const PANE = {
  plugin: 'wiki-sidebar',
  component: 'Pane',
  requestId: 'wiki-sidebar',
  props: { title: 'To-do quests', isFocused: false, bodyColumns: 44, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

function engine(on: any, files: Record<string, string>) {
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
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
  on('mcp.call', () => ({ value: { content: [{ type: 'text', text: JSON.stringify(EVENTS) }], isError: false } }))
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`with no meeting in the next hour the first to-do is NEXT; the NOW marker sits above it; ✕ on a row skips it (${surface})`, async ($, on) => {
    const files: Record<string, string> = { [TODO]: SEED }
    engine(on, files)
    await $.session.start({ cwd: '/', surface, isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface })

    const nexts = (await ui.findAll({ type: 'Button' })).filter((b: any) => String(b.key).startsWith('next-'))
    expect(nexts.length).toBe(1) // the only primary button on the line
    expect(await ui.find({ type: 'Button', key: 'mnext-far' })).toBeUndefined() // the meeting four hours out is a row
    expect((await ui.find({ type: 'Text', text: /Cycle planning/ }))?.text).toContain('Cycle')
    expect((await ui.find({ type: 'Text', text: /NEXT/ }))?.text).toContain('NEXT')

    // desktop draws the NOW marker as a small drawing; the terminal falls back to text
    if (surface === 'desktop') {
      const svgs: any[] = await ui.findAll({ type: 'Svg' })
      expect(svgs.some(s => String(s.props?.alt).startsWith('Now'))).toBe(true)
    } else {
      expect((await ui.find({ type: 'Text', text: /NOW/ }))?.text).toContain('NOW')
    }

    // ✕ on the row skips that to-do in todo.md
    const skip = (await ui.findAll({ type: 'Button' })).find((b: any) => String(b.key).startsWith('row-skip-') && !String(b.key).endsWith('far'))
    await ui.press({ key: skip?.key ?? '' })
    expect(files[TODO]).toContain('- [-] [Write the decom PRD]')
    await ui.unmount()
  })
}
