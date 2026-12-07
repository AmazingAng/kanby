// Walk distinct keys by index seek. SELECT DISTINCT would walk every historical
// entry even when most rows concern the same handful of cards or members.
function entityKeys(table: string, column: string, cte: string) {
  return `${cte}(id) AS (
    SELECT MIN(${column}) FROM ${table} WHERE project_id=(SELECT project FROM bounds)
    UNION ALL
    SELECT (SELECT MIN(${column}) FROM ${table} WHERE project_id=(SELECT project FROM bounds) AND ${column}>k.id)
    FROM ${cte} k WHERE k.id IS NOT NULL
  )`;
}

// The journals themselves are the snapshots, including cards later deleted
// and members later removed. Time and sequence break same-millisecond ties.
export const openingStateCtes = `
  ${entityKeys('task_metric_events', 'task_id', 'task_keys')},
  ${entityKeys('member_metric_events', 'user_id', 'member_keys')},
  opening_tasks AS MATERIALIZED (
    SELECT last.*, first.occurred_at AS first_at, first.sequence AS first_sequence
    FROM task_keys k
    JOIN task_metric_events last ON last.sequence=(
      SELECT sequence FROM task_metric_events WHERE project_id=(SELECT project FROM bounds) AND task_id=k.id AND occurred_at<(SELECT opening FROM bounds)
      ORDER BY occurred_at DESC,sequence DESC LIMIT 1)
    JOIN task_metric_events first ON first.sequence=(
      SELECT sequence FROM task_metric_events WHERE project_id=(SELECT project FROM bounds) AND task_id=k.id
      ORDER BY occurred_at,sequence LIMIT 1)
  ),
  -- Only a card shipped within the window can contribute a cycle sample.
  -- Ideas leaves an open clock intact. Shipped clears it. A baseline is
  -- evidence of a status, never evidence of when development started.
  cycle_cards AS (
    SELECT DISTINCT task_id FROM task_metric_events WHERE project_id=(SELECT project FROM bounds)
    AND occurred_at>=(SELECT opening FROM bounds) AND occurred_at<(SELECT cutoff FROM bounds) AND json_extract(state,'$.status')='shipped'
  ),
  opening_cycle_bounds AS MATERIALIZED (
    SELECT t.*, json_extract(last.state,'$.status') AS clock_status,
      previous.occurred_at AS prev_at, previous.sequence AS prev_seq
    FROM opening_tasks t
    LEFT JOIN task_metric_events last ON last.sequence=CASE WHEN t.task_id IN (SELECT task_id FROM cycle_cards)
      THEN (SELECT sequence FROM task_metric_events WHERE project_id=(SELECT project FROM bounds) AND task_id=t.task_id
        AND occurred_at<(SELECT opening FROM bounds) AND json_extract(state,'$.status') IN ('building','shipped')
        ORDER BY occurred_at DESC,sequence DESC LIMIT 1) END
    LEFT JOIN task_metric_events previous ON previous.sequence=CASE WHEN json_extract(last.state,'$.status')='building'
      THEN (SELECT sequence FROM task_metric_events WHERE project_id=(SELECT project FROM bounds) AND task_id=t.task_id
        AND (occurred_at,sequence)<(last.occurred_at,last.sequence)
        AND json_extract(state,'$.status') <> 'building'
        ORDER BY occurred_at DESC,sequence DESC LIMIT 1) END
  ),
  opening_snapshots AS (
    SELECT c.*, first.occurred_at AS cycle_start FROM opening_cycle_bounds c
    LEFT JOIN task_metric_events first ON first.sequence=CASE WHEN clock_status='building'
      THEN (SELECT sequence FROM task_metric_events WHERE project_id=(SELECT project FROM bounds) AND task_id=c.task_id
        AND (occurred_at,sequence)>(coalesce(c.prev_at,-9223372036854775808),coalesce(c.prev_seq,0))
        ORDER BY occurred_at,sequence LIMIT 1) END
      AND first.kind <> 'baseline'
  )`;
