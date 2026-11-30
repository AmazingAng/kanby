const project = { id: 'demo-project', name: 'Kanby 演示项目' };
const user = { id: 'demo-member', name: '演示成员' };
const turn = {
  kind: 'member',
  reason: 'awaiting_acceptance',
  reasonLabel: '待验收',
  note: '请检查更新后的帮助中心说明，勾选验收项后确认完成。',
};

function createReviewDemo() {
  let revision = Date.now();
  const cards = [
    {
      id: 'demo-review',
      ref: 'KANBY-2',
      title: '验收帮助中心更新',
      status: 'building',
      note: '帮助中心已补充任务交接步骤。请确认读者能找到看板、打开卡片，并查看交接说明。',
      turn,
      acceptanceCriteria: [
        {
          id: 'demo-check',
          body: '确认新版说明包含完整的任务交接步骤',
          completed: false,
          updatedAt: revision,
        },
      ],
    },
    {
      id: 'demo-idea',
      ref: 'KANBY-1',
      title: '整理新成员入门清单',
      status: 'ideas',
    },
    {
      id: 'demo-done',
      ref: 'KANBY-3',
      title: '更新例会模板',
      status: 'shipped',
    },
  ].map((card) => ({
    projectId: project.id,
    owners: [user],
    updatedAt: revision,
    acceptanceCriteria: [],
    ...card,
  }));
  const activity = new Map();

  return async function request(path, method = 'GET', data) {
    const [resource, query = ''] = path.split('?');
    if (resource !== 'tasks') throw new Error('演示项目无法执行此操作');
    if (method === 'GET') {
      if (!query) return { projects: [project], user };
      const params = Object.fromEntries(
        query.split('&').map((part) => part.split('=').map(decodeURIComponent)),
      );
      if (params.projectId !== project.id) throw new Error('找不到演示项目');
      if (params.taskId) {
        const task = cards.find((card) => card.id === params.taskId);
        if (!task) throw new Error('找不到演示卡片');
        return {
          task,
          activity: { items: activity.get(task.id) || [], nextCursor: null },
        };
      }
      if (params.view === 'board') return { tasks: cards };
      return {
        items: cards
          .filter((card) => card.turn)
          .map((card) => ({
            ...card,
            type: 'turn',
            taskId: card.id,
            since: card.updatedAt,
          })),
      };
    }

    if (method !== 'POST' || data?.projectId !== project.id)
      throw new Error('演示项目无法执行此操作');
    const index = cards.findIndex((card) => card.id === data.taskId);
    const card = cards[index];
    if (!card) throw new Error('找不到演示卡片');
    const now = ++revision;
    const record = (summary, body) => {
      activity.set(card.id, [
        { id: String(now), createdAt: now, summary, body },
        ...(activity.get(card.id) || []),
      ]);
    };
    switch (data.action) {
      case 'comment':
        record('演示成员发表了评论', data.body.trim());
        break;
      case 'check': {
        const criterion = card.acceptanceCriteria.find(
          (item) => item.id === data.id,
        );
        if (
          !criterion ||
          criterion.updatedAt !== data.itemUpdatedAt ||
          card.updatedAt !== data.updatedAt
        )
          throw new Error('演示卡片已更新，请刷新后重试');
        cards[index] = {
          ...card,
          updatedAt: now,
          acceptanceCriteria: card.acceptanceCriteria.map((item) =>
            item === criterion
              ? { ...item, completed: data.completed, updatedAt: now }
              : item,
          ),
        };
        record('演示成员更新了验收清单');
        break;
      }
      case 'accept':
        if (
          card.status !== 'building' ||
          card.updatedAt !== data.updatedAt ||
          card.acceptanceCriteria.some((item) => !item.completed)
        )
          throw new Error('请先勾选全部验收项，再确认完成');
        cards[index] = {
          ...card,
          status: 'shipped',
          turn: null,
          updatedAt: now,
        };
        record('演示成员确认验收完成');
        break;
      default:
        throw new Error('演示项目无法执行此操作');
    }
  };
}

module.exports = { createReviewDemo };
