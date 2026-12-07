// How pool log lines identify an account: a short stable hash, never a label,
// email, secret key, or store slot name. Every provider shares this helper so
// holds, unread usage warnings, store refreshes, and reset logs correlate by
// account without writing human names or addresses to any log.
import { Array as Arr, Option } from "effect"

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu
const SLOT_ID = /\b(?:store|gent):[^\s),;:'"]+/gu
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

/** FNV-1a, 32 bits, as 8 lowercase hex digits. */
const fnv = (text: string): string => {
  let hash = 0x811c9dc5
  for (let at = 0; at < text.length; at++) {
    hash ^= text.charCodeAt(at)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

/** A short stable hash for one account (`acct:<12-hex>`), never its label, email, or key. */
export const logAccount = (credentialID: string): string =>
  `acct:${fnv(credentialID)}${fnv(`${credentialID}#`).slice(0, 4)}`

export interface LogAccountEntry {
  readonly credentialID: string
  readonly label?: string
}

const replaceEntry = (said: string, needle: string, replacement: string): string => {
  const escaped = escapeRegExp(needle)
  if (needle.length >= 2 || needle.startsWith('"')) {
    return said.replace(new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, "gu"), replacement)
  }
  return said
    .replace(new RegExp(`"${escaped}"`, "gu"), replacement)
    .replace(new RegExp(`(\\bon\\s+)${escaped}(?=[ :.,;]|$)`, "gu"), `$1${replacement}`)
    .replace(new RegExp(`(^|; )${escaped}(?=: )`, "gu"), `$1${replacement}`)
}

/**
 * Scrubs known account labels, credential ids, store slot ids, and email
 * addresses from a free-form string before writing it to a log line.
 */
export const scrubLogText = (text: string, accounts: ReadonlyArray<LogAccountEntry>): string => {
  const entries = Arr.dedupeWith(
    accounts.flatMap(({ credentialID, label }) => {
      const tag = logAccount(credentialID)
      const names: Array<{ readonly needle: string; readonly replacement: string }> = [
        { needle: credentialID, replacement: tag },
      ]
      const stripped = credentialID.replace(/^[a-z]+:/u, "")
      if (stripped.length > 0 && stripped !== credentialID) {
        names.push({ needle: stripped, replacement: tag })
      }
      const knownLabel = Option.filter(Option.fromUndefinedOr(label), (value) => value.length > 0)
      if (Option.isSome(knownLabel)) {
        names.push({ needle: `"${knownLabel.value}"`, replacement: tag })
        names.push({ needle: knownLabel.value, replacement: tag })
      }
      return names
    }),
    (left, right) => left.needle === right.needle,
  ).toSorted((left, right) => right.needle.length - left.needle.length)

  const afterNames = entries.reduce((said, entry) => replaceEntry(said, entry.needle, entry.replacement), text)
  return afterNames
    .replace(SLOT_ID, (matched) => logAccount(matched))
    .replace(EMAIL, "a login")
}
