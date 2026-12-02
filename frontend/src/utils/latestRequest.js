export function createLatestRequest() {
  let sequence = 0;

  return {
    invalidate: () => { sequence += 1; },
    run: async (request, apply) => {
      const current = ++sequence;
      let value;
      try { value = await request(); } catch (error) {
        if (current !== sequence) return false;
        throw error;
      }
      if (current !== sequence) return false;
      apply(value);
      return true;
    },
  };
}
