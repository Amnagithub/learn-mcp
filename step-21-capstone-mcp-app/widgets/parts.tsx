/**
 * The widget library: the small set of approved parts every screen is composed
 * from.
 *
 * The idea from book lesson 20.10 is that the model should choose the screen,
 * but not invent it. So each screen is a combination of these parts - a KPI
 * row, a bar chart, a data table, a form, a progress list and a report block -
 * and every part takes the same few props: a title, a subtitle, the data and a
 * note. Colours come from the host's CSS variables (see styles.ts), so a part
 * looks native in Claude and in ChatGPT without a client-specific branch.
 *
 * A part never fetches anything. It renders the tool result the host forwards
 * and sends actions back through the host, so the server still checks the
 * signed-in user on every call.
 */
import type { ReactElement, ReactNode } from "react";
import { errorText, type ToolResult } from "./shared";

/** A number as money, or the original text when it is not a number. */
export function money(value: string | number | null | undefined): string {
  const number = Number(value);
  if (value === null || value === undefined || !Number.isFinite(number)) {
    return String(value ?? "");
  }
  return number.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** The card every screen sits in. */
export function Section({
  title,
  subtitle,
  note,
  children,
}: {
  title: string;
  subtitle?: string;
  note?: string;
  children?: ReactNode;
}): ReactElement {
  return (
    <div className="sm-card">
      <h2 className="sm-title">{title}</h2>
      {subtitle ? <p className="sm-subtitle">{subtitle}</p> : null}
      {children}
      {note ? <p className="sm-note">{note}</p> : null}
    </div>
  );
}

/** The one error look, so a failed part reads the same everywhere. */
export function ErrorBox({ result }: { result: ToolResult }): ReactElement {
  return (
    <div className="sm-error" role="alert">
      {errorText(result)}
    </div>
  );
}

/** A short status word in a pill: queued, published, placed. */
export function StatusPill({ children }: { children: ReactNode }): ReactElement {
  return <span className="sm-status">{children}</span>;
}

export interface Kpi {
  label: string;
  value: string;
  hint?: string;
}

/**
 * A row of KPI cards: the "how are we doing" part. Each card is one number and
 * one label, because a card with three numbers is a table wearing a costume.
 */
export function KpiRow({
  items,
  title,
  subtitle,
  note,
}: {
  items: Kpi[];
  title?: string;
  subtitle?: string;
  note?: string;
}): ReactElement {
  return (
    <Section title={title ?? "At a glance"} subtitle={subtitle} note={note}>
      <ul className="sm-kpis" aria-label={title ?? "Key numbers"}>
        {items.map((item) => (
          <li className="sm-kpi" key={item.label}>
            <span className="sm-kpi-label">{item.label}</span>
            <span className="sm-kpi-value">{item.value}</span>
            {item.hint ? <span className="sm-kpi-hint">{item.hint}</span> : null}
          </li>
        ))}
      </ul>
    </Section>
  );
}

export interface ChartRow {
  label: string;
  value: number;
  secondary?: string;
}

/**
 * A horizontal bar chart. Every bar also carries its label and value as text,
 * so the chart works without colour and with a screen reader.
 */
export function BarChart({
  rows,
  title,
  subtitle,
  note,
  empty = "No rows for this request.",
}: {
  rows: ChartRow[];
  title: string;
  subtitle?: string;
  note?: string;
  empty?: string;
}): ReactElement {
  if (rows.length === 0) {
    return (
      <Section title={title} subtitle={subtitle} note={note}>
        <p className="sm-empty">{empty}</p>
      </Section>
    );
  }

  const max = Math.max(...rows.map((row) => Math.abs(row.value)), 1);

  return (
    <Section title={title} subtitle={subtitle} note={note}>
      <ul className="sm-chart" aria-label={title}>
        {rows.map((row, index) => (
          <li key={`${row.label}-${index}`}>
            <span className="sm-chart-label" title={row.label}>
              {row.label}
            </span>
            <span className="sm-chart-track" aria-hidden="true">
              <span
                className="sm-chart-bar"
                style={{
                  display: "block",
                  width: `${Math.max((Math.abs(row.value) / max) * 100, 2)}%`,
                }}
              />
            </span>
            <span className="sm-chart-value">
              {money(row.value)}
              {row.secondary ? ` · ${row.secondary}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

export interface TableColumn {
  key: string;
  header: string;
  /** Right-align the column, as numbers are. */
  numeric?: boolean;
}

export type TableRow = Record<string, string | number | boolean | null>;

/**
 * A data table. Cells are rendered as text: a product name from the database is
 * data, never markup, so a name that looks like HTML shows as characters.
 */
export function DataTable({
  columns,
  rows,
  title,
  subtitle,
  note,
  empty = "Nothing to show for this request.",
  footer,
}: {
  columns: TableColumn[];
  rows: TableRow[];
  title: string;
  subtitle?: string;
  note?: string;
  empty?: string;
  /** Controls that belong to this table, such as a "Next page" button. */
  footer?: ReactNode;
}): ReactElement {
  if (rows.length === 0) {
    return (
      <Section title={title} subtitle={subtitle} note={note}>
        <p className="sm-empty">{empty}</p>
        {footer}
      </Section>
    );
  }

  return (
    <Section title={title} subtitle={subtitle} note={note}>
      <div className="sm-table-wrap">
        <table className="sm-table">
          <thead>
            <tr>
              {columns.map((column) => (
                <th
                  key={column.key}
                  scope="col"
                  className={column.numeric ? "sm-num" : undefined}
                >
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                {columns.map((column) => {
                  const value = row[column.key];
                  return (
                    <td
                      key={column.key}
                      className={column.numeric ? "sm-num" : undefined}
                    >
                      {value === null || value === undefined ? "—" : String(value)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {footer}
    </Section>
  );
}

/**
 * A five-stage progress list, used by the report part. `reached` is the index
 * of the stage the run is on; everything before it is done.
 */
export function ProgressStages({
  stages,
  reached,
}: {
  stages: string[];
  reached: number;
}): ReactElement {
  return (
    <ol className="sm-chart" aria-label="Progress">
      {stages.map((stage, index) => (
        <li key={stage}>
          <span className="sm-chart-label">{stage}</span>
          <span className="sm-chart-track" aria-hidden="true">
            <span
              className="sm-chart-bar"
              style={{
                display: "block",
                width: index <= reached ? "100%" : "0%",
              }}
            />
          </span>
          <span className="sm-chart-value">
            {index < reached ? "done" : index === reached ? "now" : ""}
          </span>
        </li>
      ))}
    </ol>
  );
}

