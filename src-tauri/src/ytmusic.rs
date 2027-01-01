use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_fs::FsExt;
use tauri_plugin_http::reqwest;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const YTM_ORIGIN: &str = "https://music.youtube.com";
const YTM_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YtmAuth {
    pub cookie: String,
    pub sapisid: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YtmAccountInfo {
    pub connected: bool,
    pub name: String,
    pub handle: String,
    pub avatar: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YtmItem {
    /// "song" | "video" | "album" | "playlist"
    pub kind: String,
    /// videoId (for song/video) or browseId/playlistId (for album/playlist)
    pub id: String,
    pub browse_id: Option<String>,
    pub playlist_id: Option<String>,
    pub title: String,
    pub subtitle: String,
    pub thumbnail: String,
    pub duration: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YtmPlaylistDetail {
    pub title: String,
    pub subtitle: String,
    pub thumbnail: String,
    pub playlist_url: String,
    pub tracks: Vec<YtmItem>,
}

// ============================================================================
// Pure-Rust SHA-1 (for YouTube SAPISIDHASH auth header, zero extra crates)
// ============================================================================
fn sha1_hex(input: &[u8]) -> String {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (input.len() as u64) * 8;
    let mut msg = input.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0x00);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    format!("{h0:08x}{h1:08x}{h2:08x}{h3:08x}{h4:08x}")
}

fn sapisid_hash(sapisid: &str) -> String {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let payload = format!("{ts} {sapisid} {YTM_ORIGIN}");
    let digest = sha1_hex(payload.as_bytes());
    format!("SAPISIDHASH {ts}_{digest}")
}

// ============================================================================
// Local Auth Storage ($APPDATA/ytm_auth.json)
// ============================================================================
fn auth_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("ytm_auth.json"))
}

fn load_auth(app: &AppHandle) -> Option<YtmAuth> {
    let path = auth_file_path(app).ok()?;
    let content = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&content).ok()
}

fn save_auth(app: &AppHandle, auth: &YtmAuth) -> Result<(), String> {
    let path = auth_file_path(app)?;
    let data = serde_json::to_string_pretty(auth).map_err(|e| e.to_string())?;
    std::fs::write(path, data).map_err(|e| e.to_string())
}

// ============================================================================
// InnerTube HTTP Helper
// ============================================================================
async fn innertube_post(
    endpoint: &str,
    mut body: Value,
    auth: Option<&YtmAuth>,
) -> Result<Value, String> {
    let url = format!("{YTM_ORIGIN}/youtubei/v1/{endpoint}?prettyPrint=false");

    if let Some(obj) = body.as_object_mut() {
        obj.insert(
            "context".into(),
            json!({
                "client": {
                    "clientName": "WEB_REMIX",
                    "clientVersion": "1.20250101.01.00",
                    "hl": "tr",
                    "gl": "TR"
                }
            }),
        );
    }

    let payload_str = serde_json::to_string(&body).map_err(|e| e.to_string())?;
    let client = reqwest::Client::new();
    let mut req = client
        .post(&url)
        .header("User-Agent", YTM_UA)
        .header("Origin", YTM_ORIGIN)
        .header("Referer", format!("{YTM_ORIGIN}/"))
        .header("X-Origin", YTM_ORIGIN)
        .header("X-YouTube-Client-Name", "67")
        .header("X-YouTube-Client-Version", "1.20250101.01.00")
        .header("Content-Type", "application/json")
        .body(payload_str);

    if let Some(a) = auth {
        req = req
            .header("Cookie", &a.cookie)
            .header("Authorization", sapisid_hash(&a.sapisid))
            .header("X-Goog-AuthUser", "0");
    }

    let resp = req.send().await.map_err(|e| format!("Ağ hatası: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("YouTube Music API hatası: HTTP {}", resp.status()));
    }
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Yanıt okunamadı: {e}"))?;
    serde_json::from_str::<Value>(&text)
        .map_err(|e| format!("JSON ayrıştırma hatası: {e}"))
}

// ============================================================================
// InnerTube JSON Parsing Helpers
// ============================================================================
fn runs_text(val: &Value) -> String {
    if let Some(s) = val.get("simpleText").and_then(|v| v.as_str()) {
        return s.to_string();
    }
    if let Some(runs) = val.get("runs").and_then(|v| v.as_array()) {
        return runs
            .iter()
            .filter_map(|r| r.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("");
    }
    String::new()
}

fn best_thumbnail(val: &Value) -> String {
    let arr = val
        .pointer("/musicThumbnailRenderer/thumbnail/thumbnails")
        .or_else(|| val.pointer("/thumbnails"))
        .or_else(|| val.pointer("/thumbnail/thumbnails"))
        .and_then(|v| v.as_array());
    if let Some(thumbs) = arr {
        if let Some(last) = thumbs.last() {
            if let Some(u) = last.get("url").and_then(|v| v.as_str()) {
                return u.to_string();
            }
        }
    }
    String::new()
}

fn looks_like_duration(s: &str) -> bool {
    let parts: Vec<&str> = s.trim().split(':').collect();
    (parts.len() == 2 || parts.len() == 3)
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
}

fn parse_responsive_item(item: &Value) -> Option<YtmItem> {
    let flex = item.get("flexColumns").and_then(|v| v.as_array())?;
    let title = flex
        .first()
        .and_then(|c| c.pointer("/musicResponsiveListItemFlexColumnRenderer/text"))
        .map(runs_text)
        .unwrap_or_default()
        .trim()
        .to_string();
    if title.is_empty() {
        return None;
    }

    let raw_sub = flex
        .get(1)
        .and_then(|c| c.pointer("/musicResponsiveListItemFlexColumnRenderer/text"))
        .map(runs_text)
        .unwrap_or_default();

    let fixed_dur = item
        .pointer("/fixedColumns/0/musicResponsiveListItemFixedColumnRenderer/text")
        .map(runs_text)
        .unwrap_or_default();

    let mut duration = if looks_like_duration(&fixed_dur) {
        fixed_dur
    } else {
        String::new()
    };

    // Subtitle parçalarından süreyi ayıkla
    let sub_parts: Vec<&str> = raw_sub
        .split(" • ")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let mut clean_sub_parts = Vec::new();
    for p in sub_parts {
        if duration.is_empty() && looks_like_duration(p) {
            duration = p.to_string();
        } else {
            clean_sub_parts.push(p);
        }
    }
    let subtitle = clean_sub_parts.join(" • ");
    let thumbnail = item
        .get("thumbnail")
        .map(best_thumbnail)
        .unwrap_or_default();

    // 1. Video / Song mı?
    let video_id = item
        .pointer("/playlistItemData/videoId")
        .or_else(|| item.pointer("/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId"))
        .or_else(|| item.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text/runs/0/navigationEndpoint/watchEndpoint/videoId"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    if let Some(vid) = video_id {
        let lower_sub = raw_sub.to_lowercase();
        let kind = if lower_sub.contains("video") {
            "video"
        } else {
            "song"
        };
        return Some(YtmItem {
            kind: kind.into(),
            id: vid.clone(),
            browse_id: None,
            playlist_id: None,
            title,
            subtitle,
            thumbnail,
            duration,
            url: format!("https://music.youtube.com/watch?v={vid}"),
        });
    }

    // 2. Album veya Playlist mi?
    let browse_id = item
        .pointer("/navigationEndpoint/browseEndpoint/browseId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    if let Some(bid) = browse_id {
        let page_type = item
            .pointer("/navigationEndpoint/browseEndpoint/browseEndpointContextSupportedConfigs/browseEndpointContextMusicConfig/pageType")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let is_album = page_type == "MUSIC_PAGE_TYPE_ALBUM" || bid.starts_with("MPREb_");
        let is_playlist = page_type == "MUSIC_PAGE_TYPE_PLAYLIST"
            || bid.starts_with("VL")
            || bid.starts_with("PL");

        if is_album || is_playlist {
            let playlist_id = bid.strip_prefix("VL").map(|s| s.to_string());
            let url = if let Some(ref pid) = playlist_id {
                format!("https://music.youtube.com/playlist?list={pid}")
            } else {
                format!("https://music.youtube.com/browse/{bid}")
            };
            return Some(YtmItem {
                kind: if is_album { "album" } else { "playlist" }.into(),
                id: bid.clone(),
                browse_id: Some(bid),
                playlist_id,
                title,
                subtitle,
                thumbnail,
                duration,
                url,
            });
        }
    }

    None
}

fn parse_two_row_item(item: &Value) -> Option<YtmItem> {
    let title = item.get("title").map(runs_text).unwrap_or_default().trim().to_string();
    if title.is_empty() {
        return None;
    }
    let subtitle = item.get("subtitle").map(runs_text).unwrap_or_default();
    let thumbnail = item
        .get("thumbnailRenderer")
        .map(best_thumbnail)
        .unwrap_or_default();

    let browse_id = item
        .pointer("/navigationEndpoint/browseEndpoint/browseId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let playlist_id = item
        .pointer("/thumbnailOverlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchPlaylistEndpoint/playlistId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| browse_id.as_deref().and_then(|b| b.strip_prefix("VL")).map(|s| s.to_string()));

    let bid = browse_id.clone().or_else(|| playlist_id.as_ref().map(|p| format!("VL{p}")))?;
    let is_album = bid.starts_with("MPREb_");
    let url = if let Some(ref pid) = playlist_id {
        format!("https://music.youtube.com/playlist?list={pid}")
    } else {
        format!("https://music.youtube.com/browse/{bid}")
    };

    Some(YtmItem {
        kind: if is_album { "album" } else { "playlist" }.into(),
        id: bid.clone(),
        browse_id: Some(bid),
        playlist_id,
        title,
        subtitle,
        thumbnail,
        duration: String::new(),
        url,
    })
}

fn collect_responsive_items(val: &Value, out: &mut Vec<YtmItem>) {
    match val {
        Value::Object(map) => {
            if let Some(r) = map.get("musicResponsiveListItemRenderer") {
                if let Some(item) = parse_responsive_item(r) {
                    out.push(item);
                }
                return;
            }
            for v in map.values() {
                collect_responsive_items(v, out);
            }
        }
        Value::Array(arr) => {
            for v in arr {
                collect_responsive_items(v, out);
            }
        }
        _ => {}
    }
}

fn collect_two_row_items(val: &Value, out: &mut Vec<YtmItem>) {
    match val {
        Value::Object(map) => {
            if let Some(r) = map.get("musicTwoRowItemRenderer") {
                if let Some(item) = parse_two_row_item(r) {
                    out.push(item);
                }
                return;
            }
            for v in map.values() {
                collect_two_row_items(v, out);
            }
        }
        Value::Array(arr) => {
            for v in arr {
                collect_two_row_items(v, out);
            }
        }
        _ => {}
    }
}

// ============================================================================
// Tauri Commands: Search, Login, Library, Playlist Tracks, Streaming & Sync
// ============================================================================

/// YouTube Music'te şarkı, albüm, playlist veya video arar (hesapsız da çalışır).
#[tauri::command]
pub async fn ytm_search(
    app: AppHandle,
    query: String,
    filter: Option<String>,
) -> Result<Vec<YtmItem>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(vec![]);
    }

    let mut body = json!({ "query": q });
    if let Some(f) = filter.as_deref() {
        let params = match f {
            "songs" => Some("EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D"),
            "albums" => Some("EgWKAQIYAWoKEAkQBRAKEAMQBA%3D%3D"),
            "playlists" => Some("EgeKAQQoAEABagoQAxAEEAkQChAF"),
            "videos" => Some("EgWKAQIQAWoKEAkQBRAKEAMQBA%3D%3D"),
            _ => None,
        };
        if let Some(p) = params {
            body["params"] = json!(p);
        }
    }

    let auth = load_auth(&app);
    let data = innertube_post("search", body, auth.as_ref()).await?;

    let mut items = Vec::new();
    collect_responsive_items(&data, &mut items);

    // Tekrarlayan ID'leri temizle
    let mut seen = std::collections::HashSet::new();
    items.retain(|it| seen.insert(it.id.clone()));
    Ok(items)
}

/// Google / YouTube Music giriş penceresini açar (şifre asla uygulamamızdan geçmez).
#[tauri::command]
pub async fn ytm_open_login(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("ytm-login") {
        let _ = win.set_focus();
        return Ok(());
    }
    let url = WebviewUrl::External(
        "https://music.youtube.com"
            .parse()
            .map_err(|e| format!("{e}"))?,
    );
    WebviewWindowBuilder::new(&app, "ytm-login", url)
        .title("YouTube Music — Google Hesabıyla Giriş Yap")
        .inner_size(540.0, 740.0)
        .center()
        .build()
        .map_err(|e| format!("Giriş penceresi açılamadı: {e}"))?;
    Ok(())
}

/// Açık olan YouTube Music penceresinden oturum çerezlerini yerel olarak okur ve kaydeder.
#[tauri::command]
pub async fn ytm_capture_login(app: AppHandle) -> Result<YtmAccountInfo, String> {
    let win = app
        .get_webview_window("ytm-login")
        .ok_or("Giriş penceresi açık değil. Önce 'Google ile Giriş Yap' butonuna tıklayın.")?;

    let parsed_url: tauri::Url = YTM_ORIGIN.parse().map_err(|e| format!("{e}"))?;
    let cookies = win
        .cookies_for_url(parsed_url)
        .map_err(|e| format!("Çerezler okunamadı: {e}"))?;

    let mut sapisid = String::new();
    let mut pairs = Vec::new();
    for c in cookies {
        let name = c.name().to_string();
        let val = c.value().to_string();
        if name == "SAPISID" || name == "__Secure-3PAPISID" {
            if sapisid.is_empty() || name == "SAPISID" {
                sapisid = val.clone();
            }
        }
        pairs.push(format!("{name}={val}"));
    }

    if sapisid.is_empty() {
        return Err(
            "Henüz Google hesabınızla giriş yapılmamış görünüyor. Lütfen açılan pencerede oturum açtıktan sonra tekrar deneyin."
                .into(),
        );
    }

    let auth = YtmAuth {
        cookie: pairs.join("; "),
        sapisid,
    };

    let info = fetch_account_info(&auth).await?;
    save_auth(&app, &auth)?;
    let _ = win.close();
    Ok(info)
}

async fn fetch_account_info(auth: &YtmAuth) -> Result<YtmAccountInfo, String> {
    let data = innertube_post("account/account_menu", json!({}), Some(auth)).await?;
    let header = data
        .pointer("/actions/0/openPopupAction/popup/multiPageMenuRenderer/header/activeAccountHeaderRenderer");
    let name = header
        .and_then(|h| h.get("accountName"))
        .map(runs_text)
        .unwrap_or_else(|| "YouTube Hesabı".into());
    let handle = header
        .and_then(|h| h.get("channelHandle"))
        .or_else(|| header.and_then(|h| h.get("email")))
        .map(runs_text)
        .unwrap_or_default();
    let avatar = header
        .and_then(|h| h.pointer("/accountPhoto/thumbnails"))
        .and_then(|t| t.as_array())
        .and_then(|a| a.last())
        .and_then(|v| v.get("url"))
        .and_then(|u| u.as_str())
        .unwrap_or("")
        .to_string();

    Ok(YtmAccountInfo {
        connected: true,
        name,
        handle,
        avatar,
    })
}

/// Mevcut YouTube Music hesap bağlantısını kontrol eder.
#[tauri::command]
pub async fn ytm_account_status(app: AppHandle) -> Result<Option<YtmAccountInfo>, String> {
    let Some(auth) = load_auth(&app) else {
        return Ok(None);
    };
    match fetch_account_info(&auth).await {
        Ok(info) => Ok(Some(info)),
        Err(_) => Ok(Some(YtmAccountInfo {
            connected: true,
            name: "YouTube Hesabı".into(),
            handle: String::new(),
            avatar: String::new(),
        })),
    }
}

/// Kayıtlı YouTube Music oturumunu temizler.
#[tauri::command]
pub async fn ytm_logout(app: AppHandle) -> Result<(), String> {
    if let Ok(path) = auth_file_path(&app) {
        let _ = std::fs::remove_file(path);
    }
    if let Some(win) = app.get_webview_window("ytm-login") {
        let _ = win.clear_all_browsing_data();
        let _ = win.close();
    }
    Ok(())
}

/// Kullanıcının bağlı YouTube Music hesabındaki çalma listelerini getirir.
#[tauri::command]
pub async fn ytm_get_library(app: AppHandle) -> Result<Vec<YtmItem>, String> {
    let auth = load_auth(&app).ok_or("YouTube hesabınız bağlı değil.")?;
    let data = innertube_post(
        "browse",
        json!({ "browseId": "FEmusic_liked_playlists" }),
        Some(&auth),
    )
    .await?;

    let mut items = Vec::new();
    collect_two_row_items(&data, &mut items);

    // "Beğenilen Müzikler" (VLLM) listede yoksa en başa ekle
    let has_liked = items
        .iter()
        .any(|i| i.id == "VLLM" || i.playlist_id.as_deref() == Some("LM"));
    if !has_liked {
        items.insert(
            0,
            YtmItem {
                kind: "playlist".into(),
                id: "VLLM".into(),
                browse_id: Some("VLLM".into()),
                playlist_id: Some("LM".into()),
                title: "Beğenilen Müzikler".into(),
                subtitle: "YouTube Music Otomatik Liste".into(),
                thumbnail: String::new(),
                duration: String::new(),
                url: "https://music.youtube.com/playlist?list=LM".into(),
            },
        );
    }

    // "Yeni oynatma listesi" gibi sahte öğeleri filtrele
    items.retain(|i| !i.id.is_empty() && i.id != "FEmusic_liked_playlists");

    let mut seen = std::collections::HashSet::new();
    items.retain(|i| seen.insert(i.id.clone()));
    Ok(items)
}

/// Bir YouTube Music playlistinin veya albümünün içindeki tüm şarkıları getirir.
#[tauri::command]
pub async fn ytm_get_playlist_tracks(
    app: AppHandle,
    browse_id: String,
) -> Result<YtmPlaylistDetail, String> {
    let auth = load_auth(&app);
    let bid = if browse_id.starts_with("PL") || browse_id.starts_with("OLAK") || browse_id == "LM" {
        format!("VL{browse_id}")
    } else {
        browse_id.clone()
    };

    let data = innertube_post("browse", json!({ "browseId": bid }), auth.as_ref()).await?;

    let header = data
        .pointer("/header/musicDetailHeaderRenderer")
        .or_else(|| data.pointer("/header/musicEditablePlaylistDetailHeaderRenderer/header/musicDetailHeaderRenderer"))
        .or_else(|| data.pointer("/contents/twoColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents/0/musicResponsiveHeaderRenderer"))
        .or_else(|| data.pointer("/contents/twoColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents/0/musicEditablePlaylistDetailHeaderRenderer/header/musicResponsiveHeaderRenderer"));

    let title = header
        .and_then(|h| h.get("title"))
        .map(runs_text)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "YouTube Music Listesi".into());
    let subtitle = header
        .and_then(|h| h.get("subtitle"))
        .map(runs_text)
        .unwrap_or_default();
    let thumbnail = header
        .and_then(|h| h.get("thumbnail"))
        .map(best_thumbnail)
        .unwrap_or_default();

    let mut raw_items = Vec::new();
    collect_responsive_items(&data, &mut raw_items);

    // Sadece çalınabilir şarkı/videoları al
    let mut tracks: Vec<YtmItem> = raw_items
        .into_iter()
        .filter(|i| i.kind == "song" || i.kind == "video")
        .collect();

    // Albüm şarkılarının kapak resmi yoksa albüm kapağını kullan
    if !thumbnail.is_empty() {
        for t in &mut tracks {
            if t.thumbnail.is_empty() {
                t.thumbnail = thumbnail.clone();
            }
        }
    }

    let playlist_url = if let Some(pid) = bid.strip_prefix("VL") {
        format!("https://music.youtube.com/playlist?list={pid}")
    } else {
        format!("https://music.youtube.com/browse/{bid}")
    };

    Ok(YtmPlaylistDetail {
        title,
        subtitle,
        thumbnail,
        playlist_url,
        tracks,
    })
}

/// YouTube Music şarkısının ses verisini (binary) döner.
/// Böylece frontend Web Audio API (Crossfade + EQ + Visualizer) ile birebir yerel dosya gibi çalar!
#[tauri::command]
pub async fn ytm_fetch_audio(
    ytdlp_dir: String,
    video_id: String,
) -> Result<Response, String> {
    if !video_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        || video_id.is_empty()
    {
        return Err("Geçersiz video ID".into());
    }

    let cache_dir = std::env::temp_dir().join("mocha-player-stream-cache");
    let _ = std::fs::create_dir_all(&cache_dir);
    let cache_path = cache_dir.join(format!("{video_id}.audio"));

    if cache_path.exists() {
        if let Ok(bytes) = std::fs::read(&cache_path) {
            if !bytes.is_empty() {
                return Ok(Response::new(bytes));
            }
        }
    }

    let exe = Path::new(&ytdlp_dir).join("yt-dlp.exe");
    if !exe.exists() {
        return Err(
            "Online dinleme için yt-dlp.exe gereklidir. Lütfen Ayarlar veya yt-dlp sekmesinden yt-dlp klasörünü seçin."
                .into(),
        );
    }

    let vid_url = format!("https://music.youtube.com/watch?v={video_id}");
    let stream_url = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let mut cmd = Command::new(&exe);
        cmd.args([
            "-f",
            "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio",
            "--get-url",
            "--no-playlist",
            "--no-warnings",
            "--",
            &vid_url,
        ]);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);

        let output = cmd.output().map_err(|e| e.to_string())?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if err.is_empty() {
                "Ses akışı çözümlenemedi".into()
            } else {
                err
            });
        }
        let s = String::from_utf8_lossy(&output.stdout)
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        if s.is_empty() {
            return Err("Ses akışı bağlantısı boş döndü".into());
        }
        Ok(s)
    })
    .await
    .map_err(|e| e.to_string())??;

    let client = reqwest::Client::new();
    let resp = client
        .get(&stream_url)
        .header("User-Agent", YTM_UA)
        .send()
        .await
        .map_err(|e| format!("Ses indirilemedi: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Ses akışı hatası: HTTP {}", resp.status()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Ses verisi okunamadı: {e}"))?
        .to_vec();

    // Önbelleğe yaz ve en fazla 12 dosya tut
    let _ = std::fs::write(&cache_path, &bytes);
    if let Ok(entries) = std::fs::read_dir(&cache_dir) {
        let mut files: Vec<(PathBuf, SystemTime)> = entries
            .flatten()
            .filter_map(|e| {
                let m = e.metadata().ok()?.modified().ok()?;
                Some((e.path(), m))
            })
            .collect();
        if files.len() > 12 {
            files.sort_by_key(|(_, m)| *m);
            for (p, _) in files.iter().take(files.len() - 12) {
                let _ = std::fs::remove_file(p);
            }
        }
    }

    Ok(Response::new(bytes))
}

/// Bir YouTube Music playlistindeki yalnızca yerel klasörde OLMAYAN (yeni eklenen) şarkıları indirir.
#[tauri::command]
pub async fn ytm_sync_playlist(
    app: AppHandle,
    ytdlp_dir: String,
    target_dir: String,
    video_urls: Vec<String>,
    on_line: Channel<String>,
) -> Result<String, String> {
    let exe = Path::new(&ytdlp_dir).join("yt-dlp.exe");
    if !exe.exists() {
        return Err(format!("yt-dlp.exe bulunamadı: {}", exe.display()));
    }
    if target_dir.trim().is_empty() {
        return Err("Hedef klasör seçilmedi".into());
    }
    if video_urls.is_empty() {
        return Err("Senkronize edilecek şarkı bulunamadı".into());
    }

    let target = PathBuf::from(&target_dir);
    std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    app.fs_scope()
        .allow_directory(&target, true)
        .map_err(|e| e.to_string())?;

    let archive_file = target.join(".mocha-sync-archive.txt");
    let ffmpeg_exists = Path::new(&ytdlp_dir).join("ffmpeg.exe").exists();
    let ytdlp_dir_clone = ytdlp_dir.clone();
    let target_str = target.to_string_lossy().to_string();

    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let mut cmd = Command::new(&exe);
        cmd.args([
            "--newline",
            "--encoding",
            "utf-8",
            "--windows-filenames",
            "--ignore-errors",
            "--no-warnings",
            "--no-overwrites",
            "--write-thumbnail",
            "--download-archive",
        ])
        .arg(&archive_file);

        if ffmpeg_exists {
            cmd.args([
                "--ffmpeg-location",
                &ytdlp_dir_clone,
                "-x",
                "--audio-format",
                "mp3",
                "--audio-quality",
                "0",
                "--convert-thumbnails",
                "jpg",
                "-f",
                "bestaudio/best",
            ]);
        } else {
            cmd.args(["-f", "bestaudio[ext=m4a]/bestaudio"]);
        }

        cmd.args(["-o", "%(title)s.%(ext)s", "--no-playlist", "--"]);
        for u in &video_urls {
            cmd.arg(u);
        }

        cmd.current_dir(&target)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);

        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let stderr = child.stderr.take().ok_or("stderr alınamadı")?;
        let stdout = child.stdout.take().ok_or("stdout alınamadı")?;

        let err_ch = on_line.clone();
        let t = std::thread::spawn(move || crate::pump_lines(stderr, &err_ch));
        crate::pump_lines(stdout, &on_line);
        let _ = t.join();

        let _ = child.wait();
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(target_str)
}
