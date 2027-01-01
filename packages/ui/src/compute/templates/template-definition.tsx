// What a template's current version is: its image, size, variables, egress and scripts.

import { Badge } from "../../primitives/status.tsx";
import { Field, FieldList, Panel } from "../../primitives/surface.tsx";
import type { EgressGrant, Template } from "../compute-model.ts";
import { CodeWell, cellMono, SectionHeading } from "../parts.tsx";
import { resourcesText } from "./template-summary.ts";
import { baseText, imageText } from "./template-words.ts";

export function Definition({ template: { spec, version } }: { template: Pick<Template, "spec" | "version"> }) {
	const env = Object.entries(spec.env);
	return (
		<section className="flex flex-col gap-3" aria-labelledby="template-definition">
			<SectionHeading id="template-definition" title={`Definition (v${version})`} />
			<Panel>
				<FieldList>
					<Field
						label="Image"
						extra={spec.image.kind === "kantel-base" ? undefined : <Badge>Built in an isolated microVM</Badge>}
					>
						{spec.image.kind === "image" ? <span className={cellMono}>{spec.image.ref}</span> : imageText(spec)}
					</Field>
					{spec.image.kind === "image" ? null : (
						<Field
							label={spec.image.kind === "dockerfile" ? "Base (KANTEL_BASE)" : "Base"}
							extra={<Badge>{spec.base.channel === undefined ? "Pinned" : "Follows channel"}</Badge>}
						>
							<span className={cellMono}>{baseText(spec)}</span>
						</Field>
					)}
					<Field label="Resources">{resourcesText(spec)}</Field>
					<Field label="Variables">
						{env.length === 0 ? (
							<span className="text-muted">None</span>
						) : (
							<span className="flex flex-col gap-0.5 font-mono text-code">
								{env.map(([name, value]) => (
									<span key={name}>
										{name}=<span className="text-muted">{value}</span>
									</span>
								))}
							</span>
						)}
					</Field>
					<Field label="Egress">
						{spec.grants.length === 0 ? (
							<span className="text-muted">The account's proxy settings only</span>
						) : (
							<GrantList grants={spec.grants} />
						)}
					</Field>
				</FieldList>
				{spec.image.kind !== "dockerfile" ? null : (
					<Script title="Dockerfile, built with no build context" code={spec.image.dockerfile} />
				)}
				{spec.setup === undefined || spec.setup === "" ? null : (
					<Script title="Setup script, run once as root" code={spec.setup} />
				)}
			</Panel>
		</section>
	);
}

function Script({ title, code }: { title: string; code: string }) {
	return (
		<div className="flex flex-col gap-1">
			<span className="text-xs text-faint">{title}</span>
			<CodeWell label={title}>{code}</CodeWell>
		</div>
	);
}

function GrantList({ grants }: { grants: readonly EgressGrant[] }) {
	return (
		<span className="flex flex-col gap-0.5">
			{grants.map((grant) => (
				<span key={grant.id} className="inline-flex items-baseline gap-1.5">
					<Badge tone={grant.action === "allow" ? "done" : "error"}>
						{grant.action === "allow" ? "Allow" : "Deny"}
					</Badge>
					<span className="font-mono text-code">
						{grant.methods.length === 0 ? "" : `${grant.methods.join(", ")} `}
						{grant.host}
						{grant.paths.length === 0 ? "" : ` ${grant.paths.join(", ")}`}
					</span>
				</span>
			))}
		</span>
	);
}
