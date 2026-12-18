<p align="center">
  <img src=".github/icon.svg" alt="DefeatMCP" width="128" height="128">
</p>

<h1 align="center">@bydefeat/defeat.mcp</h1>

<p align="center">
  A <a href="https://modelcontextprotocol.io">Model Context Protocol</a> server for <a href="https://github.com/bydefeat/DefeatScript">DefeatScript</a>.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.mcp"><img alt="npm version" src="https://img.shields.io/npm/v/%40bydefeat%2Fdefeat.mcp?style=for-the-badge&labelColor=18181b&color=ff1f7a&logo=npm&label=npm"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/bydefeat/DefeatMCP?style=for-the-badge&labelColor=18181b&color=71717a"></a>
  <a href="https://discord.defeat.vn"><img alt="Discord" src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=for-the-badge&labelColor=18181b&logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://docs.defeat.vn/defeat-mcp">Documentation</a> ·
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.mcp">npm</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

Lets AI assistants (Claude Code, Claude Desktop, Cursor, VS Code, ...) write DefeatScript that compiles:

- Search all 1,200+ functions of DefeatScript and of the official extensions installed in your project (DefeatDB, DefeatCanvas, DefeatMusic, DefeatLinked, DefeatMinecraft), with their exact arguments.
- Read the guides of [docs.defeat.vn](https://docs.defeat.vn).
- Check code with the real DefeatScript checker: unknown functions with did-you-mean, argument counts and types, enum values, tiers.
- Run core code (no Discord) in a strict sandbox to try logic and formatting.
- Simulate Discord commands on a fake server (messages, buttons, menus, modals, slash commands, events) and see what the bot replies.
- No dependencies besides DefeatScript, and the optional `@bydefeat/defeat.sim` for `simulate`. Works on Node 22.13+, Bun and Deno 2.

## Install

Run it from your bot's folder, so it finds the extensions in its `node_modules`.

### Claude Code

```sh
claude mcp add defeat -- npx -y @bydefeat/defeat.mcp
```

Add `--scope project` to share it with your team through `.mcp.json`.

### Claude Desktop

In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "defeat": {
      "command": "npx",
      "args": ["-y", "@bydefeat/defeat.mcp", "--root", "/path/to/your/bot"]
    }
  }
}
```

Claude Desktop does not start servers in your project, so `--root` tells it where the bot is. On Windows, if `npx` is not found, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "@bydefeat/defeat.mcp", ...]`.

### Cursor

In `.cursor/mcp.json` of your project (or `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "defeat": {
      "command": "npx",
      "args": ["-y", "@bydefeat/defeat.mcp"]
    }
  }
}
```

### VS Code

In `.vscode/mcp.json`:

```json
{
  "servers": {
    "defeat": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@bydefeat/defeat.mcp", "--root", "${workspaceFolder}"]
    }
  }
}
```

With Bun: `bunx @bydefeat/defeat.mcp`. With Deno: `deno run -A npm:@bydefeat/defeat.mcp`.

## Tools

| Tool | What it does |
| --- | --- |
| `search_functions` | Fuzzy search by name or by what a function does, optionally in one package. Name, argument signature with argument names, one-line description, package. |
| `get_function` | Everything about one function: arguments (kind, optional, rest, enum values), tier, brackets, docs URL and its docs page. |
| `list_events` / `get_event` | The events a command can listen to, with their gateway dispatch and intents, including extension events. |
| `list_enums` / `get_enum` | The named enums, their values and the functions that take them. |
| `list_packages` | The DefeatScript version and which extensions were found in the project. |
| `check_code` | Compiles code without running it and returns every diagnostic: code, message, line and column, suggestions. Options: `extensions`, `sandbox`, `allowUnsafe`. |
| `run_code` | Runs core DefeatScript and returns the output, the `$log` lines and the error, if any. |
| `simulate` | Runs a Discord command on a simulated Discord and returns, per step (`say`, `click`, `pick`, `submit`, `slash`, `event`), the bot's replies, the `$log` lines and the errors, plus the simulated users, roles and channels. |
| `search_docs` | Searches the guides of docs.defeat.vn. |
| `read_docs` | Reads a docs page as Markdown, by path (`defeatscript/guide/syntax`) or URL. |

There is also a `write_defeatscript` prompt that walks the assistant through search, docs, check and run.

Descriptions, argument names and docs pages come from docs.defeat.vn, read through its `llms.txt`, one function list per package and the Markdown pages, and kept in memory for an hour. Without a connection, everything else still works.

## run_code

`run_code` runs each piece of code in its own worker thread, one run at a time, and locks it down:

- Only the core language (`@bydefeat/defeatscript/core`): no Discord, no extensions.
- `unsafe` (files) and `admin` (system) functions do not compile.
- No network: `$http*` and `$ws*` are refused unless the server is started with `--allow-network`, and even then only public addresses are reached.
- 50,000 steps, 50 levels of local functions, and a time limit of 1 second by default (at most 5), and 256 MB of memory on Node and Deno. The worker, with every timer and socket the code started, is stopped when the run ends.
- `$log`, `$chalkLog` and `$logger` are captured and returned, never printed.

## simulate

`simulate` runs the code on [`@bydefeat/defeat.sim`](https://www.npmjs.com/package/@bydefeat/defeat.sim), the simulated Discord of DefeatStudio: a fixed guild with the users alice (the author), bob, charlie and dana, channels and roles, and fake REST, gateway, voice, Lavalink and Minecraft. It is an optional dependency: when it is missing, `simulate` says to install it (`npm i -D @bydefeat/defeat.sim`) and every other tool works.

- The code (and the extra `commands`) is checked first; diagnostics come back instead of running it.
- `unsafe` and `admin` functions do not compile unless the server is started with `--allow-unsafe`. `$http*` and `$ws*` are refused unless it is started with `--allow-network`.
- The simulator runs in one child process, kept warm between calls, one call at a time, with 256 MB of memory and 10 seconds per call; it is restarted after a crash or a timeout and stopped with the server. Requests to discord.com never leave it, and without `--allow-network` nothing but localhost does.
- Each call starts a fresh session: the world and the variables are reset.
- The project's DefeatScript and official extensions are used when it has DefeatScript 1.5.2 or later; otherwise DefeatMCP's own DefeatScript, without extensions.

## Options

| Option | Meaning |
| --- | --- |
| `--root <dir>` | The project whose `node_modules` holds the extensions. Default: the current directory. |
| `--extension <spec>` | Also load this extension, by package name or path. Repeatable. It needs a `definitions()` export, like the official ones. |
| `--allow-network` | Let `run_code` and `simulate` use the network. |
| `--allow-unsafe` | Let `simulate` use unsafe and admin functions. |
| `--docs-url <url>` | Read the docs from another address. |

## Protocol

MCP over stdio (newline-delimited JSON-RPC 2.0). It speaks the current stateless revision `2026-07-28` (per-request `_meta`, `server/discover`) and the earlier `initialize`-based revisions `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`.

## Development

```sh
bun test
bun run typecheck
bun run lint
bun run build && bun run smoke
deno run -A test/smoke.mjs
```

## License

[LGPL-3.0-or-later](LICENSE): the GNU Lesser General Public License, version 3 or (at your option) any later version. It adds permissions to the GNU General Public License version 3, in [COPYING](COPYING).
