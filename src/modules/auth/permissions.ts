/**
 * Portal roles and the permission matrix. This file is the single source of truth for what each
 * role may do; routes declare one permission each (admin.routes.ts) and are denied by default.
 *
 * Granting FINANCE anything beyond read access (cancel, credit notes, regenerate, replays) is a
 * business decision: add the permission to FINANCE_PERMISSIONS only with written approval.
 */

export const ADMIN_ROLES = ["ADMIN", "FINANCE"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];
export const isAdminRole = (v: unknown): v is AdminRole => typeof v === "string" && (ADMIN_ROLES as readonly string[]).includes(v);

export const PERMISSIONS = [
  // Read-only
  "session:read", // GET /me
  "invoices:read", // invoice list, detail, invoice history
  "documents:download", // presigned PDF links for invoices and credit notes
  "analytics:read", // revenue summaries (aggregates only)
  "series:read", // series list, number register
  "catalog:read", // suppliers, products
  "integrations:read",
  "operations:read", // events, callbacks, system metrics
  "audit:read", // full audit log (includes security events, IPs)
  "users:read",
  // Non-destructive management
  "documents:regenerate",
  "operations:replay", // replay failed events / callbacks
  // Financially consequential
  "invoices:cancel",
  "credit_notes:issue",
  "reservations:manage", // reserve, use (issues an invoice), void
  // Administrative
  "catalog:manage",
  "integrations:manage", // includes API keys and webhook secrets
  "users:manage", // create, enable/disable, change role
  // Development/staging only: the purge routes are not mounted in production and the database
  // rejects the operation there (docs/architecture/TEST_INVOICE_PURGE.md).
  "invoices:purge_test",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** FINANCE: revenue analytics and generated-invoice read access. Nothing that changes a record. */
const FINANCE_PERMISSIONS: readonly Permission[] = ["session:read", "invoices:read", "documents:download", "analytics:read"];

export const ROLE_PERMISSIONS: Readonly<Record<AdminRole, ReadonlySet<Permission>>> = Object.freeze({
  ADMIN: new Set<Permission>(PERMISSIONS),
  FINANCE: new Set<Permission>(FINANCE_PERMISSIONS),
});

/** Fail-closed: an unknown role or permission is never granted. */
export function hasPermission(role: unknown, permission: Permission): boolean {
  return isAdminRole(role) && ROLE_PERMISSIONS[role].has(permission);
}

export const permissionsOf = (role: AdminRole): Permission[] => PERMISSIONS.filter((p) => ROLE_PERMISSIONS[role].has(p));
