// The most ids one bulk request may carry; the server refuses the whole request over it.
export const BULK_LIMIT = 500;

export function bulkChunks(ids) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += BULK_LIMIT) chunks.push(ids.slice(i, i + BULK_LIMIT));
  return chunks;
}

// Deletes any number of ids with `send` (api.bulkDelete). Resolves to the ids the server says it
// deleted, leaving out those of a request that failed; rejects only when every request did.
export async function bulkDeleteAll(ids, send) {
  const results = await Promise.allSettled(bulkChunks(ids).map(chunk => send(chunk)));
  const failed = results.filter(r => r.status === 'rejected');
  if (failed.length && failed.length === results.length) throw failed[0].reason;
  failed.forEach(r => console.error('Bulk delete failed:', r.reason?.message));
  return { deleted: results.filter(r => r.status === 'fulfilled').flatMap(r => r.value?.deleted ?? []) };
}
