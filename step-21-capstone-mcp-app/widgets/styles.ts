/**
 * The page styles, shared by every widget.
 *
 * Colours come from the host's CSS variables with a plain fallback, so the
 * widget follows dark mode and the host's palette instead of shipping a white
 * box. Nothing here depends on a client-specific API.
 */
export const WIDGET_CSS = `
:root {
  color-scheme: light dark;
  --sm-bg: var(--color-background-primary, #ffffff);
  --sm-surface: var(--color-background-secondary, #f6f6f7);
  --sm-text: var(--color-text-primary, #1b1b1f);
  --sm-muted: var(--color-text-secondary, #5b5b66);
  --sm-border: var(--color-border-primary, #d9d9de);
  --sm-accent: var(--color-text-info, #2f6fdf);
  --sm-danger: var(--color-text-danger, #b3261e);
  --sm-success: var(--color-text-success, #1f7a3a);
  --sm-radius: var(--border-radius-md, 10px);
  --sm-font: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--sm-text);
  font-family: var(--sm-font);
  font-size: 14px;
}

#root { padding: 4px; }

.sm-card {
  background: var(--sm-bg);
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius);
  padding: 12px;
}

.sm-title {
  margin: 0 0 2px;
  font-size: 15px;
  font-weight: 600;
}

.sm-subtitle {
  margin: 0 0 10px;
  color: var(--sm-muted);
  font-size: 12px;
}

.sm-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius);
}

table.sm-table {
  border-collapse: collapse;
  width: 100%;
  font-variant-numeric: tabular-nums;
}

.sm-table caption {
  caption-side: top;
  text-align: left;
  padding: 8px 10px;
  color: var(--sm-muted);
  font-size: 12px;
}

.sm-table th, .sm-table td {
  text-align: left;
  padding: 7px 10px;
  border-bottom: 1px solid var(--sm-border);
  white-space: nowrap;
}

.sm-table th {
  background: var(--sm-surface);
  font-size: 12px;
  font-weight: 600;
}

.sm-table tbody tr:last-child td { border-bottom: none; }

.sm-num { text-align: right; }

.sm-status {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--sm-border);
  background: var(--sm-surface);
  font-size: 12px;
}

.sm-note {
  margin: 10px 0 0;
  color: var(--sm-muted);
  font-size: 12px;
}

.sm-error {
  color: var(--sm-danger);
  background: var(--sm-surface);
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius);
  padding: 10px;
}

/* KPI cards: one number per card, laid out in a responsive row. */
.sm-kpis {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
}

.sm-kpi {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px;
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius);
  background: var(--sm-surface);
}

.sm-kpi-label { font-size: 12px; color: var(--sm-muted); }

.sm-kpi-value {
  font-size: 20px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.sm-kpi-hint { font-size: 11px; color: var(--sm-muted); }

/* A screen composed of several parts: space between the cards. */
.sm-stack > * + * { margin-top: 10px; }

.sm-chart { list-style: none; margin: 0; padding: 0; }.sm-chart li {
  display: grid;
  grid-template-columns: minmax(90px, 1.1fr) 3fr minmax(90px, auto);
  align-items: center;
  gap: 8px;
  padding: 5px 0;
}

.sm-chart-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sm-chart-track {
  background: var(--sm-surface);
  border-radius: 999px;
  height: 14px;
  overflow: hidden;
}

.sm-chart-bar {
  height: 100%;
  background: var(--sm-accent);
  border-radius: 999px;
}

.sm-chart-value {
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--sm-muted);
  font-size: 12px;
}

fieldset.sm-fieldset {
  border: 1px solid var(--sm-border);
  border-radius: var(--sm-radius);
  padding: 10px;
  margin: 0 0 10px;
}

.sm-field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px; }

.sm-field > span { font-size: 12px; color: var(--sm-muted); }

.sm-input, .sm-select {
  width: 100%;
  padding: 7px 8px;
  border: 1px solid var(--sm-border);
  border-radius: 8px;
  background: var(--sm-bg);
  color: var(--sm-text);
  font: inherit;
}

.sm-line {
  display: grid;
  grid-template-columns: 2fr 80px auto;
  gap: 6px;
  align-items: end;
  margin-bottom: 6px;
}

.sm-button {
  padding: 7px 12px;
  border: 1px solid var(--sm-border);
  border-radius: 8px;
  background: var(--sm-surface);
  color: var(--sm-text);
  font: inherit;
  cursor: pointer;
}

.sm-button-primary {
  background: var(--sm-accent);
  border-color: var(--sm-accent);
  color: #ffffff;
}

.sm-button-danger { color: var(--sm-danger); }

.sm-button:disabled { opacity: 0.55; cursor: default; }

.sm-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }

.sm-success { color: var(--sm-success); font-weight: 600; }

.sm-actions { margin-top: 10px; }

.sm-empty { color: var(--sm-muted); font-style: italic; }

.sm-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
`;

/** Injects the shared stylesheet once, before the widget renders. */
export function installStyles(): void {
  if (document.getElementById("stockroom-widget-styles")) return;
  const style = document.createElement("style");
  style.id = "stockroom-widget-styles";
  style.textContent = WIDGET_CSS;
  document.head.append(style);
}
