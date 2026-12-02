// The Leaf review lifecycle as the runtime has it (mods/leaf/model.ts, review.ts,
// opencode/courier.ts), each kind of evidence apart: Leaf's result file, the
// launcher's recorded end, the expiry, and the session's own state (live,
// archived, deleted). Reviews 1 and 2 belong to session 10, review 3 to 20.
//
// A submission records `staging` before any file and any receipt; its files
// staged, it becomes `pending` and only then answers with a receipt. A failed
// stage leaves it staging (a retry of the same call finishes it); a refusal the
// record holds is replayed, never turned into a receipt.
//
// Settling reads the evidence in the runtime's order (model.ts `observe`): a
// result file decides (a verdict is `sent`, a close is `closed`, a file that
// does not read is `unavailable`); with none, a recorded end means `unavailable`
// (never `closed`); with neither, the expiry means `expired`.
//
// Delivery: the courier reads the session, then the inbox admits. A deleted
// session retires the review as `deleted`, an archived one as `archived`; the
// fork's admit itself does not look at the archive (packages/core/src/session/
// synthetic.ts), so an archive between the courier's read and the admit is
// the one window where a letter reaches an archived session (`windowed`).
module leaf_review {
  type Review = {
    phase: str,
    receipt: bool,
    staged: bool,
    result: str,
    ended: bool,
    expired: bool,
    outcome: str,
    checked: bool,
    retired: str,
    delivered: int,
    windowed: bool,
  }
  val ids = Set(1, 2, 3)
  pure def owner(id: int): int = if (id == 3) 20 else 10
  pure def blank: Review = {
    phase: "new", receipt: false, staged: false, result: "none", ended: false, expired: false,
    outcome: "none", checked: false, retired: "none", delivered: 0, windowed: false,
  }
  var reviews: int -> Review
  var server: bool
  var disk: bool
  // Each session: "live", "archived" or "deleted".
  var sessions: int -> str

  action init = all {
    reviews' = ids.mapBy(_ => blank), server' = true, disk' = true, sessions' = Map(10 -> "live", 20 -> "live"),
  }
  action writeRow(id: int, value: Review): bool = all {
    reviews' = reviews.set(id, value), server' = server, disk' = disk, sessions' = sessions,
  }

  // The tool call: records staging, then stages, then accepts and answers. Each attempt of the same call goes on
  // from what the record says.
  action record(id: int): bool = all { server, reviews.get(id).phase == "new", writeRow(id, { ...reviews.get(id), phase: "staging" }) }
  action stage(id: int): bool = all { server, disk, reviews.get(id).phase == "staging", writeRow(id, { ...reviews.get(id), staged: true }) }
  action accept(id: int): bool = all {
    server, reviews.get(id).phase == "staging", reviews.get(id).staged,
    writeRow(id, { ...reviews.get(id), phase: "pending", receipt: true }),
  }
  // The bytes changed between attempts of one call, or the series moved on: refused, for good.
  action refuse(id: int): bool = all { server, reviews.get(id).phase == "staging", writeRow(id, { ...reviews.get(id), phase: "refused" }) }
  // A retry of a call whose record is refused or pending answers as the record says: no new state.
  action replay(id: int): bool = all {
    server, Set("refused", "pending").contains(reviews.get(id).phase),
    writeRow(id, { ...reviews.get(id), receipt: reviews.get(id).phase == "pending" }),
  }

  // Evidence, each apart. Leaf writes a result at most once; the launcher records an end; time passes the expiry.
  action leafWrites(id: int, result: str): bool = all {
    reviews.get(id).staged, reviews.get(id).result == "none", writeRow(id, { ...reviews.get(id), result: result }),
  }
  action launcherEnds(id: int): bool = all { reviews.get(id).staged, not(reviews.get(id).ended), writeRow(id, { ...reviews.get(id), ended: true }) }
  action expire(id: int): bool = all { not(reviews.get(id).expired), writeRow(id, { ...reviews.get(id), expired: true }) }

  pure def observe(row: Review): str =
    if (row.result == "closed") "closed"
    else if (row.result == "invalid") "unavailable"
    else if (row.result != "none") row.result
    else if (row.ended) "unavailable"
    else if (row.expired) "expired"
    else "none"

  action settle(id: int): bool = {
    val row = reviews.get(id)
    all { server, row.phase == "pending", observe(row) != "none", writeRow(id, { ...row, phase: "settled", outcome: observe(row) }) }
  }
  // The courier reads the session: deleted or archived retires; live goes on to the admit.
  action check(id: int): bool = {
    val row = reviews.get(id)
    val state = sessions.get(owner(id))
    all {
      server, row.phase == "settled", not(row.checked),
      if (state == "live") writeRow(id, { ...row, checked: true })
      else writeRow(id, { ...row, phase: "retired", retired: state }),
    }
  }
  action admit(id: int): bool = {
    val row = reviews.get(id)
    all {
      server, row.phase == "settled", row.checked,
      // The fork's admit fails for a deleted session; it does not look at the archive.
      sessions.get(owner(id)) != "deleted",
      writeRow(id, { ...row, phase: "delivered", delivered: owner(id), windowed: sessions.get(owner(id)) == "archived" }),
    }
  }
  // A crash between the courier's read and the admit, or an admit whose answer was lost: the next pass reads again.
  action forget(id: int): bool = all { reviews.get(id).phase == "settled", reviews.get(id).checked, writeRow(id, { ...reviews.get(id), checked: false }) }
  action restart = all { server' = not(server), disk' = disk, reviews' = reviews, sessions' = sessions }
  action diskFlips = all { disk' = not(disk), server' = server, reviews' = reviews, sessions' = sessions }
  action ownerActs(session: int, state: str): bool = all {
    sessions.get(session) == "live", sessions' = sessions.set(session, state), reviews' = reviews, server' = server, disk' = disk,
  }

  action step = {
    nondet id = ids.oneOf()
    nondet result = Set("closed", "approve", "approve_with_notes", "request_changes", "invalid").oneOf()
    nondet session = Set(10, 20).oneOf()
    nondet state = Set("archived", "deleted").oneOf()
    any {
      record(id), stage(id), accept(id), refuse(id), replay(id),
      leafWrites(id, result), launcherEnds(id), expire(id),
      settle(id), check(id), admit(id), forget(id),
      restart, diskFlips, ownerActs(session, state),
    }
  }

  val safe = ids.forall(id => {
    val row = reviews.get(id)
    and {
      // No receipt without staged files; a refused record never answers with one.
      not(row.receipt) or row.staged,
      not(row.phase == "refused" and row.receipt),
      // A settled outcome is what its evidence says: a close only from Leaf's close, never from an end without one.
      not(row.outcome == "closed") or row.result == "closed",
      not(Set("approve", "approve_with_notes", "request_changes").contains(row.outcome)) or row.result == row.outcome,
      // Only to its own session; to an archived one only through the fork's window.
      row.delivered == 0 or row.delivered == owner(id),
      row.delivered == 0 or not(row.windowed) or row.checked,
      // Retired says which: archived and deleted apart, and never delivered.
      row.retired == "none" or (row.delivered == 0 and Set("archived", "deleted").contains(row.retired)),
    }
  })

  // One history per change, each the model's side of a runtime test named beside it (README).
  // T3: the launcher ends with no result: unavailable, never closed.
  run endWithoutResultTest = init.then(record(1)).then(stage(1)).then(accept(1)).then(launcherEnds(1)).then(settle(1))
    .expect(reviews.get(1).outcome == "unavailable")
  // Leaf closes: closed.
  run closeIsClosedTest = init.then(record(1)).then(stage(1)).then(accept(1)).then(leafWrites(1, "closed")).then(launcherEnds(1)).then(settle(1))
    .expect(reviews.get(1).outcome == "closed")
  // M2: the disk is full at the stage; the same call after it is back answers with a receipt only once staged.
  run fullDiskThenRetryTest = init.then(diskFlips).then(record(1))
    .expect(not(reviews.get(1).receipt) and not(reviews.get(1).staged))
    .then(diskFlips).then(restart).then(restart).then(stage(1)).then(accept(1))
    .expect(reviews.get(1).receipt and reviews.get(1).staged)
  // M3: archived before the courier's read: retired as archived, nothing delivered.
  run archivedBeforeAdmitTest = init.then(record(3)).then(stage(3)).then(accept(3)).then(leafWrites(3, "approve")).then(settle(3))
    .then(ownerActs(20, "archived")).then(check(3))
    .expect(reviews.get(3).retired == "archived" and reviews.get(3).delivered == 0)
  // M3: archived after the read, before the admit: the fork's window, delivered and marked so.
  run archivedInWindowTest = init.then(record(3)).then(stage(3)).then(accept(3)).then(leafWrites(3, "approve")).then(settle(3))
    .then(check(3)).then(ownerActs(20, "archived")).then(admit(3))
    .expect(reviews.get(3).windowed and reviews.get(3).delivered == 20)
  // Deleted: retired as deleted.
  run deletedRetiresTest = init.then(record(2)).then(stage(2)).then(accept(2)).then(expire(2)).then(settle(2))
    .then(ownerActs(10, "deleted")).then(check(2))
    .expect(reviews.get(2).retired == "deleted" and reviews.get(2).outcome == "expired")
}
