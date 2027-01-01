// The viewer, their personal account and two organisations, with members and invites.

import { DAY, HOUR } from "../../primitives/format.ts";
import type { ComputeAccount, ComputeViewer, OrganisationInvite, OrganisationMember } from "../compute-model.ts";
import { FIXTURE_NOW } from "./time.ts";

export const VIEWER: ComputeViewer = {
	id: "usr_tom",
	name: "Tom Davies",
	email: "tom@example.com",
	superAdmin: true,
};

export const PERSONAL: ComputeAccount = {
	id: "acc_tom",
	kind: "personal",
	name: "Tom Davies",
	slug: "tom",
	role: "owner",
	members: 1,
	planId: "plan_starter",
	snapshotCopies: true,
};

export const LLEVERAGE: ComputeAccount = {
	id: "org_lleverage",
	kind: "organisation",
	name: "Lleverage",
	slug: "lleverage",
	role: "admin",
	members: 6,
	planId: "plan_team",
	snapshotCopies: true,
};

export const EVALS: ComputeAccount = {
	id: "org_evals",
	kind: "organisation",
	name: "Eval lab",
	slug: "evals",
	role: "member",
	members: 3,
	planId: "plan_team",
	snapshotCopies: true,
};

export const MEMBERS: readonly OrganisationMember[] = [
	{ id: "usr_tom", name: "Tom Davies", email: "tom@example.com", role: "admin", joinedAt: FIXTURE_NOW - 90 * DAY },
	{ id: "usr_alex", name: "Alex Kemp", email: "alex@example.com", role: "owner", joinedAt: FIXTURE_NOW - 120 * DAY },
	{
		id: "usr_bethan",
		name: "Bethan Price",
		email: "bethan@example.com",
		role: "member",
		joinedAt: FIXTURE_NOW - 90 * DAY,
	},
	{ id: "usr_dean", name: "Dean Smit", email: "dean@example.com", role: "member", joinedAt: FIXTURE_NOW - 90 * DAY },
	{ id: "usr_ci", name: "ci-runner", email: "ci@example.com", role: "member", joinedAt: FIXTURE_NOW - 20 * DAY },
	{ id: "usr_maya", name: "Maya Osei", email: "maya@example.com", role: "member", joinedAt: FIXTURE_NOW - 2 * DAY },
];

export const INVITES: readonly OrganisationInvite[] = [
	{ id: "inv_1", email: "sam@example.com", role: "member", sentAt: FIXTURE_NOW - 5 * HOUR },
];
