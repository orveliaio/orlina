import { lockCardApi } from "@/lib/api-application-cards";
import { withBodyCors } from "@/lib/cors";
export const dynamic = "force-dynamic";
export const POST = withBodyCors(async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return lockCardApi(req, (await params).id);
});
