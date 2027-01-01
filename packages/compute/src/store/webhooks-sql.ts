/** Webhooks and their deliveries in SQL (`store/webhooks.ts`). */
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import type { NewestCursor } from "./collection.ts";
import {
	deleteSome,
	numberField,
	parse,
	SELECT_VERSIONED,
	SQL_IN_CHUNK,
	sqlCollection,
	textField,
	UPDATE_ATTEMPTS,
	UPDATE_VERSIONED,
} from "./sql.ts";
import type { StoredDelivery, StoredWebhook, WebhooksStore } from "./webhooks.ts";

/** The kinds of a webhook and of a delivery to one. */
const WEBHOOKS = "webhooks";
const DELIVERIES = "deliveries";

/** `WebhooksStore` in SQL. */
export function sqlWebhooks(driver: SqlDriver): WebhooksStore {
	const postgres = driver.dialect === "postgres";
	const deliveryByWebhook = `${textField(postgres, "webhookId")} = ?`;
	const deliveryCreated = numberField(postgres, "createdAt");
	const stateIs = textField(postgres, "state");
	const deliveryDue = `COALESCE(${numberField(postgres, "nextAttemptAt")}, 0)`;
	/** Pending deliveries, soonest due first, but those of `excluded` webhooks. */
	const listDueDeliveriesSql = (excluded: number) => {
		// On Postgres told by the record's text, as `listNewest` tells a label: a payload's own quotes are escaped in it.
		const others = postgres
			? " AND strpos(data, ?) = 0".repeat(excluded)
			: ` AND json_extract(data, '$.webhookId') NOT IN (${Array(excluded).fill("?").join(", ")})`;
		return `SELECT data FROM compute_api_records
			WHERE kind = 'deliveries' AND ${stateIs} = 'pending' AND ${deliveryDue} <= ?${excluded === 0 ? "" : others}
			ORDER BY ${deliveryDue} ASC, seq ASC
			LIMIT ?`;
	};
	return {
		webhooks: sqlCollection(driver, WEBHOOKS),
		deliveries: sqlCollection(driver, DELIVERIES),
		async listDeliveriesPage(webhookId, since, { limit, after }) {
			const take = Math.max(1, limit);
			const clauses = [deliveryByWebhook, `${deliveryCreated} >= ?`];
			const params: SqlValue[] = [webhookId, since];
			if (after !== undefined) {
				clauses.push(`${deliveryCreated} <= ? AND (${deliveryCreated} < ? OR seq < ?)`);
				params.push(after.at, after.at, after.seq);
			}
			params.push(take);
			const rows = await driver.query(
				`SELECT data, ${deliveryCreated} AS created_at, seq FROM compute_api_records
				WHERE kind = 'deliveries' AND ${clauses.join(" AND ")}
				ORDER BY ${deliveryCreated} DESC, seq DESC
				LIMIT ?`,
				params,
			);
			const items = rows.map((row) => parse<StoredDelivery>(row));
			const last = rows.at(-1);
			return {
				items,
				...(rows.length === take && last !== undefined
					? { next: { at: sqlNumber(last.created_at), seq: sqlNumber(last.seq) } satisfies NewestCursor }
					: {}),
			};
		},
		async listDueDeliveries(at, limit, options) {
			const take = Math.max(1, limit);
			const excluded = [...new Set(options?.excludeWebhookIds)].slice(0, SQL_IN_CHUNK - 2);
			const rows = await driver.query(listDueDeliveriesSql(excluded.length), [
				at,
				...excluded.map((id) => (postgres ? `"webhookId":${JSON.stringify(id)}` : id)),
				take,
			]);
			return rows.map((row) => parse<StoredDelivery>(row));
		},
		async completeDelivery(deliveryId, webhookId, apply) {
			const completePg = `WITH locked AS (
				SELECT kind, id, version, data
				FROM compute_api_records
				WHERE (kind = 'deliveries' AND id = ?) OR (kind = 'webhooks' AND id = ?)
				ORDER BY kind, id
				FOR UPDATE
			),
			ready AS (
				SELECT 1
				WHERE EXISTS (SELECT 1 FROM locked WHERE kind = 'deliveries' AND id = ? AND version = ? AND data = ?)
					AND EXISTS (SELECT 1 FROM locked WHERE kind = 'webhooks' AND id = ? AND version = ? AND data = ?)
			),
			updated_delivery AS (
				UPDATE compute_api_records
				SET data = ?, version = version + 1
				WHERE kind = 'deliveries' AND id = ? AND EXISTS (SELECT 1 FROM ready)
				RETURNING id
			),
			updated_webhook AS (
				UPDATE compute_api_records
				SET data = ?, version = version + 1
				WHERE kind = 'webhooks' AND id = ? AND EXISTS (SELECT 1 FROM ready)
				RETURNING id
			)
			SELECT d.id FROM updated_delivery d WHERE EXISTS (SELECT 1 FROM updated_webhook)`;
			const completeSqliteDelivery = `UPDATE compute_api_records
				SET data = ?, version = version + 1
				WHERE kind = 'deliveries' AND id = ? AND version = ? AND data = ?
					AND EXISTS (
						SELECT 1 FROM compute_api_records
						WHERE kind = 'webhooks' AND id = ? AND version = ? AND data = ?
					)
				RETURNING id`;
			const completeSqliteWebhook = `UPDATE compute_api_records
				SET data = ?, version = version + 1
				WHERE kind = 'webhooks' AND id = ? AND version = ? AND data = ?
					AND EXISTS (
						SELECT 1 FROM compute_api_records
						WHERE kind = 'deliveries' AND id = ? AND version = ? AND data = ?
					)
				RETURNING id`;
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [[deliveryRow], [webhookRow]] = await Promise.all([
					driver.query(SELECT_VERSIONED, [DELIVERIES, deliveryId]),
					driver.query(SELECT_VERSIONED, [WEBHOOKS, webhookId]),
				]);
				if (deliveryRow === undefined) return undefined;
				const currentDelivery = parse<StoredDelivery>(deliveryRow);
				const currentWebhook = webhookRow === undefined ? undefined : parse<StoredWebhook>(webhookRow);
				const next = apply(currentDelivery, currentWebhook);
				if (next === undefined) return undefined;
				const deliveryVersion = sqlNumber(deliveryRow.version);
				const deliveryData = String(deliveryRow.data);
				const nextDeliveryData = JSON.stringify(next.delivery);
				if (webhookRow === undefined || next.webhook === undefined) {
					const written = await driver.query(UPDATE_VERSIONED, [
						nextDeliveryData,
						DELIVERIES,
						deliveryId,
						deliveryVersion,
						deliveryData,
					]);
					if (written.length > 0) return JSON.parse(nextDeliveryData) as StoredDelivery;
					continue;
				}
				const webhookVersion = sqlNumber(webhookRow.version);
				const webhookData = String(webhookRow.data);
				const nextWebhookData = JSON.stringify(next.webhook);
				if (postgres) {
					const written = await driver.query(completePg, [
						deliveryId,
						webhookId,
						deliveryId,
						deliveryVersion,
						deliveryData,
						webhookId,
						webhookVersion,
						webhookData,
						nextDeliveryData,
						deliveryId,
						nextWebhookData,
						webhookId,
					]);
					if (written.length > 0) return JSON.parse(nextDeliveryData) as StoredDelivery;
					continue;
				}
				const sqliteStatements = [
					{
						sql: completeSqliteDelivery,
						params: [
							nextDeliveryData,
							deliveryId,
							deliveryVersion,
							deliveryData,
							webhookId,
							webhookVersion,
							webhookData,
						],
					},
					{
						sql: completeSqliteWebhook,
						params: [
							nextWebhookData,
							webhookId,
							webhookVersion,
							webhookData,
							deliveryId,
							deliveryVersion + 1,
							nextDeliveryData,
						],
					},
				];
				if (driver.batchQuery !== undefined) {
					const [writtenDelivery = [], writtenWebhook = []] = await driver.batchQuery(sqliteStatements);
					if (writtenDelivery.length > 0 && writtenWebhook.length > 0) {
						return JSON.parse(nextDeliveryData) as StoredDelivery;
					}
					continue;
				}
				await driver.batch(sqliteStatements);
				const [after] = await driver.query(SELECT_VERSIONED, [DELIVERIES, deliveryId]);
				if (
					after !== undefined &&
					sqlNumber(after.version) === deliveryVersion + 1 &&
					String(after.data) === nextDeliveryData
				) {
					return JSON.parse(nextDeliveryData) as StoredDelivery;
				}
			}
			throw new Error(
				`The delivery ${deliveryId} or webhook ${webhookId} kept changing while completing; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		deleteDeliveriesForWebhook: (webhookId, limit) =>
			deleteSome(driver, DELIVERIES, deliveryByWebhook, [webhookId], limit),
	};
}
