import { createTools, type Options, ToolError, validate } from "@/tools"
import pkg from "../package.json" with { type: "json" }

export const MODERN = ["2026-07-28"]
export const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
export const SUPPORTED = [...MODERN, ...LEGACY]

const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
const INTERNAL_ERROR = -32603
const UNSUPPORTED_PROTOCOL_VERSION = -32022
const MAX_LINE = 4 * 1024 * 1024
const TTL = 5 * 60 * 1000

const serverInfo = { name: pkg.name, title: "DefeatMCP", version: pkg.version }
const capabilities = { tools: { listChanged: false }, prompts: { listChanged: false } }
const instructions =
  'DefeatScript is a $function language for Discord bots. Before writing DefeatScript, find functions with search_functions and get_function, and guides with search_docs and read_docs. Check every piece of code you write with check_code and fix it until ok is true. Use run_code to try core logic (no Discord), and simulate to run Discord commands on a simulated server and see what the bot replies, button clicks and errors. read_docs("defeatscript/functions") lists every function with its usage, by module.'

const prompts = [
  {
    name: "write_defeatscript",
    title: "Write DefeatScript",
    description: "Write DefeatScript code for a task, using the docs and the checker.",
    arguments: [{ name: "task", description: "What the code should do.", required: true }],
  },
]

const promptText = (task: string) =>
  `Write DefeatScript code for this task: ${task}

Work like this:
1. Find the functions you need with search_functions, then read their exact arguments with get_function. Do not guess function names.
2. If the task touches a concept you are unsure of (commands, events, slash commands, components, variables, sandbox…), search_docs and read_docs the matching guide.
3. Check the code with check_code and fix every diagnostic until ok is true.
4. If part of it is plain logic (strings, math, conditions, loops), try it with run_code.
5. Run Discord commands with simulate (say, click, pick, submit, slash, event steps) and check the replies.
6. Give the final code with a short explanation of how to use it.`

type Id = string | number | null
type Message = Record<string, unknown>

class RpcError extends Error {
  readonly code: number
  readonly data?: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}

const errorOf = (id: Id, code: number, message: string, data?: unknown) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message, ...(data === undefined ? {} : { data }) },
})

const isObject = (v: unknown): v is Message => typeof v === "object" && v !== null && !Array.isArray(v)

export function createServer(options: Options) {
  const tools = createTools(options)
  const byName = new Map(tools.map((t) => [t.name, t]))
  const toolList = tools.map(({ run: _run, ...t }) => t)

  const call = async (params: Message, signal?: AbortSignal) => {
    const name = params.name
    if (typeof name !== "string") throw new RpcError(INVALID_PARAMS, "params.name must be a string")
    const tool = byName.get(name)
    if (!tool) throw new RpcError(INVALID_PARAMS, `Unknown tool: ${name}`)
    try {
      const result = await tool.run(validate(tool, params.arguments), signal)
      if (isObject(result) && typeof result.markdown === "string")
        return { content: [{ type: "text", text: result.markdown }] }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result }
    } catch (e) {
      const text = e instanceof ToolError ? e.message : `${name} failed: ${e instanceof Error ? e.message : String(e)}`
      return { content: [{ type: "text", text }], isError: true }
    }
  }

  const methods: Record<string, (params: Message, signal?: AbortSignal) => unknown> = {
    initialize: (params) => {
      const asked = params.protocolVersion
      return {
        protocolVersion: typeof asked === "string" && LEGACY.includes(asked) ? asked : LEGACY[0],
        capabilities,
        serverInfo,
        instructions,
      }
    },
    ping: () => ({}),
    "server/discover": () => ({
      supportedVersions: SUPPORTED,
      capabilities,
      instructions,
      ttlMs: TTL,
      cacheScope: "public",
    }),
    "tools/list": () => ({ tools: toolList, ttlMs: TTL, cacheScope: "public" }),
    "tools/call": call,
    "prompts/list": () => ({ prompts, ttlMs: TTL, cacheScope: "public" }),
    "prompts/get": (params) => {
      if (params.name !== "write_defeatscript")
        throw new RpcError(INVALID_PARAMS, `Unknown prompt: ${String(params.name)}`)
      const args = isObject(params.arguments) ? params.arguments : {}
      if (typeof args.task !== "string" || !args.task.trim())
        throw new RpcError(INVALID_PARAMS, 'The "task" argument is required')
      return {
        description: prompts[0]?.description,
        messages: [{ role: "user", content: { type: "text", text: promptText(args.task) } }],
      }
    },
  }

  return async function handle(message: unknown, signal?: AbortSignal): Promise<object | undefined> {
    if (!isObject(message)) return errorOf(null, INVALID_REQUEST, "Invalid Request: expected a JSON-RPC object")
    const { id, method } = message
    const hasId = "id" in message
    if (!hasId && typeof method === "string" && message.jsonrpc === "2.0") return undefined
    if (!("method" in message) && ("result" in message || "error" in message)) return undefined
    const validId = typeof id === "string" || (typeof id === "number" && Number.isFinite(id))
    if (message.jsonrpc !== "2.0" || typeof method !== "string" || !validId)
      return errorOf(validId ? (id as Id) : null, INVALID_REQUEST, "Invalid Request")
    const params = message.params ?? {}
    if (!isObject(params)) return errorOf(id as Id, INVALID_PARAMS, "params must be an object")
    const meta = isObject(params._meta) ? params._meta : {}
    const version = meta["io.modelcontextprotocol/protocolVersion"]
    if (version !== undefined && (typeof version !== "string" || !SUPPORTED.includes(version)))
      return errorOf(id as Id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
        supported: SUPPORTED,
        requested: String(version),
      })
    if (MODERN.includes(version as string) && !isObject(meta["io.modelcontextprotocol/clientCapabilities"]))
      return errorOf(id as Id, INVALID_PARAMS, "_meta needs io.modelcontextprotocol/clientCapabilities")
    const fn = Object.hasOwn(methods, method) ? methods[method] : undefined
    if (!fn) return errorOf(id as Id, METHOD_NOT_FOUND, `Method not found: ${method}`)
    try {
      const result = (await fn(params, signal)) as Message
      return {
        jsonrpc: "2.0",
        id,
        result: { ...result, resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } },
      }
    } catch (e) {
      if (e instanceof RpcError) return errorOf(id as Id, e.code, e.message, e.data)
      return errorOf(id as Id, INTERNAL_ERROR, e instanceof Error ? e.message : String(e))
    }
  }
}

export function serveStdio(options: Options): void {
  const handle = createServer(options)
  const write = (msg: object) => process.stdout.write(`${JSON.stringify(msg)}\n`)
  const pending = new Set<Promise<void>>()
  const running = new Map<unknown, AbortController>()
  const onLine = (line: string) => {
    if (!line.trim()) return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      write(errorOf(null, PARSE_ERROR, "Parse error"))
      return
    }
    const controller = new AbortController()
    const id = isObject(message) ? message.id : undefined
    if (isObject(message) && message.method === "notifications/cancelled" && isObject(message.params))
      running.get(message.params.requestId)?.abort()
    else if (id !== undefined) running.set(id, controller)
    const reply =
      Array.isArray(message) && message.length
        ? Promise.all(message.map((m) => handle(m))).then((r) => {
            const replies = r.filter(Boolean)
            return replies.length ? replies : undefined
          })
        : handle(message, controller.signal)
    const job = reply
      .then((r) => {
        if (r && !controller.signal.aborted) write(r)
      })
      .catch((e: unknown) => console.error(e))
      .finally(() => {
        pending.delete(job)
        if (running.get(id) === controller) running.delete(id)
      })
    pending.add(job)
  }
  let buffer = ""
  let skipping = false
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk
    let at = buffer.indexOf("\n")
    while (at !== -1) {
      if (!skipping) onLine(buffer.slice(0, at).replace(/\r$/, ""))
      skipping = false
      buffer = buffer.slice(at + 1)
      at = buffer.indexOf("\n")
    }
    if (buffer.length > MAX_LINE) {
      if (!skipping) write(errorOf(null, PARSE_ERROR, `Parse error: message longer than ${MAX_LINE} characters`))
      buffer = ""
      skipping = true
    }
  })
  process.stdin.on("end", async () => {
    if (buffer.trim() && !skipping) onLine(buffer)
    await Promise.allSettled([...pending])
    process.stdout.write("", () => process.exit(0))
  })
}
