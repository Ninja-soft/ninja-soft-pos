import { notFound } from "next/navigation";
import { getCourse } from "@/lib/school/courses";
import { CertificateView } from "@/components/school/CertificateView";

// Certificado de un curso aprobado (F15 · H69 · ADR-086).
export default async function CertificadoPage(props: { params: Promise<{ curso: string }> }) {
  const params = await props.params;
  const course = getCourse(params.curso);
  if (!course || !course.certificate) notFound();
  return <CertificateView courseKey={course.key} title={course.title} certificate={course.certificate} />;
}
