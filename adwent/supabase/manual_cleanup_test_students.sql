-- One-time cleanup for the two test student accounts.
-- Run the preview first and verify it shows exactly the intended accounts.

SELECT
    p.id,
    p.display_name,
    p.discord_nickname,
    p.class_name,
    p.role,
    (SELECT count(*) FROM public.task_attempts a WHERE a.user_id = p.id) AS attempts,
    (SELECT count(*) FROM public.task_progress pr WHERE pr.user_id = p.id) AS progress_rows
FROM public.profiles p
WHERE p.role = 'student'
  AND (
      lower(btrim(p.display_name)) IN ('test', 'testt')
      OR lower(btrim(p.discord_nickname)) IN ('test', 'testt')
  )
ORDER BY p.display_name;

-- After confirming the preview, run this transaction.
-- It aborts without deleting anything unless exactly two test students and
-- exactly one teacher named "Uczen" are present.
BEGIN;

DO $$
DECLARE
    test_user_ids UUID[];
    test_user_count INTEGER;
    deleted_user_count INTEGER;
    teacher_id UUID;
    teacher_count INTEGER;
BEGIN
    SELECT count(*)
    INTO teacher_count
    FROM public.profiles
    WHERE role = 'teacher'
      AND lower(btrim(display_name)) = 'uczen';

    IF teacher_count <> 1 THEN
        RAISE EXCEPTION
            'Cleanup stopped: expected exactly one teacher named Uczen; found %.',
            teacher_count;
    END IF;

    SELECT id
    INTO teacher_id
    FROM public.profiles
    WHERE role = 'teacher'
      AND lower(btrim(display_name)) = 'uczen';

    SELECT array_agg(id), count(*)
    INTO test_user_ids, test_user_count
    FROM public.profiles
    WHERE role = 'student'
      AND (
          lower(btrim(display_name)) IN ('test', 'testt')
          OR lower(btrim(discord_nickname)) IN ('test', 'testt')
      );

    IF test_user_count <> 2 THEN
        RAISE EXCEPTION
            'Cleanup stopped: expected exactly two matching test students; found %.',
            test_user_count;
    END IF;

    DELETE FROM auth.users
    WHERE id = ANY(test_user_ids);

    GET DIAGNOSTICS deleted_user_count = ROW_COUNT;
    IF deleted_user_count <> 2 THEN
        RAISE EXCEPTION
            'Cleanup stopped: expected to delete two Auth users; deleted %.',
            deleted_user_count;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE id = teacher_id
          AND role = 'teacher'
          AND lower(btrim(display_name)) = 'uczen'
    ) THEN
        RAISE EXCEPTION 'Cleanup stopped: the teacher account Uczen was not preserved.';
    END IF;

    RAISE NOTICE
        'Removed two test student accounts and their cascading attempts/progress. Teacher Uczen is preserved.';
END;
$$;

COMMIT;
