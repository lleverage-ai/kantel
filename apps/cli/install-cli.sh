#!/bin/sh
# Installs Kantel's CLI, `kantel`, from Kantel's GitHub Release, for you alone and without sudo:
#
#   curl -fsSL https://kantel.dev/cli.sh | sh
#
# kantel.dev serves this file as it is in the repository (apps/site copies it in as it builds), so it installs the
# latest release. Each release has its own copy too, stamped with its version, which installs that release:
#
#   curl -fsSL https://github.com/lleverage-ai/kantel/releases/latest/download/install-cli.sh | sh
#
# The same line works in bash, zsh and fish: the script runs under sh whatever your shell is. It
#   1. picks the binary for this machine: kantel-<os>-<arch>, for Linux or macOS on x86_64 or arm64 (one static
#      binary, with nothing else to install);
#   2. downloads it from the release on GitHub (kantel-admin-<os>-<arch> too, with --admin), and checks that it runs and
#      that its SHA-256 is the one kantel.dev has for that release. kantel.dev is deployed apart from the releases, and
#      only with checksums that Kantel's release workflow signed (tools/release/site-checksums.ts), so whoever could
#      replace a release's files couldn't replace what they are held to;
#   3. puts it in ~/.local/bin (KANTEL_BIN_DIR, or --dir), and says how to put that on your PATH if it isn't.
# Run it again to update (or run `kantel update`); a running command keeps its file. It replaces a kantel installed
# by an older release of this script, when kantel was a Node.js program (a link to ~/.local/share/kantel/kantel.mjs).
#
# `kantel-admin`, the operator CLI that installs and upgrades a self-hosted control plane, comes with --admin. Once
# it's installed, running this again updates it too, unless you say --no-admin.
#
# Options, after `sh -s --` (as in `curl -fsSL https://kantel.dev/cli.sh | sh -s -- --admin`):
#   --version V   install release V (such as 0.1.0) rather than this script's own
#   --dir DIR     install the commands in DIR rather than ~/.local/bin (KANTEL_BIN_DIR)
#   --admin       install `kantel-admin` as well
#   --no-admin    install `kantel` only, even where kantel-admin is installed already
#   --allow-unverified
#                 hold the download to the SHA256SUMS beside it, not to kantel.dev's: for a build of your own. Whoever
#                 could change those files could run anything as you
# KANTEL_RELEASE_URL downloads from elsewhere: a directory URL holding a release's files, for a mirror or a test. They are
# checked the same way.
#
# tools/release/pack.sh stamps the release's version below; unstamped, as kantel.dev serves it, it installs the latest.
# The whole script is read before anything runs (see the last line), so a download cut short does nothing.
set -eu

KANTEL_RELEASE_VERSION="__KANTEL_VERSION__"
REPO="lleverage-ai/kantel"
CHECKSUMS="https://kantel.dev/releases"

say() { printf '%s\n' "$*" >&2; }
die() {
	say "kantel install-cli.sh: $*"
	exit 1
}

# listed FILE: SHA256SUMS's SHA-256 for FILE, or nothing.
listed() {
	awk -v f="$1" '$2 == f || $2 == "*" f { print $1 }' "$work/SHA256SUMS"
}

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d ' ' -f 1
	else
		shasum -a 256 "$1" | cut -d ' ' -f 1
	fi
}

# platform: this machine's part of the binaries' names, such as linux-amd64 or darwin-arm64.
platform() {
	case "$(uname -s)" in
	Linux) os=linux ;;
	Darwin) os=darwin ;;
	*) die "Kantel's CLI is for Linux and macOS, not $(uname -s)" ;;
	esac
	case "$(uname -m)" in
	x86_64 | amd64) arch=amd64 ;;
	aarch64 | arm64) arch=arm64 ;;
	*) die "Kantel's CLI is for x86_64 and arm64, not $(uname -m)" ;;
	esac
	# A shell under Rosetta says x86_64 on an Apple silicon Mac; the arm64 binary is the one to run there.
	if [ "$os" = darwin ] && [ "$arch" = amd64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then
		arch=arm64
	fi
	printf '%s-%s\n' "$os" "$arch"
}

# published PATH FILE: kantel.dev's PATH, into $work/FILE. It is 1 when there is none, and stops on anything else that
# isn't an answer. Redirects aren't followed: kantel.dev has none here, but a network's sign-in page does.
published() {
	code=$(curl -sS --retry 3 --connect-timeout 10 --max-time 60 -o "$work/$2" -w '%{http_code}' "$CHECKSUMS/$1") ||
		die "couldn't download $CHECKSUMS/$1; not installing anything"
	case "$code" in
	200) ;;
	404) return 1 ;;
	*) die "$CHECKSUMS/$1 answered HTTP $code; not installing anything" ;;
	esac
}

# is_version TEXT: whether TEXT is a version, such as 0.1.0 or 0.2.0-rc.1, and nothing more.
is_version() {
	case "$1" in
	*[!0-9A-Za-z.-]*) return 1 ;;
	[0-9]*.[0-9]*.[0-9]*) ;;
	*) return 1 ;;
	esac
}

main() {
	version=$KANTEL_RELEASE_VERSION
	asked=
	bin=${KANTEL_BIN_DIR:-}
	# kantel-admin: 1 asked for, 0 refused, empty for "only if it's installed already".
	admin=
	unverified=0
	while [ $# -gt 0 ]; do
		case "$1" in
		--version)
			[ $# -ge 2 ] || die "--version needs a value, such as 0.1.0"
			version=${2#v}
			asked=$version
			shift 2
			;;
		--version=*)
			version=${1#--version=}
			version=${version#v}
			asked=$version
			shift
			;;
		--dir)
			[ $# -ge 2 ] || die "--dir needs a directory"
			bin=$2
			shift 2
			;;
		--dir=*)
			bin=${1#--dir=}
			shift
			;;
		--admin)
			admin=1
			shift
			;;
		--no-admin)
			admin=0
			shift
			;;
		--allow-unverified)
			unverified=1
			shift
			;;
		# What it does unless told otherwise, since it no longer needs gh or cosign to be here.
		--require-attestation) shift ;;
		-h | --help)
			say "usage: install-cli.sh [--version V] [--dir DIR] [--admin | --no-admin] [--allow-unverified]"
			return 0
			;;
		*) die "unknown option $1 (--version, --dir, --admin, --no-admin and --allow-unverified are the options)" ;;
		esac
	done

	[ -n "${HOME:-}" ] || die "HOME isn't set"
	bin=${bin:-$HOME/.local/bin}
	# Where the Node.js releases put kantel.mjs and kantel-admin.mjs, linked from bin: replaced, then removed.
	old=${KANTEL_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/kantel}

	plat=$(platform)
	command -v curl >/dev/null 2>&1 || die "needs curl"
	command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 ||
		die "needs sha256sum (coreutils) or shasum to check the download"

	# Neither flag: kantel-admin is updated where it is installed already, by this script (a binary) or an older one
	# (a link to kantel-admin.mjs).
	if [ -z "$admin" ]; then
		admin=0
		if [ -f "$bin/kantel-admin" ] || [ -L "$bin/kantel-admin" ]; then admin=1; fi
	fi
	commands="kantel"
	if [ "$admin" = 1 ]; then commands="kantel kantel-admin"; fi

	# Only a file this script put there is replaced: a binary, or the older script's link to its .mjs.
	for command in $commands; do
		if [ -L "$bin/$command" ]; then
			target=$(readlink "$bin/$command")
			[ "$target" = "$old/$command.mjs" ] ||
				die "$bin/$command is already there, a link to $target that this script didn't make; remove it, or use --dir for another directory"
		elif [ -e "$bin/$command" ] && [ ! -f "$bin/$command" ]; then
			die "$bin/$command is already there and isn't a file; remove it, or use --dir for another directory"
		fi
	done

	work=$(mktemp -d)
	trap 'rm -rf "$work"' EXIT
	trap 'rm -rf "$work"; exit 130' INT
	trap 'rm -rf "$work"; exit 143' TERM

	if [ "$version" = "__KANTEL_""VERSION__" ] || [ "$version" = latest ]; then
		version=
		asked=
	fi
	own=
	if [ -n "${KANTEL_RELEASE_URL:-}" ]; then
		own=". For a build of your own, --allow-unverified installs it unchecked"
		base=${KANTEL_RELEASE_URL%/}
		# A mirror holds the release it holds, whatever this script's own is: its install-cli.sh says which.
		version=$asked
		if [ -z "$version" ] && [ "$unverified" = 0 ]; then
			curl -fsSL --retry 3 -o "$work/theirs" "$base/install-cli.sh" ||
				die "couldn't download $base/install-cli.sh to tell which release that is: give --version"
			version=$(awk -F '"' '/^KANTEL_RELEASE_VERSION="/ { print $2; exit }' "$work/theirs")
			is_version "$version" || die "$base/install-cli.sh doesn't say which release that is: give --version"
		fi
	else
		if [ -z "$version" ]; then
			published latest.txt latest || die "kantel.dev doesn't say which release is the latest ($CHECKSUMS/latest.txt isn't there); not installing anything"
			version=$(cat "$work/latest")
			is_version "$version" || die "$CHECKSUMS/latest.txt isn't a version, so something else answered for kantel.dev, such as a proxy or a network's sign-in page; not installing anything"
		fi
		base="https://github.com/$REPO/releases/download/v$version"
	fi
	if [ "$unverified" = 1 ]; then
		sums="$base/SHA256SUMS"
		curl -fsSL --retry 3 -o "$work/SHA256SUMS" "$sums" || die "couldn't download $sums"
	else
		is_version "$version" || die "'$version' isn't a version, such as 0.1.0"
		sums="$CHECKSUMS/v$version/SHA256SUMS"
		published "v$version/SHA256SUMS" SHA256SUMS ||
			die "kantel.dev has no checksums for Kantel $version ($sums), so it can't be checked; not installing it. There is no such release, or it came out in the last few minutes: try again soon$own"
		awk 'length($1) == 64 && $1 !~ /[^0-9a-f]/ && NF == 2 { ok = 1 } END { exit !ok }' "$work/SHA256SUMS" ||
			die "$sums isn't a list of checksums, so something else answered for kantel.dev, such as a proxy or a network's sign-in page; not installing anything"
	fi
	for command in $commands; do
		asset="$command-$plat"
		say "Downloading $asset from $base"
		want=$(listed "$asset")
		[ -n "$want" ] || die "$sums has no line for $asset: the release has no $command for this machine"
		curl -fsSL --retry 3 -o "$work/$asset" "$base/$asset" || die "couldn't download $base/$asset"
		got=$(sha256 "$work/$asset")
		[ "$got" = "$want" ] || die "$asset's SHA-256 is $got, but $sums says $want; not installing it$own"
		chmod 0755 "$work/$asset"
		"$work/$asset" --version >/dev/null 2>&1 || die "the downloaded $asset doesn't run on this machine; not installing it"
	done
	if [ "$unverified" = 1 ]; then
		say "Not checked who built it, only that it matches the SHA256SUMS beside it, as --allow-unverified says"
	else
		say "Checked the download against kantel.dev's checksums for Kantel $version"
	fi

	# Copied in beside the old one and renamed over it, so a command that is running keeps its file and an install cut
	# short leaves the old one as it was.
	mkdir -p "$bin"
	for command in $commands; do
		linked=
		if [ -L "$bin/$command" ]; then linked=1; fi
		# A staging file of this install's own (mktemp makes it, never a link), so two installs at once can't write
		# into the same one, and an install cut short leaves only its own behind.
		staged=$(mktemp "$bin/.$command.XXXXXX") || die "can't write to $bin"
		cp "$work/$command-$plat" "$staged" || {
			rm -f "$staged"
			die "couldn't copy $command into $bin"
		}
		chmod 0755 "$staged"
		mv -f "$staged" "$bin/$command"
		say "Installed $bin/$command $("$bin/$command" --version)"
		# The link this replaced was the Node.js release's: its file goes too.
		if [ -n "$linked" ]; then
			rm -f "$old/$command.mjs"
			rmdir "$old" 2>/dev/null || true
		fi
	done

	case ":${PATH:-}:" in
	*":$bin:"*) ;;
	*)
		say ""
		say "$bin isn't on your PATH. To put it there:"
		say "  fish:      fish_add_path $bin"
		say "  bash, zsh: add  export PATH=\"$bin:\$PATH\"  to ~/.bashrc or ~/.zshrc, then open a new terminal"
		;;
	esac
	# An update (KANTEL_UPDATE, as the Node.js release's `kantel update` set it): someone updating is signed in already.
	[ -z "${KANTEL_UPDATE:-}" ] || return 0
	say "Next: kantel login (or kantel login --url <url> for your own Kantel)"
	if [ "$admin" = 0 ]; then
		say "Self-hosting? Add kantel-admin with: curl -fsSL https://kantel.dev/cli.sh | sh -s -- --admin"
	fi
}

main "$@"
