-- Punkty i poprawne odpowiedzi są uporządkowane według podpunktów.
ALTER TABLE public.advent_tasks
    ADD COLUMN answer_points integer[];

UPDATE public.advent_tasks SET answer_points = ARRAY[points];

CREATE FUNCTION public.valid_advent_answer_points(p_points integer, p_parts integer[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT COALESCE(
        array_ndims(p_parts) = 1
        AND cardinality(p_parts) BETWEEN 1 AND 3
        AND array_position(p_parts, NULL) IS NULL
        AND (SELECT bool_and(part >= 0) AND sum(part) = p_points
             FROM unnest(p_parts) AS part),
        false
    );
$$;

ALTER TABLE public.advent_tasks
    ALTER COLUMN answer_points SET NOT NULL,
    ADD CONSTRAINT valid_answer_points
        CHECK (public.valid_advent_answer_points(points, answer_points));

ALTER TABLE public.task_progress
    ADD COLUMN correct_parts boolean[] NOT NULL DEFAULT '{}';

UPDATE public.task_progress AS p
SET correct_parts = array_fill(true, ARRAY[cardinality(t.answer_points)])
FROM public.advent_tasks AS t
WHERE p.task_id = t.id AND p.is_completed;

-- Nie usuwamy ani nie łączymy istniejących danych, jeśli występują duplikaty.
CREATE UNIQUE INDEX IF NOT EXISTS task_progress_user_task_unique
    ON public.task_progress (user_id, task_id);

-- Wyniku, prób ani roli nie można nadpisywać bezpośrednio z klienta.
REVOKE INSERT, UPDATE, DELETE ON public.task_attempts FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.task_progress FROM PUBLIC, anon, authenticated;
REVOKE INSERT ON public.profiles FROM PUBLIC, anon, authenticated;
REVOKE UPDATE ON public.profiles FROM PUBLIC, anon, authenticated;
REVOKE UPDATE (role) ON public.profiles FROM PUBLIC, anon, authenticated;
GRANT UPDATE (display_name, class_name) ON public.profiles TO authenticated;

REVOKE EXECUTE ON FUNCTION public.admin_save_advent_task(
    uuid, uuid, smallint, timestamptz, text, text, smallint, integer, boolean,
    jsonb, jsonb, numeric, jsonb, jsonb
) FROM service_role;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    INSERT INTO public.profiles (id, display_name, class_name, role)
    VALUES (NEW.id, COALESCE(NEW.raw_user_meta_data ->> 'display_name', 'Uczeń'),
            NEW.raw_user_meta_data ->> 'class_name', 'student');
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_list_advent_tasks(p_edition_id uuid)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', t.id, 'edition_id', t.edition_id, 'day_number', t.day_number,
        'unlock_at', t.unlock_at, 'title', t.title, 'category', t.category,
        'difficulty', t.difficulty, 'answer_type', t.answer_type, 'content', t.content,
        'points', t.points, 'answer_points', t.answer_points, 'is_published', t.is_published,
        'solution', CASE WHEN s.task_id IS NULL THEN NULL ELSE jsonb_build_object(
            'correct_answer', s.correct_answer, 'tolerance', s.tolerance,
            'hint', s.hint, 'explanation', s.explanation
        ) END
    ) ORDER BY t.day_number), '[]'::jsonb)
    FROM public.advent_tasks AS t
    LEFT JOIN private.task_solutions AS s ON s.task_id = t.id
    WHERE t.edition_id = p_edition_id;
$$;

CREATE FUNCTION public.admin_save_advent_task_parts(
    p_task_id uuid,
    p_edition_id uuid,
    p_day_number smallint,
    p_unlock_at timestamptz,
    p_title text,
    p_category text,
    p_difficulty smallint,
    p_points integer,
    p_is_published boolean,
    p_content jsonb,
    p_correct_answer jsonb,
    p_tolerance numeric,
    p_hint jsonb,
    p_explanation jsonb,
    p_answer_points integer[]
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_task_id uuid;
    v_answers jsonb;
    v_old_task public.advent_tasks%ROWTYPE;
    v_old_solution private.task_solutions%ROWTYPE;
    v_old_answers jsonb;
BEGIN
    IF NOT public.valid_advent_answer_points(p_points, p_answer_points) THEN
        RAISE EXCEPTION 'Invalid points for answer parts';
    END IF;
    v_answers := CASE jsonb_typeof(p_correct_answer)
        WHEN 'number' THEN jsonb_build_array(p_correct_answer)
        WHEN 'array' THEN p_correct_answer
        ELSE NULL
    END;
    IF v_answers IS NULL OR jsonb_array_length(v_answers) <> cardinality(p_answer_points)
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_answers) AS a WHERE jsonb_typeof(a) <> 'number') THEN
        RAISE EXCEPTION 'Each answer part must be a JSON number';
    END IF;
    IF p_tolerance IS NOT NULL AND (p_tolerance < 0 OR p_tolerance = 'NaN'::numeric) THEN
        RAISE EXCEPTION 'Tolerance must be non-negative';
    END IF;

    IF p_task_id IS NULL THEN
        INSERT INTO public.advent_tasks (
            edition_id, day_number, unlock_at, title, category, difficulty,
            answer_type, content, options, points, answer_points, is_published
        ) VALUES (
            p_edition_id, p_day_number, p_unlock_at, p_title, p_category, p_difficulty,
            'numeric', p_content, NULL, p_points, p_answer_points, p_is_published
        ) RETURNING id INTO v_task_id;
    ELSE
        SELECT * INTO v_old_task FROM public.advent_tasks
        WHERE id = p_task_id AND edition_id = p_edition_id FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Task not found in selected edition';
        END IF;
        SELECT * INTO v_old_solution FROM private.task_solutions WHERE task_id = p_task_id;
        v_old_answers := CASE jsonb_typeof(v_old_solution.correct_answer)
            WHEN 'number' THEN jsonb_build_array(v_old_solution.correct_answer)
            WHEN 'array' THEN v_old_solution.correct_answer
            ELSE NULL
        END;
        IF EXISTS (SELECT 1 FROM public.task_attempts WHERE task_id = p_task_id)
           AND (v_old_task.answer_points IS DISTINCT FROM p_answer_points
                OR v_old_task.answer_type IS DISTINCT FROM 'numeric'
                OR v_old_answers IS DISTINCT FROM v_answers
                OR v_old_solution.tolerance IS DISTINCT FROM p_tolerance) THEN
            RAISE EXCEPTION 'Nie można zmienić odpowiedzi, tolerancji ani punktów po pierwszej próbie ucznia';
        END IF;
        UPDATE public.advent_tasks SET
            day_number = p_day_number, unlock_at = p_unlock_at, title = p_title,
            category = p_category, difficulty = p_difficulty, answer_type = 'numeric',
            content = p_content, options = NULL, points = p_points,
            answer_points = p_answer_points, is_published = p_is_published
        WHERE id = p_task_id AND edition_id = p_edition_id
        RETURNING id INTO v_task_id;
    END IF;

    INSERT INTO private.task_solutions (task_id, correct_answer, tolerance, hint, explanation)
    VALUES (v_task_id, p_correct_answer, p_tolerance, p_hint, p_explanation)
    ON CONFLICT (task_id) DO UPDATE SET
        correct_answer = EXCLUDED.correct_answer, tolerance = EXCLUDED.tolerance,
        hint = EXCLUDED.hint, explanation = EXCLUDED.explanation;
    RETURN v_task_id;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_save_advent_task_parts(
    uuid, uuid, smallint, timestamptz, text, text, smallint, integer, boolean,
    jsonb, jsonb, numeric, jsonb, jsonb, integer[]
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_save_advent_task_parts(
    uuid, uuid, smallint, timestamptz, text, text, smallint, integer, boolean,
    jsonb, jsonb, numeric, jsonb, jsonb, integer[]
) TO service_role;

CREATE FUNCTION public.submit_advent_answers(p_user_id uuid, p_task_id uuid, p_answers jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_task public.advent_tasks%ROWTYPE;
    v_solution private.task_solutions%ROWTYPE;
    v_expected jsonb;
    v_progress public.task_progress%ROWTYPE;
    v_current boolean[] := '{}';
    v_achieved boolean[] := '{}';
    v_attempt_points integer := 0;
    v_total_points integer := 0;
    v_all_current boolean;
    v_all_achieved boolean;
    i integer;
BEGIN
    SELECT t.* INTO v_task
    FROM public.advent_tasks AS t
    WHERE t.id = p_task_id AND t.is_published AND t.unlock_at <= now()
      AND t.edition_id = (
          SELECT e.id FROM public.advent_editions AS e
          WHERE e.is_active ORDER BY e.year DESC LIMIT 1
      )
    FOR SHARE;
    IF NOT FOUND OR v_task.answer_type <> 'numeric' THEN
        RAISE EXCEPTION 'Task unavailable';
    END IF;
    SELECT * INTO v_solution FROM private.task_solutions WHERE task_id = p_task_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Task solution missing';
    END IF;
    v_expected := CASE jsonb_typeof(v_solution.correct_answer)
        WHEN 'number' THEN jsonb_build_array(v_solution.correct_answer)
        WHEN 'array' THEN v_solution.correct_answer
        ELSE NULL
    END;
    IF v_expected IS NULL OR jsonb_array_length(v_expected) <> cardinality(v_task.answer_points)
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_expected) AS a WHERE jsonb_typeof(a) <> 'number') THEN
        RAISE EXCEPTION 'Invalid task solution';
    END IF;
    IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' THEN
        RAISE EXCEPTION 'Answers must be an array';
    END IF;
    IF jsonb_array_length(p_answers) <> cardinality(v_task.answer_points)
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_answers) AS a WHERE jsonb_typeof(a) <> 'number') THEN
        RAISE EXCEPTION 'Invalid answers';
    END IF;

    INSERT INTO public.task_progress (user_id, task_id)
    VALUES (p_user_id, p_task_id)
    ON CONFLICT (user_id, task_id) DO NOTHING;
    SELECT * INTO v_progress FROM public.task_progress
    WHERE user_id = p_user_id AND task_id = p_task_id FOR UPDATE;

    FOR i IN 1..cardinality(v_task.answer_points) LOOP
        v_current[i] := abs((p_answers ->> (i - 1))::numeric - (v_expected ->> (i - 1))::numeric)
            <= COALESCE(v_solution.tolerance, 0);
        v_achieved[i] := COALESCE(v_progress.correct_parts[i], v_progress.is_completed) OR v_current[i];
        IF v_current[i] THEN v_attempt_points := v_attempt_points + v_task.answer_points[i]; END IF;
        IF v_achieved[i] THEN v_total_points := v_total_points + v_task.answer_points[i]; END IF;
    END LOOP;
    v_all_current := NOT (false = ANY(v_current));
    v_all_achieved := NOT (false = ANY(v_achieved));

    INSERT INTO public.task_attempts (user_id, task_id, submitted_answer, is_correct, points_awarded)
    VALUES (p_user_id, p_task_id, p_answers, v_all_current, v_attempt_points);

    UPDATE public.task_progress SET
        attempts_count = attempts_count + 1,
        correct_parts = v_achieved,
        is_completed = is_completed OR v_all_achieved,
        best_points = greatest(best_points, v_total_points),
        completed_at = CASE WHEN completed_at IS NULL AND v_all_achieved THEN now() ELSE completed_at END,
        updated_at = now()
    WHERE id = v_progress.id
    RETURNING * INTO v_progress;

    RETURN jsonb_build_object(
        'correct', to_jsonb(v_current),
        'correct_parts', to_jsonb(v_achieved),
        'attempts_count', v_progress.attempts_count,
        'is_completed', v_progress.is_completed,
        'best_points', v_progress.best_points,
        'completed_at', v_progress.completed_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_advent_answers(uuid, uuid, jsonb)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_advent_answers(uuid, uuid, jsonb)
    TO service_role;
