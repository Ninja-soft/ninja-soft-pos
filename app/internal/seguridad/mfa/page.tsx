"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Download, KeyRound, RotateCcw, ShieldAlert, ShieldCheck, Smartphone, Trash2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  MFA_CHALLENGE_PATH,
  MFA_ENROLL_PATH,
  isTotpCode,
  mfaResetErrorMessage,
} from "@/lib/auth/internalMfa";
import {
  AUTHENTICATOR_APPS,
  appFromFriendlyName,
  buildFactorFriendlyName,
  factorDisplayName,
  getAuthenticatorApp,
  type AuthenticatorApp,
  type AuthenticatorAppKey,
} from "@/lib/auth/authenticatorApps";
import { AuthenticatorLogo } from "@/components/auth/AuthenticatorLogo";
import { OtpCodeInput } from "@/components/auth/OtpCodeInput";
import { choiceClass } from "@/components/ui/ChoiceCard";
import { cn } from "@/lib/utils/cn";
import { useToast } from "@/components/ui/Toast";
import { Card, CardContent } from "@/components/ui/Card";
import { Button, buttonVariants } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Callout } from "@/components/ui/Callout";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { PageHeader, SectionHeader } from "@/components/ui/PageHeader";
import { Spinner } from "@/components/ui/Spinner";
import { ReasonDialog } from "@/components/internal/ReasonDialog";

type Factor = {
  id: string;
  friendly_name?: string | null;
  status: string;
  created_at: string;
};
type Enrollment = { id: string; qr: string; secret: string; app: AuthenticatorAppKey };
type Staff = { id: string; email: string; full_name: string | null; internal_level: string | null };

const dateFmt = new Intl.DateTimeFormat("es-AR", { dateStyle: "medium" });

// Verificación en dos pasos del staff (SEC-23, ADR-186). Funciona con el flag
// internal_mfa_required apagado, para enrolar antes de prenderlo. Sólo TOTP.
export default function InternalMfaPage() {
  const supabase = createClient();
  const router = useRouter();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  // Paso 1 del alta: elegir la app (antes de pedirle el QR a Supabase).
  const [picking, setPicking] = useState(false);
  const [pickedApp, setPickedApp] = useState<AuthenticatorAppKey | null>(null);
  const [code, setCode] = useState("");
  const [removing, setRemoving] = useState<Factor | null>(null);
  const [resetting, setResetting] = useState<Staff | null>(null);

  const { data: state, isLoading } = useQuery({
    queryKey: ["internal-mfa-state"],
    queryFn: async () => {
      const [{ data: aal }, { data: list, error }, { data: flag }, { data: auth }] = await Promise.all([
        supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
        supabase.auth.mfa.listFactors(),
        supabase.rpc("internal_mfa_required"),
        supabase.auth.getUser(),
      ]);
      if (error) throw error;
      const factors: Factor[] = (list?.all ?? [])
        .filter((f) => f.factor_type === "totp")
        .map((f) => ({ id: f.id, friendly_name: f.friendly_name, status: f.status, created_at: f.created_at }));
      const meta = (auth.user?.app_metadata ?? {}) as { internal_level?: string };
      return {
        level: aal?.currentLevel ?? null,
        factors,
        flagOn: flag === true,
        userId: auth.user?.id ?? null,
        isSuper: meta.internal_level === "super_admin",
      };
    },
  });

  const verified = (state?.factors ?? []).filter((f) => f.status === "verified");
  const aal2 = state?.level === "aal2";
  // Con un factor verificado, Supabase exige aal2 para enrolar otro o borrar.
  const needsStepUp = verified.length > 0 && !aal2;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["internal-mfa-state"] });
    router.refresh();
  };

  const enrollMut = useMutation({
    mutationFn: async (app: AuthenticatorAppKey) => {
      // Limpia intentos sin terminar (factores sin verificar).
      for (const f of state?.factors ?? []) {
        if (f.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: f.id });
      }
      // La app elegida queda en el friendly_name ("Authy (Twilio) · fecha"):
      // TOTP no permite saber qué app genera el código (lib/auth/authenticatorApps).
      const { data, error } = await supabase.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: buildFactorFriendlyName(app),
        issuer: "NinjaSoft POS",
      });
      if (error) throw error;
      return { id: data.id, qr: data.totp.qr_code, secret: data.totp.secret, app } satisfies Enrollment;
    },
    onSuccess: (e) => {
      setCode("");
      setPicking(false);
      setEnrollment(e);
    },
    onError: (e) =>
      toast({
        title: "No se pudo iniciar la configuración",
        description: e instanceof Error ? e.message : undefined,
        variant: "error",
      }),
  });

  const cancelEnrollment = () => {
    if (enrollment) void supabase.auth.mfa.unenroll({ factorId: enrollment.id });
    setEnrollment(null);
    setCode("");
  };

  const verifyMut = useMutation({
    mutationFn: async (value: string) => {
      if (!enrollment) throw new Error("Sin configuración en curso.");
      const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: enrollment.id, code: value });
      if (error) throw error;
    },
    onSuccess: () => {
      setEnrollment(null);
      setPickedApp(null);
      setCode("");
      toast({ title: "Verificación en dos pasos activada", variant: "success" });
      refresh();
    },
    onError: () => {
      setCode("");
      toast({ title: "Código incorrecto o vencido", description: "Probá con el código nuevo de la app.", variant: "error" });
    },
  });

  const removeMut = useMutation({
    mutationFn: async (f: Factor) => {
      const { error } = await supabase.auth.mfa.unenroll({ factorId: f.id });
      if (error) throw error;
    },
    onSuccess: () => {
      setRemoving(null);
      toast({ title: "App autenticadora eliminada", variant: "success" });
      refresh();
    },
    onError: (e) =>
      toast({
        title: "No se pudo eliminar",
        description: e instanceof Error ? e.message : undefined,
        variant: "error",
      }),
  });

  const { data: staff = [] } = useQuery({
    queryKey: ["internal-staff"],
    enabled: state?.isSuper === true,
    queryFn: async (): Promise<Staff[]> => {
      const { data, error } = await supabase.rpc("internal_list_staff");
      if (error) throw error;
      return (data ?? []) as Staff[];
    },
  });

  const resetMut = useMutation({
    mutationFn: async ({ target, reason }: { target: Staff; reason: string }) => {
      const { data, error } = await supabase.rpc("internal_mfa_reset", { p_user_id: target.id, p_motivo: reason });
      if (error) throw new Error(mfaResetErrorMessage(error.message));
      return (data as { sessions_revoked?: boolean } | null)?.sessions_revoked === true;
    },
    onSuccess: (sessionsRevoked) => {
      setResetting(null);
      toast({
        title: "Verificación reseteada",
        description: sessionsRevoked
          ? "La persona tiene que volver a entrar y configurar su app autenticadora."
          : "Se borraron sus apps, pero no se pudieron cerrar sus sesiones: quedan abiertas hasta que venzan.",
        variant: sessionsRevoked ? "success" : "warning",
      });
    },
    onError: (e) =>
      toast({
        title: "No se pudo resetear",
        description: e instanceof Error ? e.message : undefined,
        variant: "error",
      }),
  });

  return (
    <>
      <PageHeader
        eyebrow="Seguridad"
        title="Verificación en dos pasos"
        icon={KeyRound}
        description="Un código de tu app autenticadora además de la contraseña para entrar al panel interno."
      />

      {isLoading || !state ? (
        <div className="mt-10 flex justify-center">
          <Spinner />
        </div>
      ) : (
        <>
          {verified.length === 0 ? (
            <Callout
              className="mt-6"
              tone={state.flagOn ? "danger" : "warning"}
              icon={ShieldAlert}
              title={state.flagOn ? "Configurala para seguir usando el panel" : "Todavía no la configuraste"}
            >
              {state.flagOn
                ? "La verificación en dos pasos es obligatoria para el staff. Hasta que la configures, el panel interno no te muestra datos."
                : "Pronto va a ser obligatoria para el staff. Configurala ahora para no quedar afuera cuando se active."}
            </Callout>
          ) : needsStepUp ? (
            <Callout
              className="mt-6"
              tone="warning"
              icon={ShieldAlert}
              title="Verificá esta sesión"
              actions={
                <Link
                  href={`${MFA_CHALLENGE_PATH}?next=${encodeURIComponent(MFA_ENROLL_PATH)}` as never}
                  className={buttonVariants({ size: "sm" })}
                >
                  Ingresar código
                </Link>
              }
            >
              Iniciaste sesión sin el código. Ingresalo para administrar tus apps autenticadoras
              {state.flagOn ? " y usar el panel interno" : ""}.
            </Callout>
          ) : (
            <Callout className="mt-6" tone="success" icon={ShieldCheck} title="Activa">
              Esta sesión está verificada con tu app autenticadora.
              {state.flagOn ? " Es obligatoria para todo el staff." : " Todavía no es obligatoria para el staff."}
            </Callout>
          )}

          <Card className="mt-6">
            <CardContent className="p-4 sm:p-5">
              <SectionHeader
                title="Tus apps autenticadoras"
                icon={Smartphone}
                description="Google Authenticator, Microsoft Authenticator, Authy, 1Password o cualquier app TOTP."
                actions={
                  !enrollment &&
                  !picking && (
                    <Button size="sm" onClick={() => setPicking(true)} disabled={needsStepUp}>
                      Agregar app
                    </Button>
                  )
                }
              />

              {picking && !enrollment && (
                <AppPicker
                  value={pickedApp}
                  onChange={setPickedApp}
                  loading={enrollMut.isPending}
                  onContinue={() => pickedApp && enrollMut.mutate(pickedApp)}
                  onCancel={() => setPicking(false)}
                />
              )}

              {enrollment && (
                <EnrollmentSteps
                  enrollment={enrollment}
                  code={code}
                  onCode={setCode}
                  verifying={verifyMut.isPending}
                  onVerify={(c) => isTotpCode(c) && !verifyMut.isPending && verifyMut.mutate(c)}
                  onChangeApp={() => {
                    cancelEnrollment();
                    setPicking(true);
                  }}
                  onCancel={() => {
                    cancelEnrollment();
                    setPickedApp(null);
                  }}
                />
              )}

              {verified.length === 0 && !enrollment && !picking ? (
                <EmptyState
                  className="mt-4"
                  icon={Smartphone}
                  title="Sin apps configuradas"
                  description="Agregá una para activar la verificación en dos pasos."
                />
              ) : (
                <ul className="mt-4 divide-y divide-border">
                  {verified.map((f) => (
                    <li key={f.id} className="flex items-center gap-3 py-3">
                      <FactorIcon name={f.friendly_name} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-foreground">
                          {factorDisplayName(f.friendly_name)}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Agregada el {dateFmt.format(new Date(f.created_at))}
                        </p>
                      </div>
                      <Badge tone="success">Verificada</Badge>
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="Eliminar app autenticadora"
                        disabled={needsStepUp}
                        onClick={() => setRemoving(f)}
                      >
                        <Trash2 size={16} />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {state.isSuper && (
            <Card className="mt-6">
              <CardContent className="p-4 sm:p-5">
                <SectionHeader
                  title="Resetear a otra persona del staff"
                  icon={RotateCcw}
                  description="Si alguien perdió el teléfono: borra sus apps autenticadoras y cierra sus sesiones. Queda auditado. Ojo: el acceso que ya tenía abierto puede seguir funcionando hasta 1 hora, hasta que vence."
                />
                <ul className="mt-4 divide-y divide-border">
                  {staff
                    .filter((s) => s.id !== state.userId)
                    .map((s) => (
                      <li key={s.id} className="flex items-center gap-3 py-3">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-foreground">{s.full_name || s.email}</p>
                          <p className="truncate text-xs text-muted-foreground">{s.email}</p>
                        </div>
                        <Button size="sm" variant="secondary" onClick={() => setResetting(s)}>
                          Resetear
                        </Button>
                      </li>
                    ))}
                </ul>
              </CardContent>
            </Card>
          )}
        </>
      )}

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title="Eliminar app autenticadora"
        description={
          verified.length === 1 && state?.flagOn
            ? "Es tu única app: vas a tener que configurar otra para seguir usando el panel interno."
            : "Ya no vas a poder entrar con los códigos de esta app."
        }
        confirmLabel="Eliminar"
        danger
        loading={removeMut.isPending}
        onConfirm={() => removing && removeMut.mutate(removing)}
      />

      <ReasonDialog
        open={resetting !== null}
        onOpenChange={(o) => !o && setResetting(null)}
        title="Resetear verificación en dos pasos"
        description={`${resetting?.email ?? ""} va a tener que volver a entrar y configurar su app autenticadora. Se cierran sus sesiones, pero el acceso que ya tenía abierto puede seguir funcionando hasta 1 hora, hasta que vence.`}
        confirmLabel="Resetear"
        danger
        loading={resetMut.isPending}
        onConfirm={(reason) => resetting && resetMut.mutate({ target: resetting, reason })}
      />
    </>
  );
}

function FactorIcon({ name }: { name?: string | null }) {
  const app = appFromFriendlyName(name);
  return (
    <span className="grid h-9 w-9 shrink-0 place-items-center" aria-hidden>
      {app ? (
        <AuthenticatorLogo app={app} size={28} decorative />
      ) : (
        <Smartphone size={18} className="text-ninja-flameSoft" />
      )}
    </span>
  );
}

function DownloadLinks({ app, className }: { app: AuthenticatorApp; className?: string }) {
  if (app.downloads.length === 0) return null;
  return (
    <span className={cn("flex flex-wrap gap-1.5", className)}>
      {app.downloads.map((d) => (
        <a
          key={d.href}
          href={d.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Descargar ${app.shortName} desde ${d.label} (se abre en otra pestaña)`}
          className="inline-flex min-h-[32px] items-center gap-1 rounded-md bg-muted px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Download size={13} aria-hidden />
          {d.label}
        </a>
      ))}
    </span>
  );
}

// Paso 1: grilla de apps. Cada tarjeta es un radio (logo + nombre) con los
// links de descarga debajo, fuera del botón (no se anidan interactivos).
function AppPicker({
  value,
  onChange,
  loading,
  onContinue,
  onCancel,
}: {
  value: AuthenticatorAppKey | null;
  onChange: (k: AuthenticatorAppKey) => void;
  loading: boolean;
  onContinue: () => void;
  onCancel: () => void;
}) {
  const picked = value ? getAuthenticatorApp(value) : null;
  return (
    <div className="mt-4 space-y-4 rounded-lg bg-muted/60 p-4">
      <div>
        <p className="text-sm font-semibold text-foreground">1. Elegí tu app</p>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Si todavía no tenés ninguna, bajate una en el celular. Todas generan el mismo tipo de código.
        </p>
      </div>
      <div role="radiogroup" aria-label="App autenticadora" className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {AUTHENTICATOR_APPS.map((a) => {
          const selected = value === a.key;
          return (
            <div key={a.key} className={choiceClass(selected, "flex flex-col gap-2.5 p-3 pr-9")}>
              <button
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => onChange(a.key)}
                className="flex min-h-[44px] w-full items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="grid h-11 w-11 shrink-0 place-items-center">
                  <AuthenticatorLogo app={a.key} size={36} decorative />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-foreground">{a.label}</span>
                  {a.key === "other" && (
                    <span className="block text-xs text-muted-foreground">Bitwarden, Proton Pass, etc.</span>
                  )}
                </span>
              </button>
              <DownloadLinks app={a} className="pl-14" />
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onContinue} disabled={!picked} loading={loading}>
          {picked ? `Continuar con ${picked.shortName === "tu app autenticadora" ? "otra app" : picked.shortName}` : "Continuar"}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
      </div>
    </div>
  );
}

// Paso 2: QR con el logo y las instrucciones de la app elegida.
function EnrollmentSteps({
  enrollment,
  code,
  onCode,
  verifying,
  onVerify,
  onChangeApp,
  onCancel,
}: {
  enrollment: Enrollment;
  code: string;
  onCode: (c: string) => void;
  verifying: boolean;
  onVerify: (c: string) => void;
  onChangeApp: () => void;
  onCancel: () => void;
}) {
  const app = getAuthenticatorApp(enrollment.app);
  const appName = app.key === "other" ? "tu app autenticadora" : app.shortName;
  return (
    <form
      className="mt-4 space-y-4 rounded-lg bg-muted/60 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        onVerify(code);
      }}
    >
      <div className="flex items-center gap-3">
        <span className="grid h-12 w-12 shrink-0 place-items-center" aria-hidden>
          <AuthenticatorLogo app={app.key} size={40} decorative />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs text-muted-foreground">2. Vinculá la app</p>
          <p className="truncate text-base font-semibold text-foreground">
            {app.key === "other" ? "Tu app autenticadora" : app.label}
          </p>
        </div>
        <Button type="button" size="sm" variant="ghost" onClick={onChangeApp}>
          <ArrowLeft size={15} aria-hidden /> Cambiar de app
        </Button>
      </div>

      <div className="grid gap-4 sm:grid-cols-[176px_minmax(0,1fr)]">
        {/* SVG que devuelve Supabase Auth como data URL. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={enrollment.qr}
          alt={`Código QR para escanear con ${appName}`}
          width={176}
          height={176}
          className="mx-auto rounded-md bg-white p-2"
        />
        <ol className="min-w-0 space-y-3 text-sm text-muted-foreground">
          <li className="space-y-1.5">
            <p>
              <span className="font-semibold text-foreground">1.</span> Abrí {appName} en el celular.
            </p>
            {app.downloads.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs">¿No la tenés?</span>
                <DownloadLinks app={app} />
              </div>
            )}
          </li>
          <li>
            <span className="font-semibold text-foreground">2.</span> {app.scanSteps}
          </li>
          <li className="space-y-1.5">
            <p>
              <span className="font-semibold text-foreground">3.</span> Si no podés escanear, cargá esta clave a mano:
            </p>
            <code className="block break-all rounded-md bg-background px-3 py-2 font-mono text-xs tracking-wider text-foreground">
              {enrollment.secret.replace(/(.{4})/g, "$1 ").trim()}
            </code>
          </li>
          <li>
            <span className="font-semibold text-foreground">4.</span> Escribí el código de 6 dígitos que muestra la app.
          </li>
        </ol>
      </div>

      <OtpCodeInput
        value={code}
        onChange={onCode}
        onComplete={onVerify}
        disabled={verifying}
        label={`Código de 6 dígitos de ${appName}`}
        className="sm:max-w-[22rem]"
      />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" loading={verifying} disabled={!isTotpCode(code)}>
          Activar
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}
