# Kantel's browser image, copied from tvdavies/brwsr@0d22bf8 container/Dockerfile
# (packages/browser/CONTRACT.md). One Chromium and its agent per browser, run
# by the Cloudflare KantelBrowser Durable Object or the self-hosted browser
# host. Left out of brwsr's image: CAPTCHA solving, ad blocking, proxies and
# tunnels, and server-side credential fills. Two engines:
#   headless-shell  Chrome for Testing's chrome-headless-shell: faster to launch
#                   and lighter, but no extensions and easier to fingerprint.
#                   Picked by /start's `engine: "headless-shell"`, which
#                   packages/browser's coordinator sends (BROWSER_ENGINE), so
#                   it's the one Kantel's browsers run while Debian lags
#                   (LLE-17270).
#   chromium        Debian Chromium in new headless mode: full browser, extensions,
#                   closest to a real Chrome. agent/server.mjs's default when
#                   /start names no engine.
# Plus a small Node agent that proxies CDP, streams the live view, and saves
# and restores the profile. Session recording only captures frames here;
# nothing is encoded in this container.
#
# agent/ stays as close to brwsr's as Kantel's changes allow, so a later sync
# from brwsr diffs cleanly: biome.json leaves it out of `pnpm lint`, and each
# file's header says what Kantel changed.

# Base images are pinned by digest (the one brwsr's production ran on 23 Oct
# 2026), so the same Dockerfile always starts from the same image. To update,
# replace the digest (docker buildx imagetools inspect node:22-bookworm-slim).
# apt-get below still installs Debian's current packages whenever the image is
# rebuilt.

FROM node:22-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS headless-shell

# Keep this on Debian's chromium build when Debian has it, so a context saved
# by one engine opens in the other (Chrome won't open a profile from a newer
# version). For now it's two milestones ahead: Chrome 157.0.8103.38 fixes 7
# critical bugs and the Aura sandbox escape CVE-2026-121178, 157.0.8103.50
# fixes CVE-2026-125350, an XML use-after-free exploited in the wild,
# 157.0.8103.78 fixes 5 critical use-after-frees, and 158.0.8127.36 fixes 5
# more critical bugs (CVE-2026-131031 GPU, -131060 Media, -131008
# GarbageCollection, -131054 ANGLE, -130975 WebAudio), and 158.0.8127.88 fixes
# critical CVE-2026-134401 (Variations). Debian has no chromium 157 or 158 yet. A profile the 157 headless shell wrote still opened in
# chromium 156.0.8078.79 with its cookies and localStorage (tested 3 Nov 2026).
# Move both to the same build once bookworm-security publishes a chromium at
# least this new.
ARG HEADLESS_SHELL_VERSION=158.0.8127.88
ARG HEADLESS_SHELL_SHA256=63401333cc587645bfaeea7f0c90958b327d249251e23954a47f30112ca23d5b
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && curl -fsSLo /tmp/hs.zip "https://storage.googleapis.com/chrome-for-testing-public/${HEADLESS_SHELL_VERSION}/linux64/chrome-headless-shell-linux64.zip" \
 && echo "${HEADLESS_SHELL_SHA256}  /tmp/hs.zip" | sha256sum -c - \
 && unzip -q /tmp/hs.zip -d /opt

FROM node:22-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d

# LLE-17270: Chrome before 156.0.8078.73 has 4 critical bugs a page can reach
# (CVE-2026-118306, -118331, -118344, -118348), and before 156.0.8078.79 a
# GarbageCollection bug that escapes the sandbox (CVE-2026-119263). Both
# engines run with --no-sandbox. The build fails if Debian's chromium is older
# than this. Raise it to 157.0.8103.50 (CVE-2026-125350, exploited) once
# bookworm-security publishes that build or later.
ARG CHROMIUM_MIN_VERSION=156.0.8078.79

# The fonts, the headless shell, Chromium's libraries and Chromium each get a
# layer of their own. As one they were 510 MB compressed, which
# registry.cloudflare.com took longer to commit than the 30 s Docker waits, so
# the deploy's push failed. Keep each layer well under that.

# Fonts: Liberation for the metric-compatible Latin faces, Noto core for the
# other scripts (Arabic, Hebrew, Devanagari, Thai, Greek, ...; ~43 MB), Noto
# CJK and Noto Color Emoji. Without a font for a script, screenshots show
# empty boxes (tofu) for it.
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      fonts-noto-core \
      fonts-liberation fonts-noto-color-emoji fonts-noto-cjk \
      ca-certificates tar gzip zip unzip dumb-init \
 && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man

COPY --from=headless-shell /opt/chrome-headless-shell-linux64 /opt/chrome-headless-shell-linux64

# Chromium's largest libraries, which it would install itself, ahead of it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgl1-mesa-dri libgtk-3-0 \
 && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man

RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium \
 && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' chromium)" ge "${CHROMIUM_MIN_VERSION}" \
 && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man

# Security updates: the base image is pinned by digest, so its own packages
# only get Debian's fixes here. The daily build
# (.github/workflows/sandbox-image.yml) passes today's date, which re-runs
# this layer even with a warm cache. Before the versions are recorded and the
# profile template is made below, so both come from the upgraded Chromium.
ARG KANTEL_SECURITY_REFRESH=unset
RUN echo "security refresh $KANTEL_SECURITY_REFRESH" \
 && apt-get update \
 && apt-get -y upgrade --no-install-recommends \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

# Warm the font cache and build a first-run profile template at image build
# time, so a fresh session skips that work (~0.5 s at 1/4 vCPU).
RUN chromium --version | tee /opt/chromium.version \
 && /opt/chrome-headless-shell-linux64/chrome-headless-shell --version | tee /opt/headless-shell.version \
 && fc-cache -f >/dev/null \
 && (timeout 60 chromium --headless=new --no-sandbox --disable-gpu --no-first-run \
      --user-data-dir=/opt/profile-template --password-store=basic --dump-dom about:blank \
      >/dev/null 2>&1 || true) \
 && rm -f /opt/profile-template/Singleton* /opt/profile-template/DevToolsActivePort \
 && rm -rf /opt/profile-template/*/Cache /opt/profile-template/*/"Code Cache" /opt/profile-template/*/GPUCache

WORKDIR /agent
# Modes set here, not taken from the checkout (a umask 077 worktree has 0600 files).
COPY --chmod=644 agent/package.json agent/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --chmod=u=rwX,go=rX agent/ ./

RUN mkdir -p /data
ENV CHROME_PATH=/usr/bin/chromium \
    HEADLESS_SHELL_PATH=/opt/chrome-headless-shell-linux64/chrome-headless-shell \
    PROFILE_TEMPLATE=/opt/profile-template
EXPOSE 8080

# The build this image is, reported in the agent's /health (its `build`
# field). A plain build says "dev". Last, so a new value rebuilds nothing
# above.
ARG BROWSER_IMAGE_BUILD=dev
ENV BROWSER_IMAGE_BUILD=${BROWSER_IMAGE_BUILD}
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "/agent/server.mjs"]
