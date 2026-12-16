import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";

/**
 * Small named spans around the calls that cross a service boundary.
 *
 * Cloudflare Workers supports the OpenTelemetry API natively: when tracing is
 * on, the spans below appear in the trace next to the automatic ones (the
 * inbound request, Hyperdrive, Queues, Workflows). When it is off - in tests,
 * or a deployment without tracing - the API returns a no-op tracer, so the
 * same code runs with no cost and no branch.
 *
 * A span carries the name of the thing that happened and a few non-sensitive
 * attributes (never arguments, company or user IDs - those are in the audit
 * log, which has its own access rules).
 */
const tracer = trace.getTracer("stockroom-sales", "1.0.0");

export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number>,
  work: () => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span: Span) => {
    try {
      const result = await work();
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}
