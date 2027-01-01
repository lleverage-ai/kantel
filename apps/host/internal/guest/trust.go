package guest

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// A guest trusts the egress certificates in force (Identity.CACert) and no earlier ones of Kantel's. They are in the file
// update-ca-certificates reads and in the bundle programs read, where whatever else is there stays. The guest agent sees
// to it (trustStore.set), at each boot and as the host asks it to while the guest runs (POST /trust). In a guest whose
// agent is from before that, the host does by a script (EgressCAScript), which takes the same steps.
//
// Which certificates in the bundle are Kantel's is kept in a record of their own. It has them before any is put in, and
// keeps those on their way out until they are, so whatever step fails, the next try knows which to take out.

// SystemCABundle is where Debian, Ubuntu and Alpine keep the trust store programs read.
const SystemCABundle = "/etc/ssl/certs/ca-certificates.crt"

// EgressCAFile is where the egress certificates are installed, for update-ca-certificates to read.
const EgressCAFile = "/usr/local/share/ca-certificates/kantel-egress.crt"

// EgressCARecord has the certificates Kantel put in the bundle that it may still hold, then, after othersToo, someone
// else's: those in EgressCAFile that were in the bundle before, which stay when Kantel has no more use for them, and while
// a change is under way all the bundle had, as update-ca-certificates may drop some. One in EgressCAFile that the record
// doesn't name was put there by a guest agent from before the record, so it is Kantel's.
const EgressCARecord = "/etc/kantel/egress-ca.record"

const othersToo = "# Not put there by Kantel"

// caName is in each sandbox's own egress CA (egress.NewCA), which tells one from before the record.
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

// namedKantel says whether any certificate in text is a sandbox's own egress CA. It is read from the base64, as a bundle has
// more than a hundred to look at on every resume.
func namedKantel(text string) bool {
	body := strings.ReplaceAll(text, "\n", "")
	return slices.ContainsFunc(caNames[:], func(name string) bool { return strings.Contains(body, name) })
}

func certificates(text string) (out []string) {
	for _, part := range strings.SplitAfter(text, pemEnd) {
		if at := strings.LastIndex(part, pemBegin); at >= 0 && strings.HasSuffix(part, pemEnd) {
			out = append(out, part[at:])
		}
	}
	return out
}

// trustStore is where a guest keeps EgressCAFile, SystemCABundle and EgressCARecord.
type trustStore struct{ file, bundle, record string }

// set has the guest trust want, which may be none, and no earlier certificate of Kantel's. It does nothing, and says so,
// where all three files agree already: the whole trust store takes about a second to build. rebuild is
// update-ca-certificates, which also keeps the links some programs look certificates up by. It writes the bundle from the
// certificates it knows, so what else was in the bundle is put back after it. An image without one has only the bundle.
// Programs trust want, and no others of Kantel's, from when rebuild is called.
func (s trustStore) set(want string, rebuild func() error) (changed bool, err error) {
	var texts [3]string
	for i, path := range []string{s.record, s.file, s.bundle} {
		raw, err := os.ReadFile(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return false, err
		}
		texts[i] = string(raw)
	}
	record, installed, before := texts[0], texts[1], texts[2]
	recorded, others, _ := strings.Cut(record, othersToo)
	ours := certificates(recorded)
	for _, cert := range certificates(installed) {
		if !strings.Contains(record, cert) {
			ours = append(ours, cert)
		}
	}
	// What the bundle lacks that it had: as it will be, which isn't to say a program can read it yet.
	restored := false
	for _, cert := range certificates(others) {
		if !strings.Contains(before, cert) && !slices.Contains(ours, cert) && !namedKantel(cert) {
			before, restored = withCertificates(before, []string{cert}), true
		}
	}
	var mine, theirs []string
	settled, rest := installed == want && !restored, before
	for _, cert := range certificates(want) {
		there := strings.Contains(before, cert)
		if there && !slices.Contains(ours, cert) && !namedKantel(cert) {
			theirs = append(theirs, cert)
		} else {
			mine = append(mine, cert)
		}
		settled = settled && there
		rest = strings.ReplaceAll(rest, cert, "")
	}
	if settled && record == recordOf(mine, theirs) && !namedKantel(rest) {
		return false, nil
	}

	if err := keepFile(s.record, recordOf(append(ours, mine...), certificates(before))); err != nil {
		return true, err
	}
	others = ""
	for _, part := range strings.SplitAfter(before, pemEnd) {
		between, _, _ := strings.Cut(part, pemBegin)
		others += between
		for _, cert := range certificates(part) {
			if !slices.Contains(ours, cert) && !namedKantel(cert) {
				others += cert
			}
		}
	}
	if before != "" || len(mine) > 0 {
		if err := replaceFile(s.bundle, withCertificates(others, mine)); err != nil {
			return true, err
		}
	}
	if err := keepFile(s.file, want); err != nil {
		return true, err
	}
	if err := rebuild(); err == nil {
		built, err := os.ReadFile(s.bundle)
		if err != nil {
			return true, err
		}
		var missing []string
		for _, cert := range append(certificates(others), certificates(want)...) {
			if !strings.Contains(string(built), cert) {
				missing = append(missing, cert)
			}
		}
		if len(missing) > 0 {
			if err := replaceFile(s.bundle, withCertificates(string(built), missing)); err != nil {
				return true, err
			}
		}
	} else if !errors.Is(err, exec.ErrNotFound) {
		return true, err
	}
	return true, keepFile(s.record, recordOf(mine, theirs))
}

func recordOf(ours, theirs []string) string {
	if len(ours)+len(theirs) == 0 {
		return ""
	}
	return strings.Join(ours, "\n") + "\n" + othersToo + "\n" + strings.Join(theirs, "\n") + "\n"
}

func withCertificates(bundle string, certs []string) string {
	if bundle != "" && !strings.HasSuffix(bundle, "\n") {
		bundle += "\n"
	}
	for _, cert := range certs {
		bundle += cert + "\n"
	}
	return bundle
}

// keepFile is replaceFile for one that there is only with something in it.
func keepFile(path, text string) error {
	if text != "" {
		return replaceFile(path, text)
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// replaceFile writes a file whole, so nothing reads half of one and a full disk leaves it as it was; where it is a link,
// what that names.
func replaceFile(path, text string) error {
	if at, err := filepath.EvalSymlinks(path); err == nil {
		path = at
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".kantel"
	err := os.WriteFile(tmp, []byte(text), 0o644)
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		_ = os.Remove(tmp)
	}
	return err
}

// TrustRequest is POST /trust's body: the certificates a running guest is to trust (PEM), in place of any earlier ones of
// Kantel's. Empty is none.
type TrustRequest struct {
	CACert string `json:"caCert"`
}

// TrustEvent is one line of POST /trust's answer: Trusted once programs that read the bundle trust the certificates, and
// no others of Kantel's, and then, as the rest of the trust store takes a second or more to build, Done or Error.
type TrustEvent struct {
	Trusted bool   `json:"trusted,omitempty"`
	Done    bool   `json:"done,omitempty"`
	Error   string `json:"error,omitempty"`
}

// trustLimit is the longest a guest's update-ca-certificates may take while it runs.
const trustLimit = time.Minute

// setTrust is POST /trust. The host closing the request, or its next change, ends the slow part, and leaves the change
// unfinished for the next to make good.
func (s *Server) setTrust(w http.ResponseWriter, r *http.Request) {
	var req TrustRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		fail(w, 400, err)
		return
	}
	// The rest of the body read, so the server notices the host closing the request.
	_, _ = io.Copy(io.Discard, r.Body)
	w.Header().Set("content-type", "application/x-ndjson")
	say := func(event TrustEvent) {
		_ = json.NewEncoder(w).Encode(event)
		_ = http.NewResponseController(w).Flush()
	}
	_, err := s.trust.set(req.CACert, func() error {
		say(TrustEvent{Trusted: true})
		return s.rebuildTrust(r.Context())
	})
	if err != nil {
		say(TrustEvent{Error: err.Error()})
		return
	}
	say(TrustEvent{Done: true})
}

// rebuildTrust runs update-ca-certificates as the host's commands run, so it ends with ctx, and all it started with it.
func (s *Server) rebuildTrust(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, trustLimit)
	defer cancel()
	cmd, err := s.buildCommand(ctx, &ExecRequest{Argv: []string{s.trustTool}, Cwd: "/", User: "root"})
	if err != nil {
		return err
	}
	var said lastSaid
	cmd.Stdout, cmd.Stderr = &said, &said
	if err := cmd.Run(); errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("%s took longer than %s: %s", s.trustTool, trustLimit, said.text())
	} else if err != nil {
		return fmt.Errorf("%s: %w: %s", s.trustTool, err, said.text())
	}
	return nil
}

// lastSaid keeps the end of what a command prints, where it says what went wrong.
type lastSaid []byte

func (l *lastSaid) Write(p []byte) (int, error) {
	*l = append(*l, p...)
	*l = slices.Delete(*l, 0, max(0, len(*l)-1000))
	return len(p), nil
}

func (l *lastSaid) text() string { return strings.TrimSpace(strings.ToValidUTF8(string(*l), "")) }

// EgressCAScript is trustStore.set for a guest whose agent has no POST /trust: /bin/sh's, given what to do
// ("install", with the certificates on its stdin, or "remove"), EgressCAFile, SystemCABundle and EgressCARecord. Programs
// have new certificates first of all, as the proxy intercepts already and the rest takes a second or more: it prints
// EgressCATrusted once they do. It uses no tool an image may lack but mkdir, cat, mv and rm.
func EgressCAScript() string {
	return strings.NewReplacer("@OTHERS@", othersToo, "@TRUSTED@", EgressCATrusted, "@A@", caNames[0], "@B@", caNames[1], "@C@", caNames[2]).Replace(egressCAScript)
}

// EgressCATrusted is what EgressCAScript prints once programs that read the bundle trust the certificates, and no others
// of Kantel's.
const EgressCATrusted = "kantel: trusted"

const egressCAScript = `set -ef
umask 022
nl='
'
IFS=$nl
file=$2 bundle=$3 record=$4

text() { if [ -e "$1" ]; then cat "$1"; fi; }

# Replaces $1 whole with stdin.
put() {
	at=$(readlink -f "$1" 2>/dev/null) || at=$1
	{ cat >"$at.kantel" && mv "$at.kantel" "$at"; } || {
		rm -f "$at.kantel"
		return 1
	}
}

# Prints the certificates of $1 that aren't in $2, nor, given $3, named as Kantel's. Given "all", the lines between too.
only() {
	block= body=
	for line in $1; do
		case $line in
		'-----BEGIN CERTIFICATE-----'*) block=$line body= ;;
		'-----END CERTIFICATE-----'*)
			block=$block$nl$line
			case $2 in
			*"$block"*) ;;
			*)
				case $body in
				*'@A@'* | *'@B@'* | *'@C@'*) [ -n "$3" ] || printf '%s\n' "$block" ;;
				*) printf '%s\n' "$block" ;;
				esac
				;;
			esac
			block=
			;;
		*)
			if [ -n "$block" ]; then
				block=$block$nl$line body=$body$line
			elif [ "$3" = all ]; then
				printf '%s\n' "$line"
			fi
			;;
		esac
	done
}

# Whether any certificate of $1 may be named as Kantel's: read from all of it at once, as only takes a line at a time.
named() {
	case $(
		set -- $1
		IFS=
		printf %s "$*"
	) in
	*'@A@'* | *'@B@'* | *'@C@'*) ;;
	*) return 1 ;;
	esac
}

note() {
	if [ -n "$1$2" ]; then printf '%s\n' "$1" '@OTHERS@' "$2" | put "$record"; else rm -f "$record"; fi
}

mkdir -p "${file%/*}" "${bundle%/*}" "${record%/*}"
want=
if [ "$1" = install ]; then want=$(cat && echo .) && want=${want%.}; fi
recorded=$(text "$record")
installed=$(text "$file")
ours=${recorded%%'@OTHERS@'*}$(only "$installed" "$recorded")
before=$(text "$bundle")
lost=$(only "${recorded#*'@OTHERS@'}" "$before$nl$ours" named)
if [ -n "$lost" ]; then before=$before$nl$lost; fi
fresh=$(only "$want" "$before")
theirs=$(only "$want" "$fresh$nl$ours" named)
mine=$(only "$want" "$theirs")

note "$ours$nl$mine" "${recorded#*'@OTHERS@'}$nl$theirs"
if [ -n "$fresh" ]; then printf '%s\n' "$before" "$fresh" | put "$bundle"; fi
# The rest takes longer, and may drop some that aren't Kantel's.
note "$ours$nl$mine" "$before"
if [ -n "$want" ]; then printf %s "$want" | put "$file"; else rm -f "$file"; fi
# A bundle with nothing of Kantel's in it, and nothing lost, is as it should be already.
others=$before
case $ours$lost in
*-----BEGIN*) others= ;;
*) if named "$before"; then others=; fi ;;
esac
if [ -z "$others" ]; then
	others=$(only "$before" "$ours" all)
	if [ -n "$before$mine" ]; then printf '%s\n' "$others" "$mine" | put "$bundle"; fi
fi
echo '@TRUSTED@'
if command -v update-ca-certificates >/dev/null; then
	update-ca-certificates
	built=$(text "$bundle")
	missing=$(only "$others$nl$want" "$built")
	if [ -n "$missing" ]; then printf '%s\n' "$built" "$missing" | put "$bundle"; fi
fi
note "$mine" "$theirs"
`
