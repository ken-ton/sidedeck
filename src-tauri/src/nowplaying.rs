use base64::Engine;
use serde::Serialize;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::channel;
use std::time::Duration;
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSessionManager as Manager, GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
};
use windows::Storage::Streams::{DataReader, IRandomAccessStreamReference};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NowPlaying {
    title: String,
    artist: String,
    playing: bool,
    /// data URL
    thumbnail: Option<String>,
}

struct Thumb {
    /// アプリ・曲名・アーティスト
    key: String,
    url: Option<String>,
    failures: u32,
}

/// サムネイルは曲が変わったときだけ読み直す
static THUMB: Mutex<Option<Thumb>> = Mutex::new(None);
const MAX_THUMB_FAILURES: u32 = 5;

static MANAGER: Mutex<Option<Manager>> = Mutex::new(None);
static BUSY: AtomicBool = AtomicBool::new(false);
const TIMEOUT: Duration = Duration::from_secs(3);

/// 再生しているアプリが応答しないと、問い合わせはいつまでも返らない。
/// 待ちを打ち切り、返ってくるまで次を始めない（始めると、待っているスレッドが溜まり続ける）
pub fn get() -> Result<Option<NowPlaying>, String> {
    query_once(&BUSY, TIMEOUT, || {
        let r = query();
        if r.is_err() {
            *MANAGER.lock().unwrap() = None;
        }
        r.map_err(|e| e.to_string())
    })
}

fn query_once<T: Send + 'static>(busy: &'static AtomicBool, timeout: Duration, f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    if busy.swap(true, Ordering::SeqCst) {
        return Err("前の問い合わせがまだ終わっていません".into());
    }
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let r = f();
        busy.store(false, Ordering::SeqCst);
        let _ = tx.send(r);
    });
    rx.recv_timeout(timeout).map_err(|_| "再生しているアプリが応答しません".to_string())?
}

fn manager() -> windows::core::Result<Manager> {
    if let Some(m) = MANAGER.lock().unwrap().clone() {
        return Ok(m);
    }
    let m = Manager::RequestAsync()?.get()?;
    *MANAGER.lock().unwrap() = Some(m.clone());
    Ok(m)
}

fn query() -> windows::core::Result<Option<NowPlaying>> {
    let manager = manager()?;
    let Ok(session) = manager.GetCurrentSession() else {
        return Ok(None);
    };
    let props = session.TryGetMediaPropertiesAsync()?.get()?;
    let title = props.Title()?.to_string();
    let artist = props.Artist()?.to_string();
    if title.is_empty() && artist.is_empty() {
        return Ok(None);
    }
    let playing = session.GetPlaybackInfo()?.PlaybackStatus()? == Status::Playing;
    let key = format!("{}\u{0}{title}\u{0}{artist}", session.SourceAppUserModelId()?);
    let cached = THUMB.lock().unwrap().take().filter(|t| t.key == key);
    let mut thumb = cached.unwrap_or(Thumb { key, url: None, failures: 0 });
    // 曲が変わった直後は画像がまだないことがあるので、取れなかったときは何度か取り直す
    if thumb.url.is_none() && thumb.failures < MAX_THUMB_FAILURES {
        thumb.url = props.Thumbnail().ok().and_then(|r| read_thumbnail(&r).ok());
        thumb.failures += u32::from(thumb.url.is_none());
    }
    let thumbnail = thumb.url.clone();
    *THUMB.lock().unwrap() = Some(thumb);
    Ok(Some(NowPlaying { title, artist, playing, thumbnail }))
}

fn read_thumbnail(r: &IRandomAccessStreamReference) -> windows::core::Result<String> {
    let stream = r.OpenReadAsync()?.get()?;
    let size = stream.Size()? as u32;
    let content_type = stream.ContentType()?.to_string();
    // Apple Music は "image/jpeg,image/jpe,image/jpg" のように並べて返す
    let content_type = content_type.split([',', ';']).next().unwrap_or_default().trim().to_string();
    let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
    reader.LoadAsync(size)?.get()?;
    let mut buf = vec![0u8; size as usize];
    reader.ReadBytes(&mut buf)?;
    let mime = if content_type.starts_with("image/") && !content_type.contains(' ') { content_type } else { "image/png".into() };
    Ok(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(buf)))
}

#[cfg(test)]
mod tests {
    #[test]
    fn does_not_pile_up_while_waiting() {
        use super::*;
        use std::sync::atomic::AtomicU32;
        static TEST_BUSY: AtomicBool = AtomicBool::new(false);
        static RUNS: AtomicU32 = AtomicU32::new(0);
        let slow = || {
            RUNS.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(300));
            Ok(())
        };
        let short = Duration::from_millis(20);
        for _ in 0..5 {
            assert!(query_once(&TEST_BUSY, short, slow).is_err());
        }
        assert_eq!(RUNS.load(Ordering::SeqCst), 1);
        std::thread::sleep(Duration::from_millis(500));
        assert!(query_once(&TEST_BUSY, Duration::from_secs(5), slow).is_ok(), "返ってきたら再開する");
    }

    #[test]
    #[ignore]
    fn reads_now_playing() {
        let np = super::get().unwrap();
        println!("{:?}", np.map(|n| (n.title, n.artist, n.playing, n.thumbnail.map(|t| t[..40].to_string()))));
    }
}
