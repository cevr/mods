// Cross-session, run-scoped shared store (S1): compare-and-set writes over
// OpenCode's shared kv storage, with two or more writers, interleaved reads and
// setIf(expectedRev), server restarts, and mid-write worker crashes (torn IPC).
//
// Run (positive invariants — expect 0 violations):
//   quint run mods/kernel/shared-store.qnt --backend=typescript --max-samples=20000 --max-steps=30 --invariant=safe
//   quint test mods/kernel/shared-store.qnt
//
// Run (named negative check — blind write MUST violate noLostAck):
//   quint run mods/kernel/shared-store.qnt --backend=typescript --step=stepBlind --max-samples=5000 --max-steps=20 --invariant=noLostAck
module sharedStore {
  type Phase = str

  type Writer = {
    phase: Phase,
    seenRev: int,
    seenItems: Set[int],
    pendingOp: int,
  }

  type Store = {
    rev: int,
    items: Set[int],
    torn: bool,
  }

  pure val WRITERS: Set[int] = Set(1, 2)
  pure val MAX_OPS: int = 4

  pure val idleWriter: Writer = {
    phase: "idle",
    seenRev: 0,
    seenItems: Set(),
    pendingOp: 0,
  }

  var store: Store
  var writers: int -> Writer
  var nextOp: int
  var acked: Set[int]
  var serverUp: bool
  var lastCommittedRev: int
  var revStrictlyIncreased: bool
  var usedBlind: bool
  var readerSawTorn: bool

  action init = all {
    store' = { rev: 0, items: Set(), torn: false },
    writers' = WRITERS.mapBy(_ => idleWriter),
    nextOp' = 1,
    acked' = Set(),
    serverUp' = true,
    lastCommittedRev' = -1,
    revStrictlyIncreased' = true,
    usedBlind' = false,
    readerSawTorn' = false,
  }

  action beginRead(w: int): bool = all {
    serverUp,
    writers.get(w).phase == "idle",
    nextOp <= MAX_OPS,
    writers' = writers.put(w, {
      phase: "read",
      seenRev: store.rev,
      seenItems: store.items,
      pendingOp: nextOp,
    }),
    nextOp' = nextOp + 1,
    readerSawTorn' = (readerSawTorn or store.torn),
    store' = store,
    acked' = acked,
    serverUp' = serverUp,
    lastCommittedRev' = lastCommittedRev,
    revStrictlyIncreased' = revStrictlyIncreased,
    usedBlind' = usedBlind,
  }

  action stageWrite(w: int): bool = all {
    serverUp,
    writers.get(w).phase == "read",
    writers' = writers.put(w, { ...writers.get(w), phase: "staged" }),
    store' = store,
    nextOp' = nextOp,
    acked' = acked,
    serverUp' = serverUp,
    lastCommittedRev' = lastCommittedRev,
    revStrictlyIncreased' = revStrictlyIncreased,
    usedBlind' = usedBlind,
    readerSawTorn' = readerSawTorn,
  }

  // Atomic compare-and-set: succeeds iff expectedRev == store.rev.
  action commitCas(w: int): bool = {
    val cur = writers.get(w)
    val won = cur.seenRev == store.rev
    val nextRev = store.rev + 1
    all {
      serverUp,
      cur.phase == "staged",
      store' = if (won) { rev: nextRev, items: cur.seenItems.union(Set(cur.pendingOp)), torn: false } else store,
      acked' = if (won) acked.union(Set(cur.pendingOp)) else acked,
      lastCommittedRev' = if (won) store.rev else lastCommittedRev,
      revStrictlyIncreased' = if (won) (revStrictlyIncreased and nextRev > store.rev) else revStrictlyIncreased,
      writers' = writers.put(w, idleWriter),
      nextOp' = nextOp,
      serverUp' = serverUp,
      usedBlind' = usedBlind,
      readerSawTorn' = readerSawTorn,
    }
  }

  // Host commits CAS atomically, then server crashes before the ack reply reaches the caller.
  action commitCasLostReply(w: int): bool = {
    val cur = writers.get(w)
    val nextRev = store.rev + 1
    all {
      serverUp,
      cur.phase == "staged",
      cur.seenRev == store.rev,
      store' = { rev: nextRev, items: cur.seenItems.union(Set(cur.pendingOp)), torn: false },
      lastCommittedRev' = store.rev,
      revStrictlyIncreased' = (revStrictlyIncreased and (nextRev > store.rev)),
      serverUp' = false,
      writers' = WRITERS.mapBy(id => if (writers.get(id).phase == "staged") idleWriter else writers.get(id)),
      nextOp' = nextOp,
      acked' = acked,
      usedBlind' = usedBlind,
      readerSawTorn' = readerSawTorn,
    }
  }

  // Kernel worker SIGKILL mid-IPC frame: SQLite WAL never commits a torn entry; in-flight frame is discarded.
  action crashMidWrite(w: int): bool = all {
    serverUp,
    writers.get(w).phase == "staged",
    writers' = writers.put(w, idleWriter),
    store' = store,
    nextOp' = nextOp,
    acked' = acked,
    serverUp' = serverUp,
    lastCommittedRev' = lastCommittedRev,
    revStrictlyIncreased' = revStrictlyIncreased,
    usedBlind' = usedBlind,
    readerSawTorn' = readerSawTorn,
  }

  // Server stops unexpectedly: committed kv survives; staged IPC frames drop; stale read snapshots may persist.
  action serverCrash: bool = all {
    serverUp,
    serverUp' = false,
    writers' = WRITERS.mapBy(id => if (writers.get(id).phase == "staged") idleWriter else writers.get(id)),
    store' = store,
    nextOp' = nextOp,
    acked' = acked,
    lastCommittedRev' = lastCommittedRev,
    revStrictlyIncreased' = revStrictlyIncreased,
    usedBlind' = usedBlind,
    readerSawTorn' = readerSawTorn,
  }

  action serverRestart: bool = all {
    not(serverUp),
    serverUp' = true,
    store' = store,
    writers' = writers,
    nextOp' = nextOp,
    acked' = acked,
    lastCommittedRev' = lastCommittedRev,
    revStrictlyIncreased' = revStrictlyIncreased,
    usedBlind' = usedBlind,
    readerSawTorn' = readerSawTorn,
  }

  // Independent reader checks the committed store (never sees a torn value).
  action observeRead: bool = all {
    serverUp,
    readerSawTorn' = (readerSawTorn or store.torn),
    store' = store,
    writers' = writers,
    nextOp' = nextOp,
    acked' = acked,
    serverUp' = serverUp,
    lastCommittedRev' = lastCommittedRev,
    revStrictlyIncreased' = revStrictlyIncreased,
    usedBlind' = usedBlind,
  }

  // Safe specification: compare-and-set ONLY. Blind writes do not exist in the step relation.
  action step = any {
    nondet w = WRITERS.oneOf()
    any {
      beginRead(w),
      stageWrite(w),
      commitCas(w),
      commitCasLostReply(w),
      crashMidWrite(w),
    },
    serverCrash,
    serverRestart,
    observeRead,
  }

  // ── Named Negative Check (mutant: blind write without expectedRev guard) ──

  action commitBlind(w: int): bool = {
    val cur = writers.get(w)
    val nextRev = store.rev + 1
    all {
      serverUp,
      cur.phase == "staged",
      store' = { rev: nextRev, items: cur.seenItems.union(Set(cur.pendingOp)), torn: false },
      acked' = acked.union(Set(cur.pendingOp)),
      lastCommittedRev' = store.rev,
      revStrictlyIncreased' = (revStrictlyIncreased and (nextRev > store.rev)),
      usedBlind' = true,
      writers' = writers.put(w, idleWriter),
      nextOp' = nextOp,
      serverUp' = serverUp,
      readerSawTorn' = readerSawTorn,
    }
  }

  action stepBlind = any {
    nondet w = WRITERS.oneOf()
    any {
      beginRead(w),
      stageWrite(w),
      commitBlind(w),
      crashMidWrite(w),
    },
    serverCrash,
    serverRestart,
    observeRead,
  }

  // ── Invariants ──

  // Every acknowledged write remains present in the committed store.
  val noLostAck = acked.subseteq(store.items)

  // A blind write is impossible by construction in the safe API.
  val noBlindWrite = not(usedBlind)

  // Revisions strictly increase on every committed update.
  val strictlyIncreasingRev = revStrictlyIncreased and store.rev > lastCommittedRev

  // A reader never observes a torn value.
  val noTornRead = not(readerSawTorn) and not(store.torn)

  val safe = and { noLostAck, noBlindWrite, strictlyIncreasingRev, noTornRead }

  // Executable Quint witness proving the negative check is non-vacuous:
  // two interleaved writers using commitBlind lose writer 1's acknowledged write.
  run blindWriteLosesAckTest = {
    init
      .then(beginRead(1))
      .then(beginRead(2))
      .then(stageWrite(1))
      .then(commitBlind(1))
      .then(stageWrite(2))
      .then(commitBlind(2))
      .expect(not(noLostAck))
  }

  // Executable Quint witness proving CAS rejects the stale writer instead of losing an ack.
  run casRejectsStaleWriterTest = {
    init
      .then(beginRead(1))
      .then(beginRead(2))
      .then(stageWrite(1))
      .then(commitCas(1))
      .then(stageWrite(2))
      .then(commitCas(2))
      .expect(safe and store.rev == 1 and acked == Set(1) and store.items == Set(1))
  }
}
