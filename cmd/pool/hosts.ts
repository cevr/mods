// The composition root's one list of the providers' host sides (host.ts
// `Side`), in the catalog's order: the server and the owner's sign-in command
// read providers from it and name none (core-law.ts HOSTS).
import * as Anthropic from "./anthropic/host.ts"
import * as Antigravity from "./antigravity/host.ts"
import * as ChatGPT from "./chatgpt/host.ts"
import * as Go from "./go/host.ts"

/** Every provider's host side, in the catalog's order. */
export const HOSTS = [Anthropic.host, ChatGPT.host, Antigravity.host, Go.host] as const

/** The outside reader the root is made with, its live one and none: a test's pool reads no real profile. */
export { type AntigravityHost as RootHost, type AntigravityRoot as Root, liveAntigravity as liveRoot, NO_ANTIGRAVITY as NO_ROOT } from "./antigravity/host.ts"

/** A login store, what it reaches, and the auth plugin's registry of them. */
export { registerCredentialSource, StoreSource, type StoreReach } from "./anthropic/host.ts"
