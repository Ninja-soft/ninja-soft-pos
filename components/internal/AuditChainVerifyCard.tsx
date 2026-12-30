"use client";

import { Anchor, ShieldCheck } from "lucide-react";
import { Card, CardContent } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Callout } from "@/components/ui/Callout";
import { useVerifyAuditChain } from "@/modules/internal/opsHooks";
import { describeAuditAction } from "@/lib/internal/auditTimeline";
import { formatDateAR, formatDateTimeAR } from "@/lib/audit/present";
import {
  anchorIssueLabel,
  chainIssueLabel,
  isPartialCheck,
  type AuditChainAnchor,
  type AuditChainResult,
  type ChainIssue,
} from "@/lib/internal/auditChain";

const MAX_ISSUES = 20;
const nf = new Intl.NumberFormat("es-AR");

function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : "";
  if (/forbidden/.test(msg)) return "Tu usuario no puede verificar la cadena desde acá.";
  if (/tenant_not_found/.test(msg)) return "No encontramos el negocio.";
  return msg || "Probá de nuevo en un rato.";
}

function IssueItem({ issue }: { issue: ChainIssue }) {
  const { title, hint } = chainIssueLabel(issue.kind);
  const row = issue.row;
  const seq = row?.seq ?? issue.seq;
  return (
    <li className="space-y-1 px-4 py-3" data-testid="chain-issue">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="danger">{title}</Badge>
        {seq !== null && <span className="font-mono text-xs text-muted-foreground">#{nf.format(seq)}</span>}
        {issue.kind === "gap" && issue.expected !== null && (
          <span className="text-xs text-muted-foreground">se esperaba #{nf.format(issue.expected)}</span>
        )}
      </div>
      {hint && <p className="text-xs leading-relaxed text-muted-foreground">{hint}</p>}
      {row ? (
        <dl className="grid gap-x-4 gap-y-0.5 text-xs sm:grid-cols-[auto_1fr]">
          <dt className="text-muted-foreground">Fila</dt>
          <dd className="break-all font-mono text-foreground">{row.id}</dd>
          {row.createdAt && (
            <>
              <dt className="text-muted-foreground">Fecha</dt>
              <dd className="tabular-nums text-foreground">{formatDateTimeAR(row.createdAt)}</dd>
            </>
          )}
          {row.action && (
            <>
              <dt className="text-muted-foreground">Acción</dt>
              <dd className="text-foreground">{describeAuditAction(row.entityType ?? "", row.action).label}</dd>
            </>
          )}
        </dl>
      ) : (
        issue.id && <p className="break-all font-mono text-xs text-foreground">{issue.id}</p>
      )}
    </li>
  );
}

function AnchorBlock({ anchor, headSeq }: { anchor: AuditChainAnchor | null; headSeq: number | null }) {
  if (!anchor) {
    return (
      <Callout tone="neutral" icon={Anchor} title="Todavía no hay anclas">
        El ancla diaria (03:00) copia la cabeza de cada cadena fuera de la base. Cuando corra la primera, se compara acá.
      </Callout>
    );
  }
  const status = !anchor.tenantOk
    ? { tone: "danger" as const, label: "No coincide" }
    : anchor.head
      ? { tone: "success" as const, label: "Coincide" }
      : { tone: "neutral" as const, label: "Sin cabeza anclada" };
  return (
    <div className="space-y-3 rounded-lg bg-muted/40 p-4" data-testid="anchor-block">
      <div className="flex flex-wrap items-center gap-2">
        <Anchor size={16} className="text-muted-foreground" aria-hidden />
        <span className="text-sm font-semibold text-foreground">
          Última ancla{anchor.anchorDate ? `: ${formatDateAR(anchor.anchorDate)}` : ""}
        </span>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_1fr]">
        <dt className="text-muted-foreground">Anclado</dt>
        <dd className="tabular-nums text-foreground">
          {anchor.head ? `#${nf.format(anchor.head.seq)}` : "El negocio no tenía filas selladas ese día"}
          {headSeq !== null && ` · hoy #${nf.format(headSeq)}`}
        </dd>
        <dt className="text-muted-foreground">Digest</dt>
        <dd className="break-all font-mono text-foreground">{anchor.digest}</dd>
        <dt className="text-muted-foreground">Copias</dt>
        <dd className="flex flex-wrap gap-1.5">
          <Badge tone={anchor.destinations.email ? "success" : anchor.destinations.email === false ? "danger" : "neutral"}>
            Email {anchor.destinations.email ? "enviado" : anchor.destinations.email === false ? "falló" : "sin dato"}
          </Badge>
          <Badge
            tone={anchor.destinations.storage ? "success" : anchor.destinations.storage === false ? "danger" : "neutral"}
          >
            Bucket {anchor.destinations.storage ? "guardado" : anchor.destinations.storage === false ? "falló" : "sin dato"}
          </Badge>
        </dd>
      </dl>
      <p className="text-xs leading-relaxed text-muted-foreground">
        Compará el digest con el del email de operaciones o el objeto del bucket: son la copia que la base no controla.
      </p>
      {anchor.issues.length > 0 && (
        <ul className="space-y-1 text-xs text-danger" data-testid="anchor-issues">
          {anchor.issues.map((i, n) => (
            <li key={`${i.kind}-${n}`}>
              {anchorIssueLabel(i.kind)}
              {i.seq !== null && ` (#${nf.format(i.seq)})`}
            </li>
          ))}
        </ul>
      )}
      {anchor.tenantOk && !anchor.ok && (
        <p className="text-xs text-warning">
          El ancla tiene {nf.format(anchor.issuesTotal)} problema{anchor.issuesTotal === 1 ? "" : "s"} en otros negocios.
        </p>
      )}
    </div>
  );
}

export function AuditChainResultView({
  result,
  onContinue,
  continuing,
}: {
  result: AuditChainResult;
  onContinue?: (fromSeq: number) => void;
  continuing?: boolean;
}) {
  const { chain } = result;
  const issues = chain.issues;
  const partial = isPartialCheck(result);
  return (
    <div className="space-y-4" data-testid="chain-result">
      {chain.ok ? (
        <Callout tone="success" title="Cadena íntegra">
          Se revisaron {nf.format(chain.checked)} filas selladas
          {chain.lastSeq !== null && ` (hasta #${nf.format(chain.lastSeq)})`}
          {chain.unsealed > 0 && ` y ${nf.format(chain.unsealed)} sin sellar`}.
        </Callout>
      ) : (
        <Callout tone="danger" title={`La cadena tiene ${nf.format(issues.length)} problema${issues.length === 1 ? "" : "s"}`}>
          Se revisaron {nf.format(chain.checked)} filas. Revisá cada fila marcada antes de tocar nada.
        </Callout>
      )}

      {partial && chain.lastSeq !== null && (
        <Callout
          tone="warning"
          title="Verificación parcial"
          actions={
            onContinue && (
              <Button size="sm" variant="secondary" loading={continuing} onClick={() => onContinue(chain.lastSeq! + 1)}>
                Seguir desde #{nf.format(chain.lastSeq + 1)}
              </Button>
            )
          }
        >
          Se revisaron las primeras {nf.format(chain.checked)} filas desde el punto pedido.
        </Callout>
      )}

      {issues.length > 0 && (
        <Card>
          <ul className="divide-y divide-border">
            {issues.slice(0, MAX_ISSUES).map((i, n) => (
              <IssueItem key={`${i.kind}-${i.seq ?? i.id ?? n}-${n}`} issue={i} />
            ))}
          </ul>
          {issues.length > MAX_ISSUES && (
            <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
              y {nf.format(issues.length - MAX_ISSUES)} más
            </p>
          )}
        </Card>
      )}

      <AnchorBlock anchor={result.anchor} headSeq={chain.headSeq} />

      {result.verifiedAt && (
        <p className="text-xs text-muted-foreground">
          Verificado {formatDateTimeAR(result.verifiedAt)} · quedó registrado en la auditoría.
        </p>
      )}
    </div>
  );
}

// SEC-41: verificación de la cadena de auditoría del negocio y del ancla diaria
// (internal_audit_chain_verify). Cada verificación queda como audit_chain_verified.
export function AuditChainVerifyCard({ tenantId }: { tenantId: string }) {
  const verify = useVerifyAuditChain(tenantId);
  return (
    <Card className="mb-4">
      <CardContent className="space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <ShieldCheck size={16} aria-hidden /> Integridad de la cadena
            </div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Recalcula los hashes encadenados del negocio y los compara con la última ancla diaria.
            </p>
          </div>
          <Button size="sm" loading={verify.isPending} onClick={() => verify.mutate(null)}>
            Verificar cadena
          </Button>
        </div>
        {verify.error && (
          <Callout tone="danger" title="No se pudo verificar">
            {errorText(verify.error)}
          </Callout>
        )}
        {verify.data && !verify.error && (
          <AuditChainResultView
            result={verify.data}
            continuing={verify.isPending}
            onContinue={(fromSeq) => verify.mutate(fromSeq)}
          />
        )}
      </CardContent>
    </Card>
  );
}
