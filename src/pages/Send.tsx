import { useState } from 'react';
import type { Item } from '../lib/types.ts';
import { checkLimits } from '../lib/items.ts';
import { Composer } from '../components/Composer.tsx';
import { Notice, Segmented } from '../components/ui.tsx';
import { SendOnline } from './SendOnline.tsx';
import { SendDrop } from './SendDrop.tsx';
import { SendOffline } from './SendOffline.tsx';

type Mode = 'online' | 'drop' | 'offline';
const EXPLAIN: Record<Mode, string> = {
  online: 'Live 6-character code or link. Direct P2P with global encrypted relay (up to 2 GB). Best when both devices are online now.',
  drop: 'End-to-end encrypted link (up to 100 MB) that works across timezones — close your tab after upload, auto-deletes after download or 24h.',
  offline: 'Your screen plays a looping QR animation and the other device scans it with its camera. No internet needed. Best for small things.',
};

export function SendPage() {
  const [items, setItems] = useState<Item[]>([]);
  const [mode, setMode] = useState<Mode>('online');
  const [sharing, setSharing] = useState(false);
  const problem = checkLimits(items);

  if (sharing) {
    if (mode === 'online') {
      return <SendOnline items={items} onBack={() => setSharing(false)} onSwitchOffline={() => setMode('offline')} />;
    }
    if (mode === 'drop') {
      return <SendDrop items={items} onBack={() => setSharing(false)} onSwitchOnline={() => setMode('online')} />;
    }
    return <SendOffline items={items} setItems={(f) => setItems(f)} onBack={() => setSharing(false)} />;
  }
  return (
    <div className="grid gap-6">
      <h1 className="text-4xl">Send</h1>
      <Composer items={items} setItems={(f) => setItems(f)} />
      <section aria-label="How to deliver" className="grid gap-2">
        <h2 className="text-lg">How should it travel?</h2>
        <Segmented<Mode>
          label="Delivery mode"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'online', label: 'Online code' },
            { value: 'drop', label: 'Encrypted link' },
            { value: 'offline', label: 'Offline QR' },
          ]}
        />
        <p className="m-0 text-muted" aria-live="polite">{EXPLAIN[mode]}</p>
      </section>
      {problem && <Notice tone="error">{problem}</Notice>}
      <button type="button" className="btn btn-primary" disabled={items.length === 0 || !!problem} onClick={() => setSharing(true)}>
        {mode === 'online' ? 'Get a code' : mode === 'drop' ? 'Prepare encrypted link' : 'Prepare QR animation'}
      </button>
    </div>
  );
}
