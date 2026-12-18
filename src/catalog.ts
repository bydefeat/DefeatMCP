import { readFile, stat } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  builtinModules,
  enums,
  events,
  type FunctionDef,
  Intents,
  type Module,
  Registry,
  stdlib,
  VERSION,
} from "@bydefeat/defeatscript"

export const CORE = "@bydefeat/defeatscript"
export const SIMULATED = [
  "@bydefeat/defeat.db",
  "@bydefeat/defeat.canvas",
  "@bydefeat/defeat.music",
  "@bydefeat/defeat.linked",
  "@bydefeat/defeat.minecraft",
]
export const OFFICIAL = [...SIMULATED, "@bydefeat/defeat.giveaways", "@bydefeat/defeat.topgg"]

export interface Entry {
  def: FunctionDef
  module: string
  package: string
}

export interface Extension {
  specifier: string
  package: string
  version?: string
  file: string
  functions: FunctionDef[]
  events: string[]
}

export interface Catalog {
  functions: Map<string, Entry>
  extensions: Extension[]
  failed: { specifier: string; error: string }[]
  missing: string[]
  project?: string
}

const NAME = /^\$[A-Za-z_][A-Za-z0-9_]*$/

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export const docsSlug = (pkg: string): string | undefined => {
  if (pkg === CORE) return "defeatscript"
  const m = /^@bydefeat\/defeat\.([a-z]+)$/.exec(pkg)
  return m ? `defeat-${m[1]}` : undefined
}

const pick = (v: unknown): string | undefined => {
  if (typeof v === "string") return v
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const o = v as Record<string, unknown>
  return pick(o["."] ?? o.import ?? o.node ?? o.default)
}

async function entryOf(dir: string): Promise<string> {
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8").catch(() => "{}")) as Record<string, unknown>
  const main = pick(pkg.exports) ?? (typeof pkg.module === "string" ? pkg.module : undefined) ?? pick(pkg.main)
  return join(dir, main ?? "index.js")
}

async function locate(specifier: string, root: string): Promise<string> {
  if (specifier.startsWith(".") || isAbsolute(specifier)) {
    const path = resolve(root, specifier)
    return (await stat(path)).isDirectory() ? entryOf(path) : path
  }
  return createRequire(join(root, "package.json")).resolve(specifier)
}

async function packageOf(start: string, walk: boolean): Promise<{ name?: string; version?: string }> {
  for (let dir = start; ; dir = dirname(dir)) {
    const text = await readFile(join(dir, "package.json"), "utf8").catch(() => undefined)
    if (text) {
      const pkg = JSON.parse(text) as { name?: unknown; version?: unknown }
      if (typeof pkg.name === "string")
        return { name: pkg.name, version: typeof pkg.version === "string" ? pkg.version : undefined }
    }
    if (!walk || dirname(dir) === dir) return {}
  }
}

const validDef = (v: unknown): v is FunctionDef => {
  if (typeof v !== "object" || v === null) return false
  const { name, args } = v as { name?: unknown; args?: unknown }
  if (typeof name !== "string" || !NAME.test(name)) return false
  if (args === undefined) return true
  return (
    Array.isArray(args) &&
    args.every((a) => typeof a === "object" && a !== null && typeof (a as { kind?: unknown }).kind === "string")
  )
}

const flatten = (items: unknown): FunctionDef[] =>
  (Array.isArray(items) ? items : []).flatMap((f) =>
    typeof f === "object" && f !== null && Array.isArray((f as Module).functions) ? (f as Module).functions : [f],
  )

async function loadExtension(specifier: string, root: string): Promise<Extension> {
  const file = await locate(specifier, root)
  const mod = (await import(pathToFileURL(file).href)) as { definitions?: unknown }
  if (typeof mod.definitions !== "function") throw new Error("it has no definitions() export")
  const ext = (await mod.definitions()) as { functions?: unknown; events?: unknown }
  const functions = flatten(ext?.functions).filter(validDef)
  if (!functions.length) throw new Error("definitions() returned no DefeatScript functions")
  const local = specifier.startsWith(".") || isAbsolute(specifier)
  const own = resolve(root, specifier)
  const info = local
    ? await packageOf((await stat(own)).isDirectory() ? own : dirname(own), false)
    : await packageOf(dirname(file), true)
  return {
    specifier,
    package: info.name ?? specifier,
    version: info.version,
    file,
    functions,
    events: Array.isArray(ext.events) ? ext.events.filter((e): e is string => typeof e === "string") : [],
  }
}

const notFound = (e: unknown) => {
  const code = (e as { code?: unknown })?.code
  return (
    code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND" || /Cannot find (module|package)/.test(messageOf(e))
  )
}

export async function loadCatalog(root: string, extra: string[] = []): Promise<Catalog> {
  const functions = new Map<string, Entry>()
  for (const m of [...stdlib, ...builtinModules])
    for (const def of m.functions) functions.set(def.name.toLowerCase(), { def, module: m.name, package: CORE })
  const catalog: Catalog = { functions, extensions: [], failed: [], missing: [] }
  for (const specifier of [...OFFICIAL, ...extra.filter((x) => !OFFICIAL.includes(x))]) {
    try {
      const ext = await loadExtension(specifier, root)
      if (catalog.extensions.some((x) => x.package === ext.package)) continue
      catalog.extensions.push(ext)
      for (const def of ext.functions)
        functions.set(def.name.toLowerCase(), { def, module: ext.package, package: ext.package })
    } catch (e) {
      if (OFFICIAL.includes(specifier) && notFound(e)) catalog.missing.push(specifier)
      else catalog.failed.push({ specifier, error: messageOf(e) })
    }
  }
  catalog.missing = catalog.missing.filter((m) => !catalog.extensions.some((x) => x.package === m))
  const core = await locate(CORE, root).catch(() => undefined)
  const own = core ? await packageOf(dirname(core), true) : undefined
  if (own?.name === CORE && own.version) catalog.project = own.version
  return catalog
}

const parts = (v: string) => v.split(/[.-]/).slice(0, 3).map(Number)
export const older = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  return false
}

export const versionWarning = (catalog: Catalog): string | undefined => {
  const p = catalog.project
  if (!p || p === VERSION) return undefined
  if (older(p, VERSION))
    return `The project has DefeatScript ${p} and this server checks with ${VERSION}: code that uses functions added after ${p} passes here but fails in the bot. Update the bot with npm i @bydefeat/defeatscript@latest.`
  if (older(VERSION, p))
    return `The project has DefeatScript ${p} but this server knows ${VERSION}: functions added after ${VERSION} count as unknown. Restart the server with npx -y @bydefeat/defeat.mcp@latest.`
  return undefined
}

export function registryFor(catalog: Catalog, packages?: string[]): Registry {
  const registry = new Registry(...stdlib, ...builtinModules)
  for (const ext of catalog.extensions)
    if (!packages || packages.some((p) => samePackage(p, ext.package) || p === ext.specifier))
      registry.replace(...ext.functions)
  return registry
}

const normalize = (p: string) =>
  p
    .toLowerCase()
    .replace(/^@bydefeat\//, "")
    .replace(/[.\-\s]/g, "")

export const samePackage = (query: string, pkg: string): boolean => {
  const q = normalize(query)
  const n = normalize(pkg)
  return q === n || `defeat${q}` === n || (q === "core" && pkg === CORE)
}

export const bracketsOf = (def: FunctionDef): "none" | "optional" | "required" => {
  const args = def.args ?? []
  if (args.length === 0 && !def.ignoreArgs) return "none"
  return def.brackets === false || args.every((a) => a.isOptional) ? "optional" : "required"
}

const kindText = (a: NonNullable<FunctionDef["args"]>[number], short: boolean) => {
  if (a.kind !== "enum" || !a.values) return a.kind
  const values = short && a.values.length > 6 ? [...a.values.slice(0, 5), "…"] : a.values
  return values.join("|")
}

export const argNames = (def: FunctionDef, usage?: string): string[] | undefined => {
  const inner = usage ? /\[(.*)\]$/.exec(usage.trim())?.[1] : undefined
  const names = inner?.split(";").map((n) =>
    n
      .trim()
      .replace(/^\.\.\./, "")
      .replace(/\?$/, ""),
  )
  return names?.length === (def.args ?? []).length && names.every((n) => /^[A-Za-z_][\w]*$/.test(n)) ? names : undefined
}

export function signature(def: FunctionDef, short = true, names?: string[]): string {
  const args = def.args ?? []
  if (!args.length) return def.ignoreArgs ? `${def.name}[...]` : def.name
  const list = args
    .map((a, i) => {
      const kind = kindText(a, short)
      const opt = a.isOptional ? "?" : ""
      const rest = a.isRest ? "..." : ""
      return names?.[i] ? `${rest}${names[i]}${opt}: ${kind}` : `${rest}${kind}${opt}`
    })
    .join("; ")
  return `${def.name}[${list}]`
}

export const docsUrl = (base: string, pkg: string, tab: string, name: string): string | undefined => {
  const slug = docsSlug(pkg)
  return slug ? `${base}/${slug}/${tab}/${name.replace(/^\$/, "").toLowerCase()}` : undefined
}

export const firstSentence = (text = ""): string => {
  const m = /^.*?[.!?](?=\s|$)/s.exec(text)
  return (m ? m[0] : text).replace(/\s+/g, " ").trim()
}

export function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + cost)
    }
    prev = cur
  }
  return prev[b.length] as number
}

export function closest(word: string, candidates: Iterable<string>, limit = 3): string[] {
  if (word.length > 64) return []
  const lower = word.toLowerCase()
  const max = Math.max(1, Math.min(3, Math.floor(word.length / 3)))
  const scored: [string, number][] = []
  for (const c of candidates) {
    if (Math.abs(c.length - word.length) > max) continue
    const d = distance(lower, c.toLowerCase())
    if (d <= max) scored.push([c, d])
  }
  return scored
    .sort((x, y) => x[1] - y[1] || x[0].localeCompare(y[0]))
    .slice(0, limit)
    .map(([c]) => c)
}

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? []

export function searchFunctions(
  catalog: Catalog,
  query: string,
  pkg?: string,
  limit = 20,
  summaries?: Map<string, { summary: string }>,
): Entry[] {
  const q = query.trim().toLowerCase().replace(/^\$/, "")
  const tokens = words(query)
  const scored: [Entry, number][] = []
  for (const entry of catalog.functions.values()) {
    if (pkg && !samePackage(pkg, entry.package)) continue
    const name = entry.def.name.slice(1).toLowerCase()
    const parts = entry.def.name
      .slice(1)
      .split(/(?<=[a-z0-9])(?=[A-Z])|_/)
      .map((w) => w.toLowerCase())
    const text = ` ${words(entry.def.description ?? summaries?.get(entry.def.name.toLowerCase())?.summary ?? "").join(" ")} `
    let score = 0
    if (!q) score = 1
    else if (name === q) score = 100
    else if (name.startsWith(q)) score = 60
    else if (name.includes(q)) score = 40
    else if (q.length > 3 && Math.abs(name.length - q.length) <= 2) {
      const d = distance(q, name)
      if (d <= 2) score = 30 - d * 5
    }
    for (const t of tokens) {
      if (parts.some((w) => w.startsWith(t))) score += 10
      else if (name.includes(t)) score += 3
      if (text.includes(` ${t} `)) score += 4
      else if (t.length > 3 && text.includes(` ${t}`)) score += 2
      if (entry.module.toLowerCase() === t) score += 3
    }
    if (score > 0) scored.push([entry, score])
  }
  return scored
    .sort((a, b) => b[1] - a[1] || a[0].def.name.localeCompare(b[0].def.name))
    .slice(0, limit)
    .map(([e]) => e)
}

export const intentNames = (bits: number): string[] =>
  Object.entries(Intents)
    .filter(([, bit]) => (bits & bit) === bit)
    .map(([name]) => name)

export interface EventInfo {
  name: string
  package: string
  dispatch?: string
  intents: string[]
}

export function eventList(catalog: Catalog): EventInfo[] {
  const out: EventInfo[] = Object.entries(events).map(([name, e]) => ({
    name,
    package: CORE,
    ...(e.dispatch ? { dispatch: e.dispatch } : {}),
    intents: intentNames(e.intents),
  }))
  for (const ext of catalog.extensions)
    for (const name of ext.events)
      if (!out.some((e) => e.name === name)) out.push({ name, package: ext.package, intents: [] })
  return out
}

export const enumList = (): { name: string; values: readonly string[] }[] =>
  Object.entries(enums).map(([name, values]) => ({ name, values }))

export const enumUsers = (catalog: Catalog, values: readonly string[]): string[] => {
  const key = [...values].sort().join("\n")
  const users: string[] = []
  for (const { def } of catalog.functions.values())
    if (def.args?.some((a) => a.kind === "enum" && a.values && [...a.values].sort().join("\n") === key))
      users.push(def.name)
  return users.sort()
}

export { VERSION }
