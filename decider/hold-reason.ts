/**
 * Whether a hold's reason is one only a new sign-in clears (the pool's words for it: a login that needs a new sign-in,
 * or no logins at all), not one that opens at its time. One rule for every reader of a hold: the pool's held answer,
 * the subagents read and the dock.
 */
export const signInHold = (reason: string): boolean => /sign.?in|no logins/i.test(reason)

/** The pool's reason code of a start the fleet's launch agreement holds: a peer gave no answer, or one it cannot use. */
export const FLEET_UNAVAILABLE = "fleet-unavailable"

/** What such a hold's reason starts with; the peers, and why, follow. */
export const AGREEMENT_UNAVAILABLE = "launch agreement unavailable: "

/** A fleet hold in its code and the peers it waits on: `fleet-unavailable: workbox`. */
export const fleetHeld = (reasonCode: string, reason: string): string =>
  `${reasonCode}: ${reason.replace(AGREEMENT_UNAVAILABLE, "")}`

/** The first clause of `text`, stopping at a stop or colon outside parentheses. */
const firstClause = (text: string): string => {
  let depth = 0
  for (let at = 0; at < text.length; at++) {
    const ch = text[at]!
    if (ch === "(") {
      if (depth === 0 && at > 0 && text.slice(0, at).trim() !== "") return text.slice(0, at).trim()
      depth += 1
    } else if (ch === ")") depth = Math.max(0, depth - 1)
    else if (depth === 0) {
      if (ch === ";" || ch === ":") return text.slice(0, at).trim()
      if (ch === "." && (at + 1 === text.length || /\s/u.test(text[at + 1]!))) return text.slice(0, at).trim()
    }
  }
  return text.trim()
}

/**
 * The cause a hold's recorded reason names, in the few words a row shows: the pool's and orchestrate's prefixes
 * stripped, and the first clause (its sentence or colon's lead) kept. The one rule every reader of a hold shares.
 */
export const holdCause = (reason: string): string => {
  let text = reason.trim()
  for (let pass = 0; pass < 3; pass++) {
    const before = text
    text = text
      .replace(/^dotfiles-opencode\.pool:\s*/i, "")
      .replace(/^held by the pool until .*?: not an error of the task; retry at or after that time\.\s*/i, "")
      .replace(/^the request is held:\s*/i, "")
    if (text === before) break
  }
  const allHeld = /^all pool accounts are held:\s*(.+)$/i.exec(text)
  let lead = text
  if (allHeld) lead = allHeld[1]!
  const clause = firstClause(lead)
  if (clause === "") return reason
  return clause
}
