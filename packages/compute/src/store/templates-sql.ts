/** Templates in SQL (`store/templates.ts`). */
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import {
	type Bound,
	insertSql,
	nextSeq,
	parse,
	refuseClosed,
	SELECT_VERSIONED,
	sqlCollection,
	UPDATE_ATTEMPTS,
	UPDATE_VERSIONED,
	uniqueOf,
} from "./sql.ts";
import type { StoredTemplate, StoredTemplateVersion, TemplatesStore, TemplateWrites } from "./templates.ts";

/** The kinds of a template and of its versions. */
const TEMPLATES = "templates";
const TEMPLATE_VERSIONS = "templateVersions";

/**
 * `TemplateWrites` in SQL: each a `batchQuery` (one transaction) of the template's write (`RETURNING id`) and its
 * version's insert, which inserts only when the template's row then holds the written version and exact JSON text, so
 * a template write that didn't happen (another writer's came first or the account closed) records no version either.
 * Whether the write landed comes straight from the template statement's `RETURNING id`, with no follow-up `SELECT`.
 */
function sqlTemplateWrites(driver: SqlDriver): TemplateWrites {
	const postgres = driver.dialect === "postgres";
	const seq = nextSeq(postgres);
	const seqParams = (kind: string): SqlValue[] => (postgres ? [] : [kind]);
	const insertVersion = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records WHERE kind = ? AND id = ? AND version = ? AND data = ?)
		ON CONFLICT (kind, id) DO NOTHING
		RETURNING id`;
	const versionStatement = (
		version: StoredTemplateVersion,
		templateData: string,
		templateRowVersion: number,
	): Bound => ({
		sql: insertVersion,
		params: [
			TEMPLATE_VERSIONS,
			version.id,
			...seqParams(TEMPLATE_VERSIONS),
			JSON.stringify(version),
			TEMPLATES,
			version.templateId,
			templateRowVersion,
			templateData,
		],
	});
	const batchQuery = async (statements: readonly Bound[]) => {
		if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQL driver with batchQuery");
		try {
			return await driver.batchQuery(statements);
		} catch (error) {
			uniqueOf(TEMPLATES, error);
		}
	};
	return {
		async insert(template, version) {
			const data = JSON.stringify(template);
			const [written] = await batchQuery([
				insertSql(driver, TEMPLATES, template, "leave"),
				versionStatement(version, data, 1),
			]);
			if ((written?.length ?? 0) > 0) return true;
			await refuseClosed(driver, template.accountId);
			return false;
		},
		async update(id, change) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [TEMPLATES, id]);
				if (row === undefined) return undefined;
				const next = change(parse<StoredTemplate>(row));
				if (next === undefined) return undefined;
				const data = JSON.stringify(next.template);
				const wasVersion = sqlNumber(row.version);
				const params = [data, TEMPLATES, id, wasVersion, String(row.data)];
				if (next.version === undefined) {
					try {
						if ((await driver.query(UPDATE_VERSIONED, params)).length > 0) return JSON.parse(data) as StoredTemplate;
					} catch (error) {
						uniqueOf(TEMPLATES, error);
					}
					continue;
				}
				const [written] = await batchQuery([
					{ sql: UPDATE_VERSIONED, params },
					versionStatement(next.version, data, wasVersion + 1),
				]);
				if ((written?.length ?? 0) > 0) return JSON.parse(data) as StoredTemplate;
			}
			throw new Error(`The template ${id} kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
	};
}

/** `TemplatesStore` in SQL. */
export const sqlTemplates = (driver: SqlDriver): TemplatesStore => ({
	templates: sqlCollection(driver, TEMPLATES),
	templateVersions: sqlCollection(driver, TEMPLATE_VERSIONS),
	templateWrites: sqlTemplateWrites(driver),
	templateSnapshots: sqlCollection(driver, "templateSnapshots"),
	templateBases: sqlCollection(driver, "templateBases"),
});
