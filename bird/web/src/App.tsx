import { useEffect, useState } from 'react';
import { Banners, StatusBar } from './components/StatusBar';
import { ToastProvider } from './components/ui';
import { api, getToken, setToken, setUnauthorizedHandler } from './lib/api';
import { live, useLive } from './lib/live';
import { DevicePage } from './pages/DevicePage';
import { HistoryPage } from './pages/HistoryPage';
import { LivePage } from './pages/LivePage';
import { LogPage } from './pages/LogPage';
import { PlanPage } from './pages/PlanPage';
import { SettingsPage } from './pages/SettingsPage';

type Tab = 'live' | 'history' | 'device' | 'plan' | 'settings' | 'log';
const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'live', label: 'Trực tiếp', icon: '🐦' },
  { id: 'history', label: 'Lịch sử', icon: '🎞' },
  { id: 'device', label: 'Thiết bị', icon: '🔋' },
  { id: 'plan', label: 'Lộ trình', icon: '📚' },
  { id: 'settings', label: 'Cài đặt', icon: '⚙️' },
  { id: 'log', label: 'Nhật ký', icon: '📜' },
];

function Login({ onDone }: { onDone: () => void }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setToken(value.trim());
    try {
      await api.status();
      onDone();
    } catch (err) {
      setToken(null);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-h-dvh items-center justify-center p-6">
      <form
        className="card w-full max-w-sm space-y-4 p-6"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="text-center">
          <div className="text-4xl">🐦</div>
          <h1 className="mt-2 text-lg font-semibold">BirdMonitor</h1>
          <p className="text-sm text-slate-400">Nhập API token (biến API_TOKEN trên server)</p>
        </div>
        <input
          className="input"
          type="password"
          autoComplete="current-password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="API token"
          autoFocus
        />
        {error && <p className="text-sm text-red-300">{error}</p>}
        <button className="btn-primary w-full" disabled={busy || value.trim().length < 32}>
          {busy ? 'Đang kiểm tra…' : 'Vào'}
        </button>
      </form>
    </div>
  );
}

function Shell({ onLogout }: { onLogout?: () => void }) {
  const [tab, setTab] = useState<Tab>(() => (location.hash.slice(1) as Tab) || 'live');
  const state = useLive();

  useEffect(() => {
    void live.start();
    return () => live.stop();
  }, []);

  useEffect(() => {
    history.replaceState(null, '', `#${tab}`);
  }, [tab]);

  return (
    <div className="mx-auto min-h-dvh max-w-3xl px-4 pt-[max(env(safe-area-inset-top),1rem)] pb-28 sm:pb-8">
      <header className="mb-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-lg font-semibold">
            🐦 UniveralMonitor
            {state.status && !state.status.ok && <span className="ml-2 text-red-400">●</span>}
          </h1>
          <nav className="hidden gap-1 sm:flex">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`rounded-lg px-3 py-1.5 text-sm ${tab === t.id ? 'bg-ink-700 text-white' : 'text-slate-400 hover:text-white'}`}
              >
                {t.label}
              </button>
            ))}
            {/* UniveralMonitor: the people part (people/serve.py) is served under /u on this site. */}
            <a href="/u/home" className="rounded-lg px-3 py-1.5 text-sm text-slate-400 hover:text-white">
              Người
            </a>
          </nav>
        </div>
        <StatusBar status={state.status} connected={state.connected} />
        <Banners status={state.status} />
      </header>

      <main>
        {tab === 'live' && <LivePage goSettings={() => setTab('settings')} />}
        {tab === 'history' && <HistoryPage />}
        {tab === 'device' && <DevicePage />}
        {tab === 'settings' && <SettingsPage onLogout={onLogout} />}
        {tab === 'plan' && <PlanPage />}
        {tab === 'log' && <LogPage />}
      </main>

      <nav className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-7 border-t border-ink-700 bg-ink-950/95 pb-[env(safe-area-inset-bottom)] backdrop-blur sm:hidden">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`flex flex-col items-center gap-0.5 py-2 text-[11px] ${tab === t.id ? 'text-crest' : 'text-slate-400'}`}
          >
            <span className="text-lg leading-none">{t.icon}</span>
            {t.label}
          </button>
        ))}
        <a href="/u/home" className="flex flex-col items-center gap-0.5 py-2 text-[11px] text-slate-400">
          <span className="text-lg leading-none">🧑</span>
          Người
        </a>
      </nav>
    </div>
  );
}

export function App() {
  const [authed, setAuthed] = useState(() => Boolean(getToken()));
  // Server without API_TOKEN: no login screen at all. undefined = still asking.
  const [authRequired, setAuthRequired] = useState<boolean>();

  useEffect(() => {
    api
      .health()
      .then((h) => setAuthRequired(h.authRequired !== false))
      .catch(() => setAuthRequired(true));
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setToken(null);
      live.stop();
      setAuthed(false);
    });
  }, []);

  return (
    <ToastProvider>
      {authRequired === undefined ? null : authed || !authRequired ? (
        <Shell
          onLogout={
            authRequired
              ? () => {
                  setToken(null);
                  live.stop();
                  setAuthed(false);
                }
              : undefined
          }
        />
      ) : (
        <Login onDone={() => setAuthed(true)} />
      )}
    </ToastProvider>
  );
}
