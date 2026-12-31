#!/bin/sh
# Installs kantel-host from Kantel's GitHub Release and joins this machine to Kantel, with one command:
#
#   curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url https://kantel.example.com --token kth_...
#
# kantel.dev serves this file as it is on the repository's main branch (apps/site copies it in as it builds), apart from
# the releases, so whoever could replace a release's files couldn't replace what checks them. It installs the latest
# release. Each release has its own copy too, stamped with its version, which installs that release.
#
# The same line works in bash, zsh and fish: the script runs under sh whatever your shell is. It
#   1. picks the binary for this machine (Linux x86_64 or arm64);
#   2. downloads it and SHA256SUMS from the release, and checks its SHA-256;
#   3. checks that Kantel's release workflow, on main, built it, and that it is the kantel-host of the release asked for:
#      by its attestation's signature, with a cosign it downloads (146 MB) and holds to the SHA-256 below. It stops
#      unless that shows it did;
#   4. puts it at /usr/local/bin/kantel-host, and runs its `install` with your options, which checks /dev/kvm,
#      fetches Firecracker and the images, registers with Kantel and starts the service.
#
# Every option goes on to `kantel-host install` (`kantel-host install -h` lists them), except these, which come first:
#   --version V   install release V (such as 0.1.0) rather than this script's own
#   --allow-unverified
#                 skip step 3, and install whatever matches the SHA256SUMS beside it: for a build of your own, or a
#                 network that can't reach GitHub and Sigstore. Whoever could change those files could run anything as root
#   --no-join     only put the binary in /usr/local/bin (KANTEL_BIN_DIR), without installing the service
#   --check       only check this machine: run the downloaded binary's `doctor` from a temporary directory, and exit
#                 with its status (0 only when every required check passes). Nothing is installed
# --dry-run, anywhere in the options, downloads and checks the binary into a temporary directory and runs its `plan`
# (install with its options, only ever a dry run), which prints every download, file, directory, unit, command and
# registration the install would make, and changes nothing (the token isn't used).
# KANTEL_RELEASE_URL downloads from elsewhere: a directory URL holding the release's files, for a mirror or a test. They
# are checked the same way.
#
# tools/release/pack.sh stamps the release's version below; unstamped, as kantel.dev serves it, it installs the latest.
# The whole script is read before anything runs (see the last line), so a download cut short does nothing.
set -eu

KANTEL_RELEASE_VERSION="__KANTEL_VERSION__"
REPO="lleverage-ai/kantel"
# The verifier: the one kantel-host pins for its own updates (apps/host/internal/images/verify.go), which a test holds
# these to.
COSIGN_VERSION="v3.1.4"
COSIGN_SHA256_AMD64="424e2c97d0b45fd7a6b608a87f090f35633f4c23ece5f092d48bba11aaf4bbfa"
COSIGN_SHA256_ARM64="ade83b7aac62e131cacfe96d958948b2150cc9efec46a570a2649b8e27dedad2"

say() { printf '%s\n' "$*" >&2; }
die() {
	say "kantel-host install.sh: $*"
	exit 1
}

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d ' ' -f 1
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | cut -d ' ' -f 1
	else
		die "needs sha256sum (coreutils) or shasum to check the download"
	fi
}

# unchecked WHY: stops, as what was downloaded couldn't be checked, rather than was and failed.
unchecked() {
	die "can't check who built $asset: $1. Not installing it. For a build of your own, or a network that can't reach GitHub and Sigstore, put --allow-unverified right after 'sh -s --' to install it unchecked"
}

# attested: whether the attestation in $work/bundle.json shows that Kantel's release workflow, on main, built $asset. If
# not, $said is why.
attested() {
	said=$(TUF_ROOT="$work/sigstore" "$work/cosign" verify-blob-attestation --bundle "$work/bundle.json" \
		--type slsaprovenance1 --certificate-identity "https://github.com/$REPO/.github/workflows/release.yml@refs/heads/main" \
		--certificate-oidc-issuer https://token.actions.githubusercontent.com "$work/$asset" 2>&1) && return 0
	said=$(printf '%s\n' "$said" | head -n 1)
	case "$said" in *"trusted material"*) unchecked "cosign couldn't get Sigstore's keys ($said)" ;; esac
	return 1
}

# bundles: the attestation bundles in GitHub's answer on stdin, one a line, however the answer is laid out. A quote is what
# awk splits it at, so its records are by turns between two strings, where the braces and the names' colons are, and in one.
bundles() {
	LC_ALL=C awk '
		BEGIN { RS = "\"" }
		string {
			if (deep) printf "%s", "\"" $0
			else name = $0
			# A quote after an odd number of backslashes is in the string.
			if (match($0, /\\+$/) && RLENGTH % 2) next
			if (deep) printf "%s", "\""
			string = 0
			next
		}
		{
			string = 1
			gsub(/[ \t\r\n]/, "")
			if (!deep && !(name == "bundle" && /^:[{]/)) next
			if (!deep) $0 = substr($0, 2)
			for (i = 1; i <= length($0); i++) {
				c = substr($0, i, 1)
				printf "%s", c
				if (c == "{") deep++
				if (c == "}" && --deep == 0) { print ""; break }
			}
		}'
}

# find_attestation SHA256: whether an attestation of $asset passes: the release's own copy, beside it, else any that
# GitHub has for its SHA-256 (releases from before that copy have it only there).
find_attestation() {
	said=
	if curl -fsSL --retry 3 -o "$work/bundle.json" "$base/attestation.sigstore.json" 2>/dev/null && attested; then
		return 0
	fi
	code=$(curl -sSL --retry 3 --connect-timeout 10 --max-time 60 -o "$work/answer" -w '%{http_code}' \
		"https://api.github.com/repos/$REPO/attestations/sha256:$1" 2>/dev/null) || code=000
	case "$code" in
	200) ;;
	404) [ -n "$said" ] || unchecked "GitHub has no attestation for it from Kantel's releases" ;;
	403 | 429) unchecked "GitHub answered $code: this address may have asked it too often, so try again in an hour" ;;
	*) unchecked "GitHub couldn't be asked for its attestation ($code)" ;;
	esac
	# cosign reads what this makes of the answer, so a wrong reading is refused, never taken.
	[ "$code" != 200 ] || bundles <"$work/answer" >"$work/bundles"
	n=1
	while [ -f "$work/bundles" ] && sed -n "${n}p" "$work/bundles" >"$work/bundle.json" && [ -s "$work/bundle.json" ]; do
		if attested; then return 0; fi
		n=$((n + 1))
	done
	[ -n "$said" ] || unchecked "GitHub's answer has no attestation this can read"
	return 1
}

# check_builder SHA256 VERSION: stops unless Kantel's release workflow built $work/$asset, and it is kantel-host
# VERSION (any, when that is empty).
check_builder() {
	cosign="https://github.com/sigstore/cosign/releases/download/$COSIGN_VERSION/cosign-linux-$arch"
	pin=$COSIGN_SHA256_AMD64
	[ "$arch" = amd64 ] || pin=$COSIGN_SHA256_ARM64
	say "Downloading cosign $COSIGN_VERSION, to check who built it"
	curl -fsSL --retry 3 -o "$work/cosign" "$cosign" || unchecked "couldn't download $cosign"
	got=$(sha256 "$work/cosign")
	[ "$got" = "$pin" ] || unchecked "$cosign has SHA-256 $got, not $pin"
	chmod 0755 "$work/cosign"
	find_attestation "$1" || die "$asset isn't what Kantel's release workflow built; not installing it: $said"
	rm -f "$work/cosign"
	# The workflow signs a release's other files too, and every release's. Which this is, it says itself, and as it is
	# signed that can be believed. The installers are scripts, which are never run to ask.
	is=
	if [ "$(head -c 4 "$work/$asset" | od -An -c | tr -d ' \n')" = 177ELF ]; then
		chmod 0755 "$work/$asset"
		is=$("$work/$asset" help 2>/dev/null | head -n 1) || is=
	fi
	is=${is%%:*}
	case "$is" in
	"kantel-host $2") ;;
	"kantel-host "*) [ -z "$2" ] || is= ;;
	*) is= ;;
	esac
	[ -n "$is" ] || die "Kantel's release workflow built $asset, but it isn't kantel-host${2:+ $2} for this machine; not installing it"
	say "Checked that Kantel's release workflow built it: $is"
}

# runs_programs DIR: whether a program in DIR runs: not where its filesystem is mounted noexec.
runs_programs() {
	printf '#!/bin/sh\n' >"$1/try" && chmod 0755 "$1/try" && "$1/try" 2>/dev/null
}

main() {
	version=$KANTEL_RELEASE_VERSION
	join=1
	check=0
	dry_run=0
	unverified=0
	asked=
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
		--allow-unverified)
			unverified=1
			shift
			;;
		# What it does unless told otherwise, since it no longer needs gh or cosign to be here.
		--require-attestation) shift ;;
		--no-join)
			join=0
			shift
			;;
		--check)
			check=1
			shift
			;;
		*) break ;;
		esac
	done
	# --dry-run can come anywhere, and stays in the options passed to `kantel-host plan`. Any value but a false
	# one counts (Go's flags take 1, t, true and more), so a spelling this doesn't know installs nothing.
	for arg in "$@"; do
		case "$arg" in
		--dry-run=0 | -dry-run=0 | --dry-run=[fF] | -dry-run=[fF] | --dry-run=false | -dry-run=false | --dry-run=FALSE | \
			-dry-run=FALSE | --dry-run=False | -dry-run=False) ;;
		--dry-run | -dry-run | --dry-run=* | -dry-run=*) dry_run=1 ;;
		--check) check=1 ;;
		esac
	done

	[ "$(uname -s)" = Linux ] || die "kantel-host runs on Linux (x86_64 or arm64), not $(uname -s)"
	case "$(uname -m)" in
	x86_64 | amd64) arch=amd64 ;;
	aarch64 | arm64) arch=arm64 ;;
	*) die "kantel-host runs on x86_64 or arm64, not $(uname -m)" ;;
	esac
	command -v curl >/dev/null 2>&1 || die "needs curl"
	command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 ||
		die "needs sha256sum (coreutils) or shasum to check the download"

	asset="kantel-host-linux-$arch"

	if [ "$check" = 1 ] && [ "$(id -u)" != 0 ]; then
		die "--check runs kantel-host doctor, which checks this machine as the service will run, as root, so it needs root: put sudo before sh, as in: curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --check"
	fi
	if [ "$join" = 1 ] && [ "$(id -u)" != 0 ]; then
		if [ "$dry_run" = 1 ]; then
			die "--dry-run reads this machine as the install would, as root, so it needs root too (it changes nothing): put sudo before sh, as in: curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --dry-run --url ... --token ..."
		fi
		die "joining installs a system service, so it needs root: put sudo before sh, as in: curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url ... --token ..."
	fi

	dir=${KANTEL_BIN_DIR:-/usr/local/bin}
	work=$(mktemp -d)
	trap 'rm -rf "$work"' EXIT
	trap 'rm -rf "$work"; exit 130' INT
	trap 'rm -rf "$work"; exit 143' TERM
	# The verifier runs from there, and for --check and --dry-run kantel-host. An install, which writes to $dir, can use that.
	if ! runs_programs "$work"; then
		[ "$check" = 0 ] && [ "$dry_run" = 0 ] ||
			die "programs don't run from $work: its filesystem is mounted noexec. Put TMPDIR=<a directory on another one> right after sudo"
		rm -rf "$work"
		mkdir -p "$dir"
		work=$(mktemp -d "$dir/.kantel-host.XXXXXX")
	fi

	if [ "$version" = "__KANTEL_""VERSION__" ] || [ "$version" = latest ]; then
		version=
		asked=
	fi
	if [ -n "${KANTEL_RELEASE_URL:-}" ]; then
		base=${KANTEL_RELEASE_URL%/}
		# A mirror holds the release it holds, whatever this script's own is.
		version=$asked
	else
		if [ -z "$version" ]; then
			# Which release the latest is, so that its files are one release's, and the binary can be held to it.
			latest=$(curl -fsSLI --retry 3 -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest") ||
				die "couldn't reach https://github.com/$REPO/releases/latest to find the latest release"
			case "$latest" in
			*/releases/tag/v*) version=${latest##*/releases/tag/v} ;;
			*) die "couldn't tell the latest release from $latest" ;;
			esac
		fi
		base="https://github.com/$REPO/releases/download/v$version"
	fi
	say "Downloading $asset from $base"
	curl -fsSL --retry 3 -o "$work/$asset" "$base/$asset" || die "couldn't download $base/$asset"
	curl -fsSL --retry 3 -o "$work/SHA256SUMS" "$base/SHA256SUMS" || die "couldn't download $base/SHA256SUMS"
	want=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1 }' "$work/SHA256SUMS")
	[ -n "$want" ] || die "SHA256SUMS has no line for $asset"
	got=$(sha256 "$work/$asset")
	[ "$got" = "$want" ] || die "$asset's SHA-256 is $got, but SHA256SUMS says $want; not installing it"
	say "Checked $asset against SHA256SUMS"
	if [ "$unverified" = 1 ]; then
		say "Not checked who built $asset, only that it matches the SHA256SUMS beside it, as --allow-unverified says"
	else
		check_builder "$got" "$version"
	fi

	# --check and --dry-run change nothing: they run the binary from the temporary directory.
	if [ "$check" = 1 ] || [ "$dry_run" = 1 ]; then
		chmod 0755 "$work/$asset"
	fi
	if [ "$check" = 1 ]; then
		# doctor takes the install options that change what's checked: --root, --config and --isolate-runtime.
		n=$#
		while [ "$n" -gt 0 ]; do
			arg=$1
			shift
			n=$((n - 1))
			case "$arg" in
			--root | --config | --isolate-runtime)
				if [ "$n" -gt 0 ]; then
					set -- "$@" "$arg" "$1"
					shift
					n=$((n - 1))
				fi
				;;
			--root=* | --config=* | --isolate-runtime=* | --json) set -- "$@" "$arg" ;;
			esac
		done
		status=0
		"$work/$asset" doctor "$@" || status=$?
		exit "$status"
	fi
	if [ "$dry_run" = 1 ]; then
		echo "==> Download kantel-host"
		echo "  get    $base/$asset (sha256 $want, from $base/SHA256SUMS): downloaded and checked now, into a temporary directory"
		if [ "$join" = 0 ]; then
			echo "  write  $dir/kantel-host (mode 0755)"
			echo
			echo "Dry run: nothing has been changed. Run the same command without --dry-run to install."
			return 0
		fi
		# Its plan has the rest, from putting the binary in place to starting the service. `plan` is install that only
		# ever prints its plan, so an option that takes "--dry-run" as its value (--name --dry-run) can't make this an
		# install. A release from before `plan` refuses it as an unknown command, which installs nothing either.
		"$work/$asset" plan "$@"
		return
	fi

	# Into place first, and run from there: /tmp may be mounted noexec. A rename, so a running kantel-host keeps its
	# file; `kantel-host install` doesn't copy a binary that is already at /usr/local/bin/kantel-host.
	mkdir -p "$dir"
	cp "$work/$asset" "$dir/kantel-host.new"
	chmod 0755 "$dir/kantel-host.new"
	mv -f "$dir/kantel-host.new" "$dir/kantel-host"
	say "Installed $dir/kantel-host $("$dir/kantel-host" version)"

	if [ "$join" = 0 ]; then
		say "Join with: sudo kantel-host install --url <kantel> --token <kth_...>"
		return 0
	fi
	"$dir/kantel-host" install "$@"
}

main "$@"
