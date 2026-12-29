import { budgetPlanApi } from "@/lib/api-application-cards";
import { withBodyCors } from "@/lib/cors";
export const dynamic = "force-dynamic";
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return budgetPlanApi(req, (await params).id);
}
export const PATCH = withBodyCors(async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return budgetPlanApi(req, (await params).id);
});
