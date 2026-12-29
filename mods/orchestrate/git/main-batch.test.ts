// Candidate verify batches publish the fleet target at land: the brief verify keeps on the ledger is the one git/fleet.ts
// reads, its `Heads:` line is the one fleet reads, and its unit lines record each unit's verified lane head.
import { expect, test } from "bun:test"
import { Option, Result } from "effect"
import { headsOf } from "../fleet.ts"
import {
  batchHeadOf,
  batchUnitsOf,
  candidateBatchName,
  candidateBatchText,
  UNIT_NAME,
} from "../tools.ts"

const shaOf = (n: number) => n.toString(16).padStart(40, "0")

test("a candidate verify batch's brief is one the fleet reads, and records each unit's head", () => {
  const base = shaOf(7)
  const laneHead = "abc1234".padEnd(40, "0")
  const candHead = "def5678".padEnd(40, "0")
  const name = candidateBatchName([{ unit: "auth", lane: { path: "/w/auth", head: laneHead, state: "clean" } }], base)
  expect(name).toBe("batch-auth-abc1234")
  expect(UNIT_NAME.test(name)).toBe(true)
  const text = candidateBatchText({
    name,
    base,
    head: candHead,
    units: [{ unit: "auth", round: 1, head: laneHead, run: Option.some("run-1"), request: Option.some("request-1") }],
    heads: Option.some({ dotfiles: candHead, fork: shaOf(77) }),
  })
  expect(headsOf(text)).toEqual(Result.succeed({ dotfiles: candHead, fork: shaOf(77) }))
  expect(batchUnitsOf(text)).toEqual([{ unit: "auth", round: 1, head: laneHead, run: Option.some("run-1") }])
})

test("a batch file's head is its Head: line, else the dotfiles commit of a heads line the fleet would publish; a heads line it refuses names none", () => {
  const [head, dotfiles, fork] = [shaOf(1), shaOf(2), shaOf(3)]
  const heads = `Heads: dotfiles=${dotfiles} fork=${fork}`
  const prose = "# batch-2026-11-15cd\nBase: 2541c442fd9644ce479324225493121a7acaf8b4 (batch cc's head)."
  expect(batchHeadOf(`${prose}\nHead: ${head}`)).toEqual(Option.some(head))
  expect(batchHeadOf(`${prose}\r\n${heads}\r\n`)).toEqual(Option.some(dotfiles))
  expect(batchHeadOf(`${heads}\n${prose}\nHead: ${head}`)).toEqual(Option.some(head))
  expect(batchHeadOf(`${prose}\nHeads: dotfiles=${dotfiles.slice(0, 12)} fork=${fork}`)).toEqual(Option.none())
  expect(batchHeadOf(`${prose}\n${heads}\n${heads}`)).toEqual(Option.none())
})
