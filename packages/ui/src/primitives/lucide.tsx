import {
	Activity,
	AppWindow,
	Archive,
	ArchiveRestore,
	ArrowRightLeft,
	ArrowUp,
	Blocks,
	BookOpen,
	Bot,
	Box,
	Braces,
	Building2,
	Camera,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronsDownUp,
	ChevronsUpDown,
	CircleAlert,
	CircleDot,
	CreditCard,
	Download,
	Ellipsis,
	ExternalLink,
	Eye,
	EyeOff,
	File,
	FileCode,
	FileDiff,
	FileImage,
	FilePenLine,
	FileSpreadsheet,
	FileText,
	FolderClosed,
	FolderInput,
	KeyRound,
	Laptop,
	Layers,
	LayoutTemplate,
	Link,
	ListFilter,
	LogOut,
	type LucideIcon,
	Maximize2,
	Monitor,
	Moon,
	Network,
	Pause,
	Pencil,
	Pin,
	PinOff,
	Play,
	Plug,
	RectangleEllipsis,
	RefreshCw,
	RotateCcw,
	Search,
	Server,
	Settings,
	ShieldCheck,
	SkipBack,
	SkipForward,
	SquareCode,
	SquareTerminal,
	Star,
	Sun,
	Trash2,
	Unplug,
	User,
	UserPlus,
	UserX,
	WandSparkles,
	Webhook,
	X,
	Zap,
} from "lucide-react";
import type { IconProps } from "./icons.tsx";

// Lucide icons (lucide.dev) in Kantel's icon shape: 16px (14 small, 24 large), a 1.25px stroke whatever the size, in
// currentColor, decorative unless given a `label`. Imported one by one, so only the icons a screen uses are bundled.
// New menus and controls use these; the inline icons in icons.tsx stay until each is replaced.

const SIZES = { sm: 14, md: 16, lg: 24 } as const;

function lucide(Icon: LucideIcon, name: string) {
	function KantelLucide({ label, size = "md", className, ...rest }: IconProps) {
		return (
			<Icon
				size={SIZES[size]}
				strokeWidth={1.25}
				absoluteStrokeWidth
				className={`kt-icon kt-icon-${size}${className ? ` ${className}` : ""}`}
				{...(label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
				{...(rest as object)}
			/>
		);
	}
	KantelLucide.displayName = name;
	return KantelLucide;
}

export const ArchiveIcon = /* @__PURE__ */ lucide(Archive, "ArchiveIcon");
export const UnarchiveIcon = /* @__PURE__ */ lucide(ArchiveRestore, "UnarchiveIcon");
export const MenuCheckIcon = /* @__PURE__ */ lucide(Check, "MenuCheckIcon");
export const MenuChevronIcon = /* @__PURE__ */ lucide(ChevronRight, "MenuChevronIcon");
export const EllipsisIcon = /* @__PURE__ */ lucide(Ellipsis, "EllipsisIcon");
export const MarkReadIcon = /* @__PURE__ */ lucide(Eye, "MarkReadIcon");
export const MarkUnreadIcon = /* @__PURE__ */ lucide(EyeOff, "MarkUnreadIcon");
export const FilterIcon = /* @__PURE__ */ lucide(ListFilter, "FilterIcon");
export const RenameIcon = /* @__PURE__ */ lucide(Pencil, "RenameIcon");
export const PinIcon = /* @__PURE__ */ lucide(Pin, "PinIcon");
export const UnpinIcon = /* @__PURE__ */ lucide(PinOff, "UnpinIcon");
export const TrashIcon = /* @__PURE__ */ lucide(Trash2, "TrashIcon");
/** The theme switch's three choices: follow the device, light, dark. */
export const SystemThemeIcon = /* @__PURE__ */ lucide(Laptop, "SystemThemeIcon");
export const LightThemeIcon = /* @__PURE__ */ lucide(Sun, "LightThemeIcon");
export const DarkThemeIcon = /* @__PURE__ */ lucide(Moon, "DarkThemeIcon");
/** Your menu: the docs, and signing out. */
export const DocsIcon = /* @__PURE__ */ lucide(BookOpen, "DocsIcon");
export const SignOutIcon = /* @__PURE__ */ lucide(LogOut, "SignOutIcon");
/** A split button's caret: more ways to do its action. */
export const CaretIcon = /* @__PURE__ */ lucide(ChevronDown, "CaretIcon");
/** A sandbox's desktop. */
export const DesktopIcon = /* @__PURE__ */ lucide(Monitor, "DesktopIcon");
/** A subagent: the bot in T3 Code's subagent avatar. */
export const BotIcon = /* @__PURE__ */ lucide(Bot, "BotIcon");
// A player's controls (a browser's replay) and a link that opens in a new tab.
export const PlayIcon = /* @__PURE__ */ lucide(Play, "PlayIcon");
export const PauseIcon = /* @__PURE__ */ lucide(Pause, "PauseIcon");
export const ReplayIcon = /* @__PURE__ */ lucide(RotateCcw, "ReplayIcon");
export const PreviousStepIcon = /* @__PURE__ */ lucide(SkipBack, "PreviousStepIcon");
export const NextStepIcon = /* @__PURE__ */ lucide(SkipForward, "NextStepIcon");
export const ExternalLinkIcon = /* @__PURE__ */ lucide(ExternalLink, "ExternalLinkIcon");
export const FullScreenIcon = /* @__PURE__ */ lucide(Maximize2, "FullScreenIcon");
/** A new link, with a token of its own, to something private: a sandbox's port. */
export const NewLinkIcon = /* @__PURE__ */ lucide(Link, "NewLinkIcon");
/** Something that happened to a sandbox, in its log: started, a snapshot taken, stopped. */
export const EventIcon = /* @__PURE__ */ lucide(CircleDot, "EventIcon");
// File types, for attachment cards (`file-icons.ts`).
export const LucideFileIcon = /* @__PURE__ */ lucide(File, "LucideFileIcon");
export const FileTextIcon = /* @__PURE__ */ lucide(FileText, "FileTextIcon");
export const FileImageIcon = /* @__PURE__ */ lucide(FileImage, "FileImageIcon");
export const FileCodeIcon = /* @__PURE__ */ lucide(FileCode, "FileCodeIcon");
export const FileSpreadsheetIcon = /* @__PURE__ */ lucide(FileSpreadsheet, "FileSpreadsheetIcon");
// The file and shell tools' cards (`session/tool-views.tsx`): a file written, a file edited, a terminal, the raw call,
// and a long view's expand and collapse.
export const FileWriteIcon = /* @__PURE__ */ lucide(FilePenLine, "FileWriteIcon");
export const FileDiffIcon = /* @__PURE__ */ lucide(FileDiff, "FileDiffIcon");
export const TerminalWindowIcon = /* @__PURE__ */ lucide(SquareTerminal, "TerminalWindowIcon");
export const RawIcon = /* @__PURE__ */ lucide(Braces, "RawIcon");
/** A script the agent ran (code mode's `codemode` calls). */
export const ScriptIcon = /* @__PURE__ */ lucide(SquareCode, "ScriptIcon");
export const ExpandIcon = /* @__PURE__ */ lucide(ChevronsUpDown, "ExpandIcon");
export const CollapseIcon = /* @__PURE__ */ lucide(ChevronsDownUp, "CollapseIcon");
// The Connections page (src/connections/): a connection, the catalogue, a remote MCP server, a key, an OAuth app, and
// a connection's owner (a person, a project, the organisation).
export const PlugIcon = /* @__PURE__ */ lucide(Plug, "PlugIcon");
export const UnplugIcon = /* @__PURE__ */ lucide(Unplug, "UnplugIcon");
export const CatalogueIcon = /* @__PURE__ */ lucide(Blocks, "CatalogueIcon");
export const ServerIcon = /* @__PURE__ */ lucide(Server, "ServerIcon");
/** A host moved to another pool. */
export const MoveIcon = /* @__PURE__ */ lucide(FolderInput, "MoveIcon");
/** A sandbox moved to another host. */
export const MoveHostIcon = /* @__PURE__ */ lucide(ArrowRightLeft, "MoveHostIcon");
/** Made the default: a pool new hosts join. */
export const DefaultIcon = /* @__PURE__ */ lucide(Star, "DefaultIcon");
// An environment: what a sandbox starts with (variables, protected values, secret files, repos and grants).
export const EnvironmentIcon = /* @__PURE__ */ lucide(Layers, "EnvironmentIcon");
export const KeyRoundIcon = /* @__PURE__ */ lucide(KeyRound, "KeyRoundIcon");
export const AppWindowIcon = /* @__PURE__ */ lucide(AppWindow, "AppWindowIcon");
export const LucideSearchIcon = /* @__PURE__ */ lucide(Search, "LucideSearchIcon");
export const ReconnectIcon = /* @__PURE__ */ lucide(RefreshCw, "ReconnectIcon");
export const ShieldCheckIcon = /* @__PURE__ */ lucide(ShieldCheck, "ShieldCheckIcon");
export const PersonIcon = /* @__PURE__ */ lucide(User, "PersonIcon");
/** Members' Invite, and revoking an invite. */
export const InviteIcon = /* @__PURE__ */ lucide(UserPlus, "InviteIcon");
export const RevokeInviteIcon = /* @__PURE__ */ lucide(UserX, "RevokeInviteIcon");
export const ProjectIcon = /* @__PURE__ */ lucide(FolderClosed, "ProjectIcon");
export const OrganisationIcon = /* @__PURE__ */ lucide(Building2, "OrganisationIcon");
/** Connections' setup tiers: nothing to set up, a code to type, an app made with Kantel's help. */
export const NoSetupIcon = /* @__PURE__ */ lucide(Zap, "NoSetupIcon");
export const SignInCodeIcon = /* @__PURE__ */ lucide(RectangleEllipsis, "SignInCodeIcon");
export const GuidedSetupIcon = /* @__PURE__ */ lucide(WandSparkles, "GuidedSetupIcon");
/** The console's Settings, and the way back out of them to the sessions. */
export const SettingsIcon = /* @__PURE__ */ lucide(Settings, "SettingsIcon");
export const BackIcon = /* @__PURE__ */ lucide(ChevronLeft, "BackIcon");
/** A step in a collapsed section of work failed: T3 Code's failure mark (CircleAlertIcon) on its line. */
export const StepFailedIcon = /* @__PURE__ */ lucide(CircleAlert, "StepFailedIcon");
/** The compute console's pages (src/compute/): sandboxes, snapshots, the egress proxy, webhooks, OpenTelemetry, billing. */
export const SandboxIcon = /* @__PURE__ */ lucide(Box, "SandboxIcon");
export const SnapshotIcon = /* @__PURE__ */ lucide(Camera, "SnapshotIcon");
/** Templates (experimental): how a sandbox's machine is made. */
export const TemplateIcon = /* @__PURE__ */ lucide(LayoutTemplate, "TemplateIcon");
export const ProxyIcon = /* @__PURE__ */ lucide(Network, "ProxyIcon");
export const WebhookIcon = /* @__PURE__ */ lucide(Webhook, "WebhookIcon");
export const TelemetryIcon = /* @__PURE__ */ lucide(Activity, "TelemetryIcon");
export const BillingIcon = /* @__PURE__ */ lucide(CreditCard, "BillingIcon");
/** The file browser (compute/snapshot-files.tsx) and its preview (preview/file-preview.tsx). */
export const FolderUpIcon = /* @__PURE__ */ lucide(ArrowUp, "FolderUpIcon");
export const LucideFolderIcon = /* @__PURE__ */ lucide(FolderClosed, "LucideFolderIcon");
export const DownloadIcon = /* @__PURE__ */ lucide(Download, "DownloadIcon");
export const CloseIcon = /* @__PURE__ */ lucide(X, "CloseIcon");
