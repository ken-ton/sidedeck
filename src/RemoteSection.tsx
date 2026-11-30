import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, type PairingInfo, type RemoteInfo } from "./api";

export default function RemoteSection({ onError }: { onError: (msg: string) => void }) {
  const [info, setInfo] = useState<RemoteInfo | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [pairing, setPairing] = useState<PairingInfo | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);

  useEffect(() => {
    let count: number | null = null;
    const load = () =>
      api.remoteInfo().then((i) => {
        setInfo(i);
        // 登録が済んだコードはもう使えない
        if (count !== null && i.devices.length > count) setPairing(null);
        count = i.devices.length;
      });
    void load();
    const un = listen("remote-changed", load);
    return () => {
      un.then((f) => f());
      void api.remoteCancelPairing();
    };
  }, []);

  useEffect(() => {
    if (!pairing) return;
    const t = window.setTimeout(() => setPairing(null), pairing.seconds * 1000);
    return () => window.clearTimeout(t);
  }, [pairing]);

  if (!info) return null;
  const selected = address && info.addresses.includes(address) ? address : info.addresses[0];
  const startPairing = (a: string) => {
    setAddress(a);
    api.remoteStartPairing(a).then(setPairing).catch((e) => onError(String(e)));
  };

  return (
    <section>
      <h2>スマホから操作</h2>
      <label className="switch-row">
        <span>同じネットワークのスマホやタブレットから操作する</span>
        <input
          type="checkbox"
          className="switch"
          checked={info.enabled}
          onChange={(e) => {
            setPairing(null);
            api.remoteSetEnabled(e.target.checked).catch((err) => onError(String(err)));
          }}
        />
      </label>
      {info.error && <p className="hint warn">{info.error}</p>}
      {info.enabled && !info.error && (
        <>
          {!selected && <p className="hint warn">LAN のアドレスが見つかりません。ネットワークの接続を確認してください。</p>}
          {info.addresses.length > 1 && (
            <label className="field">
              <span>この PC のアドレス（つながらないときは変えてください）</span>
              <select value={selected} onChange={(e) => (pairing ? startPairing(e.target.value) : setAddress(e.target.value))}>
                {info.addresses.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </label>
          )}
          {selected && (
            <div className="chips">
              <button
                onClick={() => {
                  if (!pairing) return startPairing(selected);
                  setPairing(null);
                  void api.remoteCancelPairing();
                }}
              >
                {pairing ? "登録をやめる" : "端末を登録"}
              </button>
            </div>
          )}
          {pairing && (
            <>
              <img className="remote-qr" src={pairing.qr} alt="登録用の QR コード" />
              <div className="remote-code">{pairing.code}</div>
              <p className="hint">
                端末のカメラで QR コードを読み取るか、ブラウザで http://{selected} を開いてコードを入力してください。コードは 5 分間、1 台にだけ使えます。
              </p>
            </>
          )}
        </>
      )}
      {info.devices.length > 0 && (
        <ul className="plugin-list">
          {info.devices.map((d) => (
            <li key={d.id}>
              <div>
                <strong>{d.name}</strong> <small>{d.id.slice(0, 4)}</small>
              </div>
              {d.connected && <span className="badge status-running">接続中</span>}
              <button
                className="danger"
                onClick={() => {
                  if (confirm !== d.id) return setConfirm(d.id);
                  setConfirm(null);
                  api.remoteRevoke(d.id).catch((e) => onError(String(e)));
                }}
              >
                {confirm === d.id ? "もう一度タップで解除" : "解除"}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="hint">
        登録した端末は、この PC のキー入力やアプリの起動などを実行できます。通信は暗号化されないため、自宅など<strong>信頼できるネットワークでだけ</strong>オンにしてください。初めてオンにすると Windows ファイアウォールの確認が出るので、プライベート ネットワークだけを許可します。
      </p>
    </section>
  );
}
