-- Additive: the previous release never marks a shared chat, so it meets no refusal here.

-- Every member of a Space reads its shared chats (the threads_tenant policy), and a shared chat
-- holds Apple Health answers only while its owner is the Space's one member. So such a Space
-- takes no new member until the owner clears those chats. Every way into a Space inserts one of
-- these rows; joining its organization alone shows nobody its chats.
--
-- The Space's row is locked first, as a Health read rewrites it before counting the members
-- (lockSoleSpaceReader), so of a read and a join at the same moment one waits for the other. A
-- serializable join that began before the read committed cannot lock the rewritten row: it fails
-- and runs again, and then sees the mark. Runs as the owner because the person joining is
-- outside the Space, where row security hides its chats.
CREATE FUNCTION refuse_health_chat_reader() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $refuse$
BEGIN
  -- Only the deferred trigger meets a row that is gone again.
  IF NOT EXISTS (SELECT 1 FROM "space_members" WHERE "id" = NEW."id") THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM "spaces" WHERE "id" = NEW."spaceId" FOR SHARE;
  IF EXISTS (
    SELECT 1 FROM "threads" t
    WHERE t."spaceId" = NEW."spaceId"
      AND t."healthReadAt" IS NOT NULL AND t."memberUserId" IS NULL
  ) THEN
    RAISE EXCEPTION 'A chat in this Space holds Apple Health answers' USING ERRCODE = 'RKZ02';
  END IF;
  RETURN NULL;
END;
$refuse$;
REVOKE EXECUTE ON FUNCTION refuse_health_chat_reader() FROM PUBLIC;

CREATE TRIGGER space_members_refuse_health_chat_reader AFTER INSERT ON "space_members"
FOR EACH ROW WHEN (NEW."id" NOT LIKE 'default-space-member:%')
EXECUTE FUNCTION refuse_health_chat_reader();

-- ensure_default_space_membership puts each new organization member in the default Space, and a
-- join that opens another Space removes that row again before it commits. It is judged at
-- commit, so joining the organization is refused only when the person stays in that Space.
CREATE CONSTRAINT TRIGGER space_members_refuse_default_health_chat_reader
AFTER INSERT ON "space_members" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW."id" LIKE 'default-space-member:%')
EXECUTE FUNCTION refuse_health_chat_reader();
