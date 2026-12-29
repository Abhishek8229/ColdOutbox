-- The unique key comes first: lead_activity_event_fk refers to it.
ALTER TABLE "coldoutbox"."activity_events" ADD CONSTRAINT "activity_events_workspace_id_unique" UNIQUE("workspace_id","id");--> statement-breakpoint
CREATE TABLE "coldoutbox"."lead_activity" (
	"workspace_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	CONSTRAINT "lead_activity_pkey" PRIMARY KEY("workspace_id","lead_id","event_id")
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."lead_activity" ADD CONSTRAINT "lead_activity_lead_fk" FOREIGN KEY ("workspace_id","lead_id") REFERENCES "coldoutbox"."leads"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."lead_activity" ADD CONSTRAINT "lead_activity_event_fk" FOREIGN KEY ("workspace_id","event_id") REFERENCES "coldoutbox"."activity_events"("workspace_id","id") ON DELETE no action ON UPDATE no action;
