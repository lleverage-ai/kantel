/** The sweep's read of the sandboxes in SQL (`sandbox-sweep.ts`): one statement, on SQLite from an index alone. */
import type { computeSchema } from "@kantel/api";
import type { SqlDriver } from "@kantel/sql";
import type { SandboxSweepStore, SweepSandboxSummary } from "./sandbox-sweep.ts";

/** `SandboxSweepStore` in SQL. */
export function sqlSandboxSweep(driver: SqlDriver): SandboxSweepStore {
	const postgres = driver.dialect === "postgres";
	const sandboxesForSweepSql = postgres
		? `WITH matched AS MATERIALIZED (
				SELECT id, compute_api_jsonb(data) AS doc
				FROM compute_api_records
				WHERE kind = 'sandboxes'
					AND (compute_api_jsonb(data) ->> 'state') IN ('starting', 'stopping', 'error', 'deleting', 'running')
				ORDER BY seq
			)
			SELECT id,
				(doc ->> 'state') AS state,
				(doc ->> 'type') AS type,
				(doc ->> 'hostId') AS host_id,
				(doc ->> 'latestSnapshotId') AS latest_snapshot_id,
				(doc ->> 'stopsAt') AS stops_at,
				(doc ->> 'stopFor') AS stop_for,
				(doc ->> 'stopClaimedAt') AS stop_claimed_at,
				(doc ->> 'idleStopMinutes') AS idle_stop_minutes,
				(doc ->> 'lastActiveAt') AS last_active_at,
				(doc ->> 'startedAt') AS started_at,
				(doc ->> 'egressRevision') AS egress_revision,
				(doc ->> 'egressApplied') AS egress_applied,
				(doc ->> 'signingFloor') AS signing_floor,
				(doc ->> 'signingApplied') AS signing_applied,
				(doc ->> 'signingAppliedState') AS signing_applied_state,
				(doc ->> 'environmentId') AS environment_id,
				(doc ->> 'environmentIds') AS environment_ids,
				(doc -> 'memoryDropped' ->> 'at') AS memory_dropped_at,
				(doc -> 'moving' ->> 'heartbeatAt') AS moving_heartbeat_at,
				(doc -> 'upgrading' ->> 'heartbeatAt') AS upgrading_heartbeat_at,
				(doc -> 'booting' ->> 'heartbeatAt') AS booting_heartbeat_at,
				(doc -> 'recreating' ->> 'heartbeatAt') AS recreating_heartbeat_at,
				(doc -> 'deleteOwed' ->> 'at') AS delete_owed_at,
				(doc -> 'deleteOwed' ->> 'claimedAt') AS delete_owed_claimed_at,
				((doc -> 'losing') IS NOT NULL) AS has_losing,
				((doc -> 'lostEvent') IS NOT NULL) AS has_lost_event
			FROM matched`
		: `SELECT id,
				json_extract(data, '$.state') AS state,
				json_extract(data, '$.type') AS type,
				json_extract(data, '$.hostId') AS host_id,
				json_extract(data, '$.latestSnapshotId') AS latest_snapshot_id,
				json_extract(data, '$.stopsAt') AS stops_at,
				json_extract(data, '$.stopFor') AS stop_for,
				json_extract(data, '$.stopClaimedAt') AS stop_claimed_at,
				json_extract(data, '$.idleStopMinutes') AS idle_stop_minutes,
				json_extract(data, '$.lastActiveAt') AS last_active_at,
				json_extract(data, '$.startedAt') AS started_at,
				json_extract(data, '$.egressRevision') AS egress_revision,
				json_extract(data, '$.egressApplied') AS egress_applied,
				json_extract(data, '$.signingFloor') AS signing_floor,
				json_extract(data, '$.signingApplied') AS signing_applied,
				json_extract(data, '$.signingAppliedState') AS signing_applied_state,
				json_extract(data, '$.environmentId') AS environment_id,
				json_extract(data, '$.environmentIds') AS environment_ids,
				json_extract(data, '$.memoryDropped.at') AS memory_dropped_at,
				json_extract(data, '$.moving.heartbeatAt') AS moving_heartbeat_at,
				json_extract(data, '$.upgrading.heartbeatAt') AS upgrading_heartbeat_at,
				json_extract(data, '$.booting.heartbeatAt') AS booting_heartbeat_at,
				json_extract(data, '$.recreating.heartbeatAt') AS recreating_heartbeat_at,
				json_extract(data, '$.deleteOwed.at') AS delete_owed_at,
				json_extract(data, '$.deleteOwed.claimedAt') AS delete_owed_claimed_at,
				(json_extract(data, '$.losing') IS NOT NULL) AS has_losing,
				(json_extract(data, '$.lostEvent') IS NOT NULL) AS has_lost_event
			FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.state') IN ('starting', 'stopping', 'error', 'deleting', 'running')
			ORDER BY seq`;
	return {
		async listSandboxesForSweep() {
			const optString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
			const optNumber = (value: unknown): number | undefined => {
				if (value === null || value === undefined) return undefined;
				const parsed = typeof value === "number" ? value : Number(value);
				return Number.isFinite(parsed) ? parsed : undefined;
			};
			const optStringArray = (value: unknown): string[] | undefined => {
				if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
				if (typeof value !== "string") return undefined;
				try {
					const parsed: unknown = JSON.parse(value);
					return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : undefined;
				} catch {
					return undefined;
				}
			};
			const flag = (value: unknown): boolean => value === true || value === 1 || value === "1";
			const rows = await driver.query(sandboxesForSweepSql);
			return rows.map((row): SweepSandboxSummary => {
				const hostId = optString(row.host_id);
				const latestSnapshotId = optString(row.latest_snapshot_id);
				const stopsAt = optNumber(row.stops_at);
				const stopFor = optString(row.stop_for);
				const stopClaimedAt = optNumber(row.stop_claimed_at);
				const idleStopMinutes = optNumber(row.idle_stop_minutes);
				const lastActiveAt = optNumber(row.last_active_at);
				const startedAt = optNumber(row.started_at);
				const egressRevision = optNumber(row.egress_revision);
				const egressApplied = optNumber(row.egress_applied);
				const signingFloor = optNumber(row.signing_floor);
				const signingApplied = optNumber(row.signing_applied);
				const signingAppliedState = optString(row.signing_applied_state);
				const environmentId = optString(row.environment_id);
				const environmentIds = optStringArray(row.environment_ids);
				const memoryDroppedAt = optNumber(row.memory_dropped_at);
				const movingHeartbeatAt = optNumber(row.moving_heartbeat_at);
				const upgradingHeartbeatAt = optNumber(row.upgrading_heartbeat_at);
				const bootingHeartbeatAt = optNumber(row.booting_heartbeat_at);
				const recreatingHeartbeatAt = optNumber(row.recreating_heartbeat_at);
				const deleteOwedAt = optNumber(row.delete_owed_at);
				const deleteOwedClaimedAt = optNumber(row.delete_owed_claimed_at);
				return {
					id: String(row.id),
					state: String(row.state) as computeSchema.SandboxState,
					type: String(row.type) as computeSchema.SandboxType,
					...(hostId === undefined ? {} : { hostId }),
					...(latestSnapshotId === undefined ? {} : { latestSnapshotId }),
					...(stopsAt === undefined ? {} : { stopsAt }),
					...(stopFor === undefined ? {} : { stopFor }),
					...(stopClaimedAt === undefined ? {} : { stopClaimedAt }),
					...(idleStopMinutes === undefined ? {} : { idleStopMinutes }),
					...(lastActiveAt === undefined ? {} : { lastActiveAt }),
					...(startedAt === undefined ? {} : { startedAt }),
					...(egressRevision === undefined ? {} : { egressRevision }),
					...(egressApplied === undefined ? {} : { egressApplied }),
					...(signingFloor === undefined ? {} : { signingFloor }),
					...(signingApplied === undefined ? {} : { signingApplied }),
					...(signingAppliedState === undefined ? {} : { signingAppliedState }),
					...(environmentId === undefined ? {} : { environmentId }),
					...(environmentIds === undefined ? {} : { environmentIds }),
					...(memoryDroppedAt === undefined ? {} : { memoryDroppedAt }),
					...(movingHeartbeatAt === undefined ? {} : { movingHeartbeatAt }),
					...(upgradingHeartbeatAt === undefined ? {} : { upgradingHeartbeatAt }),
					...(bootingHeartbeatAt === undefined ? {} : { bootingHeartbeatAt }),
					...(recreatingHeartbeatAt === undefined ? {} : { recreatingHeartbeatAt }),
					...(deleteOwedAt === undefined ? {} : { deleteOwedAt }),
					...(deleteOwedClaimedAt === undefined ? {} : { deleteOwedClaimedAt }),
					...(flag(row.has_losing) ? { hasLosing: true } : {}),
					...(flag(row.has_lost_event) ? { hasLostEvent: true } : {}),
				};
			});
		},
	};
}
