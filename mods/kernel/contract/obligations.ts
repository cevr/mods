// The worker's obligations (WORKER-CONTRACT.md, "Obligations"), each a check
// run from outside the process against any worker command. A check throws on
// a breach. Cell sources come from the engine table (engines.ts) alone.
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_PENDING_CALLS } from "../limits.ts"
import { cellsOf, type Cells } from "./engines.ts"
import { isCall, isReady, isType, runCell, start, type Call, type Command, type Worker } from "./driver.ts"

export interface Context {
  readonly command: Command
  readonly cells: Cells
  /** The session's working directory, a scratch one, without symlinks. */
  readonly directory: string
}

export interface Obligation {
  readonly id: string
  readonly title: string
  readonly check: (context: Context) => Promise<void>
}

/** How long a frame that should already be on its way may take. */
const SOON_MS = 2_000

/** `body` with a started worker that said ready; the worker is killed and its exit awaited after. */
export const withWorker = async <A>(context: Context, body: (worker: Worker) => Promise<A>): Promise<A> => {
  const worker = start(context.command, context.directory)
  try {
    await worker.take(isReady)
    return await body(worker)
  } finally {
    worker.kill()
    await worker.exited
  }
}

/** A scratch working directory for `command`'s checks, removed after. */
export const inScratch = async <A>(command: Command, body: (context: Context) => Promise<A>): Promise<A> => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "kernel-contract-")))
  try {
    return await body({ command, cells: cellsOf(command), directory })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const echo = (call: Call) => ({ ok: true as const, value: call.input })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export const OBLIGATIONS: ReadonlyArray<Obligation> = [
  {
    id: "W1",
    title: "says ready first: its first frame is ready, within READY_MS of the start",
    check: async (context) => {
      const worker = start(context.command, context.directory)
      try {
        await worker.take(isReady)
        const first = worker.frames()[0]
        assert.equal(first?.type, "ready")
      } finally {
        worker.kill()
        await worker.exited
      }
    },
  },
  {
    id: "W2",
    title: "every frame it writes is one Response (frame.ts), one JSON value per line",
    check: (context) =>
      withWorker(context, async (worker) => {
        await runCell(worker, context.cells.printAndValue.source)
        await runCell(worker, context.cells.callTool.source, { tools: [context.cells.callTool.tool], answer: echo })
        worker.send({ type: "snapshot", id: "s1" })
        await worker.take(isType("snapshot", "s1"))
        assert.deepEqual(worker.events.filter((event) => event.kind === "bad"), [])
      }),
  },
  {
    id: "W3",
    title: "answers an evaluate with one evaluated of its id: console output, then the last value",
    check: (context) =>
      withWorker(context, async (worker) => {
        const { evaluated, id } = await runCell(worker, context.cells.printAndValue.source)
        assert.equal(evaluated.ok, true)
        assert.equal(evaluated.display, context.cells.printAndValue.display)
        await sleep(100)
        assert.equal(worker.frames().filter(isType("evaluated", id)).length, 1)
      }),
  },
  {
    id: "W4",
    title: "ends a cell's stdout with the marker carrying its token, before its result frame; raw writes stay out of the display",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.rawStdout
        const { token, evaluated, output } = await runCell(worker, cell.source)
        await worker.marker(token, SOON_MS)
        assert.ok(output().includes(cell.text), "the raw write reached stdout")
        assert.ok(!evaluated.display.includes(cell.text), "the raw write is not in the display")
        const marker = worker.events.findIndex((event) => event.kind === "marker" && event.token === token)
        const raw = worker.events.findIndex((event) => event.kind === "output" && event.text.includes(cell.text))
        assert.ok(raw < marker, "the cell's output comes before its marker")
      }),
  },
  {
    id: "W5",
    title: "a cell that throws is evaluated ok: false with the error in its display, and keeps what it bound before",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.throwAfterBind
        const { evaluated } = await runCell(worker, cell.source)
        assert.equal(evaluated.ok, false)
        assert.ok(evaluated.display.includes(cell.message), evaluated.display)
        const next = await runCell(worker, context.cells.readThrown.source)
        assert.equal(next.evaluated.ok, true)
        assert.equal(next.evaluated.display, context.cells.readThrown.display)
      }),
  },
  {
    id: "W6",
    title: "names the bindings a cell added in bindings, and keeps them for the next cell",
    check: (context) =>
      withWorker(context, async (worker) => {
        const { evaluated } = await runCell(worker, context.cells.bind.source)
        assert.ok(evaluated.bindings.includes(context.cells.bind.name), JSON.stringify(evaluated.bindings))
        const next = await runCell(worker, context.cells.readBind.source)
        assert.equal(next.evaluated.display, context.cells.readBind.display)
      }),
  },
  {
    id: "W7",
    title: "asks the host for a listed tool with one call frame, and resumes the cell with the reply's value",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.callTool
        const { evaluated, calls } = await runCell(worker, cell.source, { tools: [cell.tool], answer: echo })
        assert.equal(calls.length, 1)
        assert.equal(calls[0]?.name, cell.tool)
        assert.deepEqual(calls[0]?.input, cell.input)
        assert.equal(typeof calls[0]?.explicit, "boolean")
        assert.equal(evaluated.ok, true)
        assert.equal(evaluated.display, "5")
      }),
  },
  {
    id: "W8",
    title: "a reply with ok: false fails the call in the cell, with the host's message, and the cell can catch it",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.callFails
        const { evaluated } = await runCell(worker, cell.source, { tools: [cell.tool], answer: () => ({ ok: false, message: "nope" }) })
        assert.equal(evaluated.ok, true)
        assert.ok(evaluated.display.includes("nope"), evaluated.display)
      }),
  },
  {
    id: "W9",
    title: "sends the calls a cell started together before any is answered, each with its own id, and at most MAX_PENDING_CALLS unanswered",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.parallel
        const count = MAX_PENDING_CALLS + 8
        worker.expect("tp")
        worker.send({ type: "evaluate", id: "p", token: "tp", source: cell.source(count), tools: [{ id: cell.tool, description: "echo" }], withheld: [] })
        const first: Call[] = []
        for (let index = 0; index < MAX_PENDING_CALLS; index++) first.push(await worker.take(isCall, SOON_MS))
        await sleep(300)
        assert.equal(worker.frames().filter(isCall).length, MAX_PENDING_CALLS, "no call past the limit before a reply")
        assert.equal(new Set(first.map((each) => each.call)).size, first.length, "each call has its own id")
        const replied = new Set<string>()
        const reply = (call: Call) => {
          replied.add(call.call)
          worker.send({ type: "reply", call: call.call, ok: true, value: call.input })
        }
        first.forEach(reply)
        while (replied.size < count) reply(await worker.take(isCall, SOON_MS))
        const evaluated = await worker.take(isType("evaluated", "p"))
        assert.equal(evaluated.display, String(count))
      }),
  },
  {
    id: "W10",
    title: "a tool the listing lacks fails in the cell and never reaches the host",
    check: (context) =>
      withWorker(context, async (worker) => {
        const { evaluated, calls } = await runCell(worker, context.cells.unknownTool.source, { tools: ["echo"], answer: echo })
        assert.equal(calls.length, 0)
        assert.equal(evaluated.display, context.cells.unknownTool.display)
      }),
  },
  {
    id: "W11",
    title: "calls left pending in the cell's last value are settled before the display",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.settledValue
        const { evaluated } = await runCell(worker, cell.source, { tools: [cell.tool], answer: (call) => ({ ok: true, value: { n: Number((call.input as { n: number }).n) * 100 } }) })
        assert.ok(evaluated.display.includes("100") && evaluated.display.includes("200"), evaluated.display)
      }),
  },
  {
    id: "W12",
    title: "names attached files in attached: absolute against the working directory, each once, in order",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.attach
        const { evaluated } = await runCell(worker, cell.source)
        assert.deepEqual(evaluated.attached, cell.files.map((file) => join(context.directory, file)))
      }),
  },
  {
    id: "W13",
    title: "answers a snapshot with its bindings for the store, and names each one it cannot carry in omitted",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.keptAndLive
        await runCell(worker, cell.source)
        worker.send({ type: "snapshot", id: "s" })
        const snapshot = await worker.take(isType("snapshot", "s"))
        assert.ok(snapshot.bindings.some((each) => each.name === cell.kept), "the data binding is stored")
        assert.ok(snapshot.omitted.some((each) => each.name === cell.live), "the live binding is named as omitted")
        assert.ok(!snapshot.bindings.some((each) => each.name === cell.live), "the live binding is not stored")
      }),
  },
  {
    id: "W14",
    title: "a fresh worker restores another's snapshot: restored names them, and the next cell reads the values",
    check: async (context) => {
      const cell = context.cells.keptAndLive
      const stored = await withWorker(context, async (worker) => {
        await runCell(worker, cell.source)
        worker.send({ type: "snapshot", id: "s" })
        return (await worker.take(isType("snapshot", "s"))).bindings
      })
      await withWorker(context, async (worker) => {
        worker.send({ type: "restore", id: "r", bindings: stored })
        const restored = await worker.take(isType("restored", "r"))
        assert.ok(restored.names.includes(cell.kept), JSON.stringify(restored.names))
        const { evaluated } = await runCell(worker, context.cells.readKept.source)
        assert.equal(evaluated.display, context.cells.readKept.display)
      })
    },
  },
  {
    id: "W15",
    title: "a reply with running: <handle> fails the awaiting cell with that handle, and the cell goes on",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.held
        const { evaluated } = await runCell(worker, cell.source, {
          tools: [cell.tool, "handles.get"],
          answer: (call) => (call.name === cell.tool ? { ok: true, value: null, running: "h_held" } : { ok: true, value: { state: "open" } }),
        })
        assert.equal(evaluated.ok, true)
        assert.equal(evaluated.display, "h_held")
      }),
  },
  {
    id: "W16",
    title: "answers a cut at once with cutting, then with the cell as it stood (cut, snapshot included), and makes no call after",
    check: (context) =>
      withWorker(context, async (worker) => {
        const cell = context.cells.awaitForever
        worker.expect("tk")
        worker.send({ type: "evaluate", id: "k", token: "tk", source: cell.source, tools: [{ id: cell.tool, description: "echo" }], withheld: [] })
        const call = await worker.take(isCall)
        worker.send({ type: "cut", id: "x", reason: "waiting", calls: [{ call: call.call, state: "pending" }] })
        const answers = await Promise.all([worker.take(isType("cutting", "x"), SOON_MS), worker.take(isType("cut", "x"), SOON_MS)])
        const frames = worker.frames()
        const cutting = frames.indexOf(answers[0])
        const cut = frames.indexOf(answers[1])
        assert.ok(cutting < cut, "cutting comes before the cut's answer")
        assert.ok(Array.isArray(answers[1].snapshot.bindings))
        assert.equal(frames.slice(cutting).filter(isCall).length, 0, "no call after cutting")
        await worker.marker("tk", SOON_MS)
      }),
  },
  {
    id: "W17",
    title: "exits 0 once the host closes its request pipe",
    check: async (context) => {
      const worker = start(context.command, context.directory)
      try {
        await worker.take(isReady)
        worker.close()
        const code = await Promise.race([worker.exited, sleep(5_000).then(() => "still running" as const)])
        assert.equal(code, 0)
      } finally {
        worker.kill()
        await worker.exited
      }
    },
  },
  {
    id: "W18",
    title: "dies with its host, even while a cell computes",
    check: async (context) => {
      const host = Bun.spawn([process.execPath, join(import.meta.dir, "orphan.fixture.ts"), JSON.stringify(context.command), context.cells.spin.source], {
        cwd: context.directory,
        stdout: "pipe",
        stderr: "inherit",
      })
      const pid = Number((await new Response(host.stdout).text()).trim())
      await host.exited
      assert.ok(Number.isInteger(pid) && pid > 0, "the fixture host named its worker")
      const alive = () => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      }
      for (let waited = 0; waited < 5_000 && alive(); waited += 50) await sleep(50)
      const left = alive()
      if (left) process.kill(-pid, "SIGKILL")
      assert.equal(left, false, "the orphaned worker is gone")
    },
  },
]

export const obligation = (id: string): Obligation => {
  const found = OBLIGATIONS.find((each) => each.id === id)
  if (found === undefined) throw new Error(`no obligation ${id}`)
  return found
}
