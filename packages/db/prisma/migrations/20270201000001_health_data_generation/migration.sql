-- Additive: the previous release reads no Health table.

-- How many times a user deleted their stored Health data. A phone that synced under another
-- number has nothing of its uploads left here, so it uploads its history again.
CREATE TABLE "health_data_generations" (
    "userId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,

    CONSTRAINT "health_data_generations_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "health_data_generations_userId_fkey" FOREIGN KEY ("userId")
      REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "health_data_generations" TO rakazo_app;
  END IF;
END $$;
-- The user's own in every Space, like the Health rows it counts deletions of.
ALTER TABLE "health_data_generations" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "health_data_generations_tenant" ON "health_data_generations"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "health_data_generations_system" ON "health_data_generations"
  USING ((SELECT app_rls_bypass()));
