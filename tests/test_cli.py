"""Issue #9: command-line links, links files and bulk downloads."""

import argparse
import io

import pytest

A = "https://www.scribd.com/document/111/Report"
B = "https://de.scribd.com/document/222/Report"
C = "https://www.scribd.com/document/333/Other"


def test_parse_formats(sd):
    assert sd.parse_formats("pdf") == ("pdf",)
    assert sd.parse_formats(" DOCX , pdf,docx ") == ("docx", "pdf")
    assert sd.parse_formats("all") == ("pdf", "txt", "docx")
    with pytest.raises(argparse.ArgumentTypeError):
        sd.parse_formats("epub")
    with pytest.raises(argparse.ArgumentTypeError):
        sd.parse_formats(" , ")


def test_default_arguments_keep_old_behaviour(sd):
    args = sd.build_arg_parser().parse_args([])
    assert args.urls == []
    assert args.formats == ("pdf",)
    assert args.output_dir == "."
    assert args.debugger_address is None


def test_read_links_from_text_ignores_comments_and_blank_lines(sd):
    text = f"# my list\n\n{A}\n  {B}   {C}\n# done\n"
    assert sd.read_links_from_text(text) == [A, B, C]


def test_plan_downloads_dedupes_and_avoids_name_clashes(sd):
    jobs, invalid = sd.plan_downloads([A, B, A, "https://example.com/x", C])
    assert invalid == ["https://example.com/x"]
    assert [job["info"]["doc_id"] for job in jobs] == ["111", "222", "333"]
    # Same title "Report" -> the second one gets its id appended.
    assert [job["base_name"] for job in jobs] == ["Report", "Report-222", "Other"]


def test_collect_urls_from_arguments_file_and_stdin(sd, tmp_path):
    links = tmp_path / "links.txt"
    links.write_text(f"﻿{B}\n# comment\n", encoding="utf-8")
    args = sd.build_arg_parser().parse_args([A, "--file", str(links), "--file", "-"])
    urls = sd.collect_urls(args, input_func=pytest.fail, stdin=io.StringIO(C))
    assert urls == [A, B, C]


def test_collect_urls_prompts_when_nothing_given(sd):
    args = sd.build_arg_parser().parse_args([])
    prompts = []

    def fake_input(prompt):
        prompts.append(prompt)
        return f"{A} {B}"

    assert sd.collect_urls(args, input_func=fake_input) == [A, B]
    assert prompts == ["Input link Scribd: "]


def test_main_rejects_invalid_link(sd, capsys):
    with pytest.raises(SystemExit) as exit_info:
        sd.main(["https://example.com/document/1/x"])
    assert exit_info.value.code == 1
    assert "Not a valid Scribd document URL" in capsys.readouterr().out


def test_main_bulk_downloads_continue_after_a_failure(sd, monkeypatch, tmp_path, capsys):
    calls = []

    def fake_download(job, formats, output_dir, debugger_address):
        calls.append((job["info"]["doc_id"], formats, output_dir))
        if job["info"]["doc_id"] == "222":
            raise RuntimeError("No printable document pages were detected.\n  Reason: test")
        return {}

    monkeypatch.setattr(sd, "download_document", fake_download)
    out_dir = tmp_path / "out"

    with pytest.raises(SystemExit) as exit_info:
        sd.main([A, B, C, "--format", "pdf,txt", "-o", str(out_dir)])

    assert exit_info.value.code == 1
    assert calls == [
        ("111", ("pdf", "txt"), str(out_dir)),
        ("222", ("pdf", "txt"), str(out_dir)),
        ("333", ("pdf", "txt"), str(out_dir)),
    ]
    assert out_dir.is_dir()
    output = capsys.readouterr().out
    assert "Summary: 2 succeeded, 1 failed." in output
    assert "FAILED Report-222: No printable document pages were detected." in output


def test_main_succeeds_with_exit_code_zero(sd, monkeypatch):
    monkeypatch.setattr(sd, "download_document", lambda job, formats, output_dir, debugger_address: {})
    assert sd.main([A]) is None


def test_main_reports_missing_links_file(sd, capsys):
    with pytest.raises(SystemExit) as exit_info:
        sd.main(["--file", "does-not-exist.txt"])
    assert exit_info.value.code == 2
    assert "could not read links file" in capsys.readouterr().err


def test_debugger_address_attaches_without_launch_flags(sd):
    args = sd.build_arg_parser().parse_args(["--debugger-address", "127.0.0.1:9222"])
    options = sd.build_chrome_options("unused-profile", args.debugger_address)
    assert options.experimental_options == {"debuggerAddress": "127.0.0.1:9222"}
    assert options.arguments == []


def test_attached_tab_is_closed_but_browser_is_kept(sd, monkeypatch, tmp_path):
    calls = []

    class FakeSwitchTo:
        def new_window(self, kind):
            calls.append(("new_window", kind))

    class FakeDriver:
        switch_to = FakeSwitchTo()

        def execute_cdp_cmd(self, name, params):
            calls.append(name)

        def get(self, url):
            raise RuntimeError("stop after the tab is open")

        def close(self):
            calls.append("close")

        def quit(self):
            calls.append("quit")

    monkeypatch.setattr(sd.webdriver, "Chrome", lambda options: FakeDriver())
    (job,), _ = sd.plan_downloads([A])

    with pytest.raises(RuntimeError, match="stop after"):
        sd.download_document(job, ("pdf",), str(tmp_path), "127.0.0.1:9222")

    assert calls == [
        ("new_window", "tab"),
        "Emulation.setFocusEmulationEnabled",
        "Emulation.setDeviceMetricsOverride",
        "close",
        "quit",
    ]


def test_users_tab_is_not_closed_when_opening_a_tab_fails(sd, monkeypatch, tmp_path):
    calls = []

    class FakeSwitchTo:
        def new_window(self, kind):
            raise RuntimeError("no new tab")

    class FakeDriver:
        switch_to = FakeSwitchTo()

        def close(self):
            calls.append("close")

        def quit(self):
            calls.append("quit")

    monkeypatch.setattr(sd.webdriver, "Chrome", lambda options: FakeDriver())
    (job,), _ = sd.plan_downloads([A])

    with pytest.raises(RuntimeError, match="no new tab"):
        sd.download_document(job, ("pdf",), str(tmp_path), "127.0.0.1:9222")

    assert calls == ["quit"]
