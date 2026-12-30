import type { EngineInterface, Register } from 'claude-code'
import { bareGlobs, missedPart, optionOf, quoteFirst, refusedGlobs } from './globs'
import { LESSON, MAX_LESSONS, asksAfter, isAbout, keyOf, lessonFor, mayBeAbout, message, mistakeIn, normal, page, renewed, repairOf, short, withoutSecrets, type Failed, type Lesson } from './lessons'
import { hidesErrors, hidesItsEnd } from './shell'

const COMMAND = 'never-twice'
// How many later commands may still be the repair of a failed one.
const PATIENCE = 6

type Call = { tool: string; command: string; agentId?: string }
type Ran = { deny?: string; isError?: boolean; text?: string }
type Open = Failed & { id: string; left: number }

const GLOB = 'glob '

let folder = ''
let line: Promise<unknown> = Promise.resolve()
// Failed commands that still wait for a repair, per conversation.
const open = new Map<string, Open[]>()
// Commands already stopped once, with their lesson: the next try runs.
const allowed = new Map<string, string>()

// Every lesson has a key of its own. Several sessions write to this store at the same time, and with one list
// for all lessons the slower session would write over what the faster one had just learned.
async function read($: EngineInterface, isWanted: (key: string) => boolean = () => true): Promise<Lesson[]> {
  const keys = (await $.store.keys()).filter(key => key.startsWith(LESSON) && isWanted(key))
  const held = await Promise.all(keys.map(key => $.store.get(key)))

  return held.filter((one): one is Lesson => typeof one === 'object' && one !== null && 'wrong' in one)
}

const readAbout = ($: EngineInterface, id: string, tool: string, command: string): Promise<Lesson[]> => read($, mayBeAbout(id, tool, command))

async function keep($: EngineInterface, lesson: Lesson, old?: Lesson): Promise<void> {
  await $.store.set(keyOf(lesson), lesson)
  if (old !== undefined && keyOf(old) !== keyOf(lesson)) await $.store.delete(keyOf(old))
}

async function stoppedSoFar($: EngineInterface): Promise<number> {
  return Number((await $.store.get('stopped')) ?? 0)
}

// The options that zsh refused without quotes, like "--include=".
async function globOptions($: EngineInterface): Promise<string[]> {
  return (await $.store.keys()).filter(key => key.startsWith(GLOB)).map(key => key.slice(GLOB.length))
}

// Up to 0.2.2 all lessons were one list, and all options another.
async function moveOldLists($: EngineInterface): Promise<void> {
  const lessons = await $.store.get('lessons')
  if (Array.isArray(lessons)) {
    for (const lesson of (lessons as Lesson[]).map(renewed)) await $.store.set(keyOf(lesson), lesson)
    await $.store.delete('lessons')
  }
  const globs = await $.store.get('globs')
  if (Array.isArray(globs)) {
    for (const option of globs as string[]) await $.store.set(GLOB + option, true)
    await $.store.delete('globs')
  }
}

// One write after the other, so two tool calls at once lose nothing.
async function oneByOne<T>(write: () => Promise<T>): Promise<T> {
  const before = line
  let release = () => {}
  line = new Promise<void>(resolve => (release = resolve))
  try {
    await before

    return await write()
  } finally {
    release()
  }
}

const countStop = ($: EngineInterface): Promise<void> =>
  oneByOne(async () => $.store.set('stopped', (await stoppedSoFar($)) + 1))

// The key is a fingerprint: the full command text is never kept, only a cleaned one.
async function fingerprint(tool: string, command: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${tool}\n${folder}\n${command}`)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))

  return [...hash.slice(0, 12)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function wait(agentId: string | undefined, one: Open): void {
  const loop = agentId ?? ''
  open.set(loop, [...(open.get(loop) ?? []).filter(other => other.id !== one.id), one])
}

// Before a command runs: the reason to stop it, or nothing.
async function check($: EngineInterface, call: Call): Promise<string | undefined> {
  const command = normal(call.command)
  const id = await fingerprint(call.tool, command)
  const refused = await globOptions($)
  const bare = bareGlobs(call.command).filter(word => refused.includes(optionOf(word) ?? ''))
  if (call.tool === 'Bash' && bare.length > 0) {
    if (allowed.delete(id)) return undefined

    allowed.set(id, '')
    await countStop($)

    return quoteFirst(call.command, bare)
  }

  const known = lessonFor(await readAbout($, id, call.tool, command), id, call.tool, command)
  if (known === undefined || (known.right === undefined && known.fails < 2) || asksAfter(known, command)) return undefined
  if (allowed.delete(id)) return undefined

  allowed.set(id, known.id)
  await oneByOne(() => keep($, { ...known, stopped: known.stopped + 1 }))
  await countStop($)
  // The command that comes next may be the repair, so wait for it.
  wait(call.agentId, { id: known.id, command, bad: known.bad, program: known.program, left: PATIENCE })

  return message(known)
}

// After a command ran: learn from a mistake, or from the command that repaired one.
async function learn($: EngineInterface, call: Call, ran: Ran): Promise<void> {
  if (ran.deny !== undefined) return

  const command = normal(call.command)
  const id = await fingerprint(call.tool, command)
  const loop = call.agentId ?? ''
  const waiting = open.get(loop) ?? []
  const mistake = mistakeIn(command, call.tool, ran.text ?? '')

  // A command that hides its end code is a mistake only when the error names a word of it.
  if (ran.isError === true || (mistake?.bad !== undefined && hidesItsEnd(command))) {
    if (mistake === undefined) return

    const kept = await oneByOne(async () => {
      const old = lessonFor(await readAbout($, id, call.tool, command), id, call.tool, command)
      const lesson: Lesson = {
        id: old?.id ?? id,
        tool: call.tool,
        folder,
        wrong: short(withoutSecrets(command), 1000),
        error: short(withoutSecrets(mistake.error), 300),
        bad: mistake.bad,
        program: mistake.program,
        right: old?.right,
        fails: (old?.fails ?? 0) + 1,
        stopped: old?.stopped ?? 0,
      }
      await keep($, lesson, old)
      const keys = (await $.store.keys()).filter(key => key.startsWith(LESSON))
      for (const key of keys.slice(0, Math.max(0, keys.length - MAX_LESSONS))) await $.store.delete(key)

      return lesson.id
    })
    wait(call.agentId, { id: kept, command, bad: mistake.bad, program: mistake.program, left: PATIENCE })

    return
  }

  // It ended well, but the output still shows the mistake: nothing was repaired.
  if (mistake?.bad !== undefined) return

  // It works: the newest failed command it repairs gets its answer, and a lesson about this very command is dropped.
  const repaired = [...waiting].reverse().find(one => repairOf(one, command, call.tool) !== undefined)
  const right = repaired === undefined ? undefined : repairOf(repaired, command, call.tool)
  const left = waiting.filter(one => one.id !== id && one !== repaired).map(one => ({ ...one, left: one.left - 1 }))
  open.set(loop, left.filter(one => one.left > 0))
  for (const [other, lesson] of allowed) if (lesson === repaired?.id) allowed.delete(other)

  await oneByOne(async () => {
    if (repaired !== undefined && right !== undefined)
      for (const lesson of await read($, key => key.includes(repaired.id))) await keep($, { ...lesson, right: short(withoutSecrets(right), 1000) })
    if (hidesErrors(command)) return
    for (const lesson of await readAbout($, id, call.tool, command)) if (isAbout(lesson, id, call.tool, command)) await $.store.delete(keyOf(lesson))
  })
}

// Options that zsh refuses are remembered, and forgotten when zsh takes them.
// The answer is a note for Claude when a part was refused although the command as a whole ended well.
async function quietFailure($: EngineInterface, command: string, ran: Ran): Promise<string | undefined> {
  if (ran.deny !== undefined) return undefined

  const options = (words: readonly string[]): string[] => words.map(optionOf).filter(option => option !== undefined)
  const words = refusedGlobs(command, ran.text ?? '')
  const refused = options(words)
  const known = await globOptions($)
  const taken = options(bareGlobs(command)).filter(option => known.includes(option) && !refused.includes(option))
  if (taken.length > 0 || refused.some(option => !known.includes(option))) {
    await oneByOne(async () => {
      for (const option of refused) await $.store.set(GLOB + option, true)
      for (const option of taken) await $.store.delete(GLOB + option)
    })
  }

  return words.length > 0 && ran.isError !== true ? missedPart(words) : undefined
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    folder = e.cwd
    await $.command.register({ name: COMMAND, description: 'Shows the shell mistakes Claude has learned from.', argumentHint: '[clear]' })
    await moveOldLists($).catch(() => undefined)

    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    if (e.args.trim() === 'clear') {
      for (const key of await $.store.keys()) await $.store.delete(key)
      open.clear()
      allowed.clear()

      return { text: 'never-twice: everything forgotten.' }
    }

    return { text: page(await read($), await stoppedSoFar($), await globOptions($)) }
  })

  // If anything in here fails, the command runs as it would without the plugin, and never twice.
  const quietly = async <T>(work: Promise<T>): Promise<T | undefined> => work.catch(() => undefined)

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const reason = await quietly(check($, e))
    if (reason !== undefined) return { deny: reason }

    const ran = await next(e)
    await quietly(learn($, e, ran))
    const missed = await quietly(quietFailure($, e.command, ran))
    if (missed === undefined || ran.deny !== undefined || ran.isError === true) return ran

    return { ...ran, context: [...(ran.context ?? []), missed] }
  })

  on('tool.call', { tool: 'PowerShell' }, async ($, e, next) => {
    const reason = await quietly(check($, e))
    if (reason !== undefined) return { deny: reason }

    const ran = await next(e)
    await quietly(learn($, e, ran))

    return ran
  })
}
