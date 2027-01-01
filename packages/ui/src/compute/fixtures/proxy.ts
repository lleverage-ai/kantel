// The accounts' egress proxy settings: Lleverage's, an allow list behind its own proxy, and everyone else's, open.

import type { ProxySettings } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";

export const PROXY: ProxySettings = {
	accountId: LLEVERAGE.id,
	enabled: true,
	policy: "allowlist",
	allow: ["api.github.com", "*.githubusercontent.com", "registry.npmjs.org", "pypi.org", "*.pythonhosted.org"],
	deny: ["169.254.169.254"],
	upstream: { url: "https://mehen.internal.example.com:8443", authSet: true },
	logRequests: true,
};
