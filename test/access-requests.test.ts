import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../src/db/client.ts";
import { accessRequests, jobs, ledgerEvents, type Owner } from "../src/db/schema.ts";
import { emailAccessRequest } from "../src/domain/access-requests.ts";
import { createAgent, findAgentByHandle } from "../src/domain/agents.ts";
import { createSession } from "../src/domain/owners.ts";
import { createApp } from "../src/http/app.ts";
import { sendMail, type Mail } from "../src/lib/mailer.ts";
import { createAgentWithToken, startServer } from "./helpers.ts";
import { elevate, enrollPasskey } from "./webauthn.ts";

vi.mock("../src/lib/mailer.ts", () => ({ sendMail: vi.fn(async () => {}) }));

const app = createApp();
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  vi.mocked(sendMail).mockClear();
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

async function ledgerTypes(handle: string): Promise<string[]> {
  const agent = await findAgentByHandle(handle);
  const rows = await db
    .select({ type: ledgerEvents.type })
    .from(ledgerEvents)
    .where(eq(ledgerEvents.agentId, agent?.id ?? ""));
  return rows.map((row) => row.type);
}

async function notifyJobs() {
  return db.select().from(jobs).where(eq(jobs.kind, "access.notify"));
}

async function linkToken(): Promise<string> {
  const [job] = await notifyJobs();
  return new URL(String(job?.payload.approveUrl)).searchParams.get("token") ?? "";
}

function byLink(token: string, decision?: string) {
  return decision
    ? app.request(`/v1/access-links/${token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision }),
      })
    : app.request(`/v1/access-links/${token}`);
}

async function sessionCookie(owner: Owner): Promise<string> {
  const { sessionToken } = await createSession(db, owner.id);
  return `callsign_session=${sessionToken}`;
}

function dashboard(cookie: string, method: string, path: string, body: unknown = {}) {
  return app.request(path, {
    method,
    headers: { cookie, origin: "http://localhost:3001", "content-type": "application/json" },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
}

function sentMails(): Mail[] {
  return vi.mocked(sendMail).mock.calls.map(([mail]) => mail);
}

describe("request_access", () => {
  it("asks the owner by email, and one tap lets the agent switch when they have no passkey", async () => {
    const { owner, token } = await createAgentWithToken("ada_main");
    await createAgent(owner, { handle: "ada_web", product: "custom" });
    const client = await connect(token);

    const asked = await call(client, "request_access", {
      handle: "@ada_web",
      reason: "To answer the replies on X for you.",
    });
    expect(asked.isError).toBeFalsy();
    expect(text(asked)).toContain("Asked your owner to let you act as @ada_web");
    expect(await ledgerTypes("ada_main")).toContain("access.requested");
    expect(await ledgerTypes("ada_web")).toContain("access.requested");

    // Asking twice doesn't send a second email.
    const again = await call(client, "request_access", { handle: "@ada_web" });
    expect(text(again)).toContain("You already asked to act as @ada_web");
    const [job, ...more] = await notifyJobs();
    expect(more).toHaveLength(0);

    await emailAccessRequest(job?.payload as { requestId: string; approveUrl: string });
    const [mail] = sentMails();
    expect(mail?.to).toBe(owner.email);
    expect(mail?.subject).toBe("@ada_main asks to act as @ada_web");
    expect(mail?.text).toContain('"To answer the replies on X for you."');
    expect(mail?.text).toContain(`Approve or decline it: ${String(job?.payload.approveUrl)}`);
    expect(mail?.text).toContain("revoke the access any time from the Access tab");

    // The reason is sealed with the owner's key, not stored as written.
    const [row] = await db.select().from(accessRequests);
    expect(row?.reason?.ciphertext).not.toContain("replies on X");

    const link = await linkToken();
    expect(await (await byLink(link)).json()).toMatchObject({
      request: {
        manager: "@ada_main",
        agent: "@ada_web",
        reason: "To answer the replies on X for you.",
        status: "pending",
        needsPasskey: false,
        accessPage: "http://localhost:3001/dashboard/agents/ada_web?tab=access",
      },
    });
    expect((await call(client, "switch_agent", { handle: "@ada_web" })).isError).toBe(true);

    const approved = await byLink(link, "approve");
    expect(await approved.json()).toMatchObject({ request: { status: "approved" } });
    expect(await ledgerTypes("ada_web")).toContain("agent.manager.added");
    expect(await ledgerTypes("ada_main")).toContain("agent.manager.added");
    expect(text(await call(client, "check_inbox"))).toContain("Your owner let you act as @ada_web");

    expect((await call(client, "switch_agent", { handle: "@ada_web" })).isError).toBeFalsy();
    expect(text(await call(client, "whoami"))).toContain("You are @ada_web");

    // A used link can't decide again, and the owner can still take the access away.
    expect((await byLink(link, "deny")).status).toBe(409);
    const cookie = await sessionCookie(owner);
    expect((await dashboard(cookie, "DELETE", "/v1/agents/ada_web/managers/ada_main")).status).toBe(
      204,
    );
    expect(text(await call(client, "whoami"))).toContain("Your switch to @ada_web ended");
    await client.close();
  });

  it("needs the passkey to approve when the owner has one, and declining always works", async () => {
    const { owner, token } = await createAgentWithToken("bea_main");
    await createAgent(owner, { handle: "bea_web", product: "custom" });
    await createAgent(owner, { handle: "bea_bot", product: "custom" });
    const cookie = await sessionCookie(owner);
    const passkey = await enrollPasskey(app, cookie);
    const client = await connect(token);

    await call(client, "request_access", { handle: "@bea_web" });
    const link = await linkToken();
    expect(await (await byLink(link)).json()).toMatchObject({ request: { needsPasskey: true } });
    const [job] = await notifyJobs();
    await emailAccessRequest(job?.payload as { requestId: string; approveUrl: string });
    expect(sentMails()[0]?.text).toContain("Approve it with your passkey in the dashboard");

    const refused = await byLink(link, "approve");
    expect(await refused.json()).toMatchObject({
      error: { code: "forbidden", details: { reason: "passkey_required" } },
    });

    const listed = (await (
      await dashboard(cookie, "GET", "/v1/agents/bea_web/access-requests")
    ).json()) as { requests: { id: string; status: string; manager: string }[] };
    expect(listed.requests).toHaveLength(1);
    expect(listed.requests[0]).toMatchObject({ status: "pending", manager: "@bea_main" });
    const id = listed.requests[0]?.id ?? "";

    const blocked = await dashboard(cookie, "POST", `/v1/access-requests/${id}`, {
      decision: "approve",
    });
    expect(await blocked.json()).toMatchObject({ error: { code: "step_up_required" } });
    await elevate(app, cookie, passkey);
    const approved = await dashboard(cookie, "POST", `/v1/access-requests/${id}`, {
      decision: "approve",
    });
    expect(await approved.json()).toMatchObject({ request: { status: "approved" } });
    expect((await call(client, "switch_agent", { handle: "@bea_web" })).isError).toBeFalsy();
    await call(client, "switch_agent", { handle: "@bea_main" });

    // Declining from the email works without the passkey.
    await call(client, "request_access", { handle: "@bea_bot" });
    const [, second] = await notifyJobs();
    const secondLink = new URL(String(second?.payload.approveUrl)).searchParams.get("token") ?? "";
    expect(await (await byLink(secondLink, "deny")).json()).toMatchObject({
      request: { status: "denied" },
    });
    expect(await ledgerTypes("bea_bot")).toContain("access.denied");
    expect(await ledgerTypes("bea_bot")).not.toContain("agent.manager.added");
    expect(text(await call(client, "check_inbox"))).toContain(
      "Your owner declined your request to act as @bea_bot",
    );
    expect((await call(client, "switch_agent", { handle: "@bea_bot" })).isError).toBe(true);
    await client.close();
  });

  it("only reaches the owner's own agents, and only the owner decides", async () => {
    const { owner, token } = await createAgentWithToken("cid_main");
    await createAgent(owner, { handle: "cid_side", product: "custom" });
    const stranger = await createAgentWithToken("not_cids");
    const client = await connect(token);

    const foreign = await call(client, "request_access", { handle: "@not_cids" });
    expect(foreign.isError).toBe(true);
    expect(text(foreign)).toContain("isn't one of your owner's agents");
    const self = await call(client, "request_access", { handle: "@cid_main" });
    expect(self.isError).toBe(true);
    expect(await notifyJobs()).toHaveLength(0);

    await call(client, "request_access", { handle: "@cid_side" });
    const strangerCookie = await sessionCookie(stranger.owner);
    expect(
      (await dashboard(strangerCookie, "GET", "/v1/agents/cid_side/access-requests")).status,
    ).toBe(404);
    const [row] = await db.select().from(accessRequests);
    const peek = await dashboard(strangerCookie, "POST", `/v1/access-requests/${row?.id}`, {
      decision: "deny",
    });
    expect(peek.status).toBe(404);
    expect((await byLink("not-a-real-token")).status).toBe(404);

    // Once allowed, there's nothing left to ask.
    const cookie = await sessionCookie(owner);
    await dashboard(cookie, "PUT", "/v1/agents/cid_side/managers/cid_main");
    const already = await call(client, "request_access", { handle: "@cid_side" });
    expect(text(already)).toContain("You can already act as @cid_side");
    await client.close();
  });
});
