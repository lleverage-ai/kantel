// The deployment's base images, with their builds, scans and the templates that follow them, and the base each sample
// sandbox is on.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type {
	BaseImage,
	BaseImagesOverview,
	BaseImagesSource,
	BaseImageTemplate,
	BaseImageVersion,
	ImageBuildReason,
	ImageFinding,
	ImageScan,
	ImageSeverity,
	SandboxBase,
} from "../compute-model.ts";
import type { FixtureClock, FixtureState } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

/** The latest `sandbox` base image on the stable channel: a rebuild for a fixable vulnerability, three hours ago. */
export const SANDBOX_IMAGE_LATEST = { version: "2026.11.04.812", builtAt: FIXTURE_NOW - 3 * HOUR } as const;

/** The latest `browser` base image: the daily rebuild, nine hours ago. */
export const BROWSER_IMAGE_LATEST = { version: "2026.11.03.811", builtAt: FIXTURE_NOW - 9 * HOUR } as const;

/** A base on `image` at `version`: the latest, or behind it by `behind`, with security fixes waiting if `security`. */
export const onBase = (
	image: string,
	latest: { readonly version: string; readonly builtAt: number },
	version: string,
	behind?: { readonly days: number; readonly versions: number },
	security = false,
): SandboxBase => ({
	image,
	version,
	outdated: behind !== undefined,
	latest,
	...(behind === undefined ? {} : { behind }),
	...(security ? { security: true } : {}),
});

/** A record with its base image's latest build time moved by `at`, as its other times are. */
export const movedBase = <T extends { readonly base?: SandboxBase }>(record: T, at: FixtureClock["at"]): T => {
	const latest = record.base?.latest;
	if (record.base === undefined || latest === undefined) return record;
	return { ...record, base: { ...record.base, latest: { ...latest, builtAt: at(latest.builtAt) } } };
};

/** A sample image digest: `sha256:` and 64 hex digits, the same for the same seed. Not a real image's. */
export function sampleDigest(seed: string): string {
	let hash = 2_166_136_261;
	let hex = "";
	for (let round = 0; hex.length < 64; round += 1) {
		for (const char of `${seed}/${round}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16_777_619) >>> 0;
		hex += hash.toString(16).padStart(8, "0");
	}
	return `sha256:${hex.slice(0, 64)}`;
}

/** A scan that found `findings`, counted as a scanner counts them. */
function sampleScan(scannedAt: number, findings: readonly ImageFinding[] = []): ImageScan {
	const counts: Record<ImageSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
	for (const finding of findings) counts[finding.severity] += 1;
	const fixable = (severity: ImageSeverity) =>
		findings.filter((finding) => finding.severity === severity && finding.fixed !== undefined).length;
	return {
		scanner: "trivy 0.67.2",
		scannedAt,
		counts,
		fixable: { critical: fixable("critical"), high: fixable("high") },
		findings,
	};
}

const imageVersion = (
	image: string,
	version: string,
	builtAt: number,
	reason: ImageBuildReason,
	scan?: ImageScan,
): BaseImageVersion => ({
	version,
	digest: sampleDigest(`${image}@${version}`),
	builtAt,
	signed: true,
	reason,
	...(scan === undefined ? {} : { scan }),
});

const baseImage = (name: string, versions: readonly BaseImageVersion[]): BaseImage => ({
	name,
	// The microVM host images are GitHub Releases; the others are containers on GHCR.
	repository:
		name === "host"
			? `https://github.com/lleverage-ai/kantel/releases/download/${versions[0]?.version ?? "host-images"}`
			: `ghcr.io/lleverage-ai/kantel-${name}`,
	channel: "stable",
	...(versions[0] === undefined ? {} : { latest: versions[0] }),
	versions,
});

/** What the browser image's latest scan found: a Critical in openssl with a fix out, and a High with none yet. */
export const BROWSER_FINDINGS: readonly ImageFinding[] = [
	{
		id: "CVE-2026-31789",
		severity: "critical",
		package: "openssl",
		installed: "3.0.13-0ubuntu3.5",
		fixed: "3.0.13-0ubuntu3.6",
		title: "openssl: heap overflow in X.509 name constraint checks",
	},
	{
		id: "CVE-2026-28114",
		severity: "high",
		package: "libxml2",
		installed: "2.9.14+dfsg-1.3ubuntu3.4",
		title: "libxml2: use after free in xmlXIncludeCopyNode",
	},
	{
		id: "CVE-2026-20417",
		severity: "medium",
		package: "curl",
		installed: "8.5.0-2ubuntu10.6",
		fixed: "8.5.0-2ubuntu10.7",
		title: "curl: cookie leak across redirects to another port",
	},
	{
		id: "GHSA-7q4v-9hx2-mq3c",
		severity: "low",
		package: "node-tar",
		installed: "6.2.0",
		fixed: "6.2.1",
	},
];

/**
 * The deployment's base images and templates, at `at` (the fixtures' clock): the sandbox image just rebuilt for a
 * fixable vulnerability, the browser image's scan finding a fixable Critical, the rest clean; one template rebuilding,
 * one pinned behind, one current.
 */
function sampleImages(at: (time: number) => number): BaseImagesOverview {
	const ago = (ms: number) => at(FIXTURE_NOW - ms);
	const latest = (image: { readonly version: string; readonly builtAt: number }) => ({
		version: image.version,
		builtAt: at(image.builtAt),
	});
	const sandboxLatest = latest(SANDBOX_IMAGE_LATEST);
	const browserLatest = latest(BROWSER_IMAGE_LATEST);
	const images: readonly BaseImage[] = [
		baseImage("sandbox", [
			imageVersion("sandbox", SANDBOX_IMAGE_LATEST.version, sandboxLatest.builtAt, "cve", sampleScan(ago(2 * HOUR))),
			imageVersion("sandbox", "2026.11.02.811", ago(2 * DAY + 3 * HOUR), "daily"),
			imageVersion("sandbox", "2026.10.31.810", ago(4 * DAY + 3 * HOUR), "daily"),
		]),
		baseImage("browser", [
			imageVersion(
				"browser",
				BROWSER_IMAGE_LATEST.version,
				browserLatest.builtAt,
				"daily",
				sampleScan(ago(HOUR), BROWSER_FINDINGS),
			),
			imageVersion("browser", "2026.11.02.810", ago(DAY + 9 * HOUR), "daily"),
		]),
		baseImage("isolate-host", [
			imageVersion("isolate-host", "2026.11.04.812", ago(4 * HOUR), "daily", sampleScan(ago(3 * HOUR))),
			imageVersion("isolate-host", "2026.11.03.811", ago(DAY + 4 * HOUR), "daily"),
		]),
		baseImage("host", [
			imageVersion("host", "host-images-20261104.812", ago(5 * HOUR), "push", sampleScan(ago(4 * HOUR))),
			imageVersion("host", "host-images-20261103.811", ago(DAY + 5 * HOUR), "daily"),
		]),
	];
	const templates: readonly BaseImageTemplate[] = [
		{
			id: "tpl_node22",
			name: "node-22",
			image: "sandbox",
			channel: "stable",
			base: onBase("sandbox", sandboxLatest, "2026.11.02.811", { days: 2, versions: 1 }, true),
			rebuilding: true,
		},
		{
			id: "tpl_python313",
			name: "python-3.13",
			image: "sandbox",
			pinned: sampleDigest("sandbox@2026.10.31.810"),
			base: onBase("sandbox", sandboxLatest, "2026.10.31.810", { days: 4, versions: 2 }, true),
			rebuilding: false,
		},
		{
			id: "tpl_browser_agent",
			name: "browser-agent",
			image: "browser",
			channel: "stable",
			base: onBase("browser", browserLatest, BROWSER_IMAGE_LATEST.version),
			rebuilding: false,
		},
	];
	return {
		images,
		templates,
		indexUrl: "https://github.com/lleverage-ai/kantel/releases/download/base-images/index.json",
		generatedAt: ago(20 * MINUTE),
	};
}

export const createImageFixtures = ({ options, gate, at }: FixtureState): BaseImagesSource => ({
	overview: () =>
		gate(() =>
			options.empty === true
				? {
						images: [],
						templates: [],
						indexUrl: "https://github.com/lleverage-ai/kantel/releases/download/base-images/index.json",
					}
				: sampleImages(at),
		),
});
