import { z } from "zod";
import type { Db } from "../../infrastructure/database/prisma";
import { isUniqueViolation, withTransaction } from "../../infrastructure/database/transaction";
import { ADMIN_LOCKOUT_MINUTES, ADMIN_LOGIN_MAX_FAILURES } from "../../shared/config/constants";
import { AppError } from "../../shared/errors/app.error";
import { adminAudit, audit, type AdminActor } from "../audit/audit.service";
import { revokeAllForAdmin } from "./refresh-token.repository";
import { dummyPasswordHash, hashPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, verifyPassword } from "./password.service";
import { ADMIN_ROLES, isAdminRole, type AdminRole } from "./permissions";

/**
 * Portal roles: ADMIN (full administrative access) and FINANCE (analytics and read access to
 * generated invoices). Integrations (API key + HMAC) and end-customers are not portal users.
 */
export const ADMIN_ROLE = "ADMIN" as const;
export { ADMIN_ROLES, type AdminRole };

/** One password policy for every admin password: seed, protected creation and reset. */
export const adminPasswordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

/** Enforced inside every service that sets a password, not only at the HTTP/CLI boundary. Never echoes the value. */
function assertAdminPassword(password: string): string {
  const parsed = adminPasswordSchema.safeParse(password);
  if (!parsed.success) throw new AppError("VALIDATION_FAILED", `Password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters`);
  return parsed.data;
}

export const loginSchema = z.strictObject({
  email: z
    .email()
    .max(254)
    .transform((e) => e.toLowerCase()),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

export const createAdminSchema = z.strictObject({
  email: z
    .email()
    .max(254)
    .transform((e) => e.toLowerCase()),
  name: z.string().trim().min(1).max(100),
  // Required: a privilege must always be assigned explicitly, never by default.
  role: z.enum(ADMIN_ROLES),
  password: adminPasswordSchema,
});

export const adminRoleSchema = z.strictObject({ role: z.enum(ADMIN_ROLES) });

/**
 * First-admin setup and protected "add administrator": name, email, password only. Strict, so a
 * client-supplied `role` (or any other field) is rejected; the ADMIN role is assigned server side.
 */
export const adminAccountSchema = z.strictObject({
  email: z
    .email()
    .max(254)
    .transform((e) => e.toLowerCase()),
  name: z.string().trim().min(1).max(100),
  password: adminPasswordSchema,
});

export interface AdminPrincipal {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
}

/**
 * Email + password login with per-account lockout. Unknown emails cost the same as wrong
 * passwords. Every outcome is audited.
 */
export async function login(db: Db, input: z.infer<typeof loginSchema>, ctx: { ip?: string; requestId?: string }): Promise<AdminPrincipal> {
  const user = await db.adminUser.findUnique({ where: { email: input.email } });
  const now = new Date();
  if (!user) {
    await verifyPassword(input.password, await dummyPasswordHash());
    await audit(db, {
      actorType: "ADMIN",
      action: "LOGIN_FAILED",
      entityType: "admin_user",
      details: { reason: "unknown_email" },
      ip: ctx.ip,
      requestId: ctx.requestId,
    });
    throw new AppError("UNAUTHENTICATED", "Invalid email or password");
  }
  if (user.lockedUntil && user.lockedUntil > now) {
    await audit(db, {
      actorType: "ADMIN",
      actorId: user.id,
      action: "LOGIN_LOCKED",
      entityType: "admin_user",
      entityId: user.id,
      ip: ctx.ip,
      requestId: ctx.requestId,
    });
    throw new AppError("ACCOUNT_LOCKED", "Account temporarily locked after repeated failures");
  }
  const ok = await verifyPassword(input.password, user.passwordHash);
  // A row with a role this build does not know is treated like a disabled account (fail-closed).
  if (!ok || user.status !== "ACTIVE" || !isAdminRole(user.role)) {
    const failures = user.failedLoginCount + 1;
    await db.adminUser.update({
      where: { id: user.id },
      data: {
        failedLoginCount: failures >= ADMIN_LOGIN_MAX_FAILURES ? 0 : failures,
        ...(failures >= ADMIN_LOGIN_MAX_FAILURES && { lockedUntil: new Date(now.getTime() + ADMIN_LOCKOUT_MINUTES * 60_000) }),
      },
    });
    await audit(db, {
      actorType: "ADMIN",
      actorId: user.id,
      action: "LOGIN_FAILED",
      entityType: "admin_user",
      entityId: user.id,
      details: { reason: !ok ? "bad_password" : user.status !== "ACTIVE" ? "disabled" : "unknown_role" },
      ip: ctx.ip,
      requestId: ctx.requestId,
    });
    throw new AppError("UNAUTHENTICATED", "Invalid email or password");
  }
  await db.adminUser.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now } });
  await audit(db, {
    actorType: "ADMIN",
    actorId: user.id,
    action: "LOGIN_SUCCEEDED",
    entityType: "admin_user",
    entityId: user.id,
    details: { role: user.role },
    ip: ctx.ip,
    requestId: ctx.requestId,
  });
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

/** Re-validates the session's user on every request so disabling an account takes effect immediately. */
export async function loadActivePrincipal(db: Db, id: string): Promise<AdminPrincipal | null> {
  const u = await db.adminUser.findUnique({ where: { id }, select: { id: true, email: true, name: true, role: true, status: true } });
  return u && u.status === "ACTIVE" && isAdminRole(u.role) ? { id: u.id, email: u.email, name: u.name, role: u.role } : null;
}

export async function createAdminUser(db: Db, actor: AdminActor | null, input: z.infer<typeof createAdminSchema>) {
  const passwordHash = await hashPassword(assertAdminPassword(input.password));
  try {
    return await withTransaction(db, async (tx) => {
      const u = await tx.adminUser.create({
        data: { email: input.email, name: input.name, role: input.role, passwordHash },
        select: { id: true, email: true, name: true, role: true, status: true, createdAt: true },
      });
      if (actor) await adminAudit(tx, actor, "ADMIN_USER_CREATED", "admin_user", u.id, { email: u.email, role: u.role });
      else await audit(tx, { actorType: "SYSTEM", action: "ADMIN_USER_SEEDED", entityType: "admin_user", entityId: u.id, details: { role: u.role } });
      return u;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("CONFLICT", "An admin with this email already exists");
    throw e;
  }
}

/**
 * Creates the first ADMIN only when no ADMIN exists. A transaction-scoped advisory lock
 * serialises concurrent runs so two seeds can never both create one. Never touches an
 * existing account or password.
 */
export async function ensureInitialAdmin(db: Db, input: z.infer<typeof createAdminSchema>): Promise<{ created: boolean; email: string }> {
  const passwordHash = await hashPassword(assertAdminPassword(input.password));
  return withTransaction(db, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('sb_initial_admin'))`;
    const existing = await tx.adminUser.findFirst({ where: { role: "ADMIN" }, select: { email: true }, orderBy: { createdAt: "asc" } });
    if (existing) return { created: false, email: existing.email };
    const u = await tx.adminUser.create({ data: { email: input.email, name: input.name, role: "ADMIN", passwordHash }, select: { id: true, email: true } });
    await audit(tx, { actorType: "SYSTEM", action: "ADMIN_USER_SEEDED", entityType: "admin_user", entityId: u.id, details: { role: "ADMIN" } });
    return { created: true, email: u.email };
  });
}

/**
 * Public setup is open only while the admin_user table is completely empty. Any existing portal
 * account (seeded or created, ADMIN or FINANCE, active or disabled) closes it, so it can never be
 * used to escalate past an existing account. Reveals nothing but this one boolean.
 */
export async function getSetupStatus(db: Db): Promise<{ needsSetup: boolean }> {
  const any = await db.adminUser.findFirst({ select: { id: true } });
  return { needsSetup: any === null };
}

/**
 * Creates the first ADMIN from the login page. Exactly one of any number of concurrent calls can
 * succeed: every call takes the same transaction-scoped advisory lock as the seed, then re-checks
 * emptiness while holding it; later calls see the committed row and get 409. The cheap pre-check
 * avoids hashing a password (CPU) once setup is complete.
 */
export async function setupInitialAdmin(db: Db, input: z.infer<typeof adminAccountSchema>, ctx: { ip?: string; requestId?: string }) {
  const closed = () => new AppError("CONFLICT", "Initial setup has already been completed");
  if (!(await getSetupStatus(db)).needsSetup) throw closed();
  const passwordHash = await hashPassword(assertAdminPassword(input.password));
  try {
    return await withTransaction(
      db,
      async (tx) => {
        // Same lock key as ensureInitialAdmin (seed): the seed and public setup serialise on it.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('sb_initial_admin'))`;
        if (await tx.adminUser.findFirst({ select: { id: true } })) throw closed();
        const u = await tx.adminUser.create({
          data: { email: input.email, name: input.name, role: "ADMIN", passwordHash },
          select: { id: true, email: true, name: true, role: true, status: true, createdAt: true },
        });
        await audit(tx, {
          actorType: "SYSTEM",
          action: "ADMIN_USER_SEEDED",
          entityType: "admin_user",
          entityId: u.id,
          details: { role: "ADMIN", method: "setup" },
          ip: ctx.ip,
          requestId: ctx.requestId,
        });
        return u;
      },
      { name: "admin_setup" },
    );
  } catch (e) {
    if (isUniqueViolation(e)) throw closed();
    throw e;
  }
}

/**
 * Additional administrator, created by an authenticated ADMIN (route permission users:manage).
 * One service for the login-page and dashboard flows; the role is always ADMIN, set here.
 */
export function createAdditionalAdmin(db: Db, actor: AdminActor, input: z.infer<typeof adminAccountSchema>) {
  return createAdminUser(db, actor, { ...input, role: ADMIN_ROLE });
}

/**
 * Self-service administrator registration (POST /api/admin/auth/register). Always creates an
 * active ADMIN with explicit role assignment and fails with 409 on duplicate email.
 */
export async function registerAdmin(db: Db, input: z.infer<typeof adminAccountSchema>, ctx: { ip?: string; requestId?: string }): Promise<AdminPrincipal> {
  const passwordHash = await hashPassword(assertAdminPassword(input.password));
  try {
    return await withTransaction(db, async (tx) => {
      const u = await tx.adminUser.create({
        data: { email: input.email, name: input.name, role: ADMIN_ROLE, passwordHash },
        select: { id: true, email: true, name: true, role: true },
      });
      await audit(tx, {
        actorType: "ADMIN",
        actorId: u.id,
        action: "ADMIN_REGISTERED",
        entityType: "admin_user",
        entityId: u.id,
        details: { role: ADMIN_ROLE, method: "register" },
        ip: ctx.ip,
        requestId: ctx.requestId,
      });
      return { id: u.id, email: u.email, name: u.name, role: u.role as AdminRole };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("CONFLICT", "An admin with this email already exists");
    throw e;
  }
}

export const resetPasswordSchema = adminPasswordSchema;

/**
 * Operator-only password reset (CLI; there is deliberately no HTTP endpoint). Changes only
 * the password hash and the failed-login/lockout fields; role and status are untouched.
 * Revokes every refresh-token family of the account in the same transaction, which also ends
 * every outstanding access token (they are checked against their family on each request).
 */
export async function resetAdminPassword(db: Db, email: string, password: string): Promise<void> {
  const passwordHash = await hashPassword(assertAdminPassword(password));
  await withTransaction(db, async (tx) => {
    const user = await tx.adminUser.findUnique({ where: { email: email.toLowerCase() }, select: { id: true } });
    if (!user) throw new AppError("NOT_FOUND", `Admin account ${email} was not found`);
    await tx.adminUser.update({ where: { id: user.id }, data: { passwordHash, failedLoginCount: 0, lockedUntil: null } });
    const revokedTokens = await revokeAllForAdmin(tx, user.id, "PASSWORD_RESET");
    await audit(tx, {
      actorType: "SYSTEM",
      action: "ADMIN_PASSWORD_RESET",
      entityType: "admin_user",
      entityId: user.id,
      details: { method: "cli", revokedTokens },
    });
  });
}

export async function setAdminStatus(db: Db, actor: AdminActor, id: string, status: "ACTIVE" | "DISABLED") {
  if (id === actor.adminId && status === "DISABLED") throw new AppError("CONFLICT", "You cannot disable your own account");
  return withTransaction(db, async (tx) => {
    const res = await tx.adminUser.updateMany({ where: { id }, data: { status } });
    if (res.count === 0) throw new AppError("NOT_FOUND", "Admin user not found");
    const revokedTokens = status === "DISABLED" ? await revokeAllForAdmin(tx, id, "ACCOUNT_DISABLED") : 0;
    await adminAudit(
      tx,
      actor,
      status === "ACTIVE" ? "ADMIN_USER_ENABLED" : "ADMIN_USER_DISABLED",
      "admin_user",
      id,
      status === "DISABLED" ? { revokedTokens } : {},
    );
  });
}

/**
 * Changes a portal user's role (ADMIN only, enforced by the route permission users:manage).
 * Nobody can change their own role, so an ADMIN can never demote the last ADMIN (themselves) and
 * no user can escalate their own privileges. The target's sessions are revoked in the same
 * transaction, so tokens minted under the old role stop working immediately.
 */
export async function setAdminRole(db: Db, actor: AdminActor, id: string, role: AdminRole) {
  if (id === actor.adminId) throw new AppError("CONFLICT", "You cannot change your own role");
  return withTransaction(db, async (tx) => {
    const rows = await tx.$queryRaw<{ role: string }[]>`SELECT "role"::text AS role FROM "admin_user" WHERE "id" = ${id}::uuid FOR UPDATE`;
    const current = rows[0];
    if (!current) throw new AppError("NOT_FOUND", "Admin user not found");
    if (current.role === role) return { changed: false };
    await tx.adminUser.update({ where: { id }, data: { role } });
    const revokedTokens = await revokeAllForAdmin(tx, id, "ROLE_CHANGED");
    await adminAudit(tx, actor, "ADMIN_USER_ROLE_CHANGED", "admin_user", id, { from: current.role, to: role, revokedTokens });
    return { changed: true };
  });
}

export function listAdminUsers(db: Db) {
  return db.adminUser.findMany({
    select: { id: true, email: true, name: true, role: true, status: true, lastLoginAt: true, createdAt: true },
    orderBy: { email: "asc" },
    take: 500,
  });
}
