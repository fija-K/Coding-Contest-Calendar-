import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Header } from './components/Header';
import { FreshnessBanner } from './components/FreshnessBanner';
import { HeroNextContest } from './components/HeroNextContest';
import { FilterBar } from './components/FilterBar';
import { ContestCard } from './components/ContestCard';
import { ContestCalendar } from './components/ContestCalendar';
import { EmptyState } from './components/EmptyState';
import { useTheme } from './hooks/useTheme';
import { useTimezone } from './hooks/useTimezone';
import { useCompletedContests } from './hooks/useCompletedContests';
import { useAnalytics } from './hooks/useAnalytics';
import { fetchContests, fetchNextContest, fetchPlatformStatuses, triggerAdminRefresh } from './services/api';
import { Contest, PlatformId, StatusFilter, PlatformStatus } from './types/contest';
import {
  getContestLiveStatus,
  LiveStatus,
  isRecentlyFinished,
  isExpiredOlderThan7Days,
  getAutoRemoveRemainingDays,
} from './utils/date';
import { isCelebrationSoundMuted, setCelebrationSoundMuted } from './utils/sound';
import {
  triggerClapShower,
  hasCelebratedContest,
  markContestCelebrated,
  clearCelebratedContests,
} from './utils/celebration';
import { NotificationToast } from './components/NotificationToast';
import { NotificationModal } from './components/NotificationModal';
import { useContestNotifications } from './hooks/useContestNotifications';
import { useContestQuestions } from './hooks/useContestQuestions';

export const App: React.FC = () => {
  const { theme, toggleTheme } = useTheme();
  const { timezone, setTimezone, commonTimezones } = useTimezone();
  const { isCompleted, toggleComplete, clearAllCompleted } = useCompletedContests();
  const { getQuestionsSolved, setQuestionsSolved, totalQuestionsSolved, clearAllQuestions } = useContestQuestions();
  const { analytics } = useAnalytics();

  const [contests, setContests] = useState<Contest[]>([]);
  const [nextContest, setNextContest] = useState<Contest | null>(null);
  const [platformStatuses, setPlatformStatuses] = useState<PlatformStatus[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedPlatform, setSelectedPlatform] = useState<PlatformId | 'all'>('all');
  const [selectedStatus, setSelectedStatus] = useState<StatusFilter>('upcoming');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [activeView, setActiveView] = useState<'list' | 'calendar'>('list');

  // Notification modal visibility state
  const [isNotifModalOpen, setIsNotifModalOpen] = useState<boolean>(false);

  // Celebration sound mute preference state
  const [isSoundMuted, setIsSoundMuted] = useState<boolean>(() => isCelebrationSoundMuted());

  const handleToggleSound = useCallback(() => {
    setIsSoundMuted((prev) => {
      const next = !prev;
      setCelebrationSoundMuted(next);
      return next;
    });
  }, []);

  // Completion toggle handler with single-celebration guarantee
  const handleToggleComplete = useCallback(
    (contestId: string) => {
      const alreadyCompleted = isCompleted(contestId);
      toggleComplete(contestId);

      // Celebrate only when transitioning from uncompleted to completed
      // and only if this contest hasn't celebrated already
      if (!alreadyCompleted) {
        if (!hasCelebratedContest(contestId)) {
          markContestCelebrated(contestId);
          const contest = contests.find((c) => c.id === contestId);
          triggerClapShower({
            contestId,
            contestName: contest?.name,
            message: 'Contest completed! 👏',
          });
        }
      }
    },
    [isCompleted, toggleComplete, contests]
  );

  const handleResetCompletions = useCallback(() => {
    clearAllCompleted();
    clearCelebratedContests();
    clearAllQuestions();
  }, [clearAllCompleted, clearAllQuestions]);

  // Real-time ticking clock for dynamic live/upcoming/expired transitions
  const [currentTime, setCurrentTime] = useState<Date>(() => new Date());

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);

    const handleVisibility = () => {
      if (!document.hidden) {
        setCurrentTime(new Date());
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleVisibility);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleVisibility);
    };
  }, []);

  // 5-minute pre-contest push notification & reminder system
  const {
    permission: notifPermission,
    enabled: notifEnabled,
    soundEnabled: notifSoundEnabled,
    activeToast,
    toggleNotifications: handleToggleNotifications,
    toggleSound: handleToggleNotifSound,
    toggleContestReminder: handleToggleContestReminder,
    isContestReminderActive,
    sendTestNotification: handleSendTestNotification,
    dismissToast: handleDismissToast,
  } = useContestNotifications({
    contests,
    currentTime,
    isCompleted,
  });

  const lastFetchTimeRef = useRef<number>(0);

  // Load contest and status data
  const loadData = useCallback(async () => {
    try {
      setError(null);
      const [contestsRes, nextRes, statusesRes] = await Promise.all([
        fetchContests({ limit: 150, status: 'all', sort: 'start_time_asc' }),
        fetchNextContest().catch(() => null),
        fetchPlatformStatuses().catch(() => []),
      ]);

      setContests(contestsRes.items || []);
      setNextContest(nextRes);
      setPlatformStatuses(statusesRes || []);
      lastFetchTimeRef.current = Date.now();
    } catch (err: any) {
      console.error('Error fetching calendar data:', err);
      setError(err?.message || 'Failed to load contest schedule from backend.');
    } finally {
      setIsLoading(false);
      (window as any).__DATA_LOADED__ = true;
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Automated background sync: check freshness periodically and on tab focus
  useEffect(() => {
    const checkFreshnessAndRefresh = () => {
      // If data is older than 20 minutes, silently refresh
      const ageMs = Date.now() - lastFetchTimeRef.current;
      if (lastFetchTimeRef.current > 0 && ageMs > 20 * 60 * 1000) {
        loadData();
      }
    };

    // Check every 5 minutes in background
    const bgInterval = setInterval(checkFreshnessAndRefresh, 5 * 60 * 1000);

    const handleFocusOrVisible = () => {
      if (!document.hidden) {
        checkFreshnessAndRefresh();
      }
    };

    document.addEventListener('visibilitychange', handleFocusOrVisible);
    window.addEventListener('focus', handleFocusOrVisible);

    return () => {
      clearInterval(bgInterval);
      document.removeEventListener('visibilitychange', handleFocusOrVisible);
      window.removeEventListener('focus', handleFocusOrVisible);
    };
  }, [loadData]);

  // Handle manual refresh
  const handleManualRefresh = async () => {
    try {
      setIsRefreshing(true);
      const refreshResult = await triggerAdminRefresh();
      if (refreshResult && Array.isArray(refreshResult.contests) && refreshResult.contests.length > 0) {
        setContests(refreshResult.contests);
        if (refreshResult.next_contest !== undefined) {
          setNextContest(refreshResult.next_contest);
        }
        if (Array.isArray(refreshResult.platform_statuses) && refreshResult.platform_statuses.length > 0) {
          setPlatformStatuses(refreshResult.platform_statuses);
        }
        setError(null);
      } else {
        await loadData();
      }
    } catch (err: any) {
      console.error('Manual refresh failed:', err);
      await loadData();
    } finally {
      setIsRefreshing(false);
    }
  };

  // Unique contest completion statistics
  const completionStats = useMemo(() => {
    const uniqueContestMap = new Map<string, Contest>();
    contests.forEach((c) => {
      if (!uniqueContestMap.has(c.id)) {
        uniqueContestMap.set(c.id, c);
      }
    });

    const uniqueList = Array.from(uniqueContestMap.values());
    const total = uniqueList.length;
    const completed = uniqueList.filter((c) => isCompleted(c.id)).length;
    return { completed, total };
  }, [contests, isCompleted]);

  // Contests currently LIVE (ongoing) and not user-completed
  const liveContests = useMemo(() => {
    return contests
      .filter((c) => {
        const liveStatus = getContestLiveStatus(c.start_time, c.end_time, currentTime, c.duration_seconds);
        return liveStatus === 'live' && !isCompleted(c.id);
      })
      .sort((a, b) => {
        const endA = a.end_time ? new Date(a.end_time).getTime() : new Date(a.start_time).getTime() + a.duration_seconds * 1000;
        const endB = b.end_time ? new Date(b.end_time).getTime() : new Date(b.start_time).getTime() + b.duration_seconds * 1000;
        return endA - endB;
      });
  }, [contests, isCompleted, currentTime]);

  // Immediate next upcoming future contest (start_time > now, not user-completed)
  // Expired contests are strictly rejected here.
  const upNextContest = useMemo(() => {
    const upcomingCandidates = contests
      .filter((c) => {
        const liveStatus = getContestLiveStatus(c.start_time, c.end_time, currentTime, c.duration_seconds);
        return liveStatus === 'upcoming' && !isCompleted(c.id);
      })
      .sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime());

    if (upcomingCandidates.length > 0) {
      return upcomingCandidates[0];
    }

    // Fallback to backend nextContest only if verified upcoming
    if (nextContest && !isCompleted(nextContest.id)) {
      const liveStatus = getContestLiveStatus(
        nextContest.start_time,
        nextContest.end_time,
        currentTime,
        nextContest.duration_seconds
      );
      if (liveStatus === 'upcoming') {
        return nextContest;
      }
    }

    return null;
  }, [contests, nextContest, isCompleted, currentTime]);

  // Contests finished within the past 7 days that are not marked completed by user
  const recentCount = useMemo(() => {
    return contests.filter((c) => {
      return (
        isRecentlyFinished(c.start_time, c.end_time, currentTime, c.duration_seconds) &&
        !isCompleted(c.id)
      );
    }).length;
  }, [contests, isCompleted, currentTime]);

  // Platform contest counts for filters based on selected status and completions
  const counts = useMemo(() => {
    let all = 0;
    let leetcode = 0;
    let codechef = 0;
    let codeforces = 0;

    contests.forEach((c) => {
      const userDone = isCompleted(c.id);
      const isRecent = isRecentlyFinished(c.start_time, c.end_time, currentTime, c.duration_seconds);
      const isOldExpired = isExpiredOlderThan7Days(c.start_time, c.end_time, currentTime, c.duration_seconds);
      let statusMatches = false;

      if (selectedStatus === 'all') {
        // In 'all', auto-remove uncompleted contests ended more than 7 days ago
        statusMatches = userDone || !isOldExpired;
      } else if (selectedStatus === 'completed') {
        statusMatches = userDone;
      } else if (selectedStatus === 'recent') {
        // In 'recent', show uncompleted contests finished in past 7 days
        statusMatches = isRecent && !userDone;
      } else if (selectedStatus === 'upcoming') {
        // In 'upcoming', active view: live, upcoming, and recent finished (auto-removes if >7 days old)
        statusMatches = !userDone && !isOldExpired;
      }

      if (statusMatches) {
        all++;
        if (c.platform === 'leetcode') leetcode++;
        if (c.platform === 'codechef') codechef++;
        if (c.platform === 'codeforces') codeforces++;
      }
    });

    return { all, leetcode, codechef, codeforces };
  }, [contests, selectedStatus, isCompleted, currentTime]);

  // Filtered and sorted contests:
  // - Upcoming view: live + future upcoming + recently finished (past 7 days). Completed move to Completed tab!
  // - Recent view: only recently finished contests from past 7 days (awaiting user completion).
  // - Completed view: only contests marked completed by the user.
  // - Auto-removal rule: after 7 days, uncompleted ended contests are automatically removed!
  const filteredContests = useMemo(() => {
    const matched = contests.filter((c) => {
      if (selectedPlatform !== 'all' && c.platform !== selectedPlatform) {
        return false;
      }

      const userDone = isCompleted(c.id);
      const isRecent = isRecentlyFinished(c.start_time, c.end_time, currentTime, c.duration_seconds);
      const isOldExpired = isExpiredOlderThan7Days(c.start_time, c.end_time, currentTime, c.duration_seconds);

      if (selectedStatus === 'upcoming') {
        // If marked completed, moved to Completed tab!
        if (userDone) {
          return false;
        }
        // If ended more than 7 days ago and user hasn't marked completed, automatically remove!
        if (isOldExpired) {
          return false;
        }
        return true;
      } else if (selectedStatus === 'recent') {
        // Only uncompleted contests finished within past 7 days
        return isRecent && !userDone;
      } else if (selectedStatus === 'completed') {
        // Only contests marked completed by user
        return userDone;
      }

      // 'all' view shows active, recent, and completed (purges uncompleted > 7 days old)
      return userDone || !isOldExpired;
    }).filter((c) => {
      if (!searchQuery.trim()) return true;
      const query = searchQuery.toLowerCase();
      const matchesName = c.name.toLowerCase().includes(query);
      const matchesPlatform = c.platform.toLowerCase().includes(query);
      return matchesName || matchesPlatform;
    });

    // Priority ordering:
    // 1. LIVE contests (ending soonest first)
    // 2. UPCOMING future contests (starting soonest first)
    // 3. RECENTLY FINISHED contests (ended most recently first)
    // 4. COMPLETED contests (ended most recently first)
    return matched.sort((a, b) => {
      const aDone = isCompleted(a.id);
      const bDone = isCompleted(b.id);
      const aLiveStatus = getContestLiveStatus(a.start_time, a.end_time, currentTime, a.duration_seconds);
      const bLiveStatus = getContestLiveStatus(b.start_time, b.end_time, currentTime, b.duration_seconds);

      // Completed contests come last in 'all' view
      if (aDone !== bDone) {
        return aDone ? 1 : -1;
      }

      const rank = (status: LiveStatus) => {
        if (status === 'live') return 1;
        if (status === 'upcoming') return 2;
        return 3;
      };

      const rankA = rank(aLiveStatus);
      const rankB = rank(bLiveStatus);

      if (rankA !== rankB) {
        return rankA - rankB;
      }

      const getEnd = (c: Contest) =>
        c.end_time ? new Date(c.end_time).getTime() : new Date(c.start_time).getTime() + c.duration_seconds * 1000;

      if (aLiveStatus === 'live') {
        return getEnd(a) - getEnd(b);
      } else if (aLiveStatus === 'upcoming') {
        return new Date(a.start_time).getTime() - new Date(b.start_time).getTime();
      } else {
        return getEnd(b) - getEnd(a);
      }
    });
  }, [contests, selectedPlatform, selectedStatus, searchQuery, isCompleted, currentTime]);

  const completionPercent = completionStats.total > 0
    ? Math.round((completionStats.completed / completionStats.total) * 100)
    : 0;

  // Total user-completed contests for Completed filter tab count
  const completedFilterCount = useMemo(() => {
    return contests.filter((c) => isCompleted(c.id)).length;
  }, [contests, isCompleted]);

  return (
    <div className="app-root">
      {/* 5-minute pre-contest alert toast */}
      <NotificationToast toast={activeToast} onDismiss={handleDismissToast} />

      {/* 5-minute pre-contest notification settings modal */}
      <NotificationModal
        isOpen={isNotifModalOpen}
        onClose={() => setIsNotifModalOpen(false)}
        enabled={notifEnabled}
        permission={notifPermission}
        soundEnabled={notifSoundEnabled}
        onToggleEnabled={handleToggleNotifications}
        onToggleSound={handleToggleNotifSound}
        onSendTest={handleSendTestNotification}
      />

      <Header
        theme={theme}
        onToggleTheme={toggleTheme}
        timezone={timezone}
        onTimezoneChange={setTimezone}
        timezones={commonTimezones}
        totalVisits={analytics?.total_visits}
        isSoundMuted={isSoundMuted}
        onToggleSound={handleToggleSound}
        onOpenNotifications={() => setIsNotifModalOpen(true)}
        notificationsEnabled={notifEnabled}
      />

      <main className="container main-content-wrap">
        {/* Page Introduction & Schedule Summary */}
        <section className="editorial-intro">
          <div className="intro-main">
            <h1 className="page-title">Contest Schedule</h1>
            <p className="page-subtitle">
              Unified competitive programming calendar tracking <span className="highlight mono">{contests.length}</span> contests across LeetCode, CodeChef, and Codeforces.
            </p>
          </div>
          {/* Compact Synchronization Status Line */}
          <FreshnessBanner
            statuses={platformStatuses}
            isRefreshing={isRefreshing}
            onRefresh={handleManualRefresh}
            timezone={timezone}
          />
        </section>

        {/* Hero: Live Contest (shows BEFORE UP NEXT) and Next Upcoming Contest */}
        {selectedStatus !== 'completed' && selectedStatus !== 'recent' && (
          <HeroNextContest
            liveContest={liveContests[0] || null}
            upNextContest={upNextContest}
            timezone={timezone}
            isReminderActive={isContestReminderActive}
          />
        )}

        {/* Filter Toolbar */}
        <FilterBar
          selectedPlatform={selectedPlatform}
          onSelectPlatform={setSelectedPlatform}
          selectedStatus={selectedStatus}
          onSelectStatus={setSelectedStatus}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          activeView={activeView}
          onViewChange={setActiveView}
          counts={counts}
          recentCount={recentCount}
          completedCount={completedFilterCount}
        />

        {/* Compact Completion Progress Element */}
        <div className="completion-progress-line" role="status" aria-label="Contest completion progress">
          <div className="progress-info-group">
            <CheckCircle2 size={13} className="progress-status-icon" aria-hidden="true" />
            <span className="progress-counter-text" data-testid="completion-counter">
              Completed: <span className="mono">{completionStats.completed}</span> of <span className="mono">{completionStats.total}</span> contests
            </span>
            <div className="progress-track" aria-hidden="true">
              <div
                className="progress-fill"
                style={{ width: `${completionPercent}%` }}
              />
            </div>
            <span className="progress-percentage mono">{completionPercent}%</span>
            <span
              className="progress-questions-pill mono"
              title="Total questions / problems finished across all contests"
              data-testid="total-questions-solved"
            >
              🎯 <strong>{totalQuestionsSolved}</strong> {totalQuestionsSolved === 1 ? 'question' : 'questions'} solved
            </span>
          </div>

          {completionStats.completed > 0 && (
            <button
              type="button"
              className="progress-reset-btn"
              onClick={handleResetCompletions}
              title="Reset all completed marks"
              data-testid="completion-clear-btn"
            >
              Reset completions
            </button>
          )}
        </div>

        {/* Content View: List or Calendar */}
        {isLoading ? (
          <div className="contest-table-feed">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="feed-skeleton-row" />
            ))}
          </div>
        ) : error && contests.length === 0 ? (
          <EmptyState type="error" message={error} onRetry={loadData} />
        ) : filteredContests.length === 0 ? (
          <EmptyState
            type={searchQuery.trim() ? 'no-results' : 'no-contests'}
            message={
              searchQuery.trim()
                ? `No contests matching "${searchQuery}".`
                : selectedStatus === 'recent'
                ? 'No recently finished contests in the past 7 days. Finished contests auto-remove after 7 days if uncompleted.'
                : selectedStatus === 'completed'
                ? 'No completed contests yet. Mark contests as completed to track your achievements.'
                : `No active contests found for ${selectedPlatform === 'all' ? 'any platform' : selectedPlatform}.`
            }
          />
        ) : activeView === 'calendar' ? (
          <ContestCalendar
            contests={filteredContests}
            timezone={timezone}
            isCompleted={isCompleted}
            onToggleComplete={handleToggleComplete}
            getQuestionsSolved={getQuestionsSolved}
          />
        ) : (
          <div className="contest-table-feed" role="feed" aria-label="Contest schedule list">
            {filteredContests.map((c, index) => {
              const isRecent =
                isRecentlyFinished(c.start_time, c.end_time, currentTime, c.duration_seconds) &&
                !isCompleted(c.id);
              const autoRemoveDays = isRecent
                ? getAutoRemoveRemainingDays(c.start_time, c.end_time, currentTime, c.duration_seconds)
                : null;

              const prevContest = index > 0 ? filteredContests[index - 1] : null;
              const isPrevNonRecent =
                prevContest &&
                (!isRecentlyFinished(prevContest.start_time, prevContest.end_time, currentTime, prevContest.duration_seconds) ||
                  isCompleted(prevContest.id));
              const showRecentHeader = isRecent && (index === 0 || isPrevNonRecent) && selectedStatus !== 'recent';

              return (
                <React.Fragment key={c.id}>
                  {showRecentHeader && (
                    <div
                      className="feed-recent-section-header"
                      role="separator"
                      aria-label="Recently Finished Contests"
                      data-testid="recently-finished-section"
                    >
                      <div className="recent-section-title-wrap">
                        <span className="recent-section-icon" aria-hidden="true">🏁</span>
                        <span className="recent-section-title">Recently Finished Contests</span>
                        <span className="recent-section-badge mono">Past 7 Days</span>
                      </div>
                      <span className="recent-section-sub">
                        Auto-removes in 7 days if uncompleted &bull; Mark completed to move to Completed tab
                      </span>
                    </div>
                  )}
                  <ContestCard
                    contest={c}
                    timezone={timezone}
                    isCompleted={isCompleted(c.id)}
                    onToggleComplete={handleToggleComplete}
                    autoRemoveDays={autoRemoveDays}
                    isReminderActive={isContestReminderActive(c.id)}
                    onToggleReminder={handleToggleContestReminder}
                    questionsSolved={getQuestionsSolved(c.id)}
                    onUpdateQuestions={setQuestionsSolved}
                  />
                </React.Fragment>
              );
            })}
          </div>
        )}
      </main>

      <footer className="app-footer">
        <div className="container footer-content">
          <p>
            ContestCal &bull; Developer Competitive Programming Calendar &bull; Automated Real-time Schedule Ingestion
          </p>
          <p className="footer-credit">
            Built by <span className="footer-author">Fija Khan</span> &bull;{' '}
            <a
              href="mailto:00fijakhan123@gmail.com"
              className="footer-email-link mono"
            >
              00fijakhan123@gmail.com
            </a>
          </p>
        </div>
      </footer>
    </div>
  );
};

export default App;
