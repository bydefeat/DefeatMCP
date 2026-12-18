export const DOCS_HOST = "docs.defeat.vn"
const TTL = 60 * 60 * 1000
const MAX_CACHE = 16 * 1024 * 1024
const MAX_BYTES = 512 * 1024
const TIMEOUT = 15_000
export const PAGE_CHARS = 40_000

export class ToolError extends Error {}

export interface DocLink {
  title: string
  path: string
  package: string
  description: string
}

export interface FunctionDoc {
  usage?: string
  summary: string
}

export class Docs {
  readonly base: string
  private readonly cache = new Map<string, { at: number; text: string | undefined }>()
  private readonly parsed = new Map<string, { text: string; map: Map<string, FunctionDoc> }>()
  private cached = 0
  private downUntil = 0

  constructor(base: string) {
    this.base = base.replace(/\/+$/, "")
  }

  async fetch(path: string, timeout = TIMEOUT): Promise<string | undefined> {
    const hit = this.cache.get(path)
    if (hit && Date.now() - hit.at < TTL) return hit.text
    const res = await fetch(`${this.base}${path}`, {
      signal: AbortSignal.timeout(timeout),
      headers: { accept: "text/markdown, text/plain" },
    }).catch((e: unknown) => {
      throw new ToolError(`Could not reach ${this.base}: ${e instanceof Error ? e.message : String(e)}`)
    })
    if (!res.ok) await res.body?.cancel()
    if (!res.ok && res.status !== 404) throw new ToolError(`${this.base}${path} answered ${res.status}`)
    const text = res.ok ? await readCapped(res) : undefined
    this.forget(path)
    this.cache.set(path, { at: Date.now(), text })
    this.cached += path.length + (text?.length ?? 0)
    while (this.cached > MAX_CACHE) this.forget(this.cache.keys().next().value as string)
    return text
  }

  private forget(path: string) {
    const hit = this.cache.get(path)
    if (hit) this.cached -= path.length + (hit.text?.length ?? 0)
    this.cache.delete(path)
  }

  pathOf(input: string): string {
    let p = input.trim()
    if (/^[a-z][a-z0-9+.-]*:/i.test(p)) {
      const url = new URL(p)
      if (url.hostname !== DOCS_HOST && url.origin !== new URL(this.base).origin)
        throw new ToolError(`read_docs only reads pages of https://${DOCS_HOST}`)
      p = url.pathname
    }
    p = p
      .replace(/[#?].*$/, "")
      .replace(/^\/+|\/+$/g, "")
      .replace(/^llms\.mdx\//, "")
      .replace(/\.mdx?$/, "")
      .toLowerCase()
    if (p === "llms.txt") return ""
    if (p && !/^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/.test(p))
      throw new ToolError(`"${input}" is not a docs path. Use a path like defeatscript/guide/syntax.`)
    return p
  }

  async read(input: string): Promise<{ path: string; url: string; text: string }> {
    const path = this.pathOf(input)
    const text = await this.fetch(path ? `/llms.mdx/${path}.md` : "/llms.txt")
    if (text === undefined)
      throw new ToolError(
        `No docs page at "${path}". Use search_docs to find the right path, or read_docs("") for the index.`,
      )
    return { path: path || "llms.txt", url: `https://${DOCS_HOST}/${path || "llms.txt"}`, text }
  }

  async page(path: string): Promise<string | undefined> {
    if (Date.now() < this.downUntil) return undefined
    try {
      return await this.fetch(`/llms.mdx/${path}.md`, 5000)
    } catch {
      this.downUntil = Date.now() + 60_000
      return undefined
    }
  }

  async list(slug: string, tab: "functions" | "events"): Promise<Map<string, FunctionDoc>> {
    const key = `${slug}/${tab}`
    const text = await this.page(key)
    const hit = this.parsed.get(key)
    if (!text) return hit?.map ?? new Map()
    if (hit?.text === text) return hit.map
    const map = new Map<string, FunctionDoc>()
    for (const line of text.split(/\r?\n/)) {
      const m = /^- \[([^\]]+)\]\([^)]*\):\s*(?:`([^`]*)`\s*)?(.*)$/.exec(line)
      if (m) map.set((m[1] as string).toLowerCase(), { usage: m[2], summary: (m[3] ?? "").trim() })
    }
    this.parsed.set(key, { text, map })
    return map
  }

  async index(): Promise<DocLink[]> {
    const text = await this.fetch("/llms.txt")
    if (text === undefined) throw new ToolError(`${this.base}/llms.txt was not found`)
    const links: DocLink[] = []
    let pkg = ""
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("## ")) pkg = line.slice(3).trim()
      const page = /^- \[(.+?)\]\((?:https?:\/\/[^/)]+)?\/llms\.mdx\/(.+?)\.md\):?\s*(.*)$/.exec(line)
      if (page)
        links.push({ title: page[1] as string, path: page[2] as string, package: pkg, description: page[3] ?? "" })
      const ref = /^- Reference: \/(\S+)$/.exec(line)
      if (ref) {
        const path = ref[1] as string
        const tab = path.split("/").at(-1) ?? ""
        links.push({
          title: `${pkg} ${tab} reference`,
          path,
          package: pkg,
          description: `Index of all ${pkg} ${tab}`,
        })
      }
    }
    return links
  }

  async search(query: string, limit: number): Promise<DocLink[]> {
    const tokens = query.toLowerCase().match(/[a-z0-9]+/g) ?? []
    const scored: [DocLink, number][] = []
    for (const link of await this.index()) {
      const title = link.title.toLowerCase()
      const desc = link.description.toLowerCase()
      let score = 0
      for (const t of tokens) {
        if (title.includes(t)) score += 3
        if (desc.includes(t)) score += 1
        if (link.package.toLowerCase().includes(t)) score += 1
        if (link.path.includes(t)) score += 1
      }
      if (score > 0) scored.push([link, score])
    }
    return scored
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([l]) => l)
  }
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.length
    if (total >= MAX_BYTES) {
      await reader.cancel()
      break
    }
  }
  const bytes = new Uint8Array(Math.min(total, MAX_BYTES))
  let at = 0
  for (const c of chunks) {
    const part = c.subarray(0, bytes.length - at)
    bytes.set(part, at)
    at += part.length
  }
  const text = new TextDecoder().decode(bytes)
  return total >= MAX_BYTES ? `${text}\n\n[The page is larger than ${MAX_BYTES} bytes and was cut here.]` : text
}
