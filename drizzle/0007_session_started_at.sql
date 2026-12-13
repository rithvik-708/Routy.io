ALTER TABLE "routing_decisions" ADD COLUMN "session_started_at" timestamp with time zone;--> statement-breakpoint
-- The new index is built before the old one goes, so session queries always have one.
-- Existing rows keep session_started_at NULL: they list before any newer incarnation of the id.
CREATE INDEX "routing_decisions_session_order_idx" ON "routing_decisions" USING btree ("session_id","session_started_at" NULLS FIRST,"session_request_number","id");--> statement-breakpoint
DROP INDEX "routing_decisions_session_request_idx";
