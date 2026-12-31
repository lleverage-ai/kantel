/** Ports, desktop, browser and SSH. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { id } from "./common.ts";

export const ExposePortBody = Type.Object(
	{
		port: Type.Integer({ minimum: 1, maximum: 65535 }),
		public: Type.Optional(
			Type.Boolean({ description: "Anyone with the URL may open it, with no token. Default false." }),
		),
	},
	{ title: "ExposePortBody" },
);

export const ExposedPort = Type.Object(
	{
		port: Type.Integer(),
		url: Type.String({
			description:
				"Its HTTPS URL. Unless `public`, the answer to exposing it carries a token anyone holding it may use, shown " +
				"only then (Kantel keeps its hash); listed, the URL has none. Exposing the port again gives a new token and " +
				"ends the old. Access through it ends when the key or sign-in that exposed it loses access to the sandbox.",
		}),
		public: Type.Boolean(),
		createdAt: Timestamp,
	},
	{ title: "ExposedPort" },
);

export const ExposedPortList = Type.Object({ items: Type.Array(ExposedPort) }, { title: "ExposedPortList" });

export const PortPath = Type.Object(
	{ sandboxId: id("The sandbox's ID."), port: Type.String({ pattern: "^[0-9]+$", description: "The port." }) },
	{ title: "PortPath" },
);

export const SshAccessBody = Type.Object(
	{
		publicKey: Type.Optional(
			Type.String({ description: "An OpenSSH public key to let in. Absent: Kantel makes a key pair for this access." }),
		),
		ttlMinutes: Type.Optional(
			Type.Integer({
				minimum: 5,
				maximum: 60,
				description:
					"How long a connection can be started with this access; one started in time stays open. Default 10.",
			}),
		),
	},
	{ title: "SshAccessBody" },
);

export const SshAccess = Type.Object(
	{
		host: Type.String({ description: "The SSH gateway's host name." }),
		port: Type.Integer(),
		user: Type.String({ description: "Names the sandbox to the gateway." }),
		command: Type.String({
			description: "A command line that connects, such as `ssh -p 2222 sbx_4kq9x2mt@ssh.example`.",
		}),
		proxyUrl: Type.Optional(
			Type.String({
				description:
					"When there is no SSH gateway to dial: a WebSocket URL carrying the sandbox's SSH as binary frames, for an `ssh -o ProxyCommand=…` (`kantel ssh-proxy` is one). Anyone holding it can start a connection until `expiresAt`.",
			}),
		),
		privateKey: Type.Optional(
			Type.String({ description: "When Kantel made the key pair: its private key, shown once." }),
		),
		hostKeyFingerprint: Type.Optional(Type.String()),
		expiresAt: Timestamp,
	},
	{ title: "SshAccess" },
);

export const ViewAccessBody = Type.Object(
	{
		viewOnly: Type.Optional(Type.Boolean({ description: "Watch only: no keyboard or mouse. Default false." })),
		ttlMinutes: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 60,
				description: "How long the URLs can be opened for; a view or connection opened in time stays open. Default 10.",
			}),
		),
	},
	{ title: "ViewAccessBody" },
);

export const DesktopAccess = Type.Object(
	{
		url: Type.String({ description: "Opens the desktop in a browser. Anyone holding it may use it until it expires." }),
		embedUrl: Type.String({ description: "The same, for an iframe." }),
		viewOnly: Type.Boolean(),
		expiresAt: Timestamp,
	},
	{ title: "DesktopAccess" },
);

export const BrowserAccess = Type.Object(
	{
		url: Type.String({
			description:
				"Watch and drive the sandbox's Chromium in a browser: the browser alone where `surface` is `browser`, else the " +
				"desktop it runs on.",
		}),
		embedUrl: Type.String({ description: "The same view, for an `<iframe>` in your own app." }),
		surface: Type.Union([Type.Literal("browser"), Type.Literal("desktop")], {
			description:
				"Experimental. What `url` shows: `browser`, the browser alone on a display of its own, sized to the viewer and " +
				"streamed only while someone watches; `desktop`, the sandbox's desktop with Chromium on it (an image without a " +
				"browser surface).",
		}),
		cdpUrl: Type.String({
			description: "A Chrome DevTools Protocol WebSocket URL, for Playwright's `connectOverCDP` or Puppeteer.",
		}),
		viewOnly: Type.Boolean(),
		expiresAt: Timestamp,
	},
	{ title: "BrowserAccess" },
);

export type ExposedPort = Static<typeof ExposedPort>;
