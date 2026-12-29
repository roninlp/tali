-- A missing date means the row needs projection. The scheduler computes Jalali
-- recurrence in the domain and only advances dates against matching versions.
ALTER TABLE occasions ADD COLUMN advance_scan_on TEXT NOT NULL DEFAULT '';

CREATE INDEX occasions_advance_due ON occasions(advance_scan_on, id)
  WHERE deleted_at IS NULL AND advance_reminder_days IS NOT NULL;

CREATE TRIGGER occasions_invalidate_advance
AFTER UPDATE OF origin_date, yearly, advance_reminder_days, time_zone, deleted_at ON occasions
WHEN OLD.origin_date IS NOT NEW.origin_date OR OLD.yearly IS NOT NEW.yearly
  OR OLD.advance_reminder_days IS NOT NEW.advance_reminder_days
  OR OLD.time_zone IS NOT NEW.time_zone OR OLD.deleted_at IS NOT NEW.deleted_at
BEGIN
  UPDATE occasions SET advance_scan_on = '' WHERE id = NEW.id;
END;

CREATE INDEX reminders_occasion_firing ON reminders(household_id, link_id, fire_at)
  WHERE link_type = 'occasion';
