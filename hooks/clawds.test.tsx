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

test('the level card is one short drawing: no crew names, nothing to press (desktop)', async ($, on) => {
  const files = { [TODO]: ['# To-do', ...done(20)].join('\n') }
  engine(on, files, [])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svgs: any[] = await ui.findAll({ type: 'Svg' })
  const cards = svgs.filter(s => String(s.props?.alt).startsWith('Level'))
  expect(cards.length).toBe(1)
  expect(svgs.some(s => String(s.props?.alt).startsWith('Now'))).toBe(true) // the day line's NOW marker
  const card = cards[0]?.props
  expect(card?.alt).toContain('Level 6')
  expect(card?.alt).toContain('Crew: 6 of 40 unlocked')
  expect(card?.source).toContain('CREW')
  // short: at most a quarter of a tall sidebar at its design width
  expect(Number(card?.source.match(/viewBox="0 0 \d+ (\d+)"/)?.[1])).toBeLessThanOrEqual(140)
  for (const name of ['Shipwright', 'SHIPWRIGHT', 'Swordsman', 'SWORDSMAN', 'NEXT:']) expect(card?.source).not.toContain(name)
  expect(card?.alt).not.toContain('Shipwright')
  const buttons: any[] = await ui.findAll({ type: 'Button' })
  expect(buttons.some(b => String(b.key).startsWith('crew-'))).toBe(false)
  expect(await ui.find({ type: 'Progress' })).toBeUndefined()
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
  expect(toasts.some(t => t === 'Level 3! New crew mate unlocked')).toBe(true)
  await ui.unmount()
})
