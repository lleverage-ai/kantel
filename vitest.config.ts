import { defineConfig } from "vitest/config";

// One run covers every package's tests. Other workspace folders (apps/*, targets/*) can add their own
// vitest config and a `test` script; CI runs `pnpm test` at the root and `pnpm -r --if-present test` for those on main,
// and on a pull request the ones the change can break (tools/ci/test-affected.ts).
export default defineConfig({
	test: {
		include: ["packages/*/test/**/*.test.ts", "images/isolate-host/test/**/*.test.ts", "tools/*/test/**/*.test.ts"],
		environment: "node",
		// Holds every sandbox a test's store is given to the rules of what its record may say.
		setupFiles: ["./packages/compute/test/sandbox-checks.ts"],
		// As the apps have it: a guard against a hang, so it has to outlast a machine with several builds on it.
		testTimeout: 20_000,
		// Hooks open test databases, the first of which can take seconds on a busy machine (@kantel/sql/testing).
		hookTimeout: 30_000,
	},
});
