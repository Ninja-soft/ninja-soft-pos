// PLT-06 (ADR-331): reordenar las fotos del producto con drag & drop (pointer
// events) y con los botones ← → (teclado). El servidor simulado aplica la RPC
// product_images_reorder igual que la real: sort 0..n-1, la primera queda
// principal y pasa a products.image_url.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const PRODUCT = "7d2f0a1e-3b4c-4d5e-8f6a-1b2c3d4e5f60";
type Row = { id: string; path: string; url: string; is_primary: boolean; sort: number };
const server: { images: Row[]; image_url: string | null } = { images: [], image_url: null };

function seed() {
  server.images = ["f1", "f2", "f3"].map((id, i) => ({
    id,
    path: `t/p/${id}_900.webp`,
    url: `https://x.supabase.co/storage/v1/object/public/product-images/t/p/${id}_900.webp`,
    is_primary: i === 0,
    sort: i,
  }));
  server.image_url = server.images[0]!.url;
}

const rpc = vi.fn(async (fn: string, args: { p_product_id: string; p_image_ids: string[] }) => {
  if (fn !== "product_images_reorder" || args.p_product_id !== PRODUCT) {
    return { data: null, error: { message: "unknown" } };
  }
  args.p_image_ids.forEach((id, i) => {
    const r = server.images.find((x) => x.id === id)!;
    r.sort = i;
    r.is_primary = i === 0;
  });
  server.image_url = server.images.find((x) => x.id === args.p_image_ids[0])!.url;
  return { data: { image_url: server.image_url, order: args.p_image_ids }, error: null };
});

const query = {
  select: () => query,
  eq: () => query,
  is: () => query,
  order: async () => ({
    data: server.images
      .slice()
      .sort((a, b) => a.sort - b.sort)
      .map(({ sort: _s, ...r }) => ({ ...r, thumb_path: null, card_path: null })),
    error: null,
  }),
};
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ rpc, from: () => query }) }));

import { ProductImages } from "@/components/products/ProductImages";

function renderGallery() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ProductImages productId={PRODUCT} tenantId="t" />
    </QueryClientProvider>,
  );
}

const photoIds = () => screen.getAllByTestId("product-photo").map((el) => el.getAttribute("data-photo-id"));
const sorts = () =>
  server.images
    .slice()
    .sort((a, b) => a.sort - b.sort)
    .map((r) => `${r.id}:${r.sort}`);

beforeEach(() => {
  seed();
  rpc.mockClear();
  toast.mockClear();
});

describe("PLT-06 · reordenar fotos del producto", () => {
  it("arrastrar la foto 3 al lugar 1 deja sort 0,1,2 y actualiza image_url", async () => {
    renderGallery();
    await waitFor(() => expect(photoIds()).toEqual(["f1", "f2", "f3"]));
    const third = screen.getAllByTestId("product-photo")[2];
    // jsdom no calcula layout: bajo el puntero está lo que ocupa el lugar 1.
    const efp = vi.fn(() => screen.getAllByTestId("product-photo")[0]!);
    Object.defineProperty(document, "elementFromPoint", { value: efp, configurable: true });

    fireEvent.pointerDown(third!, { clientX: 300, clientY: 50, button: 0, pointerId: 1 });
    fireEvent.pointerMove(third!, { clientX: 200, clientY: 50, pointerId: 1 });
    fireEvent.pointerMove(third!, { clientX: 20, clientY: 50, pointerId: 1 });
    // Vista previa mientras arrastra, antes de soltar no guarda.
    expect(photoIds()).toEqual(["f3", "f1", "f2"]);
    expect(rpc).not.toHaveBeenCalled();
    fireEvent.pointerUp(third!, { clientX: 20, clientY: 50, pointerId: 1 });

    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
    expect(rpc).toHaveBeenCalledWith("product_images_reorder", {
      p_product_id: PRODUCT,
      p_image_ids: ["f3", "f1", "f2"],
    });
    expect(sorts()).toEqual(["f3:0", "f1:1", "f2:2"]);
    expect(server.image_url).toContain("f3_900.webp");
    expect(server.images.find((r) => r.id === "f3")!.is_primary).toBe(true);
    await waitFor(() => expect(photoIds()).toEqual(["f3", "f1", "f2"]));
    expect(screen.getAllByTestId("product-photo")[0]).toHaveTextContent("Principal");
  });

  it("un click sin arrastre no reordena", async () => {
    renderGallery();
    await waitFor(() => expect(photoIds()).toEqual(["f1", "f2", "f3"]));
    const third = screen.getAllByTestId("product-photo")[2]!;
    fireEvent.pointerDown(third, { clientX: 300, clientY: 50, button: 0, pointerId: 1 });
    fireEvent.pointerUp(third, { clientX: 301, clientY: 51, pointerId: 1 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("alternativa con teclado: las flechas mueven una posición", async () => {
    renderGallery();
    await waitFor(() => expect(photoIds()).toEqual(["f1", "f2", "f3"]));
    expect(screen.getByRole("button", { name: "Mover la foto 1 a la izquierda" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Mover la foto 3 a la derecha" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Mover la foto 2 a la izquierda" }));
    await waitFor(() => expect(sorts()).toEqual(["f2:0", "f1:1", "f3:2"]));
    expect(server.image_url).toContain("f2_900.webp");
    expect(screen.getByText(/Foto movida al lugar 1 de 3, ahora es la principal/)).toBeInTheDocument();

    await waitFor(() => expect(photoIds()).toEqual(["f2", "f1", "f3"]));
    fireEvent.click(screen.getByRole("button", { name: "Mover la foto 2 a la derecha" }));
    await waitFor(() => expect(sorts()).toEqual(["f2:0", "f3:1", "f1:2"]));
    expect(server.image_url).toContain("f2_900.webp");
  });

  it("la estrella lleva la foto al primer lugar con la misma RPC", async () => {
    renderGallery();
    await waitFor(() => expect(photoIds()).toEqual(["f1", "f2", "f3"]));
    fireEvent.click(screen.getAllByRole("button", { name: "Marcar como principal" })[1]!);
    await waitFor(() => expect(sorts()).toEqual(["f3:0", "f1:1", "f2:2"]));
    expect(server.image_url).toContain("f3_900.webp");
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Foto principal actualizada" }));
  });
});
