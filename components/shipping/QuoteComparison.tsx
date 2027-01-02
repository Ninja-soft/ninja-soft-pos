"use client";

import { Badge } from "@/components/ui/Badge";
import { cn } from "@/lib/utils/cn";
import { formatCurrency } from "@/lib/utils/format";
import type { QuoteChoice } from "@/lib/shipping/form";

// Comparación multi-carrier (ADR-103 · LOG-03): las tarifas de todas las
// logísticas conectadas juntas (Andreani, Correo, y cada correo que cotiza un
// agregador como Envíopack), de la más barata a la más cara. La Edge ya las
// manda ordenadas; acá se vuelve a ordenar (estable) por si llegan mezcladas.

export function sortQuotes<T extends Pick<QuoteChoice, "cost">>(quotes: readonly T[]): T[] {
  return quotes
    .map((q, i) => ({ q, i }))
    .sort((a, b) => a.q.cost - b.q.cost || a.i - b.i)
    .map((x) => x.q);
}

const etaText = (e: { min: number; max: number }) =>
  e.min === e.max ? `${e.min} día${e.min === 1 ? "" : "s"} hábil${e.min === 1 ? "" : "es"}` : `${e.min} a ${e.max} días hábiles`;

export const quoteKey = (q: Pick<QuoteChoice, "provider_key" | "service_code">) => `${q.provider_key}-${q.service_code}`;

export function QuoteComparison({
  quotes,
  choice,
  onPick,
  providerName,
}: {
  quotes: readonly QuoteChoice[];
  choice: QuoteChoice | null;
  onPick: (q: QuoteChoice) => void;
  providerName: (key: string) => string;
}) {
  return (
    <ul className="space-y-2" aria-label="Tarifas">
      {sortQuotes(quotes).map((q) => {
        const on = choice !== null && quoteKey(choice) === quoteKey(q);
        return (
          <li key={quoteKey(q)} data-testid="quote-option">
            <button
              type="button"
              onClick={() => onPick(q)}
              aria-pressed={on}
              className={cn(
                "flex w-full items-center justify-between gap-3 rounded-lg px-4 py-3 text-left transition",
                on ? "bg-ninja-flame/10 ring-2 ring-ninja-flameSoft" : "bg-muted/50 hover:bg-muted",
              )}
            >
              <span className="min-w-0">
                <span className="block font-medium">
                  {providerName(q.provider_key)} · {q.service_name}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {q.service_type === "branch" ? "Retira en sucursal o punto" : "A domicilio"}
                  {q.eta_days ? ` · ${etaText(q.eta_days)}` : ""}
                </span>
              </span>
              <span className="flex items-center gap-2">
                {q.sandbox && <Badge tone="info">Prueba</Badge>}
                <span className="font-semibold tabular-nums">{formatCurrency(q.cost)}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
