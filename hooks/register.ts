import type { EngineInterface, Register } from 'claude-code'
import { bareGlobs, missedPart, optionOf, quoteFirst, refusedGlobs } from './globs'
import { MAX_LESSONS, badWord, isAbout, isRepair, lessonFor, message, mistakeIn, normal, page, short, withoutSecrets, type Lesson } from './lessons'

const COMMAND = 'never-twice'
// How many later commands may still be the repair of a failed one.
const PATIENCE = 6

type Call = { tool: string; command: string; agentId?: string }
type Ran = { deny?: string; isError?: boolean; text?: string }
type Open = { id: string; command: string; left: number }

let folder = ''
let line: Promise<unknown> = Promise.resolve()
// Failed commands that still wait for a repair, per conversation.
const open = new Map<string, Open[]>()
// Commands already stopped once: the next try runs.
const allowed = new Set<string>()

async function read($: EngineInterface): Promise<Lesson[]> {
  const held = await $.store.get('lessons')

  return Array.isArray(held) ? (held as Lesson[]) : []
}

async function stoppedSoFar($: EngineInterface): Promise<number> {
  return Number((await $.store.get('stopped')) ?? 0)
}

// The options that zsh refused without quotes, like "--include=".
async function globOptions($: EngineInterface): Promise<string[]> {
  const held = await $.store.get('globs')

  return Array.isArray(held) ? (held as string[]) : []
}

// One write after the other, so two tool calls at once lose nothing.
async function oneByOne(write: () => Promise<unknown>): Promise<void> {
  const before = line
  let release = () => {}
  line = new Promise<void>(resolve => (release = resolve))
  try {
    await before
    await write()
  } finally {
    release()
  }
}

const change = ($: EngineInterface, edit: (lessons: Lesson[]) => Lesson[]): Promise<void> =>
  oneByOne(async () => $.store.set('lessons', edit(await read($)).slice(-MAX_LESSONS)))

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

    allowed.add(id)
    await countStop($)

    return quoteFirst(call.command, bare)
  }

  const known = lessonFor(await read($), id, call.tool, command)
  if (known === undefined || (known.right === undefined && known.fails < 2)) return undefined
  if (allowed.delete(id)) return undefined

  allowed.add(id)
  await change($, all => all.map(one => (one.id === known.id ? { ...one, stopped: one.stopped + 1 } : one)))
  await countStop($)
  // The command that comes next may be the repair, so keep waiting for it.
  if (known.right === undefined) wait(call.agentId, { id: known.id, command, left: PATIENCE })

  return message(known)
}

// After a command ran: learn from a mistake, or from the command that repaired one.
async function learn($: EngineInterface, call: Call, ran: Ran): Promise<void> {
  if (ran.deny !== undefined) return

  const command = normal(call.command)
  const id = await fingerprint(call.tool, command)
  const loop = call.agentId ?? ''
  const waiting = open.get(loop) ?? []

  if (ran.isError === true) {
    const error = mistakeIn(ran.text ?? '')
    if (error === undefined) return

    let kept = id
    await change($, all => {
      const old = lessonFor(all, id, call.tool, command)
      const lesson: Lesson = {
        id: old?.id ?? id,
        tool: call.tool,
        folder,
        wrong: short(withoutSecrets(command), 1000),
        error: short(withoutSecrets(error), 300),
        bad: badWord(command, error),
        right: old?.right,
        fails: (old?.fails ?? 0) + 1,
        stopped: old?.stopped ?? 0,
      }
      kept = lesson.id

      return [...all.filter(one => one.id !== lesson.id), lesson]
    })
    wait(call.agentId, { id: kept, command, left: PATIENCE })

    return
  }

  // It works: the newest failed command it repairs gets its answer, and a lesson about this very command is dropped.
  const repaired = [...waiting].reverse().find(one => isRepair(one.command, command))
  const left = waiting.filter(one => one.id !== id && one !== repaired).map(one => ({ ...one, left: one.left - 1 }))
  open.set(loop, left.filter(one => one.left > 0))

  const isKnown = (await read($)).some(one => isAbout(one, id, call.tool, command))
  if (!isKnown && repaired === undefined) return

  await change($, all =>
    all
      .filter(one => !isAbout(one, id, call.tool, command))
      .map(one => (one.id === repaired?.id ? { ...one, right: short(withoutSecrets(command), 1000) } : one)),
  )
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
      const all = new Set([...(await globOptions($)), ...refused])
      await $.store.set('globs', [...all].filter(option => !taken.includes(option)))
    })
  }

  return words.length > 0 && ran.isError !== true ? missedPart(words) : undefined
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    folder = e.cwd
    await $.command.register({ name: COMMAND, description: 'Shows the shell mistakes Claude has learned from.', argumentHint: '[clear]' })

    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    if (e.args.trim() === 'clear') {
      await $.store.delete('lessons')
      await $.store.delete('stopped')
      await $.store.delete('globs')
      open.clear()
      allowed.clear()

      return { text: 'never-twice: everything forgotten.' }
    }

    return { text: page(await read($), await stoppedSoFar($), await globOptions($)) }
  })

  // If anything in here fails, the command simply runs as it would without the plugin.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const reason = await check($, e)
    if (reason !== undefined) return { deny: reason }

    const ran = await next(e)
    await learn($, e, ran)
    const missed = await quietFailure($, e.command, ran)
    if (missed === undefined || ran.deny !== undefined || ran.isError === true) return ran

    return { ...ran, context: [...(ran.context ?? []), missed] }
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'PowerShell' }, async ($, e, next) => {
    const reason = await check($, e)
    if (reason !== undefined) return { deny: reason }

    const ran = await next(e)
    await learn($, e, ran)

    return ran
  }).catch(($, e, next) => next(e))
}
