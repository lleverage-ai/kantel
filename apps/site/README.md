# kantel.dev

Kantel's public site: the marketing page, the install script and the docs, built by Astro into one static site and
served from Cloudflare Workers static assets.

| Path | What |
| --- | --- |
| `/` | The marketing page, `src/pages/index.astro` |
| `/install.sh` | The self-hosted installer, `public/install.sh`, served as is |
| `/cli.sh`, `/install-cli.sh` | The CLI's installer, `apps/cli/install-cli.sh`, copied in at build time (see below) |
| `/releases/latest.txt`, `/releases/v<version>/SHA256SUMS` | The latest release's version and every release's checksums, which `cli.sh` and `kantel update` read (see below) |
| `/host.sh` | The host installer the join command runs, `apps/host/install.sh`, copied in at build time (see below) |
| `/privacy/`, `/terms/` | The privacy policy and terms of service, Markdown in `src/pages` with `src/layouts/Legal.astro` |
| `/docs/` | The usage docs in `docs/site`, copied in at build time (see below) |

## Building it

The site isn't part of the pnpm workspace: it has its own lockfile, so Astro's and Wrangler's dependencies don't
change the workspace's.

```sh
pnpm --dir apps/site install --ignore-workspace
pnpm --dir apps/site dev      # http://localhost:4321
pnpm --dir apps/site build    # dist/, then checks every internal link
pnpm --dir apps/site preview  # wrangler dev, serving dist/ as Cloudflare would
```

CI runs the build on every pull request, with `sh -n` on the installer.

## The docs

`scripts/sync-docs.mjs` copies `docs/site/src/content/docs` into `src/content/docs/docs/` before every dev and build,
so the pages are served under `/docs/` and edits to `docs/site` flow through with nothing to copy by hand. The copy is
git-ignored. Both sites take their sidebar from `docs/site/sidebar.mjs`, with `/docs/` in front of every link here.
Only usage docs are copied: design and planning docs elsewhere in `docs/` aren't.

`scripts/check-links.mjs` runs after the build and fails it when an internal link, on the marketing page or in the
docs, doesn't resolve to a built page or asset.

`scripts/llms-txt.mjs` runs last and writes the docs for language models: `/docs/llms.txt`, an index of every page
in sidebar order, `/docs/<page>.md` for each page as plain Markdown, and `/docs/llms-full.txt` with every page in one
file. See [docs/site/README.md](../../docs/site/README.md#for-agents-llmstxt).

## The installer

`public/install.sh` is POSIX sh, so `curl -fsSL https://kantel.dev/install.sh | sh` works from bash, zsh and fish. It
checks for Docker with Compose, downloads the source from GitHub (its `DEFAULT_REPO`, which matches `GITHUB_URL` in
`src/site.mjs`; `main` unless `--ref`),
and then either hands over to the installer at the source's root, when there is one, or starts the self-hosted Compose
stack in `deploy/compose` itself. The comment at its top and `--help` say the rest.

It downloads from `lleverage-ai/kantel` unless `--repo` names another repository, such as a fork (a private one
downloads through `gh`):

```sh
curl -fsSL https://kantel.dev/install.sh | sh -s -- --repo your-name/kantel
```

## The CLI's installer

`curl -fsSL https://kantel.dev/cli.sh | sh` installs `kantel`, the CLI, for the person running it (no sudo; one binary
for Linux or macOS, in `~/.local/bin`). `scripts/sync-installers.mjs` copies `apps/cli/install-cli.sh` into `public/` as `cli.sh` and
`install-cli.sh` before every dev and build, so the site serves the repository's one copy, never a release's: edit it
there. The copies are git-ignored, `_headers` serves them as text, and `scripts/check-links.mjs` fails the build if
`dist/` doesn't hold the same file.

The copy is unstamped (`tools/release/pack.sh` stamps a release's version into the release's own copy), so it
downloads the latest GitHub Release's `kantel-<os>-<arch>` and checks it against the checksums below. `sh -s -- --admin`
adds `kantel-admin`, for self-hosting; the comment at the script's top lists the rest. The deploy runs when `apps/cli/install-cli.sh` changes, as for the site's own files.

## The releases' checksums

`tools/release/site-checksums.ts` writes `public/releases/` before every dev and build. In site-deploy.yml, which sets
`KANTEL_RELEASE_CHECKSUMS=1`, it verifies the attestation of every GitHub Release with `gh` and writes what each one
attests; if one doesn't verify, or GitHub or Sigstore can't be asked, the build fails and nothing is deployed, so
kantel.dev keeps what it has. Any other build publishes none and says so: a site deployed from one would leave `cli.sh`
and `kantel update` installing nothing. Every CLI since they were added reads these addresses, and follows no redirect
from them, so they must stay served.

## The host installer

The join command Kantel prints, `curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- …`, runs `apps/host/install.sh`,
which the same script copies into `public/` as `host.sh`. It is served here, rather than from a release, so that whoever
could replace a release's files can't replace what checks them: it is always the repository's copy, never a release's.
Each version of the control plane on main prints this address, so it must stay served.

## The console mocks

The page shows the console as static mocks in `src/components/mocks`, not screenshots: plain HTML painted in the
console's default theme with `@kantel/ui`'s tokens (`packages/ui/src/tokens/tokens.css`, imported by `site.css`) and
`src/styles/mocks.css`. Their copy, icons and layout follow the `@kantel/ui` component each one's comment names, so
when that component changes, change the mock with it. Each mock is one image to assistive tech, described by its
`label`.

## The hero's pixel field

`src/scripts/pixel-field.js` draws the hero's backdrop on a canvas that fills the first screen: Lleverage's upright
pixel, in a slow field of drifting clouds, small bursts of work and the occasional orange cell, all at 30°. The
headline and install command sit on top of it, so the field thins out and dims around the text (`PixelField`'s
`quiet` prop names the element to keep clear) and no burst of work lands there. The hero's height is CSS only
(`--hero-height` in `site.css`), so nothing shifts when the canvas starts drawing. It draws at most 30 frames a
second at a device pixel ratio of at most 2, stops when it's off-screen or the tab is hidden, and draws one still
frame under `prefers-reduced-motion`. The comment at its top says how it's tuned.

## Deploying

`wrangler.jsonc` serves `dist/` as static assets on the `kantel.dev` custom domain, with `_headers` for caching and the
installer's content type.

`.github/workflows/site-deploy.yml` builds and deploys it on every push to main that changes `apps/site`, `docs/site`
or the design tokens. It isn't part of main.yml, which skips pushes that only change Markdown. It deploys once the
repository has the `KANTEL_SITE_CLOUDFLARE_API_TOKEN` secret (the comment at its top lists the token's permissions);
without it, it builds and runs `wrangler deploy --dry-run` only. `gh workflow run site-deploy.yml --ref main`
redeploys main by hand.

By hand, from a clean checkout of main: `KANTEL_RELEASE_CHECKSUMS=1 pnpm --dir apps/site build` with `gh` signed in, then
`wrangler deploy` from `apps/site` with an account that holds the `kantel.dev` zone. `pnpm --dir apps/site deploy:dry-run` checks the config without deploying.
