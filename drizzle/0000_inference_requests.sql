CREATE TABLE "inference_requests" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL,
	"requested_model" text NOT NULL,
	"resolved_model" text,
	"provider_id" text,
	"provider_model_id" text,
	"streaming" boolean NOT NULL,
	"status" text NOT NULL,
	"http_status" integer NOT NULL,
	"upstream_status" integer,
	"error_code" text,
	"error_type" text,
	"finish_reason" text,
	"tool_call_count" integer DEFAULT 0 NOT NULL,
	"client_disconnected" boolean DEFAULT false NOT NULL,
	"retries" integer DEFAULT 0 NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"total_tokens" integer,
	"usage_source" text NOT NULL,
	"latency_ms" integer NOT NULL,
	"ttft_ms" integer,
	"generation_ms" integer,
	"estimated_cost_usd" numeric(20, 10),
	"cost_status" text NOT NULL,
	"pricing_version" text,
	"pricing_snapshot" jsonb,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "inference_requests_request_id_uq" ON "inference_requests" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "inference_requests_created_at_idx" ON "inference_requests" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "inference_requests_model_created_idx" ON "inference_requests" USING btree ("resolved_model","created_at");--> statement-breakpoint
CREATE INDEX "inference_requests_provider_created_idx" ON "inference_requests" USING btree ("provider_id","created_at");--> statement-breakpoint
CREATE INDEX "inference_requests_status_created_idx" ON "inference_requests" USING btree ("status","created_at");