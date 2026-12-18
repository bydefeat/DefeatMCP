import { isMainThread, parentPort, workerData } from "node:worker_threads"
import {
  check,
  compile,
  type FunctionDef,
  locate,
  type Module,
  type Part,
  parse,
  Registry,
  run,
  stdlib,
} from "@bydefeat/defeatscript"
import { closest, messageOf } from "@/catalog"

const NETWORK_MODULES = new Set(["http", "websocket"])
const MAX_LOGS = 200
const MAX_OUTPUT = 20_000
const MAX_DIAGNOSTICS = 50

export interface Diagnostic {
  code: string
  message: string
  line: number
  column: number
  endLine: number
  endColumn: number
  suggestions?: string[]
}

export interface RunData {
  code: string
  timeout: number
  allowNetwork: boolean
}

export const diagnosticOf = (source: string, e: unknown): Diagnostic => {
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

export function diagnose(
  source: string,
  registry: Registry,
  options: { sandbox?: boolean; allowUnsafe?: boolean },
  more: (ast: Part[]) => unknown[] = () => [],
): { diagnostics: Diagnostic[]; omitted?: number } {
  let ast: Part[]
  try {
    ast = parse(source)
  } catch (e) {
    if (!isDefeatError(e)) throw e
    return { diagnostics: [diagnosticOf(source, e)] }
  }
  const errors = [...check(ast, registry, source, options), ...more(ast)]
  const diagnostics = errors.slice(0, MAX_DIAGNOSTICS).map((e) => {
    const d = diagnosticOf(source, e)
    const name = /^Unknown function (\$\w+)/.exec(d.message)?.[1]
    if (name) d.suggestions = closest(name, registry.names())
    return d
  })
  return errors.length > MAX_DIAGNOSTICS ? { diagnostics, omitted: errors.length - MAX_DIAGNOSTICS } : { diagnostics }
}

export const networkCalls = (parts: readonly Part[], out: unknown[] = []): unknown[] => {
  for (const p of parts)
    if (p.kind === "call") {
      if (NETWORK_MODULES.has(runRegistry.moduleOf(p.name) ?? ""))
        out.push({
          span: p.span,
          code: "network",
          reason: `${p.name} needs the network, which is refused here (start the server with --allow-network to allow it)`,
        })
      for (const a of p.args ?? []) networkCalls(a, out)
    }
  return out
}

export const dispatchCalls = (parts: readonly Part[], out: unknown[] = []): unknown[] => {
  for (const p of parts)
    if (p.kind === "call") {
      if (p.name.toLowerCase() === "$callfunction")
        out.push({
          span: p.span,
          code: "unsafe",
          reason: `${p.name} calls a function by a name known only at run time, which is refused here (start the server with --allow-unsafe to allow it)`,
        })
      for (const a of p.args ?? []) dispatchCalls(a, out)
    }
  return out
}

const logs: string[] = []
const log = (line: string) => {
  if (logs.length < MAX_LOGS) logs.push(line.slice(0, 4000))
  else if (logs.length === MAX_LOGS) logs.push("[more log lines were dropped]")
}

const captured = (m: Module): Module => ({
  name: m.name,
  functions: m.functions.map(
    (def): FunctionDef => ({
      ...def,
      run: (_ctx, ...args) =>
        log(
          def.name === "$chalkLog"
            ? String(args[0])
            : def.name === "$logger"
              ? `[${String(args[0]).toUpperCase()}] ${String(args[1])}`
              : (args[0] as unknown[]).join(" "),
        ),
    }),
  ),
})

export const runRegistry = new Registry(...stdlib.map((m) => (m.name === "logging" ? captured(m) : m)))

async function execute({ code, timeout, allowNetwork }: RunData) {
  const { diagnostics, omitted } = diagnose(
    code,
    runRegistry,
    { sandbox: true },
    allowNetwork ? undefined : networkCalls,
  )
  if (diagnostics.length) return { ok: false, output: null, logs: [], diagnostics, ...(omitted ? { omitted } : {}) }
  const started = performance.now()
  try {
    const output = await run(compile(code, runRegistry, { sandbox: true }), {
      maxSteps: 50_000,
      maxDepth: 50,
      timeout,
      onError: (e) => log(`[background error] ${messageOf(e)}`),
    })
    return {
      ok: true,
      output: output !== null && output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}…` : output,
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
  }
}

if (!isMainThread && parentPort) {
  const port = parentPort
  void execute(workerData as RunData).then((r) => port.postMessage(r))
}
