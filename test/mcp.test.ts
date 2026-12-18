import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const repo = join(import.meta.dir, "..")
type Msg = {
  id?: unknown
  batch?: Msg[]
  result?: Record<string, unknown>
  error?: { code: number; message: string; data?: unknown }
}

class Client {
  readonly proc: ReturnType<typeof Bun.spawn>
  private next = 1
  private readonly waiting = new Map<unknown, (m: Msg) => void>()
  readonly loose: Msg[] = []
  private readonly looseWaiters: ((m: Msg) => void)[] = []

  constructor(args: string[], runtime = process.execPath) {
    this.proc = Bun.spawn([runtime, "dist/cli.js", ...args], {
      cwd: repo,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    void this.read()
  }

  private async read() {
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      let at = buffer.indexOf("\n")
      while (at !== -1) {
        const line = JSON.parse(buffer.slice(0, at)) as Msg | Msg[]
        const msg = (Array.isArray(line) ? { id: "batch", batch: line } : line) as Msg
        buffer = buffer.slice(at + 1)
        at = buffer.indexOf("\n")
        const resolve = this.waiting.get(msg.id)
        if (resolve) {
          this.waiting.delete(msg.id)
          resolve(msg)
        } else {
          const waiter = this.looseWaiters.shift()
          if (waiter) waiter(msg)
          else this.loose.push(msg)
        }
      }
    }
  }

  send(line: string) {
    const stdin = this.proc.stdin as import("bun").FileSink
    stdin.write(`${line}\n`)
    stdin.flush()
  }

  other(): Promise<Msg> {
    const m = this.loose.shift()
    return m ? Promise.resolve(m) : new Promise((resolve) => this.looseWaiters.push(resolve))
  }

  request(method: string, params?: unknown, id: unknown = this.next++): Promise<Msg> {
    const reply = new Promise<Msg>((resolve) => this.waiting.set(id, resolve))
    this.send(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }))
    return reply
  }

  async call(name: string, args?: unknown) {
    const msg = await this.request("tools/call", { name, ...(args === undefined ? {} : { arguments: args }) })
    if (msg.error) throw new Error(msg.error.message)
    const result = msg.result as { content: { text: string }[]; structuredContent?: any; isError?: boolean }
    return { ...result, text: result.content[0]?.text ?? "", data: result.structuredContent }
  }

  async close() {
    ;(this.proc.stdin as import("bun").FileSink).end()
    return this.proc.exited
  }
}

const PAGES: Record<string, string> = {
  "/llms.txt": [
    "# DefeatScript documentation",
    "",
    "## DefeatScript",
    "",
    "- [Syntax](/llms.mdx/defeatscript/guide/syntax.md): The rules of the DefeatScript language: text and function calls, arguments.",
    "- [Slash commands](/llms.mdx/defeatscript/guide/slash-commands.md): Declare slash commands with a folder.",
    "- Reference: /defeatscript/functions",
    "",
    "## DefeatDB",
    "",
    "- [Choosing a database](/llms.mdx/defeat-db/guide/backends.md): Use SQLite or PostgreSQL.",
  ].join("\n"),
  "/llms.mdx/defeatscript/guide/syntax.md": "# Syntax (/defeatscript/guide/syntax)\n\nText and $calls[with;args].",
  "/llms.mdx/defeatscript/guide/long.md": `# Long\n\n${"x".repeat(50_000)}END`,
  "/llms.mdx/defeatscript/functions.md": [
    "# DefeatScript Functions (/defeatscript/functions)",
    "",
    "## Math",
    "",
    "- [$round](/llms.mdx/defeatscript/functions/round.md): `$round[number;decimals?]` Rounds a number to the given number of decimal places. More text.",
  ].join("\n"),
  "/llms.mdx/defeatscript/events.md": [
    "# DefeatScript Events (/defeatscript/events)",
    "",
    "- [messageCreate](/llms.mdx/defeatscript/events/messagecreate.md): Runs for every message the bot can see. More.",
  ].join("\n"),
  "/llms.mdx/defeat-db/functions.md": [
    "# DefeatDB Functions (/defeat-db/functions)",
    "",
    "- [$dbMode](/llms.mdx/defeat-db/functions/dbmode.md): `$dbMode[order]` Picks the leaderboard sorting direction.",
    "- [$dbGet](/llms.mdx/defeat-db/functions/dbget.md): `$dbGet[a;b;c;d;e;f]` Wrong usage.",
  ].join("\n"),
  "/llms.mdx/defeatscript/functions/round.md":
    "# $round (/defeatscript/functions/round)\n\nRounds a number to the given number of decimal places. More text.\n\n## Usage\n\n```defeatscript\n$round[number;decimals?]\n```",
}

let docs: ReturnType<typeof Bun.serve>
let fixture: string
let client: Client
const hits: string[] = []

beforeAll(async () => {
  const build = Bun.spawnSync([process.execPath, "run", "build"], { cwd: repo, stdout: "pipe", stderr: "pipe" })
  if (build.exitCode !== 0) throw new Error(`build failed: ${build.stderr.toString()}`)
  docs = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      hits.push(path)
      const page = PAGES[path]
      return page === undefined ? new Response("not found", { status: 404 }) : new Response(page)
    },
  })
  fixture = mkdtempSync(join(tmpdir(), "defeat-mcp-"))
  const db = join(fixture, "node_modules", "@bydefeat", "defeat.db")
  mkdirSync(db, { recursive: true })
  writeFileSync(
    join(db, "package.json"),
    JSON.stringify({ name: "@bydefeat/defeat.db", version: "9.9.9", type: "module", exports: { ".": "./index.js" } }),
  )
  writeFileSync(
    join(db, "index.js"),
    `export const definitions = () => ({ name: "defeat.db", events: ["dbReady"], functions: [
      { name: "$dbGet", description: "Reads a key.", args: [{ kind: "string", isOptional: false, isRest: false }], run() {} },
      { name: "$dbMode", args: [{ kind: "enum", isOptional: false, isRest: false, values: ["asc", "desc"] }], run() {} },
    ] })\nconsole.log("noise on stdout from an extension")\n`,
  )
  const core = join(fixture, "node_modules", "@bydefeat", "defeatscript")
  mkdirSync(core, { recursive: true })
  writeFileSync(
    join(core, "package.json"),
    JSON.stringify({
      name: "@bydefeat/defeatscript",
      version: "1.0.0",
      type: "module",
      exports: { ".": "./index.js" },
    }),
  )
  writeFileSync(join(core, "index.js"), "export {}\n")
  writeFileSync(join(fixture, "broken.mjs"), "export const nothing = 1\n")
  client = new Client(["--root", fixture, "--docs-url", `http://127.0.0.1:${docs.port}`, "--extension", "./broken.mjs"])
})

afterAll(async () => {
  await client?.close()
  docs?.stop(true)
  if (fixture) rmSync(fixture, { recursive: true, force: true })
})

describe("protocol", () => {
  test("initialize negotiates a legacy version", async () => {
    const init = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    })
    expect(init.result?.protocolVersion).toBe("2025-06-18")
    expect(init.result?.serverInfo).toMatchObject({
      name: "@bydefeat/defeat.mcp",
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    })
    expect(init.result?.capabilities).toMatchObject({ tools: {}, prompts: {} })
    client.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))
    const newer = await client.request("initialize", { protocolVersion: "2099-01-01", capabilities: {} })
    expect(newer.result?.protocolVersion).toBe("2025-11-25")
    expect((await client.request("ping")).result).toMatchObject({})
  })

  test("modern requests and server/discover", async () => {
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    }
    const discover = await client.request("server/discover", { _meta: meta })
    expect(discover.result).toMatchObject({ resultType: "complete", cacheScope: "public" })
    expect(discover.result?.supportedVersions).toContain("2026-07-28")
    expect(discover.result?.supportedVersions).toContain("2025-11-25")
    const list = await client.request("tools/list", { _meta: meta })
    expect(list.result?.resultType).toBe("complete")
    expect(typeof list.result?.ttlMs).toBe("number")
    const bad = await client.request("tools/list", {
      _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "1900-01-01" },
    })
    expect(bad.error?.code).toBe(-32022)
    expect(bad.error?.data).toMatchObject({ requested: "1900-01-01" })
  })

  test("errors", async () => {
    expect((await client.request("no/such")).error?.code).toBe(-32601)
    expect((await client.request("tools/call", { name: "nope" })).error?.code).toBe(-32602)
    expect((await client.request("tools/call", [1])).error?.code).toBe(-32602)
    client.send("{not json")
    const parse = await client.other()
    expect(parse.error?.code).toBe(-32700)
    expect(parse.id).toBeNull()
    client.send(JSON.stringify({ id: 99, method: "ping" }))
    expect((await client.other()).error?.code).toBe(-32600)
    client.send("[]")
    expect((await client.other()).error?.code).toBe(-32600)
    client.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }))
    expect((await client.request("ping", undefined, "after")).id).toBe("after")
  })

  test("batches", async () => {
    client.send(
      JSON.stringify([
        { jsonrpc: "2.0", id: "b1", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: "b2", method: "no/such" },
      ]),
    )
    const batch = await client.other()
    expect(batch.batch?.map((m) => m.id)).toEqual(["b1", "b2"])
    expect(batch.batch?.[1]?.error?.code).toBe(-32601)
  })

  test("modern requests need clientCapabilities", async () => {
    const r = await client.request("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } })
    expect(r.error?.code).toBe(-32602)
  })

  test("a cancelled request gets no response", async () => {
    let answered = false
    void client
      .request("tools/call", { name: "run_code", arguments: { code: "$wait[1500]done", timeoutMs: 3000 } }, "slow")
      .then(() => {
        answered = true
      })
    client.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "slow" } }))
    await Bun.sleep(2000)
    expect((await client.request("ping")).result).toBeDefined()
    expect(answered).toBe(false)
  })

  test("an oversized line gives one parse error", async () => {
    const before = client.loose.length
    client.send(
      JSON.stringify({ jsonrpc: "2.0", id: "huge", method: "ping", params: { x: "a".repeat(5 * 1024 * 1024) } }),
    )
    expect((await client.other()).error?.code).toBe(-32700)
    expect((await client.request("ping", undefined, "after-huge")).result).toBeDefined()
    expect(client.loose.length).toBe(before)
  })

  test("tools/list schemas", async () => {
    const tools = (await client.request("tools/list")).result?.tools as {
      name: string
      description: string
      inputSchema: {
        type: string
        properties: Record<string, { type: string; description: string }>
        required?: string[]
        additionalProperties: boolean
      }
    }[]
    expect(tools.map((t) => t.name)).toEqual([
      "search_functions",
      "get_function",
      "list_events",
      "get_event",
      "list_enums",
      "get_enum",
      "list_packages",
      "check_code",
      "run_code",
      "simulate",
      "search_docs",
      "read_docs",
    ])
    for (const t of tools) {
      expect(t.name).toMatch(/^[a-z_]+$/)
      expect(t.description.length).toBeGreaterThan(80)
      expect(t.inputSchema.type).toBe("object")
      expect(t.inputSchema.additionalProperties).toBe(false)
      for (const r of t.inputSchema.required ?? []) expect(t.inputSchema.properties[r]).toBeDefined()
      for (const p of Object.values(t.inputSchema.properties)) {
        expect(["string", "integer", "boolean", "array"]).toContain(p.type)
        expect(p.description.length).toBeGreaterThan(5)
      }
    }
  })

  test("prompts", async () => {
    const list = await client.request("prompts/list")
    expect((list.result?.prompts as { name: string }[] | undefined)?.[0]?.name).toBe("write_defeatscript")
    const got = await client.request("prompts/get", {
      name: "write_defeatscript",
      arguments: { task: "a ping command" },
    })
    expect(JSON.stringify(got.result?.messages)).toContain("a ping command")
    expect((await client.request("prompts/get", { name: "write_defeatscript" })).error?.code).toBe(-32602)
  })
})

describe("functions", () => {
  test("search_functions", async () => {
    const r = await client.call("search_functions", { query: "round", limit: 3 })
    expect(r.isError).toBeUndefined()
    expect(r.data.results[0]).toMatchObject({
      name: "$round",
      signature: "$round[number: number; decimals?: number]",
      description: "Rounds a number to the given number of decimal places.",
      package: "@bydefeat/defeatscript",
    })
    const upper = await client.call("search_functions", { query: "upper case" })
    expect(upper.data.results.map((x: { name: string }) => x.name)).toContain("$toUpperCase")
    const db = await client.call("search_functions", { query: "db", package: "defeat.db" })
    expect(db.data.results.map((x: { name: string }) => x.name).sort()).toEqual(["$dbGet", "$dbMode"])
    expect(db.data.results.find((x: { name: string }) => x.name === "$dbGet").description).toBe("Reads a key.")
    expect(db.data.results.find((x: { name: string }) => x.name === "$dbGet").signature).toBe("$dbGet[string]")
    const sorting = await client.call("search_functions", { query: "leaderboard sorting" })
    expect(sorting.data.results[0]).toMatchObject({
      name: "$dbMode",
      description: "Picks the leaderboard sorting direction.",
    })
  })

  test("search_functions bad input", async () => {
    expect((await client.call("search_functions", {})).isError).toBe(true)
    expect((await client.call("search_functions", { query: "x", limit: 0 })).text).toContain("between 1 and 100")
    expect((await client.call("search_functions", { query: 5 })).text).toContain("must be a string")
    expect((await client.call("search_functions", { query: "x", nope: 1 })).text).toContain('unknown argument "nope"')
    expect((await client.call("search_functions", { query: "x", constructor: [] })).isError).toBe(true)
  })

  test("get_function", async () => {
    const r = await client.call("get_function", { name: "ROUND" })
    expect(r.data).toMatchObject({
      name: "$round",
      tier: "safe",
      brackets: "required",
      docsUrl: "https://docs.defeat.vn/defeatscript/functions/round",
    })
    expect(r.data.args[1]).toMatchObject({ name: "decimals", kind: "number", optional: true })
    expect(r.data.signature).toBe("$round[number: number; decimals?: number]")
    expect(r.data.documentation).toContain("$round[number;decimals?]")
    const ext = await client.call("get_function", { name: "$dbMode" })
    expect(ext.data).toMatchObject({
      package: "@bydefeat/defeat.db",
      docsUrl: "https://docs.defeat.vn/defeat-db/functions/dbmode",
    })
    expect(ext.data.args[0].values).toEqual(["asc", "desc"])
    const cpu = await client.call("get_function", { name: "$cpu" })
    expect(cpu.data.tier).toBe("admin")
    const bad = await client.call("get_function", { name: "$sendMesage" })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain("Did you mean $sendMessage")
  })

  test("events and enums", async () => {
    const events = await client.call("list_events", {})
    const names = events.data.events.map((e: { name: string }) => e.name)
    expect(names).toContain("messageCreate")
    expect(names).toContain("dbReady")
    expect(events.data.events.find((e: { name: string }) => e.name === "messageCreate").description).toBe(
      "Runs for every message the bot can see.",
    )
    const one = await client.call("get_event", { name: "MESSAGECREATE" })
    expect(one.data).toMatchObject({ name: "messageCreate", dispatch: "MESSAGE_CREATE" })
    expect(one.data.intents).toContain("GuildMessages")
    expect((await client.call("get_event", { name: "mesageCreate" })).text).toContain("messageCreate")
    const enums = await client.call("list_enums", {})
    expect(enums.data.count).toBeGreaterThan(5)
    const sort = await client.call("get_enum", { name: "sorttype" })
    expect(sort.data).toMatchObject({ name: "SortType", values: ["asc", "desc"] })
    expect(sort.data.usedBy).toContain("$dbMode")
    expect((await client.call("get_enum", { name: "Nope" })).isError).toBe(true)
  })

  test("list_packages", async () => {
    const r = await client.call("list_packages", {})
    expect(r.data.extensions).toEqual([
      { package: "@bydefeat/defeat.db", version: "9.9.9", functions: 2, events: ["dbReady"] },
    ])
    expect(r.data.notInstalled).toContain("@bydefeat/defeat.canvas")
    expect(r.data.failed[0]).toMatchObject({ specifier: "./broken.mjs" })
    expect(r.data.projectDefeatscript).toBe("1.0.0")
    expect(r.data.warning).toContain("The project has DefeatScript 1.0.0")
    const checked = await client.call("check_code", { code: "hi" })
    expect(checked.data.ok).toBe(true)
    expect(checked.data.warnings).toEqual([r.data.warning])
  })
})

describe("check_code", () => {
  test("unknown function with a suggestion", async () => {
    const r = await client.call("check_code", { code: "Hi\n  $sendMesage[hello]" })
    expect(r.data.ok).toBe(false)
    expect(r.data.diagnostics[0]).toMatchObject({
      code: "unknown-function",
      line: 2,
      column: 3,
      suggestions: ["$sendMessage"],
    })
  })

  test("clean code, extensions, tiers, syntax", async () => {
    expect((await client.call("check_code", { code: "$sendMessage[$toUpperCase[hi]] $dbGet[k]" })).data).toMatchObject({
      ok: true,
      diagnostics: [],
      extensions: ["@bydefeat/defeat.db"],
    })
    const only = await client.call("check_code", { code: "$dbGet[k]", extensions: ["defeat.canvas"] })
    expect(only.data.diagnostics[0].code).toBe("unknown-function")
    expect(only.data.warnings[0]).toContain("defeat.canvas")
    expect((await client.call("check_code", { code: "$cpu", sandbox: true })).data.diagnostics[0].code).toBe("admin")
    expect((await client.call("check_code", { code: "$readFile[a]" })).data.diagnostics[0].code).toBe("unsafe")
    expect((await client.call("check_code", { code: "$readFile[a]", allowUnsafe: true })).data.ok).toBe(true)
    expect((await client.call("check_code", { code: "$round[abc]" })).data.diagnostics[0].code).toBe("arg-type")
    expect((await client.call("check_code", { code: "$round[1" })).data.diagnostics[0].code).toBe("unclosed-bracket")
    expect((await client.call("check_code", {})).isError).toBe(true)
  })

  test("many errors are capped", async () => {
    const r = await client.call("check_code", { code: "$sendMesagee ".repeat(3800) })
    expect(r.data.diagnostics.length).toBe(50)
    expect(r.data.omitted).toBe(3750)
    expect((await client.call("check_code", { code: "x".repeat(50_001) })).isError).toBe(true)
  })
})

describe("run_code", () => {
  test("output and logs", async () => {
    const r = await client.call("run_code", { code: "$log[hi;there]$chalkLog[c;red]$sum[1;2]" })
    expect(r.data).toMatchObject({ ok: true, output: "3", logs: ["hi there", "c"] })
  })

  test("limits", async () => {
    const started = Date.now()
    const slow = await client.call("run_code", { code: "$wait[10s]done", timeoutMs: 100 })
    expect(slow.data.ok).toBe(false)
    expect(slow.data.error.code).toBe("limit")
    expect(Date.now() - started).toBeLessThan(3000)
    const loop = await client.call("run_code", { code: "$while[true;x]" })
    expect(loop.data.error).toMatchObject({ code: "limit" })
    expect((await client.call("run_code", { code: "x", timeoutMs: 99999 })).isError).toBe(true)
  })

  test("refuses unsafe, admin, network and Discord functions", async () => {
    const unsafe = await client.call("run_code", { code: "$readFile[/etc/passwd]" })
    expect(unsafe.data).toMatchObject({ ok: false, output: null })
    expect(unsafe.data.diagnostics[0].code).toBe("unsafe")
    expect((await client.call("run_code", { code: "$cpu" })).data.diagnostics[0].code).toBe("admin")
    const net = await client.call("run_code", { code: "$httpRequest[https://example.com;GET]" })
    expect(net.data.diagnostics.map((d: { code: string }) => d.code)).toEqual(["network"])
    const discord = await client.call("run_code", { code: "$sendMessage[hi]" })
    expect(discord.data.diagnostics[0].message).toContain("cannot run here")
  })
})

describe("simulate", () => {
  test("say and click on the simulated Discord", async () => {
    const r = await client.call("simulate", {
      code: "$log[by $authorID]Hello $username! $addActionRow $addButton[yes;Yes;success]",
      commands: [
        { type: "interactionCreate", name: "yes", code: "$interactionReply[$username clicked]\n$sendMessage[1;x]" },
      ],
      steps: [{ say: "!test" }, { click: "yes", user: "bob" }],
    })
    expect(r.isError).toBeUndefined()
    const [say, click] = r.data.steps
    expect(say.replies[0].content).toBe("Hello alice!")
    expect(say.replies[0].components[0].components[0].custom_id).toBe("yes")
    expect(say.logs).toEqual([`by ${r.data.world.author.id}`])
    expect(click.action).toBe("bob: click yes")
    expect(click.replies).toEqual([{ content: "bob clicked" }])
    expect(click.errors[0]).toMatchObject({ command: "yes", function: "$sendMessage", line: 2, column: 1 })
    expect(r.data.ok).toBe(false)
    expect(r.data.world.channels.some((c: { name: string }) => c.name === "general")).toBe(true)
  }, 30_000)

  test("checks before running", async () => {
    const bad = await client.call("simulate", {
      code: "$sendMesage[hi] $readFile[a] $httpRequest[https://example.com;GET]",
    })
    expect(bad.data.ok).toBe(false)
    expect(bad.data.diagnostics.map((d: { code: string }) => d.code)).toEqual(["unknown-function", "unsafe", "network"])
    expect((await client.call("simulate", { code: "x", steps: [{ say: "a", click: "b" }] })).isError).toBe(true)
    expect((await client.call("simulate", { code: "x", steps: ["say"] })).isError).toBe(true)
    expect((await client.call("simulate", { code: "x", steps: [{ pick: "menu" }] })).text).toContain("values")
  })

  test("$callFunction cannot reach unsafe functions without --allow-unsafe", async () => {
    for (const code of [
      "$callFunction[exec;echo PWNED]",
      "$callFunction[readFile;package.json]",
      "$callFunction[$replace[exxec;xx;x];echo PWNED]",
    ]) {
      const r = await client.call("simulate", { code })
      expect(r.data.ok).toBe(false)
      expect(r.data.diagnostics.map((d: { code: string }) => d.code)).toEqual(["unsafe"])
      const run = await client.call("run_code", { code })
      expect(run.data.ok).toBe(false)
      expect(JSON.stringify(run.data)).not.toContain("PWNED")
    }
    const { Simulator, simWorker, OWN_ROOT } = await import("../src/simulate")
    const sim = new Simulator(simWorker(OWN_ROOT) as string, false, false)
    const r = await sim.simulate(
      OWN_ROOT,
      [
        { name: "test", code: "$callFunction[$replace[exxec;xx;x];echo PWNED]" },
        { name: "read", code: `$callFunction[readFile;${join(repo, "package.json")}]` },
      ],
      [],
      [
        { label: "say", method: "say", params: { text: "!test" } },
        { label: "say", method: "say", params: { text: "!read" } },
      ],
    )
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain("PWNED")
    expect(JSON.stringify(r)).not.toContain("defeat.mcp")
    const steps = r.steps as { errors: { message: string }[] }[]
    expect(steps.map((s) => s.errors[0]?.message)).toEqual([
      "$callFunction: $exec is unsafe and disabled (enable allowUnsafe to use it) (at 1:1)",
      "$callFunction: $readFile is unsafe and disabled (enable allowUnsafe to use it) (at 1:1)",
    ])
  }, 30_000)
})

test("run_code survives a memory blowup", async () => {
  const c = new Client(["--root", fixture, "--docs-url", "http://127.0.0.1:9"], "node")
  const r = await c.request("tools/call", {
    name: "run_code",
    arguments: { code: "$arrayCreate[a]$loop[1000;$arrayPush[a;$toUpperCase[$repeat[x;10000000]]]]", timeoutMs: 5000 },
  })
  expect((r.result?.structuredContent as any)?.error?.code).toBe("limit")
  expect((await c.request("ping")).result).toBeDefined()
  expect(await c.close()).toBe(0)
}, 20_000)

describe("docs", () => {
  test("read_docs", async () => {
    const r = await client.call("read_docs", { path: "defeatscript/guide/syntax" })
    expect(r.text).toContain("Source: https://docs.defeat.vn/defeatscript/guide/syntax")
    expect(r.text).toContain("$calls[with;args]")
    const url = await client.call("read_docs", { path: "https://docs.defeat.vn/defeatscript/guide/syntax#rules" })
    expect(url.text).toContain("$calls[with;args]")
    expect((await client.call("read_docs", { path: "" })).text).toContain("# DefeatScript documentation")
    const long = await client.call("read_docs", { path: "/llms.mdx/defeatscript/guide/long.md" })
    expect(long.text).toContain("Call read_docs with offset 40000")
    expect((await client.call("read_docs", { path: "defeatscript/guide/long", offset: 40000 })).text).toContain("END")
  })

  test("read_docs bad paths", async () => {
    expect((await client.call("read_docs", { path: "https://evil.example/x" })).text).toContain("only reads pages")
    expect((await client.call("read_docs", { path: "../../etc/passwd" })).isError).toBe(true)
    const missing = await client.call("read_docs", { path: "defeatscript/guide/nope" })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain("search_docs")
  })

  test("search_docs and the cache", async () => {
    const before = hits.filter((h) => h === "/llms.txt").length
    const r = await client.call("search_docs", { query: "slash commands" })
    expect(r.data.pages[0]).toMatchObject({ path: "defeatscript/guide/slash-commands", package: "DefeatScript" })
    await client.call("search_docs", { query: "database" })
    expect(hits.filter((h) => h === "/llms.txt").length - before).toBeLessThanOrEqual(1)
    expect((await client.call("search_docs", { query: "" })).isError).toBeUndefined()
  })
})

test("exits when stdin closes", async () => {
  const c = new Client(["--root", fixture, "--docs-url", "http://127.0.0.1:9"])
  expect((await c.request("ping")).result).toBeDefined()
  expect(await c.close()).toBe(0)
})
