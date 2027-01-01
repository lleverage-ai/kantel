// Each schema's static type and its type in @kantel/contracts have the same keys and are assignable both ways, so a
// field added to one and not the other fails `pnpm typecheck`. The `it` is only there so vitest counts the file.

import type {
	Actor as ContractActor,
	CreateProjectRequest as ContractCreateProjectRequest,
	ErrorCode as ContractErrorCode,
	PlacementReason as ContractPlacementReason,
	Project as ContractProject,
} from "@kantel/contracts";
import { PROJECT_NAME_MAX_LENGTH, sandboxNameProblem } from "@kantel/contracts";
import type { Static, TSchema } from "typebox";
import Value from "typebox/value";
import { describe, expect, it } from "vitest";
import { CreateSandboxBody, ForkSandboxBody, UpdateSandboxBody } from "../src/compute-schema/sandboxes.ts";
import type { DeepReadonly } from "../src/route.ts";
import type { Actor, CreateProjectBody, ErrorCode, PlacementReason, Project } from "../src/schema.ts";

/** Read-only all the way down, as the contracts are; the router returns contract values as `DeepReadonly`. */
type Wire<S extends TSchema> = DeepReadonly<Static<S>>;
type Assignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** The same keys, optional ones included (mutual assignability alone lets an extra optional key through). */
type SameKeys<A, B> = Assignable<keyof A, keyof B>;
type Same<A, B> = Assignable<A, B> extends true ? SameKeys<A, B> : false;
const same = <A, B>(proof: Same<A, B>) => proof;

describe("schemas match the contracts", () => {
	it("compiles", () => {
		const proofs = [
			same<Wire<typeof Actor>, ContractActor>(true),
			same<Wire<typeof ErrorCode>, ContractErrorCode | "unauthenticated">(true),
			same<Wire<typeof Project>, ContractProject>(true),
			same<Wire<typeof PlacementReason>, ContractPlacementReason>(true),
			same<Wire<typeof CreateProjectBody>, ContractCreateProjectRequest>(true),
		];
		expect(proofs.every(Boolean)).toBe(true);
	});

	it("limits a project's name as identity does", async () => {
		const schema = await import("../src/schema.ts");
		const name = schema.CreateProjectBody.properties.name as { readonly maxLength?: number };
		expect(name.maxLength).toBe(PROJECT_NAME_MAX_LENGTH);
	});

	it("takes the sandbox names the console does, and no others", () => {
		const family = "👨‍👩‍👧";
		for (const name of [
			"a",
			"My box_1.2",
			"-a-",
			"é".repeat(63),
			family.repeat(63),
			"a".repeat(64),
			family.repeat(64),
		]) {
			for (const body of [CreateSandboxBody, UpdateSandboxBody, ForkSandboxBody]) {
				expect(Value.Check(body, { name }), name).toBe(sandboxNameProblem(name) === undefined);
			}
		}
	});
});
