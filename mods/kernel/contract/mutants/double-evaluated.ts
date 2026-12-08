// Mutant for W3: Sends each evaluated frame twice.
import { runMutant } from "./transport.ts"

await runMutant({
  send: async (response, write) => {
    await write(response)
    if (response.type === "evaluated") await write(response)
  },
})
