CREATE TABLE "access_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"manager_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"reason" text,
	"approval_token_hash" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_via" text,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_requests_approval_token_hash_unique" UNIQUE("approval_token_hash")
);
--> statement-breakpoint
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_manager_id_agents_id_fk" FOREIGN KEY ("manager_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_requests_agent_id_idx" ON "access_requests" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "access_requests_manager_id_idx" ON "access_requests" USING btree ("manager_id");