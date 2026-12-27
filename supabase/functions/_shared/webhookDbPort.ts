// =============================================================================
// _shared/webhookDbPort.ts (OPS-24)
//
// Puerto mínimo de la base para los handlers de webhooks extraídos de
// Deno.serve (getnet, payway, nave, mobbex): el subconjunto del query builder
// de supabase-js que usan. En la Edge es el cliente service_role de
// createClient; en los tests de Vitest, una base en memoria. Sin imports de
// URL ni Deno.* (lo importa Vitest). Mismo criterio que los puertos de
// _shared/mpWebhookHandlers.ts (OPS-23) y _shared/modoWebhookHandler.ts.
// =============================================================================

export type WebhookDbResult = { data: unknown; error?: unknown };

/** Lo mínimo del query builder de supabase-js que usan los webhooks. */
export interface WebhookDbQuery extends PromiseLike<WebhookDbResult> {
  select(columns: string): WebhookDbQuery;
  update(values: Record<string, unknown>): WebhookDbQuery;
  insert(values: Record<string, unknown>): WebhookDbQuery;
  eq(column: string, value: unknown): WebhookDbQuery;
  neq(column: string, value: unknown): WebhookDbQuery;
  in(column: string, values: readonly unknown[]): WebhookDbQuery;
  gte(column: string, value: unknown): WebhookDbQuery;
  limit(count: number): WebhookDbQuery;
  maybeSingle(): PromiseLike<WebhookDbResult>;
}

/** Cliente service_role (en la Edge, el de createClient). */
export interface WebhookDbPort {
  from(table: string): WebhookDbQuery;
}

/** console.error en la Edge: mismos argumentos que antes de la extracción. */
export type WebhookErrorLog = { error(...args: unknown[]): void };

/** intentSecretScope (_shared/paymentSecrets.ts). */
export type WebhookSecretScopeFn = (db: WebhookDbPort, intentId: string) => Promise<string | null>;

/** Página de retorno del navegador (misma en los webhooks con GET). */
export const returnPage = (body: string) =>
  new Response(
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>NinjaPos</title><style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100dvh;margin:0;background:#f6f5fc;color:#15111f}main{text-align:center;padding:2rem}h1{font-size:1.4rem}</style></head><body><main>${body}</main></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
