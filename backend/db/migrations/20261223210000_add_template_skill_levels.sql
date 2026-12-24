-- The levels and head count a shift can ask of a skill, on templates too, so a
-- shift created from a template carries them. Meaning: see shift_skills.

-- migrate:up

ALTER TABLE shift_template_skills
    ADD COLUMN min_proficiency TINYINT NULL
        COMMENT 'Minimum user_skills.proficiency_level required of every assignee',
    ADD COLUMN min_qualified_level TINYINT NULL
        COMMENT 'Proficiency that counts as qualified for min_qualified_staff',
    ADD COLUMN min_qualified_staff TINYINT NULL
        COMMENT 'How many assignees must reach min_qualified_level';

-- migrate:down

ALTER TABLE shift_template_skills
    DROP COLUMN min_qualified_staff,
    DROP COLUMN min_qualified_level,
    DROP COLUMN min_proficiency;
