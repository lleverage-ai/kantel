/** Templates in SQL (`store/templates.ts`). */
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import {
	insertSql,
	nextSeq,
	parse,
	refuseClosed,
	SELECT_DATA,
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
 * `TemplateWrites` in SQL: each a batch (one transaction) of the template's write and its version's insert, which
 * inserts only when the template's row then holds exactly the template written, so a template write that didn't happen
 * (another writer's came first) records no version either. Whether the batch wrote is read back from the version, which
 * is never changed, rather than the template, which another writer may already have changed again: by the version's
 * `writeId`, each attempt's own, never by what the version says, which another writer's may say too (the same spec
 * with another name or description, say).
 */
function sqlTemplateWrites(driver: SqlDriver): TemplateWrites {
	const postgres = driver.dialect === "postgres";
	const seq = nextSeq(postgres);
	const seqParams = (kind: string): SqlValue[] => (postgres ? [] : [kind]);
	const insertVersion = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records WHERE kind = ? AND id = ? AND data = ?)
		ON CONFLICT (kind, id) DO NOTHING`;
	const versionStatement = (version: StoredTemplateVersion, templateData: string, writeId: string) => ({
		sql: insertVersion,
		params: [
			TEMPLATE_VERSIONS,
			version.id,
			...seqParams(TEMPLATE_VERSIONS),
			JSON.stringify({ ...version, writeId } satisfies StoredTemplateVersion),
			TEMPLATES,
			version.templateId,
			templateData,
		],
	});
	const batch = async (statements: Parameters<SqlDriver["batch"]>[0]) => {
		try {
			await driver.batch(statements);
		} catch (error) {
			uniqueOf(TEMPLATES, error);
		}
	};
	/** Whether the version `id` is recorded by the write `writeId`. */
	const recordedBy = async (id: string, writeId: string): Promise<boolean> => {
		const [row] = await driver.query(SELECT_DATA, [TEMPLATE_VERSIONS, id]);
		return row !== undefined && parse<StoredTemplateVersion>(row).writeId === writeId;
	};
	return {
		async insert(template, version) {
			const data = JSON.stringify(template);
			const writeId = crypto.randomUUID();
			await batch([insertSql(driver, TEMPLATES, template, "leave"), versionStatement(version, data, writeId)]);
			if (await recordedBy(version.id, writeId)) return true;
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
				const params = [data, TEMPLATES, id, sqlNumber(row.version), String(row.data)];
				if (next.version === undefined) {
					try {
						if ((await driver.query(UPDATE_VERSIONED, params)).length > 0) return JSON.parse(data) as StoredTemplate;
					} catch (error) {
						uniqueOf(TEMPLATES, error);
					}
					continue;
				}
				const writeId = crypto.randomUUID();
				await batch([{ sql: UPDATE_VERSIONED, params }, versionStatement(next.version, data, writeId)]);
				if (await recordedBy(next.version.id, writeId)) return JSON.parse(data) as StoredTemplate;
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
