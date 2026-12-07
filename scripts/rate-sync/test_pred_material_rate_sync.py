from __future__ import annotations

import importlib.util
import sys
import unittest
import unittest.mock
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timezone
from io import BytesIO, StringIO
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request

SCRIPT = Path(__file__).with_name("pred_material_rate_sync.py")
SPEC = importlib.util.spec_from_file_location("pred_material_rate_sync", SCRIPT)
assert SPEC and SPEC.loader
sync = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = sync
SPEC.loader.exec_module(sync)

sys.path.insert(0, str(SCRIPT.parent))
import vision_reader as vision  # noqa: E402  (path is set immediately above)


class IndexParsingTests(unittest.TestCase):
    def test_fortnightly_guard_is_stable_across_a_month_boundary(self) -> None:
        anchor = sync.date(2026, 8, 17)
        self.assertTrue(sync.is_fortnightly_run_day(anchor, anchor))
        self.assertTrue(sync.is_fortnightly_run_day(sync.date(2026, 8, 31), anchor))
        self.assertTrue(sync.is_fortnightly_run_day(sync.date(2026, 9, 14), anchor))
        self.assertFalse(sync.is_fortnightly_run_day(sync.date(2026, 9, 7), anchor))

    def test_sunday_utc_run_uses_monday_in_india(self) -> None:
        anchor = sync.date(2026, 8, 17)
        run_time = datetime(2026, 12, 6, 20, 40, tzinfo=timezone.utc)
        off_week = datetime(2026, 12, 13, 20, 40, tzinfo=timezone.utc)
        self.assertEqual(sync.date(2026, 12, 7), sync.pred_calendar_date(run_time))
        self.assertTrue(sync.is_fortnightly_run_day(sync.pred_calendar_date(run_time), anchor))
        self.assertFalse(sync.is_fortnightly_run_day(sync.pred_calendar_date(off_week), anchor))

    def test_real_label_variants_and_link_styles_are_read(self) -> None:
        html = """
        <tr><td>8-August-14</td><td><a href="assets/pdf/August 2014.pdf">View</a></td></tr>
        <tr><td>10_October_2014.PDF</td><td><a href="/uploads/October.pdf">View</a></td></tr>
        <tr><td>4-April-16-copy</td><td><a href="/uploads/April.pdf">View</a></td></tr>
        <tr><td>5-May-2026</td><td><a href="/uploads/May.pdf">View</a></td></tr>
        """
        documents, unreadable = sync.parse_index(html)
        self.assertEqual([], unreadable)
        self.assertEqual(
            ["2026-05-01", "2016-04-01", "2014-10-01", "2014-08-01"],
            [document.effective_from.isoformat() for document in documents],
        )
        self.assertTrue(all(document.url.startswith(sync.SOURCE_ORIGIN) for document in documents))

    def test_unreadable_rows_are_reported_not_guessed(self) -> None:
        html = '<tr><td>unknown circular</td><td><a href="/uploads/a.pdf">View</a></td></tr>'
        documents, unreadable = sync.parse_index(html)
        self.assertEqual([], documents)
        self.assertEqual(1, len(unreadable))


class PublicationTests(unittest.TestCase):
    def test_publication_uses_one_atomic_rpc(self) -> None:
        client = sync.Supabase("https://example.supabase.co", "test")
        doc = {"effective_from": "2026-08-01", "status": "IMPORTED"}
        with unittest.mock.patch.object(client, "rest") as rest:
            client.publish_rates(doc)
        rest.assert_called_once_with(
            "rpc/publish_pred_material_rates", method="POST",
            payload={"p_document": doc}, allowed_statuses=(200, 204),
        )

    def test_rpc_url_preserves_path_separator(self) -> None:
        client = sync.Supabase("https://example.supabase.co", "test")
        with unittest.mock.patch.object(sync, "http_request", return_value=(b"", 204)) as http:
            client.publish_rates({"status": "IMPORTED"})
        self.assertEqual(
            "https://example.supabase.co/rest/v1/rpc/publish_pred_material_rates",
            http.call_args.args[0],
        )

    def test_document_payload_has_both_hash_fields(self) -> None:
        circular = sync.parse_index('<tr><td>8-August-2026</td><td><a href="/uploads/a.pdf">View</a></td></tr>')[0][0]
        doc = sync.document_payload(circular, sha256="a" * 64, status="IMPORTED")
        self.assertEqual(doc["pdf_sha256"], doc["content_sha256"])


def reading(**overrides: object) -> dict:
    """A well-formed reply, as the model returns it, with the printed
    descriptions copied off a real circular."""
    materials = [
        ("CEM_OPC43", "Ordinary Portland Cement(43/53 grade)", 5100),
        ("CEM_PPC", "Portland Pozzolana Cement", 4800),
        ("CEM_PSC", "Portland Slag Cement", 4800),
        (
            "STEEL_STRUCT_SEC",
            "Mild Steel, Structural Steel, i.e. Angles, Channels & I - Sections",
            53000,
        ),
        ("STEEL_STRUCT_PLATE", "M.S. Plates (As per IS 2062-E250 BR)", 63000),
        ("STEEL_TMT_A", "Major Steel Manufacturers including PSUs", 56000),
        ("STEEL_TMT_B", "Other Steel Manufacturers with minimum installed", 50000),
    ]
    return {
        "circular_month": "May -2026",
        "sor_year": "2025-26",
        "materials": [
            {
                "material_code": code,
                "printed_description": description,
                "rate": rate,
                "unit": "M.T",
            }
            for code, description, rate in materials
        ],
        **overrides,
    }


class ReadingVerificationTests(unittest.TestCase):
    """The model proposes; these checks dispose."""

    def test_known_published_layout_maps_all_seven_materials(self) -> None:
        self.assertEqual(
            {
                "CEM_OPC43": 5100,
                "CEM_PPC": 4800,
                "CEM_PSC": 4800,
                "STEEL_STRUCT_SEC": 53000,
                "STEEL_STRUCT_PLATE": 63000,
                "STEEL_TMT_A": 56000,
                "STEEL_TMT_B": 50000,
            },
            vision.rates_from_reading(reading()),
        )

    def test_implausible_value_stops_import(self) -> None:
        body = reading()
        body["materials"][0]["rate"] = 510
        with self.assertRaises(sync.SyncError):
            vision.rates_from_reading(body)

    def test_rate_taken_from_the_wrong_row_is_rejected(self) -> None:
        """The failure that motivated all of this: a plausible number lifted
        off a neighbouring row. The description travels with the rate, so the
        row can be challenged even when the number itself looks fine."""
        body = reading()
        plate = next(
            m for m in body["materials"] if m["material_code"] == "STEEL_STRUCT_PLATE"
        )
        # A real rate, but read off the Public Health line below the plates row.
        plate["printed_description"] = "H.R. Sheet in coils 1.6 mm."
        plate["rate"] = 62000
        with self.assertRaises(sync.SyncError):
            vision.rates_from_reading(body)

    def test_a_material_the_model_left_out_stops_import(self) -> None:
        """Omission is the safe answer for an illegible row, and it must not
        be mistaken for a complete reading."""
        body = reading()
        body["materials"] = [
            m for m in body["materials"] if m["material_code"] != "CEM_PPC"
        ]
        with self.assertRaises(sync.SyncError) as caught:
            vision.rates_from_reading(body)
        self.assertIn("CEM_PPC", str(caught.exception))

    def test_sor_year_is_read_when_present(self) -> None:
        self.assertEqual("2025-26", reading()["sor_year"])


class VisionRetryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.request = Request("https://example.com/model")
        self.sleep = self.enterContext(unittest.mock.patch.object(vision.time, "sleep"))
        self.enterContext(redirect_stderr(StringIO()))

    def test_timeout_reading_body_retries_then_succeeds(self) -> None:
        timed_out = unittest.mock.MagicMock()
        timed_out.__enter__.return_value.read.side_effect = TimeoutError()
        with unittest.mock.patch.object(
            vision, "urlopen", side_effect=[timed_out, BytesIO(b'{"ok": true}')]
        ) as opening:
            self.assertEqual({"ok": True}, vision._send(self.request))
        self.assertEqual(2, opening.call_count)
        self.sleep.assert_called_once_with(8)

    def test_raw_and_wrapped_timeouts_exhaust_as_vision_error(self) -> None:
        with unittest.mock.patch.object(
            vision, "urlopen",
            side_effect=[TimeoutError(), URLError(TimeoutError()), TimeoutError()],
        ) as opening:
            with self.assertRaisesRegex(vision.VisionError, "timed out"):
                vision._send(self.request)
        self.assertEqual(3, opening.call_count)
        self.assertEqual(
            [unittest.mock.call(8), unittest.mock.call(16)], self.sleep.call_args_list
        )

    def test_long_http_retry_after_fails_without_waiting(self) -> None:
        error = HTTPError(self.request.full_url, 503, "Busy", {"retry-after": "600"}, BytesIO())
        with unittest.mock.patch.object(vision, "urlopen", side_effect=error) as opening:
            with self.assertRaisesRegex(vision.VisionError, "HTTP 503"):
                vision._send(self.request)
        opening.assert_called_once()
        self.sleep.assert_not_called()


class RateGapTests(unittest.TestCase):
    INDEX = """
    <tr><td>7-July-2026</td><td><a href="/uploads/july.pdf">View</a></td></tr>
    <tr><td>6-June-2026</td><td><a href="/uploads/june.pdf">View</a></td></tr>
    """

    def _run(self, *, dry_run: bool, outcomes: list[str]) -> tuple[int, list[int]]:
        client = unittest.mock.MagicMock()
        client.document_for_url.return_value = None
        argv = ["rate-sync"] + (["--dry-run"] if dry_run else [])
        with (
            unittest.mock.patch.object(sync.sys, "argv", argv),
            unittest.mock.patch.dict(sync.os.environ, {
                "SUPABASE_URL": "https://example.com",
                "SUPABASE_SERVICE_ROLE_KEY": "test",
            }),
            unittest.mock.patch.object(sync, "get_page", return_value=self.INDEX),
            unittest.mock.patch.object(sync, "Supabase", return_value=client),
            unittest.mock.patch.object(sync, "sync_circular", side_effect=outcomes) as process,
            unittest.mock.patch.object(sync.time, "sleep"),
            redirect_stderr(StringIO()),
            redirect_stdout(StringIO()),
        ):
            status = sync.main()
        return status, [call.args[0].effective_from.month for call in process.call_args_list]

    def test_failed_july_defers_live_june(self) -> None:
        self.assertEqual((1, [7]), self._run(dry_run=False, outcomes=["failed"]))

    def test_dry_run_can_check_june_after_july_fails(self) -> None:
        self.assertEqual((1, [7, 6]), self._run(dry_run=True, outcomes=["failed", "dry_run"]))

    def test_live_batch_imports_july_before_june(self) -> None:
        self.assertEqual((0, [7, 6]), self._run(dry_run=False, outcomes=["imported", "imported"]))


if __name__ == "__main__":
    unittest.main()
