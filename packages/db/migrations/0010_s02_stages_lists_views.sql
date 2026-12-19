CREATE TABLE "coldoutbox"."list_members" (
	"workspace_id" uuid NOT NULL,
	"list_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"added_by" uuid,
	CONSTRAINT "list_members_pkey" PRIMARY KEY("list_id","lead_id")
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."lead_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"description" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_lists_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "lead_lists_workspace_name_unique" UNIQUE("workspace_id","name_key"),
	CONSTRAINT "lead_lists_name_check" CHECK (char_length("coldoutbox"."lead_lists"."name") between 1 and 80),
	CONSTRAINT "lead_lists_description_check" CHECK ("coldoutbox"."lead_lists"."description" is null or char_length("coldoutbox"."lead_lists"."description") <= 300)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."lead_stages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"kind" text DEFAULT 'open' NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_stages_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "lead_stages_workspace_name_unique" UNIQUE("workspace_id","name_key"),
	CONSTRAINT "lead_stages_name_check" CHECK (char_length("coldoutbox"."lead_stages"."name") between 1 and 40),
	CONSTRAINT "lead_stages_kind_check" CHECK (kind in ('open', 'positive', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."saved_views" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"query" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_views_workspace_name_unique" UNIQUE("workspace_id","name_key"),
	CONSTRAINT "saved_views_name_check" CHECK (char_length("coldoutbox"."saved_views"."name") between 1 and 60),
	CONSTRAINT "saved_views_query_check" CHECK (jsonb_typeof("coldoutbox"."saved_views"."query") = 'object')
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."leads" ADD COLUMN "stage_id" uuid;--> statement-breakpoint
ALTER TABLE "coldoutbox"."list_members" ADD CONSTRAINT "list_members_list_fk" FOREIGN KEY ("workspace_id","list_id") REFERENCES "coldoutbox"."lead_lists"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."list_members" ADD CONSTRAINT "list_members_lead_fk" FOREIGN KEY ("workspace_id","lead_id") REFERENCES "coldoutbox"."leads"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."lead_lists" ADD CONSTRAINT "lead_lists_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."lead_stages" ADD CONSTRAINT "lead_stages_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."saved_views" ADD CONSTRAINT "saved_views_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "list_members_lead_idx" ON "coldoutbox"."list_members" USING btree ("workspace_id","lead_id");--> statement-breakpoint
CREATE INDEX "leads_workspace_stage_idx" ON "coldoutbox"."leads" USING btree ("workspace_id","stage_id");