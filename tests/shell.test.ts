import { describe, expect, mock, test } from 'claude-code/testing'
import { mistakeIn, repairOf } from '../hooks/lessons'
import { hidesItsEnd, partsOf } from '../hooks/shell'

const programs = (command: string, tool = 'Bash') => partsOf(command, tool).map(part => part.program)

describe('taking a command apart', () => {
  test('every command of a line is seen', async () => {
    expect(programs('cd /x && ls -la; git log -5 | head -3')).toEqual(['cd', 'ls', 'git', 'head'])
    expect(programs('a || b & c\nd')).toEqual(['a', 'b', 'c', 'd'])
    expect(programs('X=1 sudo timeout -k 5 60s node a.js 2>&1 | tail')).toEqual(['node', 'tail'])
    expect(programs('echo $(git log)')).toEqual(['echo', 'git'])
    expect(programs('bash -lc "cd /x && git log"')).toEqual(['bash', 'cd', 'git'])
    expect(programs('if true; then git log; fi')).toEqual(['true', 'git', 'fi'])
  })

  test('text in quotes, here-documents and remarks is not a command', async () => {
    expect(partsOf('git commit -m "use --onelin; then git log" -q', 'Bash')[0]?.words).toEqual(['git', 'commit', '-m', 'use --onelin; then git log', '-q'])
    expect(programs('cat > a.sh <<\'EOF\'\ngit log --onelin\nEOF\nnode a.js')).toEqual(['cat', 'node'])
    expect(programs('cat <<EOF')).toEqual(['cat'])
    expect(programs('ls # git log --onelin\npwd')).toEqual(['ls', 'pwd'])
    expect(programs('grep x <<< "git log"; pwd')).toEqual(['grep', 'pwd'])
    expect(programs('Set-Content a.txt @"\ngit log --onelin; x\n"@; git status', 'PowerShell')).toEqual(['Set-Content', 'git'])
  })

  test('paths, unfinished quotes and empty lines do no harm', async () => {
    expect(partsOf('& "C:\\Program Files\\x.exe" --a', 'PowerShell')[0]?.program).toBe('C:\\Program Files\\x.exe')
    expect(programs('git log "unfinished')).toEqual(['git'])
    expect(programs('git \\\n log')).toEqual(['git'])
    for (const odd of ['', ' ', ';;&&||', '"', '\\', '<<', '@"', '#', '((', 'cat <<EOF\n', 'timeout', 'bash -c']) partsOf(odd, 'Bash')
  })

  test('a line that ends with echo $? hides its end code', async () => {
    expect(hidesItsEnd('git log --onelin; echo "exit=$?"')).toBe(true)
    expect(hidesItsEnd('git log --onelin; echo done')).toBe(false)
    expect(hidesItsEnd('git log --onelin && echo $?')).toBe(false)
  })
})

describe('what is a mistake', () => {
  test('the program that got the wrong option is named', async () => {
    expect(mistakeIn('ls -la && git log --onelin', 'Bash', 'total 3\nfatal: unrecognized argument: --onelin')).toEqual({ error: 'fatal: unrecognized argument: --onelin', bad: '--onelin', program: 'git' })
    expect(mistakeIn('cargo build --relese', 'Bash', "error: unexpected argument '--relese' found")?.bad).toBe('--relese')
    expect(mistakeIn('node --colr a.js', 'Bash', 'node: bad option: --colr')?.bad).toBe('--colr')
    expect(mistakeIn('pip install --foo x', 'Bash', 'no such option: --foo')?.bad).toBe('--foo')
    expect(mistakeIn('git lgo', 'Bash', "git: 'lgo' is not a git command. See 'git --help'.")?.bad).toBe('lgo')
    expect(mistakeIn('cd /x && pyhton a.py', 'Bash', 'bash: pyhton: command not found')?.bad).toBe('pyhton')
  })

  test('the missing program is the one the error names', async () => {
    expect(mistakeIn('cmd /c build.cmd', 'PowerShell', "cmd : 'build.cmd' is not recognized as an internal or external command,")?.bad).toBe(undefined)
    expect(mistakeIn('gti log', 'PowerShell', "gti : The term 'gti' is not recognized as the name of a cmdlet")?.bad).toBe('gti')
  })

  test('when two programs got the same word and the error does not say which, nobody is blamed', async () => {
    expect(mistakeIn('foo --all && bar --all', 'Bash', 'unknown option --all')?.bad).toBe(undefined)
    expect(mistakeIn('foo --all && bar --all', 'Bash', 'bar: unknown option --all')?.program).toBe('bar')
  })

  test('what tests and builds print is not a mistake in the command', async () => {
    expect(mistakeIn('npm test', 'Bash', 'Error: ENOENT: no such file or directory, open a.txt')).toBe(undefined)
    expect(mistakeIn('cd /x && pytest -q', 'Bash', 'E  syntax error near x\nusage: tool [x]')).toBe(undefined)
    expect(mistakeIn('npm run biuld', 'Bash', 'npm error Missing script: "biuld"')?.error).toContain('Missing script')
    expect(mistakeIn('python scirpts/a.py', 'Bash', "python: can't open file 'scirpts/a.py': [Errno 2] No such file or directory")?.error).toContain('No such file')
  })
})

describe('what is a repair', () => {
  const option = { command: 'ls && git log --onelin -5', bad: '--onelin', program: 'git' }

  test('only the part that does the same without the wrong word', async () => {
    expect(repairOf(option, 'cd /y && git log --oneline -5 && pwd', 'Bash')).toBe('git log --oneline -5')
    expect(repairOf(option, 'git status', 'Bash')).toBe(undefined)
    expect(repairOf(option, 'git log --help', 'Bash')).toBe(undefined)
    expect(repairOf(option, 'git log --onelin -20', 'Bash')).toBe(undefined)
    expect(repairOf(option, 'ls', 'Bash')).toBe(undefined)
  })

  test('a misspelt program or subcommand is repaired by one spelled much alike', async () => {
    expect(repairOf({ command: 'gti status', bad: 'gti', program: 'gti' }, 'git status', 'Bash')).toBe('git status')
    expect(repairOf({ command: 'gti status', bad: 'gti', program: 'gti' }, 'ls -la', 'Bash')).toBe(undefined)
    expect(repairOf({ command: 'cmd /c a.bat', bad: 'cmd', program: 'cmd' }, 'cat a.bat', 'Bash')).toBe(undefined)
    expect(repairOf({ command: 'python a.py', bad: 'python', program: 'python' }, 'python3 a.py', 'Bash')).toBe('python3 a.py')
    expect(repairOf({ command: 'git lgo', bad: 'lgo', program: 'git' }, 'git log -3', 'Bash')).toBe('git log -3')
    expect(repairOf({ command: 'git lgo', bad: 'lgo', program: 'git' }, 'git status', 'Bash')).toBe(undefined)
  })
})

type Answer = { result: unknown; text?: string; isError?: true }

const start = async ($: any, on: any, answers: Record<string, Answer>, isBroken = false) => {
  const ran: string[] = []
  if (!isBroken) mock.store(on)
  else for (const event of ['store.get', 'store.set', 'store.keys'])
    on(event, () => {
      throw new Error('broken')
    })
  on('command.register', () => ({ value: { command: 'never-twice' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('tool.call', (_: unknown, e: { command: string }) => {
    ran.push(e.command)

    return answers[e.command] ?? { result: {}, text: 'done' }
  })
  await $.session.start({ cwd: '/shop', surface: 'terminal', isInteractive: true })

  return ran
}
const ERROR = 'fatal: unrecognized argument: --onelin'
const WRONG = 'git log --onelin -5'
const RIGHT = 'git log --oneline -5'
const fails: Record<string, Answer> = { [WRONG]: { result: ERROR, text: ERROR, isError: true } }
const bash = ($: any, command: string) => $.tool.call({ tool: 'Bash', command })
const list = async ($: any) => (await $.command.run({ command: 'never-twice', args: '' })).text as string

describe('in longer lines', () => {
  test('a known mistake is stopped wherever it stands', async ($, on) => {
    const ran = await start($, on, fails)
    await bash($, WRONG)
    await bash($, RIGHT)
    for (const line of [`ls; ${WRONG}`, `cd /x && ls -la && ${WRONG}`, `${WRONG} | head -3`, `timeout 60 ${WRONG} 2>&1`, `bash -c "${WRONG}"`, `cd /x\nls\n${WRONG}; echo "exit=$?"`])
      expect((await bash($, line)).deny).toContain(RIGHT)

    expect(ran).toEqual([WRONG, RIGHT])
  })

  test('a line that only mentions the mistake runs', async ($, on) => {
    const ran = await start($, on, fails)
    await bash($, WRONG)
    await bash($, RIGHT)
    for (const line of ['git commit -m "git log --onelin was wrong"', 'grep -rn -e --onelin .', `cat > a.md <<EOF\n${WRONG}\nEOF`, `echo "${WRONG}"`])
      expect((await bash($, line)).deny).toBe(undefined)

    expect(ran.length).toBe(6)
  })

  test('a mistake behind echo $? is learned, and does not end a lesson', async ($, on) => {
    const hidden = `ls; ${WRONG}; echo "exit=$?"`
    await start($, on, { [hidden]: { result: {}, text: `a.txt\n${ERROR}\nexit=128` } })
    await bash($, hidden)
    await bash($, `cd /x && ${RIGHT}`)
    expect(await list($)).toContain('right: ' + RIGHT)
    expect((await bash($, hidden)).deny).toContain(RIGHT)
    await bash($, hidden)

    expect(await list($)).toContain('1 lesson,')
  })

  test('after the repair the same mistake is stopped again, not let through', async ($, on) => {
    const ran = await start($, on, fails)
    await bash($, WRONG)
    await bash($, RIGHT)
    expect((await bash($, WRONG)).deny).toContain(RIGHT)
    await bash($, RIGHT)
    expect((await bash($, WRONG)).deny).toContain(RIGHT)

    expect(ran).toEqual([WRONG, RIGHT, RIGHT])
  })

  test('asking whether a missing program is there by now is never stopped', async ($, on) => {
    const gone: Answer = { result: '', text: 'bash: zig: command not found', isError: true }
    const ran = await start($, on, { 'zig cc a.c': gone })
    await bash($, 'zig cc a.c')
    await bash($, 'zig cc a.c')
    for (const line of ['zig version', 'which zig; zig cc b.c', 'command -v zig && zig cc b.c']) {
      await bash($, 'zig cc a.c')
      expect((await bash($, line)).deny).toBe(undefined)
    }
    expect(ran).toContain('zig version')
  })

  test('PowerShell lines are taken apart too', async ($, on) => {
    const bad = 'Set-Location C:\\x; git log --onelin -5'
    await start($, on, { [bad]: { result: ERROR, text: ERROR, isError: true } })
    const run = (command: string) => $.tool.call({ tool: 'PowerShell', command } as any) as any
    await run(bad)
    await run(RIGHT)

    expect((await run('Get-ChildItem; git log --onelin')).deny).toContain(RIGHT)
  })
})

describe('many at once', () => {
  test('mistakes made at the same moment are all kept', async ($, on) => {
    const names = ['aaa', 'bbb', 'ccc', 'ddd', 'eee', 'fff']
    const text = (name: string) => `${name}: unknown option --x${name}`
    await start($, on, Object.fromEntries(names.map(name => [`${name} --x${name}`, { result: '', text: text(name), isError: true }])))
    await Promise.all(names.map(name => bash($, `${name} --x${name}`)))

    expect(await list($)).toContain('6 lessons')
  })

  test('lessons of an older version are moved, without a repair that is none', async ($, on) => {
    const old = (over: object) => ({ id: 'x', tool: 'Bash', folder: '/shop', wrong: WRONG, error: ERROR, bad: '--onelin', right: RIGHT, fails: 1, stopped: 0, ...over })
    const held = new Map<string, unknown>([
      ['lessons', [old({}), old({ id: 'y', wrong: 'node a.js --colr b', bad: '--colr', right: 'node a.js --help; ls' })]],
      ['globs', ['--include=']],
      ['stopped', 7],
    ])
    on('store.get', (_: unknown, e: { key: string }) => ({ value: held.get(e.key) }))
    on('store.set', (_: unknown, e: { key: string; value: unknown }) => {
      held.set(e.key, e.value)

      return { value: undefined }
    })
    on('store.delete', (_: unknown, e: { key: string }) => {
      held.delete(e.key)

      return { value: undefined }
    })
    on('store.keys', () => ({ value: [...held.keys()] }))
    on('command.register', () => ({ value: { command: 'never-twice' } }))
    on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
    on('tool.call', () => ({ result: {}, text: 'done' }))
    await $.session.start({ cwd: '/shop', surface: 'terminal', isInteractive: true })

    const text = await list($)
    expect(text).toContain('2 lessons, 7 repeated mistakes stopped')
    expect(text).toContain('right: not known yet')
    expect(text).toContain('--include=')
    expect((await bash($, 'ls; ' + WRONG)).deny).toContain(RIGHT)
    expect(held.has('lessons')).toBe(false)
  })

  test('at most 200 lessons are kept', async ($, on) => {
    const answers: Record<string, Answer> = {}
    for (let i = 0; i < 205; i++) answers[`tool --opt${i}x`] = { result: '', text: `tool: unknown option --opt${i}x`, isError: true }
    await start($, on, answers)
    for (const command of Object.keys(answers)) await bash($, command)

    expect(await list($)).toContain('200 lessons')
  })

  test('when the store is broken, a command still runs, and only once', async ($, on) => {
    const ran = await start($, on, fails, true)
    await bash($, WRONG)
    await bash($, RIGHT)

    expect(ran).toEqual([WRONG, RIGHT])
  })
})
