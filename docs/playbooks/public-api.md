# Public API

> Read this when: adding or changing an export, a schema field, a plugin contract or an entrypoint.
> Parent: [architecture.md](../architecture.md)

- **Do** export from the entrypoint files listed in [architecture.md](../architecture.md#entrypoints).
  `src/internal/` is never exported.
- **Do** list a new entrypoint in `package.json` `exports`, `tsup.config.ts`, the `paths` of the tsconfig
  files and the playground's Vite aliases. Check: `test/entrypoints.test.ts`.
- **Do** give a new schema field a default or make it optional. Saved dashboards have to keep loading
  with `schemaVersion: 1`.
- **Do** make a new plugin or adapter member optional. Existing plugins have to compile.
- **Do** add an engine capability that addons need to `CoreEngineAPI`. Addons do not read the internal
  store.
- **Do** throw an `Error` with a specific `name` for invalid input (`PanelNotFoundError`,
  `VariableValidationError`). Applications branch on it.
- **Do** update the matching section of `README.md`, and
  [consumer-guide.md](../consumer-guide.md) when a rule for applications changes.
