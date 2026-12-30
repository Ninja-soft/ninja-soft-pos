// OPS-37: panel de crons (/internal/ops/crons). Badges por estado (rojo por
// fallo en la última hora o trabado, ámbar por fallos en 24 h, pausado), nota
// de los jobs http y el panel con el hook mockeado.
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { parseJobRuns, type CronJobStatus } from "@/lib/internal/cronStatus";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const job = (over: Partial<CronJobStatus>): CronJobStatus => ({
  jobid: 1,
  jobname: "x",
  schedule: "*/5 * * * *",
  active: true,
  kind: "sql",
  lastStart: ago(2 * MIN),
  lastEnd: ago(2 * MIN - 800),
  lastStatus: "succeeded",
  lastMessage: null,
  failures1h: 0,
  failures24h: 0,
  failures7d: 0,
  runs7d: 2016,
  ...over,
});

const JOBS: CronJobStatus[] = [
  job({ jobid: 1, jobname: "ok-job" }),
  job({ jobid: 2, jobname: "failed-1h", failures1h: 1, failures24h: 2, failures7d: 5, lastStatus: "failed", lastMessage: "ERROR: boom" }),
  job({ jobid: 3, jobname: "stale-job", lastStart: ago(30 * MIN) }),
  job({ jobid: 4, jobname: "amber-job", failures24h: 1, failures7d: 1 }),
  job({ jobid: 5, jobname: "paused-job", active: false, failures1h: 3 }),
  job({ jobid: 6, jobname: "http-job", kind: "http" }),
  job({ jobid: 7, jobname: "monthly-job", schedule: "0 3 1 * *", lastStart: ago(20 * 24 * 60 * MIN) }),
];

// OPS-38: lo que contestó la Edge (internal_job_runs_last).
const RUNS = parseJobRuns([
  {
    job_name: "edge-job",
    started_at: ago(MIN),
    duration_ms: 1234,
    status: "failed",
    http_status: 200,
    processed: 10,
    failed: 2,
    error: null,
    errors_24h: 3,
    runs_24h: 288,
  },
  { job_name: "ok-job", started_at: ago(MIN), duration_ms: 5, status: "error", http_status: 500, processed: null, failed: null, error: "x", errors_24h: 1, runs_24h: 1 },
]);

let hookState: Record<string, unknown> = {};
vi.mock("@/modules/internal/opsHooks", () => ({
  useCronStatus: () => ({
    data: JOBS,
    error: null,
    isLoading: false,
    isFetching: false,
    refetch: vi.fn(),
    dataUpdatedAt: NOW,
    ...hookState,
  }),
  useJobRuns: () => ({ data: RUNS, refetch: vi.fn() }),
}));

import { CronStatusPanel, CronStatusTable } from "@/components/internal/ops/CronStatusPanel";

function row(name: string) {
  const r = screen.getAllByTestId("cron-row").find((el) => el.textContent?.includes(name));
  if (!r) throw new Error(`sin fila ${name}`);
  return r;
}

describe("CronStatusTable", () => {
  it("badges por estado", () => {
    render(<CronStatusTable jobs={JOBS} nowMs={NOW} />);
    expect(row("ok-job").dataset.level).toBe("ok");
    expect(within(row("ok-job")).getByText("Al día")).toBeInTheDocument();

    expect(row("failed-1h").dataset.level).toBe("danger");
    expect(within(row("failed-1h")).getByText("Falló en la última hora")).toBeInTheDocument();
    expect(within(row("failed-1h")).getByText("ERROR: boom")).toBeInTheDocument();

    expect(row("stale-job").dataset.level).toBe("danger");
    expect(within(row("stale-job")).getByText("Trabado")).toBeInTheDocument();

    expect(row("amber-job").dataset.level).toBe("warning");
    expect(within(row("amber-job")).getByText("Fallos en 24 h")).toBeInTheDocument();

    expect(row("paused-job").dataset.level).toBe("paused");
    expect(within(row("paused-job")).getByText("Pausado")).toBeInTheDocument();
    expect(within(row("paused-job")).queryByText("Falló en la última hora")).toBeNull();

    // Schedule mensual (no simple): sin aviso de trabado aunque haga 20 días.
    expect(row("monthly-job").dataset.level).toBe("ok");
  });

  it("nota de los jobs http: OK = encolado", () => {
    render(<CronStatusTable jobs={JOBS} nowMs={NOW} />);
    expect(within(row("http-job")).getByTestId("cron-http-note")).toHaveTextContent(/encolado/);
    expect(within(row("ok-job")).queryByTestId("cron-http-note")).toBeNull();
  });

  it("OPS-38: línea Edge con el resultado en los jobs http (y sin la nota de encolado)", () => {
    const jobs = [...JOBS, job({ jobid: 8, jobname: "edge-job", kind: "http" })];
    render(<CronStatusTable jobs={jobs} nowMs={NOW} runs={RUNS} />);
    const edge = within(row("edge-job")).getByTestId("cron-edge-run");
    expect(edge.dataset.status).toBe("failed");
    expect(edge).toHaveTextContent("Con fallos");
    expect(edge).toHaveTextContent("10 procesados · 2 fallidos · 1,2 s");
    expect(edge).toHaveTextContent("3 de 288 corridas con error o fallos en 24 h");
    expect(within(row("edge-job")).queryByTestId("cron-http-note")).toBeNull();
    // Un job sql no muestra la línea aunque haya una fila con su nombre.
    expect(within(row("ok-job")).queryByTestId("cron-edge-run")).toBeNull();
    // Un job http sin datos de la Edge conserva la nota.
    expect(within(row("http-job")).getByTestId("cron-http-note")).toBeInTheDocument();
  });

  it("parseJobRuns ignora filas sin nombre y normaliza el status", () => {
    const m = parseJobRuns([{ job_name: "a", status: "raro", duration_ms: "7" }, { status: "ok" }, null]);
    expect(m.size).toBe(1);
    expect(m.get("a")).toMatchObject({ status: "ok", durationMs: 7, processed: null, failed: null, errors24h: 0 });
    expect(parseJobRuns(null).size).toBe(0);
  });

  it("muestra el hueco máximo del schedule", () => {
    render(<CronStatusTable jobs={[job({ jobname: "nightly", schedule: "3-58/5 5-8 * * *" })]} nowMs={NOW} />);
    expect(row("nightly")).toHaveTextContent("hasta 20,1 h entre corridas");
  });

  it("sin jobs", () => {
    render(<CronStatusTable jobs={[]} nowMs={NOW} />);
    expect(screen.getByText("No hay jobs de pg_cron")).toBeInTheDocument();
  });
});

describe("CronStatusPanel", () => {
  it("resume rojos y ámbar, y no tiene acciones de escritura", () => {
    hookState = {};
    render(<CronStatusPanel />);
    expect(screen.getByText("Jobs http: OK no es éxito")).toBeInTheDocument();
    // failed-1h + stale-job en rojo; amber-job en ámbar.
    expect(screen.getByTestId("cron-red-count")).toHaveTextContent("2");
    expect(screen.getByTestId("cron-amber-count")).toHaveTextContent("1");
    expect(screen.getByRole("button", { name: /Actualizar/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /pausar|editar|borrar/i })).toBeNull();
  });

  it("error de la RPC", () => {
    hookState = { data: undefined, error: new Error("forbidden") };
    render(<CronStatusPanel />);
    expect(screen.getByText("No se pudo leer el estado de los crons")).toBeInTheDocument();
    expect(screen.getByText("forbidden")).toBeInTheDocument();
    hookState = {};
  });
});
