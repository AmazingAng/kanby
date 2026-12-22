type ReleasableLink = {
  kind: string;
  state?: string;
  deliveryRole?: string;
  release?: { commit: string; releasedAt: number };
  releaseTracked?: boolean;
};

/**
 * "已上线 <commit>" once a production release carried this merged PR,
 * "待上线" while the project tracks releases and none has yet, else nothing
 * (unmerged PRs and projects that never record releases stay as they were).
 */
export function releaseLabel(link: ReleasableLink) {
  if (link.kind !== 'pull_request' || link.state !== 'merged') return null;
  if (link.release) return `已上线 ${link.release.commit.slice(0, 7)}`;
  return link.releaseTracked ? '待上线' : null;
}

/** Some merged delivery PR is waiting for a production release. */
export function awaitingRelease(links: ReleasableLink[]) {
  return links.some(
    (link) =>
      link.deliveryRole !== 'reference' && releaseLabel(link) === '待上线',
  );
}
