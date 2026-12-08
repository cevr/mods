// Mutant for W1: Drops its ready frame.
import { runMutant } from "./transport.ts"

await runMutant({
  send: (response, write) => (response.type === "ready" ? Promise.resolve() : write(response)),
})
