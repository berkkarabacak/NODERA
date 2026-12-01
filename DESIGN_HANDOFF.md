# Nodera design handoff

The [editable Figma file](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=4-62) contains 137 screens and states across 12 workflow sections, including a compact review journey. The [roadmap prototype](https://www.figma.com/proto/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=4-62&starting-point-node-id=4%3A62) opens on the release example. The screens use synthetic people, work items, dates, model IDs, and usage figures.

Extract the [backend handover ZIP](Nodera-Backend-Handover.zip) and open `README.md` for the first developer assignment. Its searchable offline gallery includes a full-resolution preview and Figma link for every frame. The kit also includes the screen-to-contract map, prototype action inventory, fields and errors, transport examples, source specifications, and release acceptance fixtures.

## Where implementation starts

Follow the milestone order in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md). For M0–M1, open the **First project and MCP** section in Figma. A workspace owner creates Mobile launch with the permanent key APP, creates APP-1 at the project root, and sees APP-2 under it after an authorized external planner creates the child and the browser reloads. Use the server response to populate both rows. [Open the first-project flow](https://www.figma.com/proto/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=7-1771&starting-point-node-id=7%3A1771)

| Milestone | Start in Figma | Behavior to preserve |
| --- | --- | --- |
| M0–M1 | [Projects](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=7-1771) | Empty workspace, create project, create root, expand children, and read the same records through the browser and MCP. |
| M2 | [Hierarchy](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=4-335) | Hierarchy, board, table, and search open the same item by key. Moving a branch preserves its assignment. Removing a grouping promotes its children in order. |
| M3 | [Roadmap](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=4-62) | Align both halves to the same visible rows. Distinguish parent targets, leaf dates, summary spans, milestones, unscheduled leaves, and blocking dependencies. |
| M4 | [Conflicting edit](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=8-3149) | On a version conflict, retain the local draft and display the current saved value. Apply the same server permissions and validators through each interface. |
| M5 | [Team & agents](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=6-1253) and [review](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=5-1110) | Work breakdown, agent reporting lines, and accountability are independent. Submission records evidence. An authorized independent reviewer accepts it or returns it with a reason. |
| M6 | [Run detail](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=6-1579) and [budget controls](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=6-1738) | Show the model, attempt, cost source, settled spend, and outstanding reservations. Restrict exact project-wide spend and administrative actions by role. |
| M7 | [Development](https://www.figma.com/design/8d3SLoCb1OeOLhFclhzEiW/Nodera?node-id=5-824) | Preserve provider terminology and provenance. The example shows a merged GitLab request while its work item awaits human review. Record consent before importing private repository metadata. |

## Walk the reference review

1. On the roadmap, expand **Sign-in**. APP-3 is done and contributes three points. APP-4 is in review and contributes one. Sign-in shows 75% by effort, with a March 1–5 target and a March 1–6 schedule.
2. Open **Sign-in guide** and choose **Review submission**. The reviewer can inspect two acceptance checks and the linked merge request. **Request changes** captures a reason and returns the item to In progress.
3. Choose **Accept submission**, then **Back to roadmap**. APP-4 is Done. Sign-in reaches 100% by effort. The project reaches 50% by item count because one of its six leaves has no estimate. The one-day target drift is still visible.

## Interaction and access

The prototype presents example states. Its 19 starting points include planning, onboarding, private inbox, archive and restore, workflow validation, unknown provider charges, compact review, and access recovery. An example can restart when navigation returns to another flow. Production views read role, actor, available transitions, and current versions from the server.

Use text alongside color for status, progress method, blocking reasons, and budget states. Give hierarchy rows keyboard expand/collapse controls, offer a keyboard action for board transitions, and keep roadmap date edits available through labeled inputs. Source requirements, permissions, numerical limits, and release acceptance scenarios live in [PRODUCT_SPEC.md](PRODUCT_SPEC.md).
