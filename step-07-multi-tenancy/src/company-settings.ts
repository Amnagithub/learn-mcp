/**
 * The SQL and the rules behind a company's settings.
 *
 * Settings are per company, not per user, so they live in Neon with the same
 * row-level security as the sales rows and are cached in KV under a
 * company-scoped key. The SQL, the defaults and the validation live here so the
 * tool handlers stay short and the rules can be tested without a database.
 */

export interface CompanySettings {
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
}

/** What a company sees before it has saved anything. */
export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "PKR",
  fiscalYearStartMonth: 7,
  salesThreshold: 0,
};

export const GET_SETTINGS_SQL = `
  select
    currency,
    fiscal_year_start_month as fiscal_year_start_month,
    sales_threshold::float8 as sales_threshold,
    updated_at::text as updated_at
  from public.company_settings
  where org_id = $1
`;

/**
 * Save the whole settings row, not a patch.
 *
 * The tool reads the current values, applies the model's changes and writes
 * the result, so one statement covers a first save and every later update.
 * `on conflict` keeps the primary key the same company row.
 */
export const UPSERT_SETTINGS_SQL = `
  insert into public.company_settings
    (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
  values ($1, $2, $3, $4, now())
  on conflict (org_id) do update set
    currency = excluded.currency,
    fiscal_year_start_month = excluded.fiscal_year_start_month,
    sales_threshold = excluded.sales_threshold,
    updated_at = now()
`;

export interface SettingsRow {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: number;
  updated_at: string;
}

export function settingsFromRow(row: SettingsRow): CompanySettings {
  return {
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesThreshold: row.sales_threshold,
  };
}

const CURRENCY_SHAPE = /^[A-Z]{3}$/;

/**
 * What is wrong with a settings change, or an empty list.
 *
 * Every problem is named at once so the model can fix the whole input in one
 * turn. `undefined` means "leave this value as it is"; the tool merges the
 * change over the current settings before checking, so the rules here only ever
 * see a complete row.
 */
export function settingsProblems(settings: CompanySettings): string[] {
  const problems: string[] = [];

  if (!CURRENCY_SHAPE.test(settings.currency)) {
    problems.push(
      "The currency must be a three-letter ISO code, such as PKR, USD or EUR.",
    );
  }

  if (
    !Number.isInteger(settings.fiscalYearStartMonth) ||
    settings.fiscalYearStartMonth < 1 ||
    settings.fiscalYearStartMonth > 12
  ) {
    problems.push("The fiscal year start month must be a whole number from 1 to 12.");
  }

  if (
    !Number.isFinite(settings.salesThreshold) ||
    settings.salesThreshold < 0 ||
    settings.salesThreshold > 1_000_000_000
  ) {
    problems.push(
      "The sales threshold must be a number from 0 to 1,000,000,000.",
    );
  }

  return problems;
}

/** Merge a partial change over the current settings. */
export function mergeSettings(
  current: CompanySettings,
  change: Partial<CompanySettings>,
): CompanySettings {
  return {
    currency: change.currency ?? current.currency,
    fiscalYearStartMonth:
      change.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
    salesThreshold: change.salesThreshold ?? current.salesThreshold,
  };
}

/** One line for a client that only shows text. */
export function settingsText(settings: CompanySettings): string {
  return [
    `Currency: ${settings.currency}`,
    `Fiscal year starts in month: ${settings.fiscalYearStartMonth}`,
    `Sales threshold: ${settings.salesThreshold.toLocaleString("en-US")}`,
  ].join("\n");
}
