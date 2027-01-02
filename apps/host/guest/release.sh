#!/bin/sh
# Builds Kantel's host images and, with --publish, publishes them as a GitHub Release on lleverage-ai/kantel, where
# the gateway's default KANTEL_COMPUTE_IMAGES (DEFAULT_HOST_IMAGES in packages/hosts/src/http.ts) points.
#
#   apps/host/guest/release.sh <out-dir> <tag> [--publish]
#
# <tag> is host-images-<yyyymmdd>[.<n>]. Writes to <out-dir>: vmlinux-<arch> and its .config, sandbox-<arch>.ext4.gz,
# isolate-<arch>.ext4.gz, kantel-isolate-<arch> and isolate-assets-<arch>.tar.gz (the isolate runtime and its assets
# as the isolate image has them, for hosts that run isolates natively), manifest.json (kantel-host manifest: each
# file's SHA-256, which install checks as it downloads), THIRD-PARTY-NOTICES.md, the exact source of the GPL and LGPL
# libraries the sandbox image bundles outside a distro package (Selkies' libx264, x265 and libde265: gpl-sources.sh,
# read off each built sandbox image), as source-*.tar.gz with SOURCES.md and SOURCES.sha256, and SHA256SUMS over every
# asset (sha256sum -c format).
#
# ARCHES (default "amd64 arm64") picks the architectures. arm64 is cross-built on an x86_64 machine: its kernel with
# a cross compiler, its images under QEMU user emulation, which Docker needs registered first
# (docker run --privileged --rm tonistiigi/binfmt --install arm64); that makes the build about an hour longer.
# boot-check-arm64.sh boots the arm64 images in QEMU, and --publish refuses arm64 until it has passed on that build.
#
# --publish makes the release (gh, with push access to the repo) at the current commit, which must be on origin; a
# release is never replaced: a new image is a new tag, and DEFAULT_HOST_IMAGES moves to it in a pull request. When
# <out-dir> already holds a build of the same tag and ARCHES from a clean apps/host at the same tree as this commit's
# (its BUILD file says so), --publish publishes that build instead of building again: build, check (boot-check-arm64.sh
# too), merge, publish.
#
# KANTEL_BROWSER=cft builds the sandbox image with Google Chrome for Testing in place of Debian's Chromium
# (guest/Dockerfile, README.md "Chrome for Testing"), for Lleverage's own hosts. Chrome for Testing may not be
# redistributed, so such a build is never published: BUILD records the browser, and --publish refuses anything but
# debian, the default.
#
# The isolate runtime has Kantel's build of V8, with its heap sandbox. KANTEL_V8_SANDBOX=0 builds it with rusty_v8's own
# instead, to try something: BUILD records which, and --publish refuses one without.
#
# Needs Docker, Go, bun, gzip, git, curl, jq and debugfs (e2fsprogs), and what guest/isolate-runtime.sh needs. About
# 15 minutes for amd64 on 48 cores from cold; each architecture's images are about 1 GB gzipped. Each asset has to stay under GitHub's 2 GiB limit per
# release asset; the script checks.
set -eu

OUT=${1:?usage: release.sh <out-dir> <tag> [--publish]}
TAG=${2:?usage: release.sh <out-dir> <tag> [--publish]}
PUBLISH=${3:-}
ARCHES=${ARCHES:-amd64 arm64}
BROWSER=${KANTEL_BROWSER:-debian}
export KANTEL_V8_SANDBOX="${KANTEL_V8_SANDBOX:-1}"
case "$TAG" in host-images-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]*) ;; *) echo "tag: host-images-<yyyymmdd>[.<n>]" >&2; exit 2 ;; esac
case "$BROWSER" in debian | cft) ;; *) echo "KANTEL_BROWSER is debian or cft, not $BROWSER" >&2; exit 2 ;; esac
case "$KANTEL_V8_SANDBOX" in 0 | 1) ;; *) echo "KANTEL_V8_SANDBOX is 0 or 1, not $KANTEL_V8_SANDBOX" >&2; exit 2 ;; esac
if [ "$PUBLISH" = --publish ] && [ "$KANTEL_V8_SANDBOX" != 1 ]; then
	echo "KANTEL_V8_SANDBOX=0: only an isolate runtime with V8's heap sandbox is published" >&2
	exit 1
fi
if [ "$PUBLISH" = --publish ] && [ "$BROWSER" != debian ]; then
	echo "KANTEL_BROWSER=$BROWSER: only Debian's Chromium is published; Chrome for Testing may not be redistributed" >&2
	exit 1
fi
HERE=$(cd "$(dirname "$0")" && pwd)
MODULE=$(cd "$HERE/.." && pwd)
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)

# What this build is of: the tag, the architectures and apps/host's git tree, or "dirty" when apps/host has changes
# that aren't committed (a build of those is never published without building again).
tree=$(git -C "$MODULE" rev-parse HEAD:apps/host)
[ -z "$(git -C "$MODULE" status --porcelain -- .)" ] || tree=dirty
build="tag=$TAG
arches=$ARCHES
tree=$tree
browser=$BROWSER
v8_sandbox=$KANTEL_V8_SANDBOX"

if [ "$PUBLISH" = --publish ] && [ "$tree" != dirty ] && [ -f "$OUT/BUILD" ] && [ "$(cat "$OUT/BUILD")" = "$build" ]; then
	echo "publishing the build already in $OUT (apps/host tree $tree)"
else
	rm -f "$OUT/BUILD" "$OUT/SHA256SUMS" "$OUT/boot-check-arm64.log" "$OUT/boot-check-arm64.png"
	for arch in $ARCHES; do
		case "$arch" in amd64) karch=x86_64 ;; arm64) karch=aarch64 ;; *) echo "unknown arch $arch" >&2; exit 2 ;; esac
		"$HERE/kernel/build.sh" "$OUT" "$karch"
		for kind in sandbox isolate; do
			KANTEL_HOST_VERSION=$TAG KANTEL_BROWSER=$BROWSER "$HERE/rootfs.sh" "$OUT" "$kind" "$arch"
		done
		# The static agent rootfs.sh built, on its own too: a host with injectGuestAgent boots any image with it.
		cp "$MODULE/dist/kantel-guest-$arch" "$OUT/kantel-guest-$arch"
		# The isolate runtime the isolate image was built with (guest/isolate-runtime.sh), on its own too: a host
		# without KVM runs it natively (isolateRuntime "native").
		cp "$MODULE/dist/kantel-isolate-$arch" "$OUT/kantel-isolate-$arch"
		tar -C "$MODULE/dist/isolate-assets-$arch" --owner=0 --group=0 --numeric-owner -cf - . | gzip -n -6 >"$OUT/isolate-assets-$arch.tar.gz"
	done
	# Each isolate runtime is the build asked for, by its own word. Only one built here for another architecture than this
	# machine's may have none, as it may not run here: it is known by how it was built. One given ready made
	# (KANTEL_ISOLATE_BINARY) is whatever it was, so it has to say.
	case "$(uname -m)" in x86_64) here=amd64 ;; aarch64 | arm64) here=arm64 ;; *) here= ;; esac
	for arch in $ARCHES; do
		says=$("$OUT/kantel-isolate-$arch" version 2>/dev/null | jq -r .v8Sandbox 2>/dev/null) || says=
		case "$KANTEL_V8_SANDBOX/$says" in 1/true | 0/false) continue ;; esac
		if [ -z "$says" ] && [ "$arch" != "$here" ] && [ -z "${KANTEL_ISOLATE_BINARY:-}" ]; then continue; fi
		echo "$OUT/kantel-isolate-$arch says v8Sandbox: ${says:-nothing}, and KANTEL_V8_SANDBOX is $KANTEL_V8_SANDBOX" >&2
		exit 1
	done
	# Each sandbox image holds the browser asked for, read from the image itself: Chrome for Testing is in
	# /opt/chrome-for-testing, and only a cft build may have it.
	for arch in $ARCHES; do
		cft=no
		debugfs -R 'ls /opt' "$OUT/sandbox-$arch.ext4" 2>/dev/null | tr -s ' ' '\n' | grep -qx chrome-for-testing && cft=yes
		case "$BROWSER/$cft" in debian/no | cft/yes) ;; *)
			echo "$OUT/sandbox-$arch.ext4 isn't a $BROWSER build (Chrome for Testing in it: $cft)" >&2
			exit 1
			;;
		esac
	done
	# The GPL sources come from the images as built, so they're read before the images are gzipped.
	set --
	for arch in $ARCHES; do set -- "$@" "$OUT/sandbox-$arch.ext4"; done
	"$HERE/gpl-sources.sh" "$OUT" "$@"
	for arch in $ARCHES; do
		for kind in sandbox isolate; do
			if command -v pigz >/dev/null; then pigz -n -f -6 "$OUT/$kind-$arch.ext4"; else gzip -n -f -6 "$OUT/$kind-$arch.ext4"; fi
		done
	done
	cp "$HERE/rootfs/usr/share/kantel/THIRD-PARTY-NOTICES.md" "$OUT/"
	(cd "$MODULE" && go run -ldflags "-X main.version=$TAG" ./cmd/kantel-host manifest "$OUT")
	printf '%s\n' "$build" >"$OUT/BUILD"
fi

# The assets, for this build's architectures only (a directory reused across builds may hold others).
set -- manifest.json THIRD-PARTY-NOTICES.md SOURCES.md SOURCES.sha256
for arch in $ARCHES; do
	case "$arch" in amd64) karch=x86_64 ;; arm64) karch=aarch64 ;; esac
	set -- "$@" "vmlinux-$karch" "vmlinux-$karch.config" "sandbox-$arch.ext4.gz" "isolate-$arch.ext4.gz" "kantel-guest-$arch" \
		"kantel-isolate-$arch" "isolate-assets-$arch.tar.gz"
done
for f in "$OUT"/source-*.tar.gz; do set -- "$@" "$(basename "$f")"; done
limit=$((2 * 1024 * 1024 * 1024))
for f in "$@"; do
	[ -f "$OUT/$f" ] || { echo "$OUT/$f is missing" >&2; exit 1; }
	size=$(wc -c <"$OUT/$f")
	[ "$size" -lt "$limit" ] || { echo "$OUT/$f is $size bytes, over GitHub's 2 GiB asset limit" >&2; exit 1; }
done
(cd "$OUT" && sha256sum "$@" >SHA256SUMS)
set -- "$@" SHA256SUMS

[ "$PUBLISH" = --publish ] || { echo "built in $OUT; publish with: $0 $OUT $TAG --publish"; exit 0; }
# Never a build of another browser, whatever made it (the check above stops one being made here).
grep -qx "browser=debian" "$OUT/BUILD" || { echo "$OUT/BUILD isn't a build of Debian's Chromium; it can't be published" >&2; exit 1; }
grep -qx "v8_sandbox=1" "$OUT/BUILD" || { echo "$OUT/BUILD isn't a build with V8's heap sandbox; it can't be published" >&2; exit 1; }
commit=$(git -C "$MODULE" rev-parse HEAD)
git -C "$MODULE" branch -r --contains "$commit" | grep -q . || { echo "commit $commit isn't on origin" >&2; exit 1; }
# arm64 is published only once boot-check-arm64.sh has passed on this very build (a new build removes its log).
case " $ARCHES " in *" arm64 "*)
	grep -aq "^BOOTCHECK done fails=0 " "$OUT/boot-check-arm64.log" 2>/dev/null || {
		echo "run apps/host/guest/boot-check-arm64.sh $OUT first: arm64 is published only once it passes" >&2
		exit 1
	}
	;;
esac
arm64_note=
case " $ARCHES " in *" arm64 "*) arm64_note="

The arm64 (aarch64) images are cross-built on x86_64 and boot-checked in QEMU's aarch64 emulation
(apps/host/guest/boot-check-arm64.sh): the kernel, kantel-init, systemd, Docker, the desktop, Chromium's CDP and
Selkies come up. They have not been verified on arm64 hardware, and an arm64 sandbox has no /dev/kvm: Firecracker
doesn't offer nested virtualisation on arm64." ;;
esac
notes="Kantel's host images ($ARCHES), built by apps/host/guest/release.sh at $commit. \`kantel-host install\` fetches
them through the gateway's /v1/hosts/images (KANTEL_COMPUTE_IMAGES, which defaults here), picks its own architecture's
files and checks each against manifest.json. SHA256SUMS lists every asset (\`sha256sum -c SHA256SUMS\`).
What they contain and under which licences: THIRD-PARTY-NOTICES.md. The exact source of the GPL and LGPL libraries the
sandbox image bundles outside a distro package (libx264, x265 and libde265, in Selkies' pixelflux) is attached here:
SOURCES.md lists it, and \`sha256sum -c SOURCES.sha256\` checks it.$arm64_note"
(cd "$OUT" && gh release create "$TAG" --repo lleverage-ai/kantel --target "$commit" --title "Host images $TAG" \
	--notes "$notes" --latest=false "$@")
echo "https://github.com/lleverage-ai/kantel/releases/download/$TAG"
