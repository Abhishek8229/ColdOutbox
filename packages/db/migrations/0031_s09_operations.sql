CREATE TABLE "coldoutbox"."installation_state" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"hold_kind" text,
	"hold_note" text,
	"hold_since" timestamp with time zone,
	"restored_backup_id" text,
	"restored_snapshot_at" timestamp with time zone,
	"schema_compat_floor" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "installation_state_single_check" CHECK ("coldoutbox"."installation_state"."id" = 1),
	CONSTRAINT "installation_state_hold_check" CHECK (("coldoutbox"."installation_state"."hold_kind" is null) = ("coldoutbox"."installation_state"."hold_since" is null) and ("coldoutbox"."installation_state"."hold_kind" is null or hold_kind in ('maintenance', 'recovery'))),
	CONSTRAINT "installation_state_text_check" CHECK (coalesce(char_length("coldoutbox"."installation_state"."hold_note"), 0) <= 300 and coalesce(char_length("coldoutbox"."installation_state"."restored_backup_id"), 0) <= 80),
	CONSTRAINT "installation_state_floor_check" CHECK ("coldoutbox"."installation_state"."schema_compat_floor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."workspace_quarantines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"reference" text,
	"placed_by" text NOT NULL,
	"placed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"released_by" text,
	"release_note" text,
	CONSTRAINT "workspace_quarantines_text_check" CHECK (char_length("coldoutbox"."workspace_quarantines"."reason") between 3 and 300 and coalesce(char_length("coldoutbox"."workspace_quarantines"."reference"), 0) <= 120
      and char_length("coldoutbox"."workspace_quarantines"."placed_by") between 1 and 120 and coalesce(char_length("coldoutbox"."workspace_quarantines"."released_by"), 0) <= 120
      and coalesce(char_length("coldoutbox"."workspace_quarantines"."release_note"), 0) <= 300),
	CONSTRAINT "workspace_quarantines_release_check" CHECK (("coldoutbox"."workspace_quarantines"."released_at" is null) = ("coldoutbox"."workspace_quarantines"."released_by" is null) and ("coldoutbox"."workspace_quarantines"."released_at" is null) = ("coldoutbox"."workspace_quarantines"."release_note" is null))
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspace_quarantines" ADD CONSTRAINT "workspace_quarantines_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_quarantines_active_unique" ON "coldoutbox"."workspace_quarantines" USING btree ("workspace_id") WHERE released_at is null;