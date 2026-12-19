CREATE TABLE "coldoutbox"."login_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"binding_hash" text NOT NULL,
	"nonce_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "login_attempts_binding_hash_unique" UNIQUE("binding_hash"),
	CONSTRAINT "login_attempts_binding_hash_check" CHECK (binding_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "login_attempts_nonce_hash_check" CHECK (nonce_hash ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."memberships" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_pkey" PRIMARY KEY("workspace_id","user_id"),
	CONSTRAINT "memberships_role_check" CHECK ("coldoutbox"."memberships"."role" in ('owner', 'operator', 'reviewer', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"active_workspace_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idle_expires_at" timestamp with time zone NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "sessions_token_hash_check" CHECK (token_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "sessions_revoked_check" CHECK (("coldoutbox"."sessions"."revoked_at" is null) = ("coldoutbox"."sessions"."revoked_reason" is null) and ("coldoutbox"."sessions"."revoked_reason" is null or "coldoutbox"."sessions"."revoked_reason" in ('signed_out', 'replaced', 'rotated', 'expired'))),
	CONSTRAINT "sessions_expiry_check" CHECK ("coldoutbox"."sessions"."idle_expires_at" <= "coldoutbox"."sessions"."absolute_expires_at")
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"email" text NOT NULL,
	"display_name" text NOT NULL,
	"provisioned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_sign_in_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_issuer_subject_unique" UNIQUE("issuer","subject"),
	CONSTRAINT "users_issuer_check" CHECK ("coldoutbox"."users"."issuer" = 'https://accounts.google.com'),
	CONSTRAINT "users_subject_check" CHECK (char_length("coldoutbox"."users"."subject") between 1 and 255),
	CONSTRAINT "users_email_check" CHECK (char_length("coldoutbox"."users"."email") between 3 and 254),
	CONSTRAINT "users_display_name_check" CHECK (char_length("coldoutbox"."users"."display_name") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "coldoutbox"."workspaces" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_name_check" CHECK (char_length("coldoutbox"."workspaces"."name") between 1 and 80)
);
--> statement-breakpoint
ALTER TABLE "coldoutbox"."memberships" ADD CONSTRAINT "memberships_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "coldoutbox"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."memberships" ADD CONSTRAINT "memberships_user_fk" FOREIGN KEY ("user_id") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "coldoutbox"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coldoutbox"."workspaces" ADD CONSTRAINT "workspaces_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "coldoutbox"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "login_attempts_expires_at_idx" ON "coldoutbox"."login_attempts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "memberships_user_id_idx" ON "coldoutbox"."memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "coldoutbox"."sessions" USING btree ("user_id");