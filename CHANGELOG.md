# Changelog

## 1.0.0

First stable release. Uses `@bydefeat/defeatscript` 1.2.1 or later.

- An MCP server over stdio, with no other dependencies: `npx -y @bydefeat/defeat.mcp`. Speaks the stateless `2026-07-28` revision (per-request `_meta`, `server/discover`) and the `initialize`-based revisions from `2024-11-05` to `2025-11-25`.
- `search_functions` and `get_function` over DefeatScript and the official extensions installed in the project (DefeatDB, DefeatCanvas, DefeatMusic, DefeatLinked, DefeatMinecraft), found through their `definitions()` export. `--extension` loads more.
- `list_events`, `get_event`, `list_enums`, `get_enum` and `list_packages`.
- `check_code`: the DefeatScript checker's diagnostics with line, column, error code and did-you-mean suggestions, without running anything.
- `run_code`: runs core code with no Discord, no unsafe or admin functions, no network (unless `--allow-network`), 50,000 steps and a time limit; `$log` output is captured.
- `search_docs` and `read_docs` read docs.defeat.vn through `llms.txt` and its Markdown pages, cached in memory for an hour.
- A `write_defeatscript` prompt.
