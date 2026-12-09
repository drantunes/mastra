import { timingSafeEqual } from 'node:crypto';
import { supplierResponse } from '../../../scenarios/external-dependency.mjs';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  const token = process.env.DEMO_SUPPLIER_TOKEN;
  if (
    process.env.DEMO_SCENARIOS_ENABLED !== 'true' ||
    !token ||
    Buffer.byteLength(token) < 32 ||
    token === process.env.DEMO_OPERATOR_TOKEN
  )
    return new Response(null, { status: 404 });
  const actual = Buffer.from(request.headers.get('authorization') || '');
  const expected = Buffer.from(`Bearer ${token}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    return new Response(null, { status: 401 });
  return supplierResponse(process.env.DEMO_SUPPLIER_AVAILABLE === 'true');
}
