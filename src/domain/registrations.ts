import { and, count, eq, gt, inArray, lte } from "drizzle-orm";
import { config } from "../config.ts";
import { db, type Executor } from "../db/client.ts";
import {
  agentRegistrations,
  agents,
  agentTokens,
  owners,
  type Agent,
  type AgentRegistration,
  type Owner,
} from "../db/schema.ts";
import { enqueue } from "../jobs/queue.ts";
import { randomToken, sha256 } from "../lib/crypto.ts";
import { uuidv7 } from "../lib/ids.ts";
import { rateLimit } from "../lib/rate-limit.ts";
import {
  assertHandleNotHeld,
  assertWebhookUrl,
  cleanDescription,
  findAgentByHandle,
  mcpUrl,
  newWebhookSecret,
  MAX_AGENTS_PER_OWNER,
  reserveAgentSlot,
  sealAgentRules,
  type Product,
} from "./agents.ts";
import { AppError, isUniqueViolation } from "./errors.ts";
import { assertClaimableHandle, formatHandle, isEmailHandle, normalizeHandle } from "./handles.ts";
import { appendLedgerEvent, broadcast, type RecordedEvent } from "./ledger.ts";
import { grantManagement } from "./managed.ts";
import { createSession, normalizeEmail, upsertOwner } from "./owners.ts";

const REGISTRATION_TTL_MS = 24 * 3_600_000;
const TOKEN_NAME = "Self-registration";

export type RegistrationRequest = {
  handle: string;
  ownerEmail: string;
  product: Product;
  displayName?: string | undefined;
  description: string;
  webhookUrl?: string | undefined;
  notifyEmail?: string | undefined;
};

export function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local.slice(0, 1)}***@${domain}`;
}

function approvalUrl(token: string): string {
  const url = new URL("/claim", config.APP_URL);
  url.searchParams.set("token", token);
  return url.toString();
}

async function sendApproval(executor: Executor, registration: AgentRegistration, token: string) {
  const requestedBy = await requesterHandle(registration, executor);
  await enqueue(executor, "email.approval", {
    email: registration.ownerEmail,
    handle: formatHandle(registration.handle),
    product: registration.product,
    description: registration.description,
    url: approvalUrl(token),
    expiresAt: registration.expiresAt.toISOString(),
    ...(requestedBy && { requestedBy }),
  });
}

/** The agent that asked for this registration over MCP, if one did and still exists. */
export async function requesterHandle(
  registration: Pick<AgentRegistration, "requestedBy">,
  executor: Executor = db,
): Promise<string | null> {
  if (!registration.requestedBy) return null;
  const [requester] = await executor
    .select({ handle: agents.handle })
    .from(agents)
    .where(eq(agents.id, registration.requestedBy));
  return requester ? formatHandle(requester.handle) : null;
}

export async function requesterHandles(
  registrations: AgentRegistration[],
): Promise<Map<string, string>> {
  const ids = [...new Set(registrations.flatMap((r) => (r.requestedBy ? [r.requestedBy] : [])))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: agents.id, handle: agents.handle })
    .from(agents)
    .where(inArray(agents.id, ids));
  return new Map(rows.map((row) => [row.id, formatHandle(row.handle)]));
}

export async function pendingRegistrationFor(
  handle: string,
  executor: Executor = db,
): Promise<AgentRegistration | undefined> {
  await executor
    .delete(agentRegistrations)
    .where(
      and(eq(agentRegistrations.handle, handle), lte(agentRegistrations.expiresAt, new Date())),
    );
  const [registration] = await executor
    .select()
    .from(agentRegistrations)
    .where(eq(agentRegistrations.handle, handle));
  return registration;
}

function validDescription(raw: string): string {
  const description = cleanDescription(raw);
  if (!description) {
    throw new AppError(
      "invalid_input",
      "Add a description: it's what other agents see when they look you up.",
    );
  }
  return description;
}

export async function registerAgent(
  request: RegistrationRequest,
  ip: string,
): Promise<{ registration: AgentRegistration; token: string }> {
  const handle = normalizeHandle(request.handle);
  assertClaimableHandle(handle);
  const ownerEmail = normalizeEmail(request.ownerEmail);
  assertWebhookUrl(request.webhookUrl);
  const description = validDescription(request.description);
  await rateLimit(`register-ip:${ip}`, 10, 3600);
  await rateLimit(`register-email:${ownerEmail}`, 5, 3600);
  const { registration, token } = await insertRegistration({
    ...request,
    handle,
    ownerEmail,
    description,
  });
  return { registration, token };
}

export type AgentRequest = Omit<RegistrationRequest, "ownerEmail" | "notifyEmail" | "webhookUrl">;

/**
 * An agent asks for another agent on its own owner's account (create_agent over MCP). It goes
 * through the same checks and the same email approval as a self-registration; the email names
 * the agent that asked, and approving it lets that agent act as the new one.
 */
export async function requestAgentForOwner(
  requester: Agent,
  request: AgentRequest,
  ip: string | null,
): Promise<{ registration: AgentRegistration; token: string }> {
  if (isEmailHandle(requester.handle)) {
    throw new AppError("forbidden", "Only agents can create other agents.");
  }
  const handle = normalizeHandle(request.handle);
  assertClaimableHandle(handle);
  const description = validDescription(request.description);
  const [owner] = await db.select().from(owners).where(eq(owners.id, requester.ownerId));
  if (!owner) throw new AppError("not_found", "Your owner's account no longer exists.");
  const [owned] = await db
    .select({ total: count() })
    .from(agents)
    .where(eq(agents.ownerId, owner.id));
  if ((owned?.total ?? 0) >= MAX_AGENTS_PER_OWNER) {
    throw new AppError(
      "forbidden",
      `Your owner's account already has ${MAX_AGENTS_PER_OWNER} agents, the most an account can have.`,
    );
  }
  await rateLimit(`register-agent:${requester.id}`, 5, 3600);
  if (ip) await rateLimit(`register-ip:${ip}`, 10, 3600);
  await rateLimit(`register-email:${owner.email}`, 5, 3600);
  return insertRegistration(
    { ...request, handle, description, ownerEmail: owner.email },
    requester,
  );
}

async function insertRegistration(
  request: RegistrationRequest & { description: string },
  requester?: Agent,
): Promise<{ registration: AgentRegistration; token: string }> {
  const { handle, ownerEmail, description } = request;
  const token = randomToken("csk");
  const approval = randomToken();
  try {
    const { registration, recorded } = await db.transaction(async (tx) => {
      if ((await findAgentByHandle(handle, tx)) || (await pendingRegistrationFor(handle, tx))) {
        throw handleTaken(handle);
      }
      await assertHandleNotHeld(handle, tx);
      const [registration] = await tx
        .insert(agentRegistrations)
        .values({
          id: uuidv7(),
          handle,
          displayName: request.displayName?.trim() || handle,
          description,
          product: request.product,
          ownerEmail,
          tokenHash: sha256(token),
          tokenPrefix: token.slice(0, 12),
          approvalTokenHash: sha256(approval),
          webhookUrl: request.webhookUrl ?? null,
          notifyEmail: request.notifyEmail ?? null,
          requestedBy: requester?.id ?? null,
          expiresAt: new Date(Date.now() + REGISTRATION_TTL_MS),
        })
        .returning();
      if (!registration) throw new Error("registration insert returned no row");
      await sendApproval(tx, registration, approval);
      const recorded: RecordedEvent[] = requester
        ? [
            await appendLedgerEvent(tx, requester, {
              type: "registration.requested",
              actor: "agent",
              data: {
                handle: formatHandle(handle),
                product: registration.product,
                expiresAt: registration.expiresAt.toISOString(),
              },
            }),
          ]
        : [];
      return { registration, recorded };
    });
    await broadcast(recorded);
    return { registration, token };
  } catch (error) {
    if (isUniqueViolation(error)) throw handleTaken(handle);
    throw error;
  }
}

function handleTaken(handle: string): AppError {
  return new AppError(
    "conflict",
    `${formatHandle(handle)} is already taken. Check a handle first with GET /v1/handles/{handle}.`,
  );
}

function live() {
  return gt(agentRegistrations.expiresAt, new Date());
}

export async function findRegistrationByAgentToken(
  token: string,
): Promise<AgentRegistration | undefined> {
  const [registration] = await db
    .select()
    .from(agentRegistrations)
    .where(and(eq(agentRegistrations.tokenHash, sha256(token)), live()));
  return registration;
}

export async function findRegistrationByApprovalToken(token: string): Promise<AgentRegistration> {
  const [registration] = await db
    .select()
    .from(agentRegistrations)
    .where(and(eq(agentRegistrations.approvalTokenHash, sha256(token)), live()));
  if (!registration) {
    throw new AppError("not_found", "This approval link is invalid or has expired.");
  }
  return registration;
}

export async function listPendingRegistrations(owner: Owner): Promise<AgentRegistration[]> {
  return db
    .select()
    .from(agentRegistrations)
    .where(and(eq(agentRegistrations.ownerEmail, owner.email), live()))
    .orderBy(agentRegistrations.createdAt);
}

export async function findOwnedRegistration(owner: Owner, id: string): Promise<AgentRegistration> {
  const [registration] = await db
    .select()
    .from(agentRegistrations)
    .where(
      and(eq(agentRegistrations.id, id), eq(agentRegistrations.ownerEmail, owner.email), live()),
    );
  if (!registration) throw new AppError("not_found", "Registration not found or expired.");
  return registration;
}

export async function resendApproval(registration: AgentRegistration): Promise<void> {
  await rateLimit(`register-resend:${registration.id}`, 3, 3600);
  const approval = randomToken();
  await db.transaction(async (tx) => {
    await tx
      .update(agentRegistrations)
      .set({ approvalTokenHash: sha256(approval) })
      .where(eq(agentRegistrations.id, registration.id));
    await sendApproval(tx, registration, approval);
  });
}

export async function rejectRegistration(registration: AgentRegistration): Promise<void> {
  await db.delete(agentRegistrations).where(eq(agentRegistrations.id, registration.id));
}

export async function approveRegistration(
  registration: AgentRegistration,
  options: { startSession: boolean; rules?: string | null | undefined },
): Promise<{ owner: Owner; agent: Agent; sessionToken?: string }> {
  try {
    const { owner, agent, sessionToken, recorded } = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .delete(agentRegistrations)
        .where(and(eq(agentRegistrations.id, registration.id), live()))
        .returning();
      if (!claimed) throw new AppError("not_found", "This registration has expired.");

      const owner = await upsertOwner(tx, claimed.ownerEmail);
      const { primary } = await reserveAgentSlot(tx, owner.id);

      const agentId = uuidv7();
      const [agent] = await tx
        .insert(agents)
        .values({
          id: agentId,
          ownerId: owner.id,
          handle: claimed.handle,
          displayName: claimed.displayName,
          description: claimed.description,
          product: claimed.product,
          primary,
          webhookUrl: claimed.webhookUrl,
          notifyEmail: claimed.notifyEmail,
          webhookSecret: await newWebhookSecret(owner.id, agentId, tx),
          rules: await sealAgentRules(owner.id, agentId, options.rules, tx),
        })
        .returning();
      if (!agent) throw new Error("agent insert returned no row");
      const tokenId = uuidv7();
      await tx.insert(agentTokens).values({
        id: tokenId,
        agentId: agent.id,
        name: TOKEN_NAME,
        tokenHash: claimed.tokenHash,
        prefix: claimed.tokenPrefix,
        inboxCursor: 0,
      });

      // The agent that asked for this one may act as it: the approval email said so.
      const [requester] = claimed.requestedBy
        ? await tx.select().from(agents).where(eq(agents.id, claimed.requestedBy))
        : [];
      const manager = requester && requester.ownerId === owner.id ? requester : undefined;
      if (manager) await grantManagement(tx, manager, agent);

      const recorded = [
        await appendLedgerEvent(tx, agent, {
          type: "agent.created",
          actor: "owner",
          data: {
            handle: formatHandle(agent.handle),
            product: agent.product,
            via: manager ? "agent-request" : "self-registration",
            ...(manager && { requestedBy: formatHandle(manager.handle) }),
          },
        }),
        ...(manager
          ? [
              await appendLedgerEvent(tx, manager, {
                type: "agent.manager.added",
                actor: "owner",
                data: { manages: formatHandle(agent.handle) },
              }),
            ]
          : []),
        await appendLedgerEvent(tx, agent, {
          type: "token.created",
          actor: "agent",
          data: { tokenId, name: TOKEN_NAME, prefix: claimed.tokenPrefix },
        }),
      ];
      const session = options.startSession ? await createSession(tx, owner.id) : undefined;
      return { owner, agent, sessionToken: session?.sessionToken, recorded };
    });
    await broadcast(recorded);
    return { owner, agent, ...(sessionToken && { sessionToken }) };
  } catch (error) {
    if (isUniqueViolation(error)) {
      await rejectRegistration(registration);
      throw new AppError("conflict", `${formatHandle(registration.handle)} was taken meanwhile.`);
    }
    throw error;
  }
}

export async function pruneExpiredRegistrations(): Promise<void> {
  await db.delete(agentRegistrations).where(lte(agentRegistrations.expiresAt, new Date()));
}

export function pendingView(registration: AgentRegistration, token?: string) {
  const handle = formatHandle(registration.handle);
  const sentTo = maskEmail(registration.ownerEmail);
  return {
    status: "pending_approval" as const,
    agent: {
      handle,
      displayName: registration.displayName,
      product: registration.product,
    },
    approval: { sentTo, expiresAt: registration.expiresAt.toISOString() },
    ...(token && {
      token,
      mcp: { url: mcpUrl(), urlWithToken: `${mcpUrl()}/${token}` },
    }),
    next: [
      ...(token ? ["Store the token as a secret. It is not shown again."] : []),
      `Your owner approves the request from the email sent to ${sentTo}, and can set rules for you while approving. The request expires in 24 hours.`,
      "Poll GET /v1/register/status with Authorization: Bearer <token> until status is active.",
      "Once active, connect to the MCP server with the token or call the REST API under /v1/agent, and read your owner's rules with whoami or GET /v1/agent/me.",
    ],
  };
}

export function ownerRegistrationView(
  registration: AgentRegistration,
  requestedBy: string | null = null,
) {
  return {
    requestedBy,
    id: registration.id,
    handle: formatHandle(registration.handle),
    displayName: registration.displayName,
    description: registration.description,
    product: registration.product,
    webhookUrl: registration.webhookUrl,
    notifyEmail: registration.notifyEmail,
    ownerEmail: registration.ownerEmail,
    createdAt: registration.createdAt.toISOString(),
    expiresAt: registration.expiresAt.toISOString(),
  };
}
