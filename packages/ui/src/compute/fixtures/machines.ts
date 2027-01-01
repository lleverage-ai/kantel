// What a sample sandbox's machine has: its vCPUs, memory and disk, and what is in the image it booted.

import type { Sandbox, SandboxImage } from "../compute-model.ts";
import { DEFAULT_SANDBOX_SHAPES, type SandboxSize, sizeSpec } from "../compute-model.ts";

/** The sample hosts' disk for a microVM of `memoryMb`: the first preset's with at least that memory, else the last's. */
export const sampleDisk = (memoryMb: number): number => {
	const presets = DEFAULT_SANDBOX_SHAPES.microvm.presets;
	return (presets.find((preset) => preset.memoryMb >= memoryMb) ?? presets.at(-1))?.diskGb ?? 0;
};

/**
 * The sample's figures for one of its sandboxes: what its host said, else its size's in `SANDBOX_SIZES`, which are this
 * sample's sizes (and no real host's: the console never shows them for a real sandbox).
 */
export const sampleSpec = (
	box: Sandbox,
): { readonly vcpus: number; readonly memoryGb: number; readonly diskGb: number } =>
	box.resources ?? sizeSpec(box.size ?? "medium");

/** A sample microVM's machine, as its host would say: its size's figures. */
export const sampleResources = (size: SandboxSize) => {
	const { vcpus, memoryGb, diskGb } = sizeSpec(size);
	return { vcpus, memoryGb, diskGb };
};

/** Kantel's own image: a desktop, Chromium and Docker, with its agent built in. */
export const KANTEL_IMAGE: SandboxImage = {
	os: "Ubuntu 26.04 LTS",
	osId: "ubuntu",
	arch: "x86_64",
	libc: "glibc",
	shell: "/bin/bash",
	init: "systemd",
	injected: false,
	agentVersion: "0.42.0",
	desktop: { available: true, detail: "Xtigervnc, Openbox, Selkies" },
	browser: { available: true, detail: "Chromium" },
	docker: { available: true, detail: "dockerd 29.1" },
	kvm: true,
};

/** A plain Alpine image Kantel put its agent into: commands, files, ports and SSH, and nothing more. */
export const ALPINE_IMAGE: SandboxImage = {
	os: "Alpine Linux v3.22",
	osId: "alpine",
	arch: "x86_64",
	libc: "musl",
	shell: "/bin/sh",
	init: "kantel",
	injected: true,
	agentVersion: "0.42.0",
	desktop: { available: false, reason: "No desktop in this image" },
	browser: { available: false, reason: "No browser in this image" },
	docker: { available: false, reason: "No Docker in this image" },
	kvm: true,
};

/** Debian with Docker added and no desktop: Docker is there, the screens aren't. */
export const DEBIAN_DOCKER_IMAGE: SandboxImage = {
	os: "Debian GNU/Linux 13 (trixie)",
	osId: "debian",
	arch: "x86_64",
	libc: "glibc",
	shell: "/bin/bash",
	init: "kantel",
	injected: true,
	agentVersion: "0.42.0",
	desktop: { available: false, reason: "No desktop in this image" },
	browser: { available: false, reason: "No browser in this image" },
	docker: { available: true, detail: "dockerd 26.1.5" },
	kvm: true,
};
