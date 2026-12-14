import { useState, useCallback, useRef, Fragment } from 'react';
import { Plus, Search, ChevronDown, ChevronUp, Check, X, Tv2, Edit2, Trash2, RefreshCw, Play, Calendar } from 'lucide-react';
import { Show, Service, TmdbSearchResult, TmdbEpisode, Episode } from '../../types';
import { showsApi, tmdbApi } from '../../lib/api';
import { ServiceIcon } from '../../components/ServiceIcon';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { Input } from '../../components/Input';
import { Spinner } from '../../components/Spinner';

interface ShowsProps {
  shows: Show[];
  services: Service[];
  onRefresh: () => void;
  plan: 'free' | 'pro';
}

interface ShowFormData {
  title: string;
  service_id: string;
  episodes_remaining: string;
  status: 'watching' | 'queued' | 'done';
  tmdb_id: string;
  total_seasons: string;
  current_season: string;
  tv_status: string;
  next_air_date: string;
}

const EMPTY_FORM: ShowFormData = {
  title: '',
  service_id: '',
  episodes_remaining: '',
  status: 'queued',
  tmdb_id: '',
  total_seasons: '',
  current_season: '1',
  tv_status: '',
  next_air_date: '',
};

const ENDED_STATUSES = new Set(['Ended', 'Canceled', 'Cancelled']);

type ShowCategory = 'live' | 'upcoming' | 'offseason' | 'closed';
const getCategory = (show: { tv_status: string | null; next_air_date: string | null; status: string }): ShowCategory => {
  // A known future air date always wins — a new season is airing/coming even if
  // the show was previously marked done or its TMDB status is stale ("Ended").
  if (show.next_air_date) {
    const airDate = new Date(show.next_air_date + 'T00:00:00');
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (airDate >= today) return 'upcoming';
  }
  if (show.status === 'watching') return 'live';
  if (show.tv_status && ENDED_STATUSES.has(show.tv_status)) return 'closed';
  // If user marked done and we have no TMDB status, treat as closed
  if (show.status === 'done' && !show.tv_status) return 'closed';
  if (show.tv_status === 'Returning Series' && !show.next_air_date) return 'offseason';
  return 'live';
};

const formatAirDate = (dateStr: string): string => {
  const date = new Date(dateStr + 'T00:00:00');
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

function useDebounce<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useState(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  });
  return debounced;
}

export function Shows({ shows, services, onRefresh, plan }: ShowsProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [editingShow, setEditingShow] = useState<Show | null>(null);
  const [form, setForm] = useState<ShowFormData>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const [expandedShows, setExpandedShows] = useState<Set<string>>(new Set());
  const [episodesMap, setEpisodesMap] = useState<Record<string, Episode[]>>({});
  // Episodes with an in-flight toggle — blocks an accidental double-tap from
  // firing a second toggle and landing the opposite of what you wanted.
  const pendingEpisodes = useRef<Set<string>>(new Set());
  const [loadingEpisodes, setLoadingEpisodes] = useState<Set<string>>(new Set());
  const [activeSeason, setActiveSeason] = useState<Record<string, number>>({});
  const [refreshingMeta, setRefreshingMeta] = useState<Set<string>>(new Set());
  // Per-show season info from TMDB: how many seasons have actually aired, and the
  // next announced-but-unaired season (so we don't show empty future seasons).
  const [seasonMeta, setSeasonMeta] = useState<Record<string, { airedSeasons: number; upcoming: { season: number; date: string | null } | null }>>({});

  // Re-pull current TMDB metadata (status, next air date, seasons) so shows with
  // a new/active season stop showing as "done" or "ended" with stale data.
  const refreshMeta = async (show: Show) => {
    if (!show.tmdb_id) return;
    setRefreshingMeta(prev => new Set(prev).add(show.id));
    try {
      const { data } = await tmdbApi.getShow(show.tmdb_id);
      await showsApi.update(show.id, {
        tv_status: data.status || null,
        next_air_date: data.next_episode_to_air?.air_date || null,
        total_seasons: data.number_of_seasons ?? show.total_seasons,
      });
      await onRefresh();
    } catch { /* ignore */ }
    finally {
      setRefreshingMeta(prev => { const n = new Set(prev); n.delete(show.id); return n; });
    }
  };

  // TMDB search
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<TmdbSearchResult[]>([]);
  const [searching, setSearching] = useState(false);

  const handleSearch = useCallback(async (q: string) => {
    if (!q.trim() || q.length < 2) { setSearchResults([]); return; }
    setSearching(true);
    try {
      const { data } = await tmdbApi.search(q);
      setSearchResults(data.results?.slice(0, 6) || []);
    } catch { setSearchResults([]); }
    finally { setSearching(false); }
  }, []);

  const handleSearchInput = (q: string) => {
    setSearchQuery(q);
    setForm(f => ({ ...f, title: q }));
    if (q.length >= 2) handleSearch(q);
    else setSearchResults([]);
  };

  const selectTmdbShow = async (result: TmdbSearchResult) => {
    setSearchQuery(result.name);
    setSearchResults([]);
    try {
      const { data } = await tmdbApi.getShow(result.id);

      // Auto-fill episode count from season 1
      const season1 = (data.seasons as { season_number: number; episode_count: number }[])
        ?.find(s => s.season_number === 1);
      const episodesInSeason = season1?.episode_count || 0;

      setForm(f => ({
        ...f,
        title: data.name,
        tmdb_id: data.id.toString(),
        total_seasons: data.number_of_seasons?.toString() || '',
        episodes_remaining: episodesInSeason > 0 ? episodesInSeason.toString() : f.episodes_remaining,
        tv_status: data.status || '',
        next_air_date: data.next_episode_to_air?.air_date || '',
      }));

      // Auto-match streaming service from TMDB watch providers (US flatrate)
      try {
        const { data: providerData } = await tmdbApi.getProviders(result.id);
        const usProviders: { provider_name: string }[] =
          providerData?.results?.US?.flatrate || [];

        // Aliases for services that have been renamed or have multiple common names
        const ALIASES: Record<string, string[]> = {
          'max': ['hbo max', 'max (us)'],
          'hbo max': ['max', 'max (us)'],
          'amazon prime': ['amazon prime video', 'prime video'],
          'prime video': ['amazon prime', 'amazon prime video'],
          'apple tv+': ['apple tv plus', 'apple tv'],
          'disney+': ['disney plus'],
        };

        const normalize = (name: string) => name.toLowerCase().trim();

        const match = services.find(svc => {
          const svcKey = normalize(svc.name);
          const svcAliases = [svcKey, ...(ALIASES[svcKey] || [])];
          return usProviders.some(p => {
            const provKey = normalize(p.provider_name);
            const provAliases = [provKey, ...(ALIASES[provKey] || [])];
            return svcAliases.some(s => provAliases.some(pA => s.includes(pA) || pA.includes(s)));
          });
        });
        if (match) setForm(f => ({ ...f, service_id: match.id }));
      } catch { /* best-effort */ }

    } catch {
      setForm(f => ({ ...f, title: result.name, tmdb_id: result.id.toString() }));
    }
  };

  const openAdd = () => {
    setEditingShow(null);
    setForm(EMPTY_FORM);
    setSearchQuery('');
    setSearchResults([]);
    setError('');
    setModalOpen(true);
  };

  const openEdit = (show: Show) => {
    setEditingShow(show);
    setForm({
      title: show.title,
      service_id: show.service_id || '',
      episodes_remaining: show.episodes_remaining?.toString() || '',
      status: show.status,
      tmdb_id: show.tmdb_id?.toString() || '',
      total_seasons: show.total_seasons?.toString() || '',
      current_season: show.current_season?.toString() || '1',
      tv_status: show.tv_status || '',
      next_air_date: show.next_air_date || '',
    });
    setSearchQuery(show.title);
    setSearchResults([]);
    setError('');
    setModalOpen(true);
  };

  const handleSave = async () => {
    if (!form.title.trim()) { setError('Show title is required'); return; }
    setSaving(true);
    setError('');
    try {
      const payload = {
        title: form.title.trim(),
        service_id: form.service_id || null,
        episodes_remaining: parseInt(form.episodes_remaining) || 0,
        status: form.status,
        tmdb_id: form.tmdb_id ? parseInt(form.tmdb_id) : null,
        total_seasons: form.total_seasons ? parseInt(form.total_seasons) : null,
        current_season: parseInt(form.current_season) || 1,
        tv_status: form.tv_status || null,
        next_air_date: form.next_air_date || null,
      };
      if (editingShow) {
        await showsApi.update(editingShow.id, payload);
      } else {
        const { data: newShow } = await showsApi.create(payload);
        // Auto-save season 1 episodes from TMDB when a TMDB show is added
        if (newShow?.id && payload.tmdb_id) {
          try {
            const { data: seasonData } = await tmdbApi.getSeason(payload.tmdb_id, 1);
            const episodes = (seasonData.episodes || []) as TmdbEpisode[];
            if (episodes.length > 0) {
              await showsApi.saveEpisodes(newShow.id, episodes.map(ep => ({
                season_number: ep.season_number,
                episode_number: ep.episode_number,
                title: ep.name,
                air_date: ep.air_date,
                watched: false,
              })));
            }
          } catch { /* best-effort */ }
        }
      }
      await onRefresh();
      setModalOpen(false);
    } catch (err: unknown) {
      const e = err as { response?: { data?: { error?: string } } };
      setError(e.response?.data?.error || 'Failed to save show');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await showsApi.delete(id);
      await onRefresh();
      setDeleteConfirm(null);
    } catch { /* ignore */ }
  };

  const toggleExpand = async (show: Show) => {
    const next = new Set(expandedShows);
    if (next.has(show.id)) {
      next.delete(show.id);
      setExpandedShows(next);
      return;
    }
    next.add(show.id);
    setExpandedShows(next);

    // Figure out which seasons have actually aired (TMDB lists announced future
    // seasons too), so we default to the latest AIRED season, not an empty one.
    let season = activeSeason[show.id] || show.current_season || show.total_seasons || 1;
    if (show.tmdb_id && !seasonMeta[show.id]) {
      try {
        const { data } = await tmdbApi.getShow(show.tmdb_id);
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const seasons = ((data.seasons || []) as { season_number: number; air_date: string | null }[])
          .filter(s => s.season_number > 0);
        const aired = seasons.filter(s => s.air_date && new Date(`${s.air_date}T00:00:00`) <= today);
        const airedSeasons = aired.length ? Math.max(...aired.map(s => s.season_number)) : (show.total_seasons || 1);
        const upcomingSeason = seasons.find(s => s.season_number > airedSeasons);
        setSeasonMeta(prev => ({
          ...prev,
          [show.id]: {
            airedSeasons,
            upcoming: upcomingSeason ? { season: upcomingSeason.season_number, date: upcomingSeason.air_date || null } : null,
          },
        }));
        if (!activeSeason[show.id]) {
          // Open the season being tracked ("Season 1 of 6" opens season 1),
          // but never an announced season that hasn't aired yet.
          season = Math.min(show.current_season || airedSeasons, airedSeasons);
          setActiveSeason(prev => ({ ...prev, [show.id]: season }));
        }
      } catch { /* ignore — fall back to stored season count */ }
    } else if (seasonMeta[show.id] && !activeSeason[show.id]) {
      const aired = seasonMeta[show.id].airedSeasons;
      season = Math.min(show.current_season || aired, aired);
      setActiveSeason(prev => ({ ...prev, [show.id]: season }));
    }

    const existing = episodesMap[show.id];
    if (!existing || existing.length === 0) {
      const fetched = await loadEpisodes(show.id, season);
      // If DB has no episodes and we have a TMDB ID, auto-fetch from TMDB
      if ((!fetched || fetched.length === 0) && show.tmdb_id) {
        await loadTmdbEpisodes(show, season);
      }
    }
  };

  const loadEpisodes = async (showId: string, season: number): Promise<Episode[]> => {
    const loadingNext = new Set(loadingEpisodes);
    loadingNext.add(showId);
    setLoadingEpisodes(loadingNext);
    try {
      const { data } = await showsApi.getEpisodes(showId, season);
      setEpisodesMap(prev => ({ ...prev, [showId]: data }));
      return data as Episode[];
    } catch { /* ignore */ }
    finally {
      const loadingNext2 = new Set(loadingEpisodes);
      loadingNext2.delete(showId);
      setLoadingEpisodes(loadingNext2);
    }
    return [];
  };

  const toggleEpisode = async (show: Show, episode: Episode) => {
    // Ignore a repeat tap while this episode's toggle is still saving — the
    // first tap already flipped it optimistically, so a fast second tap is an
    // accidental double that would otherwise undo it.
    if (pendingEpisodes.current.has(episode.id)) return;
    pendingEpisodes.current.add(episode.id);

    const newWatched = !episode.watched;

    // Optimistic update — flip immediately so the UI feels instant
    const updated = (episodesMap[show.id] || []).map(ep =>
      ep.id === episode.id ? { ...ep, watched: newWatched } : ep
    );
    setEpisodesMap(prev => ({ ...prev, [show.id]: updated }));

    try {
      await showsApi.updateEpisode(show.id, episode.id, newWatched);

      // If every loaded episode is now watched, mark done and clear counter.
      // Fire-and-forget so the tap never blocks on a full list refresh.
      const allWatched = updated.length > 0 && updated.every(ep => ep.watched);
      if (allWatched) {
        showsApi.update(show.id, { status: 'done', episodes_remaining: 0 })
          .then(() => onRefresh())
          .catch(() => { /* ignore */ });
      }
    } catch {
      // Revert on failure
      setEpisodesMap(prev => ({
        ...prev,
        [show.id]: (prev[show.id] || []).map(ep =>
          ep.id === episode.id ? { ...ep, watched: episode.watched } : ep
        ),
      }));
    } finally {
      pendingEpisodes.current.delete(episode.id);
    }
  };

  const loadTmdbEpisodes = async (show: Show, season: number) => {
    if (!show.tmdb_id) return;
    try {
      const { data } = await tmdbApi.getSeason(show.tmdb_id, season);
      const episodes: Omit<TmdbEpisode, 'id' | 'overview' | 'still_path'>[] = data.episodes || [];
      // Don't save (or delete!) anything if TMDB has no episodes for this season yet
      if (episodes.length === 0) return;
      await showsApi.saveEpisodes(show.id, episodes.map(ep => ({
        season_number: ep.season_number,
        episode_number: ep.episode_number,
        title: ep.name,
        air_date: ep.air_date,
        watched: false,
      })));
      await loadEpisodes(show.id, season);
    } catch { /* ignore */ }
  };

  const setShowWatching = async (show: Show) => {
    try {
      await showsApi.update(show.id, { status: 'watching' });
      await onRefresh();
    } catch { /* ignore */ }
  };

  const markAllSeasonsWatched = async (show: Show) => {
    // Load any missing seasons from TMDB first (only if we have TMDB info)
    if (show.tmdb_id && show.total_seasons) {
      for (let s = 1; s <= show.total_seasons; s++) {
        const existing = await showsApi.getEpisodes(show.id, s).then(r => r.data).catch(() => []);
        if (!existing || existing.length === 0) {
          try {
            const { data } = await tmdbApi.getSeason(show.tmdb_id, s);
            const eps = data.episodes || [];
            if (eps.length > 0) {
              await showsApi.saveEpisodes(show.id, eps.map((ep: { season_number: number; episode_number: number; name: string; air_date: string }) => ({
                season_number: ep.season_number,
                episode_number: ep.episode_number,
                title: ep.name,
                air_date: ep.air_date,
                watched: false,
              })));
            }
          } catch { /* ignore */ }
        }
      }
    }
    // Mark everything watched + set done/clear episode count — each wrapped so one failure can't block the rest
    try { await showsApi.markAllWatched(show.id); } catch { /* ignore */ }
    try { await showsApi.update(show.id, { status: 'done', episodes_remaining: 0 }); } catch { /* ignore */ }
    // Always refresh so UI reflects DB state
    await onRefresh();
    // Refresh local episode state for the current season
    const season = activeSeason[show.id] || show.current_season || show.total_seasons || 1;
    await loadEpisodes(show.id, season);
  };

  const markSeasonWatched = async (show: Show) => {
    const episodes = episodesMap[show.id] || [];
    const unwatched = episodes.filter(ep => !ep.watched);
    if (unwatched.length === 0) return;

    // Optimistic update — mark all watched instantly
    setEpisodesMap(prev => ({
      ...prev,
      [show.id]: (prev[show.id] || []).map(ep => ({ ...ep, watched: true })),
    }));

    // Fire API calls in the background
    Promise.all(unwatched.map(ep => showsApi.updateEpisode(show.id, ep.id, true)))
      .then(() => showsApi.update(show.id, { status: 'done', episodes_remaining: 0 }).catch(() => {}))
      .then(() => onRefresh())
      .catch(() => onRefresh()); // refresh even on partial failure to sync state
  };

  const handleSeasonChange = async (show: Show, season: number) => {
    setActiveSeason(prev => ({ ...prev, [show.id]: season }));
    const fetched = await loadEpisodes(show.id, season);
    if ((!fetched || fetched.length === 0) && show.tmdb_id) {
      await loadTmdbEpisodes(show, season);
    }
  };

  // Group shows by service
  const grouped: Record<string, Show[]> = {};
  const noService: Show[] = [];
  shows.forEach(show => {
    if (show.service_id) {
      if (!grouped[show.service_id]) grouped[show.service_id] = [];
      grouped[show.service_id].push(show);
    } else {
      noService.push(show);
    }
  });

  const SectionDivider = ({ label }: { label: string }) => (
    <div className="flex items-center gap-3 px-5 py-2 bg-bg-secondary/30">
      <div className="flex-1 h-px bg-bg-border" />
      <span className="text-[10px] font-medium text-text-muted uppercase tracking-widest whitespace-nowrap">{label}</span>
      <div className="flex-1 h-px bg-bg-border" />
    </div>
  );

  const renderShowRow = (show: Show) => (
    <ShowRow key={show.id} show={show}
      expanded={expandedShows.has(show.id)} episodes={episodesMap[show.id] || []}
      loadingEpisodes={loadingEpisodes.has(show.id)} activeSeason={activeSeason[show.id] || show.current_season || show.total_seasons || 1}
      plan={plan} onToggleExpand={() => toggleExpand(show)} onEdit={() => openEdit(show)}
      onDelete={() => setDeleteConfirm(show.id)} onToggleEpisode={(ep) => toggleEpisode(show, ep)}
      onSeasonChange={(s) => handleSeasonChange(show, s)} onLoadTmdb={(s) => loadTmdbEpisodes(show, s)}
      onMarkSeasonWatched={() => markSeasonWatched(show)}
      onSetWatching={() => setShowWatching(show)}
      onMarkAllSeasonsWatched={() => markAllSeasonsWatched(show)}
      onRefreshMeta={() => refreshMeta(show)} refreshingMeta={refreshingMeta.has(show.id)}
      airedSeasons={seasonMeta[show.id]?.airedSeasons} upcomingSeason={seasonMeta[show.id]?.upcoming || null}
      statusColors={statusColors}
    />
  );

  const renderShowGroup = (groupShows: Show[]) => {
    const live = groupShows.filter(s => getCategory(s) === 'live');
    const upcoming = groupShows.filter(s => getCategory(s) === 'upcoming');
    const offseason = groupShows.filter(s => getCategory(s) === 'offseason');
    const closed = groupShows.filter(s => getCategory(s) === 'closed');
    return (
      <>
        {live.map(renderShowRow)}
        {upcoming.length > 0 && (
          <>
            <SectionDivider label="Coming Soon" />
            {upcoming.map(renderShowRow)}
          </>
        )}
        {offseason.length > 0 && (
          <>
            <SectionDivider label="Off Season" />
            {offseason.map(renderShowRow)}
          </>
        )}
        {closed.length > 0 && (
          <>
            <SectionDivider label="Closed Shows" />
            {closed.map(renderShowRow)}
          </>
        )}
      </>
    );
  };

  const statusColors: Record<string, string> = {
    watching: 'bg-green-500/20 text-green-400',   // go
    queued: 'bg-bg-hover text-text-muted',
    waiting: 'bg-yellow-500/20 text-yellow-500',  // slow
    done: 'bg-red-500/20 text-red-400',           // stop
  };

  return (
    <div className="space-y-6 fade-in">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-display font-bold text-2xl text-text-primary">My Shows</h1>
          <p className="text-text-muted text-sm mt-0.5">{shows.length} show{shows.length !== 1 ? 's' : ''} tracked</p>
        </div>
        <Button onClick={openAdd} className="gap-2">
          <Plus size={16} />
          Add Show
        </Button>
      </div>

      {shows.length === 0 ? (
        <div className="text-center py-16 bg-bg-card border border-bg-border rounded-2xl">
          <Tv2 size={40} className="mx-auto text-text-muted mb-4" />
          <h3 className="font-display font-semibold text-text-primary mb-2">No shows yet</h3>
          <p className="text-text-muted text-sm mb-4">Track your shows to get episode counts and rotation suggestions</p>
          <Button onClick={openAdd}>
            <Plus size={16} />
            Add your first show
          </Button>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Grouped by service */}
          {Object.entries(grouped).map(([serviceId, serviceShows]) => {
            const service = services.find(s => s.id === serviceId);
            if (!service) return null;
            return (
              <div key={serviceId} className="bg-bg-card border border-bg-border rounded-2xl overflow-hidden">
                <div className="flex items-center gap-3 px-5 py-4 border-b border-bg-border bg-bg-secondary/50">
                  <ServiceIcon name={service.name} size="sm" />
                  <h2 className="font-display font-semibold text-text-primary">{service.name}</h2>
                  <span className="text-xs text-text-muted bg-bg-hover px-2 py-0.5 rounded-full">{serviceShows.length}</span>
                </div>
                <div className="divide-y divide-bg-border">
                  {renderShowGroup(serviceShows)}
                </div>
              </div>
            );
          })}

          {/* Unassigned shows */}
          {noService.length > 0 && (
            <div className="bg-bg-card border border-bg-border rounded-2xl overflow-hidden">
              <div className="px-5 py-4 border-b border-bg-border bg-bg-secondary/50">
                <h2 className="font-display font-semibold text-text-muted text-sm">Unassigned</h2>
              </div>
              <div className="divide-y divide-bg-border">
                {renderShowGroup(noService)}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Add/Edit modal */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingShow ? 'Edit Show' : 'Add Show'}
        size="lg"
      >
        <div className="space-y-4">
          {/* TMDB search (Pro) or plain input */}
          <div className="relative">
            <div className="relative">
              <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-text-muted" />
              <input
                className="w-full pl-10 pr-3.5 py-2.5 bg-bg-secondary border border-bg-border rounded-xl text-text-primary placeholder-text-muted text-sm focus:outline-none focus:border-accent-orange/60 transition-colors"
                placeholder="Search TMDB or type a title..."
                value={searchQuery}
                onChange={e => handleSearchInput(e.target.value)}
              />
              {searching && <Spinner className="absolute right-3.5 top-1/2 -translate-y-1/2 text-text-muted w-4 h-4" />}
            </div>
            {searchResults.length > 0 && (
              <div className="absolute top-full left-0 right-0 mt-1 bg-bg-card border border-bg-border rounded-xl shadow-2xl z-50 overflow-hidden max-h-64 overflow-y-auto">
                {searchResults.map(result => (
                  <button
                    key={result.id}
                    onClick={() => selectTmdbShow(result)}
                    className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-bg-hover transition-colors text-left"
                  >
                    {result.poster_path ? (
                      <img
                        src={`https://image.tmdb.org/t/p/w92${result.poster_path}`}
                        alt=""
                        className="w-8 h-12 object-cover rounded"
                      />
                    ) : (
                      <div className="w-8 h-12 bg-bg-hover rounded flex items-center justify-center">
                        <Tv2 size={14} className="text-text-muted" />
                      </div>
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-text-primary truncate">{result.name}</p>
                      <p className="text-xs text-text-muted">{result.first_air_date?.slice(0, 4)}</p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-text-secondary mb-1.5">Service</label>
              <select
                value={form.service_id}
                onChange={e => setForm(f => ({ ...f, service_id: e.target.value }))}
                className="w-full px-3.5 py-2.5 bg-bg-secondary border border-bg-border rounded-xl text-text-primary text-sm focus:outline-none focus:border-accent-orange/60 transition-colors"
              >
                <option value="">No service</option>
                {services.map(s => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-text-secondary mb-1.5">Status</label>
              <select
                value={form.status}
                onChange={e => setForm(f => ({ ...f, status: e.target.value as ShowFormData['status'] }))}
                className="w-full px-3.5 py-2.5 bg-bg-secondary border border-bg-border rounded-xl text-text-primary text-sm focus:outline-none focus:border-accent-orange/60 transition-colors"
              >
                <option value="queued">Queued</option>
                <option value="watching">Watching</option>
                <option value="done">Done</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <Input
              label="Episodes Left"
              type="number"
              min="0"
              value={form.episodes_remaining}
              onChange={e => setForm(f => ({ ...f, episodes_remaining: e.target.value }))}
              placeholder="0"
            />
            <Input
              label="Current Season"
              type="number"
              min="1"
              value={form.current_season}
              onChange={e => setForm(f => ({ ...f, current_season: e.target.value }))}
              placeholder="1"
            />
            <Input
              label="Total Seasons"
              type="number"
              min="1"
              value={form.total_seasons}
              onChange={e => setForm(f => ({ ...f, total_seasons: e.target.value }))}
              placeholder="—"
            />
          </div>

          {error && <p className="text-sm text-red-400">{error}</p>}

          <div className="flex gap-3 pt-2">
            <Button variant="secondary" onClick={() => setModalOpen(false)} className="flex-1">
              Cancel
            </Button>
            <Button onClick={handleSave} loading={saving} className="flex-1">
              {editingShow ? 'Save Changes' : 'Add Show'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Delete confirm */}
      <Modal open={!!deleteConfirm} onClose={() => setDeleteConfirm(null)} title="Remove Show" size="sm">
        <p className="text-text-secondary text-sm mb-5">Remove this show from your watchlist?</p>
        <div className="flex gap-3">
          <Button variant="secondary" onClick={() => setDeleteConfirm(null)} className="flex-1">Cancel</Button>
          <Button variant="danger" onClick={() => deleteConfirm && handleDelete(deleteConfirm)} className="flex-1">Remove</Button>
        </div>
      </Modal>
    </div>
  );
}

interface ShowRowProps {
  show: Show;
  expanded: boolean;
  episodes: Episode[];
  loadingEpisodes: boolean;
  activeSeason: number;
  plan: 'free' | 'pro';
  onToggleExpand: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onToggleEpisode: (ep: Episode) => void;
  onSeasonChange: (season: number) => void;
  onLoadTmdb: (season: number) => void;
  onMarkSeasonWatched: () => void;
  onSetWatching: () => void;
  onMarkAllSeasonsWatched: () => void;
  onRefreshMeta: () => void;
  refreshingMeta: boolean;
  airedSeasons?: number;
  upcomingSeason: { season: number; date: string | null } | null;
  statusColors: Record<string, string>;
}

function ShowRow({
  show, expanded, episodes, loadingEpisodes, activeSeason, plan,
  onToggleExpand, onEdit, onDelete, onToggleEpisode, onSeasonChange, onLoadTmdb,
  onMarkSeasonWatched, onSetWatching, onMarkAllSeasonsWatched, onRefreshMeta, refreshingMeta,
  airedSeasons, upcomingSeason, statusColors,
}: ShowRowProps) {
  // Only offer seasons that have started airing (TMDB lists future seasons too).
  const seasonCount = airedSeasons ?? show.total_seasons ?? 1;
  const category = getCategory(show);
  const isClosed = category === 'closed';
  // Derive a clear display state from the show's real airing status:
  //   watching = a season is currently airing
  //   waiting  = caught up, between seasons (next season announced/coming)
  //   done     = the series is finished for good
  const displayStatus = (() => {
    if (show.status === 'queued') return 'queued';
    if (category === 'closed') return 'done';
    if (category === 'offseason') return 'waiting';
    if (category === 'upcoming') {
      // Next episode soon = the current season is still airing (watching);
      // far off = between seasons (waiting).
      const days = (new Date(`${show.next_air_date}T00:00:00`).getTime() - Date.now()) / 86400000;
      return days <= 21 ? 'watching' : 'waiting';
    }
    return 'watching'; // live
  })();
  const watchedCount = episodes.filter(e => e.watched).length;
  const progress = episodes.length > 0 ? Math.round((watchedCount / episodes.length) * 100) : 0;

  return (
    <div>
      <div
        onClick={onToggleExpand}
        className="flex items-center gap-3 px-5 py-3.5 group hover:bg-bg-hover/30 transition-colors cursor-pointer"
      >
        <div className={`w-2 h-2 rounded-full flex-shrink-0 ${
          displayStatus === 'watching' ? 'bg-green-500' :
          displayStatus === 'waiting' ? 'bg-yellow-500' :
          displayStatus === 'done' ? 'bg-red-500' : 'bg-bg-border'
        }`} />

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <p className="text-sm font-medium text-text-primary truncate">{show.title}</p>
            <span className={`badge text-[10px] ${statusColors[displayStatus]}`}>
              {displayStatus}
            </span>
          </div>
          {(show.total_seasons || show.next_air_date) && (
            <p className="text-xs text-text-muted flex items-center gap-1.5 flex-wrap">
              {show.total_seasons && (
                <span>Season {show.current_season || 1}{show.total_seasons > 1 ? ` of ${show.total_seasons}` : ''}{show.episodes_remaining > 0 ? ` · ${show.episodes_remaining} ep left` : ''}</span>
              )}
              {show.next_air_date && getCategory(show) === 'upcoming' && (
                <>
                  {show.total_seasons && <span>·</span>}
                  <span className="flex items-center gap-1 text-accent-orange">
                    <Calendar size={10} />
                    Returns {formatAirDate(show.next_air_date)}
                  </span>
                </>
              )}
            </p>
          )}
        </div>

        <div className="flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
          {isClosed && (
            <button
              onClick={e => { e.stopPropagation(); onSetWatching(); }}
              className="flex items-center gap-1 px-2 py-1 text-xs text-accent-teal hover:bg-accent-teal/10 rounded-lg transition-colors"
              title="I'm catching up on this show"
            >
              <Play size={11} />
              <span className="hidden sm:inline">Catching up</span>
            </button>
          )}
          {show.tmdb_id && (
            <button
              onClick={e => { e.stopPropagation(); onRefreshMeta(); }}
              disabled={refreshingMeta}
              className="p-1.5 text-text-muted hover:text-accent-teal hover:bg-bg-hover rounded-lg disabled:opacity-50"
              title="Refresh status & air dates from TMDB"
            >
              <RefreshCw size={14} className={refreshingMeta ? 'animate-spin' : ''} />
            </button>
          )}
          <button
            onClick={e => { e.stopPropagation(); onEdit(); }}
            className="p-1.5 text-text-muted hover:text-text-primary hover:bg-bg-hover rounded-lg"
          >
            <Edit2 size={14} />
          </button>
          <button
            onClick={e => { e.stopPropagation(); onDelete(); }}
            className="p-1.5 text-text-muted hover:text-red-400 hover:bg-red-900/10 rounded-lg"
          >
            <Trash2 size={14} />
          </button>
        </div>

        <div className="p-1.5 text-text-muted ml-1">
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </div>
      </div>

      {/* Episode checklist */}
      {expanded && (
        <div className="px-5 pb-4 bg-bg-hover/20">
          {/* Mark all seasons watched — closed shows only */}
          {isClosed && show.total_seasons && show.total_seasons > 0 && (
            <div className="flex items-center justify-between pt-3 pb-2 border-b border-bg-border mb-3">
              <span className="text-xs text-text-muted">Finished the whole run?</span>
              <button
                onClick={onMarkAllSeasonsWatched}
                className="flex items-center gap-1.5 text-xs text-accent-teal hover:text-accent-teal/80 font-medium transition-colors"
              >
                <Check size={12} />
                Mark all seasons watched
              </button>
            </div>
          )}
          {/* Season switcher */}
          {seasonCount > 1 && (
            <div className="flex items-center gap-2 mb-3 pt-2">
              <span className="text-xs text-text-muted">Season:</span>
              <div className="flex gap-1 flex-wrap">
                {Array.from({ length: seasonCount }, (_, i) => seasonCount - i).map(s => (
                  <button
                    key={s}
                    onClick={() => onSeasonChange(s)}
                    className={`w-7 h-7 text-xs rounded-lg transition-colors ${
                      activeSeason === s
                        ? 'bg-accent-orange text-white'
                        : 'bg-bg-hover text-text-muted hover:text-text-primary'
                    }`}
                  >
                    {s}
                  </button>
                ))}
              </div>
              {show.tmdb_id && (
                <button
                  onClick={() => onLoadTmdb(activeSeason)}
                  className="ml-auto flex items-center gap-1 text-xs text-text-muted hover:text-accent-teal transition-colors"
                >
                  <RefreshCw size={12} />
                  Load from TMDB
                </button>
              )}
            </div>
          )}

          {/* Announced-but-not-yet-aired season */}
          {upcomingSeason && (
            <div className="mb-3 flex items-center gap-2 px-3 py-2 rounded-xl bg-accent-purple/10 border border-accent-purple/20">
              <Calendar size={13} className="text-accent-purple flex-shrink-0" />
              <span className="text-xs text-accent-purple">
                Season {upcomingSeason.season}{' '}
                {upcomingSeason.date
                  ? `premieres ${formatAirDate(upcomingSeason.date)}`
                  : 'announced — date TBA'}
              </span>
            </div>
          )}

          {loadingEpisodes ? (
            <div className="flex items-center gap-2 py-4 text-text-muted text-sm">
              <Spinner className="w-4 h-4" /> Loading episodes...
            </div>
          ) : episodes.length > 0 ? (
            <div>
              {/* Progress */}
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs text-text-muted">{watchedCount}/{episodes.length} watched</span>
                <div className="flex items-center gap-3">
                  {watchedCount < episodes.length && (
                    <button
                      onClick={onMarkSeasonWatched}
                      className="text-xs text-accent-teal hover:text-accent-teal/80 transition-colors"
                    >
                      Mark all watched
                    </button>
                  )}
                  <span className="text-xs text-text-muted">{progress}%</span>
                </div>
              </div>
              <div className="progress-bar mb-3">
                <div className="progress-bar-fill bg-accent-teal" style={{ width: `${progress}%` }} />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 max-h-48 overflow-y-auto">
                {(() => {
                  const nowMs = Date.now();
                  const isAired = (ep: Episode) =>
                    !ep.air_date || new Date(`${ep.air_date}T00:00:00`).getTime() <= nowMs;
                  // Index of the first not-yet-aired episode; show the divider before it
                  // only when there is at least one aired episode above it.
                  const firstUnaired = episodes.findIndex(ep => !isAired(ep));
                  const dividerIdx = firstUnaired > 0 ? firstUnaired : -1;
                  return episodes.map((ep, i) => {
                    const isPremiere = i === 0;
                    const isFinale = i === episodes.length - 1 && episodes.length > 1;
                    return (
                    <Fragment key={ep.id}>
                      {i === dividerIdx && (
                        <div className="col-span-full flex items-center gap-2 my-1.5">
                          <div className="flex-1 h-px bg-accent-orange/40" />
                          <span className="text-[10px] font-semibold text-accent-orange uppercase tracking-wide">
                            Yet to air
                          </span>
                          <div className="flex-1 h-px bg-accent-orange/40" />
                        </div>
                      )}
                      <button
                        onClick={() => onToggleEpisode(ep)}
                        className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors ${
                          ep.watched ? 'bg-accent-teal/10' : 'hover:bg-bg-hover'
                        }`}
                      >
                        <div className={`w-4 h-4 rounded flex items-center justify-center flex-shrink-0 border transition-colors ${
                          ep.watched ? 'bg-accent-teal border-accent-teal' : 'border-bg-border'
                        }`}>
                          {ep.watched && <Check size={10} className="text-white" />}
                        </div>
                        <span className={`text-xs truncate ${ep.watched ? 'text-text-muted line-through' : 'text-text-secondary'}`}>
                          {ep.episode_number}. {ep.title}
                        </span>
                        <div className="ml-auto flex items-center gap-1.5 flex-shrink-0">
                          {ep.air_date && (
                            <span className="text-[10px] text-text-muted">
                              {new Date(`${ep.air_date}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit' })}
                            </span>
                          )}
                          {isPremiere && (
                            <span className="text-[9px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-accent-teal/15 text-accent-teal">
                              Premiere
                            </span>
                          )}
                          {isFinale && (
                            <span className="text-[9px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-accent-purple/15 text-accent-purple">
                              Finale
                            </span>
                          )}
                        </div>
                      </button>
                    </Fragment>
                    );
                  });
                })()}
              </div>
            </div>
          ) : (
            <div className="py-3 flex items-center justify-between">
              <p className="text-xs text-text-muted">No episodes loaded yet</p>
              {show.tmdb_id && (
                <button
                  onClick={() => onLoadTmdb(activeSeason)}
                  className="flex items-center gap-1 text-xs text-accent-teal hover:text-accent-teal-hover"
                >
                  <RefreshCw size={12} />
                  Load from TMDB
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
