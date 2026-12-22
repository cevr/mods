// The kernel's live contracts in the simulated world, which gives a plugin no files or processes of its own: on Bun's,
// as OpenCode's host gives them.
import { BunServices } from "@effect/platform-bun"
import { Layer } from "effect"
import { live } from "./server.ts"

export const liveOnBun = (...args: Parameters<typeof live>) => live(...args).pipe(Layer.provide(BunServices.layer))
