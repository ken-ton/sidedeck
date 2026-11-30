import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import ReactDOM from "react-dom/client";
import ButtonFace from "./ButtonFace";
import StatsGraph, { SERIES_COLORS } from "./StatsGraph";
import { sizeOf, STATS_SERIES, type Stats } from "./deck";
import { AUTO_PAGE_KEY, HISTORY_KEY, type RemoteButton, type RemoteButtonState, type RemoteLayout, type RemotePatch, type ServerMessage } from "./remoteProtocol";
import "./App.css";
import "./remote.css";

const TOKEN_KEY = "sidedeck.remote.token";
const AUTO_KEY = "sidedeck.remote.auto";
const PING_MS = 2000;
const SILENCE_MS = 6000;
const RETRY_MS = 1000;
/** スクロールできる画面で、押下とスクロールを見分けるまでの時間と動き */
const PRESS_DELAY_MS = 150;
const PRESS_SLOP_PX = 8;
/** 短いタップでも、押している時間として相手に伝わる長さ */
const MIN_PRESS_MS = 50;

window.addEventListener("contextmenu", (e) => e.preventDefault());

const store = {
  get: (key: string) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key: string, value: string | null) => {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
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
  const [auto, setAuto] = useState(() => store.get(AUTO_KEY) !== "off");
  const autoSwitched = useRef<{ page: string; returnTo: string[] } | null>(null);
  const socket = useRef<WebSocket | null>(null);
  /** 押している指（pointerId → ボタンの id） */
  const held = useRef(new Map<number, string>());
  /** 押下かスクロールかまだ決まっていない指 */
  const pending = useRef(new Map<number, { button: RemoteButton; x: number; y: number; timer: number }>());
  /** 押している間に意味があるボタンの id */
  const holdIds = useRef(new Set<string>());
  const grid = useRef<HTMLElement | null>(null);
  const [scrollable, setScrollable] = useState(false);
  const view = useViewport();
  useWakeLock();

  const showToast = (message: string) => {
    setToast(message);
    window.setTimeout(() => setToast((t) => (t === message ? null : t)), 3000);
  };

  const send = (type: "down" | "up" | "cancel", id: string) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ type, id }));
  };

  const dropPending = (pointerId: number) => {
    window.clearTimeout(pending.current.get(pointerId)?.timer);
    pending.current.delete(pointerId);
  };

  const clearHeld = () => {
    [...pending.current.keys()].forEach(dropPending);
    held.current.clear();
    setPressed([]);
  };

  const releaseAll = () => {
    held.current.forEach((id) => send("cancel", id));
    clearHeld();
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
          holdIds.current = new Set(m.layout.pages.flatMap((p) => p.buttons.filter((b) => b.hold).map((b) => b.id)));
          setLayout(m.layout);
          setOnline(true);
        } else if (m.type === "state") setState((s) => ({ ...s, ...m.patch }));
        else if (m.type === "toast") showToast(m.message);
        else if (m.type === "unauthorized") onUnauthorized();
      };
      ws.onclose = () => {
        if (socket.current !== ws) return;
        clearHeld();
        setOnline(false);
        retry = window.setTimeout(connect, RETRY_MS);
      };
    };

    /** close の完了を待つと、相手が消えているときに再接続が遅れる */
    const reconnect = () => {
      const old = socket.current;
      socket.current = null;
      old?.close();
      clearHeld();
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

  const autoPage = state[AUTO_PAGE_KEY] as string | null | undefined;
  const autoOn = auto && !!layout?.autoSwitch;
  useEffect(() => {
    if (!layout || autoPage === undefined) return;
    if (!autoOn) {
      autoSwitched.current = null;
      return;
    }
    const firstRoot = layout.pages.find((p) => !p.folder);
    const current = stack.length ? stack : firstRoot ? [firstRoot.id] : [];
    const currentId = current[current.length - 1];
    const prev = autoSwitched.current;
    if (autoPage) {
      if (autoPage === currentId) return;
      // 自動切替先から別の自動切替先へ移るときは、最初の戻り先を引き継ぐ
      autoSwitched.current = { page: autoPage, returnTo: prev?.page === currentId ? prev.returnTo : current };
      releaseAll();
      setStack([autoPage]);
    } else if (prev) {
      // 自分でページを移動していたら、戻さない
      if (prev.page === currentId) {
        releaseAll();
        setStack(prev.returnTo);
      }
      autoSwitched.current = null;
    }
    // 前面のアプリか設定が変わったときだけ判定する（ページ移動では再判定しない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPage, autoOn]);

  useLayoutEffect(() => {
    const g = grid.current;
    setScrollable(!!g?.classList.contains("flow") && g.scrollHeight > g.clientHeight);
  });

  // 押し始めたあとの指の動きで、スクロールに変わらないようにする。React の onTouchMove は passive なので使えない
  const ready = !!layout;
  useEffect(() => {
    const g = grid.current;
    if (!g) return;
    const move = (e: TouchEvent) => {
      if (e.cancelable && [...held.current.values()].some((id) => holdIds.current.has(id))) e.preventDefault();
    };
    g.addEventListener("touchmove", move, { passive: false });
    return () => g.removeEventListener("touchmove", move);
  }, [ready]);

  if (!layout) return <div className="remote-status">PC に接続しています…</div>;

  const roots = layout.pages.filter((p) => !p.folder);
  const page = layout.pages.find((p) => p.id === stack[stack.length - 1]) ?? roots[0];
  if (!page) return <div className="remote-status">ページがありません</div>;

  const goTo = (next: string[]) => {
    releaseAll();
    setStack(next);
  };

  const begin = (key: number, b: RemoteButton) => {
    if ([...held.current.values()].includes(b.id)) return;
    held.current.set(key, b.id);
    setPressed((p) => [...p, b.id]);
    send("down", b.id);
  };

  const down = (e: PointerEvent<HTMLButtonElement>, b: RemoteButton) => {
    if (!online || e.button !== 0 || [...held.current.values()].includes(b.id)) return;
    if (b.disabled || b.folder) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (!b.hold || !scrollable || e.pointerType === "mouse") return begin(e.pointerId, b);
    const { pointerId, clientX: x, clientY: y } = e;
    const timer = window.setTimeout(() => {
      pending.current.delete(pointerId);
      begin(pointerId, b);
    }, PRESS_DELAY_MS);
    pending.current.set(pointerId, { button: b, x, y, timer });
  };

  const move = (e: PointerEvent) => {
    const p = pending.current.get(e.pointerId);
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > PRESS_SLOP_PX) dropPending(e.pointerId);
  };

  const end = (key: number, type: "up" | "cancel") => {
    const id = held.current.get(key);
    if (id === undefined) return;
    held.current.delete(key);
    setPressed((p) => p.filter((x) => x !== id));
    send(type, id);
  };

  const up = (e: PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const waiting = pending.current.get(e.pointerId);
    if (waiting) {
      dropPending(e.pointerId);
      if (cancelled) return;
      // このあとの lostpointercapture で取り消されないよう、指の id とは別の鍵で持つ
      const key = -1 - e.pointerId;
      begin(key, waiting.button);
      window.setTimeout(() => end(key, "up"), MIN_PRESS_MS);
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    end(e.pointerId, cancelled || !inside ? "cancel" : "up");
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
        {layout.autoSwitch && (
          <button
            className={`tool ${auto ? "on" : ""}`}
            aria-label="アプリに合わせてページを切り替える"
            aria-pressed={auto}
            onClick={() => {
              store.set(AUTO_KEY, auto ? "off" : null);
              setAuto(!auto);
              showToast(auto ? "ページの自動切替: オフ" : "ページの自動切替: オン");
            }}
          >
            ⚡
          </button>
        )}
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
        ref={grid}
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
                touchAction: b.hold && !scrollable ? "none" : undefined,
                ...(face.color ? { background: face.color } : {}),
              }}
              onClick={() => click(b)}
              onPointerDown={(e) => down(e, b)}
              onPointerMove={move}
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
  const [token, setToken] = useState(() => store.get(TOKEN_KEY));
  const change = (t: string | null) => {
    store.set(TOKEN_KEY, t);
    setToken(t);
  };
  return token ? <Deck token={token} onUnauthorized={() => change(null)} /> : <PairForm onPaired={change} />;
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<Remote />);
