// The live prove's readings (cmd/pool/box-endpoint/prove.ts): the curl a box runs and what it saw, the in-box leak
// scan, and the verdict of a run's PASS/FAIL lines. Pure: the prove runs them in a real box over ssh.

import { Match, Option } from "effect"

/** The marker every fake login of the prove carries: the leak scan looks for it in the box. */
export const MARKER = "boxprove-cred"

/** What a box's request saw: an HTTP answer, nothing (no listener on its port: curl's connection refused), or no end. */
export type Seen =
  | { readonly kind: "http"; readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string }
  | { readonly kind: "nothing" }
  /** The answer did not end within the request's limit (curl's 28): a parked or hung request. */
  | { readonly kind: "timeout" }

const BODY = "\n--body--\n"

/** Shell-quotes one word for sh. */
export const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`

/**
 * Where the request's key comes from: `own`, the box's own token file, read in the box into the header `header`;
 * `stdin`, header lines the home sends on stdin (another box's token, a wrong one, or none).
 */
export type Key = { readonly kind: "own"; readonly header: string; readonly file: string; readonly scheme?: string } | { readonly kind: "stdin" }

/**
 * The script a box runs for one request: the status first, then the response headers, then the body. The token never
 * rides in its argv: the box reads its own from its file, or the header lines come on stdin.
 */
export const boxAsk = (request: { readonly url: string; readonly key: Key; readonly body: string; readonly headers?: ReadonlyArray<string> }) => {
  const extra = (request.headers ?? []).map((line) => `-H ${quote(line)}`).join(" ")
  const curl = `curl -s -N --max-time 60 -D "$h" -o "$b" -w '%{http_code}' -H @- -H 'content-type: application/json' ${extra} --data-binary ${quote(request.body)} ${quote(request.url)}`
  const lines = Match.value(request.key).pipe(
    Match.discriminatorsExhaustive("kind")({
      own: (own) => `printf '%s: %s%s\\n' ${quote(own.header)} ${quote(own.scheme ?? "")} "$(cat ${own.file})" | ${curl}`,
      stdin: () => curl,
    }),
  )
  return `h=$(mktemp); b=$(mktemp); ${lines}; code=$?; echo; cat "$h"; printf '${BODY.replaceAll("\n", "\\n")}'; cat "$b"; rm -f "$h" "$b"; exit $code`
}

/** What a box's request script printed (and its exit code): curl's 7, or a status of 000, is nothing listening. */
export const readSeen = (exitCode: number, stdout: string): Seen => {
  const cut = Option.liftPredicate(stdout.indexOf(BODY), (at) => at >= 0)
  const head = Option.match(cut, { onNone: () => stdout, onSome: (at) => stdout.slice(0, at) })
  const body = Option.match(cut, { onNone: () => "", onSome: (at) => stdout.slice(at + BODY.length) })
  const [first = "", ...rest] = head.split("\n")
  const status = Number(first.trim())
  if (exitCode === 28) return { kind: "timeout" }
  if (exitCode === 7 || !Number.isFinite(status) || status === 0) return { kind: "nothing" }
  const headers: Record<string, string> = {}
  for (const line of rest.slice(1)) {
    const at = line.indexOf(":")
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim()
  }
  return { kind: "http", status, headers, body }
}

/** A seen answer's status; 0 for nothing or no end. */
export const statusOf = (seen: Seen) => Match.value(seen).pipe(Match.discriminatorsExhaustive("kind")({ http: (http) => http.status, nothing: () => 0, timeout: () => 0 }))
/** A seen answer's header `name`; "" when it has none. */
export const headerOf = (seen: Seen, name: string) =>
  Match.value(seen).pipe(Match.discriminatorsExhaustive("kind")({ http: (http) => http.headers[name] ?? "", nothing: () => "", timeout: () => "" }))
/** A seen answer's body; "" for nothing or no end. */
export const bodyOf = (seen: Seen) => Match.value(seen).pipe(Match.discriminatorsExhaustive("kind")({ http: (http) => http.body, nothing: () => "", timeout: () => "" }))
/** A seen answer as a detail line shows it: its status and the head of its body, else its kind. */
export const shownOf = (seen: Seen) => Match.value(seen).pipe(Match.discriminatorsExhaustive("kind")({
  http: (http) => `${http.status} ${http.body.slice(0, 160).replaceAll("\n", " ")}`,
  nothing: () => "nothing",
  timeout: () => "timeout",
}))

/**
 * The leak scan a box runs for `marker`: how many env entries, files under ~ and process-list lines name it. The
 * marker is written with its first letter in brackets, so the scan's own command line never matches it.
 */
export const leakScan = (marker: string) => {
  const pattern = quote(`[${marker.slice(0, 1)}]${marker.slice(1)}`)
  return [
    `echo "env $(env | grep -c ${pattern})"`,
    `echo "home $(grep -rIl --exclude-dir=.cache ${pattern} "$HOME" 2>/dev/null | wc -l | tr -d ' ')"`,
    `echo "ps $(ps auxeww | grep -c ${pattern})"`,
  ].join("; ")
}

/** The leak scan's counts. */
export const leaksOf = (stdout: string) => {
  const count = (name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stdout)?.[1] ?? Number.NaN)
  return { env: count("env"), home: count("home"), ps: count("ps") }
}

export interface Checked {
  readonly item: string
  readonly pass: boolean
  readonly detail: string
}

/** PASS or FAIL. */
export const passWord = (pass: boolean) => Match.value(pass).pipe(Match.when(true, () => "PASS"), Match.orElse(() => "FAIL"))

/** One PASS/FAIL line per item; exit 1 on any FAIL, and on a run that checked nothing. */
export const verdict = (checked: ReadonlyArray<Checked>) => ({
  lines: checked.map((each) => `${passWord(each.pass)} ${each.item} ${each.detail}`),
  code: Match.value(checked.length > 0 && checked.every((each) => each.pass)).pipe(Match.when(true, () => 0), Match.orElse(() => 1)),
})
