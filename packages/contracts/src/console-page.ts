/**
 * Headers both gateways send with the console's page. Its requests come from its own origin whoever shows it, so no
 * other site may put it in a frame. What it runs and loads is the page's own policy, which its build writes
 * (`apps/console/vite.config.ts`): a header can't, since a console and a gateway of different versions meet during a
 * deploy, and `frame-ancestors` only counts as a header.
 */
export const CONSOLE_PAGE_HEADERS = {
	"content-security-policy": "frame-ancestors 'none'",
	"x-frame-options": "DENY",
} as const;
