# 0001. A refresh queries the datasource unless a TTL allows the cache

- Status: Accepted
- Date: 2026-12-26

## Context

A cached panel result without `cacheTtlMs` never expired, and `refreshAll()` read the cache first. Auto
refresh therefore showed the first result until a variable or the time range changed.

## Decision

`refreshAll()` drops cached results that have no TTL before it queries. Results with a TTL are reused
until they expire. `refreshPanel()` always queries.

## Alternatives considered

- `refreshAll()` ignores every cached result. `cacheTtlMs` would then have no effect on auto refresh,
  which is its main use.
- A default TTL. Any value is wrong for some datasource, and the behaviour would be harder to predict.

## Consequences

- Auto refresh works without cache configuration, and each tick costs one query per request.
- Applications with expensive queries set `cacheTtlMs`.
- A result without a TTL is reused only between refreshes.
