CREATE TABLE "routing_decisions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"decision_id" text NOT NULL,
	"request_id" text NOT NULL,
	"mode" text NOT NULL,
	"strategy" text NOT NULL,
	"requested_model" text,
	"selected_model" text,
	"selected_provider" text,
	"executed_model" text,
	"task_category" text,
	"secondary_categories" text[] DEFAULT '{}'::text[] NOT NULL,
	"classification_confidence" double precision,
	"complexity" text,
	"complexity_score" double precision,
	"confidence" double precision,
	"est_input_tokens" integer,
	"est_output_tokens" integer,
	"est_cost_usd" numeric(20, 10),
	"cost_known" boolean,
	"est_latency_ms" integer,
	"quality_score" double precision,
	"quality_source" text,
	"predicted_correctness" double precision,
	"predicted_output_tokens" integer,
	"predictor_version" text,
	"features" jsonb,
	"candidates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"decision_latency_ms" double precision,
	"fallback_occurred" boolean DEFAULT false NOT NULL,
	"fallback_chain" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"routing_error" text,
	"shadow_agreement" boolean,
	"shadow_cost_delta_usd" numeric(20, 10),
	"shadow_latency_delta_ms" integer,
	"shadow_quality_delta" double precision,
	"inference_status" text NOT NULL,
	"http_status" integer,
	"error_code" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"actual_cost_usd" numeric(20, 10),
	"cost_status" text,
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "routing_decisions_decision_id_uq" ON "routing_decisions" USING btree ("decision_id");--> statement-breakpoint
CREATE INDEX "routing_decisions_request_id_idx" ON "routing_decisions" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "routing_decisions_created_at_idx" ON "routing_decisions" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "routing_decisions_mode_created_idx" ON "routing_decisions" USING btree ("mode","created_at");--> statement-breakpoint
CREATE INDEX "routing_decisions_selected_created_idx" ON "routing_decisions" USING btree ("selected_model","created_at");--> statement-breakpoint
CREATE INDEX "routing_decisions_category_created_idx" ON "routing_decisions" USING btree ("task_category","created_at");