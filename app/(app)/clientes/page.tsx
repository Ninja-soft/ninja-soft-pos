"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BadgeCheck, Cake, Clock, Download, Gift, Pencil, Plus, QrCode, Search, Trash2, Upload, UserRound, Wallet } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Eyebrow, Display } from "@/components/ui/Typography";
import { headerActionsRow } from "@/components/ui/PageHeader";
import { InfoHint } from "@/components/ui/InfoHint";
import { useToast } from "@/components/ui/Toast";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Pagination } from "@/components/ui/Pagination";
import { GatedButton } from "@/components/saas/GatedAction";
import { CustomerFormModal } from "@/components/customers/CustomerFormModal";
import { CustomerHistoryModal } from "@/components/customers/CustomerHistoryModal";
import { CustomerQrModal } from "@/components/customers/CustomerQrModal";
import { BirthdaysModal } from "@/components/customers/BirthdaysModal";
import { MembershipsDueModal } from "@/components/customers/MembershipsDueModal";
import { ImportCustomersModal } from "@/components/customers/ImportCustomersModal";
import { useCustomersPaged, useCustomerMutations } from "@/modules/customers/hooks";
import {
  DOC_TYPE_LABELS,
  IVA_LABELS,
} from "@/modules/customers/schemas";
import type { Customer } from "@/modules/customers/api";
import { usePageSize } from "@/hooks/usePageSize";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { createClient } from "@/lib/supabase/client";
import { exportXlsx } from "@/lib/utils/xlsx";
import { CUSTOMER_IMPORT_COLUMNS } from "@/modules/customers/import";
import { NoData } from "@/components/ui/NoData";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { errorDescription } from "@/lib/permissions/errors";
import { useRolePermissions } from "@/lib/permissions/useRole";
import { RoleButton, RoleIconButton } from "@/components/permissions/RoleGate";

export default function ClientesPage() {
  const { toast } = useToast();
  // Permisos por rol (ADR-071): el cajero da de alta y edita, no da de baja;
  // solo lectura no escribe.
  const perms = useRolePermissions();
  const deniedCreate = perms.denied("customers:create");
  const deniedUpdate = perms.denied("customers:update");
  const deniedDelete = perms.denied("customers:delete");
  const router = useRouter();
  const pageSize = usePageSize();
  const [search, setSearch] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [bdayOpen, setBdayOpen] = useState(false);
  const [membershipsOpen, setMembershipsOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Customer | null>(null);
  const [historyCustomer, setHistoryCustomer] = useState<Customer | null>(null);
  const [qrCustomer, setQrCustomer] = useState<Customer | null>(null);
  const [delTarget, setDelTarget] = useState<Customer | null>(null);
  const debouncedSearch = useDebouncedValue(search, 350);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, pageSize]);

  const { data, isLoading, isError, isPlaceholderData, refetch } = useCustomersPaged({
    page,
    pageSize,
    search: debouncedSearch,
  });
  const customers = data?.rows ?? [];
  const total = data?.total ?? 0;
  const { remove } = useCustomerMutations();

  async function exportBase() {
    const supabase = createClient();
    const { data } = await supabase
      .from("customers")
      .select("name, document_type, document_number, iva_condition, email, phone, address, notes")
      .is("deleted_at", null)
      .order("name", { ascending: true });
    // Etiquetas legibles (DNI, Consumidor Final). El import acepta tanto la
    // etiqueta como el código, así que la base exportada se puede reimportar.
    await exportXlsx("clientes", [
      {
        name: "Clientes",
        title: "Base de clientes • NinjaPos",
        columns: CUSTOMER_IMPORT_COLUMNS,
        rows: (data ?? []).map((c) => ({
          name: c.name,
          document_type: c.document_type
            ? (DOC_TYPE_LABELS[c.document_type as keyof typeof DOC_TYPE_LABELS] ??
              c.document_type)
            : "",
          document_number: c.document_number ?? "",
          iva_condition: c.iva_condition
            ? (IVA_LABELS[c.iva_condition as keyof typeof IVA_LABELS] ??
              c.iva_condition)
            : "",
          email: c.email ?? "",
          phone: c.phone ?? "",
          address: c.address ?? "",
          notes: c.notes ?? "",
        })),
      },
    ]);
  }

  async function confirmDelete() {
    if (!delTarget) return;
    try {
      await remove.mutateAsync(delTarget.id);
      setDelTarget(null);
      toast({ title: "Cliente eliminado", variant: "success" });
    } catch (e) {
      toast({ title: "No se pudo eliminar", description: errorDescription(e), variant: "error" });
    }
  }

  return (
    <>
<div className="mx-auto max-w-6xl px-6 py-8">
        <div className="flex flex-col gap-4">
          <div className="min-w-0">
            <Eyebrow>Clientes</Eyebrow>
            <Display className="mt-3 flex items-center gap-2 break-words text-3xl md:text-4xl">
              Clientes
              <InfoHint section="clientes" size={18} />
            </Display>
          </div>
          <div className={headerActionsRow}>
            <GatedButton
              feature="export_xlsx"
              featureLabel="Exportar a Excel"
              variant="secondary"
              className="shrink-0"
              onClick={exportBase}
            >
              <Download size={16} /> Exportar XLSX
            </GatedButton>
            {deniedCreate ? (
              <RoleButton denied={deniedCreate} variant="secondary" className="shrink-0">
                <Upload size={16} /> Importar XLSX
              </RoleButton>
            ) : (
              <GatedButton
                feature="importacion_excel"
                featureLabel="Importación desde Excel"
                variant="secondary"
                className="shrink-0"
                onClick={() => setImportOpen(true)}
              >
                <Upload size={16} /> Importar XLSX
              </GatedButton>
            )}
            <GatedButton
              feature="cuenta_corriente"
              featureLabel="Cuenta corriente"
              variant="secondary"
              className="shrink-0"
              onClick={() => router.push("/clientes/cuentas")}
            >
              <Wallet size={16} /> Cuentas corrientes
            </GatedButton>
            <GatedButton
              feature="gift_cards"
              featureLabel="Gift cards"
              variant="secondary"
              className="shrink-0"
              onClick={() => router.push("/clientes/gift-cards")}
            >
              <Gift size={16} /> Gift cards
            </GatedButton>
            {/* PRD-30: membresías por vencer (candado + upsell sin la feature). */}
            <GatedButton
              feature="membresias"
              featureLabel="Membresías"
              variant="secondary"
              className="shrink-0"
              onClick={() => setMembershipsOpen(true)}
            >
              <BadgeCheck size={16} /> Membresías
            </GatedButton>
            <Button variant="secondary" className="shrink-0" onClick={() => setBdayOpen(true)}>
              <Cake size={16} /> Cumpleaños
            </Button>
            <RoleButton
              denied={deniedCreate}
              className="shrink-0"
              onClick={() => {
                setSelected(null);
                setFormOpen(true);
              }}
            >
              <Plus size={16} /> Nuevo cliente
            </RoleButton>
          </div>
        </div>

        <div className="relative mt-6 max-w-md">
          <Search
            size={16}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar por nombre o documento…"
            className="h-11 w-full rounded-lg border border-input bg-background pl-9 pr-4 text-sm text-foreground outline-none focus:border-ninja-flameSoft focus:ring-4 focus:ring-ninja-flameSoft/15"
          />
        </div>

        <div className="mt-6 overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="bg-muted text-left text-xs uppercase tracking-[0.14em] text-muted-foreground">
              <tr>
                <th className="px-4 py-3">Nombre</th>
                <th className="px-4 py-3">Documento</th>
                <th className="px-4 py-3">IVA</th>
                <th className="px-4 py-3">Teléfono</th>
                <th className="px-4 py-3 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border text-foreground">
              {isLoading && (
                <tr>
                  <td colSpan={5}>
                    <SpinnerBlock label="Cargando clientes" />
                  </td>
                </tr>
              )}
              {isError && !isLoading && (
                <tr>
                  <td colSpan={5} className="px-4 py-10 text-center text-danger">
                    Error al cargar.{" "}
                    <button onClick={() => refetch()} className="underline">
                      Reintentar
                    </button>
                  </td>
                </tr>
              )}
              {!isLoading && !isError && customers.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-10 text-center text-muted-foreground">
                    {search ? "Sin resultados para la búsqueda." : "Sin clientes. Creá el primero."}
                  </td>
                </tr>
              )}
              {customers.map((c) => (
                <tr key={c.id} className="transition hover:bg-muted/40">
                  <td className="px-4 py-3 font-medium text-foreground">
                    <Link href={`/clientes/${c.id}`} className="hover:text-ninja-flameSoft hover:underline">
                      {c.name}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {c.document_type
                      ? `${DOC_TYPE_LABELS[c.document_type as keyof typeof DOC_TYPE_LABELS] ?? c.document_type} ${c.document_number ?? ""}`
                      : <NoData />}
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {c.iva_condition
                      ? (IVA_LABELS[c.iva_condition as keyof typeof IVA_LABELS] ??
                        c.iva_condition)
                      : <NoData />}
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">{c.phone ?? <NoData />}</td>
                  <td className="px-4 py-3">
                    <div className="flex justify-end gap-1">
                      <Link
                        href={`/clientes/${c.id}`}
                        title="Ficha completa"
                        className="rounded-md p-2 text-muted-foreground transition hover:bg-muted hover:text-ninja-flameSoft"
                      >
                        <UserRound size={16} />
                      </Link>
                      <button
                        onClick={() => setHistoryCustomer(c)}
                        title="Historial"
                        className="rounded-md p-2 text-muted-foreground transition hover:bg-muted hover:text-ninja-flameSoft"
                      >
                        <Clock size={16} />
                      </button>
                      <RoleIconButton
                        denied={deniedUpdate}
                        onClick={() => setQrCustomer(c)}
                        title="Credencial QR"
                        className="rounded-md p-2 text-muted-foreground transition hover:bg-muted hover:text-ninja-flameSoft"
                      >
                        <QrCode size={16} />
                      </RoleIconButton>
                      <RoleIconButton
                        denied={deniedUpdate}
                        onClick={() => {
                          setSelected(c);
                          setFormOpen(true);
                        }}
                        title="Editar"
                        className="rounded-md p-2 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                      >
                        <Pencil size={16} />
                      </RoleIconButton>
                      <RoleIconButton
                        denied={deniedDelete}
                        onClick={() => setDelTarget(c)}
                        title="Eliminar"
                        className="rounded-md p-2 text-muted-foreground transition hover:bg-red-400/15 hover:text-danger"
                      >
                        <Trash2 size={16} />
                      </RoleIconButton>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <Pagination
          page={page}
          pageSize={pageSize}
          total={total}
          onPageChange={setPage}
          loading={isPlaceholderData}
        />
      </div>

      <CustomerFormModal
        open={formOpen}
        onOpenChange={setFormOpen}
        customer={selected}
      />
      <ImportCustomersModal open={importOpen} onOpenChange={setImportOpen} />
      <BirthdaysModal open={bdayOpen} onOpenChange={setBdayOpen} />
      <MembershipsDueModal open={membershipsOpen} onOpenChange={setMembershipsOpen} />
      <CustomerHistoryModal
        open={historyCustomer !== null}
        onOpenChange={(o) => !o && setHistoryCustomer(null)}
        customer={historyCustomer}
      />
      {qrCustomer && (
        <CustomerQrModal
          customer={{ id: qrCustomer.id, name: qrCustomer.name }}
          onOpenChange={(o) => !o && setQrCustomer(null)}
        />
      )}
      <ConfirmDialog
        open={delTarget !== null}
        onOpenChange={(o) => !o && setDelTarget(null)}
        title="Eliminar cliente"
        description={delTarget ? `Se elimina "${delTarget.name}".` : ""}
        confirmLabel="Eliminar"
        danger
        loading={remove.isPending}
        onConfirm={confirmDelete}
      />
    </>
  );
}
