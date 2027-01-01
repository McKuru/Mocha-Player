import { Channel, invoke } from "@tauri-apps/api/core";
import { getSettings } from "../store";
import type { Track } from "../audio/AudioEngine";

export type YtmSearchFilter = "all" | "songs" | "albums" | "playlists" | "videos";

export interface YtmAccountInfo {
  connected: boolean;
  name: string;
  handle: string;
  avatar: string;
}

export interface YtmItem {
  kind: "song" | "video" | "album" | "playlist";
  id: string;
  browse_id?: string | null;
  playlist_id?: string | null;
  title: string;
  subtitle: string;
  thumbnail: string;
  duration: string;
  url: string;
}

export interface YtmPlaylistDetail {
  title: string;
  subtitle: string;
  thumbnail: string;
  playlist_url: string;
  tracks: YtmItem[];
}

// Çevrimiçi (ytm://) parçaların kapak URL'lerini bellek içi haritada tutar
const remoteCovers = new Map<string, string>();

export function registerRemoteCover(path: string, url: string) {
  if (path && url) remoteCovers.set(path, url);
}

export function getRemoteCover(path: string): string | null {
  return remoteCovers.get(path) ?? null;
}

export function isYtmTrackPath(path?: string | null): boolean {
  return Boolean(path && path.startsWith("ytm://"));
}

export function ytmVideoIdFromPath(path: string): string {
  return path.replace(/^ytm:\/\//, "");
}

export function ytmItemToTrack(item: YtmItem, fallbackSubtitle?: string): Track {
  const path = `ytm://${item.id}`;
  if (item.thumbnail) {
    registerRemoteCover(path, item.thumbnail);
  }
  return {
    path,
    name: item.title,
    artist: item.subtitle || fallbackSubtitle || "YouTube Music",
    coverUrl: item.thumbnail || undefined,
    source: "ytm",
  };
}

export function ytmSearch(query: string, filter: YtmSearchFilter = "all") {
  return invoke<YtmItem[]>("ytm_search", {
    query,
    filter: filter === "all" ? null : filter,
  });
}

export function ytmOpenLogin() {
  return invoke<void>("ytm_open_login");
}

export function ytmCaptureLogin() {
  return invoke<YtmAccountInfo>("ytm_capture_login");
}

export function ytmAccountStatus() {
  return invoke<YtmAccountInfo | null>("ytm_account_status");
}

export function ytmLogout() {
  return invoke<void>("ytm_logout");
}

export function ytmGetLibrary() {
  return invoke<YtmItem[]>("ytm_get_library");
}

export function ytmGetPlaylistTracks(browseId: string) {
  return invoke<YtmPlaylistDetail>("ytm_get_playlist_tracks", { browseId });
}

export function ytmFetchAudio(videoId: string) {
  const s = getSettings();
  return invoke<ArrayBuffer>("ytm_fetch_audio", {
    ytdlpDir: s.ytdlpDir,
    videoId,
  });
}

export function ytmSyncPlaylist(
  targetDir: string,
  videoUrls: string[],
  onLine: (line: string) => void
) {
  const s = getSettings();
  const ch = new Channel<string>();
  ch.onmessage = onLine;
  return invoke<string>("ytm_sync_playlist", {
    ytdlpDir: s.ytdlpDir,
    targetDir,
    videoUrls,
    onLine: ch,
  });
}
