-- Tali — 0018: household budgeting
--
-- All budgeting aggregates are household-shared (`visibility = 'shared'`) and
-- ride the existing local-first sync pipeline. Money is stored as whole toman
-- integers. Budget months are Jalali month keys (`YYYY-MM`).

CREATE TABLE IF NOT EXISTS budget_categories (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL DEFAULT 'budgetCategory',
  name         TEXT NOT NULL DEFAULT '',
  kind         TEXT NOT NULL DEFAULT 'expense',
  color        TEXT,
  archived_at  TEXT,
  owner_id     TEXT NOT NULL,
  household_id TEXT NOT NULL,
  visibility   TEXT NOT NULL DEFAULT 'shared',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 0,
  deleted_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_budget_categories_household
  ON budget_categories (household_id);
CREATE INDEX IF NOT EXISTS idx_budget_categories_updated_at
  ON budget_categories (updated_at);

CREATE TABLE IF NOT EXISTS budget_cards (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL DEFAULT 'budgetCard',
  name         TEXT NOT NULL DEFAULT '',
  color        TEXT,
  archived_at  TEXT,
  owner_id     TEXT NOT NULL,
  household_id TEXT NOT NULL,
  visibility   TEXT NOT NULL DEFAULT 'shared',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 0,
  deleted_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_budget_cards_household
  ON budget_cards (household_id);
CREATE INDEX IF NOT EXISTS idx_budget_cards_updated_at
  ON budget_cards (updated_at);

CREATE TABLE IF NOT EXISTS budget_groups (
  id             TEXT PRIMARY KEY,
  type           TEXT NOT NULL DEFAULT 'budgetGroup',
  name           TEXT NOT NULL DEFAULT '',
  color          TEXT,
  default_amount INTEGER NOT NULL DEFAULT 0,
  category_ids   TEXT NOT NULL DEFAULT '[]',
  archived_at    TEXT,
  owner_id       TEXT NOT NULL,
  household_id   TEXT NOT NULL,
  visibility     TEXT NOT NULL DEFAULT 'shared',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  version        INTEGER NOT NULL DEFAULT 0,
  deleted_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_budget_groups_household
  ON budget_groups (household_id);
CREATE INDEX IF NOT EXISTS idx_budget_groups_updated_at
  ON budget_groups (updated_at);

CREATE TABLE IF NOT EXISTS budget_group_months (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL DEFAULT 'budgetGroupMonth',
  group_id     TEXT NOT NULL,
  month_key    TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT '',
  color        TEXT,
  allocation   INTEGER NOT NULL DEFAULT 0,
  category_ids TEXT NOT NULL DEFAULT '[]',
  owner_id     TEXT NOT NULL,
  household_id TEXT NOT NULL,
  visibility   TEXT NOT NULL DEFAULT 'shared',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 0,
  deleted_at   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_group_months_group_month
  ON budget_group_months (household_id, month_key, group_id);
CREATE INDEX IF NOT EXISTS idx_budget_group_months_household_month
  ON budget_group_months (household_id, month_key);
CREATE INDEX IF NOT EXISTS idx_budget_group_months_updated_at
  ON budget_group_months (updated_at);

CREATE TABLE IF NOT EXISTS budget_months (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL DEFAULT 'budgetMonth',
  month_key    TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'open',
  closed_at    TEXT,
  color        TEXT,
  owner_id     TEXT NOT NULL,
  household_id TEXT NOT NULL,
  visibility   TEXT NOT NULL DEFAULT 'shared',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 0,
  deleted_at   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_months_household_month
  ON budget_months (household_id, month_key);
CREATE INDEX IF NOT EXISTS idx_budget_months_updated_at
  ON budget_months (updated_at);

CREATE TABLE IF NOT EXISTS budget_transactions (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL DEFAULT 'budgetTransaction',
  amount       INTEGER NOT NULL DEFAULT 0,
  category_id  TEXT NOT NULL DEFAULT '',
  card_id      TEXT,
  date         TEXT NOT NULL DEFAULT '1970-01-01',
  note         TEXT,
  color        TEXT,
  owner_id     TEXT NOT NULL,
  household_id TEXT NOT NULL,
  visibility   TEXT NOT NULL DEFAULT 'shared',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 0,
  deleted_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_budget_transactions_household_date
  ON budget_transactions (household_id, date);
CREATE INDEX IF NOT EXISTS idx_budget_transactions_category
  ON budget_transactions (category_id);
CREATE INDEX IF NOT EXISTS idx_budget_transactions_updated_at
  ON budget_transactions (updated_at);

CREATE TABLE IF NOT EXISTS savings_pots (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL DEFAULT 'savingsPot',
  name         TEXT NOT NULL DEFAULT '',
  color        TEXT,
  archived_at  TEXT,
  owner_id     TEXT NOT NULL,
  household_id TEXT NOT NULL,
  visibility   TEXT NOT NULL DEFAULT 'shared',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 0,
  deleted_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_savings_pots_household
  ON savings_pots (household_id);
CREATE INDEX IF NOT EXISTS idx_savings_pots_updated_at
  ON savings_pots (updated_at);

CREATE TABLE IF NOT EXISTS savings_entries (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL DEFAULT 'savingsEntry',
  pot_id           TEXT NOT NULL DEFAULT '',
  amount           INTEGER NOT NULL DEFAULT 0,
  kind             TEXT NOT NULL DEFAULT 'deposit',
  date             TEXT NOT NULL DEFAULT '1970-01-01',
  note             TEXT,
  source_month_key TEXT,
  source_group_id  TEXT,
  color            TEXT,
  owner_id         TEXT NOT NULL,
  household_id     TEXT NOT NULL,
  visibility       TEXT NOT NULL DEFAULT 'shared',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  version          INTEGER NOT NULL DEFAULT 0,
  deleted_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_savings_entries_household_date
  ON savings_entries (household_id, date);
CREATE INDEX IF NOT EXISTS idx_savings_entries_pot
  ON savings_entries (pot_id);
-- At most one live leftover move per group per month. Reopening tombstones
-- the move, so a later move after reopening is allowed.
CREATE UNIQUE INDEX IF NOT EXISTS idx_savings_entries_source
  ON savings_entries (household_id, source_month_key, source_group_id)
  WHERE deleted_at IS NULL AND source_group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_savings_entries_updated_at
  ON savings_entries (updated_at);

-- A pot's live balance can never become negative, even through an offline
-- delete or two devices withdrawing concurrently.
CREATE TRIGGER IF NOT EXISTS trg_savings_entries_balance_insert
BEFORE INSERT ON savings_entries
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'savings_pot_negative')
  WHERE (
    SELECT COALESCE(
      SUM(CASE WHEN kind = 'deposit' THEN amount ELSE -amount END),
      0
    )
    FROM savings_entries
    WHERE household_id = NEW.household_id
      AND pot_id = NEW.pot_id
      AND deleted_at IS NULL
  ) + (CASE WHEN NEW.kind = 'deposit' THEN NEW.amount ELSE -NEW.amount END) < 0;
END;

CREATE TRIGGER IF NOT EXISTS trg_savings_entries_balance_update
BEFORE UPDATE ON savings_entries
BEGIN
  SELECT RAISE(ABORT, 'savings_pot_negative')
  WHERE (
    -- Old pot's balance after this update.
    (
      SELECT COALESCE(
        SUM(CASE WHEN kind = 'deposit' THEN amount ELSE -amount END),
        0
      )
      FROM savings_entries
      WHERE household_id = OLD.household_id
        AND pot_id = OLD.pot_id
        AND deleted_at IS NULL
        AND id <> OLD.id
    ) + (
      CASE
        WHEN NEW.deleted_at IS NULL
          AND NEW.household_id = OLD.household_id
          AND NEW.pot_id = OLD.pot_id
        THEN CASE WHEN NEW.kind = 'deposit' THEN NEW.amount ELSE -NEW.amount END
        ELSE 0
      END
    )
  ) < 0
  OR (
    -- New pot's balance after this update.
    (
      SELECT COALESCE(
        SUM(CASE WHEN kind = 'deposit' THEN amount ELSE -amount END),
        0
      )
      FROM savings_entries
      WHERE household_id = NEW.household_id
        AND pot_id = NEW.pot_id
        AND deleted_at IS NULL
        AND id <> OLD.id
    ) + (
      CASE
        WHEN NEW.deleted_at IS NULL
        THEN CASE WHEN NEW.kind = 'deposit' THEN NEW.amount ELSE -NEW.amount END
        ELSE 0
      END
    )
  ) < 0;
END;
