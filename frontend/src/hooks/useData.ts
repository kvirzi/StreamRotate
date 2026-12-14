import { useState, useEffect, useCallback, useRef } from 'react';
import { servicesApi, showsApi } from '../lib/api';
import { supabase } from '../lib/supabase';
import { Service, Show } from '../types';

export function useServices() {
  const [services, setServices] = useState<Service[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const isFirstLoad = useRef(true);

  const refresh = useCallback(async () => {
    // Only show the full-page loading state on initial mount, not on manual refreshes
    if (isFirstLoad.current) setLoading(true);
    try {
      const { data } = await servicesApi.getAll();
      setServices(Array.isArray(data) ? data : []);
      setError(null);
    } catch (err: unknown) {
      const e = err as { response?: { data?: { error?: string } } };
      setError(e.response?.data?.error || 'Failed to load services');
      setServices([]);
    } finally {
      setLoading(false);
      isFirstLoad.current = false;
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  return { services, loading, error, refresh, setServices };
}

export function useShows() {
  const [shows, setShows] = useState<Show[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const isFirstLoad = useRef(true);

  const refresh = useCallback(async () => {
    // Only show the full-page loading state on initial mount, not on manual refreshes
    if (isFirstLoad.current) setLoading(true);
    try {
      const { data } = await showsApi.getAll();
      setShows(Array.isArray(data) ? data : []);
      setError(null);
    } catch (err: unknown) {
      const e = err as { response?: { data?: { error?: string } } };
      setError(e.response?.data?.error || 'Failed to load shows');
      setShows([]);
    } finally {
      setLoading(false);
      isFirstLoad.current = false;
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  return { shows, loading, error, refresh, setShows };
}

// Pro status from public.users.plan. Each user can read their own row (RLS),
// but only the server (Stripe webhook, service role) can write `plan` since the
// 2026-11-30 lockdown, so this is trustworthy. user_metadata is NOT: users can
// edit it themselves with supabase.auth.updateUser().
export function useServerPlan(userId: string | undefined) {
  const [plan, setPlan] = useState<'free' | 'pro'>('free');

  const refresh = useCallback(async (): Promise<'free' | 'pro'> => {
    if (!userId) return 'free';
    const { data } = await supabase.from('users').select('plan').eq('id', userId).maybeSingle();
    const next = data?.plan === 'pro' ? 'pro' : 'free';
    setPlan(next);
    return next;
  }, [userId]);

  useEffect(() => { refresh(); }, [refresh]);

  return { plan, refresh };
}
