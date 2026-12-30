# Agent instructions

## Frontend: use @kantel/ui

Every Kantel frontend (apps/console and any other app or page) is built from `@kantel/ui` in `packages/ui` and
its tokens.

- Use its components. Start from [packages/ui/README.md](packages/ui/README.md), which lists what each is for and
  when not to use it; the details are in [packages/ui/docs/components.md](packages/ui/docs/components.md).
- If you need a component that isn't there, add it to `packages/ui` with stories for its states (loading, empty,
  streaming, error, long content, mobile) and a docs entry, then use it from your app. Don't write one-off
  components in an app.
- Use the `--kt-*` tokens for every colour, size, radius and duration. `pnpm --filter @kantel/ui test` fails on a
  raw value in the library.
- Space follows [packages/ui/docs/spacing.md](packages/ui/docs/spacing.md): one 4px scale, `--kt-step-*` numbered as
  Tailwind's (`--kt-step-4` is `p-4`, 16px), and the rhythm tokens (`--kt-gap-within`, `--kt-gap-between`,
  `--kt-gap-turn`). Within a block 2, between blocks 6, between turns 8. New CSS uses the steps, not the old
  2px-numbered `--kt-space-*` names.
- The look follows the Lleverage design system: square corners (only people are round), 1px lines and no shadows, and
  one control size, 32px. Selecting something never changes its text's weight or size.
- Copy is plain sentence case, with no middle-dot meta strings and no arrows on buttons. The one use of capitals is the
  `label-caps` utility (small mono capitals) on a table's column headings and a menu's, list's or group's label; write
  the words in sentence case and let the utility draw them. Never set `uppercase` or letter spacing by hand.
- Style with Tailwind v4 (below), not a new .css file.
- Check your component in the workbench (`pnpm --filter @kantel/ui dev`) at 1280px and 420px, and run
  `node packages/ui/loop/gates.ts` after `pnpm --filter @kantel/ui build:workbench` for the accessibility and
  keyboard gates. CI runs them on a pull request that changes `packages/ui` or `apps/console`, and on main.

## Styling: Tailwind v4

`@kantel/ui` is styled with Tailwind v4 utilities in `className`, moving over from one hand-written .css file per
component. The console (`apps/console`) is too: its shell, pages and browser viewer use the same utilities on its own
elements, and its `src/ui/styles.css` keeps only the page's root sizing.
The details and every utility name are in [packages/ui/docs/tailwind.md](packages/ui/docs/tailwind.md).

- Scanned sources: `packages/ui/src` and `apps/console/src`, both listed in `packages/ui/src/tokens/tailwind.css`.
  A class in any other app isn't generated: a new host adds its `src/` there.

- Tokens live in `@theme` in `packages/ui/src/tokens/tailwind.css`, mapped from the `--kt-*` tokens with
  `var(--kt-*)` references (`@theme inline`), so a theme switch restyles utilities at runtime. A new token goes in
  `tokens.css` first, then gets mapped; never copy a value into `@theme`.
- No ad hoc values: no arbitrary pixel, rem, colour or duration values (`p-[13px]`, `bg-[#fff]`); the token lint
  fails on them. Spacing is Tailwind's 4px step (`--spacing: 0.25rem`): `p-2` is 8px. For a token with no utility,
  use `w-(--kt-card-width)`.
- Plain CSS only where utilities are worse (keyframes, complex selectors such as rendered Markdown or state on
  another element, syntax-highlighting colours, print), with a comment saying why.
- Animations on live rows in `@kantel/ui` (transcript rows, the working row, status dots, the streaming caret)
  stay opacity and transform only.
- Tailwind's preflight is on (in the `base` layer): elements start with no margins, unmarked lists, unstyled
  buttons and `display: block` images and svg, so a component sets what it wants beyond that in utilities. The
  component .css files that remain are unlayered and beat utilities: don't style one element with both.
