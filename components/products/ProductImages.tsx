"use client";

import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, GripVertical, ImagePlus, Star, Trash2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { useToast } from "@/components/ui/Toast";
import { Spinner } from "@/components/ui/Spinner";
import { cn } from "@/lib/utils/cn";
import {
  removeStoredFile,
  reorderProductImages,
  uploadProductImage,
  type ProductImageRow,
} from "@/modules/products/images";
import { productImageVariantUrl } from "@/lib/products/imageVariants";
import { moveItem, moveToFront, sameOrder } from "@/lib/products/imageOrder";

type Img = ProductImageRow;

// Galería de fotos del producto (WebP). La primera es la principal (la que se
// ve en el POS y el catálogo). Las fotos externas importadas de Tiendita
// (path vacío) se muestran igual y nunca se pisan al subir otra.
//
// PLT-06 (ADR-331): se reordenan arrastrando (pointer events; con mouse desde
// cualquier parte de la foto, en táctil desde el asa para no trabar el scroll)
// o con los botones ← → (teclado). La estrella lleva la foto al primer lugar.
// Todo guarda con la RPC product_images_reorder, en una transacción: sort
// 0..n-1, la primera es la principal y pasa a products.image_url.
export function ProductImages({
  productId,
  tenantId,
  legacyUrl,
}: {
  productId: string;
  tenantId: string;
  /** products.image_url: foto previa sin fila en la galería (se preserva). */
  legacyUrl?: string | null;
}) {
  const supabase = createClient();
  const qc = useQueryClient();
  const { toast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  // Orden provisorio mientras se arrastra (ids) y aviso para lectores de pantalla.
  const [preview, setPreview] = useState<string[] | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");
  const drag = useRef<{ id: string; pointerId: number; x: number; y: number; active: boolean; order: string[] } | null>(
    null,
  );

  const { data: rows = [], isLoading } = useQuery({
    queryKey: ["product-images", productId],
    queryFn: async (): Promise<Img[]> => {
      const { data } = await supabase
        .from("product_images")
        .select("id, path, url, is_primary, thumb_path, card_path")
        .eq("product_id", productId)
        .is("deleted_at", null)
        .order("sort", { ascending: true });
      return (data ?? []) as Img[];
    },
  });

  // Foto previa (image_url) sin fila: se muestra como principal "virtual".
  const legacy = rows.length === 0 && legacyUrl ? legacyUrl : null;

  function refresh() {
    qc.invalidateQueries({ queryKey: ["product-images", productId] });
    qc.invalidateQueries({ queryKey: ["products"] });
  }

  async function onFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setBusy(true);
    try {
      let count = rows.length;
      let hadPrimary = rows.some((i) => i.is_primary);
      // Antes de sumar, la foto previa pasa a la galería como principal (así
      // no se pierde, que era el bug de las importadas).
      if (legacy) {
        const { error } = await supabase.from("product_images").insert({
          tenant_id: tenantId,
          product_id: productId,
          path: "",
          url: legacy,
          is_primary: true,
          sort: 0,
        });
        if (error) throw error;
        count = 1;
        hadPrimary = true;
      }
      for (const file of Array.from(files)) {
        await uploadProductImage({
          tenantId,
          productId,
          file,
          primary: !hadPrimary,
          sort: count,
        });
        hadPrimary = true;
        count += 1;
      }
      toast({ title: files.length > 1 ? "Fotos subidas" : "Foto subida", variant: "success" });
      refresh();
    } catch (e) {
      toast({
        title: "No se pudo subir la foto",
        description: e instanceof Error ? e.message : undefined,
        variant: "error",
      });
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  // Reordenar y marcar principal (la estrella la lleva al primer lugar) van
  // por la misma RPC: una transacción, tenant y permiso chequeados en el server.
  const reorder = useMutation({
    mutationFn: async (v: { ids: string[]; primary?: boolean }) => reorderProductImages(productId, v.ids),
    onMutate: (v) => {
      // Optimista: la galería queda en el orden nuevo mientras guarda.
      const byId = new Map(rows.map((r) => [r.id, r]));
      const next: Img[] = [];
      v.ids.forEach((id, i) => {
        const r = byId.get(id);
        if (r) next.push({ ...r, is_primary: i === 0 });
      });
      qc.setQueryData(["product-images", productId], next);
    },
    onSuccess: (_d, v) => {
      if (v.primary) toast({ title: "Foto principal actualizada", variant: "success" });
    },
    onError: (e, v) =>
      toast({
        title: v.primary ? "No se pudo cambiar la principal" : "No se pudo reordenar",
        description: e instanceof Error ? e.message : undefined,
        variant: "error",
      }),
    onSettled: () => refresh(),
  });

  const ids = rows.map((r) => r.id);

  function saveOrder(next: string[], primary = false) {
    if (sameOrder(next, ids)) return;
    reorder.mutate({ ids: next, primary });
  }

  function announceMove(to: number, total: number) {
    setAnnounce(`Foto movida al lugar ${to + 1} de ${total}${to === 0 ? ", ahora es la principal" : ""}`);
  }

  function moveBy(id: string, delta: number) {
    const from = ids.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ids.length) return;
    announceMove(to, ids.length);
    saveOrder(moveItem(ids, from, to));
  }

  const remove = useMutation({
    mutationFn: async (img: Img) => {
      await removeStoredFile(img);
      await supabase.from("product_images").delete().eq("id", img.id);
      if (img.is_primary) {
        const next = rows.find((i) => i.id !== img.id);
        await supabase.from("products").update({ image_url: next?.url ?? null }).eq("id", productId);
        if (next) {
          await supabase.from("product_images").update({ is_primary: true }).eq("id", next.id);
        }
      }
    },
    onSuccess: () => {
      setConfirmId(null);
      toast({ title: "Foto eliminada", variant: "success" });
      refresh();
    },
    onError: () => toast({ title: "No se pudo eliminar", variant: "error" }),
  });

  const canReorder = rows.length > 1 && !reorder.isPending && !remove.isPending;

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>, id: string) {
    if (!canReorder || confirmId) return;
    const target = e.target as HTMLElement;
    const onHandle = Boolean(target.closest("[data-drag-handle]"));
    if (target.closest("button") && !onHandle) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // En táctil sólo desde el asa: deslizar sobre la foto sigue scrolleando.
    if (e.pointerType === "touch" && !onHandle) return;
    drag.current = { id, pointerId: e.pointerId, x: e.clientX, y: e.clientY, active: false, order: ids };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }

  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!d.active) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) return;
      d.active = true;
      setDraggingId(d.id);
    }
    e.preventDefault();
    // Con pointer capture el evento llega a la foto arrastrada: la de abajo
    // del puntero se busca por coordenadas.
    const over = document.elementFromPoint?.(e.clientX, e.clientY)?.closest<HTMLElement>("[data-photo-id]")
      ?.dataset.photoId;
    if (!over) return;
    const from = d.order.indexOf(d.id);
    const to = d.order.indexOf(over);
    if (to < 0 || from === to) return;
    d.order = moveItem(d.order, from, to);
    setPreview(d.order);
  }

  function endDrag(e: ReactPointerEvent<HTMLDivElement>, commit: boolean) {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    setPreview(null);
    setDraggingId(null);
    if (commit && d.active && !sameOrder(d.order, ids)) {
      announceMove(d.order.indexOf(d.id), d.order.length);
      saveOrder(d.order);
    }
  }

  const byId = new Map(rows.map((r) => [r.id, r]));
  const ordered = preview ? preview.map((id) => byId.get(id)).filter((r): r is Img => Boolean(r)) : rows;
  const tiles: (Img & { virtual?: boolean })[] = legacy
    ? [{ id: "legacy", path: "", url: legacy, is_primary: true, virtual: true }]
    : ordered;

  return (
    <div>
      <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4">
        {isLoading ? (
          <div className="col-span-3 grid h-24 place-items-center sm:col-span-4">
            <Spinner />
          </div>
        ) : (
          tiles.map((img, idx) => (
            <div
              key={img.id}
              data-photo-id={img.virtual ? undefined : img.id}
              data-testid="product-photo"
              onPointerDown={img.virtual ? undefined : (e) => onPointerDown(e, img.id)}
              onPointerMove={onPointerMove}
              onPointerUp={(e) => endDrag(e, true)}
              onPointerCancel={(e) => endDrag(e, false)}
              className={cn(
                "relative aspect-square select-none overflow-hidden rounded-lg bg-white",
                canReorder && !img.virtual && "cursor-grab",
                draggingId === img.id && "cursor-grabbing opacity-60 ring-2 ring-primary",
              )}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={productImageVariantUrl(img.url, "card") ?? img.url}
                alt=""
                loading="lazy"
                draggable={false}
                className="pointer-events-none h-full w-full object-contain p-1.5"
              />
              {img.is_primary && (
                <span className="absolute left-1.5 top-1.5 rounded-md bg-black/60 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur">
                  Principal
                </span>
              )}
              {confirmId === img.id ? (
                <div className="absolute inset-0 flex flex-col justify-between bg-black/70 p-2 text-white backdrop-blur-sm">
                  <p className="text-xs font-semibold">¿Borrar foto?</p>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => setConfirmId(null)}
                      className="h-7 flex-1 rounded-lg bg-white/15 text-[11px] font-semibold"
                    >
                      No
                    </button>
                    <button
                      type="button"
                      onClick={() => remove.mutate(img)}
                      disabled={remove.isPending}
                      className="h-7 flex-1 rounded-lg bg-danger text-[11px] font-semibold text-white"
                    >
                      Borrar
                    </button>
                  </div>
                </div>
              ) : (
                !img.virtual && (
                  <>
                    {rows.length > 1 && (
                      <>
                        <span
                          data-drag-handle
                          aria-hidden="true"
                          title="Arrastrá para reordenar"
                          className="absolute right-1.5 top-1.5 grid h-7 w-7 touch-none place-items-center rounded-full bg-black/55 text-white backdrop-blur"
                        >
                          <GripVertical size={13} />
                        </span>
                        <div className="absolute bottom-1.5 left-1.5 flex gap-1">
                          <button
                            type="button"
                            onClick={() => moveBy(img.id, -1)}
                            disabled={idx === 0 || !canReorder}
                            className="grid h-7 w-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur transition hover:bg-black/70 disabled:opacity-30"
                            aria-label={`Mover la foto ${idx + 1} a la izquierda`}
                          >
                            <ChevronLeft size={13} />
                          </button>
                          <button
                            type="button"
                            onClick={() => moveBy(img.id, 1)}
                            disabled={idx === tiles.length - 1 || !canReorder}
                            className="grid h-7 w-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur transition hover:bg-black/70 disabled:opacity-30"
                            aria-label={`Mover la foto ${idx + 1} a la derecha`}
                          >
                            <ChevronRight size={13} />
                          </button>
                        </div>
                      </>
                    )}
                  <div className="absolute bottom-1.5 right-1.5 flex gap-1">
                    {!img.is_primary && (
                      <button
                        type="button"
                        onClick={() => saveOrder(moveToFront(ids, img.id), true)}
                        disabled={!canReorder}
                        className="grid h-7 w-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur transition hover:bg-black/70"
                        aria-label="Marcar como principal"
                      >
                        <Star size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setConfirmId(img.id)}
                      className="grid h-7 w-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur transition hover:bg-black/70"
                      aria-label="Eliminar foto"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  </>
                )
              )}
            </div>
          ))
        )}

        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={busy}
          className={cn(
            "flex aspect-square flex-col items-center justify-center gap-1.5 rounded-lg bg-muted text-muted-foreground transition hover:bg-secondary hover:text-foreground",
            busy && "opacity-60",
          )}
        >
          {busy ? <Spinner size={20} /> : <ImagePlus size={22} />}
          <span className="text-[11px] font-medium">Agregar</span>
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => onFiles(e.target.files)}
        />
      </div>
      <p className="mt-2.5 text-xs text-muted-foreground">
        Se convierten a WebP automáticamente para que pesen poco. La primera es la principal, la que se ve en el POS:
        arrastrá las fotos o usá las flechas para cambiar el orden.
      </p>
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>
    </div>
  );
}
