type Versioned = { id: string; updatedAt: number };

// Sends board moves one at a time. A card's revision advances only along moves
// this client made, so an edit by anyone else still fails the server's check.
export class ReorderQueue {
  pending = 0;
  private failures = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly ownMoves = new Map<string, number>();

  latestRevision({ id, updatedAt }: Versioned) {
    let revision = updatedAt;
    for (
      let next = this.ownMoves.get(`${id}:${revision}`);
      next !== undefined && next > revision;
      next = this.ownMoves.get(`${id}:${revision}`)
    )
      revision = next;
    return revision;
  }

  // Undoes a failed move. Cards that changed while it was pending are left as
  // they are, so an old column never appears under a newer revision.
  restoreOrder<T extends Versioned & { status: unknown; position: number }>(
    current: T[],
    snapshot: T[],
  ): T[] {
    const before = new Map(snapshot.map((item) => [item.id, item]));
    return current.map((item) => {
      const previous = before.get(item.id);
      return previous &&
        this.latestRevision(previous) === this.latestRevision(item)
        ? { ...item, status: previous.status, position: previous.position }
        : item;
    });
  }

  // Resolves to false when an earlier queued move failed. This move was based
  // on that unsaved board, so it is not sent.
  async enqueue<T extends Versioned>(
    items: T[],
    send: (items: T[]) => Promise<Versioned | null>,
  ): Promise<boolean> {
    const failures = this.failures;
    this.pending += 1;
    const run = this.tail.then(async () => {
      if (this.failures !== failures) return false;
      const sent = items.map((item) => ({
        ...item,
        updatedAt: this.latestRevision(item),
      }));
      try {
        const moved = await send(sent);
        const before = moved && sent.find((item) => item.id === moved.id);
        if (before)
          this.ownMoves.set(`${moved.id}:${before.updatedAt}`, moved.updatedAt);
        return true;
      } catch (error) {
        this.failures += 1;
        throw error;
      }
    });
    this.tail = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      this.pending -= 1;
    }
  }
}
