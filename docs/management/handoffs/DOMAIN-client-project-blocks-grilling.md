# Handoff: Grilling Session on Client → Project → Block Structure

> **Outcome (2026-12-05):** decided in [ADR 0001](../../architecture/adr/0001-project-blocks.md). Stories 13.31–13.34.

**From:** Claude (session of 2026-12-04, with Rami)
**For:** a grilling session (`/mattpocock-skills:grilling`) here or in a new window
**Goal:** reach a shared design for how Promem models clients, projects and blocks (towers) before any story or code. The output is a set of settled decisions, then a story or an ADR.

> Use fictitious names in everything written from this session (stories, ADRs, tests). Real client and project names must not enter git (see the 2026-12-02 history rewrite).

## How to start

In a new Claude Code window at the repo root:

```
/mattpocock-skills:grilling Read docs/management/handoffs/DOMAIN-client-project-blocks-grilling.md and grill me on the client / project / block structure. Facts are yours to look up in the code; decisions are mine.
```

## The problem, in Rami's words (2026-12-04, paraphrased; names replaced)

- Today: an **organization** (e.g. souBIM) has **projects**.
- An organization actually works for several **clients** (e.g. "Cliente Alfa", "Cliente Beta", "Cliente Gama").
- Clients differ:
  - **Cliente Alfa** has one development, "Empreendimento Aurora", with **five towers (blocks A–E)**. souBIM works only on **D and E**.
    - Each tower follows **its own schedule**: the stages collided, which is why each block was modelled as **a separate project** in Promem ("Bloco D/E").
    - Meetings talk about several towers. In one meeting about block D, a decision about block A came up.
    - The team wants to link that decision to the other project/block **without losing that it was made in meeting X**.
  - **Cliente Gama** has **three projects with no towers**.
- "Separar cada bloco como um projeto no sistema … a gente entende que isso não é o melhor."
- Rami wants to discuss the best alternative for "cliente, projetos, blocos, e não todos com o mesmo padrão".

## Current model (verified in code, 2026-12-04)

`decision-log-backend/app/database/models.py`:

- **Organization**: the tenant. Users are members via `organization_members`.
- **Project** (`projects`): owned by one organization (`owner_organization_id`). It has no client field and no parent.
- **Project sharing** (`project_organizations`): a project can be shared with other organizations (e.g. the client's own organization as an external party). Access rules are in `app/services/access.py`.
- **Stages** (`project_stages`): belong to one project. They are the schedule that the timeline and "Marcos" use. **This is the constraint behind one project per tower.**
- **Source / meeting** (`sources`): belongs to exactly one project (`project_id NOT NULL`). Its `visibility` is `internal | shared` (12.4).
- **Item** (`project_items`): decision / action / topic / idea / information.
  - Belongs to one project and usually to one source.
  - Has `is_milestone` and disciplines.
  - There is a legacy `decision_relationships` table (item ↔ item).
- **Participants** (`project_participants`): per project. The extraction uses them for discipline inference.
- **Fathom routing:** `project_fathom_rules` and the connection's `auto_import_project_id` decide which project a recorded meeting goes to.
- **Public milestone link** (`shared_links`): per project.

So **project** is the unit for:
- schedule (stages);
- sharing;
- participants;
- meeting routing;
- the public link;
- every list and filter in the UI.

## Options to grill (not decided)

| | Shape | For | Against |
|---|---|---|---|
| A | Keep one project per tower; add an item → other-project link that keeps its source | Smallest change | The development's history stays split. Shared meetings must be filed under one tower. |
| B | Project = the development. Add **optional blocks** inside a project, each with its own stages; meetings and items get one or more blocks | One history per development; projects without towers don't change; "decision about block A in a block D meeting" is just a tag | Stages, timeline, filters, sharing and the public link must become block-aware |
| C | B plus a **Client** level (organization → client → project → block) | Matches how the team talks; per-client views and reports | One more level everywhere (navigation, permissions?) |
| D | Free tags instead of blocks | Flexible | No per-block schedule, which is the original constraint |

**Claude's starting hypothesis (to be challenged):**
- Go with B now, and add C's "client" only as a grouping of projects: a name on the project plus a filter. It has no permissions of its own.
- Cross-project linking (A) is then needed only between real projects. Defer it.

## Questions the session should settle (a starting frontier, not exhaustive)

1. Is the unit of work the **development** (all towers) or the **tower**? What does the client's team expect to open?
2. Do blocks need **their own stages** (schedule)? Their own milestones? Their own public link?
3. Can a meeting or an item belong to **several blocks**? How is the block assigned: by the AI from the transcript, by the person importing, or by both?
4. Is **client** a real entity (contacts, its own organization for sharing, reports) or just a label to group projects?
5. Sharing: is a project shared with the client's organization **per project** or **per block**? Can an external party see only some blocks?
6. Fathom routing: route to a project and then pick blocks, or route straight to a block?
7. Migration: merge today's "Bloco D/E" project(s) into one development project with blocks, or start fresh?
8. Linking a decision to **another project** (not block): is it still needed after blocks exist? What should the other project see?
9. Which views must change first (Histórico filters, Marcos, timeline, Reuniões)?
10. What is phase 1 (smallest thing that unblocks the tower case) vs later?

## Related

- Story 13.24 (JEV second opinion, priority) and the "AI suggests milestones" idea: milestones may become per block.
- Story 12.4 (meeting visibility) and 12.13 (platform operator): access rules any change must keep.
- `docs/management/epics/03_EPICS_V3_Breakdown.md`: add the resulting epic/story there.
