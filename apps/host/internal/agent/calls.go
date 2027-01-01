package agent

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Call runs one control-plane call. onEvent receives what is said of it before its answer: a streamed command's output, a
// change the host has taken (proto.EventTaken).
func (h *Host) Call(ctx context.Context, method string, params json.RawMessage, onEvent func(proto.Event)) (any, error) {
	switch method {
	case proto.MethodCreate:
		return answer(ctx, params, h.createSandbox)
	case proto.MethodUpgrade:
		return answer(ctx, params, h.upgrade)
	case proto.MethodUpgradeSettle:
		return answer(ctx, params, h.settleUpgrade)
	case proto.MethodUpgradeFreeze:
		return answer(ctx, params, h.holdForUpgrade)
	case proto.MethodUpgradeThaw:
		return answer(ctx, params, h.releaseFromUpgrade)
	case proto.MethodStop:
		return answer(ctx, params, h.stopSandbox)
	case proto.MethodEgress:
		return answer(ctx, params, func(ctx context.Context, p proto.ResumeParams) (any, error) { return h.changeEgress(ctx, p, onEvent) })
	case proto.MethodEnv:
		return answer(ctx, params, func(ctx context.Context, p proto.EnvParams) (any, error) { return h.changeEnv(ctx, p, onEvent) })
	case proto.MethodSecrets:
		return answer(ctx, params, h.changeSecrets)
	case proto.MethodSigning:
		return answer(ctx, params, func(ctx context.Context, p proto.SigningParams) (any, error) { return h.changeSigning(ctx, p, onEvent) })
	case proto.MethodStart, proto.MethodResume:
		return answer(ctx, params, func(ctx context.Context, p proto.ResumeParams) (any, error) {
			return h.bootSandbox(ctx, p, method == proto.MethodStart)
		})
	case proto.MethodFork:
		return answer(ctx, params, h.forkSandbox)
	case proto.MethodDelete:
		return answer(ctx, params, h.deleteSandbox)
	case proto.MethodGet:
		return answer(ctx, params, func(_ context.Context, p proto.SandboxRef) (any, error) { return h.Sandbox(p.SandboxID) })
	case proto.MethodList:
		return h.List(), nil
	case proto.MethodMountsRefresh:
		return answer(ctx, params, h.refreshMounts)
	case proto.MethodExec:
		return answer(ctx, params, func(ctx context.Context, p proto.ExecParams) (any, error) { return h.execCommand(ctx, p, onEvent) })
	case proto.MethodExecGet:
		return answer(ctx, params, func(ctx context.Context, p proto.ExecRef) (any, error) { return h.commandStatus(ctx, p, onEvent) })
	case proto.MethodExecKill:
		return answer(ctx, params, h.killCommand)
	case proto.MethodExecOutput:
		return answer(ctx, params, h.commandOutput)
	case proto.MethodFileRead:
		return answer(ctx, params, h.readFile)
	case proto.MethodFileWrite:
		return answer(ctx, params, h.writeFile)
	case proto.MethodFilePart, proto.MethodFileComplete, proto.MethodFileAbort:
		return answer(ctx, params, func(ctx context.Context, p proto.FilePartParams) (any, error) { return h.fileParts(ctx, method, p) })
	case proto.MethodFileExtract:
		return answer(ctx, params, h.extractArchive)
	case proto.MethodFileDelete:
		return answer(ctx, params, h.deleteFile)
	case proto.MethodFileList:
		return answer(ctx, params, h.listFiles)
	case proto.MethodProcesses:
		return answer(ctx, params, h.listProcesses)
	case proto.MethodSnapshotList:
		return answer(ctx, params, h.listSnapshots)
	case proto.MethodSnapshotSave:
		return answer(ctx, params, h.saveSnapshot)
	case proto.MethodSnapshotKeep:
		return answer(ctx, params, h.keepSnapshot)
	case proto.MethodSnapshotDel:
		return answer(ctx, params, h.deleteSnapshot)
	case proto.MethodSnapshotTree:
		return answer(ctx, params, h.listSnapshotFiles)
	case proto.MethodSnapshotRead:
		return answer(ctx, params, h.readSnapshotFile)
	case proto.MethodStickyCommit:
		return answer(ctx, params, h.commitSticky)
	case proto.MethodStickyDelete:
		return answer(ctx, params, h.deleteSticky)
	case proto.MethodDiskFetch:
		return h.diskFetch(params)
	case proto.MethodSandboxExport:
		return h.sandboxExport(ctx, params)
	case proto.MethodSandboxExportDelete:
		return h.sandboxExportDelete(params)
	case proto.MethodSandboxImport:
		return h.sandboxImport(ctx, params)
	case proto.MethodSandboxImportCancel:
		return h.sandboxImportCancel(params)
	case proto.MethodSandboxMemory:
		return h.sandboxMemory(params)
	case proto.MethodHostImages:
		return h.hostImages(params)
	case proto.MethodTemplateBuild, proto.MethodTemplateDelete:
		return h.templateCall(ctx, method, params)
	}
	return nil, &proto.Error{Code: proto.ErrUnsupported, Message: "unknown method " + method}
}

func decode[T any](raw json.RawMessage) (T, error) {
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		return v, invalid("bad params: %v", err)
	}
	return v, nil
}

func invalid(format string, args ...any) error {
	return &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf(format, args...)}
}

// answer runs fn, a call's handler, on the call's params.
func answer[P, R any](ctx context.Context, params json.RawMessage, fn func(context.Context, P) (R, error)) (any, error) {
	p, err := decode[P](params)
	if err != nil {
		return nil, err
	}
	return fn(ctx, p)
}

// done is the answer of a call that answers only that it was carried out.
func done(err error) (any, error) { return map[string]bool{"ok": true}, err }
