/** The SQL identity directory's audit events, sent to the sink after the write they tell of. */
import {
	type AuditEventType,
	type AuditSink,
	type CallContext,
	type Clock,
	type JsonValue,
	type OrganisationId,
	type Principal,
	type ProjectId,
	systemContext,
} from "@kantel/contracts";

/** Identity appends its audit events as itself. */
const AUDIT_CONTEXT = systemContext("identity");

export const principalData = (principal: Principal): { readonly [key: string]: JsonValue } =>
	principal.kind === "user"
		? { kind: "user", userId: principal.userId }
		: { kind: "service", serviceId: principal.serviceId };

/** Sends one event; nothing, with no sink. */
export type EmitAudit = (
	ctx: CallContext,
	type: AuditEventType,
	organisationId: OrganisationId,
	subject: { readonly kind: string; readonly id: string },
	data: { readonly [key: string]: JsonValue },
	projectId?: ProjectId,
) => Promise<void>;

export function createSqlAudit({ audit, clock }: { readonly audit?: AuditSink; readonly clock: Clock }): EmitAudit {
	async function emit(
		ctx: CallContext,
		type: AuditEventType,
		organisationId: OrganisationId,
		subject: { readonly kind: string; readonly id: string },
		data: { readonly [key: string]: JsonValue },
		projectId?: ProjectId,
	): Promise<void> {
		if (audit === undefined) return;
		await audit.append(AUDIT_CONTEXT, [
			{
				id: `identity:${type}:${crypto.randomUUID()}`,
				at: clock.now(),
				source: "identity",
				type,
				actor: ctx.actor,
				organisationId,
				...(projectId === undefined ? {} : { projectId }),
				subject,
				data,
			},
		]);
	}

	return emit;
}
