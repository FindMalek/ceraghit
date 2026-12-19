ALTER TABLE "media" ADD COLUMN "cropped_from_id" uuid;--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_cropped_from_id_media_id_fk" FOREIGN KEY ("cropped_from_id") REFERENCES "public"."media"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "media_cropped_from_idx" ON "media" USING btree ("cropped_from_id");