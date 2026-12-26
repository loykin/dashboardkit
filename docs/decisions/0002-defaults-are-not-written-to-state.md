# 0002. Config defaults are not written to the state store

- Status: Accepted
- Date: 2026-12-26

## Context

`load()` copied the default variable values, time range and refresh interval into the state store. A URL
then contained values nobody had selected, a changed default had no effect on it, and the defaults of one
dashboard were taken over by the next one.

## Decision

The state store holds selections. The engine reads "stored value, else config default" through
`readState()` each time. It writes to the store only when resolution selects a value that differs from the
current one, such as the first option.

## Alternatives considered

- Never write, and derive the first option as well. A shared link would show another selection when the
  options change.
- An option to turn the writing off. Both ways would have to be supported in every reader of the state.

## Consequences

- Applications read current values from the engine or the hooks. `stateStore.getSnapshot()` lacks what
  has not been selected.
- Removing a key from the store, for example with the Back button, brings back the default.
- A new default applies at once to everyone who has not selected a value.
