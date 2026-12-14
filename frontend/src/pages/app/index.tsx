import { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import { Sidebar, type AppPage } from '../../components/Sidebar';
import { Dashboard } from './Dashboard';
import { Services } from './Services';
import { Shows } from './Shows';
import { RotationPlan } from './RotationPlan';
import { Suggestions } from './Suggestions';
import { Reminders } from './Reminders';
import { Feedback } from './Feedback';
import { SettingsPage } from './Settings';
import { SupportUs } from './SupportUs';
import { useAuth } from '../../hooks/useAuth';
import { useServices, useShows, useServerPlan } from '../../hooks/useData';
import { FullPageSpinner } from '../../components/Spinner';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { stripeApi } from '../../lib/api';
import { showsApi } from '../../lib/api';
import { tmdbApi } from '../../lib/api';
import { initIAP, purchasePro, restorePurchases, getProStatus } from '../../lib/iap';
import { syncEpisodeNotifications } from '../../lib/notifications';
import { PRO_PRICE_MONTHLY, PRO_PRICE_ANNUAL, PRO_ANNUAL_SAVING } from '../../lib/pricing';

export function AppPage() {
  const [page, setPage] = useState<AppPage>('dashboard');
  const [upgradeModal, setUpgradeModal] = useState(false);
  const [upgradePlan, setUpgradePlan] = useState<'monthly' | 'annual'>('monthly');
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [addShowModal, setAddShowModal] = useState<{ title: string; tmdbId?: number } | null>(null);

  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { user, loading: authLoading } = useAuth();

  // Pro comes from trusted sources only:
  // - serverPlan: public.users.plan (written only by the server / Stripe webhook)
  // - storePro: the App Store / Play purchase on this device (RevenueCat SDK)
  // - awaitingCheckout: brief optimistic Pro right after Stripe checkout, until
  //   the webhook has updated the server (polled below)
  const { plan: serverPlan, refresh: refreshPlan } = useServerPlan(user?.id);
  const [storePro, setStorePro] = useState(false);
  const [awaitingCheckout, setAwaitingCheckout] = useState(false);
  const plan: 'free' | 'pro' = serverPlan === 'pro' || storePro || awaitingCheckout ? 'pro' : 'free';
  const { services, loading: servicesLoading, refresh: refreshServices } = useServices();
  const { shows, loading: showsLoading, refresh: refreshShows } = useShows();

  useEffect(() => {
    if (!authLoading && !user) navigate('/login');
  }, [authLoading, user, navigate]);

  // Schedule local notifications for upcoming episode air dates (iOS only).
  useEffect(() => {
    if (!showsLoading && shows.length) {
      syncEpisodeNotifications(shows);
    }
  }, [shows, showsLoading]);

  // Back from Stripe checkout: show Pro right away, then poll the server for up
  // to ~20s while the webhook lands. If it never does, fall back to the truth.
  useEffect(() => {
    if (searchParams.get('upgraded') !== 'true') return;
    setPage('dashboard');
    if (!user) return;
    setAwaitingCheckout(true);
    let cancelled = false;
    let tries = 0;
    const tick = async () => {
      const current = await refreshPlan();
      if (cancelled) return;
      if (current === 'pro' || ++tries >= 10) { setAwaitingCheckout(false); return; }
      setTimeout(tick, 2000);
    };
    tick();
    return () => { cancelled = true; };
  }, [searchParams, user, refreshPlan]);

  useEffect(() => {
    if (user && Capacitor.isNativePlatform()) {
      initIAP(user.id).then(() => {
        getProStatus().then(isPro => { if (isPro) setStorePro(true); });
      });
    }
  }, [user]);

  const handleUpgrade = async () => {
    setCheckoutLoading(true);
    try {
      if (Capacitor.isNativePlatform()) {
        const result = await purchasePro(upgradePlan, user?.id);
        if (result.status === 'success') {
          setStorePro(true);
          setUpgradeModal(false);
        } else if (result.status === 'error') {
          alert(result.message);
        }
        // 'cancelled' = user dismissed sheet, do nothing
      } else {
        const { data } = await stripeApi.checkout(upgradePlan);
        window.location.href = data.url;
      }
    } catch {
      alert('Unable to start checkout. Please try again.');
    } finally {
      setCheckoutLoading(false);
    }
  };

  const handleAddShowFromSuggestion = async (title: string, tmdbId?: number) => {
    try {
      let payload: Record<string, unknown> = { title, status: 'queued' };
      let resolvedTmdbId = tmdbId;

      // If no tmdbId passed, search TMDB by title to find it
      if (!resolvedTmdbId) {
        try {
          const { data: searchData } = await tmdbApi.search(title);
          resolvedTmdbId = searchData.results?.[0]?.id;
        } catch { /* ignore */ }
      }

      if (resolvedTmdbId) {
        try {
          const { data: showData } = await tmdbApi.getShow(resolvedTmdbId);
          const season1 = (showData.seasons as { season_number: number; episode_count: number }[])
            ?.find((s: { season_number: number }) => s.season_number === 1);

          payload = {
            ...payload,
            tmdb_id: resolvedTmdbId,
            total_seasons: showData.number_of_seasons,
            episodes_remaining: season1?.episode_count || 0,
            tv_status: showData.status || null,
            next_air_date: (showData.next_episode_to_air as { air_date?: string } | null)?.air_date || null,
          };
        } catch { /* ignore */ }

        // Auto-match service from TMDB providers
        try {
          const { data: providerData } = await tmdbApi.getProviders(resolvedTmdbId);
          const usProviders: { provider_name: string }[] = providerData?.results?.US?.flatrate || [];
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
          if (match) payload.service_id = match.id;
        } catch { /* ignore */ }
      }

      const { data: newShow } = await showsApi.create(payload);

      // Auto-save season 1 episodes
      if (newShow?.id && resolvedTmdbId) {
        try {
          const { data: seasonData } = await tmdbApi.getSeason(resolvedTmdbId, 1);
          const episodes = seasonData.episodes || [];
          if (episodes.length > 0) {
            await showsApi.saveEpisodes(newShow.id, episodes.map((ep: { season_number: number; episode_number: number; name: string; air_date: string }) => ({
              season_number: ep.season_number,
              episode_number: ep.episode_number,
              title: ep.name,
              air_date: ep.air_date,
              watched: false,
            })));
          }
        } catch { /* ignore */ }
      }

      await refreshShows();
    } catch { /* ignore */ }
  };

  if (authLoading || servicesLoading || showsLoading) return <FullPageSpinner />;
  if (!user) return null;

  return (
    <div className="min-h-screen bg-bg-primary flex">
      <Sidebar
        currentPage={page}
        onPageChange={setPage}
        userEmail={user.email}
        plan={plan}
      />

      {/* Main content */}
      <main className="flex-1 md:ml-60 min-h-screen overflow-x-hidden p-4 md:p-8 mobile-main-padding">
        <div className="max-w-6xl mx-auto">
          {page === 'dashboard' && (
            <Dashboard
              services={services}
              shows={shows}
              onNavigate={setPage as (page: string) => void}
            />
          )}
          {page === 'services' && (
            <Services
              services={services}
              shows={shows}
              onRefresh={refreshServices}
              plan={plan}
              onUpgrade={() => setUpgradeModal(true)}
            />
          )}
          {page === 'shows' && (
            <Shows
              shows={shows}
              services={services}
              onRefresh={refreshShows}
              plan={plan}
            />
          )}
          {page === 'rotation' && (
            <RotationPlan
              services={services}
              shows={shows}
              onNavigate={setPage as (page: string) => void}
            />
          )}
          {page === 'suggestions' && (
            <Suggestions
              plan={plan}
              onUpgrade={() => setUpgradeModal(true)}
              onAddShow={handleAddShowFromSuggestion}
            />
          )}
          {page === 'reminders' && (
            <Reminders services={services} />
          )}
          {page === 'feedback' && <Feedback />}
          {page === 'settings' && (
            <SettingsPage
              userEmail={user.email}
              plan={plan}
              onUpgrade={() => setUpgradeModal(true)}
              onPlanChange={(p) => { if (p === 'pro') setStorePro(true); }}
            />
          )}
          {page === 'support' && <SupportUs />}
        </div>
      </main>

      {/* Upgrade modal */}
      <Modal
        open={upgradeModal}
        onClose={() => setUpgradeModal(false)}
        title="Upgrade to Pro"
        size="sm"
      >
        <div className="space-y-4">
          <div className="space-y-2">
            {[
              'Unlimited streaming services',
              'AI-powered show suggestions',
              'Episode-by-episode tracking',
              'Season switcher',
              'Trailer previews',
              'TMDB auto-search',
            ].map(feature => (
              <div key={feature} className="flex items-center gap-2 text-sm text-text-secondary">
                <div className="w-1.5 h-1.5 rounded-full bg-accent-orange flex-shrink-0" />
                {feature}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-3 pt-2">
            <button
              onClick={() => setUpgradePlan('monthly')}
              className={`p-3 rounded-xl border text-center transition-colors ${
                upgradePlan === 'monthly'
                  ? 'border-accent-orange bg-accent-orange/10'
                  : 'border-bg-border hover:border-bg-border/80'
              }`}
            >
              <p className="font-display font-bold text-text-primary">{PRO_PRICE_MONTHLY}/mo</p>
              <p className="text-xs text-text-muted mt-0.5">Monthly · auto-renews</p>
            </button>
            <button
              onClick={() => setUpgradePlan('annual')}
              className={`p-3 rounded-xl border text-center transition-colors relative ${
                upgradePlan === 'annual'
                  ? 'border-accent-orange bg-accent-orange/10'
                  : 'border-bg-border hover:border-bg-border/80'
              }`}
            >
              <div className="absolute -top-2.5 left-1/2 -translate-x-1/2">
                <span className="badge bg-accent-teal/20 text-accent-teal border border-accent-teal/30 text-[10px]">
                  Save {PRO_ANNUAL_SAVING}
                </span>
              </div>
              <p className="font-display font-bold text-text-primary">{PRO_PRICE_ANNUAL}/yr</p>
              <p className="text-xs text-text-muted mt-0.5">Annual · auto-renews</p>
            </button>
          </div>

          <Button
            onClick={handleUpgrade}
            loading={checkoutLoading}
            fullWidth
            className="mt-2"
          >
            Upgrade Now
          </Button>
          <p className="text-xs text-center text-text-muted">
            {Capacitor.getPlatform() === 'ios'
              ? 'Subscription auto-renews. Cancel anytime in iOS Settings.'
              : Capacitor.getPlatform() === 'android'
                ? 'Subscription auto-renews. Cancel anytime in Google Play → Subscriptions.'
                : 'Subscription auto-renews. Cancel anytime in Settings → Manage Billing.'}
          </p>
          <p className="text-xs text-center text-text-muted">
            <a href="https://streamrotate.com/privacy" target="_blank" rel="noopener noreferrer" className="text-accent-teal hover:underline">Privacy Policy</a>
            {' · '}
            <a href="https://streamrotate.com/terms" target="_blank" rel="noopener noreferrer" className="text-accent-teal hover:underline">Terms of Use</a>
          </p>
        </div>
      </Modal>
    </div>
  );
}
