"""Turn a Unix timestamp into "2 days ago" (used by the page's list view)."""
from datetime import datetime


def ago(ts):
    """Return a short phrase for how long ago `ts` (Unix seconds) was."""
    days = (datetime.now().date() - datetime.fromtimestamp(ts).date()).days
    if days <= 0:
        return "today"
    if days == 1:
        return "1 day ago"
    return f"{days} days ago"
