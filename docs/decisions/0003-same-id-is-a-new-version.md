# 0003. Loading a config with the loaded id applies a new version

- Status: Accepted
- Date: 2026-12-26

## Context

`load()` reset all data and ran every query for any new config object. Applications that keep the document
themselves load it again after a save, an undo or an edit, and all panels went blank each time.

## Decision

A config with the `id` of the loaded dashboard is a new version of it. Panels and variables keep their
results and running queries unless their definition or inputs differ. `force: true` and the first `load()`
after `abortAll()` start from nothing.

## Alternatives considered

- A separate `replaceConfig()`. `load()` would stay a trap for the most common case, and
  `useLoadDashboard` would need to choose between the two.
- Keep results after `abortAll()` too. Opening a dashboard again would show data from the last visit.

## Consequences

- `load()` with an equal config is not a refresh. Use `refreshAll()` or `force`.
- Everything a panel result depends on has to be part of `inputs` in `buildPanelQueryContext()`.
- Cross-filter selections survive a new version.
