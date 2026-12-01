// The tool server agy starts for an agy worker (its home's mcp_config.json):
// MCP over stdio offering the one cell tool. Each call goes to the plugin
// through the spool folder its one argument names (@dotfiles/opencode-acp-agent/spool)
// and its reply comes back as the tool's result. It ends when agy closes its
// stdin, or with agy's process group.
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { decodeLine, encodeLine } from "@dotfiles/opencode-acp-agent/acp"
import { ask, toolResult } from "@dotfiles/opencode-acp-agent/mcp"
import { callFile, decodeReply, encodeCall, replyFile } from "@dotfiles/opencode-acp-agent/spool"
import { Array as Arr, Clock, Duration, Effect, FileSystem, Option, Path, Queue, Random, Schedule, Schema, Stdio, Stream } from "effect"

/** A cell call looks for its reply this often, for at most two hours (longer than the kernel's longest call). */
const REPLY_POLL = Duration.millis(100)
const REPLY_POLLS = 2 * 3600 * 10

/** Hand `code` to the plugin and wait for its reply, read once it is renamed in. */
const handOver = Effect.fn("AcpBridge.handOver")(function* (spool: string, conversationId: string, code: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const id = `${(yield* Clock.currentTimeMillis).toString(36)}-${(yield* Random.nextInt).toString(36)}`
  const target = path.join(spool, callFile(id))
  yield* fs.writeFileString(`${target}.tmp`, encodeCall({ id, conversationId, code }))
  yield* fs.rename(`${target}.tmp`, target)
  const answer = path.join(spool, replyFile(id))
  const text = yield* fs.readFileString(answer).pipe(Effect.retry({ schedule: Schedule.spaced(REPLY_POLL), times: REPLY_POLLS }))
  yield* fs.remove(answer).pipe(Effect.ignore)
  return Option.getOrElse(decodeReply(text), () => ({ id, ok: false, text: "The cell's reply did not decode." }))
})

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const spool = Option.getOrElse(Arr.head(yield* stdio.args), () => ".")
  const out = yield* Queue.unbounded<string>()
  const send = (reply: Schema.Json) => Queue.offer(out, `${encodeLine(reply)}\n`)
  yield* Stream.fromQueue(out).pipe(Stream.run(stdio.stdout()), Effect.forkScoped)
  yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Option.match(decodeLine(line), {
        onNone: () => Effect.void,
        onSome: (message) => {
          const asked = ask(message)
          if (asked._tag === "Answer") return send(asked.reply)
          if (asked._tag === "Nothing") return Effect.void
          return handOver(spool, asked.conversationId, asked.code).pipe(
            Effect.map((reply) => toolResult(reply.ok, reply.text)),
            Effect.orElseSucceed(() => toolResult(false, "The cell could not be reached.")),
            Effect.flatMap((result) => send({ jsonrpc: "2.0", id: asked.id, result })),
            Effect.forkScoped,
          )
        },
      }),
    ),
  )
})

BunRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(BunServices.layer)))
