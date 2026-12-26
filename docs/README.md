# DashboardKit documentation

Each kind of document has one home. Put new text in the file whose question it answers.

| Where | Reader | Answers | Changes when |
|---|---|---|---|
| [`README.md`](../README.md) | Users of the package | What does each API do and accept? | A user-visible behaviour or option changes |
| [`consumer-guide.md`](consumer-guide.md) | Applications using the package, and their AI assistants | Which rules must an application follow? | A rule for host applications changes |
| [`architecture.md`](architecture.md) | Contributors | Where does a change belong? Which module owns what? | The structure or an owner changes |
| [`playbooks/`](playbooks/) | Contributors | Which rules must my change follow, and which check enforces them? | A rule is added, changed or removed |
| [`decisions/`](decisions/) | Contributors | What was decided, why, and what was given up? | Never edited after acceptance; superseded by a new record |
| [`llm-agent-integration.md`](llm-agent-integration.md) | Contributors | What is proposed for LLM-generated dashboards? | The proposal changes; deleted once implemented |

`consumer-guide.md` ships in the npm package. Contributor docs do not.

## Rules

1. **One home per fact.** If two documents would state the same thing, keep it in one and link to it.
2. **Every guide and playbook starts with `> Read this when:`** so a reader can decide whether to open
   it. Playbooks also name their parent with `> Parent:`.
3. **Playbooks are rules:** "do / don't, because", with the code location that carries the rule and the
   test that checks it.
4. **Decisions are records.** Do not edit an accepted one; supersede it.
5. **Docs describe the current code.** When code and docs disagree, find the intended behaviour and fix
   the code. Do not document the defect.
6. **English for new documents.**
7. **Same change.** A change that alters documented behaviour updates the document with it.
