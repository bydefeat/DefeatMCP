import {
  check,
  compile,
  type FunctionDef,
  locate,
  type Module,
  type Part,
  parse,
  Registry,
  Resources,
  run,
  stdlib,
} from "@bydefeat/defeatscript"
import {
  bracketsOf,
  type Catalog,
  CORE,
  closest,
  docsUrl,
  type Entry,
  enumList,
  enumUsers,
  eventList,
  firstSentence,
  loadCatalog,
  messageOf,
  registryFor,
  samePackage,
  searchFunctions,
  signature,
  VERSION,
} from "@/catalog"
import { Docs, descriptionOf, PAGE_CHARS, ToolError } from "@/docs"

export { ToolError }

export interface Options {
  root: string
  extensions: string[]
  allowNetwork: boolean
  docsUrl: string
}

type Schema = Record<string, unknown>
type Args = Record<string, unknown>

export interface Tool {
  name: string
  title: string
  description: string
  inputSchema: { type: "object"; properties: Record<string, Schema>; required?: string[]; additionalProperties: false }
  annotations: Record<string, unknown>
  run(args: Args): Promise<unknown>
}

const PUBLIC_DOCS = "https://docs.defeat.vn"
const NETWORK_MODULES = new Set(["http", "websocket"])
const LOGS = "defeatMcpLogs"
const MAX_LOGS = 200
const MAX_OUTPUT = 20_000

interface Diagnostic {
  code: string
  message: string
  line: number
  column: number
  endLine: number
  endColumn: number
  suggestions?: string[]
}

const diagnosticOf = (source: string, e: unknown): Diagnostic => {
  const err = e as { reason?: unknown; code?: unknown; span?: { start: number; end: number } }
  const span = err.span ?? { start: 0, end: 0 }
  const start = locate(source, span.start)
  const end = locate(source, span.end)
  return {
    code: typeof err.code === "string" ? err.code : "error",
    message: typeof err.reason === "string" ? err.reason : messageOf(e),
    line: start.line,
    column: start.col,
    endLine: end.line,
    endColumn: end.col,
  }
}

const isDefeatError = (e: unknown) => e instanceof Error && typeof (e as { reason?: unknown }).reason === "string"

function diagnose(source: string, registry: Registry, options: { sandbox?: boolean; allowUnsafe?: boolean }) {
  let ast: Part[]
  try {
    ast = parse(source)
  } catch (e) {
    if (!isDefeatError(e)) throw e
    return { ast: undefined, diagnostics: [diagnosticOf(source, e)] }
  }
  const diagnostics = check(ast, registry, source, options).map((e) => {
    const d = diagnosticOf(source, e)
    const name = /^Unknown function (\$\w+)/.exec(d.message)?.[1]
    if (name) d.suggestions = closest(name, registry.names())
    return d
  })
  return { ast, diagnostics }
}

const walk = (parts: readonly Part[], visit: (name: string, at: number, end: number) => void) => {
  for (const p of parts)
    if (p.kind === "call") {
      visit(p.name, p.span.start, p.span.end)
      for (const a of p.args ?? []) walk(a, visit)
    }
}

const pushLog = (ctx: { data: Record<string, unknown> }, line: string) => {
  const logs = ctx.data[LOGS] as string[] | undefined
  if (!logs) return
  if (logs.length < MAX_LOGS) logs.push(line.slice(0, 4000))
  else if (logs.length === MAX_LOGS) logs.push("[more log lines were dropped]")
}

const captured = (m: Module): Module => ({
  name: m.name,
  functions: m.functions.map(
    (def): FunctionDef => ({
      ...def,
      run: (ctx, ...args) => {
        const text =
          def.name === "$chalkLog"
            ? String(args[0])
            : def.name === "$logger"
              ? `[${String(args[0]).toUpperCase()}] ${String(args[1])}`
              : (args[0] as unknown[]).join(" ")
        pushLog(ctx, text)
      },
    }),
  ),
})

const runRegistry = new Registry(...stdlib.map((m) => (m.name === "logging" ? captured(m) : m)))

const str = (description: string, extra: Schema = {}): Schema => ({ type: "string", description, ...extra })
const int = (description: string, minimum: number, maximum: number): Schema => ({
  type: "integer",
  description,
  minimum,
  maximum,
})
const bool = (description: string): Schema => ({ type: "boolean", description })

export function validate(tool: Tool, args: unknown): Args {
  if (args === undefined) args = {}
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw new ToolError("arguments must be an object")
  const out = args as Args
  const { properties, required = [] } = tool.inputSchema
  for (const key of required) if (out[key] === undefined) throw new ToolError(`"${key}" is required`)
  for (const [key, value] of Object.entries(out)) {
    const schema = properties[key]
    if (!schema) throw new ToolError(`unknown argument "${key}"`)
    if (value === undefined) continue
    const type = schema.type
    const ok =
      type === "string"
        ? typeof value === "string"
        : type === "boolean"
          ? typeof value === "boolean"
          : type === "integer"
            ? Number.isInteger(value)
            : Array.isArray(value) && value.every((v) => typeof v === "string")
    if (!ok) throw new ToolError(`"${key}" must be ${type === "array" ? "an array of strings" : `a ${type}`}`)
    if (type === "integer") {
      const n = value as number
      if (n < (schema.minimum as number) || n > (schema.maximum as number))
        throw new ToolError(`"${key}" must be between ${schema.minimum} and ${schema.maximum}`)
    }
    if (type === "string" && typeof schema.maxLength === "number" && (value as string).length > schema.maxLength)
      throw new ToolError(`"${key}" is longer than ${schema.maxLength} characters`)
  }
  return out
}

export function createTools(options: Options): Tool[] {
  let loading: Promise<Catalog> | undefined
  const catalog = () => {
    loading ??= loadCatalog(options.root, options.extensions)
    return loading
  }
  const docs = new Docs(options.docsUrl)
  const url = (pkg: string, tab: string, name: string) => docsUrl(PUBLIC_DOCS, pkg, tab, name)
  const pathOf = (pkg: string, name: string) => url(pkg, "functions", name)?.slice(PUBLIC_DOCS.length + 1)
  const describe = async (entry: Entry) => {
    if (entry.def.description) return firstSentence(entry.def.description)
    const path = pathOf(entry.package, entry.def.name)
    const page = path && (await docs.page(path))
    return page ? firstSentence(descriptionOf(page)) : undefined
  }

  const findFunction = async (input: string) => {
    const c = await catalog()
    const name = `$${input.trim().replace(/^\$/, "")}`
    const entry = c.functions.get(name.toLowerCase())
    if (!entry) {
      const hint = closest(
        name,
        [...c.functions.values()].map((e) => e.def.name),
      )
      throw new ToolError(
        `Unknown function ${name}.${hint.length ? ` Did you mean ${hint.join(", ")}?` : ""} Use search_functions to find functions by what they do.`,
      )
    }
    return entry
  }

  const tools: Tool[] = [
    {
      name: "search_functions",
      title: "Search DefeatScript functions",
      description:
        "Fuzzy search over every DefeatScript function: the core language, the Discord functions, and the official extensions (DefeatDB, DefeatCanvas, DefeatMusic, DefeatLinked, DefeatMinecraft) installed in the user's project. Use it first whenever you need a function for a task (e.g. 'send embed', 'random number', 'database get') or are unsure of a function's exact name. Returns up to `limit` matches with name, short argument signature (kind? = optional, ...kind = rest), a one-line description (from docs.defeat.vn, when reachable), the package and the tier when not safe. Then call get_function for the full details of the one you pick.",
      inputSchema: {
        type: "object",
        properties: {
          query: str("Words describing what the function does, or part of its name (with or without $).", {
            maxLength: 200,
          }),
          package: str(
            "Only search one package: defeatscript (core + Discord), defeat.db, defeat.canvas, defeat.music, defeat.linked or defeat.minecraft.",
            { maxLength: 100 },
          ),
          limit: int("Maximum results (default 20).", 1, 100),
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async ({ query, package: pkg, limit }) => {
        const c = await catalog()
        const found = searchFunctions(c, query as string, pkg as string | undefined, (limit as number) ?? 20)
        const descriptions = await Promise.all(found.map((e, i) => (i < 20 ? describe(e) : undefined)))
        return {
          count: found.length,
          results: found.map((e, i) => ({
            name: e.def.name,
            signature: signature(e.def),
            ...(descriptions[i] ? { description: descriptions[i] } : {}),
            package: e.package,
            ...(e.def.tier && e.def.tier !== "safe" ? { tier: e.def.tier } : {}),
          })),
          ...(found.length ? {} : { hint: "Nothing matched. Try other words, or search_docs for guides." }),
        }
      },
    },
    {
      name: "get_function",
      title: "Get a DefeatScript function",
      description:
        "Full reference for one DefeatScript function by exact name (e.g. $sendMessage or sendMessage, case-insensitive): signature, every argument (kind, optional, rest, allowed enum values), tier (safe; admin = refused in sandbox mode; unsafe = refused unless allowUnsafe), whether brackets are none/optional/required, package, docs URL and `documentation`: the docs page as Markdown with the description, argument names and descriptions, output and examples (fetched from docs.defeat.vn; omitted when offline). If the name is unknown it returns an error with did-you-mean suggestions.",
      inputSchema: {
        type: "object",
        properties: { name: str("The function name, e.g. $sendMessage.", { maxLength: 100 }) },
        required: ["name"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async ({ name }) => {
        const { def, module, package: pkg } = await findFunction(name as string)
        const link = url(pkg, "functions", def.name)
        const path = pathOf(pkg, def.name)
        const page = path ? await docs.page(path) : undefined
        return {
          name: def.name,
          signature: signature(def, false),
          package: pkg,
          module,
          tier: def.tier ?? "safe",
          brackets: bracketsOf(def),
          ...(def.ignoreArgs ? { ignoreArgs: true } : {}),
          args: (def.args ?? []).map((a, i) => ({
            position: i + 1,
            kind: a.kind,
            optional: a.isOptional,
            rest: a.isRest,
            ...(a.values ? { values: a.values } : {}),
          })),
          ...(link ? { docsUrl: link, docsPath: path } : {}),
          documentation: page
            ? page.slice(0, 12_000)
            : link
              ? "The docs could not be reached; argument names and examples are on the docs page."
              : "This function is not documented on docs.defeat.vn.",
        }
      },
    },
    {
      name: "list_events",
      title: "List DefeatScript events",
      description:
        "Lists every event a DefeatScript command can listen to (the command's `type`, e.g. messageCreate, interactionCreate, guildMemberAdd), including events added by installed extensions. Each entry has the Discord gateway dispatch name and the gateway intents it needs. Use get_event for one event's details.",
      inputSchema: {
        type: "object",
        properties: { package: str("Only list events of one package, e.g. defeatscript or defeat.music.") },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async ({ package: pkg }) => {
        const list = eventList(await catalog()).filter((e) => !pkg || samePackage(pkg as string, e.package))
        return { count: list.length, events: list }
      },
    },
    {
      name: "get_event",
      title: "Get a DefeatScript event",
      description:
        "Details for one event by name (case-insensitive): package, gateway dispatch, required intents and the docs URL (read it with read_docs to see the event's data and examples).",
      inputSchema: {
        type: "object",
        properties: { name: str("The event name, e.g. guildMemberAdd.", { maxLength: 100 }) },
        required: ["name"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async ({ name }) => {
        const list = eventList(await catalog())
        const wanted = (name as string).trim().toLowerCase()
        const event = list.find((e) => e.name.toLowerCase() === wanted)
        if (!event) {
          const hint = closest(
            name as string,
            list.map((e) => e.name),
          )
          throw new ToolError(`Unknown event "${name}".${hint.length ? ` Did you mean ${hint.join(", ")}?` : ""}`)
        }
        const docs = url(event.package, "events", event.name)
        return { ...event, ...(docs ? { docsUrl: docs, docsPath: docs.slice(PUBLIC_DOCS.length + 1) } : {}) }
      },
    },
    {
      name: "list_enums",
      title: "List DefeatScript enums",
      description:
        "Lists the named enums of DefeatScript (fixed sets of values that some function arguments accept, e.g. ChannelType, ButtonStyle) with their number of values and a preview. Use get_enum for all values of one enum.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async () => ({
        count: enumList().length,
        enums: enumList().map((e) => ({
          name: e.name,
          count: e.values.length,
          preview: e.values.length > 8 ? [...e.values.slice(0, 8), "…"] : e.values,
        })),
      }),
    },
    {
      name: "get_enum",
      title: "Get a DefeatScript enum",
      description:
        "All values of one enum by name (case-insensitive), the functions whose arguments take it, and its docs URL. Enum arguments are matched case-insensitively at compile time.",
      inputSchema: {
        type: "object",
        properties: { name: str("The enum name, e.g. ButtonStyle.", { maxLength: 100 }) },
        required: ["name"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async ({ name }) => {
        const list = enumList()
        const wanted = (name as string).trim().toLowerCase()
        const found = list.find((e) => e.name.toLowerCase() === wanted)
        if (!found) {
          const hint = closest(
            name as string,
            list.map((e) => e.name),
          )
          throw new ToolError(`Unknown enum "${name}".${hint.length ? ` Did you mean ${hint.join(", ")}?` : ""}`)
        }
        const docs = url(CORE, "enums", found.name)
        return {
          name: found.name,
          values: found.values,
          usedBy: enumUsers(await catalog(), found.values),
          ...(docs ? { docsUrl: docs } : {}),
        }
      },
    },
    {
      name: "list_packages",
      title: "List DefeatScript packages",
      description:
        "Shows which DefeatScript version this server knows, which official extensions were found in the user's project (with versions and function counts), which are not installed, and any that failed to load. Use it to know what the user's bot can use before writing code.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async () => {
        const c = await catalog()
        return {
          defeatscript: VERSION,
          root: options.root,
          extensions: c.extensions.map((e) => ({
            package: e.package,
            version: e.version,
            functions: e.functions.length,
            events: e.events,
          })),
          notInstalled: c.missing,
          failed: c.failed,
        }
      },
    },
    {
      name: "check_code",
      title: "Check DefeatScript code",
      description:
        "Compiles DefeatScript code with the real DefeatScript checker without running it, and returns every diagnostic: code (unknown-function, arity, arg-type, unknown-enum, unsafe, admin, syntax, unclosed-bracket…), message, 1-based line/column range and, for unknown functions, did-you-mean suggestions. Knows core, Discord and the installed extensions' functions. Pass only the DefeatScript code of one command (the `code` string), not the surrounding JavaScript. Always check code you wrote before giving it to the user, and fix until `ok` is true.",
      inputSchema: {
        type: "object",
        properties: {
          code: str("The DefeatScript source to check.", { maxLength: 200_000 }),
          extensions: {
            type: "array",
            items: { type: "string" },
            description:
              'Extensions whose functions are allowed, e.g. ["defeat.db"]. Default: every extension installed in the project.',
          },
          sandbox: bool("Check as in sandbox mode, where admin-tier functions are refused (default false)."),
          allowUnsafe: bool("Allow unsafe-tier functions such as file access (default false, as in DefeatClient)."),
        },
        required: ["code"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async ({ code, extensions, sandbox, allowUnsafe }) => {
        const c = await catalog()
        const wanted = extensions as string[] | undefined
        const missing = (wanted ?? []).filter(
          (w) => !c.extensions.some((e) => samePackage(w, e.package) || w === e.specifier),
        )
        const registry = registryFor(c, wanted)
        const { diagnostics } = diagnose(code as string, registry, {
          sandbox: sandbox === true,
          allowUnsafe: allowUnsafe === true,
        })
        return {
          ok: diagnostics.length === 0,
          diagnostics,
          extensions: c.extensions
            .filter((e) => !wanted || wanted.some((w) => samePackage(w, e.package) || w === e.specifier))
            .map((e) => e.package),
          ...(missing.length
            ? {
                warnings: [
                  `Not installed in ${options.root}: ${missing.join(", ")}. Their functions count as unknown.`,
                ],
              }
            : {}),
        }
      },
    },
    {
      name: "run_code",
      title: "Run DefeatScript code",
      description: `Runs core DefeatScript code (no Discord: strings, math, arrays, JSON, time, conditions, loops, variables) in a strict sandbox and returns its output, the lines printed with $log, and any error. Limits: ${options.allowNetwork ? "network functions allowed (public addresses only)" : "no network ($http*/$ws* are refused)"}, no unsafe or admin functions, 50,000 steps, a time limit (default 1000 ms, at most 5000 ms). Use it to test logic, conditions and formatting; Discord and extension functions cannot run here, check them with check_code instead.`,
      inputSchema: {
        type: "object",
        properties: {
          code: str("The DefeatScript source to run.", { maxLength: 100_000 }),
          timeoutMs: int("Time limit in milliseconds (default 1000).", 10, 5000),
        },
        required: ["code"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: options.allowNetwork },
      run: async ({ code, timeoutMs }) => runCode(code as string, (timeoutMs as number) ?? 1000),
    },
    {
      name: "search_docs",
      title: "Search the DefeatScript docs",
      description:
        "Searches the guide pages of https://docs.defeat.vn (DefeatScript, its extensions and DefeatLSP) by words, e.g. 'slash commands', 'sandbox', 'variables', 'embeds'. Returns page titles, descriptions and paths to pass to read_docs, plus the best matching functions. Use it to learn concepts and patterns before writing code.",
      inputSchema: {
        type: "object",
        properties: {
          query: str("What you want to learn about.", { maxLength: 200 }),
          limit: int("Maximum pages (default 8).", 1, 30),
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      run: async ({ query, limit }) => {
        const pages = await docs.search(query as string, (limit as number) ?? 8)
        const fns = searchFunctions(await catalog(), query as string, undefined, 5)
        return {
          pages,
          functions: fns.map((e) => ({ name: e.def.name, signature: signature(e.def), package: e.package })),
          ...(pages.length ? {} : { hint: 'No page matched. Call read_docs with path "" for the full index.' }),
        }
      },
    },
    {
      name: "read_docs",
      title: "Read a DefeatScript docs page",
      description: `Reads one page of https://docs.defeat.vn as Markdown. \`path\` is a docs path or URL such as defeatscript/guide/syntax, defeatscript/functions/sendmessage, defeat-db/guide, defeatscript/events/messagecreate or a docsPath returned by other tools; an empty path returns the index of all pages (llms.txt). Long pages are cut at ${PAGE_CHARS} characters; pass \`offset\` to read on.`,
      inputSchema: {
        type: "object",
        properties: {
          path: str("Docs path or URL, e.g. defeatscript/guide/syntax. Empty for the index.", { maxLength: 300 }),
          offset: int("Character offset to start from (default 0).", 0, 10_000_000),
        },
        required: ["path"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      run: async ({ path, offset }) => {
        const page = await docs.read(path as string)
        const from = (offset as number) ?? 0
        const end = Math.min(page.text.length, from + PAGE_CHARS)
        let text = page.text.slice(from, end)
        if (end < page.text.length)
          text += `\n\n[Cut at character ${end} of ${page.text.length}. Call read_docs with offset ${end} to read on.]`
        return { markdown: `Source: ${page.url}\n\n${text}` }
      },
    },
  ]

  async function runCode(code: string, timeout: number) {
    const { ast, diagnostics } = diagnose(code, runRegistry, { sandbox: true, allowUnsafe: false })
    if (ast && !options.allowNetwork)
      walk(ast, (name, start, end) => {
        const module = runRegistry.moduleOf(name)
        if (module && NETWORK_MODULES.has(module))
          diagnostics.push({
            ...diagnosticOf(code, { span: { start, end } }),
            code: "network",
            message: `${name} needs the network, which run_code refuses (start the server with --allow-network to allow it)`,
          })
      })
    if (diagnostics.length) {
      const c = await catalog()
      for (const d of diagnostics) {
        const name = /^Unknown function (\$\w+)/.exec(d.message)?.[1]
        const other = name && c.functions.get(name.toLowerCase())
        if (other)
          d.message = `${other.def.name} is a ${other.package === CORE ? "Discord" : other.package} function and cannot run here (run_code only runs core functions; use check_code)`
      }
      return { ok: false, output: null, logs: [], diagnostics }
    }
    const program = compile(code, runRegistry, { sandbox: true })
    const logs: string[] = []
    const controller = new AbortController()
    const resources = new Resources()
    const started = performance.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const output = await Promise.race([
        Promise.resolve().then(() =>
          run(program, {
            maxSteps: 50_000,
            maxDepth: 50,
            timeout,
            signal: controller.signal,
            resources,
            data: { [LOGS]: logs },
            onError: (e) => pushLog({ data: { [LOGS]: logs } }, `[background error] ${messageOf(e)}`),
          }),
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(Object.assign(new Error(`Run aborted: over its time limit of ${timeout} ms`), { code: "limit" })),
            timeout + 250,
          )
        }),
      ])
      const text = output === null ? null : output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}…` : output
      return {
        ok: true,
        output: text,
        ...(output === null ? { stopped: true } : {}),
        logs,
        durationMs: Math.round(performance.now() - started),
      }
    } catch (e) {
      const d = diagnosticOf(code, e)
      return {
        ok: false,
        output: null,
        logs,
        error: isDefeatError(e) ? d : { code: d.code, message: d.message },
        durationMs: Math.round(performance.now() - started),
      }
    } finally {
      clearTimeout(timer)
      controller.abort()
      resources.clearAll()
    }
  }

  return tools
}
