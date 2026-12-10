// OpenCode 2.x model mapping: a media model's zero context/output limits
// mean "not a chat model", not "unknown, use the chat defaults".
import { expect, test } from "bun:test"
import { modelOf } from "./opencode2.mjs"

const provider = { baseURL: "https://agent.minimax.cn/mavis/api/v1/llm/v1", npm: "@ai-sdk/anthropic" }

test("a media model keeps its zero context and output limits", () => {
  const m = modelOf("minimax-code", provider, "MiniMax-H3", {
    id: "MiniMax-H3",
    name: "MiniMax-H3",
    limit: { context: 0, output: 0 },
    capabilities: { input: { text: true, image: true }, output: { video: true } },
    tool_call: false,
  })
  expect(m.limit).toEqual({ context: 0, output: 0 })
  expect(m.capabilities.output).toEqual(["video"])
  expect(m.capabilities.tools).toBe(false)
})

test("a chat model without limits still gets the chat defaults", () => {
  const m = modelOf("minimax-code", provider, "MiniMax-M3", { id: "MiniMax-M3", name: "M3" })
  expect(m.limit).toEqual({ context: 128000, output: 8192 })
})
