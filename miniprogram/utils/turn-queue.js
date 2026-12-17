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
 * A personal turn on a card an agent has claimed is listed with agent work.
 * @template {{ taskId: string, type: string, since: number, claimedBy?: string | null, turn?: { kind?: string, reason?: string } | null, mention?: { targetKind?: string } | null, submission?: { agentId?: string | null } | null }} T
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
    const reason = turn?.turn?.reason;
    // An agent already working the card is not waiting on the member.
    const agentAtWork = Boolean(
      turn &&
      turn.turn?.kind !== 'agent' &&
      reason === 'developing' &&
      turn.claimedBy,
    );
    const personalTurn = turn && turn.turn?.kind !== 'agent' && !agentAtWork;
    const directMention = mention && mention.mention?.targetKind !== 'agent';
    const primary = personalTurn
      ? turn
      : directMention
        ? mention
        : turn || mention;
    if (!primary) continue;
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

/**
 * Entries waiting on the member themselves, leaving out their agents' work.
 * @param {Parameters<typeof groupTurnQueue>[0]} items
 */
export function needsMeCount(items) {
  return groupTurnQueue(items)
    .filter((group) => group.id !== 'agent')
    .reduce((count, group) => count + group.items.length, 0);
}

/**
 * What a turn means right now: an agent at work, a card not started yet,
 * or the turn's own reason.
 * @param {{ status?: string, claimedBy?: string | null, turn?: { reason?: string, reasonLabel?: string } | null }} item
 */
export function turnStateLabel(item) {
  const turn = item.turn;
  if (!turn) return '';
  if (turn.reason === 'developing') {
    if (item.claimedBy) return `${item.claimedBy} 在做`;
    if (item.status === 'ideas') return '待开始';
  }
  return turn.reasonLabel || '';
}

export function waitingLabel(since, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}
