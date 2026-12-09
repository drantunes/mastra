import { getStore } from '../lib/application.mjs';
import ShoppingList from './shopping-list';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export default async function Page() {
  const items = await getStore().list();
  return <ShoppingList initialItems={items} />;
}
