"use client";

import { useMemo, useState } from "react";
import { loadBridgeAuth } from "@/lib/hardware/config";
import {
  loadZebraChoice,
  pickZebraPrinter,
  planZplOutput,
  saveZebraChoice,
  zebraPrinters,
  type ZplPlan,
} from "@/lib/print/zebra";
import type { Printer } from "@/lib/print/printers";
import { useBranchContext, useCurrentRegister } from "@/modules/branches/hooks";
import { usePrinters } from "@/modules/config/hooks";

// HW-04: la Zebra de este equipo para etiquetas de envío y de Mercado Libre.
// El puente se lee al imprimir (se puede emparejar con la pantalla abierta).
export function useZebraTarget(): {
  zebras: Printer[];
  printer: Printer | null;
  choose: (id: string) => void;
  plan: () => ZplPlan;
} {
  const { data: printers } = usePrinters();
  const ctx = useBranchContext();
  const register = useCurrentRegister();
  const [saved, setSaved] = useState<string | null>(() => (typeof window === "undefined" ? null : loadZebraChoice()));
  const loc = useMemo(
    () => ({ storeId: ctx.posStoreId, registerId: register.data?.id ?? null }),
    [ctx.posStoreId, register.data?.id],
  );
  const zebras = useMemo(() => zebraPrinters(printers ?? [], loc), [printers, loc]);
  const printer = useMemo(() => pickZebraPrinter(printers ?? [], loc, saved), [printers, loc, saved]);
  return {
    zebras,
    printer,
    choose: (id: string) => {
      saveZebraChoice(id);
      setSaved(id);
    },
    plan: () => planZplOutput(printer, Boolean(loadBridgeAuth())),
  };
}
