package guest

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// A guest trusts the egress certificates in force (Identity.CACert) and no earlier ones of Kantel's. They are in the file
// update-ca-certificates reads, and in the bundle programs read, where what else is there stays. The guest agent sees to
// it at each boot (setEgressCA), the host in a running guest (EgressCAScript): both by the same rules.

// SystemCABundle is where Debian, Ubuntu and Alpine keep the trust store programs read.
const SystemCABundle = "/etc/ssl/certs/ca-certificates.crt"

// EgressCAFile is where the egress certificates are installed, for update-ca-certificates to read.
const EgressCAFile = "/usr/local/share/ca-certificates/kantel-egress.crt"

// caMark and a number are the line in the bundle before that many certificates of Kantel's: an account's upstream's is
// nothing to tell from another by. A program that reads the bundle passes over it.
const caMark = "# Kantel egress certificates: "

// caName is in each sandbox's own egress CA (egress.NewCA), which tells one that nothing marks: from before they were, or
// as update-ca-certificates wrote it.
const caName = "Kantel egress "

const (
	pemBegin = "-----BEGIN CERTIFICATE-----"
	pemEnd   = "-----END CERTIFICATE-----"
)

// caNames are what a certificate's base64 has where it has caName, by where that falls in it.
var caNames = func() (out [3]string) {
	for at := range out {
		encoded := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("\x00", at) + caName))
		out[at] = encoded[(8*at+5)/6 : 8*(at+len(caName))/6]
	}
	return out
}()

// splitBundle is a bundle's lines that aren't of Kantel's certificates, and those certificates.
func splitBundle(bundle string) (others string, ours []string) {
	var kept strings.Builder
	kept.Grow(len(bundle))
	var block []byte
	marked := 0
	inside := false
	for line := range strings.Lines(bundle) {
		text := strings.TrimRight(line, "\r\n")
		if n, ok := strings.CutPrefix(text, caMark); ok {
			marked = 0
			_, _ = fmt.Sscanf(n, "%d", &marked)
			continue
		}
		if text == pemBegin {
			inside = true
			block = block[:0]
		}
		if !inside {
			kept.WriteString(line)
			continue
		}
		block = append(block, line...)
		if text != pemEnd {
			continue
		}
		inside = false
		if cert := string(block); marked > 0 || namedKantel(cert) {
			ours = append(ours, strings.TrimSpace(cert))
			marked = max(0, marked-1)
		} else {
			kept.WriteString(cert)
		}
	}
	return kept.String(), ours
}

// namedKantel is read from the base64, as a bundle has more than a hundred to look at on every resume.
func namedKantel(cert string) bool {
	body := strings.ReplaceAll(cert, "\n", "")
	return slices.ContainsFunc(caNames[:], func(name string) bool { return strings.Contains(body, name) })
}

func certificates(text string) (out []string) {
	for _, part := range strings.SplitAfter(text, pemEnd) {
		if at := strings.Index(part, pemBegin); at >= 0 && strings.HasSuffix(part, pemEnd) {
			out = append(out, part[at:])
		}
	}
	return out
}

// egressCAHolds says whether a guest trusts want and no other of Kantel's already, so a resume needn't build the whole
// trust store again, about a second: file, what update-ca-certificates reads, is exactly it, and bundle, what programs
// read, has it whole. That tool writes the bundle last, so one without it (a build cut short, a package's or a user's own)
// is built again.
func egressCAHolds(file, bundle, want string) bool {
	installed, err := os.ReadFile(file)
	if want == "" {
		// Every certificate Kantel installs is there while the bundle has it.
		return errors.Is(err, os.ErrNotExist)
	}
	if err != nil || string(installed) != want {
		return false
	}
	trusted, err := os.ReadFile(bundle)
	if err != nil || !strings.Contains("\n"+string(trusted), "\n"+strings.TrimSpace(want)+"\n") {
		return false
	}
	_, ours := splitBundle(string(trusted))
	for _, cert := range ours {
		if !strings.Contains(want, cert) {
			return false
		}
	}
	return true
}

// setEgressCA has a guest trust want, which may be none, and no earlier certificate of Kantel's. rebuild is
// update-ca-certificates, which also keeps the links some programs look certificates up by: it writes the bundle from the
// certificates it knows, so what else was in the bundle is added again after it. It fails in an image without one.
func setEgressCA(file, bundle, want string, rebuild func() error) error {
	was, _ := os.ReadFile(file)
	before, err := os.ReadFile(bundle)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if want == "" {
		err = os.Remove(file)
	} else if err = os.MkdirAll(filepath.Dir(file), 0o755); err == nil {
		err = os.WriteFile(file, []byte(want), 0o644)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	others, _ := splitBundle(string(before))
	if err := writeBundle(bundle, others+markedCA(others, want)); err != nil {
		return err
	}
	if rebuild() != nil {
		return nil
	}
	built, err := os.ReadFile(bundle)
	if err != nil {
		return err
	}
	after := string(built)
	for _, cert := range certificates(others) {
		if !strings.Contains(after, cert) && !strings.Contains(string(was), cert) {
			after += cert + "\n"
		}
	}
	if after == string(built) {
		return nil
	}
	return writeBundle(bundle, after)
}

// markedCA is want as it goes after others in the bundle.
func markedCA(others, want string) string {
	if want == "" {
		return ""
	}
	out := fmt.Sprintf("%s%d\n%s\n", caMark, len(certificates(want)), strings.TrimSpace(want))
	if others != "" && !strings.HasSuffix(others, "\n") {
		return "\n" + out
	}
	return out
}

// writeBundle replaces the bundle whole, so no program reads half of one, where it is a link what that names.
func writeBundle(bundle, text string) error {
	if at, err := filepath.EvalSymlinks(bundle); err == nil {
		bundle = at
	}
	if err := os.MkdirAll(filepath.Dir(bundle), 0o755); err != nil {
		return err
	}
	tmp := bundle + ".kantel"
	if err := os.WriteFile(tmp, []byte(text), 0o644); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, bundle)
}

// EgressCAScript is setEgressCA for a guest that runs, whatever its image's guest agent: /bin/sh's, given what to do
// ("install", with the certificates on its stdin, or "remove"), EgressCAFile and SystemCABundle. What programs read has
// new certificates first of all, as the proxy intercepts already and the rest takes a second or more. It uses no tool an
// image may lack but mkdir, cat, mv and rm.
func EgressCAScript() string {
	return strings.NewReplacer("@MARK@", caMark, "@A@", caNames[0], "@B@", caNames[1], "@C@", caNames[2]).Replace(egressCAScript)
}

const egressCAScript = `set -ef
umask 022
IFS='
'
file=$2 bundle=$3
real=$(readlink -f "$bundle" 2>/dev/null) || real=$bundle
was=$(cat "$file" 2>/dev/null) || was=
before=$(cat "$bundle" 2>/dev/null) || before=
want=
if [ "$1" = install ]; then
	mkdir -p "${file%/*}" "${real%/*}"
	cat >"$file"
	want=$(cat "$file")
	printf '\n%s\n' "$want" >>"$real"
else
	rm -f "$file"
fi

# Prints the bundle $1 without Kantel's certificates. Given $2, only the certificates of it that aren't in $2.
others() {
	block= body= marked=0
	for line in $1; do
		case $line in
		'@MARK@'*) marked=${line##* } ;;
		'-----BEGIN CERTIFICATE-----'*) block=$line body= ;;
		'-----END CERTIFICATE-----'*)
			block="$block
$line"
			if [ "$marked" -gt 0 ]; then
				marked=$((marked - 1))
			else
				case $body in
				*'@A@'* | *'@B@'* | *'@C@'*) ;;
				*)
					case $2 in
					*"$block"*) ;;
					*) printf '%s\n' "$block" || return 1 ;;
					esac
					;;
				esac
			fi
			block=
			;;
		*)
			if [ -n "$block" ]; then
				block="$block
$line" body=$body$line
			elif [ -z "$2" ]; then
				printf '%s\n' "$line" || return 1
			fi
			;;
		esac
	done
}

count=0
for line in $want; do
	case $line in '-----BEGIN CERTIFICATE-----'*) count=$((count + 1)) ;; esac
done
if [ -n "$before$want" ]; then
	{
		others "$before" '' && if [ -n "$want" ]; then printf '%s\n%s\n' "@MARK@$count" "$want"; fi
	} >"$real.kantel" || {
		rm -f "$real.kantel"
		exit 1
	}
	mv "$real.kantel" "$real"
fi
if command -v update-ca-certificates >/dev/null; then
	update-ca-certificates
	built=$(cat "$bundle")
	missing=$(others "$before" "$built
$was")
	if [ -n "$missing" ]; then
		real=$(readlink -f "$bundle" 2>/dev/null) || real=$bundle
		printf '%s\n' "$built" "$missing" >"$real.kantel"
		mv "$real.kantel" "$real"
	fi
fi
`
