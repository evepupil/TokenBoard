-- The daily report stores its own snapshot of the day's totals, and the unpriced
-- marker cannot be recovered by recomputing later (the report is a point-in-time
-- figure). Persist it so the report page and its history can keep saying why the
-- cost is a lower bound; reports generated before this column read as 0.
ALTER TABLE daily_report_history
  ADD COLUMN unpriced INTEGER NOT NULL DEFAULT 0;
