-- Uruchamiać wyłącznie na lokalnej bazie testowej po zastosowaniu migracji.
BEGIN;
SET LOCAL plpgsql.check_asserts = on;

DO $$
DECLARE
    v_user uuid := gen_random_uuid();
    v_edition uuid;
    v_task uuid;
    v_single uuid;
    v_draft uuid;
    v_future uuid;
    v_result jsonb;
    v_completed_at text;
    v_rejected boolean;
BEGIN
    INSERT INTO auth.users (id, raw_user_meta_data)
    VALUES (v_user, '{"display_name":"Test","role":"teacher"}');
    ASSERT (SELECT role = 'student' FROM public.profiles WHERE id = v_user);

    UPDATE public.advent_editions SET is_active = false WHERE is_active;
    INSERT INTO public.advent_editions (year, starts_at, ends_at, is_active)
    VALUES ((SELECT COALESCE(min(year), 2026) - 1 FROM public.advent_editions),
            '2020-01-01', '2020-12-31', true)
    RETURNING id INTO v_edition;

    v_task := public.admin_save_advent_task_parts(
        NULL, v_edition, 1::smallint, '2020-01-01', 'Test', 'algebra',
        1::smallint, 10, true, '{"prompt":"Test"}', '[1,2,3]', 0.1,
        NULL, NULL, ARRAY[4,3,3]
    );
    v_result := public.submit_advent_answers(v_user, v_task, '[1.1,9,9]');
    ASSERT v_result -> 'correct' = '[true,false,false]'::jsonb;
    ASSERT v_result ->> 'best_points' = '4';
    ASSERT v_result ->> 'is_completed' = 'false';

    v_result := public.submit_advent_answers(v_user, v_task, '[9,2,3]');
    ASSERT v_result -> 'correct' = '[false,true,true]'::jsonb;
    ASSERT v_result -> 'correct_parts' = '[true,true,true]'::jsonb;
    ASSERT v_result ->> 'best_points' = '10';
    ASSERT v_result ->> 'is_completed' = 'true';
    v_completed_at := v_result ->> 'completed_at';

    v_result := public.submit_advent_answers(v_user, v_task, '[9,9,9]');
    ASSERT v_result ->> 'attempts_count' = '3';
    ASSERT v_result ->> 'best_points' = '10';
    ASSERT v_result ->> 'completed_at' = v_completed_at;

    v_rejected := false;
    BEGIN
        PERFORM public.submit_advent_answers(v_user, v_task, '[1,2]');
    EXCEPTION WHEN raise_exception THEN
        v_rejected := true;
    END;
    ASSERT v_rejected;

    v_rejected := false;
    BEGIN
        PERFORM public.submit_advent_answers(v_user, v_task, '[1,"2",3]');
    EXCEPTION WHEN raise_exception THEN
        v_rejected := true;
    END;
    ASSERT v_rejected;

    v_rejected := false;
    BEGIN
        PERFORM public.admin_save_advent_task_parts(
            v_task, v_edition, 1::smallint, '2020-01-01', 'Test', 'algebra',
            1::smallint, 10, true, '{"prompt":"Test"}', '[9,2,3]', 0.1,
            NULL, NULL, ARRAY[4,3,3]
        );
    EXCEPTION WHEN raise_exception THEN
        v_rejected := true;
    END;
    ASSERT v_rejected;

    PERFORM public.admin_save_advent_task_parts(
        v_task, v_edition, 1::smallint, '2020-01-01', 'Nowa treść', 'algebra',
        1::smallint, 10, true, '{"prompt":"Poprawiona treść"}', '[1,2,3]', 0.1,
        NULL, NULL, ARRAY[4,3,3]
    );

    v_single := public.admin_save_advent_task_parts(
        NULL, v_edition, 2::smallint, '2020-01-01', 'Jedno', 'algebra',
        1::smallint, 5, true, '{"prompt":"Test"}', '4', NULL, NULL, NULL, ARRAY[5]
    );
    v_result := public.submit_advent_answers(v_user, v_single, '[4]');
    ASSERT v_result -> 'correct' = '[true]'::jsonb;
    ASSERT v_result ->> 'best_points' = '5';
    ASSERT v_result ->> 'is_completed' = 'true';

    v_draft := public.admin_save_advent_task_parts(
        NULL, v_edition, 3::smallint, '2020-01-01', 'Szkic', 'algebra',
        1::smallint, 5, false, '{"prompt":"Test"}', '4', NULL, NULL, NULL, ARRAY[5]
    );
    v_rejected := false;
    BEGIN
        PERFORM public.submit_advent_answers(v_user, v_draft, '[4]');
    EXCEPTION WHEN raise_exception THEN
        v_rejected := true;
    END;
    ASSERT v_rejected;
    v_future := public.admin_save_advent_task_parts(
        NULL, v_edition, 4::smallint, '2999-01-01', 'Przyszłe', 'algebra',
        1::smallint, 5, true, '{"prompt":"Test"}', '4', NULL, NULL, NULL, ARRAY[5]
    );
    v_rejected := false;
    BEGIN
        PERFORM public.submit_advent_answers(v_user, v_future, '[4]');
    EXCEPTION WHEN raise_exception THEN
        v_rejected := true;
    END;
    ASSERT v_rejected;
    ASSERT NOT has_table_privilege('authenticated', 'public.task_attempts', 'INSERT');
    ASSERT NOT has_table_privilege('authenticated', 'public.task_progress', 'UPDATE');
    ASSERT NOT has_column_privilege('authenticated', 'public.profiles', 'role', 'UPDATE');
    ASSERT NOT has_function_privilege('authenticated', 'public.submit_advent_answers(uuid,uuid,jsonb)', 'EXECUTE');
END;
$$;
ROLLBACK;
