package agent

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// slowGuest is a tier whose guests answer nothing until they are told to (answer), or the call is cut off.
type slowGuest struct {
	*lifecycleTier

	mu      sync.Mutex
	answers chan struct{}
	// asked has one for each time a guest is asked something; at and most are how many are at work now, and were at once.
	asked    chan string
	at, most int
	env      map[string]string
	key      *proto.GitSigning
	toldKey  string
	// failEnv is how many writes of a guest's env file fail before they work, and envFile the last that did.
	failEnv int
	envFile string
	// prints is where what the latest command prints goes.
	prints func(stdout, stderr string)
}

func newSlowGuest() *slowGuest {
	return &slowGuest{lifecycleTier: newLifecycleTier(), answers: make(chan struct{}), asked: make(chan string, 100)}
}

// wait is a guest at work on what, until it answers.
func (f *slowGuest) wait(ctx context.Context, what string) error {
	f.mu.Lock()
	f.at++
	f.most = max(f.most, f.at)
	answers := f.answers
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		f.at--
		f.mu.Unlock()
	}()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	f.asked <- what
	select {
	case <-answers:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// atOnce is the most a guest was at work on at once.
func (f *slowGuest) atOnce() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.most
}

// answer has every guest answer at once, from now on.
func (f *slowGuest) answer() { close(f.answers) }

func (f *slowGuest) Exec(ctx context.Context, p proto.ExecParams, on func(string, string)) (proto.ExecResult, error) {
	stdin, _ := base64.StdEncoding.DecodeString(p.Stdin)
	f.mu.Lock()
	f.prints = on
	f.mu.Unlock()
	if err := f.wait(ctx, string(stdin)); err != nil {
		return proto.ExecResult{}, err
	}
	if slices.Contains(p.Argv, envWriteScript) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.failEnv > 0 {
			f.failEnv--
			return proto.ExecResult{ExitCode: 1, Stderr: "no space left on device"}, nil
		}
		f.envFile = string(stdin)
	}
	return f.lifecycleTier.Exec(ctx, p, on)
}

func (f *slowGuest) failEnvs(times int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failEnv = times
}

// toldEnv is a guest's env file, as last written.
func (f *slowGuest) toldEnv() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.envFile
}

func (f *slowGuest) SetEnv(_ string, env map[string]string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.env = maps.Clone(env)
	return nil
}

func (f *slowGuest) EnvOf(string) (map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return maps.Clone(f.env), nil
}

func (f *slowGuest) SetSigning(_ string, cfg *proto.GitSigning, _ int64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.key = cfg
	return nil
}

func (f *slowGuest) TellSigning(ctx context.Context, _ string) error {
	f.mu.Lock()
	key := ""
	if f.key != nil {
		key = f.key.KeyID
	}
	f.mu.Unlock()
	if err := f.wait(ctx, key); err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.toldKey = key
	return nil
}

// soon is what work answers, which waits for no guest.
func soon[T any](t *testing.T, what string, work func() T) T {
	t.Helper()
	out := make(chan T, 1)
	go func() { out <- work() }()
	select {
	case v := <-out:
		return v
	case <-time.After(5 * time.Second):
		t.Fatalf("%s waited for the guest", what)
		panic("unreachable")
	}
}

func eventually(t *testing.T, what string, is func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !is(); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("never: %s", what)
		}
	}
}

// slowHost is a host with sbx_1 running in a guest that is slow, and call makes a call to it, answered on the channel.
func slowHost(t *testing.T) (*Host, *slowGuest, func(method string, params any) <-chan error) {
	t.Helper()
	tier := newSlowGuest()
	h := newLifecycleHost(t, tier.lifecycleTier)
	for name := range h.tiers {
		h.tiers[name] = tier
	}
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	return h, tier, func(method string, params any) <-chan error {
		out := make(chan error, 1)
		raw, _ := json.Marshal(params)
		go func() {
			_, err := h.Call(context.Background(), method, raw, nil)
			out <- err
		}()
		return out
	}
}

func rules(revision int64, hosts ...string) proto.ResumeParams {
	e := protectedEgress(1, hosts...)
	e.Revision = revision
	return proto.ResumeParams{SandboxID: "sbx_1", Egress: e, Revision: revision}
}

// certificates are those of the egress a sandbox has now.
func certificates(tier *slowGuest, id string) string {
	if e, _ := tier.EgressOf(id); e != nil {
		return e.CACert
	}
	return ""
}

// New rules are in force while the guest is still at work on an earlier change's certificates, or on their own; an older
// change is passed over as ever; and what the guest is confirmed to trust, one change at a time, is what is in force at
// the end.
func TestNewRulesWaitForNothingInTheGuest(t *testing.T) {
	deny := rules(30, "a.example.com")
	deny.Egress.Grants = []proto.Grant{{Action: "deny", Host: "evil.example", Rule: "deny evil.example"}}
	for name, then := range map[string][]proto.ResumeParams{
		"a rule that needs no other certificate": {deny},
		"another certificate":                    {rules(30, "b.example.com")},
		"another, and the first's again":         {rules(30, "b.example.com"), rules(40, "a.example.com")},
		"none any more":                          {{SandboxID: "sbx_1", Revision: 30}},
	} {
		t.Run(name, func(t *testing.T) {
			h, tier, send := slowHost(t)
			answers := []<-chan error{send(proto.MethodEgress, rules(20, "a.example.com"))}
			given := <-tier.asked
			for _, p := range then {
				answers = append(answers, send(proto.MethodEgress, p))
				eventually(t, "the new rules", func() bool {
					e, _ := tier.EgressOf("sbx_1")
					return p.Egress == nil && e == nil || p.Egress != nil && e != nil && e.Revision == p.Revision && len(e.Grants) == len(p.Egress.Grants)
				})
			}
			if err := soon(t, "an older change", func() error { return <-send(proto.MethodEgress, rules(10, "old.example.com")) }); err != nil {
				t.Fatal(err)
			}
			if e, _ := tier.EgressOf("sbx_1"); e != nil && e.Revision == 10 {
				t.Fatal("an older change was taken")
			}
			for _, a := range answers {
				select {
				case err := <-a:
					t.Fatalf("answered before the guest trusted its certificates: %v", err)
				default:
				}
			}
			if h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) || h.cas.Holds("sbx_1", given) {
				t.Fatal("confirmed before the guest answered")
			}
			if certificates(tier, "sbx_1") != given {
				// The guest is given what is in force at once, whatever it was still at, and nothing is confirmed.
				for soon(t, "what is in force", func() string { return <-tier.asked }) != certificates(tier, "sbx_1") {
				}
				if h.cas.Holds("sbx_1", given) {
					t.Fatal("confirmed for certificates no longer in force")
				}
			}
			tier.answer()
			for _, a := range answers {
				if err := soon(t, "an answer", func() error { return <-a }); err != nil {
					t.Fatal(err)
				}
			}
			if !h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) || tier.atOnce() != 1 {
				t.Fatalf("confirmed %v, with %d changes at once in the guest", h.cas.Holds("sbx_1", certificates(tier, "sbx_1")), tier.atOnce())
			}
		})
	}
}

// A stop, a recovery, a start, a fork and a delete don't wait for what the host does in a guest. What they cut off is never
// taken as done, and is done again in the guest that runs then, the fork's too.
func TestNoLifecycleChangeWaitsForTheGuest(t *testing.T) {
	stop := func(send func(string, any) <-chan error) error {
		return <-send(proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"})
	}
	start := func(p proto.ResumeParams) func(func(string, any) <-chan error) error {
		p.SandboxID = "sbx_1"
		return func(send func(string, any) <-chan error) error { return <-send(proto.MethodResume, p) }
	}
	for name, steps := range map[string][]func(func(string, any) <-chan error) error{
		"a stop and a start":              {stop, start(proto.ResumeParams{})},
		"a stop and a start with its own": {stop, start(rules(30, "b.example.com"))},
		"a stop and a start with none":    {stop, start(proto.ResumeParams{Revision: 30})},
		"a recovery":                      {start(proto.ResumeParams{Reset: true})},
		"a fork": {func(send func(string, any) <-chan error) error {
			return <-send(proto.MethodFork, proto.ForkParams{SandboxID: "sbx_1", NewID: "sbx_2"})
		}},
		"a stop, and a fork of it as it is, then": {stop, func(send func(string, any) <-chan error) error {
			return <-send(proto.MethodFork, proto.ForkParams{SandboxID: "sbx_1", NewID: "sbx_2", Revision: 1})
		}, start(proto.ResumeParams{})},
	} {
		t.Run(name, func(t *testing.T) {
			h, tier, send := slowHost(t)
			first := send(proto.MethodEgress, rules(20, "a.example.com"))
			given := <-tier.asked
			for _, step := range steps {
				if err := soon(t, name, func() error { return step(send) }); err != nil {
					t.Fatal(err)
				}
			}
			if h.cas.Holds("sbx_1", given) || h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) {
				t.Fatal("what was cut off is taken as done")
			}
			soon(t, "the work again", func() string { return <-tier.asked })
			tier.answer()
			if err := soon(t, "the first change", func() error { return <-first }); err != nil {
				t.Fatal(err)
			}
			for _, id := range []string{"sbx_1", "sbx_2"} {
				if tier.Has(id) {
					eventually(t, id+" trusts what is in force", func() bool { return h.cas.Holds(id, certificates(tier, id)) })
				}
			}
			if tier.atOnce() > 2 || tier.atOnce() > 1 && !tier.Has("sbx_2") {
				t.Fatalf("%d changes at once in a guest", tier.atOnce())
			}
		})
	}

	h, tier, send := slowHost(t)
	first := send(proto.MethodEgress, rules(20, "a.example.com"))
	<-tier.asked
	if err := soon(t, "a delete", func() error { return <-send(proto.MethodDelete, proto.SandboxRef{SandboxID: "sbx_1"}) }); err != nil {
		t.Fatal(err)
	}
	var perr *proto.Error
	if err := soon(t, "the change", func() error { return <-first }); !errors.As(err, &perr) || perr.Code != proto.ErrNotFound {
		t.Fatalf("a deleted sandbox's change: %v", err)
	}
	if left, err := os.ReadDir(h.cfg.Root + "/egress-ca"); err != nil || len(left) != 0 {
		t.Fatalf("left of a deleted sandbox: %v (%v)", left, err)
	}
}

// A guest the host was at work in as it stopped is known to be unfinished by the next run of the host, which finishes it,
// whether or not the change is sent again.
func TestAHostThatRestartsFinishesWhatItWasDoingInAGuest(t *testing.T) {
	for _, sentAgain := range []bool{false, true} {
		h, tier, send := slowHost(t)
		first := send(proto.MethodEgress, rules(20, "a.example.com"))
		<-tier.asked
		next := newLifecycleHost(t, tier.lifecycleTier)
		next.cfg, next.tiers, next.cas = h.cfg, h.tiers, egress.NewCAStore(h.cfg.Root+"/egress-ca")
		if next.cas.Holds("sbx_1", certificates(tier, "sbx_1")) {
			t.Fatal("unfinished work is taken as done by the next run")
		}
		h.cutInGuest("sbx_1")
		tier.answer()
		if sentAgain {
			if err := call(t, next, proto.MethodEgress, rules(20, "a.example.com")); err != nil {
				t.Fatal(err)
			}
		} else {
			next.finishInGuest("sbx_1", 0)
		}
		eventually(t, "the guest trusts what is in force", func() bool { return next.cas.Holds("sbx_1", certificates(tier, "sbx_1")) })
		// The last run is at nothing by the time its directory goes.
		if err := soon(t, "the last run's answer", func() error { return <-first }); err != nil {
			t.Fatal(err)
		}
	}
}

// A sandbox's env and its signing key change on the host without waiting for the guest too, which has the last of each once
// it answers; and a stop cuts them off.
func TestEnvAndSigningDontHoldUpTheSandbox(t *testing.T) {
	env := func(v string) (string, any) {
		return proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1", Env: map[string]string{"A": v}}
	}
	key := func(v string) (string, any) {
		version := int64(len(v))
		return proto.MethodSigning, proto.SigningParams{SandboxID: "sbx_1", Signing: &proto.GitSigning{Format: "ssh", KeyID: v, Version: version}, Version: version}
	}
	for name, change := range map[string]func(string) (string, any){"env": env, "signing": key} {
		for _, stopped := range []bool{false, true} {
			h, tier, send := slowHost(t)
			h.envFetch = func(context.Context, string) (map[string]string, error) {
				return nil, &proto.Error{Code: proto.ErrUnsupported, Message: "Kantel answers no env.fetch call"}
			}
			answers := []<-chan error{send(change("k"))}
			<-tier.asked
			answers = append(answers, send(change("kk")))
			eventually(t, "the "+name+" on the host", func() bool {
				tier.mu.Lock()
				defer tier.mu.Unlock()
				return tier.env["A"] == "kk" || tier.key != nil && tier.key.KeyID == "kk"
			})
			rulesSent := send(proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: &proto.Egress{Mode: "none"}})
			if err := soon(t, "a rule change", func() error { return <-rulesSent }); err != nil {
				t.Fatal(err)
			}
			if stopped {
				if err := soon(t, "a stop", func() error { return <-send(proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}) }); err != nil {
					t.Fatal(err)
				}
			} else {
				tier.answer()
			}
			for _, a := range answers {
				if err := soon(t, "an answer", func() error { return <-a }); err != nil {
					t.Fatalf("%s: %v", name, err)
				}
			}
			if stopped {
				continue
			}
			tier.lifecycleTier.mu.Lock()
			last := tier.toldKey
			if n := len(tier.execs); n > 0 {
				raw, _ := base64.StdEncoding.DecodeString(tier.execs[n-1].Stdin)
				last = string(raw)
			}
			tier.lifecycleTier.mu.Unlock()
			if !strings.Contains(last, "kk") || tier.atOnce() != 1 {
				t.Errorf("%s: the guest has %q, told %d at once", name, last, tier.atOnce())
			}
		}
	}
}

// An env or a signing key cut off by a fork, or by a stop that keeps the memory, is told again once that guest runs, and the
// fork's: a guest agent that doesn't end what it was at may write it after its identity.
func TestWhatIsCutOffIsToldAgain(t *testing.T) {
	for name, then := range map[string][]func(send func(string, any) <-chan error) error{
		"a fork": {func(send func(string, any) <-chan error) error {
			return <-send(proto.MethodFork, proto.ForkParams{SandboxID: "sbx_1", NewID: "sbx_2"})
		}},
		"a pause and a resume": {func(send func(string, any) <-chan error) error {
			return <-send(proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"})
		}, func(send func(string, any) <-chan error) error {
			return <-send(proto.MethodResume, proto.ResumeParams{SandboxID: "sbx_1"})
		}},
	} {
		h, tier, send := slowHost(t)
		change := send(proto.MethodSigning, proto.SigningParams{SandboxID: "sbx_1", Signing: &proto.GitSigning{Format: "ssh", KeyID: "k", Version: 1}, Version: 1})
		<-tier.asked
		for _, step := range then {
			if err := soon(t, name, func() error { return step(send) }); err != nil {
				t.Fatal(err)
			}
		}
		tier.answer()
		if err := soon(t, "the change", func() error { return <-change }); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"sbx_1", "sbx_2"} {
			if !tier.Has(id) {
				continue
			}
			if again := soon(t, name+": "+id, func() string { return <-tier.asked }); again != "k" {
				t.Fatalf("%s: told %q again", name, again)
			}
		}
		eventually(t, name+": nothing left to tell", func() bool { return len(h.unfinished("sbx_1"))+len(h.unfinished("sbx_2")) == 0 })
	}
}

// A guest that took its certificates is asked again, by the host itself, where that couldn't be recorded.
func TestATrustThatCantBeRecordedIsMadeAgain(t *testing.T) {
	defer func(d time.Duration) { tellAgain = d }(tellAgain)
	tellAgain = 5 * time.Millisecond
	h, tier, calls := slowHost(t)
	answer := calls(proto.MethodEgress, rules(20, "a.example.com"))
	<-tier.asked
	inTheWay := h.cfg.Root + "/egress-ca/sbx_1.guest.tmp"
	if err := os.Mkdir(inTheWay, 0o700); err != nil {
		t.Fatal(err)
	}
	tier.answer()
	if err := <-answer; err == nil {
		t.Fatal("what couldn't be recorded was answered as done")
	}
	if err := os.Remove(inTheWay); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the guest is known to trust them", func() bool { return h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) })
}

// A change is said to be taken once its rules are in force and only the guest is left, and not where nothing is. A guest that
// then fails is given its certificates again by the host itself, until it takes them, with nothing sent again.
func TestAChangeIsSaidToBeTakenBeforeItsGuestAnswers(t *testing.T) {
	defer func(d time.Duration) { tellAgain = d }(tellAgain)
	tellAgain = 5 * time.Millisecond
	h, tier, _ := slowHost(t)
	tier.failExecs = 2
	change := func(p proto.ResumeParams) (<-chan string, <-chan error) {
		taken, answer := make(chan string, 9), make(chan error, 1)
		raw, _ := json.Marshal(p)
		go func() {
			_, err := h.Call(context.Background(), proto.MethodEgress, raw, func(e proto.Event) {
				if in, _ := tier.EgressOf("sbx_1"); in != nil && in.Revision == p.Revision {
					taken <- e.Kind
				}
			})
			answer <- err
		}()
		return taken, answer
	}
	taken, answer := change(rules(20, "a.example.com"))
	if kind := soon(t, "the word that it is taken", func() string { return <-taken }); kind != proto.EventTaken {
		t.Fatal(kind)
	}
	select {
	case err := <-answer:
		t.Fatalf("answered before its guest: %v", err)
	default:
	}
	tier.answer()
	if err := <-answer; err == nil {
		t.Fatal("a guest that failed was taken to trust its certificates")
	}
	eventually(t, "the guest trusts them, asked again", func() bool { return h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) })
	taken, answer = change(rules(30, "a.example.com"))
	if err := <-answer; err != nil || len(taken) != 0 || tier.execCount() != 3 {
		t.Fatalf("a change with nothing for its guest: %v, %d said, %d execs", err, len(taken), tier.execCount())
	}
}

// Each thing a guest is still to be told is asked of it again until it has it, whatever became of the others: one that
// fails neither loses its next try to another that worked, nor keeps another from being told.
func TestEachThingAGuestIsToBeToldIsToldUntilItHasIt(t *testing.T) {
	defer func(d time.Duration) { tellAgain = d }(tellAgain)
	tellAgain = 5 * time.Millisecond
	h, tier, send := slowHost(t)
	h.envFetch = func(context.Context, string) (map[string]string, error) { return map[string]string{"A": "new"}, nil }
	rulesSent := send(proto.MethodEgress, rules(20, "a.example.com"))
	<-tier.asked
	_ = send(proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1"})
	_ = send(proto.MethodSigning, proto.SigningParams{SandboxID: "sbx_1", Signing: &proto.GitSigning{Format: "ssh", KeyID: "key", Version: 1}, Version: 1})
	eventually(t, "all three left to tell", func() bool { return len(h.unfinished("sbx_1")) == 3 })
	if err := soon(t, "a stop", func() error { return <-send(proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}) }); err != nil {
		t.Fatal(err)
	}
	if err := <-rulesSent; err != nil {
		t.Fatal(err)
	}
	tier.failEnvs(2)
	if err := <-send(proto.MethodResume, proto.ResumeParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	tier.answer()
	eventually(t, "the guest trusts what is in force", func() bool { return h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) })
	eventually(t, "the guest has its env", func() bool { return strings.Contains(tier.toldEnv(), "new") && h.untold("sbx_1", toldEnv) == "" })
}

// An env and a signing key the host was telling a guest of as it stopped are told by the next run of the host, each for as
// long as it fails and whether or not the other does, and then nothing is left of them. What is kept for that holds neither, and goes with the sandbox.
func TestAHostThatRestartsTellsAGuestWhatItHadYetTo(t *testing.T) {
	defer func(d time.Duration) { tellAgain = d }(tellAgain)
	tellAgain = 5 * time.Millisecond
	h, tier, send := slowHost(t)
	h.envFetch = func(context.Context, string) (map[string]string, error) {
		return map[string]string{"A": "kph_new"}, nil
	}
	_ = send(proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1"})
	<-tier.asked
	_ = send(proto.MethodSigning, proto.SigningParams{SandboxID: "sbx_1", Signing: &proto.GitSigning{Format: "ssh", KeyID: "key", PublicKey: "ssh-key", Version: 1}, Version: 1})
	eventually(t, "both left to tell", func() bool { return len(h.unfinished("sbx_1")) == 2 })
	kept := func() (files []string) {
		left, err := os.ReadDir(h.cfg.Root + "/untold")
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range left {
			files = append(files, f.Name())
			if raw, _ := os.ReadFile(h.cfg.Root + "/untold/" + f.Name()); strings.Contains(string(raw), "key") || strings.Contains(string(raw), "kph_") {
				t.Fatalf("%s holds what was changed: %s", f.Name(), raw)
			}
		}
		return files
	}
	if files := kept(); len(files) != 2 {
		t.Fatalf("kept %v", files)
	}

	next := newLifecycleHost(t, tier.lifecycleTier)
	next.cfg, next.tiers = h.cfg, h.tiers
	// The last run is never answered, as if it had gone.
	tier.mu.Lock()
	tier.answers = make(chan struct{})
	tier.mu.Unlock()
	tier.answer()
	tier.failEnvs(1_000_000)
	next.finishInGuest("sbx_1", 0)
	eventually(t, "the guest has its key", func() bool { return len(next.unfinished("sbx_1")) == 1 })
	tier.failEnvs(0)
	eventually(t, "the guest has its env", func() bool { return strings.Contains(tier.toldEnv(), "kph_new") })
	eventually(t, "nothing left to tell", func() bool { left, _ := os.ReadDir(next.cfg.Root + "/untold"); return len(left) == 0 })

	for _, what := range []string{toldEnv, toldSigning} {
		if err := next.leaveUntold("sbx_1", what); err != nil {
			t.Fatal(err)
		}
	}
	if err := call(t, next, proto.MethodDelete, proto.SandboxRef{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	if left, err := os.ReadDir(next.cfg.Root + "/untold"); err != nil || len(left) != 0 {
		t.Fatalf("left of a deleted sandbox: %v (%v)", left, err)
	}
}

// A change made while an earlier one is being told is told too, and is still to be until it has been.
func TestAnEarlierChangeToldLeavesALaterOneToTell(t *testing.T) {
	h, tier, send := slowHost(t)
	value := "one"
	h.envFetch = func(context.Context, string) (map[string]string, error) { return map[string]string{"A": value}, nil }
	first := send(proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1"})
	<-tier.asked
	value = "two"
	second := send(proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1"})
	eventually(t, "the second on the host", func() bool { env, _ := tier.EnvOf("sbx_1"); return env["A"] == "two" })
	tier.answers <- struct{}{}
	if told := soon(t, "the second", func() string { return <-tier.asked }); !strings.Contains(told, "two") {
		t.Fatalf("told %q next", told)
	}
	if h.untold("sbx_1", toldEnv) == "" {
		t.Fatal("the first's telling was taken for the second's")
	}
	tier.answer()
	for _, a := range []<-chan error{first, second} {
		if err := soon(t, "an answer", func() error { return <-a }); err != nil {
			t.Fatal(err)
		}
	}
	if h.untold("sbx_1", toldEnv) != "" || !strings.Contains(tier.toldEnv(), "two") {
		t.Fatalf("the guest has %q", tier.toldEnv())
	}
}

// A guest at work on earlier certificates is given later ones at once, however often they change, and ends with the last,
// which both the earlier change's caller and the later's are answered by. A change that brings none ends nothing, nor does
// any change what the guest is told of something else.
func TestLaterCertificatesDontWaitForEarlierOnes(t *testing.T) {
	h, tier, send := slowHost(t)
	answers := []<-chan error{send(proto.MethodEgress, rules(20, "a.example.com"))}
	<-tier.asked
	for i := range int64(5) {
		answers = append(answers, send(proto.MethodEgress, rules(30+i, string('b'+rune(i))+".example.com")))
		given := soon(t, "the later certificates", func() string { return <-tier.asked })
		if given != certificates(tier, "sbx_1") || tier.atOnce() != 1 {
			t.Fatalf("given other certificates than those in force, by %d at once", tier.atOnce())
		}
	}
	deny := rules(50, "f.example.com")
	deny.Egress.Grants = []proto.Grant{{Action: "deny", Host: "evil.example", Rule: "deny evil.example"}}
	answers = append(answers, send(proto.MethodEgress, deny))
	eventually(t, "the rule in force", func() bool { e, _ := tier.EgressOf("sbx_1"); return e.Revision == 50 })
	select {
	case <-tier.asked:
		t.Fatal("the guest was asked again for the certificates it was at")
	case <-time.After(50 * time.Millisecond):
	}
	tier.answer()
	for _, a := range answers {
		if err := soon(t, "an answer", func() error { return <-a }); err != nil {
			t.Fatal(err)
		}
	}
	if !h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) || tier.execCount() != 1 {
		t.Fatalf("confirmed: %v, after %d that ran to their end", h.cas.Holds("sbx_1", certificates(tier, "sbx_1")), tier.execCount())
	}

	h, tier, send = slowHost(t)
	h.envFetch = func(context.Context, string) (map[string]string, error) { return map[string]string{"A": "new"}, nil }
	env := send(proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1"})
	<-tier.asked
	changed := send(proto.MethodEgress, rules(20, "a.example.com"))
	eventually(t, "the certificates in force", func() bool { return certificates(tier, "sbx_1") != "" })
	select {
	case <-tier.asked:
		t.Fatal("new certificates ended the writing of an env")
	case <-time.After(50 * time.Millisecond):
	}
	tier.answer()
	for _, a := range []<-chan error{env, changed} {
		if err := soon(t, "an answer", func() error { return <-a }); err != nil {
			t.Fatal(err)
		}
	}
}

// An env and a signing key wait for no certificates, which take a guest many seconds: they cut those off, or go before
// them where both are new, and the certificates are seen to after. One that fails holds up neither the certificates nor
// their caller.
func TestAnEnvAndAKeyGoBeforeCertificates(t *testing.T) {
	signing := proto.SigningParams{SandboxID: "sbx_1", Signing: &proto.GitSigning{Format: "ssh", KeyID: "key", Version: 1}, Version: 1}
	for name, fails := range map[string]bool{"each taken": false, "an env that can't be written": true} {
		t.Run(name, func(t *testing.T) {
			h, tier, send := slowHost(t)
			h.envFetch = func(context.Context, string) (map[string]string, error) { return map[string]string{"A": "new"}, nil }
			next := func(what string) string { return soon(t, what, func() string { return <-tier.asked }) }
			trusted := send(proto.MethodEgress, rules(20, "a.example.com"))
			certs := next("the certificates")
			if fails {
				tier.failEnvs(1000)
			}
			env := send(proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1"})
			if told := next("the env"); !strings.Contains(told, "new") {
				t.Fatalf("told %q before its env", told)
			}
			// The key comes while the guest is at the env, which it doesn't cut off.
			key := send(proto.MethodSigning, signing)
			eventually(t, "the key left to tell", func() bool { return h.untold("sbx_1", toldSigning) != "" })
			tier.answers <- struct{}{}
			if told := next("the key"); told != "key" {
				t.Fatalf("told %q before its key", told)
			}
			tier.answers <- struct{}{}
			if told := next("the certificates again"); told != certs {
				t.Fatalf("told %q, not the certificates", told)
			}
			tier.answer()
			for what, a := range map[string]<-chan error{"the certificates": trusted, "the key": key} {
				if err := soon(t, what, func() error { return <-a }); err != nil {
					t.Fatalf("%s: %v", what, err)
				}
			}
			if err := soon(t, "the env", func() error { return <-env }); (err != nil) != fails {
				t.Fatalf("the env: %v", err)
			}
			if !h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) || tier.atOnce() != 1 {
				t.Fatalf("trusted %v, %d at once", h.cas.Holds("sbx_1", certificates(tier, "sbx_1")), tier.atOnce())
			}
		})
	}
}

// printing is what the latest command in a guest prints, in the base64 a command's output is sent in.
func (f *slowGuest) printing() func(text string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	prints := f.prints
	return func(text string) { prints(base64.StdEncoding.EncodeToString([]byte(text)), "") }
}

func unanswered(t *testing.T, when string, answers ...<-chan error) {
	t.Helper()
	for _, a := range answers {
		select {
		case err := <-a:
			t.Fatalf("answered %s: %v", when, err)
		case <-time.After(20 * time.Millisecond):
		}
	}
}

// A change of certificates is answered once the guest's programs trust them, its trust store still to be built again. They
// count as trusted only after that, and one that fails then is made again.
func TestNewCertificatesAreAnsweredOnceProgramsTrustThem(t *testing.T) {
	defer func(d time.Duration) { tellAgain = d }(tellAgain)
	tellAgain = 5 * time.Millisecond
	h, tier, send := slowHost(t)
	tier.failExecs = 1
	answer := send(proto.MethodEgress, rules(20, "a.example.com"))
	certs := <-tier.asked
	prints := tier.printing()
	prints(guest.EgressCATrusted[:5])
	unanswered(t, "before they were trusted", answer)
	prints(guest.EgressCATrusted[5:] + "\n")
	if err := soon(t, "the answer", func() error { return <-answer }); err != nil {
		t.Fatal(err)
	}
	if h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) {
		t.Fatal("confirmed before the guest was done")
	}
	tier.answers <- struct{}{}
	if again := soon(t, "the certificates again", func() string { return <-tier.asked }); again != certs {
		t.Fatalf("asked for %q", again)
	}
	tier.answer()
	eventually(t, "the guest trusts them", func() bool { return h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) })
}

// trustingGuest is a slowGuest whose guest's own agent sets what it trusts, or is from before it could (older).
type trustingGuest struct {
	*slowGuest
	older  bool
	fails  error
	trusts chan func()
}

func (f *trustingGuest) SetTrust(ctx context.Context, _, certPEM string, trusted func()) error {
	if f.older {
		return &proto.Error{Code: proto.ErrUnsupported, Message: "older"}
	}
	f.trusts <- trusted
	if err := f.wait(ctx, certPEM); err != nil {
		return err
	}
	return f.fails
}

// A guest's own agent sets what it trusts where it can, and a failure of its is no reason to run the script. The script is for
// a guest whose agent is from before that.
func TestAGuestsOwnAgentSetsWhatItTrusts(t *testing.T) {
	for _, older := range []bool{false, true} {
		h, slow, send := slowHost(t)
		tier := &trustingGuest{slowGuest: slow, older: older, trusts: make(chan func(), 1)}
		for name := range h.tiers {
			h.tiers[name] = tier
		}
		answer := send(proto.MethodEgress, rules(20, "a.example.com"))
		if given := <-tier.asked; given != certificates(slow, "sbx_1") {
			t.Fatalf("older %v: given %q", older, given)
		}
		unanswered(t, "before they were trusted", answer)
		if older {
			tier.printing()(guest.EgressCATrusted)
		} else {
			(<-tier.trusts)()
		}
		if err := soon(t, "the answer", func() error { return <-answer }); err != nil {
			t.Fatal(err)
		}
		if h.cas.Holds("sbx_1", certificates(slow, "sbx_1")) {
			t.Fatal("confirmed before the guest was done")
		}
		tier.answer()
		eventually(t, "the guest trusts them", func() bool { return h.cas.Holds("sbx_1", certificates(slow, "sbx_1")) })
		if ran := tier.execCount(); ran > 0 != older {
			t.Errorf("older %v: ran %d scripts", older, ran)
		}
	}

	slow := newSlowGuest()
	slow.answer()
	broken := &trustingGuest{slowGuest: slow, fails: errors.New("no space left"), trusts: make(chan func(), 1)}
	if err := trustInGuest(context.Background(), broken, "sbx_1", "", func() {}); err == nil || slow.execCount() != 0 {
		t.Errorf("a failure of its agent's: %v, and %d scripts", err, slow.execCount())
	}
}

// Forks made at once share their source's lifecycle lock, and each cuts off what its guest is at.
func TestForksMadeAtOnceCutOffTheSameWork(t *testing.T) {
	h, tier, send := slowHost(t)
	trusted := send(proto.MethodEgress, rules(20, "a.example.com"))
	<-tier.asked
	var forks sync.WaitGroup
	for range 8 {
		forks.Go(func() {
			defer h.lifecycle.lockSharing("sbx_1", "sbx_"+rand.Text())()
			h.cutInGuest("sbx_1")
		})
	}
	forks.Wait()
	tier.answer()
	if err := soon(t, "the answer", func() error { return <-trusted }); err != nil {
		t.Fatal(err)
	}
}

// Whichever change has the certificates in force installed answers every call that waits for them, one that comes after they
// were trusted at once. One cut off, by later certificates or a stop, answers none, whatever it still prints.
func TestEveryCallIsAnsweredByTheCertificatesInForce(t *testing.T) {
	h, tier, send := slowHost(t)
	first := send(proto.MethodEgress, rules(20, "a.example.com"))
	<-tier.asked
	earlier := tier.printing()
	second := send(proto.MethodEgress, rules(30, "b.example.com"))
	if given := soon(t, "the later certificates", func() string { return <-tier.asked }); given != certificates(tier, "sbx_1") {
		t.Fatalf("given %q", given)
	}
	earlier(guest.EgressCATrusted)
	unanswered(t, "by certificates no longer in force", first, second)
	tier.printing()(guest.EgressCATrusted)
	for _, a := range []<-chan error{first, second} {
		if err := soon(t, "an answer", func() error { return <-a }); err != nil {
			t.Fatal(err)
		}
	}
	deny := rules(40, "b.example.com")
	deny.Egress.Grants = []proto.Grant{{Action: "deny", Host: "evil.example", Rule: "deny evil.example"}}
	if err := soon(t, "a rule that needs no others", func() error { return <-send(proto.MethodEgress, deny) }); err != nil {
		t.Fatal(err)
	}
	if h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) {
		t.Fatal("confirmed before the guest was done")
	}

	// Other certificates are trusted by none of that.
	others := send(proto.MethodEgress, rules(45, "c.example.com"))
	<-tier.asked
	unanswered(t, "by the certificates they replaced", others)
	tier.printing()(guest.EgressCATrusted)
	if err := soon(t, "the others' answer", func() error { return <-others }); err != nil {
		t.Fatal(err)
	}

	// Stopped, and started again: what the one before the stop prints, or had, is nothing to a new call, though it is for the
	// same certificates.
	before := tier.printing()
	if err := soon(t, "a stop", func() error { return <-send(proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}) }); err != nil {
		t.Fatal(err)
	}
	if err := soon(t, "a start", func() error { return <-send(proto.MethodResume, proto.ResumeParams{SandboxID: "sbx_1"}) }); err != nil {
		t.Fatal(err)
	}
	third := send(proto.MethodEgress, rules(50, "c.example.com"))
	before(guest.EgressCATrusted)
	unanswered(t, "by what was cut off", third)
	tier.answer()
	if err := soon(t, "the last answer", func() error { return <-third }); err != nil {
		t.Fatal(err)
	}
	h.trustWaits.mu.Lock()
	defer h.trustWaits.mu.Unlock()
	if len(h.trustWaits.bySandbox) != 0 {
		t.Fatalf("%d left waiting", len(h.trustWaits.bySandbox))
	}
}

// A call that is dropped is over at once, and the change it asked for is finished in the guest all the same.
func TestADroppedCallLeavesItsCertificatesToBeTrusted(t *testing.T) {
	h, tier, _ := slowHost(t)
	ctx, drop := context.WithCancel(context.Background())
	raw, _ := json.Marshal(rules(20, "a.example.com"))
	answer := make(chan error, 1)
	go func() {
		_, err := h.Call(ctx, proto.MethodEgress, raw, nil)
		answer <- err
	}()
	<-tier.asked
	drop()
	if err := soon(t, "a dropped call", func() error { return <-answer }); !errors.Is(err, context.Canceled) {
		t.Fatalf("answered %v", err)
	}
	tier.answer()
	eventually(t, "the guest trusts them", func() bool { return h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) })
	eventually(t, "nothing waits for them", func() bool {
		h.trustWaits.mu.Lock()
		defer h.trustWaits.mu.Unlock()
		return len(h.trustWaits.bySandbox) == 0
	})
	if tier.atOnce() != 1 || tier.execCount() != 1 {
		t.Fatalf("asked %d times, %d at once", tier.execCount(), tier.atOnce())
	}
}

// Nothing is said of a call once it is answered, though its change is answered by certificates its guest trusts already.
func TestNothingIsSaidOfAChangeAfterItsAnswer(t *testing.T) {
	h, tier, send := slowHost(t)
	first := send(proto.MethodEgress, rules(20, "a.example.com"))
	<-tier.asked
	tier.printing()(guest.EgressCATrusted)
	if err := soon(t, "the first answer", func() error { return <-first }); err != nil {
		t.Fatal(err)
	}
	var late atomic.Int64
	for i := range int64(200) {
		raw, _ := json.Marshal(rules(30+i, "a.example.com"))
		var answered atomic.Bool
		if _, err := h.Call(context.Background(), proto.MethodEgress, raw, func(proto.Event) {
			if answered.Load() {
				late.Add(1)
			}
		}); err != nil {
			t.Fatal(err)
		}
		answered.Store(true)
	}
	tier.answer()
	// Whatever is left of them ends with the guest's turn.
	h.guests.lock("sbx_1")()
	eventually(t, "the guest trusts them", func() bool { return h.cas.Holds("sbx_1", certificates(tier, "sbx_1")) })
	if n := late.Load(); n != 0 {
		t.Fatalf("%d said after their answers", n)
	}
}

// talker is a tier whose guest says what says does, and is done once that returns.
type talker struct {
	Tier
	says func(ctx context.Context, out, complaint func(string))
}

func (f talker) Exec(ctx context.Context, _ proto.ExecParams, on func(string, string)) (proto.ExecResult, error) {
	encoded := func(text string) string { return base64.StdEncoding.EncodeToString([]byte(text)) }
	f.says(ctx, func(text string) { on(encoded(text), "") }, func(text string) { on("", encoded(text)) })
	return proto.ExecResult{}, ctx.Err()
}

// A guest that says much, a little at a time, is heard to say its programs trust the certificates, once, and only the end
// of what it said is kept to hear that by.
func TestAGuestThatSaysMuchIsHeardToTrust(t *testing.T) {
	half := len(guest.EgressCATrusted) / 2
	said, trusted := 0, 0
	tier := talker{says: func(_ context.Context, out, _ func(string)) {
		for range 10_000 {
			out("Adding a certificate\n")
		}
		out("more\n" + guest.EgressCATrusted[:half])
		said = trusted
		out(guest.EgressCATrusted[half:] + "\nmore\n")
		out(guest.EgressCATrusted)
	}}
	if err := trustInGuest(context.Background(), tier, "sbx_1", "certificates", func() { trusted++ }); err != nil {
		t.Fatal(err)
	}
	if said != 0 || trusted != 1 {
		t.Fatalf("heard %d times by the marker's first half, and %d in all", said, trusted)
	}
	looked := awaited{text: guest.EgressCATrusted}
	for range 100 {
		if looked.in("kantel: kantel: kantel: trust") || len(looked.start) >= len(looked.text) {
			t.Fatalf("kept %q", looked.start)
		}
	}
	if !looked.in("ed") {
		t.Fatal("missed it across two pieces")
	}
}

// A guest that never stops saying things is cut off, whichever way it says them.
func TestAGuestThatNeverStopsTalkingIsCutOff(t *testing.T) {
	for name, complains := range map[string]bool{"printing": false, "complaining": true} {
		t.Run(name, func(t *testing.T) {
			sent, piece := 0, strings.Repeat("x", 1000)
			err := trustInGuest(context.Background(), talker{says: func(ctx context.Context, out, complaint func(string)) {
				for ctx.Err() == nil && sent < 10*trustSaysAtMost {
					if sent += len(piece); complains {
						complaint(piece)
					} else {
						out(piece)
					}
				}
			}}, "sbx_1", "certificates", func() { t.Error("taken to trust them") })
			if !errors.Is(err, errSaysTooMuch) || sent > trustSaysAtMost+len(piece) {
				t.Fatalf("after %d bytes: %v", sent, err)
			}
		})
	}
}
