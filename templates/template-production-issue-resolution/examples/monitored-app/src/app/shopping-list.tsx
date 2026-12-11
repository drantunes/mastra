'use client';

import { useState, type FormEvent } from 'react';
import type { Item } from '../lib/store.mjs';

export default function ShoppingList({ initialItems }: { initialItems: Item[] }) {
  const [items, setItems] = useState(initialItems);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const remaining = items.filter(item => !item.purchased).length;

  async function refreshItems() {
    try {
      const response = await fetch('/api/items', { cache: 'no-store' });
      if (!response.ok) throw new Error('List unavailable');
      const data = await response.json();
      setItems(data.items);
      setNeedsRefresh(false);
      setMessage('');
    } catch {
      setNeedsRefresh(true);
      setMessage('Your change was saved. Refresh to see the latest list.');
    }
  }

  async function retryRefresh() {
    setBusy(true);
    try {
      await refreshItems();
    } finally {
      setBusy(false);
    }
  }

  async function mutate(url: string, method: string, body?: object, onSaved?: (response: Response) => Promise<void>) {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) {
        const failure = await response.json();
        throw new Error(failure.error || "Couldn't save the change. Try again.");
      }
      await onSaved?.(response);
      await refreshItems();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save your change.');
    } finally {
      setBusy(false);
    }
  }

  async function addItem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    await mutate(
      '/api/items',
      'POST',
      {
        name: data.get('name'),
        quantity: Number(data.get('quantity')),
      },
      async response => {
        form.reset();
        const saved = await response.json().catch(() => undefined);
        if (saved?.item) setItems(previous => [...previous.filter(item => item.id !== saved.item.id), saved.item]);
      },
    );
  }

  return (
    <main className="shell">
      <header className="list-heading">
        <h1>Shopping list</h1>
        {items.length > 0 && <span className="count">{remaining ? `${remaining} to buy` : 'All picked up'}</span>}
      </header>

      <form onSubmit={addItem} className="add-form">
        <label htmlFor="name" className="name-field">
          Item
          <input
            id="name"
            name="name"
            placeholder="e.g. Milk"
            required
            maxLength={80}
            autoComplete="off"
            disabled={busy}
          />
        </label>
        <label htmlFor="quantity">
          Qty
          <input
            id="quantity"
            name="quantity"
            aria-label="Quantity"
            type="number"
            min={1}
            max={99}
            defaultValue={1}
            required
            disabled={busy}
          />
        </label>
        <button className="primary" type="submit" disabled={busy}>
          Add
        </button>
      </form>
      <p role="status" className="message">
        {message || (busy ? 'Saving…' : '')}
      </p>

      {needsRefresh && (
        <button type="button" onClick={retryRefresh} disabled={busy}>
          Refresh list
        </button>
      )}

      {items.length === 0 ? (
        <p className="empty">Your list is empty.</p>
      ) : (
        <ul className="items" aria-label="Shopping list items">
          {items.map(item => (
            <li key={item.id} className={item.purchased ? 'purchased' : undefined}>
              <label className="item-label">
                <input
                  type="checkbox"
                  checked={item.purchased}
                  disabled={busy}
                  onChange={() => void mutate(`/api/items/${item.id}`, 'PATCH', { purchased: !item.purchased })}
                />
                <span className="item-name">{item.name}</span>
              </label>
              <span className="quantity" aria-label={`Quantity ${item.quantity}`}>
                ×{item.quantity}
              </span>
              <button
                type="button"
                className="remove"
                disabled={busy}
                aria-label={`Remove ${item.name}`}
                title={`Remove ${item.name}`}
                onClick={() => void mutate(`/api/items/${item.id}`, 'DELETE')}
              >
                <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
