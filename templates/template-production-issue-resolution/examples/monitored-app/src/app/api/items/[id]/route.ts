import { getStore } from '../../../../lib/application.mjs';
import { json, readJson, inputFailure } from '../../../../lib/http.mjs';

type Context = { params: Promise<{ id: string }> };
export const runtime = 'nodejs';
export async function PATCH(request: Request, context: Context) {
  const { id } = await context.params;
  try {
    const found = await getStore().update(id, await readJson(request));
    return found ? json({ updated: true }) : json({ error: 'Item not found.' }, 404);
  } catch (error) {
    const failure = inputFailure(error);
    if (failure) return failure;
    throw error;
  }
}
export async function DELETE(_request: Request, context: Context) {
  const { id } = await context.params;
  const found = await getStore().remove(id);
  return found ? json({ removed: true }) : json({ error: 'Item not found.' }, 404);
}
