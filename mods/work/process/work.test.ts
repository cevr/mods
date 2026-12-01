// The process Rifts' parts that need no `work` binary: how a failed `work` call reads and which base a path tries
// first. The process Rifts over the real `work` binary are tests/work-process.test.ts, an acceptance file: it needs
// that binary and runs past the unit leg's minute.
import { expect, test } from "bun:test"
import * as ProcessWork from "./work.ts"

test("a failed work call says its tag and JSON (status 1) or that it was a usage error (status 2), never a parse error", () => {
  expect(ProcessWork.failureOf({ code: 1, stdout: '{"_tag":"NameTaken","name":"twice"}\n', stderr: "work: failed; the JSON on standard output says why\n" })).toBe(
    'NameTaken: {"_tag":"NameTaken","name":"twice"}',
  )
  expect(ProcessWork.failureOf({ code: 2, stdout: "", stderr: 'work: unknown command "bogus"\n' })).toBe('usage (exit 2): work: unknown command "bogus"')
  expect(ProcessWork.failureOf({ code: 1, stdout: "not json", stderr: "boom\n" })).toBe("exit 1: boom")
})

test("a path under .work/<name>/ or .rifts/<name>/ tries the base beside it first", () => {
  const bases = ["/a/x", "/b/dotfiles", "/b/opencode"]
  expect(ProcessWork.searchOrder(bases, "/b/.work/dotfiles/feat/src")).toEqual(["/b/dotfiles", "/a/x", "/b/opencode"])
  expect(ProcessWork.searchOrder(bases, "/b/.rifts/opencode/prime-look/.rifts/prime-look/x")).toEqual(["/b/opencode", "/a/x", "/b/dotfiles"])
  expect(ProcessWork.searchOrder(bases, "/c/.work/gone/w")).toEqual(bases)
})
