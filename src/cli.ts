#!/usr/bin/env node
import { resolve } from "node:path"
import { serveStdio } from "@/server"
import pkg from "../package.json" with { type: "json" }

const USAGE = `Usage: defeat-mcp [options]
  An MCP server (stdio) for DefeatScript.

  --root <dir>         Project whose node_modules holds the extensions (default: the current directory)
  --extension <spec>   Also load this extension (package name or path), repeatable
  --allow-network      Let run_code and simulate use $http* and $ws* functions (public addresses only)
  --allow-unsafe       Let simulate use unsafe and admin functions (files, host info)
  --docs-url <url>     Where to read the docs from (default: https://docs.defeat.vn)
  --version            Print the version`

const argv = process.argv.slice(2)
const options = {
  root: process.cwd(),
  extensions: [] as string[],
  allowNetwork: false,
  allowUnsafe: false,
  docsUrl: "https://docs.defeat.vn",
}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i] as string
  const value = () => {
    const v = argv[++i]
    if (v === undefined) {
      console.error(`defeat-mcp: ${a} needs a value\n\n${USAGE}`)
      process.exit(2)
    }
    return v
  }
  if (a === "--root") options.root = resolve(value())
  else if (a === "--extension") options.extensions.push(value())
  else if (a === "--allow-network") options.allowNetwork = true
  else if (a === "--allow-unsafe") options.allowUnsafe = true
  else if (a === "--docs-url") options.docsUrl = value()
  else if (a === "--version" || a === "-v") {
    console.log(pkg.version)
    process.exit(0)
  } else {
    console.error(`${a === "--help" || a === "-h" ? "" : `defeat-mcp: unknown option ${a}\n\n`}${USAGE}`)
    process.exit(a === "--help" || a === "-h" ? 0 : 2)
  }
}

const toStderr = console.error.bind(console)
console.log = toStderr
console.info = toStderr
console.debug = toStderr
console.warn = toStderr
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(0))
serveStdio(options)
