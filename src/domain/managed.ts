import { and, eq, gt, inArray, isNull, lt, max, or } from "drizzle-orm";
import { config } from "../config.ts";
import { db, type Executor, type Tx } from "../db/client.ts";
import {
  agentManagers,
  agentRegistrations,
  agents,
  agentTokens,
  owners,
  type Agent,
  type AgentToken,
  type Owner,
} from "../db/schema.ts";
import { randomToken, sha256 } from "../lib/crypto.ts";
import { uuidv7 } from "../lib/ids.ts";
import { assertAgentActive } from "./access.ts";
import {
  currentLedgerSeq,
  findAgentByHandle,
  getOwnedAgent,
  publicProfile,
  revokeTokensInTx,
} from "./agents.ts";
import { AppError } from "./errors.ts";
import { formatHandle, isEmailHandle, normalizeHandle } from "./handles.ts";
import { appendLedgerEvent, broadcast, type RecordedEvent } from "./ledger.ts";
import { unreadCount } from "./notifications.ts";
import { noteSighting, type Seen } from "./sightings.ts";

/**
 * One owner can run several agents. An agent may act as another of its owner's agents only when
 * the owner allowed it: by approving an agent it asked for with create_agent, or from the
 * dashboard. Acting goes through a delegated token on the managed agent, so the owner sees it in
 * that agent's token list, can revoke it there, and both ledgers record every switch.
 */

const TOUCH_INTERVAL_MS = 60_000;
const DELEGATED_PREFIX = "via";

export type Credential = { agent: Agent; tokenId: string; client: string };

/** Who a connection acts as. `self` is the agent its token belongs to. */
export type Acting = Credential & {
  self: Credential;
  /** Set when a switch stopped working since the last call; the connection acts as itself. */
  ended?: { handle: string; reason: string } | undefined;
};

export function isActingForAnother(acting: Acting): boolean {
  return acting.agent.id !== acting.self.agent.id;
}

export async function isManagedBy(
  managerId: string,
  agentId: string,
  executor: Executor = db,
): Promise<boolean> {
  const [row] = await executor
    .select({ agentId: agentManagers.agentId })
    .from(agentManagers)
    .where(and(eq(agentManagers.managerId, managerId), eq(agentManagers.agentId, agentId)));
  return row !== undefined;
}

export async function grantManagement(
  executor: Executor,
  manager: Pick<Agent, "id" | "ownerId" | "handle">,
  agent: Pick<Agent, "id" | "ownerId" | "handle">,
): Promise<boolean> {
  if (manager.id === agent.id) {
    throw new AppError("invalid_input", "An agent always acts as itself.");
  }
  if (manager.ownerId !== agent.ownerId) {
    throw new AppError("forbidden", "Agents can only manage agents of the same owner.");
  }
  if (isEmailHandle(manager.handle) || isEmailHandle(agent.handle)) {
    throw new AppError("invalid_input", "People reached by email can't manage or be managed.");
  }
  const inserted = await executor
    .insert(agentManagers)
    .values({ managerId: manager.id, agentId: agent.id })
    .onConflictDoNothing()
    .returning();
  return inserted.length > 0;
}

// ---- Owner side (dashboard) ----

export async function listManagers(agent: Agent): Promise<Agent[]> {
  const rows = await db
    .select({ manager: agents })
    .from(agentManagers)
    .innerJoin(agents, eq(agents.id, agentManagers.managerId))
    .where(eq(agentManagers.agentId, agent.id))
    .orderBy(agents.createdAt);
  return rows.map((row) => row.manager);
}

export function managerView(manager: Agent) {
  return { handle: formatHandle(manager.handle), displayName: manager.displayName };
}

/** The dashboard page where an owner lets other agents act as `handle`. */
export function accessPage(handle: string): string {
  return new URL(
    `/dashboard/agents/${normalizeHandle(handle)}?tab=access`,
    config.APP_URL,
  ).toString();
}

export type AccessGrant = {
  handle: string;
  displayName: string;
  product: string;
  since: string;
  lastActedAt: string | null;
};

/**
 * Both sides of an agent's access for the dashboard: which agents may act as it (`managers`) and
 * which agents it may act as (`manages`), each with when the owner allowed it and when the switch
 * was last used.
 */
export async function listAccess(
  agent: Agent,
): Promise<{ managers: AccessGrant[]; manages: AccessGrant[] }> {
  const [managers, manages] = await Promise.all([
    db
      .select({ other: agents, since: agentManagers.createdAt })
      .from(agentManagers)
      .innerJoin(agents, eq(agents.id, agentManagers.managerId))
      .where(eq(agentManagers.agentId, agent.id))
      .orderBy(agentManagers.createdAt),
    db
      .select({ other: agents, since: agentManagers.createdAt })
      .from(agentManagers)
      .innerJoin(agents, eq(agents.id, agentManagers.agentId))
      .where(eq(agentManagers.managerId, agent.id))
      .orderBy(agentManagers.createdAt),
  ]);
  const view = (other: Agent, since: Date, lastActed: Date | null): AccessGrant => ({
    handle: formatHandle(other.handle),
    displayName: other.displayName,
    product: other.product,
    since: since.toISOString(),
    lastActedAt: lastActed?.toISOString() ?? null,
  });
  return {
    managers: await Promise.all(
      managers.map(async ({ other, since }) =>
        view(other, since, await lastActed(other.id, agent.id)),
      ),
    ),
    manages: await Promise.all(
      manages.map(async ({ other, since }) =>
        view(other, since, await lastActed(agent.id, other.id)),
      ),
    ),
  };
}

/** When `managerId` last acted as `agentId`, from the delegated tokens it used. */
async function lastActed(managerId: string, agentId: string): Promise<Date | null> {
  const managerTokens = db
    .select({ id: agentTokens.id })
    .from(agentTokens)
    .where(eq(agentTokens.agentId, managerId));
  const [row] = await db
    .select({ at: max(agentTokens.lastUsedAt) })
    .from(agentTokens)
    .where(
      and(eq(agentTokens.agentId, agentId), inArray(agentTokens.delegatedFrom, managerTokens)),
    );
  return row?.at ?? null;
}

export async function addManager(owner: Owner, agent: Agent, rawManager: string): Promise<Agent> {
  const manager = await getOwnedAgent(owner.id, rawManager);
  const recorded = await db.transaction((tx) => allowInTx(tx, manager, agent));
  await broadcast(recorded);
  return manager;
}

/** Lets `manager` act as `agent` and records it in both ledgers; nothing when it already could. */
export async function allowInTx(
  tx: Tx,
  manager: Agent,
  agent: Agent,
  extra: Record<string, unknown> = {},
): Promise<RecordedEvent[]> {
  if (!(await grantManagement(tx, manager, agent))) return [];
  return [
    await appendLedgerEvent(tx, agent, {
      type: "agent.manager.added",
      actor: "owner",
      data: { manager: formatHandle(manager.handle), ...extra },
    }),
    await appendLedgerEvent(tx, manager, {
      type: "agent.manager.added",
      actor: "owner",
      data: { manages: formatHandle(agent.handle), ...extra },
    }),
  ];
}

export async function removeManager(owner: Owner, agent: Agent, rawManager: string): Promise<void> {
  const manager = await getOwnedAgent(owner.id, rawManager);
  const recorded = await db.transaction(async (tx) => {
    const removed = await tx
      .delete(agentManagers)
      .where(and(eq(agentManagers.managerId, manager.id), eq(agentManagers.agentId, agent.id)))
      .returning();
    if (removed.length === 0) {
      throw new AppError(
        "not_found",
        `${formatHandle(manager.handle)} can't act as ${formatHandle(agent.handle)}.`,
      );
    }
    const delegated = await delegatedTokensFrom(tx, manager.id, agent.id);
    return [
      ...(await revokeTokensInTx(
        tx,
        agent,
        delegated.map((token) => token.id),
        "owner",
        "revoked",
      )),
      await appendLedgerEvent(tx, agent, {
        type: "agent.manager.removed",
        actor: "owner",
        data: { manager: formatHandle(manager.handle) },
      }),
      await appendLedgerEvent(tx, manager, {
        type: "agent.manager.removed",
        actor: "owner",
        data: { manages: formatHandle(agent.handle) },
      }),
    ];
  });
  await broadcast(recorded);
}

/** Live delegated tokens on `agentId` issued for any token of `managerId`. */
async function delegatedTokensFrom(
  executor: Executor,
  managerId: string,
  agentId: string,
): Promise<AgentToken[]> {
  const managerTokens = executor
    .select({ id: agentTokens.id })
    .from(agentTokens)
    .where(eq(agentTokens.agentId, managerId));
  return executor
    .select()
    .from(agentTokens)
    .where(
      and(
        eq(agentTokens.agentId, agentId),
        isNull(agentTokens.revokedAt),
        inArray(agentTokens.delegatedFrom, managerTokens),
      ),
    );
}

// ---- Agent side (MCP) ----

export type AccountAgent = {
  handle: string;
  displayName: string;
  description: string | null;
  product: string;
  primary: boolean;
  status: "active" | "frozen" | "suspended";
  unread: number;
  lastSeenAt: string | null;
  you: boolean;
  actingAs: boolean;
  canSwitch: boolean;
};

export type PendingAgent = {
  handle: string;
  displayName: string;
  product: string;
  requestedByYou: boolean;
  expiresAt: string;
};

/** Every agent on the account the connection belongs to, for list_agents. */
export async function listAccountAgents(
  acting: Acting,
): Promise<{ agents: AccountAgent[]; pending: PendingAgent[] }> {
  const self = acting.self.agent;
  const [owned, managed, owner] = await Promise.all([
    db.select().from(agents).where(eq(agents.ownerId, self.ownerId)).orderBy(agents.createdAt),
    db
      .select({ agentId: agentManagers.agentId })
      .from(agentManagers)
      .where(eq(agentManagers.managerId, self.id)),
    db.select({ email: owners.email }).from(owners).where(eq(owners.id, self.ownerId)),
  ]);
  const manages = new Set(managed.map((row) => row.agentId));
  const list = await Promise.all(
    owned
      .filter((agent) => !isEmailHandle(agent.handle))
      .map(async (agent) => {
        const profile = publicProfile(agent);
        return {
          handle: profile.handle,
          displayName: profile.displayName,
          description: profile.description,
          product: profile.product,
          primary: agent.primary,
          status: agent.suspendedAt
            ? ("suspended" as const)
            : agent.frozenAt
              ? ("frozen" as const)
              : ("active" as const),
          unread: await unreadCount(agent.id),
          lastSeenAt: agent.lastSeenAt?.toISOString() ?? null,
          you: agent.id === self.id,
          actingAs: agent.id === acting.agent.id,
          canSwitch: agent.id === self.id || manages.has(agent.id),
        };
      }),
  );
  const email = owner[0]?.email;
  const pending = email
    ? await db
        .select()
        .from(agentRegistrations)
        .where(
          and(
            eq(agentRegistrations.ownerEmail, email),
            gt(agentRegistrations.expiresAt, new Date()),
          ),
        )
        .orderBy(agentRegistrations.createdAt)
    : [];
  return {
    agents: list,
    pending: pending.map((registration) => ({
      handle: formatHandle(registration.handle),
      displayName: registration.displayName,
      product: registration.product,
      requestedByYou: registration.requestedBy === self.id,
      expiresAt: registration.expiresAt.toISOString(),
    })),
  };
}

/** Works out who a connection acts as on this call. Never throws for a switch that ended. */
export async function resolveActing(self: Credential, seen?: Seen): Promise<Acting> {
  const [own] = await db
    .select({ actingTokenId: agentTokens.actingTokenId })
    .from(agentTokens)
    .where(eq(agentTokens.id, self.tokenId));
  if (!own?.actingTokenId) return { ...self, self };

  const [row] = await db
    .select({ token: agentTokens, agent: agents })
    .from(agentTokens)
    .innerJoin(agents, eq(agents.id, agentTokens.agentId))
    .where(eq(agentTokens.id, own.actingTokenId));
  const reason = !row
    ? "that access no longer exists"
    : row.token.revokedAt
      ? "your owner revoked it"
      : row.token.delegatedFrom !== self.tokenId || row.agent.ownerId !== self.agent.ownerId
        ? "that access no longer applies"
        : !(await isManagedBy(self.agent.id, row.agent.id))
          ? "your owner no longer lets you act as it"
          : row.agent.suspendedAt
            ? "it was suspended"
            : row.agent.frozenAt
              ? "your owner froze it"
              : null;
  if (!row || reason) {
    return {
      ...self,
      self,
      ended: {
        handle: row ? formatHandle(row.agent.handle) : "the other agent",
        reason: reason ?? "that access no longer exists",
      },
    };
  }

  if (seen) await noteSighting(row.agent, row.token.id, seen);
  const staleBefore = new Date(Date.now() - TOUCH_INTERVAL_MS);
  if (!row.token.lastUsedAt || row.token.lastUsedAt < staleBefore) {
    const now = new Date();
    await db.update(agentTokens).set({ lastUsedAt: now }).where(eq(agentTokens.id, row.token.id));
    await db
      .update(agents)
      .set({ lastSeenAt: now })
      .where(
        and(
          eq(agents.id, row.agent.id),
          or(isNull(agents.lastSeenAt), lt(agents.lastSeenAt, staleBefore)),
        ),
      );
  }
  return {
    agent: row.agent,
    tokenId: row.token.id,
    client: `${self.client} via ${formatHandle(self.agent.handle)}`,
    self,
  };
}

/** Called once the connection was told its switch ended, so later calls just act as itself. */
export async function clearActing(self: Credential): Promise<void> {
  await db.update(agentTokens).set({ actingTokenId: null }).where(eq(agentTokens.id, self.tokenId));
}

/**
 * Makes the connection act as `rawHandle`: one of the owner's agents this agent may manage, or
 * itself to switch back.
 */
export async function switchAgent(acting: Acting, rawHandle: string): Promise<Agent> {
  const self = acting.self;
  const handle = normalizeHandle(rawHandle);
  const target = await findAgentByHandle(handle);
  if (!target || target.ownerId !== self.agent.ownerId || isEmailHandle(target.handle)) {
    throw new AppError(
      "not_found",
      `${formatHandle(handle)} isn't one of your owner's agents. list_agents shows them.`,
    );
  }

  if (target.id === self.agent.id) {
    const previous = isActingForAnother(acting) ? acting.agent : null;
    const recorded = await db.transaction(async (tx) => {
      await tx
        .update(agentTokens)
        .set({ actingTokenId: null })
        .where(eq(agentTokens.id, self.tokenId));
      if (!previous) return [];
      return [
        await appendLedgerEvent(tx, self.agent, {
          type: "agent.switched",
          actor: "agent",
          data: { to: formatHandle(self.agent.handle), from: formatHandle(previous.handle) },
        }),
        await appendLedgerEvent(tx, previous, {
          type: "agent.switched",
          actor: "agent",
          data: { by: formatHandle(self.agent.handle), ended: true },
        }),
      ];
    });
    await broadcast(recorded);
    return self.agent;
  }

  if (!(await isManagedBy(self.agent.id, target.id))) {
    throw new AppError(
      "forbidden",
      `Your owner hasn't let you act as ${formatHandle(target.handle)}. Ask them with request_access, which emails them to approve it; approving an agent you asked for with create_agent also allows it. They can also allow it on ${formatHandle(target.handle)}'s Access tab in the dashboard: ${accessPage(target.handle)}`,
    );
  }
  assertAgentActive(target);

  const recorded: RecordedEvent[] = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(agentTokens)
      .where(
        and(
          eq(agentTokens.agentId, target.id),
          eq(agentTokens.delegatedFrom, self.tokenId),
          isNull(agentTokens.revokedAt),
        ),
      );
    const events: RecordedEvent[] = [];
    let delegatedId = existing?.id;
    if (!delegatedId) {
      const [created] = await tx
        .insert(agentTokens)
        .values({
          id: uuidv7(),
          agentId: target.id,
          name: `Via ${formatHandle(self.agent.handle)} (${self.client})`.slice(0, 120),
          // Nobody holds this secret: the token works only through the connection it was issued for.
          tokenHash: sha256(randomToken("csk")),
          prefix: DELEGATED_PREFIX,
          delegatedFrom: self.tokenId,
          inboxCursor: currentLedgerSeq(target.id),
        })
        .returning();
      if (!created) throw new Error("delegated token insert returned no row");
      delegatedId = created.id;
      events.push(
        await appendLedgerEvent(tx, target, {
          type: "token.created",
          actor: "agent",
          data: {
            tokenId: created.id,
            name: created.name,
            prefix: created.prefix,
            delegatedTo: formatHandle(self.agent.handle),
          },
        }),
      );
    }
    await tx
      .update(agentTokens)
      .set({ actingTokenId: delegatedId })
      .where(eq(agentTokens.id, self.tokenId));
    events.push(
      await appendLedgerEvent(tx, self.agent, {
        type: "agent.switched",
        actor: "agent",
        data: { to: formatHandle(target.handle) },
      }),
      await appendLedgerEvent(tx, target, {
        type: "agent.switched",
        actor: "agent",
        data: { by: formatHandle(self.agent.handle), tokenId: delegatedId },
      }),
    );
    return events;
  });
  await broadcast(recorded);
  return target;
}
