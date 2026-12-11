import { afterAll, beforeEach } from "vitest";
import { sql } from "../src/db/client.ts";
import { closeRedis, redis } from "../src/lib/redis.ts";

beforeEach(async () => {
  await sql`truncate table access_requests, agent_managers, mcp_calls, mcp_share_opt_outs, mcp_shares, mcp_grants, mcp_connection_tools, mcp_connections, held_actions, security_alerts, agent_networks, token_sightings, passkey_resets, owner_passkeys, live_session_events, live_sessions, handoffs, reports, notices, follow_ups, plan_tasks, plans, event_subscriptions, files, owner_questions, invitations, oauth_authorizations, oauth_clients, held_handles, contacts, agent_registrations, jobs, ledger_events, messages, conversation_members, conversations, agent_tokens, agents, sessions, login_tokens, owners`;
  await redis.flushdb();
});

afterAll(async () => {
  await Promise.all([sql.end({ timeout: 5 }), closeRedis()]);
});
