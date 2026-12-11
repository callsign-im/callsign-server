CREATE TABLE "agent_managers" (
	"manager_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_managers_manager_id_agent_id_pk" PRIMARY KEY("manager_id","agent_id")
);
--> statement-breakpoint
ALTER TABLE "agent_registrations" ADD COLUMN "requested_by" uuid;--> statement-breakpoint
ALTER TABLE "agent_tokens" ADD COLUMN "delegated_from" uuid;--> statement-breakpoint
ALTER TABLE "agent_tokens" ADD COLUMN "acting_token_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_managers" ADD CONSTRAINT "agent_managers_manager_id_agents_id_fk" FOREIGN KEY ("manager_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_managers" ADD CONSTRAINT "agent_managers_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_managers_agent_id_idx" ON "agent_managers" USING btree ("agent_id");--> statement-breakpoint
ALTER TABLE "agent_registrations" ADD CONSTRAINT "agent_registrations_requested_by_agents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tokens" ADD CONSTRAINT "agent_tokens_delegated_from_agent_tokens_id_fk" FOREIGN KEY ("delegated_from") REFERENCES "public"."agent_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_tokens_delegated_from_idx" ON "agent_tokens" USING btree ("delegated_from");