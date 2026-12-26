"use client";

// Negocio y sucursal en la pantalla Acerca de: la sucursal sale del contexto
// del navegador (filtro o caja del POS), igual que el chip del menú.
import { NoData } from "@/components/ui/NoData";
import { useBranchContext } from "@/modules/branches/hooks";

export function CurrentBranch({ business }: { business: string | null }) {
  const ctx = useBranchContext();
  const id = ctx.filterStoreId ?? ctx.posStoreId;
  const branch = ctx.ready && ctx.isMulti ? ctx.branchName(id) : null;
  const parts = [business, branch].filter(Boolean);
  return parts.length ? <>{parts.join(" · ")}</> : <NoData />;
}
