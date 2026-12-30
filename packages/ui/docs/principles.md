# Principles

## Sources

- **T3 Code**, for layout, density and flow, read at pingdotgg/t3code `1152e9171a9ce6ede20e0cc1f16ed0dbe103da9b`
  (27 October 2026), `apps/web/src`, and its published app screenshot on https://t3.codes. MIT-licensed. Patterns
  are borrowed and reimplemented; no code is copied.
- **The Lleverage design system**, for the look, as of its December 2026 rebrand (its `design-system/` folder and
  `globals.css`, in a private repository). Kantel takes its values and rules, not its icon set or brand artwork.

## Look

- **White, or Midnight `#141e28`.** The page, its sidebar, cards and menus share one ground and are told apart by lines;
  only wells (code, a chart's ground) are a step off it. The neutrals are cool blue-greys. Light and dark have the same
  roles ([theming.md](theming.md)).
- **Square.** Every corner is square, dots, bars and switches included. Only people are round: an avatar. A radio button
  and a spinner are round too, because their shape says what they are. The radius steps are still tokens, so corners
  can change in `tokens.css` alone.
- **Lines, not shadows.** A 1px hairline between things, and a firmer 1px line round a control and round what floats (a
  menu, a dialog). Nothing casts a shadow. A card (`Panel`, `kt-card-marks`) has a small cross on each corner; a table, a
  notice and a card inside a card don't.
- **One accent**, the brand's orange `#ec7523`, kept to the one main action on a surface, the current tab on a phone
  and the odd tag. Focus, switches, checkboxes and sliders are in the text's colour. A host app can rebrand through
  `--kt-accent`, `--kt-accent-hover`, `--kt-accent-text` and `--kt-accent-fg`.
- **One control size, 32px**, for buttons, fields, selects and segments. 24px is only for an action set into a line of
  text or a row, and 36px is the least under a coarse pointer.
- **Selection never changes text's weight or size**, so nothing moves: a fill, a line or the text's colour says it.
- **Status has a colour and a shape**: a square for working and done, a diamond for waiting on a person, a triangle for
  failed, a hollow square for nothing happening, with the words beside it. Only working pulses.
- **Type:** Public Sans for the interface, Fragment Mono for code, IDs and labels. 20px page titles, 16px section
  headings, 14px body, 13px secondary, 12px metadata, and 11px for `label-caps` alone.

What Kantel leaves out of the Lleverage design system: its hairline-coloured control edges (1.3:1; Kantel's reach 3:1),
the lines that run past a button's corners on hover and the give when pressed (noise in rows of buttons), its text size
and density settings, its ink-coloured info status (it reads as plain text in a list) and its private icon set (Kantel
draws lucide's with square ends and a 1.25px line).

## Copy

- Plain sentence case everywhere: "Open in vault", "Needs approval", "Worked for 3m 43s".
- Small mono capitals (`label-caps`) only for a table's column headings and the label over a menu, a list or a group.
  The words are written in sentence case; the utility draws them. Never for a value, an ID or a page's or section's
  heading.
- No middle-dot meta strings ("main · 2h · 3 files"). Put separate facts in separate elements, or a sentence.
- No arrows on buttons. Say where it goes in words. The composer's icon-only send button is the one arrow glyph.
- Say what happens, from the person's side: "The agent carries on when you're done", not "Awaiting resolution".

## Cost

Every element earns its place. A component that costs render time, bytes, a timer or an animation says in its docs
what it does for the person. Rules that follow:

- Nothing animates unless something is happening (a working dot, a spinner, a streaming caret).
- Times share one clock (`useNow`), not an interval per row.
- Lists memoise rows on their item, so streaming re-renders only what changed.
- Detail is rendered on demand (a tool's arguments and output), not hidden with CSS.

## Flow borrowed from T3 Code

The session components named here live in `src/session/`.

| Pattern | T3 Code source | Kantel component |
| --- | --- | --- |
| Session cards with project, title and meta lines; slim rows for settled ones; status as icon and words, top right | `apps/web/src/components/sidebar/SidebarThreadRow.tsx:1114-1118,1292-1321,1454-1524` | `SessionListItem`, `ListRow` |
| Status priority: approval, then input, then working, then failed or done | `apps/web/src/components/Sidebar.logic.ts:871-898` | `sessionStatus()` |
| Hover or focus swaps the time for row actions | `apps/web/src/components/sidebar/SidebarThreadRow.tsx:1393-1450` | `ListRow` `actions` |
| Right-aligned user bubble, at most 80% wide; assistant text unboxed on the canvas | `apps/web/src/components/chat/TimelineUserMessageRow.tsx:432-459`; `TimelineAssistantRows.tsx:26-72` | `Transcript` rows |
| Tool calls as quiet 24px work-log rows with a meaningful icon, expanding to selectable detail | `apps/web/src/components/chat/WorkLog.tsx:53-90,134-164` | `ToolCallChip` |
| Consecutive tool calls grouped, collapsing to "Worked for …" | `apps/web/src/components/chat/MessagesTimeline.logic.ts:1758-1889` | `ToolCallGroup` |
| Follow new output only while at the bottom; a "Scroll to end" button otherwise | `apps/web/src/components/chat/useTimelineFollow.ts:162-196`; `TimelineOverlays.tsx:25-55` | `Transcript` |
| Composer: one surface, 46rem column, 16px type under a coarse pointer, a stateful primary action (send, steer, stop) | `apps/web/src/components/chat/ComposerSurface.tsx:5-32`; `ComposerPrimaryActions.tsx:133-160,262-350` | `Composer` |
| Enter sends, Shift+Enter is a new line, software-keyboard Enter does not send | `apps/web/src/composer-logic.ts:49-93` | `Composer` |
| Approvals and questions attach above the composer, not as a modal; Decline and Approve | `apps/web/src/components/chat/ComposerPendingApprovalActions.tsx:25-105`; `ChatComposer.tsx:3405-3455` | `Composer` `banner`, `QuestionCard` |
| Diff stats in monospace, emerald and red | `apps/web/src/components/chat/DiffStatLabel.tsx:33-48` | `DiffStat` |
