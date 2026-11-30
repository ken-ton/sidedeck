import { invoke } from "@tauri-apps/api/core";
import type { RemoteLayout, RemotePatch } from "./remoteProtocol";
import type { Action, DeckData, MacroStep, Stats } from "./deck";

export type MicInput = { name: string; level: number };

export type MonitorInfo = {
  gdiName: string;
  friendlyName: string;
  devicePath: string;
  x: number;
  y: number;
  width: number;
  height: number;
  refresh: number;
  primary: boolean;
};

export type Config = {
  deckMonitor: string | null;
  deckMonitorName: string | null;
  autoDeck: boolean;
  showInTaskbar: boolean;
};

export type InstalledGame = { id: string; title: string; source: "steam" | "epic"; launch: string; art: string | null };
export type UpdateInfo = { version: string; url: string };
export type StartApp = { name: string; target: string; packaged: boolean };
export type DeckStatus = { active: boolean; monitorConnected: boolean };
export type States = { micMuted: boolean | null; defaultOutput: string | null };
export type AudioDevice = { id: string; name: string; isDefault: boolean };
export type NowPlaying = { title: string; artist: string; playing: boolean; thumbnail: string | null };
export type AppVolume = { key: string; name: string; path: string | null; level: number; muted: boolean };
export type Volume = { level: number; muted: boolean };
export type Brightness = { method: "ddc" | "gamma"; value: number; min: number };
export type DisplayMode = { width: number; height: number; refresh: number };
export type WindowApp = { name: string; title: string };
export type PluginField = {
  key: string;
  label: string;
  type: "text" | "number" | "checkbox" | "select";
  default?: unknown;
  options?: PluginOption[];
  optionsFrom?: string;
  dependsOn?: string[];
};
export type PluginOption = { value: string | number; label: string; group?: string };
export type PluginActionDef = { id: string; name: string; description?: string; fields?: PluginField[] };
export type PluginInfo = {
  id: string;
  name: string;
  version: string;
  status: "starting" | "running" | "stopped" | "error";
  error: string | null;
  actions: PluginActionDef[];
};
export type PluginButtonState = { context: string; title?: string | null; icon?: string | null; sub?: string | null; state?: "normal" | "active" | "alert" | null };
export type RemoteInfo = {
  enabled: boolean;
  error: string | null;
  /** IP アドレスとポート。先頭が既定の経路 */
  addresses: string[];
  devices: { id: string; name: string; connected: boolean }[];
  clients: number[];
};
export type PairingInfo = { code: string; qr: string; seconds: number };
export type PowerPlan = { id: string; name: string; active: boolean };

export const api = {
  listMonitors: () => invoke<MonitorInfo[]>("list_monitors"),
  getConfig: () => invoke<Config>("get_config"),
  setDeckMonitor: (devicePath: string, name: string) => invoke<void>("set_deck_monitor", { devicePath, name }),
  setAutoDeck: (enabled: boolean) => invoke<void>("set_auto_deck", { enabled }),
  setShowInTaskbar: (enabled: boolean) => invoke<void>("set_show_in_taskbar", { enabled }),
  deckStatus: () => invoke<DeckStatus>("deck_status"),
  deckEnter: () => invoke<void>("deck_enter"),
  deckExit: () => invoke<void>("deck_exit"),
  setFocusable: (focusable: boolean) => invoke<void>("set_focusable", { focusable }),
  restoreCursor: () => invoke<void>("restore_cursor"),
  openTouchSetup: () => invoke<void>("open_touch_setup"),
  getAutostart: () => invoke<{ enabled: boolean; devBuild: boolean }>("get_autostart"),
  setAutostart: (enabled: boolean) => invoke<void>("set_autostart", { enabled }),

  getDeck: () => invoke<DeckData | null>("get_deck"),
  saveDeck: (deck: DeckData) => invoke<void>("save_deck", { deck }),
  runAction: (action: Action, buttonId?: string) => invoke<string | null>("run_action", { action, buttonId }),
  pressKeys: (keys: string[]) => invoke<void>("press_keys", { keys }),
  releaseKeys: (keys: string[]) => invoke<void>("release_keys", { keys }),
  setShortcuts: (entries: { id: string; keys: string[] }[]) => invoke<{ id: string; error: string | null }[]>("set_shortcuts", { entries }),
  checkShortcut: (keys: string[]) => invoke<string | null>("check_shortcut", { keys }),
  suspendShortcuts: (suspended: boolean) => invoke<void>("suspend_shortcuts", { suspended }),
  setRightCtrlToggle: (enabled: boolean) => invoke<void>("set_right_ctrl_toggle", { enabled }),
  takeStartupWarning: () => invoke<string | null>("take_startup_warning"),
  listPlugins: () => invoke<PluginInfo[]>("list_plugins"),
  pluginGetOptions: (pluginId: string, source: string, settings: Record<string, unknown>) =>
    invoke<PluginOption[]>("plugin_get_options", { pluginId, source, settings }),
  setPluginButtons: (buttons: { pluginId: string; context: string; action: string; settings: Record<string, unknown> }[]) =>
    invoke<void>("set_plugin_buttons", { buttons }),
  reloadPlugins: () => invoke<void>("reload_plugins"),
  openPluginsFolder: () => invoke<void>("open_plugins_folder"),
  checkUpdate: () => invoke<UpdateInfo | null>("check_update"),
  quitApp: () => invoke<void>("quit_app"),
  startKeyRecording: () => invoke<void>("start_key_recording"),
  stopKeyRecording: (keepTiming: boolean) => invoke<MacroStep[]>("stop_key_recording", { keepTiming }),
  getStats: () => invoke<Stats>("get_stats"),
  assistantHasKey: () => invoke<boolean>("assistant_has_key"),
  /** 空文字列で削除 */
  assistantSetKey: (key: string) => invoke<void>("assistant_set_key", { key }),
  /** 結果は "assistant-chat" イベントで届く */
  /** webSearch が null ならウェブ検索を使わない */
  assistantChat: (id: number, model: string, system: string, messages: unknown[], webSearch: { city: string; country: string; timezone: string } | null) =>
    invoke<void>("assistant_chat", { id, model, system, messages, webSearch }),
  assistantCancel: () => invoke<void>("assistant_cancel"),
  /** 話し終わり（無音）まで録音して文字にする。取り消されたら空文字列 */
  /** id は呼ぶたびに増やす。assistantStopListening(id) で、その id 以下の聞き取りを取り消す */
  assistantListen: (device: string, model: string, id: number) => invoke<string>("assistant_listen", { device, model, id }),
  assistantStopListening: (id: number) => invoke<void>("assistant_stop_listening", { id }),
  midiPorts: () => invoke<{ inputs: string[]; outputs: string[] }>("midi_ports"),
  midiSend: (port: string, data: number[]) => invoke<void>("midi_send", { port, data }),
  /** 受信した MIDI は "midi-in" イベントで届く。空ならすべて閉じる */
  midiListen: (ports: string[]) => invoke<void>("midi_listen", { ports }),
  pluginKeyUp: (pluginId: string, actionId: string, context: string, settings: Record<string, unknown>) =>
    invoke<void>("plugin_key_up", { pluginId, actionId, context, settings }),
  /** 録音中のマイクと音量（0〜1） */
  micLevel: () => invoke<MicInput>("mic_level"),
  listAudioInputs: () => invoke<{ id: string; name: string; isDefault: boolean }[]>("list_audio_inputs"),
  /** ダウンロード済みのモデルと、ダウンロード中のモデル */
  whisperModels: () => invoke<{ downloaded: string[]; downloading: string[] }>("whisper_models"),
  /** 進み具合は "whisper-download"、終わり（失敗を含む）は "whisper-download-end" イベントで届く */
  downloadWhisperModel: (model: string) => invoke<void>("download_whisper_model", { model }),
  voicevoxSpeakers: (url: string) => invoke<{ id: number; name: string }[]>("voicevox_speakers", { url }),
  voicevoxSynthesize: (url: string, speaker: number, text: string) => invoke<ArrayBuffer>("voicevox_synthesize", { url, speaker, text }),
  getNowPlaying: () => invoke<NowPlaying | null>("get_now_playing"),
  getStates: () => invoke<States>("get_states"),
  listAudioOutputs: () => invoke<AudioDevice[]>("list_audio_outputs"),
  getIcon: (target: string) => invoke<string | null>("get_icon", { target }),
  listInstalledGames: () => invoke<InstalledGame[]>("list_installed_games"),
  listStartApps: () => invoke<StartApp[]>("list_start_apps"),
  getForegroundApp: () => invoke<WindowApp | null>("get_foreground_app"),
  listWindowApps: () => invoke<WindowApp[]>("list_window_apps"),

  getVolume: () => invoke<Volume>("get_volume"),
  setVolume: (level: number) => invoke<void>("set_volume", { level }),
  writeTextFile: (path: string, contents: string) => invoke<void>("write_text_file", { path, contents }),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),
  listAppVolumes: () => invoke<AppVolume[]>("list_app_volumes"),
  setAppVolume: (key: string, level: number | null, muted: boolean | null) => invoke<void>("set_app_volume", { key, level, muted }),
  setMute: (muted: boolean) => invoke<void>("set_mute", { muted }),
  getBrightness: () => invoke<Brightness>("get_brightness"),
  setBrightness: (value: number) => invoke<void>("set_brightness", { value }),
  listModes: () => invoke<{ current: DisplayMode; modes: DisplayMode[] }>("list_modes"),
  setMode: (mode: DisplayMode) => invoke<void>("set_mode", { mode }),
  listPowerPlans: () => invoke<PowerPlan[]>("list_power_plans"),
  remoteInfo: () => invoke<RemoteInfo>("remote_info"),
  remoteSetEnabled: (enabled: boolean) => invoke<void>("remote_set_enabled", { enabled }),
  remoteStartPairing: (address: string) => invoke<PairingInfo>("remote_start_pairing", { address }),
  remoteCancelPairing: () => invoke<void>("remote_cancel_pairing"),
  remoteRevoke: (id: string) => invoke<void>("remote_revoke", { id }),
  remotePublish: (layout: RemoteLayout | null, patch: RemotePatch) => invoke<void>("remote_publish", { layout, patch }),
  remoteToast: (client: number, message: string) => invoke<void>("remote_toast", { client, message }),
  setPowerPlan: (id: string) => invoke<void>("set_power_plan", { id }),
};

/** 応答が遅いときに問い合わせが溜まらないよう、前の呼び出しが終わるまで次を始めない */
export function once(fn: () => Promise<unknown>) {
  let busy = false;
  return () => {
    if (busy) return;
    busy = true;
    void fn().finally(() => (busy = false));
  };
}

export function throttle<T extends unknown[]>(fn: (...a: T) => void, ms: number) {
  let last = 0;
  let timer: number | undefined;
  return (...a: T) => {
    const now = Date.now();
    window.clearTimeout(timer);
    if (now - last >= ms) {
      last = now;
      fn(...a);
    } else {
      timer = window.setTimeout(() => {
        last = Date.now();
        fn(...a);
      }, ms);
    }
  };
}
