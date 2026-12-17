import { database } from '@/lib/db';
import { publicOrigin, taskLink } from '@/lib/notifications';
import {
  mapTurn,
  TURN_ROW_COLUMNS,
  TURN_ROW_JOINS,
  type TurnRow,
} from '@/lib/task-turn';
import { snoozeReviewReminders } from '@/lib/review-reminders';
import { listTurnQueue, taskRef, type TurnQueueItem } from '@/lib/turns';
import type { MissedNotice } from '@/lib/weixin';

const menu =
  '发 /next 看待办，发卡号看详情，发「入口」看链接，发「稍后」暂停验收提醒 1 小时。';
const hint = '回复 /help 查看菜单。';
const repository = '源码 https://github.com/AmazingAng/kanby';

export function weixinBotCommand(text: string) {
  const input = text.trim().normalize('NFKC').toLowerCase();
  const card = /^(?:查看\s*)?(kanby-[1-9]\d{0,11})$/.exec(input)?.[1];
  if (card) return card.toUpperCase();
  if (['/next', '下一步', '轮到我'].includes(input)) return 'next';
  if (['官网', '网页版', '网站', '怎么登录'].includes(input)) return 'web';
  if (['repo', '源码', '源码在哪', 'github'].includes(input)) return 'repo';
  if (['小程序', '小程序在哪', '怎么绑定小程序'].includes(input)) return 'mini';
  if (['入口', '链接'].includes(input)) return 'links';
  if (['稍后', '晚点', '/snooze'].includes(input)) return 'snooze';
  return 'help';
}

function oneLine(text: string, length = 85) {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, length).join('');
}

async function cardText(userId: string, ref: string) {
  const rows = await database()
    .prepare(
      `SELECT t.id, t.title, t.status, p.slug, p.name, ${TURN_ROW_COLUMNS}
      FROM tasks t JOIN projects p ON p.id=t.project_id
      JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=?
      ${TURN_ROW_JOINS}
      WHERE t.task_number=? AND t.archived_at IS NULL ORDER BY p.slug LIMIT 4`,
    )
    .bind(userId, Number(ref.slice(6)))
    .all<
      TurnRow & {
        id: string;
        title: string;
        slug: string;
        name: string;
        status: string;
      }
    >();
  const [first] = rows.results;
  if (!first) return '找不到可查看的这张卡片。';
  const link = (slug: string) => taskLink({ projectSlug: slug, taskRef: ref });
  if (rows.results.length > 1)
    return [
      '多个项目有这个卡号，请选择项目。',
      ...rows.results
        .slice(0, 3)
        .map((p) => `${oneLine(p.name, 36)} ${link(p.slug)}`),
    ].join('\n');
  const turn = mapTurn(first);
  return [
    `${ref} ${oneLine(first.title)}`,
    first.status === 'shipped'
      ? '已完成'
      : turn
        ? `轮到 ${oneLine(turn.label, 32)} · ${turn.reasonLabel}`
        : '当前没有交接',
    ...(first.status !== 'shipped' && turn?.note
      ? [oneLine(turn.note, 96)]
      : []),
    link(first.slug),
  ].join('\n');
}

function priority(item: TurnQueueItem) {
  if (
    item.type === 'review' ||
    item.type === 'resubmit' ||
    ['awaiting_acceptance', 'awaiting_decision', 'awaiting_review'].includes(
      item.turn?.reason ?? '',
    )
  )
    return 0;
  return item.type === 'mention' ? 1 : 2;
}

async function nextText(userId: string) {
  const { results: projects } = await database()
    .prepare(
      'SELECT p.id,p.slug FROM projects p JOIN project_members m ON m.project_id=p.id WHERE m.user_id=? ORDER BY p.slug',
    )
    .bind(userId)
    .all<{ id: string; slug: string }>();
  const items = [];
  for (const project of projects) {
    const queue = await listTurnQueue({
      projectId: project.id,
      userId,
      humanOnly: true,
    });
    items.push(...queue.map((item) => ({ item, slug: project.slug })));
  }
  items.sort(
    (a, b) =>
      priority(a.item) - priority(b.item) || a.item.since - b.item.since,
  );
  const seen = new Set<string>();
  const selected = items
    .filter(({ item }) => {
      if (seen.has(item.taskId)) return false;
      seen.add(item.taskId);
      return true;
    })
    .slice(0, 3);
  if (!selected.length) return '目前没有轮到你处理的任务。';
  return [
    '轮到你处理',
    ...selected.map(({ item, slug }) => {
      const label =
        item.type === 'review'
          ? '阶段验收'
          : item.type === 'resubmit'
            ? '交付已变化，请重新提交'
            : item.type === 'mention'
              ? '待回复'
              : (item.turn?.reasonLabel ?? '轮到你');
      return `${label} · ${item.ref} ${oneLine(item.title)}\n${taskLink({ projectSlug: slug, taskRef: item.ref })}`;
    }),
  ].join('\n\n');
}

export async function weixinBotReply(userId: string, command: string) {
  const website = `官网 ${publicOrigin()}`;
  const mini = `小程序账号绑定 ${publicOrigin()}/mini`;
  let body: string;
  switch (command) {
    case 'next':
      body = await nextText(userId);
      break;
    case 'web':
      body = website;
      break;
    case 'mini':
      body = mini;
      break;
    case 'repo':
      body = repository;
      break;
    case 'links':
      body = [website, repository, mini].join('\n');
      break;
    case 'snooze': {
      const until = await snoozeReviewReminders(userId);
      const time = new Date(until + 8 * 3_600_000).toISOString().slice(11, 16);
      return `好的，验收提醒暂停到 ${time}（北京时间）。`;
    }
    case 'help':
      return menu;
    default:
      body = await cardText(userId, command);
  }
  return `${body}\n\n${hint}`;
}

const missedLabels: Record<string, string> = {
  'turn.changed': '轮到你',
  'turn.rejected': '验收被打回',
  'submission.stale': '交付已变化',
  mention: '有人 @ 你',
  'stage.review': '阶段验收',
  'handoff.receipt': '交接回执',
  'review.reminder': '验收提醒',
};

/** Summary of notifications WeChat could not deliver while its window was closed. */
export function weixinMissedText(rows: MissedNotice[]) {
  const total = rows.reduce((sum, row) => sum + Number(row.failures), 0);
  const shown = rows.slice(0, 5);
  return [
    `[Kanby] 你上次发消息超过 24 小时后，有 ${total} 条通知没能推送到微信：`,
    ...shown.map((row) => {
      const ref = taskRef(row);
      return `· ${missedLabels[row.event_kind] ?? '通知'} · ${ref} ${oneLine(row.title)}\n${taskLink({ projectSlug: row.slug, taskRef: ref })}`;
    }),
    rows.length > shown.length
      ? `另有 ${rows.length - shown.length} 张卡。`
      : '',
    '发 /next 查看现在轮到你的事。',
  ]
    .filter(Boolean)
    .join('\n');
}
