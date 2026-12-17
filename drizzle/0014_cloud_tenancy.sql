CREATE TABLE "api_key_usage_daily" (
	"key_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"day" date NOT NULL,
	"requests" bigint DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone NOT NULL,
	CONSTRAINT "api_key_usage_daily_key_id_day_pk" PRIMARY KEY("key_id","day")
);
--> statement-breakpoint
CREATE TABLE "project_limit_events" (
	"project_id" uuid NOT NULL,
	"day" date NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_limit_events_project_id_day_kind_pk" PRIMARY KEY("project_id","day","kind"),
	CONSTRAINT "project_limit_events_kind_check" CHECK ("project_limit_events"."kind" in ('warning','exceeded','blocked'))
);
--> statement-breakpoint
CREATE TABLE "project_purges" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "project_usage_daily" (
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"day" date NOT NULL,
	"requests" bigint DEFAULT 0 NOT NULL,
	"analysed_requests" bigint DEFAULT 0 NOT NULL,
	"unanalysed_requests" bigint DEFAULT 0 NOT NULL,
	"blocked_requests" bigint DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cached_input_tokens" bigint DEFAULT 0 NOT NULL,
	"cost_usd" numeric(20, 10) DEFAULT '0' NOT NULL,
	"proxied_requests" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "project_usage_daily_project_id_environment_id_day_pk" PRIMARY KEY("project_id","environment_id","day")
);
--> statement-breakpoint
ALTER TABLE "inference_requests" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD COLUMN "environment_id" uuid;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD COLUMN "api_key_id" uuid;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD COLUMN "tag" text;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD COLUMN "analysed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD COLUMN "environment_id" uuid;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD COLUMN "api_key_id" uuid;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "environment_id" uuid;--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "api_key_id" uuid;--> statement-breakpoint
ALTER TABLE "routing_sessions" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "routing_sessions" ADD COLUMN "environment_id" uuid;--> statement-breakpoint
ALTER TABLE "routing_sessions" ADD COLUMN "api_key_id" uuid;--> statement-breakpoint
CREATE INDEX "inference_requests_project_created_idx" ON "inference_requests" USING btree ("project_id","created_at" DESC NULLS LAST) WHERE project_id is not null;--> statement-breakpoint
CREATE INDEX "inference_requests_project_env_created_idx" ON "inference_requests" USING btree ("project_id","environment_id","created_at" DESC NULLS LAST) WHERE project_id is not null;--> statement-breakpoint
CREATE INDEX "inference_requests_project_tag_created_idx" ON "inference_requests" USING btree ("project_id","tag","created_at") WHERE tag is not null;--> statement-breakpoint
CREATE INDEX "routing_decisions_project_created_idx" ON "routing_decisions" USING btree ("project_id","created_at" DESC NULLS LAST) WHERE project_id is not null;