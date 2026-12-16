CREATE TABLE "quality_checks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"request_id" text NOT NULL,
	"decision_id" text,
	"model_id" text NOT NULL,
	"baseline_model_id" text NOT NULL,
	"judge_model_id" text NOT NULL,
	"category" text NOT NULL,
	"score" integer NOT NULL,
	"passed" boolean NOT NULL,
	"rubric_version" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "quality_checks_created_at_idx" ON "quality_checks" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "quality_checks_model_category_idx" ON "quality_checks" USING btree ("model_id","category");