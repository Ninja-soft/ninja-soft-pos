"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, Info, Users } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/utils/cn";
import {
  suggestedRolesFor,
  type ApplyPresetRolesResult,
  type PresetKey,
  type PresetRoleKey,
} from "@/modules/onboarding/presets";
import { useApplyPresetRoles } from "@/modules/onboarding/hooks";
import { useMyCapabilities } from "@/modules/permissions/hooks";

// PRD-19 · H35 · ADR-314 — Paso opcional "Roles" del wizard por rubro.
// El preset SUGIERE roles mínimos (Profesional, Mozo, Cocina, Repositor…) y el
// dueño confirma cuáles crear. Se crean como roles propios (feature
// `roles_permisos`) de nivel Cajero y no se asignan a nadie. Sin la feature o
// sin ser dueño no se crea nada: se explica y siguen los roles de sistema.

export function PresetRolesStep({ preset }: { preset: PresetKey }) {
  const suggested = suggestedRolesFor(preset);
  const mine = useMyCapabilities(suggested.length > 0);
  const apply = useApplyPresetRoles();
  const creatable = suggested.filter((r) => !r.def.system);
  const [picked, setPicked] = useState<Set<PresetRoleKey>>(
    () => new Set(creatable.map((r) => r.key)),
  );
  const [result, setResult] = useState<ApplyPresetRolesResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [skipped, setSkipped] = useState(false);

  if (suggested.length === 0 || skipped) return null;

  const isOwner = mine.data?.base === "owner";
  const hasFeature = mine.data?.feature === true;

  function toggle(k: PresetRoleKey) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }

  async function onCreate() {
    setFailed(false);
    try {
      const res = await apply.mutateAsync({ preset, roles: [...picked] });
      setResult(res);
    } catch {
      setFailed(true);
    }
  }

  return (
    <section
      aria-labelledby="preset-roles-title"
      className="mt-6 rounded-lg border border-border bg-card/60 p-4 text-left"
    >
      <div className="flex items-center gap-2">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-ninja-flame/12 text-ninja-flameSoft">
          <Users size={16} />
        </span>
        <div>
          <h4 id="preset-roles-title" className="text-sm font-semibold">
            Roles del equipo <span className="font-normal text-muted-foreground">(opcional)</span>
          </h4>
          <p className="text-xs text-muted-foreground">
            Para tu rubro te sugerimos estos roles. Elegí cuáles crear.
          </p>
        </div>
      </div>

      {result ? (
        <RolesResult result={result} />
      ) : (
        <>
          <ul className="mt-3 space-y-2">
            {suggested.map(({ key, def }) => {
              const system = Boolean(def.system);
              const on = system || picked.has(key);
              const disabled = system || !isOwner || !hasFeature;
              return (
                <li key={key}>
                  <label
                    className={cn(
                      "flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 transition",
                      on && !disabled ? "choice-on" : "border-border",
                      disabled && "cursor-default opacity-80",
                    )}
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 shrink-0 accent-ninja-flame"
                      checked={on}
                      disabled={disabled}
                      onChange={() => toggle(key)}
                      aria-label={def.name}
                    />
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                        {def.name}
                        {system && (
                          <span className="rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                            Ya incluido
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">
                        {def.description}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>

          {mine.isLoading ? null : !isOwner ? (
            <Note>
              Los roles los crea el dueño del negocio desde Equipo › Roles y
              permisos. Mientras tanto siguen los roles de sistema.
            </Note>
          ) : !hasFeature ? (
            <Note>
              Tu plan usa los roles de sistema (Encargado, Cajero, Vendedor…),
              así que no creamos roles nuevos. Los roles a medida vienen en el
              plan Business.
            </Note>
          ) : (
            <p className="mt-3 text-xs text-muted-foreground">
              Se crean con nivel Cajero y no se asignan a nadie: después los
              asignás y ajustás en Equipo › Roles y permisos. Si ya tenés un rol
              con el mismo nombre, no lo tocamos.
            </p>
          )}

          {failed && (
            <p role="alert" className="mt-3 text-xs text-danger">
              No pudimos crear los roles. Probá de nuevo en unos segundos.
            </p>
          )}

          <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="ghost" onClick={() => setSkipped(true)}>
              Ahora no
            </Button>
            {isOwner && hasFeature && creatable.length > 0 && (
              <Button
                onClick={onCreate}
                loading={apply.isPending}
                disabled={picked.size === 0}
              >
                <Check size={16} /> Crear roles
              </Button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-3 flex items-start gap-2 rounded-lg bg-muted/60 p-3 text-xs text-muted-foreground">
      <Info size={14} className="mt-0.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function RolesResult({ result }: { result: ApplyPresetRolesResult }) {
  if (!result.available) {
    return (
      <Note>
        Tu plan usa los roles de sistema, así que no creamos roles nuevos.
      </Note>
    );
  }
  const names = (xs: { name: string }[]) => xs.map((x) => x.name).join(", ");
  return (
    <div className="mt-3 space-y-1 text-sm" role="status">
      {result.created.length > 0 && (
        <p>
          Creamos: <span className="font-semibold">{names(result.created)}</span>.
        </p>
      )}
      {result.existing.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Ya los tenías, no los tocamos: {names(result.existing)}.
        </p>
      )}
      {result.skipped_limit.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Llegaste al tope de roles propios: no creamos {names(result.skipped_limit)}.
        </p>
      )}
      {result.created.length === 0 && result.existing.length === 0 && result.skipped_limit.length === 0 && (
        <p className="text-xs text-muted-foreground">No había roles para crear.</p>
      )}
      <Link
        href="/dashboard-team/permisos"
        className="inline-block pt-1 text-xs font-medium text-ninja-flameSoft underline-offset-2 hover:underline"
      >
        Asignarlos en Equipo › Roles y permisos
      </Link>
    </div>
  );
}
