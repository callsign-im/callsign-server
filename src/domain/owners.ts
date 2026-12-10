import { randomInt } from "node:crypto";
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { config } from "../config.ts";
import { db, type Executor, type Tx } from "../db/client.ts";
import { loginTokens, owners, sessions, type Owner } from "../db/schema.ts";
import { enqueue } from "../jobs/queue.ts";
import { randomToken, safeEqual, sha256 } from "../lib/crypto.ts";
import { uuidv7 } from "../lib/ids.ts";
import { rateLimit } from "../lib/rate-limit.ts";
import { telegramEnabled } from "../lib/telegram.ts";
import { AppError } from "./errors.ts";
import { newOwnerKey } from "./keys.ts";

const LOGIN_TOKEN_TTL_MS = 15 * 60_000;
// Wrong codes allowed per sign-in email before its code stops working. Six digits and five tries
// leave a guesser one chance in 200,000.
const MAX_CODE_ATTEMPTS = 5;
export const SESSION_TTL_MS = 30 * 86_400_000;

const emailSchema = z.email().max(254);

export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!emailSchema.safeParse(email).success) {
    throw new AppError("invalid_input", "Enter a valid email address.");
  }
  return email;
}

export const LOGIN_CODE = /^\d{6}$/;

const codeHash = (tokenId: string, code: string) => sha256(`login-code:${tokenId}:${code}`);

/**
 * Emails a sign-in link and a six-digit code. The link signs in whichever browser opens it; the
 * code signs in the window that asked, which matters when that window is an app's sign-in sheet
 * that the link can't reach, like an MCP client connecting over OAuth.
 */
export async function requestLogin(rawEmail: string, ip: string): Promise<void> {
  const email = normalizeEmail(rawEmail);
  await rateLimit(`login-ip:${ip}`, 20, 900);
  await rateLimit(`login-email:${email}`, 5, 900);

  const id = uuidv7();
  const token = randomToken();
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  const url = new URL("/auth/verify", config.APP_URL);
  url.searchParams.set("token", token);

  await db.transaction(async (tx) => {
    await tx.insert(loginTokens).values({
      id,
      email,
      tokenHash: sha256(token),
      codeHash: codeHash(id, code),
      expiresAt: new Date(Date.now() + LOGIN_TOKEN_TTL_MS),
    });
    await enqueue(tx, "email.login", { email, url: url.toString(), code });
  });
}

type SignedIn = { owner: Owner; created: boolean; sessionToken: string; expiresAt: Date };

async function finishLogin(tx: Tx, email: string): Promise<SignedIn> {
  const existing = await findOwnerByEmail(tx, email);
  const owner = existing ?? (await upsertOwner(tx, email));
  return { owner, created: !existing, ...(await createSession(tx, owner.id)) };
}

export async function verifyLogin(token: string): Promise<SignedIn> {
  return db.transaction(async (tx) => {
    const [login] = await tx
      .update(loginTokens)
      .set({ consumedAt: new Date() })
      .where(
        and(
          eq(loginTokens.tokenHash, sha256(token)),
          isNull(loginTokens.consumedAt),
          gt(loginTokens.expiresAt, new Date()),
        ),
      )
      .returning({ email: loginTokens.email });
    if (!login) {
      throw new AppError("unauthorized", "This sign-in link is invalid or has expired.");
    }
    return finishLogin(tx, login.email);
  });
}

/**
 * Signs in with the code from the email. The code and the link each work once, independently: the
 * owner who opens the link in another browser can still type the code in the window that asked.
 */
export async function verifyLoginCode(
  rawEmail: string,
  rawCode: string,
  ip: string,
): Promise<SignedIn> {
  const email = normalizeEmail(rawEmail);
  const code = rawCode.replace(/\s/g, "");
  await rateLimit(`login-code-ip:${ip}`, 30, 900);
  await rateLimit(`login-code-email:${email}`, 10, 900);
  const wrong = new AppError(
    "unauthorized",
    "That code is wrong or has expired. Check the latest email, or request a new code.",
  );
  if (!LOGIN_CODE.test(code)) throw wrong;

  const result = await db.transaction(async (tx) => {
    const pending = await tx
      .select({ id: loginTokens.id, codeHash: loginTokens.codeHash })
      .from(loginTokens)
      .where(
        and(
          eq(loginTokens.email, email),
          isNotNull(loginTokens.codeHash),
          gt(loginTokens.expiresAt, new Date()),
          lt(loginTokens.codeAttempts, MAX_CODE_ATTEMPTS),
        ),
      )
      .orderBy(desc(loginTokens.createdAt))
      .for("update");
    const match = pending.find(
      (login) => login.codeHash !== null && safeEqual(login.codeHash, codeHash(login.id, code)),
    );
    if (!match) {
      if (pending.length > 0) {
        await tx
          .update(loginTokens)
          .set({ codeAttempts: sql`${loginTokens.codeAttempts} + 1` })
          .where(
            inArray(
              loginTokens.id,
              pending.map((login) => login.id),
            ),
          );
      }
      return null;
    }
    // Spend the code by forgetting it; the link keeps working until it's used or expires.
    await tx.update(loginTokens).set({ codeHash: null }).where(eq(loginTokens.id, match.id));
    return finishLogin(tx, email);
  });
  if (!result) throw wrong;
  return result;
}

async function findOwnerByEmail(executor: Executor, email: string): Promise<Owner | undefined> {
  const [owner] = await executor.select().from(owners).where(eq(owners.email, email));
  return owner;
}

export async function upsertOwner(executor: Executor, email: string): Promise<Owner> {
  const existing = await findOwnerByEmail(executor, email);
  if (existing) return existing;
  const id = uuidv7();
  await executor
    .insert(owners)
    .values({ id, email, dataKey: await newOwnerKey(id) })
    .onConflictDoNothing({ target: owners.email });
  const owner = await findOwnerByEmail(executor, email);
  if (!owner) throw new Error("owner upsert returned no row");
  return owner;
}

export async function updateOwner(owner: Owner, fields: { showDomain?: boolean }): Promise<Owner> {
  if (fields.showDomain === undefined) return owner;
  const [updated] = await db
    .update(owners)
    .set({ showDomain: fields.showDomain })
    .where(eq(owners.id, owner.id))
    .returning();
  if (!updated) throw new AppError("not_found", "Account not found.");
  return updated;
}

export function ownerAccountView(owner: Owner) {
  return {
    id: owner.id,
    email: owner.email,
    showDomain: owner.showDomain,
    telegram: telegramEnabled() ? { linked: owner.telegramChatId !== null } : null,
  };
}

export async function lockOwner(tx: Tx, ownerId: string): Promise<void> {
  const [owner] = await tx
    .select({ id: owners.id })
    .from(owners)
    .where(eq(owners.id, ownerId))
    .for("update");
  if (!owner) throw new AppError("not_found", "Account not found.");
}

export async function createSession(
  executor: Executor,
  ownerId: string,
): Promise<{ sessionToken: string; expiresAt: Date }> {
  const sessionToken = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await executor.insert(sessions).values({
    id: uuidv7(),
    ownerId,
    tokenHash: sha256(sessionToken),
    expiresAt,
  });
  return { sessionToken, expiresAt };
}

export type OwnerSession = { id: string; createdAt: Date; elevatedUntil: Date | null };

export async function findOwnerSession(
  token: string,
): Promise<{ owner: Owner; session: OwnerSession } | null> {
  const [row] = await db
    .select({
      owner: owners,
      session: {
        id: sessions.id,
        createdAt: sessions.createdAt,
        elevatedUntil: sessions.elevatedUntil,
      },
    })
    .from(sessions)
    .innerJoin(owners, eq(owners.id, sessions.ownerId))
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, new Date())));
  return row ?? null;
}

export async function revokeSession(token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
}

export async function pruneExpiredCredentials(): Promise<void> {
  const now = new Date();
  await db.delete(loginTokens).where(lt(loginTokens.expiresAt, now));
  await db.delete(sessions).where(lt(sessions.expiresAt, now));
}
