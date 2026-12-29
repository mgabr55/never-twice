import { describe, expect, mock, test } from 'claude-code/testing'
import { bareGlobs, quoted, refusedGlobs } from '../hooks/globs'

type Answer = { result: unknown; text?: string; isError?: true }

// `answers` is the computer: what each command prints when it really runs.
const start = async ($: any, on: any, answers: Record<string, Answer>) => {
  const ran: string[] = []
  mock.store(on)
  on('command.register', () => ({ value: { command: 'never-twice' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('tool.call', (_: unknown, e: { command: string }) => {
    ran.push(e.command)

    return answers[e.command] ?? { result: {}, text: 'done' }
  })
  await $.session.start({ cwd: '/shop', surface: 'terminal', isInteractive: true })

  return ran
}

const bash = ($: any, command: string) => $.tool.call({ tool: 'Bash', command })
const list = async ($: any) => (await $.command.run({ command: 'never-twice', args: '' })).text as string
const ok = (text: string): Answer => ({ result: {}, text })

const BARE = 'grep -rn --include=*.ts TODO src; git status --short'
const ANSWERS = { [BARE]: ok('zsh: no matches found: --include=*.ts\n M src/app.ts') }

describe('reading a command', () => {
  test('only words with a * ? or [ outside of quotes count', () => {
    expect(bareGlobs(`grep --include=*.ts "a*" 'b?' c\\* src/[ab].ts | wc -l`)).toEqual(['--include=*.ts', 'src/[ab].ts'])
    expect(bareGlobs('git log --format=%G? -3')).toEqual(['--format=%G?'])
    expect(bareGlobs('')).toEqual([])
  })

  test('the message counts only at the start of a line, and only for a word of this command', () => {
    expect(refusedGlobs('ls *.md', '(eval):1: no matches found: *.md')).toEqual(['*.md'])
    expect(refusedGlobs('ls *.md', 'zsh:3: no matches found: *.md')).toEqual(['*.md'])
    expect(refusedGlobs('ls *.md', 'the log says zsh: no matches found: *.md')).toEqual([])
    expect(refusedGlobs('cat old.log', 'zsh: no matches found: --include=*.ts')).toEqual([])
  })

  test('only the refused words get quotes', () => {
    expect(quoted(BARE, ['--include=*.ts'])).toBe(`grep -rn '--include=*.ts' TODO src; git status --short`)
  })
})

describe('a part that failed quietly', () => {
  test('Claude is told at once, and the output stays as it was', async ($, on) => {
    await start($, on, ANSWERS)
    const first = await bash($, BARE)

    expect(first.deny).toBe(undefined)
    expect(first.text).toContain('M src/app.ts')
    expect(first.context.join()).toContain('did not run')
    expect(first.context.join()).toContain('--include=*.ts')
  })

  test('next time it is stopped, with the quotes put in, also for other files', async ($, on) => {
    const ran = await start($, on, ANSWERS)
    await bash($, BARE)
    const other = await bash($, 'grep -rn --include=*.go func .')

    expect(other.deny).toContain(`grep -rn '--include=*.go' func .`)
    expect(ran).toEqual([BARE])
    expect(await list($)).toContain('1 repeated mistake stopped')
  })

  test('the quoted command runs, and does not end the lesson', async ($, on) => {
    const ran = await start($, on, ANSWERS)
    await bash($, BARE)
    const right = `grep -rn '--include=*.go' func .`
    expect((await bash($, right)).deny).toBe(undefined)
    expect((await bash($, 'grep -rn --include=*.go func .')).deny).toContain('With quotes')
    expect(ran).toEqual([BARE, right])
  })

  test('sent once more it runs, and when zsh takes it the lesson ends', async ($, on) => {
    const ran = await start($, on, ANSWERS)
    const again = 'grep -rn --include=*.go func .'
    await bash($, BARE)
    await bash($, again)
    await bash($, again)
    await bash($, 'grep -rn --include=*.md x .')

    expect(ran).toEqual([BARE, again, 'grep -rn --include=*.md x .'])
  })

  test('a plain file pattern without a match is told, but never stopped later', async ($, on) => {
    const ran = await start($, on, { 'ls *.md; pwd': ok('zsh: no matches found: *.md\n/shop') })
    expect((await bash($, 'ls *.md; pwd')).context.join()).toContain('*.md')
    expect((await bash($, 'ls *.md')).deny).toBe(undefined)
    expect(ran).toEqual(['ls *.md; pwd', 'ls *.md'])
  })

  test('without the message nothing changes, and clear forgets it', async ($, on) => {
    await start($, on, ANSWERS)
    expect((await bash($, 'ls *.ts')).context).toBe(undefined)
    await bash($, BARE)
    expect(await list($)).toContain('--include=')
    await ($ as any).command.run({ command: 'never-twice', args: 'clear' })
    expect(await list($)).toContain('nothing learned yet')
  })
})
