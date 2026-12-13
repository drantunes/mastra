const edge = new URL(process.env.OAUTH_TEST_EDGE);
const fetchAtEdge = globalThis.fetch;

// Redirect only the GitHub transport. Auth and Platform already target the local edge via their normal configuration.
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin === 'https://github.com' || url.origin === 'https://api.github.com') {
    return fetchAtEdge(new Request(new URL(`${url.pathname}${url.search}`, edge), request), { redirect: 'error' });
  }
  if (url.origin === edge.origin) return fetchAtEdge(request, { redirect: 'error' });
  throw new Error(`Unexpected outbound test request to ${url.origin}`);
};
