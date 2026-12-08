CREATE TABLE "routing_sessions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"source" text NOT NULL,
	"status" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_activity_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"initial_routing" jsonb,
	"current_strategy" text,
	"affinity_mode" text,
	"current_model" text,
	"current_provider" text,
	"current_model_since" integer,
	"current_phase" text,
	"affinity_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	"completed_count" integer DEFAULT 0 NOT NULL,
	"auto_request_count" integer DEFAULT 0 NOT NULL,
	"model_switches" integer DEFAULT 0 NOT NULL,
	"forced_switches" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"fallback_count" integer DEFAULT 0 NOT NULL,
	"tool_call_count" integer DEFAULT 0 NOT NULL,
	"total_input_tokens" bigint DEFAULT 0 NOT NULL,
	"total_output_tokens" bigint DEFAULT 0 NOT NULL,
	"total_reasoning_tokens" bigint DEFAULT 0 NOT NULL,
	"total_latency_ms" bigint DEFAULT 0 NOT NULL,
	"model_history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recent" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"task_metadata" jsonb,
	"version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "inference_requests" ADD COLUMN "session_id" text;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "session_id" text;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "session_action" text;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "session_reason" text;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "task_phase" text;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "task_phase_confidence" double precision;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "session_context" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "routing_sessions_session_id_uq" ON "routing_sessions" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "routing_sessions_status_activity_idx" ON "routing_sessions" USING btree ("status","last_activity_at");--> statement-breakpoint
CREATE INDEX "routing_sessions_created_at_idx" ON "routing_sessions" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "routing_sessions_current_model_idx" ON "routing_sessions" USING btree ("current_model");--> statement-breakpoint
CREATE INDEX "inference_requests_session_idx" ON "inference_requests" USING btree ("session_id","id");--> statement-breakpoint
CREATE INDEX "routing_decisions_session_idx" ON "routing_decisions" USING btree ("session_id","id");