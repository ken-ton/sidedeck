//! スマホやタブレットのブラウザから、同じ LAN 越しにボタンを操作するためのサーバー。
//! 端末が送れるのはボタンの id だけで、操作の中身は画面（React）が自分のデッキから引く。

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc;

use crate::AppState;

const DEFAULT_PORT: u16 = 39510;
const PAIRING_SECONDS: u64 = 300;
const MAX_PAIRING_FAILURES: u32 = 5;
/// 端末は 2 秒ごとに ping を送る。途切れたら、押しっぱなしのキーを離すために切断とみなす
const CLIENT_TIMEOUT: Duration = Duration::from_secs(6);
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteConfig {
    pub enabled: bool,
    pub port: u16,
    pub devices: Vec<Device>,
}

impl Default for RemoteConfig {
    fn default() -> Self {
        Self { enabled: false, port: DEFAULT_PORT, devices: vec![] }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub token_hash: String,
}

struct Pairing {
    code: String,
    expires: Instant,
    failures: u32,
}

impl Pairing {
    fn redeem(slot: &mut Option<Pairing>, code: &str, now: Instant) -> bool {
        let Some(p) = slot else { return false };
        if now >= p.expires {
            *slot = None;
            return false;
        }
        if constant_eq(&p.code, code) {
            *slot = None;
            return true;
        }
        p.failures += 1;
        if p.failures >= MAX_PAIRING_FAILURES {
            *slot = None;
        }
        false
    }
}

struct Client {
    device: String,
    tx: mpsc::UnboundedSender<String>,
}

#[derive(Default)]
struct Hub {
    /// 停止をまたいで認証が終わった接続を登録しないために使う
    generation: u64,
    server: Option<tauri::async_runtime::JoinHandle<()>>,
    error: Option<String>,
    pairing: Option<Pairing>,
    next_client: u64,
    clients: HashMap<u64, Client>,
    layout: Option<Value>,
    state: Map<String, Value>,
}

#[derive(Default)]
pub struct Remote(Mutex<Hub>);

fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(|e| format!("乱数を作れません: {e}"))?;
    Ok(b)
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn hash(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

fn constant_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

fn is_local(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => v4.is_private() || v4.is_loopback() || v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_loopback(),
    }
}

/// DNS リバインディングを防ぐため、Host は IP アドレスか localhost だけを認める
fn host_allowed(host: &str) -> bool {
    let name = host.rsplit_once(':').map_or(host, |(h, _)| h);
    name == "localhost" || name.parse::<Ipv4Addr>().is_ok_and(|ip| is_local(ip.into()))
}

fn same_origin(headers: &HeaderMap) -> bool {
    let get = |k| headers.get(k).and_then(|v| v.to_str().ok());
    matches!((get(header::HOST), get(header::ORIGIN)), (Some(h), Some(o)) if o == format!("http://{h}"))
}

fn static_path(path: &str) -> Option<String> {
    if path == "/" {
        return Some("remote.html".into());
    }
    let name = path.strip_prefix("/assets/")?;
    let ok = !name.is_empty() && !name.contains("..") && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    ok.then(|| format!("assets/{name}"))
}

fn emit_changed(app: &AppHandle) {
    let _ = app.emit("remote-changed", ());
}

fn emit_gone(app: &AppHandle, client: u64) {
    let _ = app.emit("remote-input", json!({ "client": client, "type": "gone", "id": "" }));
}

fn bind_ip() -> Ipv4Addr {
    if cfg!(debug_assertions) && std::env::var_os("SIDEDECK_REMOTE_LOOPBACK").is_some() {
        return Ipv4Addr::LOCALHOST;
    }
    Ipv4Addr::UNSPECIFIED
}

pub fn init(app: &AppHandle) {
    app.manage(Remote::default());
    let enabled = app.state::<AppState>().config.lock().unwrap().remote.enabled;
    if enabled {
        start(app);
    }
}

fn start(app: &AppHandle) {
    let port = app.state::<AppState>().config.lock().unwrap().remote.port;
    let remote = app.state::<Remote>();
    let mut hub = remote.0.lock().unwrap();
    if hub.server.is_some() {
        return;
    }
    let listener = match tauri::async_runtime::block_on(tokio::net::TcpListener::bind((bind_ip(), port))) {
        Ok(l) => l,
        Err(e) => {
            hub.error = Some(format!("ポート {port} で待ち受けを開始できません: {e}"));
            return;
        }
    };
    hub.error = None;
    let router = Router::new()
        .route("/api/pair", post(pair))
        .route("/ws", get(connect))
        .fallback(get(asset))
        .layer(axum::extract::DefaultBodyLimit::max(4096))
        .layer(axum::middleware::from_fn(guard))
        .with_state(app.clone());
    hub.server = Some(tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await;
    }));
}

/// clients を空にすると送信側が閉じ、各接続のループも終わる
fn stop(app: &AppHandle) {
    let remote = app.state::<Remote>();
    let gone: Vec<u64> = {
        let mut hub = remote.0.lock().unwrap();
        hub.generation += 1;
        if let Some(s) = hub.server.take() {
            s.abort();
        }
        hub.error = None;
        hub.pairing = None;
        hub.clients.drain().map(|(id, _)| id).collect()
    };
    for id in gone {
        emit_gone(app, id);
    }
}

async fn guard(ConnectInfo(peer): ConnectInfo<SocketAddr>, req: Request, next: Next) -> Response {
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    if !is_local(peer.ip()) || !host_allowed(host) {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(req).await
}

async fn asset(State(app): State<AppHandle>, uri: Uri) -> Response {
    let Some(path) = static_path(uri.path()) else { return StatusCode::NOT_FOUND.into_response() };
    let is_page = path == "remote.html";
    let Some(a) = app.asset_resolver().get(path) else { return StatusCode::NOT_FOUND.into_response() };
    // Tauri は、見つからないファイルの代わりに index.html を返す
    if !is_page && a.mime_type.starts_with("text/html") {
        return StatusCode::NOT_FOUND.into_response();
    }
    let cache = if is_page { "no-store" } else { "max-age=31536000, immutable" };
    let headers = [
        (header::CONTENT_TYPE, a.mime_type.as_str()),
        (header::CACHE_CONTROL, cache),
        (header::CONTENT_SECURITY_POLICY, CSP),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
    ];
    (headers, a.bytes).into_response()
}

#[derive(Deserialize)]
struct PairRequest {
    code: String,
    name: String,
}

async fn pair(State(app): State<AppHandle>, headers: HeaderMap, body: Bytes) -> Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(req) = serde_json::from_slice::<PairRequest>(&body) else { return StatusCode::BAD_REQUEST.into_response() };
    let redeemed = Pairing::redeem(&mut app.state::<Remote>().0.lock().unwrap().pairing, &req.code, Instant::now());
    if !redeemed {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let (Ok(id), Ok(token)) = (random_bytes::<8>(), random_bytes::<32>()) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let token = hex(&token);
    let name: String = req.name.chars().filter(|c| !c.is_control()).take(40).collect();
    let name = if name.trim().is_empty() { "端末".into() } else { name };
    let st = app.state::<AppState>();
    let id = hex(&id);
    st.config.lock().unwrap().remote.devices.push(Device { id: id.clone(), name, token_hash: hash(&token) });
    if st.save().is_err() {
        st.config.lock().unwrap().remote.devices.retain(|d| d.id != id);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    emit_changed(&app);
    ([(header::CACHE_CONTROL, "no-store")], axum::Json(json!({ "token": token }))).into_response()
}

async fn connect(State(app): State<AppHandle>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let generation = app.state::<Remote>().0.lock().unwrap().generation;
    ws.max_message_size(16 * 1024).on_upgrade(move |socket| session(app, socket, generation))
}

fn authenticate(app: &AppHandle, text: &str) -> Option<String> {
    let v: Value = serde_json::from_str(text).ok()?;
    if v["type"] != "auth" {
        return None;
    }
    let h = hash(v["token"].as_str()?);
    let st = app.state::<AppState>();
    let c = st.config.lock().unwrap();
    c.remote.devices.iter().find(|d| constant_eq(&d.token_hash, &h)).map(|d| d.id.clone())
}

fn register(app: &AppHandle, device: &str, generation: u64) -> Option<(u64, mpsc::UnboundedReceiver<String>)> {
    let (tx, rx) = mpsc::unbounded_channel();
    let remote = app.state::<Remote>();
    let mut hub = remote.0.lock().unwrap();
    // 認証と登録の間に、停止や端末の解除があったかもしれない
    let known = app.state::<AppState>().config.lock().unwrap().remote.devices.iter().any(|d| d.id == device);
    if hub.generation != generation || !known {
        return None;
    }
    // 端末がない間は更新が止まっているので、古い状態は見せない（画面が remote-changed を受けて全体を送り直す）
    if hub.clients.is_empty() {
        hub.layout = None;
        hub.state.clear();
    }
    if let Some(l) = &hub.layout {
        let _ = tx.send(json!({ "type": "layout", "layout": l }).to_string());
        let _ = tx.send(json!({ "type": "state", "patch": hub.state }).to_string());
    }
    hub.next_client += 1;
    let id = hub.next_client;
    hub.clients.insert(id, Client { device: device.to_string(), tx });
    Some((id, rx))
}

/// 停止や解除の後始末（gone）の後に、遅れて届いた操作を実行させない
fn forward_input(app: &AppHandle, client: u64, kind: &str, button: &str) -> bool {
    let remote = app.state::<Remote>();
    let hub = remote.0.lock().unwrap();
    let known = hub.clients.contains_key(&client);
    if known {
        let _ = app.emit("remote-input", json!({ "client": client, "type": kind, "id": button }));
    }
    known
}

async fn send(socket: &mut WebSocket, text: String) -> bool {
    matches!(tokio::time::timeout(CLIENT_TIMEOUT, socket.send(Message::Text(text.into()))).await, Ok(Ok(())))
}

async fn session(app: AppHandle, mut socket: WebSocket, generation: u64) {
    let Ok(Some(Ok(Message::Text(first)))) = tokio::time::timeout(Duration::from_secs(5), socket.recv()).await else { return };
    let Some(device) = authenticate(&app, &first) else {
        let _ = send(&mut socket, json!({ "type": "unauthorized" }).to_string()).await;
        return;
    };
    let Some((id, mut rx)) = register(&app, &device, generation) else { return };
    emit_changed(&app);

    let mut last = Instant::now();
    loop {
        tokio::select! {
            out = rx.recv() => {
                let Some(text) = out else { break };
                if !send(&mut socket, text).await {
                    break;
                }
            }
            input = tokio::time::timeout(CLIENT_TIMEOUT.saturating_sub(last.elapsed()), socket.recv()) => {
                let Ok(Some(Ok(msg))) = input else { break };
                last = Instant::now();
                let Message::Text(text) = msg else { continue };
                let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
                let ok = match v["type"].as_str() {
                    Some("ping") => send(&mut socket, json!({ "type": "pong" }).to_string()).await,
                    Some(kind @ ("down" | "up" | "cancel")) => forward_input(&app, id, kind, v["id"].as_str().unwrap_or_default()),
                    _ => true,
                };
                if !ok {
                    break;
                }
            }
        }
    }

    let removed = app.state::<Remote>().0.lock().unwrap().clients.remove(&id).is_some();
    if removed {
        emit_gone(&app, id);
    }
    emit_changed(&app);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceInfo {
    id: String,
    name: String,
    connected: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
    enabled: bool,
    error: Option<String>,
    addresses: Vec<String>,
    devices: Vec<DeviceInfo>,
    clients: Vec<u64>,
}

/// 既定の経路で使うアドレスを先頭にする（WSL や VPN の仮想アダプターより優先するため）
fn addresses() -> Vec<String> {
    // UDP の connect は経路を決めるだけで、何も送信しない
    let primary = std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| {
            s.connect("192.0.2.1:9")?;
            s.local_addr()
        })
        .ok()
        .map(|a| a.ip());
    let mut ips: Vec<IpAddr> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .map(|i| i.ip())
        .filter(|ip| matches!(ip, IpAddr::V4(v) if v.is_private()))
        .collect();
    ips.sort_by_key(|ip| (Some(*ip) != primary, *ip));
    ips.dedup();
    ips.into_iter().map(|ip| ip.to_string()).collect()
}

#[tauri::command]
pub async fn remote_info(app: AppHandle) -> RemoteInfo {
    let c = app.state::<AppState>().config.lock().unwrap().remote.clone();
    let remote = app.state::<Remote>();
    let hub = remote.0.lock().unwrap();
    RemoteInfo {
        enabled: c.enabled,
        error: hub.error.clone(),
        addresses: addresses().into_iter().map(|a| format!("{a}:{}", c.port)).collect(),
        devices: c
            .devices
            .into_iter()
            .map(|d| DeviceInfo { connected: hub.clients.values().any(|x| x.device == d.id), id: d.id, name: d.name })
            .collect(),
        clients: hub.clients.keys().copied().collect(),
    }
}

/// start が block_on を使うので、非同期ランタイムの外で動く同期コマンドにする
#[tauri::command]
pub fn remote_set_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    let st = app.state::<AppState>();
    st.config.lock().unwrap().remote.enabled = enabled;
    let saved = st.save();
    if enabled { start(&app) } else { stop(&app) }
    emit_changed(&app);
    saved
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInfo {
    code: String,
    /// SVG の data: URL
    qr: String,
    seconds: u64,
}

#[tauri::command]
pub async fn remote_start_pairing(app: AppHandle, address: String) -> Result<PairingInfo, String> {
    use base64::Engine;
    let n = u64::from_le_bytes(random_bytes::<8>()?) % 100_000_000;
    let code = format!("{n:08}");
    let svg = qrcode::QrCode::new(format!("http://{address}/#pair={code}"))
        .map_err(|e| e.to_string())?
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(240, 240)
        .build();
    let remote = app.state::<Remote>();
    let mut hub = remote.0.lock().unwrap();
    if hub.server.is_none() {
        return Err("スマホからの操作がオフになっています".into());
    }
    hub.pairing = Some(Pairing { code: code.clone(), expires: Instant::now() + Duration::from_secs(PAIRING_SECONDS), failures: 0 });
    let qr = format!("data:image/svg+xml;base64,{}", base64::engine::general_purpose::STANDARD.encode(svg));
    Ok(PairingInfo { code, qr, seconds: PAIRING_SECONDS })
}

#[tauri::command]
pub async fn remote_cancel_pairing(app: AppHandle) {
    app.state::<Remote>().0.lock().unwrap().pairing = None;
}

#[tauri::command]
pub async fn remote_revoke(app: AppHandle, id: String) -> Result<(), String> {
    let st = app.state::<AppState>();
    st.config.lock().unwrap().remote.devices.retain(|d| d.id != id);
    let saved = st.save();
    let gone: Vec<u64> = {
        let remote = app.state::<Remote>();
        let mut hub = remote.0.lock().unwrap();
        let ids: Vec<u64> = hub.clients.iter().filter(|(_, c)| c.device == id).map(|(k, _)| *k).collect();
        for c in &ids {
            hub.clients.remove(c);
        }
        ids
    };
    for c in gone {
        emit_gone(&app, c);
    }
    emit_changed(&app);
    saved
}

#[tauri::command]
pub async fn remote_publish(app: AppHandle, layout: Option<Value>, patch: Map<String, Value>) {
    let remote = app.state::<Remote>();
    let mut hub = remote.0.lock().unwrap();
    let mut messages = vec![];
    if let Some(l) = layout {
        messages.push(json!({ "type": "layout", "layout": l }).to_string());
        hub.layout = Some(l);
    }
    if !patch.is_empty() {
        messages.push(json!({ "type": "state", "patch": patch }).to_string());
        hub.state.extend(patch);
    }
    for c in hub.clients.values() {
        for m in &messages {
            let _ = c.tx.send(m.clone());
        }
    }
}

#[tauri::command]
pub async fn remote_toast(app: AppHandle, client: u64, message: String) {
    let remote = app.state::<Remote>();
    let hub = remote.0.lock().unwrap();
    if let Some(c) = hub.clients.get(&client) {
        let _ = c.tx.send(json!({ "type": "toast", "message": message }).to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_local_hosts() {
        for h in ["192.168.1.5:39510", "10.0.0.2", "localhost:39510", "127.0.0.1:1"] {
            assert!(host_allowed(h), "{h}");
        }
        for h in ["", "evil.example:39510", "8.8.8.8:39510", "192.168.1.5.evil.example"] {
            assert!(!host_allowed(h), "{h}");
        }
    }

    #[test]
    fn requires_matching_origin() {
        let h = |o: Option<&str>| {
            let mut m = HeaderMap::new();
            m.insert(header::HOST, "192.168.1.5:39510".parse().unwrap());
            if let Some(o) = o {
                m.insert(header::ORIGIN, o.parse().unwrap());
            }
            m
        };
        assert!(same_origin(&h(Some("http://192.168.1.5:39510"))));
        assert!(!same_origin(&h(Some("http://evil.example"))));
        assert!(!same_origin(&h(None)));
    }

    #[test]
    fn serves_only_the_remote_page_and_assets() {
        assert_eq!(static_path("/").as_deref(), Some("remote.html"));
        assert_eq!(static_path("/assets/a-b_1.js").as_deref(), Some("assets/a-b_1.js"));
        for p in ["/index.html", "/assets/../x", "/assets/..\\x", "/assets/a/b", "/assets/%2e%2e", "/assets/"] {
            assert!(static_path(p).is_none(), "{p}");
        }
    }

    #[test]
    fn pairing_code_is_single_use_limited_and_expires() {
        let now = Instant::now();
        let fresh = || Some(Pairing { code: "12345678".into(), expires: now + Duration::from_secs(10), failures: 0 });

        let mut p = fresh();
        assert!(Pairing::redeem(&mut p, "12345678", now));
        assert!(!Pairing::redeem(&mut p, "12345678", now));

        let mut p = fresh();
        for _ in 0..MAX_PAIRING_FAILURES {
            assert!(!Pairing::redeem(&mut p, "00000000", now));
        }
        assert!(!Pairing::redeem(&mut p, "12345678", now));

        let mut p = fresh();
        assert!(!Pairing::redeem(&mut p, "12345678", now + Duration::from_secs(11)));
    }
}
