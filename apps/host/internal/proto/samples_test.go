package proto

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// testdata/samples.json holds the protocol to one shape on both sides: a sample of every frame (messages) and of every
// call's params and answer (methods). These tests hold this package to it, and packages/hosts/test/protocol-samples.test.ts
// the TypeScript, each without the other's toolchain. So a change to the protocol starts there:
//
//   - A sample has every field either side has, the optional ones too, none of them zero. One whose fields depend on its
//     kind (a mount, a bucket's credentials) has them all at once.
//   - { "$name": {} } stands for the sample of that name in shapes, with any fields beside it added.
//   - A map's one key is "*".
type samples struct {
	Shapes   map[string]any
	Messages map[string]any
	Methods  map[string]struct{ Params, Result any }
}

func readSamples(t *testing.T) samples {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "samples.json"))
	if err != nil {
		t.Fatal(err)
	}
	var s samples
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatal(err)
	}
	return s
}

// whole is a sample with the shapes it names in place.
func (s samples) whole(sample any) any {
	switch v := sample.(type) {
	case []any:
		out := []any{}
		for _, each := range v {
			out = append(out, s.whole(each))
		}
		return out
	case map[string]any:
		out := map[string]any{}
		for key, each := range v {
			if name, ok := strings.CutPrefix(key, "$"); ok {
				maps.Copy(out, s.whole(s.Shapes[name]).(map[string]any))
			} else {
				out[key] = s.whole(each)
			}
		}
		return out
	}
	return sample
}

type call struct{ params, result any }

// calls are each method's params and answer. untyped is an answer the agent makes with no type of its own: those with a
// field the gateway reads are held to their samples by TestUntypedAnswersMatchTheSamples (internal/agent).
var untyped any

var calls = map[string]call{
	MethodCreate:        {CreateParams{}, SandboxInfo{}},
	MethodUpgrade:       {UpgradeParams{}, SandboxInfo{}},
	MethodUpgradeFreeze: {UpgradeRef{}, untyped},
	MethodUpgradeThaw:   {UpgradeRef{}, untyped},
	MethodUpgradeSettle: {UpgradeRef{}, UpgradeOutcome{}},
	MethodStop:          {StopParams{}, SnapshotInfo{}},
	MethodResume:        {ResumeParams{}, SandboxInfo{}},
	MethodStart:         {ResumeParams{}, SandboxInfo{}},
	MethodFork:          {ForkParams{}, SandboxInfo{}},
	MethodDelete:        {DeleteParams{}, untyped},
	MethodGet:           {SandboxRef{}, SandboxInfo{}},
	MethodList:          {struct{}{}, []SandboxInfo{}},
	// An ExecResult, or with Detached an ExecStatus: MethodExecGet's has both.
	MethodExec:                {ExecParams{}, untyped},
	MethodExecGet:             {ExecRef{}, ExecStatus{}},
	MethodExecKill:            {ExecRef{}, ExecKilled{}},
	MethodExecOutput:          {ExecOutputParams{}, ExecOutput{}},
	MethodFileRead:            {FileParams{}, untyped},
	MethodFileWrite:           {FileParams{}, untyped},
	MethodFileDelete:          {FileParams{}, untyped},
	MethodFileList:            {FileParams{}, FileList{}},
	MethodProcesses:           {ProcessesParams{}, ProcessList{}},
	MethodSnapshotList:        {SnapshotParams{}, untyped},
	MethodSnapshotSave:        {SnapshotParams{}, SnapshotInfo{}},
	MethodSnapshotKeep:        {SnapshotParams{}, SnapshotInfo{}},
	MethodSnapshotDel:         {SnapshotParams{}, untyped},
	MethodSnapshotTree:        {SnapshotParams{}, FileList{}},
	MethodSnapshotRead:        {SnapshotParams{}, untyped},
	MethodPortOpen:            {PortParams{}, untyped},
	MethodHostUpdate:          {UpdateParams{}, untyped},
	MethodHostImages:          {HostImagesParams{}, HostImages{}},
	MethodEgress:              {ResumeParams{}, untyped},
	MethodSecrets:             {SecretsParams{}, untyped},
	MethodEnv:                 {EnvParams{}, untyped},
	MethodSecretsFetch:        {SecretsFetch{}, SecretsTable{}},
	MethodEnvFetch:            {SandboxRef{}, EnvAnswer{}},
	MethodSigning:             {SigningParams{}, untyped},
	MethodSigningFetch:        {SandboxRef{}, SigningKey{}},
	MethodFileOpen:            {FileOpenParams{}, untyped},
	MethodFileExtract:         {FileExtractParams{}, FileExtracted{}},
	MethodFilePart:            {FilePartParams{}, untyped},
	MethodFileComplete:        {FilePartParams{}, untyped},
	MethodFileAbort:           {FilePartParams{}, untyped},
	MethodTemplateBuild:       {TemplateBuildParams{}, TemplateBuildResult{}},
	MethodTemplateDelete:      {TemplateDeleteParams{}, untyped},
	MethodMountsRefresh:       {MountsRefreshParams{}, []MountStatus{}},
	MethodBucketResolve:       {BucketResolveParams{}, BucketSource{}},
	MethodDiskLocate:          {DiskLocateParams{}, DiskLocateResult{}},
	MethodDiskFetch:           {DiskFetchParams{}, untyped},
	MethodStickyCommit:        {StickyCommitParams{}, StickyCommitResult{}},
	MethodStickyDelete:        {StickyDeleteParams{}, untyped},
	MethodSandboxExport:       {SandboxExportParams{}, SandboxExportResult{}},
	MethodSandboxExportDelete: {SandboxExportDeleteParams{}, untyped},
	MethodSandboxImport:       {SandboxImportParams{}, SandboxInfo{}},
	MethodSandboxImportCancel: {SandboxExportParams{}, untyped},
	MethodSandboxMemory:       {SandboxMemoryParams{}, SandboxMemoryInfo{}},
}

// unread are the fields Kantel sends that a host has no use for.
var unread = []string{
	// The warm pools an older host is to keep: none.
	"welcome.welcome.pools",
	// A sandbox's mounts are its create's for as long as it exists (CreateParams.Mounts).
	"sandbox.start params.mounts",
	"sandbox.resume params.mounts",
	"sandbox.fork params.mounts",
}

func TestTypesMatchTheSamples(t *testing.T) {
	s := readSamples(t)
	seen := fields{}
	var lost []string
	check := func(name string, sample, as any) {
		sample = s.whole(sample)
		raw, _ := json.Marshal(sample)
		into := reflect.New(reflect.TypeOf(as))
		if err := json.Unmarshal(raw, into.Interface()); err != nil {
			t.Errorf("%s: %v", name, err)
			return
		}
		seen.add(into.Elem())
		again, _ := json.Marshal(into.Interface())
		var back any
		_ = json.Unmarshal(again, &back)
		lost = append(lost, changed(name, sample, back)...)
	}
	for name, message := range s.Messages {
		check(name, message, Message{})
	}
	for method, c := range calls {
		sample, ok := s.Methods[method]
		if !ok {
			t.Errorf("%s has no sample", method)
			continue
		}
		check(method+" params", sample.Params, c.params)
		if c.result != untyped {
			check(method+" result", sample.Result, c.result)
		}
	}
	for _, field := range lost {
		if !slices.Contains(unread, field) {
			t.Errorf("%s is in the samples, and not, or not as that, in this package", field)
		}
	}
	for _, field := range unread {
		if !slices.Contains(lost, field) {
			t.Errorf("%s isn't unread: this package has it, or the samples don't", field)
		}
	}
	for field, sampled := range seen {
		if !sampled {
			t.Errorf("%s has no sample", field)
		}
	}
}

// changed is where a sample, read into its type and written out again, isn't what it was.
func changed(at string, sample, back any) []string {
	var out []string
	switch v := sample.(type) {
	case map[string]any:
		b, ok := back.(map[string]any)
		if !ok {
			return []string{at}
		}
		for key, each := range v {
			out = append(out, changed(at+"."+key, each, b[key])...)
		}
	case []any:
		b, ok := back.([]any)
		if !ok || len(b) != len(v) {
			return []string{at}
		}
		for i := range v {
			out = append(out, changed(at, v[i], b[i])...)
		}
	default:
		if sample != back {
			return []string{at}
		}
	}
	return out
}

// fields are those of each struct the samples were read into, by type, and whether any sample sets it.
type fields map[string]bool

func (f fields) add(v reflect.Value) {
	switch v.Kind() {
	case reflect.Pointer:
		if !v.IsNil() {
			f.add(v.Elem())
		}
	case reflect.Slice, reflect.Array:
		for i := range v.Len() {
			f.add(v.Index(i))
		}
	case reflect.Map:
		for _, key := range v.MapKeys() {
			f.add(v.MapIndex(key))
		}
	case reflect.Struct:
		for i := range v.NumField() {
			field := v.Type().Field(i)
			if field.Tag.Get("json") == "-" {
				continue
			}
			name := fmt.Sprintf("%s.%s", v.Type(), field.Name)
			f[name] = f[name] || !v.Field(i).IsZero()
			f.add(v.Field(i))
		}
	}
}

// A method on one side only is one the other answers as unsupported, or never calls.
func TestMethodsMatchTheSamples(t *testing.T) {
	methods := constants(t, "Method")
	for _, method := range methods {
		if _, ok := calls[method]; !ok {
			t.Errorf("%s isn't in calls", method)
		}
	}
	// Only a host from before warm pools were removed is told of them.
	methods = append(methods, "host.pools")
	slices.Sort(methods)
	if sampled := slices.Sorted(maps.Keys(readSamples(t).Methods)); !slices.Equal(methods, sampled) {
		t.Errorf("the methods are\n%v\nand the samples'\n%v", methods, sampled)
	}
}

// A feature spelt otherwise on one side is one the other never sees: the hello's sample reports them all.
func TestFeaturesMatchTheSamples(t *testing.T) {
	raw, _ := json.Marshal(readSamples(t).Messages["hello"])
	var hello struct {
		Hello struct{ Facts struct{ Features []string } }
	}
	if err := json.Unmarshal(raw, &hello); err != nil {
		t.Fatal(err)
	}
	features, sampled := constants(t, "Feature"), hello.Hello.Facts.Features
	slices.Sort(features)
	slices.Sort(sampled)
	if !slices.Equal(features, sampled) {
		t.Errorf("the features are\n%v\nand the samples'\n%v", features, sampled)
	}
}

// constants are the values of this package's string constants whose names begin with prefix, read from its source: Go
// can't list a package's constants as it runs.
func constants(t *testing.T, prefix string) []string {
	t.Helper()
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, name := range files {
		file, err := parser.ParseFile(token.NewFileSet(), name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(n ast.Node) bool {
			spec, ok := n.(*ast.ValueSpec)
			if !ok {
				return true
			}
			for i, ident := range spec.Names {
				if !strings.HasPrefix(ident.Name, prefix) || i >= len(spec.Values) {
					continue
				}
				if lit, ok := spec.Values[i].(*ast.BasicLit); ok && lit.Kind == token.STRING {
					value, _ := strconv.Unquote(lit.Value)
					out = append(out, value)
				}
			}
			return true
		})
	}
	return out
}
