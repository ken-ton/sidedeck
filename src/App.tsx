import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { open as openFile, save as saveFile } from "@tauri-apps/plugin-dialog";
import { api, AudioDevice, DeckStatus, NowPlaying, PluginButtonState, States, UpdateInfo, WindowApp } from "./api";
import { Action, Automation, pageForApp, canToggle, exportPage, importPage, parsePageFile, formatInfo, HISTORY_SECONDS, showsGraph, Stats, STATS_INFO, STATS_SERIES,cloneButton, CONFIRM_SYSTEM, dropUnknownActions, midiFeedback, midiKey, midiMessage, formatDuration, DeckButton, DeckData, defaultDeck, firstEmptySlot, fits, cellsOf, misplacedButtons, occupancy, sizeOf, Page, pruneOrphanFolders, runsInBackend, shortcutEntries, shortcutUser, SYSTEM_LABELS, TOGGLE_SHORTCUT_ID, toggledFace, uid } from "./deck";
import ButtonEditor from "./ButtonEditor";
import ButtonFace from "./ButtonFace";
import StatsGraph, { SERIES_COLORS } from "./StatsGraph";
import AssistantPad from "./AssistantPad";
import { assistant } from "./assistant";
import Settings from "./Settings";
import SystemPanel from "./SystemPanel";
import CalendarPanel from "./Calendar";
import { onSoundsChange, playSound, stopSounds } from "./sound";
import { obs, ObsState } from "./obs";
import { AUTO_PAGE_KEY, HISTORY_KEY, remoteLayout, remoteUnsupported, type RemoteButtonState, type RemoteInput, type RemotePatch } from "./remoteProtocol";

const HOLD_MS = 500;
const REPEAT_DELAY_MS = 400;
const CONFIRM_MS = 3000;

type Press = { id: string; timers: number[]; intervals: number[]; fired: boolean; release?: () => void };

const TOGGLED_KEY = "sidedeck.toggled";

function loadToggled(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(TOGGLED_KEY) ?? "[]"));
  } catch {
    return new Set();
  }
}

/** startedAt が null なら止まっている。durationMs はタイマーのときだけ */
type TimerState = { startedAt: number | null; elapsed: number; durationMs: number | null; done: boolean; sound: boolean };

const timerElapsed = (t: TimerState, now: number) => t.elapsed + (t.startedAt === null ? 0 : now - t.startedAt);

function beep(ctx: AudioContext) {
  for (let i = 0; i < 3; i++) {
    const at = ctx.currentTime + i * 0.35;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.25, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.25);
    osc.connect(gain).connect(ctx.destination);
    osc.start(at);
    osc.stop(at + 0.25);
  }
}

/** 押した瞬間に実行し、離したことも伝える（押している間だけ効く操作のため）。長押しの設定があるボタンは除く */
const momentary = (b: DeckButton) => !b.hold && (b.action.type === "midi" || b.action.type === "plugin");

function stopPress(p: Press) {
  p.timers.forEach((t) => window.clearTimeout(t));
  p.intervals.forEach((t) => window.clearInterval(t));
  p.release?.();
}

function Clock() {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 10_000);
    return () => clearInterval(t);
  }, []);
  const p = (n: number) => String(n).padStart(2, "0");
  const weekday = "日月火水木金土"[now.getDay()];
  return (
    <span className="clock">
      {p(now.getMonth() + 1)}/{p(now.getDate())} ({weekday}) {p(now.getHours())}:{p(now.getMinutes())}
    </span>
  );
}

function AppsField({ apps, onChange, lastApp }: { apps: string[]; onChange: (apps: string[]) => void; lastApp: WindowApp | null }) {
  const [running, setRunning] = useState<WindowApp[] | null>(null);
  const [manual, setManual] = useState("");
  const add = (name: string) => {
    const n = name.trim().toLowerCase();
    if (!n) return;
    const exe = n.endsWith(".exe") ? n : `${n}.exe`;
    if (!apps.includes(exe)) onChange([...apps, exe]);
  };

  return (
    <section>
      <h2>自動で切り替えるアプリ</h2>
      <p className="hint">ここに登録したアプリが前面に来たら、このページに切り替えます。そのアプリから離れると、元のページに戻ります。</p>
      <div className="chips wrap">
        {apps.map((a) => (
          <button key={a} className="on" onClick={() => onChange(apps.filter((x) => x !== a))}>
            {a} ✕
          </button>
        ))}
        {apps.length === 0 && <span className="hint">未登録</span>}
      </div>
      <div className="chips wrap">
        {lastApp && !apps.includes(lastApp.name) && <button onClick={() => add(lastApp.name)}>＋ 直前に使っていたアプリ（{lastApp.name}）</button>}
        <button onClick={() => api.listWindowApps().then(setRunning)}>＋ 実行中のアプリから選ぶ</button>
      </div>
      {running && (
        <ul className="picker">
          {running.map((w) => (
            <li key={w.name}>
              <button
                className={apps.includes(w.name) ? "on" : ""}
                onClick={() => (apps.includes(w.name) ? onChange(apps.filter((x) => x !== w.name)) : add(w.name))}
              >
                <span>{w.name}</span>
                <small>{w.title}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="inline-add">
        <input value={manual} placeholder="プロセス名を入力（例: code.exe）" onChange={(e) => setManual(e.target.value)} />
        <button
          onClick={() => {
            add(manual);
            setManual("");
          }}
        >
          追加
        </button>
      </div>
    </section>
  );
}

const PAGE_FILTER = [{ name: "SideDeck のページ", extensions: ["json"] }];

function PageEditor({ page, canDelete, lastApp, onSave, onDelete, onExport, onClose }: {
  page: Page;
  canDelete: boolean;
  lastApp: WindowApp | null;
  onSave: (name: string, apps: string[]) => void;
  onDelete: () => void;
  onExport: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(page.name);
  const [apps, setApps] = useState(page.apps ?? []);
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="overlay center" onClick={onClose}>
      <div className="sheet small" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h1>{page.folder ? "フォルダ" : "ページ"}の編集</h1>
          <button className="close" onClick={onClose} aria-label="閉じる">
            ✕
          </button>
        </div>
        <label className="field">
          <span>名前</span>
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {!page.folder && <AppsField apps={apps} onChange={setApps} lastApp={lastApp} />}
        <div className="sheet-actions">
          {canDelete && (
            <button className="danger" onClick={() => (confirm ? onDelete() : setConfirm(true))}>
              {confirm ? "中のボタンごと削除" : "削除"}
            </button>
          )}
          <button onClick={onExport}>ファイルに書き出す</button>
          <span className="spacer" />
          <button className="ghost" onClick={onClose}>
            キャンセル
          </button>
          <button className="on" onClick={() => onSave(name.trim() || page.name, apps)}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [deck, setDeck] = useState<DeckData | null>(null);
  /** 最後が今のページ。フォルダを開くと積まれる。 */
  const [stack, setStack] = useState<string[]>([]);
  const [editing, setEditing] = useState(false);
  const [editor, setEditor] = useState<{ button: DeckButton; isNew: boolean } | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [clipboard, setClipboard] = useState<{ button: DeckButton; pages: Page[] } | null>(null);
  const [pageEdit, setPageEdit] = useState<Page | null>(null);
  const [overlay, setOverlay] = useState<"settings" | "system" | null>(null);
  /** 開いているカレンダーに並べる月数 */
  const [calendar, setCalendar] = useState<number | null>(null);
  const [status, setStatus] = useState<DeckStatus>({ active: false, monitorConnected: false });
  const [states, setStates] = useState<States>({ micMuted: null, defaultOutput: null });
  const [outputs, setOutputs] = useState<AudioDevice[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [flash, setFlash] = useState<{ id: string; ok: boolean } | null>(null);
  const [runningMacros, setRunningMacros] = useState<Set<string>>(new Set());
  const [foreground, setForeground] = useState<WindowApp | null>(null);
  const autoSwitched = useRef<{ page: string; returnTo: string[] } | null>(null);
  /** 登録できなかったショートカット（id → 理由） */
  const [shortcutErrors, setShortcutErrors] = useState<Record<string, string>>({});
  /** ショートカットのイベントから、最新の deck で実行するため */
  const runShortcut = useRef<(id: string) => void>(() => {});
  const runAutomation = useRef<(a: Automation) => void>(() => {});
  /** プラグインが setState で送ってきた見た目（ボタンの id → 状態） */
  const [pluginStates, setPluginStates] = useState<Record<string, PluginButtonState>>({});
  /** 長押しを設定したボタンを押している間の状態 */
  const press = useRef<Press | null>(null);
  /** 編集中のドラッグ。grab はつかんだマスのボタン左上からのずれ */
  const drag = useRef<{ id: string; pointerId: number; x: number; y: number; grab: { col: number; row: number }; active: boolean } | null>(null);
  const [dragView, setDragView] = useState<{ id: string; dx: number; dy: number; target: number | null } | null>(null);
  /** ドラッグを終えた直後の click で編集画面を開かないため */
  const draggedAt = useRef(0);
  const gridRef = useRef<HTMLElement | null>(null);
  const [pressed, setPressed] = useState<string | null>(null);
  const [remoteClients, setRemoteClients] = useState<number[]>([]);
  /** 端末が押しているボタン（`端末:ボタン` → 押下） */
  const remotePresses = useRef(new Map<string, { button: DeckButton; press: Press }>());
  const onRemoteInput = useRef<(e: RemoteInput) => void>(() => {});
  const publishRemote = useRef<() => void>(() => {});
  /** 端末に送り済みの内容 */
  const remoteSent = useRef<{ deck: DeckData | null; buttons: Map<string, string>; history: Stats[] | null; autoPage: string | null | undefined }>({ deck: null, buttons: new Map(), history: null, autoPage: undefined });
  const remoteBusy = useRef(false);
  const [timers, setTimers] = useState<Record<string, TimerState>>({});
  const timersRef = useRef(timers);
  timersRef.current = timers;
  const [now, setNow] = useState(Date.now());
  /** 音はタップ（ユーザー操作）の中で作ったコンテキストでないと鳴らないことがある */
  const audio = useRef<AudioContext | null>(null);
  const anyTimerRunning = Object.values(timers).some((t) => t.startedAt !== null);
  useEffect(() => {
    if (!anyTimerRunning) return;
    const id = window.setInterval(() => {
      const t = Date.now();
      setNow(t);
      const finished = Object.entries(timersRef.current).filter(([, s]) => s.startedAt !== null && s.durationMs !== null && timerElapsed(s, t) >= s.durationMs);
      if (!finished.length) return;
      if (finished.some(([, s]) => s.sound) && audio.current) beep(audio.current);
      setTimers((prev) => {
        const next = { ...prev };
        for (const [id] of finished) if (next[id]) next[id] = { ...next[id], startedAt: null, elapsed: next[id].durationMs ?? 0, done: true };
        return next;
      });
    }, 100);
    return () => window.clearInterval(id);
  }, [anyTimerRunning]);
  const [obsState, setObsState] = useState<ObsState>(obs.state);
  useEffect(() => obs.subscribe(setObsState), []);
  // 受信用のポートに届いた Note / CC の最後の値。0 より大きければ、同じ番号を送るボタンを光らせる
  const [midiValues, setMidiValues] = useState<Map<string, number>>(new Map());
  const midiInput = deck?.midiInput ?? "";
  useEffect(() => {
    setMidiValues(new Map());
    api.midiListen(midiInput ? [midiInput] : []).catch((e) => showToast(String(e)));
    if (!midiInput) return;
    const un = listen<{ port: string; data: number[] }>("midi-in", ({ payload }) => {
      if (payload.port !== midiInput) return;
      const f = midiFeedback(payload.data);
      if (f) setMidiValues((m) => new Map(m).set(f.key, f.value));
    });
    return () => void un.then((f) => f());
  }, [midiInput]);
  const [sounds, setSounds] = useState<Set<string>>(new Set());
  useEffect(() => onSoundsChange(setSounds), []);
  /** 確認待ちの PC の操作（もう一度タップすると実行） */
  const confirming = useRef<{ id: string; at: number } | null>(null);
  /** オンになっているトグルボタンの id */
  const [toggled, setToggled] = useState<Set<string>>(loadToggled);
  useEffect(() => {
    try {
      localStorage.setItem(TOGGLED_KEY, JSON.stringify([...toggled]));
    } catch {
      // 保存できなくても、起動している間は切り替えられる
    }
  }, [toggled]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 3000);
  }, []);

  const commit = useCallback((next: DeckData) => {
    const pruned = pruneOrphanFolders(next);
    setDeck(pruned);
    api.saveDeck(pruned).catch((e) => showToast(`保存できませんでした: ${e}`));
  }, [showToast]);

  useEffect(() => {
    const check = () => api.checkUpdate().then(setUpdate).catch(() => {});
    check();
    const t = setInterval(check, 6 * 60 * 60 * 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    api.getDeck().then((saved) => {
      const d = saved?.version === 1 && saved.pages?.length ? pruneOrphanFolders(dropUnknownActions(saved)) : defaultDeck();
      setDeck(d);
      if (!saved) api.saveDeck(d);
    });
    api.takeStartupWarning().then((w) => {
      if (!w) return;
      setToast(w);
      window.setTimeout(() => setToast((t) => (t === w ? null : t)), 15_000);
    });
    api.deckStatus().then(setStatus);
    api.getForegroundApp().then(setForeground);
    const un = [
      listen<DeckStatus>("deck-status", (e) => setStatus(e.payload)),
      listen<string>("deck-error", (e) => showToast(e.payload)),
      listen<WindowApp>("foreground-app", (e) => setForeground(e.payload)),
      listen<{ id: string; running: boolean; error: string | null }>("macro-state", (e) => {
        const { id, running, error } = e.payload;
        setRunningMacros((prev) => {
          const next = new Set(prev);
          if (running) next.add(id);
          else next.delete(id);
          return next;
        });
        if (error) showToast(`マクロが止まりました: ${error}`);
      }),
      listen<string>("shortcut", (e) => runShortcut.current(e.payload)),
      listen<PluginButtonState>("plugin-state", (e) => {
        const { context, ...patch } = e.payload;
        // 外部 URL を読み込ませない（CSP でも止めているが、表示側でも data: URL だけにする）
        if (typeof patch.icon === "string" && !patch.icon.startsWith("data:image/")) patch.icon = null;
        setPluginStates((prev) => ({ ...prev, [context]: { ...prev[context], ...patch, context } }));
      }),
      listen<{ context: string; message: string }>("plugin-alert", (e) => {
        showToast(e.payload.message);
        if (e.payload.context) {
          setFlash({ id: e.payload.context, ok: false });
          window.setTimeout(() => setFlash(null), 350);
        }
      }),
    ];
    return () => un.forEach((p) => p.then((f) => f()));
  }, [showToast]);

  useEffect(() => {
    let known: number[] = [];
    const load = () =>
      api.remoteInfo().then(({ clients }) => {
        // 新しい端末には全体を送る
        if (clients.some((c) => !known.includes(c))) remoteSent.current = { deck: null, buttons: new Map(), history: null, autoPage: undefined };
        known = clients;
        setRemoteClients(clients);
      });
    void load();
    const un = [listen("remote-changed", load), listen<RemoteInput>("remote-input", (e) => onRemoteInput.current(e.payload))];
    return () => un.forEach((p) => p.then((f) => f()));
  }, []);
  useEffect(() => publishRemote.current());

  const refreshStates = useCallback(() => api.getStates().then(setStates).catch(() => {}), []);
  const [nowPlaying, setNowPlaying] = useState<NowPlaying | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [statsHistory, setStatsHistory] = useState<Stats[]>([]);
  const [clock, setClock] = useState(() => new Date());
  const hasNowPlaying = !!deck?.pages.some((p) => p.buttons.some((b) => b.action.type === "now_playing"));
  useEffect(() => {
    if (!hasNowPlaying) return;
    const load = () => api.getNowPlaying().then(setNowPlaying).catch(() => {});
    load();
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [hasNowPlaying]);
  const hasAudioButtons = !!deck?.pages.some((p) => p.buttons.some((b) => b.action.type === "audio_device"));
  useEffect(() => {
    refreshStates();
    const t = setInterval(refreshStates, 2000);
    return () => clearInterval(t);
  }, [refreshStates]);
  useEffect(() => {
    if (!hasAudioButtons) return;
    const load = () => api.listAudioOutputs().then(setOutputs).catch(() => {});
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [hasAudioButtons]);

  const entries = useMemo(() => (deck ? shortcutEntries(deck) : null), [deck]);
  const entriesKey = JSON.stringify(entries?.map((e) => [e.id, e.keys]));
  useEffect(() => {
    if (!entries) return;
    api.setShortcuts(entries.map(({ id, keys }) => ({ id, keys }))).then((results) => {
      const errors: Record<string, string> = {};
      for (const r of results) if (r.error) errors[r.id] = r.error;
      setShortcutErrors(errors);
      const failed = entries.filter((e) => errors[e.id]).map((e) => e.label);
      if (failed.length) showToast(`登録できなかったショートカットがあります: ${failed.join("、")}`);
    });
    // ショートカットの中身が変わったときだけ登録し直す
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entriesKey]);

  const rightCtrl = deck && !!deck.toggleRightCtrl;
  useEffect(() => {
    if (rightCtrl === null) return;
    api.setRightCtrlToggle(rightCtrl).catch((e) => showToast(String(e)));
  }, [rightCtrl]);

  const pluginButtons = useMemo(
    () =>
      deck?.pages.flatMap((p) =>
        p.buttons.flatMap((b) =>
          b.action.type === "plugin" ? [{ pluginId: b.action.pluginId, context: b.id, action: b.action.actionId, settings: b.action.settings }] : [],
        ),
      ) ?? null,
    [deck],
  );
  const pluginButtonsKey = JSON.stringify(pluginButtons);
  const sentPluginButtons = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    if (!pluginButtons) return;
    api.setPluginButtons(pluginButtons);
    // 設定が変わったボタンや、プラグイン以外の操作になったボタンには、古い表示を残さない（プラグインが送り直す）
    const next = new Map(pluginButtons.map((b) => [b.context, JSON.stringify(b)]));
    const prev = sentPluginButtons.current;
    const stale = [...prev.keys()].filter((id) => next.get(id) !== prev.get(id));
    sentPluginButtons.current = next;
    if (stale.length) setPluginStates((s) => Object.fromEntries(Object.entries(s).filter(([id]) => !stale.includes(id))));
    // 中身が変わったときだけ送る
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pluginButtonsKey]);

  // 止まったプラグインのボタンは、プラグインが送った表示をやめて、ボタン自身の設定に戻す
  useEffect(() => {
    const un = listen("plugins-changed", async () => {
      const running = new Set((await api.listPlugins()).filter((p) => p.status === "running").map((p) => p.id));
      const stopped = new Set((pluginButtons ?? []).filter((b) => !running.has(b.pluginId)).map((b) => b.context));
      if (stopped.size) setPluginStates((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !stopped.has(id))));
    });
    return () => {
      un.then((f) => f());
    };
  }, [pluginButtons]);

  // 通常時はフォーカスを奪わないようにし、編集中だけキーボード入力を受け付ける
  useEffect(() => {
    // 設定画面にもショートカットの記録欄があるので、開いている間はキー入力を受け付ける
    api.setFocusable(editing || overlay === "settings");
    if (!editing) setMoving(null);
  }, [editing, overlay, status.active]);

  // タッチすると Windows がカーソルをその位置へ動かすので、ゲームなどで使っていた元の位置へ戻す
  useEffect(() => {
    if (!status.active || editing || overlay === "settings") return;
    let last = 0;
    const restore = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      // 押している間も指が動くたびにカーソルが付いてくる
      if (e.type === "pointermove") {
        if (e.timeStamp - last < 50) return;
        last = e.timeStamp;
      }
      api.restoreCursor();
    };
    const types = ["pointerdown", "pointermove", "pointerup", "pointercancel"] as const;
    types.forEach((t) => window.addEventListener(t, restore, true));
    return () => types.forEach((t) => window.removeEventListener(t, restore, true));
  }, [editing, overlay, status.active]);

  const roots = useMemo(() => deck?.pages.filter((p) => !p.folder) ?? [], [deck]);
  const page = useMemo(() => {
    if (!deck) return null;
    const id = stack[stack.length - 1];
    return deck.pages.find((p) => p.id === id) ?? roots[0] ?? null;
  }, [deck, stack, roots]);

  const obsConf = deck?.obs?.enabled ? deck.obs : null;
  useEffect(() => {
    obs.configure(obsConf ? { url: obsConf.url, password: obsConf.password } : null);
  }, [obsConf?.url, obsConf?.password, !!obsConf]);
  assistant.configure(deck?.assistant);
  /** 依存配列で比べられるよう JSON 文字列にする */
  const obsInputs = JSON.stringify([...new Set(deck?.pages.flatMap((p) => p.buttons.map((b) => (b.action.type === "obs" && b.action.command === "mute" ? b.action.input : ""))).filter(Boolean))]);
  useEffect(() => {
    if (obsState.status === "connected") void obs.watchMute(JSON.parse(obsInputs));
  }, [obsState.status, obsInputs]);

  // 自動化。イベントのたびに最新の deck の一覧から探す
  const automations = useRef<Automation[]>([]);
  automations.current = (deck?.automations ?? []).filter((a) => a.enabled);
  const fire = useCallback((match: (a: Automation) => boolean) => automations.current.filter(match).forEach((a) => runAutomation.current(a)), []);
  const started = useRef(false);
  useEffect(() => {
    if (!deck || started.current) return;
    started.current = true;
    fire((a) => a.trigger.type === "startup");
  }, [deck, fire]);
  const prevForeground = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevForeground.current;
    const next = foreground?.name ?? null;
    prevForeground.current = next;
    if (prev === next) return;
    fire((a) => (a.trigger.type === "app_blur" && a.trigger.app === prev) || (a.trigger.type === "app_focus" && a.trigger.app === next));
  }, [foreground, fire]);
  const prevActive = useRef<boolean | null>(null);
  useEffect(() => {
    const prev = prevActive.current;
    prevActive.current = status.active;
    if (prev === null || prev === status.active) return;
    fire((a) => a.trigger.type === (status.active ? "deck_enter" : "deck_exit"));
  }, [status.active, fire]);
  /** 接続した直後の状態の取得では発火させない */
  const prevObs = useRef<ObsState | null>(null);
  useEffect(() => {
    const prev = prevObs.current;
    prevObs.current = obsState.status === "connected" ? obsState : null;
    if (!prev || obsState.status !== "connected") return;
    const events: string[] = [];
    if (prev.recording !== obsState.recording) events.push(obsState.recording ? "record_start" : "record_stop");
    if (prev.streaming !== obsState.streaming) events.push(obsState.streaming ? "stream_start" : "stream_stop");
    if (events.length) fire((a) => a.trigger.type === "obs" && events.includes(a.trigger.event));
  }, [obsState, fire]);
  const hasTimeTrigger = !!deck?.automations?.some((a) => a.enabled && a.trigger.type === "time");
  useEffect(() => {
    if (!hasTimeTrigger) return;
    const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    // 起動した分や設定した分にはすぐ実行せず、次に時刻が変わったときから見る
    let last = hhmm(new Date());
    const check = () => {
      const d = new Date();
      const hm = hhmm(d);
      if (hm === last) return;
      last = hm;
      fire((a) => a.trigger.type === "time" && a.trigger.time === hm && (a.trigger.days.length === 0 || a.trigger.days.includes(d.getDay())));
    };
    const t = setInterval(check, 5000);
    return () => clearInterval(t);
  }, [hasTimeTrigger, fire]);

  const infoButtons = remoteClients.length ? deck?.pages.flatMap((p) => p.buttons) : page?.buttons;
  const infos = new Set(infoButtons?.map((b) => b.info).filter(Boolean));
  const needsClock = infos.size > 0;
  // グラフが途切れないよう、ほかのページにグラフのボタンがあれば表示していなくても取り続ける
  const needsStats = STATS_INFO.some((k) => infos.has(k)) || !!deck?.pages.some((p) => p.buttons.some(showsGraph));
  useEffect(() => {
    if (!needsClock && !needsStats) return;
    const tick = () => {
      if (needsClock) setClock(new Date());
      if (needsStats)
        api
          .getStats()
          .then((s) => {
            setStats(s);
            setStatsHistory((h) => [...h.slice(1 - HISTORY_SECONDS), s]);
          })
          .catch(() => {});
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [needsClock, needsStats]);

  // 押している間にページが切り替わるとボタンが消えて pointerup が届かないので、ここで離す
  useEffect(
    () => () => {
      const p = press.current;
      if (!p) return;
      press.current = null;
      setPressed(null);
      stopPress(p);
    },
    [page?.id, editing],
  );

  useEffect(() => {
    if (!deck || !foreground || editing || deck.autoSwitch === false) return;
    const current = stack.length ? stack : roots[0] ? [roots[0].id] : [];
    const currentId = current[current.length - 1];
    const target = pageForApp(deck.pages, foreground.name);
    const auto = autoSwitched.current;
    if (target) {
      if (target.id === currentId) return;
      // 自動切替先から別の自動切替先へ移るときは、最初の戻り先を引き継ぐ
      const returnTo = auto && auto.page === currentId ? auto.returnTo : current;
      autoSwitched.current = { page: target.id, returnTo };
      setStack([target.id]);
    } else if (auto) {
      // 自動で切り替えたページのままなら元に戻す（自分でページを移動していたらそのまま）
      if (auto.page === currentId) setStack(auto.returnTo);
      autoSwitched.current = null;
    }
    // 前面のアプリが変わったときだけ判定する（ページ移動では再判定しない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [foreground]);

  if (!deck || !page) return null;

  const updatePage = (pageId: string, fn: (p: Page) => Page, extra: (d: DeckData) => DeckData = (d) => d) =>
    commit(extra({ ...deck, pages: deck.pages.map((p) => (p.id === pageId ? fn(p) : p)) }));

  /** origin は操作した端末。PC の画面での操作なら undefined */
  const notify = (msg: string, origin?: number) => (origin === undefined ? showToast(msg) : void api.remoteToast(origin, msg).catch(() => {}));

  /** `runId` はマクロの実行・停止やプラグインの識別に使う。長押しの操作はボタンとは別の id で動かす */
  const run = async (b: DeckButton, a: Action = b.action, runId = b.id, quiet = false, origin?: number) => {
    if (origin !== undefined && remoteUnsupported(a)) return notify("この操作は PC で使ってください", origin);
    if (a.type === "now_playing") {
      a = { type: "media", command: "play_pause" };
      window.setTimeout(() => api.getNowPlaying().then(setNowPlaying).catch(() => {}), 300);
    }
    if (a.type === "page") {
      if (deck.pages.some((p) => p.id === a.pageId)) setStack([...stack, a.pageId]);
      else showToast("フォルダが見つかりません");
      return;
    }
    if (a.type === "system_panel") return setOverlay("system");
    if (a.type === "calendar") return setCalendar(a.months);
    // ショートカットや自動化から実行したときは、押してすぐ離したことにする
    if (a.type === "midi") {
      try {
        await api.midiSend(a.port, midiMessage(a, true));
        window.setTimeout(() => void api.midiSend(a.port, midiMessage(a, false)).catch(() => {}), 100);
        return true;
      } catch (e) {
        if (!quiet) notify(String(e), origin);
        return false;
      }
    }
    if (a.type === "timer") {
      tapTimer(b.id, a);
      return true;
    }
    if (a.type === "sound") {
      if (sounds.has(runId) && a.retap !== "overlap") {
        stopSounds(runId);
        if (a.retap === "stop") return true;
      }
      try {
        await playSound(runId, a.path, a.volume);
        return true;
      } catch (e) {
        setFlash({ id: b.id, ok: false });
        window.setTimeout(() => setFlash(null), 350);
        notify(String(e), origin);
        return false;
      }
    }
    const confirmLabel = a.type === "system" && CONFIRM_SYSTEM.includes(a.command) ? SYSTEM_LABELS[a.command] : a.type === "obs" && a.command === "stream" ? (obsState.streaming ? "配信を終了" : "配信を開始") : null;
    if (confirmLabel) {
      // 別の端末や PC での 1 回目のタップでは、確認したことにしない
      const confirmId = `${origin ?? ""}:${runId}`;
      const c = confirming.current;
      if (!c || c.id !== confirmId || Date.now() - c.at > CONFIRM_MS) {
        confirming.current = { id: confirmId, at: Date.now() };
        notify(`もう一度タップすると${confirmLabel}します`, origin);
        return false;
      }
      confirming.current = null;
    }
    if (a.type === "obs") {
      try {
        await runObs(a);
        setFlash({ id: b.id, ok: true });
        return true;
      } catch (e) {
        setFlash({ id: b.id, ok: false });
        notify(e instanceof Error ? e.message : String(e), origin);
        return false;
      } finally {
        window.setTimeout(() => setFlash(null), 350);
      }
    }
    if (!runsInBackend(a)) return;
    let ok = true;
    try {
      const msg = await api.runAction(a, runId);
      setFlash({ id: b.id, ok: true });
      if (msg && !quiet) notify(msg, origin);
    } catch (e) {
      ok = false;
      setFlash({ id: b.id, ok: false });
      notify(String(e), origin);
    }
    window.setTimeout(() => setFlash(null), 350);
    window.setTimeout(refreshStates, 300);
    return ok;
  };

  const runObs = (a: Extract<Action, { type: "obs" }>) => {
    switch (a.command) {
      case "scene":
        return obs.request("SetCurrentProgramScene", { sceneName: a.scene });
      case "record":
        return obs.request("ToggleRecord");
      case "record_pause":
        return obs.request("ToggleRecordPause");
      case "stream":
        return obs.request("ToggleStream");
      case "virtualcam":
        return obs.request("ToggleVirtualCam");
      case "replay":
        return obs.request("ToggleReplayBuffer");
      case "replay_save":
        return obs.request("SaveReplayBuffer");
      case "mute":
        return obs.request("ToggleInputMute", { inputName: a.input });
    }
  };

  const obsActive = (a: Extract<Action, { type: "obs" }>): "active" | "alert" | null => {
    const o = obsState;
    switch (a.command) {
      case "scene":
        return o.scene === a.scene ? "active" : null;
      case "record":
        return o.recording ? "alert" : null;
      case "record_pause":
        return o.recordPaused ? "active" : null;
      case "stream":
        return o.streaming ? "alert" : null;
      case "virtualcam":
        return o.virtualcam ? "active" : null;
      case "replay":
        return o.replayBuffer ? "active" : null;
      case "mute":
        return o.muted[a.input] ? "alert" : null;
      default:
        return null;
    }
  };

  const tapTimer = (id: string, a: Extract<Action, { type: "timer" }>) => {
    if (a.sound && !audio.current) audio.current = new AudioContext();
    void audio.current?.resume();
    const t = Date.now();
    setNow(t);
    setTimers((prev) => {
      const cur = prev[id];
      const next = { ...prev };
      if (a.mode === "timer") {
        if (cur) delete next[id];
        else next[id] = { startedAt: t, elapsed: 0, durationMs: a.seconds * 1000, done: false, sound: a.sound };
      } else if (!cur) {
        next[id] = { startedAt: t, elapsed: 0, durationMs: null, done: false, sound: false };
      } else if (cur.startedAt !== null) {
        next[id] = { ...cur, startedAt: null, elapsed: timerElapsed(cur, t) };
      } else {
        delete next[id];
      }
      return next;
    });
  };

  const isOn = (b: DeckButton) => !!b.toggle && canToggle(b.action) && toggled.has(b.id);

  /** トグルボタンは、操作に成功したときだけオンとオフを切り替える */
  const tap = async (b: DeckButton, origin?: number) => {
    if (!b.toggle || !canToggle(b.action)) return void run(b, b.action, b.id, false, origin);
    const on = toggled.has(b.id);
    const ok = await run(b, on ? b.toggle.action : b.action, on ? `${b.id}:toggle` : b.id, false, origin);
    if (!ok) return;
    setToggled((prev) => {
      const next = new Set(prev);
      if (on) next.delete(b.id);
      else next.add(b.id);
      return next;
    });
  };

  runAutomation.current = (a: Automation) =>
    void run({ id: `auto:${a.id}`, slot: -1, label: a.name, icon: null, color: null, action: a.action }, a.action, `auto:${a.id}`);

  runShortcut.current = (id: string) => {
    for (const p of deck.pages) {
      const b = p.buttons.find((x) => x.id === id);
      if (b) return void tap(b);
    }
  };

  /** 空いていればそこへ移動し、ボタンがあれば入れ替える。大きいボタンが収まらないときは動かさない */
  const moveTo = (slot: number) => {
    const id = moving;
    setMoving(null);
    if (id) moveButton(id, slot);
  };

  const moveButton = (id: string, slot: number) => {
    const src = page.buttons.find((b) => b.id === id);
    if (!src) return;
    const target = occupancy(page.buttons, deck.columns, deck.rows, src.id).get(slot);
    const to = target ? target.slot : slot;
    if (to === src.slot) return;
    const buttons = page.buttons.map((b) => (b.id === src.id ? { ...b, slot: to } : b.id === target?.id ? { ...b, slot: src.slot } : b));
    if (misplacedButtons({ ...page, buttons }, deck.columns, deck.rows) > 0) return showToast("大きさが合わないため、ここには移動できません");
    updatePage(page.id, (p) => ({ ...p, buttons }));
  };

  const placeClone = (source: DeckButton, sourcePages: Page[], slot: number) => {
    if (!fits(page, deck.columns, deck.rows, slot, source.size)) return showToast("ボタンが大きいため、ここには置けません");
    const { button, pages: added } = cloneButton(source, sourcePages, slot);
    updatePage(
      page.id,
      (p) => ({ ...p, buttons: [...p.buttons, button] }),
      (d) => ({ ...d, pages: [...d.pages, ...added] }),
    );
  };

  const duplicate = (b: DeckButton) => {
    const slot = firstEmptySlot(page, deck.columns, deck.rows, b.slot + 1, b.size);
    if (slot === null) return showToast("このページに空きがないため複製できません");
    placeClone(b, deck.pages, slot);
    setEditor(null);
  };

  const copy = (b: DeckButton) => {
    // コピー元があとで変更・削除されても貼り付けられるよう、この時点の内容を保持する
    setClipboard({ button: structuredClone(b), pages: structuredClone(deck.pages) });
    setEditor(null);
  };

  const cellAt = (x: number, y: number) => {
    const el = gridRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const pad = parseFloat(cs.paddingLeft) || 0;
    const gap = parseFloat(cs.columnGap) || 0;
    const w = (rect.width - pad * 2 - gap * (deck.columns - 1)) / deck.columns;
    const h = (rect.height - pad * 2 - gap * (deck.rows - 1)) / deck.rows;
    const col = Math.floor((x - rect.left - pad + gap / 2) / (w + gap));
    const row = Math.floor((y - rect.top - pad + gap / 2) / (h + gap));
    return { col: Math.min(deck.columns - 1, Math.max(0, col)), row: Math.min(deck.rows - 1, Math.max(0, row)) };
  };

  const dragMove = (e: React.PointerEvent<HTMLButtonElement>, b: DeckButton) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.active && Math.hypot(dx, dy) < 10) return;
    d.active = true;
    const cell = cellAt(e.clientX, e.clientY);
    let target: number | null = null;
    if (cell) {
      const col = cell.col - d.grab.col;
      const row = cell.row - d.grab.row;
      if (col >= 0 && row >= 0 && cellsOf(row * deck.columns + col, b.size, deck.columns, deck.rows)) target = row * deck.columns + col;
    }
    setDragView({ id: b.id, dx, dy, target });
  };

  /** ドロップしたら移動する。動かさずに離したときは click に任せる */
  const dragEnd = (b: DeckButton, cancelled: boolean) => {
    const d = drag.current;
    if (!d || d.id !== b.id) return;
    drag.current = null;
    const target = dragView?.id === b.id ? dragView.target : null;
    setDragView(null);
    if (!d.active) return;
    draggedAt.current = Date.now();
    if (!cancelled && target !== null && target !== b.slot) moveButton(b.id, target);
  };

  const pressStart = (e: React.PointerEvent<HTMLButtonElement>, b: DeckButton) => {
    if (editing && !moving && !drag.current) {
      e.currentTarget.setPointerCapture(e.pointerId);
      const cell = cellAt(e.clientX, e.clientY);
      const grab = cell ? { col: Math.max(0, cell.col - (b.slot % deck.columns)), row: Math.max(0, cell.row - Math.floor(b.slot / deck.columns)) } : { col: 0, row: 0 };
      drag.current = { id: b.id, pointerId: e.pointerId, x: e.clientX, y: e.clientY, grab, active: false };
      return;
    }
    if (!editing && momentary(b) && !press.current) {
      e.currentTarget.setPointerCapture(e.pointerId);
      press.current = beginPress(b);
      setPressed(b.id);
      return;
    }
    if (editing || !b.hold || press.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    press.current = beginPress(b);
    setPressed(b.id);
  };

  /** 押した瞬間の動作を始める。終えるときは stopPress */
  const beginPress = (b: DeckButton, origin?: number): Press => {
    const p: Press = { id: b.id, timers: [], intervals: [], fired: false };
    const a = b.action;
    const hold = b.hold;
    if (momentary(b)) {
      p.fired = true;
      if (a.type === "midi") {
        api.midiSend(a.port, midiMessage(a, true)).catch((err) => notify(String(err), origin));
        p.release = () => void api.midiSend(a.port, midiMessage(a, false)).catch(() => {});
      } else if (a.type === "plugin") {
        run(b, a, b.id, false, origin);
        p.release = () => void api.pluginKeyUp(a.pluginId, a.actionId, b.id, a.settings).catch(() => {});
      }
    } else if (hold?.type === "repeat") {
      p.fired = true;
      run(b, a, b.id, false, origin);
      p.timers.push(window.setTimeout(() => p.intervals.push(window.setInterval(() => run(b, a, b.id, true, origin), hold.intervalMs)), REPEAT_DELAY_MS));
    } else if (hold?.type === "press" && a.type === "hotkey") {
      const keys = a.keys;
      p.fired = true;
      api.pressKeys(keys).catch((err) => notify(String(err), origin));
      p.release = () => void api.releaseKeys(keys).catch(() => {});
    } else if (hold?.type === "action") {
      p.timers.push(
        window.setTimeout(() => {
          p.fired = true;
          run(b, hold.action, `${b.id}:hold`, false, origin);
        }, HOLD_MS),
      );
    }
    return p;
  };

  onRemoteInput.current = ({ client, type, id }) => {
    const presses = remotePresses.current;
    if (type === "gone") {
      for (const [key, { press: p }] of [...presses]) {
        if (!key.startsWith(`${client}:`)) continue;
        presses.delete(key);
        stopPress(p);
      }
      return;
    }
    const key = `${client}:${id}`;
    if (type === "down") {
      const b = deck.pages.flatMap((p) => p.buttons).find((x) => x.id === id);
      if (!b || b.noRemote || b.action.type === "page" || remoteUnsupported(b.action) || presses.has(key)) return;
      presses.set(key, { button: b, press: beginPress(b, client) });
      return;
    }
    const held = presses.get(key);
    if (!held) return;
    presses.delete(key);
    stopPress(held.press);
    if (!held.press.fired && type === "up") void tap(held.button, client);
  };

  /** `cancelled` なら、まだ何も実行していなくてもタップとして扱わない */
  const pressEnd = (b: DeckButton, cancelled: boolean) => {
    dragEnd(b, cancelled);
    const p = press.current;
    if (!p || p.id !== b.id) return;
    press.current = null;
    setPressed(null);
    stopPress(p);
    if (!p.fired && !cancelled) run(b);
  };

  const tapSlot = (slot: number, b?: DeckButton) => {
    // 長押しを設定したボタンは pointer イベントで処理する
    if (!editing) return b && !b.hold && !momentary(b) && tap(b);
    if (Date.now() - draggedAt.current < 500) return;
    if (moving) return moveTo(slot);
    if (!b && clipboard) return placeClone(clipboard.button, clipboard.pages, slot);
    setEditor(
      b
        ? { button: b, isNew: false }
        : { button: { id: uid(), slot, label: "", icon: null, color: null, action: { type: "hotkey", keys: [] } }, isNew: true },
    );
  };

  const saveButton = (button: DeckButton, folder: Page | null) => {
    updatePage(
      page.id,
      (p) => ({ ...p, buttons: p.buttons.some((b) => b.id === button.id) ? p.buttons.map((b) => (b.id === button.id ? button : b)) : [...p.buttons, button] }),
      (d) => (folder ? { ...d, pages: [...d.pages, folder] } : d),
    );
    setEditor(null);
  };

  const deleteButton = (button: DeckButton) => {
    const a = button.action;
    updatePage(
      page.id,
      (p) => ({ ...p, buttons: p.buttons.filter((b) => b.id !== button.id) }),
      (d) => (a.type === "page" ? { ...d, pages: d.pages.filter((p) => !(p.folder && p.id === a.pageId)) } : d),
    );
    setEditor(null);
  };

  const addPage = () => {
    const p: Page = { id: uid(), name: `ページ ${roots.length + 1}`, folder: false, buttons: [] };
    commit({ ...deck, pages: [...deck.pages, p] });
    setStack([p.id]);
  };

  const exportToFile = async (p: Page) => {
    try {
      const path = await saveFile({ defaultPath: `${p.name.replace(/[\\/:*?"<>|]/g, "_")}.sidedeck.json`, filters: PAGE_FILTER });
      if (!path) return;
      await api.writeTextFile(path, JSON.stringify(exportPage(deck, p), null, 2));
      showToast("ファイルに書き出しました");
    } catch (e) {
      showToast(String(e));
    }
  };

  const importFromFile = async () => {
    try {
      const path = await openFile({ multiple: false, filters: PAGE_FILTER });
      if (typeof path !== "string") return;
      const { pages, dropped } = importPage(deck, parsePageFile(await api.readTextFile(path)));
      commit({ ...deck, pages: [...deck.pages, ...pages] });
      setStack([pages[0].id]);
      showToast(dropped ? `読み込みました。ボタンの数が合わないため、${dropped} 個のボタンは入りませんでした` : "読み込みました");
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    }
  };

  const tapTab = (p: Page) => {
    if (editing && p.id === page.id) return setPageEdit(p);
    setStack([p.id]);
  };

  /** 名前もアイコンもないボタンは、表示する値を名前の位置に大きく出す */
  const infoAsTitle = (b: DeckButton) => !!b.info && !b.label && !b.icon;
  const subFor = (b: DeckButton, remote = false) => {
    const a = b.action;
    if (editing && !remote && shortcutErrors[b.id]) return "⚠ ショートカット";
    if (b.info && !infoAsTitle(b)) return formatInfo(b.info, clock, stats);
    const ps = a.type === "plugin" ? pluginStates[b.id] : undefined;
    if (ps?.sub) return ps.sub;
    if (a.type === "mic_mute" && states.micMuted) return "ミュート中";
    if (a.type === "now_playing") return nowPlaying ? `${nowPlaying.playing ? "" : "⏸ "}${nowPlaying.artist}` : "再生していません";
    if (a.type === "audio_device" && a.deviceIds.length !== 1) return outputs.find((d) => d.id === states.defaultOutput)?.name ?? null;
    if (a.type === "page") return "📁";
    if (a.type === "macro") return runningMacros.has(b.id) ? "実行中…" : null;
    if (a.type === "timer") {
      const t = timers[b.id];
      if (a.mode === "stopwatch") return formatDuration(t ? timerElapsed(t, now) : 0, true);
      if (t?.done) return "時間です";
      return formatDuration(t ? Math.ceil(((t.durationMs ?? 0) - timerElapsed(t, now)) / 1000) * 1000 : a.seconds * 1000);
    }
    return null;
  };
  const overrideFor = (b: DeckButton) => {
    if (b.info && infoAsTitle(b)) return { title: formatInfo(b.info, clock, stats) };
    if (b.action.type === "plugin") return pluginStates[b.id];
    if (b.action.type === "now_playing" && nowPlaying) return { title: nowPlaying.title, icon: nowPlaying.thumbnail };
  };
  const classFor = (b: DeckButton, remote = false) => {
    const a = b.action;
    const c = ["key"];
    if (a.type === "mic_mute" && states.micMuted) c.push("alert");
    if (a.type === "now_playing") c.push("now-playing");
    if (a.type === "obs") {
      const s = obsActive(a);
      if (s) c.push(s);
    }
    if (a.type === "audio_device" && a.deviceIds.length === 1 && a.deviceIds[0] === states.defaultOutput) c.push("active");
    if (flash?.id === b.id) c.push(flash.ok ? "fired" : "failed");
    if (!remote && moving === b.id) c.push("moving");
    if (!remote && pressed === b.id) c.push("pressed");
    if (isOn(b)) c.push("active");
    if (runningMacros.has(b.id)) c.push("running");
    if (a.type === "timer" && timers[b.id]?.startedAt != null) c.push("running");
    if (a.type === "timer" && timers[b.id]?.done) c.push("blink");
    if (a.type === "midi" && (midiValues.get(midiKey(a)) ?? 0) > 0) c.push("active");
    if (sounds.has(b.id) || sounds.has(`${b.id}:hold`)) c.push("running");
    const ps = a.type === "plugin" ? pluginStates[b.id] : undefined;
    if (ps?.state === "active") c.push("active");
    if (ps?.state === "alert") c.push("alert");
    return c.join(" ");
  };

  const remoteState = (b: DeckButton): RemoteButtonState => {
    const o = overrideFor(b);
    return { cls: classFor(b, true), on: isOn(b), sub: subFor(b, true), title: o?.title, icon: o?.icon, table: !!b.info && infoAsTitle(b) };
  };

  // 送信の順番が入れ替わらないよう 1 つずつ送り、送っている間の変化はまとめて次に送る
  publishRemote.current = () => {
    if (!remoteClients.length || remoteBusy.current) return;
    const sent = remoteSent.current;
    const patch: RemotePatch = {};
    for (const b of deck.pages.flatMap((p) => p.buttons)) {
      const s = remoteState(b);
      const json = JSON.stringify(s);
      if (sent.buttons.get(b.id) === json) continue;
      sent.buttons.set(b.id, json);
      patch[b.id] = s;
    }
    if (sent.history !== statsHistory && deck.pages.some((p) => p.buttons.some(showsGraph))) {
      sent.history = statsHistory;
      patch[HISTORY_KEY] = statsHistory;
    }
    const autoPage = (foreground && pageForApp(deck.pages, foreground.name)?.id) ?? null;
    if (sent.autoPage !== autoPage) {
      sent.autoPage = autoPage;
      patch[AUTO_PAGE_KEY] = autoPage;
    }
    const layout = sent.deck === deck ? null : remoteLayout(deck);
    sent.deck = deck;
    if (!layout && !Object.keys(patch).length) return;
    remoteBusy.current = true;
    api
      .remotePublish(layout, patch)
      .catch(() => {
        remoteSent.current = { deck: null, buttons: new Map(), history: null, autoPage: undefined };
      })
      .finally(() => {
        remoteBusy.current = false;
        publishRemote.current();
      });
  };

  const slots = deck.columns * deck.rows;
  const bySlot = new Map(page.buttons.map((b) => [b.slot, b]));
  const covered = occupancy(page.buttons, deck.columns, deck.rows);
  const dragging = dragView && page.buttons.find((b) => b.id === dragView.id);
  const dropCells = new Set(dragging && dragView.target !== null ? (cellsOf(dragView.target, dragging.size, deck.columns, deck.rows) ?? []) : []);
  const place = (slot: number, size?: DeckButton["size"]) => {
    const { w, h } = sizeOf(size);
    return { gridColumn: `${(slot % deck.columns) + 1} / span ${w}`, gridRow: `${Math.floor(slot / deck.columns) + 1} / span ${h}` };
  };

  return (
    <div className={`app ${editing ? "is-editing" : ""} ${deck.monoEmoji ? "mono-emoji" : ""}`}>
      <header className="topbar">
        {page.folder ? (
          <div className="tabs">
            <button className="back" onClick={() => setStack(stack.slice(0, -1))}>
              ← 戻る
            </button>
            <button className="on" onClick={() => editing && setPageEdit(page)}>
              📁 {page.name}
            </button>
          </div>
        ) : (
          <nav className="tabs">
            {roots.map((p) => (
              <button key={p.id} className={p.id === page.id ? "on" : ""} onClick={() => tapTab(p)}>
                {p.name}
                {!!p.apps?.length && deck.autoSwitch !== false && <span className="auto-mark" title="自動切替あり">⚡</span>}
                {editing && p.id === page.id && " ✎"}
              </button>
            ))}
            {editing && (
              <>
                <button className="ghost" onClick={addPage}>
                  ＋ ページ
                </button>
                <button className="ghost" onClick={importFromFile}>
                  ファイルから読み込む
                </button>
              </>
            )}
          </nav>
        )}
        <div className="topbar-right">
          <Clock />
          <button className={`tool ${editing ? "on" : ""}`} onClick={() => setEditing(!editing)}>
            {editing ? "完了" : "✎ 編集"}
          </button>
          {update && (
            <button className="tool update" onClick={() => openUrl(update.url).catch((e) => showToast(String(e)))} title={`新しいバージョン ${update.version} をダウンロード`}>
              ⬆ {update.version}
            </button>
          )}
          <button className="tool" onClick={() => setOverlay("settings")} aria-label="設定">
            ⚙
          </button>
        </div>
      </header>

      {editing && (
        <div className="edit-hint">
          {moving ? (
            "移動先をタップしてください（ボタンがある場所なら入れ替わります）"
          ) : clipboard ? (
            <>
              <span>
                コピー中:「{clipboard.button.label || "（名前なし）"}」 空いている場所をタップすると貼り付けます（ほかのページにも貼り付けられます）
              </span>
              <button className="hint-action" onClick={() => setClipboard(null)}>
                コピーを解除
              </button>
            </>
          ) : (
            "ボタンをタップして編集、ドラッグで移動、空いている場所をタップして追加。タブをもう一度タップすると名前を変えられます。"
          )}
        </div>
      )}

      <main ref={gridRef} className="grid" style={{ gridTemplateColumns: `repeat(${deck.columns}, 1fr)`, gridTemplateRows: `repeat(${deck.rows}, 1fr)` }}>
        {Array.from({ length: slots }, (_, slot) => {
          const b = bySlot.get(slot);
          if (!b && covered.has(slot)) return null;
          if (!b) {
            return (
              <button key={`empty-${slot}`} className={`key empty ${editing ? "editable" : ""} ${dropCells.has(slot) ? "drop-target" : ""}`} style={place(slot)} onClick={() => tapSlot(slot)} disabled={!editing}>
                {editing && <span className="plus">{clipboard && !moving ? "📋" : "＋"}</span>}
              </button>
            );
          }
          const face = isOn(b) ? toggledFace(b) : b;
          if (!editing && b.action.type === "assistant") {
            return (
              <AssistantPad key={b.id} className="key" style={{ ...place(slot, b.size), ...(face.color ? { background: face.color } : {}) }}>
                <ButtonFace button={face} />
              </AssistantPad>
            );
          }
          return (
            <button
              key={b.id}
              className={`${classFor(b)}${dragView?.id === b.id ? " dragging" : ""}${dragView?.id !== b.id && cellsOf(b.slot, b.size, deck.columns, deck.rows)?.some((c) => dropCells.has(c)) ? " drop-target" : ""}`}
              style={{
                ...place(slot, b.size),
                ...(face.color ? { background: face.color } : {}),
                ...(dragView?.id === b.id ? { transform: `translate(${dragView.dx}px, ${dragView.dy}px)` } : {}),
              }}
              onClick={() => tapSlot(slot, b)}
              onPointerDown={(e) => pressStart(e, b)}
              onPointerMove={(e) => dragMove(e, b)}
              onPointerUp={() => pressEnd(b, false)}
              onPointerCancel={() => pressEnd(b, true)}
              onLostPointerCapture={() => pressEnd(b, true)}
            >
              <ButtonFace
                button={face}
                sub={subFor(b)}
                override={overrideFor(b)}
                table={!!b.info && infoAsTitle(b)}
                background={showsGraph(b) && <StatsGraph kind={b.info!} history={statsHistory} />}
                lineColors={showsGraph(b) && STATS_SERIES[b.info!]!.length > 1 ? STATS_SERIES[b.info!]!.map((k) => SERIES_COLORS[k]) : undefined}
              />
            </button>
          );
        })}
      </main>

      {editor && (
        <ButtonEditor
          initial={editor.button}
          isNew={editor.isNew}
          deck={deck}
          onSave={saveButton}
          onDelete={() => deleteButton(editor.button)}
          onMove={() => {
            setMoving(editor.button.id);
            setEditor(null);
          }}
          onDuplicate={() => duplicate(editor.button)}
          onCopy={() => copy(editor.button)}
          shortcutError={shortcutErrors[editor.button.id] ?? null}
          shortcutUserOf={(keys) => shortcutUser(deck, keys, editor.button.id)}
          sizeFits={(size) => fits(page, deck.columns, deck.rows, editor.button.slot, size, editor.button.id)}
          onClose={() => setEditor(null)}
          onError={showToast}
        />
      )}

      {pageEdit && (
        <PageEditor
          page={pageEdit}
          canDelete={pageEdit.folder || roots.length > 1}
          lastApp={foreground}
          onExport={() => exportToFile(pageEdit)}
          onClose={() => setPageEdit(null)}
          onSave={(name, apps) => {
            const id = pageEdit.id;
            commit({
              ...deck,
              pages: deck.pages.map((p) =>
                p.id === id
                  ? { ...p, name, apps: p.folder ? undefined : apps }
                  : // 同じアプリは 1 つのページにだけ登録する
                    { ...p, apps: p.apps?.filter((a) => !apps.includes(a)) },
              ),
            });
            setPageEdit(null);
          }}
          onDelete={() => {
            const id = pageEdit.id;
            commit({
              ...deck,
              // フォルダを開くボタンも一緒に消す
              pages: deck.pages
                .filter((p) => p.id !== id)
                .map((p) => ({ ...p, buttons: p.buttons.filter((b) => !(b.action.type === "page" && b.action.pageId === id)) })),
            });
            setStack(stack.filter((s) => s !== id));
            setPageEdit(null);
          }}
        />
      )}

      {overlay === "system" && <SystemPanel onClose={() => setOverlay(null)} />}
      {calendar !== null && <CalendarPanel months={calendar} onClose={() => setCalendar(null)} />}
      {overlay === "settings" && (
        <Settings
          deck={deck}
          status={status}
          onDeckChange={commit}
          toggleShortcutError={shortcutErrors[TOGGLE_SHORTCUT_ID] ?? null}
          shortcutUserOf={(keys) => shortcutUser(deck, keys, TOGGLE_SHORTCUT_ID)}
          onResetDeck={() => {
            const d = defaultDeck();
            commit(d);
            setStack([]);
            setOverlay(null);
          }}
          update={update}
          onError={showToast}
          onClose={() => setOverlay(null)}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
