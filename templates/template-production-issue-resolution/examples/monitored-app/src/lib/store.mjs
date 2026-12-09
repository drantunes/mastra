import { createClient } from '@libsql/client';
import { randomUUID } from 'node:crypto';

/** @typedef {{ id: string, name: string, quantity: number, purchased: boolean }} Item */

export class InputError extends Error {}

/** @param {unknown} value */
export function validateItem(value) {
  if (!value || typeof value !== 'object' || !('name' in value) || !('quantity' in value)) {
    throw new InputError('Provide an item name and quantity.');
  }
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80) {
    throw new InputError('Use a name between 1 and 80 characters.');
  }
  if (
    typeof value.quantity !== 'number' ||
    !Number.isInteger(value.quantity) ||
    value.quantity < 1 ||
    value.quantity > 99
  ) {
    throw new InputError('Quantity must be a whole number from 1 to 99.');
  }
  return { name: value.name.trim(), quantity: value.quantity };
}

/** @param {{ url: string, authToken?: string }} config */
export function createStore(config) {
  const client = createClient(config);
  /** @type {Promise<unknown> | undefined} */
  let initialization;
  async function ready() {
    initialization ??= client
      .execute(`CREATE TABLE IF NOT EXISTS shopping_items (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, quantity INTEGER NOT NULL,
      purchased INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    )`)
      .catch(error => {
        initialization = undefined;
        throw error;
      });
    await initialization;
  }
  return {
    /** @returns {Promise<Item[]>} */
    async list() {
      await ready();
      const result = await client.execute(
        'SELECT id, name, quantity, purchased FROM shopping_items ORDER BY created_at, id',
      );
      return result.rows.map(row => ({
        id: String(row.id),
        name: String(row.name),
        quantity: Number(row.quantity),
        purchased: Boolean(row.purchased),
      }));
    },
    /** @param {unknown} input @returns {Promise<Item>} */
    async add(input) {
      const item = { id: randomUUID(), ...validateItem(input), purchased: false };
      await ready();
      await client.execute({
        sql: 'INSERT INTO shopping_items (id, name, quantity, purchased, created_at) VALUES (?, ?, ?, 0, ?)',
        args: [item.id, item.name, item.quantity, Date.now()],
      });
      return item;
    },
    /** @param {string} id @param {unknown} input */
    async update(id, input) {
      if (!input || typeof input !== 'object' || !('purchased' in input) || typeof input.purchased !== 'boolean') {
        throw new InputError('Provide a boolean purchase status.');
      }
      await ready();
      const result = await client.execute({
        sql: 'UPDATE shopping_items SET purchased = ? WHERE id = ?',
        args: [Number(input.purchased), id],
      });
      return result.rowsAffected > 0;
    },
    /** @param {string} id */
    async remove(id) {
      await ready();
      const result = await client.execute({ sql: 'DELETE FROM shopping_items WHERE id = ?', args: [id] });
      return result.rowsAffected > 0;
    },
    close() {
      client.close();
    },
  };
}
