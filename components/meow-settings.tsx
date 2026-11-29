'use client';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

type State = {
  enabled: boolean;
  account: { hint: string; server: string; lastError: string | null } | null;
};
export function MeowSettings() {
  const [state, setState] = useState<State | null>(null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    fetch('/api/meow', { cache: 'no-store' })
      .then(async (r) => {
        if (!r.ok) throw new Error();
        const data = (await r.json()) as State;
        if (active) setState(data);
      })
      .catch(() => {
        if (active) setMessage('无法读取 Meow 连接，请刷新重试。');
      });
    return () => {
      active = false;
    };
  }, []);
  async function act(action: 'connect' | 'test' | 'disconnect') {
    setBusy(true);
    setMessage('');
    try {
      const r = await fetch('/api/meow', {
        method: action === 'disconnect' ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body:
          action === 'disconnect'
            ? undefined
            : JSON.stringify({
                action,
                ...(action === 'connect' ? { key } : {}),
              }),
      });
      if (!r.ok) {
        setMessage('操作失败，请检查发送密钥和 Meow 连接。');
        return;
      }
      if (action === 'disconnect') {
        setState((s) => (s ? { ...s, account: null } : s));
        setMessage('已断开 Meow。');
      } else {
        setState((await r.json()) as State);
        setKey('');
        setMessage(
          action === 'test'
            ? 'Meow 已接收测试通知，请在选定通道确认收到。'
            : '已连接 Meow。通知通道在 Meow 中管理。',
        );
      }
    } catch {
      setMessage('网络错误，请重试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      id="meow"
      className="scroll-mt-20 rounded-[22px] border border-ink/10 bg-card p-5 sm:p-6"
    >
      <p className="text-xs text-ink-faint">Meow</p>
      <h2 className="mt-1 text-xl font-semibold">通知通道</h2>
      <p className="mt-2 text-xs leading-5 text-ink-subtle">
        先在 Meow 中连接微信或 App，再填入仅用于发送通知的 Device Key。Kanby
        负责通知内容，Meow 负责送达；回复和操作仍在 Kanby 中进行。
      </p>
      {state?.enabled === false ? (
        <p className="mt-4 text-xs">服务器尚未启用 Meow 连接，请联系管理员。</p>
      ) : null}
      {state?.account ? (
        <div className="mt-4 space-y-3 text-xs">
          <p>
            已连接 {state.account.server} · 密钥 …{state.account.hint}
          </p>
          {state.account.lastError ? (
            <p>最近发送未确认，请检查 Meow 连接。</p>
          ) : null}
          <div className="flex gap-2">
            <Button disabled={busy} onClick={() => void act('test')}>
              发送测试通知
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void act('disconnect')}
            >
              断开连接
            </Button>
          </div>
        </div>
      ) : state?.enabled ? (
        <form
          className="mt-4 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void act('connect');
          }}
        >
          <Input
            type="password"
            autoComplete="off"
            aria-label="Meow 发送密钥"
            placeholder="meow_…"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            className="max-w-sm"
          />
          <Button type="submit" disabled={busy || !key.trim()}>
            连接 Meow
          </Button>
        </form>
      ) : null}
      <p className="mt-3 text-xs text-ink-faint">
        从原微信通道迁移时，先在下面解绑旧机器人，再在 Meow 中绑定微信。连接
        Meow 后，个人通知不会重复发送到旧微信通道。
      </p>
      {message ? (
        <output className="mt-3 block text-xs">{message}</output>
      ) : null}
    </section>
  );
}
