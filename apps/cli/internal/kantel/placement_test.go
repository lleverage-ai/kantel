package kantel

import (
	"os"
	"regexp"
	"testing"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

// Every reason the API has comes with what to do about it, for a person and for an agent, whichever way it arrives.
func TestSaysWhatToDoForEveryPlacementReason(t *testing.T) {
	types, err := os.ReadFile("../api/types_gen.go")
	if err != nil {
		t.Fatal(err)
	}
	reasons := regexp.MustCompile(`PlacementReason = "(\w+)"`).FindAllStringSubmatch(string(types), -1)
	if len(reasons) == 0 || len(reasons) != len(placementSteps) {
		t.Fatalf("the API has %d reasons, the table %d", len(reasons), len(placementSteps))
	}
	for _, found := range reasons {
		reason := found[1]
		t.Run(reason, func(t *testing.T) {
			step := placementSteps[api.PlacementReason(reason)]
			if step.why == "" || step.person == "" || step.agent == "" {
				t.Fatalf("no words for it (%q), or no step for a person (%q) or an agent (%q)", step.why, step.person, step.agent)
			}
			refused := routes{"POST /v1/sandboxes": func(call) any {
				return reply{Status: 503, Body: map[string]any{"error": map[string]any{"code": "unavailable", "message": "No",
					"details": map[string]any{"reason": reason}}}}
			}}
			r := run(t, []string{"new"}, opts{routes: refused})
			eq(t, "exit", r.Code, 1)
			contains(t, "person", r.Stderr, step.person)
			told := kantelErrorResult(&api.Error{Code: "unavailable", Message: "No", Reason: reason})
			contains(t, "agent", told.Content[0].Text, step.agent)
		})
	}
}
