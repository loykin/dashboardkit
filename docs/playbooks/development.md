# Development

> Read this when: setting up, running the playground, upgrading dependencies, or working on any change.
> Parent: [architecture.md](../architecture.md)

## Commands

```bash
pnpm install
pnpm dev           # library watch build + playground dev server
pnpm type-check    # library, tests and playground
pnpm lint
pnpm build         # type-check + lint + tsup + styles
pnpm test          # type-check + build + node:test
```

The playground resolves the library from `src/`. The tests import the package by name and run against
`dist/`, so build before running a test file on its own.

## Working rules

- **Do** fix a bug where its cause lives. When state is kept twice or a flag guards a window of time,
  replace that structure instead of adding a condition on top of it.
- **Do** look for the other symptoms of the same cause before calling a fix done.
- **Don't** import React outside `src/hooks/`, `src/panels/DashboardGrid.tsx` and `src/react.ts`. The root
  entrypoint has to work without the optional peer dependencies.
- **Do** write comments only where the reason is not obvious from the code.

## Dependencies

- `tsc` is TypeScript 7, installed as `typescript-native`. The name `typescript` is an alias of
  `@typescript/typescript6`, because `typescript-eslint` and the declaration build in `tsup` load the
  compiler API from it. **Don't** point `typescript` at version 7 until both support it.
- `@types/node` follows the Node version in `.github/workflows/`.
- `react-grid-layout` is a peer with the range `^2.2.3 || ^3.0.0`. `src/styles.css` carries a copy of its
  stylesheet with `--dk-*` variables. **Do** compare the two when upgrading it.
- **Do** run `pnpm peers check` and `pnpm audit` after an upgrade.
- The published version comes from the git tag (`.github/workflows/release.yml`). `package.json` stays
  at `0.0.0-dev`.
