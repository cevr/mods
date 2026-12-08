// Mutant for W16: Sends a cut's answer before its cutting frame.
import type { Response } from "../../frame.ts"
import { runMutant } from "./transport.ts"

let held: Response | undefined

await runMutant({
  send: (response, write) => {
    if (response.type === "cutting") {
      held = response
      return Promise.resolve()
    }
    if (response.type !== "cut" || held === undefined) return write(response)
    const cutting = held
    return write(response).then(() => write(cutting))
  },
})
