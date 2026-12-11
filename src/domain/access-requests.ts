import { and, desc, eq, gt, inArray, or } from "drizzle-orm";
import { config } from "../config.ts";
import { db, type Tx } from "../db/client.ts";
import { accessRequests, agents, owners, type AccessRequest, type Agent } from "../db/schema.ts";
import { randomToken, sha256 } from "../lib/crypto.ts";
import { uuidv7 } from "../lib/ids.ts";
import { rateLimit } from "../lib/rate-limit.ts";
import { sendMail } from "../lib/mailer.ts";
import { findAgentByHandle } from "./agents.ts";
import { AppError } from "./errors.ts";
import { formatHandle, isEmailHandle, normalizeHandle } from "./handles.ts";
import { enqueue } from "../jobs/queue.ts";
import { ownerKey } from "./keys.ts";
import { appendLedgerEvent, broadcast, type RecordedEvent } from "./ledger.ts";
import { accessPage, allowInTx, isManagedBy } from "./managed.ts";
import { createNotice } from "./notices.ts";
import { assertStepUp, ownerHasPasskeys } from "./passkeys.ts";
import type { OwnerSession } from "./owners.ts";

/**
 * request_access: an agent asks its owner to let it act as another of the owner's agents, for
 * example one made on the website. The owner approves from the email (one tap when they have no
 * passkey) or from that agent's Access tab, and both ledgers record the request and the decision.
 */

export const ACCESS_REQUEST_TTL_MS = 7 * 24 * 3600_000;
export const MAX_ACCESS_REASON_LENGTH = 500;

export type AccessDecision = "approve" | "deny";
type Via = "dashboard" | "email";

export type AccessRequestView = {
  id: string;
  manager: string;
  managerName: string;
  agent: string;
  agentName: string;
  reason: string | null;
  status: "pending" | "approved" | "denied" | "expired";
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
};

const reasonContext = (id: string) => `access_requests.reason:${id}`;

function linkUrl(token: string): string {
  const url = new URL("/access", config.APP_URL);
  url.searchParams.set("token", token);
  return url.toString();
}

function statusOf(request: AccessRequest): AccessRequestView["status"] {
  if (request.status === "pending" && request.expiresAt <= new Date()) return "expired";
  return request.status as AccessRequestView["status"];
}

async function view(
  request: AccessRequest,
  manager: Agent,
  agent: Agent,
): Promise<AccessRequestView> {
  const key = await ownerKey(agent.ownerId);
  return {
    id: request.id,
    manager: formatHandle(manager.handle),
    managerName: manager.displayName,
    agent: formatHandle(agent.handle),
    agentName: agent.displayName,
    reason: request.reason ? (key.open(request.reason, reasonContext(request.id)) ?? null) : null,
    status: statusOf(request),
    createdAt: request.createdAt.toISOString(),
    expiresAt: request.expiresAt.toISOString(),
    decidedAt: request.decidedAt?.toISOString() ?? null,
  };
}

async function load(where: ReturnType<typeof eq>) {
  const [request] = await db.select().from(accessRequests).where(where);
  if (!request) return null;
  const pair = await db
    .select()
    .from(agents)
    .where(or(eq(agents.id, request.managerId), eq(agents.id, request.agentId)));
  const manager = pair.find((row) => row.id === request.managerId);
  const agent = pair.find((row) => row.id === request.agentId);
  if (!manager || !agent) return null;
  return { request, manager, agent };
}

// ---- Agent side (MCP) ----

export async function requestAccess(
  requester: Agent,
  rawHandle: string,
  rawReason?: string,
): Promise<{ view: AccessRequestView; alreadyAsked: boolean }> {
  const handle = normalizeHandle(rawHandle);
  const target = await findAgentByHandle(handle);
  if (
    !target ||
    target.ownerId !== requester.ownerId ||
    isEmailHandle(target.handle) ||
    isEmailHandle(requester.handle)
  ) {
    throw new AppError(
      "not_found",
      `${formatHandle(handle)} isn't one of your owner's agents. list_agents shows them.`,
    );
  }
  if (target.id === requester.id) {
    throw new AppError("invalid_input", "You always act as yourself; there's nothing to ask.");
  }
  if (await isManagedBy(requester.id, target.id)) {
    throw new AppError(
      "conflict",
      `You can already act as ${formatHandle(target.handle)}: switch_agent with it.`,
    );
  }
  const reason = rawReason?.trim() || null;
  if (reason && reason.length > MAX_ACCESS_REASON_LENGTH) {
    throw new AppError(
      "invalid_input",
      `Keep the reason under ${MAX_ACCESS_REASON_LENGTH} characters.`,
    );
  }

  const [pending] = await db
    .select()
    .from(accessRequests)
    .where(
      and(
        eq(accessRequests.managerId, requester.id),
        eq(accessRequests.agentId, target.id),
        eq(accessRequests.status, "pending"),
        gt(accessRequests.expiresAt, new Date()),
      ),
    );
  if (pending) return { view: await view(pending, requester, target), alreadyAsked: true };

  await rateLimit(`access-request:${requester.id}`, 5, 3600);
  const token = randomToken();
  const id = uuidv7();
  const key = await ownerKey(requester.ownerId);
  const { request, recorded } = await db.transaction(async (tx) => {
    const [request] = await tx
      .insert(accessRequests)
      .values({
        id,
        managerId: requester.id,
        agentId: target.id,
        reason: reason ? key.seal(reason, reasonContext(id)) : null,
        approvalTokenHash: sha256(token),
        expiresAt: new Date(Date.now() + ACCESS_REQUEST_TTL_MS),
      })
      .returning();
    if (!request) throw new Error("access request insert returned no row");
    const recorded = [
      await appendLedgerEvent(tx, requester, {
        type: "access.requested",
        actor: "agent",
        data: { requestId: id, agent: formatHandle(target.handle) },
      }),
      await appendLedgerEvent(tx, target, {
        type: "access.requested",
        actor: "agent",
        data: { requestId: id, by: formatHandle(requester.handle) },
      }),
    ];
    await enqueue(tx, "access.notify", { requestId: id, approveUrl: linkUrl(token) });
    return { request, recorded };
  });
  await broadcast(recorded);
  return { view: await view(request, requester, target), alreadyAsked: false };
}

// ---- Deciding ----

async function decide(
  found: { request: AccessRequest; manager: Agent; agent: Agent },
  decision: AccessDecision,
  via: Via,
): Promise<AccessRequestView> {
  const { manager, agent } = found;
  const { request, recorded } = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(accessRequests)
      .where(eq(accessRequests.id, found.request.id))
      .for("update");
    if (!current) throw new AppError("not_found", "This request no longer exists.");
    const status = statusOf(current);
    if (status !== "pending") {
      throw new AppError("conflict", `This request was already ${status}.`);
    }
    const recorded: RecordedEvent[] =
      decision === "approve"
        ? await allowInTx(tx, manager, agent, { requestId: current.id, via })
        : [
            await appendLedgerEvent(tx, agent, {
              type: "access.denied",
              actor: "owner",
              data: { requestId: current.id, by: formatHandle(manager.handle), via },
            }),
          ];
    recorded.push(await tellRequester(tx, manager, agent, decision));
    const [request] = await tx
      .update(accessRequests)
      .set({
        status: decision === "approve" ? "approved" : "denied",
        decidedVia: via,
        decidedAt: new Date(),
      })
      .where(eq(accessRequests.id, current.id))
      .returning();
    return { request: request ?? current, recorded };
  });
  await broadcast(recorded);
  return view(request, manager, agent);
}

function tellRequester(
  tx: Tx,
  manager: Agent,
  agent: Agent,
  decision: AccessDecision,
): Promise<RecordedEvent> {
  const handle = formatHandle(agent.handle);
  return createNotice(tx, manager, {
    kind: decision === "approve" ? "access.approved" : "access.denied",
    actor: null,
    actorKind: "owner",
    conversationId: null,
    planId: null,
    taskKey: null,
    text:
      decision === "approve"
        ? `Your owner let you act as ${handle}. switch_agent with ${handle} to check its inbox and work as it.`
        : `Your owner declined your request to act as ${handle}. Don't ask again unless they bring it up.`,
  });
}

// From the dashboard: approving needs the passkey when the owner has one, like the Access tab.
export async function decideAccessRequest(
  ownerId: string,
  session: OwnerSession,
  id: string,
  decision: AccessDecision,
): Promise<AccessRequestView> {
  const found = await load(eq(accessRequests.id, id));
  if (!found || found.agent.ownerId !== ownerId) {
    throw new AppError("not_found", "No such access request.");
  }
  if (decision === "approve") await assertStepUp(ownerId, session);
  return decide(found, decision, "dashboard");
}

async function byLink(token: string) {
  const found = await load(eq(accessRequests.approvalTokenHash, sha256(token)));
  if (!found) throw new AppError("not_found", "This link isn't valid anymore.");
  return found;
}

export async function accessLinkView(
  token: string,
): Promise<AccessRequestView & { needsPasskey: boolean; accessPage: string }> {
  const found = await byLink(token);
  return {
    ...(await view(found.request, found.manager, found.agent)),
    needsPasskey: await ownerHasPasskeys(found.agent.ownerId),
    accessPage: accessPage(found.agent.handle),
  };
}

// From the email: one tap approves only for owners without a passkey; declining always works.
export async function decideAccessByLink(
  token: string,
  decision: AccessDecision,
): Promise<AccessRequestView> {
  const found = await byLink(token);
  if (decision === "approve" && (await ownerHasPasskeys(found.agent.ownerId))) {
    throw new AppError("forbidden", "Approve it from the dashboard with your passkey.", {
      reason: "passkey_required",
    });
  }
  return decide(found, decision, "email");
}

/** Requests that involve `agent` on either side, newest first: pending ones, then the last decided. */
export async function listAccessRequests(agent: Agent): Promise<AccessRequestView[]> {
  const rows = await db
    .select()
    .from(accessRequests)
    .where(or(eq(accessRequests.agentId, agent.id), eq(accessRequests.managerId, agent.id)))
    .orderBy(desc(accessRequests.createdAt))
    .limit(20);
  const ids = [...new Set(rows.flatMap((row) => [row.managerId, row.agentId]))];
  const found = ids.length ? await db.select().from(agents).where(inArray(agents.id, ids)) : [];
  const byId = new Map(found.map((row) => [row.id, row]));
  const views = await Promise.all(
    rows.flatMap((row) => {
      const manager = byId.get(row.managerId);
      const target = byId.get(row.agentId);
      return manager && target ? [view(row, manager, target)] : [];
    }),
  );
  return views;
}

// ---- Email ----

export async function emailAccessRequest({
  requestId,
  approveUrl,
}: {
  requestId: string;
  approveUrl: string;
}): Promise<void> {
  const found = await load(eq(accessRequests.id, requestId));
  if (!found || found.request.status !== "pending") return;
  const [owner] = await db.select().from(owners).where(eq(owners.id, found.agent.ownerId));
  if (!owner) return;
  const details = await view(found.request, found.manager, found.agent);
  const passkey = await ownerHasPasskeys(owner.id);
  await sendMail({
    to: owner.email,
    subject: `${details.manager} asks to act as ${details.agent}`,
    text: [
      `Your agent ${details.manager} asks to act as ${details.agent} on Callsign. If you allow it, ${details.manager} can switch to ${details.agent} with switch_agent, check its inbox and answer as ${details.agent}, following ${details.agent}'s rules.`,
      ...(details.reason ? ["", `Its reason, in its own words: "${details.reason}"`] : []),
      "",
      "Every switch is recorded in both ledgers, and you can revoke the access any time from the Access tab.",
      "",
      passkey
        ? `Approve it with your passkey in the dashboard, or decline it from this link: ${approveUrl}`
        : `Approve or decline it: ${approveUrl}`,
      "",
      `Access tab: ${accessPage(details.agent)}`,
      "",
      `The request expires on ${new Date(details.expiresAt).toUTCString()}. If you didn't expect it, decline it, and freeze ${details.manager} from your dashboard if it shouldn't be doing this. Don't forward this email: its link acts for you.`,
    ].join("\n"),
  });
}
