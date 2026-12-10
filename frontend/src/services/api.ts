import { Contest, ContestFilterParams, ContestListResponse, PlatformStatus, AnalyticsData } from '../types/contest';
import { getStoredMaxVisits, saveStoredMaxVisits, BASELINE_DEFAULT_VISITS } from '../utils/analyticsStorage';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api/v1';

export interface AdminRefreshResponse {
  success: boolean;
  message?: string;
  results?: Record<string, any>;
  contests?: Contest[];
  total?: number;
  next_contest?: Contest | null;
  platform_statuses?: PlatformStatus[];
}

export async function fetchContests(params: ContestFilterParams = {}): Promise<ContestListResponse> {
  const query = new URLSearchParams();

  if (params.platform && params.platform !== 'all') {
    query.set('platform', params.platform);
  }
  if (params.status && params.status !== 'all') {
    query.set('status', params.status);
  }
  if (params.from) {
    query.set('from', params.from);
  }
  if (params.to) {
    query.set('to', params.to);
  }
  if (params.limit !== undefined) {
    query.set('limit', String(params.limit));
  }
  if (params.offset !== undefined) {
    query.set('offset', String(params.offset));
  }
  if (params.sort) {
    query.set('sort', params.sort);
  }
  // Cache-busting parameter to prevent stale edge/browser response
  query.set('_t', String(Date.now()));

  const url = `${API_BASE}/contests?${query.toString()}`;
  const response = await fetch(url, {
    cache: 'no-cache',
    headers: {
      'Accept': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to fetch contests (${response.status}): ${errorText}`);
  }

  return response.json();
}

export async function fetchNextContest(): Promise<Contest | null> {
  const response = await fetch(`${API_BASE}/contests/next?_t=${Date.now()}`, {
    cache: 'no-cache',
    headers: {
      'Accept': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch next contest (${response.status})`);
  }

  const data = await response.json();
  return data;
}

export async function fetchContestById(id: string): Promise<Contest> {
  const response = await fetch(`${API_BASE}/contests/${encodeURIComponent(id)}?_t=${Date.now()}`, {
    cache: 'no-cache',
    headers: {
      'Accept': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch contest ${id} (${response.status})`);
  }

  return response.json();
}

export async function fetchPlatformStatuses(): Promise<PlatformStatus[]> {
  const response = await fetch(`${API_BASE}/sources/status?_t=${Date.now()}`, {
    cache: 'no-cache',
    headers: {
      'Accept': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch platform status (${response.status})`);
  }

  return response.json();
}

export async function triggerAdminRefresh(
  platform?: string,
  adminKey: string = 'dev-admin-secret-key-change-in-prod',
  maxRetries: number = 3
): Promise<AdminRefreshResponse> {
  const params = new URLSearchParams();
  if (platform) {
    params.set('platform', platform);
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    params.set('_t', String(Date.now()));
    const query = `?${params.toString()}`;

    const response = await fetch(`${API_BASE}/admin/refresh${query}`, {
      method: 'POST',
      cache: 'no-cache',
      headers: {
        'Accept': 'application/json',
        'X-Admin-Key': adminKey,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      },
    });

    if (response.status === 409 && attempt < maxRetries) {
      // Sync is already in progress, wait 1.5s for it to finish and retry
      await new Promise((resolve) => setTimeout(resolve, 1500));
      continue;
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Refresh failed (${response.status}): ${errorText}`);
    }

    return response.json();
  }

  throw new Error('Refresh timed out while waiting for existing sync operation.');
}

export { getStoredMaxVisits, saveStoredMaxVisits, BASELINE_DEFAULT_VISITS } from '../utils/analyticsStorage';

export async function recordStudentVisit(visitorId?: string): Promise<AnalyticsData> {
  const lastKnown = getStoredMaxVisits();

  try {
    const response = await fetch(`${API_BASE}/analytics/visit`, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        visitor_id: visitorId,
        client_last_visits: lastKnown,
      }),
    });

    if (!response.ok) {
      throw new Error(`Analytics ping failed: ${response.status}`);
    }

    const data: AnalyticsData = await response.json();
    if (data.is_persistent) {
      // Server is backed by a persistent global store; use its exact count across all devices
      saveStoredMaxVisits(data.total_visits, true);
    } else {
      // Ephemeral serverless fallback: keep strictly monotonic locally
      data.total_visits = Math.max(data.total_visits || 0, lastKnown);
      saveStoredMaxVisits(data.total_visits);
    }
    return data;
  } catch (err) {
    console.warn('Analytics ping warning, preserving monotonic visit count:', err);
    const safeTotal = Math.max(lastKnown, BASELINE_DEFAULT_VISITS);
    saveStoredMaxVisits(safeTotal);
    return {
      total_visits: safeTotal,
      active_this_month: 3,
      active_past_30_days: 3,
      active_past_7_days: 3,
      today_visits: 6,
      today_unique_students: 3,
      current_month_name: new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(new Date()),
      monthly_history: [],
      visitor_id: visitorId || 'anonymous',
    };
  }
}

export async function fetchAnalyticsStats(): Promise<AnalyticsData> {
  const lastKnown = getStoredMaxVisits();

  try {
    const response = await fetch(`${API_BASE}/analytics/stats`, {
      headers: {
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch analytics (${response.status})`);
    }

    const data: AnalyticsData = await response.json();
    if (data.is_persistent) {
      saveStoredMaxVisits(data.total_visits, true);
    } else {
      data.total_visits = Math.max(data.total_visits || 0, lastKnown);
      saveStoredMaxVisits(data.total_visits);
    }
    return data;
  } catch (err) {
    return {
      total_visits: lastKnown,
      active_this_month: 3,
      active_past_30_days: 3,
      active_past_7_days: 3,
      today_visits: 6,
      today_unique_students: 3,
      current_month_name: new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(new Date()),
      monthly_history: [],
      visitor_id: 'anonymous',
    };
  }
}
