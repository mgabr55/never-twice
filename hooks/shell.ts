// Takes a command line apart, so that "cd x && ls; git log --onelin | head" is seen as its four commands. No engine calls here.

export type Part = {
  // The part as it was written.
  text: string
  // Its words without quotes. What stands inside quotes stays one word, so a text that only mentions an option is not that option.
  words: string[]
  program: string
}

// Words in front of a program that start another program or belong to the shell.
const BEFORE = /^(sudo|env|time|nice|nohup|exec|command|npx|then|do|else|if|while|until|!|\{|\}|=|\w+=.*|\$\w+)$/
const SHELLS = /^(ba|z|da)?sh$/
// Parts that prepare or report: they are not what the command is about.
const SIDE = /^(cd|pushd|popd|export|set|source|echo|)$/

const withoutLead = (words: readonly string[]): string[] => {
  let at = 0
  while (at < words.length) {
    const word = words[at] ?? ''
    if (word === 'timeout') {
      at++
      while (/^(-.*|[\d.]+[smhd]?)$/.test(words[at] ?? '')) at++
    } else if (BEFORE.test(word)) at++
    else break
  }

  return words.slice(at)
}

export const partsOf = (command: string, tool: string): Part[] => {
  const isBash = tool !== 'PowerShell'
  const escape = isBash ? '\\' : '`'
  const parts: Part[] = []
  const documents: string[] = []
  let words: string[] = []
  let word = ''
  let hasWord = false
  let quote = ''
  let from = 0

  const endWord = (): void => {
    if (hasWord) words.push(word)
    word = ''
    hasWord = false
  }
  const endPart = (at: number): void => {
    endWord()
    const own = withoutLead(words)
    if (own.length > 0) parts.push({ text: command.slice(from, at).trim(), words: own, program: own[0] ?? '' })
    // sh -c "a command": the command inside counts too.
    const inner = SHELLS.test(own[0] ?? '') ? own.findIndex(one => /^-\w*c$/.test(one)) : -1
    if (inner > 0) parts.push(...partsOf(own[inner + 1] ?? '', tool))
    words = []
  }

  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i)
    const next = command.charAt(i + 1)
    if (quote !== '') {
      if (c === quote) quote = ''
      else if (c === escape && quote === '"' && next !== '') word += command.charAt(++i)
      else word += c
    } else if (!isBash && c === '@' && (next === '"' || next === "'")) {
      // A PowerShell here-string: text up to the closing mark at the start of a line.
      const end = command.indexOf(`\n${next}@`, i)
      hasWord = true
      i = end < 0 ? command.length : end + 2
    } else if (c === '"' || c === "'") {
      quote = c
      hasWord = true
    } else if (c === escape) {
      i++
      if (next !== '\n') {
        word += next
        hasWord = true
      }
    } else if (c === '#' && !hasWord) {
      const end = command.indexOf('\n', i)
      i = (end < 0 ? command.length : end) - 1
    } else if (isBash && c === '<' && next === '<') {
      endWord()
      const mark = /^<<-?\s*(["']?)([\w.-]+)\1/.exec(command.slice(i))
      if (command.charAt(i + 2) !== '<' && mark !== null) {
        documents.push(mark[2] ?? '')
        i += mark[0].length - 1
      } else i += 2
    } else if (c === '<' || c === '>' || (c === '&' && (next === '>' || command.charAt(i - 1) === '>'))) {
      endWord()
    } else if (c === '\n') {
      endPart(i)
      // The lines of a here-document are text, not commands.
      while (documents.length > 0) {
        const mark = documents.shift()
        let line = ''
        do {
          const end = command.indexOf('\n', i + 1)
          line = command.slice(i + 1, end < 0 ? command.length : end).trim()
          i = end < 0 ? command.length : end
        } while (line !== mark && i < command.length)
      }
      from = i + 1
    } else if (/[;|&()]/.test(c)) {
      endPart(i)
      from = i + 1
    } else if (/\s/.test(c)) {
      endWord()
    } else {
      word += c
      hasWord = true
    }
  }
  endPart(command.length)

  return parts
}

// The part a command is about.
export const mainPart = (parts: readonly Part[]): Part | undefined => parts.find(part => !SIDE.test(part.program)) ?? parts[0]

// "--include=*.ts" holds the word "--include" too.
export const holds = (part: Part, word: string): boolean =>
  part.words.some(one => one === word || (one.startsWith('-') && one.split('=')[0] === word))

// "...; echo $?" always ends well, whatever happened before it.
export const hidesItsEnd = (command: string): boolean => /[;\n]\s*echo\b[^;&|\n]*\$(\?|LASTEXITCODE|\{?PIPESTATUS)[^;&|\n]*$/i.test(command)

// The error text of a command that is thrown away cannot say that something failed.
export const hidesErrors = (command: string): boolean => /(2>|&>|\*>)\s*(\/dev\/null|\$null)/i.test(command)
