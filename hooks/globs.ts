// zsh does not run a part of a command when an unquoted * ? or [ in it matches no file. The rest still runs, the
// whole command can end well, and the failed part is easy to miss. No engine calls here.

// "zsh: no matches found: --include=*.ts", also "(eval):1: no matches found: --include=*.ts"
const REFUSED = /^(?:zsh|\(eval\)):(?:\d+:)? no matches found: (.+)$/

// The words of a command that zsh would match with files: they hold a * ? or [ outside of quotes.
export const bareGlobs = (command: string): string[] => {
  const found: string[] = []
  let word = ''
  let quote = ''
  let isBare = false
  const end = (): void => {
    if (isBare) found.push(word)
    word = ''
    isBare = false
  }
  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i)
    if (quote !== '') {
      if (c === quote) quote = ''
      word += c
    } else if (c === '"' || c === "'") {
      quote = c
      word += c
    } else if (c === '\\') {
      word += c + command.charAt(++i)
    } else if (/[\s;|&()<>]/.test(c)) {
      end()
    } else {
      if (/[*?[]/.test(c)) isBare = true
      word += c
    }
  }
  end()

  return found
}

// The words that zsh refused, as the output says and as they stand in the command.
export const refusedGlobs = (command: string, text: string): string[] => {
  const bare = new Set(bareGlobs(command))
  const named = text.split('\n').map(line => REFUSED.exec(line.trim())?.[1])

  return [...new Set(named)].filter((word): word is string => word !== undefined && bare.has(word))
}

// "--include=*.ts" and "--include=*.go" are the same mistake: the option counts, not the rest.
export const optionOf = (word: string): string | undefined => /^--?[a-z][-\w]*=/i.exec(word)?.[0]

export const quoted = (command: string, words: readonly string[]): string =>
  words.filter(word => !word.includes("'")).reduce((all, word) => all.split(word).join(`'${word}'`), command)

export const missedPart = (words: readonly string[]): string =>
  [
    `never-twice: a part of this command did not run, although the command as a whole ended well. zsh refused: ${words.join('  ')}`,
    'zsh takes an unquoted * ? or [ as a file name. Put quotes around it and run that part again before you use this result.',
  ].join('\n')

export const quoteFirst = (command: string, words: readonly string[]): string =>
  [
    `never-twice: zsh refused an unquoted ${words.map(word => optionOf(word) ?? word).join(', ')} before, so this command was not run.`,
    `With quotes:\n${quoted(command, words)}`,
    'If you are sure, send the same command once more and it runs.',
  ].join('\n')
