import { Crown } from "lucide-react";

// Chip "Beneficio VIP" (PRD-05, ADR-289): la promo aplicada en la línea es por
// segmento de cliente (grupo, nuevo, frecuente, cumpleañero) y vale porque el
// cliente elegido lo cumple. El servidor la vuelve a validar en create_sale.
export function PromoVipChip() {
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-ninja-gold/15 px-1.5 py-px text-[10px] font-semibold text-warning">
      <Crown size={10} aria-hidden />
      Beneficio VIP
    </span>
  );
}
