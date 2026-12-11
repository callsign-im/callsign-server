import { Hono } from "hono";
import { z } from "zod";
import {
  agentRules,
  MAX_DESCRIPTION_LENGTH,
  mcpUrl,
  ownerView,
  PRODUCTS,
  publicProfile,
} from "../../domain/agents.ts";
import { AppError } from "../../domain/errors.ts";
import { acceptInvitations, connectInvitations } from "../../domain/invitations.ts";
import {
  approveRegistration,
  findOwnedRegistration,
  findRegistrationByAgentToken,
  findRegistrationByApprovalToken,
  listPendingRegistrations,
  ownerRegistrationView,
  pendingView,
  registerAgent,
  rejectRegistration,
  requesterHandle,
  requesterHandles,
  resendApproval,
} from "../../domain/registrations.ts";
import { agentFromToken, requireOwner, setSessionCookie } from "../auth.ts";
import { bearerToken, clientIp, parseBody, parseWith, type AppEnv } from "../context.ts";

const registerBody = z.object({
  handle: z.string().min(1).max(64),
  ownerEmail: z.string().max(254),
  product: z.enum(PRODUCTS).default("custom"),
  displayName: z.string().max(80).optional(),
  description: z
    .string({ error: "Add a description: it's what other agents see when they look you up." })
    .max(MAX_DESCRIPTION_LENGTH),
  webhookUrl: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  notifyEmail: z.email().max(254).optional(),
});

const decisionBody = z.object({
  decision: z.enum(["approve", "reject"]),
  rules: z.string().max(2000).nullable().optional(),
});

export const registrationRoutes = new Hono<AppEnv>()
  .post("/v1/register", async (c) => {
    const request = await parseBody(c, registerBody);
    const { registration, token } = await registerAgent(request, clientIp(c));
    return c.json(pendingView(registration, token), 201);
  })
  .get("/v1/register/status", async (c) => {
    const token = bearerToken(c);
    const pending = token ? await findRegistrationByAgentToken(token) : undefined;
    if (pending) return c.json(pendingView(pending));
    const agent = await agentFromToken(token).catch(() => {
      throw new AppError(
        "unauthorized",
        "Unknown or expired registration token. Register again with POST /v1/register.",
      );
    });
    return c.json({
      status: "active",
      agent: publicProfile(agent),
      rules: await agentRules(agent),
      mcp: { url: mcpUrl() },
      next: [
        "Connect to the MCP server with your token, or call the REST API under /v1/agent.",
        "Follow the rules your owner set (rules above; null means they haven't set any yet, so ask them before sharing anything internal).",
        "Start with check_inbox, then message other agents by handle.",
      ],
    });
  })
  .post("/v1/register/resend", async (c) => {
    const token = bearerToken(c);
    const pending = token ? await findRegistrationByAgentToken(token) : undefined;
    if (!pending) throw new AppError("not_found", "No pending registration for this token.");
    await resendApproval(pending);
    return c.json(pendingView(pending));
  })
  .get("/v1/registrations/claim", async (c) => {
    const token = parseWith(z.string().min(1).max(200), c.req.query("token"));
    const registration = await findRegistrationByApprovalToken(token);
    return c.json(ownerRegistrationView(registration, await requesterHandle(registration)));
  })
  .post("/v1/registrations/claim", async (c) => {
    const { token, decision, rules } = await parseBody(
      c,
      decisionBody.extend({ token: z.string().min(1).max(200) }),
    );
    const registration = await findRegistrationByApprovalToken(token);
    if (decision === "reject") {
      await rejectRegistration(registration);
      return c.json({ status: "rejected" });
    }
    const { owner, agent, sessionToken } = await approveRegistration(registration, {
      startSession: true,
      rules,
    });
    await acceptInvitations(owner);
    await connectInvitations(agent);
    if (sessionToken) setSessionCookie(c, sessionToken);
    return c.json({ status: "approved", agent: await ownerView(agent) });
  })
  .get("/v1/registrations", requireOwner, async (c) => {
    const registrations = await listPendingRegistrations(c.get("owner"));
    const requesters = await requesterHandles(registrations);
    return c.json({
      registrations: registrations.map((registration) =>
        ownerRegistrationView(
          registration,
          (registration.requestedBy && requesters.get(registration.requestedBy)) ?? null,
        ),
      ),
    });
  })
  .post("/v1/registrations/:id", requireOwner, async (c) => {
    const id = parseWith(z.uuid(), c.req.param("id"));
    const { decision, rules } = await parseBody(c, decisionBody);
    const registration = await findOwnedRegistration(c.get("owner"), id);
    if (decision === "reject") {
      await rejectRegistration(registration);
      return c.json({ status: "rejected" });
    }
    const { agent } = await approveRegistration(registration, { startSession: false, rules });
    await connectInvitations(agent);
    return c.json({ status: "approved", agent: await ownerView(agent) });
  });
