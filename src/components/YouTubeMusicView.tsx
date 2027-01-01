import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  Alert,
  Avatar,
  Box,
  Button,
  Card,
  CardActionArea,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  InputAdornment,
  List,
  ListItem,
  ListItemAvatar,
  ListItemButton,
  ListItemText,
  Snackbar,
  Stack,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import {
  AccountCircle,
  Add,
  Album,
  ArrowBack,
  CheckCircle,
  Clear,
  CreateNewFolder,
  Download,
  Folder,
  FolderOpen,
  LibraryMusic,
  Login,
  Logout,
  MusicNote,
  PlayArrow,
  QueueMusic,
  Refresh,
  Search,
  Sync,
  WarningAmber,
} from "@mui/icons-material";
import { join } from "@tauri-apps/api/path";
import { exists } from "@tauri-apps/plugin-fs";
import { engine } from "../audio/AudioEngine";
import { pickFolder } from "../fs/library";
import {
  YtmAccountInfo,
  YtmItem,
  YtmPlaylistDetail,
  YtmSearchFilter,
  ytmAccountStatus,
  ytmCaptureLogin,
  ytmGetLibrary,
  ytmGetPlaylistTracks,
  ytmItemToTrack,
  ytmLogout,
  ytmOpenLogin,
  ytmSearch,
  ytmSyncPlaylist,
} from "../net/ytmusic";
import {
  addPlaylist,
  displayName,
  getPlaylists,
  getSettings,
  Playlist,
  refreshLibrary,
  useStoreVersion,
} from "../store";
import { createPlaylistFolder, downloadWithYtdlp } from "../ytdlp";

interface SyncJob {
  id: number;
  label: string;
  targetName: string;
  status: "running" | "done" | "error";
  last: string;
}

type SubTab = "search" | "library";

const FILTER_LABELS: { id: YtmSearchFilter; label: string }[] = [
  { id: "all", label: "Tümü" },
  { id: "songs", label: "Şarkılar" },
  { id: "albums", label: "Albümler" },
  { id: "playlists", label: "Playlistler" },
  { id: "videos", label: "Videolar" },
];

function getParentDir(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, "");
  const idx = Math.max(cleaned.lastIndexOf("\\"), cleaned.lastIndexOf("/"));
  if (idx <= 0) return "";
  if (idx === 2 && cleaned[1] === ":") return cleaned.slice(0, 3);
  return cleaned.slice(0, idx);
}

export default function YouTubeMusicView({
  onGoToYtdlp,
}: {
  onGoToYtdlp?: () => void;
}) {
  useStoreVersion("settings", "playlists");
  useSyncExternalStore(
    f => engine.subscribe(f),
    () => (engine.track?.path ?? "") + String(engine.playing) + String(engine.loading) + engine.lastError
  );

  const s = getSettings();
  const localPlaylists = getPlaylists();

  const [subTab, setSubTab] = useState<SubTab>("search");
  const [ytFound, setYtFound] = useState<boolean | null>(null);

  // Hesap durumu
  const [account, setAccount] = useState<YtmAccountInfo | null>(null);
  const [loginModalOpen, setLoginModalOpen] = useState(false);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");

  // Arama
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<YtmSearchFilter>("all");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [results, setResults] = useState<YtmItem[]>([]);

  // YT Music Kütüphane (Playlistler)
  const [ytLibrary, setYtLibrary] = useState<YtmItem[]>([]);
  const [loadingLib, setLoadingLib] = useState(false);
  const [libError, setLibError] = useState("");

  // Açık Albüm / Playlist detayı
  const [detail, setDetail] = useState<YtmPlaylistDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Yerel indirme / senkronizasyon diyalogu
  const [downloadTarget, setDownloadTarget] = useState<
    | { mode: "single"; item: YtmItem }
    | { mode: "sync"; title: string; tracks: YtmItem[] }
    | null
  >(null);
  const [newFolderName, setNewFolderName] = useState("");
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [parentDir, setParentDir] = useState<string>(() => {
    const saved = localStorage.getItem("default_parent_dir") ?? "";
    if (saved) return saved;
    const first = getPlaylists()[0]?.path;
    return first ? getParentDir(first) : "";
  });
  const [dialogError, setDialogError] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);

  // Aktif indirme / eşitleme görevleri
  const [jobs, setJobs] = useState<SyncJob[]>([]);
  const jobCounter = useRef(0);
  const [toast, setToast] = useState("");

  // yt-dlp.exe kontrolü
  useEffect(() => {
    if (!s.ytdlpDir) {
      setYtFound(false);
      return;
    }
    join(s.ytdlpDir, "yt-dlp.exe")
      .then(exists)
      .then(setYtFound)
      .catch(() => setYtFound(false));
  }, [s.ytdlpDir]);

  // Başlangıçta hesap bağlantısını kontrol et
  useEffect(() => {
    ytmAccountStatus()
      .then(info => setAccount(info))
      .catch(() => setAccount(null));
  }, []);

  // Engine hatası gelirse toast göster
  useEffect(() => {
    if (engine.lastError) {
      setToast(`Oynatma hatası: ${engine.lastError}`);
    }
  }, [engine.lastError]);

  const loadLibrary = async () => {
    setLoadingLib(true);
    setLibError("");
    try {
      const list = await ytmGetLibrary();
      setYtLibrary(list);
    } catch (e) {
      setLibError(String(e));
    } finally {
      setLoadingLib(false);
    }
  };

  useEffect(() => {
    if (subTab === "library" && account?.connected && ytLibrary.length === 0) {
      loadLibrary();
    }
  }, [subTab, account?.connected]);

  const runSearch = async (qOverride?: string, fOverride?: YtmSearchFilter) => {
    const q = (qOverride ?? query).trim();
    const f = fOverride ?? filter;
    if (!q) return;
    setDetail(null);
    setSearching(true);
    setSearchError("");
    try {
      const list = await ytmSearch(q, f);
      setResults(list);
      if (list.length === 0) {
        setSearchError("Sonuç bulunamadı.");
      }
    } catch (e) {
      setSearchError(String(e));
    } finally {
      setSearching(false);
    }
  };

  const openItemDetail = async (item: YtmItem) => {
    const bid = item.browse_id || item.id;
    if (!bid) return;
    setLoadingDetail(true);
    try {
      const d = await ytmGetPlaylistTracks(bid);
      setDetail(d);
    } catch (e) {
      setToast(`Liste yüklenemedi: ${String(e)}`);
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleOpenLogin = async () => {
    setLoginError("");
    setLoginModalOpen(true);
    try {
      await ytmOpenLogin();
    } catch (e) {
      setLoginError(String(e));
    }
  };

  const handleCaptureLogin = async () => {
    setLoginBusy(true);
    setLoginError("");
    try {
      const info = await ytmCaptureLogin();
      setAccount(info);
      setLoginModalOpen(false);
      setToast(`Hoş geldin, ${info.name}! YouTube Music hesabın bağlandı.`);
      setSubTab("library");
      loadLibrary();
    } catch (e) {
      setLoginError(String(e));
    } finally {
      setLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    await ytmLogout().catch(() => {});
    setAccount(null);
    setYtLibrary([]);
    setDetail(null);
    setToast("YouTube Music hesap bağlantısı kaldırıldı.");
  };

  const playItems = (items: YtmItem[], startIdx: number, fallbackSub?: string) => {
    if (!ytFound) {
      setToast("Online dinleme için önce yt-dlp sekmesinden yt-dlp.exe klasörünü seçin.");
      return;
    }
    const playable = items.filter(i => i.kind === "song" || i.kind === "video");
    const clicked = items[startIdx];
    const idx = Math.max(0, playable.findIndex(i => i.id === clicked?.id));
    const tracks = playable.map(i => ytmItemToTrack(i, fallbackSub));
    if (tracks.length === 0) return;
    engine.setQueue(tracks, idx);
  };

  const patchJob = (id: number, p: Partial<SyncJob>) =>
    setJobs(js => js.map(j => (j.id === id ? { ...j, ...p } : j)));

  const startSingleDownload = (item: YtmItem, targetDir: string, targetName: string) => {
    const id = ++jobCounter.current;
    setJobs(js => [
      {
        id,
        label: item.title,
        targetName,
        status: "running",
        last: `"${targetName}" içine indiriliyor…`,
      },
      ...js,
    ]);
    setDownloadTarget(null);
    downloadWithYtdlp(item.url, "video", targetDir, line => patchJob(id, { last: line }))
      .then(() => {
        patchJob(id, { status: "done", last: `Tamamlandı → ${targetName}` });
        addPlaylist(targetDir, targetName);
        refreshLibrary();
        setToast(`"${item.title}" → ${targetName} klasörüne indirildi.`);
      })
      .catch(e => patchJob(id, { status: "error", last: String(e) }));
  };

  const startPlaylistSync = (
    playlistTitle: string,
    tracks: YtmItem[],
    targetDir: string,
    targetName: string
  ) => {
    const id = ++jobCounter.current;
    const urls = tracks.map(t => t.url).filter(Boolean);
    setJobs(js => [
      {
        id,
        label: `Eşitleme: ${playlistTitle} (${urls.length} parça)`,
        targetName,
        status: "running",
        last: `Eksik parçalar kontrol ediliyor ve indiriliyor…`,
      },
      ...js,
    ]);
    setDownloadTarget(null);
    ytmSyncPlaylist(targetDir, urls, line => patchJob(id, { last: line }))
      .then(() => {
        patchJob(id, {
          status: "done",
          last: `Eşitleme tamamlandı! (${targetName})`,
        });
        addPlaylist(targetDir, targetName);
        refreshLibrary();
        setToast(`"${playlistTitle}" yerele eşitlendi!`);
      })
      .catch(e => patchJob(id, { status: "error", last: String(e) }));
  };

  const createLocalFolder = async (): Promise<Playlist | null> => {
    const trimmed = newFolderName.trim();
    if (!trimmed) {
      setDialogError("Lütfen klasör / playlist ismi girin.");
      return null;
    }
    let base = parentDir;
    if (!base) {
      const picked = await pickFolder();
      if (!picked) {
        setDialogError("Üst klasör seçilmedi.");
        return null;
      }
      base = picked;
      setParentDir(picked);
      localStorage.setItem("default_parent_dir", picked);
    }
    setCreatingFolder(true);
    setDialogError("");
    try {
      const created = await createPlaylistFolder(base, trimmed);
      addPlaylist(created, trimmed);
      refreshLibrary();
      setNewFolderName("");
      return { path: created, name: trimmed };
    } catch (e) {
      setDialogError(String(e));
      return null;
    } finally {
      setCreatingFolder(false);
    }
  };

  const openDownloadDialog = (
    target:
      | { mode: "single"; item: YtmItem }
      | { mode: "sync"; title: string; tracks: YtmItem[] }
  ) => {
    if (!ytFound) {
      setToast("İndirme / eşitleme için önce yt-dlp klasörünü seçmelisiniz.");
      return;
    }
    setDialogError("");
    setNewFolderName(target.mode === "sync" ? target.title : "");
    setShowNewFolder(localPlaylists.length === 0);
    setDownloadTarget(target);
  };

  return (
    <Box sx={{ height: "100%", overflow: "auto", p: { xs: 2, sm: 3 }, maxWidth: 920, mx: "auto" }}>
      {/* --- Üst Bar: Alt Sekmeler + Google Hesap Durumu --- */}
      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1.5}
        sx={{ alignItems: { xs: "stretch", sm: "center" }, justifyContent: "space-between", mb: 2 }}
      >
        <Tabs
          value={subTab}
          onChange={(_, v) => {
            setSubTab(v);
            setDetail(null);
          }}
          sx={{ minHeight: 38 }}
        >
          <Tab value="search" label="Keşfet & Ara" sx={{ minHeight: 38, textTransform: "none" }} />
          <Tab
            value="library"
            label="YouTube Kütüphanem"
            sx={{ minHeight: 38, textTransform: "none" }}
          />
        </Tabs>

        {account?.connected ? (
          <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <Avatar src={account.avatar || undefined} sx={{ width: 28, height: 28 }}>
              <AccountCircle fontSize="small" />
            </Avatar>
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="caption" sx={{ fontWeight: 700, display: "block", lineHeight: 1.2 }}>
                {account.name}
              </Typography>
              {account.handle && (
                <Typography variant="caption" color="text.secondary" sx={{ fontSize: 10 }}>
                  {account.handle}
                </Typography>
              )}
            </Box>
            <Tooltip title="YouTube hesabından çık">
              <IconButton size="small" onClick={handleLogout}>
                <Logout fontSize="small" />
              </IconButton>
            </Tooltip>
          </Stack>
        ) : (
          <Button
            size="small"
            variant="outlined"
            startIcon={<Login />}
            onClick={handleOpenLogin}
            sx={{ borderRadius: 5, textTransform: "none" }}
          >
            YouTube Hesabı Bağla
          </Button>
        )}
      </Stack>

      {/* --- yt-dlp.exe yoksa uyarı --- */}
      {ytFound === false && (
        <Alert
          severity="warning"
          sx={{ mb: 2, borderRadius: 2 }}
          action={
            onGoToYtdlp && (
              <Button color="inherit" size="small" onClick={onGoToYtdlp}>
                yt-dlp Ayarla
              </Button>
            )
          }
        >
          Arama yapabilir ve playlistlerini görebilirsin; ancak <b>anlık Crossfade'li dinleme</b> ve{" "}
          <b>MP3 indirme / eşitleme</b> için <code>yt-dlp.exe</code> klasörünü seçmen gerekir.
        </Alert>
      )}

      {/* --- Aktif İndirme / Eşitleme Görevleri --- */}
      {jobs.length > 0 && (
        <Stack spacing={1} sx={{ mb: 2 }}>
          {jobs.slice(0, 3).map(j => (
            <Box
              key={j.id}
              sx={{
                p: 1.2,
                borderRadius: 2,
                bgcolor: "action.hover",
                border: 1,
                borderColor: "divider",
              }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 0.3 }}>
                <Chip
                  size="small"
                  color={j.status === "done" ? "success" : j.status === "error" ? "error" : "primary"}
                  label={j.status === "done" ? "Tamamlandı" : j.status === "error" ? "Hata" : "İşleniyor"}
                />
                <Typography variant="caption" sx={{ fontWeight: 600 }} noWrap>
                  {j.label} → {j.targetName}
                </Typography>
              </Stack>
              <Typography
                variant="caption"
                color="text.secondary"
                noWrap
                sx={{ display: "block", fontFamily: "monospace" }}
              >
                {j.last}
              </Typography>
            </Box>
          ))}
        </Stack>
      )}

      {/* ================================================================= */}
      {/* AÇIK ALBÜM / PLAYLİST DETAY GÖRÜNÜMÜ                              */}
      {/* ================================================================= */}
      {loadingDetail ? (
        <Box sx={{ display: "grid", placeItems: "center", py: 8 }}>
          <CircularProgress />
          <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
            Liste yükleniyor…
          </Typography>
        </Box>
      ) : detail ? (
        <Box>
          <Button
            size="small"
            startIcon={<ArrowBack />}
            onClick={() => setDetail(null)}
            sx={{ mb: 2, color: "text.secondary" }}
          >
            Geri Dön
          </Button>

          <Stack
            direction={{ xs: "column", sm: "row" }}
            spacing={2.5}
            sx={{ alignItems: { xs: "center", sm: "flex-end" }, mb: 3 }}
          >
            <Box
              sx={{
                width: 160,
                height: 160,
                minWidth: 160,
                borderRadius: 3,
                bgcolor: "action.hover",
                backgroundImage: detail.thumbnail ? `url(${detail.thumbnail})` : "none",
                backgroundSize: "cover",
                backgroundPosition: "center",
                display: "grid",
                placeItems: "center",
                boxShadow: 4,
              }}
            >
              {!detail.thumbnail && <LibraryMusic sx={{ fontSize: 56, color: "text.disabled" }} />}
            </Box>

            <Box sx={{ flex: 1, textAlign: { xs: "center", sm: "left" } }}>
              <Typography variant="overline" color="primary.main" sx={{ fontWeight: 700 }}>
                YOUTUBE MUSIC LİSTESİ
              </Typography>
              <Typography variant="h5" sx={{ fontWeight: 700, mb: 0.5 }}>
                {detail.title}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                {detail.subtitle ? `${detail.subtitle} • ` : ""}
                {detail.tracks.length} parça
              </Typography>

              <Stack
                direction="row"
                spacing={1.2}
                sx={{ justifyContent: { xs: "center", sm: "flex-start" }, flexWrap: "wrap", gap: 1 }}
              >
                <Button
                  variant="contained"
                  startIcon={<PlayArrow />}
                  disabled={detail.tracks.length === 0}
                  onClick={() => playItems(detail.tracks, 0, detail.title)}
                  sx={{ borderRadius: 5 }}
                >
                  Tümünü Çal (Crossfade)
                </Button>
                <Button
                  variant="outlined"
                  startIcon={<Sync />}
                  disabled={detail.tracks.length === 0}
                  onClick={() =>
                    openDownloadDialog({
                      mode: "sync",
                      title: detail.title,
                      tracks: detail.tracks,
                    })
                  }
                  sx={{ borderRadius: 5 }}
                >
                  Yerele İndir / Eşitle (MP3)
                </Button>
              </Stack>
            </Box>
          </Stack>

          <List dense disablePadding>
            {detail.tracks.map((t, i) => {
              const isPlayingThis = engine.track?.path === `ytm://${t.id}`;
              return (
                <ListItem
                  key={`${t.id}-${i}`}
                  disablePadding
                  secondaryAction={
                    <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                      {t.duration && (
                        <Typography variant="caption" color="text.secondary" sx={{ mr: 1, fontFamily: "monospace" }}>
                          {t.duration}
                        </Typography>
                      )}
                      <Tooltip title="Çalma sırasına ekle (yerel şarkılarla karışabilir)">
                        <IconButton
                          size="small"
                          onClick={() => {
                            engine.addToQueue(ytmItemToTrack(t, detail.title));
                            setToast(`"${t.title}" sıraya eklendi`);
                          }}
                        >
                          <QueueMusic fontSize="small" />
                        </IconButton>
                      </Tooltip>
                      <Tooltip title="Yerel playliste MP3 indir">
                        <IconButton
                          size="small"
                          onClick={() => openDownloadDialog({ mode: "single", item: t })}
                        >
                          <Download fontSize="small" />
                        </IconButton>
                      </Tooltip>
                    </Stack>
                  }
                >
                  <ListItemButton
                    onClick={() => playItems(detail.tracks, i, detail.title)}
                    sx={{
                      borderRadius: 2,
                      bgcolor: isPlayingThis ? "action.selected" : "transparent",
                      pr: 14,
                    }}
                  >
                    <ListItemAvatar sx={{ minWidth: 52 }}>
                      <Box
                        sx={{
                          width: 42,
                          height: 42,
                          borderRadius: 1.5,
                          bgcolor: "action.hover",
                          backgroundImage: t.thumbnail ? `url(${t.thumbnail})` : "none",
                          backgroundSize: "cover",
                          backgroundPosition: "center",
                          display: "grid",
                          placeItems: "center",
                        }}
                      >
                        {!t.thumbnail && <MusicNote fontSize="small" color="disabled" />}
                      </Box>
                    </ListItemAvatar>
                    <ListItemText
                      primary={t.title}
                      secondary={t.subtitle || detail.title}
                      slotProps={{
                        primary: {
                          noWrap: true,
                          sx: {
                            fontWeight: isPlayingThis ? 700 : 500,
                            color: isPlayingThis ? "primary.main" : "text.primary",
                          },
                        },
                        secondary: { noWrap: true, sx: { fontSize: 12 } },
                      }}
                    />
                  </ListItemButton>
                </ListItem>
              );
            })}
          </List>
        </Box>
      ) : subTab === "search" ? (
        /* ================================================================= */
        /* SEKME 1: KEŞFET & ARA (HESAPSIZ DA ÇALIŞIR)                       */
        /* ================================================================= */
        <Box>
          <Stack direction="row" spacing={1} sx={{ mb: 1.5 }}>
            <TextField
              fullWidth
              size="small"
              placeholder="YouTube Music'te şarkı, albüm, sanatçı veya playlist ara…"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter") runSearch();
              }}
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <Search fontSize="small" />
                    </InputAdornment>
                  ),
                  endAdornment: query ? (
                    <InputAdornment position="end">
                      <IconButton size="small" onClick={() => setQuery("")}>
                        <Clear fontSize="small" />
                      </IconButton>
                    </InputAdornment>
                  ) : null,
                  sx: { borderRadius: 3, userSelect: "text" },
                },
              }}
            />
            <Button
              variant="contained"
              onClick={() => runSearch()}
              disabled={searching || !query.trim()}
              sx={{ borderRadius: 3, px: 3 }}
            >
              {searching ? <CircularProgress size={18} color="inherit" /> : "Ara"}
            </Button>
          </Stack>

          {/* Filtreler */}
          <Stack direction="row" spacing={1} sx={{ mb: 2, flexWrap: "wrap", gap: 0.8 }}>
            {FILTER_LABELS.map(f => (
              <Chip
                key={f.id}
                size="small"
                label={f.label}
                color={filter === f.id ? "primary" : "default"}
                variant={filter === f.id ? "filled" : "outlined"}
                onClick={() => {
                  setFilter(f.id);
                  if (query.trim()) runSearch(query, f.id);
                }}
                sx={{ cursor: "pointer" }}
              />
            ))}
          </Stack>

          {searchError && (
            <Alert severity="info" sx={{ mb: 2 }}>
              {searchError}
            </Alert>
          )}

          {results.length === 0 && !searching && !searchError && (
            <Box sx={{ textAlign: "center", py: 6, opacity: 0.75 }}>
              <MusicNote sx={{ fontSize: 52, color: "primary.main", mb: 1 }} />
              <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
                Tarayıcıya gitmeden ara, Crossfade ile dinle, beğenirsen yerele indir!
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                Yukarıdaki arama kutusuna bir şarkı, sanatçı veya albüm adı yazarak başlayabilirsin.
              </Typography>
            </Box>
          )}

          <List dense disablePadding>
            {results.map((item, i) => {
              const isPlayable = item.kind === "song" || item.kind === "video";
              const isPlayingThis = isPlayable && engine.track?.path === `ytm://${item.id}`;

              return (
                <ListItem
                  key={`${item.id}-${i}`}
                  disablePadding
                  secondaryAction={
                    isPlayable ? (
                      <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                        {item.duration && (
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ mr: 0.5, fontFamily: "monospace" }}
                          >
                            {item.duration}
                          </Typography>
                        )}
                        <Tooltip title="Çalma sırasına ekle">
                          <IconButton
                            size="small"
                            onClick={() => {
                              engine.addToQueue(ytmItemToTrack(item));
                              setToast(`"${item.title}" sıraya eklendi`);
                            }}
                          >
                            <QueueMusic fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        <Tooltip title="Yerel playliste MP3 indir">
                          <IconButton
                            size="small"
                            onClick={() => openDownloadDialog({ mode: "single", item })}
                          >
                            <Download fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      </Stack>
                    ) : (
                      <Chip
                        size="small"
                        variant="outlined"
                        icon={item.kind === "album" ? <Album /> : <LibraryMusic />}
                        label={item.kind === "album" ? "Albüm" : "Playlist"}
                      />
                    )
                  }
                >
                  <ListItemButton
                    onClick={() => {
                      if (isPlayable) {
                        playItems(results, i);
                      } else {
                        openItemDetail(item);
                      }
                    }}
                    sx={{
                      borderRadius: 2,
                      bgcolor: isPlayingThis ? "action.selected" : "transparent",
                      pr: 14,
                    }}
                  >
                    <ListItemAvatar sx={{ minWidth: 54 }}>
                      <Box
                        sx={{
                          width: 44,
                          height: 44,
                          borderRadius: 1.5,
                          bgcolor: "action.hover",
                          backgroundImage: item.thumbnail ? `url(${item.thumbnail})` : "none",
                          backgroundSize: "cover",
                          backgroundPosition: "center",
                          display: "grid",
                          placeItems: "center",
                        }}
                      >
                        {!item.thumbnail && <MusicNote fontSize="small" color="disabled" />}
                      </Box>
                    </ListItemAvatar>
                    <ListItemText
                      primary={item.title}
                      secondary={item.subtitle}
                      slotProps={{
                        primary: {
                          noWrap: true,
                          sx: {
                            fontWeight: isPlayingThis ? 700 : 500,
                            color: isPlayingThis ? "primary.main" : "text.primary",
                          },
                        },
                        secondary: { noWrap: true, sx: { fontSize: 12 } },
                      }}
                    />
                  </ListItemButton>
                </ListItem>
              );
            })}
          </List>
        </Box>
      ) : (
        /* ================================================================= */
        /* SEKME 2: YOUTUBE KÜTÜPHANEM (BAĞLI HESAP PLAYLİSTLERİ + SYNC)     */
        /* ================================================================= */
        <Box>
          {!account?.connected ? (
            <Card variant="outlined" sx={{ borderRadius: 3, textAlign: "center", py: 4, px: 2 }}>
              <CardContent>
                <AccountCircle sx={{ fontSize: 56, color: "primary.main", mb: 1 }} />
                <Typography variant="h6" sx={{ fontWeight: 700, mb: 1 }}>
                  YouTube Music Hesabını Bağla (Opsiyonel)
                </Typography>
                <Typography
                  variant="body2"
                  color="text.secondary"
                  sx={{ maxWidth: 480, mx: "auto", mb: 2.5 }}
                >
                  Hesabını bağladığında kendi <b>YouTube Music playlistlerini</b> ve{" "}
                  <b>Beğenilen Müziklerini</b> burada görebilir, <b>Crossfade</b> ile dinleyebilir
                  veya tek tıkla <b>sadece yeni eklenen şarkıları</b> yerel klasörüne MP3 olarak
                  eşitleyebilirsin. Şifren asla uygulamamızdan geçmez; giriş doğrudan Google
                  ekranında yapılır.
                </Typography>
                <Button
                  variant="contained"
                  startIcon={<Login />}
                  onClick={handleOpenLogin}
                  sx={{ borderRadius: 5, px: 3 }}
                >
                  Google ile Giriş Yap
                </Button>
              </CardContent>
            </Card>
          ) : (
            <Box>
              <Stack
                direction="row"
                sx={{ alignItems: "center", justifyContent: "space-between", mb: 2 }}
              >
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                  YouTube Music Çalma Listelerin
                </Typography>
                <Button
                  size="small"
                  startIcon={<Refresh />}
                  onClick={loadLibrary}
                  disabled={loadingLib}
                >
                  Yenile
                </Button>
              </Stack>

              {libError && (
                <Alert severity="error" sx={{ mb: 2 }}>
                  {libError}
                </Alert>
              )}

              {loadingLib ? (
                <Box sx={{ display: "grid", placeItems: "center", py: 6 }}>
                  <CircularProgress />
                </Box>
              ) : (
                <Box
                  sx={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(175px, 1fr))",
                    gap: 2,
                  }}
                >
                  {ytLibrary.map(pl => (
                    <Card key={pl.id} variant="outlined" sx={{ borderRadius: 3, overflow: "hidden" }}>
                      <CardActionArea onClick={() => openItemDetail(pl)}>
                        <Box
                          sx={{
                            aspectRatio: "1 / 1",
                            bgcolor: "action.hover",
                            backgroundImage: pl.thumbnail ? `url(${pl.thumbnail})` : "none",
                            backgroundSize: "cover",
                            backgroundPosition: "center",
                            display: "grid",
                            placeItems: "center",
                          }}
                        >
                          {!pl.thumbnail && <LibraryMusic sx={{ fontSize: 48, color: "primary.main" }} />}
                        </Box>
                        <CardContent sx={{ p: 1.5 }}>
                          <Typography variant="subtitle2" noWrap sx={{ fontWeight: 700 }}>
                            {pl.title}
                          </Typography>
                          <Typography variant="caption" color="text.secondary" noWrap sx={{ display: "block" }}>
                            {pl.subtitle || "YouTube Music"}
                          </Typography>
                        </CardContent>
                      </CardActionArea>
                    </Card>
                  ))}
                </Box>
              )}
            </Box>
          )}
        </Box>
      )}

      {/* =================================================================== */}
      {/* DİYALOG 1: GOOGLE GİRİŞ ONAY PENCERESİ                              */}
      {/* =================================================================== */}
      <Dialog open={loginModalOpen} onClose={() => setLoginModalOpen(false)} fullWidth maxWidth="xs">
        <DialogTitle>YouTube Music Hesabı Bağla</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={1.5}>
            <Typography variant="body2" color="text.secondary">
              <b>1.</b> Açılan <b>YouTube Music</b> penceresinde Google hesabınızla oturum açın.
            </Typography>
            <Typography variant="body2" color="text.secondary">
              <b>2.</b> Ana sayfanız yüklendikten sonra aşağıdaki{" "}
              <b>"Girişi Tamamladım, Hesabı Bağla"</b> butonuna tıklayın.
            </Typography>
            <Alert severity="info" icon={<CheckCircle fontSize="inherit" />}>
              Giriş bilgileriniz yalnızca kendi bilgisayarınızda yerel olarak saklanır, hiçbir
              sunucuya gönderilmez.
            </Alert>
            {loginError && <Alert severity="error">{loginError}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setLoginModalOpen(false)}>İptal</Button>
          <Button onClick={() => ytmOpenLogin().catch(() => {})}>Pencereyi Tekrar Aç</Button>
          <Button variant="contained" disabled={loginBusy} onClick={handleCaptureLogin}>
            {loginBusy ? "Bağlanıyor…" : "Girişi Tamamladım, Hesabı Bağla"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* =================================================================== */}
      {/* DİYALOG 2: YERELE MP3 İNDİR / EŞİTLE (PLAYLİST SEÇİMİ)              */}
      {/* =================================================================== */}
      <Dialog open={!!downloadTarget} onClose={() => setDownloadTarget(null)} fullWidth maxWidth="sm">
        <DialogTitle>
          {downloadTarget?.mode === "sync"
            ? `"${downloadTarget.title}" Hangi Yerel Klasöre Eşitlensin?`
            : "Şarkı Hangi Yerel Playliste İndirilsin?"}
        </DialogTitle>
        <DialogContent dividers>
          {downloadTarget?.mode === "sync" && (
            <Alert severity="info" sx={{ mb: 2 }}>
              Seçtiğiniz yerel klasörde zaten bulunan şarkılar otomatik atlanır; yalnızca{" "}
              <b>yeni eklenen / eksik şarkılar</b> <code>.mp3</code> olarak indirilir.
            </Alert>
          )}

          {localPlaylists.length === 0 ? (
            <Alert severity="warning" icon={<WarningAmber />} sx={{ mb: 2 }}>
              Henüz yerel playlist klasörünüz yok. Aşağıdan yeni klasör oluşturabilirsiniz.
            </Alert>
          ) : (
            <List
              dense
              sx={{
                maxHeight: 230,
                overflow: "auto",
                border: 1,
                borderColor: "divider",
                borderRadius: 2,
                mb: 2,
              }}
            >
              {localPlaylists.map(p => (
                <ListItemButton
                  key={p.path}
                  onClick={() => {
                    if (!downloadTarget) return;
                    if (downloadTarget.mode === "single") {
                      startSingleDownload(downloadTarget.item, p.path, displayName(p));
                    } else {
                      startPlaylistSync(
                        downloadTarget.title,
                        downloadTarget.tracks,
                        p.path,
                        displayName(p)
                      );
                    }
                  }}
                >
                  <ListItemAvatar sx={{ minWidth: 36 }}>
                    <Folder color="primary" fontSize="small" />
                  </ListItemAvatar>
                  <ListItemText
                    primary={displayName(p)}
                    secondary={p.path}
                    slotProps={{
                      primary: { sx: { fontWeight: 600 } },
                      secondary: { noWrap: true, sx: { fontSize: 11 } },
                    }}
                  />
                </ListItemButton>
              ))}
            </List>
          )}

          <Divider sx={{ my: 1.5 }} />

          {!showNewFolder ? (
            <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
              <Button
                size="small"
                variant="outlined"
                startIcon={<CreateNewFolder />}
                onClick={() => setShowNewFolder(true)}
              >
                Yeni Yerel Klasör / Playlist Oluştur
              </Button>
              <Button
                size="small"
                variant="outlined"
                startIcon={<FolderOpen />}
                onClick={async () => {
                  const dir = await pickFolder();
                  if (!dir || !downloadTarget) return;
                  addPlaylist(dir);
                  refreshLibrary();
                  const name = dir.split(/[\\/]/).pop() ?? dir;
                  if (downloadTarget.mode === "single") {
                    startSingleDownload(downloadTarget.item, dir, name);
                  } else {
                    startPlaylistSync(downloadTarget.title, downloadTarget.tracks, dir, name);
                  }
                }}
              >
                Bilgisayardan Klasör Seç
              </Button>
            </Stack>
          ) : (
            <Box sx={{ p: 1.5, borderRadius: 2, bgcolor: "action.hover" }}>
              <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>
                Yeni Yerel Playlist Klasörü Oluştur
              </Typography>
              <Stack spacing={1.5}>
                <TextField
                  autoFocus
                  fullWidth
                  size="small"
                  label="Klasör / Playlist İsmi"
                  value={newFolderName}
                  onChange={e => {
                    setNewFolderName(e.target.value);
                    setDialogError("");
                  }}
                  slotProps={{ input: { sx: { userSelect: "text" } } }}
                />
                <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", gap: 1 }}>
                  <Typography variant="caption" color="text.secondary" noWrap sx={{ flex: 1 }}>
                    Ana Konum: <b>{parentDir || "Seçilmedi"}</b>
                  </Typography>
                  <Button
                    size="small"
                    onClick={async () => {
                      const d = await pickFolder();
                      if (d) {
                        setParentDir(d);
                        localStorage.setItem("default_parent_dir", d);
                      }
                    }}
                  >
                    {parentDir ? "Değiştir" : "Konum Seç"}
                  </Button>
                </Stack>
                {dialogError && <Alert severity="error">{dialogError}</Alert>}
                <Stack direction="row" spacing={1} sx={{ justifyContent: "flex-end" }}>
                  {localPlaylists.length > 0 && (
                    <Button size="small" onClick={() => setShowNewFolder(false)}>
                      Vazgeç
                    </Button>
                  )}
                  <Button
                    size="small"
                    variant="contained"
                    startIcon={<Add />}
                    disabled={creatingFolder || !newFolderName.trim()}
                    onClick={async () => {
                      if (!downloadTarget) return;
                      const pl = await createLocalFolder();
                      if (!pl) return;
                      if (downloadTarget.mode === "single") {
                        startSingleDownload(downloadTarget.item, pl.path, displayName(pl));
                      } else {
                        startPlaylistSync(
                          downloadTarget.title,
                          downloadTarget.tracks,
                          pl.path,
                          displayName(pl)
                        );
                      }
                    }}
                  >
                    Oluştur ve Başlat
                  </Button>
                </Stack>
              </Stack>
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDownloadTarget(null)}>İptal</Button>
        </DialogActions>
      </Dialog>

      <Snackbar
        open={!!toast}
        autoHideDuration={4000}
        onClose={() => setToast("")}
        message={toast}
      />
    </Box>
  );
}
