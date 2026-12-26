# Decisions

One file per decision that constrains later work, numbered in order and never renumbered. An accepted
decision is not rewritten: to change it, write a new one and mark the old one `Superseded by NNNN`.

| # | Decision | Status |
|---|---|---|
| [0001](0001-refresh-queries-unless-ttl.md) | A refresh queries the datasource unless a TTL allows the cache | Accepted |

## Template

```markdown
# NNNN. <Decision as a short sentence>

- Status: Proposed | Accepted | Superseded by NNNN
- Date: YYYY-MM-DD

## Context
What made a decision necessary.

## Decision
What we do, stated so it can be checked.

## Alternatives considered
What else was on the table and why it lost.

## Consequences
What gets easier, what gets harder, what is now forbidden.
```
