// Preloaded into the real contract script: answers its catalog reads from
// HETZNER_CONTRACT_FIXTURE and reports each request, so no test uses the network.
const fixture = JSON.parse(process.env.HETZNER_CONTRACT_FIXTURE ?? '{}');
/** @type {string[]} */
const requests = [];

globalThis.fetch = async (
  /** @type {unknown} */ input,
  /** @type {{method?: string}} */ init = {},
) => {
  const { origin, pathname } = new URL(String(input));
  requests.push(`${init?.method} ${origin}${pathname}`);
  const key = pathname.replace('/v1/', '');
  const items = fixture[key];
  if (init?.method !== 'GET' || items === undefined) {
    throw new Error('unexpected Hetzner contract request');
  }
  return new Response(
    JSON.stringify({
      [key]: items,
      meta: {
        pagination: {
          page: 1,
          per_page: 50,
          previous_page: null,
          next_page: null,
          last_page: 1,
          total_entries: items.length,
        },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};

process.on('exit', () => {
  process.stderr.write(`${JSON.stringify(requests.sort())}\n`);
});
