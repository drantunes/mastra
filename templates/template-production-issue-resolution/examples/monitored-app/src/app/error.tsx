'use client';

export default function ErrorPage({ retry }: { retry: () => void }) {
  return (
    <main className="shell">
      <h1>Shopping list</h1>
      <p className="load-error">Couldn’t load your list.</p>
      <button type="button" className="primary" onClick={retry}>
        Try again
      </button>
    </main>
  );
}
