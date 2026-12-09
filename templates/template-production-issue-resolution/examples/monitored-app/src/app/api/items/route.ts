import { getStore } from '../../../lib/application.mjs';
import { json, readJson, inputFailure } from '../../../lib/http.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET() {
  return json({ items: await getStore().list() });
}
export async function POST(request: Request) {
  try {
    return json({ item: await getStore().add(await readJson(request)) }, 201);
  } catch (error) {
    const failure = inputFailure(error);
    if (failure) return failure;
    throw error;
  }
}
