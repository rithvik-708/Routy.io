ALTER TABLE "inference_requests" ADD COLUMN "reasoning_tokens" integer;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD COLUMN "cached_input_tokens" integer;