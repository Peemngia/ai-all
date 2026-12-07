-- v0.3.0: live AI status + free/paid info, per-model rules, payment destinations, richer donations.
ALTER TABLE ai_providers ADD COLUMN pricing TEXT NOT NULL DEFAULT 'paid';        -- free | freemium | paid | local
ALTER TABLE ai_providers ADD COLUMN free_note TEXT NOT NULL DEFAULT '';          -- admin text, e.g. "60 req/min on the free tier"
ALTER TABLE ai_providers ADD COLUMN site TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_providers ADD COLUMN status TEXT NOT NULL DEFAULT 'unknown';      -- automatic: up | degraded | down | unknown
ALTER TABLE ai_providers ADD COLUMN manual_status TEXT NOT NULL DEFAULT '';      -- admin override: '' | maintenance | down
ALTER TABLE ai_providers ADD COLUMN status_note TEXT NOT NULL DEFAULT '';        -- shown to users next to the status
ALTER TABLE ai_providers ADD COLUMN last_checked INTEGER;
ALTER TABLE ai_providers ADD COLUMN last_ms INTEGER;
ALTER TABLE ai_providers ADD COLUMN last_error TEXT;
ALTER TABLE ai_providers ADD COLUMN last_models INTEGER;
UPDATE ai_providers SET pricing='freemium' WHERE id IN ('gemini','mistral','groq','openrouter');
UPDATE ai_providers SET pricing='local' WHERE id='ollama';

CREATE TABLE provider_health(id INTEGER PRIMARY KEY, provider_id TEXT NOT NULL, ts INTEGER NOT NULL DEFAULT (unixepoch()), ok INTEGER NOT NULL, ms INTEGER, models INTEGER, err TEXT);
CREATE INDEX idx_phealth ON provider_health(provider_id, ts);

-- Admin rules per model: force free/paid label and/or hide the model from non-admins.
CREATE TABLE model_rules(provider_id TEXT NOT NULL, model TEXT NOT NULL, pricing TEXT NOT NULL DEFAULT '', hidden INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(provider_id, model));

-- Where donations / payments go. Several destinations can be enabled at once.
CREATE TABLE payment_methods(
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN('promptpay','bank','truemoney','paypal','crypto','link','custom')),
  label TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '', account_name TEXT NOT NULL DEFAULT '', bank_name TEXT NOT NULL DEFAULT '', network TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));

ALTER TABLE donations ADD COLUMN method_id INTEGER;
ALTER TABLE donations ADD COLUMN donor_name TEXT;
ALTER TABLE donations ADD COLUMN note TEXT;
ALTER TABLE donations ADD COLUMN source TEXT NOT NULL DEFAULT 'slip';          -- slip | manual

-- AI-linked catalogue rows take their status from the provider (one health system instead of two).
ALTER TABLE tools ADD COLUMN provider_id TEXT;
UPDATE tools SET provider_id='ollama' WHERE name='Ollama';
UPDATE tools SET provider_id='gemini' WHERE name='Google AI Studio';
UPDATE tools SET provider_id='groq' WHERE name='Groq';
UPDATE tools SET provider_id='openrouter' WHERE name='OpenRouter';
