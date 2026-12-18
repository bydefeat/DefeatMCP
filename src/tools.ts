import { Worker } from "node:worker_threads"
import {
  argNames,
  bracketsOf,
  type Catalog,
  CORE,
  closest,
  docsSlug,
  docsUrl,
  type Entry,
  enumList,
  enumUsers,
  eventList,
  firstSentence,
  loadCatalog,
  older,
  registryFor,
  SIMULATED,
  samePackage,
  searchFunctions,
  signature,
  VERSION,
  versionWarning,
} from "@/catalog"
import { Docs, type FunctionDoc, PAGE_CHARS, ToolError } from "@/docs"
import { diagnose, dispatchCalls, networkCalls, type RunData } from "@/run"
import { type Command, OWN_ROOT, SIM, Simulator, type Step, simVersion, simWorker } from "@/simulate"

export { ToolError }

export interface Options {
  root: string
  extensions: string[]
  allowNetwork: boolean
  allowUnsafe?: boolean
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
  run(args: Args, signal?: AbortSignal): Promise<unknown>
}

const PUBLIC_DOCS = "https://docs.defeat.vn"
const MEMORY_MB = 256
const GRACE = 1000

function isolated(data: RunData, signal?: AbortSignal) {
  const started = performance.now()
  const failed = (code: string, message: string) => ({
    ok: false,
    output: null,
    logs: [],
    error: { code, message },
    durationMs: Math.round(performance.now() - started),
  })
  return new Promise<Record<string, unknown>>((resolve) => {
    if (signal?.aborted) return resolve(failed("limit", "Run cancelled"))
    const worker = new Worker(new URL("./run.js", import.meta.url), {
      workerData: data,
      resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB },
    })
    const done = (result: Record<string, unknown>) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      resolve(result)
      void worker.terminate()
    }
    const cancel = () => done(failed("limit", "Run cancelled"))
    const timer = setTimeout(
      () => done(failed("limit", `Run aborted: over its time limit of ${data.timeout} ms`)),
      data.timeout + GRACE,
    )
    signal?.addEventListener("abort", cancel, { once: true })
    worker.once("message", done)
    worker.once("error", (e: Error & { code?: string }) =>
      done(
        e.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? failed("limit", `Run aborted: over its memory limit of ${MEMORY_MB} MB`)
          : failed("error", e.message),
      ),
    )
    worker.once("exit", () => done(failed("error", "The run stopped without a result")))
  })
}

const str = (description: string, extra: Schema = {}): Schema => ({ type: "string", description, ...extra })
const int = (description: string, minimum: number, maximum: number): Schema => ({
  type: "integer",
  description,
  minimum,
  maximum,
})
const bool = (description: string): Schema => ({ type: "boolean", description })

const isPlain = (v: unknown): v is Args => typeof v === "object" && v !== null && !Array.isArray(v)

const ACTIONS = ["say", "click", "pick", "submit", "slash", "event"]
const SIM_VERSION = "1.5.2"
const SAFE_SIM = "1.2.0"

function stepOf(raw: Args, i: number): Step {
  const fail = (why: string) => new ToolError(`steps[${i}]: ${why}`)
  const keys = ACTIONS.filter((k) => raw[k] !== undefined)
  const action = keys[0]
  if (keys.length !== 1 || !action) throw fail(`needs exactly one of ${ACTIONS.join(", ")}`)
  for (const k of Object.keys(raw))
    if (!["user", "values", "data", ...ACTIONS].includes(k)) throw fail(`unknown key "${k}"`)
  const target = raw[action]
  if (typeof target !== "string" || !target) throw fail(`"${action}" must be a non-empty string`)
  const user = raw.user
  if (user !== undefined && typeof user !== "string") throw fail('"user" must be a string')
  const { values, data } = raw
  if (action === "pick" && !(Array.isArray(values) && values.every((v) => typeof v === "string")))
    throw fail('pick needs "values", an array of strings')
  if (action === "submit" && !(isPlain(values) && Object.values(values).every((v) => typeof v === "string")))
    throw fail('submit needs "values", an object of field customId to text')
  if (data !== undefined && (action !== "event" || !isPlain(data))) throw fail('"data" is an object, for event only')
  const label = `${user ? `${user}: ` : ""}${action} ${target}`
  if (action === "say") return { label, method: "say", params: { text: target, user } }
  if (action === "click") return { label, method: "click", params: { target, user } }
  if (action === "pick") return { label, method: "pick", params: { customId: target, values, user } }
  if (action === "submit") return { label, method: "submit", params: { customId: target, values, user } }
  if (action === "slash") return { label, method: "slash", params: { input: target, user } }
  return { label, method: "event", params: { name: target, data } }
}

export function validate(tool: Tool, args: unknown): Args {
  if (args === undefined) args = {}
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw new ToolError("arguments must be an object")
  const out = args as Args
  const { properties, required = [] } = tool.inputSchema
  for (const key of required) if (out[key] === undefined) throw new ToolError(`"${key}" is required`)
  for (const [key, value] of Object.entries(out)) {
    const schema = Object.hasOwn(properties, key) ? properties[key] : undefined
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
            : type === "array" && (schema.items as Schema).type === "object"
              ? Array.isArray(value) && value.every(isPlain)
              : Array.isArray(value) && value.every((v) => typeof v === "string")
    if (!ok)
      throw new ToolError(
        `"${key}" must be ${type === "array" ? `an array of ${(schema.items as Schema).type}s` : `a ${type}`}`,
      )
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
  const listDocs = async (tab: "functions" | "events"): Promise<Map<string, FunctionDoc>> => {
    const c = await catalog()
    const slugs = [...new Set([CORE, ...c.extensions.map((e) => e.package)].map(docsSlug))].filter(
      (s): s is string => !!s,
    )
    const maps = await Promise.all(slugs.map((s) => docs.list(s, tab)))
    return new Map(maps.flatMap((m) => [...m]))
  }
  const functionDocs = () => listDocs("functions")
  const describe = (entry: Entry, fd: Map<string, FunctionDoc>) => {
    const text = entry.def.description ?? fd.get(entry.def.name.toLowerCase())?.summary
    return text ? firstSentence(text) : undefined
  }
  const sig = (def: Entry["def"], fd: Map<string, FunctionDoc>, short = true) =>
    signature(def, short, argNames(def, fd.get(def.name.toLowerCase())?.usage))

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
        "Fuzzy search over every DefeatScript function: the core language, the Discord functions, and the official extensions (DefeatDB, DefeatCanvas, DefeatMusic, DefeatLinked, DefeatMinecraft) installed in the user's project. Use it first whenever you need a function for a task (e.g. 'send embed', 'random number', 'database get') or are unsure of a function's exact name. Returns up to `limit` matches with name, short argument signature (name: kind; name? = optional, ...name = rest; names come from docs.defeat.vn and are left out when it cannot be reached), a one-line description, the package and the tier when not safe. Then call get_function for the full details of the one you pick.",
      inputSchema: {
        type: "object",
        properties: {
          query: str("Words describing what the function does, or part of its name (with or without $).", {
            maxLength: 200,
          }),
          package: str(
            "Only search one package: defeatscript (core + Discord), defeat.db, defeat.canvas, defeat.music, defeat.linked, defeat.minecraft, defeat.giveaways or defeat.topgg.",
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
        const fd = await functionDocs()
        const found = searchFunctions(c, query as string, pkg as string | undefined, (limit as number) ?? 20, fd)
        return {
          count: found.length,
          results: found.map((e) => ({
            name: e.def.name,
            signature: sig(e.def, fd),
            ...(describe(e, fd) ? { description: describe(e, fd) } : {}),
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
        "Full reference for one DefeatScript function by exact name (e.g. $sendMessage or sendMessage, case-insensitive): signature, every argument (name, kind, optional, rest, allowed enum values), tier (safe; admin = refused in sandbox mode; unsafe = refused unless allowUnsafe), whether brackets are none/optional/required, package, docs URL and `documentation`: the docs page as Markdown with the description, argument names and descriptions, output and examples (fetched from docs.defeat.vn; omitted when offline). If the name is unknown it returns an error with did-you-mean suggestions.",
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
        const [page, fd] = await Promise.all([path ? docs.page(path) : undefined, functionDocs()])
        const names = argNames(def, fd.get(def.name.toLowerCase())?.usage)
        return {
          name: def.name,
          signature: signature(def, false, names),
          package: pkg,
          module,
          tier: def.tier ?? "safe",
          brackets: bracketsOf(def),
          ...(def.ignoreArgs ? { ignoreArgs: true } : {}),
          args: (def.args ?? []).map((a, i) => ({
            position: i + 1,
            ...(names?.[i] ? { name: names[i] } : {}),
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
        "Lists every event a DefeatScript command can listen to (the command's `type`, e.g. messageCreate, interactionCreate, guildMemberAdd), including events added by installed extensions. Each entry has a one-line description (from docs.defeat.vn, when reachable), the Discord gateway dispatch name and the gateway intents it needs. Use get_event for one event's details.",
      inputSchema: {
        type: "object",
        properties: { package: str("Only list events of one package, e.g. defeatscript or defeat.music.") },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async ({ package: pkg }) => {
        const [c, ed] = await Promise.all([catalog(), listDocs("events")])
        const list = eventList(c).filter((e) => !pkg || samePackage(pkg as string, e.package))
        return {
          count: list.length,
          events: list.map((e) => {
            const summary = ed.get(e.name.toLowerCase())?.summary
            return summary ? { ...e, description: firstSentence(summary) } : e
          }),
        }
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
        const warning = versionWarning(c)
        return {
          defeatscript: VERSION,
          ...(c.project ? { projectDefeatscript: c.project } : {}),
          ...(warning ? { warning } : {}),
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
          code: str("The DefeatScript source to check.", { maxLength: 50_000 }),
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
        const { diagnostics, omitted } = diagnose(code as string, registry, {
          sandbox: sandbox === true,
          allowUnsafe: allowUnsafe === true,
        })
        const version = versionWarning(c)
        const warnings = [
          ...(missing.length
            ? [`Not installed in ${options.root}: ${missing.join(", ")}. Their functions count as unknown.`]
            : []),
          ...(version ? [version] : []),
        ]
        return {
          ok: diagnostics.length === 0,
          diagnostics,
          ...(omitted ? { omitted } : {}),
          extensions: c.extensions
            .filter((e) => !wanted || wanted.some((w) => samePackage(w, e.package) || w === e.specifier))
            .map((e) => e.package),
          ...(warnings.length ? { warnings } : {}),
        }
      },
    },
    {
      name: "run_code",
      title: "Run DefeatScript code",
      description: `Runs core DefeatScript code (no Discord: strings, math, arrays, JSON, time, conditions, loops, variables) in a strict sandbox and returns its output, the lines printed with $log, and any error. Limits: ${options.allowNetwork ? "network functions allowed (public addresses only)" : "no network ($http*/$ws* are refused)"}, no unsafe or admin functions, 50,000 steps, 256 MB of memory, a time limit (default 1000 ms, at most 5000 ms). Use it to test logic, conditions and formatting; Discord and extension functions cannot run here, check them with check_code instead.`,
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
      run: ({ code, timeoutMs }, signal) => runCode(code as string, (timeoutMs as number) ?? 1000, signal),
    },
    {
      name: "simulate",
      title: "Simulate a DefeatScript bot",
      description: `Runs DefeatScript Discord code on a simulated Discord (@bydefeat/defeat.sim: a fixed guild with users alice, bob, charlie, dana, channels, roles; no real Discord) and returns, for each step, the bot's new replies (content, embeds, components, files, flags), the $log lines and the errors with line and column, plus the simulated world (user, role and channel ids) to use in later steps. \`code\` is one command; with no \`type\` it is a prefix command named \`name\` (default test) run by "!name". Steps act in order on one fresh session: { "say": "!test hi" }, { "click": "customId" }, { "pick": "customId", "values": ["a"] }, { "submit": "modalCustomId", "values": { "field": "text" } }, { "slash": "/name option:value" }, { "event": "guildMemberAdd", "data": {} }; each may name a "user" (name or id). Add \`commands\` for the other commands the flow needs, e.g. the interactionCreate command named after a button's customId. The code is checked first and diagnostics come back instead of running it. Limits: ${options.allowUnsafe ? "unsafe and admin functions allowed" : "no unsafe or admin functions and no $callFunction"}, ${options.allowNetwork ? "network allowed except Discord" : "no network ($http*/$ws* are refused)"}, 10 s per call.`,
      inputSchema: {
        type: "object",
        properties: {
          code: str("The DefeatScript code of the command to simulate.", { maxLength: 50_000 }),
          type: str(
            "The command's event type, e.g. interactionCreate or guildMemberAdd, or slash for a slash command named name. Default: a prefix command.",
            {
              maxLength: 100,
            },
          ),
          name: str("The command's name (for a prefix command, the word after !; default test).", { maxLength: 100 }),
          commands: {
            type: "array",
            items: { type: "object" },
            description:
              'Other commands loaded next to it, each { "code": "...", "type"?: "...", "name"?: "..." }, e.g. { "type": "interactionCreate", "name": "yes", "code": "$interactionReply[ok]" } to answer a button with customId yes.',
          },
          steps: {
            type: "array",
            items: { type: "object" },
            description:
              'Actions in order, each with one of say, click, pick, submit, slash or event, and an optional user. Default: one { "say": "!<name>" } for a prefix command, { "slash": "/<name>" } for type slash, { "event": "<type>" } otherwise.',
          },
          extensions: {
            type: "array",
            items: { type: "string" },
            description:
              'Extensions to load, e.g. ["defeat.db"]. Default: DefeatDB, DefeatCanvas, DefeatMusic, DefeatLinked and DefeatMinecraft when installed; DefeatGiveaways and DefeatTopgg are not simulated.',
          },
        },
        required: ["code"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: options.allowNetwork },
      run: (args, signal) => simulate(args, signal),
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
        const fd = await functionDocs()
        const fns = searchFunctions(await catalog(), query as string, undefined, 5, fd)
        return {
          pages,
          functions: fns.map((e) => ({ name: e.def.name, signature: sig(e.def, fd), package: e.package })),
          ...(pages.length ? {} : { hint: 'No page matched. Call read_docs with path "" for the full index.' }),
        }
      },
    },
    {
      name: "read_docs",
      title: "Read a DefeatScript docs page",
      description: `Reads one page of https://docs.defeat.vn as Markdown. \`path\` is a docs path or URL such as defeatscript/guide/syntax, defeatscript/functions/sendmessage, defeat-db/guide, defeatscript/events/messagecreate or a docsPath returned by other tools; an empty path returns the index of all pages (llms.txt). defeatscript/functions (or defeat-db/functions, ...) lists every function of a package by module, each with its usage and one line, a quick way to learn what exists. Long pages are cut at ${PAGE_CHARS} characters; pass \`offset\` to read on.`,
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

  let simulator: Simulator | undefined
  async function simulate(args: Args, signal?: AbortSignal) {
    const worker = simWorker(options.root)
    if (!worker)
      throw new ToolError(
        `simulate needs ${SIM}, which is not installed. Install it in the project with npm i -D ${SIM} (or next to DefeatMCP), then call simulate again.`,
      )
    const found = simVersion(worker)
    if (!options.allowUnsafe && older(found, SAFE_SIM))
      throw new ToolError(
        `simulate needs ${SIM} ${SAFE_SIM} or later, which refuses unsafe and admin functions at run time; ${found} is installed. Update it with npm i -D ${SIM}@latest, then call simulate again.`,
      )
    const c = await catalog()
    const own = !c.project || older(c.project, SIM_VERSION)
    const wanted = args.extensions as string[] | undefined
    const usable = own ? [] : c.extensions.filter((e) => SIMULATED.includes(e.package))
    const extensions = usable.filter(
      (e) => !wanted || wanted.some((w) => samePackage(w, e.package) || w === e.specifier),
    )
    const warnings = [
      ...(own && (wanted?.length || c.extensions.length)
        ? [
            `Extensions are not loaded: the project ${c.project ? `has DefeatScript ${c.project}, the simulator needs ${SIM_VERSION} or later` : `at ${options.root} has no DefeatScript`}, so it runs on DefeatMCP's own DefeatScript ${VERSION}.`,
          ]
        : []),
      ...(wanted ?? [])
        .filter((w) => !extensions.some((e) => samePackage(w, e.package) || w === e.specifier))
        .map((w) => `${w} is not loaded: only the official extensions installed in the project can be simulated.`),
    ]
    const extra = ((args.commands as Args[] | undefined) ?? []).map((raw, i): Command => {
      const fail = (why: string) => new ToolError(`commands[${i}]: ${why}`)
      for (const k of Object.keys(raw)) if (!["code", "type", "name"].includes(k)) throw fail(`unknown key "${k}"`)
      if (typeof raw.code !== "string") throw fail('"code" must be a string')
      for (const k of ["type", "name"] as const)
        if (raw[k] !== undefined && typeof raw[k] !== "string") throw fail(`"${k}" must be a string`)
      return {
        code: raw.code,
        ...(raw.type ? { type: raw.type as string } : {}),
        ...(raw.name ? { name: raw.name as string } : {}),
      }
    })
    const type = args.type as string | undefined
    const name = (args.name as string | undefined) ?? (!type || type === "slash" ? "test" : undefined)
    const commands: Command[] = [
      { code: args.code as string, ...(type ? { type } : {}), ...(name ? { name } : {}) },
      ...extra,
    ]
    const steps = (
      (args.steps as Args[] | undefined) ?? [
        type === "slash" ? { slash: `/${name}` } : type ? { event: type } : { say: `!${name}` },
      ]
    ).map(stepOf)
    if (!steps.length) throw new ToolError('"steps" needs at least one action')
    const registry = registryFor(
      c,
      extensions.map((e) => e.package),
    )
    const diagnostics = commands.flatMap((command) =>
      diagnose(
        command.code,
        registry,
        { sandbox: !options.allowUnsafe, allowUnsafe: options.allowUnsafe === true },
        (ast) => [
          ...(options.allowNetwork ? [] : networkCalls(ast)),
          ...(options.allowUnsafe ? [] : dispatchCalls(ast)),
        ],
      ).diagnostics.map((d) => ({ command: command.name ?? command.type, ...d })),
    )
    if (diagnostics.length)
      return { ok: false, diagnostics: diagnostics.slice(0, 50), ...(warnings.length ? { warnings } : {}) }
    simulator ??= new Simulator(worker, options.allowNetwork, options.allowUnsafe === true)
    const result = await simulator.simulate(
      own ? OWN_ROOT : options.root,
      commands,
      extensions.map((e) => e.package),
      steps,
      signal,
    )
    const all = [...warnings, ...((result.warnings as string[] | undefined) ?? [])]
    return { ...result, ...(all.length ? { warnings: all } : {}) }
  }

  let queue: Promise<unknown> = Promise.resolve()
  async function runCode(code: string, timeout: number, signal?: AbortSignal) {
    const next = queue.then(() => isolated({ code, timeout, allowNetwork: options.allowNetwork }, signal))
    queue = next
    const result = await next
    const diagnostics = result.diagnostics as { message: string }[] | undefined
    if (diagnostics?.length) {
      const c = await catalog()
      for (const d of diagnostics) {
        const name = /^Unknown function (\$\w+)/.exec(d.message)?.[1]
        const other = name && c.functions.get(name.toLowerCase())
        if (other)
          d.message = `${other.def.name} is a ${other.package === CORE ? "Discord" : other.package} function and cannot run here (run_code only runs core functions; use check_code)`
      }
    }
    return result
  }

  return tools
}
