import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url))
const deno = "Deno" in globalThis
const child = deno
  ? spawn(Deno.execPath(), ["run", "-A", cli], { stdio: ["pipe", "pipe", "inherit"] })
  : spawn(process.execPath, [cli], { stdio: ["pipe", "pipe", "inherit"] })

const waiting = new Map()
let buffer = ""
child.stdout.setEncoding("utf8")
child.stdout.on("data", (chunk) => {
  buffer += chunk
  let at = buffer.indexOf("\n")
  while (at !== -1) {
    const msg = JSON.parse(buffer.slice(0, at))
    buffer = buffer.slice(at + 1)
    at = buffer.indexOf("\n")
    waiting.get(msg.id)?.(msg)
  }
})
let next = 1
const request = (method, params) =>
  new Promise((resolve) => {
    const id = next++
    waiting.set(id, resolve)
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  })

const init = await request("initialize", {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "smoke", version: "1" },
})
assert.equal(init.result.protocolVersion, "2025-11-25")
child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
const tools = await request("tools/list", {})
assert.ok(tools.result.tools.some((t) => t.name === "check_code"))
const check = await request("tools/call", { name: "check_code", arguments: { code: "$sendMesage[hi]" } })
assert.equal(check.result.structuredContent.diagnostics[0].suggestions[0], "$sendMessage")
const ran = await request("tools/call", { name: "run_code", arguments: { code: "$toUpperCase[ok] $sum[2;2]" } })
assert.equal(ran.result.structuredContent.output, "OK 4")
child.stdin.end()
const code = await new Promise((resolve) => child.on("exit", resolve))
assert.equal(code, 0)
console.log(`${deno ? `deno ${Deno.version.deno}` : `node ${process.version}`} smoke ok`)
