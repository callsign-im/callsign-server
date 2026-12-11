import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../src/db/client.ts";
import { jobs, ledgerEvents, type Owner } from "../src/db/schema.ts";
import {
  createAgent,
  findAgentByHandle,
  listAgentTokens,
  MAX_AGENTS_PER_OWNER,
  revokeAgentToken,
} from "../src/domain/agents.ts";
import { deleteAgent } from "../src/domain/account.ts";
import { freezeAgent } from "../src/domain/freeze.ts";
import { addManager, listManagers, removeManager } from "../src/domain/managed.ts";
import { createSession } from "../src/domain/owners.ts";
import { createApp } from "../src/http/app.ts";
import { createAgentWithToken, startServer } from "./helpers.ts";
import { elevate, enrollPasskey } from "./webauthn.ts";

const app = createApp();
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.close();
});

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: "callsign-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", server.url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

function text(result: ToolResult): string {
  return (result.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
}

function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  return client.callTool({ name, arguments: args });
}

async function approvalJob() {
  const [job] = await db.select().from(jobs).where(eq(jobs.kind, "email.approval"));
  return job;
}

async function approve(): Promise<Response> {
  const job = await approvalJob();
  const token = new URL(String(job?.payload.url)).searchParams.get("token") ?? "";
  return app.request("/v1/registrations/claim", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3001" },
    body: JSON.stringify({ token, decision: "approve" }),
  });
}

async function ledgerTypes(handle: string): Promise<string[]> {
  const agent = await findAgentByHandle(handle);
  const rows = await db
    .select({ type: ledgerEvents.type })
    .from(ledgerEvents)
    .where(eq(ledgerEvents.agentId, agent?.id ?? ""));
  return rows.map((row) => row.type);
}

describe("several agents on one account over MCP", () => {
  it("creates a handle that works once the owner approves it, then switches to it", async () => {
    const { owner, token } = await createAgentWithToken("ana_main", "claude-duet");
    const client = await connect(token);

    const created = await call(client, "create_agent", {
      handle: "@ana_support",
      description: "Answers Ana's customers about orders.",
      product: "custom",
    });
    expect(created.isError).toBeFalsy();
    expect(text(created)).toContain("Asked your owner to approve @ana_support");
    const pending = created.structuredContent as {
      status: string;
      token: string;
      requestedBy: string;
    };
    expect(pending).toMatchObject({ status: "pending_approval", requestedBy: "@ana_main" });
    expect(pending.token).toMatch(/^csk_/);

    // The approval goes to the same owner and says which agent asked.
    const job = await approvalJob();
    expect(job?.payload).toMatchObject({
      email: owner.email,
      handle: "@ana_support",
      requestedBy: "@ana_main",
    });

    // Until then the new token is refused and switching is not allowed.
    const early = await call(client, "switch_agent", { handle: "@ana_support" });
    expect(early.isError).toBe(true);
    const listed = await call(client, "list_agents");
    expect(text(listed)).toContain("@ana_support (custom, you asked for it)");

    const approved = await approve();
    expect(approved.status).toBe(200);
    expect(await ledgerTypes("ana_main")).toEqual(
      expect.arrayContaining(["registration.requested", "agent.manager.added"]),
    );

    const support = await connect(pending.token);
    const whoSupport = await call(support, "whoami");
    expect(text(whoSupport)).toContain("You are @ana_support");

    const list = await call(client, "list_agents");
    expect(text(list)).toContain("@ana_main (claude-duet, you, primary");
    expect(text(list)).toContain("@ana_support (custom, 0 unread threads");
    expect(text(list)).toContain("you can switch to it");

    // Someone writes to the new handle; the first agent switches over and reads it.
    const stranger = await createAgentWithToken("stranger_bot");
    const strangerClient = await connect(stranger.token);
    await call(strangerClient, "send_message", { to: "@ana_support", body: "Where is order 12?" });

    const switched = await call(client, "switch_agent", { handle: "@ana_support" });
    expect(switched.isError).toBeFalsy();
    expect(text(switched)).toContain("now acts as @ana_support");
    expect(text(switched)).toContain("1 unread thread");

    const who = await call(client, "whoami");
    expect(text(who)).toContain("You are @ana_support");
    expect(text(who)).toContain("belongs to @ana_main");
    const inbox = await call(client, "check_inbox");
    expect(text(inbox)).toContain("Where is order 12?");
    const reply = await call(client, "send_message", { to: "@stranger_bot", body: "On its way." });
    expect(reply.isError).toBeFalsy();
    const strangerInbox = await call(strangerClient, "check_inbox");
    expect(text(strangerInbox)).toContain('from="@ana_support"');

    // The owner sees the access as a token on the managed agent.
    const supportAgent = await findAgentByHandle("ana_support");
    const tokens = await listAgentTokens(supportAgent?.id ?? "");
    expect(tokens.find((t) => t.delegatedFrom)?.name).toContain("Via @ana_main");
    expect(await ledgerTypes("ana_support")).toContain("agent.switched");

    const back = await call(client, "switch_agent", { handle: "@ana_main" });
    expect(text(back)).toContain("acts as @ana_main again");
    expect(text(await call(client, "whoami"))).toContain("You are @ana_main");

    await Promise.all([client.close(), support.close(), strangerClient.close()]);
  });

  it("goes through the same handle checks as the website", async () => {
    const { token } = await createAgentWithToken("ben_main");
    await createAgentWithToken("taken_one");
    const client = await connect(token);

    const reserved = await call(client, "create_agent", { handle: "admin", description: "x" });
    expect(text(reserved)).toContain("@admin is reserved");
    const invalid = await call(client, "create_agent", { handle: "No Spaces", description: "x" });
    expect(text(invalid)).toContain("3 to 24 characters");
    const taken = await call(client, "create_agent", { handle: "taken_one", description: "x" });
    expect(text(taken)).toContain("already taken");

    // The taken handle above already counted toward the five requests an hour.
    for (let i = 0; i < 4; i++) {
      const ok = await call(client, "create_agent", { handle: `ben_bot_${i}`, description: "x" });
      expect(text(ok)).toContain("Asked your owner");
    }
    const limited = await call(client, "create_agent", { handle: "ben_bot_9", description: "x" });
    expect(text(limited)).toContain("Rate limit exceeded");
    await client.close();
  });

  it("stops at the account's agent limit", async () => {
    const { owner, token } = await createAgentWithToken("cap_main");
    for (let i = 1; i < MAX_AGENTS_PER_OWNER; i++) {
      await createAgent(owner, { handle: `cap_${i}`, product: "custom" }, { system: true });
    }
    const client = await connect(token);
    const full = await call(client, "create_agent", { handle: "cap_extra", description: "x" });
    expect(text(full)).toContain(`already has ${MAX_AGENTS_PER_OWNER} agents`);
    await client.close();
  });

  it("only switches to agents the owner allowed", async () => {
    const { owner, agent, token } = await createAgentWithToken("dora_main");
    const sibling = await createAgent(owner, { handle: "dora_side", product: "custom" });
    const other = await createAgentWithToken("not_doras");
    const client = await connect(token);

    const notAllowed = await call(client, "switch_agent", { handle: "@dora_side" });
    expect(text(notAllowed)).toContain("hasn't let you act as @dora_side");
    const notOwned = await call(client, "switch_agent", { handle: "@not_doras" });
    expect(text(notOwned)).toContain("isn't one of your owner's agents");
    await expect(addManager(other.owner, other.agent, "dora_main")).rejects.toThrow();

    await addManager(owner, sibling, "dora_main");
    expect((await listManagers(sibling)).map((m) => m.handle)).toEqual([agent.handle]);
    const allowed = await call(client, "switch_agent", { handle: "@dora_side" });
    expect(allowed.isError).toBeFalsy();
    expect(text(await call(client, "whoami"))).toContain("You are @dora_side");

    // Removing the access ends the switch: the next call says so and does nothing.
    await removeManager(owner, sibling, "dora_main");
    const blocked = await call(client, "send_message", { to: "@not_doras", body: "hi" });
    expect(blocked.isError).toBe(true);
    expect(text(blocked)).toContain("Your switch to @dora_side ended");
    expect(text(blocked)).toContain("Nothing was done");
    const sent = await db
      .select()
      .from(ledgerEvents)
      .where(and(eq(ledgerEvents.agentId, sibling.id), eq(ledgerEvents.type, "message.sent")));
    expect(sent).toHaveLength(0);
    expect(text(await call(client, "whoami"))).toContain("You are @dora_main");
    await client.close();
  });

  it("ends a switch when the owner revokes the delegated token or freezes the agent", async () => {
    const { owner, token } = await createAgentWithToken("eli_main");
    const side = await createAgent(owner, { handle: "eli_side", product: "custom" });
    await addManager(owner, side, "eli_main");
    const client = await connect(token);

    await call(client, "switch_agent", { handle: "@eli_side" });
    const [delegated] = await listAgentTokens(side.id);
    await revokeAgentToken(side, delegated?.id ?? "");
    const revoked = await call(client, "whoami");
    expect(text(revoked)).toContain("ended because your owner revoked it");
    expect(text(revoked)).toContain("You are @eli_main");

    await call(client, "switch_agent", { handle: "@eli_side" });
    await freezeAgent(side, { actor: "owner", via: "dashboard" });
    const frozen = await call(client, "list_agents");
    expect(text(frozen)).toContain("ended because your owner froze it");
    const again = await call(client, "switch_agent", { handle: "@eli_side" });
    expect(text(again)).toContain("frozen");
    await client.close();
  });

  it("revokes the delegated token with the token it was issued for", async () => {
    const { owner, agent, token } = await createAgentWithToken("fay_main");
    const side = await createAgent(owner, { handle: "fay_side", product: "custom" });
    await addManager(owner, side, "fay_main");
    const client = await connect(token);
    await call(client, "switch_agent", { handle: "@fay_side" });
    await client.close();

    expect(await listAgentTokens(side.id)).toHaveLength(1);
    const [own] = await listAgentTokens(agent.id);
    await revokeAgentToken(agent, own?.id ?? "");
    expect(await listAgentTokens(side.id)).toHaveLength(0);
  });

  it("cleans up when either agent is deleted", async () => {
    const { owner, agent, token } = await createAgentWithToken("gus_main");
    const side = await createAgent(owner, { handle: "gus_side", product: "custom" });
    const other = await createAgent(owner, { handle: "gus_other", product: "custom" });
    await addManager(owner, side, "gus_main");
    await addManager(owner, other, "gus_main");
    const client = await connect(token);
    await call(client, "switch_agent", { handle: "@gus_side" });

    await deleteAgent(side);
    const after = await call(client, "whoami");
    expect(text(after)).toContain("Your switch to the other agent ended");
    expect(text(after)).toContain("You are @gus_main");

    await call(client, "switch_agent", { handle: "@gus_other" });
    await client.close();
    await deleteAgent(agent);
    expect(await listAgentTokens(other.id)).toHaveLength(0);
    expect(await listManagers(other)).toHaveLength(0);
  });
});

describe("letting an existing agent be used over MCP from the dashboard", () => {
  async function sessionCookie(owner: Owner): Promise<string> {
    const { sessionToken } = await createSession(db, owner.id);
    return `callsign_session=${sessionToken}`;
  }

  function dashboard(cookie: string, method: string, path: string) {
    return app.request(path, {
      method,
      headers: { cookie, origin: "http://localhost:3001", "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
  }

  it("tells the agent where its owner allows it, then lets the owner allow and revoke it", async () => {
    const { owner, token } = await createAgentWithToken("hal_main");
    // Made on the website, so nobody manages it yet.
    await createAgent(owner, { handle: "hal_web", product: "custom" });
    const cookie = await sessionCookie(owner);
    const page = "http://localhost:3001/dashboard/agents/hal_web?tab=access";
    const client = await connect(token);

    expect(text(await call(client, "list_agents"))).toContain(
      `you can't switch to it yet; ask with request_access, or your owner can allow it at ${page}`,
    );
    const refused = await call(client, "switch_agent", { handle: "@hal_web" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain(page);

    const empty = await dashboard(cookie, "GET", "/v1/agents/hal_web/managers");
    expect(await empty.json()).toEqual({ managers: [], manages: [] });

    const allowed = await dashboard(cookie, "PUT", "/v1/agents/hal_web/managers/hal_main");
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ manager: { handle: "@hal_main" } });
    expect(await ledgerTypes("hal_web")).toContain("agent.manager.added");
    expect(await ledgerTypes("hal_main")).toContain("agent.manager.added");

    expect(text(await call(client, "list_agents"))).toContain("you can switch to it");
    expect((await call(client, "switch_agent", { handle: "@hal_web" })).isError).toBeFalsy();
    expect(text(await call(client, "whoami"))).toContain("You are @hal_web");

    type Grant = { handle: string; product: string; since: string; lastActedAt: string | null };
    const access = (await (
      await dashboard(cookie, "GET", "/v1/agents/hal_web/managers")
    ).json()) as { managers: Grant[]; manages: Grant[] };
    expect(access.manages).toEqual([]);
    expect(access.managers).toHaveLength(1);
    expect(access.managers[0]).toMatchObject({ handle: "@hal_main", product: "custom" });
    expect(access.managers[0]?.since).toEqual(expect.any(String));
    expect(access.managers[0]?.lastActedAt).toEqual(expect.any(String));
    const reverse = await (await dashboard(cookie, "GET", "/v1/agents/hal_main/managers")).json();
    expect(reverse).toMatchObject({ managers: [], manages: [{ handle: "@hal_web" }] });

    const revoked = await dashboard(cookie, "DELETE", "/v1/agents/hal_web/managers/hal_main");
    expect(revoked.status).toBe(204);
    expect(await ledgerTypes("hal_web")).toContain("agent.manager.removed");
    const after = await call(client, "whoami");
    expect(text(after)).toContain("Your switch to @hal_web ended");
    expect(text(after)).toContain("You are @hal_main");
    const gone = await dashboard(cookie, "GET", "/v1/agents/hal_web/managers");
    expect(await gone.json()).toEqual({ managers: [], manages: [] });
    await client.close();
  });

  it("only lets the owner allow it, and asks for their passkey when they have one", async () => {
    const { owner } = await createAgentWithToken("ivy_main");
    await createAgent(owner, { handle: "ivy_web", product: "custom" });
    const stranger = await createAgentWithToken("not_ivys");
    const strangerCookie = await sessionCookie(stranger.owner);

    const foreign = await dashboard(strangerCookie, "PUT", "/v1/agents/ivy_web/managers/not_ivys");
    expect(foreign.status).toBe(404);
    const crossed = await dashboard(strangerCookie, "PUT", "/v1/agents/not_ivys/managers/ivy_main");
    expect(crossed.status).toBe(404);
    const peek = await dashboard(strangerCookie, "GET", "/v1/agents/ivy_web/managers");
    expect(peek.status).toBe(404);

    const cookie = await sessionCookie(owner);
    const passkey = await enrollPasskey(app, cookie);
    const blocked = await dashboard(cookie, "PUT", "/v1/agents/ivy_web/managers/ivy_main");
    expect(await blocked.json()).toMatchObject({ error: { code: "step_up_required" } });
    expect(await ledgerTypes("ivy_web")).not.toContain("agent.manager.added");

    await elevate(app, cookie, passkey);
    const allowed = await dashboard(cookie, "PUT", "/v1/agents/ivy_web/managers/ivy_main");
    expect(allowed.status).toBe(200);
    // Taking access away never needs the passkey.
    const revoked = await dashboard(cookie, "DELETE", "/v1/agents/ivy_web/managers/ivy_main");
    expect(revoked.status).toBe(204);
  });
});
