// Manifiesto diario de retiro (LOG-05, ADR-325) en hojas A4. Sale por el mismo
// motor de PDF que los remitos (`downloadInvoicePdf`: una captura por hoja
// `data-invoice-page`), así el PDF es idéntico a la vista previa. Sin hooks.
import type { CSSProperties } from "react";
import { A4_H, A4_W, FONT_SANS, HAIR, INK, MUTED, NUM, PAPER, SOFT } from "@/components/invoices/parts";
import { formatCurrency } from "@/lib/utils/format";
import { manifestDateLabel, manifestPages, type Manifest } from "@/lib/shipping/manifest";

const cell: CSSProperties = { padding: "5px 6px", borderBottom: `1px solid ${HAIR}`, verticalAlign: "top" };
const head: CSSProperties = { ...cell, fontSize: 9, fontWeight: 800, letterSpacing: 0.8, textTransform: "uppercase", color: MUTED, textAlign: "left", background: SOFT };
const right: CSSProperties = { ...NUM, textAlign: "right" };

const kg = (n: number) => `${n.toLocaleString("es-AR", { maximumFractionDigits: 2 })} kg`;

export function ManifestDocument({
  manifest: m,
  business,
  providerName,
  storeName,
  generatedAt,
}: {
  manifest: Manifest;
  business: string;
  providerName: string;
  storeName: string;
  /** Texto de la hora de emisión (se pasa armado para que el render sea puro). */
  generatedAt: string;
}) {
  const pages = manifestPages(m.rows.length);
  return (
    <div data-invoice-a4 data-manifest style={{ display: "flex", flexDirection: "column", gap: 16, alignItems: "center" }}>
      {pages.map(([from, to], p) => {
        const last = p === pages.length - 1;
        return (
          <div
            key={p}
            data-invoice-page
            style={{
              width: A4_W,
              minHeight: A4_H,
              boxSizing: "border-box",
              background: PAPER,
              color: INK,
              fontFamily: FONT_SANS,
              fontSize: 10.5,
              lineHeight: 1.35,
              padding: "40px 44px",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <header style={{ display: "flex", justifyContent: "space-between", gap: 16, borderBottom: `2px solid ${INK}`, paddingBottom: 10 }}>
              <div>
                <div style={{ fontSize: 18, fontWeight: 800 }}>Manifiesto de retiro</div>
                <div style={{ fontWeight: 600 }}>{business}</div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div>
                  Logística: <b>{providerName}</b>
                </div>
                <div>
                  Sucursal: <b>{storeName}</b>
                </div>
                <div>
                  Fecha: <b>{manifestDateLabel(m.filter.date)}</b>
                </div>
              </div>
            </header>

            {m.rows.length === 0 ? (
              <p style={{ marginTop: 24, color: MUTED }}>No hay envíos para retirar en este día.</p>
            ) : (
              <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 14 }}>
                <thead>
                  <tr>
                    <th style={head}>#</th>
                    <th style={head}>Seguimiento</th>
                    <th style={head}>Destinatario</th>
                    <th style={head}>Destino</th>
                    <th style={{ ...head, textAlign: "right" }}>Bultos</th>
                    <th style={{ ...head, textAlign: "right" }}>Peso</th>
                    <th style={{ ...head, textAlign: "right" }}>Valor decl.</th>
                  </tr>
                </thead>
                <tbody>
                  {m.rows.slice(from, to).map((r) => (
                    <tr key={r.id}>
                      <td style={cell}>{r.n}</td>
                      <td style={{ ...cell, fontWeight: 600 }}>
                        {r.tracking}
                        {r.orderRef ? <div style={{ fontWeight: 400, color: MUTED }}>Pedido {r.orderRef}</div> : null}
                      </td>
                      <td style={cell}>{r.recipient}</td>
                      <td style={cell}>
                        {r.destination}
                        <div style={{ color: MUTED }}>{r.service}</div>
                      </td>
                      <td style={{ ...cell, ...right }}>{r.packages}</td>
                      <td style={{ ...cell, ...right }}>{kg(r.weightKg)}</td>
                      <td style={{ ...cell, ...right }}>{formatCurrency(r.declared)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {last && (
              <>
                <section style={{ marginTop: 16, display: "flex", gap: 24, fontWeight: 700 }}>
                  <span>Envíos: {m.totals.shipments}</span>
                  <span>Bultos: {m.totals.packages}</span>
                  <span>Peso total: {kg(m.totals.weightKg)}</span>
                  <span>Valor declarado: {formatCurrency(m.totals.declared)}</span>
                </section>
                <section style={{ marginTop: "auto", paddingTop: 48, display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 24 }}>
                  {["Firma de quien retira", "Aclaración y DNI", "Hora de retiro"].map((t) => (
                    <div key={t} style={{ borderTop: `1px solid ${INK}`, paddingTop: 4, fontSize: 9.5, color: MUTED }}>
                      {t}
                    </div>
                  ))}
                </section>
              </>
            )}
            <footer style={{ marginTop: last ? 18 : "auto", fontSize: 8.5, color: MUTED, display: "flex", justifyContent: "space-between" }}>
              <span>Emitido {generatedAt}</span>
              {pages.length > 1 && (
                <span>
                  Hoja {p + 1} de {pages.length}
                </span>
              )}
            </footer>
          </div>
        );
      })}
    </div>
  );
}
