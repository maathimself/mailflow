import { expect, vi } from 'vitest';

export async function pollAfterApproval(poll) {
  expect(await poll()).toEqual({ status: 'pending', storing: true });
  return vi.waitUntil(async () => {
    const answer = await poll();
    return answer.status !== 'pending' && answer;
  });
}
