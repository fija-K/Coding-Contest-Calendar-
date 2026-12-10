import os
from typing import List
from pydantic_settings import BaseSettings, SettingsConfigDict


def get_default_database_url() -> str:
    env_db = (
        os.environ.get("DATABASE_URL")
        or os.environ.get("POSTGRES_URL")
        or os.environ.get("POSTGRES_PRISMA_URL")
    )
    if env_db:
        # SQLAlchemy 2.0 requires postgresql:// instead of postgres://
        if env_db.startswith("postgres://"):
            env_db = "postgresql://" + env_db[len("postgres://"):]
        return env_db
    # If running on Vercel or serverless, root filesystem is read-only, use /tmp
    if os.environ.get("VERCEL") or os.environ.get("AWS_LAMBDA_FUNCTION_NAME"):
        return "sqlite:////tmp/contests.db"
    return "sqlite:///./contests.db"


class Settings(BaseSettings):
    PROJECT_NAME: str = "Coding Contest Calendar"
    API_V1_STR: str = "/api/v1"
    
    DATABASE_URL: str = get_default_database_url()
    UPSTASH_REDIS_REST_URL: str = (
        os.environ.get("UPSTASH_REDIS_REST_URL")
        or os.environ.get("KV_REST_API_URL")
        or ""
    )
    UPSTASH_REDIS_REST_TOKEN: str = (
        os.environ.get("UPSTASH_REDIS_REST_TOKEN")
        or os.environ.get("KV_REST_API_TOKEN")
        or ""
    )
    BASELINE_VISITS: int = int(os.environ.get("BASELINE_VISITS", "142"))
    
    CORS_ORIGINS: List[str] = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://localhost:8000",
        "https://*.vercel.app",
    ]
    
    ADMIN_API_KEY: str = "dev-admin-secret-key-change-in-prod"
    REFRESH_INTERVAL_MINUTES: int = 30
    HTTP_TIMEOUT_SECONDS: int = 15
    MAX_RETRIES: int = 3
    
    CODEFORCES_API_URL: str = "https://codeforces.com/api/contest.list?gym=false"
    CODECHEF_API_URL: str = "https://www.codechef.com/api/list/contests/all?sort_by=START&sorting_order=asc&offset=0&mode=all"
    LEETCODE_GRAPHQL_URL: str = "https://leetcode.com/graphql"
    GFG_API_URL: str = "https://practiceapi.geeksforgeeks.org/api/vr/events/?type=contest&sub_type=all&category=all"
    
    USER_AGENT: str = "CodingContestCalendar/1.0 (Educational CP Calendar; mailto:admin@example.com)"

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=True,
        extra="ignore"
    )


settings = Settings()
