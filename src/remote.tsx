import { useEffect, useRef, useState, type PointerEvent } from "react";
import ReactDOM from "react-dom/client";
import ButtonFace from "./ButtonFace";
import StatsGraph, { SERIES_COLORS } from "./StatsGraph";
import { sizeOf, STATS_SERIES, type Stats } from "./deck";
import { HISTORY_KEY, type RemoteButton, type RemoteButtonState, type RemoteLayout, type RemotePatch, type ServerMessage } from "./remoteProtocol";
import "./App.css";
import "./remote.css";

const TOKEN_KEY = "sidedeck.remote.token";
const PING_MS = 2000;
const SILENCE_MS = 6000;
const RETRY_MS = 1000;

window.addEventListener("contextmenu", (e) => e.preventDefault());

const store = {
  get: () => {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  },
  set: (token: string | null) => {
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      // プライベートブラウズなどで保存できなくても、開いている間は使える
    }
  },
};

/** コードを履歴に残さない */
const initialCode = new URLSearchParams(location.hash.slice(1)).get("pair");
if (initialCode) history.replaceState(null, "", location.pathname);

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  // iPadOS の Safari は Mac を名乗る
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android スマホ" : "Android タブレット";
  return "ブラウザ";
}

async function pair(code: string): Promise<string> {
  const res = await fetch("/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, name: deviceName() }) });
  if (res.status === 401) throw new Error("コードが違うか、期限が切れています。PC で新しいコードを表示してください。");
  if (!res.ok) throw new Error("登録できませんでした。");
  return (await res.json()).token;
}

function PairForm({ onPaired }: { onPaired: (token: string) => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (c: string) => {
    setBusy(true);
    setError(null);
    try {
      onPaired(await pair(c));
    } catch (e) {
      setError(e instanceof TypeError ? "PC に接続できません。" : e instanceof Error ? e.message : String(e));
      setCode("");
    } finally {
      setBusy(false);
    }
  };
  const tried = useRef(false);
  useEffect(() => {
    if (!initialCode || tried.current) return;
    tried.current = true;
    void submit(initialCode);
  }, []);
  return (
    <form
      className="remote-pair"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(code);
      }}
    >
      <h1>SideDeck</h1>
      <p>PC の SideDeck の「設定 → スマホから操作」に表示されるコードを入力してください。</p>
      <input inputMode="numeric" autoComplete="off" maxLength={8} placeholder="8 桁のコード" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
      {error && <p className="remote-error">{error}</p>}
      <button className="on" disabled={busy || code.length !== 8}>
        登録
      </button>
    </form>
  );
}

function useViewport() {
  const read = () => ({ w: window.innerWidth, h: window.innerHeight });
  const [v, setV] = useState(read);
  useEffect(() => {
    const on = () => setV(read());
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return v;
}

/** Wake Lock は HTTPS か localhost でしか使えない */
function useWakeLock() {
  useEffect(() => {
    const lock = () => {
      if (document.visibilityState === "visible") navigator.wakeLock?.request("screen").catch(() => {});
    };
    lock();
    document.addEventListener("visibilitychange", lock);
    return () => document.removeEventListener("visibilitychange", lock);
  }, []);
}

function Deck({ token, onUnauthorized }: { token: string; onUnauthorized: () => void }) {
  const [layout, setLayout] = useState<RemoteLayout | null>(null);
  const [state, setState] = useState<RemotePatch>({});
  const [online, setOnline] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [stack, setStack] = useState<string[]>([]);
  const [pressed, setPressed] = useState<string[]>([]);
  const socket = useRef<WebSocket | null>(null);
  /** 押している指（pointerId → ボタンの id） */
  const held = useRef(new Map<number, string>());
  const view = useViewport();
  useWakeLock();

  const showToast = (message: string) => {
    setToast(message);
    window.setTimeout(() => setToast((t) => (t === message ? null : t)), 3000);
  };

  const send = (type: "down" | "up" | "cancel", id: string) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ type, id }));
  };

  const releaseAll = () => {
    held.current.forEach((id) => send("cancel", id));
    held.current.clear();
    setPressed([]);
  };

  useEffect(() => {
    let closed = false;
    let retry: number | undefined;
    let heard = 0;

    const connect = () => {
      window.clearTimeout(retry);
      if (closed) return;
      const ws = new WebSocket(`ws://${location.host}/ws`);
      socket.current = ws;
      heard = Date.now();
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token }));
      ws.onmessage = (e) => {
        heard = Date.now();
        const m: ServerMessage = JSON.parse(e.data);
        if (m.type === "layout") {
          setLayout(m.layout);
          setOnline(true);
        } else if (m.type === "state") setState((s) => ({ ...s, ...m.patch }));
        else if (m.type === "toast") showToast(m.message);
        else if (m.type === "unauthorized") onUnauthorized();
      };
      ws.onclose = () => {
        if (socket.current !== ws) return;
        held.current.clear();
        setPressed([]);
        setOnline(false);
        retry = window.setTimeout(connect, RETRY_MS);
      };
    };

    /** close の完了を待つと、相手が消えているときに再接続が遅れる */
    const reconnect = () => {
      const old = socket.current;
      socket.current = null;
      old?.close();
      held.current.clear();
      setPressed([]);
      setOnline(false);
      connect();
    };

    const ping = window.setInterval(() => {
      const ws = socket.current;
      if (!ws || document.visibilityState !== "visible") return;
      if (ws.readyState !== WebSocket.CLOSED && Date.now() - heard > SILENCE_MS) return reconnect();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
    }, PING_MS);

    const visibility = () => {
      if (document.visibilityState === "hidden") return releaseAll();
      if (socket.current?.readyState !== WebSocket.OPEN || Date.now() - heard > PING_MS * 2) reconnect();
    };
    document.addEventListener("visibilitychange", visibility);
    connect();
    return () => {
      closed = true;
      window.clearTimeout(retry);
      window.clearInterval(ping);
      document.removeEventListener("visibilitychange", visibility);
      const ws = socket.current;
      socket.current = null;
      ws?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  if (!layout) return <div className="remote-status">PC に接続しています…</div>;

  const roots = layout.pages.filter((p) => !p.folder);
  const page = layout.pages.find((p) => p.id === stack[stack.length - 1]) ?? roots[0];
  if (!page) return <div className="remote-status">ページがありません</div>;

  const goTo = (next: string[]) => {
    releaseAll();
    setStack(next);
  };

  const down = (e: PointerEvent<HTMLButtonElement>, b: RemoteButton) => {
    if (!online || e.button !== 0 || [...held.current.values()].includes(b.id)) return;
    if (b.disabled || b.folder) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    held.current.set(e.pointerId, b.id);
    setPressed((p) => [...p, b.id]);
    send("down", b.id);
  };

  const up = (e: PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const id = held.current.get(e.pointerId);
    if (id === undefined) return;
    held.current.delete(e.pointerId);
    setPressed((p) => p.filter((x) => x !== id));
    const r = e.currentTarget.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    send(cancelled || !inside ? "cancel" : "up", id);
  };

  const click = (b: RemoteButton) => {
    if (b.disabled) return showToast("この操作は PC で使ってください");
    if (b.folder && layout.pages.some((p) => p.id === b.folder)) goTo([...stack, b.folder]);
  };

  // 縦長の画面では、列を減らして並べ直す（順番は PC と同じ）
  const maxColumns = view.w < 600 ? 3 : 5;
  const flow = view.h > view.w && layout.columns > maxColumns;
  const history = (state[HISTORY_KEY] as Stats[] | undefined) ?? [];
  const buttons = [...page.buttons].sort((a, b) => a.slot - b.slot);

  return (
    <div className={`app remote ${layout.monoEmoji ? "mono-emoji" : ""} ${online ? "" : "offline"}`}>
      <header className="topbar">
        <nav className="tabs">
          {page.folder ? (
            <button className="back" onClick={() => goTo(stack.slice(0, -1))}>
              ← {page.name}
            </button>
          ) : (
            roots.map((p) => (
              <button key={p.id} className={p.id === page.id ? "on" : ""} onClick={() => goTo([p.id])}>
                {p.name}
              </button>
            ))
          )}
        </nav>
        {document.fullscreenEnabled && (
          <button
            className="tool"
            aria-label="全画面"
            onClick={() => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {})}
          >
            ⛶
          </button>
        )}
      </header>
      <main
        className={`grid ${flow ? "flow" : ""}`}
        style={
          flow
            ? { gridTemplateColumns: `repeat(${maxColumns}, 1fr)`, gridAutoRows: `calc((100vw - 20px - ${maxColumns - 1} * 8px) / ${maxColumns})` }
            : { gridTemplateColumns: `repeat(${layout.columns}, 1fr)`, gridTemplateRows: `repeat(${layout.rows}, 1fr)` }
        }
      >
        {buttons.map((b) => {
          const s = state[b.id] as RemoteButtonState | undefined;
          const face = s?.on && b.onFace ? b.onFace : b.face;
          const { w, h } = sizeOf(b.size);
          const series = b.graph ? STATS_SERIES[b.graph]! : [];
          return (
            <button
              key={b.id}
              className={`${s?.cls ?? "key"}${pressed.includes(b.id) ? " pressed" : ""}${b.disabled ? " unavailable" : ""}`}
              style={{
                gridColumn: flow ? `span ${w}` : `${(b.slot % layout.columns) + 1} / span ${w}`,
                gridRow: flow ? `span ${h}` : `${Math.floor(b.slot / layout.columns) + 1} / span ${h}`,
                touchAction: b.hold ? "none" : undefined,
                ...(face.color ? { background: face.color } : {}),
              }}
              onClick={() => click(b)}
              onPointerDown={(e) => down(e, b)}
              onPointerUp={(e) => up(e, false)}
              onPointerCancel={(e) => up(e, true)}
              onLostPointerCapture={(e) => up(e, true)}
            >
              <ButtonFace
                button={{ id: b.id, slot: b.slot, ...face, action: b.calendar ? { type: "calendar", months: 1 } : { type: "none" } }}
                sub={s?.sub}
                override={s && (s.title || s.icon) ? { title: s.title, icon: s.icon } : undefined}
                table={s?.table}
                background={b.graph && <StatsGraph kind={b.graph} history={history} />}
                lineColors={series.length > 1 ? series.map((k) => SERIES_COLORS[k]) : undefined}
              />
            </button>
          );
        })}
      </main>
      {!online && <div className="toast">PC に接続しています…</div>}
      {online && toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function Remote() {
  const [token, setToken] = useState<string | null>(store.get);
  const change = (t: string | null) => {
    store.set(t);
    setToken(t);
  };
  return token ? <Deck token={token} onUnauthorized={() => change(null)} /> : <PairForm onPaired={change} />;
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<Remote />);
