DROP INDEX "inference_requests_model_created_idx";--> statement-breakpoint
DROP INDEX "inference_requests_provider_created_idx";--> statement-breakpoint
DROP INDEX "inference_requests_status_created_idx";--> statement-breakpoint
DROP INDEX "routing_decisions_selected_created_idx";--> statement-breakpoint
DROP INDEX "routing_decisions_category_created_idx";--> statement-breakpoint
DROP INDEX "routing_sessions_status_activity_idx";--> statement-breakpoint
CREATE INDEX "routing_sessions_active_expires_idx" ON "routing_sessions" USING btree ("expires_at") WHERE status = 'active';--> statement-breakpoint
CREATE INDEX "routing_sessions_ended_idx" ON "routing_sessions" USING btree ("ended_at") WHERE status <> 'active';--> statement-breakpoint
-- Room on each page for HOT updates of session rows (see the comment in src/database/schema.ts).
ALTER TABLE "routing_sessions" SET (fillfactor = 80);
