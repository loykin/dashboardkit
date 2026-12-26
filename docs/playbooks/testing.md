# Testing

> Read this when: adding tests, or before calling a change done.
> Parent: [architecture.md](../architecture.md)

## Before calling a change done

```bash
pnpm test
pnpm --filter playground build
```

For a change to the grid, hooks or styles, also open the playground and check **Full Dashboard**,
**Operations Viewer** and **Grid Basics**: panels leave the loading state, drag and resize update the
layout, and the console has no errors. `test/react.test.ts` covers the hooks and which panels
`DashboardGrid` renders, but jsdom has no layout, so it cannot check positions, drag or resize.

## Writing tests

- **Do** add a test that fails without the fix. Run it against the old code once.
- **Do** import from `@loykin/dashboardkit`, as an application does. Tests run against `dist/`.
- **Do** control the order of async work with a promise the test resolves (`deferred()` in
  `test/runtime-regressions.test.ts`). Timer races make tests flaky.
- **Do** cover the overlap when changing async code: a second change while the first is pending, `load()`
  while variables resolve, and a config edit while a panel loads.
- **Do** assert what the datasource received as well as the final state. A stale query can still end in a
  correct-looking panel.
- **Do** import `./dom.ts` first in a test that renders React. It installs the browser globals that
  React reads when it loads. `setVisible()` moves a panel into or out of the viewport.
- **Do** use `t.mock.timers` for intervals.
