import { expect, test } from 'claude-code/testing'

const V = '/Users/andreacavagna/Documents/LLM-Wiki'
const TODO = `${V}/todo.md`

const SEED = [
  '# To-do',
  '- [ ] [Send David the Michelin doc](https://tripadvisor.enterprise.slack.com/team/UMZ4WFWBT) · Andrea x David, 17 Nov',
  '- [x] [Old artifact](https://claude.ai/artifact/abc) ✅ 2026-11-18',
].join('\n')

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

for (const surface of ['terminal', 'desktop'] as const) {
  test(`Start opens the to-do in its own chat with its text, link and source; this chat gets nothing; done ones have none (${surface})`, async ($, on) => {
    const files: Record<string, string> = { [TODO]: SEED }
    const prompts: any[] = []
    const sessions: any[] = []
    on('tool.call', (_: any, e: any) => {
      sessions.push(e)
      return { result: 'started', text: 'Session started' }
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
    on('prompt.submit', (_: any, e: any) => {
      prompts.push(e)
      return { text: e.text }
    })
    await $.session.start({ cwd: '/', surface, isInteractive: true })

    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'toggle-done' })
    const starts = (await ui.findAll({ type: 'Button' })).filter((b: any) => String(b.key).startsWith('next-'))
    expect(starts.length).toBe(1)

    await ui.press({ key: starts[0]?.key ?? '' })
    expect(prompts.length).toBe(0) // this chat gets nothing
    expect(sessions.length).toBe(1)
    expect(sessions[0].tool).toBe('mcp__ccd_session__start_session')
    expect(sessions[0].initiation).toBe('user_asked')
    expect(sessions[0].context).toBe('fresh')
    expect(sessions[0].use_worktree).toBe(false)
    expect(sessions[0].model).toBe('sonnet')
    expect(sessions[0].title).toContain('To-do: Send David the Michelin doc')
    expect(sessions[0].prompt).toContain(
      'Start working on: Send David the Michelin doc (https://tripadvisor.enterprise.slack.com/team/UMZ4WFWBT) · Andrea x David, 17 Nov',
    )
    expect(sessions[0].prompt).toContain('drafts only')
    expect(files[TODO]).toBe(SEED.replace('- [ ] [Send David', '- [/] [Send David')) // Start marks it in progress, never done
    await ui.unmount()
  })

  test(`if the app refuses a new chat, Start copies the prompt, sends nothing to this chat and leaves the to-do open when nothing was copied (${surface})`, async ($, on) => {
    const files: Record<string, string> = { [TODO]: SEED }
    const prompts: any[] = []
    const copies: any[] = []
    let copyOk = true
    on('tool.call', () => ({ deny: 'refused' }))
    on('ui.copy', (_: any, e: any) => {
      copies.push(e)
      return { value: { isCopied: copyOk } }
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
    on('prompt.submit', (_: any, e: any) => {
      prompts.push(e)
      return { text: e.text }
    })
    await $.session.start({ cwd: '/', surface, isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'toggle-done' })
    const key = ((await ui.findAll({ type: 'Button' })).find((b: any) => String(b.key).startsWith('next-')) as any)?.key ?? ''

    await ui.press({ key })
    expect(prompts.length).toBe(0)
    expect(copies.length).toBe(1)
    expect(copies[0].text).toContain('Start working on: Send David the Michelin doc')
    expect(files[TODO]).toContain('- [/] [Send David') // copied, so it counts as started

    // nothing copied either: the to-do stays as it was
    files[TODO] = SEED
    copyOk = false
    await ui.press({ key: 'refresh' }).catch(() => {})
    await ui.press({ key })
    expect(prompts.length).toBe(0)
    await ui.unmount()
  })
}
