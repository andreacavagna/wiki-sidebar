import { expect, test } from 'claude-code/testing'

const V = '/Users/andreacavagna/Documents/LLM-Wiki'
const TODO = `${V}/todo.md`
const done = (n: number) =>
  Array.from({ length: n }, (_, i) => `- [x] [Done item ${i}](https://claude.ai/artifact/done${i}) ✅ 2026-11-0${(i % 9) + 1}`)

const PANE = {
  plugin: 'wiki-sidebar',
  component: 'Pane',
  requestId: 'wiki-sidebar',
  props: { title: 'To-do quests', isFocused: false, bodyColumns: 44, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

function engine(on: any, files: Record<string, string>, toasts: string[]) {
  on('command.register', () => ({ value: { command: 'wiki' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', (_: any, e: any) => {
    toasts.push(String(e.text ?? e.message ?? JSON.stringify(e)))
    return { value: undefined }
  })
  on('theme.set', () => ({ value: { isDrawn: true } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('fs.exists', (_: any, e: any) => ({ value: e.path in files }))
  on('fs.read', (_: any, e: any) => ({ value: files[e.path] ?? '' }))
  on('fs.write', (_: any, e: any) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }))
}

test('the crew grid shows each unlocked Clawd and its number puts it on the card (desktop)', async ($, on) => {
  const files = { [TODO]: ['# To-do', ...done(20)].join('\n') }
  engine(on, files, [])
  const stored: Record<string, unknown> = {}
  on('store.get', (_: any, e: any) => ({ value: stored[e.key] }))
  on('store.set', (_: any, e: any) => {
    stored[e.key] = e.value
    return { value: undefined }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svgs: any[] = await ui.findAll({ type: 'Svg' })
  const hero = () => ui.findAll({ type: 'Svg' }).then((all: any[]) => all[0]?.props?.alt ?? '')
  expect(svgs[0]?.props?.alt).toContain('Level 6')
  expect(svgs[0]?.props?.alt).toContain('Crew: 6 of 40 unlocked')
  expect(svgs[0]?.props?.source).toContain('CREW')
  // the crew grid: 6 unlocked crew mates and 3 locked previews, each its own drawing
  expect(svgs.length).toBe(1 + 6 + 3)
  expect(svgs[6]?.props?.alt).toBe('Shipwright, level 6')
  expect(svgs[7]?.props?.alt).toBe('Locked until level 7')
  expect(await ui.find({ type: 'Button', key: 'crew-7' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /31 MORE CREW MATES/ }))?.text).toContain('31')
  expect(await ui.find({ type: 'Button', text: /ON DECK/ })).toBeUndefined()
  // press a crew mate's number to put it on the card; press again to go back to the latest
  expect(await ui.find({ type: 'Text', text: '●6' })).toBeDefined()
  await ui.press({ key: 'crew-3' })
  expect(await ui.find({ type: 'Text', text: '●3' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '●6' })).toBeUndefined()
  expect(await hero()).toContain('On deck: Lookout')
  expect(stored.crewPick).toBe(3)
  await ui.press({ key: 'crew-3' })
  expect(await hero()).toContain('On deck: Shipwright')
  await ui.unmount()
})

test('crossing a level toasts the new Clawd (terminal)', async ($, on) => {
  const files = {
    [TODO]: ['# To-do', '- [/] [Ping Hamza](https://tripadvisor.enterprise.slack.com/team/U1)', ...done(4)].join('\n'),
  }
  const toasts: string[] = []
  engine(on, files, toasts)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const key = (await ui.findAll({ type: 'Button' })).find((b: any) => String(b.key).startsWith('next-'))?.key ?? ''
  await ui.press({ key })
  expect(toasts.some(t => t.includes('Level 3! New crew mate: Lookout'))).toBe(true)
  await ui.unmount()
})
