/**
 * The small runtime every widget shares.
 *
 * A widget is a React page that the host renders in a sandboxed iframe. The
 * page never fetches data itself: the host forwards the tool result that opened
 * it, and any action the user takes goes back through the host with
 * `callServerTool`, so the server checks the signed-in user on every call.
 *
 * Only the standard `@modelcontextprotocol/ext-apps` APIs are used here, so the
 * same bundle works in Claude and ChatGPT.
 */
import { useSyncExternalStore } from "react";
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
  type McpUiToolResultNotification,
} from "@modelcontextprotocol/ext-apps";

/** What the host sends when the tool that opened this widget finishes. */
export type ToolResult = McpUiToolResultNotification["params"];

/**
 * A tiny store, because the tool result can arrive before or after React's
 * first render. Keeping the latest result outside React and subscribing to it
 * means neither order loses an update.
 */
let latest: ToolResult | null = null;
const listeners = new Set<() => void>();

const resultStore = {
  set(result: ToolResult): void {
    latest = result;
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  get(): ToolResult | null {
    return latest;
  },
};

/** The tool result that opened this widget, or null until it arrives. */
export function useToolResult(): ToolResult | null {
  return useSyncExternalStore(
    resultStore.subscribe,
    resultStore.get,
    resultStore.get,
  );
}

/**
 * Reads the tool's `structuredContent`, and falls back to the text content for
 * a host that forwards only that. The data is the same either way.
 */
export function readData<T>(result: ToolResult | null): T | null {
  if (!result) return null;

  const structured = (result as { structuredContent?: unknown })
    .structuredContent;
  if (structured && typeof structured === "object") {
    return structured as T;
  }

  const text = result.content?.find((block) => block.type === "text");
  if (!text || text.type !== "text") return null;

  try {
    return JSON.parse(text.text) as T;
  } catch {
    return null;
  }
}

/** The text to show when a tool reported an error. */
export function errorText(result: ToolResult): string {
  const text = result.content?.find((block) => block.type === "text");
  return text?.type === "text" ? text.text : "The tool reported an error.";
}

/** Copies the host's theme and CSS variables onto the page. */
export function applyHostContext(context: McpUiHostContext | undefined): void {
  if (!context) return;
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) {
    applyHostStyleVariables(context.styles.variables);
  }
}

export interface WidgetHandle {
  app: App;
  /** Resolves once the handshake with the host is complete. */
  connected: Promise<void>;
}

/**
 * Creates the App, wires the tool result into the store, and starts the
 * handshake. Handlers are set before `connect()` so the first result is not
 * missed.
 */
export function startWidget(name: string): WidgetHandle {
  const app = new App({ name, version: "1.0.0" }, {}, { autoResize: true });

  app.ontoolresult = (params) => resultStore.set(params);
  app.onhostcontextchanged = (context) => applyHostContext(context);

  const connected = app.connect().then(() => {
    applyHostContext(app.getHostContext());
  });

  return { app, connected };
}
