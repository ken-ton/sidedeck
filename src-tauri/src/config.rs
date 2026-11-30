use std::io::{ErrorKind, Write};
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::display::MonitorInfo;

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    /// モニターのデバイスパス（GDI 名は再接続で変わるため）
    pub deck_monitor: Option<String>,
    pub deck_monitor_name: Option<String>,
    pub auto_deck: bool,
    pub show_in_taskbar: bool,
    /// 構造はフロントエンドが管理する。
    pub deck: Option<serde_json::Value>,
    pub remote: crate::remote::RemoteConfig,
    /// 旧バージョン（プライマリを切り替えていた頃）の画面配置。
    /// 残っていれば起動時に復元して消す。
    pub saved_layout: Option<Vec<MonitorInfo>>,
    /// 読めなかった設定ファイルを退避もできなかった。上書きしないよう、保存を断る
    #[serde(skip)]
    pub read_only: bool,
}

/// ウイルス対策ソフトや同期ソフトが、一時的にファイルを開いていることがある
fn read_retrying(path: &Path) -> std::io::Result<String> {
    for _ in 0..10 {
        match std::fs::read_to_string(path) {
            Err(e) if !matches!(e.kind(), ErrorKind::NotFound | ErrorKind::InvalidData) => std::thread::sleep(Duration::from_millis(100)),
            r => return r,
        }
    }
    std::fs::read_to_string(path)
}

impl Config {
    /// 読めなかった設定は別名で退避してから初期値で始める（そのまま上書きして消さないため）。
    /// 退避したときは、ユーザーに伝えるメッセージを返す。
    pub fn load(path: &Path) -> (Self, Option<String>) {
        let parsed = match read_retrying(path) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| e.to_string()),
            Err(e) if e.kind() == ErrorKind::NotFound => return (Self::default(), None),
            Err(e) => Err(e.to_string()),
        };
        let e = match parsed {
            Ok(c) => return (c, None),
            Err(e) => e,
        };
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
        let backup = path.with_file_name(format!("config.broken-{stamp}.json"));
        if std::fs::rename(path, &backup).is_ok() {
            let msg = format!("設定ファイルを読み込めなかったため、初期状態で起動しました。元のファイルは {} に残しています（{e}）", backup.display());
            return (Self::default(), Some(msg));
        }
        let msg = format!("設定ファイルを読み込めませんでした。元のファイルを守るため、設定は保存しません。SideDeck を起動し直してください（{e}）");
        (Self { read_only: true, ..Self::default() }, Some(msg))
    }

    /// 書き込み中に落ちても設定が壊れないよう、一時ファイルに書いてから置き換える。
    pub fn save(&self, path: &Path) -> Result<(), String> {
        if self.read_only {
            return Err("設定ファイルを読み込めなかったため、保存できません。SideDeck を起動し直してください".into());
        }
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        let write = || {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("json.tmp");
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(text.as_bytes())?;
            f.sync_all()?;
            drop(f);
            std::fs::rename(&tmp, path)
        };
        write().map_err(|e: std::io::Error| format!("設定を保存できませんでした: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::Config;

    #[test]
    fn backs_up_unreadable_config() {
        let dir = std::env::temp_dir().join(format!("sidedeck-config-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");

        let (c, warn) = Config::load(&path);
        assert!(warn.is_none() && c.deck.is_none(), "ファイルがないときは初期値で、警告なし");

        std::fs::write(&path, r#"{"autoDeck": "yes"}"#).unwrap();
        let (c, warn) = Config::load(&path);
        assert!(!c.auto_deck);
        assert!(warn.unwrap().contains("config.broken-"));
        assert!(!path.exists(), "壊れたファイルは退避して、元の名前には残さない");
        let backups: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(std::fs::read_to_string(backups[0].path()).unwrap(), r#"{"autoDeck": "yes"}"#);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn keeps_a_file_it_cannot_read() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join(format!("sidedeck-config-lock-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        let good = r#"{"autoDeck": true}"#;

        std::fs::write(&path, good).unwrap();
        let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        let (c, warn) = Config::load(&path);
        assert!(warn.is_some() && c.read_only);
        drop(lock);
        assert!(c.save(&path).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), good, "ロックが外れても上書きしない");

        let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        let t = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            drop(lock);
        });
        let (c, warn) = Config::load(&path);
        t.join().unwrap();
        assert!(c.auto_deck && warn.is_none(), "一時的なロックなら待つ");

        std::fs::write(&path, b"{\"autoDeck\": \xff}").unwrap();
        let (c, warn) = Config::load(&path);
        assert!(!c.read_only && warn.unwrap().contains("config.broken-"), "文字化けしたファイルは退避する");
        assert!(c.save(&path).is_ok());

        let blocked = dir.join("file").join("config.json");
        std::fs::write(dir.join("file"), "").unwrap();
        assert!(Config::default().save(&blocked).is_err(), "保存の失敗を伝える");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
