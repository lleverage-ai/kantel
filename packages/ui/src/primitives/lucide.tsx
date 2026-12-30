import {
	Activity,
	ArrowRightLeft,
	ArrowUp,
	BookOpen,
	Box,
	Building2,
	Camera,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronsUpDown,
	CircleDot,
	Download,
	Ellipsis,
	File,
	FileCode,
	FileImage,
	FileSpreadsheet,
	FileText,
	FolderClosed,
	FolderInput,
	Layers,
	LayoutTemplate,
	Link,
	ListFilter,
	LogOut,
	type LucideIcon,
	Maximize2,
	Monitor,
	Network,
	Pause,
	Pencil,
	Play,
	RefreshCw,
	RotateCcw,
	Server,
	Settings,
	ShieldCheck,
	Star,
	Trash2,
	Unplug,
	User,
	UserPlus,
	UserX,
	X,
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

export const MenuCheckIcon = /* @__PURE__ */ lucide(Check, "MenuCheckIcon");
export const MenuChevronIcon = /* @__PURE__ */ lucide(ChevronRight, "MenuChevronIcon");
export const EllipsisIcon = /* @__PURE__ */ lucide(Ellipsis, "EllipsisIcon");
export const FilterIcon = /* @__PURE__ */ lucide(ListFilter, "FilterIcon");
export const RenameIcon = /* @__PURE__ */ lucide(Pencil, "RenameIcon");
export const TrashIcon = /* @__PURE__ */ lucide(Trash2, "TrashIcon");
/** Your menu: the docs, and signing out. */
export const DocsIcon = /* @__PURE__ */ lucide(BookOpen, "DocsIcon");
export const SignOutIcon = /* @__PURE__ */ lucide(LogOut, "SignOutIcon");
/** A split button's caret: more ways to do its action. */
export const CaretIcon = /* @__PURE__ */ lucide(ChevronDown, "CaretIcon");
/** A sandbox's desktop. */
export const DesktopIcon = /* @__PURE__ */ lucide(Monitor, "DesktopIcon");
// A player's controls (a browser's replay).
export const PlayIcon = /* @__PURE__ */ lucide(Play, "PlayIcon");
export const PauseIcon = /* @__PURE__ */ lucide(Pause, "PauseIcon");
export const ReplayIcon = /* @__PURE__ */ lucide(RotateCcw, "ReplayIcon");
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
export const ExpandIcon = /* @__PURE__ */ lucide(ChevronsUpDown, "ExpandIcon");
export const UnplugIcon = /* @__PURE__ */ lucide(Unplug, "UnplugIcon");
export const ServerIcon = /* @__PURE__ */ lucide(Server, "ServerIcon");
/** A host moved to another pool. */
export const MoveIcon = /* @__PURE__ */ lucide(FolderInput, "MoveIcon");
/** A sandbox moved to another host. */
export const MoveHostIcon = /* @__PURE__ */ lucide(ArrowRightLeft, "MoveHostIcon");
/** Made the default: a pool new hosts join. */
export const DefaultIcon = /* @__PURE__ */ lucide(Star, "DefaultIcon");
// An environment: what a sandbox starts with (variables, protected values, secret files, repos and grants).
export const EnvironmentIcon = /* @__PURE__ */ lucide(Layers, "EnvironmentIcon");
export const ReconnectIcon = /* @__PURE__ */ lucide(RefreshCw, "ReconnectIcon");
export const ShieldCheckIcon = /* @__PURE__ */ lucide(ShieldCheck, "ShieldCheckIcon");
export const PersonIcon = /* @__PURE__ */ lucide(User, "PersonIcon");
/** Members' Invite, and revoking an invite. */
export const InviteIcon = /* @__PURE__ */ lucide(UserPlus, "InviteIcon");
export const RevokeInviteIcon = /* @__PURE__ */ lucide(UserX, "RevokeInviteIcon");
export const OrganisationIcon = /* @__PURE__ */ lucide(Building2, "OrganisationIcon");
/** The console's Settings, and the way back out of them to the sessions. */
export const SettingsIcon = /* @__PURE__ */ lucide(Settings, "SettingsIcon");
export const BackIcon = /* @__PURE__ */ lucide(ChevronLeft, "BackIcon");
/** The compute console's pages (src/compute/): sandboxes, snapshots, templates, the egress proxy, OpenTelemetry. */
export const SandboxIcon = /* @__PURE__ */ lucide(Box, "SandboxIcon");
export const SnapshotIcon = /* @__PURE__ */ lucide(Camera, "SnapshotIcon");
/** Templates (experimental): how a sandbox's machine is made. */
export const TemplateIcon = /* @__PURE__ */ lucide(LayoutTemplate, "TemplateIcon");
export const ProxyIcon = /* @__PURE__ */ lucide(Network, "ProxyIcon");
export const TelemetryIcon = /* @__PURE__ */ lucide(Activity, "TelemetryIcon");
/** The file browser (compute/snapshot-files.tsx) and its preview (preview/file-preview.tsx). */
export const FolderUpIcon = /* @__PURE__ */ lucide(ArrowUp, "FolderUpIcon");
export const LucideFolderIcon = /* @__PURE__ */ lucide(FolderClosed, "LucideFolderIcon");
export const DownloadIcon = /* @__PURE__ */ lucide(Download, "DownloadIcon");
export const CloseIcon = /* @__PURE__ */ lucide(X, "CloseIcon");
