// Pantalla "Acerca de" (PRD-64 · ADR-194): historial de versiones para el
// cliente (lib/releases/history.ts) y la carga desde `release:prepare`.
import { describe, expect, it } from "vitest";
import pkg from "@/package.json";
import history from "@/lib/releases/history.json";
import {
  RELEASES,
  changesLabel,
  compareVersions,
  environmentInfo,
  formatPublishedAt,
  formatReleaseDate,
  releaseTimeline,
  sortReleases,
  technicalRecordUrl,
  type ReleaseEntry,
} from "@/lib/releases/history";
import { addReleaseNote, localTime, parseNotesFile, technicalLeak } from "@/scripts/release.mjs";

const entry = (version: string, changes = ["Algo nuevo."], date = "2026-12-01"): ReleaseEntry => ({
  version,
  date,
  time: null,
  title: `Versión ${version}`,
  changes,
});

describe("historial de versiones", () => {
  it("ordena de la más nueva a la más vieja por semver (no por texto)", () => {
    const list = [entry("0.2.9"), entry("0.10.0"), entry("0.2.10"), entry("0.1.0")];
    expect(sortReleases(list).map((r) => r.version)).toEqual(["0.10.0", "0.2.10", "0.2.9", "0.1.0"]);
    expect(list[0]?.version).toBe("0.2.9"); // no muta
    expect(compareVersions("1.0.0", "0.99.99")).toBe(1);
  });

  it("la versión actual es la de package.json y es la primera del historial", () => {
    const tl = releaseTimeline();
    expect(tl[0]?.version).toBe(pkg.version);
    expect(tl[0]?.isCurrent).toBe(true);
    expect(tl.filter((r) => r.isCurrent)).toHaveLength(1);
  });

  it("marca la actual y oculta las que todavía no se desplegaron", () => {
    const tl = releaseTimeline([entry("0.2.0"), entry("0.2.2"), entry("0.2.1")], "0.2.1");
    expect(tl.map((r) => [r.version, r.isCurrent])).toEqual([
      ["0.2.1", true],
      ["0.2.0", false],
    ]);
  });

  it("cuenta los cambios de cada versión", () => {
    const [r] = releaseTimeline([entry("0.3.0", ["Uno.", "Dos.", "Tres."])], "0.3.0");
    expect(r?.changeCount).toBe(3);
    expect(changesLabel(3)).toBe("3 cambios");
    expect(changesLabel(1)).toBe("1 cambio");
  });

  it("el historial versionado está ordenado, sin repetidos y con notas para el cliente", () => {
    expect(RELEASES.map((r) => r.version)).toEqual(sortReleases(RELEASES).map((r) => r.version));
    expect(new Set(RELEASES.map((r) => r.version)).size).toBe(RELEASES.length);
    expect(RELEASES.map((r) => r.version)).toEqual(expect.arrayContaining(["0.1.0", "0.2.0"]));
    for (const r of RELEASES) {
      expect(r.title.trim()).not.toBe("");
      expect(r.changes.length).toBeGreaterThan(0);
      for (const s of [r.title, ...r.changes]) expect(technicalLeak(s), s).toBeNull();
    }
  });

  it("fechas en hora de Argentina, sin convertir zona", () => {
    expect(formatReleaseDate("2026-11-18")).toBe("18 nov 2026");
    expect(formatReleaseDate("2026-01-05")).toBe("5 ene 2026");
    expect(formatPublishedAt({ date: "2026-11-18", time: "14:30" })).toBe("18/11/2026 14:30 hs");
    expect(formatPublishedAt({ date: "2026-11-18", time: null })).toBe("18/11/2026");
    expect(formatPublishedAt(null)).toBeNull();
  });

  it("ambiente legible y registro técnico sólo desde 0.2.0", () => {
    expect(environmentInfo("production")).toEqual({ label: "Producción", tone: "success" });
    expect(environmentInfo("preview").label).toBe("Prueba");
    expect(environmentInfo("development").label).toBe("Desarrollo");
    expect(environmentInfo("").label).toBe("Desconocido");
    expect(technicalRecordUrl("0.1.0")).toBeNull();
    expect(technicalRecordUrl("0.2.1")).toBe("https://github.com/Ninja-soft/ninja-soft-pos/blob/main/docs/releases/v0.2.1.md");
  });
});

describe("release:prepare · notas para el cliente", () => {
  const base = JSON.stringify(history, null, 2);

  it("agrega la versión arriba, con fecha, hora, título y cambios", () => {
    const out = addReleaseNote(base, {
      version: "9.9.9",
      date: "2026-12-26",
      time: "18:05",
      title: "  Cobros más rápidos ",
      changes: ["Cobrás con QR en un toque.", "  ", "Tickets más claros."],
    });
    expect(out.endsWith("\n")).toBe(true);
    const list = JSON.parse(out) as ReleaseEntry[];
    expect(list[0]).toEqual({
      version: "9.9.9",
      date: "2026-12-26",
      time: "18:05",
      title: "Cobros más rápidos",
      changes: ["Cobrás con QR en un toque.", "Tickets más claros."],
    });
    expect(list.slice(1)).toEqual(history);
  });

  it("arranca un historial vacío y ordena aunque la versión sea vieja", () => {
    const one = addReleaseNote("", { version: "0.3.0", date: "2026-12-01", title: "A", changes: ["x"] });
    const two = JSON.parse(addReleaseNote(one, { version: "0.2.5", date: "2026-11-30", title: "B", changes: ["y"] }));
    expect(two.map((r: ReleaseEntry) => r.version)).toEqual(["0.3.0", "0.2.5"]);
    expect(two[1].time).toBeNull();
  });

  it("rechaza notas incompletas, repetidas o con datos inválidos", () => {
    const ok = { version: "9.9.9", date: "2026-12-26", title: "T", changes: ["c"] };
    expect(() => addReleaseNote(base, { ...ok, title: " " })).toThrow(/título/);
    expect(() => addReleaseNote(base, { ...ok, changes: [" "] })).toThrow(/cambios/);
    expect(() => addReleaseNote(base, { ...ok, version: "0.2.0" })).toThrow(/ya tiene/);
    expect(() => addReleaseNote(base, { ...ok, version: "1.0" })).toThrow(/versión inválida/);
    expect(() => addReleaseNote(base, { ...ok, date: "26/12/2026" })).toThrow(/fecha/);
    expect(() => addReleaseNote(base, { ...ok, time: "25:00" })).toThrow(/hora/);
  });

  it("rechaza lenguaje técnico: tareas, migraciones, Edge Functions y backticks", () => {
    const ok = { version: "9.9.9", date: "2026-12-26", title: "T" };
    for (const bad of [
      "Arreglo del cobro (SEC-43)",
      "Nueva migración de cupones",
      "Se redesplegó la Edge Function de pagos",
      "Columna `deleted_at` en ventas",
    ]) {
      expect(() => addReleaseNote(base, { ...ok, changes: [bad] }), bad).toThrow(/nota para el cliente/);
    }
    expect(technicalLeak("Facturación con ARCA más simple")).toBeNull();
  });

  it("lee las notas de un archivo markdown", () => {
    expect(parseNotesFile("# Cobros más rápidos\n\n- Uno\r\n* Dos\ntexto suelto\n- Tres")).toEqual({
      title: "Cobros más rápidos",
      changes: ["Uno", "Dos", "Tres"],
    });
  });

  it("hora local de Argentina (HH:MM)", () => {
    // 2026-11-18 01:30 UTC = 22:30 del 17 en Buenos Aires.
    expect(localTime(new Date("2026-11-18T01:30:00Z"))).toBe("22:30");
  });
});
