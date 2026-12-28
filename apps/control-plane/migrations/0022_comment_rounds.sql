-- IN-140 (PO decision, 2026-12-28): rounds in which passing reviews' open comments went back to the developer
-- (T9C). Counted apart from review_cycles, so comment rounds never escalate a task.
ALTER TABLE tasks ADD COLUMN comment_rounds int NOT NULL DEFAULT 0 CHECK (comment_rounds >= 0);
