'use client';
import { useEffect, useRef, useState } from 'react';
import type { StageReview } from '@/lib/stage-review-schema';

type Props = {
  projectId: string;
  taskId: string;
  userId: string | null;
  owner: boolean;
  members: { id: string; name: string }[];
  criteria: { id: string; body: string }[];
  links: { url: string; kind: string; number: number }[];
  submission?: { id: string; acceptorId: string };
  shipped: boolean;
  onRequiredIncompleteChange?: (count: number) => void;
  /** How many stage reviews the card has, once loaded. */
  onCountChange?: (count: number) => void;
};
const stateLabels = {
  pending: '待验收',
  stale: '交付已变化 · 需重新提交',
  accepted: '已通过',
  returned: '需修改',
};
export function StageReviewPanel(props: Props) {
  const [reviews, setReviews] = useState<StageReview[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [scope, setScope] = useState('');
  const [evidence, setEvidence] = useState('');
  // Default to the card's acceptor, never to the requester: a person should
  // not approve the stage they asked for by accident.
  const [reviewerId, setReviewer] = useState(
    props.submission?.acceptorId ?? '',
  );
  const [checks, setChecks] = useState<string[]>([]);
  const [prs, setPrs] = useState<string[]>([]);
  const [convert, setConvert] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const requiredIncomplete = reviews.filter(
    (review) => review.required && review.state !== 'accepted',
  ).length;
  const onRequiredIncompleteChange = useRef(props.onRequiredIncompleteChange);
  useEffect(() => {
    onRequiredIncompleteChange.current = props.onRequiredIncompleteChange;
  });
  useEffect(() => {
    onRequiredIncompleteChange.current?.(requiredIncomplete);
  }, [requiredIncomplete]);
  const onCountChange = useRef(props.onCountChange);
  useEffect(() => {
    onCountChange.current = props.onCountChange;
  });
  useEffect(() => {
    onCountChange.current?.(reviews.length);
  }, [reviews.length]);
  const url = `/api/task-reviews?${new URLSearchParams({ projectId: props.projectId, taskId: props.taskId })}`;
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error('阶段验收读取失败');
        const data = (await response.json()) as StageReview[];
        if (active) setReviews(data);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : '读取失败');
      }
    };
    void load();
    const interval = setInterval(() => {
      if (!document.hidden) void load();
    }, 5000);
    return () => {
      active = false;
      controller.abort();
      clearInterval(interval);
    };
  }, [url]);
  async function send(command: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/task-reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...command,
          projectId: props.projectId,
          taskId: props.taskId,
        }),
      });
      const result = (await response.json()) as StageReview & {
        error?: string;
      };
      if (!response.ok) throw new Error(result.error ?? '请求失败');
      setReviews((current) => [
        result,
        ...current.filter((r) => r.id !== result.id),
      ]);
      if (command.action === 'create') {
        setOpen(false);
        setTitle('');
        setScope('');
        setEvidence('');
        setChecks([]);
        setPrs([]);
        setConvert(false);
        setRequestId(crypto.randomUUID());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '请求失败');
    } finally {
      setBusy(false);
    }
  }
  const toggle = (values: string[], value: string) =>
    values.includes(value)
      ? values.filter((v) => v !== value)
      : [...values, value];
  const inputClass =
    'w-full rounded-lg border border-ink/15 bg-card p-2 text-sm';
  const buttonClass =
    'rounded-lg border border-ink/15 px-3 py-2 text-xs font-medium disabled:opacity-40';
  return (
    <section
      className="space-y-3 rounded-2xl border border-ink/10 p-4"
      aria-label="分阶段验收"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">
          分阶段验收{' '}
          <span className="text-ink-subtle">{reviews.length || ''}</span>
        </h3>
        {!props.shipped && (
          <button
            type="button"
            className={buttonClass}
            onClick={() => setOpen(!open)}
          >
            {open ? '收起' : '发起分阶段验收'}
          </button>
        )}
      </div>
      <p className="text-xs text-ink-subtle">
        验收指定范围，开发可以继续。通过阶段不会完成整张卡片。
      </p>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {open && (
        <div className="space-y-3 border-t border-ink/10 pt-3">
          <label className="block text-xs">
            阶段名称
            <input
              className={inputClass}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="批次 C · dev 验收"
              maxLength={160}
            />
          </label>
          <label className="block text-xs">
            范围、环境和版本
            <textarea
              className={inputClass}
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              placeholder="本次检查什么、在哪个环境、哪个部署版本，以及通过条件"
              maxLength={4000}
            />
          </label>
          <label className="block text-xs">
            验收人
            <select
              className={inputClass}
              aria-label="阶段验收人"
              value={reviewerId}
              onChange={(e) => setReviewer(e.target.value)}
            >
              <option value="">请选择</option>
              {props.members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="space-y-2 text-xs">
            <legend className="mb-2 font-medium">
              本阶段清单（仍保留在原卡）
            </legend>
            {props.criteria.map((c) => (
              <label key={c.id} className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={checks.includes(c.id)}
                  onChange={() => setChecks(toggle(checks, c.id))}
                />
                <span>{c.body}</span>
              </label>
            ))}
          </fieldset>
          <fieldset className="space-y-2 text-xs">
            <legend className="mb-2 font-medium">绑定 PR 版本</legend>
            {props.links
              .filter((l) => l.kind === 'pull_request')
              .map((l) => (
                <label key={l.url} className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={prs.includes(l.url)}
                    onChange={() => setPrs(toggle(prs, l.url))}
                  />
                  <span className="break-all">{l.url}</span>
                </label>
              ))}
          </fieldset>
          <label className="block text-xs">
            交付证据（每行一条）
            <textarea
              className={inputClass}
              value={evidence}
              onChange={(e) => setEvidence(e.target.value)}
              placeholder="部署版本、测试结果或证据链接"
            />
          </label>
          {props.submission && (
            <label className="flex gap-2 text-xs">
              <input
                type="checkbox"
                checked={convert}
                onChange={(e) => setConvert(e.target.checked)}
              />
              将当前整卡提交转为本阶段验收，并恢复开发轮次；保留历史和全部清单。
            </label>
          )}
          <button
            type="button"
            className={`${buttonClass} bg-ink text-canvas`}
            disabled={
              busy ||
              !title.trim() ||
              !scope.trim() ||
              !reviewerId ||
              !evidence.trim()
            }
            onClick={() =>
              void send({
                action: 'create',
                id: requestId,
                title,
                scope,
                reviewerId,
                acceptanceIds: checks,
                pullRequests: prs,
                evidence: evidence
                  .split('\n')
                  .map((x) => x.trim())
                  .filter(Boolean),
                required: true,
                ...(convert && props.submission
                  ? { convertSubmissionId: props.submission.id }
                  : {}),
              })
            }
          >
            提交阶段验收
          </button>
        </div>
      )}
      {reviews.map((review) => {
        const mayReview = props.owner || props.userId === review.reviewerId;
        const mayDecide = props.members.some((m) => m.id === props.userId);
        const mayResubmit =
          mayReview ||
          (review.submitterKind === 'human' &&
            props.userId === review.submitterId);
        return (
          <article
            key={review.id}
            className="space-y-2 border-t border-ink/10 pt-3"
          >
            <div className="flex flex-wrap justify-between gap-2 text-sm">
              <strong>{review.title}</strong>
              <span className="text-xs text-ink-subtle">
                {stateLabels[review.state]}
              </span>
            </div>
            <p className="text-xs text-ink-subtle">
              {props.members.find((m) => m.id === review.reviewerId)?.name ??
                '已离开项目'}{' '}
              · 第 {review.revision} 版 ·{' '}
              {review.required ? '整卡完成前必须通过' : '参考验收'}
            </p>
            <p className="whitespace-pre-wrap break-words text-sm">
              {review.scope}
            </p>
            {review.acceptanceIds.length > 0 && (
              <ul className="list-inside list-disc text-xs">
                {review.acceptanceIds.map((id) => (
                  <li key={id}>
                    {props.criteria.find((c) => c.id === id)?.body ??
                      '原验收项已变化'}
                  </li>
                ))}
              </ul>
            )}
            {review.pullRequests.map((url) => (
              <a
                key={url}
                href={url}
                target="_blank"
                rel="noreferrer"
                className="block break-all text-xs underline"
              >
                {url}
              </a>
            ))}
            {review.evidence.map((v, i) => (
              <p
                key={i}
                className="whitespace-pre-wrap break-words text-xs text-ink-subtle"
              >
                {v}
              </p>
            ))}
            {review.note && (
              <p className="whitespace-pre-wrap text-sm">
                验收反馈：{review.note}
              </p>
            )}
            {!props.shipped &&
              ((mayDecide && review.status === 'pending') ||
                (mayResubmit &&
                  ['stale', 'returned'].includes(review.state))) && (
                <>
                  <textarea
                    className={inputClass}
                    aria-label={`${review.title} 验收记录`}
                    value={notes[review.id] ?? ''}
                    onChange={(e) =>
                      setNotes({ ...notes, [review.id]: e.target.value })
                    }
                    placeholder="通过／需修改的原因；重新提交时填写当前版本的交付证据"
                  />
                  <div className="flex flex-wrap gap-2">
                    {mayDecide && review.status === 'pending' && (
                      <>
                        <button
                          type="button"
                          className={buttonClass}
                          disabled={
                            busy ||
                            review.state === 'stale' ||
                            !notes[review.id]?.trim()
                          }
                          onClick={() =>
                            void send({
                              action: 'approve',
                              id: review.id,
                              revision: review.revision,
                              note: notes[review.id],
                            })
                          }
                        >
                          通过本阶段
                        </button>
                        <button
                          type="button"
                          className={buttonClass}
                          disabled={busy || !notes[review.id]?.trim()}
                          onClick={() =>
                            void send({
                              action: 'request_changes',
                              id: review.id,
                              revision: review.revision,
                              note: notes[review.id],
                            })
                          }
                        >
                          需要修改
                        </button>
                      </>
                    )}
                    {mayReview && review.required && (
                      <button
                        type="button"
                        className={buttonClass}
                        title="所选清单或 PR 已无法恢复时，改为参考验收，不再阻止整卡完成"
                        disabled={busy || !notes[review.id]?.trim()}
                        onClick={() =>
                          void send({
                            action: 'waive',
                            id: review.id,
                            revision: review.revision,
                            note: notes[review.id],
                          })
                        }
                      >
                        不再要求
                      </button>
                    )}
                    {mayResubmit &&
                      ['stale', 'returned'].includes(review.state) && (
                        <button
                          type="button"
                          className={buttonClass}
                          disabled={busy || !notes[review.id]?.trim()}
                          onClick={() =>
                            void send({
                              action: 'resubmit',
                              id: review.id,
                              revision: review.revision,
                              evidence: [notes[review.id]],
                            })
                          }
                        >
                          按当前版本重新提交
                        </button>
                      )}
                  </div>
                </>
              )}
          </article>
        );
      })}
    </section>
  );
}
