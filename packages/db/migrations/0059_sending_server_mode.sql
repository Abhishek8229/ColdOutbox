-- The OUTBOUND_SENDING mode this installation last ran with (one operational row, no customer data, no row
-- security). A worker starting live after anything else, or with nothing recorded, stops every workspace with
-- pending mail until someone resumes it, so turning real sending on never sends by itself.
--
-- Backward compatible: only adds a table, so the previous release keeps working. Recovery: drop the table; the
-- next live start then stops workspaces with pending mail again, which only delays sending.
CREATE TABLE "coldoutbox"."sending_server_mode" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"mode" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sending_server_mode_single_check" CHECK ("coldoutbox"."sending_server_mode"."id" = 1),
	CONSTRAINT "sending_server_mode_mode_check" CHECK (mode in ('off', 'simulated', 'live'))
);
