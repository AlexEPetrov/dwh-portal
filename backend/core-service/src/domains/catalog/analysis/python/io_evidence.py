"""Static I/O evidence; no filesystem or network access to analyzed targets.

A URL identifies a site only when used by a supported network operation. A
file path identifies storage only when used by a supported file operation.
The site identity deliberately excludes endpoint paths, credentials and query
parameters. A path from an unknown working directory is not a storage identity.
"""
from __future__ import annotations

from dataclasses import dataclass
import posixpath
import re
from urllib.parse import urljoin, urlsplit


@dataclass(frozen=True)
class IoValue:
    kind: str
    target: str | None = None
    mode: str = ""


@dataclass(frozen=True)
class IoFact:
    kind: str  # source, read, write
    target: str
    file: str
    line: int
    pattern: str


UNHANDLED = object()
UNKNOWN_TEXT = "__PORTAL_UNKNOWN_VALUE__"
HTTP_VERBS = frozenset({"get", "post", "put", "patch", "delete", "head", "options", "request", "stream"})
HTTP_CLIENTS = frozenset({"requests.Session", "requests.sessions.Session", "requests.session",
                          "httpx.Client", "httpx.AsyncClient", "aiohttp.ClientSession"})
HTTP_CALLS = frozenset(f"{lib}.{verb}" for lib in ("requests", "requests.api", "httpx") for verb in HTTP_VERBS)
HTTP_CALLS |= frozenset({"urllib.request.urlopen", "urllib.request.urlretrieve"})
READERS = {f"pandas.{name}": "filepath_or_buffer" for name in
           ("read_csv", "read_table", "read_fwf", "read_json", "read_xml", "read_html")}
READERS.update({"pandas.read_excel": "io", "pandas.read_parquet": "path", "pandas.read_feather": "path", "pandas.read_pickle": "filepath_or_buffer"})
WRITERS = {"to_csv": "path_or_buf", "to_json": "path_or_buf", "to_excel": "excel_writer", "to_parquet": "path", "to_feather": "path", "to_pickle": "path", "to_xml": "path_or_buffer"}


def _arg(args, kwargs, key, index=0, default=None):
    return kwargs[key] if key in kwargs else args[index] if len(args) > index else default


def site_origin(value, base=None):
    if isinstance(value, IoValue) and value.kind == "request":
        value = value.target
    if not isinstance(value, str) or not value or len(value) > 8192:
        return None
    try:
        if base and not urlsplit(value).scheme:
            value = urljoin(base, value)
        parts = urlsplit(value)
        host = parts.hostname
        if (parts.scheme.lower() not in {"http", "https"} or not host
                or UNKNOWN_TEXT.lower() in parts.netloc.lower()
                or any(c.isspace() for c in parts.netloc)
                or not re.fullmatch(r"[a-zA-Z0-9._:\-]+", host)):
            return None
        port = parts.port
        scheme = parts.scheme.lower()
        host = host.lower()
        host = f"[{host}]" if ":" in host else host
        suffix = f":{port}" if port is not None and port != (443 if scheme == "https" else 80) else ""
        return f"{scheme}://{host}{suffix}"
    except ValueError:
        return None


def storage_target(value):
    if isinstance(value, IoValue) and value.kind in {"path", "file"}:
        value = value.target
    if (not isinstance(value, str) or not value or len(value) > 4096
            or UNKNOWN_TEXT.lower() in value.lower() or any(c in value for c in "\r\n\0")):
        return None
    # Local absolute file paths, or explicit object-store/file URIs. Never
    # infer a local path from an HTTP endpoint or an unknown relative path.
    if re.match(r"^[A-Za-z]:[\\/]", value) or value.startswith("\\\\"):
        return value
    try:
        parts = urlsplit(value)
        if parts.scheme:
            if (parts.scheme.lower() not in {"s3", "gs", "abfss", "wasbs", "hdfs", "file"}
                    or parts.query or parts.fragment or parts.password
                    or (parts.scheme.lower() not in {"abfss", "wasbs"} and parts.username)):
                return None
            if parts.scheme.lower() == "file":
                return parts.path if parts.netloc in {"", "localhost"} and parts.path.startswith("/") else None
            return value if parts.netloc and parts.path else None
        if value.startswith("/") and not value.startswith("//"):
            return value
    except ValueError:
        return None
    return None


class IoTrace:
    def __init__(self):
        self.facts: list[IoFact] = []

    def record(self, kind, target, file, line, pattern):
        if not target:
            return False
        fact = IoFact(kind, target, file, line, pattern)
        if fact not in self.facts:
            self.facts.append(fact)
        return True

    def observe(self, *, name=None, owner=None, method=None, dataframe=False,
                args=(), kwargs=None, active=True, file="", line=1, unknown=lambda: None):
        """Return UNHANDLED to preserve the engine's normal call semantics."""
        kwargs = kwargs or {}
        pattern = name or method or ""

        def emit(kind, target):
            if active and not self.record(kind, target, file, line, pattern):
                unknown()

        def read(value):
            origin = site_origin(value)
            if origin:
                emit("source", origin)
            elif not isinstance(value, IoValue) or value.kind != "file" or "r" in value.mode or "+" in value.mode:
                emit("read", storage_target(value))

        def write(value):
            # A missing destination (e.g. df.to_csv()) returns a value in memory.
            if value is not None and (not isinstance(value, IoValue) or value.kind != "file" or any(m in value.mode for m in "wax+")):
                emit("write", storage_target(value))

        if name in HTTP_CLIENTS:
            base = kwargs.get("base_url") if name.startswith(("httpx.", "aiohttp.")) else None
            # Do not infer a relative URL from requests.Session, which has no base_url.
            return IoValue("http", base if site_origin(base) else None)
        if name in {"selenium.webdriver.Chrome", "selenium.webdriver.Firefox", "selenium.webdriver.Edge", "selenium.webdriver.Remote", "selenium.webdriver.chrome.webdriver.WebDriver", "selenium.webdriver.firefox.webdriver.WebDriver"}:
            return IoValue("browser")
        if isinstance(owner, IoValue) and owner.kind == "browser" and method == "get":
            emit("source", site_origin(_arg(args, kwargs, "url")))
            return None
        if name == "urllib.request.Request":
            return IoValue("request", _arg(args, kwargs, "url"))
        if name in HTTP_CALLS or isinstance(owner, IoValue) and owner.kind == "http" and method in HTTP_VERBS:
            verb = name.rsplit(".", 1)[-1] if name else method
            url = _arg(args, kwargs, "url", 1 if verb in {"request", "stream"} else 0)
            emit("source", site_origin(url, owner.target if isinstance(owner, IoValue) else None))
            if name == "urllib.request.urlretrieve":
                write(_arg(args, kwargs, "filename", 1))
            return None
        if name == "urllib.parse.urljoin":
            base, value = _arg(args, kwargs, "base"), _arg(args, kwargs, "url", 1)
            if isinstance(base, str) and isinstance(value, str):
                try:
                    return urljoin(base, value)
                except ValueError:
                    return None
            return None
        if name in {"os.path.join", "posixpath.join"} and args and not kwargs and all(isinstance(a, str) for a in args):
            return posixpath.join(*args)
        if name in {"pathlib.Path", "pathlib.PosixPath", "pathlib.PurePosixPath"} and args and not kwargs and all(isinstance(a, str) for a in args):
            return IoValue("path", posixpath.join(*args))
        if name in {"open", "builtins.open", "io.open"} or isinstance(owner, IoValue) and owner.kind == "path" and method == "open":
            path_open = isinstance(owner, IoValue) and owner.kind == "path"
            value = owner if path_open else _arg(args, kwargs, "file")
            mode = _arg(args, kwargs, "mode", 0 if path_open else 1, "r")
            if not isinstance(mode, str) or not re.fullmatch(r"[rwax][bt]?\+?|[rwax]\+[bt]", mode):
                return None
            target = storage_target(value)
            # open() alone is not evidence of subsequent data consumption or production.
            return IoValue("file", target, mode)
        if isinstance(owner, IoValue) and owner.kind == "path":
            if method in {"read_text", "read_bytes"}:
                read(owner)
                return None
            if method in {"write_text", "write_bytes"}:
                write(owner)
                return None
            if method == "joinpath" and args and not kwargs and all(isinstance(a, str) for a in args) and owner.target:
                return IoValue("path", posixpath.join(owner.target, *args))
        if isinstance(owner, IoValue) and owner.kind == "file":
            if method in {"read", "readline", "readlines", "readinto"}:
                read(owner)
            elif method in {"write", "writelines"}:
                write(owner)
            return None
        if name in READERS:
            read(_arg(args, kwargs, READERS[name]))
            return UNHANDLED
        if dataframe and method in WRITERS:
            write(_arg(args, kwargs, WRITERS[method]))
            return UNHANDLED
        if name in {"pandas.DataFrame." + name for name in WRITERS}:
            write(_arg(args, kwargs, WRITERS[name.rsplit('.', 1)[-1]], 1))
            return UNHANDLED
        return UNHANDLED
