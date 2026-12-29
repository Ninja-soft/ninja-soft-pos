import type { Metadata } from "next";
import Link from "next/link";
import { Undo2 } from "lucide-react";
import { LogoNinjaPos } from "@/components/brand/Logo";
import { WithdrawalForm } from "@/components/legal/WithdrawalForm";
import { WITHDRAWAL_COPY as C } from "@/lib/legal/arrepentimiento";

// Botón de arrepentimiento (FIS-055 · ADR-237, Res. 424/2020 SCI y Ley 24.240
// art. 34). Pública y sin sesión: la enlaza el pie de /login (la página de
// inicio del sitio) y el panel del dueño. Texto en lib/legal/arrepentimiento.ts.
export const metadata: Metadata = {
  title: "Botón de arrepentimiento · NinjaPOS",
  description: C.intro,
};

export default function WithdrawalPage() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <main className="mx-auto w-full max-w-xl px-4 py-8 sm:py-12">
        <Link
          href="/login"
          aria-label="NinjaPOS, ir al inicio"
          className="mb-8 flex w-fit rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background"
        >
          <LogoNinjaPos className="h-8 w-auto" priority />
        </Link>
        <div className="flex items-center gap-2 text-ninja-flameSoft">
          <Undo2 size={22} aria-hidden />
          <h1 className="text-2xl font-black tracking-tight text-foreground sm:text-3xl">{C.title}</h1>
        </div>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground sm:text-base">{C.intro}</p>
        <ul className="mt-4 list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
          {C.rights.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        <div className="mt-6">
          <WithdrawalForm />
        </div>
      </main>
    </div>
  );
}
