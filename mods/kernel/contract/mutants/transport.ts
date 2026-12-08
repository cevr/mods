// The Bun worker with a broken transport: the real evaluator and loop
// (worker/program.ts `runWorker`) over fd 3 and 4, with one frame or marker
// dropped, doubled or moved by `breaks`. Each mutant breaks one obligation.
import type { Request, Response } from "../../frame.ts"
import { encodeFrame, makeFrameReader, outputMarker, REQUEST_FD, RESPONSE_FD } from "../../wire.ts"
import { runWorker, type Transport } from "../../worker/program.ts"

export interface Breaks {
  /** Sends `response` through `write` as it likes: not at all, twice, later. */
  readonly send?: (response: Response, write: (response: Response) => Promise<void>) => Promise<void>
  /** Writes the end-of-output marker through `write` as it likes. */
  readonly endOutput?: (token: string, write: (token: string) => Promise<void>) => Promise<void>
}

export const runMutant = async (breaks: Breaks) => {
  const writer = Bun.file(RESPONSE_FD).writer()
  let queue = Promise.resolve()
  const write = (response: Response) => {
    const encoded = encodeFrame(response)
    if (encoded._tag === "Oversized") return Promise.reject(new Error("oversized"))
    writer.write(encoded.bytes)
    queue = queue.then(async () => {
      await writer.flush()
    })
    return queue
  }
  const mark = (token: string) =>
    new Promise<void>((resolve, reject) => process.stdout.write(outputMarker(token), (error) => (error ? reject(error) : resolve())))
  const transport: Transport = {
    requests: (async function* () {
      const reader = makeFrameReader()
      for await (const chunk of Bun.file(REQUEST_FD).stream()) for (const text of reader.push(chunk).frames) yield JSON.parse(text) as Request
    })(),
    send: (response) => (breaks.send ? breaks.send(response, write) : write(response)),
    endOutput: (token) => (breaks.endOutput ? breaks.endOutput(token, mark) : mark(token)),
  }
  process.on("uncaughtException", () => undefined)
  process.on("unhandledRejection", () => undefined)
  await runWorker(transport, process.cwd(), () => undefined)
  process.exit(0)
}
