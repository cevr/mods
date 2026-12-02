// The spool's "same file" checks on a file system that reuses inode numbers at
// once, as Linux does (ext4, tmpfs, btrfs hand a freed number to the next file
// made): an in-memory FileSystem whose allocator gives the most recently freed
// number to the next file or folder made, and frees a number only when its
// file has no name and no open handle. A test swaps the file (or the root) for
// a new one before each operation of the read in turn, so the new one takes
// the old one's number whenever nothing holds the old one.
//
// Every device-and-inode compare in the spool, one row each (README, "No
// version is reused"):
// - `same` (the root's name against the anchor): compares against the handle
//   the anchor holds open: pinned. Below, the root replaced at every step of an
//   anchor and a read: a read never returns a file of a root the anchor does
//   not hold.
// - `readBounded`'s last look (the name against the opened file): made while
//   the handle is open: pinned. Below, the file replaced at every step: bytes
//   come back only when the name still names the file they were read from.
// - `anchor`'s and `readBounded`'s first looks: no identity (they only keep a
//   link, a FIFO or a non-folder from being opened); what is judged is the
//   held file. Below, a swap before the open yields the new file, judged whole.
// - A file's links and size: read from the open handle, not compared.
import { expect } from "bun:test"
import { ByteSize, Effect, FileSystem, Option, Path, Result } from "effect"
import * as Seed from "../../../sim/seed.ts"
import { ResultFile } from "../service.ts"
import { anchor, readBounded, readIn } from "./spool.ts"

interface Node {
  readonly id: number
  readonly ino: bigint
  readonly type: "File" | "Directory" | "FIFO"
  mode: number
  readonly bytes: Uint8Array
  names: number
  opens: number
}

/** The in-memory file system, one operation at a time: `stop` is the operation a test runs its swap before. */
interface Disk {
  readonly fs: FileSystem.FileSystem
  /** The file at `path` now: its node, if any. */
  readonly at: (path: string) => Option.Option<Node>
  /** The node the last `lstat` of `path` found: what a check made by looking acted on. */
  readonly looked: (path: string) => Option.Option<Node>
  /** The node an open handle holds. */
  readonly held: (file: FileSystem.File) => Option.Option<Node>
  readonly makeDir: (path: string) => Node
  readonly makeFile: (path: string, text: string) => Node
  readonly makeFifo: (path: string) => Node
  readonly removeTree: (path: string) => void
  /** How many operations ran. */
  readonly ops: () => number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Nothing at `path`: the platform's own NotFound (an empty file system's answer). */
const notFound = (path: string) => FileSystem.makeNoop({}).access(path).pipe(Effect.andThen(Effect.die("an empty file system found a file")))

/** A disk whose `swap` runs once, before operation number `stop` (counting from 0). */
const disk = (stop: number, swap: (d: Disk) => void): Disk => {
  const nodes = new Map<string, Node>()
  const handles = new WeakMap<FileSystem.File, Node>()
  const looks = new Map<string, Node>()
  const free: Array<bigint> = []
  const counter = { next: 2n, made: 0, ops: 0 }
  const allocate = () =>
    Option.getOrElse(Option.fromNullishOr(free.pop()), () => {
      counter.next += 1n
      return counter.next
    })
  const release = (node: Node) => {
    if (node.names === 0 && node.opens === 0) free.push(node.ino)
  }
  const make = (path: string, type: Node["type"], bytes: Uint8Array) => {
    counter.made += 1
    const node: Node = { id: counter.made, ino: allocate(), type, mode: 0o700, bytes, names: 1, opens: 0 }
    nodes.set(path, node)
    return node
  }
  const removeTree = (path: string) => {
    const doomed = [...nodes.keys()].filter((each) => each === path || each.startsWith(`${path}/`)).toSorted((a, b) => b.length - a.length)
    for (const each of doomed) {
      const node = Option.fromNullishOr(nodes.get(each))
      nodes.delete(each)
      Option.map(node, (gone) => {
        gone.names -= 1
        release(gone)
      })
    }
  }
  const at = (path: string) => Option.fromNullishOr(nodes.get(path))
  const info = (node: Node): FileSystem.File.Info => ({
    type: node.type,
    mtime: Option.none(),
    atime: Option.none(),
    birthtime: Option.none(),
    dev: 1n,
    ino: Option.some(node.ino),
    mode: node.mode,
    nlink: Option.some(BigInt(node.names)),
    uid: Option.none(),
    gid: Option.none(),
    rdev: Option.none(),
    size: ByteSize.bytes(node.bytes.length),
    blksize: Option.none(),
    blocks: Option.none(),
  })
  /** One operation: the swap first when this is the one it waits for. */
  const step = <A, E, R>(body: () => Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      if (counter.ops === stop) swap(self)
      counter.ops += 1
      return body()
    })
  const found = (path: string) => Option.match(at(path), { onNone: () => notFound(path), onSome: Effect.succeed })
  const fs = FileSystem.makeNoop({
    realPath: (path) => step(() => Effect.as(found(path), path)),
    lstat: (path) =>
      step(() =>
        Effect.map(found(path), (node) => {
          looks.set(path, node)
          return info(node)
        }),
      ),
    stat: (path) => step(() => Effect.map(found(path), info)),
    chmod: (path, mode) =>
      step(() =>
        Effect.map(found(path), (node) => {
          node.mode = mode
        }),
      ),
    makeDirectory: (path) => step(() => Effect.sync(() => Option.getOrElse(at(path), () => make(path, "Directory", new Uint8Array()))).pipe(Effect.asVoid)),
    open: (path, options) =>
      step(() =>
        Effect.acquireRelease(
          Effect.flatMap(found(path.replace(/\/\.$/, "")), (node) => {
            if (path.endsWith("/.") && node.type !== "Directory") return notFound(path)
            // The fake does not leave a test hanging when a read-only FIFO open would block on the OS.
            if (node.type === "FIFO" && options?.flag !== "r+") return Effect.die("a FIFO open would block here")
            node.opens += 1
            const file: FileSystem.File = {
              [FileSystem.FileTypeId]: FileSystem.FileTypeId,
              stat: Effect.sync(() => info(node)),
              readAlloc: (size) => Effect.succeed(Option.liftPredicate(node.bytes.slice(0, size), (bytes) => bytes.length > 0)),
              seek: () => Effect.die("unused"),
              sync: Effect.void,
              read: () => Effect.die("unused"),
              truncate: () => Effect.die("unused"),
              write: () => Effect.die("unused"),
              writeAll: () => Effect.die("unused"),
            }
            handles.set(file, node)
            return Effect.succeed(file)
          }),
          (file) =>
            Effect.sync(() =>
              Option.map(Option.fromNullishOr(handles.get(file)), (node) => {
                node.opens -= 1
                release(node)
              }),
            ),
        ),
      ),
  })
  // Read by `step` only once an operation runs, after it is made.
  const self: Disk = {
    fs,
    at,
    looked: (path) => Option.fromNullishOr(looks.get(path)),
    held: (file) => Option.fromNullishOr(handles.get(file)),
    makeDir: (path) => make(path, "Directory", new Uint8Array()),
    makeFile: (path, text) => make(path, "File", encoder.encode(text)),
    makeFifo: (path) => make(path, "FIFO", new Uint8Array()),
    removeTree,
    ops: () => counter.ops,
  }
  return self
}

/** Every stop from before the first operation to past the last one of a clean run of `run` on `prepared`. */
const everyStop = <A, E, R>(prepared: (stop: number) => Disk, run: (d: Disk) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const clean = prepared(-1)
    yield* Effect.scoped(run(clean))
    return Array.from({ length: clean.ops() + 1 }, (_, stop) => stop)
  })

Seed.simulationTest(
  "the fake reuses a freed inode number for the next file at once, and never one an open handle holds",
  Effect.scoped(
    Effect.gen(function* () {
      const d = disk(-1, () => {})
      d.makeDir("/s")
      const first = d.makeFile("/s/f", "one")
      d.removeTree("/s/f")
      const second = d.makeFile("/s/f", "two")
      expect(second.ino).toBe(first.ino)
      const handle = yield* d.fs.open("/s/f")
      d.removeTree("/s/f")
      const third = d.makeFile("/s/f", "three")
      expect([third.ino === second.ino, Option.map(d.held(handle), (node) => node.id)]).toEqual([false, Option.some(second.id)])
    }),
  ),
)

const FILE = "/s/f"
const swapFile = (d: Disk) => {
  d.removeTree(FILE)
  d.makeFile(FILE, "new")
}

Seed.simulationTest(
  "a FIFO substituted at open is refused without waiting on another endpoint, for both a file and the root",
  Effect.scoped(Effect.gen(function* () {
    const file = disk(1, (d) => {
      d.removeTree(FILE)
      d.makeFifo(FILE)
    })
    file.makeDir("/s")
    file.makeFile(FILE, "original")
    const read = yield* readBounded(file.fs, FILE, 100)
    expect(read).toEqual(ResultFile.cases.Refused.make({ reason: "/s/f is a FIFO, not a file" }))

    // realPath(parent), lstat(root), chmod(root), open(root).
    const root = disk(3, (d) => {
      d.removeTree("/parent/root")
      d.makeFifo("/parent/root")
    })
    root.makeDir("/parent")
    root.makeDir("/parent/root")
    const path = yield* Path.Path
    expect(Result.isFailure(yield* Effect.result(anchor(root.fs, path, "/parent/root", false)))).toBe(true)
  })).pipe(Effect.provide(Path.layer)),
)

Seed.simulationTest(
  "a directory replaced by a link at open refuses before reading the misplaced file's bytes",
  Effect.scoped(Effect.gen(function* () {
    const dir = "/state/root/review"
    const target = `${dir}/result`
    const diskFs = disk(-1, () => {})
    for (const each of ["/state", "/state/root", dir, "/outside"]) diskFs.makeDir(each)
    diskFs.makeFile(target, "original")
    diskFs.makeFile("/outside/result", "misplaced")
    let swapped = false
    const fs = FileSystem.makeNoop({
      ...diskFs.fs,
      lstat: (name) => diskFs.fs.lstat(name).pipe(Effect.map((info) => {
        if (swapped && name === dir) return { ...info, type: "SymbolicLink" }
        return info
      })),
      open: (name, options) => Effect.gen(function* () {
        if (name !== target) return yield* diskFs.fs.open(name, options)
        swapped = true
        const opened = yield* diskFs.fs.open("/outside/result", options)
        return { ...opened, readAlloc: () => Effect.die("the misplaced file was read") }
      }),
    })
    const path = yield* Path.Path
    const at = yield* Effect.flatMap(anchor(fs, path, "/state/root", false), Effect.fromOption)
    const result = yield* readIn(fs, path, at, ["review"], "result", 100)
    expect([swapped, result._tag]).toEqual([true, "Refused"])
  })).pipe(Effect.provide(Path.layer)),
)

Seed.simulationTest(
  "the file replaced by one that takes its inode number, before each operation of a read: bytes come back only from the file the name still names",
  Effect.gen(function* () {
    const read = (d: Disk) => readBounded(d.fs, FILE, 100)
    const prepared = (stop: number) => {
      const d = disk(stop, swapFile)
      d.makeDir("/s")
      d.makeFile(FILE, "old")
      return d
    }
    const stops = yield* everyStop(prepared, read)
    const seen = yield* Effect.forEach(stops, (stop) =>
      Effect.gen(function* () {
        const d = prepared(stop)
        const result = yield* Effect.scoped(read(d))
        const named = Option.map(d.looked(FILE), (node) => decoder.decode(node.bytes))
        const got = ResultFile.match(result, { Bytes: (bytes) => Option.some(decoder.decode(bytes.bytes)), Absent: () => Option.none(), Refused: () => Option.none() })
        // The law: bytes returned are the bytes of the file the name named at the read's last look at it.
        expect({ stop, got: Option.isSome(got) && !(Option.isSome(named) && got.value === named.value) }).toEqual({ stop, got: false })
        return result._tag
      }),
    )
    // A swap before the open reads the new file whole; one while the file is held is refused; none, the old file.
    expect(seen.at(0)).toBe("Bytes")
    expect(seen).toContain("Refused")
    expect(seen.at(-1)).toBe("Bytes")
  }).pipe(Effect.provide(Path.layer)),
)

const ROOT = "/state/leaf-review"
const swapRoot = (d: Disk) => {
  d.removeTree(ROOT)
  d.makeDir(ROOT)
  d.makeDir(`${ROOT}/reviews`)
  d.makeDir(`${ROOT}/reviews/r`)
  d.makeFile(`${ROOT}/reviews/r/f`, "planted")
}

Seed.simulationTest(
  "the spool root replaced by one that takes its inode number, before each operation of the anchor and a read: a read never returns a file of a root the anchor does not hold",
  Effect.gen(function* () {
    const path = yield* Path.Path
    const prepared = (stop: number) => {
      const d = disk(stop, swapRoot)
      d.makeDir("/state")
      d.makeDir(ROOT)
      d.makeDir(`${ROOT}/reviews`)
      d.makeDir(`${ROOT}/reviews/r`)
      d.makeFile(`${ROOT}/reviews/r/f`, "staged")
      return d
    }
    const run = (d: Disk) =>
      Effect.gen(function* () {
        const at = yield* anchor(d.fs, path, ROOT, false)
        return yield* Option.match(at, {
          onNone: () => Effect.succeed({ result: ResultFile.cases.Absent.make({}), holds: Option.none<number>() }),
          onSome: (found) => Effect.map(readIn(d.fs, path, found, ["reviews", "r"], "f", 100), (result) => ({ result, holds: Option.map(d.held(found.pin), (node) => node.id) })),
        })
      }).pipe(Effect.catchTag("Unsafe", () => Effect.succeed({ result: ResultFile.cases.Refused.make({ reason: "unsafe" }), holds: Option.none<number>() })))
    const stops = yield* everyStop(prepared, run)
    const seen = yield* Effect.forEach(stops, (stop) =>
      Effect.scoped(
        Effect.gen(function* () {
          const d = prepared(stop)
          const { result, holds } = yield* run(d)
          const root = Option.map(d.looked(ROOT), (node) => node.id)
          // The law: bytes come back only from below the root the anchor holds, which the name named at the last look at it
          // (the check every operation acts on; nothing can close the window after a last look, only make it the last).
          const sound = result._tag !== "Bytes" || (Option.isSome(holds) && Option.isSome(root) && holds.value === root.value)
          expect({ stop, sound }).toEqual({ stop, sound: true })
          return ResultFile.match(result, { Bytes: (bytes) => decoder.decode(bytes.bytes), Absent: () => "Absent", Refused: () => "Refused" })
        }),
      ),
    )
    // Replaced before the anchor opens it: the new root is the spool, read whole; while held: refused; never: staged.
    expect(seen.at(0)).toBe("planted")
    expect(seen).toContain("Refused")
    expect(seen.at(-1)).toBe("staged")
  }).pipe(Effect.provide(Path.layer)),
)
