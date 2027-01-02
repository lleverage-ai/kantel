package proto

import (
	"fmt"
	"testing"
)

// The pieces of paths whose fences are past their time are kept, the latest of them and no more than a sandbox may have
// pending; a fence with no piece goes, and those still in time all stay.
func TestPiecesOutlastTheirFences(t *testing.T) {
	fences := SetUpFences{"/old": {Fence: 1, At: 10}, "/in-time": {Fence: 2, At: 1000}}
	for i := range SetUpPiecesKept + 5 {
		fences[fmt.Sprintf("/%d", i)] = SetUpFence{Fence: 1, At: int64(i), Piece: "pw_1"}
	}
	kept := fences.With("/new", SetUpFence{Fence: 3, At: 1001}, 1000)
	if len(kept) != SetUpPiecesKept+2 {
		t.Fatalf("%d are kept", len(kept))
	}
	for path, want := range map[string]bool{"/old": false, "/in-time": true, "/new": true, "/4": false, "/5": true} {
		if _, ok := kept[path]; ok != want {
			t.Fatalf("%s is kept: %v", path, ok)
		}
	}
}
