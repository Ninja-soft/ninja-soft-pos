// PLT-06 (ADR-331): helpers puros del orden de la galería.
import { describe, expect, it } from "vitest";
import { moveItem, moveToFront, sameOrder } from "@/lib/products/imageOrder";

describe("moveItem", () => {
  it("mueve la 3 al lugar 1", () => {
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
  });
  it("mueve hacia adelante y no muta la original", () => {
    const list = ["a", "b", "c", "d"];
    expect(moveItem(list, 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(list).toEqual(["a", "b", "c", "d"]);
  });
  it("acota el destino y tolera índices inválidos", () => {
    expect(moveItem(["a", "b"], 0, 9)).toEqual(["b", "a"]);
    expect(moveItem(["a", "b"], 5, 0)).toEqual(["a", "b"]);
    expect(moveItem(["a", "b"], 1, 1)).toEqual(["a", "b"]);
  });
});

describe("moveToFront / sameOrder", () => {
  it("lleva el id al primer lugar", () => {
    expect(moveToFront(["a", "b", "c"], "b")).toEqual(["b", "a", "c"]);
    expect(moveToFront(["a", "b"], "z")).toEqual(["a", "b"]);
  });
  it("compara órdenes", () => {
    expect(sameOrder(["a", "b"], ["a", "b"])).toBe(true);
    expect(sameOrder(["a", "b"], ["b", "a"])).toBe(false);
    expect(sameOrder(["a"], ["a", "b"])).toBe(false);
  });
});
