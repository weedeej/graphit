const quoted = /["“”‘`«»<>]|(?<!\w)['’]|['’](?!\w)|~~~/
const reported = /\b(?:examples?|peers?|teammates?|advice|suggest\w*|propos\w*|recommend\w*|transcript|wrote|said|says|quot\w*)\b/
const output = /\b(?:tool|terminal|console|shell|command) (?:output|results?|logs?)\b/
const otherTarget = /\b(?:workers?|renderer|runtime|isolated|sandbox\w*|temporary|disposable|(?:test|separate)[- ](?:app\w*|profile|instance|build|graphit|environment|copy))\b/
const restricted = /\b(?:cancel|abort|forget|disregard|ignore|permission|approval|the following|how to)\b/
const negative = /\b(?:no|not|never|without|avoid|skip|stop|instead|refrain)\b|n['’]t\b/
const conditional = /\b(?:if|unless|when|may|might|maybe|possibly|possible|could(?! you\b)|as (?:needed|necessary|required))\b/

const task = /^(?:please )?(?:(?:do not|don['’]t) )?(?:apply|build|change|check|edit|finish|fix|implement|install|review|save|update|verify|write (?:a |the )?(?:guide|docs?|documentation|readme|tests?|report)|run (?:the )?(?:checks?|tests?))\b/
const literal = /\b(?:called|named|titled|labell?ed|reads?|reading|saying)\b|\b(?:label|text|caption|title|wording|phrase|message|copy|string|words?)\b\s*(?:[:=]|(?:to|as|with)\b)/
const action = /\b(?:restart|relaunch) (?:(?:the|my|this) )?(?:(?:full|entire|running) )?graphit(?: desktop)?(?: app(?:lication)?)?\b/
const anticipated = /\b(?:graphit(?: desktop)?(?: app)? (?:(?:may|might|could) )?(?:(?:needs?|requires?) (?:to |a )?)?(?:full |be )?(?:restart|relaunch)(?:ed)?|(?:restart|relaunch) of (?:the )?graphit)\b/
const continuation = /(?:^|,? (?:and |then |and then ))(?:automatically |auto-)?(?:continue|resume)(?: working| where you left off| (?:the|this|my) (?:current )?(?:run|node|graph|canvas|task|work))?(?: automatically)?$/

function direct(sentence: string) {
  const clause = sentence
    .replace(/^(?:can|could|would) you (.+?)\??$/, '$1')
    .replace(continuation, '')
    .replace(/^(?:after [^,]+, |then )/, '')
    // Preserve text that introduces a label such as "Save and restart Graphit".
    .replace(/^(?:please )?(?:apply|build|finish|fix|implement|install|save|update)\b.*\b(?:and|then) /,
      prefix => literal.test(prefix) ? prefix : '')
    .replace(/^(?:please,? )?(?:fully )?/, '')
    .replace(/ (?:now|after saving|after the build)$/, '')
  // A prefix match on "restart Graphit" would also accept other processes.
  return action.exec(clause)?.[0] === clause
}

function conditionalRequest(sentence: string) {
  // Removing the user's condition must leave an actual command. A possibility
  // ("Graphit might need a restart") or a question supplies no instruction.
  const clause = sentence.replace(/^(?:can|could|would) you (.+?)\??$/, '$1').replace(continuation, '')
  if (/[?\uFFFC#]/.test(clause)) return false
  const prefix = /^(?:please,? )?(?:(?:only )?(?:if|when|unless) [^,]+, |(?:if|when|as) (?:needed|required|necessary),? )/
  const suffix = /,? (?:(?:only )?(?:if|when|unless) [^,]+|as (?:needed|required|necessary))$/
  const premise = prefix.exec(clause)?.[0] ?? suffix.exec(clause)?.[0]
  if (!premise || action.test(premise)) return false
  // A negated predicate can describe the condition ("if the build does not
  // pass"). Never strip a withdrawal from the command itself.
  if (negative.test(premise.replace(/\b(?:does|did|is|are|has|have)(?: not|n['’]t)(?= \w)/, ''))) return false
  const command = clause.replace(premise, '')
  return !negative.test(command) && direct(command)
}

function cancellation(part: string) {
  const sentence = part.replace(/^(?:actually,? )?(?:please,? )?/, '')
  if (/^(?:cancel|skip|abort) (?:(?:the|my|this) )?(?:graphit (?:desktop )?(?:app )?)?(?:restart|relaunch)(?: request)?$/.test(sentence)) return true
  const command = /^(?:do not|don['’]t|never) ((?:restart|relaunch)\b.*)$/.exec(sentence)?.[1]
  return !!command && (/^(?:restart|relaunch)$/.test(command) || direct(command))
}

export function hasRestartLanguage(instruction: string) {
  return /\b(?:restart|relaunch)(?:s|es|ed|ing)?\b/i.test(instruction)
}

export function restartPrompt(instruction: string): 'requested' | 'possible' | 'none' {
  const state = restartDirective(instruction)
  return state === 'conditional' ? 'possible' : state === 'cancelled' ? 'none' : state
}

export function restartDirective(instruction: string) {
  // Ignore inline snippets without turning their contents into instructions.
  // Retain line-spanning context, including a pasted attribution or cancellation.
  if (!hasRestartLanguage(instruction) || /^(?:\t| {4})|:\s*\n/m.test(instruction)) return 'none'
  const text = instruction.toLowerCase()
    .replace(/`[^`\n]*`|"[^"\n]*"|“[^”\n]*”/g, '#')
    .replace(/\s+/g, ' ')
  if ([quoted, reported, output, otherTarget].some(pattern => pattern.test(text))) return 'none'
  const sentences = text.split(/[.!;](?= |$)/).map(part => part.trim()).filter(Boolean)
  if (sentences.some(cancellation) && sentences.every(part => cancellation(part) || direct(part) ||
    (!hasRestartLanguage(part) && (task.test(part) || !part.replace(continuation, ''))))) return 'cancelled'
  if (restricted.test(text)) return 'none'

  const qualified = conditional.test(text)
  let directive: string | undefined
  let result: 'requested' | 'conditional' | 'possible' | 'none' = 'none'
  for (const sentence of sentences) {
    // Only accept independent work alongside a request. Unknown context can
    // change its meaning, including after the command ("Actually, don't.").
    if (!hasRestartLanguage(sentence)) {
      if (result !== 'none' && negative.test(sentence)) return 'none'
      if (task.test(sentence) || !sentence.replace(continuation, '') || conditional.test(sentence)) continue
      return 'none'
    }
    if (directive === sentence) continue
    if (directive) return 'none'
    directive = sentence
    if (qualified && conditionalRequest(sentence)) result = 'conditional'
    else if (negative.test(sentence)) return 'none'
    else if (qualified && (action.test(sentence) || anticipated.test(sentence))) result = 'possible'
    else if (!qualified && direct(sentence)) result = 'requested'
    else return 'none'
  }
  return result
}
