const { api, tokenKey, uploadScreenshot } = require('../../utils/api');
const { createReviewDemo } = require('../../utils/review-demo');
const {
  groupTurnQueue,
  turnStateLabel,
  waitingLabel,
} = require('../../utils/turn-queue');
const listFreshnessMs = 30_000;
function listIsFresh(entry) {
  return entry?.updatedAt && Date.now() - entry.updatedAt < listFreshnessMs;
}
function taskRef(task) {
  return task?.ref || (task?.number != null ? `KANBY-${task.number}` : '');
}
const agentPhaseLabels = {
  working: '正在处理',
  waiting_human: '等待人工',
  waiting_external: '等待外部',
  attention: '已请求操作授权',
  idle: '空闲',
  unknown: '状态未知',
  paused: '已暂停',
};
const waitReasonLabels = {
  input: '等指示',
  review: '等审阅',
  approval: '等批准',
  acceptance: '等验收',
};
function agentPresenceView(session) {
  const labels = [agentPhaseLabels[session.phase] || '状态未知'];
  if (waitReasonLabels[session.reason])
    labels.push(waitReasonLabels[session.reason]);
  if (
    session.since != null &&
    ['waiting_human', 'waiting_external'].includes(session.phase)
  ) {
    const minutes = Math.max(
      0,
      Math.floor((Date.now() - session.since) / 60000),
    );
    if (minutes >= 1440) labels.push(`${Math.floor(minutes / 1440)} 天`);
    else if (minutes >= 60) labels.push(`${Math.floor(minutes / 60)} 小时`);
    else labels.push(minutes === 0 ? '刚刚' : `${minutes} 分钟`);
  }
  if (session.stale) labels.push('活动信号过期');
  return { ...session, label: labels.join(' · ') };
}
// Screenshots cannot be shown without the card's web session; name them.
function evidenceView(text) {
  if (!text) return text;
  let shots = 0;
  const rest = text
    .replace(/attachment:[0-9a-f-]{36}/gi, () => {
      shots += 1;
      return '';
    })
    .replace(/\s+\n/g, '\n')
    .trim();
  return [rest, shots ? `已附 ${shots} 张截图` : '']
    .filter(Boolean)
    .join(' · ');
}
function taskView(task) {
  const criteria = (task.acceptanceCriteria || []).map((item) => ({
    ...item,
    verifierLabel:
      ({ human: '人工', agent: 'Agent', ci: 'GitHub CI' }[item.verifier] ||
        '') + (item.requiresScreenshot ? ' · 需要截图' : ''),
    evidence: evidenceView(item.evidence),
  }));
  return {
    ...task,
    acceptanceCriteria: criteria,
    ref: taskRef(task),
    agentPresence: (task.agentPresence || []).map(agentPresenceView),
    githubLinks: task.githubLinks || (task.githubLink ? [task.githubLink] : []),
    completedCount: criteria.filter((item) => item.completed).length,
    totalCount: criteria.length,
    hasLongNote: (task.note || '').length > 220,
    stateLabel:
      task.status === 'shipped'
        ? '已完成'
        : task.turn?.reasonLabel ||
          (task.status === 'building' ? '开发中' : '想法'),
  };
}
function activityView(item) {
  const body = typeof item.body === 'string' ? item.body : '';
  const date = new Date(item.createdAt);
  const pad = (value) => String(value).padStart(2, '0');
  return {
    ...item,
    body,
    expanded: false,
    isLong: body.length > 180,
    initial: (item.actorName || 'K').slice(0, 1),
    timeLabel:
      item.createdAt && Number.isFinite(date.getTime())
        ? `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
        : '',
  };
}
function boardColumns(tasks = []) {
  return [
    ['ideas', '想法'],
    ['building', '开发中'],
    ['shipped', '已完成'],
  ].map(([id, label]) => {
    const columnTasks = tasks.filter((task) => task.status === id);
    return { id, label, count: columnTasks.length, tasks: columnTasks };
  });
}
Page({
  data: {
    authenticated: false,
    demoMode: false,
    busy: false,
    writing: false,
    loaded: false,
    reviews: [],
    decision: null,
    decisionReply: '',
    detailReady: false,
    selectedPreview: null,
    viewMode: 'queue',
    boardColumnIndex: 0,
    boardRefreshColumn: -1,
    boardColumns: boardColumns(),
    boardTasks: [],
    error: '',
    projects: [],
    projectIndex: 0,
    projectId: '',
    taskId: '',
    queueGroups: [],
    queueCount: 0,
    agentQueueExpanded: false,
    task: null,
    activity: [],
    nextCursor: null,
    comment: '',
    pairingCode: '',
    pairingFingerprint: '',
    pairingUntil: '',
    user: null,
    userInitial: '',
    descriptionExpanded: false,
  },
  async onLoad(query = {}) {
    if (query.demo === '1') return this.enterDemo();
    this.setData({
      projectId: query.projectId || '',
      taskId: query.taskId || '',
    });
    if (this.sessionToken()) await this.run(() => this.loadProjects());
  },
  sessionToken() {
    return this._demoRequest ? '' : wx.getStorageSync(tokenKey);
  },
  requestTasks(...args) {
    return this._demoRequest ? this._demoRequest(...args) : api(...args);
  },
  async enterDemo() {
    if (!this.cancelRead()) return;
    this._demoRequest = createReviewDemo();
    this.clearContent();
    this.setData({
      demoMode: true,
      authenticated: false,
      user: null,
      userInitial: '',
      projects: [],
      projectIndex: 0,
      viewMode: 'queue',
      projectId: '',
      taskId: '',
      comment: '',
      pairingCode: '',
      pairingUntil: '',
    });
    await this.run(() => this.loadProjects());
  },
  // Each navigation invalidates the previous read, including its catch/finally.
  requestContext() {
    return {
      generation: this._generation || 0,
      token: this.sessionToken(),
      projectId: this.data.projectId,
      taskId: this.data.taskId,
      viewMode: this.data.viewMode,
    };
  },
  isCurrent(context, scoped = true) {
    return (
      context.generation === (this._generation || 0) &&
      context.token === this.sessionToken() &&
      (!scoped ||
        (context.projectId === this.data.projectId &&
          context.taskId === this.data.taskId &&
          context.viewMode === this.data.viewMode))
    );
  },
  cancelRead() {
    if (this.data.writing) return false;
    this._generation = (this._generation || 0) + 1;
    this.setData({ busy: false, error: '', detailReady: false });
    return true;
  },
  clearDetail() {
    this.setData({
      decision: null,
      decisionReply: '',
      task: null,
      activity: [],
      nextCursor: null,
      detailReady: false,
      selectedPreview: null,
      loaded: false,
      descriptionExpanded: false,
    });
  },
  clearContent() {
    this._lists = {};
    this._detailCache = new Map();
    this._cacheToken = this.sessionToken();
    this.clearDetail();
    this.setData({
      queueGroups: [],
      queueCount: 0,
      agentQueueExpanded: false,
      boardTasks: [],
      boardColumns: boardColumns(),
      boardColumnIndex: 0,
    });
  },
  detailCache() {
    if (!this._detailCache) {
      this._detailCache = new Map();
      this._cacheToken = this.sessionToken();
    } else if (this._cacheToken !== this.sessionToken()) {
      this.clearContent();
    }
    return this._detailCache;
  },
  cacheKey(projectId, taskId) {
    return JSON.stringify([projectId, taskId]);
  },
  matchesTask(task, context = this.data) {
    return (
      task &&
      (task.id === context.taskId || taskRef(task) === context.taskId) &&
      (!task.projectId || task.projectId === context.projectId)
    );
  },
  showRequestError(error) {
    if ([401, 403, 404].includes(error.status)) this.clearContent();
    if (error.status === 401)
      this.setData({
        authenticated: false,
        user: null,
        userInitial: '',
        projects: [],
      });
    this.setData({
      detailReady: false,
      error: error.message || '操作失败，请重试',
    });
  },
  async run(action, writing = false) {
    if (this.data.busy || this.data.writing) return;
    this._generation = (this._generation || 0) + 1;
    const context = this.requestContext();
    this.setData({ busy: true, writing, error: '' });
    try {
      await action(context);
    } catch (error) {
      const sessionExpired = error.status === 401 && !this.sessionToken();
      if (
        context.generation !== this._generation ||
        (!sessionExpired && !this.isCurrent(context, false))
      )
        return;
      this.showRequestError(error);
    } finally {
      // Transport may remove the token on 401; generation still owns the spinner.
      if (context.generation === this._generation)
        this.setData({ busy: false, writing: false });
    }
  },
  async login() {
    if (this._demoRequest) return;
    await this.run(async (context) => {
      const code = await new Promise((resolve, reject) =>
        wx.login({
          success: (r) =>
            r.code ? resolve(r.code) : reject(new Error('微信登录未成功')),
          fail: () => reject(new Error('微信登录未成功')),
        }),
      );
      if (!this.isCurrent(context, false)) return;
      const result = await api('auth', 'POST', { action: 'login', code });
      if (!this.isCurrent(context, false)) return;
      this.clearContent();
      if (result.status === 'unlinked') {
        wx.removeStorageSync(tokenKey);
        context.token = '';
        this.setData({
          authenticated: false,
          user: null,
          userInitial: '',
          projects: [],
          pairingCode: result.pairingCode,
          pairingFingerprint: result.fingerprint || '',
          pairingUntil: new Date(result.expiresAt).toLocaleTimeString(),
        });
        return;
      }
      wx.setStorageSync(tokenKey, result.token);
      context.token = result.token;
      this.clearContent();
      this.setData({
        pairingCode: '',
        pairingFingerprint: '',
        pairingUntil: '',
      });
      await this.loadProjects();
    });
  },
  async loadProjects() {
    const context = this.requestContext();
    const result = await this.requestTasks('tasks');
    if (!this.isCurrent(context)) return;
    if (this.data.user && this.data.user.id !== result.user?.id)
      this.clearContent();
    this.setData({
      authenticated: true,
      user: result.user,
      userInitial: (result.user?.name || 'K').slice(0, 1),
      projects: result.projects,
    });
    if (!result.projects.length) {
      this.clearContent();
      this.setData({ projectId: '', taskId: '', loaded: true });
      return;
    }
    let index = result.projects.findIndex((p) => p.id === context.projectId);
    if (index < 0 && context.projectId) {
      this.clearContent();
      throw new Error('你没有通知所指项目的访问权限');
    }
    if (index < 0) index = 0;
    this.setData({ projectIndex: index, projectId: result.projects[index].id });
    await this.loadContent({ preload: true });
  },
  async loadContent({ force = false, preload = false } = {}) {
    if (!this.data.projectId) return;
    const context = this.requestContext();
    const cache = this.detailCache();
    const loaded =
      !context.taskId && Boolean(this._lists?.[context.viewMode]?.updatedAt);
    this.setData({ loaded, detailReady: false });
    const path = `tasks?projectId=${encodeURIComponent(context.projectId)}`;
    if (context.taskId) {
      const key = this.cacheKey(context.projectId, context.taskId);
      const cached = cache.get(key);
      if (cached && this.matchesTask(cached.task, context))
        this.setData(cached);
      const result = await this.requestTasks(
        `${path}&taskId=${encodeURIComponent(context.taskId)}`,
      );
      if (!this.isCurrent(context)) return;
      if (!this.matchesTask(result.task, context)) {
        this.clearContent();
        throw new Error('任务详情与所选卡片不匹配，请重试');
      }
      const content = {
        task: taskView(result.task),
        decision: result.decision || null,
        reviews: (result.reviews || []).map((review) => ({
          ...review,
          canReview: this.data.projects.some((p) => p.id === context.projectId),
          stateLabel: {
            pending: '待验收',
            stale: '交付已变化，请重新提交',
            accepted: '已通过',
            returned: '需修改',
          }[review.state],
        })),
        activity: result.activity.items.map(activityView),
        nextCursor: result.activity.nextCursor,
      };
      cache.delete(key);
      cache.set(key, content);
      while (cache.size > 20) cache.delete(cache.keys().next().value);
      this.setData({
        ...content,
        decisionReply:
          this.data.decision?.id === content.decision?.id
            ? this.data.decisionReply
            : '',
        selectedPreview: null,
        detailReady: true,
        loaded: true,
      });
    } else {
      const active = this.loadList(context.viewMode, force);
      if (preload) {
        const other = context.viewMode === 'board' ? 'queue' : 'board';
        // An offline prefetch is retried when the user opens the other view.
        void this.loadList(other).catch(() => {});
      }
      if ((await active) && this.isCurrent(context))
        this.setData({ loaded: true });
    }
  },
  async loadList(viewMode, force = false) {
    const { projectId, token } = this.requestContext();
    const lists = (this._lists ||= {});
    const entry = (lists[viewMode] ||= {});
    if (entry.pending) return entry.pending;
    if (!force && listIsFresh(entry)) return true;

    const board = viewMode === 'board';
    const path = `tasks?projectId=${encodeURIComponent(projectId)}${board ? '&view=board' : ''}`;
    const sameProject = () =>
      lists === this._lists && projectId === this.data.projectId;
    entry.pending = (async () => {
      try {
        const result = await this.requestTasks(path);
        if (!sameProject() || token !== this.sessionToken()) return false;
        if (board) {
          const tasks = result.tasks
            .filter(
              (task) =>
                ['ideas', 'building', 'shipped'].includes(task.status) &&
                !task.archivedAt &&
                (!task.projectId || task.projectId === projectId),
            )
            .map(taskView);
          this.setData({
            boardTasks: tasks,
            boardColumns: boardColumns(tasks),
          });
        } else {
          const now = Date.now();
          const queueGroups = groupTurnQueue(result.items).map((group) => ({
            ...group,
            items: group.items.map((item) => ({
              ...item,
              queueKey: item.review?.id || item.taskId,
              displayReason:
                item.type === 'review'
                  ? `分阶段验收 · ${item.review?.title || ''}`
                  : item.type === 'mention'
                    ? item.mention?.by || '提到你'
                    : turnStateLabel(item) || '轮到你',
              displayNote: item.turn?.note || item.mention?.body || '',
              waitLabel: item.since > 0 ? waitingLabel(item.since, now) : '',
            })),
          }));
          this.setData({
            queueGroups,
            queueCount: queueGroups.reduce(
              (count, group) => count + group.items.length,
              0,
            ),
          });
        }
        entry.updatedAt = Date.now();
        return true;
      } catch (error) {
        const currentToken = this.sessionToken();
        // A request for the old project can still expire the same login session.
        const expired =
          error.status === 401 &&
          !currentToken &&
          this.data.authenticated &&
          this._cacheToken === token;
        if (!expired && (!sameProject() || token !== currentToken))
          return false;
        if (![401, 403].includes(error.status)) throw error;
        this.cancelRead();
        this.showRequestError(error);
        return false;
      }
    })().finally(() => {
      entry.pending = null;
    });
    return entry.pending;
  },
  async switchView(event) {
    const viewMode = event.currentTarget.dataset.view;
    if (
      !['queue', 'board'].includes(viewMode) ||
      viewMode === this.data.viewMode ||
      !this.cancelRead()
    )
      return;
    this.detailCache();
    const entry = this._lists?.[viewMode];
    this.clearDetail();
    this.setData({
      viewMode,
      taskId: '',
      comment: '',
      loaded: Boolean(entry?.updatedAt),
    });
    if (!entry?.pending && listIsFresh(entry)) return;
    await this.run(() => this.loadContent());
  },
  toggleAgentQueue() {
    this.setData({ agentQueueExpanded: !this.data.agentQueueExpanded });
  },
  selectBoardColumn(event) {
    this.setData({ boardColumnIndex: event.currentTarget.dataset.index });
  },
  onBoardSwipe(event) {
    if (event.detail.source === 'touch') {
      this.setData({ boardColumnIndex: event.detail.current });
    }
  },
  async refreshBoardColumn(event) {
    if (this.data.boardRefreshColumn !== -1) return;
    this.setData({ boardRefreshColumn: event.currentTarget.dataset.index });
    try {
      await this.refresh();
    } finally {
      this.setData({ boardRefreshColumn: -1 });
    }
  },
  async switchProject(event) {
    const index = Number(event.detail.value);
    const project = this.data.projects[index];
    if (!project || !this.cancelRead()) return;
    this.clearContent();
    this.setData({
      projectIndex: index,
      projectId: project.id,
      taskId: '',
      comment: '',
    });
    await this.run(() => this.loadContent({ preload: true }));
  },
  async openTask(event) {
    const taskId = event.currentTarget.dataset.id;
    if (!taskId || !this.cancelRead()) return;
    // Initialize the cache before reading the list, so cache setup cannot erase preview.
    this.detailCache();
    const queueItems = this.data.queueGroups.flatMap((group) => group.items);
    const known = [...queueItems, ...this.data.boardTasks].find(
      (task) =>
        task.taskId === taskId ||
        task.id === taskId ||
        taskRef(task) === taskId,
    );
    this.clearDetail();
    this.setData({
      taskId,
      comment: '',
      selectedPreview: {
        title: known?.title || '加载任务中',
        ref: taskRef(known),
      },
    });
    await this.run(() => this.loadContent());
  },
  async back() {
    if (!this.cancelRead()) return;
    this.clearDetail();
    this.setData({ taskId: '', comment: '' });
    await this.run(() => this.loadContent());
  },
  async refresh() {
    await this.run(() =>
      this.data.projects.length && this.data.projectId
        ? this.loadContent({ force: true })
        : this.loadProjects(),
    );
  },
  async onPullDownRefresh() {
    await this.refresh();
    wx.stopPullDownRefresh();
  },
  inputComment(event) {
    this.setData({ comment: event.detail.value });
  },
  canWrite() {
    this.detailCache();
    return (
      this.data.detailReady &&
      this.matchesTask(this.data.task) &&
      !this.data.busy &&
      !this.data.writing
    );
  },
  inputDecision(event) {
    this.setData({ decisionReply: event.detail.value });
  },
  async answerDecision(event) {
    if (!this.canWrite()) return;
    const decision = this.data.decision;
    if (!decision || decision.id !== event.currentTarget.dataset.id) return;
    const answer = (
      event.currentTarget.dataset.option || this.data.decisionReply
    ).trim();
    if (!answer) return;
    await this.run(async (context) => {
      await this.requestTasks('tasks', 'POST', {
        action: 'answer',
        projectId: context.projectId,
        taskId: context.taskId,
        decisionId: decision.id,
        answer,
      });
      if (this.isCurrent(context)) {
        this.setData({ decision: null, decisionReply: '' });
        await this.loadContent();
      }
    }, true);
  },
  async comment() {
    if (!this.canWrite()) return;
    await this.run(async (context) => {
      if (!this.data.comment.trim()) throw new Error('请先填写评论');
      await this.requestTasks('tasks', 'POST', {
        action: 'comment',
        projectId: context.projectId,
        taskId: this.data.task.id,
        body: this.data.comment,
      });
      if (!this.isCurrent(context)) return;
      this.setData({ comment: '' });
      await this.loadContent();
    }, true);
  },
  async check(event) {
    if (!this.canWrite()) return;
    const task = this.data.task;
    const item = task.acceptanceCriteria.find(
      (i) => i.id === event.currentTarget.dataset.id,
    );
    if (!item || item.verifier === 'agent' || item.verifier === 'ci') return;
    await this.run(async (context) => {
      const uploaded = [];
      let committed = false;
      try {
        let evidence;
        if (item.verifier === 'human' && !item.completed) {
          evidence = await this.collectEvidence(context, task, item, uploaded);
          if (!evidence || !this.isCurrent(context) || !this.matchesTask(task))
            return;
        }
        await this.requestTasks('tasks', 'POST', {
          action: 'check',
          projectId: context.projectId,
          taskId: task.id,
          updatedAt: task.updatedAt,
          id: item.id,
          itemUpdatedAt: item.updatedAt,
          completed: !item.completed,
          ...(evidence ? { evidence } : {}),
        });

        committed = true;
      } finally {
        if (!committed && uploaded.length)
          await this.rollbackScreenshots(context, task, uploaded);
      }
      if (this.isCurrent(context)) await this.loadContent();
    }, true);
  },
  async rollbackScreenshots(context, task, refs) {
    let failed = false;
    for (const ref of refs) {
      if (this.sessionToken() !== context.token) {
        failed = true;
        break;
      }
      try {
        await this.requestTasks('attachments', 'DELETE', {
          projectId: context.projectId,
          taskId: task.id,
          id: ref.slice('attachment:'.length),
        });
      } catch (error) {
        if (error.status !== 404) failed = true;
      }
    }
    if (failed)
      throw new Error('无法确认所有截图已清理，请刷新并检查卡片的验收报告。');
  },
  // Text and/or screenshots for a human check. A check that requires a
  // screenshot starts with the picker; the note is then optional.
  async collectEvidence(context, task, item, refs = []) {
    let withShots = Boolean(item.requiresScreenshot);
    if (!withShots) {
      const choice = await new Promise((resolve) =>
        wx.showActionSheet({
          itemList: ['写验证结果', '添加截图'],
          success: (result) => resolve(result.tapIndex),
          fail: () => resolve(-1),
        }),
      );
      if (choice < 0) return '';
      withShots = choice === 1;
    }
    let files = [];
    if (withShots) {
      files = await new Promise((resolve) =>
        wx.chooseMedia({
          count: 9,
          mediaType: ['image'],
          // Album only: screenshots already live there, and no camera access is requested.
          sourceType: ['album'],
          sizeType: ['compressed'],
          success: (result) => resolve(result.tempFiles || []),
          fail: () => resolve([]),
        }),
      );
      if (!files.length || !this.isCurrent(context)) return '';
    }
    const text = await new Promise((resolve) =>
      wx.showModal({
        title: withShots ? `确认上传 ${files.length} 张截图` : '记录验收证据',
        editable: true,
        placeholderText: withShots ? '补充说明（可选）' : '写下验证结果',
        success: (result) =>
          resolve(
            result.confirm ? { value: (result.content || '').trim() } : null,
          ),
        fail: () => resolve(null),
      }),
    );
    if (!text || !this.isCurrent(context)) return '';
    if (text.value.length > 1000) throw new Error('验证说明最多 1000 字。');
    if (withShots) {
      wx.showLoading({ title: '正在上传截图', mask: true });
      try {
        for (const file of files) {
          if (!this.isCurrent(context)) return '';
          refs.push(
            await uploadScreenshot(
              context.projectId,
              task.id,
              file.tempFilePath,
            ),
          );
        }
      } finally {
        wx.hideLoading();
      }
    }
    return [text.value, ...refs].filter(Boolean).join('\n');
  },
  async decideStage(event) {
    if (!this.canWrite()) return;
    const review = (this.data.reviews || []).find(
      (r) => r.id === event.currentTarget.dataset.id,
    );
    if (!review) return;
    const action = event.currentTarget.dataset.action;
    await this.run(async (context) => {
      const note = await new Promise((resolve) =>
        wx.showModal({
          title: action === 'approve' ? '通过本阶段' : '需要修改',
          content: '只记录本阶段的结果，整卡开发继续。',
          editable: true,
          placeholderText: '填写验收结果和原因',
          success: (r) => resolve(r.confirm ? (r.content || '').trim() : ''),
          fail: () => resolve(''),
        }),
      );
      if (!note || !this.isCurrent(context)) return;
      await this.requestTasks('tasks', 'POST', {
        action: 'stage_review',
        projectId: context.projectId,
        taskId: context.taskId,
        review: { action, id: review.id, revision: review.revision, note },
      });
      if (this.isCurrent(context)) {
        this._lists = {};
        await this.loadContent();
      }
    }, true);
  },
  async accept() {
    if (!this.canWrite()) return;
    const task = this.data.task;
    await this.run(async (context) => {
      const confirmed = await new Promise((resolve) =>
        wx.showModal({
          title: '确认验收完成？',
          content: '这会将卡片标记为已完成。请确认全部验收项已检查。',
          confirmText: '验收完成',
          success: (r) => resolve(r.confirm),
          fail: () => resolve(false),
        }),
      );
      if (!confirmed) return;
      if (!this.isCurrent(context) || !this.matchesTask(task)) return;
      await this.requestTasks('tasks', 'POST', {
        action: 'accept',
        projectId: context.projectId,
        taskId: task.id,
        updatedAt: task.updatedAt,
      });
      if (this.isCurrent(context)) {
        this._lists = {};
        await this.loadContent();
      }
    }, true);
  },
  async more() {
    if (
      !this.data.detailReady ||
      !this.matchesTask(this.data.task) ||
      !this.data.nextCursor
    )
      return;
    await this.run(async (context) => {
      const result = await this.requestTasks(
        `tasks?projectId=${encodeURIComponent(context.projectId)}&taskId=${encodeURIComponent(this.data.task.id)}&cursor=${encodeURIComponent(this.data.nextCursor)}`,
      );
      if (!this.isCurrent(context)) return;
      this.setData({
        activity: [
          ...this.data.activity,
          ...result.activity.items.map(activityView),
        ],
        nextCursor: result.activity.nextCursor,
      });
    });
  },
  copyPair() {
    wx.setClipboardData({ data: this.data.pairingCode });
  },
  toggleDescription() {
    this.setData({ descriptionExpanded: !this.data.descriptionExpanded });
  },
  toggleActivity(event) {
    this.setData({
      activity: this.data.activity.map((item) =>
        item.id === event.currentTarget.dataset.id
          ? { ...item, expanded: !item.expanded }
          : item,
      ),
    });
  },
  accountMenu() {
    if (this.data.writing) return;
    wx.showActionSheet({
      itemList: [this._demoRequest ? '退出演示' : '退出登录'],
      success: (result) => {
        if (result.tapIndex === 0) void this.logout();
      },
    });
  },
  copyLink() {
    const { origin } = require('../../config');
    wx.setClipboardData({ data: `${origin}/mini` });
  },
  copyResource(event) {
    const { origin } = require('../../config');
    const url = event.currentTarget.dataset.url;
    wx.setClipboardData({
      data: url.startsWith('/') ? `${origin}${url}` : url,
    });
  },
  async logout() {
    if (!this.cancelRead()) return;
    this.clearContent();
    this.setData({
      authenticated: false,
      user: null,
      userInitial: '',
      projects: [],
      projectId: '',
      taskId: '',
      comment: '',
      pairingCode: '',
      pairingUntil: '',
    });
    if (this._demoRequest) {
      this._demoRequest = null;
      this.setData({ demoMode: false, viewMode: 'queue' });
      if (this.sessionToken()) await this.run(() => this.loadProjects());
      return;
    }
    await this.run(async (context) => {
      await api('auth', 'POST', { action: 'logout' });
      if (!this.isCurrent(context, false)) return;
      wx.removeStorageSync(tokenKey);
      context.token = '';
      this.clearContent();
    }, true);
  },
});
