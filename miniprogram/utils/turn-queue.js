const sections = [
  ['decision', '等我决策或解阻'],
  ['acceptance', '等我验收'],
  ['personal', '待我处理'],
  ['mentions', '@ 我的'],
  ['agent', '轮到我的 Agent'],
];

/**
 * Keep one row per card. A mention to the member stays visible even when
 * the card's turn belongs to one of their agents. A stale delivery the
 * member submitted is theirs to resubmit; one their agent submitted is
 * listed with that agent's work.
 * @template {{ taskId: string, type: string, since: number, turn?: { kind?: string, reason?: string } | null, mention?: { targetKind?: string } | null, submission?: { agentId?: string | null } | null }} T
 * @param {T[]} items
 */
export function groupTurnQueue(items) {
  /** @type {Map<string, { turn?: T, mention?: T, mentionCount: number }>} */
  const cards = new Map();
  const oldestFirst = (/** @type {T} */ left, /** @type {T} */ right) =>
    left.since - right.since || left.taskId.localeCompare(right.taskId);

  for (const item of items) {
    if (item.type === 'review' || item.type === 'resubmit') continue;
    const card = cards.get(item.taskId) || { mentionCount: 0 };
    if (item.type === 'turn') {
      if (!card.turn || oldestFirst(item, card.turn) < 0) card.turn = item;
    } else {
      card.mentionCount++;
      const direct = item.mention?.targetKind !== 'agent';
      const prior = card.mention;
      const priorDirect = prior?.mention?.targetKind !== 'agent';
      if (
        !prior ||
        (direct === priorDirect ? oldestFirst(item, prior) < 0 : direct)
      )
        card.mention = item;
    }
    cards.set(item.taskId, card);
  }

  /** @type {Map<string, Array<T & { mentionCount: number }>>} */
  const groups = new Map(sections.map(([id]) => [id, []]));
  for (const { turn, mention, mentionCount } of cards.values()) {
    const personalTurn = turn && turn.turn?.kind !== 'agent';
    const directMention = mention && mention.mention?.targetKind !== 'agent';
    const primary = personalTurn
      ? turn
      : directMention
        ? mention
        : turn || mention;
    if (!primary) continue;
    const reason = turn?.turn?.reason;
    let section = 'agent';
    if (personalTurn) {
      if (reason === 'awaiting_decision' || reason === 'blocked')
        section = 'decision';
      else if (reason === 'awaiting_acceptance' || reason === 'awaiting_review')
        section = 'acceptance';
      else section = 'personal';
    } else if (directMention) {
      section = 'mentions';
    }

    groups.get(section)?.push({
      ...primary,
      mention: mention?.mention ?? primary.mention,
      mentionCount,
    });
  }

  for (const item of items) {
    if (item.type === 'review')
      groups.get('acceptance')?.push({ ...item, mentionCount: 0 });
    if (item.type === 'resubmit')
      groups
        .get(item.submission?.agentId ? 'agent' : 'personal')
        ?.push({ ...item, mentionCount: 0 });
  }

  return sections
    .map(([id, label]) => ({
      id,
      label,
      items: (groups.get(id) || []).sort(oldestFirst),
    }))
    .filter((section) => section.items.length);
}

export function waitingLabel(since, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}
