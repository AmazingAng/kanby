'use client';

import { useState } from 'react';
import { ListTree, Plus, Trash2 } from 'lucide-react';
import type { SplitChild } from '@/lib/task-split-schema';
import { parseSplitPlan } from '@/lib/task-split-schema';

type Check = { id: string; body: string; verifier?: string };
type Link = {
  url: string;
  repository: string;
  number: number;
  kind: string;
  deliveryRole?: 'required' | 'reference';
};
type Member = { id: string; name: string; login: string };
const field =
  'w-full rounded-lg border border-ink/15 bg-card px-3 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-acid';
const button =
  'rounded-lg border border-ink/15 px-3 py-2 text-xs font-medium disabled:opacity-40';

export function TaskSplitPlanner({
  criteria,
  links,
  members,
  reviewerId,
  evidence = [],
  pending,
  revision,
  busy,
  onConfirm,
}: {
  criteria: Check[];
  links: Link[];
  members: Member[];
  reviewerId: string;
  evidence?: string[];
  pending: boolean;
  revision: number;
  busy: boolean;
  onConfirm: (children: SplitChild[]) => Promise<boolean>;
}) {
  const [titles, setTitles] = useState('');
  const [children, setChildren] = useState<SplitChild[]>([]);
  const [planRevision, setPlanRevision] = useState(revision);
  const [error, setError] = useState('');
  const moved = new Set(children.flatMap((child) => child.acceptanceIds));
  const stale = children.length > 0 && planRevision !== revision;
  const patch = (index: number, update: Partial<SplitChild>) =>
    setChildren((current) =>
      current.map((child, i) =>
        i === index ? { ...child, ...update } : child,
      ),
    );
  function preview() {
    const plan = parseSplitPlan({
      children: titles
        .split('\n')
        .map((title) => title.trim())
        .filter(Boolean)
        .map((title) => ({ title, reviewerId })),
    });
    if (!plan) {
      setError('请填写 1–20 个子卡标题，每行一个，标题不超过 160 个字符。');
      return;
    }
    setChildren(plan);
    setPlanRevision(revision);
    setError('');
  }
  return (
    <fieldset
      disabled={busy}
      className="min-w-0 space-y-4 border-t border-ink/10 pt-4"
    >
      <div>
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <ListTree className="size-4" />
          拆分与分配
        </h3>
        <p className="mt-1 text-xs leading-relaxed text-ink-subtle">
          按可独立验收的批次创建子卡。整体集成要求留在父卡。
        </p>
      </div>
      {!children.length ? (
        <>
          <label className="block space-y-2 text-xs">
            <span>子卡标题 · 每行一个</span>
            <textarea
              className={`${field} min-h-24`}
              value={titles}
              onChange={(event) => setTitles(event.target.value)}
              placeholder={'批次 C · 登录与支付\n批次 D · 停用与恢复'}
            />
          </label>
          <button type="button" className={button} onClick={preview}>
            预览并分配内容
          </button>
        </>
      ) : (
        <>
          {stale && (
            <p
              role="alert"
              className="rounded-lg bg-amber-50 p-3 text-xs text-amber-900"
            >
              父卡已更新，请重新生成拆分方案后确认。
            </p>
          )}
          <div className="space-y-3">
            <h4 className="text-xs font-semibold">分配验收清单</h4>
            <p className="text-xs text-ink-subtle">
              已选条目会移动到子卡，保留验证人类型，重置勾选结果。
            </p>
            {criteria.length ? (
              criteria.map((item) => (
                <label
                  key={item.id}
                  className="grid gap-2 rounded-xl bg-card p-3 sm:grid-cols-[1fr_160px] sm:items-center"
                >
                  <span className="min-w-0 break-words text-xs leading-relaxed">
                    {item.body}
                    <span className="ml-2 text-ink-faint">
                      {item.verifier === 'human'
                        ? '人工验收'
                        : item.verifier === 'ci'
                          ? 'CI 验证'
                          : item.verifier === 'agent'
                            ? 'Agent 验证'
                            : '验收项'}
                    </span>
                  </span>
                  <select
                    className={field}
                    aria-label={`分配 ${item.body}`}
                    value={children.findIndex((child) =>
                      child.acceptanceIds.includes(item.id),
                    )}
                    onChange={(event) => {
                      const target = Number(event.target.value);
                      setChildren((current) =>
                        current.map((child, index) => ({
                          ...child,
                          acceptanceIds: [
                            ...child.acceptanceIds.filter(
                              (id) => id !== item.id,
                            ),
                            ...(index === target ? [item.id] : []),
                          ],
                        })),
                      );
                    }}
                  >
                    <option value={-1}>保留在父卡</option>
                    {children.map((child, index) => (
                      <option key={index} value={index}>
                        {index + 1}. {child.title || '未命名子卡'}
                      </option>
                    ))}
                  </select>
                </label>
              ))
            ) : (
              <p className="text-xs text-ink-faint">
                父卡没有验收项，创建后可以在子卡补充。
              </p>
            )}
          </div>
          <div className="space-y-3">
            {children.map((child, index) => (
              <section
                key={index}
                className="min-w-0 space-y-3 rounded-xl border border-ink/10 bg-card p-4"
              >
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-semibold">
                    子卡 {index + 1} · {child.acceptanceIds.length} 项验收
                  </h4>
                  <button
                    type="button"
                    className="p-1 text-ink-faint"
                    aria-label={`移除子卡 ${index + 1}`}
                    onClick={() =>
                      setChildren((current) =>
                        current.filter((_, i) => i !== index),
                      )
                    }
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
                <label className="block space-y-1 text-xs">
                  <span>标题</span>
                  <input
                    className={field}
                    maxLength={160}
                    value={child.title}
                    onChange={(event) =>
                      patch(index, { title: event.target.value })
                    }
                  />
                </label>
                <label className="block space-y-1 text-xs">
                  <span>交付范围与验收说明</span>
                  <textarea
                    className={field}
                    maxLength={2000}
                    value={child.note}
                    onChange={(event) =>
                      patch(index, { note: event.target.value })
                    }
                    placeholder="这个批次交付什么，如何验证"
                  />
                </label>
                <label className="block space-y-1 text-xs">
                  <span>验收人</span>
                  <select
                    className={field}
                    aria-label={`子卡 ${index + 1} 验收人`}
                    value={child.reviewerId}
                    onChange={(event) =>
                      patch(index, { reviewerId: event.target.value })
                    }
                  >
                    {members.map((member) => (
                      <option key={member.id} value={member.id}>
                        {member.name} (@{member.login})
                      </option>
                    ))}
                  </select>
                </label>
                {links.some((link) => link.kind === 'pull_request') && (
                  <div className="space-y-2">
                    <p className="text-xs font-medium">
                      关联 PR · 可分配给多张子卡
                    </p>
                    {links
                      .filter((link) => link.kind === 'pull_request')
                      .map((link) => {
                        const selected = child.pullRequests.find(
                          (pr) => pr.url === link.url,
                        );
                        return (
                          <div
                            key={link.url}
                            className="flex flex-wrap items-center gap-2 text-xs"
                          >
                            <label className="flex min-w-0 flex-1 items-center gap-2">
                              <input
                                type="checkbox"
                                checked={Boolean(selected)}
                                onChange={(event) =>
                                  patch(index, {
                                    pullRequests: event.target.checked
                                      ? [
                                          ...child.pullRequests,
                                          {
                                            url: link.url,
                                            deliveryRole:
                                              link.deliveryRole ?? 'required',
                                          },
                                        ]
                                      : child.pullRequests.filter(
                                          (pr) => pr.url !== link.url,
                                        ),
                                  })
                                }
                              />
                              <span className="break-all">
                                {link.repository}#{link.number}
                              </span>
                            </label>
                            {selected && (
                              <select
                                aria-label={`子卡 ${index + 1} PR ${link.number} 用途`}
                                className="rounded-lg border border-ink/15 p-2"
                                value={selected.deliveryRole}
                                onChange={(event) =>
                                  patch(index, {
                                    pullRequests: child.pullRequests.map(
                                      (pr) =>
                                        pr.url === link.url
                                          ? {
                                              ...pr,
                                              deliveryRole: event.target
                                                .value as
                                                | 'required'
                                                | 'reference',
                                            }
                                          : pr,
                                    ),
                                  })
                                }
                              >
                                <option value="required">必须 PR</option>
                                <option value="reference">参考 PR</option>
                              </select>
                            )}
                          </div>
                        );
                      })}
                  </div>
                )}
                {evidence.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-xs font-medium">复制交付证据</p>
                    {evidence.map((value) => (
                      <label
                        key={value}
                        className="flex items-start gap-2 text-xs"
                      >
                        <input
                          type="checkbox"
                          checked={child.evidence.includes(value)}
                          onChange={(event) =>
                            patch(index, {
                              evidence: event.target.checked
                                ? [...child.evidence, value]
                                : child.evidence.filter(
                                    (item) => item !== value,
                                  ),
                            })
                          }
                        />
                        <span className="break-all">{value}</span>
                      </label>
                    ))}
                  </div>
                )}
              </section>
            ))}
          </div>
          <button
            type="button"
            className={`${button} inline-flex items-center gap-1`}
            disabled={children.length >= 20}
            onClick={() =>
              setChildren((current) => [
                ...current,
                {
                  title: '',
                  note: '',
                  reviewerId,
                  acceptanceIds: [],
                  pullRequests: [],
                  evidence: [],
                },
              ])
            }
          >
            <Plus className="size-3" />
            添加子卡
          </button>
          <div className="space-y-2 rounded-xl bg-acid/15 p-3 text-xs leading-relaxed">
            <p>
              将创建 {children.length} 张子卡，移动 {moved.size}{' '}
              项验收，父卡保留 {criteria.length - moved.size} 项。
            </p>
            <p>
              负责人继承父卡。PR
              保留在父卡；子卡各自提交验收。全部子卡完成后，父卡才能通过整体验收。
            </p>
            {pending && (
              <p className="font-semibold">
                父卡当前的验收提交将失效，需要按拆分后的范围重新提交。
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={`${button} bg-ink text-background`}
              disabled={busy || stale || !parseSplitPlan({ children })}
              onClick={async () => {
                const plan = parseSplitPlan({ children });
                if (plan && (await onConfirm(plan))) {
                  setChildren([]);
                  setTitles('');
                }
              }}
            >
              {busy ? '正在拆分…' : '确认拆分并分配'}
            </button>
            <button
              type="button"
              className={button}
              onClick={() => {
                setChildren([]);
                setPlanRevision(revision);
              }}
            >
              重新配置
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
    </fieldset>
  );
}
