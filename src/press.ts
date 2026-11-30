import { api } from "./api";
import { midiMessage, type Action, type DeckButton } from "./deck";

const HOLD_MS = 500;
const REPEAT_DELAY_MS = 400;

export type Press = { id: string; timers: number[]; intervals: number[]; fired: boolean; release?: () => void };

/** 押した瞬間に実行し、離したことも伝える（押している間だけ効く操作のため）。長押しの設定があるボタンは除く */
export const momentary = (b: DeckButton) => !b.hold && (b.action.type === "midi" || b.action.type === "plugin");

export function stopPress(p: Press) {
  p.timers.forEach((t) => window.clearTimeout(t));
  p.intervals.forEach((t) => window.clearInterval(t));
  p.release?.();
}

type Handlers = {
  run: (b: DeckButton, a: Action, runId: string, quiet: boolean, origin?: number) => unknown;
  notify: (msg: string, origin?: number) => void;
};

/** 押した瞬間の動作を始める。終えるときは stopPress */
export function beginPress(b: DeckButton, { run, notify }: Handlers, origin?: number): Press {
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
}
