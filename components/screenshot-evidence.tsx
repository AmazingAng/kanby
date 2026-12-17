'use client';

import { useRef, useState } from 'react';
import Image from 'next/image';
import { ImagePlusIcon, XIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { MAX_CRITERION_SCREENSHOTS } from '@/lib/acceptance-verification';
import { imageFiles } from '@/lib/screenshot-file';
import { cn } from '@/lib/utils';
import type { ReportAttachment } from '@/components/report-attachments';

function thumbnailUrl(attachment: ReportAttachment) {
  return attachment.url.startsWith('blob:')
    ? attachment.url
    : `${attachment.url}&preview=1`;
}

export function ScreenshotThumb<T extends ReportAttachment>({
  attachment,
  onOpen,
  onRemove,
}: {
  attachment: T;
  onOpen: (attachment: T) => void;
  onRemove?: (attachment: T) => void;
}) {
  return (
    <span className="relative inline-flex">
      <button
        type="button"
        onClick={() => onOpen(attachment)}
        aria-label={`查看截图 ${attachment.name}`}
        className="overflow-hidden rounded-md border border-ink/10 bg-card focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <Image
          src={thumbnailUrl(attachment)}
          alt={attachment.name}
          width={96}
          height={64}
          unoptimized
          className="h-16 w-24 object-cover"
        />
      </button>
      {onRemove && (
        <button
          type="button"
          onClick={() => onRemove(attachment)}
          aria-label={`移除截图 ${attachment.name}`}
          className="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full bg-ink text-background shadow"
        >
          <XIcon className="size-3" aria-hidden />
        </button>
      )}
    </span>
  );
}

/**
 * Evidence for a human check: a short note and screenshots. Screenshots can
 * be pasted into the note, dropped on the area or picked from disk.
 */
export function ScreenshotEvidence<T extends ReportAttachment>({
  label,
  text,
  onText,
  shots,
  onAdd,
  onRemove,
  onOpen,
  busy,
  disabled,
  required,
}: {
  label: string;
  text: string;
  onText: (value: string) => void;
  shots: T[];
  onAdd: (files: File[]) => void;
  onRemove: (attachment: T) => void;
  onOpen: (attachment: T) => void;
  busy?: boolean;
  disabled?: boolean;
  required?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const full = shots.length >= MAX_CRITERION_SCREENSHOTS;
  const add = (files: File[]) => {
    if (!files.length || disabled || busy) return;
    onAdd(files.slice(0, MAX_CRITERION_SCREENSHOTS - shots.length));
  };
  return (
    <div
      className={cn(
        'grid w-full gap-2 rounded-lg border border-dashed border-ink/15 bg-card/60 p-2',
        dragging && 'border-acid bg-acid/10',
      )}
      onDragOver={(event) => {
        if (![...event.dataTransfer.types].includes('Files')) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        const files = imageFiles(event.dataTransfer.files);
        setDragging(false);
        if (!files.length) return;
        event.preventDefault();
        add(files);
      }}
    >
      <Textarea
        rows={2}
        maxLength={600}
        value={text}
        disabled={disabled}
        aria-label={label}
        placeholder={
          required
            ? '写下验证结果，并粘贴或拖入截图'
            : '写下验证结果，可粘贴或拖入截图'
        }
        onChange={(event) => onText(event.target.value)}
        onPaste={(event) => {
          const files = imageFiles(event.clipboardData?.files);
          if (!files.length) return;
          event.preventDefault();
          add(files);
        }}
        className="min-h-12 resize-none border-ink/10 bg-background text-xs"
      />
      {shots.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {shots.map((shot) => (
            <ScreenshotThumb
              key={shot.id}
              attachment={shot}
              onOpen={onOpen}
              onRemove={disabled || busy ? undefined : onRemove}
            />
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={input}
          type="file"
          accept="image/*"
          multiple
          className="sr-only"
          tabIndex={-1}
          aria-hidden
          onChange={(event) => {
            const files = imageFiles(event.target.files);
            event.target.value = '';
            add(files);
          }}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || busy || full}
          aria-busy={busy}
          className="h-7 gap-1.5 text-xs"
          onClick={() => input.current?.click()}
        >
          <ImagePlusIcon className="size-3.5" aria-hidden />
          {busy ? '正在上传…' : '添加截图'}
        </Button>
        <span className="text-[11px] text-ink-faint">
          {full
            ? `最多 ${MAX_CRITERION_SCREENSHOTS} 张`
            : required
              ? '需要至少 1 张截图'
              : '⌘V 粘贴或拖入截图'}
        </span>
      </div>
    </div>
  );
}
