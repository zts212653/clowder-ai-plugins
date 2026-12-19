# Memory plugin

The official Clowder AI memory plugin. It owns memory business rules, storage and background processing; the Host owns identity, authorization, canonical sources and the physical storage roots.

The memory v1 wire contract lives in its own package, `@clowder-ai/plugin-memory-contract`, holding only DTOs, validation and explanation. It versions independently of the F202 `plugin-contract` and the plugin SDK.

[Chinese guide](README.md)

## Runtime requirements

The Host loads the memory plugin with Node.js 24 or 25, corresponding to native module ABIs 137 and 141. The same release archive includes SQLite and vec0 for Windows x64, glibc Linux x64 and arm64, and macOS x64 and arm64. Each architecture has its own vector extension, so installation requires no native compilation.

## What this plugin owns

- **Thread KV**: keeps the legacy Redis hash record shape, the 50-key ceiling, oldest-entry eviction only for a new key, and persistent (TTL=0) semantics.
- **Memory business**: retrieval, fusion, degradation, filtering and paging, plus write rules and receipts for matter, person, profile and taste.
- **Background processing**: indexing, rebuilds, the embedding lifecycle and memory task cursors.

The plugin declares its workbench, six commands and chat cards in `console/pdl.yaml`. The package also builds HTTP and MCP adapters from `integration/`. The Host verifies identity, source access and general approvals. The plugin opens private SQLite in its own data directory.

This candidate needs a paired Host review. The Host must support plugin-declared navigation and commands and verify the adapters. Installing only the archive cannot complete the transition. Keep the current version until catalog activation.

## Protocol

`memory.describe` takes no business parameters and returns `{protocolMajor: 1, operations: string[], storageFormat: 1}`. The Host calls it after loading actions and before declaring the instance healthy, as one admission check; it runs again on every install, package replacement, restart and manual enable.

`memory.dispatch` takes `{operation, input}`. The plugin parses the operation discriminator and its JSON into typed DTOs once at the boundary, so every branch below works with validated input.

The first real consumers are `kv.put`, `kv.get`, `kv.list` and `kv.delete`.

## Upgrading thread KV

The plugin writes thread KV to SQLite in its installation directory. It checks the current caller against the canonical thread creator supplied by the Host. Only the deployment Owner can use the `default` thread.

Stage the read-only `legacy-thread-kv.json` attachment in the installation directory before enabling an upgrade with existing Redis data. Use `{version:1,threads:[[threadRef,[[key,rawJson], ...]], ...]}`. The import and receipt commit together and preserve the original timestamps.

## Development

```bash
pnpm --filter @clowder-ai/plugin-memory-contract build
pnpm --filter @clowder-ai/memory-plugin build
pnpm --filter @clowder-ai/memory-plugin test
```

The console declarations are in `console/pdl.yaml` with text in `console/i18n/`. The Host reads the package console files, not the manifest the plugin's own runtime validates.
