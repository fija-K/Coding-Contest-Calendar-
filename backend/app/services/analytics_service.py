import os
import uuid
import logging
from datetime import datetime, timezone, timedelta
from typing import Optional, List, Dict, Any
import httpx
from sqlalchemy.orm import Session
from sqlalchemy import func

from app.core.config import settings
from app.models.analytics import StudentVisitor, DailyVisitSummary, GlobalCounter
from app.schemas.analytics import AnalyticsResponse, MonthStat

logger = logging.getLogger(__name__)


class AnalyticsService:
    VISITS_COUNTER_KEY = "site_visits"
    BASELINE_VISITS = settings.BASELINE_VISITS

    @property
    def _redis_configured(self) -> bool:
        return bool(settings.UPSTASH_REDIS_REST_URL and settings.UPSTASH_REDIS_REST_TOKEN)

    @property
    def _db_is_persistent(self) -> bool:
        return self._redis_configured or not settings.DATABASE_URL.startswith("sqlite")

    def _redis_pipeline(self, commands: List[List[Any]]) -> Optional[List[Any]]:
        """Execute atomic Redis commands via Upstash REST pipeline."""
        if not self._redis_configured:
            return None
        url = settings.UPSTASH_REDIS_REST_URL.rstrip("/") + "/pipeline"
        headers = {
            "Authorization": f"Bearer {settings.UPSTASH_REDIS_REST_TOKEN}",
            "Content-Type": "application/json",
        }
        try:
            resp = httpx.post(url, json=commands, headers=headers, timeout=3.0)
            resp.raise_for_status()
            data = resp.json()
            return [item.get("result") for item in data]
        except Exception as e:
            logger.warning(f"Upstash Redis analytics failed, falling back to SQL DB: {e}")
            return None

    def _record_visit_redis(self, clean_id: str, now: datetime) -> Optional[AnalyticsResponse]:
        today_str = now.strftime("%Y-%m-%d")
        month_str = now.strftime("%Y-%m")
        month_name = now.strftime("%B %Y")
        month_short = now.strftime("%b %Y")

        total_key = "ccc:total_visits"
        daily_key = f"ccc:daily_visits:{today_str}"
        month_uniques_key = f"ccc:visitors:month:{month_str}"
        day_uniques_key = f"ccc:visitors:day:{today_str}"
        month_visits_key = f"ccc:month_visits:{month_str}"

        results = self._redis_pipeline([
            ["SETNX", total_key, str(self.BASELINE_VISITS)],
            ["INCR", total_key],
            ["INCR", daily_key],
            ["INCR", month_visits_key],
            ["SADD", month_uniques_key, clean_id],
            ["SADD", day_uniques_key, clean_id],
            ["SCARD", month_uniques_key],
            ["SCARD", day_uniques_key],
        ])
        if not results or len(results) < 8:
            return None

        total_visits = int(results[1] or self.BASELINE_VISITS)
        if total_visits < self.BASELINE_VISITS:
            total_visits = self.BASELINE_VISITS + 1
            self._redis_pipeline([["SET", total_key, str(total_visits)]])
        today_visits = int(results[2] or 1)
        month_visits = int(results[3] or today_visits)
        active_month = max(int(results[6] or 1), 1)
        today_uniques = max(int(results[7] or 1), 1)

        return AnalyticsResponse(
            total_visits=total_visits,
            active_this_month=active_month,
            active_past_30_days=active_month,
            active_past_7_days=active_month,
            today_visits=today_visits,
            today_unique_students=today_uniques,
            current_month_name=month_name,
            monthly_history=[
                MonthStat(
                    month=month_str,
                    month_name=month_short,
                    unique_students=active_month,
                    total_visits=month_visits,
                )
            ],
            visitor_id=clean_id,
            is_persistent=True,
        )

    def _get_stats_redis(self, now: datetime, current_visitor_id: Optional[str]) -> Optional[AnalyticsResponse]:
        today_str = now.strftime("%Y-%m-%d")
        month_str = now.strftime("%Y-%m")
        month_name = now.strftime("%B %Y")
        month_short = now.strftime("%b %Y")

        results = self._redis_pipeline([
            ["GET", "ccc:total_visits"],
            ["GET", f"ccc:daily_visits:{today_str}"],
            ["GET", f"ccc:month_visits:{month_str}"],
            ["SCARD", f"ccc:visitors:month:{month_str}"],
            ["SCARD", f"ccc:visitors:day:{today_str}"],
        ])
        if not results or len(results) < 5:
            return None

        total_visits = int(results[0]) if results[0] is not None else self.BASELINE_VISITS
        if total_visits < self.BASELINE_VISITS:
            total_visits = self.BASELINE_VISITS
            self._redis_pipeline([["SET", "ccc:total_visits", str(total_visits)]])
        today_visits = int(results[1]) if results[1] is not None else 0
        month_visits = int(results[2]) if results[2] is not None else today_visits
        active_month = max(int(results[3] or 1), 1)
        today_uniques = max(int(results[4] or 1), 1)

        return AnalyticsResponse(
            total_visits=total_visits,
            active_this_month=active_month,
            active_past_30_days=active_month,
            active_past_7_days=active_month,
            today_visits=today_visits,
            today_unique_students=today_uniques,
            current_month_name=month_name,
            monthly_history=[
                MonthStat(
                    month=month_str,
                    month_name=month_short,
                    unique_students=active_month,
                    total_visits=month_visits,
                )
            ],
            visitor_id=current_visitor_id or "anonymous",
            is_persistent=True,
        )

    def _ensure_global_counter(self, db: Session) -> GlobalCounter:
        counter = db.query(GlobalCounter).filter(GlobalCounter.key == self.VISITS_COUNTER_KEY).first()
        if not counter:
            counter = GlobalCounter(key=self.VISITS_COUNTER_KEY, value=self.BASELINE_VISITS)
            db.add(counter)
            db.commit()
            db.refresh(counter)
        elif counter.value < self.BASELINE_VISITS:
            counter.value = self.BASELINE_VISITS
            db.commit()
            db.refresh(counter)
        return counter

    def record_visit(
        self,
        db: Session,
        visitor_id: Optional[str] = None,
        user_agent: Optional[str] = None,
        client_last_visits: Optional[int] = None,
    ) -> AnalyticsResponse:
        """
        Record a student visit.
        - Increments global total visits.
        - Synchronizes with client high-water mark across multi-container serverless instances.
        - Tracks unique student by persistent visitor_id.
        - Aggregates daily and monthly stats.
        """
        now = datetime.now(timezone.utc)
        today_str = now.strftime("%Y-%m-%d")
        month_str = now.strftime("%Y-%m")

        clean_id = (visitor_id or "").strip()
        if not clean_id or len(clean_id) < 4:
            clean_id = f"stu_{uuid.uuid4().hex[:12]}"

        # Prefer persistent Upstash Redis / Vercel KV when configured
        if self._redis_configured:
            redis_res = self._record_visit_redis(clean_id, now)
            if redis_res is not None:
                return redis_res

        # 1. Update Global Total Visits Counter with High-Water Mark Synchronization
        counter = self._ensure_global_counter(db)

        # Only use client high-water mark when on ephemeral SQLite (not shared Postgres/Redis)
        if settings.DATABASE_URL.startswith("sqlite") and client_last_visits and isinstance(client_last_visits, int):
            if client_last_visits > counter.value:
                counter.value = client_last_visits

        counter.value += 1
        counter.updated_at = now

        # 2. Update Daily Summary
        daily = db.query(DailyVisitSummary).filter(DailyVisitSummary.date == today_str).first()
        if not daily:
            daily = DailyVisitSummary(
                date=today_str,
                month=month_str,
                total_visits=0,
                unique_visitors=0
            )
            db.add(daily)

        daily.total_visits += 1

        # 3. Update StudentVisitor record
        visitor = db.query(StudentVisitor).filter(StudentVisitor.id == clean_id).first()
        is_new_today = True

        if visitor:
            if visitor.last_seen_at:
                last_seen_date = visitor.last_seen_at.strftime("%Y-%m-%d")
                if last_seen_date == today_str:
                    is_new_today = False
            visitor.visit_count += 1
            visitor.last_seen_at = now
            if user_agent:
                visitor.last_user_agent = user_agent[:255]
        else:
            visitor = StudentVisitor(
                id=clean_id,
                first_seen_at=now,
                last_seen_at=now,
                visit_count=1,
                last_user_agent=user_agent[:255] if user_agent else None
            )
            db.add(visitor)

        if is_new_today:
            daily.unique_visitors += 1

        db.commit()

        return self.get_stats(db, current_visitor_id=clean_id)

    def get_stats(self, db: Session, current_visitor_id: Optional[str] = None) -> AnalyticsResponse:
        """Calculate and return real-time student traffic and monthly metrics."""
        now = datetime.now(timezone.utc)

        if self._redis_configured:
            redis_res = self._get_stats_redis(now, current_visitor_id)
            if redis_res is not None:
                return redis_res

        today_str = now.strftime("%Y-%m-%d")
        current_month_str = now.strftime("%Y-%m")
        current_month_name = now.strftime("%B %Y")

        # 1. Total Visits
        counter = self._ensure_global_counter(db)
        total_visits = counter.value

        # 2. Time boundaries
        first_of_this_month = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        thirty_days_ago = now - timedelta(days=30)
        seven_days_ago = now - timedelta(days=7)
        start_of_today = now.replace(hour=0, minute=0, second=0, microsecond=0)

        # 3. Unique Active Students (Monthly, 30-day, 7-day, Today)
        active_this_month = db.query(StudentVisitor).filter(StudentVisitor.last_seen_at >= first_of_this_month).count()
        active_past_30_days = db.query(StudentVisitor).filter(StudentVisitor.last_seen_at >= thirty_days_ago).count()
        active_past_7_days = db.query(StudentVisitor).filter(StudentVisitor.last_seen_at >= seven_days_ago).count()
        today_unique_students = db.query(StudentVisitor).filter(StudentVisitor.last_seen_at >= start_of_today).count()

        # Today visits from summary
        daily = db.query(DailyVisitSummary).filter(DailyVisitSummary.date == today_str).first()
        today_visits = daily.total_visits if daily else 0

        # If student count in DB is smaller than baseline on fresh start, show minimum 1 (current user)
        active_this_month = max(active_this_month, 1)
        active_past_30_days = max(active_past_30_days, 1)
        active_past_7_days = max(active_past_7_days, 1)
        today_unique_students = max(today_unique_students, 1)

        # 4. Monthly History Breakdown
        monthly_groups = (
            db.query(
                DailyVisitSummary.month,
                func.sum(DailyVisitSummary.total_visits).label("month_visits"),
                func.sum(DailyVisitSummary.unique_visitors).label("month_uniques"),
            )
            .group_by(DailyVisitSummary.month)
            .order_by(DailyVisitSummary.month.desc())
            .limit(6)
            .all()
        )

        history: List[MonthStat] = []
        for m, m_vis, m_unq in monthly_groups:
            try:
                dt = datetime.strptime(m, "%Y-%m")
                m_name = dt.strftime("%b %Y")
            except Exception:
                m_name = m

            history.append(
                MonthStat(
                    month=m,
                    month_name=m_name,
                    unique_students=int(m_unq or 0),
                    total_visits=int(m_vis or 0)
                )
            )

        # If history is empty (fresh init), supply current month
        if not history:
            history.append(
                MonthStat(
                    month=current_month_str,
                    month_name=current_month_name,
                    unique_students=active_this_month,
                    total_visits=total_visits
                )
            )

        return AnalyticsResponse(
            total_visits=total_visits,
            active_this_month=active_this_month,
            active_past_30_days=active_past_30_days,
            active_past_7_days=active_past_7_days,
            today_visits=today_visits,
            today_unique_students=today_unique_students,
            current_month_name=current_month_name,
            monthly_history=history,
            visitor_id=current_visitor_id or "anonymous",
            is_persistent=self._db_is_persistent,
        )


analytics_service = AnalyticsService()
