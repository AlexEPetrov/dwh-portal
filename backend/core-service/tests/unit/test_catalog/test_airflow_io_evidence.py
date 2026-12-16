"""Operation evidence is independent of Airflow, the database and Python execution."""
from domains.catalog.analysis.python.io_evidence import IoTrace, IoValue, UNHANDLED, site_origin, storage_target


def facts(trace):
    return {(fact.kind, fact.target) for fact in trace.facts}


def test_api_path_is_not_storage():
    trace = IoTrace()
    trace.observe(name="requests.get", args=["/api/v1/operationalData.csv"])
    assert not trace.facts
    trace.observe(name="requests.get", args=["https://user:secret@example.org/api/v1/operationalData.csv?token=secret"])
    assert facts(trace) == {("source", "https://example.org")}
    assert "secret" not in repr(trace.facts)


def test_client_base_url_and_relative_api():
    trace = IoTrace()
    client = trace.observe(name="httpx.Client", kwargs={"base_url": "https://EXAMPLE.ORG:443/api/"})
    trace.observe(owner=client, method="get", args=["v1/operationalData.csv"])
    assert facts(trace) == {("source", "https://example.org")}


def test_construction_and_open_alone_do_not_create_evidence():
    trace = IoTrace()
    trace.observe(name="httpx.Client", kwargs={"base_url": "https://example.org"})
    trace.observe(name="pathlib.Path", args=["/data/unused.csv"])
    trace.observe(name="open", args=["/data/unused.csv", "r"])
    trace.observe(name="requests.get", args=["https://example.org/data"], active=False)
    assert not trace.facts


def test_real_file_read_and_write_are_distinct():
    trace = IoTrace()
    path = trace.observe(name="pathlib.Path", args=["/data", "stage.csv"])
    trace.observe(owner=path, method="write_text", args=["payload"])
    handle = trace.observe(name="open", args=["/data/stage.csv", "r"])
    trace.observe(owner=handle, method="read")
    assert facts(trace) == {("read", "/data/stage.csv"), ("write", "/data/stage.csv")}


def test_pandas_reads_and_writes_without_breaking_dataframe_semantics():
    trace = IoTrace()
    assert trace.observe(name="pandas.read_csv", args=["https://example.org/api.csv"]) is UNHANDLED
    trace.observe(name="pandas.read_parquet", args=["s3://bucket/real.parquet"])
    trace.observe(dataframe=True, method="to_csv", args=["/data/out.csv"])
    trace.observe(dataframe=True, method="to_csv")
    trace.observe(dataframe=False, method="to_csv", args=["/data/not-a-dataframe.csv"])
    assert facts(trace) == {("source", "https://example.org"), ("read", "s3://bucket/real.parquet"), ("write", "/data/out.csv")}


def test_unknown_host_relative_paths_and_credentials():
    assert site_origin("https://__PORTAL_UNKNOWN_VALUE__/api") is None
    assert site_origin("https://example.org:8443/api/__PORTAL_UNKNOWN_VALUE__") == "https://example.org:8443"
    assert storage_target("relative.csv") is None
    assert storage_target("https://example.org/api.csv") is None
    assert storage_target("s3://bucket/path?signature=secret") is None
    assert storage_target("/data/__PORTAL_UNKNOWN_VALUE__.csv") is None


def test_source_provenance_and_deduplication():
    trace = IoTrace()
    for _ in range(2):
        trace.observe(name="requests.get", args=["https://example.org/api"], file="scraper.py", line=42)
    assert len(trace.facts) == 1
    fact = trace.facts[0]
    assert (fact.file, fact.line, fact.pattern) == ("scraper.py", 42, "requests.get")
