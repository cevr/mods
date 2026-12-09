// What a failed cell's answer says went wrong, and whose failure it is: the engine's (a helper it lacks, no handles,
// no attach, bindings lost at a restart, the worker itself) or the model's (syntax, a wrong idiom or a runtime slip,
// a tool call that failed). The first rule whose pattern the answer matches names the class.
import { Array as Arr, Option } from "effect"

export type Owner = "engine" | "model" | "other"

export interface FailureClass {
  readonly id: string
  readonly owner: Owner
  readonly label: string
}

interface Rule extends FailureClass {
  readonly matches: (answer: string, afterRestart: boolean) => boolean
}

const RULES: ReadonlyArray<Rule> = [
  { id: "missing-helper", owner: "engine", label: "a helper the engine lacks (tools.list, tools.docs, tools.map, kernel.*)", matches: (answer) => /tools\.(list|docs|map)\b[^\n]*(not a tool here|not a function|nil)|kernel\.(cut|bindings)/.test(answer) },
  { id: "no-attach", owner: "engine", label: "no attach", matches: (answer) => /attach: images are not available/.test(answer) },
  { id: "no-handles", owner: "engine", label: "no live handles (a method of a shell or subagent result)", matches: (answer) => /method '(wait|kill|stop|refresh|read)'|\b(wait|kill|refresh)\b[^\n]*attempt to call a nil value|attempt to call a nil value[^\n]*\b(wait|kill|refresh)\b/.test(answer) },
  { id: "bindings-lost", owner: "engine", label: "a binding lost at a restart", matches: (answer, afterRestart) => afterRestart && /nil|is not defined|undefined/.test(answer) },
  { id: "worker", owner: "engine", label: "the worker itself (lost, cut, out of compute)", matches: (answer) => /kernel worker|was stopped|compute limit|\[cut:|did not answer|WorkerLost|Aborted/.test(answer) },
  { id: "syntax", owner: "model", label: "syntax", matches: (answer) => /ParseError|SyntaxError|Expected .* when parsing|Unexpected token|Incomplete statement|Expected identifier/.test(answer) },
  { id: "tool-failed", owner: "model", label: "a tool call that failed (a missing file, a bad input)", matches: (answer) => /File not found|No such|not found in content|invalid input|outside the working directory|Found \d+ matches|no shell|no tool /.test(answer) },
  { id: "idiom", owner: "model", label: "a wrong idiom or runtime slip (nil, a wrong type, a missing function)", matches: (answer) => /attempt to|invalid argument|bad argument|missing argument|is not a function|is not a valid member|is not defined|undefined is not|cannot read properties|TypeError|ReferenceError/i.test(answer) },
]

const OTHER: FailureClass = { id: "other", owner: "other", label: "something else" }

/** The class of a failed cell's answer; `afterRestart` when it is the first turn's cells after the worker was killed. */
export const classify = (answer: string, afterRestart: boolean): FailureClass => {
  return Option.match(Arr.findFirst(RULES, (rule) => rule.matches(answer, afterRestart)), {
    onNone: () => OTHER,
    onSome: ({ id, owner, label }) => ({ id, owner, label }),
  })
}

/** Every class, the fallback last, in the order the report lists them. */
export const CLASSES: ReadonlyArray<FailureClass> = [...RULES.map(({ id, owner, label }) => ({ id, owner, label })), OTHER]

