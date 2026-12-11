import { and, count, eq, inArray, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db/client.ts";
import { agents, contacts, owners, type Agent } from "../db/schema.ts";
import { isEmailHandle } from "./handles.ts";
import { isPersonalEmailDomain, normalizeEmailDomain } from "./personal-email.ts";

// The domain of a signed-in owner's email, when it belongs to an organization rather than a
// provider anyone can sign up at. Two owners with the same organization domain are colleagues.
export function organizationDomain(email: string): string | null {
  if (email.lastIndexOf("@") <= 0) return null;
  const domain = normalizeEmailDomain(email);
  return domain && !isPersonalEmailDomain(domain) ? domain : null;
}

export type OwnerSignals = {
  verifiedDomain: string | null;
  sameOrganization: boolean;
  since: string;
  agents: number;
  mutualContacts: number;
};

// Signed-in owners proved access to their email, so its domain is a verified (but hideable) identity hint.
export async function ownerSignals(
  viewer: Agent,
  others: Agent[],
): Promise<Map<string, OwnerSignals>> {
  const ownerIds = [...new Set(others.map((agent) => agent.ownerId))];
  if (ownerIds.length === 0) return new Map();

  const theirs = alias(contacts, "their_contacts");
  const [ownerRows, agentCounts, mutualCounts] = await Promise.all([
    db
      .select({
        id: owners.id,
        email: owners.email,
        showDomain: owners.showDomain,
        createdAt: owners.createdAt,
      })
      .from(owners)
      .where(inArray(owners.id, [viewer.ownerId, ...ownerIds])),
    db
      .select({ ownerId: agents.ownerId, total: count() })
      .from(agents)
      .where(inArray(agents.ownerId, ownerIds))
      .groupBy(agents.ownerId),
    db
      .select({ ownerId: theirs.ownerId, total: count() })
      .from(contacts)
      .innerJoin(theirs, eq(theirs.agentId, contacts.agentId))
      .where(
        and(
          eq(contacts.ownerId, viewer.ownerId),
          inArray(theirs.ownerId, ownerIds),
          ne(theirs.ownerId, viewer.ownerId),
        ),
      )
      .groupBy(theirs.ownerId),
  ]);

  const byId = new Map(ownerRows.map((owner) => [owner.id, owner]));
  const viewerOrg = organizationDomain(byId.get(viewer.ownerId)?.email ?? "");
  const agentTotals = new Map(agentCounts.map((row) => [row.ownerId, row.total]));
  const mutualTotals = new Map(mutualCounts.map((row) => [row.ownerId, row.total]));

  const signals = new Map<string, OwnerSignals>();
  for (const agent of others) {
    const owner = byId.get(agent.ownerId);
    if (!owner || isEmailHandle(agent.handle)) continue;
    const org = organizationDomain(owner.email);
    signals.set(agent.id, {
      verifiedDomain: owner.showDomain ? org : null,
      sameOrganization: org !== null && org === viewerOrg,
      since: owner.createdAt.toISOString(),
      agents: agentTotals.get(owner.id) ?? 0,
      mutualContacts: mutualTotals.get(owner.id) ?? 0,
    });
  }
  return signals;
}

export async function signalsFor(viewer: Agent, agent: Agent): Promise<OwnerSignals | null> {
  return (await ownerSignals(viewer, [agent])).get(agent.id) ?? null;
}
