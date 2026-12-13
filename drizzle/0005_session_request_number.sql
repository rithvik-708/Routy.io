DROP INDEX "routing_decisions_session_idx";--> statement-breakpoint
ALTER TABLE "routing_decisions" ADD COLUMN "session_request_number" integer;--> statement-breakpoint
CREATE INDEX "routing_decisions_session_request_idx" ON "routing_decisions" USING btree ("session_id","session_request_number","id");--> statement-breakpoint
-- Existing session rows already carry the request number in session_context.
UPDATE "routing_decisions" SET "session_request_number" = ("session_context"->>'requestNumber')::int
  WHERE "session_id" IS NOT NULL AND "session_request_number" IS NULL
    -- Only whole numbers that fit an integer: one malformed legacy value must not abort the migration.
    AND ("session_context"->>'requestNumber') ~ '^[0-9]{1,9}$';
