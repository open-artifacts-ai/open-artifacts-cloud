-- Workspace owner Screen 2 onboarding profile synced from hosted installs (cloud #1192, oa #6109).
CREATE TABLE IF NOT EXISTS install_onboarding_profile (
  install_id               TEXT PRIMARY KEY,
  use_case                 TEXT,
  primary_role             TEXT,
  company_size             TEXT,
  use_case_updated_at      INTEGER,
  primary_role_updated_at  INTEGER,
  company_size_updated_at  INTEGER,
  updated_at               INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_install_onboarding_use_case
  ON install_onboarding_profile (use_case);
CREATE INDEX IF NOT EXISTS idx_install_onboarding_role
  ON install_onboarding_profile (primary_role);
CREATE INDEX IF NOT EXISTS idx_install_onboarding_size
  ON install_onboarding_profile (company_size);
