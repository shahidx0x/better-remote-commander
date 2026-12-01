# Fixed native BRC tools

Production uses one fixed native catalog: 36 agent tools plus 3 relay tools when the plugin registry is enabled (39 total). Read-only connections and unsupported Android capabilities expose a smaller subset. Installed plugins are accessed through the existing plugin list/call tools rather than adding arbitrary native tool names.

Use read_file for a single known file and read_multiple_files for known files in parallel. Use edit_block for exact replacements in one file, edit_files for 1-16 independent files, and workspace_batch for creating or rewriting up to 64 files. Use start_search for literal/regex and filename searches, and ast_search/ast_rewrite for syntax-aware matches and replacements using installed ast-grep.

File read/write limits are configurable using get_config and set_config_value. The permitted keys are fileReadLineLimit and fileWriteLineLimit; values are integers from 1 to 20000. New installations default to 1000 lines each. Existing saved preferences remain unchanged. Separate byte/character bounds protect transport size. Read-only clients cannot change settings.

Use run_command for ordinary commands, start_process for interactive terminal sessions and run_parallel for independent work. Jobs are live, not durable workflows. Avoid overlapping writes to a file. Interrupted direct writes may be incomplete, and a multi-file write error may leave earlier changes applied. Inspect effects before retrying.

Code Mode, sandbox, project harness and worker coordination are no longer part of the production catalog. Core harness implementations and the QuickJS dependency have been removed. Existing local configuration, pairing credentials and plugins are preserved.

The shared native-tools.ts and native-descriptions.ts files define the catalog, descriptions and icons. The catalog generator verifies the expected 36 agent tools. Build the agent and relay, deploy the relay, restart the local agent and refresh the MCP client after updating.

## Tool descriptions and examples

The shared `native-descriptions.ts` is the single source for the detailed model-facing descriptions, parameter help and JSON examples for all 39 tools. The structure and common-tool guidance were adapted from the installed Desktop Commander v0.3.4 MIT-licensed catalog. BRC-specific limits, grouped edits, direct writes, AST-grep and job behavior are documented as implemented, not copied from incompatible upstream features. Keep tool names and validation unchanged when updating documentation. Regenerate the bundled catalog after editing these definitions. Examples use illustrative paths and IDs, not real resources.
