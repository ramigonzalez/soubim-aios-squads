# ADR 0001 — Blocks Inside a Project (Empreendimento com blocos)

**Status:** Accepted (2026-12-05, Rami, grilling session)
**Stories:** 13.31 (model, migration, project form), 13.32 (ingestion, review, audit), 13.33 (views, public link), 13.34 (idea: standards)
**Release:** the current app is tagged `v0.0.1` before 13.31; blocks ship as `v1.0.0` (major change)

> All names here are fictitious.

## Context

Atelier Norte (the organization) works for several clients. The clients don't all look the same:

- **Construtora Horizonte** has one development, **Residencial Mirante**, with five blocks (A–E).
  - A block is a private tower plus the podium (embasamento) of its area, so each block works almost like a separate building.
  - Blocks D and E move together, on one schedule (today: executivo).
  - Block A started later and is in anteprojeto. Block C will start after it.
- **Construtora Litoral** has three projects with no blocks.

Today the **project** is the unit for:

- the schedule (`project_stages`: date ranges, one list per project);
- sharing;
- participants;
- Fathom routing;
- the public milestone link;
- every list.

Items have no stage of their own: the UI places them by date (`stageForDate`, `lib/stages.ts`). So one schedule per tower meant one project per tower. That split the development's history. A decision about block A that comes up in a block D/E meeting had nowhere to go.

## Decision

**The project is the development (empreendimento). A project can have blocks. Projects without blocks don't change.**

1. **Block**
   - A block is a named part of **one** project and the unit of schedule: "D/E" is one block.
   - It has a name, an order, and its own stages, which can be empty.
   - There are no blocks shared across projects.
2. **Stages**
   - In a project with blocks, stages belong to the blocks only. A project without blocks keeps its project-level stages.
   - When the first block is created, the project's existing stages move to it.
   - The form can copy one block's stages to another.
   - There are no shared schedules.
3. **Who manages blocks**
   - Only `can_manage` (owner/admin of the owning organization) creates, renames or removes a block, after a confirmation. They can do it from the review panel.
   - A block can be removed only when no meeting, item or Fathom rule uses it. Nothing else is deleted in cascade (the block's own stages go with it).
4. **Meeting**
   - A meeting has **0..n blocks**. Zero means general (the whole development).
   - The person importing picks the blocks (upload, Fathom pick, unassigned meetings), or a Fathom rule gives them.
   - **The AI never chooses a block.** It doesn't have enough context.
5. **Item**
   - An item inherits its meeting's blocks. Zero blocks means general.
   - A reviewer can change an item's blocks, for example "this one is block A, not D/E".
   - **The item's blocks are what counts** for filters, milestones and, later, search and similar items. The meeting's blocks are only the starting value.
   - The item keeps its source meeting (`source_id`).
6. **Traceability**
   - Block changes are recorded in a generic `audit_events` table: who, when, entity, action, before, after.
   - Phase 1 writes block events only: block created / renamed / removed, meeting blocks changed, item blocks changed.
   - The inherited blocks also go into the item's `original` snapshot (12.6).
7. **Fathom rules**
   - A rule can name a block.
   - If several rules of the same project match **different** blocks, the meeting is **not** imported. It goes to "Reuniões sem projeto" with the reason `block_conflict`, and a person picks the blocks. There is no automatic union: it would push every item into every block.
   - Rules that match the same block are not a conflict. A rule without a block names only the project.
8. **Views**
   - A block selector in the project header ("Residencial Mirante › Bloco D/E") applies to every project page and is remembered per project.
   - Histórico and Reuniões accept "Todos os blocos".
   - Visão geral and Marcos need one block: schedules can't be merged into one strip. Each block behaves like a project of its own.
   - A block view shows that block's items plus the general ones, which carry a "Geral" badge.
   - Milestones are placed by date. After the last stage, they go to "Sem etapa", as today.
9. **Still per project**
   - sharing with other organizations: no per-block access;
   - participants;
   - the public link, which gets the same block selector.
10. **Migration**
    - A script with a dry run merges today's per-tower projects into one project with blocks.
    - It removes duplicate meetings: the same Fathom `recording_id`, or the same sha256 of the normalized `raw_content`. It keeps the oldest and unions the blocks.
    - Old public links are dropped (we are still in testing).

## Rejected

- **A: one project per tower + links between projects.** The history stays split, and a shared meeting must be filed under one tower.
- **D: free tags instead of blocks.** No per-block schedule, which is the original constraint.
- **C now: a Client level with permissions.** Not needed to solve towers. Client becomes a label later, and then the base for "standards" (13.34).
- **The AI picks blocks.** The transcript doesn't say enough. People pick, and the AI is untouched.
- **Union of blocks when several rules match.** Items would land in blocks they don't belong to.
- **Moving an item to another project.** Not needed. It may come back with "padrão da construtora" (13.34).

## Consequences

- New tables: `project_blocks`, `source_blocks`, `item_blocks`, `audit_events`.
- New columns: `project_stages.block_id`, `project_fathom_rules.block_id`.
- Every place that reads stages must take a block into account: Visão geral, Marcos, the public link, the switcher and the project list.
- The filter "block X" always means "items of X + general items". It must be one helper (frontend) and one query helper (backend), not repeated per page.
- `projects.actual_stage_id` (legacy "current stage") is ignored for projects with blocks. The current stage comes from the dates.

## Later (not in v1.0.0)

- Client as a label on projects, with a filter.
- Standards: promote an item to a standard of the organization, the client or the project (13.34).
- Pin an item to a stage by hand. Today the date decides.
- Semantic search and similar items scoped by the item's blocks.
- Audit of other events (general audit log).
- A stored content hash for deduplicating uploads at import time.
