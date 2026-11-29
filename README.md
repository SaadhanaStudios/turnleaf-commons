# Turnleaf Commons: posting

Posts Turnleaf Commons books (public-domain classics) to Instagram, Facebook, Threads, Pinterest and, through Buffer, TikTok, on a schedule.

1. `13-publisher/plan/` holds the posting plan, the schedule and the record of what has posted (`posted.json`), so nothing posts twice.
2. `books/<id>/build/13-publisher/plan/` holds each further book's plan and schedule. A book with no schedule posts nothing.
3. Jobs in `.github/workflows/`: Post due (every 10 minutes), Post one, Load TikTok into Buffer, Check keys.
4. `13-publisher/plan/paused.json` pauses a sequence until its entry is removed.
5. Images are served from images.turnleafcommons.com. Access keys live in GitHub Actions secrets, never in this repo.

The books, designs and build tools live in a separate private repository, which copies new plans here.

Site: https://turnleafcommons.com
