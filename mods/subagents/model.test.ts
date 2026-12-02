import { describe, expect, test } from "bun:test"
import { modelID, modelLabel, modelName } from "./model.ts"

describe("modelName", () => {
  test.each([
    ["anthropic/claude-opus-5-5", "opus 5.5"],
    ["claude-opus-4-1-20250805", "opus 4.1"],
    ["claude-3-5-sonnet-20241022", "sonnet 3.5"],
    ["claude-sonnet-4-5", "sonnet 4.5"],
    ["claude-haiku-4-5:high", "haiku 4.5"],
    ["anthropic/claude-fable-5-2#high", "fable 5.2"],
    ["claude-fable-5", "fable 5"],
    ["openai/gpt-6.1-sol", "sol 6.1"],
    ["gpt-6.1-luna-max", "luna 6.1"],
    ["gpt-5.1-codex-max", "codex 5.1"],
    ["gpt-5-mini", "gpt 5"],
    ["gpt-sim-model", "gpt"],
    ["deepseek/deepseek-v3.2", "deepseek 3.2"],
    ["deepseek-reasoner", "deepseek"],
    ["gemini-2.5-pro", "gemini 2.5"],
    ["openrouter/qwen/qwen3-coder", "qwen3"],
    ["o3-mini", "o3"],
  ])("%s reads %s, never its provider or effort", (id, label) => {
    expect(modelLabel(modelName(id))).toBe(label)
  })

  test("the short label is the name alone", () => {
    expect(modelLabel(modelName("anthropic/claude-opus-5-5"), true)).toBe("opus")
    expect(modelLabel(modelName("gpt-6.1-sol"), true)).toBe("sol")
  })

  test("a fast mode reads as its model, fast, in the short label too, so a row shows a worker started fast", () => {
    expect(modelLabel(modelName("openai/gpt-6.1-sol-fast#high"))).toBe("sol 6.1 fast")
    expect(modelLabel(modelName("openai/gpt-6.1-sol-fast"), true)).toBe("sol fast")
    expect(modelLabel(modelName("anthropic/claude-opus-5-5-fast"))).toBe("opus 5.5 fast")
    // Another mode is no fast one, and a model named just `fast` is that model.
    expect(modelLabel(modelName("openai/gpt-6.1-sol-ultrafast"))).toBe("sol 6.1")
    expect(modelLabel(modelName("fast"))).toBe("fast")
  })

  test("no id, no name", () => {
    expect(modelName(undefined)).toBeUndefined()
    expect(modelName("")).toBeUndefined()
    expect(modelLabel(undefined)).toBe("")
  })
})
describe("the dock's model column", () => {
  test("the family's name and the effort, no vendor, version or date; an id with no name word reads as itself", () => {
    const read = (id: string) => Object.values(modelID(id)).filter((part) => part !== "").join(" ")
    expect(read("anthropic/claude-opus-5-5:high")).toBe("opus high")
    expect(read("claude-fable-5-2:medium")).toBe("fable medium")
    expect(read("gemini-4-neon-high")).toBe("neon high")
    expect(read("gemini-pro-orchestrator-neon")).toBe("neon")
    expect(read("claude-3-5-sonnet-20241022")).toBe("sonnet")
    expect(read("openai/gpt-6.1-sol")).toBe("sol")
    expect(read("gpt-5.1-codex-max")).toBe("codex max")
    expect(read("gpt-6")).toBe("gpt-6")
    expect(read("gpt-sim-model:default")).toBe("gpt-sim-model")
    expect(read("")).toBe("")
  })
})
