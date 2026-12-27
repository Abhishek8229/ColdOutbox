-- Mailbox-level website attribution: each mailbox's own direct HTTPS website
-- link with its static reference code (`ref=<code>`), off until an owner turns
-- it on. Backward compatible: two nullable/defaulted columns on an existing
-- table; existing codes and analytics history are kept unchanged and no row is
-- rewritten. Row security from 0036 already covers the table. Recovery: drop
-- the two constraints and the two columns; nothing else references them.
ALTER TABLE "coldoutbox"."mailbox_attribution_codes" ADD COLUMN "url" text;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_attribution_codes" ADD COLUMN "enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_attribution_codes" ADD CONSTRAINT "mailbox_attribution_codes_url_check" CHECK ("coldoutbox"."mailbox_attribution_codes"."url" is null or (char_length("coldoutbox"."mailbox_attribution_codes"."url") between 12 and 300 and "coldoutbox"."mailbox_attribution_codes"."url" like 'https://%' and "coldoutbox"."mailbox_attribution_codes"."url" like ('%?ref=' || "coldoutbox"."mailbox_attribution_codes"."code")));--> statement-breakpoint
ALTER TABLE "coldoutbox"."mailbox_attribution_codes" ADD CONSTRAINT "mailbox_attribution_codes_enabled_check" CHECK (not "coldoutbox"."mailbox_attribution_codes"."enabled" or "coldoutbox"."mailbox_attribution_codes"."url" is not null);