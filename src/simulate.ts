import { type ChildProcess, fork } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import type { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { locate } from "@bydefeat/defeatscript"
import { messageOf } from "@/catalog"

export const OWN_ROOT = fileURLToPath(new URL("..", import.meta.url))
export const SIM = "@bydefeat/defeat.sim"
const LIMIT = 10_000
const MEMORY_MB = 256
const MAX_LOGS = 200
const MAX_REPLIES = 50

export interface Command {
  name?: string
  type?: string
  code: string
}

export interface Step {
  label: string
  method: string
  params: Record<string, unknown>
}

interface Trace {
  run: string
  command: string
  fn: string
  span: { start: number }
  error?: string
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void }
type Item = { id: string; name: string; type?: number }
interface World {
  guild?: Item
  bot: unknown
  author: unknown
  users: unknown[]
  roles?: Item[]
  channels?: Item[]
}

export const simWorker = (root: string): string | undefined => {
  for (const from of [join(root, "package.json"), import.meta.url])
    try {
      return createRequire(from).resolve(`${SIM}/worker`)
    } catch {}
  return undefined
}

export const simVersion = (worker: string): string =>
  JSON.parse(readFileSync(join(dirname(worker), "..", "package.json"), "utf8")).version

const guard = (allowNetwork: boolean) =>
  `data:text/javascript,${encodeURIComponent(
    `const f=globalThis.fetch;globalThis.fetch=(i,o)=>{const h=new URL(i instanceof Request?i.url:String(i)).hostname.replace(/\\.$/,"");return /(^|\\.)discord(app)?\\.(com|gg)$/.test(h)||(${!allowNetwork}&&!["localhost","127.0.0.1","[::1]"].includes(h))?Promise.reject(new Error("The simulator refuses network access to "+h)):f(i,o)}`,
  )}`

const worldOf = (w: World) => ({
  guild: { id: w.guild?.id, name: w.guild?.name },
  bot: w.bot,
  author: w.author,
  users: w.users,
  roles: (w.roles ?? []).map((r) => ({ id: r.id, name: r.name })),
  channels: (w.channels ?? []).map((c) => ({ id: c.id, name: c.name, type: c.type })),
  note: "Messages are sent by author in #general with the prefix ! unless a step names another user (by name or id).",
})

export class Simulator {
  private child?: ChildProcess
  private seq = 0
  private readonly pending = new Map<number, Pending>()
  private logs: string[] = []
  private traces: Trace[] = []
  private queue: Promise<unknown> = Promise.resolve()
  private readonly worker: string
  private readonly allowNetwork: boolean
  private readonly allowUnsafe: boolean
  private readonly kill = () => this.child?.kill()

  constructor(worker: string, allowNetwork: boolean, allowUnsafe: boolean) {
    this.worker = worker
    this.allowNetwork = allowNetwork
    this.allowUnsafe = allowUnsafe
  }

  private log(line: string) {
    if (this.logs.length < MAX_LOGS) this.logs.push(line.slice(0, 4000))
    else if (this.logs.length === MAX_LOGS) this.logs.push("[more log lines were dropped]")
  }

  private spawn() {
    const child = fork(this.worker, [], {
      cwd: OWN_ROOT,
      execPath: process.versions.bun || "Deno" in globalThis ? "node" : process.execPath,
      execArgv: [`--max-old-space-size=${MEMORY_MB}`, "--import", guard(this.allowNetwork)],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    })
    this.child = child
    for (const stream of [child.stdout, child.stderr] as Readable[]) {
      stream.setEncoding("utf8")
      stream.on("data", (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) if (line.trim()) this.log(line)
      })
      ;(stream as Readable & { unref?: () => void }).unref?.()
    }
    child.on("message", (m: { id?: number; result?: unknown; error?: string; event?: string; data?: unknown }) => {
      if (m.event === "trace") return void this.traces.push(m.data as Trace)
      if (m.event === "log") return this.log(String(m.data))
      const p = m.id === undefined ? undefined : this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id as number)
      if (m.error !== undefined) p.reject(new Error(m.error))
      else p.resolve(m.result)
    })
    const gone = () => {
      process.off("exit", this.kill)
      if (this.child === child) this.child = undefined
      for (const [id, p] of this.pending) {
        this.pending.delete(id)
        p.reject(new Error("The simulator stopped"))
      }
    }
    child.on("exit", gone)
    child.on("error", () => {
      gone()
      child.kill()
    })
    process.once("exit", this.kill)
    child.unref()
    ;(child.channel as { unref?: () => void } | undefined)?.unref?.()
    return child
  }

  private call(method: string, params: unknown, ms: number): Promise<unknown> {
    const child = this.child ?? this.spawn()
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        child.kill()
        reject(new Error(`limit: over the time limit of ${LIMIT} ms`))
      }, ms)
      const settle = (fn: (v: never) => void) => (v: unknown) => {
        clearTimeout(timer)
        fn(v as never)
      }
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) })
      child.send({ id, method, params })
    })
  }

  simulate(root: string, commands: Command[], extensions: string[], steps: Step[], signal?: AbortSignal) {
    const next = this.queue.then(() => this.session(root, commands, extensions, steps, signal))
    this.queue = next.catch(() => undefined)
    return next
  }

  private errorsOf(traces: Trace[], commands: Command[]) {
    const seen = new Set<string>()
    return traces.flatMap((t) => {
      if (!t.error || seen.has(t.run)) return []
      seen.add(t.run)
      const code = commands.find((c) => (c.name ?? c.type) === t.command)?.code
      const at = code === undefined ? undefined : locate(code, t.span.start)
      return [
        { command: t.command, function: t.fn, message: t.error, ...(at ? { line: at.line, column: at.col } : {}) },
      ]
    })
  }

  private async session(
    root: string,
    commands: Command[],
    extensions: string[],
    steps: Step[],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const startedAt = performance.now()
    const deadline = Date.now() + LIMIT
    const left = () => Math.max(1, deadline - Date.now())
    const durationMs = () => Math.round(performance.now() - startedAt)
    const done: Record<string, unknown>[] = []
    const failed = (e: unknown) => {
      const message = messageOf(e)
      const limit = message.startsWith("limit: ")
      return {
        ok: false,
        steps: done,
        error: { code: limit ? "limit" : "error", message: limit ? message.slice(7) : message },
        durationMs: durationMs(),
      }
    }
    if (signal?.aborted) return failed(new Error("limit: Simulation cancelled"))
    signal?.addEventListener("abort", this.kill, { once: true })
    this.logs = []
    this.traces = []
    try {
      const started = (await this.call(
        "start",
        {
          root,
          commands: commands.filter((c) => c.type !== "slash"),
          applicationCommands: commands
            .filter((c) => c.type === "slash")
            .map((c) => ({ data: { name: c.name, description: "Simulated command" }, code: c.code })),
          extensions,
          allowUnsafe: this.allowUnsafe,
          sandbox: !this.allowUnsafe,
        },
        left(),
      )) as {
        world: World
        warnings?: string[]
      }
      const warnings = started.warnings ?? []
      const world = worldOf(started.world)
      let seen = 0
      let ok = true
      for (const step of steps) {
        this.logs = []
        this.traces = []
        let result: { replies?: unknown[] } | undefined
        let error: string | undefined
        try {
          result = (await this.call(step.method, step.params, left())) as typeof result
        } catch (e) {
          if (messageOf(e).startsWith("limit: ") || !this.child) throw e
          error = messageOf(e)
        }
        const all = result?.replies ?? []
        const replies = all.slice(seen)
        seen = all.length
        const errors = this.errorsOf(this.traces, commands)
        if (errors.length || error) ok = false
        done.push({
          action: step.label,
          replies: replies.length > MAX_REPLIES ? replies.slice(0, MAX_REPLIES) : replies,
          ...(replies.length > MAX_REPLIES ? { omittedReplies: replies.length - MAX_REPLIES } : {}),
          logs: this.logs,
          errors: error ? [...errors, { message: error }] : errors,
        })
      }
      return { ok, steps: done, world, ...(warnings.length ? { warnings } : {}), durationMs: durationMs() }
    } catch (e) {
      return failed(signal?.aborted ? new Error("limit: Simulation cancelled") : e)
    } finally {
      signal?.removeEventListener("abort", this.kill)
    }
  }
}
