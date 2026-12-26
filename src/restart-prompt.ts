const quoted = /["“”‘`«»<>]|(?<!\w)['’]|['’](?!\w)|~~~/
const reported = /\b(?:examples?|peers?|teammates?|advice|suggest\w*|propos\w*|recommend\w*|transcript|wrote|said|says|quot\w*)\b/
const output = /\b(?:tool|terminal|console|shell|command) (?:output|results?|logs?)\b/
const otherTarget = /\b(?:workers?|renderer|runtime|isolated|sandbox\w*|temporary|disposable|(?:test|separate)[- ](?:app\w*|profile|instance|build|graphit|environment|copy))\b/
const restricted = /\b(?:cancel|abort|forget|disregard|ignore|permission|approval|the following|how to)\b/
const negative = /\b(?:no|not|never|without|avoid|skip|stop|instead|refrain)\b|n['’]t\b/
const conditional = /\b(?:if|unless|when|may|might|maybe|possibly|possible|could(?! you\b)|as (?:needed|necessary|required))\b/

const task = /^(?:please )?(?:(?:do not|don['’]t) )?(?:apply|build|change|check|edit|finish|fix|implement|install|review|save|update|verify|run (?:the )?(?:checks?|tests?))\b/
const action = /\b(?:restart|relaunch) (?:(?:the|my|this) )?(?:(?:full|entire|running) )?graphit(?: desktop)?(?: app(?:lication)?)?\b/
const anticipated = /\b(?:graphit(?: desktop)?(?: app)? (?:(?:may|might|could) )?(?:(?:needs?|requires?) (?:to |a )?)?(?:full |be )?(?:restart|relaunch)(?:ed)?|(?:restart|relaunch) of (?:the )?graphit)\b/
const continuation = /(?:^|,? (?:and |then |and then ))(?:automatically |auto-)?(?:continue|resume)(?: working| where you left off| (?:the|this|my) (?:current )?(?:run|node|graph|canvas|task|work))?(?: automatically)?$/

function direct(sentence: string) {
  const clause = sentence
    .replace(/^(?:can|could|would) you (.+?)\??$/, '$1')
    .replace(continuation, '')
    .replace(/^(?:after [^,]+, |then )/, '')
    .replace(/^(?:please )?(?:apply|build|finish|fix|implement|install|save|update)\b.*\b(?:and|then) /, '')
    .replace(/^(?:please,? )?(?:fully )?/, '')
    .replace(/ (?:now|after saving|after the build)$/, '')
  // A prefix match on "restart Graphit" would also accept other processes.
  return action.exec(clause)?.[0] === clause
}

export function hasRestartLanguage(instruction: string) {
  return /\b(?:restart|relaunch)(?:s|es|ed|ing)?\b/i.test(instruction)
}

export function restartPrompt(instruction: string): 'requested' | 'possible' | 'none' {
  // Ignore inline snippets without turning their contents into instructions.
  // Retain line-spanning context, including a pasted attribution or cancellation.
  if (!hasRestartLanguage(instruction) || /^(?:\t| {4})|:\s*\n/m.test(instruction)) return 'none'
  const text = instruction.toLowerCase()
    .replace(/`[^`\n]*`|"[^"\n]*"|“[^”\n]*”/g, '#')
    .replace(/\s+/g, ' ')
  if ([quoted, reported, output, otherTarget, restricted].some(pattern => pattern.test(text))) return 'none'

  const qualified = conditional.test(text)
  let result: 'requested' | 'possible' | 'none' = 'none'
  for (const part of text.split(/[.!;](?= |$)/)) {
    const sentence = part.trim()
    if (!sentence) continue
    // Only accept independent work alongside a request. Unknown context can
    // change its meaning, including after the command ("Actually, don't.").
    if (!hasRestartLanguage(sentence)) {
      if (result !== 'none' && negative.test(sentence)) return 'none'
      if (task.test(sentence) || !sentence.replace(continuation, '') || conditional.test(sentence)) continue
      return 'none'
    }
    if (result !== 'none' || negative.test(sentence)) return 'none'
    if (qualified && (action.test(sentence) || anticipated.test(sentence))) result = 'possible'
    else if (!qualified && direct(sentence)) result = 'requested'
    else return 'none'
  }
  return result
}
