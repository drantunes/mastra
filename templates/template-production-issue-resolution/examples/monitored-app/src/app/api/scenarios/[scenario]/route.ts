import { handleScenario } from '../../../../lib/application.mjs';
export const runtime = 'nodejs';
export async function POST(request: Request, context: { params: Promise<{ scenario: string }> }) {
  const { scenario } = await context.params;
  return handleScenario(request, scenario);
}
