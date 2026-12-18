# Changelog

## 1.2.0

- `list_packages` shows the DefeatScript version installed in the project (`projectDefeatscript`). When it differs from the one DefeatMCP checks with, `list_packages` and `check_code` add a warning: an older project fails on functions that pass here, a newer one has functions DefeatMCP does not know yet.
- `list_events` gives each event a one-line `description` from docs.defeat.vn.
- The instructions sent to the client and `read_docs` point to `defeatscript/functions`, which lists every function with its usage, by module.

## 1.1.0

- `search_functions` matches what a function does for every package, extensions included: searching "allowlist" finds `$mcAllow`. Extension functions used to match by name only.
- Signatures name their arguments: `$sendMessage[channelID: string; content?: string; returnID?: bool]` instead of `$sendMessage[string; string?; bool?]`, and each argument of `get_function` has its `name`.
- Descriptions and argument names come from one function list per package on docs.defeat.vn, fetched once an hour, instead of up to 20 pages per search. A search no longer waits on slow pages, and one slow page no longer cuts `get_function` off from the docs for a minute.
- `search_docs` also reads `llms.txt` links written as full URLs.

## 1.0.1

- `run_code` runs each piece of code in its own worker thread, one run at a time, with a 256 MB memory limit on Node and Deno. Code that filled memory used to crash the whole server; now it stops with a `limit` error. A function that ignores the time limit is stopped 1 second after it.
- `notifications/cancelled` is honoured: the cancelled request gets no answer and its `run_code` run is stopped.
- Batches (JSON arrays of requests, from the `2025-03-26` revision) get one array of answers instead of an error.
- A `2026-07-28` request whose `_meta` lacks `io.modelcontextprotocol/clientCapabilities` is refused with `-32602`, as the revision requires.
- A line over 4 MB gives one parse error; the rest of that line used to give a second one.
- `check_code` and `run_code` return at most 50 diagnostics, with `omitted` counting the rest, and `check_code` takes at most 50,000 characters. Code with thousands of errors used to block the server for over half a minute.
- Tool arguments named like object built-ins (`constructor`, `toString`) are refused as unknown arguments.
- The docs cache counts missing pages toward its 16 MB limit, so looking up many missing pages no longer grows it without end.

## 1.0.0

First stable release. Uses `@bydefeat/defeatscript` 1.2.1 or later.

- An MCP server over stdio, with no other dependencies: `npx -y @bydefeat/defeat.mcp`. Speaks the stateless `2026-07-28` revision (per-request `_meta`, `server/discover`) and the `initialize`-based revisions from `2024-11-05` to `2025-11-25`.
- `search_functions` and `get_function` over DefeatScript and the official extensions installed in the project (DefeatDB, DefeatCanvas, DefeatMusic, DefeatLinked, DefeatMinecraft), found through their `definitions()` export. `--extension` loads more.
- `list_events`, `get_event`, `list_enums`, `get_enum` and `list_packages`.
- `check_code`: the DefeatScript checker's diagnostics with line, column, error code and did-you-mean suggestions, without running anything.
- `run_code`: runs core code with no Discord, no unsafe or admin functions, no network (unless `--allow-network`), 50,000 steps and a time limit; `$log` output is captured.
- `search_docs` and `read_docs` read docs.defeat.vn through `llms.txt` and its Markdown pages, cached in memory for an hour.
- A `write_defeatscript` prompt.
