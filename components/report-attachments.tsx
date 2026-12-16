'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { FileTextIcon, PaperclipIcon } from 'lucide-react';

import { ScreenshotThumb } from '@/components/screenshot-evidence';
import { TaskMarkdown } from '@/components/task-markdown';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { attachmentPreviewKind, evidenceParts } from '@/lib/attachment-preview';
import { cn } from '@/lib/utils';

export type ReportAttachment = {
  id: string;
  name: string;
  contentType: string;
  size: number;
  url: string;
  purpose?: 'file' | 'report';
  version?: number;
  latest?: boolean;
  /** Demo board only: the report's text, kept in the browser. */
  previewText?: string;
};

function previewUrl(attachment: ReportAttachment) {
  return attachment.url.startsWith('blob:')
    ? attachment.url
    : `${attachment.url}&preview=1`;
}

export function reportLabel(attachment: ReportAttachment) {
  return attachment.purpose === 'report' && (attachment.version ?? 1) > 1
    ? `${attachment.name} · 第 ${attachment.version} 版`
    : attachment.name;
}

/**
 * Evidence text with `attachment:<id>` shown as the attachment's name (opening
 * its preview) and URLs as links.
 */
export function EvidenceText<T extends ReportAttachment>({
  text,
  attachments,
  onOpen,
}: {
  text: string;
  attachments: T[];
  onOpen: (attachment: T) => void;
}) {
  return (
    <>
      {evidenceParts(text).map((part, index) => {
        if (part.kind === 'text') return <span key={index}>{part.value}</span>;
        if (part.kind === 'link')
          return (
            <a
              key={index}
              href={part.value}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2"
            >
              {part.value}
            </a>
          );
        const attachment = attachments.find((item) => item.id === part.id);
        if (!attachment)
          return (
            <span key={index} className="text-ink-subtle">
              已删除的附件
            </span>
          );
        // Screenshots show as thumbnails; other reports by name.
        if (
          attachmentPreviewKind(attachment.name, attachment.contentType) ===
          'image'
        )
          return (
            <span key={index} className="my-1 mr-1 inline-flex align-top">
              <ScreenshotThumb attachment={attachment} onOpen={onOpen} />
            </span>
          );
        return (
          <button
            key={index}
            type="button"
            onClick={() => onOpen(attachment)}
            className="inline-flex max-w-full items-center gap-1 rounded-md bg-ink/5 px-1.5 py-0.5 align-baseline text-ink underline-offset-2 hover:underline"
          >
            <FileTextIcon className="size-3 shrink-0" aria-hidden />
            <span className="truncate">{reportLabel(attachment)}</span>
            {attachment.latest === false && (
              <span className="text-ink-subtle">（旧版本）</span>
            )}
          </button>
        );
      })}
    </>
  );
}

function TextPreview({
  url,
  markdown,
  text,
}: {
  url: string;
  markdown: boolean;
  text?: string;
}) {
  const [state, setState] = useState<
    { status: 'loading' } | { status: 'error' } | { status: 'ok'; text: string }
  >(text === undefined ? { status: 'loading' } : { status: 'ok', text });
  useEffect(() => {
    if (text !== undefined) return;
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error('preview');
        return response.text();
      })
      .then((text) => setState({ status: 'ok', text }))
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setState({ status: 'error' });
        return error;
      });
    return () => controller.abort();
  }, [url, text]);
  if (state.status === 'loading')
    return <p className="text-sm text-ink-subtle">正在加载…</p>;
  if (state.status === 'error')
    return (
      <p className="text-sm text-destructive">报告加载失败，请下载查看。</p>
    );
  return markdown ? (
    <TaskMarkdown>{state.text}</TaskMarkdown>
  ) : (
    <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-5">
      {state.text}
    </pre>
  );
}

/** Opens a report in the page: HTML runs in a sandboxed frame without Kanby's origin. */
export function ReportPreviewDialog({
  attachment,
  onClose,
}: {
  attachment: ReportAttachment | null;
  onClose: () => void;
}) {
  const kind = attachment
    ? attachmentPreviewKind(attachment.name, attachment.contentType)
    : null;
  return (
    <Dialog
      open={attachment !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {attachment && (
        <DialogContent className="flex h-[min(85vh,52rem)] flex-col sm:max-w-4xl">
          <DialogHeader className="pr-8">
            <DialogTitle className="truncate">
              {reportLabel(attachment)}
            </DialogTitle>
            <DialogDescription className="flex flex-wrap items-center gap-x-3">
              {attachment.latest === false && <span>已有更新的版本</span>}
              {kind === 'html' && (
                <span>HTML 报告在隔离环境中运行，无法访问 Kanby 或网络。</span>
              )}
              <a
                href={attachment.url}
                className="underline underline-offset-2"
                download={attachment.name}
              >
                下载
              </a>
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-ink/10 bg-card">
            {kind === 'image' ? (
              <Image
                src={previewUrl(attachment)}
                alt={attachment.name}
                width={1600}
                height={1200}
                unoptimized
                className="mx-auto h-auto max-h-full w-auto max-w-full object-contain"
              />
            ) : kind === 'html' ? (
              <iframe
                title={attachment.name}
                {...(attachment.previewText === undefined
                  ? { src: previewUrl(attachment) }
                  : { srcDoc: attachment.previewText })}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                className="size-full min-h-[60vh] bg-white"
              />
            ) : kind === 'pdf' && !attachment.url.startsWith('blob:') ? (
              <iframe
                title={attachment.name}
                src={previewUrl(attachment)}
                referrerPolicy="no-referrer"
                className="size-full min-h-[60vh] bg-white"
              />
            ) : kind === 'markdown' || kind === 'text' ? (
              <div className="p-4">
                <TextPreview
                  url={previewUrl(attachment)}
                  markdown={kind === 'markdown'}
                  text={attachment.previewText}
                />
              </div>
            ) : (
              <p className="p-4 text-sm text-ink-subtle">
                这种文件不能在页面里预览，请下载查看。
              </p>
            )}
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}

/** A button that picks one report file and hands it to `onPick`. */
export function ReportPickButton({
  disabled,
  busy,
  onPick,
  className,
}: {
  disabled?: boolean;
  busy?: boolean;
  onPick: (file: File) => void;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) onPick(file);
        }}
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || busy}
        aria-busy={busy}
        className={cn('gap-1.5', className)}
        onClick={() => input.current?.click()}
      >
        <PaperclipIcon className="size-3.5" aria-hidden />
        {busy ? '正在上传报告…' : '附上报告'}
      </Button>
    </>
  );
}
