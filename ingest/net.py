"""Download helper: the BTS site often times out or drops connections, so try a few times."""
import time

import requests

WAITS = (5, 20)  # seconds between tries


def get(url, session=requests, **kw):
    """GET that retries connection problems and 5xx/429 errors; raises if every try fails."""
    for wait in (*WAITS, None):
        try:
            r = session.get(url, **kw)
            r.raise_for_status()
            return r
        except requests.RequestException as e:
            code = e.response.status_code if e.response is not None else None
            if wait is None or (code and code < 500 and code != 429):
                raise
            print(f"{url.split('?')[0]}: {type(e).__name__}, trying again in {wait}s")
            time.sleep(wait)
