// The provider seam's refusal readers: how a provider's wire answer (its status, error type and headers) becomes the
// pool's `Refusal` (quota.ts). Each provider's host side gives one (cmd/pool/host.ts `refusal`); the readers every
// provider shares are here. The pool core reads no status code or error name.
import { Match, Option } from "effect"
import { Refusal, type RefusalScope } from "../quota.ts"

/** A refused answer as it came back: its status, its body's error type when it reads, and a header by name. */
export interface WireAnswer {
  readonly status: number
  readonly errorType: Option.Option<string>
  readonly header: (name: string) => Option.Option<string>
}

/** How far a limit reaches, from the answer: a provider's own reader, or `byStatus`. */
export type ScopeOf = (status: number, header: (name: string) => Option.Option<string>) => RefusalScope

/** The reach a provider that reads nothing more has: a 429 holds the request's model alone, any other the login. */
export const byStatus: ScopeOf = (status) => Match.value(status).pipe(Match.when(429, (): RefusalScope => "model"), Match.orElse((): RefusalScope => "account"))

/**
 * Whether a model request's answer is the account refusing the request's model, the same class for every provider:
 * a 4xx that is neither 401 (a sign-in) nor 429 (a limit), and either 403 or a body whose error type is
 * `permission_error` (a key whose organisation lacks the model's region was answered with a 400 so). Any
 * other 4xx is no class the pool knows: it holds nothing and the host's own error stands.
 */
export const refusesModel = (status: number, errorType: Option.Option<string>): boolean =>
  status >= 400 && status < 500 && status !== 401 && status !== 429 && (status === 403 || Option.contains(errorType, "permission_error"))

/**
 * The mapping every provider had before the seam: a 401 the login's sign-in; a 429 a limit as far as `scope` reads
 * it; a refusal of the model (`refusesModel`) the login's; any other 4xx unrecognised.
 */
export const presentRefusal = (scope: ScopeOf) => (answer: WireAnswer): Refusal =>
  Match.value(answer.status).pipe(
    Match.when(401, () => Refusal.cases.SignIn.make({})),
    Match.when(429, () => Refusal.cases.Limit.make({ scope: scope(429, answer.header) })),
    Match.when((status) => refusesModel(status, answer.errorType), () => Refusal.cases.Forbidden.make({})),
    Match.orElse(() => Refusal.cases.Unrecognised.make({})),
  )

/** A refused answer in a few words for a log line: its status and error type, never its body. */
export const answeredText = (answer: Pick<WireAnswer, "status" | "errorType">): string =>
  `${answer.status} (${Option.getOrElse(answer.errorType, () => "no error type")})`
