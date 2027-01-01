import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		environment: "node",
		// Holds every sandbox a test's store is given to the rules of what its record may say.
		setupFiles: ["../../packages/compute/test/sandbox-checks.ts"],
		testTimeout: 20_000,
	},
});
