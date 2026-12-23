-- 0042: customers get a single display name (first and last name merged).
ALTER TABLE customers ADD COLUMN display_name text;
ALTER TABLE customers DROP COLUMN first_name;
ALTER TABLE customers DROP COLUMN last_name;
UPDATE customers SET display_name = trim(coalesce(first_name, '') || ' ' || coalesce(last_name, ''));
ALTER TABLE customers ALTER COLUMN display_name SET NOT NULL;
