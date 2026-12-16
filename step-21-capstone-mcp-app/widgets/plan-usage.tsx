/**
 * Plan and usage widget, linked to `get_my_plan`.
 *
 * It draws the one thing a person wants to know when something is refused:
 * which plan the company is on, and how much of each allowance is left. It
 * never offers a checkout - a widget is untrusted UI and payment belongs on
 * Stripe's page - so the most it says about upgrading is that the chat has a
 * link.
 */
import { createRoot } from "react-dom/client";
import { errorText, readData, startWidget, useToolResult } from "./shared";
import { installStyles } from "./styles";
import { Section, StatusPill } from "./parts";

installStyles();

startWidget("StockroomPlanUsage");

interface UsageLine {
  metric: string;
  label: string;
  used: number;
  limit: number;
  remaining: number;
  percent: number;
}

interface PlanData {
  plan: {
    id: string;
    name: string;
    priceUsd: number;
    status: string;
    periodEnd: string | null;
  };
  period: string;
  periodLabel: string;
  resetsOn: string;
  usage: UsageLine[];
  upgrade: { plan: string; url: string } | null;
  billingConfigured: boolean;
  note: string;
}

function number(value: number): string {
  return value.toLocaleString();
}

function PlanUsage(): React.ReactElement {
  const result = useToolResult();

  if (result?.isError) {
    return (
      <Section title="Your plan">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  const data = readData<PlanData>(result);

  if (!data) {
    return (
      <Section title="Your plan">
        <p className="sm-note">Reading this company's plan…</p>
      </Section>
    );
  }

  const price =
    data.plan.priceUsd === 0 ? "No charge" : `$${data.plan.priceUsd} a month`;

  return (
    <Section
      title={`${data.plan.name} plan`}
      subtitle={`${price} · ${data.periodLabel} · resets ${data.resetsOn}`}
      note={data.note}
    >
      <p className="sm-row">
        <StatusPill>{data.plan.status}</StatusPill>
        {data.plan.periodEnd ? (
          <span className="sm-note">Paid through {data.plan.periodEnd}</span>
        ) : null}
      </p>

      <ul className="sm-chart" aria-label="Usage this month">
        {data.usage.map((line) => (
          <li key={line.metric}>
            <span className="sm-chart-label">{line.label}</span>
            <span className="sm-chart-track">
              <span
                className="sm-chart-bar"
                style={{ width: `${line.percent}%` }}
              />
            </span>
            <span className="sm-chart-value">
              {number(line.used)} / {number(line.limit)}
            </span>
          </li>
        ))}
      </ul>

      {data.upgrade ? (
        <p className="sm-note">
          An upgrade to the next plan is available: ask the assistant for the
          link, and pay on Stripe's page outside this chat.
        </p>
      ) : null}
    </Section>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<PlanUsage />);
